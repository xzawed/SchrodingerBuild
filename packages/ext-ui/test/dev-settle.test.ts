import { expect, test } from 'vitest';
import { holdsFor } from '../src/dev-settle.js';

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

test('the default settle time outlasts the echo window measured on the editors', async () => {
  const { STATE_SETTLE } = await import('../src/dev-settle.js');
  // Stale reads ended at most about 220 ms after the write that the echo undid (race probe, VS Code 1.144.0 and
  // 1.149.0). The quiet time is several of those, and the timeout leaves room for one restart.
  expect(STATE_SETTLE.quietMs).toBeGreaterThanOrEqual(3 * 220);
  expect(STATE_SETTLE.timeoutMs).toBeGreaterThanOrEqual(2 * STATE_SETTLE.quietMs + 220);
});
