import { expect, test, vi } from 'vitest';
import {
  type CommitArgs,
  type CommitResult,
  type GitEntry,
  MAX_COMMIT_MESSAGE_BYTES,
  type StageResult,
  type UnstageResult,
  stagedDigest,
  stagedRowsOf,
} from '@sbuild/ext-protocol';
import type { SettleOutcome } from '@sbuild/sync';
import { GitModel } from '../src/git-model.js';
import { COMMIT_LOCAL_TEXT, GIT_WRITE_TIMEOUT_MS, GitWriter, type WriteTarget } from '../src/git-write.js';
import { FeatureCache } from '../src/pair-reads.js';

const oid = (n: number) => n.toString(16).padStart(40, '0');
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
const CIPHER = 'CIPHER:';
const cipher = (text: string) => Buffer.from(CIPHER + text);
const F = '100644';

const entry = (plainRel: string, fields: Record<string, unknown>): GitEntry => ({ kind: 'changed', path: enc(plainRel), ...fields }) as GitEntry;
const same = (id: string) => ({ head: id, headMode: F, index: id, indexMode: F }) as const;
const modified = (plainRel: string, id: string) => entry(plainRel, { ...same(id), unstaged: 'modified' });
const deletedWt = (plainRel: string, id: string) => entry(plainRel, { ...same(id), unstaged: 'deleted' });
const stagedMod = (plainRel: string, head: string, index: string) => entry(plainRel, { head, headMode: F, index, indexMode: F, staged: 'modified' });
const untracked = (plainRel: string): GitEntry => ({ kind: 'untracked', path: enc(plainRel) });
const conflict = (plainRel: string): GitEntry => ({ kind: 'unmerged', path: enc(plainRel), code: 'UU', base: oid(90), ours: oid(91), theirs: oid(92) });

function state(seq: number, entries: GitEntry[], extra: { operation?: string; truncated?: boolean } = {}) {
  return { seq, available: true, operation: 'none', conflictStyle: 'merge', truncated: false, entries, ...extra };
}

function setup() {
  const settled = new Map<string, SettleOutcome>();
  const blobs = new Map<string, Buffer>();
  const files = new Map<string, Buffer>();
  const engine = {
    readGitObject: vi.fn((data: Buffer) => ({ kind: 'ok' as const, plaintext: data.subarray(CIPHER.length), version: 1 })),
    decryptRepoPath: vi.fn((repoRel: string) => dec(repoRel)),
    writeMergeResult: vi.fn(async () => 'written' as const),
    settlePath: vi.fn(async (p: { plainRel: string; repoRel: string; deleteWorkspace?: boolean }): Promise<SettleOutcome> => settled.get(p.plainRel) ?? 'file'),
  };
  const host = {
    readObjects: vi.fn(async (ids: string[]) => ({
      ok: true as const,
      objects: ids.map((id) => {
        const blob = blobs.get(id);
        return blob === undefined ? { id, error: 'unknown' as const } : { id, data: blob.toString('base64') };
      }),
    })),
    markResolved: vi.fn(async (paths: string[]) => ({ ok: true as const, resolved: paths.length, failed: 0, refused: 0 })),
    readWorkspaceFile: vi.fn(async (plainRel: string) => files.get(plainRel)),
    statWorkspaceFile: vi.fn(async (plainRel: string) => {
      const file = files.get(plainRel);
      return file === undefined ? undefined : { size: file.length, mtimeMs: 1000 };
    }),
    stage: vi.fn(async (groups: string[][]): Promise<StageResult> => ({ ok: true, staged: groups.flat().length, failed: 0, refused: 0 })),
    unstage: vi.fn(async (groups: string[][]): Promise<UnstageResult> => ({ ok: true, unstaged: groups.flat().length, failed: 0, refused: 0 })),
    commit: vi.fn(async (_args: CommitArgs): Promise<CommitResult> => ({ ok: true, commit: oid(77), detached: false })),
  };
  let model: GitModel | undefined = new GitModel(engine, host, () => {}, new FeatureCache());
  const notices: string[] = [];
  const writer = new GitWriter(
    () => model,
    engine,
    host,
    (line) => notices.push(line),
  );
  return {
    engine,
    host,
    settled,
    blobs,
    files,
    notices,
    writer,
    get model() {
      return model as GitModel;
    },
    end() {
      model?.clear();
      model = undefined;
      writer.clear();
    },
  };
}

