import { randomBytes } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PassThrough } from 'node:stream';
import { BundleSealer, deriveArtifactKey } from '@sbuild/crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { EXIT } from '../src/build-command.js';
import { InputReader } from '../src/helper/frame.js';
import { MAX_MANIFEST_BYTES } from '../src/helper/payload.js';
import { runCommand, runVolumeBytes } from '../src/run-command.js';
import {
  BUNDLE_RUN, RUN_DOCKERFILE, SECCOMP_PROFILE, SERVER, countingPrompter, errAtFirstQuestion, everyKey, everyText, harness, interruptAtSweep, makeBundle, makeClone,
} from './command-fixtures.js';
import { IMAGE_ID, OTHER_PROJECT, OUTPUT_NAME, PROJECT, listFiles, newKeys, until, useTempDirs, win32, writeFiles, type Keys } from './helper-fixtures.js';
import { findSecrets } from './secret-search.js';

// Counts every BundleOpener, so a test can tell that the CLI never opened the bundle body itself.
const opened = vi.hoisted(() => ({ count: 0 }));
vi.mock('@sbuild/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sbuild/crypto')>();
  class CountingOpener extends actual.BundleOpener {
    constructor(p: ConstructorParameters<typeof actual.BundleOpener>[0]) {
      super(p);
      opened.count++;
    }
  }
  return { ...actual, BundleOpener: CountingOpener };
});

// A file this account may not open: root, whom the Linux test container runs as, opens any.
const denied = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof actual.open = (path, ...rest) =>
    path === denied.path ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })) : actual.open(path, ...rest);
  return { ...actual, open };
});

const tempDir = useTempDirs();
const RUN = BUNDLE_RUN;

const bundleFor = (keys: Keys, projectId?: string) => makeBundle(tempDir, keys, projectId);

/** A bundle that holds `manifest` as it is, which sealTo would refuse if it breaks the format, and no file bytes. */
async function sealAsIs(keys: Keys, manifest: Record<string, unknown>): Promise<string> {
  const text = Buffer.from(JSON.stringify(manifest));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(text.length);
  const sealer = new BundleSealer({ artifactKey: deriveArtifactKey(keys.deks.get(2)!), header: { projectId: PROJECT, dekVersion: 2, bundleId: randomBytes(16) } });
  const path = join(await tempDir(), OUTPUT_NAME);
  await writeFile(path, Buffer.concat([sealer.header, ...sealer.update(Buffer.concat([length, text])), ...sealer.final()]));
  return path;
}

const runParams = (bundlePath: string, cwd: string, extra: Partial<Parameters<typeof runCommand>[0]> = {}) => ({
  bundlePath,
  cwd,
  publish: [],
  env: {},
  fileEnv: {},
  networks: [],
  dataVolumes: [],
  args: [],
  rebuildEnv: false,
  ...extra,
});

const helperText = (h: Awaited<ReturnType<typeof harness>>) => h.docker.helperInput.map((c) => c.toString('latin1')).join('');
/** A helper that answers the frame with `ready` and these fields, and ends at release. */
const readyHelper =
  (fields: Record<string, unknown>) =>
  async (stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream): Promise<number> => {
    const reader = new InputReader();
    for await (const chunk of stdin as AsyncIterable<Buffer>) {
      for (const e of reader.push(chunk)) {
        if (e.kind === 'frame') stdout.write(`${JSON.stringify({ event: 'ready', files: 2, bytes: 17, ...fields })}\n`);
        else if (e.line === 'release') return 0;
      }
    }
    return 1;
  };
/** The notice about a key version that was rotated. */
const ROTATED = '이 봉인 파일의 키 판은 교체된 옛 판입니다.';
/** What the second Ctrl+C says: it ends every docker stdin at once. */
const FORCED = '감시와 도우미가 표준입력이 닫힌 것을 보고';

afterEach(() => {
  denied.path = undefined;
  delete process.env.SBUILD_SERVER;
});

/** What tmpfs charges for these files: whole pages. */
const pagesOf = (files: number, size: number) => files * Math.ceil(size / 4096) * 4096;

