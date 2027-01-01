/*
 * The blame walk over history (M9 design 5.6–5.8): pages of the path's first-parent changes from the history model,
 * the target version alone, then the older ones a page at a time so their missing key versions reach the engine
 * together, then `BlameWalk.step` once per version, newest first, yielding to the extension host after each one. No
 * editor API here; Task 9 shows it.
 *
 * Per change of the path, in this order (plan Task 8 Step 3): a change with no regular side (`skipped`) is a
 * `not-regular` boundary; a new side that is not the version the walk is at is a `gap`; an old side that is not a
 * regular file (created, recreated, made a file) gives every pending line to that commit and ends the walk; an old
 * version that does not read is a boundary with its reason; otherwise the walk steps to it, and a comparison that runs
 * out of time is a `too-large` boundary.
 *
 * Nothing here logs: the model already turned the host's answers into codes, and lines are plaintext.
 */
import type { CommitInfo } from '@sbuild/ext-protocol';
import { type BlameBoundaryReason, type BlameOwner, BlameWalk, type Clock, MAX_MERGE_BYTES, blameLines } from '@sbuild/sync';
import type { HistoryChanges, HistoryError, HistoryFile, HistoryModel, VersionRead } from './history-model.js';

/** One walk reads at most this many versions (the target included) … */
export const BLAME_MAX_VERSIONS = 200;
/** … and at most this much plaintext; past either it stops, and `continue` goes on. */
export const BLAME_MAX_BYTES = 32 * 1024 * 1024;
/** Results kept, one per target; the least recently asked goes first. */
export const BLAME_KEPT_TARGETS = 8;

/** `blob`: the document's version; undefined for the workspace file, whose version is HEAD's (`commit`). */
export interface BlameTarget {
  plainRel: string;
  commit: string;
  blob?: string;
}

export interface BlameResult {
  /** Token for hover links and "더 이전 기록 읽기". */
  readonly key: number;
  /** The path is not in the target commit. */
  readonly noFile: boolean;
  /** Per line of the target version. */
  readonly owners: readonly BlameOwner[];
  /** The target version, for `mapBuffer`. */
  readonly lines: readonly string[];
  readonly commits: ReadonlyMap<string, CommitInfo>;
  /** The walk's commits, newest first. Hover links index it; summary ranks count the ones that own a line. */
  readonly walkOrder: readonly string[];
  /** Stopped at the walk limit: `continue` goes on. */
  readonly canContinue: boolean;
  /** The target version does not read: every line is this boundary, and there was no walk. */
  readonly whole?: BlameBoundaryReason;
  /**
   * A read the host did not answer stopped it: another walk may get further. False for a `failed` boundary that every
   * walk would find again (a cut list, a name that does not read), and for a comparison past its time.
   */
  readonly hostFailed: boolean;
}

/** What the runner asks of the history model. */
export type BlameModel = Pick<HistoryModel, 'log' | 'changes' | 'versions' | 'keysGeneration' | 'whenKeysChange' | 'generation'>;

const NO_SESSION = { error: 'no-session' } as const;
const FAILED = { error: 'failed' } as const;
const FAILED_READ: VersionRead = { kind: 'failed' };

interface Item {
  info: CommitInfo;
  change: HistoryChanges;
}

/** A walk and where it is, kept with its result for `continue`. */
interface State {
  readonly key: number;
  readonly target: BlameTarget;
  /** The model's generation at the start: another one means the session ended. */
  readonly modelGeneration: number;
  walk?: BlameWalk;
  lines: readonly string[];
  /** The blob of the version the walk has reached. */
  current?: string;
  /** Log position of the next page. */
  skip: number;
  more: boolean;
  page: Item[];
  index: number;
  readonly walkOrder: string[];
  readonly commits: Map<string, CommitInfo>;
  noFile: boolean;
  whole?: BlameBoundaryReason;
  /** Stopped at the walk limit. */
  limited: boolean;
  /** A host failure or a comparison past its time ended it: a later `run` of the same target walks again. */
  failed: boolean;
  /** Of those, a read the host did not answer (`BlameResult.hostFailed`). */
  hostFailed: boolean;
  result?: BlameResult;
}

