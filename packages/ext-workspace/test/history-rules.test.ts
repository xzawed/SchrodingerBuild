import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { type CommitInfo, HISTORY_BOUNDARY_REASONS, WS } from '@sbuild/ext-protocol';
import type { BlameOwner } from '@sbuild/sync';
import { GitDocTable, REOPEN_TEXT, docParts, viewText } from '../src/git-scm-rules.js';
import type { HistoryError } from '../src/history-model.js';
import {
  HISTORY_COMMANDS,
  HISTORY_GONE_TEXT,
  HISTORY_VIEW_ID,
  MAX_COMMIT_VIEW_FILES,
  REMAP_QUIET_MS,
  blameLabel,
  blameRuns,
  bufferLines,
  bufferOwners,
  changesNote,
  commitLabel,
  commitViewRefusal,
  commitViewTitle,
  diffTitle,
  docSource,
  formatWhen,
  headerLabel,
  historyDocText,
  historyErrorText,
  historyQuery,
  historySummary,
  remapDelay,
  sharedLoad,
  shortId,
  treeItemId,
} from '../src/history-rules.js';

const C1 = 'c1'.repeat(20);
const C2 = 'c2'.repeat(20);
const C3 = 'c3'.repeat(20);
const B1 = 'b1'.repeat(20);
const PATH = 'secret/plan for Q3.md';
const SUBJECT = 'Merge the confidential roadmap';

const person = (time: number, tz: string) => ({ name: 'Kim', email: 'kim@example.com', time, tz });
const commit = (id: string, extra: Partial<CommitInfo> = {}): CommitInfo => ({
  id,
  parents: [C3],
  author: person(0, '+0000'),
  committer: person(0, '+0000'),
  subject: SUBJECT,
  body: '',
  messageTruncated: false,
  ...extra,
});
const owned = (c: string): BlameOwner => ({ kind: 'commit', commit: c });
const boundary = (reason: (typeof HISTORY_BOUNDARY_REASONS)[number]): BlameOwner => ({ kind: 'boundary', reason });
const UNCOMMITTED = { kind: 'uncommitted' } as const;

test('the manifest contributes the view and every history command, internal ones hidden', () => {
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as {
    contributes: { commands: Array<{ command: string }>; menus: { commandPalette: Array<{ command: string; when: string }> }; views: { scm: Array<{ id: string }> } };
  };
  const contributed = new Set(manifest.contributes.commands.map((c) => c.command));
  const hidden = new Set(manifest.contributes.menus.commandPalette.filter((m) => m.when === 'false').map((m) => m.command));
  for (const command of [...Object.values(HISTORY_COMMANDS), WS.historySummary]) expect(contributed.has(command), command).toBe(true);
  const palette = [HISTORY_COMMANDS.show, HISTORY_COMMANDS.file, HISTORY_COMMANDS.compare, HISTORY_COMMANDS.blame];
  for (const command of Object.values(HISTORY_COMMANDS)) expect(hidden.has(command), command).toBe(!palette.includes(command as never));
  expect(hidden.has(WS.historySummary)).toBe(true);
  expect(manifest.contributes.views.scm.map((v) => v.id)).toContain(HISTORY_VIEW_ID);
});

test('tree item ids carry no plaintext and do not repeat', () => {
  const ids = [
    treeItemId(1, 'h', 'cmp', 0),
    treeItemId(1, 'c', C1, 0),
    treeItemId(1, 'f', C1, 0),
    treeItemId(1, 'f', C2, 0),
    treeItemId(1, 'm', C1, 1),
    treeItemId(1, 'e', 'cmp', 0),
    treeItemId(2, 'f', C1, 0),
  ];
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) {
    expect(id).not.toContain('secret');
    expect(id).not.toContain('roadmap');
    expect(id).toMatch(/^\d+\/[hcfme]\/[0-9a-z]+\/\d+$/);
  }
  expect(treeItemId(3, 'f', C1, 7)).toBe(`3/f/${C1}/7`);
  // A wrong caller's text never reaches the id.
  expect(treeItemId(1, 'f', 'secret/a.txt', 0)).toBe('1/f/x/0');
  expect(treeItemId(1, 'c', 'roadmap', 2)).toBe('1/c/x/2');
});

