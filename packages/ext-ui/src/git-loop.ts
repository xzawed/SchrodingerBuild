/*
 * The host side of M4 in one container window (design 6.2, 6.3, L5): reads the host clone's git state and sends it
 * to the workspace extension (`WS.gitState`), and answers the two UI commands the container calls. No `vscode`: the
 * container window wires it to git (`host-git.ts`), the command and the notification.
 *
 * Trust: the container runs untrusted code, and any extension in it can call the UI commands (L5). So:
 * - `readObjects` serves only blob ids of the last state handed to the container (`allowedObjectIds`) and blob ids a
 *   history result handed out (M9, `extraAllowed`), as base64 ciphertext. Anything else is `unknown` and never
 *   reaches git.
 * - History commands (M9, `history-loop.ts`) run their git through `withGit`, the one git slot `readObjects` uses.
 * - `markResolved` stages only encrypted paths that are conflicts in that state AND that git still lists as unmerged
 *   right before the add (`stillUnmerged`). Every counted call is notified.
 * - M11 `stage`/`unstage` take groups of encrypted paths (one path, or the two of a rename pair) and write only the
 *   groups whose every path is an entry of the right kind in that state (`acceptGroups`); staging also needs a regular
 *   file, or an absent tracked path. A rebase, cherry-pick or revert refuses all three writes, a merge refuses
 *   unstaging; the git directory is read again right before git writes (`readOperation`).
 * - M11 `commit` runs `git commit` only after the checks of design 5.3, the last of them a fresh read of the index
 *   whose digest must equal the one the container computed from what it showed. The message goes to git on standard
 *   input and nowhere else: not into a log line, a notification or a result. Every commit call is notified; a stage or
 *   unstage call only when something was not done.
 * - `markResolved`, `stage`, `unstage` and `commit` write one at a time (`busy`).
 * - Each command has one deadline from its arrival, the wait for its turn included (`READ_DEADLINE_MS`,
 *   `WRITE_DEADLINE_MS`; `GitContext.deadline` carries it to every git call). A git that still writes then is left
 *   running: the command answers `still-running`, and the next write is `busy` until that git has exited.
 * - Log lines carry counts, sequence numbers, operation and reason codes, and error names only: never a path, an
 *   object id, a commit message or an error message.
 */
import {
  type CommitArgs,
  type CommitRefusal,
  type CommitResult,
  type GitEntry,
  type GitOperation,
  type GitStateArgs,
  type GitUnavailableReason,
  type MarkResolvedResult,
  type ReadObjectsResult,
  type StageResult,
  type UnstageResult,
  type WriteRefusal,
  isEncryptedRepoPath,
  parseCommitArgs,
  parseMarkResolvedArgs,
  parsePathGroupsArgs,
  parseReadObjectsArgs,
  stagedDigest,
} from '@sbuild/ext-protocol';
import { type FileKind, type GitContext, type IndexChanges, READ_DEADLINE_MS, type StillRunning, WRITE_DEADLINE_MS, allowedObjectIds } from './host-git.js';
import { safeErrorName } from './notices.js';
import type { MessageId } from './prompt-ids.js';

/** A change is read once no other change came for this long. */
export const GIT_QUIET_MS = 300;
/** ...but at least this often while changes keep coming. */
export const GIT_MAX_WAIT_MS = 2_000;
/** A failed send is tried again this long after, once; after that only changes bring a new read. */
export const GIT_RETRY_MS = 1_000;
/**
 * `readObjects` calls waiting for the one git read in flight. Each read can hold `MAX_READ_OBJECTS` blobs of up to
 * `MAX_OBJECT_BYTES` and their base64, so host memory must not grow with the calls the container makes. A diff opens
 * two documents at once, so calls wait rather than fail; past this many waiting, a call fails at once.
 */
export const MAX_QUEUED_READS = 8;

export interface GitLoopDeps {
  open(): Promise<GitContext | { unavailable: GitUnavailableReason }>;
  readState(ctx: GitContext, seq: number): Promise<GitStateArgs>;
  readBlobs(ctx: GitContext, ids: readonly string[]): Promise<Map<string, Buffer | 'too-large' | 'missing'>>;
  stillUnmerged(ctx: GitContext, paths: readonly string[]): Promise<Set<string>>;
  addPaths(ctx: GitContext, paths: readonly string[]): Promise<{ ok: boolean } | StillRunning>;
  /** M11 writes (`host-git.ts`). */
  fileKinds(ctx: GitContext, paths: readonly string[]): Promise<Map<string, FileKind>>;
  stagePaths(ctx: GitContext, paths: readonly string[]): Promise<{ ok: boolean } | StillRunning>;
  unstagePaths(ctx: GitContext, paths: readonly string[], head: boolean): Promise<{ ok: boolean } | StillRunning>;
  hasHead(ctx: GitContext): Promise<boolean>;
  readOperation(ctx: GitContext): Promise<GitOperation | undefined>;
  readIndexChanges(ctx: GitContext, head: boolean): Promise<IndexChanges>;
  commitIdentity(ctx: GitContext): Promise<boolean>;
  signingOn(ctx: GitContext): Promise<boolean>;
  commitIndex(ctx: GitContext, message: string, noEdit: boolean): Promise<{ ok: true; commit: string; detached: boolean } | { ok: false } | StillRunning>;
  send(state: GitStateArgs): Promise<void>;
  notifyResolved(counts: { resolved: number; failed: number; refused: number }): void;
  /** One M11 write notification (`stageNotice`, `commitNotice`), shown in the container window. */
  notifyWrite(notice: WriteNotice): void;
  log(line: string): void;
  /** Blob ids besides the last state's that `readObjects` serves: those a history result handed out (M9). */
  extraAllowed?: (id: string) => boolean;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  now?: () => number;
}

