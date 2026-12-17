import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type GitStateArgs, type GitUnavailableReason, MAX_MARK_RESOLVED, MAX_READ_OBJECTS } from '@sbuild/ext-protocol';
import type { GitContext } from '../src/host-git.js';
import {
  GIT_MAX_WAIT_MS,
  GIT_QUIET_MS,
  GIT_RETRY_MS,
  GitLoop,
  type GitLoopDeps,
  MAX_QUEUED_READS,
  resolvedNotice,
} from '../src/git-loop.js';
import { MESSAGE_IDS } from '../src/prompt-ids.js';
import manifest from '../package.json';

const CTX: GitContext = {
  cwd: 'clone',
  gitDir: 'clone/.git',
  commonDir: 'clone/.git',
  objectFormat: 'sha1',
  emptyTree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  hooksDir: 'hooks',
  version: [2, 56, 0],
};

const id = (c: string): string => c.repeat(40);
// Encrypted-looking repository paths; the log test searches for each of them.
const A = 'mfrggzdfmztwq/conflictaaaa';
const B = 'mfrggzdfmztwq/conflictbbbb';
const C = 'conflictcccc';
const D = 'changeddddd';
const E = 'untrackedeeee';
const ALL_PATHS = [A, B, C, D, E];

/** Conflicts A (UU), B (UU), C (AA); D changed; E untracked. */
function conflictState(seq: number): GitStateArgs {
  return {
    seq,
    available: true,
    operation: 'merge',
    conflictStyle: 'merge',
    truncated: false,
    entries: [
      { kind: 'unmerged', path: A, code: 'UU', base: id('1'), ours: id('2'), theirs: id('3') },
      { kind: 'unmerged', path: B, code: 'UU', base: id('4'), ours: id('5'), theirs: id('6') },
      { kind: 'unmerged', path: C, code: 'AA', ours: id('7'), theirs: id('8') },
      { kind: 'changed', path: D, head: id('9'), headMode: '100644', index: id('9'), indexMode: '100644', unstaged: 'modified' },
      { kind: 'untracked', path: E },
    ],
  };
}
const ALL_IDS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f'].map(id);

const blob = (objectId: string): Buffer => Buffer.from(`ciphertext of ${objectId.slice(0, 4)} \u0000ÿ`, 'latin1');

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Impl = Partial<Omit<GitLoopDeps, 'notifyResolved' | 'log' | 'setTimeout' | 'clearTimeout' | 'now'>>;

interface Harness {
  loop: GitLoop;
  /** States whose send resolved. */
  sent: GitStateArgs[];
  /** Every state handed to send. */
  sendCalls: GitStateArgs[];
  logs: string[];
  notices: Array<{ resolved: number; failed: number; refused: number }>;
  opens: number;
  /** `[seq, time]` of each readState call. */
  reads: Array<[number, number]>;
  readBlobsCalls: string[][];
  stillUnmergedCalls: string[][];
  addPathsCalls: string[][];
}

/** A loop on fake deps; every call is recorded, `impl` supplies the answer. */
function harness(impl: Impl = {}): Harness {
  const h = {
    sent: [],
    sendCalls: [],
    logs: [],
    notices: [],
    opens: 0,
    reads: [],
    readBlobsCalls: [],
    stillUnmergedCalls: [],
    addPathsCalls: [],
  } as unknown as Harness;
  const deps: GitLoopDeps = {
    open: async () => {
      h.opens++;
      return impl.open !== undefined ? impl.open() : CTX;
    },
    readState: async (ctx, seq) => {
      h.reads.push([seq, Date.now()]);
      return impl.readState !== undefined ? impl.readState(ctx, seq) : conflictState(seq);
    },
    readBlobs: async (ctx, ids) => {
      h.readBlobsCalls.push([...ids]);
      if (impl.readBlobs !== undefined) return impl.readBlobs(ctx, ids);
      return new Map(ids.map((i) => [i, blob(i)] as const));
    },
    stillUnmerged: async (ctx, paths) => {
      h.stillUnmergedCalls.push([...paths]);
      return impl.stillUnmerged !== undefined ? impl.stillUnmerged(ctx, paths) : new Set(paths);
    },
    addPaths: async (ctx, paths) => {
      h.addPathsCalls.push([...paths]);
      return impl.addPaths !== undefined ? impl.addPaths(ctx, paths) : { ok: true };
    },
    send: async (state) => {
      h.sendCalls.push(state);
      if (impl.send !== undefined) await impl.send(state);
      h.sent.push(state);
    },
    notifyResolved: (counts) => {
      h.notices.push(counts);
    },
    log: (line) => {
      h.logs.push(line);
    },
    setTimeout,
    clearTimeout,
    now: () => Date.now(),
    extraAllowed: impl.extraAllowed,
  };
  h.loop = new GitLoop(deps);
  return h;
}

