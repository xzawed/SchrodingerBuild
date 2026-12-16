// node --test scripts/e2e/m3b-log.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { endWatchShortfalls } from './m3b-log.mjs';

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
