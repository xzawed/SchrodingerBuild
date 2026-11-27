import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import type { Manifest } from '../src/helper/payload.js';
import { sealTo } from '../src/helper/seal.js';
import { unsealTo } from '../src/helper/unseal.js';
import { IMAGE_ID, OTHER_PROJECT, OUTPUT_NAME, PROJECT, RUN, listFiles, useTempDirs, win32, writeFiles } from './helper-fixtures.js';

const tempDir = useTempDirs();

const manifestBase: Omit<Manifest, 'files'> = {
  v: 1,
  target: 'api',
  createdAt: '2026-11-28T12:00:00.000Z',
  source: { commit: 'c'.repeat(40), dirty: false, buildImage: IMAGE_ID },
  run: RUN,
};

/** Seals `files` into a bundle and returns its path and artifact key. `modes` is applied before sealing. */
async function bundleOf(
  files: Record<string, string | Buffer>,
  opts: { projectId?: string; dekVersion?: number; modes?: Record<string, number> } = {},
) {
  const root = await tempDir();
  const outDir = await tempDir();
  await writeFiles(root, files);
  for (const [rel, mode] of Object.entries(opts.modes ?? {})) await chmod(join(root, ...rel.split('/')), mode);
  const artifactKey = randomBytes(32);
  const dekVersion = opts.dekVersion ?? 4;
  await sealTo({
    root,
    patterns: Object.keys(files),
    outDir,
    outputName: OUTPUT_NAME,
    artifactKey,
    header: { projectId: opts.projectId ?? PROJECT, dekVersion, bundleId: randomBytes(16) },
    manifest: manifestBase,
  });
  return { bundlePath: join(outDir, OUTPUT_NAME), artifactKey, dekVersion };
}

const lookup = (key: Buffer, version: number) => (p: string, v: number) => (p === PROJECT && v === version ? key : undefined);

describe('unsealTo', () => {
  test('unseals the files and returns the manifest', async () => {
    const big = randomBytes(1024 * 1024 + 5);
    const { bundlePath, artifactKey, dekVersion } = await bundleOf({ 'out/app': big, 'out/한글/설정.txt': '값', 'empty': '' });
    const app = await tempDir();

    const result = await unsealTo({ bundlePath, appRoot: app, projectId: PROJECT, getArtifactKey: lookup(artifactKey, dekVersion) });

    expect(result.files).toBe(3);
    expect(result.bytes).toBe(big.length + Buffer.byteLength('값'));
    expect(result.manifest.run).toEqual(RUN);
    expect(await listFiles(app)).toEqual(['empty', 'out/app', 'out/한글/설정.txt']);
    expect((await readFile(join(app, 'out', 'app'))).equals(big)).toBe(true);
    expect(await readFile(join(app, 'out', '한글', '설정.txt'), 'utf8')).toBe('값');
  });

  test.skipIf(win32)('unseals with modes and the 0o755 file is executable', async () => {
    const { bundlePath, artifactKey, dekVersion } = await bundleOf(
      { 'out/run.sh': '#!/bin/sh\necho sealed-and-running\n', 'out/data.txt': 'd' },
      { modes: { 'out/run.sh': 0o700, 'out/data.txt': 0o600 } },
    );
    const app = await tempDir();

    // A narrow umask must not narrow the modes: the app may run as any user.
    const old = process.umask(0o077);
    try {
      await unsealTo({ bundlePath, appRoot: app, projectId: PROJECT, getArtifactKey: lookup(artifactKey, dekVersion) });
    } finally {
      process.umask(old);
    }

    expect((await stat(join(app, 'out', 'run.sh'))).mode & 0o777).toBe(0o755);
    expect((await stat(join(app, 'out', 'data.txt'))).mode & 0o777).toBe(0o644);
    expect((await stat(join(app, 'out'))).mode & 0o777).toBe(0o755);
    const ran = spawnSync(join(app, 'out', 'run.sh'), { encoding: 'utf8' });
    expect(ran.stdout).toBe('sealed-and-running\n');
  });

  test('a bundle of another project is refused before any key lookup', async () => {
    const { bundlePath, artifactKey } = await bundleOf({ 'out/app': 'x' }, { projectId: OTHER_PROJECT });
    const app = await tempDir();
    const getArtifactKey = vi.fn(() => artifactKey);

    const err = await unsealTo({ bundlePath, appRoot: app, projectId: PROJECT, getArtifactKey }).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'WRONG_PROJECT' });
    expect(getArtifactKey).not.toHaveBeenCalled();
    expect(await readdir(app)).toEqual([]);
  });

  test('a bundle of an unknown key version fails UNKNOWN_KEY', async () => {
    const { bundlePath, artifactKey } = await bundleOf({ 'out/app': 'x' }, { dekVersion: 9 });
    const app = await tempDir();

    const err = await unsealTo({ bundlePath, appRoot: app, projectId: PROJECT, getArtifactKey: lookup(artifactKey, 4) }).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'UNKNOWN_KEY' });
  });

  test('a tampered bundle empties the app folder and fails TAMPERED', async () => {
    // The first file fills the first chunk, so it is written before the tampered last chunk is read.
    const { bundlePath, artifactKey, dekVersion } = await bundleOf({ 'a/first': randomBytes(1024 * 1024 + 100), 'b/second': 'tail' });
    const bytes = await readFile(bundlePath);
    bytes[bytes.length - 20] ^= 0x01;
    await writeFile(bundlePath, bytes);
    const app = await tempDir();
    await mkdir(join(app, 'stale'));

    const err = await unsealTo({ bundlePath, appRoot: app, projectId: PROJECT, getArtifactKey: lookup(artifactKey, dekVersion) }).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'TAMPERED' });
    expect(await readdir(app)).toEqual([]);
  });

  test('a bundle path that is a folder or not a bundle is refused', async () => {
    const app = await tempDir();
    const dir = await tempDir();
    const notBundle = join(dir, 'x.sbx');
    await writeFile(notBundle, 'SCHR this is something else entirely');
    const getArtifactKey = vi.fn();

    for (const bundlePath of [dir, notBundle, join(dir, 'missing.sbx')]) {
      await mkdir(join(app, 'stale'), { recursive: true });
      const err = await unsealTo({ bundlePath, appRoot: app, projectId: PROJECT, getArtifactKey }).catch((e: unknown) => e);
      expect(err, bundlePath).toMatchObject({ code: 'BAD_BUNDLE' });
      expect(await readdir(app), bundlePath).toEqual([]);
    }
    expect(getArtifactKey).not.toHaveBeenCalled();
  });
});
