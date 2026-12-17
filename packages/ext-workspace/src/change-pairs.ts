/*
 * Rename pairs in the change list (M10 design 5.3): which state items are candidates, the run that reads them and
 * pairs them, and the list with each pair shown as one renamed change. No editor API here.
 *
 * M11 (design 5.6): pairs are made within a group. "changes": a work-tree deletion read at its index blob and an
 * untracked or intent-to-add workspace file. "staged": a staged deletion read at its HEAD blob and a staged new file
 * read at its index blob, each at its own path. One read line serves both, the staged group first.
 */
import { type PairInput, type PairResult, type PairSide, type RenamePair, pairRenames } from '@sbuild/sync';
import type { GitItem, ItemGroup } from './git-model.js';
import { type FeatureCache, type FeatureRead, type FetchBatch, type WorkspaceFiles, readBlobFeatures, readFileFeatures } from './pair-reads.js';
import type { EngineLike } from './session.js';

/** Read caps of one group of one state (design 5.7): candidates past them stay unread and the screen is incomplete. */
export const MAX_PAIR_DELETED = 256;
export const MAX_PAIR_ADDED = 1024;

/** The groups that have rename pairs. */
export type PairGroup = 'staged' | 'changes';

export interface ChangeCandidates {
  readonly group: PairGroup;
  /** changes: `deleted` items with an index blob. staged: `deleted` items with a HEAD blob. In state order. */
  readonly deleted: readonly GitItem[];
  /** changes: `untracked` and intent-to-add items. staged: `added` items with an index blob. In state order. */
  readonly added: readonly GitItem[];
  /** Candidate-kind entries of the group whose name did not decrypt or repeated a path. */
  readonly unseen: number;
}

/** The blob a deleted candidate is read at (its own path): the group's base. */
const baseOf = (group: PairGroup, item: GitItem): string | undefined => (group === 'staged' ? item.head : item.index);

const isDeleted = (group: PairGroup, item: GitItem): boolean => item.group === group && item.change === 'deleted';
const isAdded = (group: PairGroup, item: GitItem): boolean =>
  group === 'staged' ? item.group === 'staged' && item.change === 'added' : item.group === 'untracked' || (item.group === 'changes' && item.change === 'added');

const GROUP_ORDER: Record<ItemGroup, number> = { conflicts: 0, staged: 1, changes: 2, untracked: 3 };

/** The change list's order: conflicts, staged, changes, untracked, then by plaintext path. */
export function compareItems(a: GitItem, b: GitItem): number {
  return GROUP_ORDER[a.group] - GROUP_ORDER[b.group] || (a.plainRel < b.plainRel ? -1 : a.plainRel > b.plainRel ? 1 : 0);
}

/**
 * The candidates of a state, from its items in state order (the order the host gave, not by plaintext: the host sees
 * the order of the reads). Undefined when one side has none.
 */
export function changeCandidates(items: readonly GitItem[], unseen: number): ChangeCandidates | undefined {
  return candidatesOf('changes', items, unseen);
}

/** The staged group's candidates (design 5.6): staged deletions and staged new files, both read as host blobs. */
export function stagedCandidates(items: readonly GitItem[], unseen: number): ChangeCandidates | undefined {
  return candidatesOf('staged', items, unseen);
}

function candidatesOf(group: PairGroup, items: readonly GitItem[], unseen: number): ChangeCandidates | undefined {
  const deleted = items.filter((i) => isDeleted(group, i) && baseOf(group, i) !== undefined);
  const added = items.filter((i) => isAdded(group, i) && (group === 'changes' || i.index !== undefined));
  if (deleted.length === 0 || added.length === 0) return undefined;
  return { group, deleted, added, unseen };
}

/**
 * The list with each of `group`'s pairs replaced by one renamed item, in the list's order. Only that group's rows go:
 * for "changes" the old path's deletion and the new path's untracked or intent-to-add row, for "staged" the staged
 * deletion and the staged new file. The renamed item's `renamedFrom.base` is the group's base blob at the old path;
 * a staged one also keeps the new path's index blob.
 */