test('history queries do not collide with M4 queries', () => {
  const query = historyQuery(C1, B1);
  expect(query).toBe(`h.${C1}.${B1}`);
  expect(query).not.toMatch(/^[0-9a-f]+$/);
  expect(query).not.toBe(docParts(PATH).query);
  expect(docParts(PATH, B1, C1).query).toBe(query);
});

test('two commits with the same blob get two document URIs', () => {
  const one = docParts(PATH, B1, C1);
  const two = docParts(PATH, B1, C2);
  expect(`${one.scheme}:${one.path}?${one.query}`).not.toBe(`${two.scheme}:${two.path}?${two.query}`);
  // M4's documents keep their shape.
  expect(docParts(PATH, B1)).toEqual({ scheme: 'sbuild-git', path: `/${PATH}`, query: B1 });
});

test('M4 document queries still go to the state model', () => {
  expect(docSource({ plainRel: PATH })).toBe('empty');
  expect(docSource({ plainRel: PATH, oid: B1 })).toBe('state');
  expect(docSource({ plainRel: PATH, oid: B1, commit: C1 })).toBe('history');
});

test('formatWhen uses the commit\'s own time zone', () => {
  // 2026-12-16T00:30:00Z
  const t = Date.UTC(2026, 11, 16, 0, 30) / 1000;
  expect(formatWhen(person(t, '+0900'))).toBe('2026-12-16 09:30 (+0900)');
  expect(formatWhen(person(t, '-0230'))).toBe('2026-12-15 22:00 (-0230)');
  expect(formatWhen(person(t, '+0000'))).toBe('2026-12-16 00:30 (+0000)');
});

test('diffTitle names both sides and a missing side', () => {
  expect(diffTitle(PATH, C1, C2)).toBe(`${PATH} (${shortId(C1)} ↔ ${shortId(C2)})`);
  expect(diffTitle(PATH, undefined, C2)).toBe(`${PATH} (없음 ↔ ${shortId(C2)})`);
  expect(diffTitle(PATH, C1)).toBe(`${PATH} (${shortId(C1)} ↔ 없음)`);
  expect(shortId(C1)).toBe(C1.slice(0, 8));
});

test('a whole-commit view is titled by its short id and refused past MAX_COMMIT_VIEW_FILES', () => {
  expect(commitViewTitle(C1)).toBe(`${C1.slice(0, 8)} 커밋의 변경`);
  expect(MAX_COMMIT_VIEW_FILES).toBe(100);
  expect(commitViewRefusal(100)).toBeUndefined();
  const refusal = commitViewRefusal(101);
  expect(refusal).toContain('101');
  expect(refusal).toMatch(/[가-힣]/);
});

test('a merge commit says it is compared with its first parent', () => {
  const plain = commitLabel(commit(C1));
  expect(plain.label).toBe(`${shortId(C1)} ${SUBJECT}`);
  expect(plain.description).not.toContain('병합');
  const merge = commitLabel(commit(C1, { parents: [C2, C3] }));
  expect(merge.description).toContain('병합 — 첫 부모와 비교');
  const tooltip = commitLabel(commit(C1, { body: 'details', messageTruncated: true })).tooltip;
  expect(tooltip).toContain(C1);
  expect(tooltip).toContain('kim@example.com');
  expect(tooltip).toContain('details');
  expect(tooltip).toContain('잘렸');
});

test('a file history opened from a renamed path names both paths', () => {
  expect(headerLabel({ kind: 'file', plainRel: 'a.txt', renamedTo: 'b.txt' })).toBe('파일 기록: a.txt (지금 b.txt)');
  expect(headerLabel({ kind: 'file', plainRel: 'a.txt' })).toBe('파일 기록: a.txt');
});

test('headerLabel says when one of many merge bases is used and when there is none', () => {
  expect(headerLabel({ kind: 'branch', ref: 'refs/heads/main', commit: C1 })).toBe('브랜치 기록: main');
  expect(headerLabel({ kind: 'branch', commit: C1 })).toContain(shortId(C1));
  expect(headerLabel({ kind: 'file', plainRel: PATH })).toBe(`파일 기록: ${PATH}`);
  expect(headerLabel({ kind: 'compare', a: 'main', b: 'feature', mode: 'tips' })).toBe('비교: main ↔ feature');
  expect(headerLabel({ kind: 'compare', a: 'main', b: 'feature', mode: 'since-base', bases: 'one' })).toContain('갈라진 뒤');
  expect(headerLabel({ kind: 'compare', a: 'main', b: 'feature', mode: 'since-base', bases: 'many' })).toContain('공통 조상 여럿 가운데 하나');
  expect(headerLabel({ kind: 'compare', a: 'main', b: 'feature', mode: 'since-base', bases: 'none' })).toContain('공통 조상 없음');
});

