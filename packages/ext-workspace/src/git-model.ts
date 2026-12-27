/*
 * The container side of M4: the host's git state with plaintext names, read-only views of git objects,
 * the merge with conflict markers and "mark resolved". No editor API here; git-scm.ts (Task 7) wires it up.
 * M11: a path can have a row in "staged changes" and one in "changes"; lookups take the group with the path.
 *
 * Plaintext paths and contents stay in this extension. The UI extension (GitHost) only ever receives git
 * object ids and the encrypted paths from its own state. Errors from the engine or the host can carry
 * plaintext paths in their messages, so every throw becomes a result code here and nothing is logged.
 */
import { posix } from 'node:path';
import {
  MAX_MARK_RESOLVED,
  MAX_OBJECT_BYTES,
  WORKSPACE_ROOT,
  type ConflictStyle,
  type FileMode,
  type GitEntry,
  type GitOperation,
  type GitSummary,
  type GitUnavailableReason,
  type MarkResolvedResult,
  type ReadObjectsResult,
  type StagedRow,
  type UnmergedCode,
  isObjectId,
  parseGitState,
  stagedRowsOf,
} from '@sbuild/ext-protocol';
import {
  type GitObjectRead,
  type MergeStyle,
  type PairSkip,
  type SettleOutcome,
  isMergeableText,
  isSafeRecordPath,
  merge3,
} from '@sbuild/sync';
import {
  type ChangeCandidates,
  type GroupPairResults,
  MAX_PAIR_ADDED,
  MAX_PAIR_DELETED,
  changeCandidates,
  compareItems,
  stagedCandidates,
  startGroupPairing,
  withPairs,
} from './change-pairs.js';
import type { CommitView, GitWriteHost } from './git-write.js';
import { type FeatureCache, type FetchBatch, serialFetcher } from './pair-reads.js';
import type { EngineLike } from './session.js';

/**
 * What the model and the writer ask of the UI extension. Every command carries object ids or encrypted paths only;
 * the M11 commit also carries the message (`GitWriteHost`).
 */
export interface GitHost extends GitWriteHost {
  readObjects(ids: string[]): Promise<ReadObjectsResult>;
  markResolved(paths: string[]): Promise<MarkResolvedResult>;
  readWorkspaceFile(plainRel: string): Promise<Buffer | undefined>;
  /** A regular workspace file's size and modification time; undefined for anything else (M10 pairing). */
  statWorkspaceFile(plainRel: string): Promise<{ size: number; mtimeMs: number } | undefined>;
}

export type GitModelEngine = Pick<EngineLike, 'readGitObject' | 'decryptRepoPath' | 'writeMergeResult' | 'settlePath'>;

/** The source control groups (M11 design 5.5). A path has at most one item per group. */
export type ItemGroup = 'conflicts' | 'staged' | 'changes' | 'untracked';
export type ConflictActions = 'merge' | 'one-side' | 'resolve-only';

/**
 * The groups looked up, in order, when a command names a file without a group: "open" and quick diff (plan,
 * "기본 묶음"). A conflict path has only its conflict item, so the order only matters between staged and changes.
 */
export const OPEN_ORDER: readonly ItemGroup[] = ['changes', 'staged', 'untracked', 'conflicts'];

/**
 * The deleted side of a rename pair (M10, M11 design 5.6): `base` is its group's base blob at this old path, and
 * decrypts only there: the index blob for "changes", the HEAD blob for "staged changes".
 */
export interface RenamedFrom {
  readonly plainRel: string;
  readonly repoRel: string;
  readonly base: string;
  readonly percent: number;
}

/**
 * One row. `change` compares the group's two sides: HEAD with the index for `staged`, the index with the work tree for
 * `changes` (`added` there is an intent-to-add file). `head`/`index` are the path's blobs in HEAD and in the index,
 * with their modes, copied to both rows of a path.
 */
export interface GitItem {
  group: ItemGroup;
  plainRel: string;
  repoRel: string;
  change?: 'modified' | 'added' | 'deleted' | 'renamed';
  /** For `renamed`: the deleted item it was paired with. A "changes" pair has no `head` or `index` of its own. */
  renamedFrom?: RenamedFrom;
  code?: UnmergedCode;
  head?: string;
  headMode?: FileMode;
  index?: string;
  indexMode?: FileMode;
  base?: string;
  ours?: string;
  theirs?: string;
  /** The stage git left in the work tree (S4, rename/rename): ours for UU, AA, UD and AU; theirs for DU and UA. */
  worktreeSide?: 'ours' | 'theirs';
  actions?: ConflictActions;
}

export type ObjectView =
  | { kind: 'text'; text: string }
  | { kind: 'waiting-keys'; version: number }
  | { kind: 'unreadable'; reason: 'destroyed' | 'no-key' | 'path-or-damaged' | 'other-project' | 'not-encrypted' | 'unsupported' | 'missing' }
  | { kind: 'not-compared'; reason: 'binary' | 'too-large' }
  | { kind: 'gone' }
  | { kind: 'failed' };

/** `unsaved`: an open editor holds unsaved text for the file (Task 7's check, or `mergeWithMarkers`'s `canWrite`). */
export type MergeAction =
  | 'written'
  | 'stale'
  | 'edited'
  | 'unsaved'
  | 'binary'
  | 'too-large'
  | 'too-complex'
  | 'waiting-keys'
  | 'unreadable'
  | 'not-applicable'
  | 'failed';

