import { expect, test } from 'vitest';
import {
  HISTORY_BOUNDARY_REASONS,
  HISTORY_PAGE,
  HISTORY_SUMMARY_HAS_CODES_ONLY,
  MAX_BODY_CHARS,
  MAX_CHANGE_COMMITS,
  MAX_GIT_ENTRIES,
  MAX_PARENTS,
  MAX_PERSON_CHARS,
  MAX_REFS,
  MAX_REF_CHARS,
  MAX_SKIP,
  MAX_SUBJECT_CHARS,
  UI_GIT_HISTORY,
  WS,
  type HistorySummary,
  parseChangesArgs,
  parseChangesResult,
  parseCompareArgs,
  parseCompareResult,
  parseLogArgs,
  parseLogResult,
  parseRefsResult,
} from '../src/index.js';

const sha1 = (c: string) => c.repeat(40);
const sha256 = (c: string) => c.repeat(64);
const A = sha1('a');
const B = sha1('b');
const C = sha1('c');
const D = sha1('d');

// Canonical encrypted names (lowercase base32 of 17 bytes, zero padding bits): see isEncryptedName.
const ENC1 = 'a'.repeat(28);
const ENC2 = `${'b'.repeat(27)}a`;
const ENC_PATH = `${ENC1}/${ENC2}`;

const person = (over: Record<string, unknown> = {}) => ({ name: 'Dev', email: 'dev@example.invalid', time: 1_700_000_000, tz: '+0900', ...over });
const commit = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  parents: [B],
  author: person(),
  committer: person(),
  subject: 'subject',
  body: '',
  messageTruncated: false,
  ...over,
});
const logArgs = (over: Record<string, unknown> = {}) => ({ start: A, skip: 0, count: HISTORY_PAGE, firstParent: false, ...over });
const change = (over: Record<string, unknown> = {}) => ({ commit: A, parent: B, shallow: false, entries: [], skipped: 0, truncated: false, ...over });
const changes = (list: unknown[]) => ({ ok: true, changes: list });
const entry = (over: Record<string, unknown> = {}) => ({ path: ENC_PATH, status: 'M', oldId: C, newId: D, ...over });
const ref = (name: string, kind: string, id = A) => ({ name, kind, commit: id });

test('constants carry the plan values', () => {
  expect(UI_GIT_HISTORY).toEqual({
    refs: 'sbuild.ui.git.refs',
    log: 'sbuild.ui.git.log',
    changes: 'sbuild.ui.git.changes',
    compare: 'sbuild.ui.git.compare',
  });
  expect([HISTORY_PAGE, MAX_CHANGE_COMMITS, MAX_REFS, MAX_SKIP]).toEqual([50, 50, 5000, 1_000_000]);
  expect([MAX_SUBJECT_CHARS, MAX_BODY_CHARS, MAX_PERSON_CHARS, MAX_REF_CHARS, MAX_PARENTS]).toEqual([1024, 16_384, 1024, 1024, 256]);
  expect([...HISTORY_BOUNDARY_REASONS]).toEqual([
    'destroyed', 'no-key', 'missing', 'not-text', 'too-large', 'path-or-damaged', 'walk-limit', 'shallow', 'not-regular', 'gap', 'failed',
  ]);
});

test('parseLogArgs accepts only encrypted paths and bounded numbers', () => {
  expect(parseLogArgs(logArgs())).toEqual(logArgs());
  expect(parseLogArgs(logArgs({ path: ENC_PATH, firstParent: true }))).toEqual(logArgs({ path: ENC_PATH, firstParent: true }));
  for (const path of ['src/a.ts', '-x', 'a/../b', `${ENC1}/../${ENC2}`, `/${ENC1}`, `${ENC1}/`, '', ENC1.toUpperCase(), null, 7]) {
    expect(parseLogArgs(logArgs({ path })), String(path)).toBeUndefined();
  }
  expect(parseLogArgs(logArgs({ skip: MAX_SKIP }))?.skip).toBe(MAX_SKIP);
  for (const skip of [-1, MAX_SKIP + 1, 1.5, '0', Number.NaN]) expect(parseLogArgs(logArgs({ skip })), String(skip)).toBeUndefined();
  expect(parseLogArgs(logArgs({ count: 1 }))?.count).toBe(1);
  for (const count of [0, HISTORY_PAGE + 1, 2.5, '1']) expect(parseLogArgs(logArgs({ count })), String(count)).toBeUndefined();
  for (const firstParent of [undefined, 'true', 1]) expect(parseLogArgs(logArgs({ firstParent }))).toBeUndefined();
});

