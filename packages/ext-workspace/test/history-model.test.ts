import { expect, test, vi } from 'vitest';
import {
  type ChangeEntry,
  type ChangesArgs,
  type CommitChanges,
  type CompareArgs,
  type GitEntry,
  type LogArgs,
  MAX_READ_OBJECTS,
  type ReadObjectsResult,
} from '@sbuild/ext-protocol';
import { DecryptionError, decryptFile, encryptFile, generateKey, isEncrypted, parseHeader } from '@sbuild/crypto';
import type { GitObjectRead } from '@sbuild/sync';
import { CACHE_MAX_BYTES, CACHE_MAX_ENTRIES, GitModel } from '../src/git-model.js';
import { FeatureCache } from '../src/pair-reads.js';
import { HISTORY_NAMES_MAX, HISTORY_SETTLE_PASSES, HISTORY_TABLE_MAX, MAX_HISTORY_PAIR_SIDE, type HistoryFile, HistoryModel, type HistoryHost } from '../src/history-model.js';
import { MAX_COMMIT_VIEW_FILES, commitViewRefusal } from '../src/history-rules.js';

// ---- fakes -----------------------------------------------------------------------------------

const oid = (n: number) => n.toString(16).padStart(40, '0');
const C1 = oid(0xc1);
const C2 = oid(0xc2);
const C3 = oid(0xc3);

/** Fake name encryption: each segment as 'e' + hex, so no plaintext name survives in it. */
const enc = (plainRel: string) =>
  plainRel
    .split('/')
    .map((segment) => `e${Buffer.from(segment, 'utf8').toString('hex')}`)
    .join('/');
function dec(repoRel: string): string | undefined {
  const parts = repoRel.split('/');
  if (!parts.every((part) => /^e(?:[0-9a-f]{2})+$/.test(part))) return undefined;
  return parts.map((part) => Buffer.from(part.slice(1), 'hex').toString('utf8')).join('/');
}

const PROJECT = '00000000-0000-4000-8000-000000000001';
/** Real DEKs per version: contents are encrypted and decrypted with the real file format, the path as the AAD. */
const DEKS = new Map([1, 2, 3].map((version) => [version, generateKey()]));
const cipher = (plainRel: string, text: string | Buffer, version = 1) =>
  encryptFile({ key: DEKS.get(version) as Buffer, projectId: PROJECT, dekVersion: version, relPath: plainRel, plaintext: Buffer.from(text) });

/** The engine's `readGitObject` order (sync engine.ts) over the real `decryptFile`, with `keys` as the key ring. */
function fakeEngine(keys: Set<number> = new Set([1])) {
  const missing = new Set<number>();
  return {
    missing,
    keys,
    readGitObject: vi.fn((data: Buffer, plainRel: string): GitObjectRead => {
      if (!isEncrypted(data)) return { kind: 'rejected', code: 'NOT_ENCRYPTED' };
      const header = parseHeader(data);
      if (header.projectId !== PROJECT) return { kind: 'rejected', code: 'WRONG_PROJECT' };
      const version = header.dekVersion;
      if (!keys.has(version)) {
        missing.add(version);
        return { kind: 'missing-key', version };
      }
      try {
        const { plaintext } = decryptFile({ data, relPath: plainRel, getKey: (_project, v) => (keys.has(v) ? DEKS.get(v) : undefined) });
        return { kind: 'ok', plaintext, version };
      } catch (err) {
        if (err instanceof DecryptionError) return { kind: 'rejected', code: 'TAMPERED' };
        throw err;
      }
    }),
    decryptRepoPath: vi.fn((repoRel: string): string | undefined => dec(repoRel)),
    encryptRepoPath: vi.fn((plainRel: string): string | undefined => (plainRel === '' || plainRel.includes('\\') ? undefined : enc(plainRel))),
  };
}

const person = { name: 'A', email: 'a@x', time: 1, tz: '+0000' };
const commitInfo = (id: string, parents: string[] = []) => ({
  id,
  parents,
  author: person,
  committer: person,
  subject: 's',
  body: '',
  messageTruncated: false,
});

interface Fake {
  blobs: Map<string, Buffer>;
  /** What `changes` answers, per commit. */
  changes: Map<string, Omit<CommitChanges, 'commit'>>;
  compare?: unknown;
  refs?: unknown;
  log?: unknown;
}

function fakeHost(fake: Fake) {
  const host = {
    refs: vi.fn(async (): Promise<unknown> => fake.refs ?? { ok: true, refs: [{ name: 'refs/heads/main', kind: 'branch', commit: C1 }], truncated: false }),
    log: vi.fn(async (_args: LogArgs): Promise<unknown> => fake.log ?? { ok: true, commits: [commitInfo(C1, [C2])], more: false }),
    changes: vi.fn(
      async (args: ChangesArgs): Promise<unknown> => ({
        ok: true,
        changes: args.commits.map((commit) => ({ commit, ...(fake.changes.get(commit) ?? { shallow: false, entries: [], skipped: 0, truncated: false }) })),
      }),
    ),
    compare: vi.fn(async (_args: CompareArgs): Promise<unknown> => fake.compare ?? { ok: true, entries: [], skipped: 0, truncated: false }),
    readObjects: vi.fn(
      async (ids: string[]): Promise<ReadObjectsResult> => ({
        ok: true,
        objects: ids.map((id) => {
          const blob = fake.blobs.get(id);
          return blob === undefined ? { id, error: 'unknown' as const } : { id, data: blob.toString('base64') };
        }),
      }),
    ),
  } satisfies HistoryHost;
  return host;
}

function setup(keys?: Set<number>) {
  const engine = fakeEngine(keys);
  const fake: Fake = { blobs: new Map(), changes: new Map() };
  const host = fakeHost(fake);
  const onChange = vi.fn();
  const features = new FeatureCache();
  const model = new HistoryModel(engine, host, onChange, features);
  return { engine, fake, host, onChange, model, features };
}

/** Commit `commit` modifies `plainRel` from `oldId` to `newId`, against `parent`. */
function modifies(fake: Fake, commit: string, parent: string, plainRel: string, oldId: string, newId: string) {
  fake.changes.set(commit, { parent, shallow: false, entries: [{ path: enc(plainRel), status: 'M', oldId, newId }], skipped: 0, truncated: false });
}

// ---- tests -----------------------------------------------------------------------------------

test('only (blob, path) pairs from history results decrypt', async () => {
  const { engine, fake, host, model } = setup();
  const [b1, b2, other] = [oid(1), oid(2), oid(3)];
  modifies(fake, C1, C2, 'src/a.txt', b1, b2);
  fake.blobs.set(b1, cipher('src/a.txt', 'old\n'));
  fake.blobs.set(b2, cipher('src/a.txt', 'new\n'));
  fake.blobs.set(other, cipher('src/a.txt', 'other\n'));

  // Before any result names it: gone, and neither the host nor the engine is asked.
  expect(await model.object(b2, 'src/a.txt')).toEqual({ kind: 'gone' });
  expect(host.readObjects).not.toHaveBeenCalled();

  const changes = await model.changes([C1]);
  expect(changes).toEqual([
    {
      commit: C1,
      parent: C2,
      shallow: false,
      files: [{ plainRel: 'src/a.txt', status: 'M', oldId: b1, newId: b2, oldCommit: C2, newCommit: C1 }],
      unreadable: 0,
      unseen: 0,
      skipped: 0,
      truncated: false,
    },
  ]);
  expect(await model.object(b1, 'src/a.txt')).toEqual({ kind: 'text', text: 'old\n' });
  expect(await model.object(b2, 'src/a.txt')).toEqual({ kind: 'text', text: 'new\n' });

  // The same blob at another plaintext path, and a blob no result named: gone, without the engine.
  const reads = engine.readGitObject.mock.calls.length;
  const calls = host.readObjects.mock.calls.length;
  expect(await model.object(b1, 'src/b.txt')).toEqual({ kind: 'gone' });
  expect(await model.object(other, 'src/a.txt')).toEqual({ kind: 'gone' });
  expect(await model.object('not-an-id', 'src/a.txt')).toEqual({ kind: 'gone' });
  expect(engine.readGitObject.mock.calls.length).toBe(reads);
  expect(host.readObjects.mock.calls.length).toBe(calls);
});