/** Lets pending promise callbacks run without moving the clock. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test('the quiet, max-wait and retry times are the planned values', () => {
  expect(GIT_QUIET_MS).toBe(300);
  expect(GIT_MAX_WAIT_MS).toBe(2_000);
  expect(GIT_RETRY_MS).toBe(1_000);
  expect(MAX_QUEUED_READS).toBe(8);
});

test('the first state is read and sent when the loop starts', async () => {
  const h = harness();
  h.loop.start();
  await settle();
  expect(h.opens).toBe(1);
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0].seq).toBe(1);
  expect(h.sent[0]).toEqual(conflictState(1));
  // A second start does nothing.
  h.loop.start();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.sent).toHaveLength(1);
  h.loop.dispose();
});

test('triggers within the quiet time are read once', async () => {
  const h = harness();
  h.loop.start();
  await settle();
  for (let k = 0; k < 5; k++) {
    h.loop.trigger();
    await vi.advanceTimersByTimeAsync(25);
  }
  // The last trigger was 25 ms ago.
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS - 25 - 1);
  expect(h.reads).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.reads).toHaveLength(2);
  expect(h.sent.map((s) => s.seq)).toEqual([1, 2]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.reads).toHaveLength(2);
  h.loop.dispose();
});

test('a steady stream of triggers still reads every 2 s', async () => {
  const h = harness();
  h.loop.start();
  await settle();
  const t0 = Date.now();
  for (let t = 0; t < 6_000; t += 100) {
    h.loop.trigger();
    await vi.advanceTimersByTimeAsync(100);
  }
  const times = h.reads.slice(1).map(([, at]) => at - t0);
  expect(times).toEqual([GIT_MAX_WAIT_MS, 2 * GIT_MAX_WAIT_MS, 3 * GIT_MAX_WAIT_MS]);
  h.loop.dispose();
});

test('a trigger during a read reads again after it', async () => {
  const gate = deferred<void>();
  let calls = 0;
  const h = harness({
    readState: async (_ctx, seq) => {
      calls++;
      if (calls === 2) await gate.promise;
      return conflictState(seq);
    },
  });
  h.loop.start();
  await settle();
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  expect(h.reads).toHaveLength(2); // the second read waits on the gate
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS + GIT_MAX_WAIT_MS);
  expect(h.reads).toHaveLength(2);
  gate.resolve();
  await settle();
  expect(h.reads).toHaveLength(3);
  expect(h.sent.map((s) => s.seq)).toEqual([1, 2, 3]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.reads).toHaveLength(3);
  h.loop.dispose();
});

test('reads never overlap', async () => {
  let active = 0;
  let most = 0;
  const gates: Array<Deferred<void>> = [];
  const h = harness({
    readState: async (_ctx, seq) => {
      active++;
      most = Math.max(most, active);
      const gate = deferred<void>();
      gates.push(gate);
      await gate.promise;
      active--;
      return conflictState(seq);
    },
  });
  h.loop.start();
  for (let round = 0; round < 4; round++) {
    for (let k = 0; k < 30; k++) {
      h.loop.trigger();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(active).toBe(1);
    gates[gates.length - 1].resolve();
    await settle();
  }
  for (const gate of gates) gate.resolve();
  await vi.advanceTimersByTimeAsync(10_000);
  for (const gate of gates) gate.resolve();
  await settle();
  expect(most).toBe(1);
  h.loop.dispose();
});

test('a final unavailable reason is sent once and not retried', async () => {
  for (const reason of ['no-git', 'git-too-old', 'not-a-repo', 'hooks-folder'] as const) {
    const h = harness({ open: async () => ({ unavailable: reason }) });
    h.loop.start();
    await settle();
    expect(h.sent).toEqual([{ seq: 1, available: false, reason }]);
    expect(h.logs).toContain(`git unavailable: ${reason}`);
    h.loop.trigger();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.opens).toBe(1);
    expect(h.reads).toHaveLength(0);
    expect(h.sent).toHaveLength(1);
    h.loop.dispose();
  }

  // `failed` may pass: the next trigger opens again.
  let opens = 0;
  const h = harness({
    open: async () => (++opens === 1 ? { unavailable: 'failed' as GitUnavailableReason } : CTX),
  });
  h.loop.start();
  await settle();
  expect(h.sent).toEqual([{ seq: 1, available: false, reason: 'failed' }]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.opens).toBe(1); // no timer of its own
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  expect(h.opens).toBe(2);
  expect(h.sent[1]).toEqual(conflictState(2));
  h.loop.dispose();
});

test('a final reason whose send failed is sent again without opening again', async () => {
  let sends = 0;
  const h = harness({
    open: async () => ({ unavailable: 'no-git' }),
    send: async () => {
      if (++sends === 1) throw new Error('not delivered');
    },
  });
  h.loop.start();
  await settle();
  expect(h.sent).toHaveLength(0);
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  expect(h.opens).toBe(1);
  expect(h.sent).toEqual([{ seq: 2, available: false, reason: 'no-git' }]);
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.sendCalls).toHaveLength(2);
  h.loop.dispose();
});

test('a send that fails is retried on the next trigger', async () => {
  let sends = 0;
  const h = harness({
    send: async () => {
      if (++sends === 1) throw new Error('not delivered');
    },
  });
  h.loop.start();
  await settle();
  expect(h.sendCalls).toHaveLength(1);
  expect(h.sent).toHaveLength(0);
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  expect(h.sent.map((s) => s.seq)).toEqual([2]);
  // The read after the trigger covered the retry; no extra read follows.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.reads).toHaveLength(2);
  h.loop.dispose();
});

test('a failed send is also retried once after GIT_RETRY_MS, then only on triggers', async () => {
  const h = harness({
    send: async () => {
      throw new Error('not delivered');
    },
  });
  h.loop.start();
  await settle();
  expect(h.sendCalls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(GIT_RETRY_MS + GIT_QUIET_MS);
  expect(h.sendCalls).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.sendCalls).toHaveLength(2);
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  expect(h.sendCalls).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.sendCalls).toHaveLength(3);
  h.loop.dispose();
});

test('readObjects serves only object ids of the last state', async () => {
  const h = harness({
    // From seq 2 on, A and its stages are gone.
    readState: async (_ctx, seq) => {
      const state = conflictState(seq);
      if (seq >= 2 && state.available) state.entries = state.entries.filter((e) => e.path !== A);
      return state;
    },
  });
  h.loop.start();
  await settle();

  const unknown = id('e');
  const r = await h.loop.readObjects({ ids: [id('1'), id('9'), unknown, id('7')] });
  expect(h.readBlobsCalls).toEqual([[id('1'), id('9'), id('7')]]);
  expect(r).toEqual({
    ok: true,
    objects: [
      { id: id('1'), data: blob(id('1')).toString('base64') },
      { id: id('9'), data: blob(id('9')).toString('base64') },
      { id: unknown, error: 'unknown' },
      { id: id('7'), data: blob(id('7')).toString('base64') },
    ],
  });
  if (!r.ok) throw new Error('expected ok');
  const first = r.objects[0];
  expect('data' in first && Buffer.from(first.data, 'base64').equals(blob(id('1')))).toBe(true);

  // Too many ids, a name instead of an id, no list: bad-args, and git is not asked.
  expect(await h.loop.readObjects({ ids: ALL_IDS.slice(0, MAX_READ_OBJECTS + 1) })).toEqual({ ok: false, reason: 'bad-args' });
  expect(await h.loop.readObjects({ ids: [`HEAD:${A}`] })).toEqual({ ok: false, reason: 'bad-args' });
  expect(await h.loop.readObjects({ ids: [] })).toEqual({ ok: false, reason: 'bad-args' });
  expect(await h.loop.readObjects(undefined)).toEqual({ ok: false, reason: 'bad-args' });
  expect(h.readBlobsCalls).toHaveLength(1);

  // Only unknown ids: git is not asked.
  expect(await h.loop.readObjects({ ids: [unknown] })).toEqual({ ok: true, objects: [{ id: unknown, error: 'unknown' }] });
  expect(h.readBlobsCalls).toHaveLength(1);

  // A newer state drops A's stages.
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  expect(h.sent.map((s) => s.seq)).toEqual([1, 2]);
  const after = await h.loop.readObjects({ ids: [id('1'), id('4')] });
  expect(h.readBlobsCalls[1]).toEqual([id('4')]);
  expect(after).toEqual({
    ok: true,
    objects: [
      { id: id('1'), error: 'unknown' },
      { id: id('4'), data: blob(id('4')).toString('base64') },
    ],
  });
  h.loop.dispose();
});

test('readObjects serves state blobs and issued blobs only', async () => {
  const issued = new Set([id('a'), id('b')]);
  const h = harness({ extraAllowed: (objectId) => issued.has(objectId) });
  h.loop.start();
  await settle();
  const r = await h.loop.readObjects({ ids: [id('1'), id('a'), id('c'), id('b')] });
  expect(h.readBlobsCalls).toEqual([[id('1'), id('a'), id('b')]]);
  expect(r).toEqual({
    ok: true,
    objects: [
      { id: id('1'), data: blob(id('1')).toString('base64') },
      { id: id('a'), data: blob(id('a')).toString('base64') },
      { id: id('c'), error: 'unknown' },
      { id: id('b'), data: blob(id('b')).toString('base64') },
    ],
  });
  // The set is asked at each call: an id no longer issued is unknown, without git.
  issued.clear();
  expect(await h.loop.readObjects({ ids: [id('a')] })).toEqual({ ok: true, objects: [{ id: id('a'), error: 'unknown' }] });
  expect(h.readBlobsCalls).toHaveLength(1);
  h.loop.dispose();
});

test('readObjects passes on too-large and missing, and answers failed when git fails', async () => {
  let fail = false;
  const h = harness({
    readBlobs: async (_ctx, ids) => {
      if (fail) throw new Error(`cannot read ${ids.join(',')}`);
      return new Map<string, Buffer | 'too-large' | 'missing'>([
        [id('1'), 'too-large'],
        [id('2'), 'missing'],
      ]);
    },
  });
  h.loop.start();
  await settle();
  expect(await h.loop.readObjects({ ids: [id('1'), id('2'), id('3')] })).toEqual({
    ok: true,
    objects: [
      { id: id('1'), error: 'too-large' },
      { id: id('2'), error: 'missing' },
      // Not in the answer at all.
      { id: id('3'), error: 'missing' },
    ],
  });
  fail = true;
  expect(await h.loop.readObjects({ ids: [id('1')] })).toEqual({ ok: false, reason: 'failed' });
  h.loop.dispose();
});

test('readObjects before the first state or after dispose answers no-session', async () => {
  const gate = deferred<void>();
  const h = harness({
    readState: async (_ctx, seq) => {
      await gate.promise;
      return conflictState(seq);
    },
  });
  expect(await h.loop.readObjects({ ids: [id('1')] })).toEqual({ ok: false, reason: 'no-session' });
  expect(await h.loop.markResolved({ paths: [A] })).toEqual({ ok: false, reason: 'no-session' });
  h.loop.start();
  await settle();
  // Started, but the first state is still being read.
  expect(await h.loop.readObjects({ ids: [id('1')] })).toEqual({ ok: false, reason: 'no-session' });
  expect(await h.loop.markResolved({ paths: [A] })).toEqual({ ok: false, reason: 'no-session' });
  gate.resolve();
  await settle();
  expect((await h.loop.readObjects({ ids: [id('1')] })).ok).toBe(true);

  h.loop.dispose();
  expect(await h.loop.readObjects({ ids: [id('1')] })).toEqual({ ok: false, reason: 'no-session' });
  expect(await h.loop.markResolved({ paths: [A] })).toEqual({ ok: false, reason: 'no-session' });
  expect(h.readBlobsCalls).toHaveLength(1);
  expect(h.stillUnmergedCalls).toHaveLength(0);
  expect(h.notices).toHaveLength(0);
});

/** readBlobs that waits on its own gate per call and tracks how many run at once. */
function blockingBlobs() {
  const gates: Array<Deferred<void>> = [];
  const track = { active: 0, most: 0 };
  const readBlobs = async (_ctx: GitContext, ids: readonly string[]) => {
    track.active++;
    track.most = Math.max(track.most, track.active);
    const gate = deferred<void>();
    gates.push(gate);
    try {
      await gate.promise;
    } finally {
      track.active--;
    }
    return new Map(ids.map((i) => [i, blob(i)] as const));
  };
  return { gates, track, readBlobs };
}

