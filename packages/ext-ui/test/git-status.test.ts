import { expect, test } from 'vitest';
import { parseGitState } from '@sbuild/ext-protocol';
import { conflictStyleFrom, gitSupport, gitVersion, operationFrom, parsePorcelainV2, sameFolder } from '../src/git-status.js';

const Z = '0'.repeat(40);
const id = (c: string) => c.repeat(40);
const A = id('a');
const B = id('b');
const C = id('c');
const D = id('d');

const F = '100644';
const X = '100755';
/** A tracked file whose index matches HEAD: only the work tree differs. */
const wt = (path: string, head: string, unstaged: 'modified' | 'deleted' = 'modified', mode = F) =>
  ({ kind: 'changed', path, head, headMode: mode, index: head, indexMode: mode, unstaged }) as const;

/** `git status --porcelain=v2 -z` output: every record ends with NUL. */
const z = (...records: string[]) => Buffer.from(records.map((r) => `${r}\0`).join(''), 'utf8');

const ordinary = (xy: string, hH: string, hI: string, path: string, modes = '100644 100644 100644') =>
  `1 ${xy} N... ${modes} ${hH} ${hI} ${path}`;
const unmerged = (xy: string, h1: string, h2: string, h3: string, path: string, modes?: string) => {
  const m = (h: string) => (h === Z ? '000000' : '100644');
  return `u ${xy} N... ${modes ?? `${m(h1)} ${m(h2)} ${m(h3)} 100644`} ${h1} ${h2} ${h3} ${path}`;
};

test('parsePorcelainV2 reads ordinary, untracked and unmerged records', () => {
  const out = z(
    ordinary('.M', A, A, 'dir/one'),
    '? two with space',
    unmerged('UU', A, B, C, 'three'),
    unmerged('DU', A, Z, C, 'four'),
    unmerged('UD', A, B, Z, 'five'),
    unmerged('AA', Z, B, C, 'six'),
    unmerged('DD', A, Z, Z, 'seven'),
    unmerged('AU', Z, B, Z, 'eight'),
    unmerged('UA', Z, Z, C, 'nine'),
  );
  const parsed = parsePorcelainV2(out);
  expect(parsed).toEqual({
    skipped: 0,
    truncated: false,
    entries: [
      { kind: 'unmerged', path: 'three', code: 'UU', base: A, ours: B, theirs: C },
      { kind: 'unmerged', path: 'four', code: 'DU', base: A, theirs: C },
      { kind: 'unmerged', path: 'five', code: 'UD', base: A, ours: B },
      { kind: 'unmerged', path: 'six', code: 'AA', ours: B, theirs: C },
      { kind: 'unmerged', path: 'seven', code: 'DD', base: A },
      { kind: 'unmerged', path: 'eight', code: 'AU', ours: B },
      { kind: 'unmerged', path: 'nine', code: 'UA', theirs: C },
      wt('dir/one', A),
      { kind: 'untracked', path: 'two with space' },
    ],
  });
  // What the parser produces is what the container accepts.
  const state = { seq: 1, available: true, operation: 'merge', conflictStyle: 'merge', entries: parsed.entries, truncated: false };
  expect(parseGitState(state)).toEqual(state);
});

test('added, deleted and modified come from the HEAD object and XY', () => {
  const out = z(
    ordinary('A.', Z, A, 'added', '000000 100644 100644'),
    ordinary('AM', Z, A, 'added-modified', '000000 100644 100644'),
    ordinary('AD', Z, A, 'added-then-deleted', '000000 100644 000000'),
    ordinary('.D', B, B, 'deleted-worktree', '100644 100644 000000'),
    ordinary('D.', C, Z, 'deleted-index', '100644 000000 000000'),
    ordinary('M.', A, B, 'modified-index'),
    ordinary('.M', A, A, 'modified-worktree'),
    // The exec bit set in the work tree only (a Linux host): git reports `.M`, never `T` for a regular file.
    ordinary('.M', D, D, 'mode-changed-worktree', '100644 100644 100755'),
  );
  expect(parsePorcelainV2(out).entries).toEqual([
    { kind: 'changed', path: 'added', index: A, indexMode: F, staged: 'added' },
    { kind: 'changed', path: 'added-modified', index: A, indexMode: F, staged: 'added', unstaged: 'modified' },
    { kind: 'changed', path: 'added-then-deleted', index: A, indexMode: F, staged: 'added', unstaged: 'deleted' },
    wt('deleted-worktree', B, 'deleted'),
    { kind: 'changed', path: 'deleted-index', head: C, headMode: F, staged: 'deleted' },
    { kind: 'changed', path: 'modified-index', head: A, headMode: F, index: B, indexMode: F, staged: 'modified' },
    wt('modified-worktree', A),
    wt('mode-changed-worktree', D),
  ]);
});

