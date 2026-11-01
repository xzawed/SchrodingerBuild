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

type Connection = { ok: boolean; failingForMs: number };

export class SessionMonitor {
  readonly #heartbeat: () => Promise<HeartbeatStatus>;
  readonly #clock: MonitorClock;
  readonly #intervalMs: number;
  readonly #unreachableMs: number;

  readonly #statusCbs: ((s: HeartbeatStatus) => void)[] = [];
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
    heartbeat: () => Promise<HeartbeatStatus>;
    clock?: MonitorClock;
    intervalMs?: number;
    unreachableMs?: number;
  }) {
    this.#heartbeat = p.heartbeat;
    this.#clock = p.clock ?? systemClock;
    this.#intervalMs = p.intervalMs ?? 30_000;
    this.#unreachableMs = p.unreachableMs ?? 270_000;
  }

  // obtainedAt: a clock reading taken before the request that produced `first`.
  start(first: HeartbeatStatus, obtainedAt?: number): void {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    this.#armDeadlines(first, obtainedAt ?? this.#clock.now());
    this.#scheduleInterval();
  }

  onStatus(cb: (s: HeartbeatStatus) => void): void {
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
    let status: HeartbeatStatus;
    try {
      status = await this.#heartbeat();
    } catch (err) {
      if (!this.#running) return;
      if (err instanceof ApiError && REVOKED_CODES.has(err.code)) return this.#end('revoked', err.code);
      if (err instanceof ApiError && err.code === EXPIRED_CODE) return this.#end('expired', err.code);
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
  #armDeadlines(status: HeartbeatStatus, requestedAt: number): void {
    const now = this.#clock.now();
    this.#lastSuccessAt = now;
    this.#expiresAt = requestedAt + status.expiresInSec * 1000;
    this.#cancelExpiry?.();
    this.#cancelUnreachable?.();
    this.#cancelExpiry = this.#clock.setTimeout(() => this.#end('expired'), Math.max(0, this.#expiresAt - now));
    this.#cancelUnreachable = this.#clock.setTimeout(() => this.#end('unreachable'), this.#unreachableMs);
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
