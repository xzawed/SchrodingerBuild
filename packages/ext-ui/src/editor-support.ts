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

/**
 * First VS Code release whose agent host forwards the client's credentials into an attached container
 * (`agentHostClientForwarding.ts`, turned on for every `dev-container` and `attached-container` window with no setting).
 * It opens `/tmp/vscode-ah-fwd-*`: `git.sock`, an unauthenticated git credential endpoint the host answers with
 * `git credential fill`, and `ssh-agent.sock`. The cleanup of that measurement did not remove `git.sock`, so container
 * code could read the host's stored git credentials (M5-A e2e finding 1, on 1.150.0; 1.148.0 has none of this code).
 * `images/common/sbuild-watch` and `HOST_FORWARD_CLEANUP_SCRIPT` now remove it (agent host forwarding plan, Tasks 1-2);
 * refused until that plan's measurement passes (Task 3, requester decision 2026-12-12).
 */
export const HOST_FORWARDING_VSCODE_VERSION = '1.149.0';

/** The newest VS Code line that can edit, as shown to the user. */
export const MAX_VSCODE_LABEL = '1.148';

const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:-[0-9A-Za-z.]{1,32})?$/;

type Parts = [number, number, number];

function parts(version: string): Parts | undefined {
  const m = VERSION.exec(version);
  return m === null ? undefined : [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compare(a: Parts, b: Parts): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

export type EditorVerdict = { ok: true } | { ok: false; reason: 'tooOld' | 'hostForwarding'; shown?: string };

/**
 * Whether this editor can start an edit session. Cursor reports its VS Code engine (1.128.0 in Cursor 3.31.15), not its
 * own version, and its builds carry the fix; `engines.vscode` bounds it. Every other editor is judged as VS Code by
 * `vscode.version`. A pre-release suffix (`1.150.0-insider`) counts as its release. A version that does not parse is
 * refused: nothing tells whether it has the fix.
 */
export function editorVerdict(kind: EditorKind, version: string): EditorVerdict {
  if (kind === 'cursor') return { ok: true };
  const have = parts(version);
  if (have === undefined) return { ok: false, reason: 'tooOld' };
  if (compare(have, parts(MIN_VSCODE_VERSION)!) < 0) return { ok: false, reason: 'tooOld', shown: version };
  if (compare(have, parts(HOST_FORWARDING_VSCODE_VERSION)!) >= 0) {
    return { ok: false, reason: 'hostForwarding', shown: version };
  }
  return { ok: true };
}

/**
 * True on an editor whose agent host forwards host credentials into the container (`HOST_FORWARDING_VSCODE_VERSION`).
 * The container window checks this on every attach: a reattach (a leftover container, a reloaded window) does not pass
 * the local window's check, and on such an editor the session ends (`editor_forwarding`).
 */
export function forwardsHostCredentials(kind: EditorKind, version: string): boolean {
  const v = editorVerdict(kind, version);
  return !v.ok && v.reason === 'hostForwarding';
}

export function editorRefusedNotice(v: Extract<EditorVerdict, { ok: false }>): string {
  const which = v.shown !== undefined ? `VS Code ${v.shown}` : '이 편집기 버전';
  if (v.reason === 'hostForwarding') {
    return (
      `${which}에서는 편집을 시작할 수 없습니다. 이 버전부터 VS Code가 개발 컨테이너에 이 PC의 git 자격 증명과 SSH 에이전트를 넘기는데, ` +
      `이 확장이 아직 그것을 막지 못합니다. Cursor나 VS Code ${MAX_VSCODE_LABEL} 이하에서 편집하세요.`
    );
  }
  return `${which}에서는 편집을 시작할 수 없습니다. VS Code ${MIN_VSCODE_LABEL} 이상으로 업데이트한 뒤 다시 시도하세요.`;
}