/**
 * `unsettled`: not brought into the repo in the container (the engine refused, failed or answered something unknown),
 * so not marked. `resolved`, `failed` and `refused` add the host's counts; `refused` also counts paths that are not
 * listed conflicts. `failed` is therefore only ever a host-side failure, which the UI extension reports itself.
 * `still-running`: host git was not done within the host's limit, so what it marked is not known yet.
 */
export type ResolveOutcome =
  | { resolved: number; failed: number; refused: number; unsettled: number }
  | { error: ResolveError };
export type ResolveError = 'no-session' | 'busy' | 'still-running' | 'failed';

/** Largest plaintext shown in a comparison. */
export const MAX_COMPARE_BYTES = 5 * 1024 * 1024;
/** Decrypted texts kept in memory, least recently used first out. */
export const CACHE_MAX_ENTRIES = 32;
export const CACHE_MAX_BYTES = 32 * 1024 * 1024;
/**
 * A UI command that has not answered by then counts as failed. The host answers sooner (`READ_DEADLINE_MS` in
 * `ext-ui`'s `host-git.ts`); an index write has its own wait (`GIT_WRITE_TIMEOUT_MS`).
 */
export const GIT_HOST_TIMEOUT_MS = 30_000;

/** How long a new state waits for its rename pairs before it shows what was paired so far (M10 Task 1, S2). */
export const CHANGE_PAIR_WAIT_MS = 1000;

const HOST_FAILED = { ok: false, reason: 'failed' } as const;

/** Runs a UI command; a throw, a rejection or no answer within the timeout reads as `{ ok: false, reason: 'failed' }`. */
export function hostCall<T>(
  run: () => PromiseLike<T>,
  timeoutMs: number = GIT_HOST_TIMEOUT_MS,
): Promise<T | typeof HOST_FAILED> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(HOST_FAILED), timeoutMs);
    const done = (value: T | typeof HOST_FAILED) => {
      clearTimeout(timer);
      resolve(value);
    };
    try {
      Promise.resolve(run()).then(done, () => done(HOST_FAILED));
    } catch {
      done(HOST_FAILED);
    }
  });
}

/** The absolute container path of a workspace file, or undefined unless `plainRel` stays under the workspace root. */
export function workspaceFilePath(plainRel: string, root: string = WORKSPACE_ROOT): string | undefined {
  if (!isSafeRecordPath(plainRel)) return undefined;
  const abs = posix.join(root, plainRel);
  return abs.startsWith(`${root}/`) && abs.slice(root.length + 1) === plainRel ? abs : undefined;
}

// ---- helpers -------------------------------------------------------------------------------

const ACTIONS: Record<UnmergedCode, ConflictActions> = {
  UU: 'merge',
  AA: 'merge',
  DU: 'one-side',
  UD: 'one-side',
  AU: 'one-side',
  UA: 'one-side',
  DD: 'resolve-only',
};

const WORKTREE_SIDE: Record<UnmergedCode, 'ours' | 'theirs' | undefined> = {
  UU: 'ours',
  AA: 'ours',
  UD: 'ours',
  AU: 'ours',
  DU: 'theirs',
  UA: 'theirs',
  DD: undefined,
};

/** How a rejected git object reads in a view (shared with the history model). */
export const REJECTED: Record<
  Extract<GitObjectRead, { kind: 'rejected' }>['code'],
  Extract<ObjectView, { kind: 'unreadable' }>['reason']
> = {
  TAMPERED: 'path-or-damaged',
  WRONG_PROJECT: 'other-project',
  NOT_ENCRYPTED: 'not-encrypted',
  UNSUPPORTED_VERSION: 'unsupported',
};

/** Longest base64 text that can decode to at most `MAX_OBJECT_BYTES`. */
const MAX_BASE64_CHARS = Math.ceil(MAX_OBJECT_BYTES / 3) * 4;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: Record<string, unknown>, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

const cacheKey = (oid: string, plainRel: string) => `${oid}\u0000${plainRel}`;

/** One object as the host answered it, before decryption. */
export type Fetched =
  | { kind: 'data'; data: Buffer }
  | { kind: 'unknown' }
  | { kind: 'missing' }
  | { kind: 'too-large' }
  | { kind: 'failed' };

