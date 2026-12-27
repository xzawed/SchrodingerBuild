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

/**
 * What `secretScan` steps could not read (a file another process holds open): `<index>:<target label> <count>` for each
 * target that has any. The step does not fail on them, so the run has to show them. Undefined without such a step.
 *
 * @param {Array<Record<string, unknown>>} entries
 * @returns {string[] | undefined}
 */
export function unreadableFiles(entries) {
  const scans = entries.filter((e) => e.type === 'step' && e.step === 'secretScan' && Array.isArray(e.targets));
  if (scans.length === 0) return undefined;
  return scans.flatMap((e) => e.targets.filter((t) => t.unreadable > 0).map((t) => `${e.index}:${t.label} ${t.unreadable}`));
}

/** The type of the records m3b-window.mjs adds to the harness's log. */
export const WINDOW_RECORD = 'editorWindow';

/** The harness's own records. The window's are the driver's, and come before the harness starts. */
export function harnessEntries(entries) {
  return entries.filter((e) => e.type !== WINDOW_RECORD);
}

/** Whether the window watch said how it ended: it writes nothing after that. */
export function windowWatchOver(entries) {
  return entries.some((e) => e.type === WINDOW_RECORD && ['watched', 'watchFailed', 'editorGone'].includes(e.event));
}

/**
 * One line on the editor's window during the run (m3b-window.mjs): a minimized window makes its times worthless. One that
 * was not seen restored or closed counts until the last record of the run.
 */
export function windowLine(entries) {
  const of = (event) => entries.filter((e) => e.type === WINDOW_RECORD && e.event === event);
  const failed = of('watchFailed').length > 0;
  const gone = of('editorGone').length > 0;
  if (of('watching').length === 0) return `window: ${failed ? 'the watch ended early' : 'not watched'}`;
  const minimized = of('minimized').length;
  const ended = [...of('restored'), ...of('closed')];
  const open = new Map();
  for (const e of entries.filter((x) => x.type === WINDOW_RECORD)) {
    if (e.event === 'minimized') open.set(e.window, Date.parse(e.ts));
    else if (e.event === 'restored' || e.event === 'closed') open.delete(e.window);
  }
  const last = Math.max(...entries.map((e) => Date.parse(e.ts)).filter((ms) => !Number.isNaN(ms)));
  const minimizedMs = ended.reduce((n, e) => n + e.minimizedMs, 0) + [...open.values()].reduce((n, since) => n + (last - since), 0);
  const sent = of('sentBehind');
  const refused = sent.filter((e) => e.ok !== true).length;
  const parts = [];
  if (of('seen').length === 0) parts.push('none seen');
  else if (minimized > 0) parts.push(`minimized ${minimized} time(s), ${Math.round(minimizedMs / 1000)} s in all${open.size > 0 ? `, ${open.size} still minimized at the end` : ''}`);
  // Not when the watch ended before the run: what came after is not known.
  else if (!failed && !gone) parts.push(of('watched').length > 0 ? 'never seen minimized' : 'not minimized at any look, but the end was not looked at');
  if (sent.length > refused) parts.push(`sent behind ${sent.length - refused} time(s)`);
  if (refused > 0) parts.push(`could not be sent behind ${refused} time(s)`);
  if (gone) parts.push('the editor was gone, the watch ended');
  if (failed) parts.push('the watch ended early');
  return `window: ${parts.join('; ')}`;
}

/** Two samples further apart than this leave a hole in which a channel could have come and gone. */
const MAX_GAP_MS = 2_000;

/**
 * What an `agent-host-watch` record says (agent host block design 7). Its lines: `sample <ms> <agent hosts> <channel
 * folders> <extension hosts>`, about ten a second, `end <ms>` when the samples went on for as long as asked, and `watch <ms>
 * seen` or `watch <ms> not-seen` for each status line of the container's own watch, which sees a folder that lives
 * shorter than the samples are apart. It passes only when it shows something: an extension host was there for `minSec`,
 * no hole, all samples taken, a status line written after the last one was done (it tells every 5 s what the watch saw until
 * then; its time, not where it stands, says so), and an agent host was there to be ended (`expectAgentHost`, VS Code)
 * or none was there at all (Cursor).
 *
 * @param {string} text
 * @param {{ minSec: number, expectAgentHost: boolean }} opts
 */
export function agentHostVerdict(text, { minSec, expectAgentHost }) {
  let previous;
  let extHostMs = 0;
  let longestGapMs = 0;
  let extHosts = false;
  let endedAt = Infinity;
  let spokeAt = -Infinity;
  const n = { agentHostSamples: 0, channelSamples: 0, watchSeen: 0, watchNotSeen: 0 };
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const said = /^watch (\d+) (seen|not-seen)$/.exec(line);
    const end = /^end (\d+)$/.exec(line);
    if (end !== null) endedAt = Number(end[1]);
    else if (said !== null) {
      spokeAt = Math.max(spokeAt, Number(said[1]));
      if (said[2] === 'seen') n.watchSeen++;
      else n.watchNotSeen++;
    } else {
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
  if (spokeAt <= endedAt) reasons.push('cut-off');
  if (expectAgentHost && n.agentHostSamples === 0) reasons.push('no-agent-host');
  if (!expectAgentHost && n.agentHostSamples > 0) reasons.push('agent-host');
  return { pass: reasons.length === 0, reasons, extHostSec: extHostMs / 1000, longestGapMs, ...n };
}
