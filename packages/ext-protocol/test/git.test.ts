import { expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import {
  MAX_COMMIT_MESSAGE_BYTES,
  MAX_GIT_ENTRIES,
  MAX_MARK_RESOLVED,
  MAX_OBJECT_BYTES,
  MAX_READ_OBJECTS,
  MAX_WRITE_PATHS,
  MIN_GIT_VERSION,
  type StagedRow,
  UI_GIT,
  WS,
  isObjectId,
  isRepoPath,
  parseCommitArgs,
  parseGitState,
  parseMarkResolvedArgs,
  parsePathGroupsArgs,
  parseReadObjectsArgs,
  stagedDigest,
  stagedRowsOf,
} from '../src/index.js';

const sha1 = (c: string) => c.repeat(40);
const sha256 = (c: string) => c.repeat(64);

const base = { seq: 1, available: true, operation: 'merge', conflictStyle: 'diff3', truncated: false };
const state = (entries: unknown[]) => ({ ...base, entries });
/** A changed entry with nothing staged whose work tree differs from the index (M11 shape). */
const worktree = (path: string, unstaged: 'modified' | 'deleted', head: string) => ({
  kind: 'changed',
  path,
  head,
  headMode: '100644',
  index: head,
  indexMode: '100644',
  unstaged,
});
/** An intent-to-add entry (`git add -N`): in neither HEAD nor the index. */
const intentToAdd = (path: string) => ({ kind: 'changed', path, unstaged: 'added' });

test('constants carry the plan values', () => {
  expect(WS.gitState).toBe('sbuild.ws.gitState');
  expect(WS.gitSummary).toBe('sbuild.ws.gitSummary');
  expect(UI_GIT).toEqual({
    readObjects: 'sbuild.ui.git.readObjects',
    markResolved: 'sbuild.ui.git.markResolved',
    stage: 'sbuild.ui.git.stage',
    unstage: 'sbuild.ui.git.unstage',
    commit: 'sbuild.ui.git.commit',
  });
  expect([...MIN_GIT_VERSION]).toEqual([2, 41, 0]);
  expect(MAX_GIT_ENTRIES).toBe(10_000);
  expect(MAX_READ_OBJECTS).toBe(8);
  expect(MAX_OBJECT_BYTES).toBe(8 * 1024 * 1024);
  expect(MAX_MARK_RESOLVED).toBe(100);
  expect(MAX_WRITE_PATHS).toBe(10_000);
  expect(MAX_COMMIT_MESSAGE_BYTES).toBe(65_536);
});

test('parseGitState accepts every S4 conflict shape', () => {
  const a = sha1('a');
  const b = sha1('b');
  const c = sha1('c');
  const shapes: Array<[string, string[]]> = [
    ['UU', ['base', 'ours', 'theirs']],
    ['AA', ['ours', 'theirs']],
    ['DU', ['base', 'theirs']],
    ['UD', ['base', 'ours']],
    ['DD', ['base']],
    ['AU', ['ours']],
    ['UA', ['theirs']],
  ];
  const ids: Record<string, string> = { base: a, ours: b, theirs: c };
  const all = ['base', 'ours', 'theirs'];
  for (const [code, has] of shapes) {
    const exact = Object.fromEntries(has.map((k) => [k, ids[k]]));
    const parsed = parseGitState(state([{ kind: 'unmerged', path: 'x.ts', code, ...exact }]));
    expect(parsed, code).toEqual(state([{ kind: 'unmerged', path: 'x.ts', code, ...exact }]));
    for (const missing of has) {
      const without = { ...exact };
      delete without[missing];
      expect(parseGitState(state([{ kind: 'unmerged', path: 'x.ts', code, ...without }])), `${code} lacks ${missing}`).toBeUndefined();
    }
    for (const extra of all.filter((k) => !has.includes(k))) {
      expect(
        parseGitState(state([{ kind: 'unmerged', path: 'x.ts', code, ...exact, [extra]: ids[extra] }])),
        `${code} has extra ${extra}`,
      ).toBeUndefined();
    }
  }
  expect(parseGitState(state([{ kind: 'unmerged', path: 'x.ts', code: 'ZZ', base: a }]))).toBeUndefined();
});

test('a truncated state is accepted', () => {
  const t = { ...state([{ kind: 'untracked', path: 'a' }]), truncated: true };
  expect(parseGitState(t)).toEqual(t);
});

test('a valid available state round-trips as a copy and drops unknown fields', () => {
  const raw = {
    ...state([
      { ...worktree('a/b.ts', 'modified', sha1('1')), extra: 1 },
      { kind: 'untracked', path: 'n.txt' },
    ]),
    junk: true,
  };
  const parsed = parseGitState(raw);
  expect(parsed).toEqual(
    state([
      worktree('a/b.ts', 'modified', sha1('1')),
      { kind: 'untracked', path: 'n.txt' },
    ]),
  );
  expect(parsed).not.toBe(raw);
  expect(parseGitState({ ...base, entries: [], seq: 'x' })).toBeUndefined();
  expect(parseGitState({ ...base, entries: [], operation: 'bisect' })).toBeUndefined();
  expect(parseGitState({ ...base, entries: [], conflictStyle: 'x' })).toBeUndefined();
  expect(parseGitState({ ...base, entries: [], truncated: 1 })).toBeUndefined();
  expect(parseGitState(null)).toBeUndefined();
  expect(parseGitState('x')).toBeUndefined();
});

test('an entry without staged or unstaged is refused', () => {
  const h = sha1('1');
  // The M4 shape (change and head only) is gone: both extensions always run the same version (design 5.2).
  for (const entry of [
    { kind: 'changed', path: 'a', change: 'modified', head: h },
    { kind: 'changed', path: 'a', change: 'deleted', head: h },
    { kind: 'changed', path: 'a', change: 'added' },
    { kind: 'changed', path: 'a' },
    { kind: 'changed', path: 'a', head: h, headMode: '100644', index: h, indexMode: '100644' },
  ]) {
    expect(parseGitState(state([entry])), JSON.stringify(entry)).toBeUndefined();
  }
  // A change field next to the M11 fields is dropped like any other unknown field.
  expect(parseGitState(state([{ ...intentToAdd('a'), change: 'added' }]))).toEqual(state([intentToAdd('a')]));
  expect(parseGitState(state([{ ...worktree('a', 'deleted', h), change: 'deleted' }]))).toEqual(state([worktree('a', 'deleted', h)]));
});

test('one state uses one object id length', () => {
  const mixed = state([worktree('a', 'modified', sha1('1')), worktree('b', 'modified', sha256('2'))]);
  expect(parseGitState(mixed)).toBeUndefined();
  const ok256 = state([worktree('b', 'modified', sha256('2'))]);
  expect(parseGitState(ok256)).toEqual(ok256);
  const mixedUnmerged = state([{ kind: 'unmerged', path: 'a', code: 'UU', base: sha1('1'), ours: sha256('2'), theirs: sha1('3') }]);
  expect(parseGitState(mixedUnmerged)).toBeUndefined();
});

test('paths must be repo paths', () => {
  for (const bad of ['', '/a', 'a//b', 'a/../b', 'a\\b', 'a\0b', './a', 'a/.', 'a/', '..',
    'a\x01b', 'a\x1fb', 'a\x7fb', 'a\nb', 'C:/x', 'c:foo', 'Z:', '.GIT', '.git.', '.git ', 'GIT~1', 'git~1.', 'a/.Git/config', '.git/hooks', 'x/GIT~1 ',
    'git~2', 'GIT~5', 'Git~9', 'a/git~3/config', 'x/GIT~4. ']) {
    expect(parseGitState(state([{ kind: 'untracked', path: bad }])), JSON.stringify(bad)).toBeUndefined();
    expect(isRepoPath(bad), JSON.stringify(bad)).toBe(false);
  }
  expect(isRepoPath('a/b.c')).toBe(true);
  expect(isRepoPath('.gitignore')).toBe(true);
  expect(isRepoPath('.github/x')).toBe(true);
  for (const other of ['git', 'git~', 'git~0', 'git~10', 'git~1x', 'xgit~1', 'git1']) expect(isRepoPath(other), other).toBe(true);
  expect(isRepoPath('x/C:/y')).toBe(true);
  // Leading '-' is allowed: callers always pass '--' and --literal-pathspecs.
  expect(isRepoPath('-rf')).toBe(true);
  expect(isRepoPath('x'.repeat(4096))).toBe(true);
  expect(isRepoPath('x'.repeat(4097))).toBe(false);
  expect(isRepoPath(5)).toBe(false);
});

test('entries past MAX_GIT_ENTRIES are rejected', () => {
  const make = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'untracked', path: `f${i}` }));
  const full = parseGitState(state(make(MAX_GIT_ENTRIES)));
  expect(full).toEqual(state(make(MAX_GIT_ENTRIES)));
  expect(full?.available && full.entries.length).toBe(MAX_GIT_ENTRIES);
  expect(parseGitState(state(make(MAX_GIT_ENTRIES + 1)))).toBeUndefined();
});

