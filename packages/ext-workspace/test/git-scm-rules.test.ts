import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { GitUnavailableReason, UnmergedCode } from '@sbuild/ext-protocol';
import type { GitItem, MergeAction, ObjectView, ResolveOutcome } from '../src/git-model.js';
import {
  DELETE_BUTTON,
  EMPTY_QUERY,
  GIT_COMMANDS,
  GIT_GROUPS,
  GIT_WRITE_COMMANDS,
  STAGE_FALLBACK,
  UNSTAGE_FALLBACK,
  commandGroup,
  commandTargets,
  clearsCommitBox,
  commitMessageArg,
  commitPlaceholder,
  operationContext,
  GIT_SCHEME,
  GitDocTable,
  MARK_BUTTON,
  MULTIPLE_NOTICE,
  REOPEN_TEXT,
  type ResolveFlow,
  PAIR_NOTICE,
  TRUNCATED_NOTICE,
  isPairNotice,
  StatusNotices,
  OPEN_ORDER,
  commandTarget,
  renamedSource,
  runResolve,
  contextValueOf,
  deletePrompt,
  docParts,
  isStableView,
  markersPrompt,
  mergeNotice,
  openPlan,
  originalOf,
  resolveNotices,
  sidesPlan,
  tooltipOf,
  viewText,
} from '../src/git-scm-rules.js';

const oid = (n: number) => n.toString(16).padStart(40, '0');

const F = '100644';
const X = '100755';

/** A "changes" item with nothing staged: its index blob is the HEAD blob (none for an intent-to-add file). */
const changed = (plainRel: string, change: 'modified' | 'added' | 'deleted', id?: string): GitItem =>
  id === undefined
    ? { group: 'changes', plainRel, repoRel: `e/${plainRel}`, change }
    : { group: 'changes', plainRel, repoRel: `e/${plainRel}`, change, head: id, headMode: F, index: id, indexMode: F };

/** A "staged changes" item: HEAD -> index. */
const staged = (plainRel: string, change: 'modified' | 'added' | 'deleted', sides: { head?: string; index?: string; headMode?: string; indexMode?: string }): GitItem => {
  const item: GitItem = { group: 'staged', plainRel, repoRel: `e/${plainRel}`, change };
  if (sides.head !== undefined) Object.assign(item, { head: sides.head, headMode: sides.headMode ?? F });
  if (sides.index !== undefined) Object.assign(item, { index: sides.index, indexMode: sides.indexMode ?? F });
  return item;
};

const untracked = (plainRel: string): GitItem => ({ group: 'untracked', plainRel, repoRel: `e/${plainRel}` });

const conflict = (plainRel: string, code: UnmergedCode, ids: { base?: string; ours?: string; theirs?: string }): GitItem => {
  const actions = code === 'UU' || code === 'AA' ? 'merge' : code === 'DD' ? 'resolve-only' : 'one-side';
  return { group: 'conflicts', plainRel, repoRel: `e/${plainRel}`, code, actions, ...ids };
};

// ---- documents -------------------------------------------------------------------------------

test('docParts keeps the plaintext path as the raw URI path and the object id (or empty) as the query', () => {
  const name = 'dir with space/a#b?c%d.txt';
  expect(docParts(name, oid(1))).toEqual({ scheme: GIT_SCHEME, path: `/${name}`, query: oid(1) });
  expect(docParts(name)).toEqual({ scheme: GIT_SCHEME, path: `/${name}`, query: EMPTY_QUERY });
  expect(GIT_SCHEME).toBe('sbuild-git');
  expect(EMPTY_QUERY).toBe('empty');
});

test('viewText gives the text or the fixed line for each view', () => {
  const lines: Array<[ObjectView, string]> = [
    [{ kind: 'text', text: 'plain\r\ntext' }, 'plain\r\ntext'],
    [{ kind: 'waiting-keys', version: 3 }, '(SchrodingerBuild: 옛 키 판을 받는 중입니다)'],
    [{ kind: 'unreadable', reason: 'destroyed' }, '(SchrodingerBuild: 읽을 수 없음 — 파기된 키 판)'],
    [{ kind: 'unreadable', reason: 'no-key' }, '(SchrodingerBuild: 읽을 수 없음 — 서버가 이 키 판을 주지 않음)'],
    [{ kind: 'unreadable', reason: 'path-or-damaged' }, '(SchrodingerBuild: 읽을 수 없음 — 경로가 다르거나 손상됨)'],
    [{ kind: 'unreadable', reason: 'other-project' }, '(SchrodingerBuild: 읽을 수 없음 — 다른 프로젝트)'],
    [{ kind: 'unreadable', reason: 'not-encrypted' }, '(SchrodingerBuild: 읽을 수 없음 — 암호화된 파일이 아니거나 모르는 형식)'],
    [{ kind: 'unreadable', reason: 'unsupported' }, '(SchrodingerBuild: 읽을 수 없음 — 암호화된 파일이 아니거나 모르는 형식)'],
    [{ kind: 'unreadable', reason: 'missing' }, '(SchrodingerBuild: 읽을 수 없음 — 호스트 저장소에 이 git 객체가 없음)'],
    [{ kind: 'not-compared', reason: 'binary' }, '(SchrodingerBuild: 비교하지 않음 — 텍스트가 아니거나 5 MiB를 넘음)'],
    [{ kind: 'not-compared', reason: 'too-large' }, '(SchrodingerBuild: 비교하지 않음 — 텍스트가 아니거나 5 MiB를 넘음)'],
    [{ kind: 'gone' }, '(SchrodingerBuild: git 상태가 바뀌었습니다. 목록에서 다시 여세요)'],
    [{ kind: 'failed' }, REOPEN_TEXT],
  ];
  for (const [view, line] of lines) expect(viewText(view)).toBe(line);
  expect(REOPEN_TEXT).toBe('(SchrodingerBuild: 이 비교는 다시 열어야 합니다)');
});

test('only text, not-compared and final unreadable views are stable', () => {
  expect(isStableView({ kind: 'text', text: '' })).toBe(true);
  expect(isStableView({ kind: 'not-compared', reason: 'binary' })).toBe(true);
  expect(isStableView({ kind: 'unreadable', reason: 'destroyed' })).toBe(true);
  expect(isStableView({ kind: 'unreadable', reason: 'path-or-damaged' })).toBe(true);
  expect(isStableView({ kind: 'unreadable', reason: 'missing' })).toBe(true);
  // A later WS.addKeys can turn "no key" into "destroyed"; the rest can change with the next state or a retry.
  expect(isStableView({ kind: 'unreadable', reason: 'no-key' })).toBe(false);
  expect(isStableView({ kind: 'waiting-keys', version: 2 })).toBe(false);
  expect(isStableView({ kind: 'gone' })).toBe(false);
  expect(isStableView({ kind: 'failed' })).toBe(false);
});

