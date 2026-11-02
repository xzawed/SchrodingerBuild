import { expect, test } from 'vitest';
import { judgePing } from '../src/ping.js';

const healthy = { pendingVersions: [2, 0, 1.5, -1, 0x1_0000_0000, 7], issues: 0, engineStopped: false };

test('while WS.start runs, a failed, stopped or healthy ping only waits', () => {
  expect(judgePing(undefined, true)).toEqual({ verdict: 'wait', pendingVersions: [] });
  expect(judgePing(null, true)).toEqual({ verdict: 'wait', pendingVersions: [] });
  expect(judgePing({ pendingVersions: [], issues: 0, engineStopped: true }, true)).toEqual({ verdict: 'wait', pendingVersions: [] });
  expect(judgePing(healthy, true)).toEqual({ verdict: 'wait', pendingVersions: [] });
});

test('after WS.start, a failed or stopped ping means the workspace is lost', () => {
  expect(judgePing(undefined, false).verdict).toBe('lost');
  expect(judgePing({ pendingVersions: [], issues: 0, engineStopped: true }, false).verdict).toBe('lost');
  expect(judgePing({ pendingVersions: [] }, false).verdict).toBe('lost');
  expect(judgePing('nonsense', false).verdict).toBe('lost');
});

test('a healthy ping after WS.start passes on header-shaped pending versions only', () => {
  expect(judgePing(healthy, false)).toEqual({ verdict: 'ok', pendingVersions: [2, 0, 7] });
  expect(judgePing({ engineStopped: false }, false)).toEqual({ verdict: 'ok', pendingVersions: [] });
});