test('the same path twice in one kind is rejected', () => {
  const h = sha1('1');
  expect(parseGitState(state([{ kind: 'untracked', path: 'a' }, { kind: 'untracked', path: 'a' }]))).toBeUndefined();
  expect(
    parseGitState(
      state([worktree('a', 'deleted', h), intentToAdd('a')]),
    ),
  ).toBeUndefined();
  expect(
    parseGitState(
      state([
        { kind: 'unmerged', path: 'a', code: 'DD', base: h },
        { kind: 'unmerged', path: 'a', code: 'DD', base: h },
      ]),
    ),
  ).toBeUndefined();
  // git rm --cached reports a deletion and an untracked file for one path.
  const crossKind = state([
    { kind: 'changed', path: 'a', head: h, headMode: '100644', staged: 'deleted' },
    { kind: 'untracked', path: 'a' },
  ]);
  expect(parseGitState(crossKind)).toEqual(crossKind);
});

test('an unavailable state carries only its reason', () => {
  for (const reason of ['no-git', 'git-too-old', 'not-a-repo', 'hooks-folder', 'failed']) {
    expect(parseGitState({ seq: 2, available: false, reason, entries: [], junk: 1 })).toEqual({ seq: 2, available: false, reason });
  }
  expect(parseGitState({ seq: 2, available: false, reason: 'nope' })).toBeUndefined();
  expect(parseGitState({ seq: 2, available: false })).toBeUndefined();
  expect(parseGitState({ seq: -1, available: false, reason: 'failed' })).toBeUndefined();
  expect(parseGitState({ seq: 1.5, available: false, reason: 'failed' })).toBeUndefined();
});

