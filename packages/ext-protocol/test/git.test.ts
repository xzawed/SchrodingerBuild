import { expect, test } from 'vitest';
import {
  MAX_GIT_ENTRIES,
  MAX_MARK_RESOLVED,
  MAX_OBJECT_BYTES,
  MAX_READ_OBJECTS,
  MIN_GIT_VERSION,
  UI_GIT,
  WS,
  isObjectId,
  isRepoPath,
  parseGitState,
  parseMarkResolvedArgs,
  parseReadObjectsArgs,
} from '../src/index.js';

const sha1 = (c: string) => c.repeat(40);
const sha256 = (c: string) => c.repeat(64);

const base = { seq: 1, available: true, operation: 'merge', conflictStyle: 'diff3', truncated: false };
const state = (entries: unknown[]) => ({ ...base, entries });

test('constants carry the plan values', () => {
  expect(WS.gitState).toBe('sbuild.ws.gitState');
  expect(WS.gitSummary).toBe('sbuild.ws.gitSummary');
  expect(UI_GIT).toEqual({ readObjects: 'sbuild.ui.git.readObjects', markResolved: 'sbuild.ui.git.markResolved' });
  expect([...MIN_GIT_VERSION]).toEqual([2, 41, 0]);
  expect(MAX_GIT_ENTRIES).toBe(10_000);
  expect(MAX_READ_OBJECTS).toBe(8);
  expect(MAX_OBJECT_BYTES).toBe(8 * 1024 * 1024);
  expect(MAX_MARK_RESOLVED).toBe(100);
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
      { kind: 'changed', path: 'a/b.ts', change: 'modified', head: sha1('1'), extra: 1 },
      { kind: 'untracked', path: 'n.txt' },
    ]),
    junk: true,
  };
  const parsed = parseGitState(raw);
  expect(parsed).toEqual(
    state([
      { kind: 'changed', path: 'a/b.ts', change: 'modified', head: sha1('1') },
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

test('changed entries carry head unless added', () => {
  const h = sha1('1');
  for (const entry of [
    { kind: 'changed', path: 'a', change: 'modified', head: h },
    { kind: 'changed', path: 'a', change: 'deleted', head: h },
    { kind: 'changed', path: 'a', change: 'added' },
  ]) {
    expect(parseGitState(state([entry]))).toEqual(state([entry]));
  }
  expect(parseGitState(state([{ kind: 'changed', path: 'a', change: 'modified' }]))).toBeUndefined();
  expect(parseGitState(state([{ kind: 'changed', path: 'a', change: 'deleted' }]))).toBeUndefined();
  expect(parseGitState(state([{ kind: 'changed', path: 'a', change: 'added', head: h }]))).toBeUndefined();
  expect(parseGitState(state([{ kind: 'changed', path: 'a', change: 'renamed', head: h }]))).toBeUndefined();
});

test('one state uses one object id length', () => {
  const mixed = state([
    { kind: 'changed', path: 'a', change: 'modified', head: sha1('1') },
    { kind: 'changed', path: 'b', change: 'modified', head: sha256('2') },
  ]);
  expect(parseGitState(mixed)).toBeUndefined();
  const ok256 = state([{ kind: 'changed', path: 'b', change: 'modified', head: sha256('2') }]);
  expect(parseGitState(ok256)).toEqual(ok256);
  const mixedUnmerged = state([{ kind: 'unmerged', path: 'a', code: 'UU', base: sha1('1'), ours: sha256('2'), theirs: sha1('3') }]);
  expect(parseGitState(mixedUnmerged)).toBeUndefined();
});

test('paths must be repo paths', () => {
  for (const bad of ['', '/a', 'a//b', 'a/../b', 'a\\b', 'a\0b', './a', 'a/.', 'a/', '..',
    'a\x01b', 'a\x1fb', 'a\x7fb', 'a\nb', 'C:/x', 'c:foo', 'Z:', '.GIT', '.git.', '.git ', 'GIT~1', 'git~1.', 'a/.Git/config', '.git/hooks', 'x/GIT~1 ']) {
    expect(parseGitState(state([{ kind: 'untracked', path: bad }])), JSON.stringify(bad)).toBeUndefined();
    expect(isRepoPath(bad), JSON.stringify(bad)).toBe(false);
  }
  expect(isRepoPath('a/b.c')).toBe(true);
  expect(isRepoPath('.gitignore')).toBe(true);
  expect(isRepoPath('.github/x')).toBe(true);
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
      state([
        { kind: 'changed', path: 'a', change: 'deleted', head: h },
        { kind: 'changed', path: 'a', change: 'added' },
      ]),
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
    { kind: 'changed', path: 'a', change: 'deleted', head: h },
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

  const paths = (n: number) => Array.from({ length: n }, (_, i) => `d/f${i}`);
  expect(parseMarkResolvedArgs({ paths: [] })).toBeUndefined();
  expect(parseMarkResolvedArgs({ paths: paths(MAX_MARK_RESOLVED + 1) })).toBeUndefined();
  expect(parseMarkResolvedArgs({ paths: paths(MAX_MARK_RESOLVED) })?.paths).toHaveLength(MAX_MARK_RESOLVED);
  expect(parseMarkResolvedArgs({ paths: ['a', '/b'] })).toBeUndefined();
  expect(parseMarkResolvedArgs({ paths: ['a', 'a', 'b'], junk: 1 })).toEqual({ paths: ['a', 'b'] });
  expect(parseMarkResolvedArgs(undefined)).toBeUndefined();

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
  expect(parseMarkResolvedArgs(Object.create({ paths: ['a'] }))).toBeUndefined();
  const inheritedHead = Object.create({ head: sha1('1') });
  Object.assign(inheritedHead, { kind: 'changed', path: 'a', change: 'added' });
  // The inherited head is invisible, so this is a plain added entry; as a modified entry it lacks its head.
  expect(parseGitState(state([inheritedHead]))).toEqual(state([{ kind: 'changed', path: 'a', change: 'added' }]));
  inheritedHead.change = 'modified';
  expect(parseGitState(state([inheritedHead]))).toBeUndefined();
});
