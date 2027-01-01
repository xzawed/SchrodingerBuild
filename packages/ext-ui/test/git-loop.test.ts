import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  type CommitRefusal,
  type GitStateArgs,
  type GitUnavailableReason,
  MAX_MARK_RESOLVED,
  MAX_READ_OBJECTS,
  type StagedRow,
  stagedDigest,
  stagedRowsOf,
} from '@sbuild/ext-protocol';
import { type FileKind, type GitContext, READ_DEADLINE_MS, WRITE_DEADLINE_MS } from '../src/host-git.js';
import {
  GIT_MAX_WAIT_MS,
  GIT_QUIET_MS,
  GIT_RETRY_MS,
  GitLoop,
  type GitLoopDeps,
  MAX_QUEUED_READS,
  STILL_RUNNING_NOTICE,
  type WriteNotice,
  acceptGroups,
  commitNotice,
  pathRefusalNotice,
  resolvedNotice,
  stageNotice,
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
// Paths in the form of encrypted names; the log test searches for each of them.
const named = (word: string): string => word.padEnd(28, 'a');
const A = `${named('folder')}/${named('conflicta')}`;
const B = `${named('folder')}/${named('conflictb')}`;
const C = named('conflictc');
const D = named('changed');
const E = named('untracked');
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

type Impl = Partial<Omit<GitLoopDeps, 'notifyResolved' | 'notifyWrite' | 'log' | 'setTimeout' | 'clearTimeout' | 'now'>>;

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
  /** M11 write deps in call order, with their arguments after the context. */
  writeCalls: Array<[string, ...unknown[]]>;
  writeNotices: WriteNotice[];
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
    writeCalls: [],
    writeNotices: [],
  } as unknown as Harness;
  const call = <T>(name: string, args: unknown[], answer: () => T): T => {
    h.writeCalls.push([name, ...args]);
    return answer();
  };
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
    fileKinds: async (ctx, paths) =>
      call('fileKinds', [[...paths]], () => (impl.fileKinds ? impl.fileKinds(ctx, paths) : new Map(paths.map((p) => [p, 'file' as FileKind] as const)))),
    stagePaths: async (ctx, paths) => call('stagePaths', [[...paths]], () => (impl.stagePaths ? impl.stagePaths(ctx, paths) : { ok: true })),
    unstagePaths: async (ctx, paths, head) =>
      call('unstagePaths', [[...paths], head], () => (impl.unstagePaths ? impl.unstagePaths(ctx, paths, head) : { ok: true })),
    hasHead: async (ctx) => call('hasHead', [], () => (impl.hasHead ? impl.hasHead(ctx) : true)),
    readOperation: async (ctx) => call('readOperation', [], () => (impl.readOperation ? impl.readOperation(ctx) : 'none')),
    readIndexChanges: async (ctx, head) =>
      call('readIndexChanges', [head], () => (impl.readIndexChanges ? impl.readIndexChanges(ctx, head) : { conflicts: false, hidden: 0, rows: ROWS })),
    commitIdentity: async (ctx) => call('commitIdentity', [], () => (impl.commitIdentity ? impl.commitIdentity(ctx) : true)),
    signingOn: async (ctx) => call('signingOn', [], () => (impl.signingOn ? impl.signingOn(ctx) : false)),
    commitIndex: async (ctx, message, noEdit) =>
      call('commitIndex', [message, noEdit], () => (impl.commitIndex ? impl.commitIndex(ctx, message, noEdit) : { ok: true, commit: id('c'), detached: false })),
    send: async (state) => {
      h.sendCalls.push(state);
      if (impl.send !== undefined) await impl.send(state);
      h.sent.push(state);
    },
    notifyResolved: (counts) => {
      h.notices.push(counts);
    },
    notifyWrite: (notice) => {
      h.writeNotices.push(notice);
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
  const result = await h.loop.markResolved({ paths: [D, E, named('nosuchpath'), B] });
  expect(h.stillUnmergedCalls).toEqual([[B]]);
  expect(h.addPathsCalls).toEqual([[B]]);
  expect(result).toEqual({ ok: true, resolved: 1, failed: 0, refused: 3 });
  h.loop.dispose();
});

