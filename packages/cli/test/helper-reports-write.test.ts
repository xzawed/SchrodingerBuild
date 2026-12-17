import { lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { HelperError } from '../src/helper/errors.js';
import { removeTreeNoFollow } from '../src/helper/remove.js';
import { writeReports, type ReportFile } from '../src/helper/reports.js';
import { listFiles, useTempDirs, win32, writeFiles } from './helper-fixtures.js';

const tempDir = useTempDirs();
const NAME = '20261217T143000Z-0123abcd';
const PARTIAL = `${NAME}.reports.partial`;
const zero = (b: Uint8Array) => b.every((x) => x === 0);
const getuid = process.getuid?.bind(process);
const getgid = process.getgid?.bind(process);

function reports(files: Record<string, string>): ReportFile[] {
  return Object.entries(files).map(([rel, content]) => ({ rel, data: Buffer.from(content) }));
}

async function failure(promise: Promise<unknown>): Promise<HelperError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(HelperError);
    return err as HelperError;
  }
  throw new Error('writeReports succeeded');
}

describe('writeReports', () => {
  test('writes <name>.reports.partial with the files and their folders', async () => {
    const outDir = await tempDir();
    const files = reports({ 'a.xml': 'a', 'out/sub/b.xml': 'bb', 'out/c.xml': 'ccc', 'empty.txt': '' });

    const result = await writeReports({ outDir, name: NAME, files });

    expect(result).toEqual({ files: 4, bytes: 6 });
    expect(await readdir(outDir)).toEqual([PARTIAL]);
    const root = join(outDir, PARTIAL);
    expect(await listFiles(root)).toEqual(['a.xml', 'empty.txt', 'out/c.xml', 'out/sub/b.xml']);
    expect(await readFile(join(root, 'out', 'sub', 'b.xml'), 'utf8')).toBe('bb');
    expect(await readFile(join(root, 'out', 'c.xml'), 'utf8')).toBe('ccc');
    expect(files.every((f) => zero(f.data))).toBe(true);
    if (!win32) {
      // Without an owner the modes are the same; only the owner stays the helper's.
      expect((await stat(root)).mode & 0o777).toBe(0o700);
      expect((await stat(join(root, 'out', 'sub'))).mode & 0o777).toBe(0o700);
      expect((await stat(join(root, 'a.xml'))).mode & 0o777).toBe(0o600);
    }
  });

  test.skipIf(win32)('with an owner, folders are 0700, files 0600 and both belong to it', async () => {
    const outDir = await tempDir();
    const owner = { uid: getuid!(), gid: getgid!() };

    await writeReports({ outDir, name: NAME, files: reports({ 'out/sub/b.xml': 'b', 'a.xml': 'a' }), owner });

    const root = join(outDir, PARTIAL);
    for (const [rel, mode] of [
      ['', 0o700],
      ['out', 0o700],
      ['out/sub', 0o700],
      ['out/sub/b.xml', 0o600],
      ['a.xml', 0o600],
    ] as const) {
      const st = await stat(join(root, ...rel.split('/').filter(Boolean)));
      expect(st.mode & 0o777, rel).toBe(mode);
      expect([st.uid, st.gid], rel).toEqual([owner.uid, owner.gid]);
    }
  });

  test.skipIf(win32 || getuid?.() !== 0)('as root, the owner is another uid', async () => {
    const outDir = await tempDir();

    await writeReports({ outDir, name: NAME, files: reports({ 'out/b.xml': 'b' }), owner: { uid: 4321, gid: 4322 } });

    for (const rel of ['', 'out', 'out/b.xml']) {
      const st = await stat(join(outDir, PARTIAL, ...rel.split('/').filter(Boolean)));
      expect([st.uid, st.gid], rel).toEqual([4321, 4322]);
    }
  });

  test('an existing partial folder is WRITE_FAILED and stays', async () => {
    const outDir = await tempDir();
    await writeFiles(join(outDir, PARTIAL), { theirs: 'keep' });
    const files = reports({ 'a.xml': 'a' });

    const err = await failure(writeReports({ outDir, name: NAME, files }));

    expect(err.code).toBe('WRITE_FAILED');
    expect(await listFiles(join(outDir, PARTIAL))).toEqual(['theirs']);
    expect(files.every((f) => zero(f.data))).toBe(true);
  });

  test.skipIf(win32)('a failed fchown removes the partial folder and fails WRITE_FAILED', async () => {
    for (const failAt of [1, 2, 3]) {
      const outDir = await tempDir();
      const files = reports({ 'out/b.xml': 'b', 'z.xml': 'z' });
      let calls = 0;
      const chown = async () => {
        if (++calls === failAt) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      };

      const err = await failure(writeReports({ outDir, name: NAME, files, owner: { uid: getuid!(), gid: getgid!() }, chown }));

      expect(err.code, String(failAt)).toBe('WRITE_FAILED');
      expect(await readdir(outDir), String(failAt)).toEqual([]);
      expect(files.every((f) => zero(f.data))).toBe(true);
    }
  });

  test('an abort between files removes the partial folder and throws its reason', async () => {
    const outDir = await tempDir();
    const files = reports({ 'a.xml': 'a', 'out/b.xml': 'b', 'out/c.xml': 'c' });
    const controller = new AbortController();
    const reason = new HelperError('ABORTED');
    const seen: number[] = [];
    const beforeFile = async (index: number) => {
      seen.push(index);
      if (index === 1) controller.abort(reason);
    };

    await expect(writeReports({ outDir, name: NAME, files, signal: controller.signal, beforeFile })).rejects.toBe(reason);

    expect(seen).toEqual([0, 1]);
    expect(await readdir(outDir)).toEqual([]);
    expect(files.every((f) => zero(f.data))).toBe(true);
  });

  test('a beforeFile that never settles gives way to the abort, and the folder goes', async () => {
    const outDir = await tempDir();
    const controller = new AbortController();
    const reason = new HelperError('PING_TIMEOUT');
    const writing = writeReports({
      outDir,
      name: NAME,
      files: reports({ 'a.xml': 'a', 'b.xml': 'b' }),
      signal: controller.signal,
      beforeFile: (index) => (index === 0 ? Promise.resolve() : new Promise<void>(() => {})),
    });
    await expect.poll(() => readdir(join(outDir, PARTIAL)).catch(() => [])).toEqual(['a.xml']);

    controller.abort(reason);

    await expect(writing).rejects.toBe(reason);
    expect(await readdir(outDir)).toEqual([]);
  });
});