test('the same pair from two results is one table entry', async () => {
  const { fake, model } = setup();
  const [b1, b2] = [oid(1), oid(2)];
  // C1 and C3 both end with b2 at a.txt (a revert in between).
  modifies(fake, C1, C2, 'a.txt', b1, b2);
  modifies(fake, C3, C1, 'a.txt', b2, b1);
  await model.changes([C1, C3]);
  expect(model.stats().pairs).toBe(2);
  await model.compare(C2, C3, 'tips');
  expect(model.stats().pairs).toBe(2);
});

test('undecryptable and forbidden history names are counted, not listed', async () => {
  const { fake, model } = setup();
  const b = oid(1);
  fake.changes.set(C1, {
    shallow: false,
    entries: [
      { path: enc('ok.txt'), status: 'A', newId: b },
      // A plaintext name committed by mistake, a .git path, an engine temp file, a repeat of a listed path.
      { path: 'plain-name.txt', status: 'A', newId: b },
      { path: enc('.git/config'), status: 'A', newId: b },
      { path: enc('dir/.sbtmp-123'), status: 'A', newId: b },
      { path: enc('ok.txt'), status: 'D', oldId: b },
    ],
    skipped: 2,
    truncated: false,
  });
  const [changes] = (await model.changes([C1])) as Array<{ files: unknown[]; unreadable: number; skipped: number }>;
  expect(changes.files).toEqual([{ plainRel: 'ok.txt', status: 'A', newId: b, newCommit: C1 }]);
  expect(changes.unreadable).toBe(4);
  expect(changes.skipped).toBe(2);
  // Only the listed pair decrypts.
  expect(model.stats().pairs).toBe(1);
});

test('file history encrypts the plaintext path, and an unencryptable path is bad-path without a host call', async () => {
  const { engine, host, model } = setup();
  await model.refs();
  expect(await model.log({ start: C1, plainRel: 'src/a.txt', skip: 50 })).toEqual({ commits: [commitInfo(C1, [C2])], more: false });
  expect(host.log).toHaveBeenLastCalledWith({ start: C1, path: enc('src/a.txt'), skip: 50, count: 50, firstParent: false });
  expect(await model.log({ start: C1, skip: 0, firstParent: true })).toMatchObject({ more: false });
  expect(host.log).toHaveBeenLastCalledWith({ start: C1, skip: 0, count: 50, firstParent: true });
  await model.changes([C1], 'src/a.txt');
  expect(host.changes).toHaveBeenLastCalledWith({ commits: [C1], path: enc('src/a.txt') });

  const calls = host.log.mock.calls.length + host.changes.mock.calls.length;
  expect(await model.log({ start: C1, plainRel: 'a\\b', skip: 0 })).toEqual({ error: 'bad-path' });
  expect(await model.changes([C1], '')).toEqual({ error: 'bad-path' });
  engine.encryptRepoPath.mockImplementationOnce(() => {
    throw new Error('src/a.txt');
  });
  expect(await model.log({ start: C1, plainRel: 'src/a.txt', skip: 0 })).toEqual({ error: 'bad-path' });
  expect(host.log.mock.calls.length + host.changes.mock.calls.length).toBe(calls);
});

test('the history cache is separate from the state cache', async () => {
  const { engine, fake, host, model } = setup();
  const ids = Array.from({ length: CACHE_MAX_ENTRIES + 8 }, (_, k) => oid(0x100 + k));
  fake.changes.set(C1, {
    shallow: false,
    entries: ids.map((id, k) => ({ path: enc(`f${k}.txt`), status: 'A' as const, newId: id })),
    skipped: 0,
    truncated: false,
  });
  ids.forEach((id, k) => fake.blobs.set(id, cipher(`f${k}.txt`, `text ${k}\n`)));
  await model.changes([C1]);
  // Every pair is open: none is dropped, though there are more than CACHE_MAX_ENTRIES.
  model.setOpen(ids.map((id, k) => ({ oid: id, plainRel: `f${k}.txt` })));
  for (let k = 0; k < ids.length; k++) expect(await model.object(ids[k], `f${k}.txt`)).toEqual({ kind: 'text', text: `text ${k}\n` });
  const calls = host.readObjects.mock.calls.length;

  // M4's model takes a new state on the same engine: the history cache is untouched.
  const gitModel = new GitModel(
    { ...engine, writeMergeResult: vi.fn(), settlePath: vi.fn() },
    { readObjects: vi.fn(), markResolved: vi.fn(), readWorkspaceFile: vi.fn(), statWorkspaceFile: vi.fn(), stage: vi.fn(), unstage: vi.fn(), commit: vi.fn() },
    () => {},
    new FeatureCache(),
  );
  const changed: GitEntry = { kind: 'changed', path: enc('x.txt'), head: oid(9), headMode: '100644', index: oid(9), indexMode: '100644', unstaged: 'modified' };
  expect(gitModel.apply({ seq: 1, available: true, operation: 'none', conflictStyle: 'merge', truncated: false, entries: [changed] })).toBe(true);
  for (let k = 0; k < ids.length; k++) expect(await model.object(ids[k], `f${k}.txt`)).toEqual({ kind: 'text', text: `text ${k}\n` });
  expect(host.readObjects.mock.calls.length).toBe(calls);

  // Closed again: the cache goes back to its cap, oldest first.
  model.setOpen([]);
  expect(await model.object(ids[0], 'f0.txt')).toEqual({ kind: 'text', text: 'text 0\n' });
  expect(model.stats().cached).toBeLessThanOrEqual(CACHE_MAX_ENTRIES);
});

test('unknown from readObjects reads as gone with the history text', async () => {
  const { fake, model } = setup();
  const [b1, b2] = [oid(1), oid(2)];
  modifies(fake, C1, C2, 'a.txt', b1, b2);
  await model.changes([C1]);
  // The host pushed b1 out of its issued set: `unknown`, shown as gone (the view's text: reopen from the list).
  fake.blobs.set(b2, cipher('a.txt', 'x'));
  expect(await model.object(b1, 'a.txt')).toEqual({ kind: 'gone' });
  expect(await model.object(b2, 'a.txt')).toEqual({ kind: 'text', text: 'x' });
  // The host repository lacks an issued blob: unreadable, not gone.
  const missing = setup();
  modifies(missing.fake, C1, C2, 'a.txt', b1, b2);
  await missing.model.changes([C1]);
  missing.host.readObjects.mockResolvedValueOnce({ ok: true, objects: [{ id: b1, error: 'missing' }] });
  expect(await missing.model.object(b1, 'a.txt')).toEqual({ kind: 'unreadable', reason: 'missing' });
});