test('markResolved refuses and counts paths that are not encrypted, also one that is a conflict', async () => {
  const plain = 'plain.txt';
  const h = harness({
    readState: async (_ctx, seq) => {
      const state = conflictState(seq);
      if (state.available) state.entries.push({ kind: 'unmerged', path: plain, code: 'UU', base: id('a'), ours: id('b'), theirs: id('c') });
      return state;
    },
  });
  h.loop.start();
  await settle();
  // The call goes on without them.
  expect(await h.loop.markResolved({ paths: [plain, A, '../x', '.git/config', plain] })).toEqual({ ok: true, resolved: 1, failed: 0, refused: 3 });
  expect(h.stillUnmergedCalls).toEqual([[A]]);
  expect(h.addPathsCalls).toEqual([[A]]);
  // None of them left: no git, and still told.
  expect(await h.loop.markResolved({ paths: [plain] })).toEqual({ ok: true, resolved: 0, failed: 0, refused: 1 });
  expect(h.stillUnmergedCalls).toHaveLength(1);
  expect(h.notices).toEqual([
    { resolved: 1, failed: 0, refused: 3 },
    { resolved: 0, failed: 0, refused: 1 },
  ]);
  expect(h.logs.join('\n')).not.toContain(plain);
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
  for (const raw of [{ paths: many }, { paths: [] }, { paths: A }, { paths: [A, 3] }, null]) {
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
    text: 'SchrodingerBuild: 컨테이너 창의 요청으로 충돌 파일 2개를 해결됨으로 표시했습니다(호스트 git add). 더 이상 충돌이 아니어서 건너뛴 것 1개. 병합 커밋은 컨테이너 창이나 호스트에서 하세요.',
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
  for (const command of ['sbuild.ui.git.readObjects', 'sbuild.ui.git.markResolved', 'sbuild.ui.git.stage', 'sbuild.ui.git.unstage', 'sbuild.ui.git.commit']) {
    expect(commands).toContain(command);
    expect(hidden).toContainEqual({ command, when: 'false' });
  }
});

// ---- M11: stage, unstage, commit ----

/** An encrypted-looking name (base32 of 17 bytes), different for each n. */
const enc = (n: number): string => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let body = '';
  for (let k = n, i = 0; i < 27; i++, k = Math.floor(k / 32)) body += alphabet[k % 32];
  return `${body}a`;
};
const F = '100644';
const [P1, P2, P3, P4, P5, P6, P7, P8] = [1, 2, 3, 4, 5, 6, 7, 8].map(enc);
const PLAIN = 'plain.txt';
const MESSAGE = 'Commit canary 메시지 user@example.invalid';
const WRITE_PATHS = [P1, P2, P3, P4, P5, P6, P7, P8, PLAIN];

/**
 * P1 staged only (M.); P2 unstaged only (.M); P3 untracked; P4 deleted in the work tree (.D); P5/P6 a staged rename
 * pair (D. and A.); P7 a conflict; P8 both (MM); a plaintext name changed (.M).
 */
function writeState(seq: number, operation: 'none' | 'merge' | 'rebase' | 'cherry-pick' | 'revert' = 'none', truncated = false): GitStateArgs {
  return {
    seq,
    available: true,
    operation,
    conflictStyle: 'merge',
    truncated,
    entries: [
      { kind: 'changed', path: P1, head: id('1'), headMode: F, index: id('2'), indexMode: F, staged: 'modified' },
      { kind: 'changed', path: P2, head: id('3'), headMode: F, index: id('3'), indexMode: F, unstaged: 'modified' },
      { kind: 'untracked', path: P3 },
      { kind: 'changed', path: P4, head: id('4'), headMode: F, index: id('4'), indexMode: F, unstaged: 'deleted' },
      { kind: 'changed', path: P5, head: id('5'), headMode: F, staged: 'deleted' },
      { kind: 'changed', path: P6, index: id('6'), indexMode: F, staged: 'added' },
      { kind: 'unmerged', path: P7, code: 'UU', base: id('7'), ours: id('8'), theirs: id('9') },
      { kind: 'changed', path: P8, head: id('a'), headMode: F, index: id('b'), indexMode: F, staged: 'modified', unstaged: 'modified' },
      { kind: 'changed', path: PLAIN, head: id('d'), headMode: F, index: id('d'), indexMode: F, unstaged: 'modified' },
    ],
  };
}
const ROWS: StagedRow[] = stagedRowsOf((writeState(1) as Extract<GitStateArgs, { available: true }>).entries);
const DIGEST = stagedDigest(ROWS);

async function writeHarness(impl: Impl = {}, operation: Parameters<typeof writeState>[1] = 'none', truncated = false): Promise<Harness> {
  const h = harness({ readState: async (_ctx, seq) => writeState(seq, operation, truncated), ...impl });
  h.loop.start();
  await settle();
  return h;
}
const writes = (h: Harness) => h.writeCalls.filter(([name]) => name === 'stagePaths' || name === 'unstagePaths' || name === 'commitIndex');

test('acceptGroups refuses plaintext names, paths not in the last state and wrong kinds', () => {
  const state = writeState(1);
  expect(acceptGroups(state, [[P2], [P3], [P1], [P7], [PLAIN], [enc(99)], [P8], [P4]], 'stage')).toEqual({ accepted: [P2, P3, P8, P4], refused: 4 });
  expect(acceptGroups(state, [[P1], [P5, P6], [P2], [P3], [P7], [P8]], 'unstage')).toEqual({ accepted: [P1, P5, P6, P8], refused: 3 });
  expect(acceptGroups({ seq: 1, available: false, reason: 'failed' }, [[P1], [P2]], 'unstage')).toEqual({ accepted: [], refused: 2 });
});

test('a group with one refused path is refused whole', () => {
  const state = writeState(1);
  // The new side of a pair is not a regular file: the old side does not go to git either.
  const files = new Map<string, FileKind>([
    [P4, 'absent'],
    [P3, 'other'],
  ]);
  expect(acceptGroups(state, [[P4, P3]], 'stage', files)).toEqual({ accepted: [], refused: 2 });
  expect(acceptGroups(state, [[P5, P2]], 'unstage')).toEqual({ accepted: [], refused: 2 });
  expect(acceptGroups(state, [[P5, P6]], 'unstage')).toEqual({ accepted: [P5, P6], refused: 0 });
});

