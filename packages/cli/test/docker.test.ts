import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { assertBindSource, BindSourceError } from '../src/docker.js';
import { useTempDirs } from './helper-fixtures.js';

const tempDir = useTempDirs();

test('assertBindSource rejects a missing path and a wrong kind', async () => {
  const root = await tempDir();
  const dir = join(root, 'out');
  const file = join(root, 'guard');
  await mkdir(dir);
  await writeFile(file, 'binary');

  await expect(assertBindSource(dir, 'dir')).resolves.toBeUndefined();
  await expect(assertBindSource(file, 'file')).resolves.toBeUndefined();

  // Docker Desktop would create an empty folder for the missing one and bind it (spike S4).
  for (const [path, kind, code] of [
    [join(root, 'missing'), 'dir', 'MISSING'],
    [join(root, 'missing'), 'file', 'MISSING'],
    [file, 'dir', 'WRONG_KIND'],
    [dir, 'file', 'WRONG_KIND'],
  ] as const) {
    const err = await assertBindSource(path, kind).catch((e: unknown) => e);
    expect(err, `${path} ${kind}`).toBeInstanceOf(BindSourceError);
    expect(err).toMatchObject({ code });
  }
});
