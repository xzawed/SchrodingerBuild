import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  ApiError,
  MAX_TIMER_MS,
  NetworkError,
  SessionMonitor,
  deployCredentialEnd,
  type EndReason,
  type HeartbeatStatus,
  type MonitorClock,
} from '../src/index.js';

class FakeClock implements MonitorClock {
  t = 0;
  readonly delays: number[] = [];
  #seq = 0;
  #timers: { at: number; seq: number; fn: () => void }[] = [];

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): () => void {
    this.delays.push(ms);
    // Like Node: a delay that does not fit in 32 bits fires after 1 ms.
    const timer = { at: this.t + (ms > 2 ** 31 - 1 ? 1 : ms), seq: this.#seq++, fn };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((x) => x !== timer);
    };
  }

  get pending(): number {
    return this.#timers.length;
  }

  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      const next = this.#timers
        .filter((x) => x.at <= target)
        .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!next) break;
      this.#timers = this.#timers.filter((x) => x !== next);
      this.t = next.at;
      next.fn();
      await settle();
    }
    this.t = target;
    await settle();
  }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

const status = (expiresInSec = 86_400, extra: Partial<HeartbeatStatus> = {}): HeartbeatStatus => ({
  expiresAt: '2026-11-02T00:00:00.000Z',
  expiresInSec,
  activeVersion: 1,
  rekeyRequired: false,
  ...extra,
});

function setup(heartbeat: () => Promise<HeartbeatStatus>) {
  const clock = new FakeClock();
  const hb = vi.fn(heartbeat);
  const monitor = new SessionMonitor({ heartbeat: hb, clock });
  const statuses: HeartbeatStatus[] = [];
  const connections: { ok: boolean; failingForMs: number }[] = [];
  const ends: { reason: EndReason; code?: string; at: number }[] = [];
  monitor.onStatus((s) => statuses.push(s));
  monitor.onConnection((c) => connections.push(c));
  monitor.onEnd((reason, code) => ends.push({ reason, code, at: clock.now() }));
  return { clock, hb, monitor, statuses, connections, ends };
}