/** Records a promise's result once it settles, so a test can see whether it is still pending. */
function watchResult<T>(p: Promise<T>): { value: T | undefined } {
  const box: { value: T | undefined } = { value: undefined };
  void p.then((v) => {
    box.value = v;
  });
  return box;
}

test('concurrent readObjects calls are served one at a time, in order', async () => {
  const blobs = blockingBlobs();
  const h = harness({ readBlobs: blobs.readBlobs });
  h.loop.start();
  await settle();
  // A diff view opens two documents at once.
  const first = watchResult(h.loop.readObjects({ ids: [id('2')] }));
  const second = watchResult(h.loop.readObjects({ ids: [id('3')] }));
  await settle();
  expect(h.readBlobsCalls).toEqual([[id('2')]]);
  blobs.gates[0].resolve();
  await settle();
  expect(first.value).toEqual({ ok: true, objects: [{ id: id('2'), data: blob(id('2')).toString('base64') }] });
  expect(h.readBlobsCalls).toEqual([[id('2')], [id('3')]]);
  expect(second.value).toBeUndefined();
  blobs.gates[1].resolve();
  await settle();
  expect(second.value).toEqual({ ok: true, objects: [{ id: id('3'), data: blob(id('3')).toString('base64') }] });
  expect(blobs.track.most).toBe(1);
  h.loop.dispose();
});