test('changesNote reads a shallow boundary, left-out entries and truncation', () => {
  expect(changesNote({ shallow: false, unreadable: 0, skipped: 0, truncated: false })).toBeUndefined();
  expect(changesNote({ shallow: true, unreadable: 0, skipped: 0, truncated: false })).toBe('이전 기록 없음(얕은 클론)');
  const note = changesNote({ shallow: false, unreadable: 3, skipped: 2, truncated: true }) as string;
  expect(note).toContain('3');
  expect(note).toContain('2');
  expect(note).toContain('잘렸');
});

test('blameRuns groups consecutive owners', () => {
  const owners = [owned(C1), owned(C1), UNCOMMITTED, UNCOMMITTED, owned(C2), boundary('gap'), boundary('gap'), boundary('shallow'), owned(C1)];
  expect(blameRuns(owners)).toEqual([
    { start: 0, end: 2, owner: owned(C1) },
    { start: 2, end: 4, owner: UNCOMMITTED },
    { start: 4, end: 5, owner: owned(C2) },
    { start: 5, end: 7, owner: boundary('gap') },
    { start: 7, end: 8, owner: boundary('shallow') },
    { start: 8, end: 9, owner: owned(C1) },
  ]);
  expect(blameRuns([])).toEqual([]);
});

test('blameLabel reads uncommitted and each boundary reason in Korean', () => {
  const t = Date.UTC(2026, 11, 16, 0, 30) / 1000;
  const commits = new Map([[C1, commit(C1, { author: person(t, '+0900') })]]);
  expect(blameLabel(owned(C1), commits)).toBe(`${shortId(C1)} Kim, 2026-12-16`);
  expect(blameLabel(UNCOMMITTED, commits)).toBe('커밋하지 않음');
  const labels = HISTORY_BOUNDARY_REASONS.map((reason) => blameLabel(boundary(reason), commits));
  expect(new Set(labels).size).toBe(HISTORY_BOUNDARY_REASONS.length);
  for (const label of labels) expect(label).toMatch(/^경계 — [가-힣]/);
});

test('buffer lines keep their line ends', () => {
  expect(bufferLines('a\nb\r\nc')).toEqual(['a\n', 'b\r\n', 'c']);
  expect(bufferLines('a\n')).toEqual(['a\n']);
  expect(bufferLines('')).toEqual([]);
  expect(bufferLines('\n\n')).toEqual(['\n', '\n']);
});

test('remap waits for 300 ms of quiet', () => {
  expect(REMAP_QUIET_MS).toBe(300);
  expect(remapDelay(1000, 1000)).toBe(300);
  expect(remapDelay(1000, 1200)).toBe(100);
  expect(remapDelay(1000, 1300)).toBe(0);
  expect(remapDelay(1000, 5000)).toBe(0);
});

test('a read that runs is shared by key, and gone once it settles, failed or not', async () => {
  const pending = new Map<string, Promise<string>>();
  let started = 0;
  let finish: (v: string) => void = () => {};
  const start = () => {
    started++;
    return new Promise<string>((resolve) => {
      finish = resolve;
    });
  };
  const a = sharedLoad(pending, 'c1', start);
  const b = sharedLoad(pending, 'c1', start);
  expect(b).toBe(a);
  expect(started).toBe(1);
  const other = sharedLoad(pending, 'c2', () => Promise.resolve('other'));
  expect(started).toBe(1);
  finish('files');
  expect(await a).toBe('files');
  expect(await other).toBe('other');
  expect(pending.size).toBe(0);
  void sharedLoad(pending, 'c1', start);
  expect(started).toBe(2);
  const failed = sharedLoad(pending, 'c3', () => Promise.reject(new Error('busy')));
  await expect(failed).rejects.toThrow('busy');
  await Promise.resolve();
  expect(pending.has('c3')).toBe(false);
});