const saveAll = vi.fn(async (_plainRel: string) => true);
const t = (plainRel: string, group: WriteTarget['group']): WriteTarget => ({ plainRel, group });

test('stage settles every path before one host call and never sends an unsettled one', async () => {
  const s = setup();
  s.model.apply(state(1, [modified('a.txt', oid(1)), modified('b.txt', oid(2)), modified('c.txt', oid(3)), untracked('u.txt')]));
  await s.model.settled();
  s.settled.set('b.txt', 'unsettled');
  const save = vi.fn(async (plainRel: string) => plainRel !== 'c.txt');
  const order: string[] = [];
  save.mockImplementation(async (plainRel) => {
    order.push(`save ${plainRel}`);
    return plainRel !== 'c.txt';
  });
  s.engine.settlePath.mockImplementation(async (p) => {
    order.push(`settle ${p.plainRel}`);
    // No deleteWorkspace: staging never deletes a workspace file.
    expect(p).toEqual({ plainRel: p.plainRel, repoRel: enc(p.plainRel) });
    return s.settled.get(p.plainRel) ?? 'file';
  });
  s.host.stage.mockImplementation(async (groups) => {
    order.push('host');
    return { ok: true, staged: groups.flat().length, failed: 0, refused: 0 };
  });
  const outcome = await s.writer.stage([t('a.txt', 'changes'), t('b.txt', 'changes'), t('c.txt', 'changes'), t('u.txt', 'untracked')], save);
  expect(outcome).toEqual({ staged: 2, failed: 0, refused: 0, unsettled: 1, unsaved: 1 });
  // Every save, then every settle of the saved paths, then one host call with encrypted paths only.
  expect(order).toEqual(['save a.txt', 'save b.txt', 'save c.txt', 'save u.txt', 'settle a.txt', 'settle b.txt', 'settle u.txt', 'host']);
  expect(s.host.stage).toHaveBeenCalledTimes(1);
  expect(s.host.stage.mock.calls[0]?.[0]).toEqual([[enc('a.txt')], [enc('u.txt')]]);
  expect(JSON.stringify(s.host.stage.mock.calls)).not.toContain('a.txt');
  // One file each: its plaintext path in this window's notice.
  expect(s.notices).toEqual([
    'SchrodingerBuild: c.txt에 저장하지 않은 내용이 있어 스테이징하지 않았습니다.',
    'SchrodingerBuild: b.txt는 저장소에 아직 반영되지 않아 스테이징하지 않았습니다. 잠시 뒤 다시 하세요.',
  ]);
});

test('a deleted file is settled when settlePath answers absent, without deleteWorkspace', async () => {
  const s = setup();
  s.model.apply(state(1, [deletedWt('gone.txt', oid(1)), deletedWt('back.txt', oid(2)), modified('m.txt', oid(3)), modified('m2.txt', oid(4))]));
  await s.model.settled();
  // A deletion is settled only as absent; a modified file only as a file.
  s.settled.set('gone.txt', 'absent');
  s.settled.set('back.txt', 'file');
  s.settled.set('m.txt', 'file');
  s.settled.set('m2.txt', 'absent');
  const outcome = await s.writer.stage([t('gone.txt', 'changes'), t('back.txt', 'changes'), t('m.txt', 'changes'), t('m2.txt', 'changes')], saveAll);
  expect(outcome).toEqual({ staged: 2, failed: 0, refused: 0, unsettled: 2, unsaved: 0 });
  expect(s.host.stage.mock.calls[0]?.[0]).toEqual([[enc('gone.txt')], [enc('m.txt')]]);
  for (const [p] of s.engine.settlePath.mock.calls) expect(p).not.toHaveProperty('deleteWorkspace');
  expect(s.notices).toEqual(['SchrodingerBuild: 2개는 저장소에 아직 반영되지 않아 스테이징하지 않았습니다. 잠시 뒤 다시 하세요.']);
});