test('an absent untracked path is refused, an absent tracked one is staged', async () => {
  const files = new Map<string, FileKind>([
    [P3, 'absent'],
    [P4, 'absent'],
    [P2, 'file'],
  ]);
  expect(acceptGroups(writeState(1), [[P3], [P4], [P2]], 'stage', files)).toEqual({ accepted: [P4, P2], refused: 1 });

  const h = await writeHarness({ fileKinds: async () => files });
  expect(await h.loop.stage({ groups: [[P3], [P4], [P2]] })).toEqual({ ok: true, staged: 2, failed: 0, refused: 1 });
  expect(h.writeCalls).toEqual([['fileKinds', [P3, P4, P2]], ['readOperation'], ['stagePaths', [P4, P2]]]);
  expect(h.writeNotices.map((n) => n.id)).toEqual(['gitStageIncomplete']);
  h.loop.dispose();
});

test('unstage reads HEAD and passes it on; a stage that git refuses counts every path as failed', async () => {
  const h = await writeHarness({ hasHead: async () => false, stagePaths: async () => ({ ok: false }) });
  expect(await h.loop.unstage({ groups: [[P1], [P5, P6]] })).toEqual({ ok: true, unstaged: 3, failed: 0, refused: 0 });
  // HEAD first: the git directory is the last thing read before git writes.
  expect(h.writeCalls).toEqual([['hasHead'], ['readOperation'], ['unstagePaths', [P1, P5, P6], false]]);
  // Everything done: no notification.
  expect(h.writeNotices).toEqual([]);
  expect(await h.loop.stage({ groups: [[P2], [P3]] })).toEqual({ ok: true, staged: 0, failed: 2, refused: 0 });
  expect(h.writeNotices).toHaveLength(1);
  expect(h.writeNotices[0].text).toContain('호스트 git이 저장소를 쓰는 중이면 잠시 뒤 다시 하세요.');
  h.loop.dispose();
});

test('stage, unstage and commit answer operation during rebase, cherry-pick and revert; unstage also during a merge', async () => {
  for (const operation of ['rebase', 'cherry-pick', 'revert'] as const) {
    const h = await writeHarness({}, operation);
    expect(await h.loop.stage({ groups: [[P2]] })).toEqual({ ok: false, reason: 'operation' });
    expect(await h.loop.unstage({ groups: [[P1]] })).toEqual({ ok: false, reason: 'operation' });
    expect(await h.loop.commit({ message: MESSAGE, digest: DIGEST })).toEqual({ ok: false, reason: 'operation' });
    expect(h.writeCalls).toEqual([]);
    h.loop.dispose();
  }
  const merge = await writeHarness({ readOperation: async () => 'merge' }, 'merge');
  expect(await merge.loop.unstage({ groups: [[P1]] })).toEqual({ ok: false, reason: 'operation' });
  expect(await merge.loop.stage({ groups: [[P2]] })).toEqual({ ok: true, staged: 1, failed: 0, refused: 0 });
  expect(await merge.loop.commit({ message: MESSAGE, digest: DIGEST })).toEqual({ ok: true, commit: id('c'), detached: false });
  expect(writes(merge).map(([name]) => name)).toEqual(['stagePaths', 'commitIndex']);
  merge.loop.dispose();
});

test('an operation started after the last state is refused before git writes', async () => {
  const h = await writeHarness({ readOperation: async () => 'rebase' });
  expect(await h.loop.stage({ groups: [[P2]] })).toEqual({ ok: false, reason: 'operation' });
  expect(await h.loop.unstage({ groups: [[P1]] })).toEqual({ ok: false, reason: 'operation' });
  expect(await h.loop.commit({ message: MESSAGE, digest: DIGEST })).toEqual({ ok: false, reason: 'operation' });
  expect(writes(h)).toEqual([]);
  // Every call that wrote nothing for a live session is told in the container window (design 5.3).
  expect(h.writeNotices.map((n) => n.id)).toEqual(['gitStageIncomplete', 'gitStageIncomplete', 'gitCommitFailed']);
  expect(h.writeNotices[0].text).toBe('SchrodingerBuild: 컨테이너 창의 요청을 스테이징하지 못했습니다. 호스트 git이 rebase, cherry-pick 또는 revert 중입니다. 호스트에서 마치세요.');
  expect(h.writeNotices[1].text).toBe(
    'SchrodingerBuild: 컨테이너 창의 요청을 스테이징에서 빼지 못했습니다. 호스트 git이 병합, rebase, cherry-pick 또는 revert 중입니다. 호스트에서 마치세요.',
  );
  // An unreadable git directory is not taken for "none".
  const unreadable = await writeHarness({ readOperation: async () => undefined });
  expect(await unreadable.loop.stage({ groups: [[P2]] })).toEqual({ ok: false, reason: 'failed' });
  expect(await unreadable.loop.unstage({ groups: [[P1]] })).toEqual({ ok: false, reason: 'failed' });
  expect(await unreadable.loop.commit({ message: MESSAGE, digest: DIGEST })).toEqual({ ok: false, reason: 'failed' });
  expect(writes(unreadable)).toEqual([]);
  expect(unreadable.writeNotices.map((n) => n.text)).toEqual([
    'SchrodingerBuild: 컨테이너 창의 요청을 스테이징하지 못했습니다. 호스트 git이 저장소를 쓰는 중이면 잠시 뒤 다시 하세요.',
    'SchrodingerBuild: 컨테이너 창의 요청을 스테이징에서 빼지 못했습니다. 호스트 git이 저장소를 쓰는 중이면 잠시 뒤 다시 하세요.',
    'SchrodingerBuild: 컨테이너 창의 요청을 커밋하지 못했습니다. 호스트 git이 커밋하지 못했습니다. 호스트 git이 저장소를 쓰는 중이면 잠시 뒤 다시 하세요.',
  ]);
  h.loop.dispose();
  unreadable.loop.dispose();
});

