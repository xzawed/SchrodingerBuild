import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { deriveArtifactKey } from '@sbuild/crypto';
import type { MonitorClock } from '@sbuild/edit-client';
import type { CommandDeps } from '../src/build-command.js';
import { sealTo } from '../src/helper/seal.js';
import type { Prompter } from '../src/session.js';
import { FakeDocker } from './fake-docker.js';
import { FakeSbuildServer } from './fake-sbuild-server.js';
import { IMAGE_ID, OUTPUT_NAME, PROJECT, newKeys, writeCipherTree, writeFiles, type Keys } from './helper-fixtures.js';

const run = promisify(execFile);
export const SERVER = 'https://sbuild.example.test';
/** What `deps.seccompProfile()` gives in command tests; absolute on every host. */
export const SECCOMP_PROFILE = '/opt/sbuild/dist/seccomp.json';

export const CONFIG = `devImage: go
targets:
  api:
    dir: services/api
    build:
      dockerfile: build.Dockerfile
      command: [sh, -c, "mkdir -p out && cp src/main.txt out/app"]
      artifacts: [out/app]
      caches: [/cache/x]
    run:
      dockerfile: run.Dockerfile
      command: [./out/app, --serve]
      ports: [8080]
      env: { MODE: test }
`;
export const BUILD_DOCKERFILE = 'FROM alpine:3.20\nENV CACHE=/cache/x\n';
export const RUN_DOCKERFILE = 'FROM alpine:3.20\nWORKDIR /app\n';

/** A protected clone: encrypted names and contents, and M2's git config keys. */
export async function makeClone(
  tempDir: () => Promise<string>,
  opts: { keys?: Keys; config?: string; projectId?: string; server?: string } = {},
): Promise<{ root: string; keys: Keys }> {
  const keys = opts.keys ?? newKeys([1, 2]);
  const root = await tempDir();
  await run('git', ['-C', root, 'init', '-q']);
  await run('git', ['-C', root, 'config', '--local', 'sbuild.server', opts.server ?? SERVER]);
  await run('git', ['-C', root, 'config', '--local', 'sbuild.projectId', opts.projectId ?? PROJECT]);
  await writeCipherTree(
    root,
    keys,
    {
      'schrodinger.yml': opts.config ?? CONFIG,
      'services/api/build.Dockerfile': BUILD_DOCKERFILE,
      'services/api/run.Dockerfile': RUN_DOCKERFILE,
      'services/api/src/main.txt': 'the source of the app',
    },
    { version: 2 },
  );
  return { root, keys };
}

export const BUNDLE_RUN = { dockerfile: RUN_DOCKERFILE, command: ['./out/app', '--serve'], ports: [8080], env: { MODE: 'test' }, writable: [] };

/** A bundle as `sbuild build` makes it, sealed with version 2 of `keys`. */
export async function makeBundle(
  tempDir: () => Promise<string>,
  keys: Keys,
  projectId = PROJECT,
  writable: string[] = [],
  source = { commit: '', dirty: false },
): Promise<string> {
  const root = await tempDir();
  const dir = await tempDir();
  await writeFiles(root, { 'out/app': 'compiled app', 'out/conf.toml': 'x = 1' });
  await sealTo({
    root,
    patterns: ['out'],
    outDir: dir,
    outputName: OUTPUT_NAME,
    artifactKey: deriveArtifactKey(keys.deks.get(2)!),
    header: { projectId, dekVersion: 2, bundleId: randomBytes(16) },
    manifest: { v: 1, target: 'api', createdAt: '2026-11-28T12:00:00.000Z', source: { ...source, buildImage: IMAGE_ID }, run: { ...BUNDLE_RUN, writable } },
  });
  return join(dir, OUTPUT_NAME);
}

export class FakeClock implements MonitorClock {
  #timers: { at: number; seq: number; fn: () => void }[] = [];
  #seq = 0;
  t = Date.parse('2026-11-28T12:00:00.000Z');

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): () => void {
    const timer = { at: this.t + ms, seq: this.#seq++, fn };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((x) => x !== timer);
    };
  }

  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      const next = this.#timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!next) break;
      this.#timers = this.#timers.filter((x) => x !== next);
      this.t = next.at;
      next.fn();
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    }
    this.t = target;
  }
}