export function withPairs(items: readonly GitItem[], pairs: readonly RenamePair[], group: PairGroup = 'changes'): GitItem[] {
  const deletedAt = new Map<string, GitItem>();
  const addedAt = new Map<string, GitItem>();
  for (const item of items) {
    if (isDeleted(group, item)) deletedAt.set(item.plainRel, item);
    else if (isAdded(group, item)) addedAt.set(item.plainRel, item);
  }
  const paired = new Set<GitItem>();
  const renamed: GitItem[] = [];
  for (const pair of pairs) {
    const old = deletedAt.get(pair.oldRel);
    const next = addedAt.get(pair.newRel);
    const base = old === undefined ? undefined : baseOf(group, old);
    if (old === undefined || base === undefined || next === undefined) continue;
    if (group === 'staged' && next.index === undefined) continue;
    paired.add(old);
    paired.add(next);
    const renamedFrom = Object.freeze({ plainRel: old.plainRel, repoRel: old.repoRel, base, percent: pair.percent });
    const item: GitItem =
      group === 'staged'
        ? { group, plainRel: next.plainRel, repoRel: next.repoRel, change: 'renamed', index: next.index, indexMode: next.indexMode, renamedFrom }
        : { group, plainRel: next.plainRel, repoRel: next.repoRel, change: 'renamed', renamedFrom };
    renamed.push(Object.freeze(item));
  }
  return [...items.filter((i) => !paired.has(i)), ...renamed].sort(compareItems);
}

export interface PairReads {
  readonly engine: Pick<EngineLike, 'readGitObject'>;
  readonly fetch: FetchBatch;
  readonly files: WorkspaceFiles;
  readonly cache: FeatureCache;
  isDestroyed(version: number): boolean;
}

export interface PairRun<R = PairResult> {
  /**
   * The pairs of the whole run; undefined when cancelled (the session ended or the engine stopped). A run that failed
   * has no pairs and reads as unreadable, so the state still shows and the user hears that pairs were looked for in part.
   */
  readonly done: Promise<R | undefined>;
  /**
   * One-to-one identical pairs from what has been read so far (design 5.3), even when every side has been read and
   * `done` is still comparing. Undefined when cancelled.
   */
  partial(): Promise<R | undefined>;
}

/** Each paired group's result; a group without candidates has none. */
export type GroupPairResults = Partial<Record<PairGroup, PairResult>>;

const FAILED_RUN: PairResult = { pairs: [], skipped: 'unreadable', waitingKeys: false };

const yieldNow = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const BLOB_STEP = 8;

/**
 * Reads the first `limits.deleted` deleted and `limits.added` added candidates (the host's reads one call at a time
 * through `fetch`, the workspace files alongside) and pairs them. Past either cap the input is `capped`.
 */
export function startChangePairing(
  c: ChangeCandidates,
  reads: PairReads,
  cancelled: () => boolean,
  limits: { deleted: number; added: number } = { deleted: MAX_PAIR_DELETED, added: MAX_PAIR_ADDED },
): PairRun {
  const run = startGroupPairing([c], reads, cancelled, limits);
  return {
    done: run.done.then((r) => r?.[c.group]),
    partial: () => run.partial().then((r) => r?.[c.group]),
  };
}

interface GroupReads {
  readonly c: ChangeCandidates;
  readonly deleted: readonly GitItem[];
  readonly added: readonly GitItem[];
  readonly capped: boolean;
  readonly deletedReads: Array<FeatureRead | undefined>;
  readonly addedReads: Array<FeatureRead | undefined>;
}

/**
 * Pairs each group's candidates within the group (design 5.6), with `limits` per group. The host blobs go on one line
 * in the order given (the staged group first), each group's deletions then its staged new files, each in state order,
 * BLOB_STEP at a time; the workspace files are read alongside.
 */