test('writes are one at a time across markResolved, stage, unstage and commit', async () => {
  const gate = deferred<void>();
  const h = await writeHarness({
    stagePaths: async () => {
      await gate.promise;
      return { ok: true };
    },
  });
  const first = h.loop.stage({ groups: [[P2]] });
  await settle();
  expect(await h.loop.markResolved({ paths: [P7] })).toEqual({ ok: false, reason: 'busy' });
  expect(await h.loop.stage({ groups: [[P3]] })).toEqual({ ok: false, reason: 'busy' });
  expect(await h.loop.unstage({ groups: [[P1]] })).toEqual({ ok: false, reason: 'busy' });
  expect(await h.loop.commit({ message: MESSAGE, digest: DIGEST })).toEqual({ ok: false, reason: 'busy' });
  gate.resolve();
  expect(await first).toEqual({ ok: true, staged: 1, failed: 0, refused: 0 });
  expect(await h.loop.unstage({ groups: [[P1]] })).toEqual({ ok: true, unstaged: 1, failed: 0, refused: 0 });
  h.loop.dispose();
});

test('commit checks in order and calls git commit only when all pass', async () => {
  const cases: Array<[CommitRefusal, Impl, Parameters<typeof writeState>[1], boolean]> = [
    ['too-many', {}, 'none', true],
    ['operation', {}, 'revert', false],
    ['no-identity', { commitIdentity: async () => false }, 'none', false],
    ['signing', { signingOn: async () => true }, 'none', false],
    ['conflicts', { readIndexChanges: async () => ({ conflicts: true, hidden: 0, rows: [] }) }, 'none', false],
    ['hidden', { readIndexChanges: async () => ({ conflicts: false, hidden: 1, rows: ROWS }) }, 'none', false],
    ['nothing-staged', { readIndexChanges: async () => ({ conflicts: false, hidden: 0, rows: [] }) }, 'none', false],
    ['changed', { readIndexChanges: async () => ({ conflicts: false, hidden: 0, rows: ROWS.slice(1) }) }, 'none', false],
    ['failed', { commitIndex: async () => ({ ok: false }) }, 'none', false],
    ['failed', { readIndexChanges: async () => Promise.reject(new Error(`diff-index ${P1}`)) }, 'none', false],
  ];
  for (const [reason, impl, operation, truncated] of cases) {
    const h = await writeHarness(impl, operation, truncated);
    expect(await h.loop.commit({ message: MESSAGE, digest: DIGEST }), reason).toEqual({ ok: false, reason });
    if (reason !== 'failed' || impl.commitIndex === undefined) expect(writes(h), reason).toEqual([]);
    expect(h.writeNotices.map((n) => n.id), reason).toEqual(['gitCommitFailed']);
    h.loop.dispose();
  }

  const h = await writeHarness();
  expect(await h.loop.commit({ message: MESSAGE, digest: DIGEST })).toEqual({ ok: true, commit: id('c'), detached: false });
  expect(h.writeCalls).toEqual([['commitIdentity'], ['signingOn'], ['hasHead'], ['readOperation'], ['readIndexChanges', true], ['commitIndex', MESSAGE, false]]);
  expect(h.writeNotices.map((n) => n.id)).toEqual(['gitCommitted']);
  h.loop.dispose();
});

test('a merge commits without staged changes and takes git\'s message for a blank one', async () => {
  const empty = stagedDigest([]);
  const merge = await writeHarness({ readOperation: async () => 'merge', readIndexChanges: async () => ({ conflicts: false, hidden: 0, rows: [] }) }, 'merge');
  expect(await merge.loop.commit({ message: ' \n\t', digest: empty })).toEqual({ ok: true, commit: id('c'), detached: false });
  expect(writes(merge)).toEqual([['commitIndex', ' \n\t', true]]);
  expect(await merge.loop.commit({ message: MESSAGE, digest: empty })).toMatchObject({ ok: true });
  expect(writes(merge)[1]).toEqual(['commitIndex', MESSAGE, false]);
  merge.loop.dispose();

  // Without a merge a blank message is bad-args before any git; also when the merge ended on the host meanwhile.
  const none = await writeHarness();
  expect(await none.loop.commit({ message: '  ', digest: DIGEST })).toEqual({ ok: false, reason: 'bad-args' });
  expect(none.writeCalls).toEqual([]);
  expect(none.writeNotices).toEqual([]);
  none.loop.dispose();
  const ended = await writeHarness({ readOperation: async () => 'none' }, 'merge');
  expect(await ended.loop.commit({ message: '\n', digest: DIGEST })).toEqual({ ok: false, reason: 'bad-args' });
  expect(writes(ended)).toEqual([]);
  ended.loop.dispose();
});

