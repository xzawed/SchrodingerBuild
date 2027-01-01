import { expect, test, vi } from 'vitest';
import {
  MAX_MARK_RESOLVED,
  MAX_OBJECT_BYTES,
  WORKSPACE_ROOT,
  type ConflictStyle,
  type GitEntry,
  type GitSummary,
  type MarkResolvedResult,
  type ReadObjectsResult,
  type UnmergedCode,
  isObjectId,
} from '@sbuild/ext-protocol';
import {
  type GitObjectRead,
  MAX_MERGE_BYTES,
  MAX_MERGE_LINES,
  type MergeWriteOutcome,
  type SettleOutcome,
  merge3,
} from '@sbuild/sync';
import {
  CACHE_MAX_BYTES,
  CACHE_MAX_ENTRIES,
  GIT_HOST_TIMEOUT_MS,
  GitModel,
  MAX_COMPARE_BYTES,
  type ObjectView,
  hostCall,
  workspaceFilePath,
} from '../src/git-model.js';
import { openPlan } from '../src/git-scm-rules.js';
import { FeatureCache, blobKey } from '../src/pair-reads.js';

// ---- fakes -----------------------------------------------------------------------------------

/** A non-zero 40-hex object id. */
const oid = (n: number) => n.toString(16).padStart(40, '0');

/** Fake name encryption: each segment as 'e' + hex, so no plaintext name survives in it. */
const enc = (plainRel: string) =>
  plainRel
    .split('/')
    .map((segment) => `e${Buffer.from(segment, 'utf8').toString('hex')}`)
    .join('/');

function dec(repoRel: string): string | undefined {
  const parts = repoRel.split('/');
  if (!parts.every((part) => /^e(?:[0-9a-f]{2})+$/.test(part))) return undefined;
  return parts.map((part) => Buffer.from(part.slice(1), 'hex').toString('utf8')).join('/');
}

/** Fake ciphertext: a prefix, then the plaintext. */
const CIPHER = 'CIPHER:';
const cipher = (text: string | Buffer) => Buffer.concat([Buffer.from(CIPHER), Buffer.from(text)]);

const ok = (text: string | Buffer): GitObjectRead => ({ kind: 'ok', plaintext: Buffer.from(text), version: 1 });

function fakeEngine() {
  return {
    readGitObject: vi.fn((data: Buffer, _plainRel: string): GitObjectRead =>
      data.subarray(0, CIPHER.length).toString() === CIPHER ? ok(data.subarray(CIPHER.length)) : { kind: 'rejected', code: 'NOT_ENCRYPTED' },
    ),
    decryptRepoPath: vi.fn((repoRel: string): string | undefined => dec(repoRel)),
    writeMergeResult: vi.fn(
      async (_p: { plainRel: string; repoRel: string; baseCipher: Buffer; text: Buffer }): Promise<MergeWriteOutcome> => 'written',
    ),
    settlePath: vi.fn(async (_p: { plainRel: string; repoRel: string; deleteWorkspace?: boolean }): Promise<SettleOutcome> => 'file'),
  };
}

function fakeHost(blobs: Map<string, Buffer>, files: Map<string, Buffer>) {
  return {
    readObjects: vi.fn(
      async (ids: string[]): Promise<ReadObjectsResult> => ({
        ok: true,
        objects: ids.map((id) => {
          const blob = blobs.get(id);
          return blob === undefined ? { id, error: 'unknown' as const } : { id, data: blob.toString('base64') };
        }),
      }),
    ),
    markResolved: vi.fn(
      async (paths: string[]): Promise<MarkResolvedResult> => ({ ok: true, resolved: paths.length, failed: 0, refused: 0 }),
    ),
    readWorkspaceFile: vi.fn(async (plainRel: string): Promise<Buffer | undefined> => files.get(plainRel)),
    statWorkspaceFile: vi.fn(async (plainRel: string): Promise<{ size: number; mtimeMs: number } | undefined> => {
      const file = files.get(plainRel);
      return file === undefined ? undefined : { size: file.length, mtimeMs: mtimes.get(plainRel) ?? 1000 };
    }),
    // The writes are GitWriter's (test/git-write.test.ts); the model never calls them.
    stage: vi.fn(async () => ({ ok: false as const, reason: 'failed' as const })),
    unstage: vi.fn(async () => ({ ok: false as const, reason: 'failed' as const })),
    commit: vi.fn(async () => ({ ok: false as const, reason: 'failed' as const })),
  };
}

/** Modification times for the fake host's stat; 1000 unless set. */
const mtimes = new Map<string, number>();

function setup(options: { waitMs?: number; pairLimits?: { deleted: number; added: number } } = {}) {
  const engine = fakeEngine();
  const blobs = new Map<string, Buffer>();
  const files = new Map<string, Buffer>();
  const host = fakeHost(blobs, files);
  const onChange = vi.fn();
  mtimes.clear();
  const features = new FeatureCache();
  const model = new GitModel(engine, host, onChange, features, options);
  return { engine, host, blobs, files, onChange, model, features };
}

function state(
  seq: number,
  entries: GitEntry[],
  extra: { operation?: 'none' | 'merge' | 'rebase'; conflictStyle?: ConflictStyle; truncated?: boolean } = {},
) {
  return { seq, available: true, operation: 'none', conflictStyle: 'merge', truncated: false, entries, ...extra };
}

const F = '100644';
const X = '100755';

/**
 * A changed entry with nothing staged (M11 shape): `added` is an intent-to-add entry, `modified` and `deleted` have
 * their HEAD blob in the index too, so the work tree is what differs.
 */
function changed(plainRel: string, change: 'modified' | 'added' | 'deleted', head?: string): GitEntry {
  if (change === 'added') return { kind: 'changed', path: enc(plainRel), unstaged: 'added' };
  if (head === undefined) throw new Error('a tracked entry needs its blob');
  return { kind: 'changed', path: enc(plainRel), head, headMode: F, index: head, indexMode: F, unstaged: change };
}

/** Any changed entry, its index side given as is. */
const entry = (plainRel: string, fields: Record<string, unknown>): GitEntry => ({ kind: 'changed', path: enc(plainRel), ...fields }) as GitEntry;

/** The sides an item copies from a nothing-staged entry. */
const same = (id: string) => ({ head: id, headMode: F, index: id, indexMode: F }) as const;

const untracked = (plainRel: string): GitEntry => ({ kind: 'untracked', path: enc(plainRel) });

type Stage = 'base' | 'ours' | 'theirs';
/** The stages git leaves for each code (Task 1, measured). */
const STAGES: Record<UnmergedCode, readonly Stage[]> = {
  UU: ['base', 'ours', 'theirs'],
  AA: ['ours', 'theirs'],
  DU: ['base', 'theirs'],
  UD: ['base', 'ours'],
  DD: ['base'],
  AU: ['ours'],
  UA: ['theirs'],
};
const CODES = Object.keys(STAGES) as UnmergedCode[];

/** A conflict whose base, ours and theirs (where the code has them) are oid(n), oid(n + 1) and oid(n + 2). */
function conflict(plainRel: string, code: UnmergedCode, n: number): GitEntry {
  const entry: GitEntry = { kind: 'unmerged', path: enc(plainRel), code };
  const ids: Record<Stage, string> = { base: oid(n), ours: oid(n + 1), theirs: oid(n + 2) };
  for (const stage of STAGES[code]) entry[stage] = ids[stage];
  return entry;
}

const EMPTY_SUMMARY: GitSummary = {
  seq: 0,
  available: false,
  conflicts: 0,
  changes: 0,
  untracked: 0,
  renamed: 0,
  unreadable: 0,
  quickDiffServed: 0,
  pairNotices: 0,
  staged: 0,
};

/** A readObjects answer that waits for `release()`. */
function deferredRead(host: ReturnType<typeof fakeHost>, blobs: Map<string, Buffer>) {
  const gate: { release?: () => void } = {};
  host.readObjects.mockImplementationOnce(async (ids: string[]) => {
    await new Promise<void>((resolve) => (gate.release = resolve));
    return { ok: true, objects: ids.map((id) => ({ id, data: blobs.get(id)!.toString('base64') })) };
  });
  return gate;
}

// ---- state -----------------------------------------------------------------------------------

test('names are decrypted and grouped into conflicts, changes and untracked', () => {
  const { model, onChange } = setup();
  expect(model.status()).toEqual({
    available: false,
    operation: 'none',
    conflictStyle: 'merge',
    truncated: false,
    unreadable: 0,
    seq: 0,
  });
  expect(model.items()).toEqual([]);

  const accepted = model.apply(
    state(
      1,
      [
        changed('src/a.txt', 'modified', oid(1)),
        changed('new.txt', 'added'),
        changed('old.txt', 'deleted', oid(2)),
        untracked('notes/u.txt'),
        conflict('dir/c.txt', 'UU', 3),
      ],
      { operation: 'merge', conflictStyle: 'diff3', truncated: true },
    ),
  );
  expect(accepted).toBe(true);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(model.itemFor('src/a.txt')).toEqual({
    group: 'changes',
    plainRel: 'src/a.txt',
    repoRel: enc('src/a.txt'),
    change: 'modified',
    ...same(oid(1)),
  });
  expect(model.itemFor('new.txt')).toEqual({ group: 'changes', plainRel: 'new.txt', repoRel: enc('new.txt'), change: 'added' });
  expect(model.itemFor('old.txt')).toEqual({
    group: 'changes',
    plainRel: 'old.txt',
    repoRel: enc('old.txt'),
    change: 'deleted',
    ...same(oid(2)),
  });
  expect(model.itemFor('notes/u.txt')).toEqual({ group: 'untracked', plainRel: 'notes/u.txt', repoRel: enc('notes/u.txt') });
  expect(model.itemFor('dir/c.txt')).toEqual({
    group: 'conflicts',
    plainRel: 'dir/c.txt',
    repoRel: enc('dir/c.txt'),
    code: 'UU',
    base: oid(3),
    ours: oid(4),
    theirs: oid(5),
    worktreeSide: 'ours',
    actions: 'merge',
  });
  expect(model.items().map((item) => [item.group, item.plainRel])).toEqual([
    ['conflicts', 'dir/c.txt'],
    ['changes', 'new.txt'],
    ['changes', 'old.txt'],
    ['changes', 'src/a.txt'],
    ['untracked', 'notes/u.txt'],
  ]);
  expect(model.itemFor('missing.txt')).toBeUndefined();
  expect(model.itemFor(enc('src/a.txt'))).toBeUndefined();
  expect(model.status()).toEqual({
    available: true,
    operation: 'merge',
    conflictStyle: 'diff3',
    truncated: true,
    unreadable: 0,
    seq: 1,
  });

  // An unavailable state empties the list and reports the defaults with its reason.
  expect(model.apply({ seq: 2, available: false, reason: 'git-too-old' })).toBe(true);
  expect(model.items()).toEqual([]);
  expect(model.itemFor('src/a.txt')).toBeUndefined();
  expect(model.status()).toEqual({
    available: false,
    reason: 'git-too-old',
    operation: 'none',
    conflictStyle: 'merge',
    truncated: false,
    unreadable: 0,
    seq: 2,
  });
  expect(onChange).toHaveBeenCalledTimes(2);
});

test('undecryptable and forbidden names are counted, not listed', () => {
  const { model, engine } = setup();
  // The engine answers undefined for names that do not decrypt and for .git or engine temp paths.
  engine.decryptRepoPath.mockImplementation((repoRel: string) => {
    if (repoRel === enc('boom.txt')) throw new Error('EIO /repo/secret/boom.txt');
    const plain = dec(repoRel);
    if (plain === undefined || plain.split('/').includes('.git') || plain.includes('.sbtmp-')) return undefined;
    return plain;
  });
  expect(
    model.apply(
      state(1, [
        changed('kept.txt', 'modified', oid(1)),
        { kind: 'untracked', path: 'not-a-name' },
        untracked('dir/.sbtmp-123'),
        conflict('sub/.git/config', 'UU', 2),
        changed('boom.txt', 'modified', oid(5)),
        // The same plaintext path twice (a hostile or broken state): listed once, the rest counted.
        untracked('kept.txt'),
      ]),
    ),
  ).toBe(true);
  expect(model.items().map((item) => [item.group, item.plainRel])).toEqual([['changes', 'kept.txt']]);
  expect(model.status().unreadable).toBe(5);
  expect(model.summary()).toMatchObject({ conflicts: 0, changes: 1, untracked: 0, unreadable: 5 });
});