test('a rename pair is settled when its old path is absent and its new path is a file', async () => {
  const s = setup();
  const text = 'same text line\n'.repeat(20);
  s.blobs.set(oid(1), cipher(text));
  s.files.set('new.txt', Buffer.from(text));
  s.blobs.set(oid(2), cipher('other text\n'.repeat(20)));
  s.files.set('new2.txt', Buffer.from('other text\n'.repeat(20)));
  s.model.apply(state(1, [deletedWt('old.txt', oid(1)), untracked('new.txt'), deletedWt('old2.txt', oid(2)), untracked('new2.txt')]));
  await s.model.settled();
  expect(s.model.itemFor('new.txt')?.change).toBe('renamed');
  expect(s.model.itemFor('new2.txt')?.change).toBe('renamed');
  s.settled.set('old.txt', 'absent');
  s.settled.set('new.txt', 'file');
  // The second pair's old path came back: the pair is not sent, and both its paths count.
  s.settled.set('old2.txt', 'file');
  s.settled.set('new2.txt', 'file');
  const outcome = await s.writer.stage([t('new.txt', 'changes'), t('new2.txt', 'changes')], saveAll);
  expect(outcome).toEqual({ staged: 2, failed: 0, refused: 0, unsettled: 2, unsaved: 0 });
  // A pair goes as one group of two paths, the old path first.
  expect(s.host.stage.mock.calls[0]?.[0]).toEqual([[enc('old.txt'), enc('new.txt')]]);
  // An unsaved path of a pair keeps the whole pair back.
  s.host.stage.mockClear();
  s.settled.set('old2.txt', 'absent');
  const save = vi.fn(async (plainRel: string) => plainRel !== 'new2.txt');
  expect(await s.writer.stage([t('new2.txt', 'changes')], save)).toEqual({ staged: 0, failed: 0, refused: 0, unsettled: 0, unsaved: 2 });
  expect(s.host.stage).not.toHaveBeenCalled();
});

test('a path that must be absent is never saved: a dirty editor of it keeps its row back as unsaved', async () => {
  const s = setup();
  const text = 'same text line\n'.repeat(20);
  s.blobs.set(oid(1), cipher(text));
  s.files.set('new.txt', Buffer.from(text));
  s.model.apply(state(1, [deletedWt('gone.txt', oid(2)), deletedWt('old.txt', oid(1)), untracked('new.txt'), deletedWt('clean.txt', oid(3))]));
  await s.model.settled();
  expect(s.model.itemFor('new.txt')?.change).toBe('renamed');
  for (const p of ['gone.txt', 'old.txt', 'clean.txt']) s.settled.set(p, 'absent');
  const save = vi.fn(async (_plainRel: string) => true);
  const dirty = (plainRel: string) => plainRel === 'gone.txt' || plainRel === 'old.txt';
  const outcome = await s.writer.stage([t('gone.txt', 'changes'), t('new.txt', 'changes'), t('clean.txt', 'changes')], save, dirty);
  // Saving would write the deleted file back (Grok): a deletion and a pair's old path are only checked for edits.
  expect(save.mock.calls.map(([p]) => p)).toEqual(['new.txt']);
  expect(outcome).toEqual({ staged: 1, failed: 0, refused: 0, unsettled: 0, unsaved: 3 });
  expect(s.host.stage.mock.calls).toEqual([[[[enc('clean.txt')]]]]);
  expect(s.notices).toEqual(['SchrodingerBuild: 저장하지 않은 내용이 있는 파일 3개는 스테이징하지 않았습니다.']);
  // A file URI of the pair's old path is no row of its own: refused, and no one-path group goes.
  s.host.stage.mockClear();
  expect(await s.writer.stage([t('old.txt', 'changes')], saveAll)).toEqual({ staged: 0, failed: 0, refused: 1, unsettled: 0, unsaved: 0 });
  expect(s.host.stage).not.toHaveBeenCalled();
});

test("both rows of a file staged and changed again: the row the command does not act on is dropped silently", async () => {
  const s = setup();
  const mm = entry('m.txt', { head: oid(1), headMode: F, index: oid(2), indexMode: F, staged: 'modified', unstaged: 'modified' });
  s.model.apply(state(1, [mm, stagedMod('only.txt', oid(3), oid(4))]));
  await s.model.settled();
  // Stage on both rows: the changes row goes; the staged row of the same path is no skip to report.
  expect(await s.writer.stage([t('m.txt', 'staged'), t('m.txt', 'changes')], saveAll)).toEqual({ staged: 1, failed: 0, refused: 0, unsettled: 0, unsaved: 0 });
  expect(s.host.stage.mock.calls).toEqual([[[[enc('m.txt')]]]]);
  // Unstage on both rows: the staged row goes.
  expect(await s.writer.unstage([t('m.txt', 'changes'), t('m.txt', 'staged')])).toEqual({ unstaged: 1, failed: 0, refused: 0 });
  expect(s.host.unstage.mock.calls).toEqual([[[[enc('m.txt')]]]]);
  expect(s.notices).toEqual([]);
  // A staged row whose path has no stageable row is still refused.
  expect(await s.writer.stage([t('only.txt', 'staged')], saveAll)).toEqual({ staged: 0, failed: 0, refused: 1, unsettled: 0, unsaved: 0 });
});