test('versions reports waiting keys and destroyed versions', async () => {
  const { engine, fake, model } = setup(new Set([1]));
  const ids = [oid(1), oid(2), oid(3), oid(4)];
  // Four commits, each adding one version of a.txt (one commit lists a path once).
  const commits = [C1, C2, C3, oid(0xc4)];
  commits.forEach((commit, k) =>
    fake.changes.set(commit, { shallow: false, entries: [{ path: enc('a.txt'), status: 'A', newId: ids[k] }], skipped: 0, truncated: false }),
  );
  fake.blobs.set(ids[0], cipher('a.txt', 'v1\n', 1));
  fake.blobs.set(ids[1], cipher('a.txt', 'v2\n', 2));
  fake.blobs.set(ids[2], cipher('a.txt', 'v3\n', 3));
  fake.blobs.set(ids[3], cipher('b.txt', 'elsewhere\n', 1));
  await model.changes(commits);

  const generation = model.keysGeneration();
  const first = await model.versions(ids, 'a.txt');
  expect(first.get(ids[0])).toEqual({ kind: 'text', plaintext: Buffer.from('v1\n') });
  expect(first.get(ids[1])).toEqual({ kind: 'waiting-keys', version: 2 });
  expect(first.get(ids[2])).toEqual({ kind: 'waiting-keys', version: 3 });
  expect(first.get(ids[3])).toEqual({ kind: 'unreadable', reason: 'path-or-damaged' });
  // The engine's list of missing versions has them.
  expect([...engine.missing].sort()).toEqual([2, 3]);

  let woke = false;
  const wait = model.whenKeysChange(generation).then(() => {
    woke = true;
  });
  await Promise.resolve();
  expect(woke).toBe(false);
  // Version 2 arrives, version 3 is destroyed.
  engine.keys.add(2);
  model.keysChanged([3]);
  await wait;
  expect(model.keysGeneration()).toBe(generation + 1);
  const second = await model.versions(ids.slice(0, 3), 'a.txt');
  expect(second.get(ids[1])).toEqual({ kind: 'text', plaintext: Buffer.from('v2\n') });
  expect(second.get(ids[2])).toEqual({ kind: 'unreadable', reason: 'destroyed' });
});

test('versions does not decrypt a version over maxBytes', async () => {
  const { engine, fake, model } = setup(new Set([1]));
  const [at, over] = [oid(1), oid(2)];
  fake.changes.set(C1, { shallow: false, entries: [{ path: enc('a.txt'), status: 'A', newId: at }], skipped: 0, truncated: false });
  fake.changes.set(C2, { shallow: false, entries: [{ path: enc('a.txt'), status: 'A', newId: over }], skipped: 0, truncated: false });
  fake.blobs.set(at, cipher('a.txt', 'x'.repeat(1000), 1));
  fake.blobs.set(over, cipher('a.txt', 'x'.repeat(1001), 1));
  await model.changes([C1, C2]);
  const reads = engine.readGitObject.mock.calls.length;
  const out = await model.versions([at, over], 'a.txt', 1000);
  // Exactly at the cap is read; one byte over is too large from the ciphertext's size alone.
  expect(out.get(at)).toEqual({ kind: 'text', plaintext: Buffer.from('x'.repeat(1000)) });
  expect(out.get(over)).toEqual({ kind: 'not-compared', reason: 'too-large' });
  expect(engine.readGitObject.mock.calls.length).toBe(reads + 1);
  // Without a cap both are decrypted.
  expect((await model.versions([over], 'a.txt')).get(over)).toEqual({ kind: 'text', plaintext: Buffer.from('x'.repeat(1001)) });
});

test('a key change between the read and the wait is not missed', async () => {
  const { fake, model } = setup(new Set([1]));
  const b = oid(1);
  fake.changes.set(C1, { shallow: false, entries: [{ path: enc('a.txt'), status: 'A', newId: b }], skipped: 0, truncated: false });
  fake.blobs.set(b, cipher('a.txt', 'v2\n', 2));
  await model.changes([C1]);
  const since = model.keysGeneration();
  expect((await model.versions([b], 'a.txt')).get(b)).toEqual({ kind: 'waiting-keys', version: 2 });
  // The key arrives before the caller starts waiting.
  model.keysChanged([]);
  let woke = false;
  await model.whenKeysChange(since).then(() => {
    woke = true;
  });
  expect(woke).toBe(true);
});

test('results with a different id length or a malformed shape are failed', async () => {
  const { fake, host, model } = setup();
  fake.refs = { ok: true, refs: [{ name: 'refs/heads/main', kind: 'branch', commit: C1 }, { name: 'refs/heads/x', kind: 'branch', commit: 'f'.repeat(64) }], truncated: false };
  expect(await model.refs()).toEqual({ error: 'failed' });
  fake.refs = { ok: true, refs: 'nope', truncated: false };
  expect(await model.refs()).toEqual({ error: 'failed' });
  fake.log = { ok: true, commits: [commitInfo(C1, ['f'.repeat(64)])], more: false };
  expect(await model.log({ start: C1, skip: 0 })).toEqual({ error: 'failed' });
  fake.compare = { ok: true, entries: [{ path: enc('a'), status: 'A', oldId: oid(1) }], skipped: 0, truncated: false };
  expect(await model.compare(C1, C2, 'tips')).toEqual({ error: 'failed' });
  host.changes.mockResolvedValueOnce({ ok: true, changes: [{ commit: C1, shallow: false, entries: [], skipped: 0 }] });
  expect(await model.changes([C1])).toEqual({ error: 'failed' });
  // An answer for another commit than asked is failed too.
  host.changes.mockResolvedValueOnce({ ok: true, changes: [{ commit: C2, shallow: false, entries: [], skipped: 0, truncated: false }] });
  expect(await model.changes([C1])).toEqual({ error: 'failed' });
  host.changes.mockRejectedValueOnce(new Error('secret'));
  expect(await model.changes([C1])).toEqual({ error: 'failed' });
});

test('host failures map to container errors', async () => {
  const { fake, model } = setup();
  for (const reason of ['no-session', 'unknown-commit', 'busy', 'failed'] as const) {
    fake.refs = { ok: false, reason };
    expect(await model.refs()).toEqual({ error: reason });
  }
  fake.refs = { ok: false, reason: 'bad-args' };
  expect(await model.refs()).toEqual({ error: 'failed' });
  fake.refs = { ok: false, reason: 'unavailable', why: 'partial-clone-old-git' };
  expect(await model.refs()).toEqual({ error: 'unavailable', why: 'partial-clone-old-git' });
  fake.refs = { ok: false, reason: 'unavailable', why: 'git-too-old' };
  expect(await model.refs()).toEqual({ error: 'unavailable', why: 'git-too-old' });
  fake.refs = { ok: false, reason: 'something-else' };
  expect(await model.refs()).toEqual({ error: 'failed' });
  fake.refs = { ok: true, head: { commit: C1, ref: 'refs/heads/main' }, refs: [{ name: 'refs/heads/main', kind: 'branch', commit: C1 }], truncated: true };
  expect(await model.refs()).toEqual({ head: { commit: C1, ref: 'refs/heads/main' }, refs: [{ name: 'refs/heads/main', kind: 'branch', commit: C1 }], truncated: true });
});

