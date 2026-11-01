export type UiState =
  | { kind: 'local'; protectedRepo: boolean }
  | { kind: 'editing'; remainingSec: number; connected: boolean; failingForSec: number; rekeyRequired: boolean };

function remaining(sec: number): string {
  const minutes = Math.floor(Math.max(0, sec) / 60);
  if (minutes < 1) return '1분 미만';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}시간 ${m}분` : `${m}분`;
}

function elapsed(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}분 ${s % 60}초` : `${s}초`;
}

export function statusText(s: UiState): string {
  if (s.kind === 'local') {
    return s.protectedRepo ? '$(lock) SchrodingerBuild: 보호된 프로젝트' : '$(lock) SchrodingerBuild';
  }
  const parts = [`$(unlock) 편집 중 · 남은 시간 ${remaining(s.remainingSec)}`];
  if (!s.connected) parts.push(`$(warning) 서버 연결 끊김 ${elapsed(s.failingForSec)}째`);
  if (s.rekeyRequired) parts.push('재암호화 필요');
  return parts.join(' · ');
}