test('unstage sends groups without saving or settling', async () => {
  const s = setup();
  s.model.apply(state(1, [stagedMod('a.txt', oid(1), oid(2)), modified('b.txt', oid(3))]));
  await s.model.settled();
  const outcome = await s.writer.unstage([t('a.txt', 'staged'), t('b.txt', 'changes')]);
  // b.txt has no staged row: refused here, never sent.
  expect(outcome).toEqual({ unstaged: 1, failed: 0, refused: 1 });
  expect(s.host.unstage.mock.calls).toEqual([[[[enc('a.txt')]]]]);
  expect(s.engine.settlePath).not.toHaveBeenCalled();
  expect(s.notices).toEqual(['SchrodingerBuild: b.txt는 스테이징된 변경 목록에 없어 건너뛰었습니다.']);
});

test('stage refuses rows it cannot stage: staged rows, conflicts and paths not listed', async () => {
  const s = setup();
  s.model.apply(state(1, [stagedMod('a.txt', oid(1), oid(2)), modified('b.txt', oid(3))]));
  await s.model.settled();
  const outcome = await s.writer.stage([t('a.txt', 'staged'), t('nope.txt', 'changes'), t('b.txt', 'changes')], saveAll);
  expect(outcome).toEqual({ staged: 1, failed: 0, refused: 2, unsettled: 0, unsaved: 0 });
  expect(s.host.stage.mock.calls[0]?.[0]).toEqual([[enc('b.txt')]]);
  expect(s.notices).toEqual(['SchrodingerBuild: 스테이징할 수 있는 목록 항목이 아닌 2개는 건너뛰었습니다.']);
  // Nothing left to send: no host call.
  s.host.stage.mockClear();
  expect(await s.writer.stage([t('a.txt', 'staged')], saveAll)).toEqual({ staged: 0, failed: 0, refused: 1, unsettled: 0, unsaved: 0 });
  expect(s.host.stage).not.toHaveBeenCalled();
});

test('operation other refuses stage and commit without calling the host; merge refuses unstage', async () => {
  const s = setup();
  s.model.apply(state(1, [modified('a.txt', oid(1)), stagedMod('s.txt', oid(2), oid(3))], { operation: 'rebase' }));
  await s.model.settled();
  const save = vi.fn(async () => true);
  expect(await s.writer.stage([t('a.txt', 'changes')], save)).toEqual({ error: 'operation' });
  expect(await s.writer.unstage([t('s.txt', 'staged')])).toEqual({ error: 'operation' });
  expect(await s.writer.commit('msg')).toEqual({ result: 'operation' });
  expect(save).not.toHaveBeenCalled();
  s.model.apply(state(2, [modified('a.txt', oid(1)), stagedMod('s.txt', oid(2), oid(3))], { operation: 'merge' }));
  await s.model.settled();
  expect(await s.writer.unstage([t('s.txt', 'staged')])).toEqual({ error: 'operation' });
  expect(s.host.stage).not.toHaveBeenCalled();
  expect(s.host.unstage).not.toHaveBeenCalled();
  expect(s.host.commit).not.toHaveBeenCalled();
  // Staging during a merge goes on.
  expect(await s.writer.stage([t('a.txt', 'changes')], saveAll)).toEqual({ staged: 1, failed: 0, refused: 0, unsettled: 0, unsaved: 0 });
  expect(s.notices).toEqual([
    'SchrodingerBuild: 호스트 git이 rebase, cherry-pick 또는 revert 중이라 스테이징하지 않았습니다. 호스트에서 마치세요.',
    'SchrodingerBuild: 호스트 git이 병합, rebase, cherry-pick 또는 revert 중이라 스테이징에서 빼지 않았습니다. 호스트에서 마치세요.',
    `SchrodingerBuild: 커밋하지 않았습니다. ${COMMIT_LOCAL_TEXT.operation}`,
    'SchrodingerBuild: 호스트 git이 병합, rebase, cherry-pick 또는 revert 중이라 스테이징에서 빼지 않았습니다. 호스트에서 마치세요.',
  ]);
});

