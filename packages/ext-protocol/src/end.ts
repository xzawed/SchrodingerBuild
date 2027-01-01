/*
 * The end step: what `WS.stop` does before the container goes (session-end design 5.3). One limit in the UI holds all of
 * it; the workspace extension divides the time.
 */

/** From the start of the step: the editors' drafts, the last sync, then the vault and the unwritten files; the keys are gone by `filesMs`. */
export const END_STEP = { editorsMs: 5_000, flushMs: 9_000, filesMs: 12_000, limitMs: 13_000 } as const;
/** Where no host can answer: the ping lock, and a closing window, which gives `deactivate` 4.9 s (spike S4). */
export const NO_HOST_STEP = { editorsMs: 1_500, filesMs: 3_900 } as const;

/** Numbers only. `kept`: saved files the clone does not have that are drafts now. `lost` absent: not known. */
export interface StopResult {
  editors: { saved: number; failed: number };
  files: { kept: number; lost?: number };
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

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