test('a name from the last state is not decrypted again', () => {
  const { model, engine } = setup();
  model.apply(state(1, [changed('a.txt', 'modified', oid(1)), { kind: 'untracked', path: 'not-a-name' }]));
  expect(engine.decryptRepoPath).toHaveBeenCalledTimes(2);
  model.apply(state(2, [changed('a.txt', 'modified', oid(2)), { kind: 'untracked', path: 'not-a-name' }, untracked('b.txt')]));
  expect(engine.decryptRepoPath.mock.calls.map((call) => call[0])).toEqual([enc('a.txt'), 'not-a-name', enc('b.txt')]);
  expect(model.items().map((item) => item.plainRel)).toEqual(['a.txt', 'b.txt']);
  expect(model.status().unreadable).toBe(1);

  // A name left out of a state is decrypted afresh when it comes back; a throw is tried again.
  engine.decryptRepoPath.mockImplementationOnce(() => {
    throw new Error('EIO');
  });
  model.apply(state(3, [untracked('c.txt')]));
  expect(model.status().unreadable).toBe(1);
  model.apply(state(4, [changed('a.txt', 'modified', oid(2)), untracked('c.txt')]));
  expect(engine.decryptRepoPath.mock.calls.slice(3).map((call) => call[0])).toEqual([enc('c.txt'), enc('a.txt'), enc('c.txt')]);
  expect(model.items().map((item) => item.plainRel)).toEqual(['a.txt', 'c.txt']);
});

test('an older or malformed state is ignored', () => {
  const { model, onChange } = setup();
  expect(model.apply(state(5, [changed('a.txt', 'modified', oid(1))]))).toBe(true);
  const bad: unknown[] = [
    state(5, []),
    state(4, []),
    null,
    'state',
    { seq: 6 },
    { ...state(6, []), seq: -1 },
    { ...state(6, []), conflictStyle: 'fancy' },
    state(6, [{ kind: 'changed', path: '../a', ...same(oid(1)), unstaged: 'modified' }]),
    state(6, [{ kind: 'changed', path: enc('b.txt'), ...same('HEAD:b.txt'), unstaged: 'modified' }]),
    // The M4 shape is gone (design 5.2).
    state(6, [{ kind: 'changed', path: enc('b.txt'), change: 'modified', head: oid(1) } as unknown as GitEntry]),
    { seq: 6, available: false, reason: 'nope' },
  ];
  for (const raw of bad) expect(model.apply(raw), JSON.stringify(raw)).toBe(false);
  expect(model.items().map((item) => item.plainRel)).toEqual(['a.txt']);
  expect(model.status().seq).toBe(5);
  expect(onChange).toHaveBeenCalledTimes(1);

  expect(model.apply(state(6, []))).toBe(true);
  expect(model.items()).toEqual([]);
});

test('actions follow the conflict code', () => {
  const { model } = setup();
  model.apply(state(1, CODES.map((code, i) => conflict(`${code}.txt`, code, 10 * i + 1))));
  expect(Object.fromEntries(CODES.map((code) => [code, model.itemFor(`${code}.txt`)?.actions]))).toEqual({
    UU: 'merge',
    AA: 'merge',
    DU: 'one-side',
    UD: 'one-side',
    AU: 'one-side',
    UA: 'one-side',
    DD: 'resolve-only',
  });
  expect(model.items().every((item) => item.group === 'conflicts')).toBe(true);
});

test('the worktree-side stage is ours for UU, AA, UD and AU and theirs for DU and UA', () => {
  const { model } = setup();
  model.apply(state(1, CODES.map((code, i) => conflict(`${code}.txt`, code, 10 * i + 1))));
  expect(Object.fromEntries(CODES.map((code) => [code, model.itemFor(`${code}.txt`)?.worktreeSide]))).toEqual({
    UU: 'ours',
    AA: 'ours',
    UD: 'ours',
    AU: 'ours',
    DU: 'theirs',
    UA: 'theirs',
    DD: undefined,
  });
});

// ---- objects ---------------------------------------------------------------------------------

test("object decrypts with the item's plain path and caches it", async () => {
  const { model, engine, host, blobs } = setup();
  blobs.set(oid(1), cipher('head text\n'));
  blobs.set(oid(2), cipher('other\n'));
  model.apply(state(1, [changed('src/a.txt', 'modified', oid(1)), changed('b.txt', 'deleted', oid(2))]));

  expect(await model.object(oid(1), 'src/a.txt')).toEqual({ kind: 'text', text: 'head text\n' });
  expect(host.readObjects).toHaveBeenCalledWith([oid(1)]);
  expect(engine.readGitObject).toHaveBeenCalledWith(cipher('head text\n'), 'src/a.txt');
  expect(await model.object(oid(1), 'src/a.txt')).toEqual({ kind: 'text', text: 'head text\n' });
  expect(host.readObjects).toHaveBeenCalledTimes(1);
  expect(engine.readGitObject).toHaveBeenCalledTimes(1);

  // Two opens at once share one read.
  const both = await Promise.all([model.object(oid(2), 'b.txt'), model.object(oid(2), 'b.txt')]);
  expect(both).toEqual([
    { kind: 'text', text: 'other\n' },
    { kind: 'text', text: 'other\n' },
  ]);
  expect(host.readObjects).toHaveBeenCalledTimes(2);

  // An id the item does not name, or a path without an item, is gone without asking the host.
  expect(await model.object(oid(2), 'src/a.txt')).toEqual({ kind: 'gone' });
  expect(await model.object(oid(1), 'other.txt')).toEqual({ kind: 'gone' });
  expect(await model.object('HEAD:src/a.txt', 'src/a.txt')).toEqual({ kind: 'gone' });
  expect(host.readObjects).toHaveBeenCalledTimes(2);
});

test('the same object under another path is decrypted for that path', async () => {
  const { model, engine, host, blobs } = setup();
  blobs.set(oid(1), cipher('moved'));
  // AEAD binds the plaintext path: the blob opens only for the path it was encrypted for.
  engine.readGitObject.mockImplementation((_data: Buffer, plainRel: string) =>
    plainRel === 'old/a.txt' ? ok('text of old/a.txt') : { kind: 'rejected', code: 'TAMPERED' },
  );
  model.apply(state(1, [changed('old/a.txt', 'deleted', oid(1)), changed('new/a.txt', 'modified', oid(1))]));

  expect(await model.object(oid(1), 'old/a.txt')).toEqual({ kind: 'text', text: 'text of old/a.txt' });
  expect(await model.object(oid(1), 'new/a.txt')).toEqual({ kind: 'unreadable', reason: 'path-or-damaged' });
  expect(engine.readGitObject.mock.calls.map((call) => call[1])).toEqual(['old/a.txt', 'new/a.txt']);
  expect(host.readObjects).toHaveBeenCalledTimes(2);

  // Each path gets what its own decryption gave.
  engine.readGitObject.mockImplementation((_data: Buffer, plainRel: string) => ok(`text of ${plainRel}`));
  expect(await model.object(oid(1), 'new/a.txt')).toEqual({ kind: 'text', text: 'text of new/a.txt' });
  expect(await model.object(oid(1), 'old/a.txt')).toEqual({ kind: 'text', text: 'text of old/a.txt' });
  expect(engine.readGitObject.mock.calls.map((call) => call[1])).toEqual(['old/a.txt', 'new/a.txt', 'new/a.txt']);
});

test('object waits for a missing key and keysChanged retries it', async () => {
  const { model, engine, blobs, onChange } = setup();
  blobs.set(oid(1), cipher('old text'));
  model.apply(state(1, [changed('a.txt', 'modified', oid(1))]));
  onChange.mockClear();

  engine.readGitObject.mockReturnValueOnce({ kind: 'missing-key', version: 3 });
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'waiting-keys', version: 3 });
  expect(onChange).not.toHaveBeenCalled();

  model.keysChanged([]);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'text', text: 'old text' });

  // Nothing waits any more: another key change says nothing.
  model.keysChanged([]);
  expect(onChange).toHaveBeenCalledTimes(1);
});

test('destroyed versions read as destroyed, other unavailable versions as no-key', async () => {
  const { model, engine, blobs } = setup();
  blobs.set(oid(1), cipher('x'));
  blobs.set(oid(2), cipher('y'));
  model.apply(state(1, [changed('a.txt', 'modified', oid(1)), changed('b.txt', 'modified', oid(2))]));
  engine.readGitObject.mockImplementation((_data: Buffer, plainRel: string) => ({
    kind: 'unavailable',
    version: plainRel === 'a.txt' ? 3 : 4,
  }));

  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'unreadable', reason: 'no-key' });
  model.keysChanged([3]);
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'unreadable', reason: 'destroyed' });
  expect(await model.object(oid(2), 'b.txt')).toEqual({ kind: 'unreadable', reason: 'no-key' });

  // Destroyed versions add up over calls.
  model.keysChanged([4]);
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'unreadable', reason: 'destroyed' });
  expect(await model.object(oid(2), 'b.txt')).toEqual({ kind: 'unreadable', reason: 'destroyed' });
});

test('a missing key for a destroyed version reads as destroyed and does not wait', async () => {
  const { model, engine, blobs, onChange } = setup();
  blobs.set(oid(1), cipher('x'));
  model.apply(state(1, [changed('a.txt', 'modified', oid(1))]));
  model.keysChanged([3]);
  onChange.mockClear();

  // The engine has not been told yet (it would ask the server for the key): the model knows better.
  engine.readGitObject.mockReturnValue({ kind: 'missing-key', version: 3 });
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'unreadable', reason: 'destroyed' });
  model.keysChanged([]);
  expect(onChange).not.toHaveBeenCalled();

  // Another version still waits for its key.
  engine.readGitObject.mockReturnValue({ kind: 'missing-key', version: 4 });
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'waiting-keys', version: 4 });

  // A merge side of a destroyed version cannot be read; it does not wait either.
  const merge = uuSetup('a\n', 'b\n', 'c\n');
  merge.model.keysChanged([3]);
  merge.engine.readGitObject.mockReturnValue({ kind: 'missing-key', version: 3 });
  expect(await merge.model.mergeWithMarkers('src/m.txt')).toBe('unreadable');
  merge.engine.readGitObject.mockReturnValue({ kind: 'missing-key', version: 4 });
  expect(await merge.model.mergeWithMarkers('src/m.txt')).toBe('waiting-keys');
});

test('TAMPERED reads as path-or-damaged and WRONG_PROJECT as other-project', async () => {
  const { model, engine, blobs } = setup();
  blobs.set(oid(1), cipher('x'));
  model.apply(state(1, [changed('a.txt', 'modified', oid(1))]));
  const cases: Array<[GitObjectRead, ObjectView]> = [
    [{ kind: 'rejected', code: 'TAMPERED' }, { kind: 'unreadable', reason: 'path-or-damaged' }],
    [{ kind: 'rejected', code: 'WRONG_PROJECT' }, { kind: 'unreadable', reason: 'other-project' }],
    [{ kind: 'rejected', code: 'NOT_ENCRYPTED' }, { kind: 'unreadable', reason: 'not-encrypted' }],
    [{ kind: 'rejected', code: 'UNSUPPORTED_VERSION' }, { kind: 'unreadable', reason: 'unsupported' }],
    [{ kind: 'stopped' }, { kind: 'failed' }],
  ];
  for (const [read, view] of cases) {
    engine.readGitObject.mockReturnValueOnce(read);
    expect(await model.object(oid(1), 'a.txt'), JSON.stringify(read)).toEqual(view);
  }
  engine.readGitObject.mockImplementationOnce(() => {
    throw new Error('EIO /workspace/a.txt');
  });
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'failed' });

  // None of those was cached.
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'text', text: 'x' });
});

test('a host that refuses, throws or leaves the id out reads as failed', async () => {
  const { model, host, blobs } = setup();
  blobs.set(oid(1), cipher('x'));
  model.apply(state(1, [changed('a.txt', 'modified', oid(1))]));
  for (const reason of ['no-session', 'bad-args', 'failed'] as const) {
    host.readObjects.mockResolvedValueOnce({ ok: false, reason });
    expect(await model.object(oid(1), 'a.txt'), reason).toEqual({ kind: 'failed' });
  }
  host.readObjects.mockRejectedValueOnce(new Error('command failed for /workspace/a.txt'));
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'failed' });
  host.readObjects.mockResolvedValueOnce({ ok: true, objects: [] });
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'failed' });
  host.readObjects.mockResolvedValueOnce({ ok: true, objects: [{ id: oid(1), data: 42 }] } as never);
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'failed' });
  host.readObjects.mockResolvedValueOnce(undefined as never);
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'failed' });
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'text', text: 'x' });
});

