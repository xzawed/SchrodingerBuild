import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptFile } from '@sbuild/crypto';
import {
  type DraftRestore,
  DraftStore,
  type DraftStoreOptions,
  type SavedFile,
  type SavedOutcome,
  MAX_DRAFT_BYTES,
  MAX_DRAFT_RECORD_BYTES,
} from '../src/drafts.js';
import { sha256hex } from '../src/fs-util.js';
import { KeyRing } from '../src/keyring.js';
import {
  OTHER_PROJECT_ID,
  PROJECT_ID,
  cleanupAll,
  faultyFs,
  flushLogFs,
  makeKeys,
  putPlain,
  readText,
  tmpDir,
  tmpDrafts,
} from './helpers.js';

afterEach(cleanupAll);

const at = new Date('2026-11-03T01:02:03.456Z');
const STAMP = '20261103T010203Z';
const draftCopy = (plainRel: string) => `${plainRel}.sbuild-draft-${STAMP}`;
const hashOf = (text: string) => sha256hex(Buffer.from(text));

async function setup(overrides: Partial<DraftStoreOptions> = {}) {
  const ws = await tmpDir();
  const draftsRoot = await tmpDrafts();
  const keys = makeKeys();
  const store = new DraftStore({
    draftsRoot,
    workspaceRoot: ws,
    projectId: PROJECT_ID,
    keys,
    now: () => at,
    isIgnored: async () => false,
    ...overrides,
  });
  return { ws, draftsRoot, keys, store };
}

function storeFor(ws: string, draftsRoot: string, keys: KeyRing, overrides: Partial<DraftStoreOptions> = {}) {
  return new DraftStore({
    draftsRoot,
    workspaceRoot: ws,
    projectId: PROJECT_ID,
    keys,
    now: () => at,
    isIgnored: async () => false,
    ...overrides,
  });
}

const noChange = { inPlace: [], copies: [], savedInPlace: [], present: 0, kept: 0, discarded: 0, missingVersions: [] };

/** The result without `consumed`, which has tests of its own. */
async function counts(restoring: Promise<DraftRestore>): Promise<Omit<DraftRestore, 'consumed'>> {
  const { consumed: _, ...rest } = await restoring;
  return rest;
}

/** Restores and then removes the used records, as a session does once their content is recorded. */
async function restoreAndRemove(store: DraftStore): Promise<DraftRestore> {
  const result = await store.restore();
  for (const { names } of result.consumed) await store.remove(names);
  return result;
}

test('write stores random names with no plaintext, restore writes in place when the file is unchanged', async () => {
  const ws = await tmpDir();
  const draftsRoot = await tmpDrafts();
  const keys = makeKeys();
  await putPlain(ws, 'src/main.go', 'package main\n');
  const store = new DraftStore({ draftsRoot, workspaceRoot: ws, projectId: PROJECT_ID, keys, isIgnored: async () => false });
  const base = sha256hex(Buffer.from('package main\n'));
  expect(await store.write([{ plainRel: 'src/main.go', text: 'package main // edited\n', baseHash: base }])).toEqual({ saved: 1, failed: 0 });

  const names = await fsp.readdir(draftsRoot);
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^[0-9a-f]{32}$/);
  const bytes = await fsp.readFile(join(draftsRoot, names[0]));
  expect(bytes.includes(Buffer.from('src/main.go'))).toBe(false);
  expect(bytes.includes(Buffer.from('edited'))).toBe(false);

  const result = await store.restore();
  expect(result).toEqual({
    inPlace: ['src/main.go'],
    copies: [],
    consumed: [{ names, plainRel: 'src/main.go', plainHash: hashOf('package main // edited\n') }],
    savedInPlace: [],
    present: 0,
    kept: 0,
    discarded: 0,
    missingVersions: [],
  });
  expect(await readText(join(ws, 'src/main.go'))).toBe('package main // edited\n');
  // The workspace is memory: the record stays until its caller knows the content is kept elsewhere.
  expect(await fsp.readdir(draftsRoot)).toEqual(names);
  await store.remove(names);
  expect(await fsp.readdir(draftsRoot)).toEqual([]);
});

test('a changed original stays and the draft becomes a copy beside it', async () => {
  const { ws, draftsRoot, store } = await setup();
  await putPlain(ws, 'src/main.go', 'v1\n');
  await store.write([{ plainRel: 'src/main.go', text: 'draft\n', baseHash: hashOf('v1\n') }]);
  const names = await fsp.readdir(draftsRoot);
  await putPlain(ws, 'src/main.go', 'v2 from elsewhere\n');

  expect(await store.restore()).toEqual({
    inPlace: [],
    copies: [{ from: 'src/main.go', to: draftCopy('src/main.go') }],
    consumed: [{ names, plainRel: draftCopy('src/main.go'), plainHash: hashOf('draft\n') }],
    savedInPlace: [],
    present: 0,
    kept: 0,
    discarded: 0,
    missingVersions: [],
  });
  expect(await readText(join(ws, 'src/main.go'))).toBe('v2 from elsewhere\n');
  expect(await readText(join(ws, draftCopy('src/main.go')))).toBe('draft\n');
  expect(await fsp.readdir(draftsRoot)).toEqual(names);
});