describe('SessionMonitor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('heartbeats every 30 s and reports status', async () => {
    let n = 0;
    const m = setup(async () => status(86_400 - 30 * ++n, { activeVersion: n }));
    m.monitor.start(status());
    expect(m.monitor.remainingSec()).toBe(86_400);

    await m.clock.advance(29_999);
    expect(m.hb).not.toHaveBeenCalled();
    await m.clock.advance(1);
    expect(m.hb).toHaveBeenCalledTimes(1);
    expect(m.statuses).toEqual([status(86_370, { activeVersion: 1 })]);
    expect(m.connections).toEqual([{ ok: true, failingForMs: 0 }]);
    expect(m.monitor.remainingSec()).toBe(86_370);

    await m.clock.advance(60_000);
    expect(m.hb).toHaveBeenCalledTimes(3);
    expect(m.statuses.map((s) => s.activeVersion)).toEqual([1, 2, 3]);
    expect(m.monitor.remainingSec()).toBe(86_310);
    expect(m.ends).toEqual([]);

    m.monitor.stop();
    expect(m.clock.pending).toBe(0);
    await m.clock.advance(300_000);
    expect(m.hb).toHaveBeenCalledTimes(3);
    expect(m.ends).toEqual([]);
  });

  test('a revoked code ends with revoked once', async () => {
    for (const code of [
      'EDIT_SESSION_REVOKED',
      'EDIT_SESSION_USER_DISABLED',
      'EDIT_SESSION_NOT_MEMBER',
      'EDIT_SESSION_INVALID',
    ]) {
      const m = setup(async () => {
        throw new ApiError('heartbeat', 401, code);
      });
      m.monitor.start(status());
      await m.clock.advance(30_000);
      expect(m.ends, code).toEqual([{ reason: 'revoked', code, at: 30_000 }]);
      expect(m.clock.pending, code).toBe(0);
      await m.monitor.tick();
      await m.clock.advance(600_000);
      expect(m.ends, code).toHaveLength(1);
      expect(m.hb, code).toHaveBeenCalledTimes(1);
    }
  });

  test('EDIT_SESSION_EXPIRED ends with expired', async () => {
    const m = setup(async () => {
      throw new ApiError('heartbeat', 401, 'EDIT_SESSION_EXPIRED');
    });
    m.monitor.start(status());
    await m.clock.advance(30_000);
    expect(m.ends).toEqual([{ reason: 'expired', code: 'EDIT_SESSION_EXPIRED', at: 30_000 }]);
    await m.clock.advance(600_000);
    expect(m.ends).toHaveLength(1);
  });

  test('the local deadline ends with expired even when the server is unreachable', async () => {
    const m = setup(async () => {
      throw new NetworkError('heartbeat');
    });
    m.monitor.start(status(90));
    await m.clock.advance(89_999);
    expect(m.ends).toEqual([]);
    expect(m.monitor.remainingSec()).toBe(1);
    await m.clock.advance(1);
    expect(m.ends).toEqual([{ reason: 'expired', code: undefined, at: 90_000 }]);
    expect(m.monitor.remainingSec()).toBe(0);
    expect(m.hb).toHaveBeenCalledTimes(2);
    expect(m.clock.pending).toBe(0);
    await m.clock.advance(600_000);
    expect(m.ends).toHaveLength(1);
  });

  test('failures end with unreachable exactly at 270 s after the last success; a success in between resets it', async () => {
    let up = true;
    const m = setup(async () => {
      if (up) return status();
      throw new NetworkError('heartbeat');
    });
    m.monitor.start(status());
    await m.clock.advance(30_000); // success at 30 s
    up = false;
    await m.clock.advance(60_000); // failures at 60 s, 90 s
    expect(m.connections).toEqual([
      { ok: true, failingForMs: 0 },
      { ok: false, failingForMs: 30_000 },
      { ok: false, failingForMs: 60_000 },
    ]);
    up = true;
    await m.clock.advance(30_000); // success at 120 s
    up = false;

    await m.clock.advance(269_999);
    expect(m.ends).toEqual([]);
    expect(m.connections.at(-1)).toEqual({ ok: false, failingForMs: 240_000 });
    await m.clock.advance(1);
    expect(m.ends).toEqual([{ reason: 'unreachable', code: undefined, at: 390_000 }]);
    expect(m.clock.pending).toBe(0);
    await m.clock.advance(600_000);
    expect(m.ends).toHaveLength(1);
  });

  test('the expiry deadline counts from when the heartbeat started, not when it answered', async () => {
    let release!: (s: HeartbeatStatus) => void;
    let calls = 0;
    const m = setup(() => {
      if (++calls === 1) return new Promise<HeartbeatStatus>((r) => (release = r));
      return Promise.reject(new NetworkError('heartbeat'));
    });
    m.monitor.start(status());
    await m.clock.advance(30_000); // started at 30 s
    await m.clock.advance(10_000);
    release(status(100)); // answered at 40 s
    await settle();
    expect(m.statuses).toEqual([status(100)]);
    expect(m.monitor.remainingSec()).toBe(90);
    await m.clock.advance(89_999);
    expect(m.ends).toEqual([]);
    await m.clock.advance(1);
    expect(m.ends).toEqual([{ reason: 'expired', code: undefined, at: 130_000 }]);
  });

  test('a throwing subscriber does not stop the timers or the other subscribers', async () => {
    let n = 0;
    const m = setup(async () => {
      if (++n <= 2) return status();
      throw new ApiError('heartbeat', 401, 'EDIT_SESSION_REVOKED');
    });
    const fresh = new SessionMonitor({ heartbeat: m.hb, clock: m.clock });
    const seen: string[] = [];
    fresh.onStatus(() => {
      throw new Error('subscriber failed');
    });
    fresh.onStatus(() => seen.push('status'));
    fresh.onConnection(() => {
      throw new Error('subscriber failed');
    });
    fresh.onConnection((c) => seen.push(`connection:${c.ok}`));
    fresh.onEnd(() => {
      throw new Error('subscriber failed');
    });
    fresh.onEnd((reason, code) => seen.push(`end:${reason}:${code}`));
    fresh.start(status());
    await m.clock.advance(30_000);
    await m.clock.advance(30_000);
    expect(m.hb).toHaveBeenCalledTimes(2);
    await m.clock.advance(30_000);
    expect(seen).toEqual([
      'status',
      'connection:true',
      'status',
      'connection:true',
      'end:revoked:EDIT_SESSION_REVOKED',
    ]);
    expect(m.clock.pending).toBe(0);
  });

  test('start counts expiry from obtainedAt when given', async () => {
    const m = setup(() => Promise.reject(new NetworkError('heartbeat')));
    m.clock.t = 10_000;
    m.monitor.start(status(100), 0);
    expect(m.monitor.remainingSec()).toBe(90);
    await m.clock.advance(89_999);
    expect(m.ends).toEqual([]);
    await m.clock.advance(1);
    expect(m.ends).toEqual([{ reason: 'expired', code: undefined, at: 100_000 }]);

    const late = setup(() => Promise.reject(new NetworkError('heartbeat')));
    late.clock.t = 10_000;
    late.monitor.start(status(100));
    expect(late.monitor.remainingSec()).toBe(100);
  });

  test('a subscriber that stops the monitor from onStatus gets no later events', async () => {
    const m = setup(async () => status());
    const fresh = new SessionMonitor({ heartbeat: m.hb, clock: m.clock });
    const seen: string[] = [];
    fresh.onStatus(() => {
      seen.push('status');
      fresh.stop();
    });
    fresh.onStatus(() => seen.push('status:second'));
    fresh.onConnection(() => seen.push('connection'));
    fresh.onEnd(() => seen.push('end'));
    fresh.start(status());
    await m.clock.advance(300_000);
    expect(seen).toEqual(['status']);
    expect(m.hb).toHaveBeenCalledTimes(1);
    expect(m.clock.pending).toBe(0);
  });

  test('stop() during an in-flight heartbeat then a late answer emits nothing and leaves no timers', async () => {
    const late: [string, (settle: { ok: (s: HeartbeatStatus) => void; fail: (e: unknown) => void }) => void][] = [
      ['success', (p) => p.ok(status())],
      ['revoked', (p) => p.fail(new ApiError('heartbeat', 401, 'EDIT_SESSION_REVOKED'))],
    ];
    for (const [label, answer] of late) {
      let pending!: { ok: (s: HeartbeatStatus) => void; fail: (e: unknown) => void };
      const m = setup(() => new Promise<HeartbeatStatus>((ok, fail) => (pending = { ok, fail })));
      m.monitor.start(status());
      await m.clock.advance(30_000);
      expect(m.hb, label).toHaveBeenCalledTimes(1);
      m.monitor.stop();
      answer(pending);
      await settle();
      expect(m.statuses, label).toEqual([]);
      expect(m.connections, label).toEqual([]);
      expect(m.ends, label).toEqual([]);
      expect(m.clock.pending, label).toBe(0);
    }
  });

  test('a revoked answer after the expiry deadline fired does not end twice', async () => {
    let fail!: (e: unknown) => void;
    const m = setup(() => new Promise<HeartbeatStatus>((_, f) => (fail = f)));
    m.monitor.start(status(40));
    await m.clock.advance(40_000);
    expect(m.ends).toEqual([{ reason: 'expired', code: undefined, at: 40_000 }]);
    fail(new ApiError('heartbeat', 401, 'EDIT_SESSION_REVOKED'));
    await settle();
    expect(m.ends).toEqual([{ reason: 'expired', code: undefined, at: 40_000 }]);
    expect(m.connections).toEqual([]);
    expect(m.clock.pending).toBe(0);
  });

  test('a heartbeat that never settles still ends with unreachable at 270 s', async () => {
    const m = setup(() => new Promise<HeartbeatStatus>(() => {}));
    m.monitor.start(status());
    await m.clock.advance(269_999);
    expect(m.ends).toEqual([]);
    expect(m.hb).toHaveBeenCalledTimes(1);
    await m.clock.advance(1);
    expect(m.ends).toEqual([{ reason: 'unreachable', code: undefined, at: 270_000 }]);
  });

  test('429 and 5xx count as failures, not revocation', async () => {
    const errors = [
      new ApiError('heartbeat', 429, 'RATE_LIMITED', 60),
      new ApiError('heartbeat', 500, 'INTERNAL'),
      new ApiError('heartbeat', 503, 'HTTP_503'),
      new ApiError('heartbeat', 403, 'FORBIDDEN'),
      new Error('unexpected'),
    ];
    let i = 0;
    const m = setup(async () => {
      throw errors[i++ % errors.length];
    });
    m.monitor.start(status());
    await m.clock.advance(269_999);
    expect(m.hb).toHaveBeenCalledTimes(8);
    expect(m.ends).toEqual([]);
    expect(m.connections.every((c) => !c.ok)).toBe(true);
    await m.clock.advance(1);
    expect(m.ends).toEqual([{ reason: 'unreachable', code: undefined, at: 270_000 }]);
  });

  test('a wall-clock jump does not matter', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
    const m = setup(async () => {
      throw new NetworkError('heartbeat');
    });
    m.monitor.start(status(1_000));
    vi.setSystemTime(new Date('2026-11-03T00:00:00Z'));
    await m.clock.advance(30_000);
    expect(m.monitor.remainingSec()).toBe(970);
    expect(m.connections).toEqual([{ ok: false, failingForMs: 30_000 }]);
    vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
    await m.clock.advance(239_999);
    expect(m.ends).toEqual([]);
    await m.clock.advance(1);
    expect(m.ends).toEqual([{ reason: 'unreachable', code: undefined, at: 270_000 }]);
  });

  test('tick does not start a second heartbeat while one is in flight', async () => {
    let release!: (s: HeartbeatStatus) => void;
    const m = setup(() => new Promise<HeartbeatStatus>((r) => (release = r)));
    m.monitor.start(status());
    const a = m.monitor.tick();
    const b = m.monitor.tick();
    await m.clock.advance(30_000);
    expect(m.hb).toHaveBeenCalledTimes(1);
    m.clock.t = 31_000;
    release(status(500));
    await Promise.all([a, b]);
    expect(m.statuses).toEqual([status(500)]);
    expect(m.monitor.remainingSec()).toBe(469);
    // The next heartbeat (60 s) never settles, so no further one starts and the reset deadline decides.
    await m.clock.advance(269_999);
    expect(m.hb).toHaveBeenCalledTimes(2);
    expect(m.ends).toEqual([]);
    await m.clock.advance(1);
    expect(m.ends).toEqual([{ reason: 'unreachable', code: undefined, at: 301_000 }]);
  });

  const DAY_MS = 86_400_000;

  test('a 90-day session never arms a timer above 2^31-1 ms and does not end at once', async () => {
    const m = setup(async () => status(90 * 86_400));
    m.monitor.start(status(90 * 86_400));
    await m.clock.advance(60_000);
    expect(m.ends).toEqual([]);
    expect(m.hb).toHaveBeenCalledTimes(2);
    expect(MAX_TIMER_MS).toBe(2_147_483_647);
    expect(Math.max(...m.clock.delays)).toBe(MAX_TIMER_MS);
    expect(m.monitor.remainingSec()).toBe(90 * 86_400);
    m.monitor.stop();
    expect(m.clock.pending).toBe(0);
  });

  test('a session whose heartbeats all hang still ends as expired at an expiry past 24.8 days', async () => {
    const clock = new FakeClock();
    const hb = vi.fn(() => new Promise<HeartbeatStatus>(() => {}));
    // The unreachable deadline is past the limit too, and later than the expiry.
    const monitor = new SessionMonitor({ heartbeat: hb, clock, intervalMs: DAY_MS, unreachableMs: 200 * DAY_MS });
    const ends: { reason: EndReason; at: number }[] = [];
    monitor.onEnd((reason) => ends.push({ reason, at: clock.now() }));
    monitor.start(status(90 * 86_400));
    await clock.advance(90 * DAY_MS - 1);
    expect(ends).toEqual([]);
    expect(hb).toHaveBeenCalledTimes(1);
    await clock.advance(1);
    expect(ends).toEqual([{ reason: 'expired', at: 90 * DAY_MS }]);
    expect(clock.pending).toBe(0);
  });

  test('an unreachable deadline past 24.8 days fires at its time', async () => {
    const clock = new FakeClock();
    const monitor = new SessionMonitor({
      heartbeat: () => new Promise<HeartbeatStatus>(() => {}),
      clock,
      intervalMs: DAY_MS,
      unreachableMs: 60 * DAY_MS,
    });
    const ends: { reason: EndReason; at: number }[] = [];
    monitor.onEnd((reason) => ends.push({ reason, at: clock.now() }));
    monitor.start(status(90 * 86_400));
    await clock.advance(90 * DAY_MS);
    expect(ends).toEqual([{ reason: 'unreachable', at: 60 * DAY_MS }]);
  });

  test('a deadline cancelled after it was re-armed does not fire', async () => {
    const clock = new FakeClock();
    let failing = true;
    const monitor = new SessionMonitor({
      heartbeat: async () => {
        if (failing) throw new NetworkError('heartbeat');
        return status(90 * 86_400);
      },
      clock,
      intervalMs: 20 * DAY_MS,
      unreachableMs: 60 * DAY_MS,
    });
    const ends: EndReason[] = [];
    monitor.onEnd((reason) => ends.push(reason));
    monitor.start(status(90 * 86_400));
    // The heartbeat at 20 days fails, so by 30 days both deadlines have been re-armed once.
    await clock.advance(30 * DAY_MS);
    expect(clock.pending).toBe(3);
    failing = false;
    // The answer at 40 days replaces them: the first ones would fire at 60 and 90 days.
    await clock.advance(65 * DAY_MS);
    expect(ends).toEqual([]);
    expect(clock.pending).toBe(3);
    monitor.stop();
    expect(clock.pending).toBe(0);
    await clock.advance(100 * DAY_MS);
    expect(ends).toEqual([]);
  });

  test('on the system clock a 90-day session is still running after 50 ms', async () => {
    const monitor = new SessionMonitor({ heartbeat: async () => status(90 * 86_400) });
    const ends: EndReason[] = [];
    monitor.onEnd((reason) => ends.push(reason));
    monitor.start(status(90 * 86_400));
    try {
      await new Promise((r) => setTimeout(r, 50));
      expect(ends).toEqual([]);
      expect(monitor.remainingSec()).toBeGreaterThan(89 * 86_400);
    } finally {
      monitor.stop();
    }
  });

  test('deployCredentialEnd maps the three wire codes and nothing else', () => {
    expect(deployCredentialEnd('DEPLOY_CREDENTIAL_INVALID')).toBe('revoked');
    expect(deployCredentialEnd('DEPLOY_CREDENTIAL_REVOKED')).toBe('revoked');
    expect(deployCredentialEnd('DEPLOY_CREDENTIAL_EXPIRED')).toBe('expired');
    for (const code of [
      'DEPLOY_CREDENTIAL_LIMIT',
      'EDIT_SESSION_REVOKED',
      'EDIT_SESSION_EXPIRED',
      'INVALID_TOKEN',
      'RATE_LIMITED',
      'INTERNAL',
      'BAD_RESPONSE',
      'HTTP_401',
      '',
    ]) {
      expect(deployCredentialEnd(code), code).toBeUndefined();
    }
  });

  test('a custom classifier ends the session as revoked on INVALID_TOKEN', async () => {
    const clock = new FakeClock();
    let fail: Error | undefined;
    const live = { expiresAt: '2026-11-28T08:00:00.000Z', expiresInSec: 86_400 };
    const monitor = new SessionMonitor<{ expiresAt: string; expiresInSec: number }>({
      heartbeat: async () => {
        if (fail !== undefined) throw fail;
        return live;
      },
      clock,
      classify: (code) => (code === 'INVALID_TOKEN' ? 'revoked' : undefined),
    });
    const ends: { reason: EndReason; code?: string }[] = [];
    monitor.onEnd((reason, code) => ends.push({ reason, code }));
    monitor.start(live);

    // A code the custom classifier does not know is a failed heartbeat, not an end.
    fail = new ApiError('me', 401, 'EDIT_SESSION_REVOKED');
    await clock.advance(30_000);
    expect(ends).toEqual([]);
    // Only an ApiError's code is the server's; a Node error's code (ECONNRESET, ...) is not classified.
    fail = Object.assign(new Error('x'), { code: 'INVALID_TOKEN' });
    await clock.advance(30_000);
    expect(ends).toEqual([]);
    fail = new ApiError('me', 401, 'INVALID_TOKEN');
    await clock.advance(30_000);

    expect(ends).toEqual([{ reason: 'revoked', code: 'INVALID_TOKEN' }]);
  });

  test("a custom classifier's expired ends once and leaves no timer behind", async () => {
    const clock = new FakeClock();
    let fail = false;
    const live = { expiresAt: '2026-11-28T08:00:00.000Z', expiresInSec: 40 };
    const monitor = new SessionMonitor<{ expiresAt: string; expiresInSec: number }>({
      heartbeat: async () => {
        if (fail) throw new ApiError('me', 401, 'TOKEN_EXPIRED');
        return live;
      },
      clock,
      classify: (code) => (code === 'TOKEN_EXPIRED' ? 'expired' : undefined),
    });
    const ends: { reason: EndReason; code?: string }[] = [];
    monitor.onEnd((reason, code) => ends.push({ reason, code }));
    monitor.start(live);
    fail = true;

    // The heartbeat at 30 s comes before the local deadline at 40 s.
    await clock.advance(30_000);

    expect(ends).toEqual([{ reason: 'expired', code: 'TOKEN_EXPIRED' }]);
    expect(clock.pending).toBe(0);
    await clock.advance(600_000);
    expect(ends).toHaveLength(1);
  });
});
