import { expect, test } from 'vitest';
import { STATE_ECHO_MS, clearWrites, quietDelayMs, updateTogether, type StateWriter } from '../src/state-batch.js';
import { STATE_SETTLE } from '../src/dev-settle.js';

/** A memento whose updates resolve only when released, recording what was asked when. */
function fakeState() {
  const calls: Array<[string, unknown]> = [];
  const pending: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  const state: StateWriter = {
    update(key, value) {
      calls.push([key, value]);
      return new Promise<void>((resolve, reject) => pending.push({ resolve, reject }));
    },
  };
  return { state, calls, pending };
}

test('every update is asked before any is awaited, so the editor sends them as one change', async () => {
  const { state, calls, pending } = fakeState();
  let settled = false;
  const done = updateTogether(state, [
    ['a', 1],
    ['b', undefined],
    ['c', { x: 1 }],
  ]).then(() => {
    settled = true;
  });
  // Synchronously, before any update has resolved.
  expect(calls).toEqual([
    ['a', 1],
    ['b', undefined],
    ['c', { x: 1 }],
  ]);
  pending[0].resolve();
  pending[1].resolve();
  await Promise.resolve();
  expect(settled).toBe(false);
  pending[2].resolve();
  await done;
  expect(settled).toBe(true);
});

test('a failed update fails the change, after every update was asked', async () => {
  const { state, calls, pending } = fakeState();
  const done = updateTogether(state, [
    ['a', 1],
    ['b', 2],
  ]);
  expect(calls).toHaveLength(2);
  pending[0].reject(Object.assign(new Error('x'), { name: 'StorageError' }));
  pending[1].resolve();
  await expect(done).rejects.toMatchObject({ name: 'StorageError' });
});

test('no entries is no write', async () => {
  const { state, calls } = fakeState();
  await updateTogether(state, []);
  expect(calls).toEqual([]);
});

test('clearing a key that holds nothing is no write', () => {
  expect(clearWrites('a', undefined)).toEqual([]);
  expect(clearWrites('a', 0)).toEqual([['a', undefined]]);
  expect(clearWrites('a', null)).toEqual([['a', undefined]]);
  expect(clearWrites('a', 1_700_000_000_000)).toEqual([['a', undefined]]);
});

// M8 Task 3 (Grok review of #228): a write that must not be the middle of three writes within an echo waits until
// this window's last write is past the echo bound.
test('quietDelayMs waits out the echo of the last write, and no longer', () => {
  expect(STATE_ECHO_MS).toBe(700);
  expect(quietDelayMs(1000, 1000)).toBe(STATE_ECHO_MS);
  expect(quietDelayMs(1500, 1000)).toBe(200);
  expect(quietDelayMs(1700, 1000)).toBe(0);
  expect(quietDelayMs(5000, 1000)).toBe(0);
});

test('the harness waits for the same echo bound', () => {
  expect(STATE_SETTLE.quietMs).toBe(STATE_ECHO_MS);
});