test('objects over 5 MiB or not text are not compared', async () => {
  expect(MAX_COMPARE_BYTES).toBe(5 * 1024 * 1024);
  const { model, engine, host, blobs } = setup();
  const contents: Record<string, Buffer> = {
    'exact.txt': Buffer.alloc(MAX_COMPARE_BYTES, 'a'),
    'big.txt': Buffer.alloc(MAX_COMPARE_BYTES + 1, 'a'),
    'nul.bin': Buffer.from('a\0b'),
    'bad.txt': Buffer.from([0x61, 0xff, 0x62]),
    // isMergeableText looks for NUL in the first 8000 bytes only, as git does.
    'late-nul.txt': Buffer.concat([Buffer.alloc(8000, 'a'), Buffer.from([0])]),
  };
  const names = Object.keys(contents);
  names.forEach((name, i) => blobs.set(oid(i + 1), cipher(contents[name])));
  model.apply(state(1, names.map((name, i) => changed(name, 'modified', oid(i + 1)))));
  const view = (name: string) => model.object(oid(names.indexOf(name) + 1), name);

  expect(await view('exact.txt')).toEqual({ kind: 'text', text: 'a'.repeat(MAX_COMPARE_BYTES) });
  expect(await view('big.txt')).toEqual({ kind: 'not-compared', reason: 'too-large' });
  expect(await view('nul.bin')).toEqual({ kind: 'not-compared', reason: 'binary' });
  expect(await view('bad.txt')).toEqual({ kind: 'not-compared', reason: 'binary' });
  expect((await view('late-nul.txt')).kind).toBe('text');

  // Only text is cached.
  const reads = host.readObjects.mock.calls.length;
  await view('big.txt');
  await view('exact.txt');
  expect(host.readObjects).toHaveBeenCalledTimes(reads + 1);

  // The host's too-large, and an answer over the object limit, are not compared either; the engine never sees them.
  const engineCalls = engine.readGitObject.mock.calls.length;
  host.readObjects.mockResolvedValueOnce({ ok: true, objects: [{ id: oid(3), error: 'too-large' }] });
  expect(await view('nul.bin')).toEqual({ kind: 'not-compared', reason: 'too-large' });
  host.readObjects.mockResolvedValueOnce({
    ok: true,
    objects: [{ id: oid(3), data: Buffer.alloc(MAX_OBJECT_BYTES + 1).toString('base64') }],
  });
  expect(await view('nul.bin')).toEqual({ kind: 'not-compared', reason: 'too-large' });
  expect(engine.readGitObject).toHaveBeenCalledTimes(engineCalls);
});

test('an answer longer than any 8 MiB object reaches neither the decoder nor the engine', async () => {
  const maxChars = Math.ceil(MAX_OBJECT_BYTES / 3) * 4;
  // The longest real answer for a refused size, MAX_OBJECT_BYTES + 1 bytes, is not over this length:
  // the decoded size catches that one (previous test). This one is caught before decoding.
  expect(Buffer.alloc(MAX_OBJECT_BYTES + 1).toString('base64').length).toBeLessThanOrEqual(maxChars);
  // Base64 decoding skips whitespace: decoded, this would be a small object the engine opens.
  const padded = cipher('x').toString('base64') + ' '.repeat(maxChars);
  expect(Buffer.from(padded, 'base64').equals(cipher('x'))).toBe(true);

  const { model, engine, host } = setup();
  model.apply(state(1, [changed('a.txt', 'modified', oid(1))]));
  host.readObjects.mockResolvedValueOnce({ ok: true, objects: [{ id: oid(1), data: padded }] });
  const from = vi.spyOn(Buffer, 'from');
  try {
    expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'not-compared', reason: 'too-large' });
    expect(from.mock.calls.some((call) => call[0] === padded)).toBe(false);
  } finally {
    from.mockRestore();
  }
  expect(engine.readGitObject).not.toHaveBeenCalled();

  // The merge reads its sides the same way.
  const merge = uuSetup('a\n', 'b\n', 'c\n');
  merge.host.readObjects.mockResolvedValueOnce({
    ok: true,
    objects: [
      { id: oid(1), data: padded },
      { id: oid(2), data: cipher('b\n').toString('base64') },
      { id: oid(3), data: cipher('c\n').toString('base64') },
    ],
  });
  expect(await merge.model.mergeWithMarkers('src/m.txt')).toBe('too-large');
  expect(merge.engine.readGitObject).not.toHaveBeenCalled();
  expect(merge.engine.writeMergeResult).not.toHaveBeenCalled();
});

test('an id the host no longer knows is gone', async () => {
  const { model, host } = setup();
  model.apply(state(1, [changed('a.txt', 'modified', oid(1))]));
  // The fake host knows no blob: it answers unknown.
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'gone' });
});

test('a blob the host repository does not have is unreadable, not gone', async () => {
  const { model, host } = setup();
  model.apply(state(1, [changed('a.txt', 'modified', oid(1))]));
  host.readObjects.mockResolvedValueOnce({ ok: true, objects: [{ id: oid(1), error: 'missing' }] });
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'unreadable', reason: 'missing' });
});

test('a new state drops cached objects it no longer names, and clear drops all', async () => {
  const { model, host, blobs, onChange } = setup();
  for (const n of [1, 2, 3, 4]) blobs.set(oid(n), cipher(`blob ${n}`));
  model.apply(state(1, [changed('a.txt', 'modified', oid(1)), changed('b.txt', 'modified', oid(2))]));
  await model.object(oid(1), 'a.txt');
  await model.object(oid(2), 'b.txt');
  expect(host.readObjects).toHaveBeenCalledTimes(2);

  // a.txt has another HEAD blob now; b.txt is unchanged and stays cached.
  model.apply(state(2, [changed('a.txt', 'modified', oid(3)), changed('b.txt', 'modified', oid(2))]));
  expect(await model.object(oid(2), 'b.txt')).toEqual({ kind: 'text', text: 'blob 2' });
  expect(host.readObjects).toHaveBeenCalledTimes(2);
  // Named again later, oid(1) at a.txt is read again: the cache dropped it.
  model.apply(state(3, [changed('a.txt', 'modified', oid(1)), changed('b.txt', 'modified', oid(2))]));
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'text', text: 'blob 1' });
  expect(host.readObjects).toHaveBeenCalledTimes(3);

  // A read that a new state overtakes is gone and not cached.
  model.apply(state(4, [changed('a.txt', 'modified', oid(1)), changed('b.txt', 'modified', oid(2)), changed('c.txt', 'modified', oid(4))]));
  const overtaken = deferredRead(host, blobs);
  const pending = model.object(oid(4), 'c.txt');
  await vi.waitFor(() => expect(overtaken.release).toBeDefined());
  model.apply(state(5, [changed('a.txt', 'modified', oid(1)), changed('b.txt', 'modified', oid(2))]));
  overtaken.release!();
  expect(await pending).toEqual({ kind: 'gone' });

  // A read in flight at clear fails; clear empties the list, the counts and the cache and says so.
  const cut = deferredRead(host, blobs);
  model.apply(state(6, [changed('a.txt', 'modified', oid(1)), changed('b.txt', 'modified', oid(2)), changed('c.txt', 'modified', oid(4))]));
  const inFlight = model.object(oid(4), 'c.txt');
  await vi.waitFor(() => expect(cut.release).toBeDefined());
  model.noteQuickDiff();
  onChange.mockClear();
  model.clear();
  cut.release!();
  expect(await inFlight).toEqual({ kind: 'failed' });
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(model.items()).toEqual([]);
  expect(model.summary()).toEqual(EMPTY_SUMMARY);
  expect(await model.object(oid(2), 'b.txt')).toEqual({ kind: 'gone' });
  const reads = host.readObjects.mock.calls.length;
  model.apply(state(7, [changed('b.txt', 'modified', oid(2)), changed('c.txt', 'modified', oid(4))]));
  expect(await model.object(oid(2), 'b.txt')).toEqual({ kind: 'text', text: 'blob 2' });
  expect(await model.object(oid(4), 'c.txt')).toEqual({ kind: 'text', text: 'blob 4' });
  expect(host.readObjects).toHaveBeenCalledTimes(reads + 2);
});

test('the cache keeps at most 32 objects and 32 MiB', async () => {
  expect(CACHE_MAX_ENTRIES).toBe(32);
  expect(CACHE_MAX_BYTES).toBe(32 * 1024 * 1024);

  const small = setup();
  const entries = Array.from({ length: 33 }, (_, i) => {
    small.blobs.set(oid(i + 1), cipher(`file ${i}`));
    return changed(`f${i}.txt`, 'modified', oid(i + 1));
  });
  small.model.apply(state(1, entries));
  for (let i = 0; i < 32; i++) await small.model.object(oid(i + 1), `f${i}.txt`);
  expect(small.host.readObjects).toHaveBeenCalledTimes(32);
  // The least recently used goes first: f0 was used again, so f1 makes room for f32.
  await small.model.object(oid(1), 'f0.txt');
  await small.model.object(oid(33), 'f32.txt');
  expect(small.host.readObjects).toHaveBeenCalledTimes(33);
  await small.model.object(oid(1), 'f0.txt');
  expect(small.host.readObjects).toHaveBeenCalledTimes(33);
  await small.model.object(oid(2), 'f1.txt');
  expect(small.host.readObjects).toHaveBeenCalledTimes(34);

  // Seven texts of 5 MiB do not fit in 32 MiB together: the oldest goes.
  const big = setup();
  const bigEntries = Array.from({ length: 7 }, (_, i) => {
    big.blobs.set(oid(100 + i), cipher(Buffer.alloc(MAX_COMPARE_BYTES, 0x61 + i)));
    return changed(`big${i}.txt`, 'modified', oid(100 + i));
  });
  big.model.apply(state(1, bigEntries));
  for (let i = 0; i < 7; i++) expect((await big.model.object(oid(100 + i), `big${i}.txt`)).kind).toBe('text');
  expect(big.host.readObjects).toHaveBeenCalledTimes(7);
  await big.model.object(oid(101), 'big1.txt');
  expect(big.host.readObjects).toHaveBeenCalledTimes(7);
  await big.model.object(oid(100), 'big0.txt');
  expect(big.host.readObjects).toHaveBeenCalledTimes(8);
});

// ---- merge -----------------------------------------------------------------------------------

/** One UU conflict at `plainRel` with the given texts as oid(1..3). */
function uuSetup(base: string, ours: string, theirs: string, conflictStyle: ConflictStyle = 'merge', plainRel = 'src/m.txt') {
  const s = setup();
  s.blobs.set(oid(1), cipher(base));
  s.blobs.set(oid(2), cipher(ours));
  s.blobs.set(oid(3), cipher(theirs));
  s.model.apply(state(1, [conflict(plainRel, 'UU', 1)], { conflictStyle }));
  return s;
}

test('mergeWithMarkers writes the merged text through the engine with the worktree-side cipher', async () => {
  // Changes that do not touch merge without markers.
  const sides = { base: 'a\nb\nc\nd\ne\n', ours: 'a\nB\nc\nd\ne\n', theirs: 'a\nb\nc\nd\nE\n' };
  const { model, engine, host } = uuSetup(sides.base, sides.ours, sides.theirs);
  expect(await model.mergeWithMarkers('src/m.txt')).toBe('written');
  expect(host.readObjects).toHaveBeenCalledTimes(1);
  expect([...host.readObjects.mock.calls[0][0]].sort()).toEqual([oid(1), oid(2), oid(3)]);
  expect(engine.readGitObject.mock.calls.map((call) => call[1])).toEqual(['src/m.txt', 'src/m.txt', 'src/m.txt']);
  const expected = merge3({
    base: Buffer.from(sides.base),
    ours: Buffer.from(sides.ours),
    theirs: Buffer.from(sides.theirs),
    style: 'merge',
  });
  expect(expected.kind).toBe('merged');
  expect(engine.writeMergeResult).toHaveBeenCalledTimes(1);
  const written = engine.writeMergeResult.mock.calls[0][0];
  expect(written.plainRel).toBe('src/m.txt');
  expect(written.repoRel).toBe(enc('src/m.txt'));
  expect(written.baseCipher.equals(cipher(sides.ours))).toBe(true);
  expect(written.text.equals((expected as { text: Buffer }).text)).toBe(true);
  expect(written.text.toString()).toBe('a\nB\nc\nd\nE\n');

  // An overlapping change gets two-section markers in merge style.
  const clash = uuSetup('a\nb\nc\n', 'a\nX\nc\n', 'a\nY\nc\n');
  expect(await clash.model.mergeWithMarkers('src/m.txt')).toBe('written');
  expect(clash.engine.writeMergeResult.mock.calls[0][0].text.toString()).toBe(
    'a\n<<<<<<< HEAD\nX\n=======\nY\n>>>>>>> incoming\nc\n',
  );

  // Codes without both sides, other groups and unknown paths are not merged with markers.
  const other = setup();
  other.model.apply(
    state(1, [
      ...(['DU', 'UD', 'AU', 'UA', 'DD'] as const).map((code, i) => conflict(`${code}.txt`, code, 10 * i + 1)),
      changed('c.txt', 'modified', oid(100)),
      untracked('u.txt'),
    ]),
  );
  for (const plainRel of ['DU.txt', 'UD.txt', 'AU.txt', 'UA.txt', 'DD.txt', 'c.txt', 'u.txt', 'none.txt']) {
    expect(await other.model.mergeWithMarkers(plainRel), plainRel).toBe('not-applicable');
  }
  expect(other.host.readObjects).not.toHaveBeenCalled();
  expect(other.engine.writeMergeResult).not.toHaveBeenCalled();
});

test('mergeWithMarkers merges add/add from an empty base', async () => {
  const { model, engine, host, blobs } = setup();
  blobs.set(oid(2), cipher('same\nours\n'));
  blobs.set(oid(3), cipher('same\ntheirs\n'));
  model.apply(state(1, [conflict('n.txt', 'AA', 1)]));
  expect(await model.mergeWithMarkers('n.txt')).toBe('written');
  expect([...host.readObjects.mock.calls[0][0]].sort()).toEqual([oid(2), oid(3)]);
  const written = engine.writeMergeResult.mock.calls[0][0];
  expect(written.baseCipher.equals(cipher('same\nours\n'))).toBe(true);
  const expected = merge3({ ours: Buffer.from('same\nours\n'), theirs: Buffer.from('same\ntheirs\n'), style: 'merge' });
  expect(written.text.equals((expected as { text: Buffer }).text)).toBe(true);
  expect(written.text.toString()).toContain('<<<<<<< HEAD\n');
});

