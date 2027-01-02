import { expect, test, vi } from 'vitest';
import { encryptPath } from '@sbuild/crypto';
import {
  type ChangeEntry,
  type CommitInfo,
  type GitStateArgs,
  type GitUnavailableReason,
  MAX_GIT_ENTRIES,
  UI_GIT_HISTORY,
  parseChangesResult,
  parseCompareResult,
  parseLogResult,
  parseRefsResult,
} from '@sbuild/ext-protocol';
import { GitLoop, type GitLoopDeps, MAX_QUEUED_READS } from '../src/git-loop.js';
import type { GitContext } from '../src/host-git.js';
import { HistoryArgumentError } from '../src/host-history.js';
import { HistoryLoop, type HistoryDeps, ISSUED_BLOBS_MAX, ISSUED_COMMITS_MAX, IssuedIds } from '../src/history-loop.js';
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
/** The context as a command's git calls get it: with the command's deadline. */
const GIT = { ...CTX, deadline: expect.any(Number) as number };

const id = (c: string): string => c.repeat(40);
/** A blob id of commit `c`'s change: `side` 0 old, 1 new. */
const blobOf = (c: string, side: 0 | 1): string => `${'b'.repeat(38)}${c}${side}`;
const NAME_KEY = Buffer.alloc(32, 7);
const enc = (plain: string): string => encryptPath(NAME_KEY, plain);
const PATH = enc('secret/dir/file.txt');
/** The blob the git state holds. */
const STATE_BLOB = id('9');

/**
 * Commits and their parents: 1 → 2 → 3 (root); 4 → 3 (a tag); 5 merges 2 and 4; 7's parent 8 is not in the
 * repository (shallow boundary).
 */
const GRAPH: Record<string, string[]> = { '1': ['2'], '2': ['3'], '3': [], '4': ['3'], '5': ['2', '4'], '7': ['8'] };
const PERSON = { name: 'Secret Author', email: 'secret.author@example.invalid', time: 1_700_000_000, tz: '+0900' };
const info = (c: string): CommitInfo => ({
  id: id(c),
  parents: GRAPH[c].map(id),
  author: PERSON,
  committer: PERSON,
  subject: `secret subject ${c}`,
  body: '',
  messageTruncated: false,
});
const COMMITS = new Map(Object.keys(GRAPH).map((c) => [id(c), info(c)]));
const PRESENT = new Set([...COMMITS.keys()]);
const charOf = (commit: string): string => commit[0];
const entriesOf = (commit: string): ChangeEntry[] => [{ path: PATH, status: 'M', oldId: blobOf(charOf(commit), 0), newId: blobOf(charOf(commit), 1) }];