test('commit refuses locally: empty message (not in a merge), unreadable staged entries, truncated, conflicts', async () => {
  const s = setup();
  s.model.apply(state(1, [stagedMod('a.txt', oid(1), oid(2))]));
  await s.model.settled();
  expect(await s.writer.commit('   \n')).toEqual({ result: 'empty-message' });
  expect(await s.writer.commit('x'.repeat(MAX_COMMIT_MESSAGE_BYTES + 1))).toEqual({ result: 'bad-args' });
  expect(await s.writer.commit('a\0b')).toEqual({ result: 'bad-args' });

  s.model.apply(state(2, [stagedMod('a.txt', oid(1), oid(2)), { kind: 'changed', path: 'plain-name', head: oid(3), headMode: F, index: oid(4), indexMode: F, staged: 'modified' } as GitEntry]));
  await s.model.settled();
  expect(await s.writer.commit('msg')).toEqual({ result: 'unreadable-staged' });

  s.model.apply(state(3, [stagedMod('a.txt', oid(1), oid(2))], { truncated: true }));
  await s.model.settled();
  expect(await s.writer.commit('msg')).toEqual({ result: 'too-many' });

  s.model.apply(state(4, [stagedMod('a.txt', oid(1), oid(2)), conflict('c.txt')], { operation: 'merge' }));
  await s.model.settled();
  expect(await s.writer.commit('msg')).toEqual({ result: 'conflicts' });

  s.model.apply(state(5, [modified('b.txt', oid(5))]));
  await s.model.settled();
  expect(await s.writer.commit('msg')).toEqual({ result: 'nothing-staged' });

  expect(s.host.commit).not.toHaveBeenCalled();
  expect(s.notices).toEqual([
    `SchrodingerBuild: 커밋하지 않았습니다. ${COMMIT_LOCAL_TEXT['empty-message']}`,
    `SchrodingerBuild: 커밋하지 않았습니다. ${COMMIT_LOCAL_TEXT['bad-args']}`,
    `SchrodingerBuild: 커밋하지 않았습니다. ${COMMIT_LOCAL_TEXT['bad-args']}`,
    'SchrodingerBuild: 커밋하지 않았습니다. 이름을 풀지 못한 스테이징 항목 1개가 있어 이 창에서 커밋하지 않습니다. 호스트에서 커밋하세요.',
    `SchrodingerBuild: 커밋하지 않았습니다. ${COMMIT_LOCAL_TEXT['too-many']}`,
    `SchrodingerBuild: 커밋하지 않았습니다. ${COMMIT_LOCAL_TEXT.conflicts}`,
    `SchrodingerBuild: 커밋하지 않았습니다. ${COMMIT_LOCAL_TEXT['nothing-staged']}`,
  ]);
});

test('commit sends the digest of the shown staged rows and the message', async () => {
  const s = setup();
  const entries = [stagedMod('b.txt', oid(3), oid(4)), stagedMod('a.txt', oid(1), oid(2)), modified('m.txt', oid(5)), untracked('u.txt')];
  s.model.apply(state(1, entries));
  await s.model.settled();
  expect(await s.writer.commit('제목\n\n본문')).toEqual({ result: 'committed', commit: oid(77), detached: false });
  expect(s.host.commit).toHaveBeenCalledWith({ message: '제목\n\n본문', digest: stagedDigest(stagedRowsOf(entries)) });
  // The host announces a commit; this window adds nothing.
  expect(s.notices).toEqual([]);
  // A host refusal is the host's to announce, except the two it does not (busy, bad-args).
  s.host.commit.mockResolvedValueOnce({ ok: false, reason: 'changed' });
  expect(await s.writer.commit('msg')).toEqual({ result: 'changed' });
  expect(s.notices).toEqual([]);
  s.host.commit.mockResolvedValueOnce({ ok: false, reason: 'busy' });
  expect(await s.writer.commit('msg')).toEqual({ result: 'busy' });
  s.host.commit.mockResolvedValueOnce({ ok: true, commit: 'not-an-id', detached: false } as unknown as CommitResult);
  expect(await s.writer.commit('msg')).toEqual({ result: 'failed' });
  expect(s.notices).toEqual([`SchrodingerBuild: 커밋하지 않았습니다. ${COMMIT_LOCAL_TEXT.busy}`, `SchrodingerBuild: 커밋하지 않았습니다. ${COMMIT_LOCAL_TEXT.failed}`]);
});