test('an original that already holds the draft content needs no copy', async () => {
  const { ws, draftsRoot, store } = await setup();
  await putPlain(ws, 'a.txt', 'v1');
  await store.write([{ plainRel: 'a.txt', text: 'saved by autosave', baseHash: hashOf('v1') }]);
  await putPlain(ws, 'a.txt', 'saved by autosave');

  const result = await store.restore();
  expect(result.inPlace).toEqual(['a.txt']);
  expect(result.consumed).toEqual([
    { names: await fsp.readdir(draftsRoot), plainRel: 'a.txt', plainHash: hashOf('saved by autosave') },
  ]);
  expect(await fsp.readdir(ws)).toEqual(['a.txt']);
});

test.each(['.git/x', 'a/../b', 'a/./b', '/abs', 'a\\b', 'tab\there', 'e\u0301.txt', ''])(
  'write refuses the unsafe path %j',
  async (plainRel) => {
    const { draftsRoot, store } = await setup();
    expect(await store.write([{ plainRel, text: 'x' }])).toEqual({ saved: 0, failed: 1 });
    expect(await fsp.readdir(draftsRoot)).toEqual([]);
  },
);

test('a draft with neither a path nor an untitled name fails', async () => {
  const { draftsRoot, store } = await setup();
  expect(await store.write([{ text: 'x' }])).toEqual({ saved: 0, failed: 1 });
  expect(await fsp.readdir(draftsRoot)).toEqual([]);
});

test('leftover temp files in the drafts folder are removed by restore', async () => {
  const { draftsRoot, store } = await setup();
  await putPlain(draftsRoot, '.sbtmp-0123456789abcdef', 'partial');
  expect(await counts(store.restore())).toEqual(noChange);
  expect(await fsp.readdir(draftsRoot)).toEqual([]);
});

test('a deleted original and parent folder are recreated for the copy', async () => {
  const { ws, store } = await setup();
  await putPlain(ws, 'deep/dir/a.txt', 'v1');
  await store.write([{ plainRel: 'deep/dir/a.txt', text: 'draft', baseHash: hashOf('v1') }]);
  await fsp.rm(join(ws, 'deep'), { recursive: true });

  const result = await store.restore();
  expect(result.copies).toEqual([{ from: 'deep/dir/a.txt', to: draftCopy('deep/dir/a.txt') }]);
  expect(await readText(join(ws, draftCopy('deep/dir/a.txt')))).toBe('draft');
  expect(existsSync(join(ws, 'deep/dir/a.txt'))).toBe(false);
});

test('an original that became a folder gets the copy beside it', async () => {
  const { ws, store } = await setup();
  await putPlain(ws, 'x/a', 'v1');
  await store.write([{ plainRel: 'x/a', text: 'draft', baseHash: hashOf('v1') }]);
  await fsp.rm(join(ws, 'x/a'));
  await putPlain(ws, 'x/a/inner.txt', 'folder now');

  const result = await store.restore();
  expect(result.copies).toEqual([{ from: 'x/a', to: draftCopy('x/a') }]);
  expect(await readText(join(ws, draftCopy('x/a')))).toBe('draft');
  expect(await readText(join(ws, 'x/a/inner.txt'))).toBe('folder now');
});

test('without a base hash the draft is always a copy', async () => {
  const { ws, store } = await setup();
  await putPlain(ws, 'a.txt', 'v1');
  await store.write([{ plainRel: 'a.txt', text: 'draft' }]);

  const result = await store.restore();
  expect(result.copies).toEqual([{ from: 'a.txt', to: draftCopy('a.txt') }]);
  expect(await readText(join(ws, 'a.txt'))).toBe('v1');
});

test('a malformed base hash is dropped, so the draft becomes a copy', async () => {
  const { ws, store } = await setup();
  await putPlain(ws, 'a.txt', 'v1');
  expect(await store.write([{ plainRel: 'a.txt', text: 'draft', baseHash: 'not-a-hash' }])).toEqual({
    saved: 1,
    failed: 0,
  });
  expect((await store.restore()).copies).toEqual([{ from: 'a.txt', to: draftCopy('a.txt') }]);
});

test('untitled drafts land at the workspace root, with unsafe names replaced', async () => {
  const { ws, store } = await setup();
  await store.write([{ untitledName: 'Untitled-3', text: 'scratch' }]);
  expect(await counts(restoreAndRemove(store))).toEqual({
    inPlace: [],
    copies: [{ from: 'Untitled-3', to: draftCopy('Untitled-3'), untitled: true }],
    savedInPlace: [],
    present: 0,
    kept: 0,
    discarded: 0,
    missingVersions: [],
  });
  expect(await readText(join(ws, draftCopy('Untitled-3')))).toBe('scratch');

  await store.write([{ untitledName: '../evil', text: 'evil' }]);
  expect((await store.restore()).copies).toEqual([{ from: 'Untitled', to: draftCopy('Untitled'), untitled: true }]);
  expect(await readText(join(ws, draftCopy('Untitled')))).toBe('evil');
  expect(existsSync(join(ws, '..', 'evil'))).toBe(false);
});

test('a root file named like an untitled editor is a file draft, not marked untitled', async () => {
  const { ws, store } = await setup();
  await putPlain(ws, 'Untitled-1', 'v1');
  await store.write([{ plainRel: 'Untitled-1', text: 'draft', baseHash: hashOf('v0') }]);
  expect((await store.restore()).copies).toEqual([{ from: 'Untitled-1', to: draftCopy('Untitled-1') }]);
  expect(await readText(join(ws, 'Untitled-1'))).toBe('v1');
});