test('commit arguments are full ids only', () => {
  const bad = ['main', 'HEAD', 'abc1234', `${A}..${B}`, `${A}^`, 'HEAD~1', ':x', '@{1}', sha1('A'), sha1('0'), `-${'a'.repeat(39)}`, `${A} `, `${A}\n`, 7];
  for (const id of bad) {
    expect(parseLogArgs(logArgs({ start: id })), String(id)).toBeUndefined();
    expect(parseChangesArgs({ commits: [A, id] }), String(id)).toBeUndefined();
    expect(parseCompareArgs({ a: id, b: A, mode: 'tips' }), String(id)).toBeUndefined();
    expect(parseCompareArgs({ a: A, b: id, mode: 'tips' }), String(id)).toBeUndefined();
  }
  expect(parseLogArgs(logArgs({ start: sha256('e') }))?.start).toBe(sha256('e'));
  // One argument's ids share one length.
  expect(parseChangesArgs({ commits: [A, sha256('e')] })).toBeUndefined();
  expect(parseCompareArgs({ a: A, b: sha256('e'), mode: 'since-base' })).toBeUndefined();
});

test('parseChangesArgs takes 1 to MAX_CHANGE_COMMITS commits and drops duplicates', () => {
  expect(parseChangesArgs({ commits: [A, B, A] })).toEqual({ commits: [A, B] });
  expect(parseChangesArgs({ commits: [A], path: ENC_PATH })).toEqual({ commits: [A], path: ENC_PATH });
  expect(parseChangesArgs({ commits: [A], path: 'src/a.ts' })).toBeUndefined();
  expect(parseChangesArgs({ commits: [] })).toBeUndefined();
  const ids = Array.from({ length: MAX_CHANGE_COMMITS + 1 }, (_, i) => (i + 1).toString(16).padStart(40, '0'));
  expect(parseChangesArgs({ commits: ids.slice(0, MAX_CHANGE_COMMITS) })?.commits).toHaveLength(MAX_CHANGE_COMMITS);
  expect(parseChangesArgs({ commits: ids })).toBeUndefined();
  expect(parseChangesArgs({ commits: A })).toBeUndefined();
});

test('parseCompareArgs takes tips or since-base', () => {
  expect(parseCompareArgs({ a: A, b: B, mode: 'tips' })).toEqual({ a: A, b: B, mode: 'tips' });
  expect(parseCompareArgs({ a: A, b: B, mode: 'since-base' })).toEqual({ a: A, b: B, mode: 'since-base' });
  for (const mode of ['base', '', undefined, 'TIPS']) expect(parseCompareArgs({ a: A, b: B, mode }), String(mode)).toBeUndefined();
});

test('validators copy own fields, drop unknown ones and never throw', () => {
  const withExtra = { ...logArgs(), extra: 'x' };
  const parsed = parseLogArgs(withExtra);
  expect(parsed).toEqual(logArgs());
  expect(parsed).not.toBe(withExtra);
  expect(parseLogArgs(Object.create(logArgs()))).toBeUndefined();
  const hostile = new Proxy({}, { get: () => { throw new Error('x'); }, has: () => { throw new Error('x'); }, getOwnPropertyDescriptor: () => { throw new Error('x'); } });
  for (const parse of [parseLogArgs, parseChangesArgs, parseCompareArgs, parseRefsResult, parseLogResult, parseChangesResult, parseCompareResult]) {
    expect(parse(hostile)).toBeUndefined();
    expect(parse(null)).toBeUndefined();
    expect(parse([])).toBeUndefined();
  }
  const log = parseLogResult({ ok: true, commits: [{ ...commit(A), extra: 1 }], more: false, extra: 2 });
  expect(log).toEqual({ ok: true, commits: [commit(A)], more: false });
});

