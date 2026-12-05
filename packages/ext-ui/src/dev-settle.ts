// Dev harness only; no vscode, so the tests can load it.

export interface SettleOptions {
  /** How long the condition must hold in a row. */
  quietMs: number;
  /** Gives up after this long. */
  timeoutMs: number;
  stepMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * For reads of the global state right after a window-switching step. After a write the editor can echo an earlier
 * write back, and the state reads as it was before: from within about 110 ms of the write until about 220 ms after it
 * usually, past 700 ms in one run on VS Code 1.144.0 (race probe, state-batch.ts). A single read right after
 * `sbuild.stopEditing` returned judged a session that ended normally as not stopped (M4 e2e, VS Code 1.149.0, queue
 * 07). The harness also writes its progress after such a step; written in that time, the old state would be stored.
 */
export const STATE_SETTLE: SettleOptions = { quietMs: 700, timeoutMs: 3000, stepMs: 25 };

/** Polls `holds` until it returned true for `quietMs` in a row (true), or `timeoutMs` passed (false). */
export async function holdsFor(holds: () => boolean, o: SettleOptions): Promise<boolean> {
  const now = o.now ?? (() => performance.now());
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const start = now();
  let since: number | undefined;
  for (;;) {
    const t = now();
    if (holds()) since ??= t;
    else since = undefined;
    if (since !== undefined && t - since >= o.quietMs) return true;
    if (t - start >= o.timeoutMs) return false;
    await sleep(o.stepMs);
  }
}