test('commit refuses with changed when the index gained a path the container did not show', async () => {
  const extra: StagedRow = { path: enc(42), staged: 'added', index: id('e'), indexMode: F };
  const h = await writeHarness({ readIndexChanges: async () => ({ conflicts: false, hidden: 0, rows: [...ROWS, extra] }) });
  expect(await h.loop.commit({ message: MESSAGE, digest: DIGEST })).toEqual({ ok: false, reason: 'changed' });
  expect(writes(h)).toEqual([]);
  h.loop.dispose();
});

test('stage, unstage and commit reject malformed arguments without git or a notification', async () => {
  const h = await writeHarness();
  for (const raw of [null, {}, { groups: [] }, { groups: [[PLAIN]] }, { groups: [[P1, P2, P3]] }, { groups: [[P1], [P1]] }]) {
    expect(await h.loop.stage(raw)).toEqual({ ok: false, reason: 'bad-args' });
    expect(await h.loop.unstage(raw)).toEqual({ ok: false, reason: 'bad-args' });
  }
  for (const raw of [null, { message: MESSAGE }, { message: MESSAGE, digest: 'x' }, { message: 'a\0b', digest: DIGEST }]) {
    expect(await h.loop.commit(raw)).toEqual({ ok: false, reason: 'bad-args' });
  }
  expect(h.writeCalls).toEqual([]);
  expect(h.writeNotices).toEqual([]);
  h.loop.dispose();
});

test('withGit tells a loop before its first state from one that ended', async () => {
  const h = harness({ readState: async (_ctx, seq) => conflictState(seq) });
  const run = vi.fn(async () => 'ran');
  expect(h.loop.starting).toBe(true);
  expect(await h.loop.withGit(run)).toBe('not-ready');
  h.loop.start();
  await settle();
  expect(h.loop.starting).toBe(false);
  expect(await h.loop.withGit(run)).toBe('ran');
  h.loop.dispose();
  expect(h.loop.starting).toBe(false);
  expect(await h.loop.withGit(run)).toBe('no-session');
  expect(run).toHaveBeenCalledTimes(1);

  const ended = harness();
  ended.loop.dispose();
  expect(await ended.loop.withGit(run)).toBe('no-session');
});

test('stage, unstage and commit before the first state or after dispose answer no-session', async () => {
  const h = harness({ readState: async (_ctx, seq) => writeState(seq) });
  expect(await h.loop.stage({ groups: [[P2]] })).toEqual({ ok: false, reason: 'no-session' });
  expect(await h.loop.commit({ message: MESSAGE, digest: DIGEST })).toEqual({ ok: false, reason: 'no-session' });
  h.loop.start();
  await settle();
  h.loop.dispose();
  expect(await h.loop.unstage({ groups: [[P1]] })).toEqual({ ok: false, reason: 'no-session' });
  expect(h.writeCalls).toEqual([]);

  // Disposed while the files are checked: nothing is staged.
  const gate = deferred<Map<string, FileKind>>();
  const d = await writeHarness({ fileKinds: () => gate.promise });
  const pending = d.loop.stage({ groups: [[P2]] });
  await settle();
  d.loop.dispose();
  gate.resolve(new Map([[P2, 'file']]));
  expect(await pending).toEqual({ ok: false, reason: 'no-session' });
  expect(writes(d)).toEqual([]);
  expect(d.writeNotices).toEqual([]);

  // Disposed while HEAD is read: neither the index nor git commit runs.
  const headGate = deferred<boolean>();
  const c = await writeHarness({ hasHead: () => headGate.promise });
  const committing = c.loop.commit({ message: MESSAGE, digest: DIGEST });
  await settle();
  c.loop.dispose();
  headGate.resolve(true);
  expect(await committing).toEqual({ ok: false, reason: 'no-session' });
  expect(c.writeCalls.map(([name]) => name)).toEqual(['commitIdentity', 'signingOn', 'hasHead']);
  expect(c.writeNotices).toEqual([]);
});

test('a write that throws logs its error name once', async () => {
  const h = await writeHarness({
    stagePaths: async () => Promise.reject(new TypeError(`add ${P2}`)),
    readIndexChanges: async () => Promise.reject(new RangeError(`diff-index ${P1}`)),
  });
  expect(await h.loop.stage({ groups: [[P2]] })).toEqual({ ok: false, reason: 'failed' });
  expect(await h.loop.commit({ message: MESSAGE, digest: DIGEST })).toEqual({ ok: false, reason: 'failed' });
  const lines = h.logs.filter((line) => line.startsWith('git stage') || line.startsWith('git commit'));
  expect(lines).toEqual(['git stage: failed: TypeError', 'git commit: failed: RangeError']);
  h.loop.dispose();
});

test('the state is read again after every write', async () => {
  const h = await writeHarness();
  await h.loop.stage({ groups: [[P2]] });
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  await h.loop.unstage({ groups: [[P1]] });
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  await h.loop.commit({ message: MESSAGE, digest: DIGEST });
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  // Also after a refusal: the container's view was out of date.
  await h.loop.commit({ message: MESSAGE, digest: stagedDigest([]) });
  await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
  expect(h.sent.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5]);
  h.loop.dispose();
});