test('porcelain XY keeps the index side and the index id', () => {
  const cases: Array<[string, string, string, string, Record<string, unknown>]> = [
    // [XY, modes, hH, hI, expected entry fields beyond kind and path]
    ['M.', `${F} ${F} ${F}`, A, B, { head: A, headMode: F, index: B, indexMode: F, staged: 'modified' }],
    ['.M', `${F} ${F} ${F}`, A, A, { head: A, headMode: F, index: A, indexMode: F, unstaged: 'modified' }],
    ['MM', `${F} ${F} ${F}`, A, B, { head: A, headMode: F, index: B, indexMode: F, staged: 'modified', unstaged: 'modified' }],
    ['MD', `${F} ${F} 000000`, A, B, { head: A, headMode: F, index: B, indexMode: F, staged: 'modified', unstaged: 'deleted' }],
    ['A.', `000000 ${F} ${F}`, Z, B, { index: B, indexMode: F, staged: 'added' }],
    ['AM', `000000 ${F} ${F}`, Z, B, { index: B, indexMode: F, staged: 'added', unstaged: 'modified' }],
    ['AD', `000000 ${F} 000000`, Z, B, { index: B, indexMode: F, staged: 'added', unstaged: 'deleted' }],
    ['D.', `${F} 000000 000000`, A, Z, { head: A, headMode: F, staged: 'deleted' }],
    ['.D', `${F} ${F} 000000`, A, A, { head: A, headMode: F, index: A, indexMode: F, unstaged: 'deleted' }],
    // Intent to add (`git add -N`): neither in HEAD nor in the index (S1: mI 000000, hI 0).
    ['.A', `000000 000000 ${F}`, Z, Z, { unstaged: 'added' }],
    // `T` (a type change) comes only with a link or gitlink mode, which is skipped before ("submodule and symlink entries are skipped and counted").
    // The exec bit alone, staged: the same blob, another mode (S1, git 2.56 on Windows).
    ['M.', `${F} ${X} ${X}`, A, A, { head: A, headMode: F, index: A, indexMode: X, staged: 'modified' }],
    // The same on a Linux host, where the work tree keeps the old mode (S1, git 2.41).
    ['MM', `${F} ${X} ${F}`, A, A, { head: A, headMode: F, index: A, indexMode: X, staged: 'modified', unstaged: 'modified' }],
  ];
  for (const [xy, modes, hH, hI, want] of cases) {
    const parsed = parsePorcelainV2(z(ordinary(xy, hH, hI, 'p', modes)));
    expect(parsed, `${xy} ${modes}`).toEqual({ skipped: 0, truncated: false, entries: [{ kind: 'changed', path: 'p', ...want }] });
    const state = { seq: 1, available: true, operation: 'none', conflictStyle: 'merge', entries: parsed.entries, truncated: false };
    expect(parseGitState(state), `${xy} ${modes} is accepted by the container`).toEqual(state);
  }
});

test('rename and copy records split as design 5.2 says', () => {
  const two = (xy: string, score: string, modes: string, hH: string, hI: string) => [`2 ${xy} N... ${modes} ${hH} ${hI} ${score} new`, 'old'];
  const old = { kind: 'changed', path: 'old', head: A, headMode: F, staged: 'deleted' };
  const added = { kind: 'changed', path: 'new', index: B, indexMode: F, staged: 'added' };
  const cases: Array<[string[], unknown[]]> = [
    [two('R.', 'R90', `${F} ${F} ${F}`, A, B), [old, added]],
    [two('RM', 'R90', `${F} ${F} ${F}`, A, B), [old, { ...added, unstaged: 'modified' }]],
    [two('RD', 'R90', `${F} ${F} 000000`, A, B), [old, { ...added, unstaged: 'deleted' }]],
    [two('C.', 'C75', `${F} ${F} ${F}`, A, B), [added]],
    // The old path's mode is mH, the new path's mI.
    [two('R.', 'R100', `${X} ${F} ${F}`, A, A), [{ ...old, headMode: X }, { ...added, index: A }]],
  ];
  for (const [records, want] of cases) {
    const parsed = parsePorcelainV2(z(...records));
    expect(parsed, records[0]).toEqual({ skipped: 0, truncated: false, entries: want });
    const state = { seq: 1, available: true, operation: 'none', conflictStyle: 'merge', entries: parsed.entries, truncated: false };
    expect(parseGitState(state)).toEqual(state);
  }
});

