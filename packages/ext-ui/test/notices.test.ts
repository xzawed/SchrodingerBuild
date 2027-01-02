import { expect, test } from 'vitest';
import { ApiError, NetworkError } from '@sbuild/edit-client';
import { END_REASONS, endNotice, endNoticeLevel, failureSummary, forwardingEndReason, isEndSessionReason, leftoverNotice, loginErrorNotice, writeOutNotice } from '../src/notices.js';
import runFlags from '../src/run-flags.json';

const api = (code: string, status = 401) => new ApiError('login', status, code);

test('login errors have the fixed texts', () => {
  expect(loginErrorNotice(api('INVALID_CREDENTIALS'))).toBe('이메일, 비밀번호 또는 OTP가 맞지 않습니다.');
  expect(loginErrorNotice(api('ACCOUNT_LOCKED'))).toBe('계정이 잠겼습니다. 메일로 받은 해제 링크를 확인하세요.');
  expect(loginErrorNotice(api('RATE_LIMITED', 429))).toBe('시도가 너무 많습니다. 잠시 뒤 다시 시도하세요.');
  expect(loginErrorNotice(api('REAUTH_REQUIRED'))).toBe('다시 로그인해야 합니다. 비밀번호와 OTP를 새로 입력하세요.');
  expect(loginErrorNotice(new ApiError('issueEditSession', 403, 'FORBIDDEN'))).toBe('이 프로젝트의 멤버가 아닙니다.');
  expect(loginErrorNotice(new NetworkError('login'))).toBe('인증 서버에 연결할 수 없습니다. 서버 주소와 네트워크를 확인하세요.');
  expect(loginErrorNotice(api('HTTP_500', 500))).toBe('편집을 시작하지 못했습니다(HTTP_500).');
});

test('login error texts carry nothing but the code', () => {
  const secret = 'hunter2-password-123456';
  const withMessage = Object.assign(api('HTTP_502', 502), { message: secret });
  expect(loginErrorNotice(withMessage)).toBe('편집을 시작하지 못했습니다(HTTP_502).');

  const weirdCode = new ApiError('login', 400, `pw=${secret}`);
  expect(loginErrorNotice(weirdCode)).not.toContain(secret);

  const plain = new Error(`failed for ${secret}`);
  expect(loginErrorNotice(plain)).not.toContain(secret);
  expect(loginErrorNotice(plain)).toMatch(/^편집을 시작하지 못했습니다\([A-Z_]+\)\.$/);
  expect(loginErrorNotice(secret)).not.toContain(secret);
});

test('every end reason has its own text, following design 3.5', () => {
  expect([...END_REASONS].sort()).toEqual(
    ['container_gone', 'expired', 'forwarding_unchecked', 'host_forwarding', 'port_exposed', 'revoked', 'stopped', 'unreachable', 'workspace_lost'].sort(),
  );
  const texts = END_REASONS.map((reason) => endNotice(reason));
  for (const t of texts) expect(t.length).toBeGreaterThan(5);
  expect(new Set(texts).size).toBe(END_REASONS.length);

  expect(endNotice('expired')).toContain('편집 키가 만료되었습니다. 다시 인증하면 이어서 작업할 수 있습니다.');
  expect(endNotice('revoked')).toContain('편집 권한이 회수되었습니다.');
  expect(endNotice('unreachable')).toContain('인증 서버에 연결할 수 없어 편집을 잠갔습니다.');
});

const UNCONFIRMED = '마지막 변경이 저장소에 쓰였는지 확인하지 못했습니다.';

test('end notice sentences: what is in drafts, what is lost, or that it is not known', () => {
  const kept = '저장한 파일 3개를 저장소에 쓰지 못해 임시본으로 남겼습니다. 다음 편집 시작 때 되살립니다.';
  for (const reason of END_REASONS) {
    const plain = endNotice(reason);
    expect(endNotice(reason, undefined)).toBe(plain);
    expect(endNotice(reason, { kept: 0, lost: 0 })).toBe(plain);
    expect(endNotice(reason, { kept: 3, lost: 0 })).toBe(`${plain} ${kept}`);
    expect(endNotice(reason, { kept: 3, lost: 2 })).toBe(`${plain} ${kept} 2개는 남기지 못했습니다.`);
    expect(endNotice(reason, { kept: 3, lost: 'unknown' })).toBe(`${plain} ${kept} ${UNCONFIRMED}`);
    expect(endNotice(reason, { kept: 0, lost: 'unknown' })).toBe(`${plain} ${UNCONFIRMED}`);
    // Without the first sentence, "2개는" would not say of what.
    expect(endNotice(reason, { kept: 0, lost: 2 })).toBe(`${plain} 마지막 변경 2개는 저장소에 쓰지 못했고 임시본으로도 남기지 못했습니다.`);
  }
});

