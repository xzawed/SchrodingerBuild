import { expect, test, vi } from 'vitest';
import type { GitObjectRead, RenamePair } from '@sbuild/sync';
import {
  type ChangeCandidates,
  MAX_PAIR_ADDED,
  MAX_PAIR_DELETED,
  type PairReads,
  changeCandidates,
  compareItems,
  stagedCandidates,
  startGroupPairing,
  withPairs,
} from '../src/change-pairs.js';
import type { GitItem } from '../src/git-model.js';
import { FeatureCache, type FetchBatch, type WorkspaceFiles } from '../src/pair-reads.js';

const oid = (n: number) => n.toString(16).padStart(40, '0');
const CIPHER = 'CIPHER:';

const F = '100644';
/** A work-tree deletion with nothing staged: the index blob is the HEAD blob. */
const deleted = (plainRel: string, id: string): GitItem => ({
  group: 'changes',
  plainRel,
  repoRel: `e/${plainRel}`,
  change: 'deleted',
  head: id,
  headMode: F,
  index: id,
  indexMode: F,
});
/** An intent-to-add file. */
const added = (plainRel: string): GitItem => ({ group: 'changes', plainRel, repoRel: `e/${plainRel}`, change: 'added' });
const modified = (plainRel: string, id: string): GitItem => ({
  group: 'changes',
  plainRel,
  repoRel: `e/${plainRel}`,
  change: 'modified',
  head: id,
  headMode: F,
  index: id,
  indexMode: F,
});
const stagedItem = (plainRel: string, change: 'added' | 'deleted' | 'modified', sides: Partial<GitItem>): GitItem => ({
  group: 'staged',
  plainRel,
  repoRel: `e/${plainRel}`,
  change,
  ...sides,
});
const untracked = (plainRel: string): GitItem => ({ group: 'untracked', plainRel, repoRel: `e/${plainRel}` });
const conflict = (plainRel: string): GitItem => ({ group: 'conflicts', plainRel, repoRel: `e/${plainRel}`, code: 'UU', actions: 'merge' });

test('candidates are deleted with an index blob and untracked or added files, in state order', () => {
  const items = [
    untracked('z.txt'),
    deleted('b.txt', oid(2)),
    modified('m.txt', oid(3)),
    added('y.txt'),
    deleted('a.txt', oid(1)),
    { group: 'changes', plainRel: 'noindex.txt', repoRel: 'e/noindex.txt', change: 'deleted' } as GitItem,
    conflict('c.txt'),
  ];
  const c = changeCandidates(items, 0);
  expect(c?.deleted.map((i) => i.plainRel)).toEqual(['b.txt', 'a.txt']);
  expect(c?.added.map((i) => i.plainRel)).toEqual(['z.txt', 'y.txt']);
  expect(changeCandidates([deleted('a.txt', oid(1)), modified('m.txt', oid(3))], 0)).toBeUndefined();
  expect(changeCandidates([untracked('z.txt')], 2)).toBeUndefined();
});

test('changes-group candidates are index-deleted items and untracked files', () => {
  // A staged deletion and a staged new file are not candidates here (Task 5 pairs the staged group); an index-deleted
  // item is one whatever its staged side, and the base is its index blob.
  const items = [
    stagedItem('s-old.txt', 'deleted', { head: oid(1), headMode: F }),
    stagedItem('s-new.txt', 'added', { index: oid(2), indexMode: F }),
    { group: 'changes', plainRel: 'md.txt', repoRel: 'e/md.txt', change: 'deleted', head: oid(3), headMode: F, index: oid(4), indexMode: F } as GitItem,
    stagedItem('md.txt', 'modified', { head: oid(3), headMode: F, index: oid(4), indexMode: F }),
    untracked('u.txt'),
    added('ita.txt'),
  ];
  const c = changeCandidates(items, 0);
  expect(c?.deleted.map((i) => `${i.group}:${i.plainRel}`)).toEqual(['changes:md.txt']);
  expect(c?.added.map((i) => `${i.group}:${i.plainRel}`)).toEqual(['untracked:u.txt', 'changes:ita.txt']);
  expect(changeCandidates(items.slice(0, 2), 0)).toBeUndefined();
});

