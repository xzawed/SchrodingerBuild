import { expect, test } from 'vitest';
import { LIVE_PING_AGE_SEC } from '../src/leftover.js';
import { PING_FAILURES_BEFORE_LOST, PING_MS, PING_TIMEOUT_MS, countPingFailure, judgePing } from '../src/ping.js';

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

test('two failed pings in a row keep the session, the third ends it', () => {
  const first = countPingFailure(0, 'lost', false);
  expect(first).toEqual({ failures: 1, lost: false });
  const second = countPingFailure(first.failures, 'lost', false);
  expect(second).toEqual({ failures: 2, lost: false });
  expect(countPingFailure(second.failures, 'lost', false)).toEqual({ failures: 3, lost: true });
});

test('a healthy ping resets the count', () => {
  let failures = 0;
  for (const verdict of ['lost', 'lost', 'ok'] as const) failures = countPingFailure(failures, verdict, false).failures;
  expect(failures).toBe(0);
  expect(countPingFailure(failures, 'lost', false)).toEqual({ failures: 1, lost: false });
});

test('a ping during WS.start neither counts nor resets', () => {
  expect(countPingFailure(2, 'wait', false)).toEqual({ failures: 2, lost: false });
  expect(countPingFailure(2, 'wait', true)).toEqual({ failures: 2, lost: false });
});

test('a workspace that answers that its engine stopped ends at once', () => {
  expect(countPingFailure(0, 'lost', true)).toEqual({ failures: 1, lost: true });
});

test('another window never judges a session stale while this window still keeps it', () => {
  // The last answered ping, then PING_FAILURES_BEFORE_LOST unanswered ones, each waited out in full.
  expect(PING_FAILURES_BEFORE_LOST * PING_MS + PING_TIMEOUT_MS).toBeLessThan(LIVE_PING_AGE_SEC * 1000);
});