test('notices carry counts and the short id, never the message, a path or an email', async () => {
  const committed = commitNotice({ ok: true, commit: id('c'), detached: false }, 3);
  expect(committed).toEqual({
    id: 'gitCommitted',
    severity: 'info',
    text: `SchrodingerBuild: 컨테이너 창의 요청으로 커밋했습니다: ${id('c').slice(0, 7)}, 파일 3개. push는 호스트에서 하세요.`,
  });
  const detached = commitNotice({ ok: true, commit: id('c'), detached: true }, 1);
  expect(detached.severity).toBe('warn');
  expect(detached.text).toContain('브랜치가 아닌 HEAD(분리됨)에 커밋했습니다. 호스트에서 브랜치를 만들지 않으면 이 커밋을 잃을 수 있습니다.');
  const reasons: CommitRefusal[] = ['too-many', 'operation', 'conflicts', 'hidden', 'nothing-staged', 'changed', 'no-identity', 'signing', 'failed', 'bad-args'];
  const failures = reasons.map((reason) => commitNotice({ ok: false, reason }, 0));
  for (const notice of failures) expect(notice).toMatchObject({ id: 'gitCommitFailed', severity: 'warn' });
  expect(new Set(failures.map((n) => n.text)).size).toBe(reasons.length);
  expect(commitNotice({ ok: false, reason: 'signing' }, 0).text).toContain('서명 커밋은 호스트에서 하세요');
  expect(stageNotice('stage', { done: 2, failed: 0, refused: 0 })).toBeUndefined();
  expect(stageNotice('unstage', { done: 0, failed: 0, refused: 2 })).toEqual({
    id: 'gitStageIncomplete',
    severity: 'warn',
    text: 'SchrodingerBuild: 컨테이너 창의 요청 중 경로 2개를 스테이징에서 빼지 못했습니다(뺌 0개, 실패 0개, 건너뜀 2개). 목록이 바뀌었거나 컨테이너 창에서 다룰 수 없는 항목입니다.',
  });
  for (const notice of [committed, detached, ...failures]) expect((MESSAGE_IDS as readonly string[]).includes(notice.id)).toBe(true);
  expect((MESSAGE_IDS as readonly string[]).includes('gitStageIncomplete')).toBe(true);

  // Through the loop: the message and the paths never reach a notification.
  const h = await writeHarness({ fileKinds: async (_ctx, paths) => new Map(paths.map((p) => [p, 'other' as FileKind] as const)) });
  await h.loop.stage({ groups: [[P2], [P3]] });
  await h.loop.commit({ message: MESSAGE, digest: DIGEST });
  await h.loop.commit({ message: MESSAGE, digest: stagedDigest([]) });
  expect(h.writeNotices).toHaveLength(3);
  for (const { text } of h.writeNotices) {
    expect(text).not.toContain('canary');
    expect(text).not.toContain('@');
    for (const path of WRITE_PATHS) expect(text).not.toContain(path);
  }
  h.loop.dispose();
});

test('write log lines carry counts and codes only', async () => {
  const h = await writeHarness({
    stagePaths: async () => Promise.reject(new Error(`add ${P2} ${MESSAGE}`)),
    commitIdentity: async () => Promise.reject(new Error(`var ${MESSAGE}`)),
  });
  // P1 has nothing unstaged: refused, P2 goes to git, which throws.
  await h.loop.stage({ groups: [[P2], [P1]] });
  await h.loop.unstage({ groups: [[P1], [P5, P6]] });
  await h.loop.commit({ message: MESSAGE, digest: DIGEST });
  h.loop.dispose();
  const ok = await writeHarness();
  await ok.loop.commit({ message: MESSAGE, digest: DIGEST });
  await ok.loop.stage({ groups: [[P3]] });
  ok.loop.dispose();

  const lines = [...h.logs, ...ok.logs].filter((line) => !line.startsWith('git state #'));
  expect(lines).toContain('git stage: failed: Error');
  // Once, with its error name (Grok review).
  expect(lines).not.toContain('git stage: failed');
  expect(lines).toContain('git commit: failed: Error');
  expect(lines).toContain('git stage: done=1 failed=0 refused=0');
  expect(lines).toContain('git unstage: done=3 failed=0 refused=0');
  expect(lines).toContain('git commit: ok files=4 detached=false');
  const allowed = [
    /^git (?:stage|unstage): done=\d+ failed=\d+ refused=\d+$/,
    /^git (?:stage|unstage): (?:no-session|bad-args|busy|operation|still-running|failed)$/,
    /^git (?:stage|unstage|commit): failed: \w+$/,
    /^git commit: ok files=\d+ detached=(?:true|false)$/,
    /^git commit: [a-z-]+$/,
  ];
  for (const line of lines) {
    expect(allowed.some((re) => re.test(line)), line).toBe(true);
    expect(line).not.toContain('canary');
    for (const path of WRITE_PATHS) expect(line).not.toContain(path);
    expect(line).not.toContain(id('c'));
  }
});

// ---- one deadline for each command ----