test('mergeWithMarkers uses diff3 markers for diff3 and zdiff3 states', async () => {
  const sides = { base: 'a\nb\nc\n', ours: 'a\nX\nc\n', theirs: 'a\nY\nc\n' };
  for (const [style, withBase] of [
    ['merge', false],
    ['diff3', true],
    ['zdiff3', true],
  ] as const) {
    const { model, engine } = uuSetup(sides.base, sides.ours, sides.theirs, style);
    expect(await model.mergeWithMarkers('src/m.txt')).toBe('written');
    const text = engine.writeMergeResult.mock.calls[0][0].text;
    const expected = merge3({
      base: Buffer.from(sides.base),
      ours: Buffer.from(sides.ours),
      theirs: Buffer.from(sides.theirs),
      style: withBase ? 'diff3' : 'merge',
    });
    expect(text.equals((expected as { text: Buffer }).text), style).toBe(true);
    expect(text.toString().includes('||||||| base\nb\n'), style).toBe(withBase);
  }
});

test('mergeWithMarkers passes the engine outcome through', async () => {
  const { model, engine } = uuSetup('a\n', 'b\n', 'c\n');
  for (const outcome of ['stale', 'edited', 'written'] as const) {
    engine.writeMergeResult.mockResolvedValueOnce(outcome);
    expect(await model.mergeWithMarkers('src/m.txt')).toBe(outcome);
  }
  engine.writeMergeResult.mockResolvedValueOnce('unsupported');
  expect(await model.mergeWithMarkers('src/m.txt')).toBe('failed');
  engine.writeMergeResult.mockRejectedValueOnce(new Error('EACCES: /workspace/src/m.txt'));
  expect(await model.mergeWithMarkers('src/m.txt')).toBe('failed');
});

test('mergeWithMarkers asks canWrite after the reads, right before the write, and writes nothing on no', async () => {
  const { model, engine, host, blobs } = uuSetup('a\nb\nc\n', 'a\nX\nc\n', 'a\nY\nc\n');
  // The editor turns dirty while the stages are read from the host: markers would land under unsaved text.
  let dirty = false;
  const canWrite = vi.fn(() => !dirty);
  const gate = deferredRead(host, blobs);
  const pending = model.mergeWithMarkers('src/m.txt', canWrite);
  await vi.waitFor(() => expect(gate.release).toBeDefined());
  expect(canWrite).not.toHaveBeenCalled();
  dirty = true;
  gate.release!();
  expect(await pending).toBe('unsaved');
  expect(canWrite).toHaveBeenCalledTimes(1);
  expect(engine.writeMergeResult).not.toHaveBeenCalled();

  // Still clean at the write: asked once, written.
  dirty = false;
  canWrite.mockClear();
  expect(await model.mergeWithMarkers('src/m.txt', canWrite)).toBe('written');
  expect(canWrite).toHaveBeenCalledTimes(1);
  expect(engine.writeMergeResult).toHaveBeenCalledTimes(1);

  // A guard that throws writes nothing either; its message is not passed on.
  engine.writeMergeResult.mockClear();
  const throwing = () => {
    throw new Error('/workspace/src/m.txt');
  };
  expect(await model.mergeWithMarkers('src/m.txt', throwing)).toBe('failed');
  expect(engine.writeMergeResult).not.toHaveBeenCalled();

  // A merge that stops earlier (here the host no longer has a stage) never asks.
  canWrite.mockClear();
  blobs.delete(oid(3));
  expect(await model.mergeWithMarkers('src/m.txt', canWrite)).toBe('stale');
  expect(canWrite).not.toHaveBeenCalled();
});

test('a merge that clear overtakes writes nothing: what was read belongs to the ended session', async () => {
  const canWrite = vi.fn(() => true);
  // During the read from the host: nothing is decrypted any more.
  const reading = uuSetup('a\nb\nc\n', 'a\nX\nc\n', 'a\nb\nc\nd\n');
  const gate = deferredRead(reading.host, reading.blobs);
  const pending = reading.model.mergeWithMarkers('src/m.txt', canWrite);
  await vi.waitFor(() => expect(gate.release).toBeDefined());
  reading.model.clear();
  gate.release!();
  expect(await pending).toBe('failed');
  expect(reading.engine.readGitObject).not.toHaveBeenCalled();
  expect(reading.engine.writeMergeResult).not.toHaveBeenCalled();

  // During the last decryption.
  const { model, engine } = uuSetup('a\nb\nc\n', 'a\nX\nc\n', 'a\nb\nc\nd\n');
  const read = engine.readGitObject.getMockImplementation()!;
  engine.readGitObject.mockImplementation((data, plainRel) => {
    if (engine.readGitObject.mock.calls.length === 3) model.clear();
    return read(data, plainRel);
  });
  expect(await model.mergeWithMarkers('src/m.txt', canWrite)).toBe('failed');
  expect(engine.readGitObject).toHaveBeenCalledTimes(3);
  expect(engine.writeMergeResult).not.toHaveBeenCalled();
  expect(canWrite).not.toHaveBeenCalled();
});

test('mergeWithMarkers refuses binary, too large and too complex sides without writing', async () => {
  const cases: Array<[string, string]> = [
    ['a\0b\n', 'binary'],
    ['a'.repeat(MAX_MERGE_BYTES + 1), 'too-large'],
    ['x\n'.repeat(MAX_MERGE_LINES + 1), 'too-complex'],
  ];
  for (const [theirs, action] of cases) {
    const { model, engine } = uuSetup('a\n', 'b\n', theirs);
    expect(await model.mergeWithMarkers('src/m.txt')).toBe(action);
    expect(engine.writeMergeResult).not.toHaveBeenCalled();
  }
});

test('mergeWithMarkers stops at the first side that cannot be read', async () => {
  const { model, engine, host } = uuSetup('a\n', 'b\n', 'c\n');
  engine.readGitObject.mockReturnValueOnce({ kind: 'missing-key', version: 3 });
  expect(await model.mergeWithMarkers('src/m.txt')).toBe('waiting-keys');
  expect(engine.readGitObject).toHaveBeenCalledTimes(1);

  const unreadable: GitObjectRead[] = [
    { kind: 'rejected', code: 'TAMPERED' },
    { kind: 'rejected', code: 'WRONG_PROJECT' },
    { kind: 'unavailable', version: 2 },
  ];
  for (const read of unreadable) {
    engine.readGitObject.mockClear();
    engine.readGitObject.mockReturnValueOnce(ok('a\n')).mockReturnValueOnce(read);
    expect(await model.mergeWithMarkers('src/m.txt'), JSON.stringify(read)).toBe('unreadable');
    expect(engine.readGitObject).toHaveBeenCalledTimes(2);
  }
  engine.readGitObject.mockReturnValueOnce({ kind: 'stopped' });
  expect(await model.mergeWithMarkers('src/m.txt')).toBe('failed');

  // What the host says about one side: unknown means the state moved on, missing cannot be read.
  const answer = (error: 'unknown' | 'missing' | 'too-large'): ReadObjectsResult => ({
    ok: true,
    objects: [
      { id: oid(1), data: cipher('a\n').toString('base64') },
      { id: oid(2), error },
      { id: oid(3), data: cipher('c\n').toString('base64') },
    ],
  });
  host.readObjects.mockResolvedValueOnce(answer('unknown'));
  expect(await model.mergeWithMarkers('src/m.txt')).toBe('stale');
  host.readObjects.mockResolvedValueOnce(answer('missing'));
  expect(await model.mergeWithMarkers('src/m.txt')).toBe('unreadable');
  host.readObjects.mockResolvedValueOnce(answer('too-large'));
  expect(await model.mergeWithMarkers('src/m.txt')).toBe('too-large');
  host.readObjects.mockResolvedValueOnce({ ok: false, reason: 'no-session' });
  expect(await model.mergeWithMarkers('src/m.txt')).toBe('failed');
  host.readObjects.mockRejectedValueOnce(new Error('/workspace/src/m.txt'));
  expect(await model.mergeWithMarkers('src/m.txt')).toBe('failed');
  expect(engine.writeMergeResult).not.toHaveBeenCalled();
});

// ---- resolve ---------------------------------------------------------------------------------

test('resolve settles each path before asking the host and skips unsettled ones', async () => {
  const { model, engine, host } = setup();
  model.apply(state(1, [conflict('A.txt', 'UU', 1), conflict('B.txt', 'UU', 4), conflict('C.txt', 'DD', 7)]));
  const log: string[] = [];
  engine.settlePath.mockImplementation(async (p: { plainRel: string }) => {
    log.push(`settle ${p.plainRel}`);
    return p.plainRel === 'B.txt' ? 'unsettled' : p.plainRel === 'C.txt' ? 'absent' : 'file';
  });
  host.markResolved.mockImplementation(async (paths: string[]) => {
    log.push(`mark ${paths.length}`);
    return { ok: true, resolved: paths.length, failed: 0, refused: 0 };
  });

  expect(await model.resolve(['A.txt', 'B.txt'])).toEqual({ resolved: 1, failed: 0, refused: 0, unsettled: 1 });
  expect(log).toEqual(['settle A.txt', 'settle B.txt', 'mark 1']);
  expect(host.markResolved).toHaveBeenCalledWith([enc('A.txt')]);
  expect(engine.settlePath).toHaveBeenCalledWith({ plainRel: 'A.txt', repoRel: enc('A.txt') });
  expect(engine.settlePath).toHaveBeenCalledWith({ plainRel: 'B.txt', repoRel: enc('B.txt') });

  // Absent on both sides (a deletion) is marked too; the host's own counts add up.
  host.markResolved.mockResolvedValueOnce({ ok: true, resolved: 1, failed: 1, refused: 0 });
  expect(await model.resolve(['A.txt', 'C.txt'])).toEqual({ resolved: 1, failed: 1, refused: 0, unsettled: 0 });
  expect(host.markResolved).toHaveBeenLastCalledWith([enc('A.txt'), enc('C.txt')]);

  // A settle that throws or answers something unknown did not bring the path into the repo: unsettled, like a refusal,
  // so the container window says so. `failed` stays the host's count, which the UI extension reports itself. Nothing
  // settled means the host is not asked.
  const calls = host.markResolved.mock.calls.length;
  engine.settlePath.mockRejectedValueOnce(new Error('EIO /workspace/B.txt'));
  expect(await model.resolve(['B.txt'])).toEqual({ resolved: 0, failed: 0, refused: 0, unsettled: 1 });
  engine.settlePath.mockResolvedValueOnce('surprise' as SettleOutcome);
  expect(await model.resolve(['B.txt'])).toEqual({ resolved: 0, failed: 0, refused: 0, unsettled: 1 });
  expect(await model.resolve(['B.txt'])).toEqual({ resolved: 0, failed: 0, refused: 0, unsettled: 1 });
  expect(host.markResolved).toHaveBeenCalledTimes(calls);
});

test('resolve sends encrypted paths only', async () => {
  const { model, engine, host, blobs } = setup();
  const plain = ['secret/plan.txt', 'notes/2026 budget #1?.md', 'q%20r/zone.txt'];
  for (const n of [1, 2, 3]) blobs.set(oid(n), cipher(`side ${n}\n`));
  model.apply(
    state(1, [
      conflict(plain[0], 'UU', 1),
      conflict(plain[1], 'UU', 1),
      conflict(plain[2], 'AA', 1),
      conflict('gone/x.txt', 'UD', 1),
      changed('head/y.txt', 'modified', oid(1)),
    ]),
  );
  engine.settlePath.mockImplementation(async (p: { deleteWorkspace?: boolean }) => (p.deleteWorkspace === true ? 'absent' : 'file'));

  expect(await model.resolve(plain)).toEqual({ resolved: 3, failed: 0, refused: 0, unsettled: 0 });
  expect(await model.deleteAndResolve('gone/x.txt')).toEqual({ resolved: 1, failed: 0, refused: 0, unsettled: 0 });
  await model.mergeWithMarkers(plain[0]);
  await model.object(oid(1), 'head/y.txt');

  const repoRels = new Set(model.items().map((item) => item.repoRel));
  const sentPaths = host.markResolved.mock.calls.flatMap((call) => call[0]);
  expect(sentPaths).toHaveLength(4);
  for (const path of sentPaths) expect(repoRels.has(path), path).toBe(true);
  const sentIds = host.readObjects.mock.calls.flatMap((call) => call[0]);
  expect(sentIds.length).toBeGreaterThan(0);
  expect(sentIds.every((id) => isObjectId(id))).toBe(true);
  const wire = JSON.stringify([host.markResolved.mock.calls, host.readObjects.mock.calls]);
  for (const name of [...plain, 'gone/x.txt', 'head/y.txt']) {
    for (const segment of name.split('/')) expect(wire, segment).not.toContain(segment);
  }
});