test("a pair's base is the old path's index blob", () => {
  // md.txt: HEAD oid(3), a staged edit oid(4), then deleted in the work tree; u.txt is its new name.
  const items = [
    stagedItem('md.txt', 'modified', { head: oid(3), headMode: F, index: oid(4), indexMode: F }),
    { group: 'changes', plainRel: 'md.txt', repoRel: 'e/md.txt', change: 'deleted', head: oid(3), headMode: F, index: oid(4), indexMode: F } as GitItem,
    untracked('u.txt'),
  ];
  const out = withPairs(items, [{ oldRel: 'md.txt', newRel: 'u.txt', percent: 90, stage: 3 }]);
  // The staged row of md.txt stays; the changes row and the untracked file become one renamed change.
  expect(out.map((i) => `${i.group}:${i.plainRel}:${i.change ?? ''}`)).toEqual(['staged:md.txt:modified', 'changes:u.txt:renamed']);
  expect(out[1]?.renamedFrom).toEqual({ plainRel: 'md.txt', repoRel: 'e/md.txt', base: oid(4), percent: 90 });
});

test('undecryptable deleted or untracked entries are unseen, modified ones are not', () => {
  // The count comes from the model; the candidates only carry it.
  const c = changeCandidates([deleted('a.txt', oid(1)), untracked('b.txt')], 3);
  expect(c?.unseen).toBe(3);
});

test('withPairs replaces both items with one renamed change sorted like today', () => {
  const items = [conflict('k.txt'), deleted('z/old.txt', oid(7)), modified('m.txt', oid(3)), untracked('a/new.txt'), untracked('q.txt')];
  const pairs: RenamePair[] = [{ oldRel: 'z/old.txt', newRel: 'a/new.txt', percent: 87, stage: 3 }];
  const out = withPairs(items, pairs);
  expect(out.map((i) => `${i.group}:${i.plainRel}:${i.change ?? ''}`)).toEqual([
    'conflicts:k.txt:',
    'changes:a/new.txt:renamed',
    'changes:m.txt:modified',
    'untracked:q.txt:',
  ]);
  const renamed = out[1];
  expect(renamed).toEqual({
    group: 'changes',
    plainRel: 'a/new.txt',
    repoRel: 'e/a/new.txt',
    change: 'renamed',
    renamedFrom: { plainRel: 'z/old.txt', repoRel: 'e/z/old.txt', base: oid(7), percent: 87 },
  });
  // The renamed item does not carry the old blob as its own head.
  expect(renamed?.head).toBeUndefined();
  expect(renamed?.index).toBeUndefined();
  expect(withPairs(items, [])).toEqual([...items].sort(compareItems));
});

// ---- one group ---------------------------------------------------------------------------------

/** A run over one group, read as that group's result. */
function startChangePairing(c: ChangeCandidates, r: PairReads, cancelled: () => boolean, limits?: { deleted: number; added: number }) {
  const run = startGroupPairing([c], r, cancelled, limits);
  return { done: run.done.then((all) => all?.[c.group]), partial: () => run.partial().then((all) => all?.[c.group]) };
}

function reads(blobTexts: Record<string, string>, files: Record<string, string>, engineRead?: (text: string) => GitObjectRead | undefined) {
  const fetchCalls: string[][] = [];
  const fetch: FetchBatch = async (ids) => {
    fetchCalls.push([...ids]);
    return new Map(ids.map((id) => [id, { kind: 'data' as const, data: Buffer.from(CIPHER + (blobTexts[id] ?? '')) }]));
  };
  const engine = {
    readGitObject: vi.fn((data: Buffer, _plainRel: string): GitObjectRead => {
      const text = data.subarray(CIPHER.length).toString();
      return engineRead?.(text) ?? { kind: 'ok', plaintext: Buffer.from(text), version: 1 };
    }),
  };
  const fileReads: string[] = [];
  const ws: WorkspaceFiles = {
    stat: async (rel) => (files[rel] === undefined ? undefined : { size: Buffer.byteLength(files[rel] as string), mtimeMs: 1 }),
    read: async (rel) => {
      fileReads.push(rel);
      return files[rel] === undefined ? undefined : Buffer.from(files[rel] as string);
    },
  };
  return { engine, fetch, files: ws, cache: new FeatureCache(), isDestroyed: () => false, fetchCalls, fileReads };
}