test('of two drafts for one path, the older lands in place and the newer becomes a copy', async () => {
  const { ws, draftsRoot, store } = await setup();
  await putPlain(ws, 'a.txt', 'v1');
  await store.write([{ plainRel: 'a.txt', text: 'first', baseHash: hashOf('v1') }]);
  const [first] = await fsp.readdir(draftsRoot);
  await fsp.utimes(join(draftsRoot, first), new Date(2020, 0, 1), new Date(2020, 0, 1));
  await store.write([{ plainRel: 'a.txt', text: 'second', baseHash: hashOf('v1') }]);

  expect(await counts(store.restore())).toEqual({
    inPlace: ['a.txt'],
    copies: [{ from: 'a.txt', to: draftCopy('a.txt') }],
    savedInPlace: [],
    present: 0,
    kept: 0,
    discarded: 0,
    missingVersions: [],
  });
  expect(await readText(join(ws, 'a.txt'))).toBe('first');
  expect(await readText(join(ws, draftCopy('a.txt')))).toBe('second');
});

test('a draft made on top of an earlier draft of the same file goes over it, and both records are used', async () => {
  const { ws, draftsRoot, store } = await setup();
  await putPlain(ws, 'a.txt', 'v1');
  await store.write([{ plainRel: 'a.txt', text: 'first', baseHash: hashOf('v1') }]);
  const [first] = await fsp.readdir(draftsRoot);
  await fsp.utimes(join(draftsRoot, first), new Date(2020, 0, 1), new Date(2020, 0, 1));
  await store.write([{ plainRel: 'a.txt', text: 'second', baseHash: hashOf('first') }]);
  const second = (await fsp.readdir(draftsRoot)).find((n) => n !== first)!;

  const result = await store.restore();
  expect(result.copies).toEqual([]);
  expect(result.consumed).toEqual([{ names: [first, second], plainRel: 'a.txt', plainHash: hashOf('second') }]);
  expect(await readText(join(ws, 'a.txt'))).toBe('second');
});

test('restored again, a draft whose copy is still there with its content makes no second copy', async () => {
  const { ws, draftsRoot, keys, store } = await setup();
  const long = `deep/${'가'.repeat(47)}`;
  await putPlain(ws, 'a.txt', 'v2');
  await store.write([
    { plainRel: 'a.txt', text: 'draft', baseHash: hashOf('v1') },
    { plainRel: long, text: 'long draft' },
    { untitledName: 'Untitled-1', text: 'scratch' },
  ]);
  const byName = (r: DraftRestore) => [...r.copies].sort((a, b) => (a.to < b.to ? -1 : 1));
  const first = byName(await store.restore());
  expect(first).toHaveLength(3);
  const later = storeFor(ws, draftsRoot, keys, { now: () => new Date('2026-11-04T01:02:03Z') });
  const again = await later.restore();
  expect(byName(again)).toEqual(first);
  expect(again.consumed.map((c) => c.plainRel).sort()).toEqual(first.map((c) => c.to));
  expect((await fsp.readdir(ws)).sort()).toEqual([draftCopy('Untitled-1'), 'a.txt', draftCopy('a.txt'), 'deep'].sort());
  expect(await fsp.readdir(join(ws, 'deep'))).toHaveLength(1);

  // A copy that was edited is the user's: the draft gets another one.
  await putPlain(ws, draftCopy('a.txt'), 'merged');
  const third = await later.restore();
  expect(third.copies).toContainEqual({ from: 'a.txt', to: 'a.txt.sbuild-draft-20261104T010203Z' });
  expect(await readText(join(ws, draftCopy('a.txt')))).toBe('merged');
});

test('only a regular file counts as a copy that is still there', async () => {
  const { ws, store } = await setup();
  await store.write([{ plainRel: 'a.txt', text: 'draft' }]);
  await putPlain(ws, `${draftCopy('a.txt')}-7/inner`, 'folder');
  await putPlain(ws, 'a.txt.sbuild-conflict-20261103T010203Z', 'draft');
  await putPlain(ws, 'b.txt.sbuild-draft-20261103T010203Z', 'draft');
  expect((await store.restore()).copies).toEqual([{ from: 'a.txt', to: draftCopy('a.txt') }]);
});

test('remove goes on after a record it cannot delete, and one that is gone is no problem', async () => {
  const { ws, draftsRoot, keys, store } = await setup();
  await store.write([{ plainRel: 'a.txt', text: 'a' }, { plainRel: 'b.txt', text: 'b' }]);
  const [held, other] = await fsp.readdir(draftsRoot);
  const faulty = faultyFs([{ method: 'unlink', match: (p) => p.endsWith(held), times: 1 }]);
  await storeFor(ws, draftsRoot, keys, { fs: faulty.fs }).remove([held, 'f'.repeat(32), other]);
  expect(await fsp.readdir(draftsRoot)).toEqual([held]);
});

test('a draft written with v1 restores after the active key moved to v2', async () => {
  const ws = await tmpDir();
  const draftsRoot = await tmpDrafts();
  const nameKey = randomBytes(32);
  const v1 = randomBytes(32);
  const old = new KeyRing(Buffer.from(nameKey), { version: 1, key: Buffer.from(v1) });
  await putPlain(ws, 'a.txt', 'v1');
  await storeFor(ws, draftsRoot, old).write([{ plainRel: 'a.txt', text: 'draft', baseHash: hashOf('v1') }]);

  const rotated = new KeyRing(Buffer.from(nameKey), { version: 2, key: randomBytes(32) });
  rotated.add(1, Buffer.from(v1));
  expect(await counts(storeFor(ws, draftsRoot, rotated).restore())).toEqual({
    inPlace: ['a.txt'],
    copies: [],
    savedInPlace: [],
    present: 0,
    kept: 0,
    discarded: 0,
    missingVersions: [],
  });
  expect(await readText(join(ws, 'a.txt'))).toBe('draft');
});