test('resolve refuses items that are not conflicts', async () => {
  const { model, engine, host } = setup();
  model.apply(state(1, [changed('a.txt', 'modified', oid(1)), untracked('u.txt'), conflict('c.txt', 'UU', 2)]));
  expect(await model.resolve(['a.txt', 'u.txt', 'none.txt'])).toEqual({ resolved: 0, failed: 0, refused: 3, unsettled: 0 });
  expect(await model.deleteAndResolve('a.txt')).toEqual({ resolved: 0, failed: 0, refused: 1, unsettled: 0 });
  expect(engine.settlePath).not.toHaveBeenCalled();
  expect(host.markResolved).not.toHaveBeenCalled();

  // The same path twice counts once.
  expect(await model.resolve(['c.txt', 'c.txt', 'a.txt'])).toEqual({ resolved: 1, failed: 0, refused: 1, unsettled: 0 });
  expect(engine.settlePath).toHaveBeenCalledTimes(1);
  expect(host.markResolved).toHaveBeenCalledWith([enc('c.txt')]);
});

test('resolve runs one at a time, maps the host refusals and batches large calls', async () => {
  const { model, engine, host } = setup();
  model.apply(state(1, [conflict('c.txt', 'UU', 1)]));
  const gate: { release?: () => void } = {};
  engine.settlePath.mockImplementationOnce(
    () => new Promise<SettleOutcome>((resolve) => (gate.release = () => resolve('file'))),
  );
  const first = model.resolve(['c.txt']);
  await vi.waitFor(() => expect(gate.release).toBeDefined());
  expect(await model.resolve(['c.txt'])).toEqual({ error: 'busy' });
  expect(await model.deleteAndResolve('c.txt')).toEqual({ error: 'busy' });
  gate.release!();
  expect(await first).toEqual({ resolved: 1, failed: 0, refused: 0, unsettled: 0 });

  const refusals = [
    ['no-session', 'no-session'],
    ['busy', 'busy'],
    ['still-running', 'still-running'],
    ['bad-args', 'failed'],
    ['failed', 'failed'],
  ] as const;
  for (const [reason, error] of refusals) {
    host.markResolved.mockResolvedValueOnce({ ok: false, reason });
    expect(await model.resolve(['c.txt']), reason).toEqual({ error });
  }
  host.markResolved.mockRejectedValueOnce(new Error('git add failed for /workspace/c.txt'));
  expect(await model.resolve(['c.txt'])).toEqual({ error: 'failed' });
  host.markResolved.mockResolvedValueOnce({ ok: true, resolved: -1, failed: 0, refused: 0 });
  expect(await model.resolve(['c.txt'])).toEqual({ error: 'failed' });
  host.markResolved.mockResolvedValueOnce(undefined as never);
  expect(await model.resolve(['c.txt'])).toEqual({ error: 'failed' });

  // More paths than one host call takes go in batches.
  const many = Array.from({ length: MAX_MARK_RESOLVED + 50 }, (_, i) => conflict(`m${i}.txt`, 'UU', 1));
  model.apply(state(2, many));
  host.markResolved.mockClear();
  const result = await model.resolve(many.map((_, i) => `m${i}.txt`));
  expect(result).toEqual({ resolved: MAX_MARK_RESOLVED + 50, failed: 0, refused: 0, unsettled: 0 });
  expect(host.markResolved.mock.calls.map((call) => call[0].length)).toEqual([MAX_MARK_RESOLVED, 50]);
  // A later batch the host refuses counts its paths as failed.
  host.markResolved.mockClear();
  host.markResolved
    .mockResolvedValueOnce({ ok: true, resolved: MAX_MARK_RESOLVED, failed: 0, refused: 0 })
    .mockResolvedValueOnce({ ok: false, reason: 'busy' });
  expect(await model.resolve(many.map((_, i) => `m${i}.txt`))).toEqual({
    resolved: MAX_MARK_RESOLVED,
    failed: 50,
    refused: 0,
    unsettled: 0,
  });
  // One whose git still runs ends the call with that answer, whichever batch it was: nothing failed, and the rest is not sent.
  host.markResolved.mockClear();
  host.markResolved
    .mockResolvedValueOnce({ ok: true, resolved: MAX_MARK_RESOLVED, failed: 0, refused: 0 })
    .mockResolvedValueOnce({ ok: false, reason: 'still-running' });
  const three = Array.from({ length: 2 * MAX_MARK_RESOLVED + 1 }, (_, i) => conflict(`m${i}.txt`, 'UU', 1));
  model.apply(state(3, three));
  expect(await model.resolve(three.map((_, i) => `m${i}.txt`))).toEqual({ error: 'still-running' });
  expect(host.markResolved).toHaveBeenCalledTimes(2);
});

test('clear stops a resolve in flight before it settles more or asks the host', async () => {
  // Cleared while the second path settles: the first one is never marked.
  const second = setup();
  second.model.apply(state(1, [conflict('a.txt', 'UU', 1), conflict('b.txt', 'UU', 1)]));
  const gate: { release?: () => void } = {};
  second.engine.settlePath
    .mockResolvedValueOnce('file')
    .mockImplementationOnce(() => new Promise<SettleOutcome>((resolve) => (gate.release = () => resolve('file'))));
  const resolving = second.model.resolve(['a.txt', 'b.txt']);
  await vi.waitFor(() => expect(gate.release).toBeDefined());
  second.model.clear();
  gate.release!();
  expect(await resolving).toEqual({ error: 'failed' });
  expect(second.engine.settlePath).toHaveBeenCalledTimes(2);
  expect(second.host.markResolved).not.toHaveBeenCalled();

  // Cleared while the first path settles: the next path is not settled at all.
  const first = setup();
  first.model.apply(state(1, [conflict('a.txt', 'UU', 1), conflict('b.txt', 'UU', 1)]));
  const firstGate: { release?: () => void } = {};
  first.engine.settlePath.mockImplementationOnce(
    () => new Promise<SettleOutcome>((resolve) => (firstGate.release = () => resolve('file'))),
  );
  const early = first.model.resolve(['a.txt', 'b.txt']);
  await vi.waitFor(() => expect(firstGate.release).toBeDefined());
  first.model.clear();
  firstGate.release!();
  expect(await early).toEqual({ error: 'failed' });
  expect(first.engine.settlePath).toHaveBeenCalledTimes(1);
  expect(first.host.markResolved).not.toHaveBeenCalled();

  // Cleared while the host marks the first batch: the next batch is not sent.
  const batches = setup();
  const many = Array.from({ length: MAX_MARK_RESOLVED + 1 }, (_, i) => conflict(`m${i}.txt`, 'UU', 1));
  batches.model.apply(state(1, many));
  const markGate: { release?: () => void } = {};
  batches.host.markResolved.mockImplementationOnce(
    (paths: string[]) =>
      new Promise<MarkResolvedResult>(
        (resolve) => (markGate.release = () => resolve({ ok: true, resolved: paths.length, failed: 0, refused: 0 })),
      ),
  );
  const batched = batches.model.resolve(many.map((_, i) => `m${i}.txt`));
  await vi.waitFor(() => expect(markGate.release).toBeDefined());
  batches.model.clear();
  markGate.release!();
  expect(await batched).toEqual({ error: 'failed' });
  expect(batches.host.markResolved).toHaveBeenCalledTimes(1);

  // deleteAndResolve likewise.
  const deleting = setup();
  deleting.model.apply(state(1, [conflict('d.txt', 'UD', 1)]));
  const deleteGate: { release?: () => void } = {};
  deleting.engine.settlePath.mockImplementationOnce(
    () => new Promise<SettleOutcome>((resolve) => (deleteGate.release = () => resolve('absent'))),
  );
  const deleted = deleting.model.deleteAndResolve('d.txt');
  await vi.waitFor(() => expect(deleteGate.release).toBeDefined());
  deleting.model.clear();
  deleteGate.release!();
  expect(await deleted).toEqual({ error: 'failed' });
  expect(deleting.host.markResolved).not.toHaveBeenCalled();
});

test('deleteAndResolve deletes inside the engine job and resolves', async () => {
  const { model, engine, host } = setup();
  model.apply(state(1, [conflict('d.txt', 'UD', 1)]));
  engine.settlePath.mockResolvedValueOnce('absent');
  expect(await model.deleteAndResolve('d.txt')).toEqual({ resolved: 1, failed: 0, refused: 0, unsettled: 0 });
  expect(engine.settlePath).toHaveBeenCalledWith({ plainRel: 'd.txt', repoRel: enc('d.txt'), deleteWorkspace: true });
  expect(host.markResolved).toHaveBeenCalledWith([enc('d.txt')]);
  expect(engine.settlePath.mock.invocationCallOrder[0]).toBeLessThan(host.markResolved.mock.invocationCallOrder[0]);

  // Still there afterwards (git wrote it back) or not caught up: not marked.
  for (const outcome of ['file', 'unsettled'] as const) {
    engine.settlePath.mockResolvedValueOnce(outcome);
    expect(await model.deleteAndResolve('d.txt'), outcome).toEqual({ resolved: 0, failed: 0, refused: 0, unsettled: 1 });
  }
  // A settle that throws or answers something unknown: unsettled too, never the host's `failed`.
  engine.settlePath.mockRejectedValueOnce(new Error('EBUSY /workspace/d.txt'));
  expect(await model.deleteAndResolve('d.txt')).toEqual({ resolved: 0, failed: 0, refused: 0, unsettled: 1 });
  engine.settlePath.mockResolvedValueOnce('surprise' as SettleOutcome);
  expect(await model.deleteAndResolve('d.txt')).toEqual({ resolved: 0, failed: 0, refused: 0, unsettled: 1 });
  expect(host.markResolved).toHaveBeenCalledTimes(1);
});

// ---- markers, summary, host ------------------------------------------------------------------

test('hasMarkers needs an opening and a closing marker', async () => {
  const { model, files, host } = setup();
  const cases: Array<[string, boolean]> = [
    ['<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> incoming\n', true],
    ['a\r\n<<<<<<< HEAD\r\nx\r\n=======\r\ny\r\n>>>>>>> incoming\r\n', true],
    ['<<<<<<<\nx\n>>>>>>>', true],
    ['<<<<<<<\tA\n>>>>>>>\tB\n', true],
    ['﻿<<<<<<< HEAD\nx\n>>>>>>> incoming\n', true],
    ['a\n=======\nb\n', false],
    ['>>>>>>> incoming\n<<<<<<< HEAD\n', false],
    ['<<<<<<< HEAD\nonly the opening\n', false],
    ['<<<<<<<< x\n>>>>>>>> y\n', false],
    ['<<<<<<<x\n>>>>>>>y\n', false],
    [' <<<<<<< x\n >>>>>>> y\n', false],
    ['<<<<<<< HEAD >>>>>>> incoming\n', false],
  ];
  for (const [text, expected] of cases) {
    files.set('f.txt', Buffer.from(text, 'utf8'));
    expect(await model.hasMarkers('f.txt'), JSON.stringify(text)).toBe(expected);
  }
  expect(host.readWorkspaceFile).toHaveBeenCalledWith('f.txt');
  files.delete('f.txt');
  expect(await model.hasMarkers('f.txt')).toBe(false);
  host.readWorkspaceFile.mockRejectedValueOnce(new Error('EISDIR /workspace/f.txt'));
  expect(await model.hasMarkers('f.txt')).toBe(false);
});

test('summary has numbers only', () => {
  const { model, engine, host } = setup();
  expect(model.summary()).toEqual(EMPTY_SUMMARY);
  model.apply(
    state(7, [
      conflict('secret/c.txt', 'UU', 1),
      changed('secret/a.txt', 'modified', oid(5)),
      changed('secret/b.txt', 'added'),
      untracked('secret/u.txt'),
      { kind: 'untracked', path: 'undecryptable' },
    ]),
  );
  model.noteQuickDiff();
  model.noteQuickDiff();
  model.notePairNotice();
  const summary = model.summary();
  expect(summary).toEqual({ seq: 7, available: true, conflicts: 1, changes: 2, untracked: 1, renamed: 0, unreadable: 1, quickDiffServed: 2, pairNotices: 1, staged: 0 });
  expect(Object.values(summary).every((v) => typeof v === 'number' || typeof v === 'boolean')).toBe(true);
  expect(JSON.stringify(summary)).not.toContain('secret');

  model.apply({ seq: 8, available: false, reason: 'no-git' });
  expect(model.summary()).toEqual({ ...EMPTY_SUMMARY, seq: 8, quickDiffServed: 2, pairNotices: 1 });
  expect(new GitModel(engine, host, () => {}, new FeatureCache()).summary()).toEqual(EMPTY_SUMMARY);
  // The session's end drops the counts with the state.
  model.clear();
  expect(model.summary()).toEqual(EMPTY_SUMMARY);
});