test('GitDocTable answers only for URIs it made and re-fires only views that may have changed', () => {
  const docs = new GitDocTable<object>();
  const m1 = {};
  const m2 = {};
  docs.remember('k-text', { oid: oid(1), plainRel: 'a.txt' });
  docs.remember('k-wait', { oid: oid(2), plainRel: 'b.txt' });
  docs.remember('k-empty', { plainRel: 'c.txt' });
  docs.remember('k-new', { oid: oid(3), plainRel: 'd.txt' });
  expect(docs.target('k-text')).toEqual({ oid: oid(1), plainRel: 'a.txt' });
  expect(docs.target('unknown')).toBeUndefined();

  docs.noteServed('k-text', m1, true);
  docs.noteServed('k-wait', m1, false);
  docs.noteServed('unknown', m1, true);
  const open = ['k-text', 'k-wait', 'k-empty', 'k-new', 'unknown'];
  const named = new Set(['a.txt', 'b.txt', 'd.txt']);
  const names = (t: { plainRel: string }) => named.has(t.plainRel);

  // Same model: the stable text stays; the waiting view and the never-served one are asked again.
  expect(docs.stale(open, m1, names)).toEqual(['k-wait', 'k-new']);
  // The state no longer names the text's object: it turns into "gone".
  named.delete('a.txt');
  expect(docs.stale(open, m1, names)).toEqual(['k-text', 'k-wait', 'k-new']);
  // Another session's model, or none after stop: every served object view goes.
  named.add('a.txt');
  expect(docs.stale(open, m2, names)).toEqual(['k-text', 'k-wait', 'k-new']);
  expect(docs.stale(open, undefined, names)).toEqual(['k-text', 'k-wait', 'k-new']);
  // Served under no model: the reopen line holds until a model comes.
  docs.noteServed('k-text', undefined, true);
  expect(docs.stale(['k-text'], undefined, names)).toEqual([]);
  expect(docs.stale(['k-text'], m1, names)).toEqual(['k-text']);
});

test('GitDocTable.changed refreshes every open document and starts over when the model changes or goes', () => {
  const docs = new GitDocTable<object>(1);
  const m1 = {};
  const names = () => true;
  expect(docs.changed([], m1, names)).toEqual([]);
  docs.remember('a', { oid: oid(1), plainRel: 'a.txt' });
  docs.noteServed('a', m1, true);
  // 'b' pushes 'a' out of the table while its tab still shows a's plaintext.
  docs.remember('b', { oid: oid(2), plainRel: 'b.txt' });
  docs.noteServed('b', m1, true);
  expect(docs.target('a')).toBeUndefined();
  // Same model: stable views stay, and an unknown URI has nothing new to show.
  expect(docs.changed(['a', 'b'], m1, names)).toEqual([]);
  // Session over: every open sbuild-git document is asked again, known or not, and the table is emptied.
  expect(docs.changed(['a', 'b', 'restored-tab'], undefined, names)).toEqual(['a', 'b', 'restored-tab']);
  expect(docs.target('b')).toBeUndefined();
  // Nothing new under no model; a new session's model asks every open document again.
  expect(docs.changed(['a'], undefined, names)).toEqual([]);
  docs.remember('c', { oid: oid(3), plainRel: 'c.txt' });
  const m2 = {};
  expect(docs.changed(['a', 'c'], m2, names)).toEqual(['a', 'c']);
  expect(docs.target('c')).toBeUndefined();
});

test('GitDocTable.remember says when a URI is new, so a still-open tab can be asked to read it again', () => {
  const docs = new GitDocTable<object>();
  const m1 = {};
  docs.changed([], m1, () => true);
  expect(docs.remember('a', { oid: oid(1), plainRel: 'a.txt' })).toBe(true);
  expect(docs.remember('a', { oid: oid(1), plainRel: 'a.txt' })).toBe(false);
  // After the session ends the same URI, opened again from the list, is new again.
  docs.changed(['a'], undefined, () => true);
  expect(docs.remember('a', { oid: oid(1), plainRel: 'a.txt' })).toBe(true);
});

test('GitDocTable never drops a URI that is open in a tab, and goes over its limit when all are open', () => {
  const docs = new GitDocTable<object>(2);
  const open = new Set<string>();
  const isOpen = (key: string) => open.has(key);
  docs.remember('a', { oid: oid(1), plainRel: 'a#1.txt' }, isOpen);
  docs.remember('b', { oid: oid(2), plainRel: 'b.txt' }, isOpen);
  open.add('a');
  // Full, and the oldest is open: the next-oldest closed one goes. A URI is never parsed back, so a dropped open
  // tab could only show the "reopen" line.
  docs.remember('c', { oid: oid(3), plainRel: 'c.txt' }, isOpen);
  expect(docs.target('a')).toEqual({ oid: oid(1), plainRel: 'a#1.txt' });
  expect(docs.target('b')).toBeUndefined();
  expect(docs.target('c')).toEqual({ oid: oid(3), plainRel: 'c.txt' });
  // Every other key open: nothing goes, not even the one just added; the open tabs bound the table.
  open.add('c');
  docs.remember('d', { oid: oid(4), plainRel: 'd.txt' }, isOpen);
  expect(['a', 'c', 'd'].map((key) => docs.target(key)?.plainRel)).toEqual(['a#1.txt', 'c.txt', 'd.txt']);
  // Once tabs close, the next addition trims back to the limit, oldest closed first.
  open.clear();
  docs.remember('e', { oid: oid(5), plainRel: 'e.txt' }, isOpen);
  expect(['a', 'c', 'd', 'e'].map((key) => docs.target(key) !== undefined)).toEqual([false, false, true, true]);
});

test('GitDocTable drops the oldest URIs past its limit', () => {
  const docs = new GitDocTable<object>(2);
  docs.remember('a', { plainRel: 'a' });
  docs.remember('b', { plainRel: 'b' });
  docs.remember('a', { plainRel: 'a' });
  docs.remember('c', { plainRel: 'c' });
  expect(docs.target('b')).toBeUndefined();
  expect(docs.target('a')).toEqual({ plainRel: 'a' });
  expect(docs.target('c')).toEqual({ plainRel: 'c' });
});

// ---- resources -------------------------------------------------------------------------------

test('context values per group', () => {
  const ids = { base: oid(1), ours: oid(2), theirs: oid(3) };
  const values: Array<[GitItem, string]> = [
    [conflict('a', 'UU', ids), 'sbuild.conflict.merge'],
    [conflict('a', 'AA', ids), 'sbuild.conflict.merge'],
    [conflict('a', 'DU', ids), 'sbuild.conflict.oneSide'],
    [conflict('a', 'UD', ids), 'sbuild.conflict.oneSide'],
    [conflict('a', 'AU', ids), 'sbuild.conflict.oneSide'],
    [conflict('a', 'UA', ids), 'sbuild.conflict.oneSide'],
    [conflict('a', 'DD', ids), 'sbuild.conflict.other'],
    [changed('a', 'modified', oid(1)), 'sbuild.change'],
    [changed('a', 'added'), 'sbuild.change'],
    [changed('a', 'deleted', oid(1)), 'sbuild.change'],
    [staged('a', 'modified', { head: oid(1), index: oid(2) }), 'sbuild.staged'],
    [staged('a', 'added', { index: oid(2) }), 'sbuild.staged'],
    [staged('a', 'deleted', { head: oid(1) }), 'sbuild.staged'],
    [untracked('a'), 'sbuild.untracked'],
  ];
  for (const [item, value] of values) expect(contextValueOf(item)).toBe(value);
});