test('results are checked against caps', () => {
  const refs = (n: number) => ({ ok: true, refs: Array.from({ length: n }, (_, i) => ref(`refs/heads/b${i}`, 'branch')), truncated: true });
  expect(parseRefsResult(refs(MAX_REFS))).toBeDefined();
  expect(parseRefsResult(refs(MAX_REFS + 1))).toBeUndefined();
  const longRef = `refs/heads/${'x'.repeat(MAX_REF_CHARS - 'refs/heads/'.length)}`;
  expect(parseRefsResult({ ok: true, refs: [ref(longRef, 'branch')], truncated: false })).toBeDefined();
  expect(parseRefsResult({ ok: true, refs: [ref(`${longRef}x`, 'branch')], truncated: false })).toBeUndefined();

  const log = (c: unknown[]) => ({ ok: true, commits: c, more: false });
  expect(parseLogResult(log([commit(A, { subject: 's'.repeat(MAX_SUBJECT_CHARS), body: 'b'.repeat(MAX_BODY_CHARS) })]))).toBeDefined();
  expect(parseLogResult(log([commit(A, { subject: 's'.repeat(MAX_SUBJECT_CHARS + 1) })]))).toBeUndefined();
  expect(parseLogResult(log([commit(A, { body: 'b'.repeat(MAX_BODY_CHARS + 1) })]))).toBeUndefined();
  expect(parseLogResult(log([commit(A, { author: person({ name: 'n'.repeat(MAX_PERSON_CHARS) }) })]))).toBeDefined();
  expect(parseLogResult(log([commit(A, { author: person({ name: 'n'.repeat(MAX_PERSON_CHARS + 1) }) })]))).toBeUndefined();
  expect(parseLogResult(log([commit(A, { committer: person({ email: 'e'.repeat(MAX_PERSON_CHARS + 1) }) })]))).toBeUndefined();
  const page = Array.from({ length: HISTORY_PAGE + 1 }, (_, i) => commit((i + 1).toString(16).padStart(40, '0')));
  expect(parseLogResult(log(page.slice(0, HISTORY_PAGE)))).toBeDefined();
  expect(parseLogResult(log(page))).toBeUndefined();
  for (const tz of ['0900', '+09:00', '+900', '+09000', '', '+0900\n']) expect(parseLogResult(log([commit(A, { author: person({ tz }) })])), tz).toBeUndefined();
  for (const time of [1.5, 2 ** 53, '1', Number.NaN]) expect(parseLogResult(log([commit(A, { author: person({ time }) })])), String(time)).toBeUndefined();
  expect(parseLogResult(log([commit(A, { author: person({ time: -1, tz: '-0230' }) })]))).toBeDefined();
  const parents = Array.from({ length: MAX_PARENTS + 1 }, (_, i) => (i + 1).toString(16).padStart(40, '0'));
  expect(parseLogResult(log([commit(A, { parents: parents.slice(0, MAX_PARENTS) })]))).toBeDefined();
  expect(parseLogResult(log([commit(A, { parents })]))).toBeUndefined();
  expect(parseLogResult(log([commit(A, { parents: [] })]))).toBeDefined();

  const many = (n: number) => Array.from({ length: n }, (_, i) => entry({ path: `${ENC1}/${ENC2}/${(i % 10) === 0 ? ENC1 : ENC2}` }));
  const half = MAX_GIT_ENTRIES / 2;
  expect(parseChangesResult(changes([change({ entries: many(half) }), change({ commit: C, entries: many(half) })]))).toBeDefined();
  expect(parseChangesResult(changes([change({ entries: many(half) }), change({ commit: C, entries: many(half + 1) })]))).toBeUndefined();
  const list = Array.from({ length: MAX_CHANGE_COMMITS + 1 }, (_, i) => change({ commit: (i + 1).toString(16).padStart(40, '0') }));
  expect(parseChangesResult(changes(list.slice(0, MAX_CHANGE_COMMITS)))).toBeDefined();
  expect(parseChangesResult(changes(list))).toBeUndefined();
  const compare = (n: number) => ({ ok: true, entries: many(n), skipped: 0, truncated: true });
  expect(parseCompareResult(compare(MAX_GIT_ENTRIES))).toBeDefined();
  expect(parseCompareResult(compare(MAX_GIT_ENTRIES + 1))).toBeUndefined();
  for (const skipped of [-1, 1.5, '0']) expect(parseCompareResult({ ...compare(0), skipped }), String(skipped)).toBeUndefined();
});