test('a record the container would refuse is skipped, not sent', () => {
  // XY and ids that disagree (git does not produce them): one bad record must not make the whole state invalid.
  const out = z(
    ordinary('.M', A, B, 'unstaged-only-but-ids-differ'),
    ordinary('M.', A, A, 'staged-but-nothing-differs'),
    ordinary('A.', A, B, 'added-but-in-head'),
    ordinary('R.', A, B, 'rename-letter-in-an-ordinary-record'),
    ordinary('.M', A, A, 'odd-mode', '100664 100664 100664'),
    ordinary('.M', A, A, 'kept'),
  );
  expect(parsePorcelainV2(out)).toEqual({ skipped: 5, truncated: false, entries: [wt('kept', A)] });
});

test('SHA-256 object ids are read', () => {
  const H = 'e'.repeat(64);
  const parsed = parsePorcelainV2(z(ordinary('.M', H, H, 'f')));
  expect(parsed).toEqual({ skipped: 0, truncated: false, entries: [wt('f', H)] });
});

test('a rename record becomes a delete and an add', () => {
  const out = z(`2 R. N... 100644 100644 100644 ${A} ${A} R100 new/name`, 'old/name', ordinary('.M', B, B, 'other'));
  expect(parsePorcelainV2(out)).toEqual({
    skipped: 0,
    truncated: false,
    entries: [
      { kind: 'changed', path: 'old/name', head: A, headMode: F, staged: 'deleted' },
      { kind: 'changed', path: 'new/name', index: A, indexMode: F, staged: 'added' },
      wt('other', B),
    ],
  });
});

test('a copy record adds only the new path', () => {
  const out = z(`2 C. N... 100644 100644 100644 ${A} ${A} C100 copy`, 'source');
  expect(parsePorcelainV2(out).entries).toEqual([{ kind: 'changed', path: 'copy', index: A, indexMode: F, staged: 'added' }]);
});

test('entries under another name of .git are skipped and counted', () => {
  const out = z(ordinary('.M', A, A, 'git~1'), ordinary('.M', A, A, 'git~2'), ordinary('A.', Z, B, 'GIT~9', '000000 100644 100644'), '? a/Git~3/x', '? kept');
  expect(parsePorcelainV2(out)).toEqual({ skipped: 4, truncated: false, entries: [{ kind: 'untracked', path: 'kept' }] });
});

test('submodule and symlink entries are skipped and counted', () => {
  const out = z(
    ordinary('.M', A, A, 'link-head', '120000 100644 100644'),
    ordinary('.M', A, A, 'link-worktree', '100644 100644 120000'),
    ordinary('.M', A, A, 'sub-head', '160000 160000 160000'),
    `1 .M SC.. 160000 160000 160000 ${A} ${A} sub-flag`,
    unmerged('UU', A, B, C, 'u-m1', '120000 100644 100644 100644'),
    unmerged('UU', A, B, C, 'u-m2', '100644 160000 100644 100644'),
    unmerged('UU', A, B, C, 'u-m3', '100644 100644 120000 100644'),
    unmerged('UU', A, B, C, 'u-mW', '100644 100644 100644 160000'),
    ordinary('.M', A, A, 'kept'),
  );
  expect(parsePorcelainV2(out)).toEqual({
    skipped: 8,
    truncated: false,
    entries: [wt('kept', A)],
  });
});