export interface ResolvedCounts {
  resolved: number;
  failed: number;
  refused: number;
}

export interface WriteNotice {
  id: MessageId;
  severity: 'info' | 'warn';
  text: string;
}

/** Paths written, failed and refused by one stage or unstage call. */
export interface WriteCounts {
  done: number;
  failed: number;
  refused: number;
}

type Timer = ReturnType<typeof setTimeout>;

const NO_SESSION = { ok: false, reason: 'no-session' } as const;
const BAD_ARGS = { ok: false, reason: 'bad-args' } as const;
const BUSY = { ok: false, reason: 'busy' } as const;
const STILL_RUNNING = { ok: false, reason: 'still-running' } as const;

/** What a call waiting for the git read slot is told: its turn came, its deadline passed, or the loop was disposed. */
type Turn = 'go' | 'late' | 'disposed';

/** The git an outcome says was left running. */
const leftRunning = (outcome: object | undefined): Promise<boolean> | undefined =>
  outcome !== undefined && 'running' in outcome ? (outcome as StillRunning).running : undefined;

/** Operations that refuse every M11 write; a merge refuses unstaging only (design 5.3). */
const BLOCKS_WRITES: ReadonlySet<GitOperation> = new Set(['rebase', 'cherry-pick', 'revert']);
const blocks = (operation: GitOperation, kind: 'stage' | 'unstage' | 'commit'): boolean =>
  BLOCKS_WRITES.has(operation) || (kind === 'unstage' && operation === 'merge');
/** What git's whitespace cleanup leaves empty (git's `isspace` is ASCII). */
const BLANK = /^[\t\n\v\f\r ]*$/;

/** Whether `path` may be written for `kind`, by its entries in the last state and (staging) what is on disk. */
function acceptPath(path: string, entries: readonly GitEntry[], kind: 'stage' | 'unstage', files?: ReadonlyMap<string, FileKind>): boolean {
  if (!isEncryptedRepoPath(path)) return false;
  if (kind === 'unstage') return entries.some((e) => e.kind === 'changed' && e.staged !== undefined);
  const untracked = entries.some((e) => e.kind === 'untracked');
  const changed = entries.find((e) => e.kind === 'changed' && e.unstaged !== undefined);
  if (!untracked && changed === undefined) return false;
  if (files === undefined) return true;
  const kindOnDisk = files.get(path);
  if (kindOnDisk === 'file') return true;
  // An absent path stages its deletion only when git tracks it; `git add` fails on an absent untracked one.
  return kindOnDisk === 'absent' && changed?.kind === 'changed' && (changed.head !== undefined || changed.index !== undefined);
}

/**
 * The paths of the groups whose every path may be written (design 5.3), and the number of paths in the other groups.
 * Staging: an untracked entry or a changed one with an unstaged side; with `files`, also a regular file, or an absent
 * tracked path. Unstaging: a changed entry with a staged side. Conflicts are neither. A pair is written or refused
 * whole, so one side of a rename never moves alone.
 */
export function acceptGroups(
  last: GitStateArgs,
  groups: readonly (readonly string[])[],
  kind: 'stage' | 'unstage',
  files?: ReadonlyMap<string, FileKind>,
): { accepted: string[]; refused: number } {
  const byPath = new Map<string, GitEntry[]>();
  if (last.available) {
    for (const entry of last.entries) {
      const list = byPath.get(entry.path);
      if (list === undefined) byPath.set(entry.path, [entry]);
      else list.push(entry);
    }
  }
  const accepted: string[] = [];
  let refused = 0;
  for (const group of groups) {
    if (group.every((path) => acceptPath(path, byPath.get(path) ?? [], kind, files))) accepted.push(...group);
    else refused += group.length;
  }
  return { accepted, refused };
}

function stateLine(state: GitStateArgs): string {
  if (!state.available) return `git unavailable: ${state.reason}`;
  const conflicts = state.entries.filter((e) => e.kind === 'unmerged').length;
  return `git state #${state.seq}: entries=${state.entries.length} conflicts=${conflicts} op=${state.operation} truncated=${state.truncated}`;
}