test('tooltipOf names the change or the conflict code', () => {
  expect(tooltipOf(changed('a', 'modified', oid(1)))).toBe('고침');
  expect(tooltipOf(changed('a', 'added'))).toBe('새 파일');
  expect(tooltipOf(changed('a', 'deleted', oid(1)))).toBe('지움');
  expect(tooltipOf(untracked('a'))).toBe('추적하지 않음');
  expect(tooltipOf(conflict('a', 'UD', { base: oid(1), ours: oid(2) }))).toBe('충돌(UD)');
  // Staged rows say so; a staged exec-bit change says that too (design 5.2).
  expect(tooltipOf(staged('a', 'modified', { head: oid(1), index: oid(2) }))).toBe('스테이징됨: 고침');
  expect(tooltipOf(staged('a', 'added', { index: oid(2) }))).toBe('스테이징됨: 새 파일');
  expect(tooltipOf(staged('a', 'deleted', { head: oid(1) }))).toBe('스테이징됨: 지움');
  expect(tooltipOf(staged('run.sh', 'modified', { head: oid(1), index: oid(1), indexMode: X }))).toBe('스테이징됨: 고침, 실행 비트 바뀜');
  // Content and mode both changed: a plain staged edit (design 5.2 names the same blob only).
  expect(tooltipOf(staged('run.sh', 'modified', { head: oid(1), index: oid(2), indexMode: X }))).toBe('스테이징됨: 고침');
  // Not staged: the status has no work-tree mode, so no exec-bit tooltip.
  expect(tooltipOf(changed('run.sh', 'modified', oid(1)))).toBe('고침');
});

test('the groups are conflicts, staged, changes and untracked in that order', () => {
  expect(GIT_GROUPS).toEqual([
    { id: 'conflicts', label: '병합 충돌' },
    { id: 'staged', label: '스테이징된 변경' },
    { id: 'changes', label: '변경' },
    { id: 'untracked', label: '추적하지 않음' },
  ]);
  expect(OPEN_ORDER).toEqual(['changes', 'staged', 'untracked', 'conflicts']);
});

test('open plans follow the design table', () => {
  // Staged: HEAD against the index.
  expect(openPlan(staged('src/a b.ts', 'modified', { head: oid(1), index: oid(2) }))).toEqual({
    kind: 'diff',
    left: oid(1),
    leftPath: 'src/a b.ts',
    right: { oid: oid(2), path: 'src/a b.ts' },
    title: 'src/a b.ts (HEAD ↔ 인덱스)',
  });
  expect(openPlan(staged('new.ts', 'added', { index: oid(3) }))).toEqual({
    kind: 'diff',
    left: undefined,
    leftPath: 'new.ts',
    right: { oid: oid(3), path: 'new.ts' },
    title: 'new.ts (HEAD ↔ 인덱스)',
  });
  expect(openPlan(staged('gone.ts', 'deleted', { head: oid(4) }))).toEqual({
    kind: 'diff',
    left: oid(4),
    leftPath: 'gone.ts',
    right: { path: 'gone.ts' },
    title: 'gone.ts (HEAD ↔ 인덱스)',
  });
  // Changes: the index against the workspace file.
  const mm: GitItem = { group: 'changes', plainRel: 'm.ts', repoRel: 'e/m.ts', change: 'modified', head: oid(1), headMode: F, index: oid(2), indexMode: F };
  expect(openPlan(mm)).toEqual({ kind: 'diff', left: oid(2), leftPath: 'm.ts', right: 'workspace', title: 'm.ts (인덱스 ↔ 작업 공간)' });
  expect(openPlan(changed('gone.ts', 'deleted', oid(5)))).toEqual({
    kind: 'diff',
    left: oid(5),
    leftPath: 'gone.ts',
    right: { path: 'gone.ts' },
    title: 'gone.ts (인덱스 ↔ 작업 공간)',
  });
  // An intent-to-add file, untracked files and conflicts open as the file.
  expect(openPlan(changed('new.ts', 'added'))).toEqual({ kind: 'file' });
  expect(openPlan(untracked('tmp.log'))).toEqual({ kind: 'file' });
  expect(openPlan(conflict('c.ts', 'UU', { base: oid(1), ours: oid(2), theirs: oid(3) }))).toEqual({ kind: 'file' });
});

test('sidesPlan compares ours with theirs under the rebase-neutral names', () => {
  expect(sidesPlan(conflict('c.ts', 'UU', { base: oid(1), ours: oid(2), theirs: oid(3) }))).toEqual({
    left: oid(2),
    right: oid(3),
    title: 'c.ts (현재(HEAD) ↔ 들어오는 변경)',
  });
  expect(sidesPlan(conflict('c.ts', 'DU', { base: oid(1), theirs: oid(3) }))).toEqual({
    left: undefined,
    right: oid(3),
    title: 'c.ts (현재(HEAD) ↔ 들어오는 변경)',
  });
  expect(sidesPlan(conflict('c.ts', 'DD', { base: oid(1) }))).toBeUndefined();
  expect(sidesPlan(changed('a.ts', 'modified', oid(1)))).toBeUndefined();
  expect(sidesPlan(undefined)).toBeUndefined();
});

test('quick diff original is the index blob, none for a fully staged file', () => {
  const mm: GitItem = { group: 'changes', plainRel: 'a', repoRel: 'e/a', change: 'modified', head: oid(1), headMode: F, index: oid(2), indexMode: F };
  expect(originalOf(mm)).toEqual({ oid: oid(2), plainRel: 'a' });
  expect(originalOf(changed('a', 'modified', oid(1)))).toEqual({ oid: oid(1), plainRel: 'a' });
  expect(originalOf(changed('a', 'deleted', oid(1)))).toBeUndefined();
  expect(originalOf(changed('a', 'added'))).toBeUndefined();
  expect(originalOf(untracked('a'))).toBeUndefined();
  // A staged row has no original: the file in the editor is the index, and git-scm.ts asks for changes and conflicts only.
  expect(originalOf(staged('a', 'modified', { head: oid(1), index: oid(2) }))).toBeUndefined();
  expect(originalOf(conflict('a', 'UU', { base: oid(1), ours: oid(2), theirs: oid(3) }))).toEqual({ oid: oid(2), plainRel: 'a' });
  expect(originalOf(conflict('a', 'DU', { base: oid(1), theirs: oid(3) }))).toBeUndefined();
  expect(originalOf(undefined)).toBeUndefined();
});

const renamed: GitItem = {
  group: 'changes',
  plainRel: 'b.txt',
  repoRel: 'e/b.txt',
  change: 'renamed',
  renamedFrom: { plainRel: 'a.txt', repoRel: 'e/a.txt', base: oid(7), percent: 87 },
};

