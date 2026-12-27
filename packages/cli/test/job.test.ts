import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { buildCommand, EXIT } from '../src/build-command.js';
import { sweep } from '../src/cleanup.js';
import type { DockerPort } from '../src/docker.js';
import { Job, signalInterrupts, watchOutput, type CommandDeps } from '../src/job.js';
import { runCommand } from '../src/run-command.js';
import { testCommand } from '../src/test-command.js';
import { SESSION_CHECK_MS } from '../src/timing.js';
import { CONFIG, countingPrompter, harness, makeBundle, makeClone } from './command-fixtures.js';
import { until, useTempDirs, type Keys } from './helper-fixtures.js';

const tempDir = useTempDirs();

/** The three commands on one clone with a `test` section, and the clone's keys. */
async function threeCommands(): Promise<{ keys: Keys; commands: [string, (deps: CommandDeps) => Promise<number>][] }> {
  const { root, keys } = await makeClone(tempDir, { config: `${CONFIG}    test:\n      command: [go, test]\n` });
  const bundlePath = await makeBundle(tempDir, keys);
  const outDir = await tempDir();
  const common = { cwd: root, rebuildEnv: false };
  return {
    keys,
    commands: [
      ['build', (deps) => buildCommand({ ...common, outDir }, deps)],
      ['test', (deps) => testCommand({ ...common, outDir }, deps)],
      ['run', (deps) => runCommand({ ...common, bundlePath, publish: [], env: {}, networks: [], dataVolumes: [], args: [] }, deps)],
    ],
  };
}

test.each(['SIGINT', 'SIGTERM'])('%s cleans up like the first Ctrl+C, for build, test and run', async (signal) => {
  const { keys, commands } = await threeCommands();
  for (const [name, command] of commands) {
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

test('the first Ctrl+C ends a running environment image build at once, for build, test and run', async () => {
  const { keys, commands } = await threeCommands();
  for (const [name, command] of commands) {
    const h = await harness(keys, tempDir);
    h.docker.envBuildGate = new Promise(() => {});
    const result = command(h.deps);
    await until(() => expect(h.docker.calls).toContain('build env'));

    h.interrupt();
    expect(h.docker.endedBuilds, name).toEqual(['env']);

    expect(await result, name).toBe(EXIT.INTERRUPTED);
    expect(h.docker.calls.at(-1), name).toMatch(/^volume rm sbuild-/);
    expect(h.server.calls.at(-1), name).toBe('POST /auth/logout');
    expect(h.err(), name).not.toContain('sbuild: ');
  }
});

test('the end of the session and a closed output end the environment image build too', async () => {
  const { keys, commands } = await threeCommands();
  for (const [name, command] of commands) {
    for (const [why, code] of [
      ['session', EXIT.SESSION_ENDED],
      ['output', EXIT.INTERRUPTED],
    ] as const) {
      const h = await harness(keys, tempDir);
      h.docker.envBuildGate = new Promise(() => {});
      const result = command(h.deps);
      await until(() => expect(h.docker.calls).toContain('build env'));

      if (why === 'output') h.deps.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      else {
        h.server.revoked = true;
        await h.clock.advance(SESSION_CHECK_MS);
      }

      expect(await result, `${name} ${why}`).toBe(code);
      expect(h.docker.endedBuilds, `${name} ${why}`).toEqual(['env']);
      expect(h.docker.calls.at(-1), `${name} ${why}`).toMatch(/^volume rm sbuild-/);
    }
  }
});

test('Ctrl+C while the helper image is built ends that build and exits 130 before any question', async () => {
  const { keys, commands } = await threeCommands();
  for (const [name, command] of commands) {
    const h = await harness(keys, tempDir);
    const { prompter, asked } = countingPrompter();
    h.deps.prompter = prompter;
    let ended = false;
    let building = false;
    h.deps.helperImage = (signal) =>
      new Promise((_, reject) => {
        building = true;
        signal?.addEventListener('abort', () => {
          ended = true;
          reject(signal.reason);
        });
      });
    const result = command(h.deps);
    await until(() => expect(building).toBe(true));

    h.interrupt();
    expect(ended, name).toBe(true);

    expect(await result, name).toBe(EXIT.INTERRUPTED);
    expect(h.err(), name).toBe('\n중단합니다. 정리하는 중입니다(한 번 더 누르면 바로 끝냅니다).\n');
    expect(asked(), name).toBe(0);
    expect(h.docker.calls, name).toEqual([]);
    expect(h.server.calls, name).toEqual([]);
  }
});

test('a second Ctrl+C does not wait for the helper image build to end', async () => {
  const { keys, commands } = await threeCommands();
  for (const [name, command] of commands) {
    const h = await harness(keys, tempDir);
    let building = false;
    h.deps.helperImage = () => ((building = true), new Promise(() => {}));
    const result = command(h.deps);
    await until(() => expect(building).toBe(true));

    h.interrupt();
    h.interrupt();

    expect(await result, name).toBe(EXIT.INTERRUPTED);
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
