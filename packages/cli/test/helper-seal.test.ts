import { randomBytes } from 'node:crypto';
import { chmod, readdir, readFile, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { parseBundleHeader } from '@sbuild/crypto';
import { describe, expect, test, vi } from 'vitest';
import { HelperError } from '../src/helper/errors.js';
import type { Manifest } from '../src/helper/payload.js';
import { collectArtifacts, sealTo } from '../src/helper/seal.js';
import { IMAGE_ID, OUTPUT_NAME, PROJECT, RUN, openBundle, useTempDirs, win32, writeFiles } from './helper-fixtures.js';

const tempDir = useTempDirs();

const manifestBase: Omit<Manifest, 'files'> = {
  v: 1,
  target: 'api',
  createdAt: '2026-11-28T12:00:00.000Z',
  source: { commit: 'c'.repeat(40), dirty: false, buildImage: IMAGE_ID },
  run: RUN,
};

describe('collectArtifacts', () => {
  test('collects regular files per pattern and names the pattern that matched nothing', async () => {
    const root = await tempDir();
    await writeFiles(root, {
      'bin/app': 'app!',
      'lib/a.so': 'a',
      'lib/sub/b.so': 'bb',
      'docs/x.md': 'not collected',
      '.hidden/c': 'ccc',
    });

    const files = await collectArtifacts(root, ['bin/app', 'lib/**', '.hidden', 'lib/a.so']);

    expect(files).toEqual([
      { path: '.hidden/c', mode: 0o644, size: 3 },
      { path: 'bin/app', mode: 0o644, size: 4 },
      { path: 'lib/a.so', mode: 0o644, size: 1 },
      { path: 'lib/sub/b.so', mode: 0o644, size: 2 },
    ]);
    const err = await collectArtifacts(root, ['bin/app', 'nothing/*', 'docs']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HelperError);
    expect(err).toMatchObject({ code: 'NO_MATCH', detail: { pattern: 1 } });
    expect(await collectArtifacts(join(root, 'missing'), ['x']).catch((e: unknown) => e)).toMatchObject({
      code: 'NO_MATCH',
      detail: { pattern: 0 },
    });
  });

  test.skipIf(win32)('a symlink artifact is an error', async () => {
    const root = await tempDir();
    await writeFiles(root, { 'out/real': 'r' });
    await symlink(join(root, 'out', 'real'), join(root, 'out', 'link'));

    expect(await collectArtifacts(root, ['out/**']).catch((e: unknown) => e)).toMatchObject({ code: 'NOT_REGULAR' });
    // A symlink no pattern matches is no concern.
    expect(await collectArtifacts(root, ['out/real'])).toEqual([{ path: 'out/real', mode: 0o644, size: 1 }]);
  });

  test.skipIf(win32)('collectArtifacts keeps an executable bit as 0o755', async () => {
    const root = await tempDir();
    await writeFiles(root, { 'a': 'a', 'b': 'b', 'c': 'c' });
    await chmod(join(root, 'a'), 0o700);
    await chmod(join(root, 'b'), 0o640);
    await chmod(join(root, 'c'), 0o701);

    expect(await collectArtifacts(root, ['*'])).toEqual([
      { path: 'a', mode: 0o755, size: 1 },
      { path: 'b', mode: 0o644, size: 1 },
      { path: 'c', mode: 0o755, size: 1 },
    ]);
  });
});

describe('sealTo', () => {
  async function sealCase(rename?: (from: string, to: string) => Promise<void>) {
    const root = await tempDir();
    const outDir = await tempDir();
    await writeFiles(root, { 'out/app': randomBytes(1500), 'out/한글.txt': '내용' });
    const artifactKey = randomBytes(32);
    const header = { projectId: PROJECT, dekVersion: 3, bundleId: randomBytes(16) };
    const run = sealTo({
      root,
      patterns: ['out'],
      outDir,
      outputName: OUTPUT_NAME,
      artifactKey,
      header,
      manifest: manifestBase,
      rename,
      retryDelayMs: 1,
    });
    return { root, outDir, artifactKey, header, run };
  }

  test('seals the collected files into a bundle the opener reads back', async () => {
    const { root, outDir, artifactKey, header, run } = await sealCase();

    expect(await run).toEqual({ files: 2, bytes: 1500 + Buffer.byteLength('내용') });

    expect(await readdir(outDir)).toEqual([OUTPUT_NAME]);
    const bytes = await readFile(join(outDir, OUTPUT_NAME));
    expect(parseBundleHeader(bytes)).toEqual(header);
    const { manifest, files } = await openBundle(join(outDir, OUTPUT_NAME), artifactKey);
    expect(manifest).toEqual({
      ...manifestBase,
      files: [
        { path: 'out/app', mode: 0o644, size: 1500 },
        { path: 'out/한글.txt', mode: 0o644, size: Buffer.byteLength('내용') },
      ],
    });
    expect(files[0]!.equals(await readFile(join(root, 'out', 'app')))).toBe(true);
    expect(files[1]!.toString()).toBe('내용');
  });

  test('the partial file is renamed after retries when the rename is refused twice', async () => {
    const calls: string[][] = [];
    const flaky = async (from: string, to: string) => {
      calls.push([from, to]);
      if (calls.length <= 2) throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM' });
      await rename(from, to);
    };
    const { outDir, run } = await sealCase(flaky);

    await run;

    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual([join(outDir, `${OUTPUT_NAME}.partial`), join(outDir, OUTPUT_NAME)]);
    expect(await readdir(outDir)).toEqual([OUTPUT_NAME]);
  });

  test('a rename that keeps failing removes the partial file', async () => {
    let calls = 0;
    const refused = async () => {
      calls++;
      throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM' });
    };
    const { outDir, run } = await sealCase(refused);

    expect(await run.catch((e: unknown) => e)).toMatchObject({ code: 'WRITE_FAILED' });
    expect(calls).toBe(21);
    expect(await readdir(outDir)).toEqual([]);
  });

  test('an abort that arrives while the bundle is renamed leaves no bundle', async () => {
    const controller = new AbortController();
    const root = await tempDir();
    const outDir = await tempDir();
    await writeFiles(root, { 'out/a': 'a' });
    const abortingRename = async (from: string, to: string) => {
      controller.abort();
      await rename(from, to);
    };

    const err = await sealTo({
      root,
      patterns: ['out'],
      outDir,
      outputName: OUTPUT_NAME,
      artifactKey: randomBytes(32),
      header: { projectId: PROJECT, dekVersion: 1, bundleId: randomBytes(16) },
      manifest: manifestBase,
      signal: controller.signal,
      rename: abortingRename,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(await readdir(outDir)).toEqual([]);
  });

  test('an abort while the files are sealed removes the partial file', async () => {
    const controller = new AbortController();
    const root = await tempDir();
    const outDir = await tempDir();
    await writeFiles(root, { 'out/big': randomBytes(64 * 1024 * 1024) });
    const run = sealTo({
      root,
      patterns: ['out'],
      outDir,
      outputName: OUTPUT_NAME,
      artifactKey: randomBytes(32),
      header: { projectId: PROJECT, dekVersion: 1, bundleId: randomBytes(16) },
      manifest: manifestBase,
      signal: controller.signal,
    });
    run.catch(() => undefined);
    await vi.waitFor(async () => expect(await readdir(outDir)).toEqual([`${OUTPUT_NAME}.partial`]), { timeout: 5000, interval: 1 });

    controller.abort();

    expect(await run.catch((e: unknown) => e)).toBeInstanceOf(Error);
    expect(await readdir(outDir)).toEqual([]);
  });

  test('an aborted seal removes the partial file', async () => {
    const root = await tempDir();
    const outDir = await tempDir();
    await writeFiles(root, { 'out/a': randomBytes(3 * 1024 * 1024) });
    const controller = new AbortController();
    controller.abort();

    const err = await sealTo({
      root,
      patterns: ['out'],
      outDir,
      outputName: OUTPUT_NAME,
      artifactKey: randomBytes(32),
      header: { projectId: PROJECT, dekVersion: 1, bundleId: randomBytes(16) },
      manifest: manifestBase,
      signal: controller.signal,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(await readdir(outDir)).toEqual([]);
  });
});
