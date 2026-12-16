/*
 * The container side of M9 history (design 5.4, 5.5, 5.7, 5.9): the host's history results with plaintext names, and
 * read-only views of the blobs they name. No editor API here; history-view.ts (Task 9) wires it up.
 *
 * - A blob is decrypted only at a plaintext path a history result paired it with (the history table): the AAD binds
 *   the blob to one path, and the container never tries another (design 3.3). Commit ids stay with the files
 *   (`oldCommit`, `newCommit`), not in the table: the same (blob, path) in two commits is one pair.
 * - Paths sent to the host are encrypted here (`encryptRepoPath`); a path that does not encrypt is `bad-path`.
 * - Its own text cache, apart from M4's state cache, which drops what the state no longer names. Open pairs stay.
 * - Host blob reads go through one line: at most `MAX_READ_OBJECTS` ids per `readObjects`, one call at a time, since
 *   the host lets only a few calls wait (M4 `MAX_QUEUED_READS`) and the editor asks for many documents at once.
 * - Errors from the engine or the host can carry plaintext paths in their messages, so every throw becomes a result
 *   code here and nothing is logged.
 */
import {
  HISTORY_PAGE,
  MAX_READ_OBJECTS,
  type ChangeEntry,
  type ChangeStatus,
  type ChangesArgs,
  type CommitInfo,
  type CompareArgs,
  type CompareMode,
  type GitRef,
  type HistoryFailure,
  type HistoryUnavailableReason,
  type LogArgs,
  isObjectId,
  parseChangesResult,
  parseCompareResult,
  parseLogResult,
  parseRefsResult,
} from '@sbuild/ext-protocol';
import { HEADER_LENGTH, TAG_LENGTH } from '@sbuild/crypto';
import { type GitObjectRead, isMergeableText } from '@sbuild/sync';
import { CACHE_MAX_BYTES, CACHE_MAX_ENTRIES, type Fetched, MAX_COMPARE_BYTES, type ObjectView, REJECTED, fetchObjects } from './git-model.js';
import type { EngineLike } from './session.js';

/** (blob, plaintext path) pairs from history results; past this the oldest go. */
export const HISTORY_TABLE_MAX = 65_536;
/** Decrypted names (encrypted path -> plaintext path); past this the oldest go. */
export const HISTORY_NAMES_MAX = 65_536;

/** What the model asks of the UI extension: the four history commands and M4's `readObjects`. */
export interface HistoryHost {
  refs(): Promise<unknown>;
  log(args: LogArgs): Promise<unknown>;
  changes(args: ChangesArgs): Promise<unknown>;
  compare(args: CompareArgs): Promise<unknown>;
  readObjects(ids: string[]): Promise<unknown>;
}

export type HistoryError =
  | { error: 'no-session' | 'unknown-commit' | 'busy' | 'failed' | 'bad-path' }
  | { error: 'unavailable'; why: HistoryUnavailableReason };

/**
 * A changed file. `oldCommit`/`newCommit`: the commit each side's document belongs to (the compared parent and the
 * commit; A and B for tips; the merge base and B since the base), present with its blob id.
 */
export interface HistoryFile {
  plainRel: string;
  status: ChangeStatus;
  oldId?: string;
  newId?: string;
  oldCommit?: string;
  newCommit?: string;
}

export interface HistoryChanges {
  commit: string;
  parent?: string;
  shallow: boolean;
  files: HistoryFile[];
  /** Entries whose name does not decrypt, is forbidden (`.git`, engine temp files) or repeats a listed path. */
  unreadable: number;
  skipped: number;
  truncated: boolean;
}

/** A version for blame: the plaintext bytes, or why there are none. */
export type VersionRead = { kind: 'text'; plaintext: Buffer } | Exclude<ObjectView, { kind: 'text' }>;

export type HistoryModelEngine = Pick<EngineLike, 'readGitObject' | 'decryptRepoPath' | 'encryptRepoPath'>;

const NO_SESSION = { error: 'no-session' } as const;
const FAILED = { error: 'failed' } as const;
const BAD_PATH = { error: 'bad-path' } as const;

const pairKey = (oid: string, plainRel: string) => `${oid}\u0000${plainRel}`;

/** The engine never syncs these (sync's `neverSynced`); a history entry with such a name is only counted. */
function isForbiddenName(plainRel: string): boolean {
  const segments = plainRel.split('/');
  return segments.includes('.git') || segments[segments.length - 1].startsWith('.sbtmp-');
}