test('the run volume holds every bundle that its list can name, small files included', () => {
  const entry = (size: number) => JSON.stringify({ path: 'a', mode: 0o644, size }).length + 1;
  for (const size of [1, 100, 1_500, 4_096, 4_200, 100_000]) {
    const most = Math.floor(MAX_MANIFEST_BYTES / entry(size));
    for (const files of [1, 16_500, 20_000, most]) {
      expect(runVolumeBytes(files * size), `${files} files of ${size} bytes`).toBeGreaterThanOrEqual(pagesOf(files, size));
    }
  }
});

describe('sbuild run', () => {
  // Seccomp plan Task 3.
  test('the helper and the app container both run with the seccomp profile', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.docker.onApp = async () => {
      await until(() => expect(helperText(h)).toContain('release\n'));
      return 0;
    };
    expect(await runCommand(runParams(await bundleFor(keys), root), h.deps)).toBe(0);
    for (const kind of ['helper', 'app']) expect(h.docker.spawnArgs.get(kind), kind).toContain(`seccomp=${SECCOMP_PROFILE}`);
  });

  test('the address of the server is on stderr before the first question, the one the run uses', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    const seen = errAtFirstQuestion(h);
    h.docker.onApp = async () => {
      await until(() => expect(helperText(h)).toContain('release\n'));
      return 0;
    };

    expect(await runCommand(runParams(await bundleFor(keys), root, { server: 'https://other.example.test/' }), h.deps)).toBe(0);

    expect(seen()).toBe('서버: https://other.example.test\n');
  });

  test('runs in the design order and builds the run image from the ready event', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.deps.platform = 'linux';
    let appFiles: string[] = [];
    h.docker.onApp = async (ctx) => {
      // The helper is released only once the app holds the volume.
      await until(() => expect(helperText(h)).toContain('release\n'));
      appFiles = await listFiles(ctx.mounts['/app']!);
      return 7;
    };

    const code = await runCommand(runParams(await bundleFor(keys), root, { args: ['--port', '9'] }), h.deps);

    expect(code).toBe(7);
    expect(h.docker.calls).toEqual([
      'volume ls',
      'volume create sbuild-run',
      'spawn helper',
      'build env',
      'spawn app',
      'inspect running',
      'helper release',
      'volume rm sbuild-run',
    ]);
    expect(h.server.calls).toEqual(['POST /auth/login', `POST /projects/${PROJECT}/build-tokens`, 'POST /build-tokens/redeem', 'POST /auth/logout']);
    expect(h.docker.envBuilds).toEqual([RUN_DOCKERFILE]);
    expect(appFiles).toEqual(['out/app', 'out/conf.toml']);
    const app = h.docker.containers.get('app')!;
    expect(app.command).toEqual(['./out/app', '--port', '9']);
    expect(app.args).toContain('127.0.0.1:8080:8080');
    expect(app.args).not.toContain('MODE=test');
    expect(h.docker.envFiles).toEqual(new Map([['app', 'MODE=test\n']]));
    expect(h.server.handedOut.every((b) => b.every((x) => x === 0))).toBe(true);
  });

  test('the artifact keys go to the helper as bytes of its key frame and nowhere else, and the other keys not at all', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.deps.platform = 'linux';
    h.docker.onApp = async () => {
      await until(() => expect(helperText(h)).toContain('release\n'));
      return 0;
    };

    expect(await runCommand(runParams(await bundleFor(keys), root, { env: { A: '1' } }), h.deps)).toBe(0);

    expect(Object.keys(h.docker.given)).toContain('env file');
    expect(findSecrets(everyKey(keys), everyText(h))).toEqual(['helper stdin: bytes']);
    expect(findSecrets([keys.nameKey, ...keys.deks.values()], everyText(h))).toEqual([]);
  });

  test('a redeem answer of the wrong purpose starts nothing, and its keys are zeroed', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.server.swapPurpose = true;

    expect(await runCommand(runParams(await bundleFor(keys), root), h.deps)).toBe(EXIT.FAILED);

    expect(h.server.handedOut.length).toBeGreaterThan(0);
    expect(h.server.handedOut.every((k) => k.every((b) => b === 0))).toBe(true);
    expect(h.docker.calls).toEqual(['volume ls']);
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test('a run section that is not one is refused before anything is built or started from it', async () => {
    const { root, keys } = await makeClone(tempDir);
    const bundlePath = await bundleFor(keys);
    for (const run of [undefined, { ...RUN, ports: ['8080'] }, { ...RUN, command: [] }, { ...RUN, env: { SBUILD_X: '1' } }, { ...RUN, privileged: true }]) {
      const h = await harness(keys, tempDir);
      h.docker.helperOverride = readyHelper({ run });

      expect(await runCommand(runParams(bundlePath, root), h.deps), JSON.stringify(run)).toBe(EXIT.USAGE);

      expect(h.err()).toContain('봉인 파일의 실행 설정이 올바르지 않습니다');
      expect(h.docker.calls).toEqual(['volume ls', 'volume create sbuild-run', 'spawn helper', 'volume rm sbuild-run']);
    }
  });

  test('an app that ended before docker showed it running gives its own exit code, and the helper is not released', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.docker.neverRunning = true;
    h.docker.onApp = async () => 126;

    expect(await runCommand(runParams(await bundleFor(keys), root), h.deps)).toBe(126);

    expect(helperText(h)).not.toContain('release\n');
    expect(helperText(h)).toContain('abort\n');
    expect(h.docker.calls.at(-1)).toBe('volume rm sbuild-run');
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test("a volume that docker does not remove is said, and the app's exit code stays", async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.docker.volumeRmFails = true;
    h.docker.onApp = async () => {
      await until(() => expect(helperText(h)).toContain('release\n'));
      return 7;
    };

    expect(await runCommand(runParams(await bundleFor(keys), root), h.deps)).toBe(7);

    expect(h.docker.calls.filter((c) => c === 'volume rm sbuild-run').length).toBeGreaterThan(1);
    expect(h.docker.removedVolumes).toEqual([]);
    expect(h.err().split('볼륨을 지우지 못했습니다. 다음 실행이 정리합니다.\n')).toHaveLength(2);
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test('never decrypts the bundle body itself', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    // A helper that only answers, so every BundleOpener counted would be the CLI's.
    h.docker.helperOverride = readyHelper({ run: RUN });
    h.docker.onApp = async () => {
      await until(() => expect(helperText(h)).toContain('release\n'));
      return 0;
    };
    const bundlePath = await bundleFor(keys);
    opened.count = 0;

    expect(await runCommand(runParams(bundlePath, root), h.deps)).toBe(0);

    expect(opened.count).toBe(0);
  });

  test('the values of the bundle and of --env-file are in no docker argument on Linux and macOS, and all of them are on Windows', async () => {
    const { root, keys } = await makeClone(tempDir);
    const bundlePath = await bundleFor(keys);
    const started = async (platform: NodeJS.Platform) => {
      const h = await harness(keys, tempDir);
      h.deps.platform = platform;
      h.docker.onApp = async () => {
        await until(() => expect(helperText(h)).toContain('release\n'));
        return 0;
      };
      const extra = { env: { TOKEN: 'from-flag', LEVEL: 'flag' }, fileEnv: { DB_PASSWORD: 'canary-1', LEVEL: 'file', PEM: 'canary-2\r' } };
      expect(await runCommand(runParams(bundlePath, root, extra), h.deps), platform).toBe(0);
      const args = h.docker.spawnArgs.get('app')!;
      return { args, env: args.filter((_, i) => args[i - 1] === '--env'), file: h.docker.envFiles.get('app') };
    };

    for (const platform of ['linux', 'darwin'] as const) {
      const { args, env, file } = await started(platform);
      expect(args.filter((_, i) => args[i - 1] === '--env-file'), platform).toEqual(['/dev/fd/3']);
      expect(file, platform).toBe('MODE=test\nDB_PASSWORD=canary-1\n');
      // What the user typed as -e, and the one value docker could not read back from a file.
      expect(env.sort(), platform).toEqual(['LEVEL=flag', 'PEM=canary-2\r', 'TOKEN=from-flag']);
      expect(args.join('\n'), platform).not.toContain('canary-1');
    }
    const windows = await started('win32');
    expect(windows.args).not.toContain('--env-file');
    expect(windows.file).toBeUndefined();
    expect(windows.env.sort()).toEqual(['DB_PASSWORD=canary-1', 'LEVEL=flag', 'MODE=test', 'PEM=canary-2\r', 'TOKEN=from-flag']);
  });

  test('says when, from which commit and with which key version the bundle was made, and not its target', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.docker.onApp = async () => {
      await until(() => expect(helperText(h)).toContain('release\n'));
      return 0;
    };
    const bundlePath = await makeBundle(tempDir, keys, undefined, [], { commit: 'c0ffee'.repeat(7).slice(0, 40), dirty: true });

    expect(await runCommand(runParams(bundlePath, root), h.deps)).toBe(0);

    const said = '봉인 파일 정보: 만든 때 2026-11-28T12:00:00Z, 커밋 c0ffeec0ffee, 커밋하지 않은 변경 있음, 키 판 2\n';
    expect(h.err().split(said)).toHaveLength(2);
    expect(h.err()).not.toContain('api');
    expect(h.err()).not.toContain(ROTATED);
  });

  test('a bundle sealed before a key rotation starts, with a notice', async () => {
    const keys = newKeys([1, 2, 3]);
    const { root } = await makeClone(tempDir, { keys });
    const h = await harness(keys, tempDir);
    h.server.activeVersion = 3;
    h.docker.onApp = async () => {
      await until(() => expect(helperText(h)).toContain('release\n'));
      return 0;
    };

    expect(await runCommand(runParams(await bundleFor(keys), root), h.deps)).toBe(0);

    expect(h.err()).toContain('키 판 2\n');
    expect(h.err().split(ROTATED)).toHaveLength(2);
  });

  test('a bundle whose manifest breaks the format is refused; one with its time in another form starts, and the time is unknown', async () => {
    const { root, keys } = await makeClone(tempDir);
    const source = { commit: '', dirty: false, buildImage: IMAGE_ID };
    const good = { v: 1, target: 'api', createdAt: '2026-11-28T12:00:00.000Z', source, files: [{ path: 'out/app', mode: 0o755, size: 0 }], run: RUN };
    const start = async (manifest: Record<string, unknown>) => {
      const h = await harness(keys, tempDir);
      h.docker.onApp = async () => {
        await until(() => expect(helperText(h)).toContain('release\n'));
        return 0;
      };
      const code = await runCommand(runParams(await sealAsIs(keys, manifest), root), h.deps);
      return { code, app: h.docker.calls.includes('spawn app'), err: h.err() };
    };

    // JSON has no undefined: such a field is missing from the bundle.
    for (const broken of [
      { createdAt: undefined },
      { createdAt: null },
      { source: undefined },
      { source: { ...source, commit: undefined } },
      { source: { ...source, commit: '0123456' } },
      { source: { ...source, dirty: 'no' } },
    ]) {
      const { code, app, err } = await start({ ...good, ...broken });
      expect({ code, app }, JSON.stringify(broken)).toEqual({ code: EXIT.FAILED, app: false });
      expect(err).toContain('봉인 파일의 목록이 올바르지 않습니다');
      expect(err).not.toContain('봉인 파일 정보');
    }

    const { code, app, err } = await start({ ...good, createdAt: 'Sat Nov 28 2026 (\u001b[2J)' });
    expect({ code, app }).toEqual({ code: 0, app: true });
    expect(err).toContain('봉인 파일 정보: 만든 때 모름, 커밋 없음, 커밋하지 않은 변경 없음, 키 판 2\n');
    expect(err).not.toContain('\u001b');
  });

  // The helper refuses such a manifest itself. This is the CLI's own check of what the helper says, and it stops nothing.
  test('a bundle that says nothing usable about itself starts all the same', async () => {
    const { root, keys } = await makeClone(tempDir);
    const bundlePath = await bundleFor(keys);
    for (const bundle of [undefined, { createdAt: '\u001b[2J', commit: 'canary', dirty: 'yes', keyVersion: '1' }]) {
      const h = await harness(keys, tempDir);
      h.docker.helperOverride = readyHelper({ run: RUN, bundle });
      h.docker.onApp = async () => {
        await until(() => expect(helperText(h)).toContain('release\n'));
        return 0;
      };

      expect(await runCommand(runParams(bundlePath, root), h.deps)).toBe(0);

      expect(h.err()).toContain('봉인 파일 정보: 만든 때 모름, 커밋 모름, 변경 여부 모름, 키 판 모름\n');
      expect(h.err()).not.toMatch(/\u001b|canary/);
      // Without a key version there is nothing to compare with the server's answer.
      expect(h.err()).not.toContain(ROTATED);
    }
  });

  test("uses the clone's server only for the same project", async () => {
    const keys = newKeys([1, 2]);
    const same = await makeClone(tempDir, { keys });
    const other = await makeClone(tempDir, { keys, projectId: OTHER_PROJECT, server: 'https://other.example.test' });
    const bundlePath = await bundleFor(keys);
    const servers = async (cwd: string, extra: Partial<Parameters<typeof runCommand>[0]> = {}) => {
      const h = await harness(keys, tempDir);
      const used: string[] = [];
      const client = h.deps.client;
      h.deps.client = (server) => {
        used.push(server);
        return client(server);
      };
      h.docker.onApp = async () => {
        await until(() => expect(helperText(h)).toContain('release\n'));
        return 0;
      };
      const code = await runCommand(runParams(bundlePath, cwd, extra), h.deps);
      return { code, used, calls: h.server.calls };
    };

    expect(await servers(same.root)).toMatchObject({ code: 0, used: [SERVER] });
    // Another project's clone must not decide where the keys for this bundle come from.
    expect(await servers(other.root)).toMatchObject({ code: EXIT.USAGE, used: [], calls: [] });
    expect(await servers(other.root, { server: 'https://given.example.test' })).toMatchObject({ used: ['https://given.example.test'] });
    process.env.SBUILD_SERVER = 'https://env.example.test';
    expect(await servers(other.root)).toMatchObject({ used: ['https://env.example.test'] });
  });

  test('the helper is released only after docker reports the app container running', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.docker.runningAfterInspects = 3;
    h.docker.onApp = async () => {
      await until(() => expect(helperText(h)).toContain('release\n'));
      return 0;
    };

    expect(await runCommand(runParams(await bundleFor(keys), root), h.deps)).toBe(0);

    const order = h.docker.calls.filter((c) => c === 'inspect running' || c === 'helper release');
    expect(order[0]).toBe('inspect running');
    expect(order).toContain('helper release');
  });

  test('an app that never shows as running is not released, and the job fails and cleans up', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.docker.neverRunning = true;
    const result = runCommand(runParams(await bundleFor(keys), root), h.deps);
    await until(() => expect(h.docker.calls).toContain('spawn app'));

    // The wait for the app is measured on the job's clock.
    h.clock.t += 61_000;

    expect(await result).toBe(EXIT.FAILED);
    expect(helperText(h)).not.toContain('release\n');
    expect(h.docker.calls).toContain('volume rm sbuild-run');
  });

  test('arguments that docker would refuse are refused before login', async () => {
    const { root, keys } = await makeClone(tempDir);
    const bundlePath = await bundleFor(keys);
    for (const extra of [
      { args: [''] },
      { args: ['a\u0000b'] },
      { dataVolumes: [{ source: 'one', target: '/data' }, { source: 'two', target: '/data' }] },
      { publish: Array.from({ length: 17 }, (_, i) => ({ host: 9000 + i, container: 80 + i, bind: '127.0.0.1' })) },
      { env: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`V${i}`, 'x'])) },
      { env: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`V${i}`, 'x'])), fileEnv: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`W${i}`, 'x'])) },
      { fileEnv: { SBUILD_X: '1' } },
    ]) {
      const h = await harness(keys, tempDir);
      expect(await runCommand(runParams(bundlePath, root, extra), h.deps), JSON.stringify(extra).slice(0, 60)).toBe(EXIT.USAGE);
      expect(h.server.calls).toEqual([]);
    }
  });

  test('an interrupt stops the app and removes the volume', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    const result = runCommand(runParams(await bundleFor(keys), root), h.deps);
    await until(() => expect(h.docker.calls).toContain('spawn app'));
    await until(() => expect(helperText(h)).toContain('release\n'));

    h.interrupt();

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(h.docker.containers.get('app')!.lines).toContain('stop');
    expect(h.docker.calls).toContain('stop sbuild-app');
    expect(h.docker.calls.at(-1)).toBe('volume rm sbuild-run');
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test('a stdout whose reader went away (sbuild run | head) stops the app as Ctrl+C does', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    const result = runCommand(runParams(await bundleFor(keys), root), h.deps);
    await until(() => expect(helperText(h)).toContain('release\n'));

    h.deps.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    h.deps.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(h.docker.calls).toContain('stop sbuild-app');
    expect(h.docker.calls.at(-1)).toBe('volume rm sbuild-run');
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
    // Once, and not as a second Ctrl+C that would skip the cleanup.
    expect(h.err().match(/출력을 받는 쪽이 닫혀/g)).toHaveLength(1);
    expect(h.err()).not.toContain(FORCED);
  });

  test('after a closed stdout the next Ctrl+C is the second press and exits at once', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.docker.stopHangs = true;
    h.docker.onApp = () => new Promise<number>(() => {});
    const result = runCommand(runParams(await bundleFor(keys), root), h.deps);
    await until(() => expect(helperText(h)).toContain('release\n'));

    h.deps.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    h.interrupt();

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(h.err()).toContain(FORCED);
    expect(h.docker.stdinEnded).toEqual(expect.arrayContaining(['app', 'helper']));
  });

  test('a stderr whose reader went away (2>&1 | head) stops the app the same way', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    const result = runCommand(runParams(await bundleFor(keys), root), h.deps);
    await until(() => expect(helperText(h)).toContain('release\n'));

    h.deps.stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(h.docker.calls).toContain('stop sbuild-app');
    expect(h.docker.calls.at(-1)).toBe('volume rm sbuild-run');
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test('an output error during the login questions sends no login, so no OTP is spent', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    const lines = ['dev@test.local', '123456'];
    h.deps.prompter = {
      // The real prompter writes each question to stderr; here the first one finds the pipe closed.
      line: async (question) => {
        if (question === 'Email: ') h.deps.stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        return lines.shift()!;
      },
      secret: async () => 'pw',
      close: () => undefined,
    };

    expect(await runCommand(runParams(await bundleFor(keys), root), h.deps)).toBe(EXIT.INTERRUPTED);

    expect(h.server.calls).toEqual([]);
    expect(h.docker.calls).toEqual(['volume ls']);
  });

  test('stdout and stderr on one pipe that closes (2>&1 | head) still stop the app and clean up', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    // One stream for both, as with 2>&1: the notice about the closed pipe lands in that same pipe.
    h.deps.stderr = h.deps.stdout;
    const result = runCommand(runParams(await bundleFor(keys), root), h.deps);
    await until(() => expect(helperText(h)).toContain('release\n'));

    (h.deps.stdout as PassThrough).destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(h.docker.calls).toContain('stop sbuild-app');
    expect(h.docker.calls.at(-1)).toBe('volume rm sbuild-run');
    expect(h.server.calls.at(-1)).toBe('POST /auth/logout');
  });

  test('Ctrl+C at a login question on a piped stdin exits 130 at once', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    let asked = false;
    h.deps.prompter = { line: () => ((asked = true), new Promise<string>(() => {})), secret: () => new Promise<string>(() => {}), close: () => undefined };
    const result = runCommand(runParams(await bundleFor(keys), root), h.deps);
    await until(() => expect(asked).toBe(true));

    h.interrupt();

    expect(await result).toBe(EXIT.INTERRUPTED);
    expect(h.server.calls).toEqual([]);
  });

  test('Ctrl+C before the login questions exits 130 without asking them', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    const { prompter, asked } = countingPrompter();
    h.deps.prompter = prompter;
    interruptAtSweep(h);

    expect(await runCommand(runParams(await bundleFor(keys), root), h.deps)).toBe(EXIT.INTERRUPTED);

    expect(asked()).toBe(0);
    expect(h.server.calls).toEqual([]);
    expect(h.docker.calls).toEqual(['volume ls']);
  });

  test('a data volume onto /app, /work or the guard folder /.sbuild is refused before login', async () => {
    const { root, keys } = await makeClone(tempDir);
    const bundlePath = await bundleFor(keys);
    for (const target of ['/app', '/app/data', '/work/x', '/.sbuild', '/.sbuild/sbuild-guard']) {
      const h = await harness(keys, tempDir);

      const code = await runCommand(runParams(bundlePath, root, { dataVolumes: [{ source: 'pgdata', target }] }), h.deps);

      expect(code, target).toBe(EXIT.USAGE);
      expect(h.server.calls, target).toEqual([]);
      expect(h.docker.calls, target).toEqual([]);
    }
  });

  test('a run image that declares a volume does not start unless the container mounts that path, with -v too', async () => {
    const { root, keys } = await makeClone(tempDir);
    const bundlePath = await bundleFor(keys);
    const start = async (extra: Partial<Parameters<typeof runCommand>[0]>) => {
      const h = await harness(keys, tempDir);
      h.docker.envVolumes = ['/var/lib/data'];
      h.docker.onApp = async () => {
        await until(() => expect(helperText(h)).toContain('release\n'));
        return 0;
      };
      return { h, code: await runCommand(runParams(bundlePath, root, extra), h.deps) };
    };

    const refused = await start({ dataVolumes: [{ source: 'pgdata', target: '/var/lib' }] });
    expect(refused.code).toBe(EXIT.FAILED);
    expect(refused.h.docker.calls).not.toContain('spawn app');
    expect(refused.h.docker.calls.at(-1)).toBe('volume rm sbuild-run');
    expect(refused.h.err()).toContain('sbuild: 환경 이미지가 선언한 볼륨(VOLUME)');
    expect(refused.h.err()).not.toContain('/var/lib/data');

    expect((await start({ dataVolumes: [{ source: 'pgdata', target: '/var/lib/data' }] })).code).toBe(0);
  });

  test("a declared volume at one of the bundle's run.writable paths is mounted in memory, with no -v", async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    h.docker.envVolumes = ['/var/lib/data'];
    h.docker.onApp = async () => {
      await until(() => expect(helperText(h)).toContain('release\n'));
      return 0;
    };

    expect(await runCommand(runParams(await makeBundle(tempDir, keys, undefined, ['/var/lib/data']), root), h.deps)).toBe(0);

    const args = h.docker.spawnArgs.get('app')!;
    expect(args.filter((a, i) => args[i - 1] === '--tmpfs' && a.startsWith('/var/lib/data:'))).toHaveLength(1);
  });

  test('a bundle that is a link, not a file, missing or not open to this account exits 2 before login, each with its reason', async () => {
    const { root, keys } = await makeClone(tempDir);
    const bundle = await bundleFor(keys);
    const dir = await tempDir();
    // A file link needs a privilege on Windows; a junction is a link too.
    await symlink(win32 ? join(bundle, '..') : bundle, join(dir, 'link.sbx'), win32 ? 'junction' : 'file');
    await mkdir(join(dir, 'folder.sbx'));
    denied.path = bundle;
    const kind = '봉인 파일이 일반 파일이 아닙니다';

    for (const [path, reason] of [
      [join(dir, 'link.sbx'), kind],
      [join(dir, 'folder.sbx'), kind],
      [join(dir, 'none.sbx'), '봉인 파일이 없습니다'],
      [bundle, '읽기 권한'],
    ] as const) {
      const h = await harness(keys, tempDir);
      const { prompter, asked } = countingPrompter();
      h.deps.prompter = prompter;

      expect(await runCommand(runParams(path, root), h.deps), path).toBe(EXIT.USAGE);

      expect(asked(), path).toBe(0);
      expect(h.server.calls, path).toEqual([]);
      expect(h.docker.calls, path).toEqual([]);
      expect(h.err(), path).toContain(reason);
    }
  });

  test('a file that is not a bundle is refused before login', async () => {
    const { root, keys } = await makeClone(tempDir);
    const h = await harness(keys, tempDir);
    const notBundle = join(await tempDir(), 'x.sbx');
    await writeFiles(join(notBundle, '..'), { 'x.sbx': 'SCHR not a bundle at all' });

    expect(await runCommand(runParams(notBundle, root), h.deps)).toBe(EXIT.USAGE);

    expect(h.server.calls).toEqual([]);
    expect((await readFile(notBundle, 'utf8')).startsWith('SCHR')).toBe(true);
  });
});
