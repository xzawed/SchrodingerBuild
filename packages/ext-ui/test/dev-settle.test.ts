import { expect, test } from 'vitest';
import { endedInsteadOfKept, holdsFor, stopToJudge, unchanged } from '../src/dev-settle.js';

/** A clock that only moves when the poll sleeps. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

const O = { quietMs: 600, timeoutMs: 3000, stepMs: 25 };

test('true once the condition held for the quiet time in a row', async () => {
  const c = clock();
  expect(await holdsFor(() => true, { ...O, ...c })).toBe(true);
  expect(c.now()).toBe(600);
});

test('an echo that brings the old value back restarts the quiet time', async () => {
  // M4 e2e (VS Code 1.149.0): the dropped session record read as present again about 200 ms after it was dropped.
  const c = clock();
  const absent = () => !(c.now() >= 100 && c.now() < 300);
  expect(await holdsFor(absent, { ...O, ...c })).toBe(true);
  expect(c.now()).toBe(900);
});

test('false when the condition never holds that long', async () => {
  const c = clock();
  expect(await holdsFor(() => false, { ...O, ...c })).toBe(false);
  expect(c.now()).toBe(3000);
  const flapping = clock();
  expect(await holdsFor(() => Math.floor(flapping.now() / 500) % 2 === 0, { ...O, ...flapping })).toBe(false);
});

test('a whole-state read holds once no echo changes it any more', async () => {
  // Follow-up e2e (VS Code 1.144.0): as a window opened, an echo of the product's write brought the harness's cleared
  // `pending` back for a moment.
  const c = clock();
  const state = () => (c.now() >= 200 && c.now() < 360 ? 'pending' : 'cleared');
  expect(await holdsFor(unchanged(state), { ...O, ...c })).toBe(true);
  // Changed at 200 and back at 375 (the first polls that saw it); quiet from the next poll.
  expect(c.now()).toBe(400 + 600);
});

test('a whole-state read that keeps changing gives up at the timeout', async () => {
  const c = clock();
  expect(await holdsFor(unchanged(() => String(Math.floor(c.now() / 300))), { ...O, ...c })).toBe(false);
  expect(c.now()).toBe(3000);
});

test('the window that resumes a stop judges the session the stop ended', () => {
  expect(stopToJudge({ step: 'stopEditing', container: 'sbuild-0123456789ab' })).toBe('sbuild-0123456789ab');
  expect(stopToJudge({ step: 'endNow', container: 'sbuild-0123456789ab' })).toBe('sbuild-0123456789ab');
  // A start, a stop from the local window (no container), or a pending entry written before this field: nothing.
  expect(stopToJudge({ step: 'startEditing', container: 'sbuild-0123456789ab' })).toBeUndefined();
  expect(stopToJudge({ step: 'stopEditing' })).toBeUndefined();
  expect(stopToJudge({ step: 'stopEditing', container: '' })).toBeUndefined();
  expect(stopToJudge({ step: 'stopEditing', container: 7 })).toBeUndefined();
});

test('a stop that should have kept its session and is still pending in the next window ended it', () => {
  expect(endedInsteadOfKept({ step: 'stopEditing', kept: true })).toBe(true);
  expect(endedInsteadOfKept({ step: 'stopEditing' })).toBe(false);
  expect(endedInsteadOfKept({ step: 'startEditing', kept: true })).toBe(false);
  expect(endedInsteadOfKept({ step: 'stopEditing', kept: 1 })).toBe(false);
});

test('the default settle time outlasts the echo window measured on the editors', async () => {
  const { STATE_SETTLE } = await import('../src/dev-settle.js');
  // Stale reads usually ended about 220 ms after the write that the echo undid (race probe, VS Code 1.144.0 and
  // 1.149.0), past 700 ms in one run on 1.144.0. The quiet time is several of the usual ones, and the timeout leaves
  // room for a restart after a long one.
  expect(STATE_SETTLE.quietMs).toBeGreaterThanOrEqual(3 * 220);
  expect(STATE_SETTLE.timeoutMs).toBeGreaterThanOrEqual(2 * STATE_SETTLE.quietMs + 220);
});