test('a draft whose key is missing is kept until the key arrives', async () => {
  const ws = await tmpDir();
  const draftsRoot = await tmpDrafts();
  const v1 = randomBytes(32);
  await putPlain(ws, 'a.txt', 'v1');
  const writer = new KeyRing(randomBytes(32), { version: 1, key: Buffer.from(v1) });
  await storeFor(ws, draftsRoot, writer).write([{ plainRel: 'a.txt', text: 'draft', baseHash: hashOf('v1') }]);

  const reader = new KeyRing(randomBytes(32), { version: 2, key: randomBytes(32) });
  const store = storeFor(ws, draftsRoot, reader);
  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], savedInPlace: [], present: 0, kept: 1, discarded: 0, missingVersions: [1] });
  expect(await fsp.readdir(draftsRoot)).toHaveLength(1);
  expect(await readText(join(ws, 'a.txt'))).toBe('v1');

  reader.add(1, Buffer.from(v1));
  expect(await counts(store.restore())).toEqual({ inPlace: ['a.txt'], copies: [], savedInPlace: [], present: 0, kept: 0, discarded: 0, missingVersions: [] });
  expect(await readText(join(ws, 'a.txt'))).toBe('draft');
});

test('a draft of a destroyed key version is deleted and counted only while its key is missing', async () => {
  const ws = await tmpDir();
  const draftsRoot = await tmpDrafts();
  const nameKey = randomBytes(32);
  const v1 = randomBytes(32);
  await putPlain(ws, 'a.txt', 'v1');
  const writer = new KeyRing(Buffer.from(nameKey), { version: 1, key: Buffer.from(v1) });
  const reader = new KeyRing(Buffer.from(nameKey), { version: 2, key: randomBytes(32) });
  const store = storeFor(ws, draftsRoot, reader);

  await storeFor(ws, draftsRoot, writer).write([{ plainRel: 'a.txt', text: 'draft', baseHash: hashOf('v1') }]);
  expect(await counts(store.restore({ destroyedVersions: [3] }))).toEqual({
    inPlace: [],
    copies: [],
    savedInPlace: [],
    present: 0,
    kept: 1,
    discarded: 0,
    missingVersions: [1],
  });
  expect(await counts(store.restore({ destroyedVersions: [1] }))).toEqual({
    inPlace: [],
    copies: [],
    savedInPlace: [],
    present: 0,
    kept: 0,
    discarded: 1,
    missingVersions: [],
  });
  expect(await fsp.readdir(draftsRoot)).toEqual([]);
  expect(await readText(join(ws, 'a.txt'))).toBe('v1');

  await storeFor(ws, draftsRoot, writer).write([{ plainRel: 'a.txt', text: 'draft', baseHash: hashOf('v1') }]);
  reader.add(1, Buffer.from(v1));
  expect(await counts(store.restore({ destroyedVersions: [1] }))).toEqual({
    inPlace: ['a.txt'],
    copies: [],
    savedInPlace: [],
    present: 0,
    kept: 0,
    discarded: 0,
    missingVersions: [],
  });
  expect(await readText(join(ws, 'a.txt'))).toBe('draft');
});

test('tampered, foreign-project and unrecognised files are left alone', async () => {
  const { ws, draftsRoot, keys, store } = await setup();
  await store.write([{ plainRel: 'a.txt', text: 'tampered' }]);
  const [tampered] = await fsp.readdir(draftsRoot);
  const bytes = await fsp.readFile(join(draftsRoot, tampered));
  bytes[bytes.length - 1] ^= 1;
  await fsp.writeFile(join(draftsRoot, tampered), bytes);

  await storeFor(ws, draftsRoot, keys, { projectId: OTHER_PROJECT_ID }).write([{ plainRel: 'b.txt', text: 'other' }]);
  await putPlain(draftsRoot, 'notes.txt', 'not a draft');
  await putPlain(draftsRoot, 'f'.repeat(32), 'plaintext with a draft-shaped name');

  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], savedInPlace: [], present: 0, kept: 3, discarded: 0, missingVersions: [] });
  expect(await fsp.readdir(draftsRoot)).toHaveLength(4);
  expect(await fsp.readdir(ws)).toEqual([]);
});

test('write throws and writes nothing once the keys are disposed', async () => {
  const { draftsRoot, keys, store } = await setup();
  keys.dispose();
  await expect(store.write([{ plainRel: 'a.txt', text: 'x' }])).rejects.toThrow();
  expect(await fsp.readdir(draftsRoot)).toEqual([]);
});

test('drafts over the size limits fail', async () => {
  const { draftsRoot, store } = await setup();
  expect(await store.write([{ plainRel: 'big.txt', text: 'a'.repeat(MAX_DRAFT_BYTES + 1) }])).toEqual({
    saved: 0,
    failed: 1,
  });
  expect(await fsp.readdir(draftsRoot)).toEqual([]);

  const full = 'a'.repeat(MAX_DRAFT_BYTES);
  const inputs = [1, 2, 3, 4, 5].map((n) => ({ plainRel: `f${n}.txt`, text: full }));
  expect(await store.write([...inputs, { plainRel: 'over.txt', text: 'x' }, { plainRel: 'after.txt', text: 'y' }])).toEqual({
    saved: 5,
    failed: 2,
  });
  expect(await fsp.readdir(draftsRoot)).toHaveLength(5);
});