test('engine temp names are skipped', () => {
  const out = z('? dir/.sbtmp-123', ordinary('.M', A, A, '.sbtmp-x'), '? dir/x.sbtmp-not-temp', '? .sbtmp-dir/kept');
  expect(parsePorcelainV2(out)).toEqual({
    skipped: 2,
    truncated: false,
    entries: [
      { kind: 'untracked', path: 'dir/x.sbtmp-not-temp' },
      { kind: 'untracked', path: '.sbtmp-dir/kept' },
    ],
  });
});

test('a malformed record is skipped and counted', () => {
  const out = z(
    `x unknown header letter`,
    ordinary('.M', 'g'.repeat(40), A, 'bad-hex'),
    ordinary('.M', 'a'.repeat(39), A, 'short-id'),
    ordinary('.M', A, 'f'.repeat(64), 'mixed-lengths'),
    ordinary('ZZ', A, A, 'bad-xy'),
    ordinary('.M', A, A, 'bad-mode', '100644 1006440 100644'),
    unmerged('XY', A, B, C, 'bad-code'),
    unmerged('UU', A, Z, C, 'stage-missing'),
    unmerged('AA', A, B, C, 'stage-extra'),
    '1 .M N... 100644 100644',
    '? ',
    '? /absolute',
    '? back\\slash',
    '? a/../b',
    ordinary('.M', A, A, 'kept'),
  );
  expect(parsePorcelainV2(out)).toEqual({
    skipped: 14,
    truncated: false,
    entries: [wt('kept', A)],
  });
});

test('ids of another length than the first record are malformed', () => {
  const H = 'e'.repeat(64);
  const out = z(ordinary('.M', A, A, 'sha1'), ordinary('.M', H, H, 'sha256'));
  expect(parsePorcelainV2(out)).toEqual({
    skipped: 1,
    truncated: false,
    entries: [wt('sha1', A)],
  });
});

test('invalid UTF-8, an unterminated last record and a rename without its old path are malformed', () => {
  const bad = Buffer.concat([Buffer.from('? bad'), Buffer.from([0xff, 0xfe]), Buffer.from([0])]);
  expect(parsePorcelainV2(Buffer.concat([bad, z('? kept')]))).toEqual({
    skipped: 1,
    truncated: false,
    entries: [{ kind: 'untracked', path: 'kept' }],
  });
  expect(parsePorcelainV2(Buffer.concat([z('? kept'), Buffer.from('? cut')]))).toEqual({
    skipped: 1,
    truncated: false,
    entries: [{ kind: 'untracked', path: 'kept' }],
  });
  expect(parsePorcelainV2(Buffer.from(`2 R. N... 100644 100644 100644 ${A} ${A} R100 new\0`))).toEqual({
    skipped: 1,
    truncated: false,
    entries: [],
  });
});

test('a repeated path is counted once', () => {
  const out = z('? same', '? same', ordinary('.M', A, A, 'same'));
  expect(parsePorcelainV2(out)).toEqual({
    skipped: 1,
    truncated: false,
    entries: [
      { kind: 'untracked', path: 'same' },
      wt('same', A),
    ],
  });
});

test('entries past the limit set truncated and keep conflicts first', () => {
  const out = z(
    '? u1',
    ordinary('.M', A, A, 'c1'),
    unmerged('UU', A, B, C, 'x1'),
    '? u2',
    unmerged('AA', Z, B, C, 'x2'),
    unmerged('DU', A, Z, C, 'x3'),
  );
  expect(parsePorcelainV2(out, 4)).toEqual({
    skipped: 0,
    truncated: true,
    entries: [
      { kind: 'unmerged', path: 'x1', code: 'UU', base: A, ours: B, theirs: C },
      { kind: 'unmerged', path: 'x2', code: 'AA', ours: B, theirs: C },
      { kind: 'unmerged', path: 'x3', code: 'DU', base: A, theirs: C },
      { kind: 'untracked', path: 'u1' },
    ],
  });
  expect(parsePorcelainV2(out, 2)).toEqual({
    skipped: 0,
    truncated: true,
    entries: [
      { kind: 'unmerged', path: 'x1', code: 'UU', base: A, ours: B, theirs: C },
      { kind: 'unmerged', path: 'x2', code: 'AA', ours: B, theirs: C },
    ],
  });
  expect(parsePorcelainV2(out, 6).truncated).toBe(false);
});

