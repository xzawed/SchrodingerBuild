import type { MailMessage } from './notifier.js';

// Bodies carry only a link or a code. Never put an OTP secret or an otpauth:// URI in mail.

const SUBJECT_PREFIX = '[SchrodingerBuild]';

export function unlockMail(to: string, url: string, windowMin: number): MailMessage {
  return {
    to,
    subject: `${SUBJECT_PREFIX} 계정이 잠겼습니다`,
    text: [
      '로그인 실패가 반복되어 계정이 잠겼습니다.',
      '',
      '아래 링크를 열고 "잠금 해제" 버튼을 누르세요.',
      `해제한 뒤 ${windowMin}분 안에 비밀번호와 OTP 코드로 로그인해야 합니다.`,
      '',
      url,
      '',
      '본인이 시도한 것이 아니라면 이 링크를 쓰지 말고 관리자에게 알려 비밀번호 재설정을 요청하세요.',
    ].join('\n'),
  };
}

export function inviteCodeMail(to: string, code: string, ttlMin: number): MailMessage {
  return {
    to,
    subject: `${SUBJECT_PREFIX} 초대 확인 코드`,
    text: [
      '초대 링크에서 아래 확인 코드를 입력하세요.',
      '',
      `확인 코드: ${code}`,
      '',
      `코드는 ${ttlMin}분 동안 유효합니다.`,
      '초대를 요청한 적이 없다면 이 메일을 무시하세요.',
    ].join('\n'),
  };
}

const CHANGED: Record<'password' | 'totp' | 'all', string> = {
  password: '비밀번호가 변경되었습니다',
  totp: 'OTP가 다시 등록되었습니다',
  all: '비밀번호와 OTP가 등록되었습니다',
};

export function credentialChangedMail(to: string, kind: 'password' | 'totp' | 'all'): MailMessage {
  const what = CHANGED[kind];
  return {
    to,
    subject: `${SUBJECT_PREFIX} ${what}`,
    text: [
      `계정의 ${what}.`,
      '',
      '본인이 한 일이 아니라면 즉시 관리자에게 알리세요.',
    ].join('\n'),
  };
}