test('isObjectId rejects the zero id, upper case and other lengths', () => {
  expect(isObjectId(sha1('a'))).toBe(true);
  expect(isObjectId(sha256('f'))).toBe(true);
  expect(isObjectId('a'.repeat(40) + '\n')).toBe(false);
  expect(isObjectId('0'.repeat(40))).toBe(false);
  expect(isObjectId('0'.repeat(64))).toBe(false);
  expect(isObjectId(sha1('A'))).toBe(false);
  expect(isObjectId('a'.repeat(39))).toBe(false);
  expect(isObjectId('a'.repeat(41))).toBe(false);
  expect(isObjectId('g'.repeat(40))).toBe(false);
  expect(isObjectId(undefined)).toBe(false);
  expect(isObjectId(1)).toBe(false);
});

test('parseReadObjectsArgs and parseMarkResolvedArgs enforce their limits', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(2, '1').padEnd(40, 'a'));
  expect(parseReadObjectsArgs({ ids: [] })).toBeUndefined();
  expect(parseReadObjectsArgs({ ids: ids(MAX_READ_OBJECTS + 1) })).toBeUndefined();
  expect(parseReadObjectsArgs({ ids: ids(MAX_READ_OBJECTS) })?.ids).toHaveLength(MAX_READ_OBJECTS);
  expect(parseReadObjectsArgs({ ids: [sha1('a'), 'nope'] })).toBeUndefined();
  expect(parseReadObjectsArgs({ ids: [sha1('a'), sha1('a'), sha1('b')], junk: 1 })).toEqual({ ids: [sha1('a'), sha1('b')] });
  expect(parseReadObjectsArgs(null)).toBeUndefined();
  expect(parseReadObjectsArgs({ ids: 'x' })).toBeUndefined();

  const paths = (n: number) => Array.from({ length: n }, (_, i) => `${enc(0)}/${enc(i)}`);
  expect(parseMarkResolvedArgs({ paths: [] })).toBeUndefined();
  expect(parseMarkResolvedArgs({ paths: paths(MAX_MARK_RESOLVED + 1) })).toBeUndefined();
  expect(parseMarkResolvedArgs({ paths: paths(MAX_MARK_RESOLVED) })?.paths).toHaveLength(MAX_MARK_RESOLVED);
  expect(parseMarkResolvedArgs({ paths: [enc(1), enc(1), enc(2)], junk: 1 })).toEqual({ paths: [enc(1), enc(2)], refused: 0 });
  expect(parseMarkResolvedArgs({ paths: [enc(1), 5] })).toBeUndefined();
  expect(parseMarkResolvedArgs(undefined)).toBeUndefined();
  // Only encrypted paths are passed on. Any other string is counted once, and the rest of the call stands.
  for (const odd of ['a', 'd/f0', `${enc(1)}/a`, `/${enc(1)}`, '../x', '.git/config', '', 'x'.repeat(5000)]) {
    expect(parseMarkResolvedArgs({ paths: [odd, enc(1), odd] }), odd.slice(0, 40)).toEqual({ paths: [enc(1)], refused: 1 });
  }
  expect(parseMarkResolvedArgs({ paths: ['a', 'b'] })).toEqual({ paths: [], refused: 2 });

  const input = { ids: [sha1('a')] };
  const out = parseReadObjectsArgs(input);
  expect(out?.ids).not.toBe(input.ids);
});