/** The encrypted paths that are conflicts in `state`. */
function conflictPaths(state: GitStateArgs): Set<string> {
  const paths = new Set<string>();
  if (state.available) for (const entry of state.entries) if (entry.kind === 'unmerged') paths.add(entry.path);
  return paths;
}

export class GitLoop {
  readonly #deps: GitLoopDeps;
  readonly #setTimeout: typeof setTimeout;
  readonly #clearTimeout: typeof clearTimeout;
  readonly #now: () => number;

  #ctx: GitContext | undefined;
  /** A reason that does not change within the session; once it was delivered the loop does nothing more. */
  #final: GitUnavailableReason | undefined;
  #finalDelivered = false;
  #seq = 0;
  /**
   * The last state handed to `send`: what the container may hold. Set before the send settles, since the container
   * may ask for objects while it handles the state.
   */
  #last: GitStateArgs | undefined;
  #started = false;
  #disposed = false;
  #reading = false;
  /** The quiet timer fired during a read: read once more right after it. */
  #readAgain = false;
  /** When the first change not yet covered by a read came in. */
  #pendingSince: number | undefined;
  #timer: Timer | undefined;
  #retryTimer: Timer | undefined;
  /** One timed retry per run of failed sends; a delivered state arms it again. */
  #retryArmed = true;
  /** One host git write at a time: `markResolved`, `stage`, `unstage`, `commit` (design 5.9); until its git has exited. */
  #writing = false;
  /** A `readBlobs` is in flight; at most one at a time. */
  #readingBlobs = false;
  /** Calls waiting for the git read, first in first out. */
  readonly #blobQueue: Array<(turn: Turn) => void> = [];

  constructor(deps: GitLoopDeps) {
    this.#deps = deps;
    this.#setTimeout = deps.setTimeout ?? setTimeout;
    this.#clearTimeout = deps.clearTimeout ?? clearTimeout;
    this.#now = deps.now ?? (() => performance.now());
  }

