import { afterEach, expect, test, vi } from 'vitest';

// The texts that name a limit take it from the constant the code compares with.

/** Every text that names a limit, with the given values in place of the real ones. */
async function texts(changed: { protocol?: object; sync?: object; gitModel?: object } = {}) {
  vi.resetModules();
  vi.doMock('@sbuild/ext-protocol', async () => ({ ...(await vi.importActual<object>('@sbuild/ext-protocol')), ...changed.protocol }));
  vi.doMock('@sbuild/sync', async () => ({ ...(await vi.importActual<object>('@sbuild/sync')), ...changed.sync }));
  vi.doMock('../src/git-model.js', async () => ({ ...(await vi.importActual<object>('../src/git-model.js')), ...changed.gitModel }));
  const scm = await import('../src/git-scm-rules.js');
  const write = await import('../src/git-write.js');
  const history = await import('../src/history-rules.js');
  const session = await import('../src/session.js');
  const unavailable = { available: false, reason: 'git-too-old', truncated: false, unreadable: 0 } as const;
  return {
    locked: session.LOCKED_MESSAGE,
    vaultLimit: session.vaultSkippedMessage('limit', 'a/.env', 1),
    autoSave: session.autoSaveWarning(['files.autoSaveDelay']),
    notCompared: scm.viewText({ kind: 'not-compared', reason: 'too-large' }),
    truncated: scm.TRUNCATED_NOTICE,
    gitTooOld: new scm.StatusNotices().next({}, unavailable),
    message: write.COMMIT_LOCAL_TEXT['bad-args'],
    boundary: history.boundaryText('too-large'),
    historyGitTooOld: history.historyErrorText({ error: 'unavailable', why: 'git-too-old' }),
  };
}

afterEach(() => {
  vi.doUnmock('@sbuild/ext-protocol');
  vi.doUnmock('@sbuild/sync');
  vi.doUnmock('../src/git-model.js');
  vi.resetModules();
});

test('the texts that name a limit read as they always did', async () => {
  expect(await texts()).toEqual({
    locked: 'SchrodingerBuild: UI 확장의 응답이 290초 동안 없어 편집을 잠갔습니다. 동기화를 멈췄고 키를 지웠습니다. 컨테이너는 곧 종료됩니다.',
    vaultLimit: 'SchrodingerBuild: 무시 파일 보관 한도(1만 개 또는 200MiB)에 이르러 a/.env 등은 보관하지 않습니다.',
    autoSave:
      'SchrodingerBuild: 편집기 설정이 기준과 다릅니다: files.autoSaveDelay. 기준은 files.autoSave=afterDelay, files.autoSaveDelay<=1000, workbench.localHistory.enabled=false입니다. 편집 세션이 갑자기 끝나면 저장하지 않은 변경은 사라집니다.',
    notCompared: '(SchrodingerBuild: 비교하지 않음 — 텍스트가 아니거나 5 MiB를 넘음)',
    truncated: 'SchrodingerBuild: 바뀐 파일이 1만 개를 넘어 일부만 보입니다.',
    gitTooOld: ['SchrodingerBuild: 호스트 git이 2.41보다 낮아 평문 비교·병합을 쓰지 않습니다.'],
    message: '커밋 메시지가 64 KiB를 넘거나 쓸 수 없는 글자(NUL)가 있습니다.',
    boundary: '경계 — 너무 크거나(1 MiB나 5만 줄 넘음) 비교가 오래 걸리는 판',
    historyGitTooOld: 'SchrodingerBuild: 호스트 git이 2.41보다 낮아 기록을 볼 수 없습니다.',
  });
});

test('the texts that name a limit follow its constant', async () => {
  const MiB = 1024 * 1024;
  const changed = await texts({
    protocol: { PING_DEADLINE_MS: 120_000, MAX_GIT_ENTRIES: 30_000, MIN_GIT_VERSION: [2, 50, 3], MAX_COMMIT_MESSAGE_BYTES: 32 * 1024 },
    sync: { DEFAULT_VAULT_MAX_FILES: 20_000, DEFAULT_VAULT_MAX_TOTAL_BYTES: 300 * MiB, MAX_MERGE_BYTES: 2 * MiB, MAX_MERGE_LINES: 60_000 },
    gitModel: { MAX_COMPARE_BYTES: 7 * MiB },
  });
  expect(changed.locked).toContain(' 120초 ');
  expect(changed.vaultLimit).toContain('(2만 개 또는 300MiB)');
  expect(changed.notCompared).toContain(' 7 MiB를 넘음');
  expect(changed.truncated).toContain(' 3만 개를 넘어');
  expect(changed.gitTooOld[0]).toContain(' 2.50.3보다 낮아');
  expect(changed.message).toContain(' 32 KiB를 넘거나');
  expect(changed.boundary).toContain('(2 MiB나 6만 줄 넘음)');
  expect(changed.historyGitTooOld).toContain(' 2.50.3보다 낮아');
});