test('the digest is of the shown state, not of a newer one still pairing', async () => {
  const s = setup();
  const shown = [stagedMod('a.txt', oid(1), oid(2))];
  s.model.apply(state(1, shown));
  await s.model.settled();
  // A newer state with rename candidates waits for its pairs: the list (and the digest) stays the shown one.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  s.host.readObjects.mockImplementationOnce(async (ids: string[]) => {
    await gate;
    return { ok: true as const, objects: ids.map((id) => ({ id, error: 'unknown' as const })) };
  });
  s.model.apply(state(2, [stagedMod('a.txt', oid(1), oid(9)), deletedWt('d.txt', oid(5)), untracked('n.txt')]));
  await s.writer.commit('msg');
  expect(s.host.commit.mock.calls[0]?.[0].digest).toBe(stagedDigest(stagedRowsOf(shown)));
  release();
  await s.model.settled();
});

test('an empty message in a merge is sent as empty', async () => {
  const s = setup();
  s.model.apply(state(1, [], { operation: 'merge' }));
  await s.model.settled();
  expect(await s.writer.commit('  \n ')).toEqual({ result: 'committed', commit: oid(77), detached: false });
  expect(s.host.commit).toHaveBeenCalledWith({ message: '', digest: stagedDigest([]) });
});

test('clear during a commit drops the answer and shows nothing for the old session', async () => {
  const s = setup();
  s.model.apply(state(1, [stagedMod('a.txt', oid(1), oid(2))]));
  await s.model.settled();
  let answer!: (r: CommitResult) => void;
  s.host.commit.mockImplementationOnce(() => new Promise<CommitResult>((resolve) => (answer = resolve)));
  const pending = s.writer.commit('msg');
  await vi.waitFor(() => expect(s.host.commit).toHaveBeenCalled());
  s.end();
  answer({ ok: false, reason: 'busy' });
  expect(await pending).toEqual({ result: 'no-session' });
  expect(s.notices).toEqual([]);
  // Stage after the end: no host call.
  expect(await s.writer.stage([t('a.txt', 'changes')], saveAll)).toEqual({ error: 'no-session' });
  expect(s.host.stage).not.toHaveBeenCalled();
});

test('a stage cleared between settling and the host call is not sent', async () => {
  const s = setup();
  s.model.apply(state(1, [modified('a.txt', oid(1))]));
  await s.model.settled();
  s.engine.settlePath.mockImplementationOnce(async () => {
    s.end();
    return 'file';
  });
  expect(await s.writer.stage([t('a.txt', 'changes')], saveAll)).toEqual({ error: 'no-session' });
  expect(s.host.stage).not.toHaveBeenCalled();
  expect(s.notices).toEqual([]);
});

// Bugbot on PR #260: the session's end stops a pair at its next path, not after the whole pair.
test('a stage cleared while a pair\'s old path settles does not settle the new path', async () => {
  const s = setup();
  const text = 'same text line\n'.repeat(20);
  s.blobs.set(oid(1), cipher(text));
  s.files.set('new.txt', Buffer.from(text));
  s.model.apply(state(1, [deletedWt('old.txt', oid(1)), untracked('new.txt')]));
  await s.model.settled();
  expect(s.model.itemFor('new.txt')?.change).toBe('renamed');
  s.engine.settlePath.mockImplementationOnce(async () => {
    s.end();
    return 'absent';
  });
  expect(await s.writer.stage([t('new.txt', 'changes')], saveAll)).toEqual({ error: 'no-session' });
  expect(s.engine.settlePath.mock.calls.map(([p]) => p.plainRel)).toEqual(['old.txt']);
  expect(s.host.stage).not.toHaveBeenCalled();
  expect(s.notices).toEqual([]);
});