test('a compare answer of the other mode is refused', async () => {
  const { fake, model } = setup(new Set([1]));
  // since-base asked, tips answered: the old side would name no commit.
  fake.compare = { ok: true, entries: [{ path: enc('a.txt'), status: 'A', newId: oid(1) }], skipped: 0, truncated: false };
  expect(await model.compare(C1, C2, 'since-base')).toEqual({ error: 'failed' });
  // tips asked, since-base answered (with a base, or with none).
  fake.compare = { ok: true, base: C3, bases: 'one', entries: [], skipped: 0, truncated: false };
  expect(await model.compare(C1, C2, 'tips')).toEqual({ error: 'failed' });
  fake.compare = { ok: true, bases: 'none', entries: [], skipped: 0, truncated: false };
  expect(await model.compare(C1, C2, 'tips')).toEqual({ error: 'failed' });
  // The matching shapes are taken.
  expect(await model.compare(C1, C2, 'since-base')).toMatchObject({ bases: 'none', files: [] });
});

test('compare files name the compared commits', async () => {
  const { fake, model } = setup();
  const [b1, b2] = [oid(1), oid(2)];
  fake.compare = { ok: true, base: C3, bases: 'many', entries: [{ path: enc('a.txt'), status: 'M', oldId: b1, newId: b2 }], skipped: 1, truncated: true };
  expect(await model.compare(C1, C2, 'since-base')).toEqual({
    base: C3,
    bases: 'many',
    files: [{ plainRel: 'a.txt', status: 'M', oldId: b1, newId: b2, oldCommit: C3, newCommit: C2 }],
    unreadable: 0,
    unseen: 0,
    skipped: 1,
    truncated: true,
  });
  fake.compare = { ok: true, entries: [{ path: enc('a.txt'), status: 'D', oldId: b1 }], skipped: 0, truncated: false };
  expect(await model.compare(C1, C2, 'tips')).toEqual({
    files: [{ plainRel: 'a.txt', status: 'D', oldId: b1, oldCommit: C1 }],
    unreadable: 0,
    unseen: 0,
    skipped: 0,
    truncated: false,
  });
  fake.compare = { ok: true, bases: 'none', entries: [], skipped: 0, truncated: false };
  expect(await model.compare(C1, C2, 'since-base')).toEqual({ bases: 'none', files: [], unreadable: 0, unseen: 0, skipped: 0, truncated: false });
});

test('clear drops the table, caches and names, and a read in flight does not cache', async () => {
  const { engine, fake, host, model, onChange } = setup();
  const [b1, b2] = [oid(1), oid(2)];
  modifies(fake, C1, C2, 'a.txt', b1, b2);
  fake.blobs.set(b1, cipher('a.txt', 'old\n'));
  fake.blobs.set(b2, cipher('a.txt', 'new\n'));
  await model.changes([C1]);
  expect(await model.object(b1, 'a.txt')).toMatchObject({ kind: 'text' });

  // A read that is in flight when the session ends.
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  host.readObjects.mockImplementationOnce(async (ids: string[]) => {
    await gate;
    return { ok: true, objects: ids.map((id) => ({ id, data: (fake.blobs.get(id) as Buffer).toString('base64') })) };
  });
  const inFlight = model.object(b2, 'a.txt');
  // And a changes answer that arrives after the end.
  let releaseChanges!: () => void;
  const changesGate = new Promise<void>((r) => {
    releaseChanges = r;
  });
  host.changes.mockImplementationOnce(async (args: ChangesArgs) => {
    await changesGate;
    return { ok: true, changes: args.commits.map((commit) => ({ commit, parent: C2, shallow: false, entries: [{ path: enc('late.txt'), status: 'A', newId: oid(7) }], skipped: 0, truncated: false })) };
  });
  const lateChanges = model.changes([C1]);
  await Promise.resolve();
  onChange.mockClear();
  const generation = model.generation();
  model.clear();
  expect(model.generation()).toBe(generation + 1);
  expect(onChange).toHaveBeenCalled();
  release();
  releaseChanges();
  expect(await inFlight).toEqual({ kind: 'failed' });
  expect(await lateChanges).toEqual({ error: 'no-session' });
  expect(model.stats()).toEqual({ pairs: 0, names: 0, cached: 0, keyWaiters: 0 });

  // Nothing is left: the pair must come again from a new result, names are decrypted again.
  const reads = engine.decryptRepoPath.mock.calls.length;
  expect(await model.object(b1, 'a.txt')).toEqual({ kind: 'gone' });
  await model.changes([C1]);
  expect(engine.decryptRepoPath.mock.calls.length).toBeGreaterThan(reads);
  expect(await model.object(b1, 'a.txt')).toEqual({ kind: 'text', text: 'old\n' });
});

test('concurrent reads go out in batches, one host call at a time', async () => {
  const { fake, host, model } = setup();
  const ids = Array.from({ length: 200 }, (_, k) => oid(0x1000 + k));
  fake.changes.set(C1, {
    shallow: false,
    entries: ids.map((id, k) => ({ path: enc(`f${k}.txt`), status: 'A' as const, newId: id })),
    skipped: 0,
    truncated: false,
  });
  ids.forEach((id, k) => fake.blobs.set(id, cipher(`f${k}.txt`, `text ${k}\n`)));
  await model.changes([C1]);

  let running = 0;
  let most = 0;
  const original = host.readObjects.getMockImplementation() as (ids: string[]) => Promise<ReadObjectsResult>;
  host.readObjects.mockImplementation(async (batch: string[]) => {
    running++;
    most = Math.max(most, running);
    await new Promise((r) => setTimeout(r, 1));
    running--;
    return original(batch);
  });
  const views = await Promise.all(ids.map((id, k) => model.object(id, `f${k}.txt`)));
  expect(views.every((v, k) => v.kind === 'text' && v.text === `text ${k}\n`)).toBe(true);
  expect(host.readObjects).toHaveBeenCalledTimes(200 / MAX_READ_OBJECTS);
  expect(host.readObjects.mock.calls.every(([batch]) => batch.length <= MAX_READ_OBJECTS)).toBe(true);
  expect(most).toBe(1);

  // A batch the host refuses fails that batch's reads only (readObjects has no busy: a full host queue is failed).
  for (const reason of ['no-session', 'failed'] as const) {
    model.clear();
    await model.changes([C1]);
    host.readObjects.mockClear();
    let call = 0;
    host.readObjects.mockImplementation(async (batch: string[]) => (call++ === 0 ? { ok: false, reason } : original(batch)));
    const again = await Promise.all(ids.slice(0, 16).map((id, k) => model.object(id, `f${k}.txt`)));
    expect(again.slice(0, MAX_READ_OBJECTS).every((v) => v.kind === 'failed'), reason).toBe(true);
    expect(again.slice(MAX_READ_OBJECTS).every((v) => v.kind === 'text'), reason).toBe(true);
    expect(host.readObjects).toHaveBeenCalledTimes(2);
  }

  // versions() takes the same line: read alongside object(), still one host call at a time, in shared batches.
  model.clear();
  await model.changes([C1]);
  host.readObjects.mockClear();
  most = 0;
  host.readObjects.mockImplementation(async (batch: string[]) => {
    running++;
    most = Math.max(most, running);
    await new Promise((r) => setTimeout(r, 1));
    running--;
    return original(batch);
  });
  const [views2, versions] = await Promise.all([
    Promise.all(ids.slice(0, 40).map((id, k) => model.object(id, `f${k}.txt`))),
    Promise.all(ids.slice(100, 140).map((id, k) => model.versions([id], `f${100 + k}.txt`))),
  ]);
  expect(views2.every((v, k) => v.kind === 'text' && v.text === `text ${k}\n`)).toBe(true);
  versions.forEach((read, k) => expect(read.get(ids[100 + k])).toEqual({ kind: 'text', plaintext: Buffer.from(`text ${100 + k}\n`) }));
  expect(most).toBe(1);
  expect(host.readObjects).toHaveBeenCalledTimes(80 / MAX_READ_OBJECTS);
});

