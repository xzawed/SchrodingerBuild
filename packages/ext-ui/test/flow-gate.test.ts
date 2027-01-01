import { expect, test, vi } from 'vitest';
import { OneAtATime, onChoice } from '../src/flow-gate.js';

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

test('OneAtATime refuses a call while one runs, lets the caller say so, and accepts the next one after it', async () => {
  const gate = new OneAtATime();
  const held = deferred<void>();
  let runs = 0;
  let refused = 0;
  const first = gate.run(
    async () => {
      runs++;
      await held.promise;
    },
    () => refused++,
  );
  expect(refused).toBe(0);
  await gate.run(
    async () => {
      runs++;
    },
    () => refused++,
  );
  expect(runs).toBe(1);
  expect(refused).toBe(1);
  held.resolve();
  await first;
  await gate.run(async () => {
    runs++;
  });
  expect(runs).toBe(2);
});

test('OneAtATime is free again after the flow throws', async () => {
  const gate = new OneAtATime();
  await expect(gate.run(async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
  let runs = 0;
  await gate.run(async () => {
    runs++;
  });
  expect(runs).toBe(1);
});

test('a notification button answered after the flow returned runs outside the gate, so the next start is not ignored', async () => {
  const gate = new OneAtATime();
  const answer = deferred<string | undefined>();
  let startedAgain = false;
  await gate.run(async () => {
    onChoice(answer.promise, '연결', () =>
      gate.run(async () => {
        startedAgain = true;
      }),
    );
  });
  // Free while the notification is still open.
  const refused = vi.fn();
  await gate.run(async () => {}, refused);
  expect(refused).not.toHaveBeenCalled();
  answer.resolve('연결');
  await new Promise((r) => setTimeout(r, 0));
  expect(startedAgain).toBe(true);
});

test('onChoice does nothing for another button or a dismissed notification, and swallows failures', async () => {
  let calls = 0;
  onChoice(Promise.resolve('나중에'), '연결', () => calls++);
  onChoice(Promise.resolve(undefined), '연결', () => calls++);
  onChoice(Promise.resolve('연결'), '연결', () => Promise.reject(new Error('x')));
  onChoice(Promise.reject(new Error('y')), '연결', () => calls++);
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toBe(0);
});