test('open plan, quick diff original and history target of a renamed item use the old path', () => {
  expect(openPlan(renamed)).toEqual({ kind: 'diff', left: oid(7), leftPath: 'a.txt', right: 'workspace', title: 'b.txt (인덱스 a.txt ↔ 작업 공간)' });
  expect(originalOf(renamed)).toEqual({ oid: oid(7), plainRel: 'a.txt' });
  expect(tooltipOf(renamed)).toBe('이름 바꿈: a.txt → b.txt (비슷함 87%)');
  expect(contextValueOf(renamed)).toBe('sbuild.change');
  // A modified file keeps its own path on both.
  const plan = openPlan(changed('m.txt', 'modified', oid(1)));
  expect(plan.kind === 'diff' && plan.leftPath).toBe('m.txt');
  expect(originalOf(changed('m.txt', 'modified', oid(1)))?.plainRel).toBe('m.txt');
});

test('renamedSource returns the old path of a staged rename that was edited again', () => {
  const stagedPair: GitItem = {
    group: 'staged',
    plainRel: 'b.txt',
    repoRel: 'e/b.txt',
    change: 'renamed',
    index: oid(8),
    indexMode: F,
    renamedFrom: { plainRel: 'a.txt', repoRel: 'e/a.txt', base: oid(7), percent: 100 },
  };
  const edited = changed('b.txt', 'modified', oid(8));
  const items = new Map<string, GitItem>([
    ['staged:b.txt', stagedPair],
    ['changes:b.txt', edited],
    ['changes:c.txt', renamed],
  ]);
  const model = {
    itemFor: (plainRel: string, groups?: readonly string[]) => {
      for (const group of groups ?? OPEN_ORDER) {
        const item = items.get(`${group}:${plainRel}`);
        if (item !== undefined) return item;
      }
      return undefined;
    },
  };
  // The changes row of b.txt is a plain edit: the staged pair names the old path.
  expect(renamedSource(model, 'b.txt')).toBe('a.txt');
  items.set('changes:c.txt', { ...renamed, plainRel: 'c.txt' });
  expect(renamedSource(model, 'c.txt')).toBe('a.txt');
  expect(renamedSource(model, 'none.txt')).toBeUndefined();
});

test('open from the staged row of an MM file compares HEAD with the index', () => {
  const uri = { scheme: 'file', path: '/workspace/m.txt' };
  expect(commandTarget([{ resourceUri: uri, contextValue: 'sbuild.staged' }])).toEqual({ plainRel: 'm.txt', confirmed: false, multiple: false, group: 'staged' });
  expect(commandTarget([{ resourceUri: uri, contextValue: 'sbuild.change' }])?.group).toBe('changes');
  expect(commandTarget([{ resourceUri: uri, contextValue: 'sbuild.untracked' }])?.group).toBe('untracked');
  expect(commandTarget([{ resourceUri: uri, contextValue: 'sbuild.conflict.merge' }])?.group).toBe('conflicts');
  // A file URI: the group from the last argument, with or next to the confirmation.
  expect(commandTarget([uri, { group: 'staged' }])).toEqual({ plainRel: 'm.txt', confirmed: false, multiple: false, group: 'staged' });
  expect(commandTarget([uri, { group: 'changes', confirmed: true }])).toEqual({ plainRel: 'm.txt', confirmed: true, multiple: false, group: 'changes' });
  expect(commandTarget([uri, { group: 'other' }])).toEqual({ plainRel: 'm.txt', confirmed: false, multiple: false });
  expect(commandTarget([uri])).toEqual({ plainRel: 'm.txt', confirmed: false, multiple: false });
  const plan = openPlan(staged('m.txt', 'modified', { head: oid(1), index: oid(2) }));
  expect(plan).toMatchObject({ left: oid(1), right: { oid: oid(2), path: 'm.txt' }, title: 'm.txt (HEAD ↔ 인덱스)' });
});

// ---- command arguments -----------------------------------------------------------------------

test("commandTargets keeps each selected resource's group", () => {
  const a = { scheme: 'file', path: '/workspace/a.txt' };
  const b = { scheme: 'file', path: '/workspace/b.txt' };
  // The editor passes each selected resource state (and the clicked one again); an array is spread one level.
  expect(
    commandTargets([{ resourceUri: a, contextValue: 'sbuild.change' }, { resourceUri: b, contextValue: 'sbuild.untracked' }], STAGE_FALLBACK),
  ).toEqual([
    { plainRel: 'a.txt', groups: ['changes'] },
    { plainRel: 'b.txt', groups: ['untracked'] },
  ]);
  expect(
    commandTargets(
      [{ resourceUri: a, contextValue: 'sbuild.change' }, [{ resourceUri: a, contextValue: 'sbuild.change' }, { resourceUri: b, contextValue: 'sbuild.staged' }]],
      STAGE_FALLBACK,
    ),
  ).toEqual([
    { plainRel: 'a.txt', groups: ['changes'] },
    { plainRel: 'b.txt', groups: ['staged'] },
  ]);
  // A file URI takes the last argument's group, else the command's own order.
  expect(commandTargets([a, { group: 'untracked' }], STAGE_FALLBACK)).toEqual([{ plainRel: 'a.txt', groups: ['untracked'] }]);
  expect(commandTargets([a, b], STAGE_FALLBACK)).toEqual([
    { plainRel: 'a.txt', groups: ['changes', 'untracked'] },
    { plainRel: 'b.txt', groups: ['changes', 'untracked'] },
  ]);
  expect(commandTargets([a, { group: 'nope' }], UNSTAGE_FALLBACK)).toEqual([{ plainRel: 'a.txt', groups: ['staged'] }]);
  // A resource state without a known context value takes the command's order too; anything else is no target.
  expect(commandTargets([{ resourceUri: a }], UNSTAGE_FALLBACK)).toEqual([{ plainRel: 'a.txt', groups: ['staged'] }]);
  expect(commandTargets([undefined, '/workspace/a.txt', { scheme: 'file', path: '/repo/a.txt' }, [[a]]], STAGE_FALLBACK)).toEqual([]);
  expect(STAGE_FALLBACK).toEqual(['changes', 'untracked']);
  expect(UNSTAGE_FALLBACK).toEqual(['staged']);
});

test('a file URI without a group unstages the staged item of an MM file', () => {
  const uri = { scheme: 'file', path: '/workspace/m.txt' };
  const items = new Map<string, GitItem>([
    ['staged:m.txt', staged('m.txt', 'modified', { head: oid(1), index: oid(2) })],
    ['changes:m.txt', { ...changed('m.txt', 'modified', oid(2)), head: oid(1) }],
  ]);
  const itemFor = (plainRel: string, groups: readonly string[]) => {
    for (const group of groups) {
      const item = items.get(`${group}:${plainRel}`);
      if (item !== undefined) return item;
    }
    return undefined;
  };
  const [unstage] = commandTargets([uri], UNSTAGE_FALLBACK);
  expect(itemFor('m.txt', unstage!.groups)?.group).toBe('staged');
  const [stage] = commandTargets([uri], STAGE_FALLBACK);
  expect(itemFor('m.txt', stage!.groups)?.group).toBe('changes');
});

