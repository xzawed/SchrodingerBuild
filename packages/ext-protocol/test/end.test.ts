import { expect, test } from 'vitest';
import { END_SIGNAL_LATE_MAX_MS, END_STEP, NO_HOST_STEP, type StopResult, isEndSignalName, parseFlushResult, parseStopResult } from '../src/index.js';

const ok: StopResult = { editors: { saved: 2, failed: 0 }, files: { kept: 3, lost: 1 } };

test('the end step: each part ends before the next one must', () => {
  const { editorsMs, flushMs, filesMs, limitMs } = END_STEP;
  expect([editorsMs, flushMs, filesMs, limitMs]).toEqual([5_000, 6_000, 12_000, 13_000]);
  // A draft is written several times as fast as a file of the clone: the files that are left get at least as much time.
  expect(filesMs - flushMs).toBeGreaterThanOrEqual(flushMs);
  // The editor gives `deactivate` 4.9 s (spike S4); the answer needs no time there.
  expect(NO_HOST_STEP.editorsMs).toBeLessThan(NO_HOST_STEP.filesMs);
  expect(NO_HOST_STEP.filesMs).toBeLessThan(4_918 - 900);
});

test('isEndSignalName takes one shape only: no path, no upper case, no outbox entry id', () => {
  const hex = '0123456789abcdef'.repeat(2);
  expect(isEndSignalName(`end-${hex}`)).toBe(true);
  for (const bad of [undefined, null, 1, [`end-${hex}`], '', '..', hex, `END-${hex}`, `end-${hex.toUpperCase()}`, `end-${hex}0`, `end-${hex.slice(1)}`, `../end-${hex}`, `end-${hex}/x`, `end-${hex}\n`]) {
    expect(isEndSignalName(bad)).toBe(false);
  }
});

test('a step that a late check starts still has time for the files', () => {
  expect(END_SIGNAL_LATE_MAX_MS).toBeLessThan(END_STEP.filesMs - END_STEP.flushMs + 1);
});

test('parseStopResult takes the counts, and nothing else with them', () => {
  expect(parseStopResult(ok)).toEqual(ok);
  expect(parseStopResult({ ...ok, files: { kept: 0 } })).toEqual({ editors: ok.editors, files: { kept: 0 } });
  expect(parseStopResult({ editors: { ...ok.editors, path: 'src/secret.ts' }, files: { ...ok.files, names: ['a'] }, x: 1 })).toEqual(ok);
});

test('parseFlushResult: a count, or not known; anything else is no answer', () => {
  expect(parseFlushResult({ left: 3, names: ['src/secret.ts'] })).toEqual({ left: 3 });
  expect(parseFlushResult({ left: 0 })).toEqual({ left: 0 });
  expect(parseFlushResult({})).toEqual({});
  const thrower = Object.defineProperty({}, 'left', {
    get: () => {
      throw new Error('no');
    },
  });
  for (const bad of [undefined, null, 0, 'x', [], { left: -1 }, { left: 1.5 }, { left: '3' }, { left: null }, { left: Number.NaN }, thrower]) {
    expect(parseFlushResult(bad)).toBeUndefined();
  }
});

test('parseStopResult refuses negatives, fractions, strings, arrays and throwing getters', () => {
  const thrower = Object.defineProperty({}, 'editors', {
    get: () => {
      throw new Error('no');
    },
  });
  for (const bad of [
    undefined,
    null,
    'x',
    [],
    {},
    { editors: ok.editors },
    { files: ok.files },
    { ...ok, editors: [2, 0] },
    { ...ok, editors: { saved: -1, failed: 0 } },
    { ...ok, editors: { saved: 1.5, failed: 0 } },
    { ...ok, editors: { saved: '2', failed: 0 } },
    { ...ok, editors: { saved: 2 } },
    { ...ok, files: { kept: Number.NaN } },
    { ...ok, files: { kept: 1, lost: null } },
    { ...ok, files: { kept: 1, lost: 2 ** 60 } },
    thrower,
  ]) {
    expect(parseStopResult(bad)).toBeUndefined();
  }
});
