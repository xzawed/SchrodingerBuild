export type UiState =
  | { kind: 'local' }
  | {
      kind: 'editing';
      remainingSec: number;
      connected: boolean;
      failingForSec: number;
      rekeyRequired: boolean;
      /** A stop is writing what is left first (write-out.ts); `left` is absent where the count is not known. */
      writing?: { left?: number };
    };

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

/** As the object of a sentence; without a number where the count is not known. */
export function changesLeft(left: number | undefined): string {
  return left === undefined ? '남은 변경을' : `남은 변경 ${left}개를`;
}

export function statusText(s: UiState): string {
  if (s.kind === 'local') return '$(lock) SchrodingerBuild: 보호된 프로젝트';
  const parts = [
    s.writing === undefined
      ? `$(unlock) 편집 중 · 남은 시간 ${remaining(s.remainingSec)}`
      : `$(sync~spin) ${changesLeft(s.writing.left)} 저장소에 쓰는 중`,
  ];
  if (!s.connected) parts.push(`$(warning) 서버 연결 끊김 ${elapsed(s.failingForSec)}째`);
  if (s.rekeyRequired && s.writing === undefined) parts.push('재암호화 필요');
  return parts.join(' · ');
}

/** What a click on the item does. While a rekey is needed it starts one; stopping stays in the command palette. */
export function statusCommand(s: UiState): string {
  if (s.kind === 'local') return 'sbuild.startEditing';
  return s.rekeyRequired && s.writing === undefined ? 'sbuild.rekey' : 'sbuild.stopEditing';
}
