import { watch as fsWatch, type FSWatcher, type WatchListener } from 'node:fs';
import { safeErrorName } from './notices.js';

export type Watch = typeof fsWatch;

/** Waits before a broken watcher is created again, one per failure in a row; after the last one it stays closed. */
export const REWATCH_DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000, 120_000, 600_000];
/** A watcher that lived this long starts from the first wait again. */
export const REWATCH_STEADY_MS = 600_000;

/**
 * `fs.watch` that is created again after an 'error': on Windows and macOS Node closes the broken watcher and nothing
 * else would report a change after it. On Linux a recursive one can go on after an error; it is replaced all the same.
 * `onGap` runs at the error and once the watcher is back, since a change in between was not seen.
 * `log` gets one line per failure, with the error's name only. A folder that cannot be watched at the start is left
 * out for good, as before: it is missing, or the platform has no recursive watch.
 */
export function watchSteadily(p: {
  path: string;
  recursive: boolean;
  /** What the log line calls it. */
  what: string;
  onEvent: WatchListener<string>;
  onGap: () => void;
  log: (line: string) => void;
  watch?: Watch;
}): { dispose(): void } {
  const watch = p.watch ?? fsWatch;
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let failures = 0;

  const open = () => {
    const made = watch(p.path, { recursive: p.recursive }, p.onEvent);
    const since = performance.now();
    watcher = made;
    made.on('error', (err) => {
      if (closed || watcher !== made) return;
      watcher = undefined;
      made.close();
      if (performance.now() - since >= REWATCH_STEADY_MS) failures = 0;
      failed(err);
      p.onGap();
    });
  };
  const failed = (err: unknown) => {
    const delay = REWATCH_DELAYS_MS[failures];
    failures++;
    const next = delay === undefined ? 'no more retries' : `retry ${failures} of ${REWATCH_DELAYS_MS.length}`;
    p.log(`${p.what} watcher stopped: ${safeErrorName(err)}; ${next}`);
    if (delay !== undefined) timer = setTimeout(again, delay);
  };
  const again = () => {
    timer = undefined;
    try {
      open();
    } catch (err) {
      failed(err);
      return;
    }
    p.onGap();
  };

  try {
    open();
  } catch {
    // Left out for good.
  }
  return {
    dispose() {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      watcher?.close();
      watcher = undefined;
    },
  };
}
