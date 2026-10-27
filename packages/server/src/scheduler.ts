import type { KeyService } from './keys/key-service.js';

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;

export function startScheduler(
  keys: KeyService,
  opts: { rotationDays: number; intervalMs?: number; log: (msg: string, err?: unknown) => void },
): () => void {
  const { rotationDays, intervalMs = DEFAULT_INTERVAL_MS, log } = opts;
  // rotateMasterKeyIfDue does not validate its argument: NaN or 0 would rotate on every tick.
  if (!Number.isFinite(rotationDays) || rotationDays <= 0) {
    throw new RangeError('rotationDays must be a positive finite number');
  }
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError('intervalMs must be a positive finite number');
  }

  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      if (await keys.rotateMasterKeyIfDue(rotationDays)) log('master key rotated');
    } catch (err) {
      log('master key rotation failed', err);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