test('root and shallow rows carry no parent', async () => {
  const { fake, model } = setup();
  fake.changes.set(C1, { shallow: false, entries: [{ path: enc('a.txt'), status: 'A', newId: oid(1) }], skipped: 0, truncated: false });
  fake.changes.set(C2, { shallow: true, entries: [], skipped: 0, truncated: false });
  expect(await model.changes([C1, C2])).toStrictEqual([
    { commit: C1, shallow: false, files: [{ plainRel: 'a.txt', status: 'A', newId: oid(1), newCommit: C1 }], unreadable: 0, unseen: 0, skipped: 0, truncated: false },
    { commit: C2, shallow: true, files: [], unreadable: 0, unseen: 0, skipped: 0, truncated: false },
  ]);
});

test('the pair table and the name cache keep the newest, and open pairs stay', async () => {
  const { fake, host, model } = setup();
  // Answers of 10,000 entries (the protocol's cap per answer), each a new name and blob.
  const total = HISTORY_TABLE_MAX + 4000;
  const blob = (k: number) => oid(0x100000 + k);
  for (let c = 0; c * 10_000 < total; c++) {
    const commit = oid(0xe000 + c);
    const count = Math.min(10_000, total - c * 10_000);
    fake.changes.set(commit, {
      shallow: false,
      entries: Array.from({ length: count }, (_, k) => ({ path: enc(`f${c * 10_000 + k}`), status: 'A' as const, newId: blob(c * 10_000 + k) })),
      skipped: 0,
      truncated: false,
    });
    await model.changes([commit]);
    // The first pair is an open document.
    if (c === 0) model.setOpen([{ oid: blob(0), plainRel: 'f0' }]);
  }
  expect(model.stats()).toMatchObject({ pairs: HISTORY_TABLE_MAX, names: HISTORY_NAMES_MAX });
  for (const k of [0, 1, total - 1]) fake.blobs.set(blob(k), cipher(`f${k}`, `text ${k}`));
  expect(await model.object(blob(0), 'f0')).toEqual({ kind: 'text', text: 'text 0' });
  expect(await model.object(blob(total - 1), `f${total - 1}`)).toEqual({ kind: 'text', text: `text ${total - 1}` });
  // The oldest closed pair went: gone, without asking the host.
  const calls = host.readObjects.mock.calls.length;
  expect(await model.object(blob(1), 'f1')).toEqual({ kind: 'gone' });
  expect(host.readObjects.mock.calls.length).toBe(calls);
});

test('a read is a use of its pair, and a pair pushed out during its read still answers', async () => {
  const { fake, host, model } = setup();
  const blob = (k: number) => oid(0x300000 + k);
  // Answers of up to 10,000 new pairs, from `from` on.
  let commits = 0;
  const add = async (from: number, count: number) => {
    for (let done = 0; done < count; done += 10_000) {
      const commit = oid(0xf000 + commits++);
      const n = Math.min(10_000, count - done);
      fake.changes.set(commit, {
        shallow: false,
        entries: Array.from({ length: n }, (_, k) => ({ path: enc(`g${from + done + k}`), status: 'A' as const, newId: blob(from + done + k) })),
        skipped: 0,
        truncated: false,
      });
      await model.changes([commit]);
    }
  };
  for (const k of [0, 1, 2]) fake.blobs.set(blob(k), cipher(`g${k}`, `text ${k}`));
  // A full table, pair 0 the oldest. Reading it makes it the newest: the next new pair pushes out pair 1 instead.
  await add(0, HISTORY_TABLE_MAX);
  expect(await model.object(blob(0), 'g0')).toEqual({ kind: 'text', text: 'text 0' });
  await add(HISTORY_TABLE_MAX, 1);
  expect(await model.object(blob(1), 'g1')).toEqual({ kind: 'gone' });
  // Pair 2 (now the oldest) starts a read; a whole table of new pairs comes before the host answers.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const answer = host.readObjects.getMockImplementation()!;
  host.readObjects.mockImplementationOnce(async (ids: string[]) => {
    await gate;
    return answer(ids);
  });
  const reading = model.object(blob(2), 'g2');
  const read = model.versions([blob(2)], 'g2');
  await add(HISTORY_TABLE_MAX + 1, HISTORY_TABLE_MAX);
  release();
  expect(await reading).toEqual({ kind: 'text', text: 'text 2' });
  expect((await read).get(blob(2))).toEqual({ kind: 'text', plaintext: Buffer.from('text 2') });
  // Asked after it went: gone, without the host.
  expect(await model.object(blob(2), 'g2')).toEqual({ kind: 'gone' });
}, 60_000);

test('the history text cache keeps its byte cap, and open pairs stay', async () => {
  const { fake, model } = setup();
  const size = 5_000_000;
  const ids = Array.from({ length: 8 }, (_, k) => oid(0x200 + k));
  fake.changes.set(C1, { shallow: false, entries: ids.map((id, k) => ({ path: enc(`b${k}.txt`), status: 'A' as const, newId: id })), skipped: 0, truncated: false });
  ids.forEach((id, k) => fake.blobs.set(id, cipher(`b${k}.txt`, `${k}`.padEnd(size, 'x'))));
  await model.changes([C1]);
  for (let k = 0; k < ids.length; k++) expect(await model.object(ids[k], `b${k}.txt`)).toMatchObject({ kind: 'text' });
  expect(model.stats().cached).toBe(Math.floor(CACHE_MAX_BYTES / size));
  model.setOpen(ids.map((id, k) => ({ oid: id, plainRel: `b${k}.txt` })));
  for (let k = 0; k < ids.length; k++) expect(await model.object(ids[k], `b${k}.txt`)).toMatchObject({ kind: 'text' });
  expect(model.stats().cached).toBe(ids.length);
});

