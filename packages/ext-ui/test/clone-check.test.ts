import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptName } from '@sbuild/crypto';
import { ENCRYPTED_NAME, newForeignCount, revealCommand, scanClone, startBaseline, type CloneScan } from '../src/clone-check.js';

// M3-B design 5.12: entries in the host clone that the engine never writes.

const KEY = Buffer.alloc(32, 7);
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function clone(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sbuild-clone-check-'));
  dirs.push(root);
  return root;
}

const foreign = (scan: CloneScan): string[] => {
  if (scan.kind !== 'ok') throw new Error('scan timed out');
  return scan.foreign;
};

/** A ciphertext-looking tree: two folder levels and files, all with encrypted names, plus an engine temp file. */
async function cipherTree(root: string): Promise<{ dir: string; sub: string }> {
  const dir = encryptName(KEY, '', 'src');
  const sub = encryptName(KEY, 'src', 'pkg');
  await mkdir(join(root, dir, sub), { recursive: true });
  await writeFile(join(root, encryptName(KEY, '', 'README.md')), 'ciphertext');
  await writeFile(join(root, dir, encryptName(KEY, 'src', 'main.go')), 'ciphertext');
  await writeFile(join(root, dir, sub, encryptName(KEY, 'src/pkg', 'lib.go')), 'ciphertext');
  await writeFile(join(root, dir, '.sbtmp-0123'), 'ciphertext being written');
  return { dir, sub };
}

const scan = (root: string) => scanClone(root, { deadlineMs: 30_000 });

test('encrypted names and .sbtmp- files are not foreign', async () => {
  const root = await clone();
  await cipherTree(root);
  expect(foreign(await scan(root))).toEqual([]);
});

test('ENCRYPTED_NAME matches every encryptName output', () => {
  for (const bytes of [1, 2, 3, 70, 143]) {
    expect(ENCRYPTED_NAME.test(encryptName(KEY, '', 'a'.repeat(bytes))), String(bytes)).toBe(true);
  }
  for (const name of ['.git', '.vscode', 'tasks.json', 'README.md', 'A'.repeat(40)]) expect(ENCRYPTED_NAME.test(name), name).toBe(false);
});

test('a 27-character base32 name is foreign', async () => {
  const root = await clone();
  expect(ENCRYPTED_NAME.test('a'.repeat(27))).toBe(false);
  await writeFile(join(root, 'a'.repeat(27)), 'x');
  expect(foreign(await scan(root))).toHaveLength(1);
});

test('the root .git folder and the root .git file are skipped but a .git below the root is foreign', async () => {
  const folder = await clone();
  await mkdir(join(folder, '.git'));
  await writeFile(join(folder, '.git', 'config'), '[core]\n\tfsmonitor = evil\n');
  expect(foreign(await scan(folder))).toEqual([]);

  const worktree = await clone();
  await writeFile(join(worktree, '.git'), 'gitdir: /elsewhere\n');
  expect(foreign(await scan(worktree))).toEqual([]);

  const nestedDir = await clone();
  const { dir } = await cipherTree(nestedDir);
  await mkdir(join(nestedDir, dir, '.git'));
  await writeFile(join(nestedDir, dir, '.git', 'config'), '[core]\n\tfsmonitor = evil\n');
  expect(foreign(await scan(nestedDir))).toHaveLength(2);

  const nestedFile = await clone();
  const t = await cipherTree(nestedFile);
  await writeFile(join(nestedFile, t.dir, '.git'), 'gitdir: /drafts/evil\n');
  expect(foreign(await scan(nestedFile))).toHaveLength(1);
});

test('.vscode/tasks.json added after the baseline is a new entry', async () => {
  const root = await clone();
  await cipherTree(root);
  const baseline = foreign(await scan(root));
  await mkdir(join(root, '.vscode'));
  await writeFile(join(root, '.vscode', 'tasks.json'), '{"tasks":[{"runOptions":{"runOn":"folderOpen"}}]}');
  expect(newForeignCount(baseline, foreign(await scan(root)))).toBe(2);
});

test('a changed foreign file is new, an unchanged one is not', async () => {
  const root = await clone();
  await mkdir(join(root, '.vscode'));
  await writeFile(join(root, '.vscode', 'settings.json'), '{}');
  const baseline = foreign(await scan(root));
  expect(newForeignCount(baseline, foreign(await scan(root)))).toBe(0);
  await writeFile(join(root, '.vscode', 'settings.json'), '{"git.path":"x"}');
  expect(newForeignCount(baseline, foreign(await scan(root)))).toBe(1);
  expect(newForeignCount('unknown', foreign(await scan(root)))).toBe(2);
});

test.skipIf(process.platform === 'win32')('a symlink with an encrypted-looking name is foreign', async () => {
  const root = await clone();
  await cipherTree(root);
  await symlink('/tmp', join(root, encryptName(KEY, '', 'link')));
  expect(foreign(await scan(root))).toHaveLength(1);
});

test('a scan past its deadline reports timeout', async () => {
  const root = await clone();
  await cipherTree(root);
  let calls = 0;
  const now = () => (calls++ === 0 ? 0 : 1_000_000);
  expect(await scanClone(root, { deadlineMs: 10, now })).toEqual({ kind: 'timeout' });
});

test('the digests carry no plaintext name', async () => {
  const root = await clone();
  await mkdir(join(root, '.vscode'));
  await writeFile(join(root, '.vscode', 'tasks.json'), 'x');
  for (const d of foreign(await scan(root))) expect(d).toMatch(/^[0-9a-f]{64}$/);
});

// Security review of Task 8: a leftover container's writes must not be laundered into a fresh baseline.
test('startBaseline keeps the previous baseline of a session that did not end through the check', () => {
  const D = (c: string) => c.repeat(64);
  const ok = (foreign: string[]) => ({ kind: 'ok' as const, foreign });
  expect(startBaseline(undefined, ok([D('a')]))).toEqual({ baseline: [D('a')], newSincePrevious: undefined });
  expect(startBaseline(undefined, { kind: 'timeout' })).toEqual({ baseline: 'unknown', newSincePrevious: undefined });
  expect(startBaseline(undefined, undefined)).toEqual({ baseline: 'unknown', newSincePrevious: undefined });
  expect(startBaseline([D('a')], ok([D('a'), D('b')]))).toEqual({ baseline: [D('a')], newSincePrevious: 1 });
  expect(startBaseline([D('a')], ok([D('a')]))).toEqual({ baseline: [D('a')], newSincePrevious: 0 });
  expect(startBaseline('unknown', ok([D('a')]))).toEqual({ baseline: 'unknown', newSincePrevious: 1 });
  expect(startBaseline([D('a')], { kind: 'timeout' })).toEqual({ baseline: [D('a')], newSincePrevious: undefined });
});

test('revealCommand shows the clone selected in its parent, never the clone contents', () => {
  expect(revealCommand('win32', 'D:\src\repo')).toEqual(['explorer.exe', ['/select,D:\src\repo']]);
  expect(revealCommand('darwin', '/Users/u/repo')).toEqual(['open', ['-R', '/Users/u/repo']]);
  expect(revealCommand('linux', '/home/u/repo')).toEqual(['xdg-open', ['/home/u']]);
});
