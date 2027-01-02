import * as fsp from 'node:fs/promises';
import { mkdir, mkdtemp, open, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { encryptName } from '@sbuild/crypto';
import { isEncryptedName } from '@sbuild/ext-protocol';
import { endTrust, foreignAtStartText, keptBaseline, newForeignCount, recordedStart, scanClone, startBaseline, type CloneScan } from '../src/clone-check.js';
import { BUTTONS } from '../src/prompt-ids.js';

// Only `readdir` is replaced, and only by the test that makes one folder unlistable.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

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

test('the name rule takes every encryptName output', () => {
  for (const bytes of [1, 2, 3, 70, 143]) {
    expect(isEncryptedName(encryptName(KEY, '', 'a'.repeat(bytes))), String(bytes)).toBe(true);
  }
  for (const name of ['.git', '.vscode', 'tasks.json', 'README.md', 'A'.repeat(40)]) expect(isEncryptedName(name), name).toBe(false);
});

test('a base32 name that no encryptName gives is foreign: the host never writes one', async () => {
  // Too short, a length no bytes have, and padding bits that are not zero.
  for (const name of ['a'.repeat(27), 'a'.repeat(30), 'b'.repeat(28)]) {
    const root = await clone();
    await writeFile(join(root, name), 'x');
    expect(foreign(await scan(root)), name).toHaveLength(1);
  }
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

/** A link to a folder. A junction needs no privilege on Windows; elsewhere the type is ignored. */
const linkFolder = (target: string, path: string) => symlink(target, path, 'junction');

test('a folder link with an encrypted name is one foreign entry: it is not entered, and another target is new', async () => {
  const root = await clone();
  await cipherTree(root);
  const link = join(root, encryptName(KEY, '', 'link'));
  const [target, other] = [await clone(), await clone()];
  await writeFile(join(target, 'tasks.json'), 'x');
  await linkFolder(target, link);
  const baseline = foreign(await scan(root));
  expect(baseline).toHaveLength(1);

  await writeFile(join(target, 'more.json'), 'x');
  expect(foreign(await scan(root))).toEqual(baseline);

  await rm(link);
  await linkFolder(other, link);
  expect(newForeignCount(baseline, foreign(await scan(root)))).toBe(1);
});

test('a folder link in place of a folder of the engine is a new entry', async () => {
  const root = await clone();
  const { dir, sub } = await cipherTree(root);
  const baseline = foreign(await scan(root));
  expect(baseline).toEqual([]);
  await rm(join(root, dir, sub), { recursive: true });
  await linkFolder(await clone(), join(root, dir, sub));
  expect(newForeignCount(baseline, foreign(await scan(root)))).toBe(1);
});

// The limit is stated in clone-check.ts: a change that keeps the size of such a file is not seen.
test('a foreign file above 16 MiB is recorded by its size, one up to it by its content', async () => {
  const limit = 16 * 1024 * 1024;
  for (const [size, seen] of [[limit, 1], [limit + 1, 0]] as const) {
    const root = await clone();
    const path = join(root, 'big.bin');
    await writeFile(path, '');
    await truncate(path, size);
    const baseline = foreign(await scan(root));
    expect(baseline).toHaveLength(1);

    const file = await open(path, 'r+');
    await file.write('x', 0);
    await file.close();
    expect(newForeignCount(baseline, foreign(await scan(root))), String(size)).toBe(seen);

    await truncate(path, limit + 2);
    expect(newForeignCount(baseline, foreign(await scan(root))), String(size)).toBe(1);
  }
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
const D = (c: string) => c.repeat(64);
const ok = (list: string[]) => ({ kind: 'ok' as const, foreign: list });
const NONE_LEFT = { removed: 0, gone: true };

test('startBaseline keeps the previous baseline of a session that did not end through the check', () => {
  expect(startBaseline(undefined, ok([D('a')]), NONE_LEFT)).toEqual({ baseline: [D('a')], newSincePrevious: undefined });
  expect(startBaseline(undefined, { kind: 'timeout' }, NONE_LEFT)).toEqual({ baseline: 'unknown', newSincePrevious: undefined });
  expect(startBaseline(undefined, undefined, NONE_LEFT)).toEqual({ baseline: 'unknown', newSincePrevious: undefined });
  expect(startBaseline([D('a')], ok([D('a'), D('b')]), NONE_LEFT)).toEqual({ baseline: [D('a')], newSincePrevious: 1 });
  expect(startBaseline([D('a')], ok([D('a')]), NONE_LEFT)).toEqual({ baseline: [D('a')], newSincePrevious: 0 });
  expect(startBaseline('unknown', ok([D('a')]), NONE_LEFT)).toEqual({ baseline: 'unknown', newSincePrevious: 1 });
  expect(startBaseline([D('a')], { kind: 'timeout' }, NONE_LEFT)).toEqual({ baseline: [D('a')], newSincePrevious: undefined });
});

// Grok review of PR #105.
test('a folder that cannot be listed makes the scan incomplete, not clean', async () => {
  const root = await clone();
  const { dir } = await cipherTree(root);
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(fsp.readdir).mockImplementation(((p: string, o: never) =>
    String(p).endsWith(dir) ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })) : actual.readdir(p, o)) as never);
  try {
    expect((await scan(root)).kind).toBe('incomplete');
  } finally {
    vi.mocked(fsp.readdir).mockImplementation(actual.readdir as never);
  }
});

test('a foreign file read that runs past the deadline reports timeout', async () => {
  const root = await clone();
  await writeFile(join(root, 'big.bin'), Buffer.alloc(1024 * 1024, 1));
  // Clock reads: start, the root folder, the entry, then one per chunk read; the second chunk is past the deadline.
  let calls = 0;
  const now = () => (calls++ < 4 ? 0 : 10_000);
  expect((await scanClone(root, { deadlineMs: 1_000, now })).kind).toBe('timeout');
});

test('startBaseline does not trust a fresh scan when a leftover container was there or may still be', () => {
  expect(startBaseline(undefined, ok([D('a')]), { removed: 1, gone: true })).toEqual({ baseline: 'unknown', newSincePrevious: undefined });
  expect(startBaseline(undefined, ok([D('a')]), { removed: 0, gone: false })).toEqual({ baseline: 'unknown', newSincePrevious: undefined });
  expect(startBaseline([D('a')], ok([D('a'), D('b')]), { removed: 1, gone: false })).toEqual({ baseline: [D('a')], newSincePrevious: 1 });
});

test('the foreign-entries prompt offers no file manager: Explorer can render a planted desktop.ini', () => {
  expect(BUTTONS.cloneForeignEntries).toEqual({ copyPath: '경로 복사', open: '그래도 열기' });
});

// Cursor Bugbot and Security Review of PR #105: the baseline must outlive the session record, or a crash (the record is
// forgotten once the container is gone) or a dismissed warning lets the next start absorb what the container wrote.
test('keptBaseline keeps the stored baseline unless the clone was trusted, no container was left and the scan is complete', () => {
  const trusted = { baseline: [D('a')], trusted: true, clonePath: 'c:/a' };
  const untrusted = { baseline: [D('a')], trusted: false, clonePath: 'c:/a' };
  const scan = ok([D('a')]);
  expect(keptBaseline(undefined, NONE_LEFT, scan)).toBeUndefined();
  expect(keptBaseline(trusted, NONE_LEFT, scan)).toBeUndefined();
  expect(keptBaseline(trusted, { removed: 1, gone: true }, scan)).toEqual([D('a')]);
  expect(keptBaseline(trusted, { removed: 0, gone: false }, scan)).toEqual([D('a')]);
  expect(keptBaseline(untrusted, NONE_LEFT, scan)).toEqual([D('a')]);
  expect(keptBaseline({ baseline: 'unknown', trusted: false, clonePath: 'c:/a' }, NONE_LEFT, scan)).toBe('unknown');
  // Grok review: a failed fresh scan keeps the stored baseline instead of replacing it with 'unknown'.
  expect(keptBaseline(trusted, NONE_LEFT, { kind: 'timeout' })).toEqual([D('a')]);
  expect(keptBaseline(trusted, NONE_LEFT, undefined)).toEqual([D('a')]);
});

// A trusted record is replaced by the fresh scan. What changed on the host since the last check (a pull, for one) is
// counted against the record first; what is adopted stays as before.
test('startBaseline counts what is new since a trusted record before the fresh scan replaces it', () => {
  const trusted = { baseline: [D('a')], trusted: true, clonePath: 'c:/a' };
  const start = (stored: Parameters<typeof keptBaseline>[0], scan: CloneScan | undefined, leftover = NONE_LEFT) =>
    startBaseline(keptBaseline(stored, leftover, scan), scan, leftover, stored);
  expect(start(trusted, ok([D('a'), D('b'), D('c')]))).toEqual({ baseline: [D('a'), D('b'), D('c')], newSincePrevious: 2 });
  expect(start(trusted, ok([D('a')]))).toEqual({ baseline: [D('a')], newSincePrevious: 0 });
  expect(start(trusted, ok([]))).toEqual({ baseline: [], newSincePrevious: 0 });
  // No record: the first start of this clone in this profile has nothing to compare with.
  expect(start(undefined, ok([D('a')]))).toEqual({ baseline: [D('a')], newSincePrevious: undefined });
  // An unknown baseline counts every entry, as it does where a baseline is kept.
  expect(start({ ...trusted, baseline: 'unknown' }, ok([D('a'), D('b')]))).toEqual({ baseline: [D('a'), D('b')], newSincePrevious: 2 });
  // A scan that did not complete adopts nothing and has no count.
  for (const scan of [{ kind: 'timeout' }, { kind: 'incomplete' }, undefined] as const) {
    expect(start(trusted, scan)).toEqual({ baseline: [D('a')], newSincePrevious: undefined });
  }
  // A leftover container: the stored baseline is kept, and counts as before.
  expect(start(trusted, ok([D('a'), D('b')]), { removed: 1, gone: true })).toEqual({ baseline: [D('a')], newSincePrevious: 1 });
});

test('a plaintext file that came between two sessions is counted at the next start', async () => {
  const root = await clone();
  await cipherTree(root);
  const stored = endTrust([], 'open', await scan(root), root);
  expect(stored).toEqual({ baseline: [], trusted: true, clonePath: root });
  await mkdir(join(root, '.vscode'));
  await writeFile(join(root, '.vscode', 'settings.json'), '{}');
  const fresh = await scan(root);
  const start = startBaseline(keptBaseline(stored, NONE_LEFT, fresh), fresh, NONE_LEFT, stored);
  expect(start).toEqual({ baseline: foreign(fresh), newSincePrevious: 2 });
});

test('recordedStart says whether the entries that are new become part of the stored baseline', () => {
  const both = [D('a'), D('b')];
  expect(recordedStart({ baseline: both, newSincePrevious: 1 }, undefined)).toEqual({ baseline: both, warning: { count: 1, baseline: 'adopted' } });
  expect(recordedStart({ baseline: [D('a')], newSincePrevious: 1 }, [D('a')])).toEqual({ baseline: [D('a')], warning: { count: 1, baseline: 'kept' } });
  expect(recordedStart({ baseline: 'unknown', newSincePrevious: 2 }, 'unknown')).toEqual({ baseline: 'unknown', warning: { count: 2, baseline: 'kept' } });
  for (const newSincePrevious of [0, undefined]) expect(recordedStart({ baseline: both, newSincePrevious }, undefined)).toEqual({ baseline: both });
  // Too many entries to keep: the baseline is unknown, so the end check asks about them.
  const many = Array.from({ length: 1001 }, (_, i) => i.toString(16).padStart(64, '0'));
  expect(recordedStart({ baseline: many, newSincePrevious: 1001 }, undefined)).toEqual({ baseline: 'unknown', warning: { count: 1001, baseline: 'kept' } });
  expect(recordedStart({ baseline: many.slice(1), newSincePrevious: 1 }, undefined).warning).toEqual({ count: 1, baseline: 'adopted' });
});

test('the start warning says whether the end check will ask again', () => {
  expect(foreignAtStartText(3, 'kept')).toBe(
    '저장소 폴더에 마지막 확인 뒤 암호문이 아닌 항목이 3개 새로 생기거나 바뀌어 있습니다. 직접 만든 것이 아니면 확인하세요. 이 세션이 끝날 때 다시 묻습니다.',
  );
  const adopted = foreignAtStartText(3, 'adopted');
  expect(adopted).toContain('항목이 3개 새로 생기거나 바뀌어 있습니다. 직접 만든 것이 아니면 확인하세요.');
  expect(adopted).not.toContain('다시 묻습니다');
  expect(adopted).toContain('다음에는 알리지 않습니다');
});

test('scanClone counts only the chosen entries, and everything below them', async () => {
  const root = await clone();
  const { dir } = await cipherTree(root);
  await writeFile(join(root, 'notes.txt'), 'plain');
  await mkdir(join(root, dir, '.vscode'));
  await mkdir(join(root, '.vscode', 'a'.repeat(28)), { recursive: true });
  await writeFile(join(root, '.vscode', 'a'.repeat(28), 'b'.repeat(28)), 'x');
  const only = await scanClone(root, { deadlineMs: 30_000, pick: (rel) => (rel === '.vscode' || rel.startsWith('.vscode/') ? 'count' : 'skip') });
  expect(foreign(only)).toHaveLength(3);
  expect(foreign(await scan(root))).toEqual(expect.arrayContaining(foreign(only)));
  expect(foreign(await scan(root))).toHaveLength(5);

  // A folder that is only passed through is not counted itself.
  const below = await scanClone(root, {
    deadlineMs: 30_000,
    pick: (rel) => (rel === '.vscode' ? 'enter' : rel.startsWith('.vscode/') ? 'count' : 'skip'),
  });
  expect(foreign(below)).toHaveLength(2);
  expect(foreign(only)).toEqual(expect.arrayContaining(foreign(below)));
});

test('endTrust trusts the clone only after a clean check or an explicit open with a complete scan', () => {
  const prev = [D('a')];
  const now = ok([D('a'), D('b')]);
  const P = 'c:/a';
  expect(endTrust(prev, 'open', ok([D('a')]), P)).toEqual({ baseline: [D('a')], trusted: true, clonePath: P });
  expect(endTrust(prev, 'accepted', now, P)).toEqual({ baseline: [D('a'), D('b')], trusted: true, clonePath: P });
  expect(endTrust(prev, 'accepted', { kind: 'timeout' }, P)).toEqual({ baseline: prev, trusted: false, clonePath: P });
  expect(endTrust(prev, 'accepted', undefined, P)).toEqual({ baseline: prev, trusted: false, clonePath: P });
  expect(endTrust(prev, 'flagged', now, P)).toEqual({ baseline: prev, trusted: false, clonePath: P });
  expect(endTrust('unknown', 'stay', undefined, P)).toEqual({ baseline: 'unknown', trusted: false, clonePath: P });
  // Grok review: a scan too large to keep cannot become a trusted baseline (the next start would trust a fresh scan).
  const many = ok(Array.from({ length: 1001 }, (_, i) => i.toString(16).padStart(64, '0')));
  expect(endTrust(prev, 'accepted', many, P)).toEqual({ baseline: prev, trusted: false, clonePath: P });
});