/** One `run` or `continue`: its budget, the versions read for it, and how to tell the session ended. */
interface Run {
  readonly runnerGeneration: number;
  readonly cleared: Promise<void>;
  /** True while the walk waits for keys, false once it reads again. */
  readonly waiting: (on: boolean) => void;
  versions: number;
  bytes: number;
  reads: Map<string, VersionRead>;
  /** The keys generation read before the reads in `reads`. */
  since: number;
}

/** What the callers of one walk need of it; one that joins later can change it. */
interface Shared {
  /** The walk waits for keys. */
  waiting: boolean;
  /** Some caller shows the result also when the host failed the walk, so it is kept for the links in it. */
  shown: boolean;
}

interface Inflight {
  readonly walk: Promise<BlameResult | HistoryError>;
  readonly modelGeneration: number;
  /** Every caller's `onWaiting`: one that joins the walk is told as well. */
  readonly listeners: Set<() => void>;
  readonly shared: Shared;
}

/** A caller's callback never breaks the walk. */
function callQuietly(listener: () => void): void {
  try {
    listener();
  } catch {
    // The walk goes on.
  }
}

/** Why a version that is not text stops the walk (M4's reasons folded into the protocol's). */
function reasonOf(read: Exclude<VersionRead, { kind: 'text' }>): BlameBoundaryReason {
  switch (read.kind) {
    case 'unreadable':
      return read.reason === 'destroyed' || read.reason === 'no-key' || read.reason === 'missing' ? read.reason : 'path-or-damaged';
    case 'not-compared':
      return read.reason === 'binary' ? 'not-text' : 'too-large';
    default:
      // gone (pushed out of an issued set or the table), failed. A wait never ends here.
      return 'failed';
  }
}

/**
 * How many versions the walk's next read may hold: within its 200 versions, and within what is left of its 32 MiB at
 * the most a compared version holds (`MAX_MERGE_BYTES`). 0: the walk stops at the limit before reading more. The model
 * does not decrypt a version over that cap (it is `too-large` from its size), so what one walk decrypts stays within both.
 */
function readRoom(run: Pick<Run, 'versions' | 'bytes'>): number {
  return Math.max(0, Math.min(BLAME_MAX_VERSIONS - run.versions, Math.floor((BLAME_MAX_BYTES - run.bytes) / MAX_MERGE_BYTES)));
}

const targetKey = (target: BlameTarget) => `${target.plainRel}\u0000${target.commit}\u0000${target.blob ?? ''}`;

export class BlameRunner {
  readonly #yieldNow: () => Promise<void>;
  /** The clock of the comparisons; the real one unless given. */
  readonly #now: Clock | undefined;
  #generation = 0;
  #cleared!: Promise<void>;
  #signalCleared!: () => void;
  #nextKey = 0;
  readonly #states = new Map<number, State>();
  /** Target -> result key, least recently asked first. */
  readonly #byTarget = new Map<string, number>();
  /** Walks going on, each with the model generation it started in: a new session does not join an old walk. */
  readonly #inflight = new Map<string, Inflight>();

  constructor(
    private readonly model: BlameModel,
    opts: { yieldNow?: () => Promise<void>; now?: Clock } = {},
  ) {
    this.#now = opts.now;
    this.#yieldNow = opts.yieldNow ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
    this.#armCleared();
  }