export function startGroupPairing(
  groups: readonly ChangeCandidates[],
  reads: PairReads,
  cancelled: () => boolean,
  limits: { deleted: number; added: number } = { deleted: MAX_PAIR_DELETED, added: MAX_PAIR_ADDED },
): PairRun<GroupPairResults> {
  const runs: GroupReads[] = groups.map((c) => {
    const deleted = c.deleted.slice(0, limits.deleted);
    const added = c.added.slice(0, limits.added);
    return {
      c,
      deleted,
      added,
      capped: c.deleted.length > deleted.length || c.added.length > added.length,
      deletedReads: deleted.map(() => undefined),
      addedReads: added.map(() => undefined),
    };
  });

  const readBlobs = async (items: readonly GitItem[], oidOf: (i: GitItem) => string | undefined, out: Array<FeatureRead | undefined>): Promise<void> => {
    for (let start = 0; start < items.length; start += BLOB_STEP) {
      const part = items.slice(start, start + BLOB_STEP);
      const got = await readBlobFeatures(
        reads.engine,
        reads.fetch,
        reads.cache,
        part.map((i) => ({ oid: oidOf(i) as string, plainRel: i.plainRel })),
        cancelled,
        { isDestroyed: (v) => reads.isDestroyed(v) },
      );
      got.forEach((read, k) => (out[start + k] = read));
      if (cancelled()) return;
    }
  };
  // The host line: one call at a time, in group order.
  const readHost = async (): Promise<void> => {
    for (const run of runs) {
      await readBlobs(run.deleted, (i) => baseOf(run.c.group, i), run.deletedReads);
      if (cancelled()) return;
      if (run.c.group === 'staged') {
        await readBlobs(run.added, (i) => i.index, run.addedReads);
        if (cancelled()) return;
      }
    }
  };
  const readFiles = async (): Promise<void> => {
    for (const run of runs) {
      if (run.c.group !== 'changes') continue;
      for (let k = 0; k < run.added.length; k++) {
        const [read] = await readFileFeatures(reads.files, reads.cache, [(run.added[k] as GitItem).plainRel], cancelled);
        run.addedReads[k] = read;
        if (cancelled()) return;
      }
    }
  };

  const inputOf = (run: GroupReads): PairInput | undefined => {
    const sides = (items: readonly GitItem[], got: ReadonlyArray<FeatureRead | undefined>): PairSide[] | undefined => {
      const out: PairSide[] = [];
      for (const [k, item] of items.entries()) {
        const read = got[k];
        if (read === undefined) out.push({ plainRel: item.plainRel, unread: 'unreadable' });
        else if (read.kind === 'features') out.push({ plainRel: item.plainRel, features: read.features });
        else if (read.kind === 'unread') out.push({ plainRel: item.plainRel, unread: read.why });
        else if (read.kind === 'cancelled') return undefined;
        // excluded: not a candidate, and not missing from the screen either.
      }
      return out;
    };
    const d = sides(run.deleted, run.deletedReads);
    const a = sides(run.added, run.addedReads);
    return d === undefined || a === undefined ? undefined : { deleted: d, added: a, unseen: run.c.unseen, capped: run.capped };
  };

  const failed = (): GroupPairResults => Object.fromEntries(runs.map((run) => [run.c.group, FAILED_RUN]));

  const done = (async (): Promise<GroupPairResults | undefined> => {
    await Promise.all([readHost(), readFiles()]);
    if (cancelled()) return undefined;
    const out: GroupPairResults = {};
    for (const run of runs) {
      const full = inputOf(run);
      if (full === undefined) return undefined;
      const result = await pairRenames(full, { yieldNow, cancelled });
      if (cancelled()) return undefined;
      out[run.c.group] = result;
    }
    return out;
  })();
  const settled = done.catch(() => (cancelled() ? undefined : failed()));

  return {
    done: settled,
    async partial(): Promise<GroupPairResults | undefined> {
      const out: GroupPairResults = {};
      try {
        for (const run of runs) {
          const now = inputOf(run);
          if (now === undefined || cancelled()) return undefined;
          // Marked incomplete, so this never runs past stage 1; it still yields and stops, as `done` does.
          const result = await pairRenames({ ...now, capped: true }, { yieldNow, cancelled });
          if (cancelled()) return undefined;
          out[run.c.group] = result;
        }
      } catch {
        return cancelled() ? undefined : failed();
      }
      return out;
    },
  };
}
