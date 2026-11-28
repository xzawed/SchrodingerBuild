import { randomBytes } from 'node:crypto';
import { appendFile, readdir, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { HelperError } from '../src/helper/errors.js';
import type { Manifest } from '../src/helper/payload.js';
import { sealTo } from '../src/helper/seal.js';
import { IMAGE_ID, OUTPUT_NAME, PROJECT, RUN, useTempDirs, writeFiles } from './helper-fixtures.js';

// The artifacts are listed (lstat) before they are read. A test hook runs between the two, as a build
// that still writes its output would.
const hooks = vi.hoisted(() => ({ beforeRead: undefined as ((path: string) => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const open = (async (path: string, flags?: string | number, mode?: number) => {
    if (typeof flags === 'number') await hooks.beforeRead?.(String(path));
    return real.open(path, flags, mode);
  }) as typeof real.open;
  return { ...real, open };
});

const tempDir = useTempDirs();

const manifestBase: Omit<Manifest, 'files'> = {
  v: 1,
  target: 'api',
  createdAt: '2026-11-28T12:00:00.000Z',
  source: { commit: 'c'.repeat(40), dirty: false, buildImage: IMAGE_ID },
  run: RUN,
};

async function sealChanging(change: (path: string) => Promise<void>) {
  const root = await tempDir();
  const outDir = await tempDir();
  await writeFiles(root, { 'out/app': randomBytes(3000) });
  hooks.beforeRead = async (path) => {
    hooks.beforeRead = undefined;
    await change(path);
  };
  const err = await sealTo({
    root,
    patterns: ['out'],
    outDir,
    outputName: OUTPUT_NAME,
    artifactKey: randomBytes(32),
    header: { projectId: PROJECT, dekVersion: 1, bundleId: randomBytes(16) },
    manifest: manifestBase,
  }).catch((e: unknown) => e);
  return { err, outDir, root };
}

describe('sealTo with an artifact that changes after it was listed', () => {
  test('a shorter artifact fails as ARTIFACT_CHANGED and leaves no bundle', async () => {
    const { err, outDir, root } = await sealChanging((path) => truncate(path, 1000));

    expect(err).toBeInstanceOf(HelperError);
    expect(err).toMatchObject({ code: 'ARTIFACT_CHANGED' });
    expect(await readdir(outDir)).toEqual([]);
    expect(await readdir(join(root, 'out'))).toEqual(['app']);
  });

  test('a longer artifact fails as ARTIFACT_CHANGED and leaves no bundle', async () => {
    const { err, outDir } = await sealChanging((path) => appendFile(path, randomBytes(5000)));

    expect(err).toMatchObject({ code: 'ARTIFACT_CHANGED' });
    expect(await readdir(outDir)).toEqual([]);
  });
});