test('commandGroup reads a group header argument', () => {
  expect(commandGroup([{ id: 'changes', label: '변경', resourceStates: [] }])).toBe('changes');
  expect(commandGroup([{ id: 'staged' }])).toBe('staged');
  expect(commandGroup([{ id: 'other' }])).toBeUndefined();
  expect(commandGroup([])).toBeUndefined();
  expect(commandGroup(['changes'])).toBeUndefined();
});

test('the box is emptied only after a commit of the very text it still holds', () => {
  const committed = { result: 'committed', commit: oid(1), detached: false } as const;
  expect(clearsCommitBox(committed, { fromHarness: false, sent: 'msg', boxNow: 'msg' })).toBe(true);
  // Typed meanwhile, a failed commit, or a message from the harness: the box stays.
  expect(clearsCommitBox(committed, { fromHarness: false, sent: 'msg', boxNow: 'msg and more' })).toBe(false);
  expect(clearsCommitBox({ result: 'changed' }, { fromHarness: false, sent: 'msg', boxNow: 'msg' })).toBe(false);
  // Not known yet whether it was committed: the message is kept.
  expect(clearsCommitBox({ result: 'still-running' }, { fromHarness: false, sent: 'msg', boxNow: 'msg' })).toBe(false);
  expect(clearsCommitBox(committed, { fromHarness: true, sent: 'msg', boxNow: 'msg' })).toBe(false);
});

test('the commit box: its placeholder, the operation context key and the harness message', () => {
  expect(commitPlaceholder('none')).toBe('메시지(커밋 단추나 Ctrl+Enter로 커밋)');
  expect(commitPlaceholder('merge')).toBe('병합 커밋 메시지(비우면 git의 기본 메시지, 커밋 단추나 Ctrl+Enter)');
  expect(operationContext({ available: true, operation: 'none' })).toBe('none');
  expect(operationContext({ available: true, operation: 'merge' })).toBe('merge');
  for (const operation of ['rebase', 'cherry-pick', 'revert'] as const) expect(operationContext({ available: true, operation })).toBe('other');
  // No usable state: nothing can be written, like an operation in progress.
  expect(operationContext({ available: false, operation: 'none' })).toBe('other');
  expect(operationContext(undefined)).toBe('other');
  expect(commitMessageArg([{ message: 'm' }])).toBe('m');
  expect(commitMessageArg([{ message: 3 }])).toBeUndefined();
  expect(commitMessageArg([])).toBeUndefined();
  expect(GIT_WRITE_COMMANDS).toEqual({
    stage: 'sbuild.git.stage',
    unstage: 'sbuild.git.unstage',
    stageAll: 'sbuild.git.stageAll',
    unstageAll: 'sbuild.git.unstageAll',
    commit: 'sbuild.git.commit',
  });
});

test('commandTarget reads a resource state or a /workspace file URI, and { confirmed: true } second', () => {
  const uri = { scheme: 'file', path: '/workspace/dir/a#b?c%d.txt' };
  const other = { scheme: 'file', path: '/workspace/other.txt' };
  expect(commandTarget([uri])).toEqual({ plainRel: 'dir/a#b?c%d.txt', confirmed: false, multiple: false });
  expect(commandTarget([{ resourceUri: uri }])).toEqual({ plainRel: 'dir/a#b?c%d.txt', confirmed: false, multiple: false });
  expect(commandTarget([uri, { confirmed: true }])).toEqual({ plainRel: 'dir/a#b?c%d.txt', confirmed: true, multiple: false });
  // Multi-select passes every selected resource state: the first is used, the rest are no confirmation but are noted.
  expect(commandTarget([{ resourceUri: uri }, { resourceUri: other, confirmed: true }])).toEqual({
    plainRel: 'dir/a#b?c%d.txt',
    confirmed: false,
    multiple: true,
  });
  expect(commandTarget([{ resourceUri: uri }, { confirmed: true }, { resourceUri: other }])).toEqual({
    plainRel: 'dir/a#b?c%d.txt',
    confirmed: true,
    multiple: true,
  });
  expect(commandTarget([uri, { confirmed: 'yes' }])?.confirmed).toBe(false);
  expect(MULTIPLE_NOTICE).toBe('SchrodingerBuild: 여러 항목을 골랐습니다. 첫 항목만 처리했습니다.');

  expect(commandTarget([])).toBeUndefined();
  expect(commandTarget([undefined])).toBeUndefined();
  expect(commandTarget(['/workspace/a.txt'])).toBeUndefined();
  expect(commandTarget([{ scheme: 'sbuild-git', path: '/workspace/a.txt' }])).toBeUndefined();
  expect(commandTarget([{ scheme: 'file', path: '/repo/a.txt' }])).toBeUndefined();
  expect(commandTarget([{ scheme: 'file', path: '/workspace' }])).toBeUndefined();
  expect(commandTarget([{ scheme: 'file', path: '/workspace/../etc/passwd' }])).toBeUndefined();
  expect(commandTarget([{ resourceUri: 'file:///workspace/a.txt' }])).toBeUndefined();
});

// ---- notices ---------------------------------------------------------------------------------

test('mergeNotice has a line for every refusal and none for written or not-applicable', () => {
  const p = 'src/a b.ts';
  const lines: Array<[MergeAction, string | undefined]> = [
    ['written', undefined],
    ['not-applicable', undefined],
    ['stale', `SchrodingerBuild: ${p}의 저장소 파일이 병합 기준과 달라 충돌 표시를 쓰지 않았습니다. 목록이 다시 읽힌 뒤 다시 하세요.`],
    [
      'edited',
      `SchrodingerBuild: ${p}는 작업 공간에서 바뀐 내용이 아직 저장소에 반영되지 않아 충돌 표시로 덮지 않았습니다. 잠시 뒤 다시 하세요.`,
    ],
    ['unsaved', `SchrodingerBuild: ${p}에 저장하지 않은 내용이 있습니다. 저장한 뒤 다시 하세요.`],
    ['binary', `SchrodingerBuild: ${p}는 텍스트가 아니거나 너무 크거나 복잡해 자동으로 합치지 않습니다. '양쪽 비교'를 보고 직접 고치세요.`],
    ['too-large', `SchrodingerBuild: ${p}는 텍스트가 아니거나 너무 크거나 복잡해 자동으로 합치지 않습니다. '양쪽 비교'를 보고 직접 고치세요.`],
    ['too-complex', `SchrodingerBuild: ${p}는 텍스트가 아니거나 너무 크거나 복잡해 자동으로 합치지 않습니다. '양쪽 비교'를 보고 직접 고치세요.`],
    ['waiting-keys', `SchrodingerBuild: ${p}의 옛 키 판을 받는 중입니다. 잠시 뒤 다시 하세요.`],
    ['unreadable', `SchrodingerBuild: ${p}의 한쪽을 읽을 수 없어 합치지 않습니다.`],
    ['failed', `SchrodingerBuild: ${p}를 충돌 표시로 합치지 못했습니다. 잠시 뒤 다시 하세요.`],
  ];
  for (const [action, line] of lines) expect(mergeNotice(action, p)).toBe(line);
});