test('header records are ignored', () => {
  const out = z('# branch.oid ' + A, '# branch.head main', '# stash 2', '? kept');
  expect(parsePorcelainV2(out)).toEqual({ skipped: 0, truncated: false, entries: [{ kind: 'untracked', path: 'kept' }] });
});

test('empty output is an empty state', () => {
  expect(parsePorcelainV2(Buffer.alloc(0))).toEqual({ skipped: 0, truncated: false, entries: [] });
});

test('gitSupport rejects versions below 2.41 and unparsable output', () => {
  expect(gitSupport('git version 2.41.0')).toBe('ok');
  expect(gitSupport('git version 2.41.0\n')).toBe('ok');
  expect(gitSupport('git version 2.56.0.windows.2')).toBe('ok');
  expect(gitSupport('git version 2.40.9')).toBe('too-old');
  expect(gitSupport('git version 2.39.3 (Apple Git-146)')).toBe('too-old');
  expect(gitSupport('git version 1.99.0')).toBe('too-old');
  expect(gitSupport('git version 3.0.0')).toBe('ok');
  expect(gitSupport('hello')).toBe('unknown');
  expect(gitSupport('')).toBe('unknown');
});

test('gitVersion reads major, minor and patch', () => {
  expect(gitVersion('git version 2.43.0\n')).toEqual([2, 43, 0]);
  expect(gitVersion('git version 2.56.0.windows.2')).toEqual([2, 56, 0]);
  expect(gitVersion('git version 2.39.3 (Apple Git-146)')).toEqual([2, 39, 3]);
  expect(gitVersion('git version 2.44')).toEqual([2, 44, 0]);
  expect(gitVersion('hello')).toBeUndefined();
});

test('sameFolder compares Windows paths by form and case', () => {
  expect(sameFolder('C:/Repo', 'c:\\repo\\', 'win32')).toBe(true);
  expect(sameFolder('C:/Users/me/clone', 'C:\\Users\\me\\clone', 'win32')).toBe(true);
  expect(sameFolder('C:/repo', 'C:/repo2', 'win32')).toBe(false);
  expect(sameFolder('C:/repo', 'D:/repo', 'win32')).toBe(false);
  expect(sameFolder('/a/B', '/a/b', 'linux')).toBe(false);
  expect(sameFolder('/a/b/', '/a/b', 'linux')).toBe(true);
  expect(sameFolder('/a/b/../b', '/a/b', 'darwin')).toBe(true);
});

test('operationFrom', () => {
  expect(operationFrom(new Set(['rebase-merge']))).toBe('rebase');
  expect(operationFrom(new Set(['rebase-apply']))).toBe('rebase');
  expect(operationFrom(new Set(['CHERRY_PICK_HEAD']))).toBe('cherry-pick');
  expect(operationFrom(new Set(['REVERT_HEAD']))).toBe('revert');
  expect(operationFrom(new Set(['MERGE_HEAD']))).toBe('merge');
  expect(operationFrom(new Set(['HEAD', 'index', 'AUTO_MERGE', 'ORIG_HEAD']))).toBe('none');
  expect(operationFrom(new Set())).toBe('none');
  // `git rebase --quit` leaves this file behind: no rebase is in progress without its folder.
  expect(operationFrom(new Set(['REBASE_HEAD']))).toBe('none');
  expect(operationFrom(new Set(['REBASE_HEAD', 'MERGE_HEAD']))).toBe('merge');
  // More than one: the higher row of the table wins.
  expect(operationFrom(new Set(['MERGE_HEAD', 'rebase-merge']))).toBe('rebase');
  expect(operationFrom(new Set(['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD']))).toBe('cherry-pick');
  expect(operationFrom(new Set(['MERGE_HEAD', 'REVERT_HEAD']))).toBe('revert');
});

test('conflictStyleFrom', () => {
  expect(conflictStyleFrom('diff3')).toBe('diff3');
  expect(conflictStyleFrom('zdiff3')).toBe('zdiff3');
  expect(conflictStyleFrom('ZDIFF3')).toBe('zdiff3');
  expect(conflictStyleFrom('diff3\n')).toBe('diff3');
  expect(conflictStyleFrom(undefined)).toBe('merge');
  expect(conflictStyleFrom('merge')).toBe('merge');
  expect(conflictStyleFrom('something')).toBe('merge');
});
