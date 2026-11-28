import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { HelperError } from '../src/helper/errors.js';
import { decryptTree } from '../src/helper/tree.js';
import { PROJECT, keyLookup, newKeys, useTempDirs, writeCipherTree } from './helper-fixtures.js';

// A full tmpfs cannot be made in a unit test, so the plaintext writes are made to fail as it fails.
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return { ...real, mkdir: vi.fn(real.mkdir), writeFile: vi.fn(real.writeFile) };
});

const tempDir = useTempDirs();
const enospc = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

async function clone() {
  const cipher = await tempDir();
  const plain = join(await tempDir(), 'src');
  const keys = newKeys([1]);
  await writeCipherTree(cipher, keys, { 'a/big.bin': 'x'.repeat(1000) }, { version: 1 });
  const walk = () => decryptTree({ cipherRoot: cipher, plainRoot: plain, projectId: PROJECT, nameKey: keys.nameKey, getKey: keyLookup(keys) });
  return { walk };
}

describe('decryptTree on a full build volume', () => {
  test('a file write that finds the volume full fails as NO_SPACE', async () => {
    const { walk } = await clone();
    vi.mocked(writeFile).mockRejectedValueOnce(enospc());

    const err = await walk().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HelperError);
    expect(err).toMatchObject({ code: 'NO_SPACE', detail: {} });
  });

  test('a folder that finds the volume out of inodes fails as NO_SPACE', async () => {
    const { walk } = await clone();
    // The first mkdir makes the plaintext root; the second is the folder `a`.
    vi.mocked(mkdir).mockImplementationOnce(vi.mocked(mkdir).getMockImplementation()!).mockRejectedValueOnce(enospc());

    expect(await walk().catch((e: unknown) => e)).toMatchObject({ code: 'NO_SPACE' });
  });

  test('another write error is not called NO_SPACE', async () => {
    const { walk } = await clone();
    vi.mocked(writeFile).mockRejectedValueOnce(Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' }));

    expect(await walk().catch((e: unknown) => e)).toMatchObject({ code: 'EIO' });
  });
});
