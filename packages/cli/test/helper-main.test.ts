import { randomBytes } from 'node:crypto';
import { readdir, readFile, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { deriveArtifactKey } from '@sbuild/crypto';
import { describe, expect, test, vi } from 'vitest';
import { encodeFrame, type BuildFrame, type TestFrame, type UnsealFrame } from '../src/helper/frame.js';
import { runHelper, type HelperIO } from '../src/helper/main.js';
import { sealTo } from '../src/helper/seal.js';
import { isTmpfs } from '../src/helper/tmpfs.js';
import {
  IMAGE_ID,
  OTHER_PROJECT,
  OUTPUT_NAME,
  PROJECT,
  RUN,
  listFiles,
  newKeys,
  openBundle,
  useTempDirs,
  win32,
  writeCipherTree,
  writeFiles,
  type Keys,
} from './helper-fixtures.js';

// The buffers the helper hands to the crypto library, so a test can check that each was zeroed.
const seen = vi.hoisted(() => ({ derived: [] as { dek: Uint8Array; key: Buffer }[], nameKeys: [] as Buffer[], deks: [] as Buffer[] }));
vi.mock('@sbuild/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sbuild/crypto')>();
  return {
    ...actual,
    deriveArtifactKey: (dek: Uint8Array) => {
      const key = actual.deriveArtifactKey(dek);
      seen.derived.push({ dek, key });
      return key;
    },
    decryptName: (nameKey: Buffer, parent: string, encoded: string) => {
      if (!seen.nameKeys.includes(nameKey)) seen.nameKeys.push(nameKey);
      return actual.decryptName(nameKey, parent, encoded);
    },
    decryptFile: (p: Parameters<typeof actual.decryptFile>[0]) => {
      const header = actual.parseHeader(p.data);
      const key = p.getKey(header.projectId, header.dekVersion);
      if (key !== undefined && !seen.deks.includes(key)) seen.deks.push(key);
      return actual.decryptFile(p);
    },
  };
});

const tempDir = useTempDirs();
const zero = (b: Uint8Array) => b.every((x) => x === 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Paths = Parameters<typeof runHelper>[0]['paths'];
type Event = Record<string, unknown>;

async function helperPaths(): Promise<Paths> {
  return { cipher: await tempDir(), work: await tempDir(), sealed: await tempDir(), bundleDir: await tempDir(), app: await tempDir(), reports: await tempDir() };
}

function start(
  paths: Paths,
  extra: Partial<HelperIO> = {},
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const events: Event[] = [];
  let text = '';
  stdout.on('data', (d: Buffer) => {
    text += d.toString('utf8');
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n')) {
      events.push(JSON.parse(text.slice(0, i)) as Event);
      text = text.slice(i + 1);
    }
  });
  // The temporary folders are on a disk; helper-bundle.test.ts runs the helper as a container does.
  const exit = runHelper({ stdin, stdout, paths, isTmpfs: async () => true, ...extra });
  const next = (name: string) =>
    vi.waitFor(
      () => {
        const e = events.find((x) => x.event === name);
        if (e === undefined) throw new Error(`no ${name} event yet`);
        return e;
      },
      { timeout: 5000, interval: 5 },
    );
  return { stdin, events, exit, next };
}

function buildFrame(keys: Keys, extra: Partial<BuildFrame> = {}): BuildFrame {
  return {
    mode: 'build',
    projectId: PROJECT,
    activeVersion: Math.max(...keys.deks.keys()),
    pingDeadlineSec: 30,
    deks: [...keys.deks].map(([version, key]) => ({ version, key })),
    nameKey: keys.nameKey,
    seal: {
      target: 'api',
      dir: 'services/api',
      artifacts: ['out/app'],
      run: RUN,
      source: { commit: 'c'.repeat(40), dirty: true },
      outputName: OUTPUT_NAME,
    },
    ...extra,
  };
}

async function buildCase(extra: Partial<BuildFrame> = {}) {
  const keys = newKeys([1, 2]);
  const paths = await helperPaths();
  await writeCipherTree(paths.cipher, keys, { 'services/api/src/main.txt': 'source', 'README.md': 'r' }, { version: 1 });
  await writeCipherTree(paths.cipher, keys, { 'services/api/Cargo.toml': '[package]' }, { version: 2 });
  return { keys, paths, frame: buildFrame(keys, extra) };
}

