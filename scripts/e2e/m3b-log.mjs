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

/** Two samples further apart than this leave a hole in which a channel could have come and gone. */
const MAX_GAP_MS = 2_000;

/**
 * What an `agent-host-watch` record says (agent host block design 7). Its lines: `sample <ms> <agent hosts> <channel
 * folders> <extension hosts>`, about ten a second, and `watch seen` or `watch not-seen` for each status line of the
 * container's own watch, which sees a folder that lives shorter than the samples are apart. It passes only when it
 * shows something: an extension host was there for `minSec`, no hole, the watch spoke, also after the last sample (it
 * tells every 5 s what it saw until then), and an agent host was there to be ended (`expectAgentHost`, VS Code) or
 * none was there at all (Cursor).
 *
 * @param {string} text
 * @param {{ minSec: number, expectAgentHost: boolean }} opts
 */
export function agentHostVerdict(text, { minSec, expectAgentHost }) {
  let previous;
  let extHostMs = 0;
  let longestGapMs = 0;
  let extHosts = false;
  let spokeLast = false;
  const n = { agentHostSamples: 0, channelSamples: 0, watchSeen: 0, watchNotSeen: 0 };
  for (const line of text.split('\n')) {
    if (line === '') continue;
    spokeLast = line.startsWith('watch ');
    if (line === 'watch seen') n.watchSeen++;
    else if (line === 'watch not-seen') n.watchNotSeen++;
    else {
      const m = /^sample (\d+) (\d+) (\d+) (\d+)$/.exec(line);
      if (m === null) throw new Error('not an agent-host-watch record');
      const [at, agentHosts, channels, hosts] = m.slice(1).map(Number);
      if (agentHosts > 0) n.agentHostSamples++;
      if (channels > 0) n.channelSamples++;
      if (hosts > 0) extHosts = true;
      if (previous !== undefined) {
        const gap = at - previous.at;
        longestGapMs = Math.max(longestGapMs, gap);
        if (hosts > 0 && previous.hosts > 0 && gap <= MAX_GAP_MS) extHostMs += gap;
      }
      previous = { at, hosts };
    }
  }
  const reasons = [];
  if (n.channelSamples > 0) reasons.push('channel');
  if (n.watchSeen > 0) reasons.push('watch-seen');
  if (!extHosts) reasons.push('no-extension-host');
  else if (extHostMs < minSec * 1000) reasons.push('too-short');
  if (longestGapMs > MAX_GAP_MS) reasons.push('gap');
  if (n.watchSeen + n.watchNotSeen === 0) reasons.push('watch-silent');
  else if (!spokeLast) reasons.push('cut-off');
  if (expectAgentHost && n.agentHostSamples === 0) reasons.push('no-agent-host');
  if (!expectAgentHost && n.agentHostSamples > 0) reasons.push('agent-host');
  return { pass: reasons.length === 0, reasons, extHostSec: extHostMs / 1000, longestGapMs, ...n };
}
