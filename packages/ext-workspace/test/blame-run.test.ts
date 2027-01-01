import { expect, expectTypeOf, test, vi } from 'vitest';
import type { ChangeStatus, CommitInfo, HistoryBoundaryReason } from '@sbuild/ext-protocol';
import { type BlameBoundaryReason, LINE_DIFF_MAX_MS, MAX_MERGE_BYTES } from '@sbuild/sync';
import { BLAME_MAX_BYTES, BLAME_MAX_VERSIONS, type BlameResult, BlameRunner, type BlameTarget } from '../src/blame-run.js';
import type { HistoryChanges, HistoryError, HistoryFile, VersionRead } from '../src/history-model.js';

// ---- a fake history ---------------------------------------------------------------------------

const PATH = 'src/a.txt';
/** HEAD does not change the path: the walk starts at the path's newest change below it. */
const HEAD = 'd'.repeat(40);
const commitId = (i: number) => (0xc0000 + i).toString(16).padStart(40, '0');
const blobId = (i: number) => (0xb0000 + i).toString(16).padStart(40, '0');
const label = (commit: string) => `C${parseInt(commit, 16) - 0xc0000}`;
const person = { name: 'A', email: 'a@x', time: 1, tz: '+0000' };

/**
 * One commit of the path's first-parent history, oldest first. A text spec makes a regular-file version: `A` when
 * nothing regular was there before (or `kind`), else `M` from the version before (or from `old`).
 */
type Spec =
  | { text: string | Buffer; kind?: 'A' | 'T'; version?: number; read?: VersionRead; old?: { id: string; text: string } }
  | { kind: 'D' | 'skipped' | 'empty' | 'to-link' }
  | { kind: 'shallow'; text: string };

interface Rev {
  commit: string;
  file?: HistoryFile;
  skipped: number;
  shallow: boolean;
}
interface Blob {
  plaintext: Buffer;
  version: number;
  read?: VersionRead;
}

function build(specs: readonly Spec[]): { revs: Rev[]; blobs: Map<string, Blob> } {
  const revs: Rev[] = [];
  const blobs = new Map<string, Blob>();
  let prev: string | undefined;
  specs.forEach((spec, k) => {
    const commit = commitId(k + 1);
    if (spec.kind === 'shallow') {
      blobs.set(blobId(k + 1), { plaintext: Buffer.from(spec.text), version: 1 });
      revs.unshift({ commit, skipped: 0, shallow: true });
      prev = blobId(k + 1);
    } else if ('text' in spec) {
      const id = blobId(k + 1);
      blobs.set(id, { plaintext: Buffer.from(spec.text), version: spec.version ?? 1, read: spec.read });
      let oldId = prev;
      if (spec.old !== undefined) {
        blobs.set(spec.old.id, { plaintext: Buffer.from(spec.old.text), version: 1 });
        oldId = spec.old.id;
      }
      const status: ChangeStatus = spec.kind ?? (oldId === undefined ? 'A' : 'M');
      const file: HistoryFile = status === 'M' ? { plainRel: PATH, status, oldId, newId: id } : { plainRel: PATH, status, newId: id };
      revs.unshift({ commit, file, skipped: 0, shallow: false });
      prev = id;
    } else if (spec.kind === 'D') {
      revs.unshift({ commit, file: { plainRel: PATH, status: 'D', oldId: prev }, skipped: 0, shallow: false });
      prev = undefined;
    } else if (spec.kind === 'to-link') {
      // A regular file became a symlink or a submodule: T, the old (regular) side only.
      revs.unshift({ commit, file: { plainRel: PATH, status: 'T', oldId: prev }, skipped: 0, shallow: false });
      prev = undefined;
    } else if (spec.kind === 'skipped') {
      revs.unshift({ commit, skipped: 1, shallow: false });
      prev = undefined;
    } else {
      revs.unshift({ commit, skipped: 0, shallow: false });
    }
  });
  return { revs, blobs };
}

const info = (id: string, parent?: string): CommitInfo => ({
  id,
  parents: parent === undefined ? [] : [parent],
  author: person,
  committer: person,
  subject: 's',
  body: '',
  messageTruncated: false,
});

class FakeModel {
  keys = new Set([1]);
  readonly destroyed = new Set<number>();
  /** Runs once, after the next `versions` call has read its answer. */
  onVersions: (() => void) | undefined;
  /** Runs before the answer of the next `log` call. */
  onLog: ((skip: number) => HistoryError | undefined) | undefined;
  #generation = 0;
  #keysGeneration = 0;
  #waiters: Array<() => void> = [];

  constructor(
    readonly revs: Rev[],
    readonly blobs: Map<string, Blob>,
  ) {}

