import { ApiError, NetworkError } from '@sbuild/edit-client';
import type { EndCounts } from './state-keys.js';
import { changesLeft } from './status.js';
import type { WriteOutView } from './write-out.js';

export type EndSessionReason =
  | 'stopped'
  | 'expired'
  | 'revoked'
  | 'unreachable'
  | 'container_gone'
  | 'workspace_lost'
  | 'port_exposed'
  | 'host_forwarding'
  | 'forwarding_unchecked';

export const END_REASONS: readonly EndSessionReason[] = [
  'stopped',
  'expired',
  'revoked',
  'unreachable',
  'container_gone',
  'workspace_lost',
  'port_exposed',
  'host_forwarding',
  'forwarding_unchecked',
];

/** Why a session ends after a host forwarding check that was not clean (`hostForwardResult`). */
export function forwardingEndReason(result: 'left' | 'failed'): EndSessionReason {
  return result === 'left' ? 'host_forwarding' : 'forwarding_unchecked';
}

export function isEndSessionReason(value: unknown): value is EndSessionReason {
  return typeof value === 'string' && (END_REASONS as readonly string[]).includes(value);
}

const UNCONFIRMED = '마지막 변경이 저장소에 쓰였는지 확인하지 못했습니다.';

/** Shown in the local window after the session ended. `counts`: what the clone did not get (session-end design 5.5). */
export function endNotice(reason: EndSessionReason, counts: EndCounts = { kept: 0, lost: 0 }): string {
  const { kept, lost } = counts;
  const said = [reasonText(reason)];
  if (kept > 0) said.push(`저장한 파일 ${kept}개를 저장소에 쓰지 못해 임시본으로 남겼습니다. 다음 편집 시작 때 되살립니다.`);
  if (lost === 'unknown') said.push(UNCONFIRMED);
  else if (lost > 0) said.push(kept > 0 ? `${lost}개는 남기지 못했습니다.` : `마지막 변경 ${lost}개는 저장소에 쓰지 못했고 임시본으로도 남기지 못했습니다.`);
  return said.join(' ');
}

export function endNoticeLevel(reason: EndSessionReason, counts?: EndCounts): 'info' | 'warn' {
  return reason === 'stopped' && (counts === undefined || counts.lost === 0) ? 'info' : 'warn';
}

/** The notice of a stop that first writes what is left (write-out.ts). */
export function writeOutNotice(view: WriteOutView): string {
  if (view.kind === 'stuck') return `SchrodingerBuild: 남은 변경 ${view.left}개를 저장소에 쓰지 못하고 있습니다. 작업 공간 알림을 확인하세요.`;
  return `SchrodingerBuild: ${changesLeft(view.kind === 'writing' ? view.left : undefined)} 저장소에 쓰는 중입니다. 다 쓰면 편집을 끝냅니다.`;
}

/** A container that went without the end flow: removed from here, or (`gone`) it had stopped by itself. Undefined: nothing to say. */
export function leftoverNotice(p: { syncStarted: boolean; how: 'removed' | 'gone' }): { level: 'info' | 'warn'; text: string } | undefined {
  if (!p.syncStarted) return p.how === 'removed' ? { level: 'info', text: '남은 컨테이너를 정리했습니다.' } : undefined;
  const what = p.how === 'removed' ? '남은 컨테이너를 정리했습니다.' : '지난 편집 세션이 정상적으로 끝나지 않았습니다.';
  return { level: 'warn', text: `${what} ${UNCONFIRMED}` };
}

