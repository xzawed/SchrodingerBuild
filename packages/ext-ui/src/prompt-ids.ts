// Stable ids for every prompt and notification the UI extension shows. The dev harness answers by id.

export const INPUT_IDS = ['server', 'projectId', 'email', 'password', 'otp'] as const;
export type InputId = (typeof INPUT_IDS)[number];

/** Answered from the accounts file only; never logged, never accepted from a queue. */
export const SECRET_INPUT_IDS: readonly InputId[] = ['email', 'password', 'otp'];

export const PICK_IDS = ['devImage'] as const;
export type PickId = (typeof PICK_IDS)[number];

/** Folder dialogs; the answer is an absolute host path, never logged. */
export const PICK_FOLDER_IDS = ['importSource'] as const;
export type PickFolderId = (typeof PICK_FOLDER_IDS)[number];

export const MESSAGE_IDS = [
  'endNotice.stopped',
  'endNotice.expired',
  'endNotice.revoked',
  'endNotice.unreachable',
  'endNotice.container_gone',
  'endNotice.workspace_lost',
  'endNotice.port_exposed',
  'endNotice.host_forwarding',
  'endNotice.forwarding_unchecked',
  'leftoverContainer',
  'containerInUse',
  'stopLiveConfirm',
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
  'editorTooOld',
  'containersExtensionMissing',
  'gitConfigReadFailed',
  'cloneIdInUse',
  'cloneInUse',
  'unsupportedRepoPath',
  'unsupportedDataPath',
  'projectConfigInvalid',
  'projectConfigDevInvalid',
  'dotGitUnsupported',
  'devCacheForeign',
  'devCacheFailed',
  'containerProxyInvalid',
  'languageBundleNotice',
  'languageExtensionDeclined',
  'rustAnalyzerUnsupportedArch',
  'csharpUnsupportedArch',
  'rustCodelldbLeftover',
  'rustDebugAdapterMissing',
  'languageToolsMissing',
  'workspaceExtensionNotice',
  'localPortHostExposed',
  'cloneForeignEntries',
  'cloneNotReopened',
  'cloneForeignEntriesAfterCrash',
  'cloneForeignEntriesAtStart',
  // Under 32 characters: the dev harness log treats longer ids as tokens and redacts them (dev-log.ts).
  'cloneForeignEntriesMidSession',
  'projectConfigUnreadable',
  'projectConfigUnknownKeys',
  'dockerUnavailable',
  'imageBuildFailed',
  'imageLabelMissing',
  'customImagePullFailed',
  'customImageRejected',
  'dataDirFailed',
  'dataDirOverlap',
  'repoMountUnsafe',
  'dockerRunFailed',
  'machineSettingsFailed',
  'mavenProxySettingsFailed',
  'noSessionToLogout',
  'loggedOut',
  'notEditing',
  'containerSetupFailed',
  'workspaceInstallFailed',
  'languageExtensionFailed',
  'untitledClosed',
  'untitledBackup',
  'notHere',
  'commandFailed',
  'rekeyNotHere',
  'rekeyNotReady',
  'rekeyConfirm',
  'rekeyInProgress',
  'rekeyStale',
  'rekeyLeaseLost',
  'rekeyIncomplete',
  'rekeyDone',
  'rekeyFailed',
  'importNotConnected',
  'importRepoNotEmpty',
  'importSourceInvalid',
  'importConfirm',
  'importDone',
  'importNotEmpty',
  'importTooLarge',
  'importFailed',
  'gitMarkResolved',
  'gitMarkResolveFailed',
  'gitCommitted',
  'gitCommitFailed',
  'gitStageIncomplete',
  // M13 design 5.9: every stop of a start with dev.target, each with the open-without-target button.
  'devTargetConfigInvalid',
  'devTargetNeedsLanguage',
  'devTargetDockerfileUnreadable',
  'devTargetBuildFailed',
  'devTargetOverlayFailed',
  'devTargetUnsupported',
  'devTargetHiddenContent',
  'devTargetRejected',
  'devTargetMountClash',
] as const;
export type MessageId = (typeof MESSAGE_IDS)[number];

/** Button labels of the notifications that have buttons, keyed by a stable choice id. */
export const BUTTONS = {
  detectNotice: { start: '편집 시작', later: '나중에' },
  leftoverContainer: { reconnect: '다시 연결', cleanup: '정리' },
  stopLiveConfirm: { stop: '끝내기' },
  connected: { start: '편집 시작' },
  notProtected: { connect: '연결' },
  rekeyConfirm: { proceed: '진행' },
  importConfirm: { import: '가져오기' },
  importNotConnected: { connect: '연결' },
  cloneForeignEntries: { copyPath: '경로 복사', open: '그래도 열기' },
  // M13 design 5.2, 5.9: the only way past a stop is to open without the target (or the file's settings) this once.
  projectConfigUnreadable: { open: '이번만 기본 설정으로 열기' },
  projectConfigInvalid: { open: '이번만 기본 설정으로 열기' },
  devTargetConfigInvalid: { open: '이번만 대상 환경 없이 열기' },
  devTargetNeedsLanguage: { open: '이번만 대상 환경 없이 열기' },
  devTargetDockerfileUnreadable: { open: '이번만 대상 환경 없이 열기' },
  devTargetBuildFailed: { open: '이번만 대상 환경 없이 열기' },
  devTargetOverlayFailed: { open: '이번만 대상 환경 없이 열기' },
  devTargetUnsupported: { open: '이번만 대상 환경 없이 열기' },
  devTargetHiddenContent: { open: '이번만 대상 환경 없이 열기' },
  devTargetRejected: { open: '이번만 대상 환경 없이 열기' },
  devTargetMountClash: { open: '이번만 대상 환경 없이 열기' },
} as const satisfies Partial<Record<MessageId, Record<string, string>>>;
export type ButtonPromptId = keyof typeof BUTTONS;

export function isButtonPrompt(id: string): id is ButtonPromptId {
  return Object.hasOwn(BUTTONS, id);
}