test('a readObjects call past the queue answers failed without starting git', async () => {
  const blobs = blockingBlobs();
  const h = harness({ readBlobs: blobs.readBlobs });
  h.loop.start();
  await settle();
  const ids = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(id);
  // One reads, MAX_QUEUED_READS wait.
  const accepted = ids.slice(0, 1 + MAX_QUEUED_READS).map((i) => watchResult(h.loop.readObjects({ ids: [i] })));
  await settle();
  const over = watchResult(h.loop.readObjects({ ids: [id('1')] }));
  await settle();
  expect(over.value).toEqual({ ok: false, reason: 'failed' });
  expect(h.readBlobsCalls).toHaveLength(1);
  // The queue drains in order, one git read at a time.
  for (let k = 0; k < accepted.length; k++) {
    blobs.gates[k].resolve();
    await settle();
  }
  expect(h.readBlobsCalls).toEqual(ids.slice(0, 1 + MAX_QUEUED_READS).map((i) => [i]));
  for (const r of accepted) expect(r.value?.ok).toBe(true);
  expect(blobs.track.most).toBe(1);
  // Room again afterwards.
  const later = watchResult(h.loop.readObjects({ ids: [id('9')] }));
  await settle();
  blobs.gates[blobs.gates.length - 1].resolve();
  await settle();
  expect(later.value?.ok).toBe(true);
  h.loop.dispose();
});

