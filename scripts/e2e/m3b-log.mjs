// Judgments of the M3-B driver (m3b.mjs) over a run's step log. It runs no CLI, so the tests import it.

/**
 * `historyEndWatch` steps whose documents did not all turn to the reopen text (M9 H11, M10 R10). The step returns once
 * it counted the open history documents, before the session ends; the change events come later in the same log as
 * `{ type: 'historyEndWatch', changed }`. A step that passed with `expectOpen` must see `changed` reach it before the
 * next such step. Returns `<index>:historyEndWatch` for each one that did not.
 *
 * @param {Array<Record<string, unknown>>} entries the log's records in order
 * @returns {string[]}
 */
export function endWatchShortfalls(entries) {
  const out = [];
  entries.forEach((e, at) => {
    if (e.type !== 'step' || e.step !== 'historyEndWatch' || e.phase === 'resumed' || e.ok !== true || typeof e.expectOpen !== 'number') return;
    let reached = 0;
    for (const later of entries.slice(at + 1)) {
      if (later.type === 'step' && later.step === 'historyEndWatch') break;
      if (later.type === 'historyEndWatch' && typeof later.changed === 'number') reached = Math.max(reached, later.changed);
    }
    if (reached < e.expectOpen) out.push(`${e.index}:historyEndWatch`);
  });
  return out;
}