/** Reads the host's answer for `ids`; undefined when the call failed as a whole. Never throws. */
export async function fetchObjects(
  host: { readObjects(ids: string[]): PromiseLike<unknown> },
  ids: readonly string[],
): Promise<Map<string, Fetched> | undefined> {
  let result: unknown;
  try {
    result = await host.readObjects([...ids]);
  } catch {
    return undefined;
  }
  try {
    if (!isRecord(result) || own(result, 'ok') !== true) return undefined;
    const objects = own(result, 'objects');
    if (!Array.isArray(objects)) return undefined;
    const out = new Map<string, Fetched>();
    for (const id of ids) out.set(id, { kind: 'failed' });
    const answered = new Set<string>();
    for (const object of objects) {
      if (!isRecord(object)) continue;
      const id = own(object, 'id');
      if (typeof id !== 'string' || !out.has(id) || answered.has(id)) continue;
      answered.add(id);
      const data = own(object, 'data');
      const error = own(object, 'error');
      if (typeof data === 'string') {
        if (data.length > MAX_BASE64_CHARS) {
          out.set(id, { kind: 'too-large' });
          continue;
        }
        const bytes = Buffer.from(data, 'base64');
        out.set(id, bytes.length > MAX_OBJECT_BYTES ? { kind: 'too-large' } : { kind: 'data', data: bytes });
      } else if (error === 'unknown' || error === 'missing' || error === 'too-large') {
        out.set(id, { kind: error });
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

/** The `<<<<<<<`/`>>>>>>>` marker at the start of a line (or right after a leading BOM), followed by a blank or the line end. */
function findMarker(data: Buffer, marker: Buffer, from: number): number {
  for (let i = data.indexOf(marker, from); i >= 0; i = data.indexOf(marker, i + 1)) {
    const lineStart = i === 0 || data[i - 1] === 0x0a || (i === 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf);
    const next = data[i + marker.length];
    const ends = next === undefined || next === 0x20 || next === 0x09 || next === 0x0a || next === 0x0d;
    if (lineStart && ends) return i;
  }
  return -1;
}

const OPEN_MARKER = Buffer.from('<<<<<<<');
const CLOSE_MARKER = Buffer.from('>>>>>>>');

interface CachedText {
  text: string;
  bytes: number;
}

type Counts = { resolved: number; failed: number; refused: number; unsettled: number };

// ---- model ---------------------------------------------------------------------------------

/** Everything of a state but its list, kept until the list is shown. */
interface StateView {
  seq: number;
  available: boolean;
  reason: GitUnavailableReason | undefined;
  operation: GitOperation;
  conflictStyle: ConflictStyle;
  truncated: boolean;
  unreadable: number;
  stagedHidden: number;
  stagedRows: readonly StagedRow[];
}

/** A state whose pairs waited for a key: paired again when keys change. */
interface PendingPairing {
  view: StateView;
  items: GitItem[];
  groups: readonly ChangeCandidates[];
}

/** The skip reasons a notice shows (design 5.2): waiting for a key is not one. */
const shownSkip = (skip: PairSkip | undefined): 'cap' | 'unreadable' | undefined => (skip === 'waiting-keys' ? undefined : skip);

/** Each group's shown skip reason (M11 design 5.6: counted per group). */
interface PairSkips {
  readonly changes?: 'cap' | 'unreadable';
  readonly staged?: 'cap' | 'unreadable';
}

const NO_SKIPS: PairSkips = {};

/** The list with each group's pairs (staged then changes). */
function paired(items: readonly GitItem[], results: GroupPairResults): GitItem[] {
  let out = [...items];
  if (results.staged !== undefined) out = withPairs(out, results.staged.pairs, 'staged');
  if (results.changes !== undefined) out = withPairs(out, results.changes.pairs, 'changes');
  return out;
}

const skipsOf = (results: GroupPairResults): PairSkips => {
  const changes = shownSkip(results.changes?.skipped);
  const staged = shownSkip(results.staged?.skipped);
  return { ...(changes === undefined ? {} : { changes }), ...(staged === undefined ? {} : { staged }) };
};

/** One editing session's view of the host's git state. */
export class GitModel {
  /** The last state received. */
  private seq: number | undefined;
  /** The state the list shows: a state with rename candidates shows once paired (M10 design 5.3). */
  private shownSeq: number | undefined;
  private available = false;
  private reason: GitUnavailableReason | undefined;
  private operation: GitOperation = 'none';
  private conflictStyle: ConflictStyle = 'merge';
  private truncated = false;
  private unreadable = 0;
  private stagedHiddenCount = 0;
  /** The shown state's staged rows, for the commit's digest (design 5.8). */
  private stagedRows: readonly StagedRow[] = [];
  private list: readonly GitItem[] = [];
  /** Items by (group, plaintext path). */
  private readonly byPlain = new Map<string, GitItem>();
  /** Renamed items by (group, old plaintext path): their base blob decrypts there and only there. */
  private readonly byOldPlain = new Map<string, GitItem>();
  private pairSkips: PairSkips = NO_SKIPS;
  /** Bumped by every `keysChanged`; a pairing notes it before it reads (plan, "대기 상한"). */
  private keyGeneration = 0;
  private repairOnKeys: PendingPairing | undefined;
  /** The latest pairing, for `settled`. */
  private running: Promise<void> | undefined;
  /** The pairing reads' line to the host: one call at a time (design 5.3 "읽기"). */
  private readonly pairFetch: FetchBatch;
  private readonly waitMs: number;
  private readonly pairLimits: { deleted: number; added: number };
  /**
   * Encrypted path -> plaintext path (undefined: does not decrypt or is forbidden) for the last listed state. Name
   * decryption costs two HKDFs per segment, so a state of 10,000 entries would otherwise block for seconds each time.
   */
  private plainNames = new Map<string, string | undefined>();
  private quickDiffServed = 0;
  private pairNotices = 0;

  /** Decrypted texts by (object id, plaintext path): the AAD binds a blob to one path (L7). */
  private readonly cache = new Map<string, CachedText>();
  private cacheBytes = 0;
  private readonly inflight = new Map<string, Promise<ObjectView>>();
  /** (object id, plaintext path) of views that wait for a key; `keysChanged` tells the editor to ask again. */
  private readonly waiting = new Set<string>();
  private readonly destroyed = new Set<number>();
  /** Bumped by `clear`, so reads still in flight neither cache nor answer for the old session. */
  private generation = 0;
  private resolving = false;

  constructor(
    private readonly engine: GitModelEngine,
    private readonly host: GitHost,
    private readonly onChange: () => void,
    private readonly features: FeatureCache,
    options: { waitMs?: number; pairLimits?: { deleted: number; added: number } } = {},
  ) {
    this.pairFetch = serialFetcher(host);
    this.waitMs = options.waitMs ?? CHANGE_PAIR_WAIT_MS;
    this.pairLimits = options.pairLimits ?? { deleted: MAX_PAIR_DELETED, added: MAX_PAIR_ADDED };
  }

  /**
   * `WS.gitState`. False for a malformed state or a `seq` not above the last one. A state with rename candidates
   * shows once its pairs are known, or after `waitMs` with the pairs known so far; until then the last list stays.
   */
  apply(raw: unknown): boolean {
    const state = parseGitState(raw);
    if (state === undefined || (this.seq !== undefined && state.seq <= this.seq)) return false;
    this.seq = state.seq;
    this.repairOnKeys = undefined;
    if (!state.available) {
      const view: StateView = {
        seq: state.seq,
        available: false,
        reason: state.reason,
        operation: 'none',
        conflictStyle: 'merge',
        truncated: false,
        unreadable: 0,
        stagedHidden: 0,
        stagedRows: [],
      };
      this.show(view, [], NO_SKIPS);
      return true;
    }
    const { items, unreadable, stagedHidden, stateOrder, unseen, stagedUnseen } = this.decryptEntries(state.entries);
    const view: StateView = {
      seq: state.seq,
      available: true,
      reason: undefined,
      operation: state.operation,
      conflictStyle: state.conflictStyle,
      truncated: state.truncated,
      unreadable,
      stagedHidden,
      stagedRows: Object.freeze(stagedRowsOf(state.entries)),
    };
    // A truncated state has no pairs: its candidates are not all known. The staged group reads first (design 5.6).
    const groups = state.truncated
      ? []
      : [stagedCandidates(stateOrder, stagedUnseen), changeCandidates(stateOrder, unseen)].filter((c): c is ChangeCandidates => c !== undefined);
    if (groups.length === 0) this.show(view, items, NO_SKIPS);
    else this.startPairing(view, items, groups);
    return true;
  }

  /** Resolves once the latest state's pairing, and any pairing it started again, has finished (tests). */
  async settled(): Promise<void> {
    for (;;) {
      const running = this.running;
      if (running === undefined) return;
      await running;
      if (this.running === running) return;
    }
  }

  items(): readonly GitItem[] {
    return this.list;
  }

  /** The path's item in the first of `groups` that has one; without groups, in `OPEN_ORDER`. */
  itemFor(plainRel: string, groups: readonly ItemGroup[] = OPEN_ORDER): GitItem | undefined {
    for (const group of groups) {
      const item = this.byPlain.get(groupKey(group, plainRel));
      if (item !== undefined) return item;
    }
    return undefined;
  }

  /**
   * Staged entries of the shown state whose names did not decrypt or repeated a listed path: they would be committed
   * without being shown, so the container window does not commit (design 5.8, Task 6).
   */
  stagedHidden(): number {
    return this.stagedHiddenCount;
  }

  /**
   * The shown state's values a commit is checked against (design 5.8), never those of a newer state still pairing:
   * its staged rows (every staged entry, shown or not) and how many of them are not shown.
   */
  commitView(): CommitView {
    let conflicts = 0;
    for (const item of this.list) if (item.group === 'conflicts') conflicts++;
    return {
      available: this.available,
      seq: this.shownSeq ?? 0,
      operation: this.operation,
      truncated: this.truncated,
      conflicts,
      stagedRows: this.stagedRows,
      stagedHidden: this.stagedHiddenCount,
    };
  }

  status(): {
    available: boolean;
    reason?: GitUnavailableReason;
    operation: GitOperation;
    conflictStyle: ConflictStyle;
    truncated: boolean;
    unreadable: number;
    seq: number;
    /** The changes group's pair skip reason. */
    pairSkipped?: 'cap' | 'unreadable';
    /** The staged group's pair skip reason. */
    stagedPairSkipped?: 'cap' | 'unreadable';
  } {
    const base = {
      available: this.available,
      operation: this.operation,
      conflictStyle: this.conflictStyle,
      truncated: this.truncated,
      unreadable: this.unreadable,
      seq: this.shownSeq ?? 0,
    };
    return {
      ...base,
      ...(this.reason === undefined ? {} : { reason: this.reason }),
      ...(this.pairSkips.changes === undefined ? {} : { pairSkipped: this.pairSkips.changes }),
      ...(this.pairSkips.staged === undefined ? {} : { stagedPairSkipped: this.pairSkips.staged }),
    };
  }

  /** The decrypted object `oid` as it stands at `plainRel`, which must be an item that names it. */
  object(oid: string, plainRel: string): Promise<ObjectView> {
    if (!this.names(oid, plainRel)) return Promise.resolve({ kind: 'gone' });
    const key = cacheKey(oid, plainRel);
    const hit = this.cache.get(key);
    if (hit !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return Promise.resolve({ kind: 'text', text: hit.text });
    }
    const pending = this.inflight.get(key);
    if (pending !== undefined) return pending;
    const load = this.load(oid, plainRel, key);
    this.inflight.set(key, load);
    const forget = () => {
      if (this.inflight.get(key) === load) this.inflight.delete(key);
    };
    load.then(forget, forget);
    return load;
  }

  /** After `WS.addKeys` (and once at start): records destroyed versions and lets waiting views ask again. */
  keysChanged(destroyed: readonly number[]): void {
    this.keyGeneration++;
    let changed = false;
    for (const version of destroyed) {
      if (!this.destroyed.has(version)) {
        this.destroyed.add(version);
        changed = true;
      }
    }
    if (this.waiting.size > 0) {
      this.waiting.clear();
      changed = true;
    }
    if (changed) this.notify();
    // Pairing reads do not go through `object()`, so they are not in `waiting`: they ask again here.
    const again = this.repairOnKeys;
    if (again !== undefined && again.view.seq === this.seq) {
      this.repairOnKeys = undefined;
      this.startPairing(again.view, again.items, again.groups);
    }
  }

  /**
   * Merges the conflict's stages with markers and has the engine write the result, but only while the repo file is
   * still the worktree-side stage's ciphertext and the workspace file is what the engine last synced.
   *
   * `canWrite` is asked once, after every host read and decryption and right before the write with no await between:
   * false means the editor now holds unsaved text for the file (`unsaved`, nothing written); a throw reads as `failed`.
   */
  async mergeWithMarkers(plainRel: string, canWrite?: () => boolean): Promise<MergeAction> {
    const item = this.itemFor(plainRel, ['conflicts']);
    if (item === undefined || item.actions !== 'merge' || item.ours === undefined || item.theirs === undefined) {
      return 'not-applicable';
    }
    const generation = this.generation;
    const worktreeId = item.worktreeSide === 'theirs' ? item.theirs : item.ours;
    const style: MergeStyle = this.conflictStyle === 'diff3' || this.conflictStyle === 'zdiff3' ? 'diff3' : 'merge';
    try {
      const order = [item.base, item.ours, item.theirs];
      const ids = [...new Set(order.filter((id): id is string => id !== undefined))];
      const fetched = await fetchObjects(this.host, ids);
      if (fetched === undefined || generation !== this.generation) return 'failed';
      const plain: Array<Buffer | undefined> = [];
      for (const id of order) {
        if (id === undefined) {
          plain.push(undefined);
          continue;
        }
        const side = this.decryptSide(fetched.get(id), plainRel);
        if (!Buffer.isBuffer(side)) return side;
        plain.push(side);
      }
      const [base, ours, theirs] = plain;
      const merged = merge3(base === undefined ? { ours: ours!, theirs: theirs!, style } : { base, ours: ours!, theirs: theirs!, style });
      if (merged.kind !== 'merged') return merged.kind;
      const worktree = fetched.get(worktreeId);
      if (worktree?.kind !== 'data' || generation !== this.generation) return 'failed';
      if (canWrite !== undefined && !canWrite()) return 'unsaved';
      const outcome = await this.engine.writeMergeResult({
        plainRel,
        repoRel: item.repoRel,
        baseCipher: worktree.data,
        text: merged.text,
      });
      return outcome === 'written' || outcome === 'stale' || outcome === 'edited' ? outcome : 'failed';
    } catch {
      return 'failed';
    }
  }

  /** True when the workspace file has a `<<<<<<<` line and a later `>>>>>>>` line. */
  async hasMarkers(plainRel: string): Promise<boolean> {
    try {
      const data = await this.host.readWorkspaceFile(plainRel);
      if (!Buffer.isBuffer(data)) return false;
      const open = findMarker(data, OPEN_MARKER, 0);
      return open >= 0 && findMarker(data, CLOSE_MARKER, open + OPEN_MARKER.length) >= 0;
    } catch {
      return false;
    }
  }

  /** Brings each conflict's workspace file into the repo, then marks the settled ones resolved by encrypted path. */
  resolve(plainRels: readonly string[]): Promise<ResolveOutcome> {
    return this.exclusive(async (live) => {
      const counts: Counts = { resolved: 0, failed: 0, refused: 0, unsettled: 0 };
      const ready: string[] = [];
      for (const plainRel of new Set(plainRels)) {
        const item = this.itemFor(plainRel, ['conflicts']);
        if (item?.group !== 'conflicts') {
          counts.refused++;
          continue;
        }
        // A stop meanwhile: neither settle more paths nor mark what was settled for the ended session.
        if (!live()) return { error: 'failed' };
        const outcome = await this.settle({ plainRel, repoRel: item.repoRel });
        if (outcome === 'file' || outcome === 'absent') ready.push(item.repoRel);
        // Not brought into the repo, whether refused or failed: not marked, and the container window says so.
        // `failed` stays the host's count, which the UI extension reports for every call it gets.
        else counts.unsettled++;
      }
      return this.markBatches(ready, counts, live);
    });
  }

  /** Deletes the workspace file inside the engine's job; once neither side has the file, marks the path resolved. */
  deleteAndResolve(plainRel: string): Promise<ResolveOutcome> {
    return this.exclusive(async (live) => {
      const counts: Counts = { resolved: 0, failed: 0, refused: 0, unsettled: 0 };
      const item = this.itemFor(plainRel, ['conflicts']);
      if (item?.group !== 'conflicts') {
        counts.refused++;
        return counts;
      }
      const outcome = await this.settle({ plainRel, repoRel: item.repoRel, deleteWorkspace: true });
      if (outcome === 'absent') return this.markBatches([item.repoRel], counts, live);
      // 'file' after a delete: git wrote the file back meanwhile; staging it would keep what the user deleted. A
      // failed settle is not marked either; like `resolve`, only the host's count is `failed`.
      counts.unsettled++;
      return counts;
    });
  }

  /** Counts only. */
  summary(): GitSummary {
    let conflicts = 0;
    let staged = 0;
    let changes = 0;
    let untracked = 0;
    let renamed = 0;
    for (const item of this.list) {
      if (item.group === 'conflicts') conflicts++;
      else if (item.group === 'staged') staged++;
      else if (item.group === 'changes') changes++;
      else untracked++;
      if (item.change === 'renamed') renamed++;
    }
    // The shown list's state, not one still being paired.
    return {
      seq: this.shownSeq ?? 0,
      available: this.available,
      conflicts,
      changes,
      untracked,
      renamed,
      unreadable: this.unreadable,
      quickDiffServed: this.quickDiffServed,
      pairNotices: this.pairNotices,
      staged,
    };
  }

  noteQuickDiff(): void {
    this.quickDiffServed++;
  }

  /** The source control view showed a rename-pair notice (a count for `WS.gitSummary`). */
  notePairNotice(): void {
    this.pairNotices++;
  }

  /** At `WS.stop`: drops the state, every decrypted text and every count, then tells the editor. */
  clear(): void {
    this.generation++;
    this.seq = undefined;
    this.shownSeq = undefined;
    this.pairSkips = NO_SKIPS;
    this.repairOnKeys = undefined;
    // `running` stays: `settled` still waits for a pairing that was in flight, whose result `generation` now drops.
    this.setState(false, undefined, 'none', 'merge', false, 0, 0, [], []);
    this.plainNames = new Map();
    this.cache.clear();
    this.cacheBytes = 0;
    this.inflight.clear();
    this.waiting.clear();
    this.destroyed.clear();
    this.quickDiffServed = 0;
    this.pairNotices = 0;
    this.notify();
  }

  // ---- internals ---------------------------------------------------------------------------

  private setState(
    available: boolean,
    reason: GitUnavailableReason | undefined,
    operation: GitOperation,
    conflictStyle: ConflictStyle,
    truncated: boolean,
    unreadable: number,
    stagedHidden: number,
    stagedRows: readonly StagedRow[],
    items: GitItem[],
  ): void {
    this.available = available;
    this.reason = reason;
    this.operation = operation;
    this.conflictStyle = conflictStyle;
    this.truncated = truncated;
    this.unreadable = unreadable;
    this.stagedHiddenCount = stagedHidden;
    this.stagedRows = stagedRows;
    this.list = Object.freeze(items);
    this.byPlain.clear();
    this.byOldPlain.clear();
    for (const item of items) {
      this.byPlain.set(groupKey(item.group, item.plainRel), item);
      if (item.renamedFrom !== undefined) this.byOldPlain.set(groupKey(item.group, item.renamedFrom.plainRel), item);
    }
  }

  private show(view: StateView, items: GitItem[], pairSkips: PairSkips): void {
    this.shownSeq = view.seq;
    this.setState(view.available, view.reason, view.operation, view.conflictStyle, view.truncated, view.unreadable, view.stagedHidden, view.stagedRows, items);
    this.pairSkips = pairSkips;
    this.prune();
    this.notify();
  }

  /**
   * Pairs a state's candidates, each group within itself, and shows the state with them; a result for a state that is
   * no longer the last one, or for a cleared session, is dropped. A result in which a group waited for a key pairs
   * again: at once if keys changed since the pairing began, else at the next `keysChanged`.
   */
  private startPairing(view: StateView, items: GitItem[], groups: readonly ChangeCandidates[]): void {
    const generation = this.generation;
    const keys = this.keyGeneration;
    const live = () => generation === this.generation && this.seq === view.seq;
    const run = startGroupPairing(
      groups,
      {
        engine: this.engine,
        fetch: this.pairFetch,
        files: { stat: (rel) => this.host.statWorkspaceFile(rel), read: (rel) => this.host.readWorkspaceFile(rel) },
        cache: this.features,
        isDestroyed: (version) => this.destroyed.has(version),
      },
      () => !live(),
      this.pairLimits,
    );
    const task = async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<'waited'>((resolve) => (timer = setTimeout(() => resolve('waited'), this.waitMs)));
      const first: GroupPairResults | undefined | 'waited' = await Promise.race([run.done, waited]);
      clearTimeout(timer);
      if (!live()) return;
      if (first === 'waited') {
        // Only one-to-one identical pairs, from what was read so far. A cancelled run (the engine stopped) shows nothing:
        // the last list stays until the session's end clears it.
        const partial = await run.partial();
        if (!live() || partial === undefined) return;
        this.show(view, paired(items, partial), NO_SKIPS);
      }
      const result = await run.done;
      if (!live() || result === undefined) return;
      this.show(view, paired(items, result), skipsOf(result));
      if (result.staged?.waitingKeys === true || result.changes?.waitingKeys === true) {
        if (this.keyGeneration !== keys) this.startPairing(view, items, groups);
        else this.repairOnKeys = { view, items, groups };
      }
    };
    // `settled` waits for the reads too, not only for what is shown: a read that ends after `clear` must still be done.
    this.running = Promise.all([task(), run.done]).then(
      () => {},
      () => {},
    );
  }

  /**
   * Plaintext items, in list order, and the same items in state order. A name that does not decrypt, is forbidden or
   * repeats a listed path is only counted; `unseen` and `stagedUnseen` count those that would have been "changes" and
   * "staged" rename candidates, and `stagedHidden` those with a staged side.
   */
  private decryptEntries(entries: readonly GitEntry[]): {
    items: GitItem[];
    unreadable: number;
    stagedHidden: number;
    stateOrder: GitItem[];
    unseen: number;
    stagedUnseen: number;
  } {
    const rank = (entry: GitEntry) => (entry.kind === 'unmerged' ? 0 : entry.kind === 'changed' ? 1 : 2);
    const ordered = entries.map((entry, i) => ({ entry, i })).sort((a, b) => rank(a.entry) - rank(b.entry) || a.i - b.i);
    const seen = new Set<string>();
    const items: GitItem[] = [];
    const names = new Map<string, string | undefined>();
    let unreadable = 0;
    let stagedHidden = 0;
    let unseen = 0;
    let stagedUnseen = 0;
    for (const { entry } of ordered) {
      const plainRel = this.plainName(entry.path, names);
      if (plainRel === undefined || seen.has(plainRel)) {
        unreadable++;
        if (entry.kind === 'changed' && entry.staged !== undefined) stagedHidden++;
        if (entry.kind === 'untracked' || (entry.kind === 'changed' && (entry.unstaged === 'deleted' || entry.unstaged === 'added'))) unseen++;
        if (entry.kind === 'changed' && (entry.staged === 'deleted' || entry.staged === 'added')) stagedUnseen++;
        continue;
      }
      seen.add(plainRel);
      for (const item of toItems(entry, plainRel)) items.push(Object.freeze(item));
    }
    const stateOrder = [...items];
    items.sort(compareItems);
    this.plainNames = names;
    return { items, unreadable, stagedHidden, stateOrder, unseen, stagedUnseen };
  }

  /** The plaintext name of `repoRel`, from this state, the last one or the engine; noted in `names` unless the engine threw. */
  private plainName(repoRel: string, names: Map<string, string | undefined>): string | undefined {
    if (names.has(repoRel)) return names.get(repoRel);
    if (this.plainNames.has(repoRel)) {
      const known = this.plainNames.get(repoRel);
      names.set(repoRel, known);
      return known;
    }
    let plainRel: unknown;
    try {
      plainRel = this.engine.decryptRepoPath(repoRel);
    } catch {
      // Tried again with the next state.
      return undefined;
    }
    const name = typeof plainRel === 'string' && plainRel !== '' ? plainRel : undefined;
    names.set(repoRel, name);
    return name;
  }

  /**
   * Whether the shown list names `oid` at `plainRel`: one of the objects of the path's items in any group (HEAD, index,
   * stages), or a renamed item's base blob at its old path. A renamed item's new path does not name that blob, so it
   * never decrypts there (M10 design 5.3, M11 design 5.5).
   */
  names(oid: string, plainRel: string): boolean {
    if (!isObjectId(oid)) return false;
    for (const group of GROUPS) {
      const item = this.byPlain.get(groupKey(group, plainRel));
      if (item !== undefined && objectsOf(item).includes(oid)) return true;
      if (this.byOldPlain.get(groupKey(group, plainRel))?.renamedFrom?.base === oid) return true;
    }
    return false;
  }

  /** Drops cached texts and waiting views the current state no longer names. */
  private prune(): void {
    const named = new Set<string>();
    for (const item of this.list) {
      for (const id of objectsOf(item)) named.add(cacheKey(id, item.plainRel));
      if (item.renamedFrom !== undefined) named.add(cacheKey(item.renamedFrom.base, item.renamedFrom.plainRel));
    }
    for (const [key, entry] of this.cache) {
      if (!named.has(key)) {
        this.cache.delete(key);
        this.cacheBytes -= entry.bytes;
      }
    }
    for (const key of this.waiting) if (!named.has(key)) this.waiting.delete(key);
  }

  private async load(oid: string, plainRel: string, key: string): Promise<ObjectView> {
    try {
      return await this.loadOnce(oid, plainRel, key);
    } catch {
      return { kind: 'failed' };
    }
  }

  private async loadOnce(oid: string, plainRel: string, key: string): Promise<ObjectView> {
    const generation = this.generation;
    const fetched = await fetchObjects(this.host, [oid]);
    if (generation !== this.generation) return { kind: 'failed' };
    if (!this.names(oid, plainRel)) return { kind: 'gone' };
    const object = fetched?.get(oid);
    if (object === undefined || object.kind === 'failed') return { kind: 'failed' };
    // unknown: the state moved on, so the list is re-read. missing: the host repository lacks an allowed blob (partial
    // clone, pruned object); the list still names it, so reopening cannot help.
    if (object.kind === 'unknown') return { kind: 'gone' };
    if (object.kind === 'missing') return { kind: 'unreadable', reason: 'missing' };
    if (object.kind === 'too-large') return { kind: 'not-compared', reason: 'too-large' };
    const read = this.decrypt(object.data, plainRel);
    if (read === undefined) return { kind: 'failed' };
    // A destroyed version's key never comes: it does not wait, whether or not the engine has been told yet.
    if (read.kind === 'missing-key' && !this.destroyed.has(read.version)) {
      this.waiting.add(key);
      return { kind: 'waiting-keys', version: read.version };
    }
    this.waiting.delete(key);
    switch (read.kind) {
      case 'missing-key':
      case 'unavailable':
        return { kind: 'unreadable', reason: this.destroyed.has(read.version) ? 'destroyed' : 'no-key' };
      case 'rejected':
        return { kind: 'unreadable', reason: REJECTED[read.code] ?? 'path-or-damaged' };
      case 'ok':
        break;
      default:
        return { kind: 'failed' };
    }
    const plaintext = read.plaintext;
    if (plaintext.length > MAX_COMPARE_BYTES) return { kind: 'not-compared', reason: 'too-large' };
    if (!isMergeableText(plaintext)) return { kind: 'not-compared', reason: 'binary' };
    const text = plaintext.toString('utf8');
    this.remember(key, { text, bytes: plaintext.length });
    return { kind: 'text', text };
  }

  private remember(key: string, entry: CachedText): void {
    const old = this.cache.get(key);
    if (old !== undefined) {
      this.cache.delete(key);
      this.cacheBytes -= old.bytes;
    }
    this.cache.set(key, entry);
    this.cacheBytes += entry.bytes;
    for (const [oldest, value] of this.cache) {
      if (this.cache.size <= CACHE_MAX_ENTRIES && this.cacheBytes <= CACHE_MAX_BYTES) break;
      this.cache.delete(oldest);
      this.cacheBytes -= value.bytes;
    }
  }

  /** `readGitObject`, with a throw read as undefined. */
  private decrypt(data: Buffer, plainRel: string): GitObjectRead | undefined {
    try {
      return this.engine.readGitObject(data, plainRel);
    } catch {
      return undefined;
    }
  }

  /** One merge side's plaintext, or the action that stops the merge. */
  private decryptSide(fetched: Fetched | undefined, plainRel: string): Buffer | MergeAction {
    switch (fetched?.kind) {
      case 'data':
        break;
      case 'unknown':
        // The host's last state no longer has this object: the list is about to be read again.
        return 'stale';
      case 'missing':
        return 'unreadable';
      case 'too-large':
        return 'too-large';
      default:
        return 'failed';
    }
    const read = this.decrypt(fetched.data, plainRel);
    switch (read?.kind) {
      case 'ok':
        return read.plaintext;
      case 'missing-key':
        return this.destroyed.has(read.version) ? 'unreadable' : 'waiting-keys';
      case 'unavailable':
      case 'rejected':
        return 'unreadable';
      default:
        return 'failed';
    }
  }

  private async settle(p: { plainRel: string; repoRel: string; deleteWorkspace?: true }): Promise<SettleOutcome | 'failed'> {
    try {
      const outcome = await this.engine.settlePath(p);
      return outcome === 'file' || outcome === 'absent' || outcome === 'unsettled' ? outcome : 'failed';
    } catch {
      return 'failed';
    }
  }

  /**
   * `markResolved` in batches the host accepts. A refused first batch is the outcome; a later one counts as failed.
   * Once the session's model is cleared, no further batch is sent.
   */
  private async markBatches(repoRels: readonly string[], counts: Counts, live: () => boolean): Promise<ResolveOutcome> {
    for (let start = 0; start < repoRels.length; start += MAX_MARK_RESOLVED) {
      if (!live()) return { error: 'failed' };
      const batch = repoRels.slice(start, start + MAX_MARK_RESOLVED);
      let result: unknown;
      try {
        result = await this.host.markResolved(batch);
      } catch {
        result = undefined;
      }
      const answer = readMarkResult(result);
      if ('resolved' in answer) {
        counts.resolved += answer.resolved;
        counts.failed += answer.failed;
        counts.refused += answer.refused;
        continue;
      }
      // The host's git is still at it: nothing failed, and until it ends the host takes no further batch.
      if (start === 0 || answer.error === 'still-running') return answer;
      counts.failed += repoRels.length - start;
      break;
    }
    return counts;
  }

  /** One resolve at a time. `live()` turns false once `clear` has ended the session's model. */
  private async exclusive(run: (live: () => boolean) => Promise<ResolveOutcome>): Promise<ResolveOutcome> {
    if (this.resolving) return { error: 'busy' };
    this.resolving = true;
    const generation = this.generation;
    try {
      return await run(() => generation === this.generation);
    } catch {
      return { error: 'failed' };
    } finally {
      this.resolving = false;
    }
  }

  private notify(): void {
    try {
      this.onChange();
    } catch {
      // A listener must not break the state update.
    }
  }
}

const GROUPS: readonly ItemGroup[] = ['conflicts', 'staged', 'changes', 'untracked'];

const groupKey = (group: ItemGroup, plainRel: string) => `${group}\u0000${plainRel}`;

/** The object ids an item names at its own path. */
function objectsOf(item: GitItem): string[] {
  return [item.head, item.index, item.base, item.ours, item.theirs].filter((id): id is string => id !== undefined);
}

/** A state entry's rows: a changed entry has one in "staged changes" and/or one in "changes" (design 5.5). */
function toItems(entry: GitEntry, plainRel: string): GitItem[] {
  switch (entry.kind) {
    case 'changed': {
      const sides: Partial<GitItem> = {};
      if (entry.head !== undefined) Object.assign(sides, { head: entry.head, headMode: entry.headMode });
      if (entry.index !== undefined) Object.assign(sides, { index: entry.index, indexMode: entry.indexMode });
      const items: GitItem[] = [];
      if (entry.staged !== undefined) items.push({ group: 'staged', plainRel, repoRel: entry.path, change: entry.staged, ...sides });
      if (entry.unstaged !== undefined) items.push({ group: 'changes', plainRel, repoRel: entry.path, change: entry.unstaged, ...sides });
      return items;
    }
    case 'untracked':
      return [{ group: 'untracked', plainRel, repoRel: entry.path }];
    case 'unmerged': {
      const item: GitItem = { group: 'conflicts', plainRel, repoRel: entry.path, code: entry.code };
      if (entry.base !== undefined) item.base = entry.base;
      if (entry.ours !== undefined) item.ours = entry.ours;
      if (entry.theirs !== undefined) item.theirs = entry.theirs;
      const side = WORKTREE_SIDE[entry.code];
      if (side !== undefined) item.worktreeSide = side;
      item.actions = ACTIONS[entry.code];
      return [item];
    }
  }
}

/** The host's `MarkResolvedResult` as counts or one of the model's errors. */
function readMarkResult(result: unknown): Counts | { error: ResolveError } {
  if (!isRecord(result)) return { error: 'failed' };
  const ok = own(result, 'ok');
  if (ok === true) {
    const resolved = own(result, 'resolved');
    const failed = own(result, 'failed');
    const refused = own(result, 'refused');
    if (isCount(resolved) && isCount(failed) && isCount(refused)) return { resolved, failed, refused, unsettled: 0 };
    return { error: 'failed' };
  }
  const reason = own(result, 'reason');
  return { error: reason === 'no-session' || reason === 'busy' || reason === 'still-running' ? reason : 'failed' };
}

/** `WS.gitSummary` without a session. */
export function emptyGitSummary(): GitSummary {
  return { seq: 0, available: false, conflicts: 0, changes: 0, untracked: 0, renamed: 0, unreadable: 0, quickDiffServed: 0, pairNotices: 0, staged: 0 };
}
