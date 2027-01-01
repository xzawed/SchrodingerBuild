import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { FlushResult } from '@sbuild/ext-protocol';
import { END_SAVE_TIMEOUT_MS } from '../src/end-rules.js';
import { WRITE_OUT_QUIET_MS, WRITE_OUT_RETRY_MS, WriteOut, type WriteOutChoice, type WriteOutView, stopAction } from '../src/write-out.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const never = <T>() => new Promise<T>(() => {});
/** A call the test answers later. */
function held<T>() {
  const calls: Array<{ resolve(value: T): void; reject(err: unknown): void }> = [];
  return { calls, call: () => new Promise<T>((resolve, reject) => calls.push({ resolve, reject })) };
}

/** `answers[i]` is what the i-th flush says at once; the last one is said again after that. */
function setup(answers: Array<number | 'unknown' | 'rejects' | 'nothing'> = [], over: { save?(): Promise<void>; flush?(): Promise<FlushResult | undefined> } = {}) {
  const shown: WriteOutView[] = [];
  const notices: WriteOutView[] = [];
  const noticed = held<WriteOutChoice | undefined>();
  const picked = held<WriteOutChoice | undefined>();
  const lines: string[] = [];
  let round = 0;
  const flush = vi.fn(
    over.flush ??
      (async () => {
        const answer = answers[Math.min(round++, answers.length - 1)];
        if (answer === 'rejects') throw new Error('src/secret.ts');
        if (answer === 'nothing') return undefined;
        return answer === 'unknown' ? {} : { left: answer };
      }),
  );
  const stopAgain = vi.fn();
  const writeOut = new WriteOut({
    save: over.save ?? (async () => {}),
    flush,
    show: (view) => shown.push(view),
    notice: (view) => (notices.push(view), noticed.call()),
    pick: picked.call,
    log: (line) => lines.push(line),
    stopAgain,
  });
  const ends: string[] = [];
  const begin = () => void writeOut.run().then((end) => ends.push(end));
  return { writeOut, begin, ends, shown, notices, noticed, picked, lines, flush, stopAgain };
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

test('nothing left within 3 s: done, and nothing was said', async () => {
  const s = setup([2, 1, 0]);
  s.begin();
  await pass(2 * WRITE_OUT_RETRY_MS);
  expect(s.ends).toEqual(['done']);
  expect(s.notices).toEqual([]);
  expect(new Set(s.shown.map((v) => v.kind))).toEqual(new Set(['quiet']));
  // Also not later.
  await pass(60_000);
  expect(s.notices).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test('a save that hangs is left after 2 s and the flush begins; the 3 s count from the start', async () => {
  const s = setup([], { save: () => never(), flush: () => never() });
  s.begin();
  await pass(END_SAVE_TIMEOUT_MS - 1);
  expect(s.flush).not.toHaveBeenCalled();
  await pass(1);
  expect(s.flush).toHaveBeenCalledTimes(1);
  await pass(WRITE_OUT_QUIET_MS - END_SAVE_TIMEOUT_MS - 1);
  expect(s.notices).toEqual([]);
  await pass(1);
  expect(s.notices).toEqual([{ kind: 'writing' }]);
});

test('a save that fails does not keep the flush from running', async () => {
  const s = setup([0], { save: () => Promise.reject(new Error('no')) });
  s.begin();
  await pass(0);
  expect(s.ends).toEqual(['done']);
});

test('at 3 s one notice and the status, also while an answer is out', async () => {
  const flushes = held<FlushResult | undefined>();
  const s = setup([], { flush: flushes.call });
  s.begin();
  await pass(500);
  flushes.calls[0].resolve({ left: 7 });
  await pass(WRITE_OUT_QUIET_MS - 501);
  expect(s.notices).toEqual([]);
  expect(s.shown.at(-1)).toEqual({ kind: 'quiet' });
  await pass(1);
  expect(s.notices).toEqual([{ kind: 'writing', left: 7 }]);
  expect(s.shown.at(-1)).toEqual({ kind: 'writing', left: 7 });
  flushes.calls[1].resolve({ left: 3 });
  await pass(0);
  // The status follows; the notice stays the one it was.
  expect(s.shown.at(-1)).toEqual({ kind: 'writing', left: 3 });
  expect(s.notices).toHaveLength(1);
});

test('a closed notice keeps the phase, and askAgain offers the two choices', async () => {
  const s = setup([5, 4, 3, 2, 1, 1, 1]);
  s.begin();
  await pass(WRITE_OUT_QUIET_MS);
  s.noticed.calls[0].resolve(undefined);
  await pass(0);
  expect(s.ends).toEqual([]);
  const asked = s.writeOut.askAgain();
  s.picked.calls[0].resolve(undefined);
  await asked;
  await pass(0);
  expect(s.ends).toEqual([]);
  void s.writeOut.askAgain();
  s.picked.calls[1].resolve('keep');
  await pass(0);
  expect(s.ends).toEqual(['keep']);
});

describe.each(['now', 'keep'] as const)('%s', (choice) => {
  test.each([0, 4])('settles at once while a flush is out, and a late answer changes nothing: %i left', async (left) => {
    const flushes = held<FlushResult | undefined>();
    const s = setup([], { flush: flushes.call });
    s.begin();
    await pass(WRITE_OUT_QUIET_MS);
    s.noticed.calls[0].resolve(choice);
    await pass(0);
    expect(s.ends).toEqual([choice]);
    const views = s.shown.length;
    flushes.calls[0].resolve({ left });
    await pass(60_000);
    expect(s.ends).toEqual([choice]);
    expect(s.shown).toHaveLength(views);
    expect(s.flush).toHaveBeenCalledTimes(1);
    expect(s.lines).toHaveLength(1);
  });
});

test('not known is not 0 and never ends the phase: no answer, a rejection, no number', async () => {
  for (const answer of ['nothing', 'rejects', 'unknown'] as const) {
    const s = setup([answer]);
    s.begin();
    await pass(60_000);
    expect(s.ends).toEqual([]);
    expect(s.shown.at(-1)).toEqual({ kind: 'writing' });
    expect(s.notices).toEqual([{ kind: 'writing' }]);
    s.writeOut.supersede();
  }
});

test('a number that does not go down three times in a row is stuck, one that does is not', async () => {
  for (const [answers, view] of [
    [[5, 5, 5, 5], { kind: 'stuck', left: 5 }],
    [[5, 7, 6, 8], { kind: 'stuck', left: 8 }],
    [[5, 5, 5, 'unknown', 'unknown', 5], { kind: 'stuck', left: 5 }],
    [[5, 5, 5, 'unknown'], { kind: 'writing' }],
    [[5, 'unknown', 'unknown', 5], { kind: 'writing', left: 5 }],
    [[5, 5, 4, 4], { kind: 'writing', left: 4 }],
    [[9, 5, 7, 6], { kind: 'writing', left: 6 }],
  ] as const) {
    const s = setup([...answers]);
    s.begin();
    await pass((answers.length - 1) * WRITE_OUT_RETRY_MS);
    expect(s.shown.at(-1)).toEqual(view);
    expect(s.notices.filter((v) => v.kind === 'stuck')).toHaveLength(view.kind === 'stuck' ? 1 : 0);
    s.writeOut.supersede();
  }
});

test('stuck says so once, is over when the number goes down, and the earlier notice still answers', async () => {
  const s = setup([5, 5, 5, 5, 5, 'unknown', 4, 4]);
  s.begin();
  await pass(4 * WRITE_OUT_RETRY_MS);
  expect(s.notices).toEqual([{ kind: 'writing', left: 5 }, { kind: 'stuck', left: 5 }]);
  // Nothing was learned: still stuck.
  await pass(WRITE_OUT_RETRY_MS);
  expect(s.shown.at(-1)).toEqual({ kind: 'stuck', left: 5 });
  await pass(WRITE_OUT_RETRY_MS);
  expect(s.shown.at(-1)).toEqual({ kind: 'writing', left: 4 });
  expect(s.notices).toHaveLength(2);
  s.noticed.calls[0].resolve('now');
  await pass(0);
  expect(s.ends).toEqual(['now']);
});

test('an instant answer is asked again after 1 s, one that took longer at once', async () => {
  const flushes = held<FlushResult | undefined>();
  const s = setup([], { flush: flushes.call });
  s.begin();
  await pass(0);
  flushes.calls[0].resolve({ left: 2 });
  await pass(WRITE_OUT_RETRY_MS - 1);
  expect(s.flush).toHaveBeenCalledTimes(1);
  await pass(1);
  expect(s.flush).toHaveBeenCalledTimes(2);
  await pass(4_000);
  flushes.calls[1].resolve({ left: 2 });
  await pass(0);
  expect(s.flush).toHaveBeenCalledTimes(3);
});

describe('supersede', () => {
  test('during the save: no flush begins', async () => {
    const s = setup([0], { save: () => never() });
    s.begin();
    await pass(100);
    s.writeOut.supersede();
    await pass(60_000);
    expect(s.ends).toEqual(['superseded']);
    expect(s.flush).not.toHaveBeenCalled();
    expect(s.notices).toEqual([]);
  });

  test('during a flush and a pick: what is chosen later is ignored', async () => {
    const s = setup([], { flush: () => never() });
    s.begin();
    await pass(WRITE_OUT_QUIET_MS);
    void s.writeOut.askAgain();
    s.writeOut.supersede();
    s.picked.calls[0].resolve('keep');
    s.noticed.calls[0].resolve('now');
    await pass(60_000);
    expect(s.ends).toEqual(['superseded']);
  });

  test('a second run end is none: the first one counts', async () => {
    const s = setup([5]);
    s.begin();
    await pass(WRITE_OUT_QUIET_MS);
    s.noticed.calls[0].resolve('keep');
    await pass(0);
    // Between two questions: no timer stays behind.
    expect(vi.getTimerCount()).toBe(0);
    s.writeOut.supersede();
    expect(s.ends).toEqual(['keep']);
    expect(s.lines).toHaveLength(1);
  });
});

test('the end-now button of a notice that outlived a keep is a stop of its own; no other late answer is', async () => {
  for (const [first, late, again] of [
    ['keep', 'now', 1],
    ['keep', 'keep', 0],
    ['keep', undefined, 0],
    ['now', 'now', 0],
    ['superseded', 'now', 0],
  ] as const) {
    const s = setup([5]);
    s.begin();
    await pass(WRITE_OUT_QUIET_MS);
    void s.writeOut.askAgain();
    if (first === 'superseded') s.writeOut.supersede();
    else s.picked.calls[0].resolve(first);
    await pass(0);
    expect(s.stopAgain).not.toHaveBeenCalled();
    s.noticed.calls[0].resolve(late);
    await pass(0);
    expect(s.ends).toEqual([first]);
    expect(s.stopAgain, `${first}, then ${late}`).toHaveBeenCalledTimes(again);
  }
});

test('a notice or a pick that fails leaves the phase running', async () => {
  const s = setup([5]);
  s.begin();
  await pass(WRITE_OUT_QUIET_MS);
  s.noticed.calls[0].reject(new Error('no'));
  const asked = s.writeOut.askAgain();
  s.picked.calls[0].reject(new Error('no'));
  await asked;
  await pass(WRITE_OUT_RETRY_MS);
  expect(s.ends).toEqual([]);
});

test('the log has the end, the rounds, a count and milliseconds only', async () => {
  const done = setup(['rejects', 3, 0]);
  done.begin();
  await pass(2 * WRITE_OUT_RETRY_MS);
  expect(done.lines).toEqual(['write-out: done rounds=3 left=0 ms=2000']);
  const now = setup([3, 'unknown']);
  now.begin();
  await pass(WRITE_OUT_QUIET_MS);
  now.noticed.calls[0].resolve('now');
  await pass(0);
  expect(now.lines).toEqual(['write-out: now rounds=4 left=? ms=3000']);
});

test('what the stop command does', () => {
  const of = (ending: boolean, writing: boolean, ready: boolean) => stopAction({ ending, writing, ready });
  for (const writing of [false, true]) for (const ready of [false, true]) expect(of(true, writing, ready)).toBe('none');
  for (const ready of [false, true]) expect(of(false, true, ready)).toBe('ask');
  expect(of(false, false, true)).toBe('write-out');
  expect(of(false, false, false)).toBe('end');
});
