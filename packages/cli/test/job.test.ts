import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { buildCommand, EXIT } from '../src/build-command.js';
import { sweep } from '../src/cleanup.js';
import type { DockerPort } from '../src/docker.js';
import { Job, signalInterrupts, watchOutput, type CommandDeps } from '../src/job.js';
import { runCommand } from '../src/run-command.js';
import { testCommand } from '../src/test-command.js';
import { CONFIG, harness, makeBundle, makeClone } from './command-fixtures.js';
import { until, useTempDirs } from './helper-fixtures.js';

const tempDir = useTempDirs();

test.each(['SIGINT', 'SIGTERM'])('%s cleans up like the first Ctrl+C, for build, test and run', async (signal) => {
  const { root, keys } = await makeClone(tempDir, { config: `${CONFIG}    test:\n      command: [go, test]\n` });
  const bundlePath = await makeBundle(tempDir, keys);
  const outDir = await tempDir();
  const common = { cwd: root, rebuildEnv: false };
  const commands = {
    build: (deps: CommandDeps) => buildCommand({ ...common, outDir }, deps),
    test: (deps: CommandDeps) => testCommand({ ...common, outDir }, deps),
    run: (deps: CommandDeps) => runCommand({ ...common, bundlePath, publish: [], env: {}, fileEnv: {}, networks: [], dataVolumes: [], args: [] }, deps),
  };
  for (const [name, command] of Object.entries(commands)) {
    const h = await harness(keys, tempDir);
    const process = new EventEmitter();
    h.deps.interrupts = signalInterrupts(process);
    const kind = name === 'run' ? 'app' : 'build';
    h.docker.onBuild = h.docker.onApp;
    const result = command(h.deps);
    await until(() => expect(h.docker.calls).toContain(`spawn ${kind}`));

    process.emit(signal);

    expect(await result, name).toBe(EXIT.INTERRUPTED);
    expect(h.docker.containers.get(kind)!.lines, name).toContain('stop');
    expect(h.docker.calls.at(-1), name).toMatch(/^volume rm sbuild-/);
    expect(h.server.calls.at(-1), name).toBe('POST /auth/logout');
  }
});

test("a volume is labelled with the time it is made, so another CLI's sweep leaves it alone after a slow login", async () => {
  const { keys } = await makeClone(tempDir);
  const h = await harness(keys, tempDir);
  const created: string[][] = [];
  const run = h.docker.run.bind(h.docker);
  h.docker.run = async (args, input) => {
    if (args[0] === 'volume' && args[1] === 'create') created.push(args);
    return run(args, input);
  };
  const job = new Job(h.deps, PROJECT);
  await h.clock.advance(660_000);

  const name = await job.createVolume('build', 64 * 1024 * 1024);

  const labels = Object.fromEntries(created[0]!.flatMap((a, i, all) => (all[i - 1] === '--label' ? [a.split('=') as [string, string]] : [])));
  expect(labels['io.sbuild.created']).toBe(String(Math.floor(h.clock.now() / 1000)));
  const removed: string[] = [];
  const other: DockerPort = {
    async run(args) {
      if (args[1] === 'ls') return { code: 0, stdout: `${name}\n`, stderr: '' };
      if (args[1] === 'inspect') return { code: 0, stdout: JSON.stringify([{ Name: name, Labels: labels }]), stderr: '' };
      if (args[1] === 'rm') removed.push(name);
      return { code: 0, stdout: '', stderr: '' };
    },
    spawn() {
      throw new Error('no');
    },
  };
  expect(await sweep(other, PROJECT, Math.floor(h.clock.now() / 1000))).toEqual({ removed: 0 });
  // The same volume 601 s later is an old one.
  expect(await sweep(other, PROJECT, Math.floor(h.clock.now() / 1000) + 601)).toEqual({ removed: 1 });
  expect(removed).toEqual([name]);
});

test('watchOutput keeps a stdout or stderr error from throwing and remembers it', () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const failed = watchOutput([stdout, stderr]);
  expect(failed()).toBe(false);

  // Without a listener, emitting 'error' throws: that is the crash on an unhandled EPIPE.
  expect(() => stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();

  expect(failed()).toBe(true);
});

const PROJECT = '0f6a1c2e-1111-4222-8333-444455556666';

/** A job whose helper stdout the test writes itself, chunk by chunk. */
function jobWithHelperStdout() {
  const stdout = new PassThrough();
  const deps = {
    clock: { now: () => 0, setTimeout: () => () => undefined },
    interrupts: { on: () => undefined },
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    docker: {
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
      spawn: () => ({ stdin: new PassThrough(), stdout, exit: new Promise<number>(() => {}) }),
    },
  } as unknown as CommandDeps;
  const job = new Job(deps, PROJECT);
  job.spawn('helper', []);
  return { job, stdout };
}

test('a helper event split inside a multi-byte character arrives intact', async () => {
  const { job, stdout } = jobWithHelperStdout();
  // The unseal `ready` event carries the run section (env, command, Dockerfile) as text.
  const line = Buffer.from(`${JSON.stringify({ event: 'ready', run: { env: { GREETING: '안녕' } } })}\n`, 'utf8');
  const cut = line.indexOf(Buffer.from('안', 'utf8')) + 1;
  stdout.write(line.subarray(0, cut));
  stdout.write(line.subarray(cut));

  const event = await job.helperEvent('ready');

  expect((event.run as { env: Record<string, string> }).env.GREETING).toBe('안녕');
});
