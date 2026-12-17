/*
 * Rename pairs in the change list (M10 design 5.3): which state items are candidates, the run that reads them and
 * pairs them, and the list with each pair shown as one renamed change. No editor API here.
 *
 * M11 (design 5.6): these are the "changes" group's pairs. The deleted side is a work-tree deletion read at its index
 * blob, the added side an untracked or intent-to-add workspace file. Staged rows are not candidates here.
 */
import { type PairInput, type PairResult, type PairSide, type RenamePair, pairRenames } from '@sbuild/sync';
import type { GitItem, ItemGroup } from './git-model.js';
import { type FeatureCache, type FeatureRead, type FetchBatch, type WorkspaceFiles, readBlobFeatures, readFileFeatures } from './pair-reads.js';
import type { EngineLike } from './session.js';

/** Read caps of one state (design 5.7): candidates past them stay unread and the screen is incomplete. */
export const MAX_PAIR_DELETED = 256;
export const MAX_PAIR_ADDED = 1024;

export interface ChangeCandidates {
  /** "changes" `deleted` items with an index blob, in state order. */
  readonly deleted: readonly GitItem[];
  /** `untracked` and "changes" `added` (intent-to-add) items, in state order. */
  readonly added: readonly GitItem[];
  /** Candidate-kind entries whose name did not decrypt or repeated a path. */
  readonly unseen: number;
}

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
  const deleted = items.filter((i) => i.group === 'changes' && i.change === 'deleted' && i.index !== undefined);
  const added = items.filter((i) => i.group === 'untracked' || (i.group === 'changes' && i.change === 'added'));
  if (deleted.length === 0 || added.length === 0) return undefined;
  return { deleted, added, unseen };
}

/**
 * The list with each pair's deleted and added items replaced by one renamed change, in the list's order. Only the
 * "changes" rows of the old path and the untracked or intent-to-add row of the new path go; a staged row stays.
 */
export function withPairs(items: readonly GitItem[], pairs: readonly RenamePair[]): GitItem[] {
  const deletedAt = new Map<string, GitItem>();
  const addedAt = new Map<string, GitItem>();
  for (const item of items) {
    if (item.group === 'changes' && item.change === 'deleted') deletedAt.set(item.plainRel, item);
    else if (item.group === 'untracked' || (item.group === 'changes' && item.change === 'added')) addedAt.set(item.plainRel, item);
  }
  const paired = new Set<GitItem>();
  const renamed: GitItem[] = [];
  for (const pair of pairs) {
    const old = deletedAt.get(pair.oldRel);
    const next = addedAt.get(pair.newRel);
    if (old?.index === undefined || next === undefined) continue;
    paired.add(old);
    paired.add(next);
    renamed.push(
      Object.freeze({
        group: 'changes',
        plainRel: next.plainRel,
        repoRel: next.repoRel,
        change: 'renamed',
        renamedFrom: Object.freeze({ plainRel: old.plainRel, repoRel: old.repoRel, base: old.index, percent: pair.percent }),
      } satisfies GitItem),
    );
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

export interface PairRun {
  /**
   * The pairs of the whole run; undefined when cancelled (the session ended or the engine stopped). A run that failed
   * has no pairs and reads as unreadable, so the state still shows and the user hears that pairs were looked for in part.
   */
  readonly done: Promise<PairResult | undefined>;
  /**
   * One-to-one identical pairs from what has been read so far (design 5.3), even when every side has been read and
   * `done` is still comparing. Undefined when cancelled.
   */
  partial(): Promise<PairResult | undefined>;
}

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
  const deleted = c.deleted.slice(0, limits.deleted);
  const added = c.added.slice(0, limits.added);
  const capped = c.deleted.length > deleted.length || c.added.length > added.length;
  const deletedReads: Array<FeatureRead | undefined> = deleted.map(() => undefined);
  const addedReads: Array<FeatureRead | undefined> = added.map(() => undefined);

  const readDeleted = async (): Promise<void> => {
    for (let start = 0; start < deleted.length; start += BLOB_STEP) {
      const part = deleted.slice(start, start + BLOB_STEP);
      const out = await readBlobFeatures(
        reads.engine,
        reads.fetch,
        reads.cache,
        part.map((i) => ({ oid: i.index as string, plainRel: i.plainRel })),
        cancelled,
        { isDestroyed: (v) => reads.isDestroyed(v) },
      );
      out.forEach((read, k) => (deletedReads[start + k] = read));
      if (cancelled()) return;
    }
  };
  const readAdded = async (): Promise<void> => {
    for (let k = 0; k < added.length; k++) {
      const [read] = await readFileFeatures(reads.files, reads.cache, [(added[k] as GitItem).plainRel], cancelled);
      addedReads[k] = read;
      if (cancelled()) return;
    }
  };

  const input = (): PairInput | undefined => {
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
    const d = sides(deleted, deletedReads);
    const a = sides(added, addedReads);
    return d === undefined || a === undefined ? undefined : { deleted: d, added: a, unseen: c.unseen, capped };
  };

  const done = (async (): Promise<PairResult | undefined> => {
    await Promise.all([readDeleted(), readAdded()]);
    if (cancelled()) return undefined;
    const full = input();
    if (full === undefined) return undefined;
    return pairRenames(full, { yieldNow, cancelled });
  })();
  const settled = done.catch(() => (cancelled() ? undefined : FAILED_RUN));

  return {
    done: settled,
    async partial(): Promise<PairResult | undefined> {
      const now = input();
      if (now === undefined || cancelled()) return undefined;
      // Marked incomplete, so this never runs past stage 1; it still yields and stops, as `done` does.
      try {
        return await pairRenames({ ...now, capped: true }, { yieldNow, cancelled });
      } catch {
        return cancelled() ? undefined : FAILED_RUN;
      }
    },
  };
}