test('the container waits longer for an answer than the host takes to give one', () => {
  const source = (file: string): string => readFileSync(join(__dirname, '..', '..', 'ext-workspace', 'src', file), 'utf8');
  const constant = (file: string, name: string): number => {
    const found = new RegExp(`export const ${name} = ([\\d_]+);`).exec(source(file));
    if (found === null) throw new Error(`${name} is not in ${file}`);
    return Number(found[1].replaceAll('_', ''));
  };
  const readWait = constant('git-model.ts', 'GIT_HOST_TIMEOUT_MS');
  const writeWait = constant('git-write.ts', 'GIT_WRITE_TIMEOUT_MS');
  expect([READ_DEADLINE_MS, readWait]).toEqual([25_000, 30_000]);
  expect([WRITE_DEADLINE_MS, writeWait]).toEqual([120_000, 150_000]);
  // Room for the answer itself: up to eight objects in base64, or a state read between two timers.
  expect(readWait - READ_DEADLINE_MS).toBeGreaterThanOrEqual(5_000);
  expect(writeWait - WRITE_DEADLINE_MS).toBeGreaterThanOrEqual(5_000);

  // Which wait each command gets: the write wait for every index write, the default (`hostCall`) for the others.
  const wiring = source('extension.ts');
  const longWaits = [...wiring.matchAll(/UI_GIT(?:_HISTORY)?\.(\w+), args\), GIT_WRITE_TIMEOUT_MS\)/g)].map((m) => m[1]).sort();
  expect(longWaits).toEqual(['commit', 'markResolved', 'stage', 'unstage']);
  const defaultWaits = [...wiring.matchAll(/hostCall\(\(\) => vscode\.commands\.executeCommand<\w+>\(UI_GIT(?:_HISTORY)?\.(\w+)(?:, args)?\)\)/g)].map((m) => m[1]);
  expect([...new Set(defaultWaits)].sort()).toEqual(['changes', 'compare', 'log', 'readObjects', 'refs']);
  // No call of a command goes by with a third kind of wait.
  expect(longWaits.length + defaultWaits.length).toBe([...wiring.matchAll(/hostCall\(\(\) =>/g)].length);
  expect(source('git-model.ts')).toContain('timeoutMs: number = GIT_HOST_TIMEOUT_MS,');
});