const lines = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag} line ${i}\n`).join('');

test('a pairing run reads both sides and pairs them', async () => {
  const r = reads({ [oid(1)]: lines('a', 20) }, { 'new.txt': lines('a', 20) });
  const c = changeCandidates([deleted('old.txt', oid(1)), untracked('new.txt')], 0)!;
  const result = await startChangePairing(c, r, () => false).done;
  expect(result?.pairs).toEqual([{ oldRel: 'old.txt', newRel: 'new.txt', percent: 100, stage: 1 }]);
  expect(r.engine.readGitObject).toHaveBeenCalledWith(expect.any(Buffer), 'old.txt');
});

test('reads past the caps are capped', async () => {
  const blobTexts: Record<string, string> = {};
  const files: Record<string, string> = {};
  const items: GitItem[] = [];
  for (let k = 1; k <= 5; k++) {
    blobTexts[oid(k)] = lines(`f${k}`, 10);
    files[`n${k}.txt`] = lines(`f${k}`, 10);
    items.push(deleted(`o${k}.txt`, oid(k)), untracked(`n${k}.txt`));
  }
  const r = reads(blobTexts, files);
  const c = changeCandidates(items, 0)!;
  const result = await startChangePairing(c, r, () => false, { deleted: 3, added: 3 }).done;
  expect(r.fetchCalls.flat()).toEqual([oid(1), oid(2), oid(3)]);
  expect(r.fileReads).toEqual(['n1.txt', 'n2.txt', 'n3.txt']);
  expect(result?.skipped).toBe('cap');
  // One-to-one identical pairs among what was read.
  expect(result?.pairs.map((p) => `${p.oldRel}>${p.newRel}`)).toEqual(['o1.txt>n1.txt', 'o2.txt>n2.txt', 'o3.txt>n3.txt']);
  expect(MAX_PAIR_DELETED).toBe(256);
  expect(MAX_PAIR_ADDED).toBe(1024);
});

test('excluded candidates leave the screen complete, waiting ones do not', async () => {
  const r = reads({ [oid(1)]: lines('a', 20) }, { 'new.txt': `${lines('a', 15)}${lines('b', 5)}` });
  const items = [deleted('old.txt', oid(1)), untracked('new.txt'), untracked('folder')];
  const c = changeCandidates(items, 0)!;
  const result = await startChangePairing(c, r, () => false).done;
  // 'folder' is not a regular file: excluded, so the similarity pair still forms.
  expect(result?.pairs.map((p) => p.stage)).toEqual([3]);
  expect(result?.skipped).toBeUndefined();
  const waiting = reads({ [oid(1)]: lines('a', 20), [oid(2)]: 'locked' }, { 'new.txt': `${lines('a', 15)}${lines('b', 5)}` }, (text) =>
    text === 'locked' ? { kind: 'missing-key', version: 2 } : undefined,
  );
  const c2 = changeCandidates([...items, deleted('other.txt', oid(2))], 0)!;
  const r2 = await startChangePairing(c2, waiting, () => false).done;
  expect(r2?.pairs).toEqual([]);
  expect(r2?.waitingKeys).toBe(true);
});

test('partial pairs what has been read so far', async () => {
  const r = reads({ [oid(1)]: lines('a', 20), [oid(2)]: lines('b', 20) }, { 'a2.txt': lines('a', 20), 'b2.txt': `${lines('b', 15)}${lines('c', 5)}` });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const slowFiles: WorkspaceFiles = {
    stat: r.files.stat,
    read: async (rel) => {
      if (rel === 'b2.txt') await gate;
      return r.files.read(rel);
    },
  };
  const c = changeCandidates([deleted('a.txt', oid(1)), deleted('b.txt', oid(2)), untracked('a2.txt'), untracked('b2.txt')], 0)!;
  const run = startChangePairing(c, { ...r, files: slowFiles }, () => false);
  await vi.waitFor(() => expect(r.fileReads).toContain('a2.txt'));
  await vi.waitFor(() => expect(r.fetchCalls.length).toBe(1));
  const partial = await run.partial();
  expect(partial?.pairs).toEqual([{ oldRel: 'a.txt', newRel: 'a2.txt', percent: 100, stage: 1 }]);
  release();
  const done = await run.done;
  expect(done?.pairs.map((p) => `${p.oldRel}>${p.newRel}:${p.stage}`)).toEqual(['a.txt>a2.txt:1', 'b.txt>b2.txt:3']);
});

test('a cancelled run gives no result', async () => {
  let stop = false;
  const r = reads({ [oid(1)]: lines('a', 20) }, { 'new.txt': lines('a', 20) });
  const c = changeCandidates([deleted('old.txt', oid(1)), untracked('new.txt')], 0)!;
  const run = startChangePairing(c, r, () => stop);
  stop = true;
  expect(await run.done).toBeUndefined();
  // The partial pass is cancelled with the run.
  expect(await run.partial()).toBeUndefined();
});

test('a partial pass over finished reads is identical pairs only', async () => {
  // Every side read: the run pairs by similarity too, the early pass does not (design 5.3).
  const r = reads({ [oid(1)]: lines('a', 20), [oid(2)]: lines('s', 5) }, { 'a2.txt': `${lines('a', 15)}${lines('x', 5)}`, 's2.txt': lines('s', 5) });
  const c = changeCandidates([deleted('a.txt', oid(1)), deleted('s.txt', oid(2)), untracked('a2.txt'), untracked('s2.txt')], 0)!;
  let stop = false;
  const run = startChangePairing(c, r, () => stop);
  expect((await run.done)?.pairs.map((p) => `${p.oldRel}>${p.newRel}`)).toEqual(['s.txt>s2.txt', 'a.txt>a2.txt']);
  expect((await run.partial())?.pairs.map((p) => `${p.oldRel}>${p.newRel}`)).toEqual(['s.txt>s2.txt']);
  stop = true;
  expect(await run.partial()).toBeUndefined();
});

// ---- staged group (M11 design 5.6) --------------------------------------------------------------

const stagedDeleted = (plainRel: string, id: string) => stagedItem(plainRel, 'deleted', { head: id, headMode: F });
const stagedAdded = (plainRel: string, id: string) => stagedItem(plainRel, 'added', { index: id, indexMode: F });

test('staged candidates are staged deletions with a HEAD blob and staged new files with an index blob', () => {
  const items = [
    stagedAdded('new.txt', oid(2)),
    deleted('w.txt', oid(5)),
    stagedDeleted('old.txt', oid(1)),
    stagedItem('m.txt', 'modified', { head: oid(3), headMode: F, index: oid(4), indexMode: F }),
    untracked('u.txt'),
    added('ita.txt'),
  ];
  const c = stagedCandidates(items, 2);
  expect(c?.group).toBe('staged');
  expect(c?.deleted.map((i) => i.plainRel)).toEqual(['old.txt']);
  expect(c?.added.map((i) => i.plainRel)).toEqual(['new.txt']);
  expect(c?.unseen).toBe(2);
  expect(changeCandidates(items, 0)?.group).toBe('changes');
  // One side only: no staged pairing, even with changes-group candidates on the other side.
  expect(stagedCandidates([stagedDeleted('old.txt', oid(1)), untracked('u.txt')], 0)).toBeUndefined();
  expect(stagedCandidates([deleted('w.txt', oid(5)), stagedAdded('new.txt', oid(2))], 0)).toBeUndefined();
});

test('staged candidates read both sides as blobs at their own paths', async () => {
  const r = reads({ [oid(1)]: lines('a', 20), [oid(2)]: lines('a', 20) }, { 'new.txt': lines('w', 20) });
  const c = stagedCandidates([stagedDeleted('old.txt', oid(1)), stagedAdded('new.txt', oid(2))], 0)!;
  const result = await startChangePairing(c, r, () => false).done;
  // The new side is the index blob, not the workspace file (which differs here).
  expect(result?.pairs).toEqual([{ oldRel: 'old.txt', newRel: 'new.txt', percent: 100, stage: 1 }]);
  expect(r.fileReads).toEqual([]);
  expect(r.fetchCalls).toEqual([[oid(1)], [oid(2)]]);
  expect(r.engine.readGitObject.mock.calls.map((call) => call[1])).toEqual(['old.txt', 'new.txt']);
});

test('reads go in state order, the staged group first', async () => {
  const items = [
    deleted('c-old.txt', oid(9)),
    stagedDeleted('s-b.txt', oid(2)),
    untracked('c-new.txt'),
    stagedAdded('s-new.txt', oid(3)),
    stagedDeleted('s-a.txt', oid(1)),
  ];
  const r = reads(
    { [oid(1)]: lines('x', 20), [oid(2)]: lines('s', 20), [oid(3)]: lines('s', 20), [oid(9)]: lines('c', 20) },
    { 'c-new.txt': lines('c', 20) },
  );
  const result = await startGroupPairing([stagedCandidates(items, 0)!, changeCandidates(items, 0)!], r, () => false).done;
  // One line to the host: the staged deletions, the staged new files, then the changes deletions, each in state order.
  expect(r.fetchCalls).toEqual([[oid(2), oid(1)], [oid(3)], [oid(9)]]);
  expect(r.fileReads).toEqual(['c-new.txt']);
  expect(result?.staged?.pairs.map((p) => `${p.oldRel}>${p.newRel}`)).toEqual(['s-b.txt>s-new.txt']);
  expect(result?.changes?.pairs.map((p) => `${p.oldRel}>${p.newRel}`)).toEqual(['c-old.txt>c-new.txt']);
});

test('each group has its own read caps and skip reason', async () => {
  const items = [
    stagedDeleted('s1.txt', oid(1)),
    stagedDeleted('s2.txt', oid(2)),
    stagedAdded('s1-new.txt', oid(3)),
    deleted('c.txt', oid(4)),
    untracked('c-new.txt'),
  ];
  const r = reads(
    { [oid(1)]: lines('a', 20), [oid(2)]: lines('b', 20), [oid(3)]: lines('a', 20), [oid(4)]: lines('c', 20) },
    { 'c-new.txt': lines('c', 20) },
  );
  const result = await startGroupPairing([stagedCandidates(items, 0)!, changeCandidates(items, 0)!], r, () => false, { deleted: 1, added: 1 }).done;
  expect(r.fetchCalls.flat()).toEqual([oid(1), oid(3), oid(4)]);
  expect(result?.staged?.skipped).toBe('cap');
  expect(result?.staged?.pairs.map((p) => `${p.oldRel}>${p.newRel}`)).toEqual(['s1.txt>s1-new.txt']);
  expect(result?.changes?.skipped).toBeUndefined();
  expect(result?.changes?.pairs.map((p) => `${p.oldRel}>${p.newRel}`)).toEqual(['c.txt>c-new.txt']);
});

test('a staged pair is one staged renamed item: HEAD at the old path, the index at the new path', () => {
  const items = [stagedDeleted('old.txt', oid(1)), stagedAdded('new.txt', oid(2)), deleted('w.txt', oid(5)), untracked('u.txt')];
  const out = withPairs(items, [{ oldRel: 'old.txt', newRel: 'new.txt', percent: 95, stage: 3 }], 'staged');
  expect(out.map((i) => `${i.group}:${i.plainRel}:${i.change ?? ''}`)).toEqual(['staged:new.txt:renamed', 'changes:w.txt:deleted', 'untracked:u.txt:']);
  expect(out[0]).toEqual({
    group: 'staged',
    plainRel: 'new.txt',
    repoRel: 'e/new.txt',
    change: 'renamed',
    index: oid(2),
    indexMode: F,
    renamedFrom: { plainRel: 'old.txt', repoRel: 'e/old.txt', base: oid(1), percent: 95 },
  });
  expect(out[0]?.head).toBeUndefined();
  // Pairs stay in their group: a staged pair does not take changes rows, nor a changes pair staged rows.
  expect(withPairs(items, [{ oldRel: 'w.txt', newRel: 'u.txt', percent: 90, stage: 3 }], 'staged')).toEqual([...items].sort(compareItems));
  expect(withPairs(items, [{ oldRel: 'old.txt', newRel: 'new.txt', percent: 95, stage: 3 }])).toEqual([...items].sort(compareItems));
});

test('a run that fails has no pairs and reads as unreadable, unless it was cancelled', async () => {
  const r = reads({ [oid(1)]: lines('a', 20) }, { 'new.txt': lines('a', 20) });
  const c = changeCandidates([deleted('old.txt', oid(1)), untracked('new.txt')], 0)!;
  const failing: FetchBatch = async () => {
    throw new Error('/workspace/old.txt');
  };
  expect(await startChangePairing(c, { ...r, fetch: failing }, () => false).done).toEqual({ pairs: [], skipped: 'unreadable', waitingKeys: false });
  let stop = false;
  const stopping: FetchBatch = async () => {
    stop = true;
    throw new Error('/workspace/old.txt');
  };
  expect(await startChangePairing(c, { ...r, fetch: stopping }, () => stop).done).toBeUndefined();
});
