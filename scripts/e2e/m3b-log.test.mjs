// node --test scripts/e2e/m3b-log.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentHostVerdict, endWatchShortfalls, harnessEntries, unreadableFiles, windowLine, windowWatchOver } from './m3b-log.mjs';

const watch = (index, extra = {}) => ({ type: 'step', step: 'historyEndWatch', index, ok: true, open: 2, expectOpen: 2, ...extra });
const event = (changed) => ({ type: 'historyEndWatch', changed, open: 2 });
const other = (index) => ({ type: 'step', step: 'stopEditing', index, ok: true });

test('an end watch passes once its events reach expectOpen, after the step', () => {
  assert.deepEqual(endWatchShortfalls([watch(7), other(8), event(1), event(2)]), []);
});

test('an end watch whose documents did not all turn fails the run (M10 R10, M9 H11)', () => {
  // The step itself passed: it only counted the open documents.
  assert.deepEqual(endWatchShortfalls([watch(7), other(8), event(1)]), ['7:historyEndWatch']);
  assert.deepEqual(endWatchShortfalls([watch(7), other(8)]), ['7:historyEndWatch']);
});

test('events before the step or after the next end watch do not count for it', () => {
  assert.deepEqual(endWatchShortfalls([event(2), watch(3)]), ['3:historyEndWatch']);
  assert.deepEqual(endWatchShortfalls([watch(3), watch(9), event(2)]), ['3:historyEndWatch']);
});

test('a failed, resumed or unbounded end watch is left to the step itself', () => {
  assert.deepEqual(endWatchShortfalls([watch(3, { ok: false })]), []);
  assert.deepEqual(endWatchShortfalls([watch(3, { phase: 'resumed' })]), []);
  assert.deepEqual(endWatchShortfalls([watch(3, { expectOpen: undefined })]), []);
});

test("the driver's window records are not the harness's: they come before it starts", () => {
  const w = (event, extra = {}) => ({ type: 'editorWindow', event, ...extra });
  assert.deepEqual(harnessEntries([w('watching'), w('minimized'), other(3)]), [other(3)]);
  assert.deepEqual(harnessEntries([w('watching')]), []);
});

test('the run says whether its window was minimized, and never by silence', () => {
  const w = (event, extra = {}) => ({ type: 'editorWindow', event, window: 1, ...extra });
  const at = (sec) => ({ ts: new Date(Date.UTC(2026, 11, 27) + sec * 1_000).toISOString() });
  assert.equal(windowLine([other(3)]), 'window: not watched');
  assert.equal(windowLine([w('watching'), w('seen'), other(3), w('watched')]), 'window: never seen minimized');
  // The watch did not say that it looked once more at the end: no "never".
  assert.equal(windowLine([w('watching'), w('seen'), other(3)]), 'window: not minimized at any look, but the end was not looked at');
  // Nothing was looked at: that is not "never minimized".
  assert.equal(windowLine([w('watching'), other(3)]), 'window: none seen');
  assert.equal(windowLine([w('watching'), w('editorGone')]), 'window: none seen; the editor was gone, the watch ended');
  assert.equal(
    windowLine([w('watching'), w('seen'), w('sentBehind', { ok: true }), w('minimized', at(0)), w('restored', { minimizedMs: 61_400, ...at(61) }), w('minimized', at(100)), { ...other(3), ...at(3_700) }]),
    'window: minimized 2 time(s), 3661 s in all, 1 still minimized at the end; sent behind 1 time(s)',
  );
  assert.equal(windowLine([w('watching'), w('seen'), w('minimized', at(0)), w('restored', { minimizedMs: 2_000, ...at(2) }), w('watchFailed')]), 'window: minimized 1 time(s), 2 s in all; the watch ended early');
  // Closed while it was minimized: until then, not to the end.
  assert.equal(windowLine([w('watching'), w('seen'), w('minimized', at(0)), w('closed', { minimizedMs: 4_000, ...at(4) }), { ...other(3), ...at(60) }]), 'window: minimized 1 time(s), 4 s in all');
  // What the window did after the watch had ended is not known: no "never".
  assert.equal(windowLine([w('watchFailed')]), 'window: the watch ended early');
  assert.equal(windowLine([w('watching'), w('watchFailed')]), 'window: none seen; the watch ended early');
  assert.equal(windowLine([w('watching'), w('seen'), w('watchFailed')]), 'window: the watch ended early');
  assert.equal(windowLine([w('watching'), w('seen'), w('sentBehind', { ok: true }), w('editorGone')]), 'window: sent behind 1 time(s); the editor was gone, the watch ended');
  assert.equal(windowLine([w('watching'), w('seen'), w('sentBehind', { ok: false }), w('watched')]), 'window: never seen minimized; could not be sent behind 1 time(s)');
  // Two windows: each one's own time.
  const two = [w('watching'), w('seen'), w('seen', { window: 2 }), w('minimized', at(0)), w('minimized', { window: 2, ...at(5) }), w('restored', { minimizedMs: 10_000, ...at(10) }), { ...other(3), ...at(20) }];
  assert.equal(windowLine(two), 'window: minimized 2 time(s), 25 s in all, 1 still minimized at the end');
});