test('resolveNotices reports unsettled and refused counts, and one line for an error', () => {
  const counts = (c: Partial<{ resolved: number; failed: number; refused: number; unsettled: number }>): ResolveOutcome => ({
    resolved: 0,
    failed: 0,
    refused: 0,
    unsettled: 0,
    ...c,
  });
  expect(resolveNotices(counts({ resolved: 1 }))).toEqual([]);
  // `failed` is only ever the host's count (GitModel counts a local settle failure as unsettled), and the UI
  // extension reports every host call itself (gitMarkResolveFailed).
  expect(resolveNotices(counts({ failed: 2 }))).toEqual([]);
  // A settle that failed in the container, with the host never called, still gets a line.
  expect(resolveNotices(counts({ unsettled: 1 }))).toEqual([
    'SchrodingerBuild: 1개는 저장소에 아직 반영되지 않아 해결됨으로 표시하지 않았습니다.',
  ]);
  expect(resolveNotices(counts({ unsettled: 2, refused: 1 }))).toEqual([
    'SchrodingerBuild: 2개는 저장소에 아직 반영되지 않아 해결됨으로 표시하지 않았습니다.',
    'SchrodingerBuild: 1개는 더 이상 충돌 항목이 아니어서 건너뛰었습니다.',
  ]);
  for (const error of ['no-session', 'busy', 'failed'] as const) {
    expect(resolveNotices({ error })).toEqual(['SchrodingerBuild: 해결됨으로 표시하지 못했습니다. 잠시 뒤 다시 하세요.']);
  }
  // Not a failure, and the host has said it.
  expect(resolveNotices({ error: 'still-running' })).toEqual([]);
});

// ---- resolve flow ----------------------------------------------------------------------------

const RESOLVED: ResolveOutcome = { resolved: 1, failed: 0, refused: 0, unsettled: 0 };
const UNSAVED_LINE = 'SchrodingerBuild: p.txt에 저장하지 않은 내용이 있습니다. 저장한 뒤 다시 하세요.';

/** A flow whose editor is dirty while `dirty` says so; every step is recorded in `calls`. */
function fakeFlow(
  opts: {
    dirty?: () => boolean;
    save?: () => Promise<boolean>;
    confirm?: () => Promise<boolean>;
    live?: () => boolean;
    outcome?: ResolveOutcome;
  } = {},
) {
  const calls: string[] = [];
  const lines: string[] = [];
  const run = vi.fn(async () => {
    calls.push('run');
    return opts.outcome ?? RESOLVED;
  });
  const flow: ResolveFlow = {
    isDirty: () => opts.dirty?.() ?? false,
    save: async () => {
      calls.push('save');
      return (opts.save ?? (async () => true))();
    },
    live: () => opts.live?.() ?? true,
    run,
    notify: (line) => lines.push(line),
  };
  if (opts.confirm !== undefined) {
    const confirm = opts.confirm;
    flow.confirm = async () => {
      calls.push('confirm');
      return confirm();
    };
  }
  return { flow, run, calls, lines };
}

test('runResolve runs straight away for a clean editor and reports the outcome', async () => {
  const clean = fakeFlow();
  expect(await runResolve('p.txt', clean.flow)).toEqual(RESOLVED);
  expect(clean.calls).toEqual(['run']);
  expect(clean.lines).toEqual([]);

  const partly = fakeFlow({ outcome: { resolved: 0, failed: 0, refused: 1, unsettled: 2 } });
  await runResolve('p.txt', partly.flow);
  expect(partly.lines).toEqual([
    'SchrodingerBuild: 2개는 저장소에 아직 반영되지 않아 해결됨으로 표시하지 않았습니다.',
    'SchrodingerBuild: 1개는 더 이상 충돌 항목이 아니어서 건너뛰었습니다.',
  ]);
  const failing = fakeFlow({ outcome: { error: 'busy' } });
  expect(await runResolve('p.txt', failing.flow)).toEqual({ error: 'busy' });
  expect(failing.lines).toEqual(['SchrodingerBuild: 해결됨으로 표시하지 못했습니다. 잠시 뒤 다시 하세요.']);
});

test('runResolve saves a dirty editor before the question and aborts when it cannot', async () => {
  let dirty = true;
  const saved = fakeFlow({
    dirty: () => dirty,
    save: async () => {
      dirty = false;
      return true;
    },
    confirm: async () => true,
  });
  expect(await runResolve('p.txt', saved.flow)).toEqual(RESOLVED);
  // Saved first, so the marker check behind the question reads what the editor showed.
  expect(saved.calls).toEqual(['save', 'confirm', 'run']);

  for (const save of [async () => false, async () => Promise.reject(new Error('/workspace/p.txt')), async () => true]) {
    // Refused, failed, or reported as saved while the editor stays dirty.
    const stuck = fakeFlow({ dirty: () => true, save, confirm: async () => true });
    expect(await runResolve('p.txt', stuck.flow)).toEqual({ error: 'failed' });
    expect(stuck.calls).toEqual(['save']);
    expect(stuck.run).not.toHaveBeenCalled();
    expect(stuck.lines).toEqual([UNSAVED_LINE]);
  }
});

test('runResolve aborts when the editor turns dirty again while the question is open', async () => {
  let dirty = false;
  const typed = fakeFlow({
    dirty: () => dirty,
    confirm: async () => {
      dirty = true;
      return true;
    },
  });
  expect(await runResolve('p.txt', typed.flow)).toEqual({ error: 'failed' });
  expect(typed.calls).toEqual(['confirm']);
  expect(typed.lines).toEqual([UNSAVED_LINE]);

  // Without a question ({ confirmed: true }) the check still follows the save.
  // Dirty, saved clean, then dirty again before the run.
  const dirtyChecks = [true, false, true];
  const confirmed = fakeFlow({ dirty: () => dirtyChecks.shift() ?? true });
  expect(await runResolve('p.txt', confirmed.flow)).toEqual({ error: 'failed' });
  expect(confirmed.calls).toEqual(['save']);
  expect(confirmed.run).not.toHaveBeenCalled();
  expect(confirmed.lines).toEqual([UNSAVED_LINE]);
});