test('write-out notices: what is left, and that it ends by itself; stuck points at the notice that names the files', () => {
  expect(writeOutNotice({ kind: 'writing', left: 12 })).toBe('SchrodingerBuild: 남은 변경 12개를 저장소에 쓰는 중입니다. 다 쓰면 편집을 끝냅니다.');
  expect(writeOutNotice({ kind: 'writing' })).toBe('SchrodingerBuild: 남은 변경을 저장소에 쓰는 중입니다. 다 쓰면 편집을 끝냅니다.');
  expect(writeOutNotice({ kind: 'stuck', left: 3 })).toBe('SchrodingerBuild: 남은 변경 3개를 저장소에 쓰지 못하고 있습니다. 작업 공간 알림을 확인하세요.');
});

test('only an end the user asked for, with nothing lost, is no warning', () => {
  expect(endNoticeLevel('stopped')).toBe('info');
  expect(endNoticeLevel('stopped', { kept: 3, lost: 0 })).toBe('info');
  expect(endNoticeLevel('stopped', { kept: 0, lost: 1 })).toBe('warn');
  expect(endNoticeLevel('stopped', { kept: 0, lost: 'unknown' })).toBe('warn');
  for (const reason of END_REASONS) if (reason !== 'stopped') expect(endNoticeLevel(reason)).toBe('warn');
});

test('leftover notice: a container that went without the end flow', () => {
  expect(leftoverNotice({ unconfirmed: false, how: 'removed' })).toEqual({ level: 'info', text: '남은 컨테이너를 정리했습니다.' });
  expect(leftoverNotice({ unconfirmed: true, how: 'removed' })).toEqual({ level: 'warn', text: `남은 컨테이너를 정리했습니다. ${UNCONFIRMED}` });
  expect(leftoverNotice({ unconfirmed: true, how: 'gone' })).toEqual({ level: 'warn', text: `지난 편집 세션이 정상적으로 끝나지 않았습니다. ${UNCONFIRMED}` });
  expect(leftoverNotice({ unconfirmed: false, how: 'gone' })).toBeUndefined();
});

test('failure summaries keep the error name and function names only', () => {
  const secret = 'C:\\Users\\me\\secret-plan.txt';
  const err = new Error(`cannot open ${secret}`);
  err.stack = [
    `Error: cannot open ${secret}`,
    `    at readHead (file:///C:/Users/me/secret-plan/dist/extension.cjs:10:5)`,
    `    at async startEditingOnce (file:///C:/x/extension.cjs:20:3)`,
    `    at file:///C:/Users/me/secret-plan/anon.cjs:1:1`,
    `    at Object.<anonymous> (node:internal:1:1)`,
  ].join('\n');
  const summary = failureSummary(err);
  expect(summary).toBe('Error at readHead < startEditingOnce < ? < Object.<anonymous>');
  expect(summary).not.toContain('secret');

  const multiline = new Error(`first line\n    at ${'leakedName'} (${secret})`);
  multiline.stack = [`Error: ${multiline.message}`, '    at realFrame (file:///x.cjs:1:1)'].join('\n');
  expect(failureSummary(multiline)).toBe('Error at realFrame');

  const weird = Object.assign(new Error('x'), { name: `Bad ${secret}` });
  weird.stack = 'x';
  expect(failureSummary(weird)).toBe('Error');
  expect(failureSummary(secret)).toBe('error');
});

// M3-B final review: a host agent or credential channel the cleanup could not remove ends the session (fail closed).
test('host_forwarding ends the session with its own notice', () => {
  expect(isEndSessionReason('host_forwarding')).toBe(true);
  expect(endNotice('host_forwarding')).toContain('에이전트');
  expect(endNotice('host_forwarding')).toContain('자격 증명');
  // Agent host block design 4: a new VS Code release may have changed what the watch looks for.
  expect(endNotice('host_forwarding')).toContain('VS Code를 새 판으로 올린 뒤라면 SchrodingerBuild도 새 판이 필요할 수 있습니다.');
  // It also ends a session whose channel was removed.
  expect(endNotice('host_forwarding')).not.toContain('지우지 못해');
});

// Agent host block design 4 (6): an old watch says nothing about the channel. Restarting builds the images again,
// except a custom one.
test('a check without an answer ends the session with its own notice', () => {
  expect(forwardingEndReason('left')).toBe('host_forwarding');
  expect(forwardingEndReason('failed')).toBe('forwarding_unchecked');
  expect(isEndSessionReason('forwarding_unchecked')).toBe(true);
  expect(endNotice('forwarding_unchecked')).toContain('편집을 다시 시작하세요. 직접 만든 이미지를 쓴다면 이미지를 다시 만든 뒤 시작하세요.');
  // Nor is there an answer while the container is at its limit on tasks.
  const limit = runFlags[runFlags.indexOf('--pids-limit') + 1];
  expect(endNotice('forwarding_unchecked')).toContain(`컨테이너 안 프로세스와 스레드가 한도(${limit}개)에 닿아도 확인하지 못합니다.`);
});

// Agent host forwarding plan, Task 3: no editor version ends a session any more (PR #147's editor_forwarding).
test('an editor version is no end reason', () => {
  expect(isEndSessionReason('editor_forwarding')).toBe(false);
});

test('port_exposed ends the session with its own notice (M3-B design 5.10)', () => {
  expect(isEndSessionReason('port_exposed')).toBe(true);
  expect(endNotice('port_exposed')).toContain('remote.localPortHost');
  expect(endNotice('port_exposed')).toContain('localhost');
});
