import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptPath, parseHeader } from '@sbuild/crypto';
import { LongJobInterruptedError } from '../src/engine.js';
import { type SyncFs, nodeFs } from '../src/fs-util.js';
import {
  ImportTargetNotEmptyError,
  ImportTooLargeError,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_FILES,
  importTree,
} from '../src/import.js';
import {
  PROJECT_ID,
  cleanupAll,
  decryptAt,
  faultyFs,
  listTree,
  makeKeys,
  putPlain,
  readText,
  startEngine,
  tmpDir,
  tmpPair,
} from './helpers.js';

afterEach(cleanupAll);

const MUTATING = new Set(['writeFile', 'rename', 'link', 'unlink', 'mkdir', 'rmdir']);

async function setup(files: Record<string, string>) {
  const pair = await tmpPair();
  const source = await tmpDir();
  for (const [rel, content] of Object.entries(files)) await putPlain(source, rel, content);
  return { pair, source };
}

const basic = {
  'a.go': 'package a\n',
  'pkg/b.go': 'package pkg\n',
  '.gitignore': '.env\nnode_modules/\n',
  '.env': 'TOKEN=secret\n',
  'node_modules/x.js': 'module.exports = 1;\n',
  '.git/config': '[core]\n',
};

test('the limits are 1 GiB and 100,000 files', () => {
  expect(MAX_IMPORT_BYTES).toBe(1024 ** 3);
  expect(MAX_IMPORT_FILES).toBe(100_000);
});

test('copies the tree into the workspace without .git or ignored entries', async () => {
  const { pair, source } = await setup(basic);

  const result = await importTree({ sourceRoot: source, workspaceRoot: pair.ws, repoRoot: pair.repo });

  const kept = ['.gitignore', 'a.go', 'pkg/b.go'];
  const bytes = kept.reduce((sum, rel) => sum + Buffer.byteLength(basic[rel as keyof typeof basic]), 0);
  expect(result).toEqual({ files: 3, bytes, ignored: 2, skipped: 0 });
  expect(await listTree(pair.ws)).toEqual(kept);
  expect(existsSync(join(pair.ws, '.git'))).toBe(false);
  for (const rel of kept) expect(await readText(join(pair.ws, rel))).toBe(basic[rel as keyof typeof basic]);
  expect(await listTree(pair.repo)).toEqual([]);
});

test('a .gitignore in a subfolder applies there', async () => {
  const { pair, source } = await setup({
    'pkg/.gitignore': '*.log\n',
    'pkg/x.log': 'log\n',
    'pkg/x.go': 'go\n',
    'root.log': 'kept\n',
  });

  const result = await importTree({ sourceRoot: source, workspaceRoot: pair.ws, repoRoot: pair.repo });

  expect(result).toMatchObject({ files: 3, ignored: 1 });
  expect(await listTree(pair.ws)).toEqual(['pkg/.gitignore', 'pkg/x.go', 'root.log']);
});

test('a repo with anything besides .git, or a non-empty workspace, is refused before anything is written', async () => {
  const first = await setup(basic);
  await putPlain(first.pair.repo, 'existing', 'x');
  await expect(
    importTree({ sourceRoot: first.source, workspaceRoot: first.pair.ws, repoRoot: first.pair.repo }),
  ).rejects.toBeInstanceOf(ImportTargetNotEmptyError);
  expect(await fsp.readdir(first.pair.ws)).toEqual([]);

  const second = await setup(basic);
  await putPlain(second.pair.ws, 'open.txt', 'x');
  await expect(
    importTree({ sourceRoot: second.source, workspaceRoot: second.pair.ws, repoRoot: second.pair.repo }),
  ).rejects.toBeInstanceOf(ImportTargetNotEmptyError);
  expect(await fsp.readdir(second.pair.ws)).toEqual(['open.txt']);
});

test.each([
  ['bytes', { maxBytes: 10, maxFiles: 100 }],
  ['files', { maxBytes: 1e9, maxFiles: 2 }],
])('a tree over the %s limit is refused before anything is written', async (_, limits) => {
  const { pair, source } = await setup(basic);
  await expect(
    importTree({ sourceRoot: source, workspaceRoot: pair.ws, repoRoot: pair.repo, limits }),
  ).rejects.toBeInstanceOf(ImportTooLargeError);
  expect(await fsp.readdir(pair.ws)).toEqual([]);
});