test('dispose answers queued readObjects calls with no-session', async () => {
  const blobs = blockingBlobs();
  const h = harness({ readBlobs: blobs.readBlobs });
  h.loop.start();
  await settle();
  const running = watchResult(h.loop.readObjects({ ids: [id('1')] }));
  const queued = [id('2'), id('3')].map((i) => watchResult(h.loop.readObjects({ ids: [i] })));
  await settle();
  h.loop.dispose();
  await settle();
  for (const r of queued) expect(r.value).toEqual({ ok: false, reason: 'no-session' });
  expect(h.readBlobsCalls).toHaveLength(1);
  blobs.gates[0].resolve();
  await settle();
  expect(running.value).toEqual({ ok: false, reason: 'no-session' });
  expect(h.readBlobsCalls).toHaveLength(1);
});

test('dispose while readBlobs runs answers no-session and hands out no ciphertext', async () => {
  const blobs = blockingBlobs();
  const h = harness({ readBlobs: blobs.readBlobs });
  h.loop.start();
  await settle();
  const pending = h.loop.readObjects({ ids: [id('1'), id('2')] });
  await settle();
  expect(h.readBlobsCalls).toHaveLength(1);
  h.loop.dispose();
  blobs.gates[0].resolve();
  const result = await pending;
  expect(result).toEqual({ ok: false, reason: 'no-session' });
  expect(JSON.stringify(result)).not.toContain(blob(id('1')).toString('base64'));
});