test('the window watch is over once it said how it ended', () => {
  const w = (event) => ({ type: 'editorWindow', event });
  assert.equal(windowWatchOver([w('watching'), w('seen'), { type: 'queueDone', ok: true }]), false);
  for (const last of ['watched', 'watchFailed', 'editorGone']) assert.equal(windowWatchOver([w('watching'), w(last)]), true);
});

test('files a scan could not read are listed by target, whatever the step said', () => {
  const scan = (index, targets, extra = {}) => ({ type: 'step', step: 'secretScan', index, ok: true, targets, ...extra });
  const entries = [
    scan(4, [{ label: 'temp', files: 10, unreadable: 3 }, { label: 'clone', files: 5, unreadable: 0 }, { label: 'volume', bytes: 9 }]),
    other(5),
    scan(6, [{ label: 'temp', files: 9, unreadable: 1 }], { ok: false }),
  ];
  assert.deepEqual(unreadableFiles(entries), ['4:temp 3', '6:temp 1']);
  // No scan is not "none unreadable".
  assert.deepEqual(unreadableFiles([scan(4, [{ label: 'clone', unreadable: 0 }])]), []);
  assert.equal(unreadableFiles([other(5)]), undefined);
});

// Agent host block design 7 (V1-V6): one line per sample, "sample <ms> <agent hosts> <channel folders> <extension hosts>",
// `end <ms>` when the samples went on for as long as asked, and one per status line of the container's watch with its time.
const samples = (from, to, { a = 0, f = 0, e = 1, step = 100 } = {}) => {
  const out = [];
  for (let t = from; t <= to; t += step) out.push(`sample ${1_000_000 + t} ${a} ${f} ${e}`);
  return out;
};
const cut = (...parts) => `${parts.flat().join('\n')}\n`;
// A finished record: all samples taken, then a status line, which speaks for the whole time before it.
const text = (...parts) => cut(...parts, 'end 1099000', 'watch 1100000 not-seen');
const quiet = ['watch 999000 not-seen', 'watch 999900 not-seen'];
const opts = { minSec: 5, expectAgentHost: true };

test('a record without a channel passes when it was long enough and an agent host was ended', () => {
  const v = agentHostVerdict(text(samples(0, 900, { e: 0 }), quiet, samples(1000, 3000), samples(3100, 3200, { a: 1 }), samples(3300, 7000)), opts);
  assert.deepEqual(v, { pass: true, reasons: [], extHostSec: 6, longestGapMs: 100, agentHostSamples: 2, channelSamples: 0, watchSeen: 0, watchNotSeen: 3 });
});