test('errors from the engine and the host never come back in what the model returns', async () => {
  // Engine and fs errors name plaintext paths; the model has no logger, so its results are all that could carry one.
  const MESSAGE = 'ELEAK: open /workspace/leak/only-in-errors.txt';
  const leak = () => new Error(MESSAGE);
  const { model, engine, host, blobs, onChange } = setup();
  for (const n of [1, 2, 3]) blobs.set(oid(n), cipher(`side ${n}\n`));
  engine.decryptRepoPath.mockImplementation((repoRel: string) => {
    if (repoRel === enc('boom.txt')) throw leak();
    return dec(repoRel);
  });
  const results: unknown[] = [];
  results.push(
    model.apply(
      state(1, [
        conflict('m.txt', 'UU', 1),
        conflict('d.txt', 'UD', 1),
        changed('h.txt', 'modified', oid(1)),
        changed('boom.txt', 'modified', oid(2)),
      ]),
    ),
  );
  host.readObjects.mockRejectedValueOnce(leak());
  results.push(await model.object(oid(1), 'h.txt'));
  engine.readGitObject.mockImplementationOnce(() => {
    throw leak();
  });
  results.push(await model.object(oid(1), 'h.txt'));
  host.readObjects.mockRejectedValueOnce(leak());
  results.push(await model.mergeWithMarkers('m.txt'));
  engine.readGitObject.mockImplementationOnce(() => {
    throw leak();
  });
  results.push(await model.mergeWithMarkers('m.txt'));
  engine.writeMergeResult.mockRejectedValueOnce(leak());
  results.push(await model.mergeWithMarkers('m.txt'));
  engine.settlePath.mockRejectedValueOnce(leak());
  results.push(await model.resolve(['m.txt']));
  host.markResolved.mockRejectedValueOnce(leak());
  results.push(await model.resolve(['m.txt']));
  engine.settlePath.mockRejectedValueOnce(leak());
  results.push(await model.deleteAndResolve('d.txt'));
  engine.settlePath.mockResolvedValueOnce('absent');
  host.markResolved.mockRejectedValueOnce(leak());
  results.push(await model.deleteAndResolve('d.txt'));
  host.readWorkspaceFile.mockRejectedValueOnce(leak());
  results.push(await model.hasMarkers('m.txt'));

  expect(results).toEqual([
    true,
    { kind: 'failed' },
    { kind: 'failed' },
    'failed',
    'failed',
    'failed',
    { resolved: 0, failed: 0, refused: 0, unsettled: 1 },
    { error: 'failed' },
    { resolved: 0, failed: 0, refused: 0, unsettled: 1 },
    { error: 'failed' },
    false,
  ]);
  const everything = JSON.stringify([results, model.summary(), model.status(), model.items()]);
  expect(everything).not.toContain('ELEAK');
  expect(everything).not.toContain('only-in-errors');
  expect(onChange.mock.calls.every((call) => call.length === 0)).toBe(true);
});

test('a host call that takes over 30 s or throws reads as failed', async () => {
  expect(GIT_HOST_TIMEOUT_MS).toBe(30_000);
  vi.useFakeTimers();
  try {
    let settled = false;
    const slow = hostCall(() => new Promise<{ ok: true }>(() => {}));
    void slow.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(GIT_HOST_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await slow).toEqual({ ok: false, reason: 'failed' });
  } finally {
    vi.useRealTimers();
  }
  expect(await hostCall(() => Promise.reject(new Error('/workspace/a.txt')))).toEqual({ ok: false, reason: 'failed' });
  expect(
    await hostCall(() => {
      throw new Error('/workspace/a.txt');
    }),
  ).toEqual({ ok: false, reason: 'failed' });
  expect(await hostCall(async () => ({ ok: true, resolved: 1 }))).toEqual({ ok: true, resolved: 1 });
});

test('workspace files are read only under the workspace root', () => {
  expect(workspaceFilePath('a/b c#?%.txt')).toBe(`${WORKSPACE_ROOT}/a/b c#?%.txt`);
  for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', 'a//b', './a', 'a/./b', 'a\\b', '.git/config', 'x\0y']) {
    expect(workspaceFilePath(bad), JSON.stringify(bad)).toBeUndefined();
  }
});

// ---- rename pairs (M10) ------------------------------------------------------------------------

/** Lines of one length, so that kept lines are an exact share of the bytes. */
const textLines = (tag: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => `${tag} line ${String(from + i).padStart(3, '0')}\n`).join('');
/** 20 lines of `a` with the last `20 - keep` lines replaced. */
const edited = (keep: number) => textLines('a', keep) + textLines('x', 20 - keep, keep);
const brief = (items: readonly { plainRel: string; change?: string; renamedFrom?: { plainRel: string; percent: number } }[]) =>
  items.map((i) => (i.renamedFrom === undefined ? `${i.plainRel}${i.change === undefined ? '' : `:${i.change}`}` : `${i.renamedFrom.plainRel}>${i.plainRel}:${i.renamedFrom.percent}`));

/** The deleted a.txt (oid 1) and the untracked b.txt with `bText`. */
function renameSetup(bText = textLines('a', 20), options: Parameters<typeof setup>[0] = {}) {
  const s = setup(options);
  s.blobs.set(oid(1), cipher(textLines('a', 20)));
  s.files.set('b.txt', Buffer.from(bText));
  return s;
}

const renameState = (seq: number, extra: GitEntry[] = []) => state(seq, [changed('a.txt', 'deleted', oid(1)), untracked('b.txt'), ...extra]);

test('an editor rename shows one renamed change', async () => {
  const { model } = renameSetup();
  expect(model.apply(renameState(1))).toBe(true);
  await model.settled();
  expect(model.items()).toEqual([
    {
      group: 'changes',
      plainRel: 'b.txt',
      repoRel: enc('b.txt'),
      change: 'renamed',
      renamedFrom: { plainRel: 'a.txt', repoRel: enc('a.txt'), base: oid(1), percent: 100 },
    },
  ]);
  expect(model.summary()).toMatchObject({ seq: 1, available: true, changes: 1, untracked: 0, renamed: 1 });
  expect(model.itemFor('b.txt')?.change).toBe('renamed');
  expect(model.itemFor('a.txt')).toBeUndefined();
});

test('the old blob decrypts only at the old path', async () => {
  const { model, engine } = renameSetup();
  model.apply(renameState(1));
  await model.settled();
  expect(model.names(oid(1), 'a.txt')).toBe(true);
  expect(model.names(oid(1), 'b.txt')).toBe(false);
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'text', text: textLines('a', 20) });
  const calls = engine.readGitObject.mock.calls.length;
  expect(await model.object(oid(1), 'b.txt')).toEqual({ kind: 'gone' });
  expect(engine.readGitObject.mock.calls.length).toBe(calls);
});

test('prune keeps the old-path text', async () => {
  const { model, host, files } = renameSetup();
  model.apply(renameState(1));
  await model.settled();
  await model.object(oid(1), 'a.txt');
  const reads = host.readObjects.mock.calls.length;
  // Still a pair: the text stays.
  model.apply(renameState(2));
  await model.settled();
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'text', text: textLines('a', 20) });
  // No longer a pair: the deleted item names the same blob at the same path, so the text stays too.
  files.set('b.txt', Buffer.from(textLines('z', 20)));
  mtimes.set('b.txt', 2000);
  model.apply(renameState(3));
  await model.settled();
  expect(brief(model.items())).toEqual(['a.txt:deleted', 'b.txt']);
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'text', text: textLines('a', 20) });
  expect(host.readObjects.mock.calls.length).toBe(reads);
});

test('pairing reads call readGitObject with each entry own path', async () => {
  const { model, engine, blobs } = renameSetup();
  blobs.set(oid(2), cipher(textLines('c', 20)));
  model.apply(renameState(1, [changed('c.txt', 'deleted', oid(2))]));
  await model.settled();
  const seen = engine.readGitObject.mock.calls.map(([data, rel]) => `${data.toString()}@${rel}`).sort();
  expect(seen).toEqual([`${CIPHER}${textLines('a', 20)}@a.txt`, `${CIPHER}${textLines('c', 20)}@c.txt`]);
});

test('pairing reads go in state order, not name order', async () => {
  const { model, host, blobs, files } = setup();
  blobs.set(oid(1), cipher(textLines('z', 20)));
  blobs.set(oid(2), cipher(textLines('a', 20)));
  files.set('n.txt', Buffer.from(textLines('q', 20)));
  // The host listed z.txt before a.txt; by plaintext a.txt would come first.
  model.apply(state(1, [changed('z.txt', 'deleted', oid(1)), changed('a.txt', 'deleted', oid(2)), untracked('n.txt')]));
  await model.settled();
  expect(host.readObjects.mock.calls.map(([ids]) => ids)).toEqual([[oid(1), oid(2)]]);
});

test('a similarity pair waits while another candidate is unread', async () => {
  const { model, engine, blobs, files } = renameSetup(edited(15));
  blobs.set(oid(2), cipher('locked\n'));
  blobs.set(oid(3), cipher(textLines('s', 5)));
  files.set('s2.txt', Buffer.from(textLines('s', 5)));
  let keyHere = false;
  const real = engine.readGitObject.getMockImplementation()!;
  engine.readGitObject.mockImplementation((data: Buffer, rel: string) =>
    !keyHere && data.toString().endsWith('locked\n') ? { kind: 'missing-key', version: 2 } : real(data, rel),
  );
  model.apply(renameState(1, [changed('o.txt', 'deleted', oid(2)), changed('s.txt', 'deleted', oid(3)), untracked('s2.txt')]));
  await model.settled();
  // Only the one-to-one identical pair; no notice for a wait.
  expect(brief(model.items())).toEqual(['a.txt:deleted', 'o.txt:deleted', 's.txt>s2.txt:100', 'b.txt']);
  expect(model.status().pairSkipped).toBeUndefined();
  // No open view waits (`waiting` is empty), yet the key's arrival pairs again.
  keyHere = true;
  model.keysChanged([]);
  await model.settled();
  expect(brief(model.items())).toEqual(['a.txt>b.txt:75', 'o.txt:deleted', 's.txt>s2.txt:100']);
});