/** The host's bad-args means the container's own checked argument was refused: a version skew or a bug. */
function toError(failure: HistoryFailure): HistoryError {
  if (failure.reason === 'unavailable') return { error: 'unavailable', why: failure.why };
  return failure.reason === 'bad-args' ? FAILED : { error: failure.reason };
}

/** Least recently used first out; a key `keep` names is passed over. */
class Lru<V> {
  readonly #map = new Map<string, V>();
  constructor(
    readonly max: number,
    private readonly keep: (key: string) => boolean = () => false,
  ) {}
  has(key: string): boolean {
    return this.#map.has(key);
  }
  /** Whether `key` is there; a use, so it becomes the newest. */
  touch(key: string): boolean {
    if (!this.#map.has(key)) return false;
    const value = this.#map.get(key) as V;
    this.#map.delete(key);
    this.#map.set(key, value);
    return true;
  }
  get(key: string): V | undefined {
    return this.#map.get(key);
  }
  set(key: string, value: V): void {
    this.#map.delete(key);
    this.#map.set(key, value);
    if (this.#map.size <= this.max) return;
    for (const oldest of this.#map.keys()) {
      if (this.keep(oldest)) continue;
      this.#map.delete(oldest);
      return;
    }
  }
  clear(): void {
    this.#map.clear();
  }
  get size(): number {
    return this.#map.size;
  }
}

interface CachedText {
  text: string;
  bytes: number;
}

export class HistoryModel {
  /** Bumped by `clear`: answers and reads still in flight neither cache, register nor answer for the old session. */
  #generation = 0;
  /** Open documents stay: their pair must still read after many newer results. */
  readonly #pairs = new Lru<true>(HISTORY_TABLE_MAX, (key) => this.#open.has(key));
  readonly #names = new Lru<string | undefined>(HISTORY_NAMES_MAX);
  readonly #cache = new Map<string, CachedText>();
  #cacheBytes = 0;
  #open = new Set<string>();
  readonly #inflight = new Map<string, Promise<ObjectView>>();
  /** Pairs whose view waits for a key; `keysChanged` tells the editor to ask again. */
  readonly #waiting = new Set<string>();
  readonly #destroyed = new Set<number>();
  #keysGeneration = 0;
  #keyWaiters: Array<() => void> = [];
  /** Blob reads waiting for the host, in order; `#pump` sends them in batches. */
  #queue: Array<{ id: string; resolve: (fetched: Fetched) => void }> = [];
  #pumping = false;

  constructor(
    private readonly engine: HistoryModelEngine,
    private readonly host: HistoryHost,
    private readonly onChange: () => void,
  ) {}

  async refs(): Promise<{ head?: { commit: string; ref?: string }; refs: GitRef[]; truncated: boolean } | HistoryError> {
    const generation = this.#generation;
    const result = parseRefsResult(await this.#call(() => this.host.refs()));
    if (generation !== this.#generation) return NO_SESSION;
    if (result === undefined) return FAILED;
    if (!result.ok) return toError(result);
    const base = { refs: result.refs, truncated: result.truncated };
    return result.head === undefined ? base : { head: result.head, ...base };
  }

  /** One page (`HISTORY_PAGE`) of commits from `start`; with `plainRel`, that file's history. */
  async log(p: { start: string; plainRel?: string; skip: number; firstParent?: boolean }): Promise<{ commits: CommitInfo[]; more: boolean } | HistoryError> {
    const path = this.#encrypt(p.plainRel);
    if (path === false) return BAD_PATH;
    const args: LogArgs = { start: p.start, skip: p.skip, count: HISTORY_PAGE, firstParent: p.firstParent ?? false };
    if (path !== undefined) args.path = path;
    const generation = this.#generation;
    const result = parseLogResult(await this.#call(() => this.host.log(args)));
    if (generation !== this.#generation) return NO_SESSION;
    if (result === undefined) return FAILED;
    if (!result.ok) return toError(result);
    return { commits: result.commits, more: result.more };
  }

  /** Each commit's changed files against its first parent; with `plainRel`, that file's change only. */
  async changes(commits: readonly string[], plainRel?: string): Promise<HistoryChanges[] | HistoryError> {
    const path = this.#encrypt(plainRel);
    if (path === false) return BAD_PATH;
    // The host answers each distinct commit once, in order.
    const asked = [...new Set(commits)];
    const args: ChangesArgs = { commits: asked };
    if (path !== undefined) args.path = path;
    const generation = this.#generation;
    const result = parseChangesResult(await this.#call(() => this.host.changes(args)));
    if (generation !== this.#generation) return NO_SESSION;
    if (result === undefined) return FAILED;
    if (!result.ok) return toError(result);
    if (result.changes.length !== asked.length || result.changes.some((change, k) => change.commit !== asked[k])) return FAILED;
    return result.changes.map((change) => {
      const { files, unreadable } = this.#files(change.entries, change.parent, change.commit);
      const base = { commit: change.commit, shallow: change.shallow, files, unreadable, skipped: change.skipped, truncated: change.truncated };
      return change.parent === undefined ? base : { ...base, parent: change.parent };
    });
  }

  /** `tips`: `a` against `b`. `since-base`: the merge base against `b`; `bases: 'none'` has no files. */
  async compare(
    a: string,
    b: string,
    mode: CompareMode,
  ): Promise<
    { base?: string; bases?: 'none' | 'one' | 'many'; files: HistoryFile[]; unreadable: number; skipped: number; truncated: boolean } | HistoryError
  > {
    const generation = this.#generation;
    const result = parseCompareResult(await this.#call(() => this.host.compare({ a, b, mode })));
    if (generation !== this.#generation) return NO_SESSION;
    if (result === undefined) return FAILED;
    if (!result.ok) return toError(result);
    // The protocol checks base against bases; the answer must also be of the mode asked (tips: neither, since-base: bases).
    if ((mode === 'tips') !== (result.bases === undefined)) return FAILED;
    const oldCommit = mode === 'tips' ? a : result.base;
    const { files, unreadable } = this.#files(result.entries, oldCommit, b);
    return {
      ...(result.base === undefined ? {} : { base: result.base }),
      ...(result.bases === undefined ? {} : { bases: result.bases }),
      files,
      unreadable,
      skipped: result.skipped,
      truncated: result.truncated,
    };
  }

  /** The decrypted blob `oid` at `plainRel`, which a history result must have paired with it. */
  object(oid: string, plainRel: string): Promise<ObjectView> {
    const key = pairKey(oid, plainRel);
    // A read is a use of its pair. Once the read started, a pair pushed out meanwhile still answers: a result named it.
    if (!isObjectId(oid) || !this.#pairs.touch(key)) return Promise.resolve({ kind: 'gone' });
    const hit = this.#cache.get(key);
    if (hit !== undefined) {
      this.#cache.delete(key);
      this.#cache.set(key, hit);
      return Promise.resolve({ kind: 'text', text: hit.text });
    }
    const pending = this.#inflight.get(key);
    if (pending !== undefined) return pending;
    const load = this.#load(oid, plainRel, key);
    this.#inflight.set(key, load);
    const forget = () => {
      if (this.#inflight.get(key) === load) this.#inflight.delete(key);
    };
    load.then(forget, forget);
    return load;
  }

  /**
   * Versions of one file for blame: plaintext bytes (no text check here), not cached. `maxBytes`: a version whose
   * plaintext would be longer is `too-large` without being decrypted, before its format and key are looked at (so a
   * version blame cannot take asks for no key). The file format does not compress, so its plaintext is its ciphertext
   * less the header and the tag (docs/crypto.md).
   */
  async versions(oids: readonly string[], plainRel: string, maxBytes = Number.POSITIVE_INFINITY): Promise<Map<string, VersionRead>> {
    const out = new Map<string, VersionRead>();
    const generation = this.#generation;
    const wanted = [...new Set(oids)].filter((oid) => {
      const known = isObjectId(oid) && this.#pairs.touch(pairKey(oid, plainRel));
      if (!known) out.set(oid, { kind: 'gone' });
      return known;
    });
    const fetched = await Promise.all(wanted.map((oid) => this.#fetch(oid)));
    wanted.forEach((oid, k) => {
      if (generation !== this.#generation) out.set(oid, { kind: 'failed' });
      else out.set(oid, this.#decode(fetched[k], plainRel, pairKey(oid, plainRel), maxBytes));
    });
    return out;
  }

  /** The documents open in the editor: their texts stay cached past the caps. */
  setOpen(open: ReadonlyArray<{ oid: string; plainRel: string }>): void {
    this.#open = new Set(open.map((p) => pairKey(p.oid, p.plainRel)));
    this.#trim();
  }

  /** After `WS.addKeys` (and once at start): records destroyed versions and wakes whatever waits for keys. */
  keysChanged(destroyed: readonly number[]): void {
    let changed = false;
    for (const version of destroyed) {
      if (!this.#destroyed.has(version)) {
        this.#destroyed.add(version);
        changed = true;
      }
    }
    if (this.#waiting.size > 0) {
      this.#waiting.clear();
      changed = true;
    }
    this.#keysGeneration++;
    this.#wakeKeyWaiters();
    if (changed) this.#notify();
  }

  /**
   * +1 at every `keysChanged` and `clear`. Read it before a read; wait with `whenKeysChange` after, and no change is
   * missed, the end of the session included.
   */
  keysGeneration(): number {
    return this.#keysGeneration;
  }

  /** Resolves once `keysGeneration()` is above `since` (at once if it already is). */
  whenKeysChange(since: number): Promise<void> {
    if (this.#keysGeneration > since) return Promise.resolve();
    return new Promise((wake) => this.#keyWaiters.push(wake));
  }

  /** +1 at every `clear`: a walk that started under another value belongs to an ended session. */
  generation(): number {
    return this.#generation;
  }

  /** Counts only. */
  stats(): { pairs: number; names: number; cached: number } {
    return { pairs: this.#pairs.size, names: this.#names.size, cached: this.#cache.size };
  }

  /** At `WS.stop` and a new session: drops the table, names, texts, waits and queued reads, then tells the editor. */
  clear(): void {
    this.#generation++;
    this.#pairs.clear();
    this.#names.clear();
    this.#cache.clear();
    this.#cacheBytes = 0;
    this.#open = new Set();
    this.#inflight.clear();
    this.#waiting.clear();
    this.#destroyed.clear();
    for (const { resolve } of this.#queue.splice(0)) resolve({ kind: 'failed' });
    this.#keysGeneration++;
    this.#wakeKeyWaiters();
    this.#notify();
  }

  /** A listener must not break the model's own update (`clear` runs at the end of a session). */
  #notify(): void {
    try {
      this.onChange();
    } catch {
      // The editor side logs nothing with paths; there is nothing to report here.
    }
  }

  // ---- internals ---------------------------------------------------------------------------

  /** A host command's raw answer; a throw or rejection reads as nothing, which no parser accepts. */
  async #call(run: () => Promise<unknown>): Promise<unknown> {
    try {
      return await run();
    } catch {
      return undefined;
    }
  }

  /** `undefined`: no path. `false`: a path that does not encrypt. */
  #encrypt(plainRel: string | undefined): string | undefined | false {
    if (plainRel === undefined) return undefined;
    try {
      const repoRel = this.engine.encryptRepoPath(plainRel);
      return typeof repoRel === 'string' && repoRel !== '' ? repoRel : false;
    } catch {
      return false;
    }
  }

  /** Plaintext files of a result, registered in the table. Names that do not read or repeat are only counted. */
  #files(entries: readonly ChangeEntry[], oldCommit: string | undefined, newCommit: string): { files: HistoryFile[]; unreadable: number } {
    const files: HistoryFile[] = [];
    const seen = new Set<string>();
    let unreadable = 0;
    for (const entry of entries) {
      const plainRel = this.#plainName(entry.path);
      if (plainRel === undefined || seen.has(plainRel)) {
        unreadable++;
        continue;
      }
      seen.add(plainRel);
      const file: HistoryFile = { plainRel, status: entry.status };
      if (entry.oldId !== undefined) {
        file.oldId = entry.oldId;
        if (oldCommit !== undefined) file.oldCommit = oldCommit;
        this.#pairs.set(pairKey(entry.oldId, plainRel), true);
      }
      if (entry.newId !== undefined) {
        file.newId = entry.newId;
        file.newCommit = newCommit;
        this.#pairs.set(pairKey(entry.newId, plainRel), true);
      }
      files.push(file);
    }
    return { files, unreadable };
  }

  /** The plaintext name of `repoRel`, remembered unless the engine threw (then tried again next time). */
  #plainName(repoRel: string): string | undefined {
    if (this.#names.has(repoRel)) {
      const known = this.#names.get(repoRel);
      this.#names.set(repoRel, known);
      return known;
    }
    let plainRel: unknown;
    try {
      plainRel = this.engine.decryptRepoPath(repoRel);
    } catch {
      return undefined;
    }
    const name = typeof plainRel === 'string' && plainRel !== '' && !isForbiddenName(plainRel) ? plainRel : undefined;
    this.#names.set(repoRel, name);
    return name;
  }

  async #load(oid: string, plainRel: string, key: string): Promise<ObjectView> {
    try {
      const generation = this.#generation;
      const fetched = await this.#fetch(oid);
      if (generation !== this.#generation) return { kind: 'failed' };
      const read = this.#decode(fetched, plainRel, key);
      if (read.kind !== 'text') return read;
      if (read.plaintext.length > MAX_COMPARE_BYTES) return { kind: 'not-compared', reason: 'too-large' };
      if (!isMergeableText(read.plaintext)) return { kind: 'not-compared', reason: 'binary' };
      const text = read.plaintext.toString('utf8');
      this.#remember(key, { text, bytes: read.plaintext.length });
      return { kind: 'text', text };
    } catch {
      return { kind: 'failed' };
    }
  }

  /** M4's reading of a host answer (`git-model.ts`), except that `unknown` means the host forgot the issued id. */
  #decode(object: Fetched | undefined, plainRel: string, key: string, maxBytes = Number.POSITIVE_INFINITY): VersionRead {
    if (object === undefined || object.kind === 'failed') return { kind: 'failed' };
    // unknown: pushed out of the host's issued set; the view says to reopen from the list.
    if (object.kind === 'unknown') return { kind: 'gone' };
    if (object.kind === 'missing') return { kind: 'unreadable', reason: 'missing' };
    if (object.kind === 'too-large') return { kind: 'not-compared', reason: 'too-large' };
    if (object.data.length - HEADER_LENGTH - TAG_LENGTH > maxBytes) return { kind: 'not-compared', reason: 'too-large' };
    const read = this.#decrypt(object.data, plainRel);
    if (read === undefined) return { kind: 'failed' };
    // A destroyed version's key never comes: it does not wait, whether or not the engine has been told yet.
    if (read.kind === 'missing-key' && !this.#destroyed.has(read.version)) {
      this.#waiting.add(key);
      return { kind: 'waiting-keys', version: read.version };
    }
    this.#waiting.delete(key);
    switch (read.kind) {
      case 'missing-key':
      case 'unavailable':
        return { kind: 'unreadable', reason: this.#destroyed.has(read.version) ? 'destroyed' : 'no-key' };
      case 'rejected':
        return { kind: 'unreadable', reason: REJECTED[read.code] ?? 'path-or-damaged' };
      case 'ok':
        return { kind: 'text', plaintext: read.plaintext };
      default:
        return { kind: 'failed' };
    }
  }

  #decrypt(data: Buffer, plainRel: string): GitObjectRead | undefined {
    try {
      return this.engine.readGitObject(data, plainRel);
    } catch {
      return undefined;
    }
  }

  #remember(key: string, entry: CachedText): void {
    const old = this.#cache.get(key);
    if (old !== undefined) {
      this.#cache.delete(key);
      this.#cacheBytes -= old.bytes;
    }
    this.#cache.set(key, entry);
    this.#cacheBytes += entry.bytes;
    this.#trim();
  }

  /** Drops the oldest texts past the caps; open pairs stay. */
  #trim(): void {
    for (const [key, value] of this.#cache) {
      if (this.#cache.size <= CACHE_MAX_ENTRIES && this.#cacheBytes <= CACHE_MAX_BYTES) break;
      if (this.#open.has(key)) continue;
      this.#cache.delete(key);
      this.#cacheBytes -= value.bytes;
    }
  }

  #wakeKeyWaiters(): void {
    for (const wake of this.#keyWaiters.splice(0)) wake();
  }

  /** Queues one blob read for the host line. */
  #fetch(id: string): Promise<Fetched> {
    return new Promise((resolve) => {
      this.#queue.push({ id, resolve });
      void this.#pump();
    });
  }

  /** Sends the queued reads, `MAX_READ_OBJECTS` distinct ids per call, one call at a time. */
  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      // Reads asked in the same turn (an editor opening many documents) join the first batch.
      await Promise.resolve();
      while (this.#queue.length > 0) {
        const ids: string[] = [];
        const batch: Array<{ id: string; resolve: (fetched: Fetched) => void }> = [];
        while (this.#queue.length > 0) {
          const next = this.#queue[0];
          if (!ids.includes(next.id)) {
            if (ids.length >= MAX_READ_OBJECTS) break;
            ids.push(next.id);
          }
          batch.push(next);
          this.#queue.shift();
        }
        const generation = this.#generation;
        const fetched = await fetchObjects(this.host, ids);
        for (const item of batch) {
          item.resolve(generation === this.#generation ? (fetched?.get(item.id) ?? { kind: 'failed' }) : { kind: 'failed' });
        }
      }
    } finally {
      this.#pumping = false;
    }
  }
}