/** Design 3.5 for the first three after 'stopped'. */
function reasonText(reason: EndSessionReason): string {
  switch (reason) {
    case 'stopped':
      return '편집을 종료했습니다. 창이 암호문 보기로 돌아왔습니다.';
    case 'expired':
      return '편집 키가 만료되었습니다. 다시 인증하면 이어서 작업할 수 있습니다.';
    case 'revoked':
      return '편집 권한이 회수되었습니다.';
    case 'unreachable':
      return '인증 서버에 연결할 수 없어 편집을 잠갔습니다.';
    case 'container_gone':
      return '개발 컨테이너가 사라져 편집을 끝냈습니다. 다시 편집을 시작하세요.';
    case 'workspace_lost':
      return '컨테이너 쪽 동기화가 멈춰 편집을 끝냈습니다. 다시 편집을 시작하세요.';
    case 'port_exposed':
      return '편집기 설정 remote.localPortHost가 localhost가 아니게 바뀌어 편집 세션을 끝냈습니다. 전달한 포트가 LAN에 열리지 않도록 localhost로 되돌린 뒤 다시 시작하세요.';
    case 'host_forwarding':
      return '이 PC의 에이전트나 자격 증명으로 가는 통로가 컨테이너에 생겨 편집을 끝냈습니다. 그동안 컨테이너 안 코드가 이 PC의 키를 썼을 수 있습니다. 다시 편집을 시작하세요. VS Code를 새 판으로 올린 뒤라면 SchrodingerBuild도 새 판이 필요할 수 있습니다.';
    case 'forwarding_unchecked':
      return '이 PC의 자격 증명으로 가는 통로가 컨테이너에 생겼는지 확인하지 못해 편집을 끝냈습니다. 편집을 다시 시작하세요. 직접 만든 이미지를 쓴다면 이미지를 다시 만든 뒤 시작하세요. 컨테이너 안 프로세스와 스레드가 한도(16384개)에 닿아도 확인하지 못합니다. 빌드나 시험이 프로세스를 끝없이 만들지 않는지 보세요.';
  }
}

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const FRAME = /^\s*at\s+(?:async\s+)?([\w$.<>]+)\s+\(/;

/** `err.name` when it is a plain identifier; editor errors give no guarantee about it. */
export function safeErrorName(err: unknown): string {
  if (!(err instanceof Error)) return 'error';
  return /^\w{1,64}$/.test(err.name) ? err.name : 'Error';
}

/** Error name plus the calling function names of the first stack frames. Messages and paths may carry secrets or plaintext names; neither is kept. */
export function failureSummary(err: unknown, maxFrames = 6): string {
  if (!(err instanceof Error)) return 'error';
  const name = safeErrorName(err);
  // The stack starts with "<name>: <message>"; a message line could look like a frame.
  const headerLines = err.message.split('\n').length;
  const frames = (err.stack ?? '')
    .split('\n')
    .slice(headerLines)
    .map((line) => FRAME.exec(line)?.[1] ?? (/^\s*at\s/.test(line) ? '?' : undefined))
    .filter((frame): frame is string => frame !== undefined)
    .slice(0, maxFrames);
  return frames.length > 0 ? `${name} at ${frames.join(' < ')}` : name;
}

/** Login and edit session issuance errors. Only the server's error code ever reaches the text. */
export function loginErrorNotice(err: unknown): string {
  if (err instanceof NetworkError) return '인증 서버에 연결할 수 없습니다. 서버 주소와 네트워크를 확인하세요.';
  const code = err instanceof ApiError && CODE.test(err.code) ? err.code : 'UNKNOWN';
  switch (code) {
    case 'INVALID_CREDENTIALS':
      return '이메일, 비밀번호 또는 OTP가 맞지 않습니다.';
    case 'ACCOUNT_LOCKED':
      return '계정이 잠겼습니다. 메일로 받은 해제 링크를 확인하세요.';
    case 'RATE_LIMITED':
      return '시도가 너무 많습니다. 잠시 뒤 다시 시도하세요.';
    case 'REAUTH_REQUIRED':
      return '다시 로그인해야 합니다. 비밀번호와 OTP를 새로 입력하세요.';
    case 'FORBIDDEN':
      return '이 프로젝트의 멤버가 아닙니다.';
    default:
      return `편집을 시작하지 못했습니다(${code}).`;
  }
}