test('a key that arrives during the pairing read still pairs again', async () => {
  const { model, engine, host, blobs } = renameSetup(edited(15));
  blobs.set(oid(2), cipher('locked\n'));
  let keyHere = false;
  const real = engine.readGitObject.getMockImplementation()!;
  engine.readGitObject.mockImplementation((data: Buffer, rel: string) =>
    !keyHere && data.toString().endsWith('locked\n') ? { kind: 'missing-key', version: 2 } : real(data, rel),
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  host.readWorkspaceFile.mockImplementationOnce(async (plainRel: string) => {
    await gate;
    return Buffer.from(edited(15));
  });
  model.apply(renameState(1, [changed('o.txt', 'deleted', oid(2))]));
  // The blob read asked for the key; the next ping brings it before the pairing ends.
  await vi.waitFor(() => expect(engine.readGitObject).toHaveBeenCalledTimes(2));
  keyHere = true;
  model.keysChanged([]);
  release();
  await model.settled();
  expect(brief(model.items())).toEqual(['a.txt>b.txt:75', 'o.txt:deleted']);
});

test('a folder rename past the read cap pairs only one-to-one content', async () => {
  const same = setup({ pairLimits: { deleted: 2, added: 1024 } });
  const entries: GitEntry[] = [];
  for (let k = 1; k <= 3; k++) {
    same.blobs.set(oid(k), cipher(textLines('x', 10)));
    same.files.set(`new/f${k}.txt`, Buffer.from(textLines('x', 10)));
    entries.push(changed(`old/f${k}.txt`, 'deleted', oid(k)), untracked(`new/f${k}.txt`));
  }
  same.model.apply(state(1, entries));
  await same.model.settled();
  expect(same.model.summary().renamed).toBe(0);
  expect(same.model.status().pairSkipped).toBe('cap');

  const distinct = setup({ pairLimits: { deleted: 2, added: 1024 } });
  for (let k = 1; k <= 3; k++) {
    distinct.blobs.set(oid(k), cipher(textLines(`x${k}`, 10)));
    distinct.files.set(`new/f${k}.txt`, Buffer.from(textLines(`x${k}`, 10)));
  }
  distinct.model.apply(state(1, entries));
  await distinct.model.settled();
  expect(brief(distinct.model.items())).toEqual(['old/f1.txt>new/f1.txt:100', 'old/f2.txt>new/f2.txt:100', 'old/f3.txt:deleted', 'new/f3.txt']);
  expect(distinct.model.status().pairSkipped).toBe('cap');
});

test('editing a pair below 50% unpairs it on the next state, and above 50% keeps it', async () => {
  const { model, files } = renameSetup();
  model.apply(renameState(1));
  await model.settled();
  files.set('b.txt', Buffer.from(edited(15)));
  mtimes.set('b.txt', 2000);
  model.apply(renameState(2));
  await model.settled();
  expect(brief(model.items())).toEqual(['a.txt>b.txt:75']);
  files.set('b.txt', Buffer.from(edited(9)));
  mtimes.set('b.txt', 3000);
  model.apply(renameState(3));
  await model.settled();
  expect(brief(model.items())).toEqual(['a.txt:deleted', 'b.txt']);
});

test('states that arrive while a pairing still reads keep the pair on every shown frame', async () => {
  const { model, host, files, onChange } = renameSetup(textLines('a', 20), { waitMs: 60_000 });
  model.apply(renameState(1));
  await model.settled();
  const frames: string[][] = [];
  onChange.mockImplementation(() => frames.push(brief(model.items())));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const real = host.readWorkspaceFile.getMockImplementation()!;
  host.readWorkspaceFile.mockImplementation(async (plainRel: string) => {
    await gate;
    return real(plainRel);
  });
  // Each state comes while the one before it is still reading b.txt.
  for (const [k, keep] of [18, 17, 16].entries()) {
    files.set('b.txt', Buffer.from(edited(keep)));
    mtimes.set('b.txt', 2000 + k);
    model.apply(renameState(2 + k));
    await vi.waitFor(() => expect(host.readWorkspaceFile).toHaveBeenCalledTimes(2 + k));
    expect(brief(model.items())).toEqual(['a.txt>b.txt:100']);
  }
  expect(frames).toEqual([]);
  release();
  await model.settled();
  // Only the last state shows, paired.
  expect(frames).toEqual([['a.txt>b.txt:80']]);
  expect(model.summary().seq).toBe(4);
});

test('rapid states keep the pair on every shown frame', async () => {
  const { model, host, files, onChange } = renameSetup();
  model.apply(renameState(1));
  await model.settled();
  const frames: string[][] = [];
  onChange.mockImplementation(() => frames.push(brief(model.items())));
  host.readWorkspaceFile.mockClear();
  for (const [k, keep] of [18, 17, 16].entries()) {
    files.set('b.txt', Buffer.from(edited(keep)));
    mtimes.set('b.txt', 2000 + k);
    model.apply(renameState(2 + k));
    await model.settled();
  }
  expect(frames.length).toBeGreaterThan(0);
  for (const frame of frames) expect(frame).toHaveLength(1);
  expect(frames.at(-1)).toEqual(['a.txt>b.txt:80']);
  // Only the edited file is read again; the deleted blob comes from the cache.
  expect(host.readWorkspaceFile).toHaveBeenCalledTimes(3);
  expect(host.readObjects).toHaveBeenCalledTimes(1);
});

test('a late result for an old seq is dropped', async () => {
  const { model, host, blobs, onChange } = renameSetup();
  const gate = deferredRead(host, blobs);
  model.apply(renameState(1));
  await vi.waitFor(() => expect(gate.release).toBeDefined());
  // A newer state without candidates shows at once.
  model.apply(state(2, [untracked('b.txt')]));
  expect(brief(model.items())).toEqual(['b.txt']);
  const frames: string[][] = [];
  onChange.mockImplementation(() => frames.push(brief(model.items())));
  gate.release?.();
  await model.settled();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(brief(model.items())).toEqual(['b.txt']);
  expect(frames.flat().some((f) => f.includes('>'))).toBe(false);
  expect(model.summary().seq).toBe(2);
});

test('past the wait cap the state shows one-to-one identical pairs first', async () => {
  const { model, host, blobs, files, onChange } = renameSetup(edited(15), { waitMs: 10 });
  blobs.set(oid(3), cipher(textLines('s', 5)));
  files.set('s2.txt', Buffer.from(textLines('s', 5)));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const real = host.readWorkspaceFile.getMockImplementation()!;
  host.readWorkspaceFile.mockImplementation(async (plainRel: string) => {
    if (plainRel === 'b.txt') await gate;
    return real(plainRel);
  });
  // s2.txt comes before b.txt in the state, so it is read while b.txt waits.
  model.apply(state(1, [changed('a.txt', 'deleted', oid(1)), changed('s.txt', 'deleted', oid(3)), untracked('s2.txt'), untracked('b.txt')]));
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
  expect(brief(model.items())).toEqual(['a.txt:deleted', 's.txt>s2.txt:100', 'b.txt']);
  expect(model.summary()).toMatchObject({ seq: 1, changes: 2, untracked: 1, renamed: 1 });
  release();
  await model.settled();
  expect(brief(model.items())).toEqual(['a.txt>b.txt:75', 's.txt>s2.txt:100']);
  expect(model.summary()).toMatchObject({ seq: 1, changes: 2, untracked: 0, renamed: 2 });
});

test('a pairing the engine stopped shows nothing and keeps the last list', async () => {
  const { model, engine, blobs, files, onChange } = renameSetup();
  model.apply(renameState(1));
  await model.settled();
  blobs.set(oid(2), cipher(textLines('c', 20)));
  engine.readGitObject.mockReturnValue({ kind: 'stopped' });
  files.set('b.txt', Buffer.from(edited(18)));
  mtimes.set('b.txt', 2000);
  // A blob the cache does not have yet, so the engine is asked.
  model.apply(renameState(2, [changed('c.txt', 'deleted', oid(2))]));
  onChange.mockClear();
  await model.settled();
  expect(onChange).not.toHaveBeenCalled();
  expect(brief(model.items())).toEqual(['a.txt>b.txt:100']);
  expect(model.summary().seq).toBe(1);
});

test('past the wait cap a pairing the engine stopped shows nothing', async () => {
  const { model, engine, host, blobs, files, onChange } = renameSetup(textLines('a', 20), { waitMs: 10 });
  model.apply(renameState(1));
  await model.settled();
  blobs.set(oid(2), cipher(textLines('c', 20)));
  engine.readGitObject.mockReturnValue({ kind: 'stopped' });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const real = host.readWorkspaceFile.getMockImplementation()!;
  host.readWorkspaceFile.mockImplementation(async (plainRel: string) => {
    await gate;
    return real(plainRel);
  });
  files.set('b.txt', Buffer.from(edited(18)));
  mtimes.set('b.txt', 2000);
  onChange.mockClear();
  model.apply(renameState(2, [changed('c.txt', 'deleted', oid(2))]));
  // The wait runs out while b.txt is still being read; the deleted side was cancelled by the engine.
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(onChange).not.toHaveBeenCalled();
  release();
  await model.settled();
  expect(onChange).not.toHaveBeenCalled();
  expect(brief(model.items())).toEqual(['a.txt>b.txt:100']);
});

test('settled waits for the reads of a pairing cleared before its wait ran out', async () => {
  const { model, host, blobs } = renameSetup(textLines('a', 20), { waitMs: 30 });
  const gate = deferredRead(host, blobs);
  model.apply(renameState(1));
  while (gate.release === undefined) await new Promise((resolve) => setImmediate(resolve));
  model.clear();
  let settled = false;
  void model.settled().then(() => (settled = true));
  // Past the wait: the shown part of the pairing has given up, the host read has not.
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(settled).toBe(false);
  gate.release();
  await model.settled();
  expect(settled).toBe(true);
});

test('a truncated state has no pairs', async () => {
  const { model, host } = renameSetup();
  model.apply(state(1, [changed('a.txt', 'deleted', oid(1)), untracked('b.txt')], { truncated: true }));
  expect(brief(model.items())).toEqual(['a.txt:deleted', 'b.txt']);
  await model.settled();
  expect(host.readObjects).not.toHaveBeenCalled();
  expect(host.readWorkspaceFile).not.toHaveBeenCalled();
});

test('the pair notice reason is reported, not for waiting keys', async () => {
  // A deleted blob that does not decrypt: unreadable.
  const bad = renameSetup(edited(15));
  bad.blobs.set(oid(2), Buffer.from('not a cipher'));
  bad.model.apply(renameState(1, [changed('o.txt', 'deleted', oid(2))]));
  await bad.model.settled();
  expect(bad.model.status().pairSkipped).toBe('unreadable');
  expect(bad.model.summary().renamed).toBe(0);
  // A candidate whose name does not decrypt: unreadable too.
  const unseen = renameSetup(edited(15));
  unseen.model.apply(renameState(1, [{ kind: 'untracked', path: 'undecryptable' }]));
  await unseen.model.settled();
  expect(unseen.model.status().pairSkipped).toBe('unreadable');
  // Waiting for a key: no reason.
  const waiting = renameSetup(edited(15));
  waiting.engine.readGitObject.mockReturnValue({ kind: 'missing-key', version: 2 });
  waiting.model.apply(renameState(1));
  await waiting.model.settled();
  expect(waiting.model.status().pairSkipped).toBeUndefined();
  // Complete again: the reason goes.
  bad.blobs.set(oid(2), cipher(textLines('o', 3)));
  bad.model.apply(renameState(2, [changed('o.txt', 'deleted', oid(2))]));
  await bad.model.settled();
  expect(bad.model.status().pairSkipped).toBeUndefined();
  expect(bad.model.summary().renamed).toBe(1);
});

test('clear during pairing shows nothing from the old session', async () => {
  const { model, host, blobs, features, onChange } = renameSetup();
  const gate = deferredRead(host, blobs);
  model.apply(renameState(1));
  await vi.waitFor(() => expect(gate.release).toBeDefined());
  model.clear();
  onChange.mockClear();
  // `settled` still waits for the read that was in flight.
  let settled = false;
  void model.settled().then(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(settled).toBe(false);
  gate.release?.();
  await model.settled();
  expect(settled).toBe(true);
  expect(model.items()).toEqual([]);
  expect(onChange).not.toHaveBeenCalled();
  expect(features.get(blobKey(oid(1), 'a.txt'))).toBeUndefined();
});

// ---- M11: staged and changes groups -------------------------------------------------------------

test('an entry yields a staged item, a changes item or both', async () => {
  const { model } = setup();
  model.apply(
    state(1, [
      entry('mm.txt', { head: oid(1), headMode: F, index: oid(2), indexMode: F, staged: 'modified', unstaged: 'modified' }),
      entry('a-dot.txt', { index: oid(3), indexMode: F, staged: 'added' }),
      entry('dot-a.txt', { unstaged: 'added' }),
      entry('d-dot.txt', { head: oid(4), headMode: F, staged: 'deleted' }),
      entry('dot-d.txt', { ...same(oid(5)), unstaged: 'deleted' }),
    ]),
  );
  await model.settled();
  expect(model.items().map((i) => [i.group, i.plainRel, i.change])).toEqual([
    ['staged', 'a-dot.txt', 'added'],
    ['staged', 'd-dot.txt', 'deleted'],
    ['staged', 'mm.txt', 'modified'],
    ['changes', 'dot-a.txt', 'added'],
    ['changes', 'dot-d.txt', 'deleted'],
    ['changes', 'mm.txt', 'modified'],
  ]);
  const sides = { head: oid(1), headMode: F, index: oid(2), indexMode: F };
  expect(model.itemFor('mm.txt', ['staged'])).toEqual({ group: 'staged', plainRel: 'mm.txt', repoRel: enc('mm.txt'), change: 'modified', ...sides });
  expect(model.itemFor('mm.txt', ['changes'])).toEqual({ group: 'changes', plainRel: 'mm.txt', repoRel: enc('mm.txt'), change: 'modified', ...sides });
  expect(model.itemFor('a-dot.txt', ['changes'])).toBeUndefined();
  expect(model.itemFor('a-dot.txt')).toEqual({ group: 'staged', plainRel: 'a-dot.txt', repoRel: enc('a-dot.txt'), change: 'added', index: oid(3), indexMode: F });
  expect(model.itemFor('dot-a.txt')).toEqual({ group: 'changes', plainRel: 'dot-a.txt', repoRel: enc('dot-a.txt'), change: 'added' });
  expect(model.itemFor('d-dot.txt')).toEqual({ group: 'staged', plainRel: 'd-dot.txt', repoRel: enc('d-dot.txt'), change: 'deleted', head: oid(4), headMode: F });
});

test('nothing staged shows the same list as before', async () => {
  const { model } = setup();
  model.apply(
    state(1, [
      changed('m.txt', 'modified', oid(1)),
      changed('d.txt', 'deleted', oid(2)),
      changed('n.txt', 'added'),
      untracked('u.txt'),
      conflict('c.txt', 'UU', 3),
    ]),
  );
  await model.settled();
  // The same groups, items and order as M4; the base of each comparison is the index, which is HEAD here.
  expect(model.items().map((i) => [i.group, i.plainRel, i.change, i.index])).toEqual([
    ['conflicts', 'c.txt', undefined, undefined],
    ['changes', 'd.txt', 'deleted', oid(2)],
    ['changes', 'm.txt', 'modified', oid(1)],
    ['changes', 'n.txt', 'added', undefined],
    ['untracked', 'u.txt', undefined, undefined],
  ]);
  expect(model.summary()).toMatchObject({ conflicts: 1, staged: 0, changes: 3, untracked: 1 });
});

test('names serves the index blob at its own path and not at another', async () => {
  const { model, blobs, engine } = setup();
  blobs.set(oid(2), cipher('index text'));
  model.apply(
    state(1, [
      entry('a.txt', { head: oid(1), headMode: F, index: oid(2), indexMode: F, staged: 'modified' }),
      changed('b.txt', 'modified', oid(3)),
    ]),
  );
  expect(model.names(oid(1), 'a.txt')).toBe(true);
  expect(model.names(oid(2), 'a.txt')).toBe(true);
  expect(model.names(oid(2), 'b.txt')).toBe(false);
  expect(await model.object(oid(2), 'a.txt')).toEqual({ kind: 'text', text: 'index text' });
  expect(engine.readGitObject).toHaveBeenLastCalledWith(cipher('index text'), 'a.txt');
  expect(await model.object(oid(2), 'b.txt')).toEqual({ kind: 'gone' });
});

test('a changes-group pair keeps its old path index blob named', async () => {
  const { model, blobs, files } = setup();
  // a.txt: a staged edit (HEAD oid(1) -> index oid(2)), then deleted in the work tree; b.txt holds the index text.
  blobs.set(oid(2), cipher(textLines('a', 20)));
  files.set('b.txt', Buffer.from(textLines('a', 20)));
  model.apply(
    state(1, [
      entry('a.txt', { head: oid(1), headMode: F, index: oid(2), indexMode: F, staged: 'modified', unstaged: 'deleted' }),
      untracked('b.txt'),
    ]),
  );
  await model.settled();
  expect(model.items().map((i) => [i.group, i.plainRel, i.change])).toEqual([
    ['staged', 'a.txt', 'modified'],
    ['changes', 'b.txt', 'renamed'],
  ]);
  expect(model.itemFor('b.txt', ['changes'])?.renamedFrom).toEqual({ plainRel: 'a.txt', repoRel: enc('a.txt'), base: oid(2), percent: 100 });
  expect(model.names(oid(2), 'a.txt')).toBe(true);
  expect(await model.object(oid(2), 'a.txt')).toEqual({ kind: 'text', text: textLines('a', 20) });
  expect(model.names(oid(2), 'b.txt')).toBe(false);
});

test('a mode-only staged change shows as modified with both modes', () => {
  const { model } = setup();
  model.apply(state(1, [entry('run.sh', { head: oid(1), headMode: F, index: oid(1), indexMode: X, staged: 'modified' })]));
  expect(model.itemFor('run.sh')).toEqual({
    group: 'staged',
    plainRel: 'run.sh',
    repoRel: enc('run.sh'),
    change: 'modified',
    head: oid(1),
    headMode: F,
    index: oid(1),
    indexMode: X,
  });
});

test('prune keeps head and index texts of both items of a path', async () => {
  const { model, host, blobs } = setup();
  blobs.set(oid(1), cipher('head'));
  blobs.set(oid(2), cipher('index'));
  const mm = entry('a.txt', { head: oid(1), headMode: F, index: oid(2), indexMode: F, staged: 'modified', unstaged: 'modified' });
  model.apply(state(1, [mm]));
  await model.object(oid(1), 'a.txt');
  await model.object(oid(2), 'a.txt');
  const reads = host.readObjects.mock.calls.length;
  model.apply(state(2, [mm, untracked('u.txt')]));
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'text', text: 'head' });
  expect(await model.object(oid(2), 'a.txt')).toEqual({ kind: 'text', text: 'index' });
  expect(host.readObjects.mock.calls.length).toBe(reads);
  // Unstaged again (index back to HEAD): the index text is no longer named and is dropped.
  model.apply(state(3, [changed('a.txt', 'modified', oid(1))]));
  model.apply(state(4, [mm]));
  expect(await model.object(oid(2), 'a.txt')).toEqual({ kind: 'text', text: 'index' });
  expect(host.readObjects.mock.calls.length).toBe(reads + 1);
});

