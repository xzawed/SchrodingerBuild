import { mkdir, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { deriveArtifactKey } from '@sbuild/crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { buildCommand, EXIT } from '../src/build-command.js';
import { MAX_DOCKERFILE_BYTES } from '../src/helper/frame.js';
import { watchOutput } from '../src/job.js';
import { PARTIAL_SWEEP_AGE_MS } from '../src/report-dir.js';
import { GUARD_PING_MS, SESSION_CHECK_MS } from '../src/timing.js';
import { PromptCancelled, terminalPrompter } from '../src/session.js';
import { answers, BUILD_DOCKERFILE, CONFIG, countingPrompter, errAtFirstQuestion, everyKey, everyText, harness, interruptAtSweep, makeClone, RUN_DOCKERFILE, SECCOMP_PROFILE } from './command-fixtures.js';
import type { ContainerContext } from './fake-docker.js';
import { cipherPath, PROJECT, openBundle, until, useTempDirs, win32, writeCipherTree } from './helper-fixtures.js';
import { findSecrets } from './secret-search.js';

// A file whose open never returns, as on a network folder that went away.
const stuck = vi.hoisted(() => ({ name: undefined as string | undefined, asked: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const hang = (path: unknown) => stuck.name !== undefined && String(path).endsWith(stuck.name) && (stuck.asked = true);
  const open: typeof actual.open = (path, ...rest) => (hang(path) ? new Promise(() => undefined) : actual.open(path, ...rest));
  const readFile = ((path, ...rest) => (hang(path) ? new Promise(() => undefined) : actual.readFile(path, ...rest))) as typeof actual.readFile;
  const realpath = ((path, ...rest) => (hang(path) ? new Promise(() => undefined) : (actual.realpath as (...a: unknown[]) => unknown)(path, ...rest))) as typeof actual.realpath;
  return { ...actual, open, readFile, realpath };
});
afterEach(() => {
  stuck.name = undefined;
  stuck.asked = false;
});

const tempDir = useTempDirs();
const zero = (b: Uint8Array) => b.every((x) => x === 0);
const BUNDLE_NAME = /^\d{8}T\d{6}Z-[0-9a-f]{8}\.sbx$/;
/** A folder link: a junction on Windows (no privilege needed), a symlink elsewhere. */
const linkFolder = (target: string, path: string) => symlink(target, path, win32 ? 'junction' : 'dir');

/** What the build in the example does: copy the source into out/app. */
async function compile(ctx: ContainerContext): Promise<number> {
  await mkdir(join(ctx.workdir, 'out'), { recursive: true });
  await writeFile(join(ctx.workdir, 'out', 'app'), 'compiled');
  return 0;
}

async function setup() {
  const { root, keys } = await makeClone(tempDir);
  const h = await harness(keys, tempDir);
  const outDir = join(await tempDir(), 'out');
  h.docker.onBuild = compile;
  return { root, keys, h, outDir, run: () => buildCommand({ cwd: root, outDir, rebuildEnv: false }, h.deps) };
}

const values = (args: string[], flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []));
const helperText = (h: Awaited<ReturnType<typeof setup>>['h']) => h.docker.helperInput.map((c) => c.toString('latin1')).join('');

describe('sbuild build', () => {
  test('builds in the design order and names the bundle <YYYYMMDDTHHMMSSZ>-<8 hex>.sbx', async () => {
    const { keys, h, outDir, run } = await setup();

    expect(await run()).toBe(EXIT.OK);

    expect(h.docker.calls).toEqual(['volume ls', 'volume create sbuild-build', 'spawn helper', 'build env', 'spawn build', 'volume rm sbuild-build']);
    expect(h.server.calls).toEqual(['POST /auth/login', `POST /projects/${PROJECT}/build-tokens`, 'POST /build-tokens/redeem', 'POST /auth/logout']);
    const files = await readdir(outDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(BUNDLE_NAME);
    expect(h.out()).toContain(join(await realpath(outDir), files[0]!));
    expect(h.docker.envBuilds).toEqual([BUILD_DOCKERFILE]);
    const { manifest, files: bytes } = await openBundle(join(outDir, files[0]!), deriveArtifactKey(keys.deks.get(2)!));
    expect(manifest).toMatchObject({
      target: 'api',
      files: [{ path: 'out/app', mode: 0o644, size: 8 }],
      run: { dockerfile: RUN_DOCKERFILE, command: ['./out/app', '--serve'], ports: [8080], env: { MODE: 'test' }, writable: [] },
    });
    expect(bytes[0]!.toString()).toBe('compiled');
    const build = h.docker.containers.get('build')!;
    expect(build.command).toEqual(['sh', '-c', 'mkdir -p out && cp src/main.txt out/app']);
    expect(build.args).toContain('/work/src/services/api');
    expect(build.mounts['/cache/x']).toMatch(/^sbuild-cache-0f6a1c2e-[0-9a-f]{12}$/);
  });

  test('the address of the server is on stderr before the first question, normalized', async () => {
    const { root, keys } = await makeClone(tempDir, { server: 'https://SBUILD.example.test:443/base/' });
    const h = await harness(keys, tempDir);
    h.docker.onBuild = compile;
    const seen = errAtFirstQuestion(h);

    await buildCommand({ cwd: root, outDir: join(await tempDir(), 'out'), rebuildEnv: false }, h.deps);

    expect(seen()).toBe('서버: https://sbuild.example.test/base\n');
    expect(h.err().match(/서버:/g)).toHaveLength(1);
    expect(h.out()).not.toContain('서버:');
  });

  // Seccomp plan Task 3.
  test('the helper and the build container both run with the seccomp profile', async () => {
    const { h, run } = await setup();
    expect(await run()).toBe(EXIT.OK);
    for (const kind of ['helper', 'build']) expect(h.docker.spawnArgs.get(kind), kind).toContain(`seccomp=${SECCOMP_PROFILE}`);
  });

  test('the keys go to the helper as bytes of its key frame and nowhere else', async () => {
    const { keys, h, run } = await setup();

    expect(await run()).toBe(EXIT.OK);

    expect(findSecrets(everyKey(keys), everyText(h))).toEqual(['helper stdin: bytes']);
  });

  test('zeroes the frame buffer and its key copies once the frame write completes', async () => {
    const { h, run } = await setup();

    expect(await run()).toBe(EXIT.OK);

    const frame = h.docker.helperInput[0]!;
    expect(frame.length).toBeGreaterThan(100);
    expect(zero(frame)).toBe(true);
    expect(h.server.handedOut.length).toBe(3);
    expect(h.server.handedOut.every(zero)).toBe(true);
  });

  test('pings the helper and the guards while the session lives', async () => {
    const { h, run } = await setup();
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    h.docker.onBuild = async (ctx) => {
      await done;
      return compile(ctx);
    };
    const result = run();
    await until(() => expect(h.docker.calls).toContain('spawn build'));

    await h.clock.advance(GUARD_PING_MS);
    await h.clock.advance(GUARD_PING_MS);

    expect(h.docker.containers.get('build')!.lines.filter((l) => l === 'ping')).toHaveLength(2);
    expect(helperText(h).match(/ping\n/g)?.length).toBeGreaterThanOrEqual(2);
    finish();
    expect(await result).toBe(EXIT.OK);
  });

  test('the start-up sweep removes an old partial bundle before login', async () => {
    const { h, outDir, run } = await setup();
    await mkdir(outDir);
    const names = { old: '20261128T110000Z-0123abcd.sbx.partial', young: '20261128T115500Z-0123abce.sbx.partial', bundle: '20261128T110000Z-0123abcf.sbx' };
    for (const [age, name] of Object.entries(names)) {
      await writeFile(join(outDir, name), 'x');
      const at = new Date(h.clock.now() - (age === 'young' ? 60_000 : PARTIAL_SWEEP_AGE_MS + 60_000));
      await utimes(join(outDir, name), at, at);
    }
    const seen: string[][] = [];
    const real = answers();
    h.deps.prompter = { ...real, line: async (q) => (seen.push(await readdir(outDir)), real.line(q)) };

    expect(await run()).toBe(EXIT.OK);

    expect(seen[0]!.sort()).toEqual([names.bundle, names.young]);
  });

  test("a failed build aborts the helper, removes the volume and returns the build's code", async () => {
    const { h, outDir, run } = await setup();
    h.docker.onBuild = async () => 3;

    expect(await run()).toBe(3);

    expect(helperText(h)).toContain('abort\n');
    expect(helperText(h)).not.toContain('seal ');
    expect(await readdir(outDir)).toEqual([]);
    expect(h.docker.calls.at(-1)).toBe('volume rm sbuild-build');
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test('a session that ends during the build stops the build, aborts the helper and removes the volume', async () => {
    const { h, run } = await setup();
    h.docker.onBuild = async (ctx) => {
      await ctx.stopped;
      return 143;
    };
    const result = run();
    await until(() => expect(h.docker.calls).toContain('spawn build'));

    h.server.revoked = true;
    await h.clock.advance(SESSION_CHECK_MS);

    expect(await result).toBe(EXIT.SESSION_ENDED);
    expect(h.docker.containers.get('build')!.lines).toContain('stop');
    expect(h.docker.calls).toContain('stop sbuild-build');
    expect(helperText(h)).toContain('abort\n');
    expect(h.docker.calls.at(-1)).toBe('volume rm sbuild-build');
    expect(h.err()).toContain('세션');
  });

  test('an interrupt in every phase removes the volume and closes the helper', async () => {
    type Setup = Awaited<ReturnType<typeof setup>>;
    // Each phase: how to hold the job there, and how to see that it got there.
    const phases: [string, (s: Setup) => void, (s: Setup) => void][] = [
      // The helper never gets its frame, so it is still "unpacking".
      ['unpacking', (s) => (s.h.docker.holdHelperInput = () => true), (s) => expect(s.h.docker.calls).toContain('build env')],
      ['env image', (s) => (s.h.docker.envBuildGate = new Promise(() => {})), (s) => expect(s.h.docker.calls).toContain('build env')],
      [
        'build',
        (s) =>
          (s.h.docker.onBuild = async (ctx) => {
            await ctx.stopped;
            return 143;
          }),
        (s) => expect(s.h.docker.calls).toContain('spawn build'),
      ],
      // The helper never gets `seal`, so the CLI waits for `sealed`.
      ['sealing', (s) => (s.h.docker.holdHelperInput = (text) => text.includes('seal ')), (s) => expect(helperText(s.h)).toContain('seal sha256:')],
    ];
    for (const [phase, hold, reached] of phases) {
      const s = await setup();
      hold(s);
      const result = s.run();
      await until(() => reached(s));

      s.h.interrupt();

      expect(await result, phase).toBe(EXIT.INTERRUPTED);
      expect(s.h.docker.removedVolumes, phase).toHaveLength(1);
      expect(s.h.docker.stdinEnded, phase).toContain('helper');
      expect(await readdir(s.outDir).catch(() => []), phase).toEqual([]);
      expect(s.h.server.calls.at(-1), phase).toBe('POST /auth/logout');
    }
  });

  test('a second interrupt exits at once and ends every docker stdin so the guards and the helper stop', async () => {
    const { h, run } = await setup();
    h.docker.stopHangs = true;
    h.docker.onBuild = () => new Promise<number>(() => {});
    const result = run();
    await until(() => expect(h.docker.calls).toContain('spawn build'));

    h.interrupt();
    h.interrupt();

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(h.docker.stdinEnded).toEqual(expect.arrayContaining(['build', 'helper']));
  });

  test('a redeem answer of the wrong purpose fails, and its keys are zeroed all the same', async () => {
    const { h, run } = await setup();
    h.server.swapPurpose = true;

    expect(await run()).toBe(EXIT.FAILED);

    expect(h.server.handedOut.length).toBeGreaterThan(0);
    expect(h.server.handedOut.every(zero)).toBe(true);
    expect(h.docker.calls.filter((c) => c.startsWith('spawn'))).toEqual([]);
  });

  test('an OTP of five digits exits 1, says so and sends no login', async () => {
    const { h, run } = await setup();
    const lines = ['dev@test.local', '12345'];
    h.deps.prompter = { line: async () => lines.shift()!, secret: async () => 'pw', close: () => undefined };

    expect(await run()).toBe(EXIT.FAILED);

    expect(h.err()).toContain('OTP는 숫자 6자리입니다');
    expect(h.server.calls).toEqual([]);
  });

  test('Ctrl+C at a login question exits 130 without an error text', async () => {
    const { h, run } = await setup();
    h.deps.prompter = {
      line: async () => 'dev@test.local',
      secret: async () => {
        throw new PromptCancelled();
      },
      close: () => undefined,
    };

    expect(await run()).toBe(EXIT.INTERRUPTED);

    expect(h.err()).not.toContain('예상하지 못한');
    expect(h.server.calls).toEqual([]);
  });

  test('a stdout that closes once the build is done (sbuild build | true) changes nothing and says nothing', async () => {
    const { h, run } = await setup();

    expect(await run()).toBe(EXIT.OK);
    h.deps.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));

    expect(h.err()).not.toContain('출력을 받는 쪽이 닫혀');
  });

  test('an output pipe that closed before the job (2>&1 | true during the helper build) ends it at once', async () => {
    const { h, run } = await setup();
    const { prompter, asked } = countingPrompter();
    h.deps.prompter = prompter;
    // What main.ts's watchOutput saw before the Job existed. Node's stdio streams stay undestroyed
    // after an EPIPE, so the Job cannot tell from the stream itself.
    const failed = watchOutput([h.deps.stdout, h.deps.stderr]);
    h.deps.stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    h.deps.outputFailed = failed;

    expect(await run()).toBe(EXIT.INTERRUPTED);

    expect(asked()).toBe(0);
    expect(h.server.calls).toEqual([]);
    expect(h.docker.calls.filter((c) => c.startsWith('spawn') || c.startsWith('volume create'))).toEqual([]);
  });

  test('Ctrl+C before the login questions exits 130 without asking them', async () => {
    const { h, run } = await setup();
    const { prompter, asked } = countingPrompter();
    h.deps.prompter = prompter;
    interruptAtSweep(h);

    expect(await run()).toBe(EXIT.INTERRUPTED);

    expect(asked()).toBe(0);
    expect(h.server.calls).toEqual([]);
    expect(h.docker.calls.filter((c) => c.startsWith('spawn') || c.startsWith('volume create'))).toEqual([]);
  });

  test('Ctrl+C at a login question on a piped stdin (no readline Ctrl+C) exits 130 at once', async () => {
    const { h, run } = await setup();
    let asked = false;
    h.deps.prompter = {
      // A pipe that never sends a line: only the process-level SIGINT can end the question.
      line: () => ((asked = true), new Promise<string>(() => {})),
      secret: () => new Promise<string>(() => {}),
      close: () => undefined,
    };
    const result = run();
    await until(() => expect(asked).toBe(true));

    h.interrupt();

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(h.server.calls).toEqual([]);
  });

  test('a second Ctrl+C while the login request hangs exits at once; the first lets it finish', async () => {
    const { h, run } = await setup();
    const client = h.deps.client;
    let requested = false;
    h.deps.client = (server) => {
      const c = client(server);
      c.login = () => ((requested = true), new Promise<never>(() => {}));
      return c;
    };
    let settled = false;
    const result = run().finally(() => (settled = true));
    await until(() => expect(requested).toBe(true));

    h.interrupt();
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    h.interrupt();

    expect(await result).toBe(EXIT.INTERRUPTED);
  });

  test('a volume docker refuses to create is reported and not removed', async () => {
    const { h, run } = await setup();
    h.docker.volumeCreateFails = true;

    expect(await run()).toBe(EXIT.FAILED);

    expect(h.err()).toContain('docker가 tmpfs 볼륨을 만들지 못했습니다');
    expect(h.err()).not.toContain('볼륨을 지우지 못했습니다');
    expect(h.docker.calls).not.toContain('volume rm sbuild-build');
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test('an interrupt while docker hangs on the volume still cleans up and logs out', async () => {
    const { h, run } = await setup();
    h.docker.volumeCreateGate = new Promise(() => {});
    const result = run();
    await until(() => expect(h.docker.calls).toContain('volume create sbuild-build'));

    h.interrupt();

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test('--rebuild-env builds the environment image again although its tag exists', async () => {
    const { root, h, outDir } = await setup();
    expect(await buildCommand({ cwd: root, outDir, rebuildEnv: false }, h.deps)).toBe(EXIT.OK);
    h.deps.prompter = answers();
    expect(await buildCommand({ cwd: root, outDir, rebuildEnv: false }, h.deps)).toBe(EXIT.OK);
    expect(h.docker.envBuilds).toHaveLength(1);
    h.deps.prompter = answers();

    expect(await buildCommand({ cwd: root, outDir, rebuildEnv: true }, h.deps)).toBe(EXIT.OK);

    expect(h.docker.envBuilds).toHaveLength(2);
  });

  test('an environment image that declares a volume the build does not mount is refused, each time', async () => {
    const { h, outDir, run } = await setup();
    h.docker.envVolumes = ['/cache/x', '/var/lib/tool'];

    for (const time of ['just built', 'already there']) {
      h.docker.calls.length = 0;
      h.deps.prompter = answers();

      expect(await run(), time).toBe(EXIT.FAILED);

      expect(h.docker.calls, time).not.toContain('spawn build');
      expect(h.docker.calls.at(-1), time).toBe('volume rm sbuild-build');
      expect(h.server.calls.at(-1), time).toBe('POST /auth/logout');
    }
    expect(h.docker.envBuilds).toHaveLength(1);
    expect(h.err()).toContain('sbuild: 환경 이미지가 선언한 볼륨(VOLUME)');
    expect(h.err()).not.toContain('/var/lib/tool');
    expect(helperText(h)).not.toContain('seal ');
    expect(await readdir(outDir)).toEqual([]);
  });

  test("an environment image whose volumes are the target's caches and writable paths builds", async () => {
    const { root, keys } = await makeClone(tempDir, { config: CONFIG.replace('caches: [/cache/x]', 'caches: [/cache/x]\n      writable: [/var/lib/tool]') });
    const h = await harness(keys, tempDir);
    h.docker.onBuild = compile;
    h.docker.envVolumes = ['/cache/x/', '/var/lib/tool', '/root'];

    expect(await buildCommand({ cwd: root, outDir: join(await tempDir(), 'out'), rebuildEnv: false }, h.deps)).toBe(EXIT.OK);

    expect(values(h.docker.spawnArgs.get('build')!, '--tmpfs')).toContain('/var/lib/tool:exec');
  });

  test('an output folder inside the clone is refused before login', async () => {
    const { root, h } = await setup();
    // Through a folder link too (a junction on Windows), and a Windows temp folder can be an 8.3 name (RUNNER~1).
    const alias = join(await tempDir(), 'alias');
    await linkFolder(root, alias);
    const before = await readdir(root);

    // `..out` is a name, not a step up.
    for (const outDir of [join(root, 'sbuild-out'), join(root, '..out'), join(alias, 'sbuild-out')]) {
      expect(await buildCommand({ cwd: root, outDir, rebuildEnv: false }, h.deps), outDir).toBe(EXIT.USAGE);
    }

    expect(await readdir(root)).toEqual(before);
    expect(h.server.calls).toEqual([]);
    expect(h.docker.calls).toEqual([]);
  });

  test('an output folder that cannot be made (a file is there) exits 2 before login', async () => {
    const { root, h } = await setup();
    const { prompter, asked } = countingPrompter();
    h.deps.prompter = prompter;
    const file = join(await tempDir(), 'a-file');
    await writeFile(file, 'x');

    for (const outDir of [file, join(file, 'below')]) {
      expect(await buildCommand({ cwd: root, outDir, rebuildEnv: false }, h.deps), outDir).toBe(EXIT.USAGE);
    }

    expect(asked()).toBe(0);
    expect(h.server.calls).toEqual([]);
    expect(h.docker.calls).toEqual([]);
    expect(h.err()).toContain('출력 폴더');
    expect(h.err()).not.toContain('예상하지 못한');
    expect(await readFile(file, 'utf8')).toBe('x');
  });

  test('an output folder replaced while the helper image is made exits 2 before the questions and the sweep', async () => {
    for (const swap of ['file', 'link'] as const) {
      const { root, h, outDir, run } = await setup();
      const { prompter, asked } = countingPrompter();
      h.deps.prompter = prompter;
      const partial = join(root, '20261128T110000Z-0123abcd.sbx.partial');
      await writeFile(partial, 'x');
      const old = new Date(h.clock.now() - PARTIAL_SWEEP_AGE_MS - 60_000);
      await utimes(partial, old, old);
      const helperImage = h.deps.helperImage;
      h.deps.helperImage = async (signal) => {
        await rm(outDir, { recursive: true });
        await (swap === 'file' ? writeFile(outDir, 'x') : linkFolder(root, outDir));
        return helperImage(signal);
      };

      expect(await run(), swap).toBe(EXIT.USAGE);

      expect(asked(), swap).toBe(0);
      expect(h.server.calls, swap).toEqual([]);
      expect(h.err(), swap).toContain(swap === 'file' ? '출력 폴더가 없거나 폴더가 아닙니다' : '출력 폴더는 클론 밖이어야 합니다');
      expect(await readdir(root), swap).toContain(basename(partial));
    }
  });

  test('an output folder replaced by a link into the clone before the helper exits 2', async () => {
    const { root, h, outDir, run } = await setup();
    const before = await readdir(root);
    const docker = h.docker.run.bind(h.docker);
    h.docker.run = async (args, input) => {
      if (args[0] === 'volume' && args[1] === 'create') {
        await rename(outDir, `${outDir}-moved`);
        await linkFolder(root, outDir);
      }
      return docker(args, input);
    };

    expect(await run()).toBe(EXIT.USAGE);

    expect(h.docker.calls.filter((c) => c.startsWith('spawn'))).toEqual([]);
    expect(h.err()).toContain('출력 폴더는 클론 밖이어야 합니다');
    expect(h.docker.calls.at(-1)).toBe('volume rm sbuild-build');
    expect(await readdir(root)).toEqual(before);
  });

  test('a run Dockerfile over its limit is refused by name before a volume is made, and one at the limit is sealed', async () => {
    const at = 'FROM alpine:3.20\n'.padEnd(MAX_DOCKERFILE_BYTES, '#');
    const { root, keys, h, outDir, run } = await setup();
    await writeCipherTree(root, keys, { 'services/api/run.Dockerfile': at }, { version: 2 });
    expect(await run()).toBe(EXIT.OK);

    const over = await setup();
    await writeCipherTree(over.root, over.keys, { 'services/api/run.Dockerfile': `${at}#` }, { version: 2 });

    expect(await over.run()).toBe(EXIT.USAGE);

    expect(over.h.err()).toContain('run.dockerfile');
    expect(over.h.err()).toContain('64 KiB');
    expect(over.h.docker.calls).toEqual(['volume ls']);
    expect(over.h.server.calls.at(-1)).toBe('POST /auth/logout');
    expect(await readdir(outDir)).toHaveLength(1);
    expect(h.err()).not.toContain('run.dockerfile');
  });

  test('Ctrl+C ends the command while a file of the clone does not answer', async () => {
    const { root, keys, h, run } = await setup();
    stuck.name = basename(cipherPath(root, keys, 'schrodinger.yml'));

    const code = run();
    await until(() => expect(stuck.asked).toBe(true));
    h.interrupt();

    expect(await code).toBe(EXIT.INTERRUPTED);
    expect(h.docker.calls).toEqual(['volume ls']);
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test('Ctrl+C ends the command while the output folder does not answer, before the login and before the helper', async () => {
    for (const at of ['helperImage', 'volume'] as const) {
      const { h, outDir, run } = await setup();
      const stick = () => (stuck.name = basename(outDir));
      const [helperImage, docker] = [h.deps.helperImage, h.docker.run.bind(h.docker)];
      if (at === 'helperImage') h.deps.helperImage = async (signal) => (stick(), helperImage(signal));
      else h.docker.run = async (args, input) => (args[0] === 'volume' && args[1] === 'create' && stick(), docker(args, input));

      const code = run();
      await until(() => expect(stuck.asked).toBe(true));
      h.interrupt();

      expect(await code, at).toBe(EXIT.INTERRUPTED);
      expect(h.docker.calls.filter((c) => c.startsWith('spawn')), at).toEqual([]);
      expect(h.server.calls.at(-1), at).toBe(at === 'helperImage' ? undefined : 'POST /auth/logout');
      [stuck.name, stuck.asked] = [undefined, false];
    }
  });

  test('a stdin that ends before the three answers exits 1 with its own message and sends no login', async () => {
    const { h, run } = await setup();
    const input = new PassThrough();
    input.end('dev@test.local\npw\n');
    h.deps.prompter = terminalPrompter(input as unknown as NodeJS.ReadStream, new PassThrough() as unknown as NodeJS.WriteStream);

    expect(await run()).toBe(EXIT.FAILED);

    expect(h.server.calls).toEqual([]);
    expect(h.err()).toContain('입력이 끝나');
    expect(h.err()).not.toContain('예상하지 못한');
  });

  test('a missing bind source is refused before docker run', async () => {
    const { h, run } = await setup();
    const missing = join(await tempDir(), 'no-guard-here');
    h.deps.guardMount = async () => ({ kind: 'bind', source: missing });

    expect(await run()).toBe(EXIT.FAILED);

    expect(h.docker.calls.filter((c) => c.startsWith('spawn'))).toEqual([]);
    expect(h.server.calls).toEqual([]);
  });

  test('an unknown target name is refused, and a single target needs no name', async () => {
    const { root, h, outDir } = await setup();

    expect(await buildCommand({ cwd: root, target: 'web', outDir, rebuildEnv: false }, h.deps)).toBe(EXIT.USAGE);

    expect(h.err()).toContain('api');
    expect(h.docker.calls.filter((c) => c.startsWith('spawn'))).toEqual([]);
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });
});
