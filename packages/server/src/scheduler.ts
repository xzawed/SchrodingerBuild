import type { LockoutService } from './auth/lockout.js';
import type { CleanupService } from './cleanup/cleanup-service.js';
import type { KeyService } from './keys/key-service.js';

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_LOCK_SWEEP_INTERVAL_MS = 60 * 1000;
const DEFAULT_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Runs `task` now and every intervalMs, skipping a tick while the previous run is in flight.
// `task` must handle its own errors. The returned function stops it and resolves when no run is left.
function runEvery(intervalMs: number, task: () => Promise<void>): () => Promise<void> {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError('intervalMs must be a positive finite number');
  }

  let running: Promise<void> | undefined;
  const tick = (): void => {
    running ??= task().finally(() => {
      running = undefined;
    });
  };

  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
}

export function startScheduler(
  keys: KeyService,
  opts: { rotationDays: number; intervalMs?: number; log: (msg: string, err?: unknown) => void },
): () => void {
  const { rotationDays, intervalMs = DEFAULT_INTERVAL_MS, log } = opts;
  // rotateMasterKeyIfDue does not validate its argument: NaN or 0 would rotate on every tick.
  if (!Number.isFinite(rotationDays) || rotationDays <= 0) {
    throw new RangeError('rotationDays must be a positive finite number');
  }

  return runEvery(intervalMs, async () => {
    try {
      if (await keys.rotateMasterKeyIfDue(rotationDays)) log('master key rotated');
    } catch (err) {
      log('master key rotation failed', err);
    }
  });
}

export function startLockSweeper(
  lockout: LockoutService,
  opts: { intervalMs?: number; log: (msg: string, err?: unknown) => void },
): () => void {
  const { intervalMs = DEFAULT_LOCK_SWEEP_INTERVAL_MS, log } = opts;
  return runEvery(intervalMs, async () => {
    try {
      const relocked = await lockout.sweepExpiredWindows();
      if (relocked > 0) log(`relocked ${relocked} accounts with expired unlock windows`);
    } catch (err) {
      log('lock sweep failed', err);
    }
  });
}

// The caller must wait for the returned promise before it closes the pool: a run in progress ends after
// the step it is at.
export function startCleanup(
  cleanup: CleanupService,
  opts: { intervalMs?: number; log: (msg: string, err?: unknown) => void },
): () => Promise<void> {
  const { intervalMs = DEFAULT_CLEANUP_INTERVAL_MS, log } = opts;
  const stopping = new AbortController();
  const stop = runEvery(intervalMs, async () => {
    try {
      const onError = (table: string, err: unknown): void => log(`clean-up of ${table} failed`, err);
      const counts = await cleanup.run({ signal: stopping.signal, onError });
      const deleted = Object.entries(counts).filter(([, rows]) => rows > 0);
      if (deleted.length > 0) log(`clean-up deleted ${deleted.map(([table, rows]) => `${table}=${rows}`).join(' ')}`);
    } catch (err) {
      log('clean-up failed', err);
    }
  });
  return () => {
    stopping.abort();
    return stop();
  };
}
