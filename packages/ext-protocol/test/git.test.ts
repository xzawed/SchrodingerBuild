import { expect, test } from 'vitest';
import {
  MAX_GIT_ENTRIES,
  MAX_MARK_RESOLVED,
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
  expect(parseGitState(state([{ kind: 'changed', path: 'a', change: 'modified', head: h }]))).toBeDefined();
  expect(parseGitState(state([{ kind: 'changed', path: 'a', change: 'deleted', head: h }]))).toBeDefined();
  expect(parseGitState(state([{ kind: 'changed', path: 'a', change: 'added' }]))).toBeDefined();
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
  expect(parseGitState(state([{ kind: 'changed', path: 'b', change: 'modified', head: sha256('2') }]))).toBeDefined();
  const mixedUnmerged = state([{ kind: 'unmerged', path: 'a', code: 'UU', base: sha1('1'), ours: sha256('2'), theirs: sha1('3') }]);
  expect(parseGitState(mixedUnmerged)).toBeUndefined();
});

test('paths must be repo paths', () => {
  for (const bad of ['', '/a', 'a//b', 'a/../b', 'a\\b', 'a\0b', './a', 'a/.', 'a/', '..']) {
    expect(parseGitState(state([{ kind: 'untracked', path: bad }])), JSON.stringify(bad)).toBeUndefined();
    expect(isRepoPath(bad), JSON.stringify(bad)).toBe(false);
  }
  expect(isRepoPath('a/b.c')).toBe(true);
  expect(isRepoPath('.gitignore')).toBe(true);
  expect(isRepoPath('x'.repeat(4096))).toBe(true);
  expect(isRepoPath('x'.repeat(4097))).toBe(false);
  expect(isRepoPath(5)).toBe(false);
});

test('entries past MAX_GIT_ENTRIES are rejected', () => {
  const make = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'untracked', path: `f${i}` }));
  expect(parseGitState(state(make(MAX_GIT_ENTRIES)))).toBeDefined();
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
  expect(
    parseGitState(
      state([
        { kind: 'changed', path: 'a', change: 'deleted', head: h },
        { kind: 'untracked', path: 'a' },
      ]),
    ),
  ).toBeDefined();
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