test('every git call of a command gets the deadline of its arrival, the wait for the slot included', async () => {
  const seen: Array<[string, number | undefined]> = [];
  const blobs = blockingBlobs();
  const note = <T>(name: string, value: T) => async (ctx: GitContext): Promise<T> => {
    seen.push([name, ctx.deadline]);
    return value;
  };
  const h = await writeHarness({
    readBlobs: (ctx, ids) => {
      seen.push(['readBlobs', ctx.deadline]);
      return blobs.readBlobs(ctx, ids);
    },
    stillUnmerged: note('stillUnmerged', new Set([P7])),
    addPaths: note('addPaths', { ok: true }),
    hasHead: note('hasHead', true),
    stagePaths: note('stagePaths', { ok: true }),
    unstagePaths: note('unstagePaths', { ok: true }),
    commitIdentity: note('commitIdentity', true),
    signingOn: note('signingOn', false),
    readIndexChanges: note('readIndexChanges', { conflicts: false, hidden: 0, rows: ROWS }),
    commitIndex: note('commitIndex', { ok: true, commit: id('c'), detached: false } as const),
  });
  const start = Date.now();
  const first = h.loop.readObjects({ ids: [id('1')] });
  await vi.advanceTimersByTimeAsync(1_000);
  // Waits its turn: its time runs from now, not from when the slot is free.
  const second = h.loop.withGit(note('history', 'done'));
  await vi.advanceTimersByTimeAsync(4_000);
  blobs.gates[0].resolve();
  expect((await first).ok).toBe(true);
  expect(await second).toBe('done');
  expect(seen).toEqual([
    ['readBlobs', start + READ_DEADLINE_MS],
    ['history', start + 1_000 + READ_DEADLINE_MS],
  ]);

  const deadlines = async (run: () => Promise<unknown>): Promise<string[]> => {
    seen.length = 0;
    const until = Date.now() + WRITE_DEADLINE_MS;
    await run();
    expect(new Set(seen.map(([, deadline]) => deadline))).toEqual(new Set([until]));
    await vi.advanceTimersByTimeAsync(5_000);
    return seen.map(([name]) => name);
  };
  expect(await deadlines(() => h.loop.markResolved({ paths: [P7] }))).toEqual(['stillUnmerged', 'addPaths']);
  expect(await deadlines(() => h.loop.stage({ groups: [[P2]] }))).toEqual(['stagePaths']);
  expect(await deadlines(() => h.loop.unstage({ groups: [[P1]] }))).toEqual(['hasHead', 'unstagePaths']);
  expect(await deadlines(() => h.loop.commit({ message: MESSAGE, digest: DIGEST }))).toEqual([
    'commitIdentity',
    'signingOn',
    'hasHead',
    'readIndexChanges',
    'commitIndex',
  ]);
  h.loop.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

test('a call whose turn does not come by its deadline leaves the queue and never reaches git', async () => {
  const blobs = blockingBlobs();
  const h = harness({ readBlobs: blobs.readBlobs });
  h.loop.start();
  await settle();
  const ran: string[] = [];
  const running = watchResult(h.loop.readObjects({ ids: [id('1')] }));
  await vi.advanceTimersByTimeAsync(1_000);
  const object = watchResult(h.loop.readObjects({ ids: [id('2')] }));
  const history = watchResult(h.loop.withGit(async () => ran.push('early')));
  await vi.advanceTimersByTimeAsync(1_000);
  const later = watchResult(h.loop.withGit(async () => ran.push('later')));
  await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS - 1_001);
  expect([object.value, history.value]).toEqual([undefined, undefined]);
  await vi.advanceTimersByTimeAsync(1);
  expect(object.value).toEqual({ ok: false, reason: 'failed' });
  expect(history.value).toBe('busy');
  // The slot goes to the call that still has time, past the two that left.
  blobs.gates[0].resolve();
  await settle();
  expect(running.value?.ok).toBe(true);
  expect(later.value).toBe(1);
  expect(ran).toEqual(['later']);
  expect(h.readBlobsCalls).toEqual([[id('1')]]);
  expect(vi.getTimerCount()).toBe(0);
  h.loop.dispose();
});

const STILL_RUNNING = { ok: false, reason: 'still-running' };

/** Each write command on `writeState`, with the dep whose git does not end. */
const WRITE_COMMANDS = [
  ['stage', 'stagePaths', (loop: GitLoop) => loop.stage({ groups: [[P2]] })],
  ['unstage', 'unstagePaths', (loop: GitLoop) => loop.unstage({ groups: [[P1]] })],
  ['commit', 'commitIndex', (loop: GitLoop) => loop.commit({ message: MESSAGE, digest: DIGEST })],
  ['markResolved', 'addPaths', (loop: GitLoop) => loop.markResolved({ paths: [P7] })],
] as const;

test('a write whose git outlives the deadline answers still-running and keeps the write slot until git has exited', async () => {
  for (const [name, dep, run] of WRITE_COMMANDS) {
    for (const done of [true, false]) {
      const git = deferred<boolean>();
      let writes = 0;
      const h = await writeHarness({ [dep]: async () => (++writes === 1 ? { running: git.promise } : { ok: false }) });
      expect(await run(h.loop), name).toEqual(STILL_RUNNING);
      // Said once, as a result nobody knows yet: neither done nor failed.
      expect(h.writeNotices, name).toEqual([STILL_RUNNING_NOTICE]);
      expect(h.notices).toHaveLength(0);
      expect(h.logs.at(-1)).toBe(`git ${name}: still-running`);

      // Whatever comes meanwhile is busy, for as long as git takes.
      await vi.advanceTimersByTimeAsync(10 * WRITE_DEADLINE_MS);
      for (const [other, , again] of WRITE_COMMANDS) expect(await again(h.loop), `${name}, then ${other}`).toEqual({ ok: false, reason: 'busy' });
      expect(writes).toBe(1);

      const reads = h.reads.length;
      git.resolve(done);
      await settle();
      expect(h.logs.at(-1)).toBe(`git ${name}: ended after the limit: ${done ? 'done' : 'failed'}`);
      // The state is read again, and the next write goes to git.
      await vi.advanceTimersByTimeAsync(GIT_QUIET_MS);
      expect(h.reads.length).toBe(reads + 1);
      await run(h.loop);
      expect(writes).toBe(2);
      h.loop.dispose();
    }
  }
});

test('the still-running notice is fixed text and the only one for that answer', () => {
  expect(STILL_RUNNING_NOTICE).toEqual({
    id: 'gitWriteStillRunning',
    severity: 'warn',
    text:
      'SchrodingerBuild: 호스트 git이 제한 시간 안에 끝나지 않아 그대로 두었습니다. 요청한 일이 되었는지는 아직 모릅니다. ' +
      'git이 끝나면 목록을 다시 읽으니 그때 확인하세요. 그때까지 컨테이너 창의 다른 git 쓰기는 하지 않습니다.',
  });
  expect((MESSAGE_IDS as readonly string[]).includes(STILL_RUNNING_NOTICE.id)).toBe(true);
  expect(pathRefusalNotice('stage', 'still-running')).toBe(STILL_RUNNING_NOTICE);
  expect(pathRefusalNotice('unstage', 'still-running')).toBe(STILL_RUNNING_NOTICE);
  expect(commitNotice({ ok: false, reason: 'still-running' }, 0)).toBe(STILL_RUNNING_NOTICE);
});

test('dispose waits for no git: not for a read, a write, or one left running', async () => {
  const blobs = blockingBlobs();
  const hung = deferred<{ ok: boolean }>();
  const left = deferred<boolean>();
  let stages = 0;
  const h = await writeHarness({ readBlobs: blobs.readBlobs, unstagePaths: () => hung.promise, stagePaths: async () => (stages++, { running: left.promise }) });
  const ended = await writeHarness({ unstagePaths: () => hung.promise });
  expect(await h.loop.stage({ groups: [[P2]] })).toEqual(STILL_RUNNING);
  const read = watchResult(h.loop.readObjects({ ids: [id('1')] }));
  const queued = watchResult(h.loop.withGit(async () => 'ran'));
  const write = watchResult(ended.loop.unstage({ groups: [[P1]] }));
  await settle();
  const logs = [h.logs.length, ended.logs.length];

  // Synchronous: the end of the session goes on in the same turn, with no timer left behind.
  expect(h.loop.dispose()).toBeUndefined();
  expect(ended.loop.dispose()).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
  await settle();
  expect(queued.value).toBe('no-session');
  expect(read.value).toBeUndefined();
  expect(write.value).toBeUndefined();

  // The git left running ends later: nothing is read, sent, logged or said for a session that is over.
  const { length: sent } = h.sendCalls;
  left.resolve(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.sendCalls).toHaveLength(sent);
  expect([h.logs.length, ended.logs.length]).toEqual(logs);
  expect(await h.loop.stage({ groups: [[P2]] })).toEqual({ ok: false, reason: 'no-session' });
  expect(stages).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});
