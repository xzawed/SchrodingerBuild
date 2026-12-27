import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchGitDirs } from '../src/git-watcher.js';
import { watchRepo } from '../src/repo-watcher.js';
import { REWATCH_DELAYS_MS, REWATCH_STEADY_MS, type Watch } from '../src/rewatch.js';

const CLONE = resolve('clone');

/** `fs.watch` with watchers the test breaks, and folders that cannot be watched while they are in `missing`. */
function fakeWatch() {
  const made: Array<{ path: string; watcher: EventEmitter & { closed: boolean }; event: (filename: string | null) => void }> = [];
  const missing = new Set<string>();
  const failure = () => Object.assign(new Error(`EPERM: operation not permitted, watch '${CLONE}'`), { code: 'EPERM', path: CLONE });
  const watch = ((path: string, _options: unknown, listener: (event: string, filename: string | null) => void) => {
    if (missing.has(path)) throw failure();
    const watcher = Object.assign(new EventEmitter(), { closed: false, close: () => void (watcher.closed = true) });
    made.push({ path, watcher, event: (filename) => listener('change', filename) });
    return watcher as unknown as FSWatcher;
  }) as Watch;
  return { watch, made, missing, last: () => made[made.length - 1], breakLast: () => made[made.length - 1].watcher.emit('error', failure()) };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('watchRepo', () => {
  function start() {
    const fs = fakeWatch();
    const sent: string[][] = [];
    const log: string[] = [];
    const watch = watchRepo(CLONE, (rels) => sent.push(rels), (line) => log.push(line), fs.watch);
    return { ...fs, sent, log, dispose: () => watch.dispose() };
  }

  it('is created again after an error, and the changes of the gap are read by a full rescan', () => {
    const w = start();
    w.breakLast();
    expect(w.made[0].watcher.closed).toBe(true);
    vi.advanceTimersByTime(REWATCH_DELAYS_MS[0] - 1);
    expect(w.made).toHaveLength(1);
    expect(w.sent).toEqual([['']]);

    vi.advanceTimersByTime(1);
    expect(w.made).toHaveLength(2);
    vi.advanceTimersByTime(200);
    expect(w.sent).toEqual([[''], ['']]);

    w.last().event('a.txt');
    vi.advanceTimersByTime(200);
    expect(w.sent.at(-1)).toEqual(['a.txt']);
  });

  it('logs one line per error with its name, and no path', () => {
    const w = start();
    w.breakLast();
    // Node closes a broken watcher; a second error of the same one says nothing new.
    w.made[0].watcher.emit('error', new TypeError('again'));
    expect(w.log).toEqual([`repository watcher stopped: Error; retry 1 of ${REWATCH_DELAYS_MS.length}`]);
  });

  it('waits longer each time and stops at the limit', () => {
    const w = start();
    const waits: number[] = [];
    for (let i = 0; i < REWATCH_DELAYS_MS.length; i++) {
      w.breakLast();
      const before = w.made.length;
      let waited = 0;
      while (w.made.length === before && waited < 2 * REWATCH_DELAYS_MS[i]) {
        vi.advanceTimersByTime(500);
        waited += 500;
      }
      waits.push(waited);
    }
    expect(waits).toEqual([...REWATCH_DELAYS_MS]);
    expect([...waits].sort((a, b) => a - b)).toEqual(waits);

    w.breakLast();
    const made = w.made.length;
    vi.advanceTimersByTime(24 * 3_600_000);
    expect(w.made).toHaveLength(made);
    expect(w.log).toHaveLength(REWATCH_DELAYS_MS.length + 1);
    expect(w.log.at(-1)).toBe('repository watcher stopped: Error; no more retries');
  });

  it('a folder that is not back yet counts as one more failure', () => {
    const w = start();
    w.missing.add(CLONE);
    w.breakLast();
    vi.advanceTimersByTime(REWATCH_DELAYS_MS[0]);
    expect(w.made).toHaveLength(1);
    expect(w.log).toHaveLength(2);
    w.missing.clear();
    vi.advanceTimersByTime(REWATCH_DELAYS_MS[1]);
    expect(w.made).toHaveLength(2);
  });

  it('a watcher that lived long enough starts from the first wait again', () => {
    const w = start();
    w.breakLast();
    vi.advanceTimersByTime(REWATCH_DELAYS_MS[0] + REWATCH_STEADY_MS);
    w.breakLast();
    expect(w.log.at(-1)).toContain('retry 1 of');
    vi.advanceTimersByTime(REWATCH_DELAYS_MS[0]);
    expect(w.made).toHaveLength(3);
  });

  it('dispose closes the watcher and drops the retry', () => {
    const open = start();
    open.dispose();
    expect(open.last().watcher.closed).toBe(true);

    const waiting = start();
    waiting.breakLast();
    waiting.dispose();
    vi.advanceTimersByTime(3_600_000);
    expect(waiting.made).toHaveLength(1);
    expect(waiting.sent).toEqual([]);
  });

  it('a folder that could not be watched at the start is not tried again', () => {
    const fs = fakeWatch();
    fs.missing.add(CLONE);
    const log: string[] = [];
    const watch = watchRepo(CLONE, () => {}, (line) => log.push(line), fs.watch);
    vi.advanceTimersByTime(3_600_000);
    expect(fs.made).toEqual([]);
    expect(log).toEqual([]);
    watch.dispose();
  });
});

describe('watchGitDirs', () => {
  it('watches a broken folder again and reads the state at the error and at the return; the others are left alone', () => {
    const fs = fakeWatch();
    const log: string[] = [];
    let calls = 0;
    const gitDir = resolve('clone', '.git');
    const watch = watchGitDirs(gitDir, gitDir, () => calls++, (line) => log.push(line), fs.watch);
    expect(fs.made.map((m) => m.path)).toEqual([gitDir, resolve(gitDir, 'refs')]);

    fs.made[0].watcher.emit('error', new RangeError('x'));
    expect(calls).toBe(1);
    expect(log).toEqual([`git folder watcher stopped: RangeError; retry 1 of ${REWATCH_DELAYS_MS.length}`]);
    vi.advanceTimersByTime(REWATCH_DELAYS_MS[0]);
    expect(calls).toBe(2);
    expect(fs.made.map((m) => m.path)).toEqual([gitDir, resolve(gitDir, 'refs'), gitDir]);
    expect(fs.made[1].watcher.closed).toBe(false);

    fs.last().event('HEAD');
    expect(calls).toBe(3);
    watch.dispose();
    fs.made[1].event('main');
    expect(calls).toBe(3);
    expect(fs.made.slice(1).every((m) => m.watcher.closed)).toBe(true);
  });
});