test('change entries carry the ids their status implies', () => {
  const ok = (e: Record<string, unknown>) => parseChangesResult(changes([change({ entries: [e] })]));
  expect(ok(entry({ status: 'A', oldId: undefined, newId: D }))).toBeDefined();
  expect(ok(entry({ status: 'A', oldId: C, newId: D }))).toBeUndefined();
  expect(ok(entry({ status: 'A', oldId: undefined, newId: undefined }))).toBeUndefined();
  expect(ok(entry({ status: 'D', oldId: C, newId: undefined }))).toBeDefined();
  expect(ok(entry({ status: 'D', oldId: C, newId: D }))).toBeUndefined();
  expect(ok(entry({ status: 'M' }))).toBeDefined();
  expect(ok(entry({ status: 'M', newId: undefined }))).toBeUndefined();
  expect(ok(entry({ status: 'T', oldId: C, newId: undefined }))).toBeDefined();
  expect(ok(entry({ status: 'T', oldId: undefined, newId: D }))).toBeDefined();
  expect(ok(entry({ status: 'T' }))).toBeUndefined();
  expect(ok(entry({ status: 'T', oldId: undefined, newId: undefined }))).toBeUndefined();
  for (const status of ['R', 'C', 'U', 'X', 'm', undefined]) expect(ok(entry({ status })), String(status)).toBeUndefined();
  // Result paths are repo paths as git gives them (M4 entries), not only encrypted ones.
  for (const path of ['/abs', 'a/../b', '.git/config', 'a\\b', 'a\u0000b', '']) expect(ok(entry({ path })), path).toBeUndefined();
});

test('a plaintext name in a result is one entry, not a rejected result', () => {
  const result = parseChangesResult(changes([change({ entries: [entry(), entry({ path: 'README.md' })] })]));
  expect(result).toEqual(changes([change({ entries: [entry(), entry({ path: 'README.md' })] })]));
  expect(parseCompareResult({ ok: true, entries: [entry({ path: 'README.md' })], skipped: 0, truncated: false })).toBeDefined();
});

test('a shallow commit change has no entries and no parent', () => {
  expect(parseChangesResult(changes([change({ parent: undefined, shallow: true })]))).toBeDefined();
  expect(parseChangesResult(changes([change({ shallow: true })]))).toBeUndefined();
  expect(parseChangesResult(changes([change({ parent: undefined, shallow: true, entries: [entry()] })]))).toBeUndefined();
  // A root commit: no parent and not shallow, compared with the empty tree.
  expect(parseChangesResult(changes([change({ parent: undefined, entries: [entry({ status: 'A', oldId: undefined })] })]))).toBeDefined();
  expect(parseChangesResult(changes([change({ shallow: 'no' })]))).toBeUndefined();
});

test('compare results tie base to bases', () => {
  const r = (over: Record<string, unknown>) => parseCompareResult({ ok: true, entries: [], skipped: 0, truncated: false, ...over });
  expect(r({})).toEqual({ ok: true, entries: [], skipped: 0, truncated: false });
  expect(r({ base: C, bases: 'one' })).toBeDefined();
  expect(r({ base: C, bases: 'many' })).toBeDefined();
  expect(r({ bases: 'none' })).toBeDefined();
  expect(r({ bases: 'none', entries: [entry()] })).toBeUndefined();
  expect(r({ base: C, bases: 'none' })).toBeUndefined();
  expect(r({ bases: 'one' })).toBeUndefined();
  expect(r({ base: C })).toBeUndefined();
  expect(r({ base: C, bases: 'two' })).toBeUndefined();
});

test('refs carry a kind that matches the ref name', () => {
  const r = (refs: unknown[], head?: unknown) => parseRefsResult({ ok: true, refs, truncated: false, ...(head === undefined ? {} : { head }) });
  expect(r([ref('refs/heads/main', 'branch'), ref('refs/remotes/origin/main', 'remote'), ref('refs/tags/v1', 'tag')], { commit: A, ref: 'refs/heads/main' })).toBeDefined();
  expect(r([], { commit: A })).toEqual({ ok: true, head: { commit: A }, refs: [], truncated: false });
  expect(r([])).toEqual({ ok: true, refs: [], truncated: false });
  expect(r([ref('refs/heads/main', 'tag')])).toBeUndefined();
  expect(r([ref('refs/notes/x', 'branch')])).toBeUndefined();
  expect(r([ref('refs/heads/a\nb', 'branch')])).toBeUndefined();
  expect(r([ref('refs/heads/main', 'branch', 'main')])).toBeUndefined();
  expect(r([], { commit: 'HEAD' })).toBeUndefined();
  expect(r([], { commit: A, ref: 'main' })).toBeUndefined();
});

