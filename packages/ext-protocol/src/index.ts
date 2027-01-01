/** Commands the workspace extension (in the container) exposes to the UI extension (on the host). */
export const WS = {
  // () => string (package.json version). The UI reinstalls the workspace extension only when this differs
  // from the bundled version. Any change to the bundled code (these commands, ext-workspace, sync, crypto,
  // ext-protocol sources) needs a new sbuild-workspace version. CI checks it in PRs (scripts/check-ws-bump.mjs).
  version: 'sbuild.ws.version',
  scanVersions: 'sbuild.ws.scanVersions', // ({ projectId }) => number[]
  start: 'sbuild.ws.start', // (...StartArgs) => StartResult
  ping: 'sbuild.ws.ping', // () => PingResult
  addKeys: 'sbuild.ws.addKeys', // (...AddKeysArgs) => void
  // ({ repoRels: string[] }) => void: repo-relative paths with `/` separators; '' means the whole repo.
  repoChanged: 'sbuild.ws.repoChanged',
  stop: 'sbuild.ws.stop', // () => StopResult: what the clone did not get is a draft then, and the keys are gone
  flush: 'sbuild.ws.flush', // () => FlushResult: writes what the clone does not have yet; the session stays open
  rekey: 'sbuild.ws.rekey', // () => RekeyResult
  importCode: 'sbuild.ws.importCode', // () => ImportCodeResult
  gitState: 'sbuild.ws.gitState', // (GitStateArgs) => void
  gitSummary: 'sbuild.ws.gitSummary', // () => GitSummary
  historySummary: 'sbuild.ws.historySummary', // () => HistorySummary
} as const;

export const WS_EXTENSION_ID = 'sbuild.sbuild-workspace';

/** Sent as `Uint8Array`; arrives on the other side as `ArrayBuffer`. */
export type KeyBytes = Uint8Array | ArrayBuffer;

/*
 * Binary wire rule (measured in both editors): a command argument that crosses to the other extension
 * host keeps its bytes in both Cursor and VS Code only as a top-level argument. Cursor also keeps them in
 * array elements; VS Code 1.144 does not. Plain objects are JSON-serialized as they are, so a Uint8Array
 * inside one arrives as {"0":..,"1":..}. Every key therefore travels as its own top-level argument;
 * objects carry metadata only.
 */

export interface VersionedKey {
  version: number;
  key: KeyBytes;
}

export interface StartMeta {
  projectId: string;
  activeVersion: number;
  /** `versions[i]` is the version of `keys[i]`; includes `activeVersion`, no repeats. */
  versions: number[];
  /** 0 turns the ignored-file vault off: no restore, update or delete, and its records stay as they are. */
  ignoredMaxBytes: number;
  /**
   * Versions the server answered with 410 KEY_DESTROYED. Draft and vault records of these versions are
   * deleted when their key is not among `versions`. Distinct, at most `MAX_DESTROYED_VERSIONS`.
   */
  destroyedVersions: number[];
  /** `isEndSignalName`. Anything of this name in the outbox ends the session as `WS.stop` does. */
  endSignal: string;
}

export const MAX_DESTROYED_VERSIONS = 1000;

export type StartArgs = [meta: StartMeta, nameKey: KeyBytes, ...keys: KeyBytes[]];

export function encodeStartArgs(p: {
  projectId: string;
  activeVersion: number;
  nameKey: KeyBytes;
  keys: readonly VersionedKey[];
  ignoredMaxBytes: number;
  destroyedVersions: readonly number[];
  endSignal: string;
}): StartArgs {
  return [
    {
      projectId: p.projectId,
      activeVersion: p.activeVersion,
      versions: p.keys.map((k) => k.version),
      ignoredMaxBytes: p.ignoredMaxBytes,
      destroyedVersions: [...p.destroyedVersions],
      endSignal: p.endSignal,
    },
    p.nameKey,
    ...p.keys.map((k) => k.key),
  ];
}

/** Counts only: no plaintext paths cross back to the UI extension. */
export interface StartResult {
  files: number;
  pendingVersions: number[];
  issues: number;
  /** `discarded`: records deleted because their key version was destroyed. */
  drafts: { restored: number; copies: number; kept: number; discarded: number };
  ignored: { restored: number; kept: number; discarded: number };
}

/** `WS.rekey`: counts and versions only. */
export interface RekeyResult {
  /** The active version the files were rewritten with. */
  version: number;
  rewritten: number;
  current: number;
  unavailable: number;
  unavailableVersions: number[];
  /** Left alone because their version is above `version`. */
  newer: number;
  /** Left alone because they changed between the read and the write. */
  changed: number;
  failed: number;
  missingVersions: number[];
  skipped: number;
}

/** `WS.importCode`: counts only. `issues` is the session's issue count after the import. */
export type ImportCodeResult =
  | { ok: true; files: number; bytes: number; ignored: number; skipped: number; issues: number }
  | { ok: false; reason: 'no-session' | 'no-source' | 'not-empty' | 'too-large' | 'failed' };

export interface PingResult {
  pendingVersions: number[];
  /** Issues reported so far. Only the e2e harness reads this one and `ignoredSkipped`. */
  issues: number;
  engineStopped: boolean;
  /** Ignored files not vaulted this session. */
  ignoredSkipped: number;
}

export interface AddKeysMeta {
  /** `versions[i]` is the version of `keys[i]`, no repeats. */
  versions: number[];
  activeVersion?: number;
  /** Versions the server answered with 404 or 410. */
  unavailable?: number[];
  /** The subset of `unavailable` the server answered with 410 KEY_DESTROYED. */
  destroyed?: number[];
}