test('dispose while stillUnmerged runs stages nothing and answers no-session', async () => {
  const gate = deferred<void>();
  const h = harness({
    stillUnmerged: async (_ctx, paths) => {
      await gate.promise;
      return new Set(paths);
    },
  });
  h.loop.start();
  await settle();
  const pending = h.loop.markResolved({ paths: [A, B] });
  await settle();
  expect(h.stillUnmergedCalls).toEqual([[A, B]]);
  h.loop.dispose();
  gate.resolve();
  expect(await pending).toEqual({ ok: false, reason: 'no-session' });
  expect(h.addPathsCalls).toHaveLength(0);
  expect(h.notices).toHaveLength(0);
});

test('dispose stops the loop: no read, no send, no timer', async () => {
  const gate = deferred<void>();
  let calls = 0;
  const h = harness({
    readState: async (_ctx, seq) => {
      if (++calls === 2) await gate.promise;
      return conflictState(seq);
    },
  });
  h.loop.start();
  await settle();
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  expect(h.reads).toHaveLength(2);
  h.loop.trigger();
  h.loop.dispose();
  gate.resolve();
  await vi.advanceTimersByTimeAsync(10_000);
  // The read in flight finished after dispose: its state is not sent.
  expect(h.sendCalls).toHaveLength(1);
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.reads).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

test('markResolved adds only paths git still lists as unmerged', async () => {
  const h = harness({ stillUnmerged: async () => new Set([A, B]) });
  h.loop.start();
  await settle();
  const result = await h.loop.markResolved({ paths: [A, C] });
  expect(h.stillUnmergedCalls).toEqual([[A, C]]);
  expect(h.addPathsCalls).toEqual([[A]]);
  expect(result).toEqual({ ok: true, resolved: 1, failed: 0, refused: 1 });
  expect(h.notices).toEqual([{ resolved: 1, failed: 0, refused: 1 }]);
  // Then the state is read and sent once more.
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  expect(h.sent.map((s) => s.seq)).toEqual([1, 2]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.reads).toHaveLength(2);
  h.loop.dispose();
});

test('markResolved refuses paths that are not conflicts in the last state without asking git', async () => {
  const h = harness();
  h.loop.start();
  await settle();
  // D is changed, E untracked, the third is in no state at all.
  const result = await h.loop.markResolved({ paths: [D, E, 'nosuchpath', B] });
  expect(h.stillUnmergedCalls).toEqual([[B]]);
  expect(h.addPathsCalls).toEqual([[B]]);
  expect(result).toEqual({ ok: true, resolved: 1, failed: 0, refused: 3 });
  h.loop.dispose();
});

test('markResolved reports a failed add', async () => {
  const h = harness({ addPaths: async () => ({ ok: false }) });
  h.loop.start();
  await settle();
  const result = await h.loop.markResolved({ paths: [A, B, C] });
  expect(h.addPathsCalls).toEqual([[A, B, C]]);
  // One atomic add: none of them was staged.
  expect(result).toEqual({ ok: true, resolved: 0, failed: 3, refused: 0 });
  expect(h.notices).toEqual([{ resolved: 0, failed: 3, refused: 0 }]);
  h.loop.dispose();
});

test('markResolved counts the checked paths as failed when the check itself fails', async () => {
  const h = harness({
    stillUnmerged: async () => {
      throw new Error('ls-files failed');
    },
  });
  h.loop.start();
  await settle();
  const result = await h.loop.markResolved({ paths: [A, D] });
  expect(h.addPathsCalls).toHaveLength(0);
  expect(result).toEqual({ ok: true, resolved: 0, failed: 1, refused: 1 });
  expect(h.notices).toEqual([{ resolved: 0, failed: 1, refused: 1 }]);
  h.loop.dispose();
});

test('every markResolved call notifies, even when all paths were refused', async () => {
  const h = harness({ stillUnmerged: async () => new Set<string>() });
  h.loop.start();
  await settle();
  const result = await h.loop.markResolved({ paths: [A, B, C] });
  expect(h.addPathsCalls).toHaveLength(0);
  expect(result).toEqual({ ok: true, resolved: 0, failed: 0, refused: 3 });
  expect(h.notices).toEqual([{ resolved: 0, failed: 0, refused: 3 }]);
  await h.loop.markResolved({ paths: [D] });
  expect(h.notices).toHaveLength(2);
  h.loop.dispose();
});

test('markResolved rejects malformed arguments without asking git or notifying', async () => {
  const h = harness();
  h.loop.start();
  await settle();
  const many = Array.from({ length: MAX_MARK_RESOLVED + 1 }, (_, k) => `p${k}`);
  for (const raw of [{ paths: many }, { paths: [] }, { paths: ['../x'] }, { paths: ['.git/config'] }, { paths: [A, 3] }, null]) {
    expect(await h.loop.markResolved(raw)).toEqual({ ok: false, reason: 'bad-args' });
  }
  expect(h.stillUnmergedCalls).toHaveLength(0);
  expect(h.notices).toHaveLength(0);
  h.loop.dispose();
});

test('a second markResolved while one runs is busy', async () => {
  const gate = deferred<void>();
  const h = harness({
    stillUnmerged: async (_ctx, paths) => {
      await gate.promise;
      return new Set(paths);
    },
  });
  h.loop.start();
  await settle();
  const first = h.loop.markResolved({ paths: [A] });
  await settle();
  expect(await h.loop.markResolved({ paths: [B] })).toEqual({ ok: false, reason: 'busy' });
  gate.resolve();
  expect(await first).toEqual({ ok: true, resolved: 1, failed: 0, refused: 0 });
  // Free again afterwards.
  expect(await h.loop.markResolved({ paths: [B] })).toEqual({ ok: true, resolved: 1, failed: 0, refused: 0 });
  expect(h.notices).toHaveLength(2);
  h.loop.dispose();
});

test('log lines carry counts only', async () => {
  let sends = 0;
  const h = harness({
    send: async () => {
      if (++sends === 2) throw new Error(`gitState ${A} ${id('1')}`);
    },
    readBlobs: async (_ctx, ids) => {
      if (ids.length === 1) throw new Error(`cat-file ${ids[0]} ${B}`);
      return new Map(ids.map((i) => [i, blob(i)] as const));
    },
    stillUnmerged: async () => new Set([A]),
  });
  h.loop.start();
  await settle();
  h.loop.trigger();
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  await h.loop.readObjects({ ids: [id('1'), id('2'), id('e')] });
  await h.loop.readObjects({ ids: [id('3')] });
  await h.loop.markResolved({ paths: [A, C, D] });
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  h.loop.dispose();

  const unavailable = harness({ open: async () => ({ unavailable: 'hooks-folder' }) });
  unavailable.loop.start();
  await settle();
  unavailable.loop.dispose();

  const lines = [...h.logs, ...unavailable.logs];
  expect(lines).toContain('git state #1: entries=5 conflicts=3 op=merge truncated=false');
  expect(lines).toContain('git readObjects: requested=3 served=2');
  expect(lines).toContain('git markResolved: resolved=1 failed=0 refused=2');
  expect(lines).toContain('git unavailable: hooks-folder');
  const allowed = [
    /^git state #\d+: entries=\d+ conflicts=\d+ op=(?:none|merge|rebase|cherry-pick|revert) truncated=(?:true|false)$/,
    /^git state #\d+: send failed: \w+$/,
    /^git unavailable: (?:no-git|git-too-old|not-a-repo|hooks-folder|failed)$/,
    /^git readObjects: requested=\d+ served=\d+(?: failed: \w+)?$/,
    /^git markResolved: resolved=\d+ failed=\d+ refused=\d+$/,
  ];
  for (const line of lines) {
    expect(allowed.some((re) => re.test(line)), line).toBe(true);
    for (const path of ALL_PATHS) expect(line).not.toContain(path);
    for (const objectId of ALL_IDS) expect(line).not.toContain(objectId);
    expect(line).not.toContain('ciphertext');
  }
});

test('resolvedNotice: info without failures, a warning with them, counts in the text', () => {
  const ok = resolvedNotice({ resolved: 2, failed: 0, refused: 1 });
  expect(ok).toEqual({
    id: 'gitMarkResolved',
    severity: 'info',
    text: 'SchrodingerBuild: 컨테이너 창의 요청으로 충돌 파일 2개를 해결됨으로 표시했습니다(호스트 git add). 더 이상 충돌이 아니어서 건너뛴 것 1개. 병합 커밋은 호스트에서 하세요.',
  });
  const failed = resolvedNotice({ resolved: 0, failed: 3, refused: 4 });
  expect(failed).toEqual({
    id: 'gitMarkResolveFailed',
    severity: 'warn',
    text: 'SchrodingerBuild: 충돌 파일 3개를 해결됨으로 표시하지 못했습니다(표시함 0개, 건너뜀 4개). 호스트 git이 저장소를 쓰는 중이면 잠시 뒤 다시 하세요.',
  });
  expect(resolvedNotice({ resolved: 0, failed: 0, refused: 5 }).id).toBe('gitMarkResolved');
  for (const notice of [ok, failed]) expect((MESSAGE_IDS as readonly string[]).includes(notice.id)).toBe(true);
});

test('the UI git commands are contributed and hidden from the command palette', () => {
  const contributes = manifest.contributes as {
    commands: Array<{ command: string }>;
    menus?: { commandPalette?: Array<{ command: string; when?: string }> };
  };
  const commands = contributes.commands.map((c) => c.command);
  const hidden = contributes.menus?.commandPalette ?? [];
  for (const command of ['sbuild.ui.git.readObjects', 'sbuild.ui.git.markResolved']) {
    expect(commands).toContain(command);
    expect(hidden).toContainEqual({ command, when: 'false' });
  }
});
