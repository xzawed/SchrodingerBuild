// Dev harness only; no vscode, so the tests can load it.
import { STATE_ECHO_MS } from './state-batch.js';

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
export const STATE_SETTLE: SettleOptions = { quietMs: STATE_ECHO_MS, timeoutMs: 3000, stepMs: 25 };

/**
 * A condition for `holdsFor`: true when `read` returns what it returned at the previous call (the first call compares
 * with the value at creation). Given the whole global state, it holds once no write and no echo changed it.
 */
export function unchanged(read: () => string): () => boolean {
  let last = read();
  return () => {
    const now = read();
    const same = now === last;
    last = now;
    return same;
  };
}

/**
 * The session a resumed stop ended, when the pending step names one: the window that resumes `stopEditing` or `endNow`
 * checks that its record stays gone. The window that ran the step may not have judged it: its extension host can go
 * away while it waits (the end flow's "stay" keeps the record and still replaces the window, Grok review of #132).
 */
export function stopToJudge(pending: { step?: unknown; container?: unknown }): string | undefined {
  if (pending.step !== 'stopEditing' && pending.step !== 'endNow') return undefined;
  return typeof pending.container === 'string' && pending.container.length > 0 ? pending.container : undefined;
}

/**
 * A stop that should have kept its session (`expectKept`) is pending only while it runs. Another window that finds it so
 * came after the session's end: nothing was left to write, so the phase never asked, or it ended another way.
 */
export function endedInsteadOfKept(pending: { step?: unknown; kept?: unknown }): boolean {
  return pending.step === 'stopEditing' && pending.kept === true;
}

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