describe('removeTreeNoFollow', () => {
  test('a missing path is nothing to do, and a file or an empty folder is removed', async () => {
    const root = await tempDir();
    await removeTreeNoFollow(join(root, 'nothing-here'));
    await writeFile(join(root, 'f'), 'x');
    await mkdir(join(root, 'd'));
    await removeTreeNoFollow(join(root, 'f'));
    await removeTreeNoFollow(join(root, 'd'));
    expect(await readdir(root)).toEqual([]);
  });

  test.skipIf(win32)('removeTreeNoFollow removes a tree without following links in it, and only the link when given one', async () => {
    const root = await tempDir();
    await writeFiles(join(root, 'outside'), { keep: 'k', 'deep/keep2': 'k' });
    await writeFiles(join(root, 'tree'), { a: 'a', 'sub/b': 'b' });
    await symlink(join(root, 'outside'), join(root, 'tree', 'sub', 'dirlink'));
    await symlink(join(root, 'outside', 'keep'), join(root, 'tree', 'filelink'));

    await removeTreeNoFollow(join(root, 'tree'));

    expect(await readdir(root)).toEqual(['outside']);
    expect(await listFiles(join(root, 'outside'))).toEqual(['deep/keep2', 'keep']);

    await symlink(join(root, 'outside'), join(root, 'link'));
    await removeTreeNoFollow(join(root, 'link'));
    await expect(lstat(join(root, 'link'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await listFiles(join(root, 'outside'))).toEqual(['deep/keep2', 'keep']);
  });

  // The CLI removes a reports folder on the host too. On Windows this makes junctions: a folder reparse point
  // that lstat reports as a link, and libuv's unlink opens it with FILE_FLAG_OPEN_REPARSE_POINT, so the link
  // goes and not its target. Elsewhere symlink ignores the type and makes a folder symlink: the same test runs.
  test('a folder link (a junction on Windows) in the tree, or given itself, is removed as the link and its target is kept', async () => {
    const root = await tempDir();
    await writeFiles(join(root, 'outside'), { keep: 'k', 'deep/keep2': 'k' });
    await writeFiles(join(root, 'tree'), { a: 'a', 'sub/b': 'b' });
    await symlink(join(root, 'outside'), join(root, 'tree', 'sub', 'junction'), 'junction');

    await removeTreeNoFollow(join(root, 'tree'));

    expect(await readdir(root)).toEqual(['outside']);
    expect(await listFiles(join(root, 'outside'))).toEqual(['deep/keep2', 'keep']);

    await symlink(join(root, 'outside'), join(root, 'link'), 'junction');
    await removeTreeNoFollow(join(root, 'link'));
    await expect(lstat(join(root, 'link'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await listFiles(join(root, 'outside'))).toEqual(['deep/keep2', 'keep']);
  });
});
