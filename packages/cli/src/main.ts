import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ServerClient, type MonitorClock } from '@sbuild/edit-client';
import { parseArgs, parseEnvFile, USAGE, UsageError } from './args.js';
import { buildCommand, EXIT, type CommandDeps } from './build-command.js';
import { SECCOMP_FILE } from './docker-args.js';
import { watchOutput } from './job.js';
import { systemDocker } from './docker.js';
import { ensureHelperImage, guardMountFor } from './images.js';
import { describeError } from './messages.js';
import { runCommand } from './run-command.js';
import { terminalPrompter } from './session.js';
import { testCommand } from './test-command.js';
import { SERVER_REQUEST_TIMEOUT_MS } from './timing.js';

// Set by esbuild.mjs from package.json.
declare const __SBUILD_VERSION__: string;

// dist/sbuild.mjs sits next to dist/helper, dist/guard and dist/seccomp.json.
const distDir = dirname(fileURLToPath(import.meta.url));

// A closed pipe (`2>&1 | true`) must never kill the CLI with an unhandled EPIPE, also before a Job
// exists (the helper-image notice, an error text). A Job made later stops at once (job.ts).
const outputFailed = watchOutput([process.stdout, process.stderr]);

const systemClock: MonitorClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

/** The env files in order; a later file's key wins. */
async function readEnvFiles(paths: string[]): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const path of paths) {
    const text = await readFile(path, 'utf8').catch(() => {
      throw new UsageError(`환경 변수 파일을 읽지 못했습니다: ${path}`);
    });
    Object.assign(env, parseEnvFile(text, path));
  }
  return env;
}

function realDeps(): CommandDeps {
  return {
    docker: systemDocker,
    client: (server) => new ServerClient(server, { client: 'cli', timeoutMs: SERVER_REQUEST_TIMEOUT_MS }),
    // Prompts go to stderr, so stdout carries only the build's and the app's output and the bundle path.
    prompter: terminalPrompter(process.stdin, process.stderr),
    clock: systemClock,
    interrupts: { on: (cb) => process.on('SIGINT', cb) },
    stdout: process.stdout,
    stderr: process.stderr,
    guardMount: () => guardMountFor(systemDocker, join(distDir, 'guard')),
    helperImage: () => ensureHelperImage(systemDocker, join(distDir, 'helper'), __SBUILD_VERSION__, process.stderr),
    seccompProfile: () => join(distDir, SECCOMP_FILE),
    outputFailed,
    // Docker Desktop on Windows writes bind mounts as the host user; there is no uid to give.
    hostOwner: () =>
      process.platform === 'win32' || process.getuid === undefined || process.getgid === undefined ? undefined : { uid: process.getuid(), gid: process.getgid() },
  };
}

async function main(argv: string[]): Promise<number> {
  let command;
  try {
    command = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`sbuild: ${err.message}\n${USAGE}\n`);
    return EXIT.USAGE;
  }
  if (command.kind === 'version') {
    process.stdout.write(`${__SBUILD_VERSION__}\n`);
    return EXIT.OK;
  }
  // Until the run knows what to do with it (M14 Task 7): ignoring the option would ask for a login.
  if (command.kind === 'run' && command.credential !== undefined) {
    process.stderr.write('sbuild: --credential-file과 --credential-stdin은 아직 쓸 수 없습니다\n');
    return EXIT.USAGE;
  }
  const deps = realDeps();
  if (command.kind === 'build') {
    return buildCommand({ cwd: process.cwd(), target: command.target, outDir: command.outDir, rebuildEnv: command.rebuildEnv }, deps);
  }
  if (command.kind === 'test') {
    return testCommand({ cwd: process.cwd(), target: command.target, outDir: command.outDir, rebuildEnv: command.rebuildEnv }, deps);
  }
  let env: Record<string, string>;
  try {
    env = { ...(await readEnvFiles(command.envFiles)), ...command.env };
  } catch (err) {
    process.stderr.write(`sbuild: ${describeError(err)}\n`);
    return EXIT.USAGE;
  }
  return runCommand(
    {
      bundlePath: resolve(command.bundlePath),
      cwd: process.cwd(),
      server: command.server,
      publish: command.publish,
      env,
      networks: command.networks,
      dataVolumes: command.dataVolumes,
      args: command.args,
      rebuildEnv: command.rebuildEnv,
    },
    deps,
  );
}

/** Exits once stdout has drained: process.exit would drop a bundle path still queued for a pipe. */
function exit(code: number): void {
  const done = () => process.exit(code);
  process.stdout.write('', done);
  setTimeout(done, 2_000).unref();
}

main(process.argv.slice(2)).then(exit, (err: unknown) => {
  // Only the error's name: a message or a stack can carry a path (AGENTS.md).
  process.stderr.write(`sbuild: ${describeError(err)}\n`);
  exit(EXIT.FAILED);
});