test('a workspace file whose HEAD version is unreadable is all boundary, and a new file all uncommitted', () => {
  const buffer = ['a\n', 'b\n', 'c\n'];
  expect(bufferOwners({ noFile: true, owners: [], lines: [] }, buffer)).toEqual([UNCOMMITTED, UNCOMMITTED, UNCOMMITTED]);
  expect(bufferOwners({ noFile: false, whole: 'destroyed', owners: [], lines: [] }, buffer)).toEqual([
    boundary('destroyed'),
    boundary('destroyed'),
    boundary('destroyed'),
  ]);
  // Otherwise the buffer maps onto HEAD's lines: an inserted line is uncommitted, the lines below keep their owners.
  expect(bufferOwners({ noFile: false, owners: [owned(C1), owned(C2)], lines: ['a\n', 'c\n'] }, buffer)).toEqual([owned(C1), UNCOMMITTED, owned(C2)]);
});

test('a gone history document reads HISTORY_GONE_TEXT and an M4 one keeps its text', () => {
  expect(historyDocText({ kind: 'gone' }, false)).toBe(HISTORY_GONE_TEXT);
  expect(viewText({ kind: 'gone' })).not.toBe(HISTORY_GONE_TEXT);
  expect(historyDocText({ kind: 'text', text: 'x' }, false)).toBe('x');
  expect(historyDocText({ kind: 'waiting-keys', version: 2 }, false)).toBe(viewText({ kind: 'waiting-keys', version: 2 }));
});

test('a history document after the session ends reads REOPEN_TEXT', () => {
  // The read finished after the history table was emptied: whatever it found, the document says to reopen it.
  expect(historyDocText({ kind: 'gone' }, true)).toBe(REOPEN_TEXT);
  expect(historyDocText({ kind: 'text', text: 'x' }, true)).toBe(REOPEN_TEXT);
  // And the document table forgets history documents with M4's when the session's model goes.
  const table = new GitDocTable<object>();
  const key = `sbuild-git:/${PATH}?${historyQuery(C1, B1)}`;
  table.remember(key, { plainRel: PATH, oid: B1, commit: C1 });
  expect(table.target(key)).toEqual({ plainRel: PATH, oid: B1, commit: C1 });
  table.changed([key], {}, () => true);
  table.changed([key], undefined, () => true);
  expect(table.target(key)).toBeUndefined();
});

test('every HistoryError has Korean text without a path', () => {
  const errors: HistoryError[] = [
    { error: 'no-session' },
    { error: 'unknown-commit' },
    { error: 'busy' },
    { error: 'failed' },
    { error: 'bad-path' },
    ...(['no-git', 'git-too-old', 'not-a-repo', 'hooks-folder', 'failed', 'partial-clone-old-git'] as const).map((why) => ({ error: 'unavailable' as const, why })),
  ];
  const texts = errors.map(historyErrorText);
  for (const text of texts) {
    expect(text).toMatch(/^SchrodingerBuild: [가-힣]/);
    expect(text).not.toContain('/');
  }
  expect(new Set(texts).size).toBe(texts.length);
});

test('historySummary counts a view and a blame without text', () => {
  expect(historySummary(undefined, undefined)).toEqual({ view: 'none', commits: 0, files: 0, unreadable: 0, more: false, truncated: false });
  const view = { kind: 'compare' as const, commits: 0, files: 4, unreadable: 1, more: false, truncated: true, bases: 'many' as const };
  // C2 is newer than C1; C3 (between them) owns no line, so C1 ranks 1, not 2.
  const owners = [owned(C2), owned(C2), owned(C1), UNCOMMITTED, boundary('gap'), boundary('gap'), owned(C2)];
  const summary = historySummary(view, { owners, walkOrder: [C2, C3, C1], waitingKeys: false });
  expect(summary).toEqual({
    view: 'compare',
    commits: 0,
    files: 4,
    unreadable: 1,
    more: false,
    truncated: true,
    bases: 'many',
    blame: {
      lines: 7,
      uncommitted: 1,
      boundary: 2,
      boundaryReason: 'gap',
      waitingKeys: false,
      runs: [
        [2, 0],
        [1, 1],
        [1, -1],
        [2, -2],
        [1, 0],
      ],
    },
  });
  // Only numbers, booleans and codes.
  expect(JSON.stringify(summary)).not.toMatch(/c1c1|c2c2|Kim|roadmap/);
  expect(historySummary({ kind: 'file', commits: 3, files: 0, unreadable: 0, more: true, truncated: false }, { owners: [], walkOrder: [], waitingKeys: true }).blame).toEqual({
    lines: 0,
    uncommitted: 0,
    boundary: 0,
    waitingKeys: true,
    runs: [],
  });
});
