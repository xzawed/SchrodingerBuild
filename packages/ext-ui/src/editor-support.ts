import type { EditorKind } from './container.js';

/**
 * Oldest VS Code release that can edit. Up to 1.132.0 the extension host hands a command's byte argument to the handler
 * as the whole RPC message buffer instead of its own bytes (`extHostCommands`, `return obj.buffer.buffer`; the 1.132.1
 * security release copies the bytes instead), so `WS.start` cannot take the keys ("nameKey must be 32 bytes", M4 e2e on
 * 1.120.0). 1.144.0 is the oldest release the product was measured on end to end (M2-B1). Of the releases in between,
 * only 1.132.1 was tried, for one import and stop (2026-12-06).
 */
export const MIN_VSCODE_VERSION = '1.144.0';

/** As shown to the user. */
export const MIN_VSCODE_LABEL = '1.144';

// There is no newest release. From 1.149.0 the agent host forwards the host's git credentials and SSH agent into an
// attached container (`/tmp/vscode-ah-fwd-*`, M5-A e2e finding 1). `images/common/sbuild-watch` ends that process before
// it does, and a session that saw such a folder ends (`hostForwardResult`, agent host block design). PR #147's refusal
// of those releases was lifted after the agent host forwarding plan's measurement (Task 3).

const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:-[0-9A-Za-z.]{1,32})?$/;

function parts(version: string): [number, number, number] | undefined {
  const m = VERSION.exec(version);
  return m === null ? undefined : [Number(m[1]), Number(m[2]), Number(m[3])];
}

export type EditorVerdict = { ok: true } | { ok: false; shown?: string };

/**
 * Whether this editor can start an edit session. Cursor reports its VS Code engine (1.128.0 in Cursor 3.31.15), not its
 * own version, and its builds carry the fix; `engines.vscode` bounds it. Every other editor is judged as VS Code by
 * `vscode.version`. A pre-release suffix (`1.150.0-insider`) counts as its release. A version that does not parse is
 * refused: nothing tells whether it has the fix.
 */
export function editorVerdict(kind: EditorKind, version: string): EditorVerdict {
  if (kind === 'cursor') return { ok: true };
  const have = parts(version);
  const min = parts(MIN_VSCODE_VERSION)!;
  if (have === undefined) return { ok: false };
  for (let i = 0; i < 3; i++) {
    if (have[i] !== min[i]) return have[i] > min[i] ? { ok: true } : { ok: false, shown: version };
  }
  return { ok: true };
}

export function editorTooOldNotice(v: Extract<EditorVerdict, { ok: false }>): string {
  const which = v.shown !== undefined ? `VS Code ${v.shown}` : '이 편집기 버전';
  return `${which}에서는 편집을 시작할 수 없습니다. VS Code ${MIN_VSCODE_LABEL} 이상으로 업데이트한 뒤 다시 시도하세요.`;
}
