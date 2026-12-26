import { ApiError, type HeartbeatStatus } from './server-client.js';

export type EndReason = 'expired' | 'revoked' | 'unreachable';

export interface MonitorClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): () => void;
}

const systemClock: MonitorClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    return () => clearTimeout(handle);
  },
};

const REVOKED_CODES = new Set([
  'EDIT_SESSION_REVOKED',
  'EDIT_SESSION_USER_DISABLED',
  'EDIT_SESSION_NOT_MEMBER',
  'EDIT_SESSION_INVALID',
]);
const EXPIRED_CODE = 'EDIT_SESSION_EXPIRED';

/** What a heartbeat must report: the absolute and the remaining lifetime of what it watches. */
export interface SessionStatus {
  expiresAt: string;
  expiresInSec: number;
}

/** Maps a server error code to the end it means; undefined counts as a failed heartbeat. */
export type EndClassifier = (code: string) => 'revoked' | 'expired' | undefined;

/** The edit-session codes, the default, so sbuild-ui keeps its behavior. */
export const editSessionEnd: EndClassifier = (code) =>
  REVOKED_CODES.has(code) ? 'revoked' : code === EXPIRED_CODE ? 'expired' : undefined;

/** The deploy-credential codes (M14). */
export const deployCredentialEnd: EndClassifier = (code) =>
  code === 'DEPLOY_CREDENTIAL_INVALID' || code === 'DEPLOY_CREDENTIAL_REVOKED'
    ? 'revoked'
    : code === 'DEPLOY_CREDENTIAL_EXPIRED'
      ? 'expired'
      : undefined;

/** The longest delay setTimeout keeps, about 24.8 days: Node fires a longer one after 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

type Connection = { ok: boolean; failingForMs: number };

export class SessionMonitor<S extends SessionStatus = HeartbeatStatus> {
  readonly #heartbeat: () => Promise<S>;
  readonly #clock: MonitorClock;
  readonly #intervalMs: number;
  readonly #unreachableMs: number;
  readonly #classify: EndClassifier;

  readonly #statusCbs: ((s: S) => void)[] = [];
  readonly #connectionCbs: ((c: Connection) => void)[] = [];
  readonly #endCbs: ((reason: EndReason, code?: string) => void)[] = [];

  #running = false;
  #stopped = false;
  #inFlight: Promise<void> | undefined;
  #lastSuccessAt = 0;
  #expiresAt = 0;
  #cancelInterval: (() => void) | undefined;
  #cancelExpiry: (() => void) | undefined;
  #cancelUnreachable: (() => void) | undefined;

  constructor(p: {
    heartbeat: () => Promise<S>;
    clock?: MonitorClock;
    intervalMs?: number;
    unreachableMs?: number;
    classify?: EndClassifier;
  }) {
    this.#heartbeat = p.heartbeat;
    this.#clock = p.clock ?? systemClock;
    this.#intervalMs = p.intervalMs ?? 30_000;
    this.#unreachableMs = p.unreachableMs ?? 270_000;
    this.#classify = p.classify ?? editSessionEnd;
  }

  // obtainedAt: a clock reading taken before the request that produced `first`.
  start(first: S, obtainedAt?: number): void {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    this.#armDeadlines(first, obtainedAt ?? this.#clock.now());
    this.#scheduleInterval();
  }

  onStatus(cb: (s: S) => void): void {
    this.#statusCbs.push(cb);
  }

  onConnection(cb: (c: Connection) => void): void {
    this.#connectionCbs.push(cb);
  }

  onEnd(cb: (reason: EndReason, code?: string) => void): void {
    this.#endCbs.push(cb);
  }

  remainingSec(): number {
    if (!this.#running) return 0;
    return Math.max(0, Math.ceil((this.#expiresAt - this.#clock.now()) / 1000));
  }

  tick(): Promise<void> {
    if (!this.#running) return Promise.resolve();
    this.#inFlight ??= this.#beat().finally(() => {
      this.#inFlight = undefined;
    });
    return this.#inFlight;
  }

  stop(): void {
    this.#running = false;
    this.#stopped = true;
    this.#cancelTimers();
  }

  async #beat(): Promise<void> {
    const startedAt = this.#clock.now();
    let status: S;
    try {
      status = await this.#heartbeat();
    } catch (err) {
      if (!this.#running) return;
      const end = err instanceof ApiError ? this.#classify(err.code) : undefined;
      if (end !== undefined) return this.#end(end, (err as ApiError).code);
      this.#emit(this.#connectionCbs, { ok: false, failingForMs: this.#clock.now() - this.#lastSuccessAt });
      return;
    }
    if (!this.#running) return;
    this.#armDeadlines(status, startedAt);
    this.#emit(this.#statusCbs, status);
    this.#emit(this.#connectionCbs, { ok: true, failingForMs: 0 });
  }

  // Deadlines are timers of their own, so a heartbeat that never settles cannot postpone them.
  // Expiry counts from the request start: the server measured expiresInSec somewhere after it,
  // so the local deadline can only come early, never late.
  #armDeadlines(status: S, requestedAt: number): void {
    const now = this.#clock.now();
    this.#lastSuccessAt = now;
    this.#expiresAt = requestedAt + status.expiresInSec * 1000;
    this.#cancelExpiry?.();
    this.#cancelUnreachable?.();
    this.#cancelExpiry = this.#armAt(this.#expiresAt, () => this.#end('expired'));
    this.#cancelUnreachable = this.#armAt(now + this.#unreachableMs, () => this.#end('unreachable'));
  }

  // A deadline further away than one timer can reach is armed in steps.
  #armAt(at: number, fire: () => void): () => void {
    let cancel: () => void;
    const arm = (): void => {
      const left = Math.max(0, at - this.#clock.now());
      cancel = left > MAX_TIMER_MS ? this.#clock.setTimeout(arm, MAX_TIMER_MS) : this.#clock.setTimeout(fire, left);
    };
    arm();
    return () => cancel();
  }

  #scheduleInterval(): void {
    this.#cancelInterval = this.#clock.setTimeout(() => {
      if (!this.#running) return;
      this.#scheduleInterval();
      void this.tick();
    }, this.#intervalMs);
  }

  #end(reason: EndReason, code?: string): void {
    if (!this.#running) return;
    this.stop();
    for (const cb of this.#endCbs) {
      try {
        cb(reason, code);
      } catch {
        // A subscriber's failure must not reach the timers or skip the other subscribers.
      }
    }
  }

  #emit<T>(cbs: ((v: T) => void)[], value: T): void {
    for (const cb of cbs) {
      // A subscriber may call stop(); nothing is delivered after that.
      if (!this.#running) return;
      try {
        cb(value);
      } catch {
        // Same isolation as #end.
      }
    }
  }

  #cancelTimers(): void {
    this.#cancelInterval?.();
    this.#cancelExpiry?.();
    this.#cancelUnreachable?.();
    this.#cancelInterval = this.#cancelExpiry = this.#cancelUnreachable = undefined;
  }
}
