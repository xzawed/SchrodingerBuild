import { describe, expect, test } from 'vitest';
import { STATE_ECHO_MS, WindowState, clearWrites, quietDelayMs, updateTogether, type StateWriter } from '../src/state-batch.js';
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

describe('WindowState', () => {
  /** A clock that only `sleep` moves, and a memento that notes the time of each update. */
  function windowState() {
    let at = 1_000;
    const writes: Array<[number, string, unknown]> = [];
    const memento: StateWriter = {
      update: async (key, value) => {
        writes.push([at, key, value]);
      },
    };
    const sleep = async (ms: number) => {
      const until = at + ms;
      await Promise.resolve();
      at = Math.max(at, until);
    };
    return { state: new WindowState(memento, { now: () => at, sleep }), writes, pass: (ms: number) => (at += ms) };
  }

  test('a write that can wait comes after the echo of the last one', async () => {
    const { state, writes, pass } = windowState();
    await state.write([['shown', 1]]);
    pass(150);
    await state.writeLater([['never', true]]);
    expect(writes).toEqual([
      [1_000, 'shown', 1],
      [1_000 + STATE_ECHO_MS, 'never', true],
    ]);
    pass(STATE_ECHO_MS);
    await state.writeLater([['seen', 2]]);
    expect(writes.at(-1)).toEqual([1_000 + 2 * STATE_ECHO_MS, 'seen', 2]);
  });

  test('the echo is counted from when the write was done, not from when it was asked', async () => {
    let at = 0;
    const writes: Array<[number, string]> = [];
    const slow: StateWriter = {
      update: async (key) => {
        writes.push([at, key]);
        await Promise.resolve();
        at += 400;
      },
    };
    const state = new WindowState(slow, { now: () => at, sleep: async (ms) => { at += ms; } });
    await state.write([['a', 1]]);
    await state.writeLater([['b', 2]]);
    expect(writes).toEqual([[0, 'a'], [400 + STATE_ECHO_MS, 'b']]);
  });

  test('two that wait at the same time do not write together', async () => {
    const { state, writes } = windowState();
    await state.write([['shown', 1]]);
    await Promise.all([state.writeLater([['a', 1]]), state.writeLater([['b', 2]])]);
    expect(writes.map(([at]) => at)).toEqual([1_000, 1_000 + STATE_ECHO_MS, 1_000 + 2 * STATE_ECHO_MS]);
  });

  test('without a write before it nothing waits, and no entries is no write and moves no clock', async () => {
    const { state, writes } = windowState();
    await state.write([]);
    await state.writeLater([['a', 1]]);
    expect(writes).toEqual([[1_000, 'a', 1]]);
  });

  test('a record that is no longer wanted after the wait is not written', async () => {
    const { state, writes } = windowState();
    await state.write([['shown', 1]]);
    let ended = false;
    const later = state.writeLater([['a', 1]], () => ended);
    ended = true;
    await later;
    expect(writes).toHaveLength(1);
  });

  test('a write that failed counts as made: it may have been stored', async () => {
    let at = 0;
    const slept: number[] = [];
    const failing: StateWriter = { update: () => Promise.reject(new Error('x')) };
    const state = new WindowState(failing, { now: () => at, sleep: async (ms) => { slept.push(ms); at += ms; } });
    await expect(state.write([['a', 1]])).rejects.toThrow('x');
    await expect(state.writeLater([['b', 2]])).rejects.toThrow('x');
    expect(slept).toEqual([STATE_ECHO_MS]);
  });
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