test('runResolve does nothing when the question is declined or the session changed', async () => {
  for (const confirm of [async () => false, async () => Promise.reject(new Error('dialog'))]) {
    const declined = fakeFlow({ confirm });
    expect(await runResolve('p.txt', declined.flow)).toEqual({ resolved: 0, failed: 0, refused: 0, unsettled: 0 });
    expect(declined.run).not.toHaveBeenCalled();
    expect(declined.lines).toEqual([]);
  }
  let live = true;
  const ended = fakeFlow({
    live: () => live,
    confirm: async () => {
      live = false;
      return true;
    },
  });
  expect(await runResolve('p.txt', ended.flow)).toEqual({ error: 'failed' });
  expect(ended.run).not.toHaveBeenCalled();
  expect(ended.lines).toEqual([]);

  const throwing = fakeFlow();
  throwing.run.mockRejectedValueOnce(new Error('/workspace/p.txt'));
  expect(await runResolve('p.txt', throwing.flow)).toEqual({ error: 'failed' });
  expect(throwing.lines).toEqual(['SchrodingerBuild: 해결됨으로 표시하지 못했습니다. 잠시 뒤 다시 하세요.']);
});

test('the prompts carry the path and their buttons', () => {
  expect(markersPrompt('a b.txt')).toBe('SchrodingerBuild: a b.txt에 충돌 표시가 남아 있습니다. 그래도 해결됨으로 표시할까요?');
  expect(MARK_BUTTON).toBe('표시');
  expect(deletePrompt('a b.txt')).toBe('SchrodingerBuild: a b.txt를 지우고 해결됨으로 표시할까요?');
  expect(DELETE_BUTTON).toBe('지우기');
});

const status = (
  s: Partial<{
    available: boolean;
    reason: GitUnavailableReason;
    truncated: boolean;
    unreadable: number;
    pairSkipped: 'cap' | 'unreadable';
    stagedPairSkipped: 'cap' | 'unreadable';
  }>,
) => ({
  available: true,
  truncated: false,
  unreadable: 0,
  ...s,
});

test('StatusNotices shows each unavailable reason once per session', () => {
  const notices = new StatusNotices<object>();
  const s1 = {};
  const s2 = {};
  // Before the first state: unavailable without a reason.
  expect(notices.next(s1, status({ available: false }))).toEqual([]);
  expect(notices.next(s1, status({ available: false, reason: 'git-too-old' }))).toEqual([
    'SchrodingerBuild: 호스트 git이 2.41보다 낮아 평문 비교·병합을 쓰지 않습니다.',
  ]);
  expect(notices.next(s1, status({ available: false, reason: 'git-too-old' }))).toEqual([]);
  expect(notices.next(s1, status({ available: false, reason: 'failed' }))).toEqual([
    'SchrodingerBuild: 호스트 git 상태를 읽지 못했습니다. 저장소가 바뀌면 다시 읽습니다.',
  ]);
  expect(notices.next(s1, status({ available: false, reason: 'failed' }))).toEqual([]);
  // No session: nothing, and the next session starts over.
  expect(notices.next(undefined, undefined)).toEqual([]);
  expect(notices.next(s2, status({ available: false, reason: 'failed' }))).toEqual([
    'SchrodingerBuild: 호스트 git 상태를 읽지 못했습니다. 저장소가 바뀌면 다시 읽습니다.',
  ]);
  const lines: Array<[GitUnavailableReason, string]> = [
    ['no-git', 'SchrodingerBuild: 호스트에서 git을 찾지 못해 평문 비교·병합을 쓰지 않습니다.'],
    ['not-a-repo', 'SchrodingerBuild: 클론이 git 저장소의 맨 위가 아니라 평문 비교·병합을 쓰지 않습니다.'],
    ['hooks-folder', 'SchrodingerBuild: 호스트의 빈 훅 폴더가 비어 있지 않아 평문 비교·병합을 쓰지 않습니다.'],
  ];
  for (const [reason, line] of lines) expect(notices.next(s2, status({ available: false, reason }))).toEqual([line]);
});

test('StatusNotices shows undecryptable names when the count changes and truncation when it starts', () => {
  const notices = new StatusNotices<object>();
  const s = {};
  expect(notices.next(s, status({ unreadable: 2 }))).toEqual(['SchrodingerBuild: 이름을 풀지 못한 git 항목 2개는 목록에 넣지 않았습니다.']);
  // The same count again (a re-read after a save, or a key change): no repeat.
  expect(notices.next(s, status({ unreadable: 2 }))).toEqual([]);
  expect(notices.next(s, status({ unreadable: 3 }))).toEqual(['SchrodingerBuild: 이름을 풀지 못한 git 항목 3개는 목록에 넣지 않았습니다.']);
  expect(notices.next(s, status({ unreadable: 0 }))).toEqual([]);
  expect(notices.next(s, status({ unreadable: 3 }))).toEqual(['SchrodingerBuild: 이름을 풀지 못한 git 항목 3개는 목록에 넣지 않았습니다.']);

  expect(notices.next(s, status({ unreadable: 3, truncated: true }))).toEqual(['SchrodingerBuild: 바뀐 파일이 1만 개를 넘어 일부만 보입니다.']);
  expect(notices.next(s, status({ unreadable: 3, truncated: true }))).toEqual([]);
  expect(notices.next(s, status({ unreadable: 3 }))).toEqual([]);
  expect(notices.next(s, status({ unreadable: 3, truncated: true }))).toEqual(['SchrodingerBuild: 바뀐 파일이 1만 개를 넘어 일부만 보입니다.']);
});

test('the pair notice shows once per reason per session', () => {
  expect(PAIR_NOTICE).toEqual({
    cap: 'SchrodingerBuild: 바뀐 파일이 많아 이름 바꿈을 일부만 찾았습니다.',
    unreadable: 'SchrodingerBuild: 읽지 못한 파일이 있어 이름 바꿈을 일부만 찾았습니다.',
  });
  const notices = new StatusNotices<object>();
  const s = {};
  expect(notices.next(s, status({ pairSkipped: 'cap' }))).toEqual([PAIR_NOTICE.cap]);
  // The staged group's reason counts toward the same once-per-reason rule.
  expect(notices.next(s, status({ stagedPairSkipped: 'cap' }))).toEqual([]);
  expect(notices.next(s, status({ pairSkipped: 'cap' }))).toEqual([]);
  expect(notices.next(s, status({}))).toEqual([]);
  expect(notices.next(s, status({ pairSkipped: 'cap' }))).toEqual([]);
  expect(notices.next(s, status({ pairSkipped: 'unreadable' }))).toEqual([PAIR_NOTICE.unreadable]);
  expect(notices.next(s, status({ pairSkipped: 'unreadable' }))).toEqual([]);
  // A new session shows them again.
  expect(notices.next({}, status({ pairSkipped: 'cap' }))).toEqual([PAIR_NOTICE.cap]);
  // Each group has its own reason (M11 design 5.6): a staged reason shows, and two reasons show both, once each.
  const staged = new StatusNotices<object>();
  expect(staged.next(s, status({ stagedPairSkipped: 'unreadable' }))).toEqual([PAIR_NOTICE.unreadable]);
  expect(staged.next(s, status({ pairSkipped: 'unreadable' }))).toEqual([]);
  const both = new StatusNotices<object>();
  expect(both.next(s, status({ pairSkipped: 'unreadable', stagedPairSkipped: 'cap' }))).toEqual([PAIR_NOTICE.unreadable, PAIR_NOTICE.cap]);
  expect(both.next(s, status({ pairSkipped: 'cap', stagedPairSkipped: 'cap' }))).toEqual([]);
});

