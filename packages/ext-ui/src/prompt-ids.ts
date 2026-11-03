// Stable ids for every prompt and notification the UI extension shows. The dev harness answers by id.

export const INPUT_IDS = ['server', 'projectId', 'email', 'password', 'otp'] as const;
export type InputId = (typeof INPUT_IDS)[number];

/** Answered from the accounts file only; never logged, never accepted from a queue. */
export const SECRET_INPUT_IDS: readonly InputId[] = ['email', 'password', 'otp'];

export const PICK_IDS = ['devImage'] as const;
export type PickId = (typeof PICK_IDS)[number];

export const MESSAGE_IDS = [
  'endNotice.stopped',
  'endNotice.expired',
  'endNotice.revoked',
  'endNotice.unreachable',
  'endNotice.container_gone',
  'endNotice.workspace_lost',
  'leftoverContainer',
  'cleanupDone',
  'cleanupFailed',
  'detectNotice',
  'noLocalFolder',
  'projectMismatch',
  'gitConfigWriteFailed',
  'connected',
  'tokenCheckFailed',
  'loginFailed',
  'notProtected',
  'badProjectId',
  'containersExtensionMissing',
  'gitConfigReadFailed',
  'cloneIdInUse',
  'unsupportedRepoPath',
  'unsupportedDataPath',
  'projectConfigInvalid',
  'projectConfigUnreadable',
  'projectConfigUnknownKeys',
  'dockerUnavailable',
  'imageBuildFailed',
  'imageLabelMissing',
  'customImagePullFailed',
  'customImageRejected',
  'dataDirFailed',
  'dockerRunFailed',
  'machineSettingsFailed',
  'noSessionToLogout',
  'loggedOut',
  'notEditing',
  'containerSetupFailed',
  'workspaceInstallFailed',
  'languageExtensionFailed',
  'untitledModal',
  'untitledBackup',
  'notHere',
  'commandFailed',
] as const;
export type MessageId = (typeof MESSAGE_IDS)[number];

/** Button labels of the notifications that have buttons, keyed by a stable choice id. */
export const BUTTONS = {
  detectNotice: { start: '편집 시작', later: '나중에' },
  leftoverContainer: { reconnect: '다시 연결', cleanup: '정리' },
  connected: { start: '편집 시작' },
  notProtected: { connect: '연결' },
  untitledModal: { continue: '계속' },
} as const satisfies Partial<Record<MessageId, Record<string, string>>>;
export type ButtonPromptId = keyof typeof BUTTONS;

export function isButtonPrompt(id: string): id is ButtonPromptId {
  return Object.hasOwn(BUTTONS, id);
}
