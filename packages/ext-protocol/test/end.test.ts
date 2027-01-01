import { expect, test } from 'vitest';
import { END_STEP, NO_HOST_STEP, type StopResult, parseStopResult } from '../src/index.js';

const ok: StopResult = { editors: { saved: 2, failed: 0 }, files: { kept: 3, lost: 1 } };

test('the end step: each part ends before the next one must', () => {
  const { editorsMs, flushMs, filesMs, limitMs } = END_STEP;
  expect([editorsMs, flushMs, filesMs, limitMs]).toEqual([5_000, 9_000, 12_000, 13_000]);
  // The editor gives `deactivate` 4.9 s (spike S4); the answer needs no time there.
  expect(NO_HOST_STEP.editorsMs).toBeLessThan(NO_HOST_STEP.filesMs);
  expect(NO_HOST_STEP.filesMs).toBeLessThan(4_918 - 900);
});

test('parseStopResult takes the counts, and nothing else with them', () => {
  expect(parseStopResult(ok)).toEqual(ok);
  expect(parseStopResult({ ...ok, files: { kept: 0 } })).toEqual({ editors: ok.editors, files: { kept: 0 } });
  expect(parseStopResult({ editors: { ...ok.editors, path: 'src/secret.ts' }, files: { ...ok.files, names: ['a'] }, x: 1 })).toEqual(ok);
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