  log = vi.fn(async (p: { start: string; plainRel?: string; skip: number; firstParent?: boolean }): Promise<{ commits: CommitInfo[]; more: boolean } | HistoryError> => {
    const generation = this.#generation;
    await Promise.resolve();
    const failure = this.onLog?.(p.skip);
    if (failure !== undefined) return failure;
    if (generation !== this.#generation) return { error: 'no-session' };
    const at = Math.max(0, this.revs.findIndex((rev) => rev.commit === p.start)) + p.skip;
    const page = this.revs.slice(at, at + 50);
    return { commits: page.map((rev, k) => info(rev.commit, this.revs[at + k + 1]?.commit)), more: at + 50 < this.revs.length };
  });

  changes = vi.fn(async (commits: readonly string[], _plainRel?: string): Promise<HistoryChanges[] | HistoryError> => {
    const generation = this.#generation;
    await Promise.resolve();
    if (generation !== this.#generation) return { error: 'no-session' };
    return commits.map((commit) => {
      const rev = this.revs.find((r) => r.commit === commit) as Rev;
      const base = { commit, shallow: rev.shallow, files: rev.file === undefined ? [] : [rev.file], unreadable: 0, unseen: 0, skipped: rev.skipped, truncated: false };
      return rev.shallow ? base : { ...base, parent: 'e'.repeat(40) };
    });
  });

  /** Plaintext bytes `versions` decrypted (answered as text). */
  decrypted = 0;

  versions = vi.fn(async (oids: readonly string[], _plainRel: string, maxBytes = Number.POSITIVE_INFINITY): Promise<Map<string, VersionRead>> => {
    const generation = this.#generation;
    await Promise.resolve();
    const out = new Map<string, VersionRead>();
    for (const id of oids) {
      const blob = this.blobs.get(id);
      if (generation !== this.#generation) out.set(id, { kind: 'failed' });
      else if (blob === undefined) out.set(id, { kind: 'gone' });
      else if (blob.read !== undefined) out.set(id, blob.read);
      // Like the model: known from the ciphertext's size, not decrypted.
      else if (blob.plaintext.length > maxBytes) out.set(id, { kind: 'not-compared', reason: 'too-large' });
      else if (this.destroyed.has(blob.version)) out.set(id, { kind: 'unreadable', reason: 'destroyed' });
      else if (!this.keys.has(blob.version)) out.set(id, { kind: 'waiting-keys', version: blob.version });
      else {
        this.decrypted += blob.plaintext.length;
        out.set(id, { kind: 'text', plaintext: blob.plaintext });
      }
    }
    const hook = this.onVersions;
    this.onVersions = undefined;
    hook?.();
    return out;
  });

  keysGeneration(): number {
    return this.#keysGeneration;
  }
  whenKeysChange(since: number): Promise<void> {
    if (this.#keysGeneration > since) return Promise.resolve();
    return new Promise((wake) => this.#waiters.push(wake));
  }
  generation(): number {
    return this.#generation;
  }
  keysChanged(): void {
    this.#keysGeneration++;
    for (const wake of this.#waiters.splice(0)) wake();
  }
  clear(): void {
    this.#generation++;
    this.#keysGeneration++;
    for (const wake of this.#waiters.splice(0)) wake();
  }
  /** Every blob id `versions` was asked for. */
  read(): Set<string> {
    return new Set(this.versions.mock.calls.flatMap(([ids]) => ids));
  }
}

function setup(specs: readonly Spec[], now?: () => number) {
  const { revs, blobs } = build(specs);
  const model = new FakeModel(revs, blobs);
  const yieldNow = vi.fn(async () => {});
  const runner = new BlameRunner(model, { yieldNow, ...(now === undefined ? {} : { now }) });
  return { model, runner, yieldNow };
}

const WORKSPACE: BlameTarget = { plainRel: PATH, commit: HEAD };

function ok(result: BlameResult | HistoryError): BlameResult {
  if ('error' in result) throw new Error(`walk failed: ${result.error}`);
  return result;
}

/** Owners as `C<n>` for a commit, `#<reason>` for a boundary. */
function who(result: BlameResult | HistoryError): string[] {
  return ok(result).owners.map((owner) => (owner.kind === 'commit' ? label(owner.commit) : owner.kind === 'boundary' ? `#${owner.reason}` : '?'));
}

/** n lines, the newest on top: `line n` … `line 1`. */
const stack = (n: number) => Array.from({ length: n }, (_, j) => `line ${n - j}\n`).join('');
const labels = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, j) => `C${from - j}`);

// ---- tests ------------------------------------------------------------------------------------

test('the walk pages through first-parent changes of the path', async () => {
  const { model, runner } = setup(Array.from({ length: 120 }, (_, k) => ({ text: stack(k + 1) })));
  const result = ok(await runner.run(WORKSPACE));
  expect(model.log.mock.calls.map(([p]) => p)).toEqual([0, 50, 100].map((skip) => ({ start: HEAD, plainRel: PATH, firstParent: true, skip })));
  expect(model.changes.mock.calls.map(([commits, path]) => [commits.length, path])).toEqual([
    [50, PATH],
    [50, PATH],
    [20, PATH],
  ]);
  expect(who(result)).toEqual(labels(120, 1));
  expect(result.lines).toHaveLength(120);
  expect(result.walkOrder.map(label)).toEqual(labels(120, 1));
  expect([...result.commits.keys()].sort()).toEqual([...result.walkOrder].sort());
  expect(result).toMatchObject({ noFile: false, canContinue: false });
  expect(result.whole).toBeUndefined();
});

test('a document version is walked from its own commit', async () => {
  const { model, runner } = setup([{ text: 'a\n' }, { text: 'a\nb\n' }, { text: 'a\nb\nc\n' }]);
  const result = await runner.run({ plainRel: PATH, commit: commitId(2), blob: blobId(2) });
  expect(who(result)).toEqual(['C1', 'C2']);
  expect(model.log).toHaveBeenCalledWith({ start: commitId(2), plainRel: PATH, firstParent: true, skip: 0 });
  expect(model.read().has(blobId(3))).toBe(false);
});

test('keys are gathered before waiting', async () => {
  const specs: Spec[] = [
    { text: 'a\n', version: 4 },
    { text: 'a\nb\n', version: 3 },
    { text: 'a\nb\nc\n', version: 2 },
    { text: 'a\nb\nc\nd\n', version: 1 },
  ];
  const { model, runner } = setup(specs);
  const onWaiting = vi.fn();
  const pending = runner.run(WORKSPACE, onWaiting);
  await vi.waitFor(() => expect(onWaiting).toHaveBeenCalledTimes(1));
  // Every version below the target was read before the wait, so the engine lists the three missing key versions at once.
  expect(model.versions.mock.calls.map(([ids]) => ids)).toEqual([[blobId(4)], [blobId(3), blobId(2), blobId(1)]]);
  for (const version of [2, 3, 4]) model.keys.add(version);
  model.keysChanged();
  expect(who(await pending)).toEqual(['C1', 'C2', 'C3', 'C4']);
  expect(onWaiting).toHaveBeenCalledTimes(1);
  expect(model.versions).toHaveBeenCalledTimes(3);

  // The keys arrive after the read and before the wait: the generation was taken before the read, so nothing hangs.
  const late = setup(specs);
  late.model.onVersions = () => {
    for (const version of [2, 3, 4]) late.model.keys.add(version);
    late.model.keysChanged();
  };
  expect(who(await late.runner.run(WORKSPACE))).toEqual(['C1', 'C2', 'C3', 'C4']);
});

test('the versions below a target that is not compared are not read', async () => {
  const below: Spec[] = [{ text: 'a\n' }, { text: 'a\nb\n' }];
  const targets: Array<[Spec, BlameBoundaryReason]> = [
    [{ text: 'a\u0000\n' }, 'not-text'],
    [{ text: Buffer.alloc(MAX_MERGE_BYTES + 1, 0x61) }, 'too-large'],
    [{ text: 'x', read: { kind: 'unreadable', reason: 'missing' } }, 'missing'],
  ];
  for (const [target, whole] of targets) {
    const { model, runner } = setup([...below, target]);
    expect(ok(await runner.run(WORKSPACE)).whole).toBe(whole);
    expect(model.versions.mock.calls.map(([ids]) => ids)).toEqual([[blobId(3)]]);
  }
});

/** Few different lines in no order: comparing two of these grows with the square of the lines. */
function few(seed: number, lines: number): string {
  let s = seed;
  return Array.from({ length: lines }, () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return `value ${Math.floor((s / 2 ** 32) * 10)}\n`;
  }).join('');
}

test('a comparison past its time stops the walk as too-large, and a later run tries again', async () => {
  // The clock passes the limit at the first look inside a comparison while `slow` is on.
  let slow = true;
  let at = 0;
  const now = () => (slow ? (at += LINE_DIFF_MAX_MS + 1) : at);
  const specs: Spec[] = [{ text: few(1, 5_000) }, { text: few(2, 5_000) }, { text: `new\n${few(2, 5_000)}` }];
  const { runner } = setup(specs, now);
  const result = ok(await runner.run(WORKSPACE));
  // C3's comparison is short; C2's is not, and the lines it would have settled are nobody's.
  expect(who(result).slice(0, 2)).toEqual(['C3', '#too-large']);
  expect(new Set(who(result))).toEqual(new Set(['C3', '#too-large']));
  expect(result.walkOrder.map(label)).toEqual(['C3']);
  expect(result.canContinue).toBe(false);
  // Not the host's doing: a blame that follows HEAD shows it and does not walk again at every state.
  expect(result.hostFailed).toBe(false);
  slow = false;
  expect(new Set(who(await runner.run(WORKSPACE)))).toEqual(new Set(['C1', 'C2', 'C3']));
});

test('recreated files stop at the recreating commit', async () => {
  const { model, runner } = setup([{ text: 'a\nb\n' }, { kind: 'D' }, { text: 'a\nb\nc\n', kind: 'A' }, { text: 'a\nb\nc\nd\n' }]);
  const result = ok(await runner.run(WORKSPACE));
  expect(who(result)).toEqual(['C3', 'C3', 'C3', 'C4']);
  expect(result.walkOrder.map(label)).toEqual(['C4', 'C3']);
  // Not past the deletion: the old version before it is never read.
  expect(model.read().has(blobId(1))).toBe(false);
});

test('a symlink or a submodule that became a file stops at that commit', async () => {
  // C1 made the path a symlink (or a submodule): no regular side, skipped. C2 made it a file again: T, new side only.
  const { model, runner } = setup([{ kind: 'skipped' }, { text: 'a\nb\n', kind: 'T' }, { text: 'a\nb\nc\n' }]);
  const result = ok(await runner.run(WORKSPACE));
  expect(who(result)).toEqual(['C2', 'C2', 'C3']);
  expect(result.walkOrder.map(label)).toEqual(['C3', 'C2']);
  expect(model.read()).toEqual(new Set([blobId(2), blobId(3)]));
});

test('a skipped non-regular change is a not-regular boundary, checked before continuity', async () => {
  // C2's change of the path has no regular side; its new side cannot match C3's old version either.
  const { runner } = setup([{ text: 'a\n' }, { kind: 'skipped' }, { text: 'a\nb\n', old: { id: blobId(99), text: 'a\n' } }]);
  expect(who(await runner.run(WORKSPACE))).toEqual(['#not-regular', 'C3']);
});

test('an unreadable target version is a whole boundary', async () => {
  const cases: Array<[VersionRead | Buffer, BlameBoundaryReason]> = [
    [{ kind: 'unreadable', reason: 'destroyed' }, 'destroyed'],
    [{ kind: 'unreadable', reason: 'no-key' }, 'no-key'],
    [{ kind: 'unreadable', reason: 'missing' }, 'missing'],
    [{ kind: 'unreadable', reason: 'path-or-damaged' }, 'path-or-damaged'],
    [{ kind: 'unreadable', reason: 'other-project' }, 'path-or-damaged'],
    [{ kind: 'unreadable', reason: 'not-encrypted' }, 'path-or-damaged'],
    [{ kind: 'unreadable', reason: 'unsupported' }, 'path-or-damaged'],
    [{ kind: 'not-compared', reason: 'binary' }, 'not-text'],
    [{ kind: 'not-compared', reason: 'too-large' }, 'too-large'],
    [{ kind: 'failed' }, 'failed'],
    [{ kind: 'gone' }, 'failed'],
    [Buffer.from('a\u0000b\n'), 'not-text'],
    [Buffer.alloc(2 * 1024 * 1024, 0x61), 'too-large'],
  ];
  for (const [head, reason] of cases) {
    const spec: Spec = Buffer.isBuffer(head) ? { text: head } : { text: 'a\nb\n', read: head };
    for (const target of [WORKSPACE, { plainRel: PATH, commit: commitId(2), blob: blobId(2) }]) {
      const { runner, yieldNow } = setup([{ text: 'a\n' }, spec]);
      const result = ok(await runner.run(target));
      expect(result, reason).toMatchObject({ whole: reason, noFile: false, owners: [], lines: [], walkOrder: [], canContinue: false });
      expect(yieldNow).not.toHaveBeenCalled();
    }
  }
});

test('the boundary reasons equal the protocol\'s', () => {
  expectTypeOf<BlameBoundaryReason>().toEqualTypeOf<HistoryBoundaryReason>();
});

test('boundaries carry their reason', async () => {
  // C3 is read; the walk stops at C2's old version (C1's), so `c` is C3's and the rest is the boundary.
  const top: Spec[] = [{ text: 'a\nb\n' }, { text: 'a\nb\nc\n' }];
  const cases: Array<[Spec, string[]]> = [
    [{ text: 'a\n', version: 5 }, ['#destroyed', '#destroyed', 'C3']],
    [{ text: 'a\n', read: { kind: 'unreadable', reason: 'no-key' } }, ['#no-key', '#no-key', 'C3']],
    [{ text: 'a\n', read: { kind: 'unreadable', reason: 'missing' } }, ['#missing', '#missing', 'C3']],
    [{ text: 'a\u0000\n' }, ['#not-text', '#not-text', 'C3']],
    [{ text: Buffer.alloc(2 * 1024 * 1024, 0x61) }, ['#too-large', '#too-large', 'C3']],
    [{ text: 'a\n', read: { kind: 'unreadable', reason: 'path-or-damaged' } }, ['#path-or-damaged', '#path-or-damaged', 'C3']],
    // C1 is a shallow boundary: C2's old version (C1's) reads, and C1's own change is unknown.
    [{ kind: 'shallow', text: 'a\n' }, ['#shallow', 'C2', 'C3']],
  ];
  for (const [bottom, expected] of cases) {
    const { model, runner } = setup([bottom, ...top]);
    model.destroyed.add(5);
    expect(who(await runner.run(WORKSPACE)), JSON.stringify(expected)).toEqual(expected);
  }
  // C2's old version is not the version C1 made: a gap, not C1's lines.
  const gap = setup([{ text: 'a\n' }, { text: 'a\nb\n', old: { id: blobId(99), text: 'a\n' } }, { text: 'a\nb\nc\n' }]);
  expect(who(await gap.runner.run(WORKSPACE))).toEqual(['#gap', 'C2', 'C3']);
  // A key that turns out destroyed while the walk waits for it.
  const late = setup([{ text: 'a\n', version: 6 }, ...top]);
  const pending = late.runner.run(WORKSPACE, () => {
    late.model.destroyed.add(6);
    late.model.keysChanged();
  });
  expect(who(await pending)).toEqual(['#destroyed', '#destroyed', 'C3']);
});

test('a re-encryption commit and a delete-only commit own no line', async () => {
  const { runner } = setup([{ text: 'a\nb\nc\n' }, { text: 'a\nb\nc\n' }, { text: 'a\nc\n' }, { text: 'a\nc\nd\n' }]);
  const result = ok(await runner.run(WORKSPACE));
  expect(who(result)).toEqual(['C1', 'C1', 'C4']);
  expect(result.walkOrder.map(label)).toEqual(['C4', 'C3', 'C2', 'C1']);
});

test('the walk limit stops at 200 versions and continue resumes', async () => {
  const { model, runner } = setup(Array.from({ length: 250 }, (_, k) => ({ text: stack(k + 1) })));
  const first = ok(await runner.run(WORKSPACE));
  // The target and 199 old versions: 199 commits proven, the rest is the limit.
  expect(first.canContinue).toBe(true);
  expect(first.walkOrder).toHaveLength(BLAME_MAX_VERSIONS - 1);
  expect(who(first)).toEqual([...labels(250, 52), ...Array<string>(51).fill('#walk-limit')]);
  // No version past the limit was read, so no key past it was asked for.
  expect(model.read().size).toBe(BLAME_MAX_VERSIONS);

  const more = ok(await runner.continue(first.key));
  expect(more.key).toBe(first.key);
  expect(who(more)).toEqual(labels(250, 1));
  expect(more.walkOrder.map(label)).toEqual(labels(250, 1));
  expect(more.canContinue).toBe(false);
  expect(runner.result(first.key)).toBe(more);
  // Nothing more to walk: the same result.
  expect(await runner.continue(first.key)).toBe(more);
});

test('the walk limit stops at 32 MiB of plaintext and continue resumes', async () => {
  // 40 versions of 1,000,000 bytes (1000 distinct lines); version k rewrites line k-2.
  const version = (k: number) =>
    Array.from({ length: 1000 }, (_, j) => `${j}:`.padEnd(998, j < k - 1 ? 'B' : 'A') + '\n').join('');
  const { model, runner } = setup(Array.from({ length: 40 }, (_, k) => ({ text: version(k + 1) })));
  const fits = Math.floor(BLAME_MAX_BYTES / 1_000_000);
  const first = ok(await runner.run(WORKSPACE));
  expect(first.canContinue).toBe(true);
  expect(first.walkOrder).toHaveLength(fits - 1);
  // The plaintext the walk decrypted, read ahead included, stays within 32 MiB.
  const readBytes = [...model.read()].reduce((sum, id) => sum + (model.blobs.get(id)?.plaintext.length ?? 0), 0);
  expect(readBytes).toBeLessThanOrEqual(BLAME_MAX_BYTES);
  expect(Math.max(...model.versions.mock.calls.map(([ids]) => ids.length))).toBeLessThanOrEqual(BLAME_MAX_BYTES / (1024 * 1024));
  const expected = Array.from({ length: 1000 }, (_, j) => (j < 39 ? `C${j + 2}` : 'C1'));
  // The walked commits own their lines; every line of an older commit is the limit.
  const oldestWalked = 40 - first.walkOrder.length + 1;
  expect(who(first)).toEqual(expected.map((owner, j) => (j < 39 && j + 2 >= oldestWalked ? owner : '#walk-limit')));
  const more = ok(await runner.continue(first.key));
  expect(who(more)).toEqual(expected);
  expect(more.canContinue).toBe(false);
});

test('a file that became a link or a submodule at HEAD is a whole not-regular boundary', async () => {
  const { model, runner } = setup([{ text: 'a\n' }, { kind: 'to-link' }]);
  expect(ok(await runner.run(WORKSPACE))).toMatchObject({ noFile: false, whole: 'not-regular', owners: [], walkOrder: [], canContinue: false });
  expect(model.versions).not.toHaveBeenCalled();
});

test('versions over 1 MiB read ahead are not decrypted', async () => {
  // Three old versions just over the per-version cap below a small HEAD version.
  const big = (k: number) => String(k).padEnd(MAX_MERGE_BYTES + 1, 'x');
  const { model, runner } = setup([{ text: big(1) }, { text: big(2) }, { text: big(3) }, { text: 'a\n' }]);
  const result = ok(await runner.run(WORKSPACE));
  expect(who(result)).toEqual(['#too-large']);
  expect(model.versions.mock.calls.every(([, , maxBytes]) => maxBytes === MAX_MERGE_BYTES)).toBe(true);
  // All four were asked for together; only HEAD's two bytes were decrypted.
  expect(model.read().size).toBe(4);
  expect(model.decrypted).toBe(2);
});

test('a workspace target whose path is not in HEAD is noFile', async () => {
  for (const specs of [[], [{ text: 'a\n' }, { kind: 'D' }]] as Spec[][]) {
    const { runner } = setup(specs);
    expect(ok(await runner.run(WORKSPACE))).toMatchObject({ noFile: true, owners: [], lines: [], walkOrder: [], canContinue: false });
  }
});

test('each version yields once', async () => {
  const { runner, yieldNow } = setup(Array.from({ length: 5 }, (_, k) => ({ text: stack(k + 1) })));
  const result = ok(await runner.run(WORKSPACE));
  expect(result.walkOrder).toHaveLength(5);
  expect(yieldNow).toHaveBeenCalledTimes(5);
});

test('a host failure at the start is the error, and later a failed boundary', async () => {
  const start = setup([{ text: 'a\n' }]);
  start.model.onLog = () => ({ error: 'busy' });
  expect(await start.runner.run(WORKSPACE)).toEqual({ error: 'busy' });

  const later = setup(Array.from({ length: 60 }, (_, k) => ({ text: stack(k + 1) })));
  later.model.onLog = (skip) => (skip === 50 ? { error: 'busy' } : undefined);
  const result = ok(await later.runner.run(WORKSPACE));
  expect(who(result)).toEqual([...labels(60, 11), ...Array<string>(10).fill('#failed')]);
  expect(result.canContinue).toBe(false);
  // A failed result is not kept as final: the next run walks again.
  later.model.onLog = undefined;
  const calls = later.model.log.mock.calls.length;
  const again = ok(await later.runner.run(WORKSPACE));
  expect(later.model.log.mock.calls.length).toBeGreaterThan(calls);
  expect(who(again)).toEqual(labels(60, 1));
});

test('a follow-up walk that the host fails leaves the kept result, whose links are still shown', async () => {
  const { model, runner } = setup(Array.from({ length: 60 }, (_, k) => ({ text: stack(k + 1) })));
  const busy = (skip: number) => (skip === 50 ? { error: 'busy' } as const : undefined);
  model.onLog = busy;
  const shown = ok(await runner.run(WORKSPACE));
  expect(shown.hostFailed).toBe(true);
  for (let i = 0; i < 10; i++) expect(ok(await runner.run(WORKSPACE, undefined, { follow: true })).hostFailed).toBe(true);
  expect(runner.result(shown.key)).toBe(shown);
  // Nor does one to another HEAD push out what other editors show.
  for (let i = 51; i < 60; i++) await runner.run({ plainRel: PATH, commit: commitId(i) }, undefined, { follow: true });
  expect(runner.result(shown.key)).toBe(shown);

  // Shown after all: a caller that is not following joined the walk.
  const follow = runner.run(WORKSPACE, undefined, { follow: true });
  const joined = ok(await runner.run(WORKSPACE));
  await follow;
  expect(runner.result(joined.key)).toBe(joined);

  // One that ends well takes the place.
  model.onLog = undefined;
  const again = ok(await runner.run(WORKSPACE, undefined, { follow: true }));
  expect(again.hostFailed).toBe(false);
  expect(runner.result(again.key)).toBe(again);
  expect(runner.result(joined.key)).toBeUndefined();
});

test('a result says when a failure of the host stopped it, and only then', async () => {
  const top: Spec[] = [{ text: 'a\nb\n' }, { text: 'a\nb\nc\n' }];
  const stoppedBy = async (specs: readonly Spec[], prepare: (model: FakeModel) => void = () => {}) => {
    const { model, runner } = setup(specs);
    prepare(model);
    const result = ok(await runner.run(WORKSPACE));
    return [result.whole ?? who(result)[0], result.hostFailed];
  };
  // A blob read, below the target and of the target itself.
  for (const read of [{ kind: 'failed' }, { kind: 'gone' }] as const) {
    expect(await stoppedBy([{ text: 'a\n', read }, ...top]), read.kind).toEqual(['#failed', true]);
    expect(await stoppedBy([...top, { text: 'x\n', read }]), read.kind).toEqual(['failed', true]);
  }
  // A later page.
  const long = Array.from({ length: 60 }, (_, k) => ({ text: k === 0 ? 'a\n' : `a\n${k}\n` }));
  expect(await stoppedBy(long, (model) => (model.onLog = (skip) => (skip === 50 ? { error: 'busy' } : undefined)))).toEqual(['#failed', true]);

  // Read, and the same at every walk: a cut or unreadable list, a history that ends too early, the other boundaries.
  const listed = (over: Partial<HistoryChanges>) => (model: FakeModel) => {
    const answer = model.changes.getMockImplementation() as FakeModel['changes'];
    model.changes.mockImplementation(async (commits, rel) => {
      const changes = (await answer(commits, rel)) as HistoryChanges[];
      return changes.map((change) => (change.commit === commitId(1) ? { ...change, files: [], ...over } : change));
    });
  };
  const readable: Spec[] = [{ text: 'a\n' }, ...top];
  expect(await stoppedBy(readable, listed({ truncated: true }))).toEqual(['#failed', false]);
  expect(await stoppedBy(readable, listed({ unreadable: 1 }))).toEqual(['#failed', false]);
  expect(await stoppedBy(readable, listed({}))).toEqual(['#failed', false]);
  expect(await stoppedBy([{ text: 'a\n', read: { kind: 'unreadable', reason: 'missing' } }, ...top])).toEqual(['#missing', false]);
  expect(await stoppedBy(readable)).toEqual(['C1', false]);
});

test('a walk stops when the model is cleared, also while waiting for keys', async () => {
  // Between pages.
  const paged = setup(Array.from({ length: 60 }, (_, k) => ({ text: stack(k + 1) })));
  paged.model.onLog = (skip) => {
    if (skip === 50) paged.model.clear();
    return undefined;
  };
  expect(await paged.runner.run(WORKSPACE)).toEqual({ error: 'no-session' });
  // Nothing was kept: the same target walks again.
  paged.model.onLog = undefined;
  const calls = paged.model.log.mock.calls.length;
  expect(who(await paged.runner.run(WORKSPACE))).toEqual(labels(60, 1));
  expect(paged.model.log.mock.calls.length).toBeGreaterThan(calls);

  // While waiting for keys: the model's clear, and the runner's own.
  for (const clearBy of ['model', 'runner'] as const) {
    const waiting = setup([{ text: 'a\n', version: 2 }, { text: 'a\nb\n' }]);
    const pending = waiting.runner.run(WORKSPACE, () => {
      if (clearBy === 'model') waiting.model.clear();
      else waiting.runner.clear();
    });
    expect(await pending, clearBy).toEqual({ error: 'no-session' });
  }
});

test('a new model generation drops kept results and does not join a walk of the old one', async () => {
  // A finished result is not answered once the model was cleared.
  const kept = setup([{ text: 'a\n' }, { text: 'a\nb\n' }]);
  const first = ok(await kept.runner.run(WORKSPACE));
  kept.model.clear();
  const calls = kept.model.log.mock.calls.length;
  const second = ok(await kept.runner.run(WORKSPACE));
  expect(kept.model.log.mock.calls.length).toBeGreaterThan(calls);
  expect(second.key).not.toBe(first.key);
  expect(kept.runner.result(first.key)).toBeUndefined();

  // A run asked after the clear, while the old walk still waits for keys, walks anew.
  const live = setup([{ text: 'a\n', version: 2 }, { text: 'a\nb\n' }]);
  let waiting!: () => void;
  const waited = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  const old = live.runner.run(WORKSPACE, () => waiting());
  await waited;
  live.model.clear();
  live.model.keys.add(2);
  const fresh = live.runner.run(WORKSPACE);
  expect(fresh).not.toBe(old);
  expect(await old).toEqual({ error: 'no-session' });
  expect(who(await fresh)).toEqual(['C1', 'C2']);
});

test('results of an older model generation go, and only those', async () => {
  const { model, runner } = setup(Array.from({ length: 3 }, (_, k) => ({ text: stack(k + 1) })));
  const doc = (k: number): BlameTarget => ({ plainRel: PATH, commit: commitId(k), blob: blobId(k) });
  const old = ok(await runner.run(doc(2)));
  model.clear();
  const fresh = ok(await runner.run(doc(3)));
  // Asking for the old result does not take the new one with it.
  expect(runner.result(old.key)).toBeUndefined();
  expect(runner.result(fresh.key)).toBe(fresh);
  expect(await runner.run(doc(3))).toBe(fresh);
});

test('a continue that finishes after a newer walk of its target does not replace it', async () => {
  // 250 versions; version 30 needs key 2, which the first 200 versions never read.
  const specs: Spec[] = Array.from({ length: 250 }, (_, k) => (k + 1 === 30 ? { text: stack(k + 1), version: 2 } : { text: stack(k + 1) }));
  const { model, runner } = setup(specs);
  const first = ok(await runner.run(WORKSPACE));
  expect(first.canContinue).toBe(true);
  let newer: BlameResult | undefined;
  let waited!: () => void;
  const atWait = new Promise<void>((resolve) => {
    waited = resolve;
  });
  const going = runner.continue(first.key, () => waited());
  await atWait;
  // While it waits: eight other targets push the first out, and the same target walks again under a new key.
  for (let k = 1; k <= 8; k++) ok(await runner.run({ plainRel: PATH, commit: commitId(k), blob: blobId(k) }));
  expect(runner.result(first.key)).toBeUndefined();
  newer = ok(await runner.run(WORKSPACE));
  expect(newer.key).not.toBe(first.key);
  model.keys.add(2);
  model.keysChanged();
  expect(who(await going)).toEqual(labels(250, 1));
  // The newer walk stays the target's result.
  expect(runner.result(newer.key)).toBe(newer);
  expect(await runner.run(WORKSPACE)).toBe(newer);
});

test('a caller that joins a walk is told when it waits for keys', async () => {
  const { model, runner } = setup([{ text: 'a\n', version: 2 }, { text: 'a\nb\n' }]);
  const late = vi.fn();
  const joined = vi.fn();
  // The first caller gives no callback; the second joins before the wait, the third during it.
  const first = runner.run(WORKSPACE);
  const second = runner.run(WORKSPACE, joined);
  expect(second).toBe(first);
  await vi.waitFor(() => expect(joined).toHaveBeenCalled());
  const third = runner.run(WORKSPACE, late);
  expect(third).toBe(first);
  expect(late).toHaveBeenCalledTimes(1);
  model.keys.add(2);
  model.keysChanged();
  expect(who(await first)).toEqual(['C1', 'C2']);
  // After the wait a new caller of the same target gets the kept result and no callback.
  const after = vi.fn();
  await runner.run(WORKSPACE, after);
  expect(after).not.toHaveBeenCalled();
});

test('results are kept for 8 targets', async () => {
  const { model, runner } = setup(Array.from({ length: 9 }, (_, k) => ({ text: stack(k + 1) })));
  const targets = Array.from({ length: 9 }, (_, k): BlameTarget => ({ plainRel: PATH, commit: commitId(k + 1), blob: blobId(k + 1) }));
  const keys: number[] = [];
  for (const target of targets) keys.push(ok(await runner.run(target)).key);
  expect(runner.result(keys[0])).toBeUndefined();
  for (const key of keys.slice(1)) expect(runner.result(key)).toBeDefined();
  // A kept target answers from the table; a dropped one walks again under a new key.
  const calls = model.log.mock.calls.length;
  expect(ok(await runner.run(targets[8])).key).toBe(keys[8]);
  expect(model.log.mock.calls.length).toBe(calls);
  expect(ok(await runner.run(targets[0])).key).not.toBe(keys[0]);
  expect(model.log.mock.calls.length).toBeGreaterThan(calls);
  // clear drops them all.
  runner.clear();
  for (const key of keys) expect(runner.result(key)).toBeUndefined();
  expect(await runner.continue(keys[8])).toEqual({ error: 'failed' });
});

test('concurrent runs of one target share one walk', async () => {
  const { model, runner } = setup([{ text: 'a\n' }, { text: 'a\nb\n' }]);
  const [one, two] = await Promise.all([runner.run(WORKSPACE), runner.run(WORKSPACE)]);
  expect(one).toBe(two);
  expect(model.log).toHaveBeenCalledTimes(1);
});
