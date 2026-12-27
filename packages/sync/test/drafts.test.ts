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

const noChange = { inPlace: [], copies: [], kept: 0, discarded: 0, missingVersions: [] };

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
  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], kept: 1, discarded: 0, missingVersions: [1] });
  expect(await fsp.readdir(draftsRoot)).toHaveLength(1);
  expect(await readText(join(ws, 'a.txt'))).toBe('v1');

  reader.add(1, Buffer.from(v1));
  expect(await counts(store.restore())).toEqual({ inPlace: ['a.txt'], copies: [], kept: 0, discarded: 0, missingVersions: [] });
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
    kept: 1,
    discarded: 0,
    missingVersions: [1],
  });
  expect(await counts(store.restore({ destroyedVersions: [1] }))).toEqual({
    inPlace: [],
    copies: [],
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

  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], kept: 3, discarded: 0, missingVersions: [] });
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
  expect(await counts(broken.restore())).toEqual({ inPlace: [], copies: [], kept: 1, discarded: 0, missingVersions: [] });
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
  expect(await counts(broken.restore())).toEqual({ inPlace: [], copies: [], kept: 1, discarded: 0, missingVersions: [] });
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

  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], kept: 1, discarded: 0, missingVersions: [] });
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

  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], kept: 1, discarded: 0, missingVersions: [] });
  expect(faulty.calls.some((c) => c.method === 'readFile' && c.paths.some((p) => p.endsWith(fileName)))).toBe(false);
  expect(await fsp.readdir(draftsRoot)).toEqual([fileName]);
});

test('a symlinked parent folder is never written through', async () => {
  const { ws, draftsRoot, store } = await setup();
  const outside = await tmpDir();
  await store.write([{ plainRel: 'lib/a.txt', text: 'draft' }]);
  await fsp.symlink(outside, join(ws, 'lib'), process.platform === 'win32' ? 'junction' : 'dir');

  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], kept: 1, discarded: 0, missingVersions: [] });
  expect(await fsp.readdir(outside)).toEqual([]);
  expect(await fsp.readdir(draftsRoot)).toHaveLength(1);
});

test('an ignored original whose copy name would be truncated is kept, a short one is copied', async () => {
  const { ws, draftsRoot, store } = await setup({ isIgnored: async () => true });
  const long = 'a'.repeat(140);
  await store.write([{ plainRel: long, text: 'long draft' }]);
  expect(await counts(store.restore())).toEqual({ inPlace: [], copies: [], kept: 1, discarded: 0, missingVersions: [] });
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
