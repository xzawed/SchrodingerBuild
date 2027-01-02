/*
 * The end step: what `WS.stop` does before the container goes (session-end design 5.3). One limit in the UI holds all of
 * it; the workspace extension divides the time.
 */

/** From the start of the step: the editors' drafts, the last sync, then the vault and the unwritten files; the keys are gone by `filesMs`. */
export const END_STEP = { editorsMs: 5_000, flushMs: 6_000, filesMs: 12_000, limitMs: 13_000 } as const;
/** Where no host can answer: the ping lock, and a closing window, which gives `deactivate` 4.9 s (spike S4). */
export const NO_HOST_STEP = { editorsMs: 1_500, filesMs: 3_900 } as const;

/** Numbers only. `kept`: saved files the clone does not have that are drafts now. `lost` absent: not known. */
export interface StopResult {
  editors: { saved: number; failed: number };
  files: { kept: number; lost?: number };
}

/** `WS.flush`: how long one call writes and counts (session-end design 5.2). The UI extension asks again. */
export const FLUSH_MS = 5_000;

export interface FlushResult {
  /** Files and deletes the clone does not have yet; absent: not known. */
  left?: number;
}

/** How often the workspace extension looks for the end signal in the outbox (session-end design 5.4). */
export const END_SIGNAL_CHECK_MS = 1_000;
/** What a late look may take from the step's time; spike S1 found none later than 1.1 s. */
export const END_SIGNAL_LATE_MAX_MS = 3_000;

/** The signal's name in the outbox: new for every `WS.start`, and never the shape of an entry of the engine. */
export function isEndSignalName(value: unknown): value is string {
  return typeof value === 'string' && /^end-[0-9a-f]{32}$/.test(value);
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Undefined for anything else. Never throws. */
export function parseFlushResult(raw: unknown): FlushResult | undefined {
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const { left } = raw as FlushResult;
    if (left === undefined) return {};
    return isCount(left) ? { left } : undefined;
  } catch {
    return undefined;
  }
}

/** Undefined for anything else. Never throws. */
export function parseStopResult(raw: unknown): StopResult | undefined {
  try {
    const { editors, files } = raw as StopResult;
    const { saved, failed } = editors;
    const { kept, lost } = files;
    if (!isCount(saved) || !isCount(failed) || !isCount(kept) || !(lost === undefined || isCount(lost))) return undefined;
    return { editors: { saved, failed }, files: { kept, ...(lost === undefined ? {} : { lost }) } };
  } catch {
    return undefined;
  }
}