  /** Opens git and reads and sends the first state now. */
  start(): void {
    if (this.#started || this.#disposed) return;
    this.#started = true;
    void this.#read();
  }

  /** Something changed (work tree or git directory): read again after the quiet time, at most `GIT_MAX_WAIT_MS` later. */
  trigger(): void {
    if (!this.#started || this.#disposed || this.#finalDelivered) return;
    const now = this.#now();
    this.#pendingSince ??= now;
    if (this.#timer !== undefined) this.#clearTimeout(this.#timer);
    const delay = Math.max(0, Math.min(GIT_QUIET_MS, this.#pendingSince + GIT_MAX_WAIT_MS - now));
    this.#timer = this.#setTimeout(() => this.#fire(), delay);
  }

  /** Whether the first state is still to come: no command has anything to work on yet, and the session goes on. */
  get starting(): boolean {
    return !this.#disposed && this.#last === undefined;
  }

  /** At the end of the session. Waits for no git: a call still running finds the loop disposed when it ends. */
  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== undefined) this.#clearTimeout(this.#timer);
    if (this.#retryTimer !== undefined) this.#clearTimeout(this.#retryTimer);
    this.#timer = undefined;
    this.#retryTimer = undefined;
    this.#ctx = undefined;
    this.#last = undefined;
    for (const wake of this.#blobQueue.splice(0)) wake('disposed');
  }

  /** The open context for one command: every git call it makes ends, or is left running, at `deadline`. */
  #contextUntil(deadline: number): GitContext | undefined {
    return this.#ctx === undefined ? undefined : { ...this.#ctx, deadline };
  }

  /** Waits for the one git read slot, at most until `deadline`. `undefined` when the queue is full. */
  #takeBlobSlot(deadline: number): Promise<Turn> | undefined {
    if (!this.#readingBlobs) {
      this.#readingBlobs = true;
      return Promise.resolve('go');
    }
    if (this.#blobQueue.length >= MAX_QUEUED_READS) return undefined;
    return new Promise<Turn>((done) => {
      const wake = (turn: Turn): void => {
        this.#clearTimeout(timer);
        done(turn);
      };
      const timer = this.#setTimeout(() => {
        this.#blobQueue.splice(this.#blobQueue.indexOf(wake), 1);
        done('late');
      }, Math.max(0, deadline - this.#now()));
      this.#blobQueue.push(wake);
    });
  }

  /** Hands the slot to the next waiting call, or frees it. */
  #releaseBlobSlot(): void {
    const next = this.#blobQueue.shift();
    if (next !== undefined) next('go');
    else this.#readingBlobs = false;
  }

  #fire(): void {
    this.#timer = undefined;
    if (this.#disposed) return;
    if (this.#reading) {
      this.#readAgain = true;
      return;
    }
    void this.#read();
  }

  async #read(): Promise<void> {
    if (this.#disposed || this.#finalDelivered) return;
    this.#reading = true;
    // This read sees every change so far, including one a pending retry was for.
    this.#pendingSince = undefined;
    if (this.#timer !== undefined) this.#clearTimeout(this.#timer);
    if (this.#retryTimer !== undefined) this.#clearTimeout(this.#retryTimer);
    this.#timer = undefined;
    this.#retryTimer = undefined;
    try {
      await this.#readAndSend();
    } finally {
      this.#reading = false;
    }
    if (this.#readAgain && !this.#disposed) {
      this.#readAgain = false;
      void this.#read();
    }
  }

  async #readAndSend(): Promise<void> {
    const state = await this.#nextState();
    if (state === undefined || this.#disposed) return;
    this.#deps.log(stateLine(state));
    this.#last = state;
    try {
      await this.#deps.send(state);
    } catch (err) {
      if (this.#disposed) return;
      this.#deps.log(`git state #${state.seq}: send failed: ${safeErrorName(err)}`);
      if (this.#retryArmed) {
        this.#retryArmed = false;
        this.#retryTimer = this.#setTimeout(() => {
          this.#retryTimer = undefined;
          this.trigger();
        }, GIT_RETRY_MS);
      }
      return;
    }
    this.#retryArmed = true;
    if (this.#final !== undefined) this.#finalDelivered = true;
  }

  /** The state to send next; undefined when the loop was disposed meanwhile. */
  async #nextState(): Promise<GitStateArgs | undefined> {
    if (this.#final !== undefined) return { seq: ++this.#seq, available: false, reason: this.#final };
    let ctx = this.#ctx;
    if (ctx === undefined) {
      let opened: GitContext | { unavailable: GitUnavailableReason };
      try {
        opened = await this.#deps.open();
      } catch {
        opened = { unavailable: 'failed' };
      }
      if (this.#disposed) return undefined;
      if ('unavailable' in opened) {
        // `failed` may pass (a timeout, a lock); the next change opens again.
        if (opened.unavailable !== 'failed') this.#final = opened.unavailable;
        return { seq: ++this.#seq, available: false, reason: opened.unavailable };
      }
      ctx = opened;
      this.#ctx = ctx;
    }
    const seq = ++this.#seq;
    try {
      return await this.#deps.readState(ctx, seq);
    } catch {
      return { seq, available: false, reason: 'failed' };
    }
  }

  /**
   * Runs `run` in the one git slot `readObjects` uses (M9 history commands): up to `MAX_QUEUED_READS` calls wait their
   * turn in order, and a call past that, or one whose turn has not come within `READ_DEADLINE_MS`, is `busy` without
   * git. `not-ready` before the first state was handed to the container. `no-session` once the loop is disposed, also
   * when that happens while `run` runs (its result is dropped).
   * `unavailable` with M4's reason while git cannot be opened. Whatever `run` throws is thrown.
   */
  async withGit<T>(run: (ctx: GitContext) => Promise<T>): Promise<T | 'no-session' | 'not-ready' | 'busy' | { unavailable: GitUnavailableReason }> {
    if (this.starting) return 'not-ready';
    if (this.#disposed) return 'no-session';
    if (this.#final !== undefined) return { unavailable: this.#final };
    const deadline = this.#now() + READ_DEADLINE_MS;
    const slot = this.#takeBlobSlot(deadline);
    if (slot === undefined) return 'busy';
    const turn = await slot;
    if (turn !== 'go') return turn === 'late' ? 'busy' : 'no-session';
    try {
      const last = this.#last;
      if (this.#disposed || last === undefined) return 'no-session';
      const ctx = this.#contextUntil(deadline);
      // Not open (the last open failed and may pass): the reason the container was told.
      if (ctx === undefined) return { unavailable: this.#final ?? (last.available ? 'failed' : last.reason) };
      const value = await run(ctx);
      return this.#disposed ? 'no-session' : value;
    } finally {
      this.#releaseBlobSlot();
    }
  }

  /**
   * `UI_GIT.readObjects`: base64 ciphertext of blob ids in the last state or handed out by a history result
   * (`extraAllowed`); any other id is `unknown`. One git read at a time; up to `MAX_QUEUED_READS` calls wait their turn
   * in order, and a call past that, or one whose turn has not come within `READ_DEADLINE_MS`, fails without git.
   */
  async readObjects(raw: unknown): Promise<ReadObjectsResult> {
    const last = this.#last;
    if (this.#disposed || last === undefined) return NO_SESSION;
    const args = parseReadObjectsArgs(raw);
    if (args === undefined) return BAD_ARGS;
    const inState = allowedObjectIds(last);
    const extra = this.#deps.extraAllowed;
    // Decided once per call: the answer below and the ids given to git agree.
    const allowed = new Set(args.ids.filter((id) => inState.has(id) || extra?.(id) === true));
    // Filter before git: `readBlobs` reads any blob of the repository.
    const wanted = args.ids.filter((id) => allowed.has(id));
    if (wanted.length === 0) return this.#answerObjects(args.ids, allowed, new Map());

    const deadline = this.#now() + READ_DEADLINE_MS;
    const slot = this.#takeBlobSlot(deadline);
    if (slot === undefined) return { ok: false, reason: 'failed' };
    const turn = await slot;
    if (turn !== 'go') return turn === 'late' ? { ok: false, reason: 'failed' } : NO_SESSION;
    try {
      const ctx = this.#contextUntil(deadline);
      if (this.#disposed || ctx === undefined) return NO_SESSION;
      let blobs: Map<string, Buffer | 'too-large' | 'missing'>;
      try {
        blobs = await this.#deps.readBlobs(ctx, wanted);
      } catch (err) {
        this.#deps.log(`git readObjects: requested=${args.ids.length} served=0 failed: ${safeErrorName(err)}`);
        return { ok: false, reason: 'failed' };
      }
      // The session ended while git read: no ciphertext goes out.
      if (this.#disposed) return NO_SESSION;
      // Still holding the slot: the base64 copies count toward the one read in flight.
      return this.#answerObjects(args.ids, allowed, blobs);
    } finally {
      this.#releaseBlobSlot();
    }
  }

  #answerObjects(ids: string[], allowed: ReadonlySet<string>, blobs: Map<string, Buffer | 'too-large' | 'missing'>): ReadObjectsResult {
    let served = 0;
    const objects = ids.map((id) => {
      if (!allowed.has(id)) return { id, error: 'unknown' as const };
      const blob = blobs.get(id);
      if (blob === 'too-large') return { id, error: 'too-large' as const };
      if (blob === undefined || blob === 'missing') return { id, error: 'missing' as const };
      served++;
      return { id, data: blob.toString('base64') };
    });
    this.#deps.log(`git readObjects: requested=${ids.length} served=${served}`);
    return { ok: true, objects };
  }

  /** Frees the write slot: at once, or when `git` was left running once it has exited, and then the state is read again. */
  #freeWriteSlot(name: WriteName, git: Promise<boolean> | undefined): void {
    if (git === undefined) {
      this.#writing = false;
      return;
    }
    void git.then((done) => {
      this.#writing = false;
      if (this.#disposed) return;
      this.#deps.log(`git ${name}: ended after the limit: ${done ? 'done' : 'failed'}`);
      this.trigger();
    });
  }

  /** The answer of a write whose git was left running. The state is read when that git ends (`#freeWriteSlot`). */
  #stillRunning(name: WriteName): typeof STILL_RUNNING {
    this.#deps.log(`git ${name}: still-running`);
    // The notice speaks of the list; after the end of the session there is none.
    if (!this.#disposed) this.#deps.notifyWrite(STILL_RUNNING_NOTICE);
    return STILL_RUNNING;
  }

  /**
   * `UI_GIT.markResolved`: `git add` of the encrypted paths that are conflicts in the last state and that git still
   * lists as unmerged; the rest are `refused`. One call at a time. Every call that gets this far is notified (L5), and the
   * state is read again afterwards.
   */
  async markResolved(raw: unknown): Promise<MarkResolvedResult> {
    const last = this.#last;
    if (this.#disposed || last === undefined) return NO_SESSION;
    const args = parseMarkResolvedArgs(raw);
    if (args === undefined) return BAD_ARGS;
    if (this.#writing) return BUSY;
    this.#writing = true;
    let counts: ResolvedCounts | StillRunning | undefined;
    try {
      counts = await this.#resolve(last, args);
    } finally {
      this.#freeWriteSlot('markResolved', leftRunning(counts));
    }
    if (counts === undefined) return NO_SESSION;
    if ('running' in counts) return this.#stillRunning('markResolved');
    this.#deps.log(`git markResolved: resolved=${counts.resolved} failed=${counts.failed} refused=${counts.refused}`);
    this.#deps.notifyResolved(counts);
    // The index changed, or the container's view is out of date: either way it gets a fresh state.
    this.trigger();
    return { ok: true, ...counts };
  }

  /** Undefined when the loop was disposed before anything was staged. */
  async #resolve(last: GitStateArgs, args: { paths: string[]; refused: number }): Promise<ResolvedCounts | StillRunning | undefined> {
    const conflicts = conflictPaths(last);
    const candidates = args.paths.filter((path) => conflicts.has(path));
    let refused = args.refused + args.paths.length - candidates.length;
    if (candidates.length === 0) return { resolved: 0, failed: 0, refused };
    const ctx = this.#contextUntil(this.#now() + WRITE_DEADLINE_MS);
    if (ctx === undefined) return { resolved: 0, failed: candidates.length, refused };
    let still: Set<string>;
    try {
      still = await this.#deps.stillUnmerged(ctx, candidates);
    } catch {
      return { resolved: 0, failed: candidates.length, refused };
    }
    if (this.#disposed) return undefined;
    const toAdd = candidates.filter((path) => still.has(path));
    refused += candidates.length - toAdd.length;
    if (toAdd.length === 0) return { resolved: 0, failed: 0, refused };
    let add: { ok: boolean } | StillRunning;
    try {
      add = await this.#deps.addPaths(ctx, toAdd);
    } catch {
      add = { ok: false };
    }
    if ('running' in add) return add;
    // One atomic add: either all of them were staged or none.
    return add.ok ? { resolved: toAdd.length, failed: 0, refused } : { resolved: 0, failed: toAdd.length, refused };
  }

  /** `UI_GIT.stage` (M11): see `acceptGroups`; one atomic `git add`. */
  async stage(raw: unknown): Promise<StageResult> {
    const result = await this.#pathWrite(raw, 'stage');
    return 'reason' in result ? { ok: false, reason: result.reason } : { ok: true, staged: result.done, failed: result.failed, refused: result.refused };
  }

  /** `UI_GIT.unstage` (M11): see `acceptGroups`; one atomic `restore --staged` (or `rm --cached` before the first commit). */
  async unstage(raw: unknown): Promise<UnstageResult> {
    const result = await this.#pathWrite(raw, 'unstage');
    return 'reason' in result ? { ok: false, reason: result.reason } : { ok: true, unstaged: result.done, failed: result.failed, refused: result.refused };
  }

  async #pathWrite(raw: unknown, kind: 'stage' | 'unstage'): Promise<WriteCounts | { reason: WriteRefusal }> {
    const last = this.#last;
    if (this.#disposed || last === undefined) return { reason: 'no-session' };
    const args = parsePathGroupsArgs(raw);
    if (args === undefined) return { reason: 'bad-args' };
    if (this.#writing) return { reason: 'busy' };
    this.#writing = true;
    let outcome: WriteCounts | PathRefusal | StillRunning | undefined;
    try {
      outcome = await this.#writePaths(last, args.groups, kind);
    } finally {
      this.#freeWriteSlot(kind, leftRunning(outcome));
    }
    if (outcome === undefined) return { reason: 'no-session' };
    if ('running' in outcome) return this.#stillRunning(kind);
    if ('reason' in outcome) {
      // A write that threw was logged with its error name already.
      if (outcome.logged !== true) this.#deps.log(`git ${kind}: ${outcome.reason}`);
      // Like markResolved and commit: every call past the busy check that did nothing is told (design 5.3).
      this.#deps.notifyWrite(pathRefusalNotice(kind, outcome.reason));
    } else {
      this.#deps.log(`git ${kind}: done=${outcome.done} failed=${outcome.failed} refused=${outcome.refused}`);
      const notice = stageNotice(kind, outcome);
      if (notice !== undefined) this.#deps.notifyWrite(notice);
    }
    // The index changed, or the container's view is out of date: either way it gets a fresh state.
    this.trigger();
    return 'reason' in outcome ? { reason: outcome.reason } : outcome;
  }

  /** Undefined when the loop was disposed before git wrote. */
  async #writePaths(last: GitStateArgs, groups: string[][], kind: 'stage' | 'unstage'): Promise<WriteCounts | PathRefusal | StillRunning | undefined> {
    if (last.available && blocks(last.operation, kind)) return { reason: 'operation' };
    let { accepted, refused } = acceptGroups(last, groups, kind);
    if (accepted.length === 0) return { done: 0, failed: 0, refused };
    const ctx = this.#contextUntil(this.#now() + WRITE_DEADLINE_MS);
    if (ctx === undefined) return { reason: 'failed' };
    try {
      if (kind === 'stage') {
        const files = await this.#deps.fileKinds(ctx, accepted);
        if (this.#disposed) return undefined;
        ({ accepted, refused } = acceptGroups(last, groups, kind, files));
        if (accepted.length === 0) return { done: 0, failed: 0, refused };
      }
      const head = kind === 'unstage' ? await this.#deps.hasHead(ctx) : true;
      if (this.#disposed) return undefined;
      // Last, right before git writes: an operation started on the host after the last state refuses too.
      const operation = await this.#deps.readOperation(ctx);
      if (this.#disposed) return undefined;
      if (operation === undefined) return { reason: 'failed' };
      if (blocks(operation, kind)) return { reason: 'operation' };
      const write = kind === 'stage' ? await this.#deps.stagePaths(ctx, accepted) : await this.#deps.unstagePaths(ctx, accepted, head);
      if ('running' in write) return write;
      // All or none (S1).
      return write.ok ? { done: accepted.length, failed: 0, refused } : { done: 0, failed: accepted.length, refused };
    } catch (err) {
      this.#deps.log(`git ${kind}: failed: ${safeErrorName(err)}`);
      return { reason: 'failed', logged: true };
    }
  }

  /**
   * `UI_GIT.commit` (M11): the checks of design 5.3 in order, then `git commit` with the message on standard input. A
   * merge commits without staged changes, and with a blank message uses git's merge message. Every call past the
   * argument check is notified.
   */
  async commit(raw: unknown): Promise<CommitResult> {
    const last = this.#last;
    if (this.#disposed || last === undefined) return NO_SESSION;
    const args = parseCommitArgs(raw);
    if (args === undefined) return BAD_ARGS;
    // A blank message is only for concluding a merge.
    if (BLANK.test(args.message) && !(last.available && last.operation === 'merge')) return BAD_ARGS;
    if (this.#writing) return BUSY;
    this.#writing = true;
    let outcome: { result: CommitResult; files: number; logged?: true } | StillRunning | undefined;
    try {
      outcome = await this.#commit(last, args);
    } finally {
      this.#freeWriteSlot('commit', leftRunning(outcome));
    }
    if (outcome === undefined) return NO_SESSION;
    if ('running' in outcome) return this.#stillRunning('commit');
    const { result, files } = outcome;
    // A commit that threw was logged with its error name already.
    if (outcome.logged !== true) this.#deps.log(result.ok ? `git commit: ok files=${files} detached=${result.detached}` : `git commit: ${result.reason}`);
    this.#deps.notifyWrite(commitNotice(result, files));
    this.trigger();
    return result;
  }

  /** Undefined when the loop was disposed before `git commit`. */
  async #commit(last: GitStateArgs, args: CommitArgs): Promise<{ result: CommitResult; files: number; logged?: true } | StillRunning | undefined> {
    const refuse = (reason: CommitRefusal) => ({ result: { ok: false, reason } as const, files: 0 });
    if (!last.available) return refuse('failed');
    if (last.truncated) return refuse('too-many');
    if (blocks(last.operation, 'commit')) return refuse('operation');
    const ctx = this.#contextUntil(this.#now() + WRITE_DEADLINE_MS);
    if (ctx === undefined) return refuse('failed');
    try {
      if (!(await this.#deps.commitIdentity(ctx))) return refuse('no-identity');
      if (this.#disposed) return undefined;
      if (await this.#deps.signingOn(ctx)) return refuse('signing');
      if (this.#disposed) return undefined;
      const head = await this.#deps.hasHead(ctx);
      if (this.#disposed) return undefined;
      // Last, right before `git commit`: the operation and the whole index, read fresh.
      const operation = await this.#deps.readOperation(ctx);
      if (this.#disposed) return undefined;
      if (operation === undefined) return refuse('failed');
      if (blocks(operation, 'commit')) return refuse('operation');
      const changes = await this.#deps.readIndexChanges(ctx, head);
      if (this.#disposed) return undefined;
      if (changes.conflicts) return refuse('conflicts');
      if (changes.hidden > 0) return refuse('hidden');
      if (changes.rows.length === 0 && operation !== 'merge') return refuse('nothing-staged');
      if (stagedDigest(changes.rows) !== args.digest) return refuse('changed');
      const blank = BLANK.test(args.message);
      // The merge was concluded on the host since the last state: a blank message has nothing to stand for.
      if (blank && operation !== 'merge') return refuse('bad-args');
      const done = await this.#deps.commitIndex(ctx, args.message, blank);
      if ('running' in done) return done;
      return done.ok ? { result: done, files: changes.rows.length } : refuse('failed');
    } catch (err) {
      this.#deps.log(`git commit: failed: ${safeErrorName(err)}`);
      return { ...refuse('failed'), logged: true };
    }
  }
}

type WriteName = 'markResolved' | 'stage' | 'unstage' | 'commit';

const HOST_BUSY_HINT = '호스트 git이 저장소를 쓰는 중이면 잠시 뒤 다시 하세요.';

/** For every write command whose git was left running at the deadline: what it did is not known yet. */
export const STILL_RUNNING_NOTICE: WriteNotice = {
  id: 'gitWriteStillRunning',
  severity: 'warn',
  text:
    'SchrodingerBuild: 호스트 git이 제한 시간 안에 끝나지 않아 그대로 두었습니다. 요청한 일이 되었는지는 아직 모릅니다. ' +
    'git이 끝나면 목록을 다시 읽으니 그때 확인하세요. 그때까지 컨테이너 창의 다른 git 쓰기는 하지 않습니다.',
};

/** A stage or unstage that did nothing; `logged`: a throw already logged with its error name. */
type PathRefusal = { reason: WriteRefusal; logged?: true };

const PATH_REFUSAL_TEXT: Record<'stage' | 'unstage', Record<Exclude<WriteRefusal, 'still-running'>, string>> = {
  stage: {
    'no-session': '편집 세션이 없습니다.',
    'bad-args': '요청의 형식이 맞지 않습니다.',
    busy: '다른 git 쓰기가 진행 중입니다. 잠시 뒤 다시 하세요.',
    operation: '호스트 git이 rebase, cherry-pick 또는 revert 중입니다. 호스트에서 마치세요.',
    failed: HOST_BUSY_HINT,
  },
  unstage: {
    'no-session': '편집 세션이 없습니다.',
    'bad-args': '요청의 형식이 맞지 않습니다.',
    busy: '다른 git 쓰기가 진행 중입니다. 잠시 뒤 다시 하세요.',
    operation: '호스트 git이 병합, rebase, cherry-pick 또는 revert 중입니다. 호스트에서 마치세요.',
    failed: HOST_BUSY_HINT,
  },
};

/** The notification for a stage or unstage call that did nothing: the reason only. */
export function pathRefusalNotice(kind: 'stage' | 'unstage', reason: WriteRefusal): WriteNotice {
  if (reason === 'still-running') return STILL_RUNNING_NOTICE;
  const what = kind === 'stage' ? '스테이징하지' : '스테이징에서 빼지';
  return { id: 'gitStageIncomplete', severity: 'warn', text: `SchrodingerBuild: 컨테이너 창의 요청을 ${what} 못했습니다. ${PATH_REFUSAL_TEXT[kind][reason]}` };
}

/** The notification for one stage or unstage call, only when something was not done (design 5.3). Counts only. */
export function stageNotice(kind: 'stage' | 'unstage', counts: WriteCounts): WriteNotice | undefined {
  if (counts.failed === 0 && counts.refused === 0) return undefined;
  const [what, done] = kind === 'stage' ? ['스테이징하지', '스테이징함'] : ['스테이징에서 빼지', '뺌'];
  const hint = counts.failed > 0 ? HOST_BUSY_HINT : '목록이 바뀌었거나 컨테이너 창에서 다룰 수 없는 항목입니다.';
  return {
    id: 'gitStageIncomplete',
    severity: 'warn',
    text:
      `SchrodingerBuild: 컨테이너 창의 요청 중 경로 ${counts.failed + counts.refused}개를 ${what} 못했습니다` +
      `(${done} ${counts.done}개, 실패 ${counts.failed}개, 건너뜀 ${counts.refused}개). ${hint}`,
  };
}

const COMMIT_REFUSAL_TEXT: Record<Exclude<CommitRefusal, 'still-running'>, string> = {
  'no-session': '편집 세션이 없습니다.',
  'bad-args': '커밋 메시지가 비었습니다.',
  busy: '다른 git 쓰기가 진행 중입니다. 잠시 뒤 다시 하세요.',
  'too-many': '변경이 많아 목록이 잘렸습니다. 호스트에서 커밋하세요.',
  operation: '호스트 git이 rebase, cherry-pick 또는 revert 중입니다. 호스트에서 마치세요.',
  conflicts: '해결하지 않은 충돌이 있습니다.',
  hidden: '컨테이너 창에 보이지 않는 스테이징 항목(링크, 하위 모듈, 평문 이름의 파일)이 있습니다. 호스트에서 커밋하세요.',
  'nothing-staged': '스테이징된 변경이 없습니다.',
  changed: '스테이징된 변경이 화면에 보인 것과 다릅니다. 목록이 새로 고쳐진 뒤 다시 하세요.',
  'no-identity': '호스트 git에 작성자(user.name, user.email)가 정해져 있지 않습니다. 호스트에서 설정하세요.',
  signing: '호스트 git 설정이 커밋 서명을 켜 두었습니다. 서명 커밋은 호스트에서 하세요.',
  failed: `호스트 git이 커밋하지 못했습니다. ${HOST_BUSY_HINT}`,
};

/**
 * The notification for one commit call (design 5.3): the short id and the number of staged files, or the reason.
 * Never the message, a path or an email address.
 */
export function commitNotice(result: CommitResult, files: number): WriteNotice {
  if (!result.ok) {
    if (result.reason === 'still-running') return STILL_RUNNING_NOTICE;
    return { id: 'gitCommitFailed', severity: 'warn', text: `SchrodingerBuild: 컨테이너 창의 요청을 커밋하지 못했습니다. ${COMMIT_REFUSAL_TEXT[result.reason]}` };
  }
  const detached = result.detached
    ? ' 브랜치가 아닌 HEAD(분리됨)에 커밋했습니다. 호스트에서 브랜치를 만들지 않으면 이 커밋을 잃을 수 있습니다.'
    : '';
  return {
    id: 'gitCommitted',
    severity: result.detached ? 'warn' : 'info',
    text: `SchrodingerBuild: 컨테이너 창의 요청으로 커밋했습니다: ${result.commit.slice(0, 7)}, 파일 ${files}개. push는 호스트에서 하세요.${detached}`,
  };
}

/** The notification for one `markResolved` call, shown in the container window. Counts only. */
export function resolvedNotice(counts: ResolvedCounts): { id: MessageId; severity: 'info' | 'warn'; text: string } {
  if (counts.failed === 0) {
    return {
      id: 'gitMarkResolved',
      severity: 'info',
      text:
        `SchrodingerBuild: 컨테이너 창의 요청으로 충돌 파일 ${counts.resolved}개를 해결됨으로 표시했습니다(호스트 git add). ` +
        `더 이상 충돌이 아니어서 건너뛴 것 ${counts.refused}개. 병합 커밋은 컨테이너 창이나 호스트에서 하세요.`,
    };
  }
  return {
    id: 'gitMarkResolveFailed',
    severity: 'warn',
    text:
      `SchrodingerBuild: 충돌 파일 ${counts.failed}개를 해결됨으로 표시하지 못했습니다(표시함 ${counts.resolved}개, 건너뜀 ${counts.refused}개). ` +
      '호스트 git이 저장소를 쓰는 중이면 잠시 뒤 다시 하세요.',
  };
}
