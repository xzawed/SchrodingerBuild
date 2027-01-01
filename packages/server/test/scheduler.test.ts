import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import type { LockoutService } from '../src/auth/lockout.js';
import type { CleanupService } from '../src/cleanup/cleanup-service.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { KeyService } from '../src/keys/key-service.js';
import { startCleanup, startLockSweeper, startScheduler } from '../src/scheduler.js';
import { createTestDb } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

const INTERVAL_MS = 60_000;

describe('startScheduler', () => {
  let db: TestDb;
  let keys: KeyService;
  let stop: (() => void) | undefined;
  const logs: Array<{ msg: string; err?: unknown }> = [];
  const log = (msg: string, err?: unknown): void => {
    logs.push({ msg, err });
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    logs.length = 0;
    db = await createTestDb();
    keys = new KeyService(db.pool, new EnvKeyProvider({ id: 'root-a', key: randomBytes(32) }), new AuditService(db.pool));
    await keys.verifyOrInit();
  });

  afterEach(async () => {
    stop?.();
    stop = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
    await db.drop();
  });

  async function masterIds(): Promise<string[]> {
    const { rows } = await db.pool.query<{ id: string }>('SELECT id FROM master_keys ORDER BY created_at');
    return rows.map((r) => r.id);
  }

  async function ageCurrentMaster(days: number): Promise<void> {
    await db.pool.query(
      `UPDATE master_keys SET created_at = now() - make_interval(days => $1) WHERE retired_at IS NULL`,
      [days],
    );
  }

  test('scheduler rotates on start when master key is older than rotationDays', async () => {
    const [original] = await masterIds();
    await ageCurrentMaster(8);

    stop = startScheduler(keys, { rotationDays: 7, intervalMs: INTERVAL_MS, log });

    await vi.waitFor(async () => expect(await masterIds()).toHaveLength(2));
    const { rows } = await db.pool.query('SELECT id FROM master_keys WHERE retired_at IS NULL');
    expect(rows[0].id).not.toBe(original);
    await vi.waitFor(() => expect(logs.map((l) => l.msg)).toEqual(['master key rotated']));
  });

  test('scheduler does not rotate a master key younger than rotationDays', async () => {
    const spy = vi.spyOn(keys, 'rotateMasterKeyIfDue');
    stop = startScheduler(keys, { rotationDays: 7, intervalMs: INTERVAL_MS, log });

    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await expect(spy.mock.results[0]!.value).resolves.toBe(false);
    expect(await masterIds()).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  test('scheduler keeps running after a rotation error', async () => {
    const boom = new Error('boom');
    const spy = vi.spyOn(keys, 'rotateMasterKeyIfDue').mockRejectedValueOnce(boom);
    stop = startScheduler(keys, { rotationDays: 7, intervalMs: INTERVAL_MS, log });

    await vi.waitFor(() => expect(logs).toEqual([{ msg: 'master key rotation failed', err: boom }]));

    await ageCurrentMaster(8);
    await vi.waitFor(() => {
      vi.advanceTimersByTime(INTERVAL_MS);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    await vi.waitFor(async () => expect(await masterIds()).toHaveLength(2));
    expect(spy).toHaveBeenLastCalledWith(7);
    await vi.waitFor(() => expect(logs.at(-1)).toEqual({ msg: 'master key rotated', err: undefined }));
  });

  test('stop() prevents further rotations', async () => {
    const spy = vi.spyOn(keys, 'rotateMasterKeyIfDue');
    stop = startScheduler(keys, { rotationDays: 7, intervalMs: INTERVAL_MS, log });
    await vi.waitFor(() => {
      vi.advanceTimersByTime(INTERVAL_MS);
      expect(spy).toHaveBeenCalledTimes(2);
    });
    await spy.mock.results[1]!.value;

    stop();
    await ageCurrentMaster(8);
    vi.advanceTimersByTime(INTERVAL_MS * 10);

    expect(spy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(await masterIds()).toHaveLength(1);
  });

  test('a tick is skipped while the previous rotation is still in flight', async () => {
    let release!: (rotated: boolean) => void;
    const spy = vi
      .spyOn(keys, 'rotateMasterKeyIfDue')
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => (release = resolve)));
    stop = startScheduler(keys, { rotationDays: 7, intervalMs: INTERVAL_MS, log });
    expect(spy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(INTERVAL_MS * 3);
    expect(spy).toHaveBeenCalledTimes(1);

    release(false);
    await vi.waitFor(() => {
      vi.advanceTimersByTime(INTERVAL_MS);
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  test('the interval timer does not keep the process alive', () => {
    const unref = vi.fn();
    vi.spyOn(globalThis, 'setInterval').mockReturnValueOnce({ unref } as unknown as NodeJS.Timeout);
    vi.spyOn(keys, 'rotateMasterKeyIfDue').mockResolvedValue(false);
    stop = startScheduler(keys, { rotationDays: 7, intervalMs: INTERVAL_MS, log });
    expect(unref).toHaveBeenCalledTimes(1);
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('rejects rotationDays %s', (rotationDays) => {
    const spy = vi.spyOn(keys, 'rotateMasterKeyIfDue');
    expect(() => startScheduler(keys, { rotationDays, log })).toThrow(RangeError);
    expect(spy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([0, -1, Number.NaN])('rejects intervalMs %s', (intervalMs) => {
    expect(() => startScheduler(keys, { rotationDays: 7, intervalMs, log })).toThrow(RangeError);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('startCleanup', () => {
  let stop: (() => Promise<void>) | undefined;
  const logs: Array<{ msg: string; err?: unknown }> = [];
  const log = (msg: string, err?: unknown): void => {
    logs.push({ msg, err });
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  type Run = CleanupService['run'];
  const fakeCleanup = (run: Run) =>
    ({ run: vi.fn(run) }) as unknown as CleanupService & { run: ReturnType<typeof vi.fn<Run>> };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    logs.length = 0;
  });

  afterEach(async () => {
    await stop?.();
    stop = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('runs at the start and once a day, and logs counts and errors without stopping', async () => {
    const boom = new Error('boom');
    const results: Run[] = [
      async () => ({ refresh_tokens: 3, build_tokens: 0, edit_sessions: 12 }),
      async () => Promise.reject(boom),
    ];
    const cleanup = fakeCleanup((opts) => (results.shift() ?? (async () => ({ refresh_tokens: 0 })))(opts));
    stop = startCleanup(cleanup, { log });
    await settle();
    expect(logs).toEqual([{ msg: 'clean-up deleted refresh_tokens=3 edit_sessions=12', err: undefined }]);

    const day = 24 * 60 * 60 * 1000;
    vi.advanceTimersByTime(day - 1);
    expect(cleanup.run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await settle();
    expect(cleanup.run).toHaveBeenCalledTimes(2);
    expect(logs.at(-1)).toEqual({ msg: 'clean-up failed', err: boom });
    vi.advanceTimersByTime(day);
    await settle();
    expect(cleanup.run).toHaveBeenCalledTimes(3);
    expect(logs).toHaveLength(2);
  });

  test('logs a table that failed and the rows that were deleted all the same', async () => {
    const boom = new Error('boom');
    const cleanup = fakeCleanup(async (opts) => {
      opts?.onError?.('refresh_tokens', boom);
      return { refresh_tokens: 4000, build_tokens: 0, audit_log: 7 };
    });
    stop = startCleanup(cleanup, { log });
    await settle();
    expect(logs).toEqual([
      { msg: 'clean-up of refresh_tokens failed', err: boom },
      { msg: 'clean-up deleted refresh_tokens=4000 audit_log=7', err: undefined },
    ]);
  });

  test('stop() ends a run in progress and resolves when it has ended', async () => {
    let finish!: () => void;
    let signal: AbortSignal | undefined;
    const cleanup = fakeCleanup(async (opts) => {
      signal = opts?.signal;
      await new Promise<void>((resolve) => (finish = resolve));
      return { refresh_tokens: 1 };
    });
    const stopRun = startCleanup(cleanup, { log });
    expect(signal?.aborted).toBe(false);

    let stopped = false;
    const ended = stopRun().then(() => (stopped = true));
    expect(signal?.aborted).toBe(true);
    await settle();
    expect(stopped).toBe(false);
    finish();
    await ended;
    expect(logs).toEqual([{ msg: 'clean-up deleted refresh_tokens=1', err: undefined }]);
    vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000);
    expect(cleanup.run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await stopRun();
  });
});

describe('startLockSweeper', () => {
  let stop: (() => void) | undefined;
  const logs: Array<{ msg: string; err?: unknown }> = [];
  const log = (msg: string, err?: unknown): void => {
    logs.push({ msg, err });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    logs.length = 0;
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const fakeLockout = (sweep: () => Promise<number>) =>
    ({ sweepExpiredWindows: vi.fn(sweep) }) as unknown as LockoutService & {
      sweepExpiredWindows: ReturnType<typeof vi.fn>;
    };

  test('startLockSweeper calls sweepExpiredWindows on start and every interval, and stop() halts it', async () => {
    const lockout = fakeLockout(async () => 0);
    stop = startLockSweeper(lockout, { intervalMs: INTERVAL_MS, log });
    expect(lockout.sweepExpiredWindows).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => {
      vi.advanceTimersByTime(INTERVAL_MS);
      expect(lockout.sweepExpiredWindows).toHaveBeenCalledTimes(3);
    });

    stop();
    vi.advanceTimersByTime(INTERVAL_MS * 10);
    expect(lockout.sweepExpiredWindows).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    expect(logs).toEqual([]);
  });

  test('defaults to a one-minute interval and logs relocks and errors without stopping', async () => {
    const boom = new Error('boom');
    const results: Array<() => Promise<number>> = [async () => Promise.reject(boom), async () => 2];
    const lockout = fakeLockout(() => (results.shift() ?? (async () => 0))());
    // vi.waitFor would advance the fake clock; setImmediate is not faked and just lets the tick settle.
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    stop = startLockSweeper(lockout, { log });

    await settle();
    expect(logs).toEqual([{ msg: 'lock sweep failed', err: boom }]);
    vi.advanceTimersByTime(59_999);
    expect(lockout.sweepExpiredWindows).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(lockout.sweepExpiredWindows).toHaveBeenCalledTimes(2);
    await settle();
    expect(logs.at(-1)).toEqual({ msg: 'relocked 2 accounts with expired unlock windows', err: undefined });
  });

  test('a sweep is skipped while the previous one is still in flight', async () => {
    let release!: (n: number) => void;
    const lockout = fakeLockout(() => new Promise<number>((resolve) => (release = resolve)));
    stop = startLockSweeper(lockout, { intervalMs: INTERVAL_MS, log });
    vi.advanceTimersByTime(INTERVAL_MS * 3);
    expect(lockout.sweepExpiredWindows).toHaveBeenCalledTimes(1);

    release(0);
    await vi.waitFor(() => {
      vi.advanceTimersByTime(INTERVAL_MS);
      expect(lockout.sweepExpiredWindows).toHaveBeenCalledTimes(2);
    });
  });

  test.each([0, -1, Number.NaN])('rejects intervalMs %s', (intervalMs) => {
    const lockout = fakeLockout(async () => 0);
    expect(() => startLockSweeper(lockout, { intervalMs, log })).toThrow(RangeError);
    expect(lockout.sweepExpiredWindows).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