test('itemFor with groups picks the first listed group that has the path', () => {
  const { model } = setup();
  model.apply(
    state(1, [
      entry('mm.txt', { head: oid(1), headMode: F, index: oid(2), indexMode: F, staged: 'modified', unstaged: 'modified' }),
      entry('s.txt', { head: oid(3), headMode: F, index: oid(4), indexMode: F, staged: 'modified' }),
      untracked('u.txt'),
      conflict('c.txt', 'UU', 5),
    ]),
  );
  expect(model.itemFor('mm.txt', ['staged', 'changes'])?.group).toBe('staged');
  expect(model.itemFor('mm.txt', ['changes', 'staged'])?.group).toBe('changes');
  expect(model.itemFor('s.txt', ['changes', 'untracked'])).toBeUndefined();
  expect(model.itemFor('s.txt', ['changes', 'staged'])?.group).toBe('staged');
  // Without groups: the open order, changes before staged (plan, "기본 묶음").
  expect(model.itemFor('mm.txt')?.group).toBe('changes');
  expect(model.itemFor('s.txt')?.group).toBe('staged');
  expect(model.itemFor('u.txt')?.group).toBe('untracked');
  expect(model.itemFor('c.txt')?.group).toBe('conflicts');
  expect(model.itemFor('c.txt', ['staged', 'changes'])).toBeUndefined();
});

test('summary counts staged items', async () => {
  const { model } = setup();
  model.apply(
    state(1, [
      entry('mm.txt', { head: oid(1), headMode: F, index: oid(2), indexMode: F, staged: 'modified', unstaged: 'modified' }),
      entry('a.txt', { index: oid(3), indexMode: F, staged: 'added' }),
      changed('m.txt', 'modified', oid(4)),
      untracked('u.txt'),
    ]),
  );
  expect(model.summary()).toMatchObject({ staged: 2, changes: 2, untracked: 1, conflicts: 0, renamed: 0 });
});

// ---- M11: staged rename pairs (design 5.6) -------------------------------------------------------

const stagedDel = (plainRel: string, id: string) => entry(plainRel, { head: id, headMode: F, staged: 'deleted' });
const stagedNew = (plainRel: string, id: string) => entry(plainRel, { index: id, indexMode: F, staged: 'added' });

test('a staged rename shows as one staged item and its open plan compares HEAD old path with the index new path', async () => {
  const { model, blobs, files } = setup();
  blobs.set(oid(1), cipher(textLines('a', 20)));
  blobs.set(oid(2), cipher(edited(17)));
  // The workspace file differs from the index: the staged pair is made from the index blob.
  files.set('b.txt', Buffer.from(textLines('w', 20)));
  model.apply(state(1, [stagedDel('a.txt', oid(1)), stagedNew('b.txt', oid(2))]));
  await model.settled();
  expect(model.items()).toEqual([
    {
      group: 'staged',
      plainRel: 'b.txt',
      repoRel: enc('b.txt'),
      change: 'renamed',
      index: oid(2),
      indexMode: F,
      renamedFrom: { plainRel: 'a.txt', repoRel: enc('a.txt'), base: oid(1), percent: 85 },
    },
  ]);
  expect(model.summary()).toMatchObject({ staged: 1, changes: 0, renamed: 1 });
  expect(openPlan(model.itemFor('b.txt')!)).toEqual({
    kind: 'diff',
    left: oid(1),
    leftPath: 'a.txt',
    right: { oid: oid(2), path: 'b.txt' },
    title: 'b.txt (HEAD a.txt ↔ 인덱스)',
  });
});

// Grok review of PR #259: the key wait of a staged pair (the HEAD blob of the deletion) pairs again too.
test('a staged similarity pair waits for the HEAD blob key and pairs once it arrives', async () => {
  const { model, engine, blobs, files } = setup();
  blobs.set(oid(1), cipher(`${textLines('a', 20)}locked\n`));
  blobs.set(oid(2), cipher(textLines('a', 20)));
  files.set('b.txt', Buffer.from(textLines('w', 20)));
  let keyHere = false;
  const real = engine.readGitObject.getMockImplementation()!;
  engine.readGitObject.mockImplementation((data: Buffer, rel: string) =>
    !keyHere && data.toString().endsWith('locked\n') ? { kind: 'missing-key', version: 2 } : real(data, rel),
  );
  model.apply(state(1, [stagedDel('a.txt', oid(1)), stagedNew('b.txt', oid(2))]));
  await model.settled();
  // Not identical, so no early pair while the key is away; no notice for a wait.
  expect(model.items().map((i) => [i.group, i.plainRel, i.change])).toEqual([
    ['staged', 'a.txt', 'deleted'],
    ['staged', 'b.txt', 'added'],
  ]);
  expect(model.status().pairSkipped).toBeUndefined();
  keyHere = true;
  model.keysChanged([]);
  await model.settled();
  expect(model.items().map((i) => [i.group, i.plainRel, i.change, i.renamedFrom?.plainRel])).toEqual([['staged', 'b.txt', 'renamed', 'a.txt']]);
  expect(model.summary()).toMatchObject({ staged: 1, changes: 0, renamed: 1 });
});

test('pairs are made only within a group', async () => {
  const { model, blobs, files } = setup();
  blobs.set(oid(1), cipher(textLines('a', 20)));
  files.set('b.txt', Buffer.from(textLines('a', 20)));
  // Only the deletion is staged; the new file is untracked: two rows in two groups.
  model.apply(state(1, [stagedDel('a.txt', oid(1)), untracked('b.txt')]));
  await model.settled();
  expect(model.items().map((i) => [i.group, i.plainRel, i.change])).toEqual([
    ['staged', 'a.txt', 'deleted'],
    ['untracked', 'b.txt', undefined],
  ]);
  expect(model.summary().renamed).toBe(0);
});

test('staged and changes pairs share the read line and keep separate caps', async () => {
  const { model, host, blobs, files } = setup({ pairLimits: { deleted: 1, added: 1 } });
  blobs.set(oid(1), cipher(textLines('s', 20)));
  blobs.set(oid(2), cipher(textLines('t', 20)));
  blobs.set(oid(3), cipher(textLines('s', 20)));
  blobs.set(oid(4), cipher(textLines('c', 20)));
  files.set('c2.txt', Buffer.from(textLines('c', 20)));
  model.apply(
    state(1, [
      entry('c.txt', { ...same(oid(4)), unstaged: 'deleted' }),
      stagedDel('s.txt', oid(1)),
      stagedDel('t.txt', oid(2)),
      stagedNew('s2.txt', oid(3)),
      untracked('c2.txt'),
    ]),
  );
  await model.settled();
  // One call at a time: staged deletions (capped at one), staged new files, then the changes deletion.
  expect(host.readObjects.mock.calls.map(([ids]) => ids)).toEqual([[oid(1)], [oid(3)], [oid(4)]]);
  expect(brief(model.items())).toEqual(['s.txt>s2.txt:100', 't.txt:deleted', 'c.txt>c2.txt:100']);
  // The staged group hit its cap; the changes group did not.
  expect(model.status().stagedPairSkipped).toBe('cap');
  expect(model.status().pairSkipped).toBeUndefined();
});

test("a staged pair's names gate serves HEAD at the old path and the index at the new path only", async () => {
  const { model, blobs, files, engine } = setup();
  blobs.set(oid(1), cipher(textLines('a', 20)));
  blobs.set(oid(2), cipher(textLines('a', 20)));
  files.set('b.txt', Buffer.from(textLines('w', 20)));
  model.apply(state(1, [stagedDel('a.txt', oid(1)), stagedNew('b.txt', oid(2))]));
  await model.settled();
  expect(model.itemFor('b.txt')?.change).toBe('renamed');
  expect(model.names(oid(1), 'a.txt')).toBe(true);
  expect(model.names(oid(2), 'b.txt')).toBe(true);
  expect(model.names(oid(1), 'b.txt')).toBe(false);
  expect(model.names(oid(2), 'a.txt')).toBe(false);
  expect(await model.object(oid(1), 'a.txt')).toEqual({ kind: 'text', text: textLines('a', 20) });
  expect(await model.object(oid(2), 'b.txt')).toEqual({ kind: 'text', text: textLines('a', 20) });
  const calls = engine.readGitObject.mock.calls.length;
  expect(await model.object(oid(1), 'b.txt')).toEqual({ kind: 'gone' });
  expect(await model.object(oid(2), 'a.txt')).toEqual({ kind: 'gone' });
  expect(engine.readGitObject.mock.calls.length).toBe(calls);
});

test('a staged entry whose name does not decrypt leaves the staged pairing incomplete', async () => {
  const { model, blobs } = setup();
  blobs.set(oid(1), cipher(textLines('a', 20)));
  blobs.set(oid(2), cipher(edited(17)));
  model.apply(
    state(1, [
      stagedDel('a.txt', oid(1)),
      stagedNew('b.txt', oid(2)),
      { kind: 'changed', path: 'not-encrypted', index: oid(5), indexMode: F, staged: 'added' } as GitEntry,
    ]),
  );
  await model.settled();
  // Only one-to-one identical content pairs, and the reason is the staged group's.
  expect(brief(model.items())).toEqual(['a.txt:deleted', 'b.txt:added']);
  expect(model.status().stagedPairSkipped).toBe('unreadable');
  expect(model.status().pairSkipped).toBeUndefined();
});

test('staged entries whose names do not decrypt or repeat a path are counted apart', () => {
  const { model } = setup();
  model.apply(
    state(1, [
      { kind: 'changed', path: 'not-a-name', index: oid(1), indexMode: F, staged: 'added' } as GitEntry,
      { kind: 'changed', path: 'not-a-name-either', ...same(oid(2)), unstaged: 'modified' } as GitEntry,
      entry('s.txt', { index: oid(3), indexMode: F, staged: 'added' }),
      // The same plaintext path twice (a hostile state): conflicts are listed first, so the staged one is counted.
      conflict('t.txt', 'AA', 10),
      { kind: 'changed', path: enc('t.txt'), index: oid(4), indexMode: F, staged: 'added' } as GitEntry,
    ]),
  );
  expect(model.status().unreadable).toBe(3);
  expect(model.commitView().stagedHidden).toBe(2);
  model.apply(state(2, [entry('s.txt', { index: oid(3), indexMode: F, staged: 'added' })]));
  expect(model.commitView().stagedHidden).toBe(0);
});