test('validators never throw and read only own fields', () => {
  const boom = () => {
    throw new Error('boom');
  };
  expect(parseGitState({ get seq() { return boom(); }, available: false, reason: 'failed' })).toBeUndefined();
  expect(parseGitState({ seq: 1, available: false, get reason() { return boom(); } })).toBeUndefined();
  expect(parseGitState(state([{ get path() { return boom(); }, kind: 'untracked' }]))).toBeUndefined();
  const proxy = new Proxy({}, { get: boom, has: boom, getOwnPropertyDescriptor: boom, ownKeys: boom });
  expect(parseGitState(proxy)).toBeUndefined();
  expect(parseGitState(state([proxy]))).toBeUndefined();
  expect(parseReadObjectsArgs({ get ids() { return boom(); } })).toBeUndefined();
  expect(parseReadObjectsArgs(proxy)).toBeUndefined();
  expect(parseReadObjectsArgs({ ids: new Proxy([], { get: boom }) })).toBeUndefined();
  expect(parseMarkResolvedArgs({ get paths() { return boom(); } })).toBeUndefined();
  expect(parseMarkResolvedArgs(proxy)).toBeUndefined();

  // Inherited fields do not count.
  expect(parseGitState(state([Object.create({ kind: 'untracked', path: 'a' })]))).toBeUndefined();
  expect(parseGitState(Object.create({ seq: 1, available: false, reason: 'failed' }))).toBeUndefined();
  expect(parseReadObjectsArgs(Object.create({ ids: [sha1('a')] }))).toBeUndefined();
  expect(parseMarkResolvedArgs(Object.create({ paths: [enc(1)] }))).toBeUndefined();
  const inheritedHead = Object.create({ head: sha1('1'), headMode: '100644' });
  Object.assign(inheritedHead, { kind: 'changed', path: 'a', unstaged: 'added' });
  // The inherited head is invisible, so this is a plain intent-to-add entry; as a staged deletion it lacks its head.
  expect(parseGitState(state([inheritedHead]))).toEqual(state([intentToAdd('a')]));
  delete inheritedHead.unstaged;
  inheritedHead.staged = 'deleted';
  expect(parseGitState(state([inheritedHead]))).toBeUndefined();
});

// ---- M11: the index side of changed entries, staged digest, write command arguments ----