export type AddKeysArgs = [meta: AddKeysMeta, ...keys: KeyBytes[]];

export function encodeAddKeysArgs(p: {
  keys: readonly VersionedKey[];
  activeVersion?: number;
  unavailable?: readonly number[];
  destroyed?: readonly number[];
}): AddKeysArgs {
  const meta: AddKeysMeta = { versions: p.keys.map((k) => k.version) };
  if (p.activeVersion !== undefined) meta.activeVersion = p.activeVersion;
  if (p.unavailable !== undefined) meta.unavailable = [...p.unavailable];
  if (p.destroyed !== undefined) meta.destroyed = [...p.destroyed];
  return [meta, ...p.keys.map((k) => k.key)];
}

export const REPO_ROOT = '/repo';
export const WORKSPACE_ROOT = '/workspace';
export const DRAFTS_ROOT = '/drafts';
/** Where the engine writes ciphertext for the host to apply to the clone (M7); the only writable host mount besides drafts and ignored. */
export const OUTBOX_ROOT = '/outbox';
export const IGNORED_ROOT = '/ignored';
/** The plaintext source of an import, mounted read-only. */
export const IMPORT_ROOT = '/import';
export const ALIVE_FILE = '/run/sbuild/alive';
export const PING_DEADLINE_MS = 290_000;

export const DEFAULT_IGNORED_MAX_BYTES = 1_048_576;
export const MAX_IGNORED_MAX_BYTES = 100 * 1024 * 1024;

export {
  END_SIGNAL_CHECK_MS,
  END_SIGNAL_LATE_MAX_MS,
  END_STEP,
  FLUSH_MS,
  type FlushResult,
  NO_HOST_STEP,
  type StopResult,
  isEndSignalName,
  parseFlushResult,
  parseStopResult,
} from './end.js';
export { noticeText } from './notice-text.js';

export {
  BUILTIN_DEV_IMAGES,
  type BuiltinDevImage,
  DEV_CACHE_NAMES,
  DEV_TARGET_NAME,
  type DevCacheName,
  type DevConfig,
  type DevConfigField,
  type DevImageSpec,
  MAX_PROJECT_CONFIG_BYTES,
  PROJECT_CONFIG_FILE,
  type ProjectConfig,
  ProjectConfigError,
  type ProjectConfigField,
  isBuiltinDevImage,
  isImageRef,
  loadConfigDocument,
  parseProjectConfig,
} from './project-config.js';

export {
  MAX_COMMIT_MESSAGE_BYTES,
  MAX_GIT_ENTRIES,
  MAX_MARK_RESOLVED,
  MAX_OBJECT_BYTES,
  MAX_READ_OBJECTS,
  MAX_WRITE_PATHS,
  MIN_GIT_VERSION,
  UI_GIT,
  type ChangedEntry,
  type CommitArgs,
  type CommitRefusal,
  type CommitResult,
  type ConflictStyle,
  type FileMode,
  type GitEntry,
  type GitOperation,
  type GitStateArgs,
  type GitSummary,
  type GitUnavailableReason,
  type MarkResolvedArgs,
  type MarkResolvedResult,
  type PathGroupsArgs,
  type ReadObjectsArgs,
  type ReadObjectsResult,
  type StageResult,
  type StagedChange,
  type StagedRow,
  type UnmergedCode,
  type UnstageResult,
  type UnstagedChange,
  type WriteRefusal,
  isObjectId,
  isRepoPath,
  parseCommitArgs,
  parseGitState,
  parseMarkResolvedArgs,
  parsePathGroupsArgs,
  parseReadObjectsArgs,
  stagedDigest,
  stagedRowsOf,
} from './git.js';

export {
  HISTORY_BOUNDARY_REASONS,
  HISTORY_PAGE,
  HISTORY_SUMMARY_HAS_CODES_ONLY,
  MAX_BODY_CHARS,
  MAX_CHANGE_COMMITS,
  MAX_PARENTS,
  MAX_PERSON_CHARS,
  MAX_REFS,
  MAX_REF_CHARS,
  MAX_SKIP,
  MAX_SUBJECT_CHARS,
  UI_GIT_HISTORY,
  type ChangeEntry,
  type ChangeStatus,
  type ChangesArgs,
  type ChangesResult,
  type CommitChanges,
  type CommitInfo,
  type CompareArgs,
  type CompareMode,
  type CompareResult,
  type GitPerson,
  type GitRef,
  type HistoryBoundaryReason,
  type HistoryFailure,
  type HistorySummary,
  type HistorySummaryLeavesAreCodes,
  type HistoryUnavailableReason,
  type LogArgs,
  type LogResult,
  type RefKind,
  type RefsResult,
  parseChangesArgs,
  parseChangesResult,
  parseCompareArgs,
  parseCompareResult,
  parseLogArgs,
  parseLogResult,
  parseRefsResult,
} from './history.js';

export {
  MAX_REPO_OPS,
  UI_REPO,
  type RepoApplyArgs,
  type RepoApplyResult,
  type RepoExpect,
  type RepoOp,
  type RepoOpResult,
  isEncryptedName,
  isEncryptedRepoPath,
  isEntryId,
  isNonceHex,
  isWellFormedOp,
  parseRepoApplyArgs,
  parseRepoApplyResult,
} from './repo.js';
