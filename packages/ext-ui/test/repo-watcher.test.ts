import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { watchRepo } from '../src/repo-watcher.js';
import type { Watch } from '../src/rewatch.js';

// What reaches the container from the host's watcher. A watcher that breaks and comes back is in rewatch.test.ts.

const BATCH_MS = 200;

function start(send?: (rels: string[]) => void) {
  const sent: string[][] = [];
  let listener: ((event: string, filename: unknown) => void) | undefined;
  let closed = false;
  const fake = ((path: string, options: unknown, onEvent: typeof listener) => {
    expect([path, options]).toEqual(['/clone', expect.objectContaining({ recursive: true })]);
    listener = onEvent;
    return Object.assign(new EventEmitter(), { close: () => void (closed = true) }) as unknown as FSWatcher;
  }) as unknown as Watch;
  const watcher = watchRepo('/clone', (rels) => {
    sent.push(rels);
    send?.(rels);
  }, () => {}, fake);
  return { sent, event: (filename: unknown) => listener!('change', filename), dispose: () => watcher.dispose(), closed: () => closed };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test('the events of 200 ms from the first one go out together, each path once', () => {
  const w = start();
  w.event('a');
  vi.advanceTimersByTime(BATCH_MS - 1);
  w.event('dir\\b');
  w.event('a');
  expect(w.sent).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(w.sent).toEqual([['a', 'dir/b']]);

  vi.advanceTimersByTime(10 * BATCH_MS);
  expect(w.sent).toHaveLength(1);
  w.event('c');
  vi.advanceTimersByTime(BATCH_MS);
  expect(w.sent).toEqual([['a', 'dir/b'], ['c']]);
});

test('an event without a name and more than 500 paths ask for a full rescan instead of a list', () => {
  const w = start();
  w.event('a');
  w.event(null);
  vi.advanceTimersByTime(BATCH_MS);
  expect(w.sent).toEqual([['']]);

  for (let i = 0; i < 500; i++) w.event(`f${i}`);
  vi.advanceTimersByTime(BATCH_MS);
  expect(w.sent[1]).toHaveLength(500);

  for (let i = 0; i < 501; i++) w.event(`f${i}`);
  vi.advanceTimersByTime(BATCH_MS);
  expect(w.sent[2]).toEqual(['']);
});

test('what git writes in .git sends nothing', () => {
  const w = start();
  for (const name of ['.git', '.git\\index.lock', '.GIT/HEAD']) w.event(name);
  vi.advanceTimersByTime(BATCH_MS);
  expect(w.sent).toEqual([]);
});

test('a batch that cannot be sent does not stop the next one', () => {
  let failing = true;
  const w = start(() => {
    if (failing) throw new Error('x');
  });
  w.event('a');
  vi.advanceTimersByTime(BATCH_MS);
  failing = false;
  w.event('b');
  vi.advanceTimersByTime(BATCH_MS);
  expect(w.sent).toEqual([['a'], ['b']]);
});

test('the batch that waits is not sent after dispose', () => {
  const w = start();
  w.event('a');
  w.dispose();
  expect(w.closed()).toBe(true);
  vi.advanceTimersByTime(10 * BATCH_MS);
  expect(w.sent).toEqual([]);
});

// Nothing waits here, so the late event starts a batch of its own.
test('an event that comes after dispose is not sent', () => {
  const w = start();
  w.dispose();
  w.event('b');
  vi.advanceTimersByTime(10 * BATCH_MS);
  expect(w.sent).toEqual([]);
});