  /**
   * The blame of `target`: the kept result, the walk already running for it, or a new walk.
   * `onWaiting`: called while the walk waits for keys, also when this call joins a walk already going on.
   * `follow`: the caller keeps the lines it shows when the host fails the walk, so that result is not kept and the
   * results kept so far, which the links in those lines name, stay.
   */
  run(target: BlameTarget, onWaiting?: () => void, opts: { follow?: boolean } = {}): Promise<BlameResult | HistoryError> {
    const shown = opts.follow !== true;
    const id = targetKey(target);
    const kept = this.#kept(this.#byTarget.get(id));
    if (kept?.result !== undefined && !kept.failed) {
      this.#byTarget.delete(id);
      this.#byTarget.set(id, kept.key);
      return Promise.resolve(kept.result);
    }
    const running = this.#join(id, onWaiting, shown);
    if (running !== undefined) return running;
    const state: State = {
      key: ++this.#nextKey,
      target: { ...target },
      modelGeneration: this.model.generation(),
      lines: [],
      skip: 0,
      more: true,
      page: [],
      index: 0,
      walkOrder: [],
      commits: new Map(),
      noFile: false,
      limited: false,
      failed: false,
      hostFailed: false,
    };
    return this.#launch(id, onWaiting, shown, (waiting, shared) => this.#go(state, id, waiting, shared));
  }

  /** Walks on from where the result `key` stopped at the limit; the same result when it did not. */
  continue(key: number, onWaiting?: () => void): Promise<BlameResult | HistoryError> {
    const state = this.#kept(key);
    if (state?.result === undefined) return Promise.resolve(FAILED);
    if (!state.limited) return Promise.resolve(state.result);
    const id = `continue\u0000${key}`;
    const running = this.#join(id, onWaiting, true);
    if (running !== undefined) return running;
    return this.#launch(id, onWaiting, true, (waiting, shared) => this.#go(state, targetKey(state.target), waiting, shared));
  }

  result(key: number): BlameResult | undefined {
    return this.#kept(key)?.result;
  }

  /** At the end of a session: drops every result, and walks still going answer `no-session`. */
  clear(): void {
    this.#generation++;
    this.#states.clear();
    this.#byTarget.clear();
    this.#inflight.clear();
    this.#signalCleared();
    this.#armCleared();
  }

  // ---- internals ---------------------------------------------------------------------------