test('one sample with a channel, or one line of the watch, fails it', () => {
  const one = agentHostVerdict(text(quiet, samples(0, 3000, { a: 1 }), samples(3100, 3100, { f: 1 }), samples(3200, 7000)), opts);
  assert.deepEqual([one.pass, one.reasons, one.channelSamples], [false, ['channel'], 1]);
  // A folder that came and went between two samples: the watch says so for good.
  const said = agentHostVerdict(cut('watch 999000 not-seen', samples(0, 7000, { a: 1 }), 'end 1099000', 'watch 1100000 seen'), opts);
  assert.deepEqual([said.pass, said.reasons], [false, ['watch-seen']]);
  // Also before the extension host is there.
  const early = agentHostVerdict(text(quiet, samples(0, 0, { e: 0, f: 1 }), samples(100, 7000, { a: 1 })), opts);
  assert.deepEqual(early.reasons, ['channel']);
});

test('a record that proves nothing does not pass', () => {
  const reasons = (t, o = opts) => agentHostVerdict(t, o).reasons;
  assert.deepEqual(reasons(cut('')), ['no-extension-host', 'watch-silent', 'cut-off', 'no-agent-host']);
  assert.deepEqual(reasons(text(quiet, samples(0, 7000, { a: 1, e: 0 }))), ['no-extension-host']);
  assert.deepEqual(reasons(text(quiet, samples(0, 4000, { a: 1 }))), ['too-short']);
  assert.deepEqual(reasons(cut(samples(0, 7000, { a: 1 }), 'end 1007050')), ['watch-silent', 'cut-off']);
  // Nothing was there to end: the block was not tried.
  assert.deepEqual(reasons(text(quiet, samples(0, 7000))), ['no-agent-host']);
  assert.deepEqual(reasons(text(quiet, samples(0, 7000)), { minSec: 5, expectAgentHost: false }), []);
  // Cursor (V6) must have none.
  assert.deepEqual(reasons(text(quiet, samples(0, 7000), samples(7100, 7100, { a: 1 })), { minSec: 5, expectAgentHost: false }), ['agent-host']);
  // Exactly long enough.
  assert.deepEqual(reasons(text(quiet, samples(0, 5000, { a: 1 }))), []);
  assert.deepEqual(reasons(text(quiet, samples(0, 4900, { a: 1 }))), ['too-short']);
});

test('a record that stops before the watch spoke once more does not pass', () => {
  // The container went away: perhaps because the editor saw a channel and ended the session (A2). The watch says what
  // it saw only every 5 s.
  const of = (...parts) => agentHostVerdict(cut(quiet, samples(0, 7000, { a: 1 }), ...parts), opts).reasons;
  assert.deepEqual(of('end 1007050', 'watch 1007051 not-seen'), []);
  // The samples ended early, whatever the watch said last: a channel after its last word would not be known.
  assert.deepEqual(of('watch 1007051 not-seen'), ['cut-off']);
  // The line came after the last sample, but was written before that sample was done (Cursor Bugbot on PR #322).
  assert.deepEqual(of('end 1007050', 'watch 1007050 not-seen'), ['cut-off']);
  assert.deepEqual(of('end 1007050'), ['cut-off']);
});

test('a hole in the record is not counted as time watched, and a long one fails it', () => {
  // The extension host goes away for a window reload: those seconds do not count.
  const reload = agentHostVerdict(text(quiet, samples(0, 3000, { a: 1 }), samples(3100, 6000, { e: 0 }), samples(6100, 8000)), opts);
  assert.deepEqual([reload.extHostSec, reload.reasons], [4.9, ['too-short']]);
  const hole = agentHostVerdict(text(quiet, samples(0, 3000, { a: 1 }), samples(5500, 12000)), opts);
  assert.deepEqual([hole.longestGapMs, hole.reasons], [2500, ['gap']]);
  assert.deepEqual(agentHostVerdict(text(quiet, samples(0, 3000, { a: 1 }), samples(5000, 12000)), opts).reasons, []);
});

test('a line that is no record is an error, not a pass', () => {
  assert.throws(() => agentHostVerdict(text(quiet, 'sample 1 0 0', samples(0, 7000, { a: 1 })), opts), /record/);
  assert.throws(() => agentHostVerdict(text('watch 1 other'), opts), /record/);
});
