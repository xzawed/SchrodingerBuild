import { lstat, mkdir, readdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { EXIT } from '../src/build-command.js';
import { decodeFrame, type TestFrame } from '../src/helper/frame.js';
import { PARTIAL_SWEEP_AGE_MS } from '../src/report-dir.js';
import { reportsDirName, testCommand } from '../src/test-command.js';
import { SESSION_CHECK_MS } from '../src/timing.js';
import { answers, countingPrompter, errAtFirstQuestion, everyKey, everyText, harness, makeClone, SERVER, type Harness } from './command-fixtures.js';
import { parseMount, type ContainerContext } from './fake-docker.js';
import { cipherPath, listFiles, until, useTempDirs, win32, writeFiles } from './helper-fixtures.js';
import { findSecrets } from './secret-search.js';

// A file whose open never returns, as on a network folder that went away.
const stuck = vi.hoisted(() => ({ name: undefined as string | undefined, asked: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const hang = (path: unknown) => stuck.name !== undefined && String(path).endsWith(stuck.name) && (stuck.asked = true);
  const open: typeof actual.open = (path, ...rest) => (hang(path) ? new Promise(() => undefined) : actual.open(path, ...rest));
  const realpath = ((path, ...rest) => (hang(path) ? new Promise(() => undefined) : (actual.realpath as (...a: unknown[]) => unknown)(path, ...rest))) as typeof actual.realpath;
  return { ...actual, open, realpath };
});
afterEach(() => {
  stuck.name = undefined;
  stuck.asked = false;
});

const tempDir = useTempDirs();
const REPORTS = /^\d{8}T\d{6}Z-[0-9a-f]{8}\.reports$/;

const TEST_CONFIG = (test: string) => `devImage: go
targets:
  api:
    dir: services/api
    build:
      dockerfile: build.Dockerfile
      command: [make]
      artifacts: [out/app]
    run:
      dockerfile: run.Dockerfile
      command: [./out/app]
${test}`;
const WITH_REPORTS = TEST_CONFIG(`    test:
      command: [go, test, ./...]
      reports: [out/*.xml, coverage]
`);

const linkFolder = (target: string, path: string) => symlink(target, path, win32 ? 'junction' : 'dir');
const eperm = () => Object.assign(new Error('EPERM'), { code: 'EPERM' });

/** A test container that writes these reports under the target's dir and exits with `code`. */
function testRun(code: number, files: Record<string, string> = {}): (ctx: ContainerContext) => Promise<number> {
  return async (ctx) => {
    await writeFiles(ctx.workdir, files);
    return code;
  };
}
const BOTH = { 'out/r.xml': '<r/>', 'coverage/index.html': 'cov' };

type Commit = Parameters<typeof testCommand>[0]['commit'];

async function setup(config = WITH_REPORTS, commit?: Commit) {
  const { root, keys } = await makeClone(tempDir, { config });
  const h = await harness(keys, tempDir);
  const outDir = join(await tempDir(), 'out');
  h.docker.onBuild = testRun(0, BOTH);
  const run = (extra: Partial<Parameters<typeof testCommand>[0]> = {}) => testCommand({ cwd: root, outDir, rebuildEnv: false, commit, ...extra }, h.deps);
  return { root, keys, h, outDir, run };
}

const helperText = (h: Harness) => h.docker.helperInput.map((c) => c.toString('latin1')).join('');
const reportsMount = (h: Harness) => {
  const args = h.docker.spawnArgs.get('helper')!;
  const specs = args.flatMap((a, i) => (a === '--mount' ? [parseMount(args[i + 1]!)] : []));
  return specs.find((m) => m.target === '/reports')!.source!;
};

describe('sbuild test', () => {
  test('the address of the server is on stderr before the first question', async () => {
    const { h, run } = await setup();
    const seen = errAtFirstQuestion(h);

    expect(await run()).toBe(EXIT.OK);

    expect(seen()).toBe(`서버: ${SERVER}\n`);
  });

  test('an environment image that declares a volume the test container does not mount is refused', async () => {
    const { h, outDir, run } = await setup();
    h.docker.envVolumes = ['/root/.m2'];

    expect(await run()).toBe(EXIT.FAILED);

    expect(h.docker.calls).not.toContain('spawn build');
    expect(h.docker.calls.at(-1)).toBe('volume rm sbuild-build');
    expect(h.err()).toContain('sbuild: 환경 이미지가 선언한 볼륨(VOLUME)');
    expect(h.err()).not.toContain('/root/.m2');
    expect(await readdir(outDir)).toEqual([]);
  });

  test("declared volumes at the target's writable and cache paths are mounted in the test container", async () => {
    const { h, run } = await setup(
      WITH_REPORTS.replace('      artifacts: [out/app]\n', '      artifacts: [out/app]\n      caches: [/cache/x]\n      writable: [/var/lib/tool]\n'),
    );
    h.docker.envVolumes = ['/cache/x', '/var/lib/tool'];

    expect(await run()).toBe(EXIT.OK);

    const args = h.docker.spawnArgs.get('build')!;
    expect(args.filter((a, i) => args[i - 1] === '--tmpfs' && a.startsWith('/var/lib/tool:'))).toHaveLength(1);
    const cache = args.flatMap((a, i) => (a === '--mount' ? [parseMount(args[i + 1]!)] : [])).find((m) => m.target === '/cache/x');
    expect(cache?.source).toMatch(/^sbuild-/);
  });

  test('a passing test with reports exits 0 and commits one <UTC>-<8 hex>.reports with the helper\'s counts', async () => {
    const { h, outDir, run } = await setup();

    expect(await run()).toBe(EXIT.OK);

    const names = await readdir(outDir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(REPORTS);
    expect(await listFiles(join(outDir, names[0]!))).toEqual(['coverage/index.html', 'out/r.xml']);
    expect(await readFile(join(outDir, names[0]!, 'out', 'r.xml'), 'utf8')).toBe('<r/>');
    expect(h.out()).toContain(`리포트: ${join(reportsMount(h), names[0]!)} (파일 2개, 7바이트)`);
    expect(helperText(h)).toMatch(/export strict \d{8}T\d{6}Z-[0-9a-f]{8}\n/);
    expect(h.docker.calls).toEqual(['volume ls', 'volume create sbuild-build', 'spawn helper', 'build env', 'spawn build', 'volume rm sbuild-build']);
    expect(h.docker.containers.get('build')!.command).toEqual(['go', 'test', './...']);
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test('a failing test exports partially and exits with its code, naming missing patterns by number', async () => {
    const { h, outDir, run } = await setup();
    h.docker.onBuild = testRun(1, { 'out/r.xml': '<r/>' });

    expect(await run()).toBe(1);

    expect(helperText(h)).toMatch(/export partial /);
    const names = await readdir(outDir);
    expect(names).toHaveLength(1);
    expect(await listFiles(join(outDir, names[0]!))).toEqual(['out/r.xml']);
    expect(h.err()).toContain('리포트 패턴에 맞는 파일이 없어 건너뜀: reports[1]');
    expect(h.err()).toContain('시험이 실패했습니다(종료 코드 1)');
  });

  test('a test that fails before writing reports exits with its code and makes no folder', async () => {
    const { h, outDir, run } = await setup();
    h.docker.onBuild = testRun(127);

    expect(await run()).toBe(127);

    expect(await readdir(outDir)).toEqual([]);
    expect(h.err()).toContain('리포트 패턴에 맞는 파일이 없어 건너뜀: reports[0], reports[1]');
    expect(h.out()).not.toContain('리포트:');
  });

  test('a passing test whose pattern misses exits 1 with NO_MATCH and leaves nothing', async () => {
    const { h, outDir, run } = await setup();
    h.docker.onBuild = testRun(0, { 'out/r.xml': '<r/>' });

    expect(await run()).toBe(EXIT.FAILED);

    expect(await readdir(outDir)).toEqual([]);
    expect(h.err()).toContain('리포트 패턴에 맞는 파일이 없습니다: reports[1]');
    expect(h.err()).toContain('리포트를 꺼내지 못했습니다');
    expect(h.err()).not.toMatch(/artifacts|결과물/);
  });

  test("a filtered report fails the export: 1 after a passing test, the test's code after a failing one", async () => {
    for (const [code, expected] of [
      [0, EXIT.FAILED],
      [4, 4],
    ] as const) {
      const { h, outDir, run } = await setup();
      // A copy of a decrypted source file.
      h.docker.onBuild = testRun(code, { 'out/r.xml': 'the source of the app', 'coverage/index.html': 'cov' });

      expect(await run(), String(code)).toBe(expected);

      expect(await readdir(outDir)).toEqual([]);
      expect(h.err()).toContain('리포트가 소스 파일과 내용이 같습니다: reports[0]');
      expect(h.err()).toContain('리포트를 꺼내지 못했습니다');
    }
  });

  test('an outside docker stop (143) still exports partially', async () => {
    const { h, outDir, run } = await setup();
    h.docker.onBuild = testRun(143, { 'out/r.xml': '<r/>' });

    expect(await run()).toBe(143);

    expect(helperText(h)).toMatch(/export partial /);
    expect(await readdir(outDir)).toHaveLength(1);
  });

  test("Ctrl+C during the test exits 130 and sends no export, though the guard's own stop ends with 143", async () => {
    const { h, outDir, run } = await setup();
    h.docker.onBuild = async (ctx) => {
      await writeFiles(ctx.workdir, BOTH);
      await ctx.stopped;
      return 143;
    };
    const result = run();
    await until(() => expect(h.docker.calls).toContain('spawn build'));

    h.interrupt();

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(helperText(h)).not.toContain('export ');
    expect(helperText(h)).toContain('abort\n');
    expect(await readdir(outDir)).toEqual([]);
    expect(h.docker.calls.at(-1)).toBe('volume rm sbuild-build');
  });

  test('a session that ends during the test exits 3 and sends no export', async () => {
    const { h, outDir, run } = await setup();
    h.docker.onBuild = async (ctx) => {
      await writeFiles(ctx.workdir, BOTH);
      await ctx.stopped;
      return 143;
    };
    const result = run();
    await until(() => expect(h.docker.calls).toContain('spawn build'));

    h.server.revoked = true;
    await h.clock.advance(SESSION_CHECK_MS);

    expect(await result).toBe(EXIT.SESSION_ENDED);
    expect(helperText(h)).not.toContain('export ');
    expect(await readdir(outDir)).toEqual([]);
  });

  test('an exported event read after the cancel does not commit and the partial folder is removed', async () => {
    const { h, outDir, run } = await setup();
    // A helper that writes the partial folder and sends exported, then waits for its stdin to end.
    h.docker.helperOverride = async (stdin, stdout) => {
      let text = '';
      let readySent = false;
      await new Promise<void>((resolve) => {
        stdin.on('data', (d: Buffer) => {
          if (!readySent) {
            readySent = true;
            stdout.write('{"event":"ready","files":1,"bytes":1,"skipped":0}\n');
          }
          text += d.toString('latin1');
          const m = /export strict (\S+)\n/.exec(text);
          if (m === null || text.includes('#done')) return;
          text += '#done';
          void writeFiles(join(reportsMount(h), `${m[1]}.reports.partial`), { 'out/r.xml': 'r' }).then(() => {
            stdout.write('{"event":"exported","files":1,"bytes":1,"missing":[]}\n');
            // Ctrl+C lands while the CLI waits for this helper to end.
            h.interrupt();
          });
        });
        stdin.on('end', () => resolve());
      });
      return 0;
    };

    expect(await run()).toBe(EXIT.INTERRUPTED);

    expect(await readdir(outDir)).toEqual([]);
    expect(h.out()).not.toContain('리포트:');
  });

  test("a rename that never succeeds fails the export: 1 after a passing test, the test's code after a failing one, and no folder is left", async () => {
    for (const [code, expected] of [
      [0, EXIT.FAILED],
      [6, 6],
    ] as const) {
      let t = 0;
      const { h, outDir, run } = await setup(WITH_REPORTS, {
        rename: async () => {
          throw eperm();
        },
        sleep: async () => undefined,
        now: () => (t += 30_000),
      });
      h.docker.onBuild = testRun(code, BOTH);

      expect(await run(), String(code)).toBe(expected);

      expect(await readdir(outDir)).toEqual([]);
      expect(h.err()).toContain('리포트를 꺼내지 못했습니다');
    }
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

  test('a second Ctrl+C ends at once', async () => {
    const { h, run } = await setup();
    h.docker.stopHangs = true;
    h.docker.onBuild = () => new Promise<number>(() => {});
    const result = run();
    await until(() => expect(h.docker.calls).toContain('spawn build'));

    h.interrupt();
    h.interrupt();

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(h.docker.stdinEnded).toEqual(expect.arrayContaining(['build', 'helper']));

    // And while the commit retries: the second press does not wait for its budget.
    let renamed!: () => void;
    const tried = new Promise<void>((r) => (renamed = r));
    const committing = await setup(WITH_REPORTS, {
      rename: async () => {
        renamed();
        throw eperm();
      },
      sleep: () => new Promise<void>(() => {}),
      now: () => 0,
    });
    const pending = committing.run();
    await tried;
    committing.h.interrupt();
    committing.h.interrupt();
    expect(await pending).toBe(EXIT.INTERRUPTED);
  });

  test('a committed report stays after a later Ctrl+C', async () => {
    let interrupt!: () => void;
    const { h, outDir, run } = await setup(WITH_REPORTS, {
      rename: async (from, to) => {
        await rename(from, to);
        interrupt();
      },
    });
    interrupt = () => h.interrupt();

    expect(await run()).toBe(EXIT.OK);

    const names = await readdir(outDir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(REPORTS);
    expect(await listFiles(join(outDir, names[0]!))).toEqual(['coverage/index.html', 'out/r.xml']);
  });

  test('a target without test exits 2 before any volume is made', async () => {
    const { h, run } = await setup(TEST_CONFIG(''));

    expect(await run()).toBe(EXIT.USAGE);

    expect(h.err()).toContain('대상 api에 test 절이 없습니다');
    expect(h.docker.calls).toEqual(['volume ls']);
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test("no reports: the helper gets abort and the code is the test's", async () => {
    const { h, outDir, run } = await setup(
      TEST_CONFIG(`    test:
      command: [go, test]
`),
    );
    h.docker.onBuild = testRun(5);

    expect(await run()).toBe(5);

    expect(helperText(h)).not.toContain('export ');
    expect(helperText(h)).toContain('abort\n');
    expect(await readdir(outDir)).toEqual([]);
  });

  test('an output folder that cannot be made (a file is there) exits 2 before login', async () => {
    const { root, h } = await setup();
    const { prompter, asked } = countingPrompter();
    h.deps.prompter = prompter;
    const file = join(await tempDir(), 'a-file');
    await writeFile(file, 'x');

    expect(await testCommand({ cwd: root, outDir: file, rebuildEnv: false }, h.deps)).toBe(EXIT.USAGE);

    expect(asked()).toBe(0);
    expect(h.server.calls).toEqual([]);
    expect(h.docker.calls).toEqual([]);
    expect(h.err()).toContain('출력 폴더를 만들 수 없습니다');
    expect(await readFile(file, 'utf8')).toBe('x');
  });

  test('a reports folder inside the clone through a link exits 2 before login', async () => {
    const { root, h } = await setup();
    const { prompter, asked } = countingPrompter();
    h.deps.prompter = prompter;
    const link = join(await tempDir(), 'into-clone');
    // The clone's names are encrypted, so its root is the folder a link can surely point at.
    await linkFolder(root, link);

    expect(await testCommand({ cwd: root, outDir: join(link, 'reports'), rebuildEnv: false }, h.deps)).toBe(EXIT.USAGE);

    expect(asked()).toBe(0);
    expect(h.server.calls).toEqual([]);
    expect(h.docker.calls).toEqual([]);
    expect(h.err()).toContain('출력 폴더는 클론 밖이어야 합니다');
    await expect(lstat(join(root, 'reports'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('a reports folder replaced while the helper image is made exits 2 before the questions and the sweep', async () => {
    for (const swap of ['file', 'link'] as const) {
      const { root, h, outDir, run } = await setup();
      const { prompter, asked } = countingPrompter();
      h.deps.prompter = prompter;
      const partial = join(root, '20261128T110000Z-0123abcd.reports.partial');
      await mkdir(partial);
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

  test('a reports folder replaced by a link into the clone before the helper exits 2', async () => {
    const { root, h, outDir, run } = await setup();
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
  });

  test('the start-up sweep removes an old partial folder before login', async () => {
    const { h, outDir, run } = await setup();
    const old = join(outDir, '20261128T110000Z-0123abcd.reports.partial');
    const young = join(outDir, '20261128T115500Z-0123abce.reports.partial');
    await writeFiles(old, { 'out/r.xml': 'r' });
    await writeFiles(young, { 'out/r.xml': 'r' });
    const at = (ms: number) => new Date(h.clock.now() - ms);
    await utimes(old, at(PARTIAL_SWEEP_AGE_MS + 60_000), at(PARTIAL_SWEEP_AGE_MS + 60_000));
    await utimes(young, at(60_000), at(60_000));
    const seen: string[][] = [];
    const real = answers();
    h.deps.prompter = {
      line: async (q) => {
        seen.push(await readdir(outDir));
        return real.line(q);
      },
      secret: real.secret,
      close: real.close,
    };

    expect(await run()).toBe(EXIT.OK);

    expect(seen[0]).toEqual([`20261128T115500Z-0123abce.reports.partial`]);
  });

  test('a redeem answer of the wrong purpose starts nothing, and its keys are zeroed', async () => {
    const { h, outDir, run } = await setup();
    h.server.swapPurpose = true;

    expect(await run()).toBe(EXIT.FAILED);

    expect(h.err()).toContain('BAD_RESPONSE');
    expect(h.server.handedOut.length).toBeGreaterThan(0);
    expect(h.server.handedOut.every((k) => k.every((b) => b === 0))).toBe(true);
    expect(h.docker.calls.filter((c) => c.startsWith('spawn'))).toEqual([]);
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
    expect(await readdir(outDir)).toEqual([]);
  });

  test('the test container binds only the guard and carries no key or token', async () => {
    const { keys, h, run } = await setup();

    expect(await run()).toBe(EXIT.OK);

    const args = h.docker.spawnArgs.get('build')!;
    const binds = args.flatMap((a, i) => (a === '--mount' ? [parseMount(args[i + 1]!)] : [])).filter((m) => m.type === 'bind');
    expect(binds.map((m) => m.target)).toEqual(['/.sbuild/sbuild-guard']);
    // The key frame is the only place for keys, as bytes.
    expect(findSecrets(everyKey(keys), everyText(h))).toEqual(['helper stdin: bytes']);
    const text = args.join(' ');
    // The fake server's access token is a1 and its build token bt1, anywhere in an argument (not inside hex).
    expect(text).not.toMatch(/(?:^|[^0-9a-z])(?:a1|bt1)(?:[^0-9a-z]|$)/);
  });

  test('the frame carries the host owner only when hostOwner gives one', async () => {
    for (const owner of [undefined, { uid: 1000, gid: 1001 }]) {
      const { h, run } = await setup();
      h.deps.hostOwner = () => owner;
      let frame: TestFrame | undefined;
      h.docker.helperOverride = async (stdin, stdout) => {
        const chunks: Buffer[] = [];
        for await (const chunk of stdin as AsyncIterable<Buffer>) {
          chunks.push(chunk);
          const all = Buffer.concat(chunks);
          if (all.length >= 4 && all.length >= 4 + all.readUInt32BE(0)) {
            frame = decodeFrame(all.subarray(0, 4 + all.readUInt32BE(0))) as TestFrame;
            break;
          }
        }
        stdout.write('{"event":"error","code":"BAD_FRAME"}\n');
        return 1;
      };

      expect(await run()).toBe(EXIT.FAILED);

      expect(frame?.mode).toBe('test');
      expect(frame?.test).toEqual({ dir: 'services/api', reports: ['out/*.xml', 'coverage'] });
      if (owner === undefined) expect('owner' in frame!).toBe(false);
      else expect(frame?.owner).toEqual(owner);
    }
  });

  /** A helper that answers the frame with ready and then `extra` at once, so it is buffered before any export. */
  function preBuffered(h: Harness, extra: string): void {
    h.docker.helperOverride = async (stdin, stdout) => {
      let sent = false;
      await new Promise<void>((resolve) => {
        stdin.on('data', () => {
          if (sent) return;
          sent = true;
          stdout.write(`{"event":"ready","files":1,"bytes":1,"skipped":0}\n${extra}\n`);
        });
        stdin.on('end', () => resolve());
      });
      return 0;
    };
  }

  /** Ctrl+C right after the CLI writes `export` to the helper, before it reads any answer. */
  function interruptOnExport(h: Harness): void {
    const spawn = h.docker.spawn.bind(h.docker);
    h.docker.spawn = (args) => {
      const proc = spawn(args);
      if (!args.some((a) => a.startsWith('sbuild-helper-'))) return proc;
      const write = proc.stdin.write.bind(proc.stdin) as (chunk: unknown, ...rest: unknown[]) => boolean;
      proc.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
        const ok = write(chunk, ...rest);
        if (String(chunk).startsWith('export ')) h.interrupt();
        return ok;
      }) as typeof proc.stdin.write;
      return proc;
    };
  }

  test('a cancel that lands as the test ends sends no export and exits with the cancel', async () => {
    const { h, outDir, run } = await setup();
    h.docker.onBuild = testRun(5, BOTH);
    const write = h.deps.stderr.write.bind(h.deps.stderr) as (chunk: unknown, ...rest: unknown[]) => boolean;
    h.deps.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      const ok = write(chunk, ...rest);
      if (String(chunk).includes('시험이 실패했습니다')) h.interrupt();
      return ok;
    }) as typeof h.deps.stderr.write;

    expect(await run()).toBe(EXIT.INTERRUPTED);

    expect(helperText(h)).not.toContain('export ');
    expect(await readdir(outDir)).toEqual([]);
  });

  test('a buffered exported with no files read after a cancel exits with the cancel, not the test code', async () => {
    const { h, outDir, run } = await setup();
    h.docker.onBuild = testRun(5);
    preBuffered(h, '{"event":"exported","files":0,"bytes":0,"missing":[0,1]}');
    interruptOnExport(h);

    expect(await run()).toBe(EXIT.INTERRUPTED);

    expect(h.err()).not.toContain('리포트 패턴에 맞는 파일이 없어 건너뜀');
    expect(await readdir(outDir)).toEqual([]);
  });

  test('a buffered helper error read after a cancel exits with the cancel and no build wording', async () => {
    const { h, outDir, run } = await setup();
    h.docker.onBuild = testRun(0, BOTH);
    preBuffered(h, '{"event":"error","code":"NO_MATCH","pattern":1}');
    interruptOnExport(h);

    expect(await run()).toBe(EXIT.INTERRUPTED);

    expect(h.err()).not.toMatch(/artifacts|결과물|리포트 패턴에 맞는 파일이 없습니다/);
    expect(await readdir(outDir)).toEqual([]);
  });

  test('a cancelled landed rename the commit could neither remove nor rename back is removed once the helper is gone', async () => {
    let renames = 0;
    let clock = 0;
    let interrupt!: () => void;
    const { h, outDir, run } = await setup(WITH_REPORTS, {
      rename: async (from, to) => {
        if (++renames === 1) {
          // The rename lands, its result is lost, and Ctrl+C comes.
          await rename(from, to);
          interrupt();
        }
        // The rename back is refused too.
        throw eperm();
      },
      // Held until the commit gave up: the helper still had the share.
      remove: async (path) => {
        if (renames < 2) throw eperm();
        await rm(path, { recursive: true, force: true });
      },
      now: () => (clock += 1_000),
      sleep: async () => undefined,
    });
    interrupt = () => h.interrupt();

    expect(await run()).toBe(EXIT.INTERRUPTED);

    expect(renames).toBe(2);
    expect(await readdir(outDir)).toEqual([]);
  });

  test('a partial folder the commit did not take is removed with retries while something holds it', async () => {
    let removals = 0;
    let clock = 0;
    const { h, outDir, run } = await setup(WITH_REPORTS, {
      rename: async () => {
        throw eperm();
      },
      // One second an attempt: the rename spends its budget, the removal gets its own.
      now: () => (clock += 1_000),
      sleep: async () => undefined,
      // As removeTreeNoFollow: a missing path is nothing to do. The partial folder is held twice.
      remove: async (path) => {
        if (path.endsWith('.partial') && ++removals <= 2) throw eperm();
        await rm(path, { recursive: true, force: true });
      },
    });
    h.docker.onBuild = testRun(0, BOTH);

    expect(await run()).toBe(EXIT.FAILED);

    expect(removals).toBe(3);
    expect(await readdir(outDir)).toEqual([]);
  });
});

describe('reportsDirName', () => {
  test('is <UTC>-<8 hex> with nothing from the source or the target', () => {
    const name = reportsDirName(Date.UTC(2026, 11, 17, 14, 30, 0));
    expect(name).toMatch(/^20261217T143000Z-[0-9a-f]{8}$/);
    expect(reportsDirName(0)).not.toBe(reportsDirName(0));
  });
});

// Kept apart from the cases above: it only checks that each report survives the round trip unchanged.
test('the committed report bytes are the bytes the test wrote', async () => {
  const { outDir, h, run } = await setup();
  const big = Buffer.alloc(300_000, 7);
  h.docker.onBuild = async (ctx) => {
    await mkdir(join(ctx.workdir, 'out'), { recursive: true });
    await writeFile(join(ctx.workdir, 'out', 'big.xml'), big);
    await writeFiles(ctx.workdir, { 'coverage/a.txt': 'a' });
    return 0;
  };

  expect(await run()).toBe(EXIT.OK);

  const [name] = await readdir(outDir);
  expect((await readFile(join(outDir, name!, 'out', 'big.xml'))).equals(big)).toBe(true);
});