function state(seq: number): GitStateArgs {
  return {
    seq,
    available: true,
    operation: 'none',
    conflictStyle: 'merge',
    truncated: false,
    entries: [{ kind: 'changed', path: enc('state.txt'), head: STATE_BLOB, headMode: '100644', index: STATE_BLOB, indexMode: '100644', unstaged: 'modified' }],
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type GitImpl = Partial<Pick<GitLoopDeps, 'open' | 'readBlobs'>>;
type HistoryImpl = Partial<Omit<HistoryDeps, 'log'>>;

/** A real GitLoop on fake host git, and a HistoryLoop on fake host history functions; every call is recorded. */
function harness(impl: HistoryImpl = {}, gitImpl: GitImpl = {}) {
  const logs: string[] = [];
  const sent: GitStateArgs[] = [];
  const readBlobsCalls: string[][] = [];
  let history: HistoryLoop | undefined;
  const git = new GitLoop({
    open: async () => (gitImpl.open !== undefined ? gitImpl.open() : CTX),
    readState: async (_ctx, seq) => state(seq),
    readBlobs: async (ctx, ids) => {
      readBlobsCalls.push([...ids]);
      if (gitImpl.readBlobs !== undefined) return gitImpl.readBlobs(ctx, ids);
      return new Map(ids.map((i) => [i, Buffer.from(`ciphertext ${i.slice(-2)}`)] as const));
    },
    stillUnmerged: async () => new Set(),
    addPaths: async () => ({ ok: true }),
    fileKinds: async () => new Map(),
    stagePaths: async () => ({ ok: false }),
    unstagePaths: async () => ({ ok: false }),
    hasHead: async () => true,
    readOperation: async () => 'none',
    readIndexChanges: async () => ({ conflicts: false, hidden: 0, rows: [] }),
    commitIdentity: async () => false,
    signingOn: async () => false,
    commitIndex: async () => ({ ok: false }),
    send: async (s) => {
      sent.push(s);
    },
    notifyResolved: () => {},
    notifyWrite: () => {},
    log: (line) => logs.push(line),
    extraAllowed: (blob) => history?.hasIssuedBlob(blob) === true,
  });
  const deps = {
    support: vi.fn<HistoryDeps['support']>(impl.support ?? (async () => 'ok')),
    readRefs: vi.fn<HistoryDeps['readRefs']>(
      impl.readRefs ??
        (async () => ({
          head: { commit: id('1'), ref: 'refs/heads/secret-branch' },
          refs: [
            { name: 'refs/heads/secret-branch', kind: 'branch', commit: id('1') },
            { name: 'refs/tags/secret-tag', kind: 'tag', commit: id('4') },
          ],
          truncated: false,
        })),
    ),
    revList: vi.fn<HistoryDeps['revList']>(
      impl.revList ??
        (async (_ctx, p) => {
          const ids: string[] = [];
          for (let c: string | undefined = charOf(p.start); c !== undefined && ids.length < p.count; c = GRAPH[c]?.[0]) ids.push(id(c));
          return { ids, more: true };
        }),
    ),
    readCommits: vi.fn<HistoryDeps['readCommits']>(
      impl.readCommits ?? (async (_ctx, ids) => new Map(ids.map((i) => [i, COMMITS.get(i) ?? 'missing'] as const))),
    ),
    existing: vi.fn<HistoryDeps['existing']>(impl.existing ?? (async (_ctx, ids) => new Set(ids.filter((i) => PRESENT.has(i))))),
    diffCommits: vi.fn<HistoryDeps['diffCommits']>(
      impl.diffCommits ??
        (async (_ctx, pairs) => new Map(pairs.map((p) => [p.commit, { entries: entriesOf(p.commit), skipped: 0, truncated: false }] as const))),
    ),
    diffTwo: vi.fn<HistoryDeps['diffTwo']>(
      impl.diffTwo ??
        (async (_ctx, a, b) => ({
          entries: [{ path: PATH, status: 'M', oldId: blobOf(charOf(a), 0), newId: blobOf(charOf(b), 1) }],
          skipped: 0,
          truncated: false,
        })),
    ),
    mergeBases: vi.fn<HistoryDeps['mergeBases']>(impl.mergeBases ?? (async () => [id('3')])),
  };
  history = new HistoryLoop(git, { ...deps, log: (line) => logs.push(line) });
  const gitCalls = () =>
    deps.support.mock.calls.length +
    deps.readRefs.mock.calls.length +
    deps.revList.mock.calls.length +
    deps.readCommits.mock.calls.length +
    deps.existing.mock.calls.length +
    deps.diffCommits.mock.calls.length +
    deps.diffTwo.mock.calls.length +
    deps.mergeBases.mock.calls.length;
  return { git, history, deps, logs, sent, readBlobsCalls, gitCalls };
}

/** Starts the git loop and waits until its first state went out. */
async function started<H extends { git: GitLoop; sent: GitStateArgs[] }>(h: H): Promise<H> {
  h.git.start();
  for (let k = 0; k < 100 && h.sent.length === 0; k++) await new Promise((r) => setImmediate(r));
  expect(h.sent).toHaveLength(1);
  return h;
}

const flush = async () => {
  for (let k = 0; k < 20; k++) await new Promise((r) => setImmediate(r));
};

test('the issued sets hold more than one result can add', () => {
  expect(ISSUED_BLOBS_MAX).toBe(65_536);
  expect(ISSUED_COMMITS_MAX).toBe(32_768);
  expect(ISSUED_BLOBS_MAX).toBeGreaterThan(2 * MAX_GIT_ENTRIES);
});

test('the history commands are contributed and hidden from the command palette', () => {
  const contributes = manifest.contributes as {
    commands: Array<{ command: string }>;
    menus?: { commandPalette?: Array<{ command: string; when?: string }> };
  };
  const commands = contributes.commands.map((c) => c.command);
  const hidden = contributes.menus?.commandPalette ?? [];
  for (const command of Object.values(UI_GIT_HISTORY)) {
    expect(commands).toContain(command);
    expect(hidden).toContainEqual({ command, when: 'false' });
  }
});

test('IssuedIds drops the oldest past its cap and renews an id issued again', () => {
  const ids = new IssuedIds(3);
  ids.add('a');
  ids.add('b');
  ids.add('c');
  ids.add('a');
  ids.add('d');
  expect(['a', 'b', 'c', 'd'].map((x) => ids.has(x))).toEqual([true, false, true, true]);
  expect(ids.size).toBe(3);
  ids.clear();
  expect(ids.size).toBe(0);
  expect(ids.has('a')).toBe(false);
});

test('commit arguments must have been issued in this session', async () => {
  const h = await started(harness());
  // Nothing issued yet: a well-formed id is unknown, and git is not asked.
  expect(await h.history.log({ start: id('1'), skip: 0, count: 10, firstParent: false })).toEqual({ ok: false, reason: 'unknown-commit' });
  expect(h.gitCalls()).toBe(0);

  // The ref list issues its commits (HEAD's too).
  const refs = await h.history.refs(undefined);
  expect(refs).toMatchObject({ ok: true, refs: [{ commit: id('1') }, { commit: id('4') }] });
  expect(parseRefsResult(refs)).toEqual(refs);
  const log = await h.history.log({ start: id('1'), skip: 0, count: 2, firstParent: false });
  expect(log).toMatchObject({ ok: true, commits: [{ id: id('1') }, { id: id('2') }], more: true });
  expect(parseLogResult(log)).toEqual(log);
  expect(h.deps.revList).toHaveBeenLastCalledWith(GIT, { start: id('1'), skip: 0, count: 2, firstParent: false });

  // A returned commit's parent (3, never listed) is issued; so is the tag's commit.
  expect(await h.history.log({ start: id('3'), skip: 0, count: 1, firstParent: true })).toMatchObject({ ok: true, commits: [{ id: id('3') }] });
  expect(await h.history.changes({ commits: [id('4')] })).toMatchObject({ ok: true });

  // A merge base is issued (7 was not, until now).
  expect(await h.history.changes({ commits: [id('7')] })).toEqual({ ok: false, reason: 'unknown-commit' });
  h.deps.mergeBases.mockResolvedValueOnce([id('7')]);
  expect(await h.history.compare({ a: id('1'), b: id('4'), mode: 'since-base' })).toMatchObject({ ok: true, base: id('7') });
  expect(await h.history.changes({ commits: [id('7')] })).toMatchObject({ ok: true });
  h.deps.readRefs.mockResolvedValueOnce({ refs: [], truncated: false });
  expect(await h.history.refs(undefined)).toEqual({ ok: true, refs: [], truncated: false });

  // 5 is in the repository but was never issued: unknown, without git.
  const calls = h.gitCalls();
  expect(await h.history.log({ start: id('5'), skip: 0, count: 1, firstParent: false })).toEqual({ ok: false, reason: 'unknown-commit' });
  expect(await h.history.changes({ commits: [id('5')] })).toEqual({ ok: false, reason: 'unknown-commit' });
  expect(await h.history.compare({ a: id('1'), b: id('5'), mode: 'tips' })).toEqual({ ok: false, reason: 'unknown-commit' });
  expect(await h.history.compare({ a: id('5'), b: id('1'), mode: 'since-base' })).toEqual({ ok: false, reason: 'unknown-commit' });
  expect(h.gitCalls()).toBe(calls);
  h.history.dispose();
  h.git.dispose();
});

test('blobs are issued only from returned entries', async () => {
  const h = await started(harness());
  await h.history.refs(undefined);
  // Blob ids that came in as arguments are not issued: here a blob id posing as a commit is unknown.
  expect(await h.history.changes({ commits: [blobOf('1', 1)] })).toEqual({ ok: false, reason: 'unknown-commit' });
  expect(h.history.hasIssuedBlob(blobOf('1', 1))).toBe(false);

  const changes = await h.history.changes({ commits: [id('1')], path: PATH });
  expect(changes).toEqual({
    ok: true,
    changes: [{ commit: id('1'), parent: id('2'), shallow: false, entries: entriesOf(id('1')), skipped: 0, truncated: false }],
  });
  expect(parseChangesResult(changes)).toEqual(changes);
  expect(h.deps.diffCommits).toHaveBeenLastCalledWith(GIT, [{ commit: id('1'), parent: id('2') }], PATH);
  expect([blobOf('1', 0), blobOf('1', 1)].map((b) => h.history.hasIssuedBlob(b))).toEqual([true, true]);

  const compare = await h.history.compare({ a: id('1'), b: id('4'), mode: 'tips' });
  expect(compare).toEqual({ ok: true, entries: [{ path: PATH, status: 'M', oldId: blobOf('1', 0), newId: blobOf('4', 1) }], skipped: 0, truncated: false });
  expect(parseCompareResult(compare)).toEqual(compare);
  expect(h.deps.diffTwo).toHaveBeenLastCalledWith(GIT, id('1'), id('4'));
  expect(h.history.hasIssuedBlob(blobOf('4', 1))).toBe(true);
  // Commit ids are never blobs to read.
  expect(h.history.hasIssuedBlob(id('1'))).toBe(false);
  h.history.dispose();
  h.git.dispose();
});

test('the largest single result keeps every issued blob', async () => {
  // Round r: MAX_GIT_ENTRIES entries, 2 × MAX_GIT_ENTRIES new blob ids.
  const hex = (lead: number, k: number) => `${lead.toString(16)}${'0'.repeat(31)}${k.toString(16).padStart(8, '0')}`;
  const round = (r: number): ChangeEntry[] =>
    Array.from({ length: MAX_GIT_ENTRIES }, (_, k) => ({ path: PATH, status: 'M' as const, oldId: hex(2 * r + 1, k), newId: hex(2 * r + 2, k) }));
  let r = 0;
  const h = await started(
    harness({ diffCommits: async (_ctx, pairs) => new Map(pairs.map((p) => [p.commit, { entries: round(r), skipped: 0, truncated: false }] as const)) }),
  );
  await h.history.refs(undefined);
  // Four results: 80,000 ids, past the cap; the last result is whole.
  for (r = 0; r < 4; r++) expect((await h.history.changes({ commits: [id('1')] })).ok).toBe(true);
  const last = round(3);
  expect(last.every((e) => h.history.hasIssuedBlob(e.oldId as string) && h.history.hasIssuedBlob(e.newId as string))).toBe(true);
  // The oldest went first.
  expect(h.history.hasIssuedBlob(round(0)[0].oldId as string)).toBe(false);
  expect(h.history.hasIssuedBlob(round(1)[MAX_GIT_ENTRIES - 1].newId as string)).toBe(true);
  h.history.dispose();
  h.git.dispose();

  // At the cap, the 65,537th id pushes out the oldest one only; an id issued again is the newest.
  const ids = new IssuedIds(ISSUED_BLOBS_MAX);
  for (let k = 0; k < ISSUED_BLOBS_MAX; k++) ids.add(hex(1, k));
  ids.add(hex(1, 1));
  ids.add(hex(2, 0));
  expect(ids.size).toBe(ISSUED_BLOBS_MAX);
  expect([hex(1, 0), hex(1, 1), hex(1, 2), hex(2, 0)].map((x) => ids.has(x))).toEqual([false, true, true, true]);
  ids.add(hex(2, 1));
  expect([hex(1, 1), hex(1, 2)].map((x) => ids.has(x))).toEqual([true, false]);
});

test('history calls share the git slot with readObjects', async () => {
  const gate = deferred();
  const h = await started(
    harness({
      readRefs: async () => {
        await gate.promise;
        return { refs: [{ name: 'refs/heads/x', kind: 'branch', commit: id('1') }], truncated: false };
      },
    }),
  );
  const refs = h.history.refs(undefined);
  await flush();
  // readObjects waits for the history call.
  const read = h.git.readObjects({ ids: [STATE_BLOB] });
  await flush();
  expect(h.readBlobsCalls).toEqual([]);
  // MAX_QUEUED_READS calls wait (the read above is one); the next history call is busy without git.
  const waiting = Array.from({ length: MAX_QUEUED_READS - 1 }, () => h.history.refs(undefined));
  await flush();
  const before = h.deps.readRefs.mock.calls.length;
  expect(await h.history.refs(undefined)).toEqual({ ok: false, reason: 'busy' });
  expect(h.deps.readRefs.mock.calls.length).toBe(before);

  gate.resolve();
  expect(await refs).toMatchObject({ ok: true });
  expect(await read).toMatchObject({ ok: true, objects: [{ id: STATE_BLOB }] });
  for (const w of await Promise.all(waiting)) expect(w).toMatchObject({ ok: true });
  // The read ran after the history call, before the calls queued behind it.
  expect(h.readBlobsCalls).toEqual([[STATE_BLOB]]);
  h.history.dispose();
  h.git.dispose();
});

test('readObjects serves blobs the history loop issued', async () => {
  const h = await started(harness());
  await h.history.refs(undefined);
  await h.history.changes({ commits: [id('1')] });
  const notIssued = blobOf('2', 1);
  const r = await h.git.readObjects({ ids: [STATE_BLOB, blobOf('1', 0), blobOf('1', 1), notIssued, id('1')] });
  expect(h.readBlobsCalls).toEqual([[STATE_BLOB, blobOf('1', 0), blobOf('1', 1)]]);
  expect(r).toMatchObject({
    ok: true,
    objects: [
      { id: STATE_BLOB, data: expect.any(String) },
      { id: blobOf('1', 0), data: expect.any(String) },
      { id: blobOf('1', 1), data: expect.any(String) },
      { id: notIssued, error: 'unknown' },
      { id: id('1'), error: 'unknown' },
    ],
  });
  // Once the history loop is gone, its blobs are unknown again.
  h.history.dispose();
  expect(await h.git.readObjects({ ids: [blobOf('1', 0)] })).toEqual({ ok: true, objects: [{ id: blobOf('1', 0), error: 'unknown' }] });
  h.git.dispose();
});

test('history is unavailable when git is, and when support says so', async () => {
  for (const reason of ['git-too-old', 'no-git', 'not-a-repo', 'hooks-folder'] as GitUnavailableReason[]) {
    const h = await started(harness({}, { open: async () => ({ unavailable: reason }) }));
    expect(await h.history.refs(undefined)).toEqual({ ok: false, reason: 'unavailable', why: reason });
    expect(h.gitCalls()).toBe(0);
    h.history.dispose();
    h.git.dispose();
  }
  // A failed open may pass: unavailable for now, `failed`.
  const failing = await started(harness({}, { open: async () => ({ unavailable: 'failed' }) }));
  expect(await failing.history.refs(undefined)).toEqual({ ok: false, reason: 'unavailable', why: 'failed' });
  failing.history.dispose();
  failing.git.dispose();

  const h = await started(harness({ support: async () => 'partial-clone-old-git' }));
  expect(await h.history.refs(undefined)).toEqual({ ok: false, reason: 'unavailable', why: 'partial-clone-old-git' });
  expect(await h.history.refs(undefined)).toEqual({ ok: false, reason: 'unavailable', why: 'partial-clone-old-git' });
  // Asked once per session.
  expect(h.deps.support).toHaveBeenCalledTimes(1);
  expect(h.deps.readRefs).not.toHaveBeenCalled();
  h.history.dispose();
  h.git.dispose();
});

test('before the first git state every command is not-ready, with one log line and no git', async () => {
  const NOT_READY = { ok: false, reason: 'not-ready' };
  const gate = deferred<GitContext>();
  const h = harness({}, { open: () => gate.promise });
  const commands = {
    refs: () => h.history.refs(undefined),
    // Whatever the arguments say: no id was handed out yet, and that is not what is wrong.
    log: () => h.history.log({ start: id('1'), skip: 0, count: 1, firstParent: false }),
    changes: () => h.history.changes({ commits: [id('1')] }),
    compare: () => h.history.compare({ a: id('1'), b: id('4'), mode: 'tips' }),
  };
  for (const [name, run] of Object.entries(commands)) {
    const lines = h.logs.length;
    expect(await run(), name).toEqual(NOT_READY);
    expect(h.logs.slice(lines), name).toEqual([`git history ${name}: not-ready`]);
  }
  // Started, and the first state still being read.
  h.git.start();
  await flush();
  expect(await h.history.refs(undefined)).toEqual(NOT_READY);
  expect(h.gitCalls()).toBe(0);
  gate.resolve(CTX);
  await flush();
  expect((await h.history.refs(undefined)).ok).toBe(true);

  // An end before the first state is an end.
  for (const end of ['history', 'git'] as const) {
    const early = harness();
    early[end].dispose();
    const lines = early.logs.length;
    expect(await early.history.refs(undefined), end).toEqual({ ok: false, reason: 'no-session' });
    expect(early.logs).toHaveLength(lines);
    early.history.dispose();
    early.git.dispose();
  }
  h.history.dispose();
  h.git.dispose();
});

test('a result that arrives after dispose is no-session and issues nothing', async () => {
  const gate = deferred();
  const h = await started(
    harness({
      diffCommits: async (_ctx, pairs) => {
        await gate.promise;
        return new Map(pairs.map((p) => [p.commit, { entries: entriesOf(p.commit), skipped: 0, truncated: false }] as const));
      },
    }),
  );
  await h.history.refs(undefined);
  const pending = h.history.changes({ commits: [id('1')] });
  await flush();
  h.history.dispose();
  gate.resolve();
  expect(await pending).toEqual({ ok: false, reason: 'no-session' });
  expect(h.history.hasIssuedBlob(blobOf('1', 0))).toBe(false);
  h.git.dispose();

  // The git loop ending (the session's stopLoops) does the same.
  const gate2 = deferred();
  const g = await started(
    harness({
      readRefs: async () => {
        await gate2.promise;
        return { refs: [{ name: 'refs/heads/x', kind: 'branch', commit: id('1') }], truncated: false };
      },
    }),
  );
  const refs = g.history.refs(undefined);
  await flush();
  g.git.dispose();
  gate2.resolve();
  expect(await refs).toEqual({ ok: false, reason: 'no-session' });
  g.history.dispose();
});

test('a command disposed between its git calls runs no further git', async () => {
  const steps: Array<{ name: string; run: (h: ReturnType<typeof harness>) => Promise<unknown>; first: 'revList' | 'readCommits' | 'existing' | 'mergeBases'; later: Array<keyof HistoryDeps> }> = [
    { name: 'log', run: (h) => h.history.log({ start: id('1'), skip: 0, count: 2, firstParent: false }), first: 'revList', later: ['readCommits'] },
    { name: 'changes', run: (h) => h.history.changes({ commits: [id('1')] }), first: 'readCommits', later: ['existing', 'diffCommits'] },
    { name: 'changes', run: (h) => h.history.changes({ commits: [id('1')] }), first: 'existing', later: ['diffCommits'] },
    { name: 'compare', run: (h) => h.history.compare({ a: id('1'), b: id('4'), mode: 'since-base' }), first: 'mergeBases', later: ['diffTwo'] },
  ];
  for (const step of steps) {
    const gate = deferred();
    const h = await started(harness());
    await h.history.refs(undefined);
    const original = h.deps[step.first].getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
    (h.deps[step.first] as unknown as { mockImplementationOnce(f: (...args: unknown[]) => Promise<unknown>): void }).mockImplementationOnce(
      async (...args: unknown[]) => {
        await gate.promise;
        return original(...args);
      },
    );
    const pending = step.run(h);
    await flush();
    expect(h.deps[step.first]).toHaveBeenCalled();
    h.history.dispose();
    gate.resolve();
    expect(await pending).toEqual({ ok: false, reason: 'no-session' });
    for (const later of step.later) expect(h.deps[later as Exclude<keyof HistoryDeps, 'log'>], `${step.name}: ${String(later)}`).not.toHaveBeenCalled();
    h.git.dispose();
  }
});

test('a command after dispose is no-session without git', async () => {
  const h = await started(harness());
  await h.history.refs(undefined);
  h.history.dispose();
  const calls = h.gitCalls();
  expect(await h.history.refs(undefined)).toEqual({ ok: false, reason: 'no-session' });
  expect(await h.history.log({ start: id('1'), skip: 0, count: 1, firstParent: false })).toEqual({ ok: false, reason: 'no-session' });
  expect(await h.history.changes({ commits: [id('1')] })).toEqual({ ok: false, reason: 'no-session' });
  expect(await h.history.compare({ a: id('1'), b: id('4'), mode: 'tips' })).toEqual({ ok: false, reason: 'no-session' });
  expect(h.gitCalls()).toBe(calls);
  h.git.dispose();
});

test('log lines carry counts only', async () => {
  const h = await started(harness());
  await h.history.refs(undefined);
  await h.history.log({ start: id('1'), skip: 0, count: 3, firstParent: false, path: PATH });
  await h.history.changes({ commits: [id('1'), id('2')], path: PATH });
  await h.history.compare({ a: id('1'), b: id('4'), mode: 'since-base' });
  h.deps.diffTwo.mockRejectedValueOnce(new Error(`secret message ${PATH} secret.author@example.invalid`));
  expect(await h.history.compare({ a: id('1'), b: id('4'), mode: 'tips' })).toEqual({ ok: false, reason: 'failed' });
  const history = h.logs.filter((line) => line.startsWith('git history'));
  expect(history).toContain('git history log: commits=3 more=true');
  expect(history.length).toBeGreaterThanOrEqual(5);
  const text = h.logs.join('\n');
  for (const secret of [PATH, 'secret', 'Secret', 'example.invalid', ...[...COMMITS.keys()], blobOf('1', 0), 'refs/']) {
    expect(text).not.toContain(secret);
  }
  h.history.dispose();
  h.git.dispose();
});

test('bad shapes are bad-args without git', async () => {
  const h = await started(harness());
  await h.history.refs(undefined);
  const calls = h.gitCalls();
  const bad = { ok: false, reason: 'bad-args' };
  // A name or a revision instead of an id, a plaintext path, a page past the cap, a missing field.
  expect(await h.history.log({ start: 'HEAD', skip: 0, count: 1, firstParent: false })).toEqual(bad);
  expect(await h.history.log({ start: `${id('1')}^`, skip: 0, count: 1, firstParent: false })).toEqual(bad);
  expect(await h.history.log({ start: id('1'), path: 'secret/dir/file.txt', skip: 0, count: 1, firstParent: false })).toEqual(bad);
  expect(await h.history.log({ start: id('1'), skip: 0, count: 51, firstParent: false })).toEqual(bad);
  expect(await h.history.log({ start: id('1'), skip: -1, count: 1, firstParent: false })).toEqual(bad);
  expect(await h.history.log({ start: id('1'), skip: 0, count: 1 })).toEqual(bad);
  expect(await h.history.changes({ commits: [] })).toEqual(bad);
  expect(await h.history.changes({ commits: Array.from({ length: 51 }, (_, k) => k.toString(16).padStart(40, '0')) })).toEqual(bad);
  expect(await h.history.changes({ commits: [id('1')], path: '../x' })).toEqual(bad);
  expect(await h.history.compare({ a: id('1'), b: id('4'), mode: 'merge' })).toEqual(bad);
  expect(await h.history.compare({ a: id('1'), b: 'f'.repeat(64), mode: 'tips' })).toEqual(bad);
  expect(await h.history.compare(undefined)).toEqual(bad);
  expect(h.gitCalls()).toBe(calls);

  // An argument the host function refuses after all is bad-args too; any other failure is failed.
  h.deps.revList.mockRejectedValueOnce(new HistoryArgumentError());
  expect(await h.history.log({ start: id('1'), skip: 0, count: 1, firstParent: false })).toEqual(bad);
  h.deps.revList.mockRejectedValueOnce(new Error('git died'));
  expect(await h.history.log({ start: id('1'), skip: 0, count: 1, firstParent: false })).toEqual({ ok: false, reason: 'failed' });
  h.history.dispose();
  h.git.dispose();
});

test('one unissued commit fails the whole request', async () => {
  const h = await started(harness());
  await h.history.refs(undefined);
  const calls = h.gitCalls();
  expect(await h.history.changes({ commits: [id('1'), id('4'), id('5')] })).toEqual({ ok: false, reason: 'unknown-commit' });
  // A refused id is not issued by being refused: asked again, alone, it is still unknown.
  expect(await h.history.changes({ commits: [id('5')] })).toEqual({ ok: false, reason: 'unknown-commit' });
  expect(await h.history.log({ start: id('5'), skip: 0, count: 1, firstParent: false })).toEqual({ ok: false, reason: 'unknown-commit' });
  expect(h.gitCalls()).toBe(calls);
  h.history.dispose();
  h.git.dispose();
});

test('shallow boundary commits are answered shallow and never sent to diffCommits', async () => {
  const h = await started(
    harness({
      readRefs: async () => ({
        refs: [
          { name: 'refs/heads/a', kind: 'branch', commit: id('7') },
          { name: 'refs/heads/b', kind: 'branch', commit: id('5') },
          { name: 'refs/heads/c', kind: 'branch', commit: id('3') },
        ],
        truncated: false,
      }),
    }),
  );
  await h.history.refs(undefined);
  const result = await h.history.changes({ commits: [id('7'), id('5'), id('3')] });
  expect(result).toEqual({
    ok: true,
    changes: [
      // No parent in a shallow row: the protocol refuses one.
      { commit: id('7'), shallow: true, entries: [], skipped: 0, truncated: false },
      // A merge is compared with its first parent.
      { commit: id('5'), parent: id('2'), shallow: false, entries: entriesOf(id('5')), skipped: 0, truncated: false },
      // A root has no parent and is not shallow.
      { commit: id('3'), shallow: false, entries: entriesOf(id('3')), skipped: 0, truncated: false },
    ],
  });
  expect(parseChangesResult(result)).toEqual(result);
  expect(h.deps.existing).toHaveBeenCalledWith(GIT, [id('8'), id('2')]);
  expect(h.deps.diffCommits).toHaveBeenCalledTimes(1);
  expect(h.deps.diffCommits).toHaveBeenCalledWith(GIT, [{ commit: id('5'), parent: id('2') }, { commit: id('3') }], undefined);

  // Only boundaries: diffCommits is not called.
  await h.history.changes({ commits: [id('7')] });
  expect(h.deps.diffCommits).toHaveBeenCalledTimes(1);
  // A commit the host cannot read (gone since it was issued) fails the request.
  h.deps.readCommits.mockResolvedValueOnce(new Map([[id('5'), 'missing']]));
  expect(await h.history.changes({ commits: [id('5')] })).toEqual({ ok: false, reason: 'failed' });
  // So does a compared commit that diffCommits did not answer.
  h.deps.diffCommits.mockResolvedValueOnce(new Map());
  expect(await h.history.changes({ commits: [id('5')] })).toEqual({ ok: false, reason: 'failed' });
  h.history.dispose();
  h.git.dispose();
});

test('since-base with no merge base has no entries', async () => {
  const h = await started(harness({ mergeBases: async () => [] }));
  await h.history.refs(undefined);
  expect(await h.history.compare({ a: id('1'), b: id('4'), mode: 'since-base' })).toEqual({
    ok: true,
    bases: 'none',
    entries: [],
    skipped: 0,
    truncated: false,
  });
  expect(h.deps.diffTwo).not.toHaveBeenCalled();

  // Many bases: the first is compared, every base is issued.
  h.deps.mergeBases.mockResolvedValueOnce([id('3'), id('2')]);
  expect(await h.history.compare({ a: id('1'), b: id('4'), mode: 'since-base' })).toMatchObject({ ok: true, base: id('3'), bases: 'many' });
  expect(h.deps.diffTwo).toHaveBeenLastCalledWith(GIT, id('3'), id('4'));
  expect(await h.history.changes({ commits: [id('2')] })).toMatchObject({ ok: true });
  h.deps.mergeBases.mockResolvedValueOnce([id('3')]);
  expect(await h.history.compare({ a: id('1'), b: id('4'), mode: 'since-base' })).toMatchObject({ ok: true, base: id('3'), bases: 'one' });
  h.history.dispose();
  h.git.dispose();
});
