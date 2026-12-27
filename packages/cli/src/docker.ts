import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { constants } from 'node:os';
import { PassThrough, Readable } from 'node:stream';
import { programPath, workFolders } from '@sbuild/host-tools';
import { openUnnamed } from './unnamed-file.js';

export interface DockerProcess {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  exit: Promise<number>;
}

/** The docker client as the commands use it; tests pass a fake. */
export interface DockerPort {
  /**
   * Runs to the end. stdout and stderr are captured. Nothing reaches the screen unless `screen` is
   * given: it then gets both streams as they arrive, so a long docker build shows its progress.
   */
  run(args: string[], input?: string | Buffer, screen?: NodeJS.WritableStream): Promise<{ code: number; stdout: string; stderr: string }>;
  /**
   * A long-running docker client: stdin and stdout are pipes, stderr goes to the screen. `envFile` is the
   * text of the env file that its arguments name (docker-args.ts `appEnv`); other accounts cannot read it.
   */
  spawn(args: string[], envFile?: string): DockerProcess;
}

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

/** The docker client could not be started at all (not installed, not on PATH). */
export class DockerUnavailableError extends Error {
  constructor() {
    super('the docker command could not be started');
    this.name = 'DockerUnavailableError';
  }
}

/** The exit code, or 128 + the signal number as a shell reports a killed process. */
function exitCode(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', () => reject(new DockerUnavailableError()));
    child.once('close', (code, signal) => {
      if (code !== null) resolve(code);
      else resolve(128 + (signal !== null ? (constants.signals[signal] ?? 0) : 0));
    });
  });
}

/** Up to MAX_CAPTURE_BYTES of one stream; each stream has its own budget. */
function capture(stream: NodeJS.ReadableStream): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MAX_CAPTURE_BYTES) chunks.push(chunk);
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

/** What `spawn` gives without a docker client: the pipes of a process that ended before it read anything. */
function notStarted(): DockerProcess {
  return { stdin: new PassThrough().destroy(), stdout: Readable.from([]), exit: Promise.reject(new DockerUnavailableError()) };
}

/**
 * A docker client run with no shell in between (arguments are never parsed by a shell). spawn, not
 * execFile: execFile buffers a long-running container's output and kills it past maxBuffer. `bin` is
 * the program, or a function that finds it before each start (undefined: there is none).
 */
export function createDockerPort(bin: string | (() => string | undefined)): DockerPort {
  const program = typeof bin === 'string' ? () => bin : bin;
  return {
    async run(args, input, screen) {
      const file = program();
      if (file === undefined) throw new DockerUnavailableError();
      const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const exit = exitCode(child);
      const stdout = capture(child.stdout);
      const stderr = capture(child.stderr);
      if (screen !== undefined) {
        child.stdout.on('data', (d: Buffer) => screen.write(d));
        child.stderr.on('data', (d: Buffer) => screen.write(d));
      }
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
      const code = await exit;
      return { code, stdout: stdout(), stderr: stderr() };
    },

    spawn(args, envFile) {
      const file = program();
      if (file === undefined) return notStarted();
      const fd = envFile === undefined ? undefined : openUnnamed(envFile);
      try {
        // The descriptor after stderr is 3 in the child, the one ENV_FILE_PATH names.
        const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'inherit', ...(fd === undefined ? [] : [fd])], windowsHide: true });
        const exit = exitCode(child);
        // A closed pipe surfaces as the process's exit, not as an unhandled stream error.
        child.stdin!.on('error', () => undefined);
        return { stdin: child.stdin!, stdout: child.stdout!, exit };
      } finally {
        // The child has its own by now.
        if (fd !== undefined) closeSync(fd);
      }
    },
  };
}

/** The docker client of PATH, never one from the clone or folder the CLI runs in. */
export const systemDocker: DockerPort = createDockerPort(() => programPath('docker', { avoid: workFolders(process.cwd()) }));

export class BindSourceError extends Error {
  constructor(readonly code: 'MISSING' | 'WRONG_KIND') {
    super(code === 'MISSING' ? 'a bind mount source does not exist' : 'a bind mount source is the wrong kind');
    this.name = 'BindSourceError';
  }
}

/**
 * Checks a bind source right before docker run. Docker Desktop does not fail on a missing source:
 * it creates an empty folder on the host and mounts that (spike S4).
 */
export async function assertBindSource(path: string, kind: 'dir' | 'file'): Promise<void> {
  const st = await stat(path).catch(() => undefined);
  if (st === undefined) throw new BindSourceError('MISSING');
  if (kind === 'dir' ? !st.isDirectory() : !st.isFile()) throw new BindSourceError('WRONG_KIND');
}