test('a clear ends reads and key waits, and a throwing listener does not stop it', async () => {
  const { fake, host } = setup();
  const engine = fakeEngine(new Set([1]));
  const model = new HistoryModel(
    engine,
    host,
    () => {
      throw new Error('listener');
    },
    new FeatureCache(),
  );
  const b = oid(1);
  fake.changes.set(C1, { shallow: false, entries: [{ path: enc('a.txt'), status: 'A', newId: b }], skipped: 0, truncated: false });
  fake.blobs.set(b, cipher('a.txt', 'v2\n', 2));
  await model.changes([C1]);
  // A key wait that starts after the clear, from a generation read before it, does not hang.
  const since = model.keysGeneration();
  expect((await model.versions([b], 'a.txt')).get(b)).toEqual({ kind: 'waiting-keys', version: 2 });
  expect(() => model.clear()).not.toThrow();
  expect(model.stats()).toEqual({ pairs: 0, names: 0, cached: 0, keyWaiters: 0 });
  await model.whenKeysChange(since);
  expect(() => model.keysChanged([2])).not.toThrow();

  // versions() across a clear hands out nothing of the old session.
  await model.changes([C1]);
  engine.keys.add(2);
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  host.readObjects.mockImplementationOnce(async (ids: string[]) => {
    await gate;
    return { ok: true, objects: ids.map((id) => ({ id, data: (fake.blobs.get(id) as Buffer).toString('base64') })) };
  });
  const pending = model.versions([b], 'a.txt');
  await Promise.resolve();
  model.clear();
  release();
  expect((await pending).get(b)).toEqual({ kind: 'failed' });
});

// ---- rename pairs (M10) ------------------------------------------------------------------------

/** Lines of one length, so that kept lines are an exact share of the bytes. */
const textLines = (tag: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => `${tag} line ${String(from + i).padStart(3, '0')}\n`).join('');
/** 20 lines of `a` with the last `20 - keep` replaced. */
const edited = (keep: number) => textLines('a', keep) + textLines('x', 20 - keep, keep);

interface Side {
  path: string;
  status: 'D' | 'A' | 'M';
  id: string;
  text: string;
  version?: number;
}

/** Commit C1 against C2 with these entries, in this order; each blob encrypted at its own path. */
function commitOf(fake: Fake, sides: Side[], extra: ChangeEntry[] = [], truncated = false) {
  const entries = sides.map((s): ChangeEntry => {
    fake.blobs.set(s.id, cipher(s.path, s.text, s.version ?? 1));
    if (s.status === 'D') return { path: enc(s.path), status: 'D', oldId: s.id };
    if (s.status === 'A') return { path: enc(s.path), status: 'A', newId: s.id };
    return { path: enc(s.path), status: 'M', oldId: s.id, newId: s.id };
  });
  fake.changes.set(C1, { parent: C2, shallow: false, entries: [...entries, ...extra], skipped: 0, truncated });
}

async function pairedChanges(model: HistoryModel, limit?: number) {
  const [changes] = (await model.changes([C1])) as Array<{ files: HistoryFile[]; unseen: number; truncated: boolean }>;
  const run = model.pairFiles(changes.files, changes.unseen, () => false, limit);
  return { changes, run, result: await run.done };
}

const brief = (files: readonly HistoryFile[]) =>
  files.map((f) => (f.status === 'R' ? `${f.oldPlainRel}>${f.plainRel}:${f.percent}` : `${f.status} ${f.plainRel}`));

test("a commit's delete and add with the same plaintext become one R file", async () => {
  const { fake, model } = setup();
  const [oldId, newId] = [oid(1), oid(2)];
  commitOf(fake, [
    { path: 'a.txt', status: 'D', id: oldId, text: textLines('a', 20) },
    { path: 'm.txt', status: 'M', id: oid(3), text: 'm\n' },
    { path: 'b.txt', status: 'A', id: newId, text: textLines('a', 20) },
  ]);
  const { result } = await pairedChanges(model);
  expect(result?.renamed).toBe(1);
  expect(result?.files).toEqual([
    { plainRel: 'b.txt', status: 'R', oldPlainRel: 'a.txt', percent: 100, oldId, oldCommit: C2, newId, newCommit: C1 },
    { plainRel: 'm.txt', status: 'M', oldId: oid(3), oldCommit: C2, newId: oid(3), newCommit: C1 },
  ]);
  expect(result?.waitingKeys).toBe(false);
  expect(result?.skipped).toBeUndefined();
});

test('R sides decrypt only at their own paths', async () => {
  const { fake, model } = setup();
  const [oldId, newId] = [oid(1), oid(2)];
  commitOf(fake, [
    { path: 'a.txt', status: 'D', id: oldId, text: textLines('a', 20) },
    { path: 'b.txt', status: 'A', id: newId, text: textLines('a', 20) },
  ]);
  await pairedChanges(model);
  expect(await model.object(oldId, 'a.txt')).toEqual({ kind: 'text', text: textLines('a', 20) });
  expect(await model.object(newId, 'b.txt')).toEqual({ kind: 'text', text: textLines('a', 20) });
  expect(await model.object(oldId, 'b.txt')).toEqual({ kind: 'gone' });
  expect(await model.object(newId, 'a.txt')).toEqual({ kind: 'gone' });
});

test("pairing reads call readGitObject with each blob's own path, in result order", async () => {
  const { engine, fake, host, model } = setup();
  // The host's order is by encrypted name; z.txt before b.txt here, the other way round by plaintext.
  commitOf(fake, [
    { path: 'z.txt', status: 'D', id: oid(9), text: textLines('z', 20) },
    { path: 'b.txt', status: 'A', id: oid(2), text: textLines('b', 20) },
    { path: 'a.txt', status: 'D', id: oid(1), text: textLines('a', 20) },
    { path: 'y.txt', status: 'A', id: oid(8), text: textLines('z', 20) },
  ]);
  await model.changes([C1]);
  host.readObjects.mockClear();
  engine.readGitObject.mockClear();
  const [changes] = (await model.changes([C1])) as Array<{ files: HistoryFile[]; unseen: number }>;
  const result = await model.pairFiles(changes.files, changes.unseen, () => false).done;
  expect(brief(result?.files ?? [])).toEqual(['z.txt>y.txt:100', 'A b.txt', 'D a.txt']);
  expect(host.readObjects.mock.calls.map(([ids]) => ids)).toEqual([[oid(9), oid(2), oid(1), oid(8)]]);
  const order = engine.readGitObject.mock.calls.map(([data, plainRel]) => `${[...fake.blobs].find(([, b]) => b.equals(data))?.[0]}@${plainRel}`);
  expect(order).toEqual([`${oid(9)}@z.txt`, `${oid(2)}@b.txt`, `${oid(1)}@a.txt`, `${oid(8)}@y.txt`]);
});