// ---- manifest --------------------------------------------------------------------------------

interface Manifest {
  version: string;
  contributes: {
    commands: Array<{ command: string; title: string }>;
    menus: Record<string, Array<{ command: string; when: string }>>;
  };
}

const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as Manifest;

test('the six git commands are contributed with their titles and hidden from the palette', () => {
  const titles: Record<string, string> = {
    [GIT_COMMANDS.open]: '변경 열기',
    [GIT_COMMANDS.merge]: '충돌 표시로 합치기',
    [GIT_COMMANDS.compareSides]: '양쪽 비교',
    [GIT_COMMANDS.markResolved]: '해결됨으로 표시',
    [GIT_COMMANDS.keepRemaining]: '남은 쪽 그대로 두기',
    [GIT_COMMANDS.deleteFile]: '지우기',
  };
  expect(Object.values(GIT_COMMANDS).sort()).toEqual(
    ['sbuild.git.open', 'sbuild.git.merge', 'sbuild.git.compareSides', 'sbuild.git.markResolved', 'sbuild.git.keepRemaining', 'sbuild.git.deleteFile'].sort(),
  );
  for (const [command, title] of Object.entries(titles)) {
    expect(manifest.contributes.commands.find((c) => c.command === command)?.title).toBe(title);
  }
  // Every contributed command stays out of the command palette, but the four history commands a user calls (M9 design 5.5).
  const hidden = new Map(manifest.contributes.menus.commandPalette.map((m) => [m.command, m.when]));
  const palette = new Set(['sbuild.history.show', 'sbuild.history.file', 'sbuild.history.compare', 'sbuild.history.blame']);
  for (const { command } of manifest.contributes.commands) expect(hidden.get(command), command).toBe(palette.has(command) ? undefined : 'false');
});

test('the resource context menu offers each conflict kind its actions, only in this provider', () => {
  const entries = manifest.contributes.menus['scm/resourceState/context'];
  // M9 adds the file's history for any resource of this provider.
  expect(entries.filter((m) => !m.command.startsWith('sbuild.git.'))).toEqual([{ command: 'sbuild.history.file', when: 'scmProvider == sbuild', group: '2_history@1' }]);
  // M11's write commands have their own test.
  const writes = new Set<string>(Object.values(GIT_WRITE_COMMANDS));
  const menu = entries.filter((m) => m.command.startsWith('sbuild.git.') && !writes.has(m.command));
  const offered = (state: string) =>
    menu
      .filter((m) => m.when === `scmProvider == sbuild && scmResourceState == ${state}`)
      .map((m) => m.command)
      .sort();
  expect(offered('sbuild.conflict.merge')).toEqual([GIT_COMMANDS.merge, GIT_COMMANDS.compareSides, GIT_COMMANDS.markResolved].sort());
  expect(offered('sbuild.conflict.oneSide')).toEqual([GIT_COMMANDS.keepRemaining, GIT_COMMANDS.deleteFile].sort());
  expect(offered('sbuild.conflict.other')).toEqual([GIT_COMMANDS.markResolved]);
  // Nothing else: no entry outside these three states, none for another provider.
  expect(menu).toHaveLength(6);
});

test('the five write commands are contributed, hidden from the palette, with their menus', () => {
  const titles: Record<string, string> = {
    [GIT_WRITE_COMMANDS.stage]: '스테이징',
    [GIT_WRITE_COMMANDS.unstage]: '스테이징 풀기',
    [GIT_WRITE_COMMANDS.stageAll]: '모두 스테이징',
    [GIT_WRITE_COMMANDS.unstageAll]: '모두 풀기',
    [GIT_WRITE_COMMANDS.commit]: '커밋',
  };
  for (const [command, title] of Object.entries(titles)) {
    expect(manifest.contributes.commands.find((c) => c.command === command)?.title).toBe(title);
  }
  const menus = manifest.contributes.menus as Record<string, Array<{ command: string; when: string; group?: string }>>;
  const of = (menu: string, command: string) => menus[menu]!.filter((m) => m.command === command);
  // Inline + on changes and untracked rows, only at none or merge: a key not set yet hides them too (Grok).
  expect(of('scm/resourceState/context', GIT_WRITE_COMMANDS.stage)).toEqual([
    { command: GIT_WRITE_COMMANDS.stage, when: 'scmProvider == sbuild && scmResourceState =~ /^sbuild\\.(change|untracked)$/ && sbuild.git.operation =~ /^(none|merge)$/', group: 'inline' },
    { command: GIT_WRITE_COMMANDS.stage, when: 'scmProvider == sbuild && scmResourceState =~ /^sbuild\\.(change|untracked)$/ && sbuild.git.operation =~ /^(none|merge)$/', group: '0_write@1' },
  ]);
  // Unstaging only with no operation in progress (not even a merge).
  expect(of('scm/resourceState/context', GIT_WRITE_COMMANDS.unstage)).toEqual([
    { command: GIT_WRITE_COMMANDS.unstage, when: 'scmProvider == sbuild && scmResourceState == sbuild.staged && sbuild.git.operation == none', group: 'inline' },
    { command: GIT_WRITE_COMMANDS.unstage, when: 'scmProvider == sbuild && scmResourceState == sbuild.staged && sbuild.git.operation == none', group: '0_write@1' },
  ]);
  expect(of('scm/resourceGroup/context', GIT_WRITE_COMMANDS.stageAll)).toEqual([
    { command: GIT_WRITE_COMMANDS.stageAll, when: 'scmProvider == sbuild && scmResourceGroup =~ /^(changes|untracked)$/ && sbuild.git.operation =~ /^(none|merge)$/', group: 'inline' },
  ]);
  expect(of('scm/resourceGroup/context', GIT_WRITE_COMMANDS.unstageAll)).toEqual([
    { command: GIT_WRITE_COMMANDS.unstageAll, when: 'scmProvider == sbuild && scmResourceGroup == staged && sbuild.git.operation == none', group: 'inline' },
  ]);
  // The title bar's commit button: Cursor does not take the box's text from a command (S2).
  expect(of('scm/title', GIT_WRITE_COMMANDS.commit)).toEqual([
    { command: GIT_WRITE_COMMANDS.commit, when: 'scmProvider == sbuild && sbuild.git.operation =~ /^(none|merge)$/', group: 'navigation' },
  ]);
});

test('pair notices are told apart from the other status notices', () => {
  expect(isPairNotice(PAIR_NOTICE.cap)).toBe(true);
  expect(isPairNotice(PAIR_NOTICE.unreadable)).toBe(true);
  expect(isPairNotice(TRUNCATED_NOTICE)).toBe(false);
  expect(isPairNotice('SchrodingerBuild: 이름을 풀지 못한 git 항목 1개는 목록에 넣지 않았습니다.')).toBe(false);
});
