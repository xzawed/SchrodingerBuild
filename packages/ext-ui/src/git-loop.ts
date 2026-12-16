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
 * - Log lines carry counts, sequence numbers, operation and reason codes, and error names only: never a path, an
 *   object id or an error message.
 */
import {
  type GitStateArgs,
  type GitUnavailableReason,
  type MarkResolvedResult,
  type ReadObjectsResult,
  parseMarkResolvedArgs,
  parseReadObjectsArgs,
} from '@sbuild/ext-protocol';
import { type GitContext, allowedObjectIds } from './host-git.js';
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
  addPaths(ctx: GitContext, paths: readonly string[]): Promise<{ ok: boolean }>;
  send(state: GitStateArgs): Promise<void>;
  notifyResolved(counts: { resolved: number; failed: number; refused: number }): void;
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

type Timer = ReturnType<typeof setTimeout>;

const NO_SESSION = { ok: false, reason: 'no-session' } as const;
const BAD_ARGS = { ok: false, reason: 'bad-args' } as const;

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
  #resolving = false;
  /** A `readBlobs` is in flight; at most one at a time. */
  #readingBlobs = false;
  /** `readObjects` calls waiting for the git read, first in first out; each is told `true` (go) or `false` (disposed). */
  readonly #blobQueue: Array<(go: boolean) => void> = [];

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

  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== undefined) this.#clearTimeout(this.#timer);
    if (this.#retryTimer !== undefined) this.#clearTimeout(this.#retryTimer);
    this.#timer = undefined;
    this.#retryTimer = undefined;
    this.#ctx = undefined;
    this.#last = undefined;
    for (const wake of this.#blobQueue.splice(0)) wake(false);
  }

  /** Waits for the one git read slot. `undefined` when the queue is full, `false` when the loop was disposed. */
  #takeBlobSlot(): Promise<boolean> | undefined {
    if (!this.#readingBlobs) {
      this.#readingBlobs = true;
      return Promise.resolve(true);
    }
    if (this.#blobQueue.length >= MAX_QUEUED_READS) return undefined;
    return new Promise<boolean>((wake) => this.#blobQueue.push(wake));
  }

  /** Hands the slot to the next waiting call, or frees it. */
  #releaseBlobSlot(): void {
    const next = this.#blobQueue.shift();
    if (next !== undefined) next(true);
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
   * turn in order, and a call past that is `busy` without git. `no-session` before the first state was handed to the
   * container and once the loop is disposed, also when that happens while `run` runs (its result is dropped).
   * `unavailable` with M4's reason while git cannot be opened. Whatever `run` throws is thrown.
   */
  async withGit<T>(run: (ctx: GitContext) => Promise<T>): Promise<T | 'no-session' | 'busy' | { unavailable: GitUnavailableReason }> {
    if (this.#disposed || this.#last === undefined) return 'no-session';
    if (this.#final !== undefined) return { unavailable: this.#final };
    const slot = this.#takeBlobSlot();
    if (slot === undefined) return 'busy';
    if (!(await slot)) return 'no-session';
    try {
      const last = this.#last;
      if (this.#disposed || last === undefined) return 'no-session';
      const ctx = this.#ctx;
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
   * in order, and a call past that fails without git.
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

    const slot = this.#takeBlobSlot();
    if (slot === undefined) return { ok: false, reason: 'failed' };
    if (!(await slot)) return NO_SESSION;
    try {
      const ctx = this.#ctx;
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

  /**
   * `UI_GIT.markResolved`: `git add` of the paths that are conflicts in the last state and that git still lists as
   * unmerged; the rest are `refused`. One call at a time. Every call that gets this far is notified (L5), and the
   * state is read again afterwards.
   */
  async markResolved(raw: unknown): Promise<MarkResolvedResult> {
    const last = this.#last;
    if (this.#disposed || last === undefined) return NO_SESSION;
    const args = parseMarkResolvedArgs(raw);
    if (args === undefined) return BAD_ARGS;
    if (this.#resolving) return { ok: false, reason: 'busy' };
    this.#resolving = true;
    let counts: ResolvedCounts | undefined;
    try {
      counts = await this.#resolve(last, args.paths);
    } finally {
      this.#resolving = false;
    }
    if (counts === undefined) return NO_SESSION;
    this.#deps.log(`git markResolved: resolved=${counts.resolved} failed=${counts.failed} refused=${counts.refused}`);
    this.#deps.notifyResolved(counts);
    // The index changed, or the container's view is out of date: either way it gets a fresh state.
    this.trigger();
    return { ok: true, ...counts };
  }

  /** Undefined when the loop was disposed before anything was staged. */
  async #resolve(last: GitStateArgs, paths: string[]): Promise<ResolvedCounts | undefined> {
    const conflicts = conflictPaths(last);
    const candidates = paths.filter((path) => conflicts.has(path));
    let refused = paths.length - candidates.length;
    if (candidates.length === 0) return { resolved: 0, failed: 0, refused };
    const ctx = this.#ctx;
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
    let ok: boolean;
    try {
      ({ ok } = await this.#deps.addPaths(ctx, toAdd));
    } catch {
      ok = false;
    }
    // One atomic add: either all of them were staged or none.
    return ok ? { resolved: toAdd.length, failed: 0, refused } : { resolved: 0, failed: toAdd.length, refused };
  }
}

/** The notification for one `markResolved` call, shown in the container window. Counts only. */
export function resolvedNotice(counts: ResolvedCounts): { id: MessageId; severity: 'info' | 'warn'; text: string } {
  if (counts.failed === 0) {
    return {
      id: 'gitMarkResolved',
      severity: 'info',
      text:
        `SchrodingerBuild: 컨테이너 창의 요청으로 충돌 파일 ${counts.resolved}개를 해결됨으로 표시했습니다(호스트 git add). ` +
        `더 이상 충돌이 아니어서 건너뛴 것 ${counts.refused}개. 병합 커밋은 호스트에서 하세요.`,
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
