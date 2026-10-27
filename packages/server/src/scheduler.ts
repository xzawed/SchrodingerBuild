import type { LockoutService } from './auth/lockout.js';
import type { KeyService } from './keys/key-service.js';

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_LOCK_SWEEP_INTERVAL_MS = 60 * 1000;

// Runs `task` now and every intervalMs, skipping a tick while the previous run is in flight.
// `task` must handle its own errors.
function runEvery(intervalMs: number, task: () => Promise<void>): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError('intervalMs must be a positive finite number');
  }

  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await task();
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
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