test('ignored files do not count towards the limits', async () => {
  const { pair, source } = await setup({ ...basic, 'node_modules/big.js': 'x'.repeat(1000) });
  const result = await importTree({
    sourceRoot: source,
    workspaceRoot: pair.ws,
    repoRoot: pair.repo,
    limits: { maxBytes: 100, maxFiles: 3 },
  });
  expect(result.files).toBe(3);
});

test('nothing is ever written to or deleted from the source', async () => {
  const { pair, source } = await setup(basic);
  const ffs = faultyFs();

  await importTree({ sourceRoot: source, workspaceRoot: pair.ws, repoRoot: pair.repo, fs: ffs.fs });

  expect(ffs.calls.some((c) => c.paths.some((p) => p.startsWith(source)))).toBe(true);
  expect(ffs.calls.filter((c) => MUTATING.has(c.method) && c.paths.some((p) => p.startsWith(source)))).toEqual([]);
  expect(await listTree(source)).toEqual(['.env', '.gitignore', 'a.go', 'node_modules/x.js', 'pkg/b.go']);
});

test('empty folders are not created', async () => {
  const { pair, source } = await setup({ 'a.go': 'a\n', 'only-ignored/.env': 'x', '.gitignore': '.env\n' });
  await fsp.mkdir(join(source, 'empty'));
  await fsp.mkdir(join(source, 'deep/er'), { recursive: true });

  await importTree({ sourceRoot: source, workspaceRoot: pair.ws, repoRoot: pair.repo });

  expect((await fsp.readdir(pair.ws)).sort()).toEqual(['.gitignore', 'a.go']);
});