test('changed entries accept only the documented head/index/staged/unstaged combinations', () => {
  const H = sha1('1');
  const I = sha1('2');
  const F = '100644';
  const X = '100755';
  const entry = (fields: Record<string, unknown>) => ({ kind: 'changed', path: 'p', ...fields });
  const accepted: Array<[string, Record<string, unknown>]> = [
    ['A.', { staged: 'added', index: I, indexMode: F }],
    ['AM', { staged: 'added', unstaged: 'modified', index: I, indexMode: F }],
    ['AD', { staged: 'added', unstaged: 'deleted', index: I, indexMode: F }],
    ['M.', { staged: 'modified', head: H, headMode: F, index: I, indexMode: F }],
    ['MM', { staged: 'modified', unstaged: 'modified', head: H, headMode: F, index: I, indexMode: F }],
    ['MD', { staged: 'modified', unstaged: 'deleted', head: H, headMode: F, index: I, indexMode: F }],
    ['M. exec bit', { staged: 'modified', head: H, headMode: F, index: H, indexMode: X }],
    ['D.', { staged: 'deleted', head: H, headMode: F }],
    ['.M', { unstaged: 'modified', head: H, headMode: F, index: H, indexMode: F }],
    ['.M exec', { unstaged: 'modified', head: H, headMode: X, index: H, indexMode: X }],
    ['.D', { unstaged: 'deleted', head: H, headMode: F, index: H, indexMode: F }],
    ['.A intent to add', { unstaged: 'added' }],
  ];
  for (const [name, fields] of accepted) {
    const raw = state([entry(fields)]);
    expect(parseGitState(raw), name).toEqual(raw);
  }
  const refused: Array<[string, Record<string, unknown>]> = [
    ['nothing at all', {}],
    ['index without staged or unstaged', { head: H, headMode: F, index: H, indexMode: F }],
    ['staged added with head', { staged: 'added', head: H, headMode: F, index: I, indexMode: F }],
    ['staged added without index', { staged: 'added' }],
    ['staged modified without index', { staged: 'modified', head: H, headMode: F }],
    ['staged modified that changes nothing', { staged: 'modified', head: H, headMode: F, index: H, indexMode: F }],
    ['staged deleted with index', { staged: 'deleted', head: H, headMode: F, index: I, indexMode: F }],
    ['no staged, head differs from index', { unstaged: 'modified', head: H, headMode: F, index: I, indexMode: F }],
    ['no staged, modes differ', { unstaged: 'modified', head: H, headMode: F, index: H, indexMode: X }],
    ['no staged, head without index', { unstaged: 'deleted', head: H, headMode: F }],
    ['headMode without head', { unstaged: 'added', headMode: F }],
    ['head without headMode', { unstaged: 'modified', head: H, index: H, indexMode: F }],
    ['index without indexMode', { staged: 'added', index: I }],
    ['indexMode without index', { unstaged: 'added', indexMode: F }],
    ['link mode', { staged: 'added', index: I, indexMode: '120000' }],
    ['gitlink mode', { unstaged: 'modified', head: H, headMode: '160000', index: H, indexMode: '160000' }],
    ['unstaged deleted without index', { staged: 'deleted', unstaged: 'deleted', head: H, headMode: F }],
    ['unstaged added with staged', { staged: 'added', unstaged: 'added', index: I, indexMode: F }],
    ['unstaged added with head', { unstaged: 'added', head: H, headMode: F, index: H, indexMode: F }],
    ['zero index id', { staged: 'added', index: '0'.repeat(40), indexMode: F }],
    ['unknown staged value', { staged: 'renamed', index: I, indexMode: F }],
    ['unknown unstaged value', { unstaged: 'typechange', head: H, headMode: F, index: H, indexMode: F }],
  ];
  for (const [name, fields] of refused) {
    expect(parseGitState(state([entry(fields)])), name).toBeUndefined();
  }
  // One state uses one id length, index ids included.
  expect(
    parseGitState(
      state([
        { kind: 'changed', path: 'a', head: H, headMode: F, index: H, indexMode: F, unstaged: 'modified' },
        { kind: 'changed', path: 'b', staged: 'added', index: sha256('2'), indexMode: F },
      ]),
    ),
  ).toBeUndefined();
  expect(parseGitState(state([{ kind: 'changed', path: 'a', staged: 'modified', head: H, headMode: F, index: sha256('2'), indexMode: F }]))).toBeUndefined();
  // Inherited index fields do not count.
  const inherited = Object.create({ staged: 'added', index: I, indexMode: F });
  Object.assign(inherited, { kind: 'changed', path: 'p', unstaged: 'added' });
  expect(parseGitState(state([inherited]))).toEqual(state([intentToAdd('p')]));
});