async function unsealCase(extra: Partial<UnsealFrame> = {}) {
  const paths = await helperPaths();
  const root = await tempDir();
  await writeFiles(root, { 'out/app': 'binary', 'out/conf/app.toml': 'port = 8080' });
  const artifactKey = randomBytes(32);
  await sealTo({
    root,
    patterns: ['out'],
    outDir: paths.bundleDir,
    outputName: OUTPUT_NAME,
    artifactKey,
    header: { projectId: PROJECT, dekVersion: 5, bundleId: randomBytes(16) },
    manifest: { v: 1, target: 'api', createdAt: '2026-11-28T12:00:00.000Z', source: { commit: '', dirty: false, buildImage: IMAGE_ID }, run: RUN },
  });
  const frame: UnsealFrame = {
    mode: 'unseal',
    projectId: PROJECT,
    pingDeadlineSec: 30,
    artifactKeys: [{ version: 5, key: Buffer.from(artifactKey) }],
    bundleName: OUTPUT_NAME,
    ...extra,
  };
  return { paths, frame };
}

describe('runHelper build mode', () => {
  test('build: ready, seal, sealed and the keys are zeroed', async () => {
    const { keys, paths, frame } = await buildCase();
    const frameBytes = encodeFrame(frame);
    seen.derived.length = 0;
    seen.nameKeys.length = 0;
    const h = start(paths);

    h.stdin.write(frameBytes);

    expect(await h.next('ready')).toEqual({ event: 'ready', files: 3, bytes: 6 + 1 + 9, skipped: 0 });
    expect(zero(frameBytes)).toBe(true);
    expect(seen.derived).toHaveLength(1);
    const { dek, key: artifactKey } = seen.derived[0]!;
    expect(zero(dek)).toBe(true);
    expect(seen.nameKeys.length).toBeGreaterThan(0);
    expect(seen.nameKeys.every(zero)).toBe(true);
    expect(zero(artifactKey)).toBe(false);
    expect(await readFile(join(paths.work, 'src', 'services', 'api', 'src', 'main.txt'), 'utf8')).toBe('source');

    // The build container writes its output; then the CLI asks for the seal.
    await writeFiles(join(paths.work, 'src', 'services', 'api'), { 'out/app': 'compiled' });
    h.stdin.write(`seal ${IMAGE_ID}\n`);

    expect(await h.exit).toBe(0);
    expect(h.events).toEqual([
      { event: 'ready', files: 3, bytes: 16, skipped: 0 },
      { event: 'sealed', file: OUTPUT_NAME, files: 1, bytes: 8 },
    ]);
    expect(zero(artifactKey)).toBe(true);
    expect(await readdir(paths.sealed)).toEqual([OUTPUT_NAME]);
    const { manifest, files } = await openBundle(join(paths.sealed, OUTPUT_NAME), deriveArtifactKey(keys.deks.get(2)!));
    expect(manifest).toMatchObject({
      v: 1,
      target: 'api',
      source: { commit: 'c'.repeat(40), dirty: true, buildImage: IMAGE_ID },
      run: RUN,
      files: [{ path: 'out/app', mode: 0o644, size: 8 }],
    });
    expect(files[0]!.toString()).toBe('compiled');
  });

  test('build: EOF before seal exits 1 and writes no bundle', async () => {
    const { paths, frame } = await buildCase();
    const h = start(paths);
    h.stdin.write(encodeFrame(frame));
    await h.next('ready');

    const artifactKey = seen.derived.at(-1)!.key;
    h.stdin.end();

    expect(await h.exit).toBe(1);
    expect(h.events.at(-1)).toEqual({ event: 'error', code: 'ABORTED' });
    expect(await readdir(paths.sealed)).toEqual([]);
    expect(zero(artifactKey)).toBe(true);
  });

  test('a build folder that is a link, or in a folder that is one, is not sealed from', async () => {
    const linkFolder = (target: string, path: string) => symlink(target, path, win32 ? 'junction' : 'dir');
    for (const [name, segments] of [
      ['src', ['src']],
      ['a parent of dir', ['src', 'services']],
      ['dir', ['src', 'services', 'api']],
    ] as const) {
      const { paths, frame } = await buildCase();
      const h = start(paths);
      h.stdin.write(encodeFrame(frame));
      await h.next('ready');
      await writeFiles(join(paths.work, 'src', 'services', 'api'), { 'out/app': 'compiled' });
      // The link leads to a folder that holds a matching file.
      const place = join(paths.work, ...segments);
      const away = join(await tempDir(), 'away');
      await rename(place, away);
      await linkFolder(away, place);

      h.stdin.write(`seal ${IMAGE_ID}\n`);

      expect(await h.exit, name).toBe(1);
      expect(h.events.at(-1), name).toEqual({ event: 'error', code: 'NOT_REGULAR' });
      expect(await readdir(paths.sealed), name).toEqual([]);
    }
  });

  test('a build that never made its folder matches nothing', async () => {
    const { paths, frame } = await buildCase();
    const h = start(paths);
    h.stdin.write(encodeFrame({ ...frame, seal: { ...frame.seal, dir: 'services/web' } }));
    await h.next('ready');

    h.stdin.write(`seal ${IMAGE_ID}\n`);

    expect(await h.exit).toBe(1);
    expect(h.events.at(-1)).toEqual({ event: 'error', code: 'NO_MATCH', pattern: 0 });
  });

  test('an abort while sealing exits 1 and leaves no bundle', async () => {
    const { paths, frame } = await buildCase();
    const h = start(paths);
    h.stdin.write(encodeFrame(frame));
    await h.next('ready');
    await writeFiles(join(paths.work, 'src', 'services', 'api'), { 'out/app': randomBytes(64 * 1024 * 1024) });
    h.stdin.write(`seal ${IMAGE_ID}\n`);
    await vi.waitFor(async () => expect(await readdir(paths.sealed)).toEqual([`${OUTPUT_NAME}.partial`]), { timeout: 5000, interval: 1 });

    h.stdin.write('abort\n');

    expect(await h.exit).toBe(1);
    expect(h.events.at(-1)).toEqual({ event: 'error', code: 'ABORTED' });
    expect(await readdir(paths.sealed)).toEqual([]);
  });

  test('the frame and a command in one chunk are both read: a seal before ready is refused', async () => {
    const { paths, frame } = await buildCase();
    const h = start(paths);

    h.stdin.write(Buffer.concat([encodeFrame(frame), Buffer.from(`seal ${IMAGE_ID}\n`)]));

    expect(await h.exit).toBe(1);
    expect(h.events).toEqual([{ event: 'error', code: 'BAD_COMMAND' }]);
  });

  test('stdin that ends inside the frame leaves the received bytes zeroed', async () => {
    const { paths, frame } = await buildCase();
    const encoded = encodeFrame(frame);
    const partial = Buffer.from(encoded.subarray(0, encoded.length - 10));
    const h = start(paths);

    h.stdin.write(partial);
    h.stdin.end();

    expect(await h.exit).toBe(1);
    expect(h.events).toEqual([{ event: 'error', code: 'ABORTED' }]);
    expect(zero(partial)).toBe(true);
  });

  test('a tree that fails to decrypt reports only the count and zeroes the keys', async () => {
    const { keys, paths, frame } = await buildCase();
    await writeCipherTree(paths.cipher, keys, { 'foreign.txt': 'x' }, { version: 1, projectId: OTHER_PROJECT });
    seen.nameKeys.length = 0;
    seen.deks.length = 0;
    const h = start(paths);

    h.stdin.write(encodeFrame(frame));

    expect(await h.exit).toBe(1);
    expect(h.events).toEqual([{ event: 'error', code: 'DECRYPT_FAILED', failed: 1 }]);
    expect(seen.nameKeys.every(zero)).toBe(true);
    expect(seen.deks.length).toBeGreaterThan(0);
    expect(seen.deks.every(zero)).toBe(true);
  });

  test('abort during the tree walk stops the walk and exits 1', async () => {
    const { paths, frame } = await buildCase();
    let reads = 0;
    let started!: () => void;
    const walking = new Promise<void>((r) => (started = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const slowRead = async (path: string) => {
      reads++;
      started();
      await gate;
      return readFile(path);
    };
    const h = start(paths, { readFile: slowRead });
    h.stdin.write(encodeFrame(frame));
    await walking;

    h.stdin.write('abort\n');

    expect(await h.exit).toBe(1);
    expect(h.events).toEqual([{ event: 'error', code: 'ABORTED' }]);
    open();
    await sleep(50);
    expect(reads).toBe(1);
  });

  test('a bad frame, an unknown command and a seal before ready each exit 1 with a code', async () => {
    const garbage = start(await helperPaths());
    garbage.stdin.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    expect(await garbage.exit).toBe(1);
    expect(garbage.events).toEqual([{ event: 'error', code: 'BAD_FRAME' }]);

    for (const line of ['release', 'seal not-an-image-id', 'launch']) {
      const { paths, frame } = await buildCase();
      const h = start(paths);
      h.stdin.write(encodeFrame(frame));
      await h.next('ready');
      h.stdin.write(`${line}\n`);
      expect(await h.exit, line).toBe(1);
      expect(h.events.at(-1), line).toEqual({ event: 'error', code: 'BAD_COMMAND' });
      expect(await readdir(paths.sealed)).toEqual([]);
    }
  });
});

const REPORTS = '20261217T143000Z-0123abcd';
const PARTIAL = `${REPORTS}.reports.partial`;

async function testCase(extra: Partial<TestFrame> = {}) {
  const keys = newKeys([1, 2]);
  const paths = await helperPaths();
  await writeCipherTree(paths.cipher, keys, { 'services/api/src/main.txt': 'source', 'README.md': 'r' }, { version: 1 });
  await writeCipherTree(paths.cipher, keys, { 'services/api/Cargo.toml': '[package]' }, { version: 2 });
  const frame: TestFrame = {
    mode: 'test',
    projectId: PROJECT,
    pingDeadlineSec: 30,
    deks: [...keys.deks].map(([version, key]) => ({ version, key })),
    nameKey: keys.nameKey,
    test: { dir: 'services/api', reports: ['out/*.xml', 'cov'] },
    ...extra,
  };
  return { keys, paths, frame };
}

/** What the test container would leave under the target's dir. */
async function testOutput(paths: Paths, files: Record<string, string> = { 'out/r.xml': '<r/>', 'cov/index.html': 'c' }) {
  await writeFiles(join(paths.work, 'src', 'services', 'api'), files);
}

describe('runHelper test mode', () => {
  test('test: ready after the keys are zeroed, and seal is refused', async () => {
    const { paths, frame } = await testCase();
    const frameBytes = encodeFrame(frame);
    seen.derived.length = 0;
    seen.nameKeys.length = 0;
    seen.deks.length = 0;
    const h = start(paths);

    h.stdin.write(frameBytes);

    expect(await h.next('ready')).toEqual({ event: 'ready', files: 3, bytes: 6 + 1 + 9, skipped: 0 });
    expect(zero(frameBytes)).toBe(true);
    expect(seen.nameKeys.length).toBeGreaterThan(0);
    expect(seen.nameKeys.every(zero)).toBe(true);
    expect(seen.deks).toHaveLength(2);
    expect(seen.deks.every(zero)).toBe(true);
    // A test makes no bundle, so no artifact key is ever derived.
    expect(seen.derived).toEqual([]);
    expect(await readFile(join(paths.work, 'src', 'services', 'api', 'src', 'main.txt'), 'utf8')).toBe('source');

    h.stdin.write(`seal ${IMAGE_ID}\n`);
    expect(await h.exit).toBe(1);
    expect(h.events.at(-1)).toEqual({ event: 'error', code: 'BAD_COMMAND' });
    expect(await readdir(paths.reports)).toEqual([]);
  });

  test('export strict writes the partial folder and sends exported with counts and no path', async () => {
    const { paths, frame } = await testCase();
    const h = start(paths);
    h.stdin.write(encodeFrame(frame));
    await h.next('ready');
    await testOutput(paths);

    h.stdin.write(`export strict ${REPORTS}\n`);

    expect(await h.exit).toBe(0);
    const exported = h.events.at(-1)!;
    expect(exported).toEqual({ event: 'exported', files: 2, bytes: 5, missing: [] });
    expect(Object.keys(exported).sort()).toEqual(['bytes', 'event', 'files', 'missing']);
    // The helper never renames: the CLI does, on the host (design 5.3 step 11).
    expect(await readdir(paths.reports)).toEqual([PARTIAL]);
    expect(await listFiles(join(paths.reports, PARTIAL))).toEqual(['cov/index.html', 'out/r.xml']);
    expect(await readFile(join(paths.reports, PARTIAL, 'out', 'r.xml'), 'utf8')).toBe('<r/>');
  });

  test('export partial keeps what matched and lists the missing patterns', async () => {
    const { paths, frame } = await testCase();
    const h = start(paths);
    h.stdin.write(encodeFrame(frame));
    await h.next('ready');
    await testOutput(paths, { 'out/r.xml': '<r/>' });

    h.stdin.write(`export partial ${REPORTS}\n`);

    expect(await h.exit).toBe(0);
    expect(h.events.at(-1)).toEqual({ event: 'exported', files: 1, bytes: 4, missing: [1] });
    expect(await listFiles(join(paths.reports, PARTIAL))).toEqual(['out/r.xml']);
  });

  test('export partial with every pattern missing makes no folder', async () => {
    const { paths, frame } = await testCase();
    const h = start(paths);
    h.stdin.write(encodeFrame(frame));
    await h.next('ready');

    h.stdin.write(`export partial ${REPORTS}\n`);

    expect(await h.exit).toBe(0);
    expect(h.events.at(-1)).toEqual({ event: 'exported', files: 0, bytes: 0, missing: [0, 1] });
    expect(await readdir(paths.reports)).toEqual([]);
  });

  test('export with a bad name, before ready, or a second time is BAD_COMMAND', async () => {
    for (const line of [
      'export strict ../x',
      'export strict 20261217T143000Z-0123ABCD',
      `export strict ${REPORTS}.reports`,
      `export fast ${REPORTS}`,
      'export strict',
      `export strict ${REPORTS} extra`,
      `export  strict ${REPORTS}`,
    ]) {
      const { paths, frame } = await testCase();
      const h = start(paths);
      h.stdin.write(encodeFrame(frame));
      await h.next('ready');
      await testOutput(paths);
      h.stdin.write(`${line}\n`);
      expect(await h.exit, line).toBe(1);
      expect(h.events.at(-1), line).toEqual({ event: 'error', code: 'BAD_COMMAND' });
      expect(await readdir(paths.reports), line).toEqual([]);
    }

    // Before ready: the tree walk is still reading.
    const early = await testCase();
    const walking = start(early.paths, { readFile: () => new Promise<Buffer>(() => {}) });
    walking.stdin.write(encodeFrame(early.frame));
    walking.stdin.write(`export strict ${REPORTS}\n`);
    expect(await walking.exit).toBe(1);
    expect(walking.events).toEqual([{ event: 'error', code: 'BAD_COMMAND' }]);

    // A second export while the first one writes: the first one's folder goes too.
    const twice = await testCase();
    let writing!: () => void;
    const held = new Promise<void>((r) => (writing = r));
    const h = start(twice.paths, {
      beforeReportWrite: () => {
        writing();
        return new Promise<void>(() => {});
      },
    });
    h.stdin.write(encodeFrame(twice.frame));
    await h.next('ready');
    await testOutput(twice.paths);
    h.stdin.write(`export strict ${REPORTS}\n`);
    await held;
    h.stdin.write(`export strict ${REPORTS}\n`);
    expect(await h.exit).toBe(1);
    expect(h.events.at(-1)).toEqual({ event: 'error', code: 'BAD_COMMAND' });
    expect(await readdir(twice.paths.reports)).toEqual([]);
  });

  test('an abort after exported deletes nothing', async () => {
    const { paths, frame } = await testCase();
    const h = start(paths);
    h.stdin.write(encodeFrame(frame));
    await h.next('ready');
    await testOutput(paths);
    h.stdin.write(`export strict ${REPORTS}\n`);
    await h.next('exported');

    // job.cleanup sends abort to any helper it has not seen end.
    h.stdin.write('abort\n');
    h.stdin.end();

    expect(await h.exit).toBe(0);
    expect(await listFiles(join(paths.reports, PARTIAL))).toEqual(['cov/index.html', 'out/r.xml']);
  });

  test('a filter error sends error with the pattern and leaves no partial folder', async () => {
    // A report at a decrypted source path, and a report with a source file's bytes.
    const cases: [reports: string[], files: Record<string, string>, error: Record<string, unknown>][] = [
      [['out/*.xml', 'src'], { 'out/r.xml': '<r/>' }, { event: 'error', code: 'FROM_SOURCE', pattern: 1 }],
      [['out/*.xml'], { 'out/r.xml': 'source' }, { event: 'error', code: 'SOURCE_COPY', pattern: 0 }],
      [['out/*.xml', 'cov'], { 'out/r.xml': '<r/>' }, { event: 'error', code: 'NO_MATCH', pattern: 1 }],
    ];
    for (const [reports, files, error] of cases) {
      const { paths, frame } = await testCase({ test: { dir: 'services/api', reports } });
      const h = start(paths);
      h.stdin.write(encodeFrame(frame));
      await h.next('ready');
      await testOutput(paths, files);
      h.stdin.write(`export strict ${REPORTS}\n`);
      expect(await h.exit, String(error.code)).toBe(1);
      expect(h.events.at(-1)).toEqual(error);
      expect(await readdir(paths.reports)).toEqual([]);
    }
  });
});

describe('runHelper unseal mode', () => {
  test('unseal: ready carries the run section and what the bundle says about itself, not its target, and release exits 0', async () => {
    const { paths, frame } = await unsealCase();
    const frameBytes = encodeFrame(frame);
    const h = start(paths);

    h.stdin.write(frameBytes);

    expect(await h.next('ready')).toEqual({
      event: 'ready',
      files: 2,
      bytes: 6 + 11,
      run: RUN,
      bundle: { createdAt: '2026-11-28T12:00:00.000Z', commit: '', dirty: false, keyVersion: 5 },
    });
    expect(zero(frameBytes)).toBe(true);
    expect(await listFiles(paths.app)).toEqual(['out/app', 'out/conf/app.toml']);
    h.stdin.write('release\n');
    expect(await h.exit).toBe(0);
  });

  test('unseal: a release followed at once by the end of stdin still exits 0', async () => {
    const { paths, frame } = await unsealCase();
    const h = start(paths);
    h.stdin.write(encodeFrame(frame));
    await h.next('ready');

    h.stdin.end('release\n');

    expect(await h.exit).toBe(0);
    expect(h.events.map((e) => e.event)).toEqual(['ready']);
  });

  test('unseal: a bundle of another project fails WRONG_PROJECT and leaves /app empty', async () => {
    const { paths, frame } = await unsealCase({ projectId: OTHER_PROJECT });
    const h = start(paths);

    h.stdin.write(encodeFrame(frame));

    expect(await h.exit).toBe(1);
    expect(h.events).toEqual([{ event: 'error', code: 'WRONG_PROJECT' }]);
    expect(await readdir(paths.app)).toEqual([]);
  });
});

describe('runHelper and where the plaintext goes', () => {
  test('a folder that is not on tmpfs gets nothing, in every mode, and the keys are zeroed', async () => {
    const [building, testing, unsealing] = [await buildCase(), await testCase(), await unsealCase()];
    for (const { mode, paths, frame, folder } of [
      { mode: 'build', ...building, folder: building.paths.work },
      { mode: 'test', ...testing, folder: testing.paths.work },
      { mode: 'unseal', ...unsealing, folder: unsealing.paths.app },
    ]) {
      const frameBytes = encodeFrame(frame);
      const asked: string[] = [];
      const h = start(paths, { isTmpfs: async (path) => (asked.push(path), false) });

      h.stdin.write(frameBytes);

      expect(await h.exit, mode).toBe(1);
      expect(h.events, mode).toEqual([{ event: 'error', code: 'NOT_TMPFS' }]);
      expect(asked, mode).toEqual([folder]);
      expect(await readdir(folder), mode).toEqual([]);
      expect(zero(frameBytes), mode).toBe(true);
    }
  });

  test('a check that never answers does not outlive the ping deadline', async () => {
    const { paths, frame } = await buildCase({ pingDeadlineSec: 0.2 });
    const h = start(paths, { isTmpfs: () => new Promise<boolean>(() => {}) });
    h.stdin.write(encodeFrame(frame));
    expect(await h.exit).toBe(1);
    expect(h.events).toEqual([{ event: 'error', code: 'PING_TIMEOUT' }]);
  });

  test('only a folder that is there and on tmpfs counts', async () => {
    expect(await isTmpfs(join(await tempDir(), 'missing'))).toBe(false);
    if (process.platform === 'linux') {
      expect(await isTmpfs('/dev/shm')).toBe(true);
      expect(await isTmpfs('/proc')).toBe(false);
    } else {
      expect(await isTmpfs(await tempDir())).toBe(false);
    }
  });
});

describe('runHelper deadlines', () => {
  // The command pings while the helper works. Without it, a slow disk lets the short deadline pass before
  // 'ready', and the test fails for the wrong reason. `then` runs before the pings stop.
  async function readyWhilePinged(h: ReturnType<typeof start>, then?: () => Promise<void>): Promise<void> {
    const timer = setInterval(() => h.stdin.write('ping\n'), 50);
    try {
      await h.next('ready');
      await then?.();
    } finally {
      clearInterval(timer);
    }
  }

  test('a missing ping for the deadline ends the helper with exit 1 in every phase', async () => {
    // Before the frame.
    const idle = start(await helperPaths(), { frameDeadlineMs: 100 });
    expect(await idle.exit).toBe(1);
    expect(idle.events).toEqual([{ event: 'error', code: 'PING_TIMEOUT' }]);

    // During the tree walk: the read never returns.
    const walk = await buildCase({ pingDeadlineSec: 0.2 });
    const stuck = start(walk.paths, { readFile: () => new Promise<Buffer>(() => {}) });
    stuck.stdin.write(encodeFrame(walk.frame));
    expect(await stuck.exit).toBe(1);
    expect(stuck.events).toEqual([{ event: 'error', code: 'PING_TIMEOUT' }]);

    // Built and waiting for seal.
    const waiting = await buildCase({ pingDeadlineSec: 0.5 });
    const built = start(waiting.paths);
    built.stdin.write(encodeFrame(waiting.frame));
    await readyWhilePinged(built);
    expect(await built.exit).toBe(1);
    expect(built.events.at(-1)).toEqual({ event: 'error', code: 'PING_TIMEOUT' });
    expect(await readdir(waiting.paths.sealed)).toEqual([]);

    // Unsealed and waiting for release.
    const unsealed = await unsealCase({ pingDeadlineSec: 0.5 });
    const app = start(unsealed.paths);
    app.stdin.write(encodeFrame(unsealed.frame));
    await readyWhilePinged(app);
    expect(await app.exit).toBe(1);
    expect(app.events.at(-1)).toEqual({ event: 'error', code: 'PING_TIMEOUT' });

    // Test mode, decrypted and waiting for export.
    const tested = await testCase({ pingDeadlineSec: 0.5 });
    const idleTest = start(tested.paths);
    idleTest.stdin.write(encodeFrame(tested.frame));
    await readyWhilePinged(idleTest);
    expect(await idleTest.exit).toBe(1);
    expect(idleTest.events.at(-1)).toEqual({ event: 'error', code: 'PING_TIMEOUT' });
    expect(await readdir(tested.paths.reports)).toEqual([]);

    // Test mode, exporting, with the write held before its first file: the partial folder exists
    // when the deadline passes, and is gone after it.
    const exporting = await testCase({ pingDeadlineSec: 0.5 });
    let reached!: () => void;
    const atWrite = new Promise<void>((r) => (reached = r));
    const heldWrite = start(exporting.paths, {
      beforeReportWrite: () => {
        reached();
        return new Promise<void>(() => {});
      },
    });
    heldWrite.stdin.write(encodeFrame(exporting.frame));
    await readyWhilePinged(heldWrite, () => testOutput(exporting.paths));
    // A fresh deadline, so the export arrives before it.
    heldWrite.stdin.write(`ping\nexport strict ${REPORTS}\n`);
    await atWrite;
    expect(await readdir(exporting.paths.reports)).toEqual([PARTIAL]);
    expect(await heldWrite.exit).toBe(1);
    expect(heldWrite.events.at(-1)).toEqual({ event: 'error', code: 'PING_TIMEOUT' });
    expect(await readdir(exporting.paths.reports)).toEqual([]);
  });

  test('each ping extends the deadline', async () => {
    const { paths, frame } = await buildCase({ pingDeadlineSec: 0.5 });
    const h = start(paths);
    h.stdin.write(encodeFrame(frame));
    await readyWhilePinged(h);
    let exited = false;
    void h.exit.then(() => (exited = true));

    for (let i = 0; i < 8; i++) {
      await sleep(100);
      h.stdin.write('ping\n');
    }

    expect(exited).toBe(false);
    await writeFiles(join(paths.work, 'src', 'services', 'api'), { 'out/app': 'compiled' });
    h.stdin.write(`seal ${IMAGE_ID}\n`);
    expect(await h.exit).toBe(0);
  });
});