test('a throwing check stops the copy: nothing more is written', async () => {
  const { pair, source } = await setup({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c', 'd.txt': 'd' });
  let written = 0;
  const rename = (async (...args: unknown[]) => {
    await (nodeFs.rename as (...a: unknown[]) => Promise<unknown>)(...args);
    written++;
  }) as SyncFs['rename'];
  const stop = new Error('stopped');

  await expect(
    importTree({
      sourceRoot: source,
      workspaceRoot: pair.ws,
      repoRoot: pair.repo,
      fs: { ...nodeFs, rename },
      check: () => {
        if (written >= 2) throw stop;
      },
    }),
  ).rejects.toBe(stop);
  expect(await listTree(pair.ws)).toEqual(['a.txt', 'b.txt']);
});

test('SyncEngine.importFrom encrypts the imported files into the repo', async () => {
  const { pair, source } = await setup(basic);
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();

  expect(await engine.importFrom(source)).toMatchObject({ files: 3, ignored: 2, skipped: 0 });

  const expected = ['.gitignore', 'a.go', 'pkg/b.go'];
  expect(await listTree(pair.repo)).toEqual(expected.map((rel) => encryptPath(keys.nameKey, rel)).sort());
  for (const rel of expected) {
    const data = await fsp.readFile(join(pair.repo, encryptPath(keys.nameKey, rel)));
    expect(parseHeader(data)).toMatchObject({ projectId: PROJECT_ID, dekVersion: 1 });
    expect((await decryptAt(pair.repo, keys, rel)).text).toBe(basic[rel as keyof typeof basic]);
  }
  expect(issues).toEqual([]);

  await engine.dispose();
  await expect(engine.importFrom(source)).rejects.toThrow('stopped');
});

test('interruptLong during importFrom ends it without the rescan, leaving the copied part in the workspace', async () => {
  const { pair, source } = await setup({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
  const keys = makeKeys();
  const ffs = faultyFs([{ method: 'open', match: (p) => p === join(source, 'b.txt'), times: 1, hold: true }]);
  const { engine } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();

  const outcome = engine.importFrom(source).then(
    () => 'resolved',
    (err: unknown) => err,
  );
  await ffs.held;
  engine.interruptLong();
  ffs.release();

  expect(await outcome).toBeInstanceOf(LongJobInterruptedError);
  await engine.idle();
  expect(await listTree(pair.ws)).toEqual(['a.txt']);
  expect(await listTree(pair.repo)).toEqual([]);
});

test('interruptLong while the last file is copied still ends the import without the rescan', async () => {
  const { pair, source } = await setup({ 'a.txt': 'a', 'b.txt': 'b' });
  const keys = makeKeys();
  const ffs = faultyFs([{ method: 'rename', match: (p) => p === join(pair.ws, 'b.txt'), times: 1, hold: true }]);
  const { engine } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();

  const outcome = engine.importFrom(source).then(
    () => 'resolved',
    (err: unknown) => err,
  );
  await ffs.held;
  engine.interruptLong();
  ffs.release();

  // The copy has no entry left to stop at; the rescan does not start either.
  expect(await outcome).toBeInstanceOf(LongJobInterruptedError);
  await engine.idle();
  expect(await listTree(pair.ws)).toEqual(['a.txt', 'b.txt']);
  expect(await listTree(pair.repo)).toEqual([]);
});

test.each([
  ['the source root', ''],
  ['a subfolder with its own .gitignore', 'pkg'],
])('interruptLong while the first pass lists %s ends the import promptly with nothing written', async (_, dir) => {
  const { pair, source } = await setup({ ...basic, 'pkg/.gitignore': '*.log\n', 'pkg/x.log': 'log\n' });
  const keys = makeKeys();
  const listed = join(source, dir);
  const ffs = faultyFs([{ method: 'readdir', match: (p) => p === listed, times: 1, hold: true }]);
  const { engine } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();

  const outcome = engine.importFrom(source).then(
    () => 'resolved',
    (err: unknown) => err,
  );
  await ffs.held;
  engine.interruptLong();
  ffs.release();

  expect(await outcome).toBeInstanceOf(LongJobInterruptedError);
  expect(await fsp.readdir(pair.ws)).toEqual([]);
  expect(await listTree(pair.repo)).toEqual([]);
  const opened = ffs.calls.filter((c) => c.method === 'open').flatMap((c) => c.paths);
  expect(opened.every((p) => p.endsWith('.gitignore'))).toBe(true);
  expect(opened).toEqual(dir === '' ? [] : [join(source, '.gitignore')]);
});

test('a source file that cannot be opened is skipped and the import goes on', async () => {
  const { pair, source } = await setup(basic);
  const ffs = faultyFs([
    {
      method: 'open',
      match: (p) => p === join(source, 'a.go'),
      times: Infinity,
      error: () => Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' }),
    },
  ]);

  const result = await importTree({ sourceRoot: source, workspaceRoot: pair.ws, repoRoot: pair.repo, fs: ffs.fs });

  expect(result).toMatchObject({ files: 2, ignored: 2, skipped: 1 });
  expect(await listTree(pair.ws)).toEqual(['.gitignore', 'pkg/b.go']);
});

test('a file that grew past the byte limit since the first pass is skipped', async () => {
  const { pair, source } = await setup({ 'a.txt': 'aaaaa', 'b.txt': 'bbbbb' });
  let grown = false;
  const open = (async (...args: unknown[]) => {
    if (!grown && args[0] === join(source, 'a.txt')) {
      grown = true;
      await fsp.writeFile(join(source, 'b.txt'), 'b'.repeat(10));
    }
    return (nodeFs.open as (...a: unknown[]) => Promise<unknown>)(...args);
  }) as SyncFs['open'];

  const result = await importTree({
    sourceRoot: source,
    workspaceRoot: pair.ws,
    repoRoot: pair.repo,
    fs: { ...nodeFs, open },
    limits: { maxBytes: 12, maxFiles: 10 },
  });

  expect(result).toEqual({ files: 1, bytes: 5, ignored: 0, skipped: 1 });
  expect(await listTree(pair.ws)).toEqual(['a.txt']);
});

/** Imports `a.txt` and `sub/b.txt`, with `change` made to the source after the first pass and before the first file is read. */
async function importChanged(change: (source: string, outside: string) => Promise<unknown>) {
  const { pair, source } = await setup({ 'a.txt': 'aaaaa', 'sub/b.txt': 'bbbbb' });
  const outside = await tmpDir();
  await putPlain(outside, 'b.txt', 'outside\n');
  let changed = false;
  const open = (async (...args: unknown[]) => {
    if (!changed) {
      changed = true;
      await change(source, outside);
    }
    return (nodeFs.open as (...a: unknown[]) => Promise<unknown>)(...args);
  }) as SyncFs['open'];
  const result = await importTree({ sourceRoot: source, workspaceRoot: pair.ws, repoRoot: pair.repo, fs: { ...nodeFs, open } });
  return { result, tree: await listTree(pair.ws) };
}

const LEFT_OUT = { result: { files: 1, bytes: 5, ignored: 0, skipped: 1 }, tree: ['a.txt'] };

test.each([
  ['is gone', (source: string) => fsp.rm(join(source, 'sub'), { recursive: true })],
  [
    'became a folder',
    async (source: string) => {
      await fsp.unlink(join(source, 'sub', 'b.txt'));
      await fsp.mkdir(join(source, 'sub', 'b.txt'));
    },
  ],
  [
    'is below a folder that became a link',
    async (source: string, outside: string) => {
      await fsp.rm(join(source, 'sub'), { recursive: true });
      // A junction needs no privilege on Windows; elsewhere the type is ignored.
      await fsp.symlink(outside, join(source, 'sub'), 'junction');
    },
  ],
])('a file that %s since the first pass is skipped', async (_what, change) => {
  expect(await importChanged(change)).toEqual(LEFT_OUT);
});

test.skipIf(process.platform === 'win32').each([
  ['a link', (path: string, outside: string) => fsp.symlink(join(outside, 'b.txt'), path)],
  ['a pipe nobody writes to', async (path: string) => void execFileSync('mkfifo', [path])],
])('a file that became %s since the first pass is skipped, neither followed nor waited for', async (_what, make) => {
  const swapped = await importChanged(async (source, outside) => {
    await fsp.unlink(join(source, 'sub', 'b.txt'));
    await make(join(source, 'sub', 'b.txt'), outside);
  });
  expect(swapped).toEqual(LEFT_OUT);
});

test.skipIf(process.platform === 'win32')('a symlinked .gitignore is not applied, as in IgnoreRules.reload', async () => {
  const { pair, source } = await setup({ 'a.log': 'log\n', 'b.go': 'go\n' });
  const outside = await tmpDir();
  await putPlain(outside, 'rules', '*.log\n');
  await fsp.symlink(join(outside, 'rules'), join(source, '.gitignore'));

  const result = await importTree({ sourceRoot: source, workspaceRoot: pair.ws, repoRoot: pair.repo });

  expect(result).toEqual({ files: 2, bytes: 7, ignored: 0, skipped: 1 });
  expect(await listTree(pair.ws)).toEqual(['a.log', 'b.go']);
});

test.skipIf(process.platform === 'win32')('symlinked files and folders are skipped, never followed', async () => {
  const { pair, source } = await setup({ 'a.go': 'a\n' });
  const outside = await tmpDir();
  await putPlain(outside, 'secret.txt', 'outside\n');
  await fsp.symlink(outside, join(source, 'linked-dir'));
  await fsp.symlink(join(outside, 'secret.txt'), join(source, 'linked-file'));

  const result = await importTree({ sourceRoot: source, workspaceRoot: pair.ws, repoRoot: pair.repo });

  expect(result).toEqual({ files: 1, bytes: 2, ignored: 0, skipped: 2 });
  expect(await listTree(pair.ws)).toEqual(['a.go']);
});

test('an import cut by a flush leaves the copied files, and the flush writes them', async () => {
  const { pair, source } = await setup({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
  const keys = makeKeys();
  const ffs = faultyFs([{ method: 'open', match: (p) => p === join(source, 'b.txt'), times: 1, hold: true }]);
  const { engine } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  const outcome = engine.importFrom(source).catch((err: unknown) => err);
  await ffs.held;

  const flush = engine.flushWorkspace({ timeoutMs: 20_000 });
  ffs.release();

  expect(await outcome).toBeInstanceOf(LongJobInterruptedError);
  expect(await flush).toEqual({ files: [], deleted: [], complete: true });
  expect(await listTree(pair.ws)).toEqual(['a.txt']);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a');
});
