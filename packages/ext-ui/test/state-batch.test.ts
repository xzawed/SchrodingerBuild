import { expect, test } from 'vitest';
import { clearWrites, updateTogether, type StateWriter } from '../src/state-batch.js';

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