  #armCleared(): void {
    this.#cleared = new Promise((resolve) => {
      this.#signalCleared = resolve;
    });
  }

  /** The kept state for `key`; none once the model's session changed (the states of older generations go then). */
  #kept(key: number | undefined): State | undefined {
    if (key === undefined) return undefined;
    const state = this.#states.get(key);
    if (state !== undefined && state.modelGeneration !== this.model.generation()) {
      this.#dropStale();
      return undefined;
    }
    return state;
  }

  /** Drops the states of an older model generation, and only those. */
  #dropStale(): void {
    const generation = this.model.generation();
    for (const [id, key] of this.#byTarget) {
      if (this.#states.get(key)?.modelGeneration !== generation) this.#byTarget.delete(id);
    }
    for (const [key, state] of this.#states) if (state.modelGeneration !== generation) this.#states.delete(key);
  }

  /** The walk of this model generation going on for `id`, with `onWaiting` added to its listeners. */
  #join(id: string, onWaiting: (() => void) | undefined, shown: boolean): Promise<BlameResult | HistoryError> | undefined {
    const running = this.#inflight.get(id);
    if (running === undefined || running.modelGeneration !== this.model.generation()) return undefined;
    if (shown) running.shared.shown = true;
    if (onWaiting !== undefined) {
      running.listeners.add(onWaiting);
      if (running.shared.waiting) callQuietly(onWaiting);
    }
    return running.walk;
  }

  #launch(
    id: string,
    onWaiting: (() => void) | undefined,
    shown: boolean,
    go: (waiting: (on: boolean) => void, shared: Readonly<Shared>) => Promise<BlameResult | HistoryError>,
  ): Promise<BlameResult | HistoryError> {
    const listeners = new Set<() => void>();
    if (onWaiting !== undefined) listeners.add(onWaiting);
    const shared: Shared = { waiting: false, shown };
    const walk = go((on) => {
      shared.waiting = on;
      if (on) for (const listener of listeners) callQuietly(listener);
    }, shared);
    const entry: Inflight = { walk, modelGeneration: this.model.generation(), listeners, shared };
    this.#inflight.set(id, entry);
    const forget = () => {
      if (this.#inflight.get(id) === entry) this.#inflight.delete(id);
    };
    walk.then(forget, forget);
    return walk;
  }

  async #go(state: State, id: string, waiting: (on: boolean) => void, shared: Readonly<Shared>): Promise<BlameResult | HistoryError> {
    const run: Run = {
      runnerGeneration: this.#generation,
      cleared: this.#cleared,
      waiting,
      versions: 0,
      bytes: 0,
      reads: new Map(),
      since: 0,
    };
    let outcome: 'done' | 'limit' | HistoryError;
    try {
      outcome = await this.#walk(state, run);
    } catch {
      // A throw from the model or a comparison: the session's state is unknown; nothing is kept.
      outcome = FAILED;
    }
    if (this.#over(state, run)) return NO_SESSION;
    if (typeof outcome === 'object') return outcome;
    state.limited = outcome === 'limit';
    state.result = this.#snapshot(state);
    if (shared.shown || !state.hostFailed) this.#store(state, id);
    return state.result;
  }

  #over(state: State, run: Run): boolean {
    return this.#generation !== run.runnerGeneration || this.model.generation() !== state.modelGeneration;
  }

  #store(state: State, id: string): void {
    this.#dropStale();
    const previous = this.#byTarget.get(id);
    // A `continue` whose state was pushed out meanwhile does not replace a newer walk of the same target (keys grow).
    if (previous !== undefined && previous > state.key) return;
    if (previous !== undefined && previous !== state.key) this.#states.delete(previous);
    this.#states.set(state.key, state);
    this.#byTarget.delete(id);
    this.#byTarget.set(id, state.key);
    for (const [oldest, key] of this.#byTarget) {
      if (this.#byTarget.size <= BLAME_KEPT_TARGETS) break;
      this.#byTarget.delete(oldest);
      this.#states.delete(key);
    }
  }

  #snapshot(state: State): BlameResult {
    const result: BlameResult = {
      key: state.key,
      noFile: state.noFile,
      owners: state.walk?.owners(state.limited ? 'walk-limit' : undefined) ?? [],
      lines: state.lines,
      commits: new Map(state.commits),
      walkOrder: [...state.walkOrder],
      canContinue: state.limited,
      hostFailed: state.hostFailed,
    };
    return state.whole === undefined ? result : { ...result, whole: state.whole };
  }

  /** `done`: the result is final (owned, boundaries, noFile or whole). `limit`: `continue` goes on. */
  async #walk(state: State, run: Run): Promise<'done' | 'limit' | HistoryError> {
    if (state.walk === undefined) {
      const start = await this.#start(state, run);
      if (start !== 'walk') return start;
    }
    const walk = state.walk as BlameWalk;
    const plainRel = state.target.plainRel;
    while (walk.pending > 0) {
      if (state.index >= state.page.length) {
        const next = await this.#nextPage(state, run);
        if (next === 'no-session') return NO_SESSION;
        // The history ended with lines unproven, or the host failed mid-walk.
        if (next !== 'ok') return this.#stop(state, 'failed', next !== 'end');
        continue;
      }
      const { info, change } = state.page[state.index];
      if (change.shallow) return this.#stop(state, 'shallow');
      const file = this.#fileOf(change, plainRel);
      if (file === undefined) {
        if (change.skipped > 0) return this.#stop(state, 'not-regular');
        if (change.truncated || change.unreadable > 0) return this.#stop(state, 'failed');
        // Listed, but no change of the path against its first parent: the version stays.
        state.index++;
        continue;
      }
      if (file.newId !== state.current) return this.#stop(state, 'gap');
      if (file.oldId === undefined) {
        walk.step(info.id, undefined);
        this.#walked(state, info);
        await this.#yieldNow();
        return this.#over(state, run) ? NO_SESSION : 'done';
      }
      const room = readRoom(run);
      if (room === 0) return 'limit';
      const oldId = file.oldId;
      const read = await this.#read(state, run, oldId, () => [oldId, ...this.#chain(state, state.index + 1, oldId, room - 1)]);
      if (read === 'no-session') return NO_SESSION;
      if (read.kind !== 'text') {
        const reason = reasonOf(read);
        return this.#stop(state, reason, reason === 'failed');
      }
      const lines = blameLines(read.plaintext);
      if (typeof lines === 'string') return this.#stop(state, lines);
      if (run.bytes + read.plaintext.length > BLAME_MAX_BYTES) return 'limit';
      run.reads.delete(oldId);
      if (!walk.step(info.id, lines)) {
        state.failed = true;
        return this.#stop(state, 'too-large');
      }
      run.versions++;
      run.bytes += read.plaintext.length;
      state.current = oldId;
      this.#walked(state, info);
      await this.#yieldNow();
      if (this.#over(state, run)) return NO_SESSION;
    }
    return 'done';
  }

  /** Finds and reads the target version. `walk`: the walk can start; otherwise the outcome. */
  async #start(state: State, run: Run): Promise<'walk' | 'done' | HistoryError> {
    const plainRel = state.target.plainRel;
    let targetId = state.target.blob;
    for (;;) {
      if (state.index >= state.page.length) {
        const next = await this.#nextPage(state, run);
        if (next === 'no-session') return NO_SESSION;
        if (next === 'end') {
          // No change of the path at or below the commit: the workspace file is new. A document must have one.
          if (targetId === undefined) state.noFile = true;
          else state.whole = 'failed';
          return 'done';
        }
        if (next !== 'ok') return next;
        continue;
      }
      // A document knows its version; the walk checks it against the first change like any other.
      if (targetId !== undefined) break;
      // The workspace file: HEAD's version is the newest change of the path.
      const { change } = state.page[state.index];
      if (change.shallow) return this.#whole(state, 'shallow');
      const file = this.#fileOf(change, plainRel);
      if (file === undefined) {
        if (change.skipped > 0) return this.#whole(state, 'not-regular');
        if (change.truncated || change.unreadable > 0) return this.#whole(state, 'failed');
        state.index++;
        continue;
      }
      if (file.newId === undefined) {
        // Deleted: the path is not in HEAD. Turned into a link or a submodule: HEAD has no regular file to blame.
        if (file.status !== 'D') return this.#whole(state, 'not-regular');
        state.noFile = true;
        return 'done';
      }
      targetId = file.newId;
      break;
    }
    const target = targetId;
    // Alone: the versions below it are of use only when it can be compared.
    const read = await this.#read(state, run, target, () => [target]);
    if (read === 'no-session') return NO_SESSION;
    if (read.kind !== 'text') {
      const reason = reasonOf(read);
      return this.#whole(state, reason, reason === 'failed');
    }
    const lines = blameLines(read.plaintext);
    if (typeof lines === 'string') return this.#whole(state, lines);
    run.reads.delete(target);
    run.versions = 1;
    run.bytes = read.plaintext.length;
    state.walk = new BlameWalk(lines, this.#now);
    state.lines = lines;
    state.current = target;
    return 'walk';
  }

  #whole(state: State, reason: BlameBoundaryReason, hostFailed = false): 'done' {
    state.whole = reason;
    if (reason === 'failed') state.failed = true;
    state.hostFailed = hostFailed;
    return 'done';
  }

  #stop(state: State, reason: BlameBoundaryReason, hostFailed = false): 'done' {
    state.walk?.stop(reason);
    if (reason === 'failed') state.failed = true;
    state.hostFailed = hostFailed;
    return 'done';
  }

  #walked(state: State, info: CommitInfo): void {
    state.index++;
    state.walkOrder.push(info.id);
    state.commits.set(info.id, info);
  }

  #fileOf(change: HistoryChanges, plainRel: string): HistoryFile | undefined {
    return change.files.find((file) => file.plainRel === plainRel);
  }

  /**
   * The old versions the walk will read from page index `from`, while each change continues from `expected`: the
   * walk stops at the first change that does not, so versions past it are not read and their keys not asked for.
   */
  #chain(state: State, from: number, expected: string, room: number): string[] {
    const ids: string[] = [];
    let at = expected;
    for (let i = from; i < state.page.length && ids.length < room; i++) {
      const { change } = state.page[i];
      if (change.shallow) break;
      const file = this.#fileOf(change, state.target.plainRel);
      if (file === undefined) {
        if (change.skipped > 0 || change.truncated || change.unreadable > 0) break;
        continue;
      }
      if (file.newId !== at || file.oldId === undefined) break;
      ids.push(file.oldId);
      at = file.oldId;
    }
    return ids;
  }

  /** The next page of the path's first-parent changes into `state.page`. */
  async #nextPage(state: State, run: Run): Promise<'ok' | 'end' | 'no-session' | HistoryError> {
    if (!state.more) return 'end';
    const plainRel = state.target.plainRel;
    const log = await this.model.log({ start: state.target.commit, plainRel, skip: state.skip, firstParent: true });
    if (this.#over(state, run)) return 'no-session';
    if ('error' in log) return log;
    if (log.commits.length === 0) {
      state.more = false;
      return 'end';
    }
    const ids = log.commits.map((commit) => commit.id);
    const changes = await this.model.changes(ids, plainRel);
    if (this.#over(state, run)) return 'no-session';
    if ('error' in changes) return changes;
    if (changes.length !== ids.length || changes.some((change, k) => change.commit !== ids[k])) return FAILED;
    state.page = log.commits.map((info, k) => ({ info, change: changes[k] }));
    state.index = 0;
    state.skip += ids.length;
    state.more = log.more;
    return 'ok';
  }

  /**
   * The version `oid`. Unless already read, reads it with the versions after it (`chain`) in one call, so their key
   * versions reach the engine together. Waits while its key is on the way, then reads again what still waited.
   * `chain` stays within `readRoom`: what one walk decrypts stays within its 200 versions and 32 MiB.
   */
  async #read(state: State, run: Run, oid: string, chain: () => string[]): Promise<VersionRead | 'no-session'> {
    const plainRel = state.target.plainRel;
    if (!run.reads.has(oid)) {
      run.since = this.model.keysGeneration();
      // A version over the per-version cap is not decrypted: it stops the walk as too-large either way.
      run.reads = await this.model.versions(chain(), plainRel, MAX_MERGE_BYTES);
      if (this.#over(state, run)) return 'no-session';
    }
    const read = run.reads.get(oid) ?? FAILED_READ;
    if (read.kind === 'waiting-keys') {
      try {
        return await this.#waitForKeys(state, run, oid, read);
      } finally {
        run.waiting(false);
      }
    }
    return read;
  }

  /** Reads again what waited, each time the keys change, until `oid` no longer waits. */
  async #waitForKeys(state: State, run: Run, oid: string, first: VersionRead): Promise<VersionRead | 'no-session'> {
    const plainRel = state.target.plainRel;
    let read = first;
    while (read.kind === 'waiting-keys') {
      run.waiting(true);
      if (this.#over(state, run)) return 'no-session';
      await Promise.race([this.model.whenKeysChange(run.since), run.cleared]);
      if (this.#over(state, run)) return 'no-session';
      const waiting = [...run.reads].filter(([, version]) => version.kind === 'waiting-keys').map(([id]) => id);
      run.since = this.model.keysGeneration();
      const again = await this.model.versions(waiting, plainRel, MAX_MERGE_BYTES);
      if (this.#over(state, run)) return 'no-session';
      for (const [id, version] of again) run.reads.set(id, version);
      read = run.reads.get(oid) ?? FAILED_READ;
    }
    return read;
  }
}
