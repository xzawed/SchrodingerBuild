// node --test scripts/e2e/m3b-log.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentHostVerdict, endWatchShortfalls } from './m3b-log.mjs';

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

// Agent host block design 7 (V1-V6): one line per sample, "sample <ms> <agent hosts> <channel folders> <extension hosts>",
// and one per status line of the container's watch.
const samples = (from, to, { a = 0, f = 0, e = 1, step = 100 } = {}) => {
  const out = [];
  for (let t = from; t <= to; t += step) out.push(`sample ${1_000_000 + t} ${a} ${f} ${e}`);
  return out;
};
// A finished record ends with a status line: the watch speaks for the whole time before it.
const cut = (...parts) => `${parts.flat().join('\n')}\n`;
const text = (...parts) => cut(...parts, 'watch not-seen');
const quiet = ['watch not-seen', 'watch not-seen'];
const opts = { minSec: 5, expectAgentHost: true };

test('a record without a channel passes when it was long enough and an agent host was ended', () => {
  const v = agentHostVerdict(text(samples(0, 900, { e: 0 }), quiet, samples(1000, 3000), samples(3100, 3200, { a: 1 }), samples(3300, 7000)), opts);
  assert.deepEqual(v, { pass: true, reasons: [], extHostSec: 6, longestGapMs: 100, agentHostSamples: 2, channelSamples: 0, watchSeen: 0, watchNotSeen: 3 });
});

test('one sample with a channel, or one line of the watch, fails it', () => {
  const one = agentHostVerdict(text(quiet, samples(0, 3000, { a: 1 }), samples(3100, 3100, { f: 1 }), samples(3200, 7000)), opts);
  assert.deepEqual([one.pass, one.reasons, one.channelSamples], [false, ['channel'], 1]);
  // A folder that came and went between two samples: the watch says so for good.
  const said = agentHostVerdict(cut('watch not-seen', samples(0, 7000, { a: 1 }), 'watch seen'), opts);
  assert.deepEqual([said.pass, said.reasons], [false, ['watch-seen']]);
  // Also before the extension host is there.
  const early = agentHostVerdict(text(quiet, samples(0, 0, { e: 0, f: 1 }), samples(100, 7000, { a: 1 })), opts);
  assert.deepEqual(early.reasons, ['channel']);
});

test('a record that proves nothing does not pass', () => {
  const reasons = (t, o = opts) => agentHostVerdict(t, o).reasons;
  assert.deepEqual(reasons(cut('')), ['no-extension-host', 'watch-silent', 'no-agent-host']);
  assert.deepEqual(reasons(text(quiet, samples(0, 7000, { a: 1, e: 0 }))), ['no-extension-host']);
  assert.deepEqual(reasons(text(quiet, samples(0, 4000, { a: 1 }))), ['too-short']);
  assert.deepEqual(reasons(cut(samples(0, 7000, { a: 1 }))), ['watch-silent']);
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
  const v = agentHostVerdict(cut(quiet, samples(0, 7000, { a: 1 }), 'watch not-seen', samples(7100, 7100)), opts);
  assert.deepEqual([v.pass, v.reasons], [false, ['cut-off']]);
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
  assert.throws(() => agentHostVerdict(text('watch other'), opts), /record/);
});
