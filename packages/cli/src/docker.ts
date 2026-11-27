import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';

export interface DockerProcess {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  exit: Promise<number>;
}

/** The docker client as the commands use it; tests pass a fake. */
export interface DockerPort {
  /** Runs to the end. stdout and stderr are captured; nothing reaches the screen. */
  run(args: string[], input?: string | Buffer): Promise<{ code: number; stdout: string; stderr: string }>;
  /** A long-running docker client: stdin and stdout are pipes, stderr goes to the screen. */
  spawn(args: string[]): DockerProcess;
}

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

function exitCode(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve) => {
    child.once('error', () => resolve(127));
    child.once('close', (code, signal) => resolve(code ?? (signal !== null ? 128 : 1)));
  });
}

/**
 * The real docker client, with no shell in between (arguments are never parsed by a shell).
 * spawn, not execFile: execFile buffers a long-running container's output and kills it past maxBuffer.
 */
export const systemDocker: DockerPort = {
  async run(args, input) {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let captured = 0;
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      captured += chunk.length;
      if (captured <= MAX_CAPTURE_BYTES) into.push(chunk);
    };
    child.stdout.on('data', keep(out));
    child.stderr.on('data', keep(err));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
    const code = await exitCode(child);
    return { code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
  },

  spawn(args) {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    // A closed pipe surfaces as the process's exit, not as an unhandled stream error.
    child.stdin.on('error', () => undefined);
    return { stdin: child.stdin, stdout: child.stdout, exit: exitCode(child) };
  },
};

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