export const answers = (): Prompter => {
  const lines = ['dev@test.local', 'pw', '123456'];
  return { line: async () => lines.shift()!, secret: async () => lines.shift()!, close: () => undefined };
};

export interface Harness {
  deps: CommandDeps;
  docker: FakeDocker;
  server: FakeSbuildServer;
  clock: FakeClock;
  interrupt: () => void;
  out: () => string;
  err: () => string;
  /** The bytes behind `out` and `err`, not decoded. */
  screen: () => { stdout: Buffer; stderr: Buffer };
}

/** All that left the CLI, for findSecrets: what docker was given and what went to the screen. Bytes as latin1. */
export const everyText = (h: Harness): Record<string, string> => {
  const { stdout, stderr } = h.screen();
  return { ...h.docker.given, stdout: stdout.toString('latin1'), stderr: stderr.toString('latin1') };
};

/** Every key of the project: the DEKs, the name key and the artifact keys made from the DEKs. */
export const everyKey = (keys: Keys): Buffer[] => [keys.nameKey, ...[...keys.deks.values()].flatMap((dek) => [dek, deriveArtifactKey(dek)])];

/** Presses Ctrl+C while the start-up sweep lists volumes, the last step before the login questions. */
export function interruptAtSweep(h: Harness): void {
  const run = h.docker.run.bind(h.docker);
  h.docker.run = async (args, input) => {
    if (args[0] === 'volume' && args[1] === 'ls') h.interrupt();
    return run(args, input);
  };
}

/** What was written to `stream` so far. */
function written(stream: PassThrough): () => Buffer {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks);
}

/** A prompter that counts the questions it is asked. */
export function countingPrompter(): { prompter: Prompter; asked: () => number } {
  let asked = 0;
  const answer = async () => {
    asked++;
    return 'x';
  };
  return { prompter: { line: answer, secret: answer, close: () => undefined }, asked: () => asked };
}

/** What the CLI had written to stderr when it asked its first question. */
export function errAtFirstQuestion(h: Harness): () => string | undefined {
  const { line, secret, close } = h.deps.prompter;
  let seen: string | undefined;
  const look = async () => {
    // One turn, so the last write has reached the stream's reader.
    await new Promise((r) => setImmediate(r));
    seen ??= h.err();
  };
  h.deps.prompter = {
    line: async (prompt, signal) => (await look(), line(prompt, signal)),
    secret: async (prompt, signal) => (await look(), secret(prompt, signal)),
    close,
  };
  return () => seen;
}

export async function harness(keys: Keys, tempDir: () => Promise<string>): Promise<Harness> {
  const clock = new FakeClock();
  const docker = new FakeDocker();
  const server = new FakeSbuildServer(PROJECT, keys, 2, () => clock.now());
  const guard = join(await tempDir(), 'sbuild-guard-linux-amd64');
  await writeFile(guard, 'not really a binary');
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const [out, err] = [written(stdout), written(stderr)];
  const onInterrupt: (() => void)[] = [];
  const deps: CommandDeps = {
    docker,
    client: server.client,
    prompter: answers(),
    clock,
    interrupts: { on: (cb) => onInterrupt.push(cb) },
    stdout,
    stderr,
    guardMount: async () => ({ kind: 'bind', source: guard }),
    helperImage: async () => 'sbuild-helper:0.1.0-000000000000',
    seccompProfile: () => SECCOMP_PROFILE,
    // As on Windows: no uid to hand the reports to.
    hostOwner: () => undefined,
  };
  return {
    deps,
    docker,
    server,
    clock,
    interrupt: () => onInterrupt.forEach((cb) => cb()),
    out: () => out().toString(),
    err: () => err().toString(),
    screen: () => ({ stdout: out(), stderr: err() }),
  };
}