test('failures carry a known reason, and unavailable carries why', () => {
  for (const reason of ['no-session', 'not-ready', 'bad-args', 'unknown-commit', 'busy', 'failed']) {
    for (const parse of [parseRefsResult, parseLogResult, parseChangesResult, parseCompareResult]) {
      expect(parse({ ok: false, reason, extra: 1 })).toEqual({ ok: false, reason });
    }
  }
  for (const why of ['no-git', 'git-too-old', 'not-a-repo', 'hooks-folder', 'failed', 'partial-clone-old-git']) {
    expect(parseLogResult({ ok: false, reason: 'unavailable', why })).toEqual({ ok: false, reason: 'unavailable', why });
  }
  expect(parseLogResult({ ok: false, reason: 'unavailable' })).toBeUndefined();
  expect(parseLogResult({ ok: false, reason: 'unavailable', why: 'grafts' })).toBeUndefined();
  expect(parseLogResult({ ok: false, reason: 'no-session', why: 'no-git' })).toEqual({ ok: false, reason: 'no-session' });
  expect(parseLogResult({ ok: false, reason: 'timeout' })).toBeUndefined();
  expect(parseLogResult({ ok: 'false', reason: 'failed' })).toBeUndefined();
});

test('ids in one result share one length', () => {
  const E = sha256('e');
  expect(parseRefsResult({ ok: true, refs: [ref('refs/heads/a', 'branch', E), ref('refs/heads/b', 'branch', E)], truncated: false })).toBeDefined();
  expect(parseRefsResult({ ok: true, refs: [ref('refs/heads/a', 'branch', A), ref('refs/heads/b', 'branch', E)], truncated: false })).toBeUndefined();
  expect(parseRefsResult({ ok: true, head: { commit: E }, refs: [ref('refs/heads/a', 'branch', A)], truncated: false })).toBeUndefined();
  expect(parseLogResult({ ok: true, commits: [commit(A, { parents: [E] })], more: false })).toBeUndefined();
  expect(parseChangesResult(changes([change({ entries: [entry({ newId: E })] })]))).toBeUndefined();
  expect(parseChangesResult(changes([change(), change({ commit: E, parent: undefined })]))).toBeUndefined();
  expect(parseCompareResult({ ok: true, base: E, bases: 'one', entries: [entry()], skipped: 0, truncated: false })).toBeUndefined();
});

test('WS.historySummary is listed and the summary type has counts only', () => {
  expect(WS.historySummary).toBe('sbuild.ws.historySummary');
  // The compile-time check is `HistorySummaryLeavesAreCodes` in src/history.ts (typecheck covers src); this value is
  // typed by it, so removing the check breaks this import. Here, a full summary's leaves are numbers, booleans or
  // protocol codes.
  expect(HISTORY_SUMMARY_HAS_CODES_ONLY).toBe(true);
  const summary: HistorySummary = {
    view: 'compare',
    commits: 1,
    files: 2,
    // Rename pairs among the files (M10): a count.
    renamed: 1,
    unreadable: 0,
    more: false,
    truncated: false,
    bases: 'many',
    blame: { lines: 3, uncommitted: 1, boundary: 1, boundaryReason: 'gap', waitingKeys: false, runs: [[1, 0], [1, -1], [1, -2]] },
  };
  const codes = new Set<string>(['none', 'branch', 'file', 'compare', 'one', 'many', ...HISTORY_BOUNDARY_REASONS]);
  const leaves = (v: unknown): unknown[] => (typeof v === 'object' && v !== null ? Object.values(v).flatMap(leaves) : [v]);
  for (const leaf of leaves(summary)) {
    expect(typeof leaf === 'number' || typeof leaf === 'boolean' || (typeof leaf === 'string' && codes.has(leaf)), String(leaf)).toBe(true);
  }
});