test('stagedRowsOf takes changed entries with a staged side only', () => {
  const H = sha1('1');
  const I = sha1('2');
  const rows = stagedRowsOf([
    { kind: 'changed', path: 'a', staged: 'added', index: I, indexMode: '100644' },
    { kind: 'changed', path: 'b', head: H, headMode: '100644', index: H, indexMode: '100644', unstaged: 'modified' },
    { kind: 'changed', path: 'c', head: H, headMode: '100755', staged: 'deleted' },
    { kind: 'untracked', path: 'd' },
    { kind: 'unmerged', path: 'e', code: 'DD', base: H },
  ]);
  expect(rows).toEqual([
    { path: 'a', staged: 'added', index: I, indexMode: '100644' },
    { path: 'c', staged: 'deleted', head: H, headMode: '100755' },
  ]);
});

test('stagedDigest ignores row order and changes when one field changes', () => {
  const H = sha1('1');
  const I = sha1('2');
  const rows: StagedRow[] = [
    { path: 'b/x', staged: 'modified', head: H, headMode: '100644', index: I, indexMode: '100644' },
    { path: 'a', staged: 'added', index: I, indexMode: '100644' },
    { path: 'c', staged: 'deleted', head: H, headMode: '100644' },
  ];
  const digest = stagedDigest(rows);
  expect(digest).toMatch(/^[0-9a-f]{64}$/);
  expect(stagedDigest([rows[2], rows[0], rows[1]])).toBe(digest);
  expect(stagedDigest([])).toMatch(/^[0-9a-f]{64}$/);
  expect(stagedDigest([])).not.toBe(digest);
  const variants: StagedRow[] = [
    { ...rows[0], path: 'b/y' },
    { ...rows[0], staged: 'added' },
    { ...rows[0], head: sha1('3') },
    { ...rows[0], headMode: '100755' },
    { ...rows[0], index: sha1('3') },
    { ...rows[0], indexMode: '100755' },
  ];
  for (const changed of variants) expect(stagedDigest([changed, rows[1], rows[2]]), JSON.stringify(changed)).not.toBe(digest);
  // An exec-bit-only change: the same blob, another mode.
  const same = { path: 'x', staged: 'modified', head: H, headMode: '100644', index: H } as const;
  expect(stagedDigest([{ ...same, indexMode: '100755' }])).not.toBe(stagedDigest([{ ...same, indexMode: '100644' }]));
  // The documented row text: six NUL-terminated fields, rows in path byte order.
  const row = (...cells: string[]) => cells.map((cell) => `${cell}\u0000`).join('');
  const expected = createHash('sha256')
    .update(row('a', 'added', '', '', I, '100644'))
    .update(row('b/x', 'modified', H, '100644', I, '100644'))
    .update(row('c', 'deleted', H, '100644', '', ''))
    .digest('hex');
  expect(digest).toBe(expected);
  // Byte order, not UTF-16 order: U+1F600 is the surrogate pair D83D DE00 in UTF-16 (before U+FF5E there),
  // but F0 9F 98 80 in UTF-8 (after U+FF5E, EF BD 9E).
  const p1 = '\u{1F600}';
  const p2 = '\uFF5E';
  const r = (path: string): StagedRow => ({ path, staged: 'deleted', head: H, headMode: '100644' });
  const byBytes = createHash('sha256').update(row(p2, 'deleted', H, '100644', '', '')).update(row(p1, 'deleted', H, '100644', '', '')).digest('hex');
  expect(stagedDigest([r(p1), r(p2)])).toBe(byBytes);
});

/** A canonical encrypted name (lowercase base32 of 17 bytes, zero padding bits) for each number. */
const enc = (n: number) => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let body = '';
  for (let k = n, i = 0; i < 27; i++, k = Math.floor(k / 32)) body += alphabet[k % 32];
  return `${body}a`;
};

