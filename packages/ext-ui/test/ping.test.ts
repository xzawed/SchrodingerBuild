import { expect, test } from 'vitest';
import { LIVE_PING_AGE_SEC } from '../src/leftover.js';
import { PING_DEADLINE_MS } from '@sbuild/ext-protocol';
import { PING_FAILURES_BEFORE_LOST, PING_MS, PING_TIMEOUT_MS, PingRun, countPingFailure, judgePing, pingStep } from '../src/ping.js';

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

test('pingStep counts no answer, ends at once on an answer that is not healthy', () => {
  expect(pingStep(undefined, false, 0)).toEqual({ verdict: 'lost', pendingVersions: [], failures: 1, lost: false });
  expect(pingStep(null, false, 0)).toMatchObject({ failures: 1, lost: true });
  expect(pingStep('nonsense', false, 0)).toMatchObject({ failures: 1, lost: true });
  expect(pingStep({ pendingVersions: [], issues: 0, engineStopped: true }, false, 1)).toMatchObject({ failures: 2, lost: true });
  expect(pingStep({ pendingVersions: [3], issues: 0, engineStopped: false }, false, 2)).toEqual({
    verdict: 'ok',
    pendingVersions: [3],
    failures: 0,
    lost: false,
  });
});

test('a ping during WS.start between two failures neither ends nor resets the run', () => {
  let state = pingStep(undefined, false, 0);
  state = pingStep(undefined, true, state.failures);
  state = pingStep(undefined, false, state.failures);
  expect(state).toMatchObject({ failures: 2, lost: false });
  expect(pingStep(undefined, false, state.failures)).toMatchObject({ failures: 3, lost: true });
});

const alive = { pendingVersions: [], issues: 0, engineStopped: false };
const stopped = { pendingVersions: [], issues: 0, engineStopped: true };

test('three pings in a row without any answer end the session', () => {
  const run = new PingRun();
  expect(run.step(run.sent(), undefined, false)).toMatchObject({ failures: 1, lost: false });
  expect(run.step(run.sent(), undefined, false)).toMatchObject({ failures: 2, lost: false });
  expect(run.step(run.sent(), undefined, false)).toMatchObject({ failures: 3, lost: true });
});

test('a healthy answer after the timeout clears its own failure and the earlier ones', () => {
  const run = new PingRun();
  run.step(run.sent(), undefined, false);
  const second = run.sent();
  run.step(second, undefined, false);
  expect(run.step(second, { ...alive, pendingVersions: [4] }, false)).toEqual({ verdict: 'ok', pendingVersions: [4], failures: 0, lost: false });
  expect(run.step(run.sent(), undefined, false)).toMatchObject({ failures: 1, lost: false });
});

test('a late answer does not clear the pings sent after it', () => {
  // The alive file moved when the answered ping arrived, so later silence still counts from that ping (LIVE_PING_AGE_SEC).
  const run = new PingRun();
  const first = run.sent();
  run.step(first, undefined, false);
  run.step(run.sent(), undefined, false);
  expect(run.step(first, alive, false)).toMatchObject({ verdict: 'ok', failures: 1, lost: false });
  expect(run.step(run.sent(), undefined, false)).toMatchObject({ failures: 2, lost: false });
  expect(run.step(run.sent(), undefined, false)).toMatchObject({ failures: 3, lost: true });
});

test('a window whose answers come once a minute keeps its session', () => {
  // Pings every 30 s, answers held until the next full minute (a minimized window).
  const run = new PingRun();
  const held: number[] = [];
  for (let at = 5; at < 3600; at += 30) {
    const ping = run.sent();
    expect(run.step(ping, undefined, false).lost).toBe(false);
    held.push(ping);
    if (at % 60 > 30) for (const p of held.splice(0)) expect(run.step(p, alive, false).lost).toBe(false);
  }
});

test('a late answer that is not healthy ends the session unless a later ping was answered', () => {
  const run = new PingRun();
  const first = run.sent();
  run.step(first, undefined, false);
  expect(run.step(first, stopped, false)).toMatchObject({ lost: true });

  const other = new PingRun();
  const old = other.sent();
  other.step(old, undefined, false);
  other.step(other.sent(), alive, false);
  expect(other.step(old, stopped, false)).toEqual({ verdict: 'wait', pendingVersions: [], failures: 0, lost: false });
});

test('a ping sent during WS.start changes nothing, on time or late', () => {
  const run = new PingRun();
  run.step(run.sent(), undefined, false);
  const during = run.sent();
  expect(run.step(during, undefined, true)).toMatchObject({ verdict: 'wait', failures: 1, lost: false });
  expect(run.step(during, stopped, true)).toMatchObject({ verdict: 'wait', failures: 1, lost: false });
});

test('the window gives up before the workspace locks itself', () => {
  expect(PING_FAILURES_BEFORE_LOST * PING_MS + PING_TIMEOUT_MS).toBeLessThan(PING_DEADLINE_MS);
});