test('one write at a time in the container (busy)', async () => {
  const s = setup();
  s.model.apply(state(1, [modified('a.txt', oid(1)), stagedMod('s.txt', oid(2), oid(3))]));
  await s.model.settled();
  let answer!: (r: StageResult) => void;
  s.host.stage.mockImplementationOnce(() => new Promise<StageResult>((resolve) => (answer = resolve)));
  const first = s.writer.stage([t('a.txt', 'changes')], saveAll);
  await vi.waitFor(() => expect(s.host.stage).toHaveBeenCalled());
  expect(await s.writer.unstage([t('s.txt', 'staged')])).toEqual({ error: 'busy' });
  expect(await s.writer.commit('msg')).toEqual({ result: 'busy' });
  expect(await s.writer.stage([t('a.txt', 'changes')], saveAll)).toEqual({ error: 'busy' });
  answer({ ok: true, staged: 1, failed: 0, refused: 0 });
  expect(await first).toEqual({ staged: 1, failed: 0, refused: 0, unsettled: 0, unsaved: 0 });
  expect(s.notices.filter((n) => n.includes('다른 git 쓰기'))).toHaveLength(3);
  // Free again.
  expect(await s.writer.unstage([t('s.txt', 'staged')])).toEqual({ unstaged: 1, failed: 0, refused: 0 });
});

test('host answers are read field by field; anything else is failed', async () => {
  const s = setup();
  s.model.apply(state(1, [modified('a.txt', oid(1))]));
  await s.model.settled();
  s.host.stage.mockResolvedValueOnce({ ok: true, staged: -1, failed: 0, refused: 0 } as unknown as StageResult);
  expect(await s.writer.stage([t('a.txt', 'changes')], saveAll)).toEqual({ error: 'failed' });
  s.host.stage.mockRejectedValueOnce(new Error('/workspace/a.txt'));
  expect(await s.writer.stage([t('a.txt', 'changes')], saveAll)).toEqual({ error: 'failed' });
  // The host announces its own operation and failed answers; busy and bad-args only here.
  s.host.stage.mockResolvedValueOnce({ ok: false, reason: 'operation' });
  expect(await s.writer.stage([t('a.txt', 'changes')], saveAll)).toEqual({ error: 'operation' });
  s.host.stage.mockResolvedValueOnce({ ok: false, reason: 'bad-args' });
  expect(await s.writer.stage([t('a.txt', 'changes')], saveAll)).toEqual({ error: 'failed' });
  expect(s.notices).toEqual([
    'SchrodingerBuild: 스테이징하지 못했습니다.',
    'SchrodingerBuild: 스테이징하지 못했습니다.',
    'SchrodingerBuild: 스테이징하지 못했습니다.',
  ]);
  expect(GIT_WRITE_TIMEOUT_MS).toBe(150_000);
});

test('a host write that still runs is passed on as such, and the host is the one to say it', async () => {
  const s = setup();
  s.model.apply(state(1, [modified('a.txt', oid(1)), stagedMod('s.txt', oid(2), oid(3))]));
  await s.model.settled();
  const reply = { ok: false, reason: 'still-running' } as const;
  s.host.stage.mockResolvedValueOnce(reply);
  expect(await s.writer.stage([t('a.txt', 'changes')], saveAll)).toEqual({ error: 'still-running' });
  s.host.unstage.mockResolvedValueOnce(reply);
  expect(await s.writer.unstage([t('s.txt', 'staged')])).toEqual({ error: 'still-running' });
  s.host.commit.mockResolvedValueOnce(reply);
  expect(await s.writer.commit('msg')).toEqual({ result: 'still-running' });
  expect(s.notices).toEqual([]);
  // This side is free again; whether the host is, is the host's answer.
  expect(await s.writer.stage([t('a.txt', 'changes')], saveAll)).toMatchObject({ staged: 1 });
});

test('a settle that throws counts the path as failed and names nothing', async () => {
  const s = setup();
  s.model.apply(state(1, [modified('a.txt', oid(1)), modified('b.txt', oid(2))]));
  await s.model.settled();
  s.engine.settlePath.mockImplementationOnce(async () => {
    throw new Error('/workspace/a.txt');
  });
  expect(await s.writer.stage([t('a.txt', 'changes'), t('b.txt', 'changes')], saveAll)).toEqual({ staged: 1, failed: 1, refused: 0, unsettled: 0, unsaved: 0 });
  expect(s.notices).toEqual(['SchrodingerBuild: a.txt는 저장소 반영을 확인하지 못해 스테이징하지 않았습니다.']);
});

test('a save that throws counts as unsaved', async () => {
  const s = setup();
  s.model.apply(state(1, [modified('a.txt', oid(1))]));
  await s.model.settled();
  const save = vi.fn(async () => {
    throw new Error('/workspace/a.txt');
  });
  expect(await s.writer.stage([t('a.txt', 'changes')], save)).toEqual({ staged: 0, failed: 0, refused: 0, unsettled: 0, unsaved: 1 });
});
