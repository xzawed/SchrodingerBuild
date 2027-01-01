import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { HEAD_MAX_WAIT_MS, HEAD_QUIET_MS, HeadCheck, isBehindHead, replacesLines, walkInTurn } from '../src/blame-head.js';
import type { BlameResult } from '../src/blame-run.js';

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

test('a blame that shows a walk the host failed is walked again at the same HEAD', () => {
  const blame = (workspace: boolean, hostFailed: boolean) => ({ workspace, target: { plainRel: 'a.txt', commit: HEAD }, result: { hostFailed } });
  // The first walk, or "read older history": there were no other lines to keep.
  expect(isBehindHead(blame(true, true), HEAD)).toBe(true);
  expect(isBehindHead(blame(true, false), HEAD)).toBe(false);
  expect(isBehindHead(blame(false, true), HEAD)).toBe(false);
});

test('a walk that the host failed leaves the lines shown, whether it started or not', () => {
  const result = (hostFailed: boolean): BlameResult => ({
    key: 1,
    noFile: false,
    owners: [{ kind: 'boundary', reason: hostFailed ? 'failed' : 'too-large' }],
    lines: ['a\n'],
    commits: new Map(),
    walkOrder: [],
    canContinue: false,
    hostFailed,
  });
  expect(replacesLines({ error: 'busy' })).toBe(false);
  expect(replacesLines(result(true))).toBe(false);
  // Also a comparison that ran out of time: walking again would most likely end there again.
  expect(replacesLines(result(false))).toBe(true);
});

/** Walks that end when told; `visible` can change between them. */
function walks(names: readonly string[], visible: Set<string>) {
  const started: string[] = [];
  const going = new Map<string, { end: () => void; fail: () => void; pass: () => void }>();
  const all = vi.fn();
  void walkInTurn(
    names,
    (name) => visible.has(name),
    (name, pass) =>
      new Promise<void>((resolve, reject) => {
        started.push(name);
        going.set(name, { end: resolve, fail: () => reject(new Error('x')), pass });
      }),
  ).then(all);
  const tell = async (name: string, what: 'end' | 'fail' | 'pass') => {
    going.get(name)?.[what]();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { started, tell, all };
}

test('the blames behind HEAD are walked one after another, a visible one first', async () => {
  const visible = new Set(['c']);
  const { started, tell, all } = walks(['a', 'b', 'c', 'd'], visible);
  expect(started).toEqual(['c']);
  // Looked at when the turn comes, not at the start.
  visible.clear();
  visible.add('d');
  await tell('c', 'end');
  expect(started).toEqual(['c', 'd']);
  await tell('d', 'end');
  expect(started).toEqual(['c', 'd', 'a']);
  // A walk that throws ends like any other.
  await tell('a', 'fail');
  expect(started).toEqual(['c', 'd', 'a', 'b']);
  expect(all).not.toHaveBeenCalled();
  await tell('b', 'end');
  expect(all).toHaveBeenCalledTimes(1);
});

test('a walk that waits for keys gives its turn away, once', async () => {
  const { started, tell, all } = walks(['a', 'b', 'c'], new Set());
  await tell('a', 'pass');
  expect(started).toEqual(['a', 'b']);
  // Its end and another wait are not the end of the walk whose turn it is.
  await tell('a', 'pass');
  await tell('a', 'end');
  expect(started).toEqual(['a', 'b']);
  await tell('b', 'end');
  await tell('c', 'pass');
  expect(all).toHaveBeenCalledTimes(1);
});

test('nothing behind HEAD is nothing to walk', async () => {
  const { started, all } = walks([], new Set());
  await vi.advanceTimersByTimeAsync(0);
  expect(started).toEqual([]);
  expect(all).toHaveBeenCalledTimes(1);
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