test('drafts are flushed to the disk before the rename, the restored workspace files are not', async () => {
  const log = flushLogFs();
  const { ws, draftsRoot, store } = await setup({ fs: log.fs });
  await putPlain(ws, 'a.txt', 'v1');
  await store.write([
    { plainRel: 'a.txt', text: 'in place', baseHash: hashOf('v1') },
    { plainRel: 'b.txt', text: 'a copy' },
    { untitledName: 'Untitled-1', text: 'untitled' },
  ]);
  expect(log.writes.splice(0)).toEqual(Array(3).fill({ dir: draftsRoot, flush: true }));

  expect((await store.restore()).kept).toBe(0);
  expect(log.writes).toEqual(Array(3).fill({ dir: ws, flush: false }));
});

test('a failed workspace write keeps the draft', async () => {
  const { ws, draftsRoot, keys, store } = await setup();
  await putPlain(ws, 'a.txt', 'v1');
  await store.write([{ plainRel: 'a.txt', text: 'draft', baseHash: hashOf('v1') }]);

  const faulty = faultyFs([{ method: 'writeFile', match: (p) => p.startsWith(ws), times: Infinity }]);
  const broken = storeFor(ws, draftsRoot, keys, { fs: faulty.fs });
  expect(await counts(broken.restore())).toEqual({ inPlace: [], copies: [], savedInPlace: [], present: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(await fsp.readdir(draftsRoot)).toHaveLength(1);
  expect(await fsp.readdir(ws)).toEqual(['a.txt']);
  expect(await readText(join(ws, 'a.txt'))).toBe('v1');
});

test.each([
  ['a copy', { plainRel: 'a.txt', text: 'draft' }],
  ['an untitled copy', { untitledName: 'Untitled-1', text: 'draft' }],
])('a failed write of %s keeps the draft', async (_, input) => {
  const { ws, draftsRoot, keys, store } = await setup();
  await putPlain(ws, 'a.txt', 'v1');
  await store.write([input]);

  const faulty = faultyFs([{ method: 'writeFile', match: (p) => p.startsWith(ws), times: Infinity }]);
  const broken = storeFor(ws, draftsRoot, keys, { fs: faulty.fs });
  expect(await counts(broken.restore())).toEqual({ inPlace: [], copies: [], savedInPlace: [], present: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(await fsp.readdir(draftsRoot)).toHaveLength(1);
  expect(await fsp.readdir(ws)).toEqual(['a.txt']);
});

test('a validly encrypted record with an escaping meta path is kept and writes nothing', async () => {
  const { ws, draftsRoot, keys, store } = await setup();
  const fileName = randomBytes(16).toString('hex');
  const json = Buffer.from(JSON.stringify({ path: '../x' }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  const { version, key } = keys.active;
  const data = encryptFile({
    key,
    projectId: PROJECT_ID,
    dekVersion: version,
    relPath: `.sbuild-draft/${fileName}`,
    plaintext: Buffer.concat([length, json, Buffer.from('escaped')]),
  });
  await fsp.writeFile(join(draftsRoot, fileName), data);
  const parentBefore = await fsp.readdir(join(ws, '..'));

  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], savedInPlace: [], present: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(await fsp.readdir(draftsRoot)).toEqual([fileName]);
  expect(await fsp.readdir(ws)).toEqual([]);
  expect((await fsp.readdir(join(ws, '..'))).filter((n) => n === 'x' || n.startsWith('x.sbuild-draft-'))).toEqual(
    parentBefore.filter((n) => n === 'x' || n.startsWith('x.sbuild-draft-')),
  );
});

test('drafts with the same mtime are restored in name order', async () => {
  const { ws, draftsRoot, store } = await setup();
  await putPlain(ws, 'a.txt', 'v1');
  await store.write([{ plainRel: 'a.txt', text: 'first', baseHash: hashOf('v1') }]);
  const [first] = await fsp.readdir(draftsRoot);
  await store.write([{ plainRel: 'a.txt', text: 'second', baseHash: hashOf('v1') }]);
  const second = (await fsp.readdir(draftsRoot)).find((n) => n !== first)!;
  const same = new Date(2020, 0, 1);
  await fsp.utimes(join(draftsRoot, first), same, same);
  await fsp.utimes(join(draftsRoot, second), same, same);
  const [inPlaceText, copyText] = first < second ? ['first', 'second'] : ['second', 'first'];

  await store.restore();
  expect(await readText(join(ws, 'a.txt'))).toBe(inPlaceText);
  expect(await readText(join(ws, draftCopy('a.txt')))).toBe(copyText);
});

test('an oversized record of a destroyed version stays: the size limit comes before the header', async () => {
  const ws = await tmpDir();
  const draftsRoot = await tmpDrafts();
  const writer = new KeyRing(randomBytes(32), { version: 1, key: randomBytes(32) });
  await storeFor(ws, draftsRoot, writer).write([{ plainRel: 'a.txt', text: 'draft' }]);
  const [fileName] = await fsp.readdir(draftsRoot);
  await fsp.appendFile(join(draftsRoot, fileName), Buffer.alloc(MAX_DRAFT_RECORD_BYTES));
  const reader = new KeyRing(randomBytes(32), { version: 2, key: randomBytes(32) });

  expect(await counts(storeFor(ws, draftsRoot, reader).restore({ destroyedVersions: [1] }))).toEqual({
    inPlace: [],
    copies: [],
    savedInPlace: [],
    present: 0,
    kept: 1,
    discarded: 0,
    missingVersions: [],
  });
  expect(await fsp.readdir(draftsRoot)).toEqual([fileName]);
});

test('an oversized record file is kept without being read', async () => {
  const { ws, draftsRoot, keys } = await setup();
  const fileName = 'e'.repeat(32);
  await fsp.writeFile(join(draftsRoot, fileName), Buffer.alloc(MAX_DRAFT_RECORD_BYTES + 1));
  const faulty = faultyFs();
  const store = storeFor(ws, draftsRoot, keys, { fs: faulty.fs });

  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], savedInPlace: [], present: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(faulty.calls.some((c) => c.method === 'readFile' && c.paths.some((p) => p.endsWith(fileName)))).toBe(false);
  expect(await fsp.readdir(draftsRoot)).toEqual([fileName]);
});

test('a symlinked parent folder is never written through', async () => {
  const { ws, draftsRoot, store } = await setup();
  const outside = await tmpDir();
  await store.write([{ plainRel: 'lib/a.txt', text: 'draft' }]);
  await fsp.symlink(outside, join(ws, 'lib'), process.platform === 'win32' ? 'junction' : 'dir');

  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], savedInPlace: [], present: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(await fsp.readdir(outside)).toEqual([]);
  expect(await fsp.readdir(draftsRoot)).toHaveLength(1);
});

test('an ignored original whose copy name would be truncated is kept, a short one is copied', async () => {
  const { ws, draftsRoot, store } = await setup({ isIgnored: async () => true });
  const long = 'a'.repeat(140);
  await store.write([{ plainRel: long, text: 'long draft' }]);
  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], savedInPlace: [], present: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(await fsp.readdir(ws)).toEqual([]);
  expect(await fsp.readdir(draftsRoot)).toHaveLength(1);
  await fsp.rm(join(draftsRoot, (await fsp.readdir(draftsRoot))[0]));

  await store.write([{ plainRel: '.env', text: 'TOKEN=draft' }]);
  expect((await store.restore()).copies).toEqual([{ from: '.env', to: draftCopy('.env') }]);
  expect(await readText(join(ws, draftCopy('.env')))).toBe('TOKEN=draft');
});

test('a truncated copy of a tracked original is still written', async () => {
  const { ws, store } = await setup();
  const long = 'a'.repeat(140);
  await store.write([{ plainRel: long, text: 'long draft' }]);
  const result = await store.restore();
  expect(result.kept).toBe(0);
  expect(result.copies).toHaveLength(1);
  expect(await readText(join(ws, result.copies[0].to))).toBe('long draft');
});

// ---- Saved files the clone did not get (session-end design 5.3) ------------------------------

const MIB = 1024 * 1024;

/** `writeSaved`, and what it said of each file, in its order. */
async function writeSaved(store: DraftStore, files: SavedFile[], opts: { concurrency?: number; signal?: AbortSignal; done?(plainRel: string): void } = {}) {
  const said: Array<[string, SavedOutcome]> = [];
  await store.writeSaved(files, {
    signal: opts.signal ?? new AbortController().signal,
    concurrency: opts.concurrency ?? 1,
    done: (plainRel, outcome) => {
      said.push([plainRel, outcome]);
      opts.done?.(plainRel);
    },
  });
  return said;
}

test('bytes that are not UTF-8 come back unchanged', async () => {
  const { ws, draftsRoot, keys, store } = await setup();
  const contents: Record<string, Buffer> = {
    'raw.bin': Buffer.from([0xff, 0x00, 0x80]),
    'bom.txt': Buffer.from([0xef, 0xbb, 0xbf, 0x61]),
    'lone.txt': Buffer.from([0xed, 0xa0, 0x80, 0x0a]),
  };
  for (const [rel, data] of Object.entries(contents)) await fsp.writeFile(join(ws, rel), data);

  expect(await writeSaved(store, Object.keys(contents).map((plainRel) => ({ plainRel })))).toEqual(Object.keys(contents).map((rel) => [rel, 'written']));

  for (const name of await fsp.readdir(draftsRoot)) {
    const bytes = await fsp.readFile(join(draftsRoot, name));
    for (const rel of Object.keys(contents)) expect(bytes.includes(Buffer.from(rel))).toBe(false);
  }
  const next = await tmpDir();
  const result = await storeFor(next, draftsRoot, keys).restore();
  expect(result.savedInPlace.sort()).toEqual(Object.keys(contents).sort());
  for (const [rel, data] of Object.entries(contents)) expect(await fsp.readFile(join(next, rel))).toEqual(data);
});

test('editors and saved files share 50 MiB', async () => {
  const { ws, draftsRoot, store } = await setup();
  const full = 'a'.repeat(MAX_DRAFT_BYTES);
  expect(await store.write([1, 2, 3, 4].map((n) => ({ plainRel: `e${n}.txt`, text: full })))).toEqual({ saved: 4, failed: 0 });
  await fsp.writeFile(join(ws, 'nine.bin'), Buffer.alloc(9 * MIB, 1));
  await fsp.writeFile(join(ws, 'two.bin'), Buffer.alloc(2 * MIB, 1));
  await putPlain(ws, 'small.txt', 'small');

  const said = await writeSaved(store, ['nine.bin', 'two.bin', 'small.txt'].map((plainRel) => ({ plainRel })));

  expect(said).toEqual([['nine.bin', 'written'], ['two.bin', 'failed'], ['small.txt', 'written']]);
  expect(await fsp.readdir(draftsRoot)).toHaveLength(6);
});

test('a file over 10 MiB, a link, a file behind a link and one that is gone fail', async () => {
  const { ws, draftsRoot, store } = await setup();
  await fsp.writeFile(join(ws, 'big.bin'), Buffer.alloc(MAX_DRAFT_BYTES + 1));
  const outside = await tmpDir();
  await putPlain(outside, 'secret.txt', 'outside');
  await fsp.symlink(outside, join(ws, 'linked'), 'junction');
  await fsp.mkdir(join(ws, 'folder'));

  const said = await writeSaved(store, ['big.bin', 'linked', 'linked/secret.txt', 'folder', 'gone.txt', '../up.txt'].map((plainRel) => ({ plainRel })));

  expect(said.map(([, outcome]) => outcome)).toEqual(Array(6).fill('failed'));
  expect(await fsp.readdir(draftsRoot)).toEqual([]);
});

test('a file equal to its held record is not written again', async () => {
  const { ws, draftsRoot, store } = await setup();
  await putPlain(ws, 'a.txt', 'still unwritten');
  await putPlain(ws, 'b.txt', 'changed since');
  expect(
    await writeSaved(store, [
      { plainRel: 'a.txt', heldHash: hashOf('still unwritten') },
      { plainRel: 'b.txt', heldHash: hashOf('as it was') },
    ]),
  ).toEqual([['a.txt', 'held'], ['b.txt', 'written']]);
  expect(await fsp.readdir(draftsRoot)).toHaveLength(1);
});

test('after the signal no new file starts', async () => {
  const { ws, draftsRoot, store } = await setup();
  const files = Array.from({ length: 20 }, (_, i) => `f${i}.txt`);
  for (const rel of files) await putPlain(ws, rel, rel);
  const abort = new AbortController();
  let count = 0;

  const said = await writeSaved(store, files.map((plainRel) => ({ plainRel })), {
    concurrency: 2,
    signal: abort.signal,
    done: () => {
      if (++count === 3) abort.abort();
    },
  });

  // The other one under way ends.
  expect(said.length).toBeGreaterThanOrEqual(3);
  expect(said.length).toBeLessThanOrEqual(4);
  expect(said.every(([, outcome]) => outcome === 'written')).toBe(true);
  expect(await fsp.readdir(draftsRoot)).toHaveLength(said.length);
});

test('keys zeroed between two files: the rest fails and nothing is written', async () => {
  const { ws, draftsRoot, keys, store } = await setup();
  for (const rel of ['a.txt', 'b.txt', 'c.txt']) await putPlain(ws, rel, rel);

  const said = await writeSaved(store, ['a.txt', 'b.txt', 'c.txt'].map((plainRel) => ({ plainRel })), { done: () => keys.dispose() });

  expect(said).toEqual([['a.txt', 'written'], ['b.txt', 'failed'], ['c.txt', 'failed']]);
  expect(await fsp.readdir(draftsRoot)).toHaveLength(1);
});

test('a saved file that cannot be written fails, and its bytes do not count', async () => {
  const faulty = faultyFs([{ method: 'rename', match: () => true, times: 1 }]);
  const { ws, draftsRoot, store } = await setup({ fs: faulty.fs });
  await fsp.writeFile(join(ws, 'a.bin'), Buffer.alloc(MAX_DRAFT_BYTES));
  for (const n of [1, 2, 3, 4, 5]) await fsp.writeFile(join(ws, `f${n}.bin`), Buffer.alloc(MAX_DRAFT_BYTES, n));

  const said = await writeSaved(store, ['a.bin', 'f1.bin', 'f2.bin', 'f3.bin', 'f4.bin', 'f5.bin'].map((plainRel) => ({ plainRel })));

  expect(said.map(([, outcome]) => outcome)).toEqual(['failed', ...Array(5).fill('written')]);
  expect(await fsp.readdir(draftsRoot)).toHaveLength(5);
});

/** Saves `text` as a saved file's record, made on `base` and `sent`, then a new workspace with `now` at its path. */
async function savedThen(text: string, meta: { base?: string; sent?: string[] }, now: string | undefined, rel = 'src/a.txt') {
  const { ws, draftsRoot, keys, store } = await setup();
  await putPlain(ws, rel, text);
  const sent = meta.sent?.map(hashOf);
  await writeSaved(store, [{ plainRel: rel, ...(meta.base === undefined ? {} : { baseHash: hashOf(meta.base) }), ...(sent === undefined ? {} : { sent }) }]);
  const next = await tmpDir();
  if (now !== undefined) await putPlain(next, rel, now);
  return { ws: next, rel, draftsRoot, keys, store: storeFor(next, draftsRoot, keys) };
}

test.each([
  ['still at its base', { base: 'v1' }, 'v1'],
  ['at a text that was on its way', { base: 'v1', sent: ['v2', 'v3'] }, 'v3'],
  ['no base and nothing there', {}, undefined],
  ['no base, sent once, and nothing there', { sent: ['v1'] }, undefined],
])('a saved file goes back in place: %s', async (_, meta, now) => {
  const { ws, rel, draftsRoot, store } = await savedThen('last', meta, now);
  const names = await fsp.readdir(draftsRoot);

  expect(await store.restore()).toEqual({ ...noChange, savedInPlace: [rel], consumed: [{ names, plainRel: rel, plainHash: hashOf('last') }] });
  expect(await readText(join(ws, rel))).toBe('last');
  expect(await fsp.readdir(draftsRoot)).toEqual(names);
});

test('a saved file whose content is already there is consumed and not announced', async () => {
  const { ws, rel, draftsRoot, store } = await savedThen('last', { base: 'v1' }, 'last');
  const names = await fsp.readdir(draftsRoot);
  expect(await store.restore()).toEqual({ ...noChange, present: 1, consumed: [{ names, plainRel: rel, plainHash: hashOf('last') }] });
  expect(await fsp.readdir(join(ws, 'src'))).toEqual(['a.txt']);
});

test.each([
  ['the file has a base and was deleted', { base: 'v1' }, undefined],
  ['the file has no base and another text is there', {}, 'theirs'],
  ['the file was changed', { base: 'v1' }, 'v2'],
])('a saved file becomes a copy: %s', async (_, meta, now) => {
  const { ws, rel, store } = await savedThen('last', meta, now);
  expect(await counts(store.restore())).toEqual({ ...noChange, copies: [{ from: rel, to: draftCopy(rel) }] });
  expect(await readText(join(ws, draftCopy(rel)))).toBe('last');
  if (now !== undefined) expect(await readText(join(ws, rel))).toBe(now);
});

test('a saved file whose place a folder took becomes a copy, one whose folder is a file now is kept', async () => {
  const taken = await savedThen('last', {}, undefined);
  await putPlain(taken.ws, 'src/a.txt/below.txt', 'x');
  expect(await counts(taken.store.restore())).toEqual({ ...noChange, copies: [{ from: 'src/a.txt', to: draftCopy('src/a.txt') }] });

  const blocked = await savedThen('last', {}, undefined);
  await putPlain(blocked.ws, 'src', 'a file now');
  expect(await counts(blocked.store.restore())).toEqual({ ...noChange, kept: 1 });
  expect(await fsp.readdir(blocked.draftsRoot)).toHaveLength(1);
});

test('an editor draft on top of a saved file that never reached the clone', async () => {
  const { ws, draftsRoot, keys, store } = await setup();
  await putPlain(ws, 'a.txt', 'saved');
  // The editor's is written first, and both are restored the other way round.
  await store.write([{ plainRel: 'a.txt', text: 'typed after the save', baseHash: hashOf('saved') }]);
  const [editor] = await fsp.readdir(draftsRoot);
  await writeSaved(store, [{ plainRel: 'a.txt', baseHash: hashOf('v1') }]);
  await fsp.utimes(join(draftsRoot, editor), new Date(1_000), new Date(1_000));
  const next = await tmpDir();
  await putPlain(next, 'a.txt', 'v1');

  const result = await storeFor(next, draftsRoot, keys).restore();

  expect(await readText(join(next, 'a.txt'))).toBe('typed after the save');
  expect(await fsp.readdir(next)).toEqual(['a.txt']);
  expect(result).toMatchObject({ inPlace: ['a.txt'], savedInPlace: ['a.txt'], copies: [] });
  expect(result.consumed).toEqual([{ names: expect.any(Array), plainRel: 'a.txt', plainHash: hashOf('typed after the save') }]);
  expect(result.consumed[0].names).toHaveLength(2);
});

test('only the newest texts on their way are kept', async () => {
  const texts = Array.from({ length: 12 }, (_, i) => `v${i}`);
  const old = await savedThen('last', { base: 'base', sent: texts }, 'v3');
  expect((await old.store.restore()).copies).toHaveLength(1);
  const recent = await savedThen('last', { base: 'base', sent: texts }, 'v4');
  expect((await recent.store.restore()).savedInPlace).toEqual(['src/a.txt']);
});

test('savedBases does not read a record that is too large', async () => {
  const { ws, draftsRoot, keys, store } = await setup();
  await putPlain(ws, 'a.txt', 'a');
  await writeSaved(store, [{ plainRel: 'a.txt', baseHash: hashOf('v1') }]);
  const large = 'f'.repeat(32);
  await fsp.writeFile(join(draftsRoot, large), Buffer.alloc(MAX_DRAFT_RECORD_BYTES + 1));
  const faulty = faultyFs();

  const bases = await storeFor(ws, draftsRoot, keys, { fs: faulty.fs }).savedBases();

  expect(bases).toEqual([{ plainRel: 'a.txt', bases: [hashOf('v1')] }]);
  expect(faulty.calls.some((c) => c.method === 'readFile' && c.paths.some((p) => p.endsWith(large)))).toBe(false);
});

test('savedBases names the texts the clone may have', async () => {
  const { ws, draftsRoot, keys, store } = await setup();
  for (const rel of ['a.txt', 'new.txt', 'editor.txt']) await putPlain(ws, rel, rel);
  await writeSaved(store, [{ plainRel: 'a.txt', baseHash: hashOf('v1'), sent: [hashOf('v2')] }, { plainRel: 'new.txt' }]);
  await store.write([{ plainRel: 'editor.txt', text: 'typed', baseHash: hashOf('editor.txt') }, { untitledName: 'Untitled-1', text: 'x' }]);
  await fsp.writeFile(join(draftsRoot, 'f'.repeat(32)), 'not a record');

  const bases = await store.savedBases();

  expect(bases.sort((a, b) => (a.plainRel < b.plainRel ? -1 : 1))).toEqual([
    { plainRel: 'a.txt', bases: [hashOf('v1'), hashOf('v2')] },
    // Restored, an editor's text is in the file, and the clone may still have the one it was typed on.
    { plainRel: 'editor.txt', bases: [hashOf('editor.txt')] },
    { plainRel: 'new.txt', bases: [] },
  ]);
  expect(await storeFor(ws, join(draftsRoot, 'missing'), keys).savedBases()).toEqual([]);
});
