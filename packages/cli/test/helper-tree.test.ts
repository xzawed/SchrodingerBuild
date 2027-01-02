import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encryptPath } from '@sbuild/crypto';
import { describe, expect, test } from 'vitest';
import { decryptTree, readNoFollow, TreeError, type SourceRecord } from '../src/helper/tree.js';
import {
  OTHER_PROJECT,
  PROJECT,
  cipherPath,
  keyLookup,
  listFiles,
  newKeys,
  useTempDirs,
  win32,
  writeCipherTree,
} from './helper-fixtures.js';

const tempDir = useTempDirs();

async function roots() {
  return { cipher: await tempDir(), plain: join(await tempDir(), 'src') };
}

describe('decryptTree', () => {
  test('decrypts nested and Korean names', async () => {
    const { cipher, plain } = await roots();
    const keys = newKeys([1, 2]);
    const v1 = { 'README.md': 'readme', 'src/main.rs': 'fn main() {}', 'src/한글/파일.txt': '내용', 'empty.txt': '' };
    await writeCipherTree(cipher, keys, v1, { version: 1 });
    await writeCipherTree(cipher, keys, { 'src/v2.txt': 'two' }, { version: 2 });
    await mkdir(cipherPath(cipher, keys, 'docs/empty-dir'), { recursive: true });

    const result = await decryptTree({ cipherRoot: cipher, plainRoot: plain, projectId: PROJECT, nameKey: keys.nameKey, getKey: keyLookup(keys) });

    const bytes = [...Object.values(v1), 'two'].reduce((n, s) => n + Buffer.byteLength(s), 0);
    expect(result).toEqual({ files: 5, bytes, skipped: 0 });
    expect(await listFiles(plain)).toEqual(['README.md', 'empty.txt', 'src/main.rs', 'src/v2.txt', 'src/한글/파일.txt']);
    expect(await readFile(join(plain, 'src', '한글', '파일.txt'), 'utf8')).toBe('내용');
    expect(await readFile(join(plain, 'src', 'v2.txt'), 'utf8')).toBe('two');
    expect(await listFiles(join(plain, 'docs', 'empty-dir'))).toEqual([]);
  });

  test('decryptTree records paths and the hashes of non-empty plaintexts when asked', async () => {
    const { cipher, plain } = await roots();
    const keys = newKeys();
    const files = { 'a.txt': 'hello', 'sub/b.txt': 'x', 'empty.py': '' };
    await writeCipherTree(cipher, keys, files);
    const record: SourceRecord = { paths: new Set(), hashes: new Set() };
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');

    await decryptTree({ cipherRoot: cipher, plainRoot: plain, projectId: PROJECT, nameKey: keys.nameKey, getKey: keyLookup(keys), record });

    expect([...record.paths].sort()).toEqual(['a.txt', 'empty.py', 'sub/b.txt']);
    // An empty file is not a hash: every empty report would match it (design 5.4).
    expect([...record.hashes].sort()).toEqual([sha('hello'), sha('x')].sort());
    // Taking the hash leaves what was written as it was.
    expect(await readFile(join(plain, 'a.txt'), 'utf8')).toBe('hello');
    expect(await readFile(join(plain, 'sub', 'b.txt'), 'utf8')).toBe('x');

    // Without a record, a build walk keeps nothing.
    const other = await roots();
    await writeCipherTree(other.cipher, keys, files);
    await expect(
      decryptTree({ cipherRoot: other.cipher, plainRoot: other.plain, projectId: PROJECT, nameKey: keys.nameKey, getKey: keyLookup(keys) }),
    ).resolves.toMatchObject({ files: 3 });
  });

  test.skipIf(win32)('skips .git, .sbtmp- files and symlinks', async () => {
    const { cipher, plain } = await roots();
    const keys = newKeys();
    await writeCipherTree(cipher, keys, { 'a.txt': 'a', 'sub/b.txt': 'b' });
    // Ciphertext names the repository never encrypts: git's own folder at any depth and sync temp files.
    await mkdir(join(cipher, '.git'));
    await writeFile(join(cipher, '.git', 'HEAD'), 'ref: refs/heads/master\n');
    await mkdir(join(cipherPath(cipher, keys, 'sub'), '.git'));
    await writeFile(join(cipherPath(cipher, keys, 'sub'), '.git', 'config'), 'x');
    await writeFile(join(cipher, '.sbtmp-0123'), 'partial');
    await writeFile(join(cipherPath(cipher, keys, 'sub'), '.sbtmp-4567'), 'partial');
    // Plaintext names the sync never writes, as the sync engine skips them after decrypting the name.
    await writeCipherTree(cipher, keys, { 'sub/.git/HEAD': 'x', 'sub/.sbtmp-89ab': 'x' });
    // A symlink is not followed, and it is counted.
    await symlink(cipherPath(cipher, keys, 'a.txt'), cipherPath(cipher, keys, 'link'));

    const result = await decryptTree({ cipherRoot: cipher, plainRoot: plain, projectId: PROJECT, nameKey: keys.nameKey, getKey: keyLookup(keys) });

    expect(result).toEqual({ files: 2, bytes: 2, skipped: 1 });
    expect(await listFiles(plain)).toEqual(['a.txt', 'sub/b.txt']);
  });

  test('a foreign-project file and a plaintext file fail as DECRYPT_FAILED with a count', async () => {
    const { cipher, plain } = await roots();
    const keys = newKeys([1]);
    await writeCipherTree(cipher, keys, { 'ok.txt': 'fine' });
    await writeCipherTree(cipher, keys, { 'foreign.txt': 'theirs' }, { projectId: OTHER_PROJECT });
    await writeFile(cipherPath(cipher, keys, 'plain.txt'), 'never encrypted');
    await writeFile(join(cipher, 'NOT-A-NAME'), 'x');
    const other = newKeys([7]);
    other.nameKey = keys.nameKey;
    await writeCipherTree(cipher, other, { 'no-key.txt': 'version 7' }, { version: 7 });

    const err = await decryptTree({
      cipherRoot: cipher,
      plainRoot: plain,
      projectId: PROJECT,
      nameKey: keys.nameKey,
      getKey: keyLookup(keys),
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TreeError);
    expect(err).toMatchObject({ code: 'DECRYPT_FAILED', failed: 4 });
    for (const name of ['foreign', 'plain', 'NOT-A-NAME', 'no-key', 'ok']) expect((err as Error).message).not.toContain(name);
  });

  test('a changed byte of a file, in its header, its content or its tag, fails as DECRYPT_FAILED and the file is not written', async () => {
    const keys = newKeys();
    const content = 'the content of the file';
    for (const [part, at] of Object.entries({ header: 0, content: -17, tag: -1 })) {
      const { cipher, plain } = await roots();
      await writeCipherTree(cipher, keys, { 'ok.txt': 'fine', 'src/changed.txt': content });
      const path = cipherPath(cipher, keys, 'src/changed.txt');
      const bytes = await readFile(path);
      bytes[at < 0 ? bytes.length + at : at]! ^= 1;
      await writeFile(path, bytes);

      await expect(
        decryptTree({ cipherRoot: cipher, plainRoot: plain, projectId: PROJECT, nameKey: keys.nameKey, getKey: keyLookup(keys) }),
        part,
      ).rejects.toMatchObject({ code: 'DECRYPT_FAILED', failed: 1 });
      expect(await listFiles(plain).catch(() => []), part).not.toContain('src/changed.txt');
    }
  });

  test('a file that vanishes during the walk fails the build as SOURCE_CHANGED', async () => {
    const { cipher, plain } = await roots();
    const keys = newKeys();
    await writeCipherTree(cipher, keys, { 'a.txt': 'a', 'b.txt': 'b', 'c/d.txt': 'd' });
    let reads = 0;
    // The sync replaced the file between the listing and the read.
    const vanishing = async (path: string): Promise<Buffer> => {
      if (reads++ === 1) await unlink(path);
      return readFile(path);
    };

    const err = await decryptTree({
      cipherRoot: cipher,
      plainRoot: plain,
      projectId: PROJECT,
      nameKey: keys.nameKey,
      getKey: keyLookup(keys),
      readFile: vanishing,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TreeError);
    expect(err).toMatchObject({ code: 'SOURCE_CHANGED' });
  });

  test('a listed file that became a folder fails as SOURCE_CHANGED', async () => {
    const { cipher, plain } = await roots();
    const keys = newKeys();
    await writeCipherTree(cipher, keys, { 'a.txt': 'a' });
    const intoFolder = async (path: string): Promise<Buffer> => {
      await unlink(path);
      await mkdir(path);
      return readNoFollow(path);
    };

    await expect(
      decryptTree({ cipherRoot: cipher, plainRoot: plain, projectId: PROJECT, nameKey: keys.nameKey, getKey: keyLookup(keys), readFile: intoFolder }),
    ).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
  });

  test.skipIf(win32)('a listed file that became a symlink or a FIFO fails as SOURCE_CHANGED without blocking', async () => {
    for (const swap of ['symlink', 'fifo'] as const) {
      const { cipher, plain } = await roots();
      const keys = newKeys();
      await writeCipherTree(cipher, keys, { 'a.txt': 'a', 'b.txt': 'b' });
      const swapped = async (path: string): Promise<Buffer> => {
        await unlink(path);
        if (swap === 'symlink') await symlink(cipherPath(cipher, keys, 'b.txt'), path);
        else execFileSync('mkfifo', [path]);
        return readNoFollow(path);
      };

      await expect(
        decryptTree({ cipherRoot: cipher, plainRoot: plain, projectId: PROJECT, nameKey: keys.nameKey, getKey: keyLookup(keys), readFile: swapped }),
        swap,
      ).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    }
  });

  test.skipIf(win32)('decrypted files are 0644 and folders 0755', async () => {
    const { cipher, plain } = await roots();
    const keys = newKeys();
    await writeCipherTree(cipher, keys, { 'run.sh': '#!/bin/sh\n', 'sub/x.txt': 'x' });
    const old = process.umask(0o077);
    try {
      await decryptTree({ cipherRoot: cipher, plainRoot: plain, projectId: PROJECT, nameKey: keys.nameKey, getKey: keyLookup(keys) });
    } finally {
      process.umask(old);
    }

    expect((await stat(join(plain, 'run.sh'))).mode & 0o777).toBe(0o644);
    expect((await stat(join(plain, 'sub', 'x.txt'))).mode & 0o777).toBe(0o644);
    expect((await stat(join(plain, 'sub'))).mode & 0o777).toBe(0o755);
    expect((await stat(plain)).mode & 0o777).toBe(0o755);
  });

  test('an aborted walk stops before the next entry', async () => {
    const { cipher, plain } = await roots();
    const keys = newKeys();
    await writeCipherTree(cipher, keys, { 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
    const controller = new AbortController();
    let reads = 0;
    const abortingRead = async (path: string): Promise<Buffer> => {
      reads++;
      controller.abort();
      return readFile(path);
    };

    const err = await decryptTree({
      cipherRoot: cipher,
      plainRoot: plain,
      projectId: PROJECT,
      nameKey: keys.nameKey,
      getKey: keyLookup(keys),
      readFile: abortingRead,
      signal: controller.signal,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(reads).toBe(1);
  });

  test('a name that decrypts in the wrong folder fails', async () => {
    const { cipher, plain } = await roots();
    const keys = newKeys();
    await writeCipherTree(cipher, keys, { 'a/x.txt': 'x' });
    // The name of a/x.txt moved under b/: the name's IV binds its parent, so it no longer decrypts.
    const moved = join(cipherPath(cipher, keys, 'b'), encryptPath(keys.nameKey, 'a/x.txt').split('/')[1]!);
    await mkdir(cipherPath(cipher, keys, 'b'), { recursive: true });
    await writeFile(moved, await readFile(cipherPath(cipher, keys, 'a/x.txt')));

    await expect(
      decryptTree({ cipherRoot: cipher, plainRoot: plain, projectId: PROJECT, nameKey: keys.nameKey, getKey: keyLookup(keys) }),
    ).rejects.toMatchObject({ code: 'DECRYPT_FAILED', failed: 1 });
  });
});
