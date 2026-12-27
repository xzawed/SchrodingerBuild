import { expect, test } from 'vitest';
import { cancelSignal, unlessCanceled } from '../src/start-rules.js';

test('a step that fails after the start was canceled shows nothing', () => {
  const aborter = new AbortController();
  const shown: unknown[][] = [];
  const show = unlessCanceled(aborter.signal, (...args: [string, number]) => void shown.push(args));
  show('failed', 1);
  aborter.abort();
  show('failed', 2);
  expect(shown).toEqual([['failed', 1]]);
});

test('the cancel button of the progress notice is a signal, also when it was pressed before', () => {
  let press!: () => void;
  const signal = cancelSignal({
    isCancellationRequested: false,
    onCancellationRequested: (listener) => {
      press = listener;
    },
  });
  expect(signal.aborted).toBe(false);
  press();
  expect(signal.aborted).toBe(true);
  // The editor calls a listener added after the press only later.
  expect(cancelSignal({ isCancellationRequested: true, onCancellationRequested: () => {} }).aborted).toBe(true);
});
