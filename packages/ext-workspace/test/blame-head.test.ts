import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { HEAD_MAX_WAIT_MS, HEAD_QUIET_MS, HeadCheck, isBehindHead } from '../src/blame-head.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);

function setup(open = true) {
  const state = { open };
  const ends: Array<() => void> = [];
  const check = vi.fn(() => new Promise<void>((resolve) => ends.push(resolve)));
  const head = new HeadCheck({ open: () => state.open, check });
  /** Ends the running check and lets what follows it run. */
  const end = async () => {
    ends.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { state, check, head, end };
}

test('a blame of a workspace file is behind once HEAD is another commit', () => {
  const blame = (workspace: boolean, commit: string) => ({ workspace, target: { plainRel: 'a.txt', commit } });
  expect(isBehindHead(blame(true, HEAD), NEXT)).toBe(true);
  expect(isBehindHead(blame(true, HEAD), HEAD)).toBe(false);
  // The first commit, and a branch without one.
  expect(isBehindHead(blame(true, ''), HEAD)).toBe(true);
  expect(isBehindHead(blame(true, ''), undefined)).toBe(false);
  expect(isBehindHead(blame(true, HEAD), undefined)).toBe(true);
  // A version from the history is that commit's, wherever HEAD is.
  expect(isBehindHead(blame(false, HEAD), NEXT)).toBe(false);
});

test('HEAD is asked once after the states went quiet', async () => {
  const { check, head } = setup();
  for (let k = 0; k < 4; k++) {
    head.moved();
    await vi.advanceTimersByTimeAsync(HEAD_QUIET_MS - 1);
  }
  expect(check).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(check).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test('states that keep coming do not put the question off for ever', async () => {
  const { check, head } = setup();
  const start = Date.now();
  while (check.mock.calls.length === 0 && Date.now() - start < 60_000) {
    head.moved();
    await vi.advanceTimersByTimeAsync(HEAD_QUIET_MS / 2);
  }
  expect(Date.now() - start).toBeLessThanOrEqual(HEAD_MAX_WAIT_MS + HEAD_QUIET_MS / 2);
});

test('one check runs at a time, and what came during it asks once more', async () => {
  const { check, head, end } = setup();
  head.moved();
  await vi.advanceTimersByTimeAsync(HEAD_QUIET_MS);
  expect(check).toHaveBeenCalledTimes(1);
  head.moved();
  head.moved();
  await vi.advanceTimersByTimeAsync(10 * HEAD_MAX_WAIT_MS);
  expect(check).toHaveBeenCalledTimes(1);
  await end();
  await vi.advanceTimersByTimeAsync(HEAD_QUIET_MS);
  expect(check).toHaveBeenCalledTimes(2);
  await end();
  await vi.advanceTimersByTimeAsync(10 * HEAD_MAX_WAIT_MS);
  expect(check).toHaveBeenCalledTimes(2);
});

test('nothing is asked without an open blame of a workspace file', async () => {
  const { state, check, head } = setup(false);
  head.moved();
  expect(vi.getTimerCount()).toBe(0);
  // Closed during the wait.
  state.open = true;
  head.moved();
  state.open = false;
  await vi.advanceTimersByTimeAsync(HEAD_MAX_WAIT_MS);
  expect(check).not.toHaveBeenCalled();
});

test('clear drops the wait and what a running check would have asked', async () => {
  const { check, head, end } = setup();
  head.moved();
  head.clear();
  await vi.advanceTimersByTimeAsync(HEAD_MAX_WAIT_MS);
  expect(check).not.toHaveBeenCalled();

  head.moved();
  await vi.advanceTimersByTimeAsync(HEAD_QUIET_MS);
  head.moved();
  head.clear();
  // The next session asks while the old check has not come back.
  head.moved();
  await vi.advanceTimersByTimeAsync(HEAD_QUIET_MS);
  expect(check).toHaveBeenCalledTimes(2);
  await end();
  await vi.advanceTimersByTimeAsync(HEAD_MAX_WAIT_MS);
  expect(check).toHaveBeenCalledTimes(2);
});

test('a check that throws leaves the next one possible', async () => {
  const check = vi.fn(async () => {
    throw new Error('x');
  });
  const head = new HeadCheck({ open: () => true, check });
  head.moved();
  await vi.advanceTimersByTimeAsync(HEAD_QUIET_MS);
  head.moved();
  await vi.advanceTimersByTimeAsync(HEAD_QUIET_MS);
  expect(check).toHaveBeenCalledTimes(2);
});
