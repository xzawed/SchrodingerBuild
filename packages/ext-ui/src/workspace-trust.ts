// Workspace trust notices of the local window. No vscode: the tests load it.
//
// With the editor's workspace trust off, every folder counts as trusted (`isTrusted` is true): the editor follows the
// tasks and settings stored in a folder as it opens it, without a question. Cursor ships it off (measured on 3.31.15),
// VS Code on (1.151.1). A protected clone does not need trust: import, editing, tasks and debugging work with the local
// window untrusted, since the plaintext and the tools are in the container window. What stops in an untrusted local window
// is the editor's own git (it does not support untrusted folders) and, until the user agrees, its terminal; the texts say
// so. So the extension offers to turn trust on, and says once per clone that a trusted clone need not be trusted. The
// user's answer is the only thing that changes a setting.
import { folderTrustedNoticeKey, workspaceTrustAskedKey } from './state-keys.js';

/** An application setting: only its value in the user settings counts, and a change needs a restart of the editor. */
export const TRUST_SETTING = 'security.workspace.trust.enabled';

/** Stored under `workspaceTrustAskedKey` for "do not ask again"; an editor start is stored as digits. */
export const NEVER_ASK_TRUST = 'never';

export const TRUST_OFF_TEXT =
  '이 편집기는 작업 공간 신뢰가 꺼져 있어, 저장소 폴더에 든 작업과 설정이 폴더를 열 때 묻지 않고 적용될 수 있습니다. 켜면 편집기가 폴더마다 신뢰할지 묻습니다. 편집기를 다시 시작해야 적용됩니다. 보호된 저장소는 신뢰하지 않아도 편집할 수 있습니다. 다만 신뢰하지 않은 폴더에서는 로컬 창의 소스 제어가 꺼집니다. 켤까요?';

export const TRUST_WRITE_FAILED_TEXT = `작업 공간 신뢰를 켜지 못했습니다. 편집기의 사용자 설정에서 ${TRUST_SETTING}를 직접 켜세요.`;

export const CLONE_FOLDER_TRUSTED_TEXT =
  '이 저장소 폴더를 편집기가 신뢰하고 있어, 폴더에 든 작업과 설정이 적용될 수 있습니다. 보호된 저장소는 신뢰하지 않아도 편집할 수 있습니다. 필요 없으면 신뢰를 거두세요. 거두면 로컬 창의 소스 제어가 꺼집니다.';

export type TrustNotice = 'workspaceTrustOff' | 'cloneFolderTrusted';

/** Which notice a protected clone's local window shows, if any. Only `true` and `false` say how the editor is set. */
export function trustNotice(p: {
  /** The effective value of `TRUST_SETTING`. */
  setting: unknown;
  /** `vscode.workspace.isTrusted` */
  trusted: boolean;
  /**
   * The editor start this window belongs to: the process ID of the extension host's parent, which lives as long as the
   * editor does. `vscode.env.sessionId` does not tell, since the editor makes a new one for each window load and the
   * local window loads again after every session. A process ID the system uses again leaves out one start.
   */
  editorRun: string;
  /** Stored under `workspaceTrustAskedKey` and `folderTrustedNoticeKey`. */
  asked: unknown;
  folderShown: unknown;
}): TrustNotice | undefined {
  if (p.setting === false) return p.asked === NEVER_ASK_TRUST || p.asked === p.editorRun ? undefined : 'workspaceTrustOff';
  if (p.setting === true && p.trusted && p.folderShown !== true) return 'cloneFolderTrusted';
  return undefined;
}

/** What showing the notice records. "Later" and closing it need no record of their own: the next editor start asks again. */
export function trustNoticeWrites(
  notice: TrustNotice | undefined,
  p: { editorRun: string; root: string },
): Array<readonly [string, unknown]> {
  if (notice === 'workspaceTrustOff') return [[workspaceTrustAskedKey, p.editorRun]];
  if (notice === 'cloneFolderTrusted') return [[folderTrustedNoticeKey(p.root), true]];
  return [];
}