test("pairing reads share the model's read line", async () => {
  const { fake, host, model } = setup();
  const sides: Side[] = [];
  for (let k = 0; k < 10; k++) {
    sides.push({ path: `old${k}.txt`, status: 'D', id: oid(0x100 + k), text: textLines(`o${k}`, 5) });
    sides.push({ path: `new${k}.txt`, status: 'A', id: oid(0x200 + k), text: textLines(`n${k}`, 5) });
  }
  sides.push({ path: 'm.txt', status: 'M', id: oid(0x300), text: 'm\n' });
  commitOf(fake, sides);
  const [changes] = (await model.changes([C1])) as Array<{ files: HistoryFile[]; unseen: number }>;
  let inflight = 0;
  let most = 0;
  const real = host.readObjects.getMockImplementation()!;
  host.readObjects.mockImplementation(async (ids: string[]) => {
    inflight++;
    most = Math.max(most, inflight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inflight--;
    return real(ids);
  });
  const run = model.pairFiles(changes.files, changes.unseen, () => false);
  const user = model.object(oid(0x300), 'm.txt');
  await Promise.all([run.done, user]);
  expect(most).toBe(1);
  expect(host.readObjects.mock.calls.every(([ids]) => ids.length <= MAX_READ_OBJECTS)).toBe(true);
  expect(await user).toEqual({ kind: 'text', text: 'm\n' });
});

test('a path-filtered result has nothing to pair', async () => {
  const { fake, host, model } = setup();
  commitOf(fake, [
    { path: 'a.txt', status: 'D', id: oid(1), text: textLines('a', 20) },
    { path: 'b.txt', status: 'A', id: oid(2), text: textLines('a', 20) },
  ]);
  // A file's history asks for one path: the host answers that file's change only.
  host.changes.mockImplementationOnce(async (args: ChangesArgs) => ({
    ok: true,
    changes: [{ commit: C1, parent: C2, shallow: false, entries: [{ path: args.path as string, status: 'D', oldId: oid(1) }], skipped: 0, truncated: false }],
  }));
  const [changes] = (await model.changes([C1], 'a.txt')) as Array<{ files: HistoryFile[]; unseen: number }>;
  host.readObjects.mockClear();
  const result = await model.pairFiles(changes.files, changes.unseen, () => false).done;
  expect(brief(result?.files ?? [])).toEqual(['D a.txt']);
  expect(host.readObjects).not.toHaveBeenCalled();
});

test('unseen D or A entries keep similarity pairs out', async () => {
  const { fake, model } = setup();
  commitOf(
    fake,
    [
      { path: 'a.txt', status: 'D', id: oid(1), text: textLines('a', 20) },
      { path: 'b.txt', status: 'A', id: oid(2), text: edited(15) },
      { path: 's.txt', status: 'D', id: oid(3), text: textLines('s', 5) },
      { path: 's2.txt', status: 'A', id: oid(4), text: textLines('s', 5) },
    ],
    [{ path: 'undecryptable', status: 'A', newId: oid(5) }],
  );
  const { changes, result } = await pairedChanges(model);
  expect(changes.unseen).toBe(1);
  expect(brief(result?.files ?? [])).toEqual(['D a.txt', 'A b.txt', 's.txt>s2.txt:100']);
  expect(result?.skipped).toBe('unreadable');
});

test('reads past MAX_HISTORY_PAIR_SIDE are capped', async () => {
  expect(MAX_HISTORY_PAIR_SIDE).toBe(128);
  const { fake, host, model } = setup();
  commitOf(fake, [
    { path: 'a.txt', status: 'D', id: oid(1), text: textLines('a', 20) },
    { path: 'b.txt', status: 'A', id: oid(2), text: edited(15) },
    { path: 'c.txt', status: 'D', id: oid(3), text: textLines('c', 5) },
    { path: 'c2.txt', status: 'A', id: oid(4), text: textLines('c', 5) },
  ]);
  await model.changes([C1]);
  host.readObjects.mockClear();
  const { result } = await pairedChanges(model, 1);
  // Only the first of each side is read: a.txt and b.txt, which are only alike.
  expect(host.readObjects.mock.calls.flatMap(([ids]) => ids)).toEqual([oid(1), oid(2)]);
  expect(brief(result?.files ?? [])).toEqual(['D a.txt', 'A b.txt', 'D c.txt', 'A c2.txt']);
  expect(result?.skipped).toBe('cap');
  const all = await pairedChanges(model);
  expect(brief(all.result?.files ?? [])).toEqual(['a.txt>b.txt:75', 'c.txt>c2.txt:100']);
});

test('an old version waiting for keys pairs identical content only, and all after keysChanged', async () => {
  const keys = new Set([1]);
  const { fake, model } = setup(keys);
  commitOf(fake, [
    { path: 'a.txt', status: 'D', id: oid(1), text: textLines('a', 20), version: 2 },
    { path: 'b.txt', status: 'A', id: oid(2), text: edited(15) },
    { path: 's.txt', status: 'D', id: oid(3), text: textLines('s', 5) },
    { path: 's2.txt', status: 'A', id: oid(4), text: textLines('s', 5) },
  ]);
  const first = await pairedChanges(model);
  expect(brief(first.result?.files ?? [])).toEqual(['D a.txt', 'A b.txt', 's.txt>s2.txt:100']);
  expect(first.result?.waitingKeys).toBe(true);
  // A wait for keys is not a reason to tell the user.
  expect(first.result?.skipped).toBe('waiting-keys');
  let woke = false;
  const wake = model.whenKeysChange(first.run.since).then(() => (woke = true));
  keys.add(2);
  model.keysChanged([]);
  await wake;
  expect(woke).toBe(true);
  const again = await model.pairFiles(first.changes.files, first.changes.unseen, () => false).done;
  expect(brief(again?.files ?? [])).toEqual(['a.txt>b.txt:75', 's.txt>s2.txt:100']);
  expect(again?.waitingKeys).toBe(false);
});

test('a screen drawn once pairs again when a key came during the reads, at most HISTORY_SETTLE_PASSES times', async () => {
  expect(HISTORY_SETTLE_PASSES).toBe(3);
  /** A fresh model whose missing-key reads call `onMissing` (the key ring is `keys`); counts those reads. */
  const fresh = async (onMissing: (keys: Set<number>, model: HistoryModel, nth: number) => void) => {
    const keys = new Set([1]);
    const { engine, fake, model } = setup(keys);
    commitOf(fake, [
      { path: 'a.txt', status: 'D', id: oid(1), text: textLines('a', 20), version: 2 },
      { path: 'b.txt', status: 'A', id: oid(2), text: edited(15) },
    ]);
    const [changes] = (await model.changes([C1])) as Array<{ files: HistoryFile[]; unseen: number }>;
    const real = engine.readGitObject.getMockImplementation()!;
    const counted = { missing: 0 };
    engine.readGitObject.mockImplementation((data: Buffer, plainRel: string) => {
      const read = real(data, plainRel);
      if (read.kind === 'missing-key') onMissing(keys, model, ++counted.missing);
      return read;
    });
    return { changes, counted, model };
  };
  // The key comes right after the read that missed it: one pass still ends waiting for keys...
  const keyAfterRead = (keys: Set<number>, model: HistoryModel) => {
    keys.add(2);
    model.keysChanged([]);
  };
  const one = await fresh(keyAfterRead);
  const once = await one.model.pairFiles(one.changes.files, one.changes.unseen, () => false).done;
  expect(once?.waitingKeys).toBe(true);
  expect(brief(once?.files ?? [])).toEqual(['D a.txt', 'A b.txt']);
  // ...and the settled pairing uses that key at once.
  const two = await fresh(keyAfterRead);
  const settled = await two.model.pairFilesSettled(two.changes.files, two.changes.unseen, () => false);
  expect(brief(settled?.files ?? [])).toEqual(['a.txt>b.txt:75']);
  expect(settled?.waitingKeys).toBe(false);
  expect(two.counted.missing).toBe(1);

  // A key that never comes, with a key change during every pass: it stops after HISTORY_SETTLE_PASSES passes.
  const never = await fresh((_keys, model) => model.keysChanged([]));
  const capped = await never.model.pairFilesSettled(never.changes.files, never.changes.unseen, () => false);
  expect(capped?.waitingKeys).toBe(true);
  expect(never.counted.missing).toBe(HISTORY_SETTLE_PASSES);

  // No key change during the reads: one pass.
  const quiet = await fresh(() => {});
  expect((await quiet.model.pairFilesSettled(quiet.changes.files, quiet.changes.unseen, () => false))?.waitingKeys).toBe(true);
  expect(quiet.counted.missing).toBe(1);

  // Stopped during the first pass: no further pass, and no result.
  let stop = false;
  const stopping = await fresh((_keys, model) => {
    stop = true;
    model.keysChanged([]);
  });
  expect(await stopping.model.pairFilesSettled(stopping.changes.files, stopping.changes.unseen, () => stop)).toBeUndefined();
  expect(stopping.counted.missing).toBe(1);
});

test('pairFiles reports the key generation from before its reads', async () => {
  const { fake, host, model } = setup();
  commitOf(fake, [
    { path: 'a.txt', status: 'D', id: oid(1), text: textLines('a', 20) },
    { path: 'b.txt', status: 'A', id: oid(2), text: textLines('a', 20) },
  ]);
  const [changes] = (await model.changes([C1])) as Array<{ files: HistoryFile[]; unseen: number }>;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const real = host.readObjects.getMockImplementation()!;
  host.readObjects.mockImplementationOnce(async (ids: string[]) => {
    await gate;
    return real(ids);
  });
  const run = model.pairFiles(changes.files, changes.unseen, () => false);
  await vi.waitFor(() => expect(host.readObjects).toHaveBeenCalled());
  // A key arrives while the pairing reads: a wait from `since` does not miss it.
  model.keysChanged([]);
  release();
  await run.done;
  let woke = false;
  await Promise.race([model.whenKeysChange(run.since).then(() => (woke = true)), new Promise((resolve) => setTimeout(resolve, 20))]);
  expect(woke).toBe(true);
});

test('pairFiles decrypts only pairs a result named', async () => {
  const { engine, fake, host, model } = setup();
  fake.blobs.set(oid(1), cipher('a.txt', textLines('a', 20)));
  fake.blobs.set(oid(2), cipher('b.txt', textLines('a', 20)));
  // Files no result gave: nothing is read or decrypted, and the screen is incomplete.
  const result = await model.pairFiles(
    [
      { plainRel: 'a.txt', status: 'D', oldId: oid(1) },
      { plainRel: 'b.txt', status: 'A', newId: oid(2) },
    ],
    0,
    () => false,
  ).done;
  expect(host.readObjects).not.toHaveBeenCalled();
  expect(engine.readGitObject).not.toHaveBeenCalled();
  expect(result?.renamed).toBe(0);
  expect(result?.skipped).toBe('unreadable');
});

test('a key wait given up by its caller leaves no waiter', async () => {
  const { model } = setup();
  const since = model.keysGeneration();
  let giveUp!: () => void;
  const gone = new Promise<void>((resolve) => (giveUp = resolve));
  let woke = false;
  const wait = model.whenKeysChange(since, gone).then(() => (woke = true));
  expect(model.stats().keyWaiters).toBe(1);
  giveUp();
  await wait;
  expect(woke).toBe(true);
  expect(model.stats().keyWaiters).toBe(0);
  // Without `until`, a wait stays until the keys change.
  void model.whenKeysChange(since);
  expect(model.stats().keyWaiters).toBe(1);
  model.keysChanged([]);
  expect(model.stats().keyWaiters).toBe(0);
});

test('past the wait the partial pass is identical pairs only, even with every side read', async () => {
  const { fake, model } = setup();
  commitOf(fake, [
    { path: 'a.txt', status: 'D', id: oid(1), text: textLines('a', 20) },
    { path: 'b.txt', status: 'A', id: oid(2), text: edited(15) },
    { path: 's.txt', status: 'D', id: oid(3), text: textLines('s', 5) },
    { path: 's2.txt', status: 'A', id: oid(4), text: textLines('s', 5) },
  ]);
  const { run, result } = await pairedChanges(model);
  expect(brief(result?.files ?? [])).toEqual(['a.txt>b.txt:75', 's.txt>s2.txt:100']);
  expect(brief((await run.partial())?.files ?? [])).toEqual(['D a.txt', 'A b.txt', 's.txt>s2.txt:100']);
});

test('a feature read that lands after clear is not kept', async () => {
  const { fake, host, model, features } = setup();
  // Nine blobs: two host calls (MAX_READ_OBJECTS = 8); the second is held until after clear.
  const sides: Side[] = [];
  for (let k = 0; k < 5; k++) sides.push({ path: `d${k}.txt`, status: 'D', id: oid(0x10 + k), text: textLines(`d${k}`, 5) });
  for (let k = 0; k < 4; k++) sides.push({ path: `a${k}.txt`, status: 'A', id: oid(0x20 + k), text: textLines(`a${k}`, 5) });
  commitOf(fake, sides);
  const [changes] = (await model.changes([C1])) as Array<{ files: HistoryFile[]; unseen: number }>;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const real = host.readObjects.getMockImplementation()!;
  let calls = 0;
  host.readObjects.mockImplementation(async (ids: string[]) => {
    if (++calls === 2) await gate;
    return real(ids);
  });
  const run = model.pairFiles(changes.files, changes.unseen, () => false);
  await vi.waitFor(() => expect(calls).toBe(2));
  await vi.waitFor(() => expect(features.stats().entries).toBe(8));
  model.clear();
  release();
  expect(await run.done).toBeUndefined();
  await new Promise((resolve) => setImmediate(resolve));
  expect(features.stats().entries).toBe(8);
});

test('clear during pairing returns undefined and caches nothing', async () => {
  const { fake, host, model, features } = setup();
  commitOf(fake, [
    { path: 'a.txt', status: 'D', id: oid(1), text: textLines('a', 20) },
    { path: 'b.txt', status: 'A', id: oid(2), text: textLines('a', 20) },
  ]);
  const [changes] = (await model.changes([C1])) as Array<{ files: HistoryFile[]; unseen: number }>;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const real = host.readObjects.getMockImplementation()!;
  host.readObjects.mockImplementationOnce(async (ids: string[]) => {
    await gate;
    return real(ids);
  });
  const run = model.pairFiles(changes.files, changes.unseen, () => false);
  await vi.waitFor(() => expect(host.readObjects).toHaveBeenCalled());
  model.clear();
  release();
  expect(await run.done).toBeUndefined();
  expect(await run.partial()).toBeUndefined();
  expect(features.stats()).toEqual({ entries: 0, bytes: 0 });
});

test('the commit view counts a pair as one file, from the paired list', async () => {
  const { fake, model } = setup();
  const sides: Side[] = Array.from({ length: MAX_COMMIT_VIEW_FILES - 1 }, (_, k): Side => ({ path: `m${k}.txt`, status: 'M', id: oid(0x400 + k), text: `m${k}\n` }));
  sides.push({ path: 'a.txt', status: 'D', id: oid(1), text: textLines('a', 20) });
  sides.push({ path: 'b.txt', status: 'A', id: oid(2), text: textLines('a', 20) });
  commitOf(fake, sides);
  const { changes, result } = await pairedChanges(model);
  expect(commitViewRefusal(changes.files.length)).toBeDefined();
  expect(result?.files.length).toBe(MAX_COMMIT_VIEW_FILES);
  expect(commitViewRefusal(result?.files.length ?? 0)).toBeUndefined();
});