test('parsePathGroupsArgs takes groups of one or two encrypted paths up to MAX_WRITE_PATHS', () => {
  const [a, b, c, d] = [enc(1), enc(2), enc(3), enc(4)];
  const raw = { groups: [[a], [b, `${c}/${d}`]], junk: 1 };
  const parsed = parsePathGroupsArgs(raw);
  expect(parsed).toEqual({ groups: [[a], [b, `${c}/${d}`]] });
  expect(parsed?.groups).not.toBe(raw.groups);
  expect(parsed?.groups[1]).not.toBe(raw.groups[1]);
  for (const [name, bad] of [
    ['plaintext name', { groups: [['src/a.txt']] }],
    ['plaintext segment', { groups: [[`${a}/b.txt`]] }],
    ['no groups', { groups: [] }],
    ['empty group', { groups: [[a], []] }],
    ['three paths', { groups: [[a, b, c]] }],
    ['same path twice in a group', { groups: [[a, a]] }],
    ['same path in two groups', { groups: [[a], [b, a]] }],
    ['a group that is not a list', { groups: [a] }],
    ['a path that is not a string', { groups: [[1]] }],
    ['groups not a list', { groups: 'x' }],
    ['not an object', null],
  ] as Array<[string, unknown]>) {
    expect(parsePathGroupsArgs(bad), name).toBeUndefined();
  }
  const many = (n: number) => Array.from({ length: n }, (_, i) => [enc(i)]);
  expect(parsePathGroupsArgs({ groups: many(MAX_WRITE_PATHS) })?.groups).toHaveLength(MAX_WRITE_PATHS);
  expect(parsePathGroupsArgs({ groups: many(MAX_WRITE_PATHS + 1) })).toBeUndefined();
  // The cap counts paths, not groups.
  const pairs = Array.from({ length: 5001 }, (_, i) => [enc(2 * i), enc(2 * i + 1)]);
  expect(parsePathGroupsArgs({ groups: pairs })).toBeUndefined();
  expect(parsePathGroupsArgs({ groups: pairs.slice(0, 5000) })?.groups).toHaveLength(5000);
});

test('parseCommitArgs caps the message in UTF-8 bytes and refuses NUL', () => {
  const digest = 'ab'.repeat(32);
  expect(parseCommitArgs({ message: '제목\n\n본문', digest, junk: 1 })).toEqual({ message: '제목\n\n본문', digest });
  expect(parseCommitArgs({ message: '', digest })).toEqual({ message: '', digest });
  expect(parseCommitArgs({ message: '가'.repeat(21_845) + 'a', digest })?.message).toHaveLength(21_846); // 65,536 bytes
  expect(parseCommitArgs({ message: '가'.repeat(21_845), digest })).toBeDefined(); // 65,535 bytes
  expect(parseCommitArgs({ message: '가'.repeat(21_846), digest })).toBeUndefined(); // 65,538 bytes
  expect(parseCommitArgs({ message: 'a'.repeat(MAX_COMMIT_MESSAGE_BYTES + 1), digest })).toBeUndefined();
  expect(parseCommitArgs({ message: 'a\0b', digest })).toBeUndefined();
  expect(parseCommitArgs({ message: 1, digest })).toBeUndefined();
  expect(parseCommitArgs({ digest })).toBeUndefined();
  for (const bad of ['AB'.repeat(32), 'ab'.repeat(31), 'ab'.repeat(33), 'g'.repeat(64), undefined]) {
    expect(parseCommitArgs({ message: 'm', digest: bad }), String(bad)).toBeUndefined();
  }
});

test('the M11 validators never throw and read only own fields', () => {
  const boom = () => {
    throw new Error('boom');
  };
  const proxy = new Proxy({}, { get: boom, has: boom, getOwnPropertyDescriptor: boom, ownKeys: boom });
  expect(parsePathGroupsArgs(proxy)).toBeUndefined();
  expect(parsePathGroupsArgs({ get groups() { return boom(); } })).toBeUndefined();
  expect(parsePathGroupsArgs({ groups: new Proxy([], { get: boom }) })).toBeUndefined();
  expect(parsePathGroupsArgs({ groups: [new Proxy([], { get: boom })] })).toBeUndefined();
  expect(parsePathGroupsArgs(Object.create({ groups: [[enc(1)]] }))).toBeUndefined();
  expect(parseCommitArgs(proxy)).toBeUndefined();
  expect(parseCommitArgs({ get message() { return boom(); }, digest: 'ab'.repeat(32) })).toBeUndefined();
  expect(parseCommitArgs(Object.create({ message: 'm', digest: 'ab'.repeat(32) }))).toBeUndefined();
  expect(parseGitState(state([{ kind: 'changed', path: 'a', index: sha1('1'), indexMode: '100644', get staged() { return boom(); } }]))).toBeUndefined();
});
