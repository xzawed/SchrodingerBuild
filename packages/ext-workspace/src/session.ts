import { constants, existsSync } from 'node:fs';
import { lstat, open, readdir, utimes, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { KEY_LENGTH, zeroize } from '@sbuild/crypto';
import {
  ALIVE_FILE,
  DRAFTS_ROOT,
  END_SIGNAL_CHECK_MS,
  END_SIGNAL_LATE_MAX_MS,
  FLUSH_MS,
  IGNORED_ROOT,
  IMPORT_ROOT,
  MAX_DESTROYED_VERSIONS,
  MAX_IGNORED_MAX_BYTES,
  MAX_PROJECT_CONFIG_BYTES,
  OUTBOX_ROOT,
  PING_DEADLINE_MS,
  REPO_ROOT,
  WORKSPACE_ROOT,
  type AddKeysMeta,
  type FlushResult,
  type GitSummary,
  type ImportCodeResult,
  type KeyBytes,
  type PingResult,
  type RekeyResult,
  type StartMeta,
  type StartResult,
  type StopResult,
  isEndSignalName,
  parseProjectConfig,
} from '@sbuild/ext-protocol';
import {
  type ConsumedDraft,
  type ContentRecord,
  DEFAULT_VAULT_EXCLUDES,
  DEFAULT_VAULT_MAX_FILES,
  DEFAULT_VAULT_MAX_TOTAL_BYTES,
  DraftStore,
  ImportTargetNotEmptyError,
  ImportTooLargeError,
  KeyRing,
  type DraftInput,
  type DraftRestore,
  type RepoWriter,
  type SyncEngine,
  type SyncEngineOptions,
  type SyncIssue,
  type Unwritten,
  type VaultSkipReason,
  scanRepoVersions,
  sha256hex,
} from '@sbuild/sync';
import { type EndStepDeps, HeldDrafts, endStep } from './end-step.js';
import { type GitHost, GitModel, emptyGitSummary } from './git-model.js';
import { GitWriter } from './git-write.js';
import { type HistoryHost, HistoryModel } from './history-model.js';
import { NO_OUTBOX_MESSAGE, REPO_BATCH_BYTES, REPO_BATCH_OPS } from './host-repo-writer.js';
import { FeatureCache } from './pair-reads.js';

export interface Disposable {
  dispose(): void;
}

export type EngineLike = Pick<
  SyncEngine,
  | 'adoptBases'
  | 'initialLoad'
  | 'fullRescan'
  | 'flushWorkspace'
  | 'unwritten'
  | 'sealIgnored'
  | 'enqueueWorkspace'
  | 'enqueueRepo'
  | 'addKey'
  | 'markUnavailable'
  | 'setActive'
  | 'pendingVersions'
  | 'stopped'
  | 'idle'
  | 'dispose'
  | 'enableVault'
  | 'restoreVault'
  | 'runExclusive'
  | 'isIgnoredPath'
  | 'contentRecord'
  | 'vaultSkipped'
  | 'rekeyRepo'
  | 'importFrom'
  | 'interruptLong'
  | 'readGitObject'
  | 'decryptRepoPath'
  | 'encryptRepoPath'
  | 'writeMergeResult'
  | 'settlePath'
>;

export const RESCAN_INTERVAL_MS = 120_000;
export const DEADLINE_CHECK_MS = 5_000;

export const NOT_SBUILD_CONTAINER = 'not an sbuild container';

export const LOCKED_MESSAGE =
  `SchrodingerBuild: UI 확장의 응답이 ${PING_DEADLINE_MS / 1000}초 동안 없어 편집을 잠갔습니다. ` +
  '동기화를 멈췄고 키를 지웠습니다. 컨테이너는 곧 종료됩니다.';

// ---- keys ----------------------------------------------------------------------------------

/** Copies key bytes into a new Buffer and zeroes the source view (only the view, not its whole backing store). */
export function toBuffer(bytes: KeyBytes): Buffer {
  let view: Uint8Array;
  if (bytes instanceof ArrayBuffer) view = new Uint8Array(bytes);
  else if (ArrayBuffer.isView(bytes)) view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  else throw new TypeError('key must be a Uint8Array or an ArrayBuffer');
  const copy = Buffer.alloc(view.byteLength);
  copy.set(view);
  view.fill(0);
  return copy;
}

const isKeyBytes = (value: unknown): value is KeyBytes =>
  value instanceof ArrayBuffer || ArrayBuffer.isView(value);

/** DEK versions are uint32 in the file header. */
const isVersion = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 0xffffffff;

/** Same rule as the file header in `@sbuild/crypto` (`serializeHeader`). */
const PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function checkProjectId(value: unknown): string {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    throw new TypeError('projectId must be a lowercase UUID');
  }
  return value;
}

// Bytes reach a command as top-level arguments and, in Cursor, also as array elements (see the wire rule
// in @sbuild/ext-protocol). Every such value is copied and its source zeroed before anything is validated,
// so a rejected call leaves no key bytes behind in the arguments either.

/** Zeroes every binary value the editor can deliver in `value`: itself if binary, else array elements, recursively. */
function discardBinary(value: unknown): void {
  if (isKeyBytes(value)) zeroize(toBuffer(value));
  else if (Array.isArray(value)) for (const item of value) discardBinary(item);
}

/** Zeroes every key view in start/addKeys arguments that will not be used. */
export function discardKeys(args: readonly unknown[]): void {
  for (const arg of args) discardBinary(arg);
}

const takeKey = (value: unknown): Buffer | undefined => {
  if (isKeyBytes(value)) return toBuffer(value);
  discardBinary(value);
  return undefined;
};

function zeroTaken(...taken: Array<Buffer | undefined>): void {
  for (const key of taken) if (key !== undefined) zeroize(key);
}

const metaOf = <T>(raw: unknown): Partial<Record<keyof T, unknown>> => {
  discardBinary(raw);
  return (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Partial<Record<keyof T, unknown>>;
};

/** Pairs `versions[i]` with `keys[i]`: same length, uint32 versions without repeats, 32-byte keys. */
function pairKeys(versions: unknown, taken: Array<Buffer | undefined>): Array<{ version: number; key: Buffer }> {
  if (taken.some((k) => k === undefined)) throw new TypeError('every key argument must be key bytes');
  if (!Array.isArray(versions) || versions.length !== taken.length) throw new TypeError('versions must match keys one to one');
  if (!versions.every(isVersion)) throw new TypeError('key version must be a non-negative integer');
  if (new Set(versions).size !== versions.length) throw new TypeError('key versions must not repeat');
  const keys = taken as Buffer[];
  for (const key of keys) if (key.length !== KEY_LENGTH) throw new TypeError(`key must be ${KEY_LENGTH} bytes`);
  return versions.map((version, i) => ({ version, key: keys[i] }));
}

interface TakenStart {
  projectId: string;
  nameKey: Buffer;
  activeVersion: number;
  keys: Array<{ version: number; key: Buffer }>;
  ignoredMaxBytes: number;
  destroyedVersions: number[];
  endSignal: string;
}

/** `WS.start(meta, nameKey, ...keys)`. */
export function takeStartArgs(args: readonly unknown[]): TakenStart {
  const [rawMeta, rawNameKey, ...rawKeys] = args;
  const meta = metaOf<StartMeta>(rawMeta);
  const nameKey = takeKey(rawNameKey);
  const taken = rawKeys.map(takeKey);
  try {
    const projectId = checkProjectId(meta.projectId);
    if (nameKey === undefined || nameKey.length !== KEY_LENGTH) throw new TypeError(`nameKey must be ${KEY_LENGTH} bytes`);
    if (!isVersion(meta.activeVersion)) throw new TypeError('activeVersion must be a non-negative integer');
    const keys = pairKeys(meta.versions, taken);
    const activeVersion = meta.activeVersion;
    if (!keys.some((k) => k.version === activeVersion)) throw new TypeError('keys must include activeVersion');
    const ignoredMaxBytes = meta.ignoredMaxBytes;
    if (!Number.isSafeInteger(ignoredMaxBytes) || (ignoredMaxBytes as number) < 0 || (ignoredMaxBytes as number) > MAX_IGNORED_MAX_BYTES) {
      throw new TypeError(`ignoredMaxBytes must be an integer from 0 to ${MAX_IGNORED_MAX_BYTES}`);
    }
    const destroyed = meta.destroyedVersions;
    if (!Array.isArray(destroyed) || destroyed.length > MAX_DESTROYED_VERSIONS || !destroyed.every(isVersion)) {
      throw new TypeError(`destroyedVersions must be a list of at most ${MAX_DESTROYED_VERSIONS} versions`);
    }
    if (new Set(destroyed).size !== destroyed.length) throw new TypeError('destroyedVersions must not repeat');
    const endSignal = meta.endSignal;
    if (!isEndSignalName(endSignal)) throw new TypeError('endSignal must be the name of an end signal');
    return {
      projectId,
      nameKey,
      activeVersion,
      keys,
      ignoredMaxBytes: ignoredMaxBytes as number,
      destroyedVersions: [...destroyed],
      endSignal,
    };
  } catch (err) {
    zeroTaken(nameKey, ...taken);
    throw err;
  }
}

interface TakenAddKeys {
  keys: Array<{ version: number; key: Buffer }>;
  activeVersion?: number;
  unavailable: number[];
  /** Subset of `unavailable` the server reported destroyed. */
  destroyed: number[];
}

/** `WS.addKeys(meta, ...keys)`. */
export function takeAddKeysArgs(args: readonly unknown[]): TakenAddKeys {
  const [rawMeta, ...rawKeys] = args;
  const meta = metaOf<AddKeysMeta>(rawMeta);
  const taken = rawKeys.map(takeKey);
  try {
    const keys = pairKeys(meta.versions, taken);
    if (meta.activeVersion !== undefined && !isVersion(meta.activeVersion)) {
      throw new TypeError('activeVersion must be a non-negative integer');
    }
    const unavailable = meta.unavailable ?? [];
    if (!Array.isArray(unavailable) || !unavailable.every(isVersion)) {
      throw new TypeError('unavailable must be a list of versions');
    }
    const destroyed = meta.destroyed ?? [];
    if (
      !Array.isArray(destroyed) ||
      destroyed.length > MAX_DESTROYED_VERSIONS ||
      !destroyed.every(isVersion) ||
      !destroyed.every((v) => unavailable.includes(v))
    ) {
      throw new TypeError(`destroyed must be a list of at most ${MAX_DESTROYED_VERSIONS} unavailable versions`);
    }
    return { keys, activeVersion: meta.activeVersion, unavailable, destroyed: [...destroyed] };
  } catch (err) {
    zeroTaken(...taken);
    throw err;
  }
}

export function parseProjectId(raw: unknown): string {
  return checkProjectId((raw as { projectId?: unknown } | null | undefined)?.projectId);
}

// ---- liveness ------------------------------------------------------------------------------

/** Locks for good once `limitMs` pass without a ping. `now` is a monotonic clock in ms. */
export class PingDeadline {
  private last: number;
  private isLocked = false;

  constructor(
    private readonly now: () => number,
    private readonly limitMs: number = PING_DEADLINE_MS,
  ) {
    this.last = now();
  }

  get locked(): boolean {
    return this.isLocked;
  }

  /** True once the deadline has passed. */
  check(): boolean {
    if (!this.isLocked && this.now() - this.last >= this.limitMs) this.isLocked = true;
    return this.isLocked;
  }

  /** Extends the deadline; false (and no extension) if it has already passed. */
  ping(): boolean {
    if (this.check()) return false;
    this.last = this.now();
    return true;
  }
}

/** Writes the current time into the alive file and sets its mtime, which the container watchdog reads. */
export async function touchAlive(file: string = ALIVE_FILE, now: Date = new Date()): Promise<void> {
  await writeFile(file, `${now.toISOString()}\n`);
  await utimes(file, now, now);
}

// ---- issues --------------------------------------------------------------------------------

const KEPT = '저장소 파일은 덮어쓰지 않았고, 이 경로의 작업 공간 변경은 저장소에 반영되지 않습니다.';

function repoIssueMessage(code: SyncIssue['code'], where: string): string {
  switch (code) {
    case 'WRONG_PROJECT':
      return `${where}: 다른 프로젝트의 암호문이라 작업 공간으로 가져오지 않았습니다. ${KEPT}`;
    case 'TAMPERED':
      return `${where}: 변조되었거나 손상되어 복호화하지 못했습니다. ${KEPT}`;
    case 'NOT_ENCRYPTED':
      return `${where}: 암호화되지 않은 파일이라 작업 공간으로 가져오지 않았습니다. ${KEPT}`;
    case 'UNSUPPORTED_VERSION':
      return `${where}: 이 확장이 모르는 새 형식으로 암호화되어 작업 공간으로 가져오지 않았습니다. 확장을 업데이트하세요. ${KEPT}`;
    case 'MALFORMED_NAME':
      // The first ones by their own name (`IssueReporter` counts the rest): it is the only way to find the entry in the
      // clone. It is shown as text (`noticeText`).
      return `${where}: 이름을 복호화하지 못해 작업 공간으로 가져오지 않았습니다. 저장소 파일은 그대로 둡니다.`;
    case 'KEY_VERSION_UNAVAILABLE':
      return `${where}: 서버가 이 파일의 키 버전을 주지 않아 복호화할 수 없습니다. 같은 경로의 작업 공간 변경은 현재 키로 저장소에 씁니다(옛 내용은 git 이력에만 남습니다).`;
    case 'UNSUPPORTED_ENTRY':
      return `${where}: 일반 파일이나 폴더가 아니라 동기화하지 않았습니다.`;
    case 'IO_ERROR':
      return `${where}: 읽거나 쓰지 못했습니다. 다시 시도해도 실패했습니다.`;
    case 'REPO_WRITE_REJECTED':
      return `${where}: 저장소 반영이 거부되어 이 변경을 클론에 쓰지 못했습니다. 작업 공간 파일은 그대로 둡니다.`;
    default:
      return `${where}: 동기화하지 못했습니다(${code}).`;
  }
}

function workspaceIssueMessage(code: SyncIssue['code'], where: string): string {
  switch (code) {
    case 'CONFLICT':
      return `${where}: 저장소와 작업 공간에서 함께 바뀌었습니다. 작업 공간 내용은 충돌 사본(.sbuild-conflict-…)으로 남기고 저장소 내용을 가져왔습니다.`;
    case 'NAME_TOO_LONG':
      return `${where}: 이름이 너무 길어 저장소에 저장하지 않았습니다.`;
    case 'INVALID_NAME':
      return `${where}: 저장소에 쓸 수 없는 이름(역슬래시 또는 NFC가 아닌 유니코드)이라 저장하지 않았습니다.`;
    case 'UNSUPPORTED_ENTRY':
      return `${where}: 일반 파일이나 폴더가 아니라(심볼릭 링크 등) 동기화하지 않았습니다.`;
    case 'IO_ERROR':
      return `${where}: 읽거나 쓰지 못했습니다. 다시 시도해도 실패했습니다.`;
    default:
      return `${where}: 동기화하지 못했습니다(${code}).`;
  }
}

/**
 * Repo-side issues are described by their encrypted path only, even if a plaintext path came along. With `rest` the text
 * is about that many more issues of this code and side, and names none of them.
 */
export function issueMessage(issue: SyncIssue, rest?: number): string {
  const { code, repoRel, plainRel } = issue;
  const more = rest === undefined ? undefined : `이 밖에 ${repoRel !== undefined ? '저장소' : '작업 공간'} 쪽 ${rest}개`;
  let text: string;
  if (code === 'KEYS_DISPOSED') text = '키가 지워져 동기화를 멈췄습니다.';
  else if (repoRel !== undefined) text = repoIssueMessage(code, more ?? (repoRel === '' ? '저장소' : `저장소 파일 ${repoRel}`));
  else if (plainRel !== undefined) text = workspaceIssueMessage(code, more ?? (plainRel === '' ? '작업 공간' : plainRel));
  else text = `동기화 문제가 생겼습니다(${code}).`;
  return `SchrodingerBuild: ${text}`;
}

/** Repo-side issues of one code that get a notice each. The rest share one line. */
const ISSUE_NOTICES = 3;
/**
 * The same for damaged repo files, and for issues with a workspace path only: something to merge, or a file that is in
 * this container and nowhere else, so its name is not shown again by the next session.
 */
const ISSUE_NOTICES_PER_FILE = 10;
/** The line about the rest waits until no new issue of its code and side came for this long. */
export const ISSUE_QUIET_MS = 2_000;

interface IssueNotices {
  shown: number;
  rest: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Shows the distinct issues of a session and counts them. Only the count leaves this extension. Every conflict is one of
 * its own, also on a path that had one before: each made another copy. The first ones of a code get a notice each, the
 * rest one line with their number, shown again with the new number when more came. The repo side and the workspace side
 * of a code are counted apart.
 */
export class IssueReporter {
  private readonly seen = new Set<string>();
  /** Keyed by code and side. */
  private readonly notices = new Map<string, IssueNotices>();
  private disposed = false;

  constructor(private readonly show: (message: string) => void) {}

  get count(): number {
    return this.seen.size;
  }

  report(issue: SyncIssue): void {
    const key =
      issue.code === 'CONFLICT'
        ? JSON.stringify([issue.code, this.seen.size])
        : issue.repoRel !== undefined
          ? JSON.stringify([issue.code, 'r', issue.repoRel])
          : JSON.stringify([issue.code, 'w', issue.plainRel ?? null]);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    const repoSide = issue.repoRel !== undefined;
    const group = `${issue.code}:${repoSide ? 'r' : 'w'}`;
    const notices = this.notices.get(group) ?? { shown: 0, rest: 0 };
    this.notices.set(group, notices);
    if (notices.shown < (repoSide && issue.code !== 'TAMPERED' ? ISSUE_NOTICES : ISSUE_NOTICES_PER_FILE)) {
      notices.shown++;
      this.tryShow(issueMessage(issue));
      return;
    }
    notices.rest++;
    clearTimeout(notices.timer);
    if (this.disposed) return;
    notices.timer = unref(setTimeout(() => this.tryShow(issueMessage(issue, notices.rest)), ISSUE_QUIET_MS));
  }

  /** Lines still waiting are not shown any more. */
  dispose(): void {
    this.disposed = true;
    for (const notices of this.notices.values()) clearTimeout(notices.timer);
  }

  private tryShow(message: string): void {
    try {
      this.show(message);
    } catch {
      // Showing a warning must not break the engine's queue.
    }
  }
}

// ---- settings and environment --------------------------------------------------------------

export interface AutoSaveSettings {
  autoSave: unknown;
  autoSaveDelay: unknown;
  localHistoryEnabled: unknown;
}

/** The longest `files.autoSaveDelay` that design 7 accepts. */
const MAX_AUTO_SAVE_DELAY_MS = 1000;

/** Names of the effective settings that differ from design 7 (autosave within 1 s, no local history). */
export function autoSaveProblems(s: AutoSaveSettings): string[] {
  const problems: string[] = [];
  if (s.autoSave !== 'afterDelay') problems.push('files.autoSave');
  if (typeof s.autoSaveDelay !== 'number' || !(s.autoSaveDelay <= MAX_AUTO_SAVE_DELAY_MS)) problems.push('files.autoSaveDelay');
  if (s.localHistoryEnabled !== false) problems.push('workbench.localHistory.enabled');
  return problems;
}

export function autoSaveWarning(problems: string[]): string {
  return (
    `SchrodingerBuild: 편집기 설정이 기준과 다릅니다: ${problems.join(', ')}. ` +
    `기준은 files.autoSave=afterDelay, files.autoSaveDelay<=${MAX_AUTO_SAVE_DELAY_MS}, workbench.localHistory.enabled=false입니다. ` +
    '편집 세션이 갑자기 끝나면 저장하지 않은 변경은 사라집니다.'
  );
}

/** The effective `terminal.integrated.*` values, as the configuration API gives them. */
export interface TerminalSettings {
  enablePersistentSessions: unknown;
  persistentSessionReviveProcess: unknown;
  shellIntegrationHistory: unknown;
}

/**
 * Names of the effective settings with which the editor keeps terminal text on the host (M3-B design 5.11). The
 * container's Machine settings turn all three off, but the project's `.vscode/settings.json` comes before them. Each
 * value is read as the editors read it (VS Code 1.144.0 and 1.151.1, Cursor 3.31.15), so `undefined`, a key the editor
 * does not have, is never a problem:
 * - `enablePersistentSessions` is on when truthy. Alone it already keeps the titles of terminals in the editor area.
 * - `persistentSessionReviveProcess` counts only while sessions are on. `onExit` and `onExitAndWindowClose` keep the output;
 *   a value this code does not know is listed too.
 * - `shellIntegration.history` is the number of commands kept; a value that is no number means the default of 100.
 */
export function terminalProblems(s: TerminalSettings): string[] {
  const problems: string[] = [];
  if (s.enablePersistentSessions) {
    problems.push('terminal.integrated.enablePersistentSessions');
    if (s.persistentSessionReviveProcess !== undefined && s.persistentSessionReviveProcess !== 'never') {
      problems.push('terminal.integrated.persistentSessionReviveProcess');
    }
  }
  const history = s.shellIntegrationHistory;
  if (history !== undefined && !(typeof history === 'number' && history <= 0)) {
    problems.push('terminal.integrated.shellIntegration.history');
  }
  return problems;
}

export function terminalWarning(problems: string[]): string {
  return (
    `SchrodingerBuild: 터미널 설정이 기준과 다릅니다: ${problems.join(', ')}. ` +
    '기준은 terminal.integrated.enablePersistentSessions=false, terminal.integrated.persistentSessionReviveProcess=never, ' +
    'terminal.integrated.shellIntegration.history=0입니다. ' +
    '이대로면 편집기가 터미널 출력이나 입력한 명령을 이 PC의 디스크에 평문으로 남길 수 있습니다. ' +
    '프로젝트의 .vscode/settings.json에 이 설정이 있으면 지우세요.'
  );
}

export function isSbuildContainer(env: { remoteName: string | undefined; folderPaths: string[]; runDirExists: boolean }): boolean {
  return (
    env.remoteName === 'attached-container' &&
    env.folderPaths.length === 1 &&
    env.folderPaths[0].replace(/\/+$/, '') === WORKSPACE_ROOT &&
    env.runDirExists
  );
}

// ---- paths ---------------------------------------------------------------------------------

/** Workspace-relative path for an absolute container path; `''` for the root, undefined outside it. */
export function workspaceRel(absPath: string): string | undefined {
  const normalized = posix.normalize(absPath).replace(/\/+$/, '');
  if (normalized === WORKSPACE_ROOT) return '';
  if (!normalized.startsWith(`${WORKSPACE_ROOT}/`)) return undefined;
  return normalized.slice(WORKSPACE_ROOT.length + 1);
}

/** Repo-relative paths from the UI extension, minus anything absolute or escaping the repo. */
export function cleanRepoRels(raw: unknown): string[] {
  const list = (raw as { repoRels?: unknown } | null | undefined)?.repoRels;
  if (!Array.isArray(list)) return [];
  const out = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const rel = item.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    if (rel === '.' || rel === '') {
      out.add('');
      continue;
    }
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.includes('\0')) continue;
    if (rel.split('/').some((segment) => segment === '..' || segment === '')) continue;
    out.add(rel);
  }
  return [...out];
}

// ---- drafts --------------------------------------------------------------------------------

/** Document URI string → sha256 hex of its text (UTF-8) when it was last clean. */
export class CleanHashes {
  private readonly hashes = new Map<string, string>();

  noteClean(uri: string, text: string): void {
    this.hashes.set(uri, sha256hex(Buffer.from(text, 'utf8')));
  }

  forget(uri: string): void {
    this.hashes.delete(uri);
  }

  baseOf(uri: string): string | undefined {
    return this.hashes.get(uri);
  }
}

/**
 * How a document change event treats the clean hash. A content change can arrive while `isDirty` is
 * still false (the user's first edit), so only the dirty-state change without content changes (after a
 * save, revert or undo to the saved text) notes the text right away. A content change on a clean
 * document (the file changed on disk) notes it only once the disk bytes are seen to match the text.
 */
export function cleanNoteOnChange(e: { contentChanges: number; isDirty: boolean }): 'note' | 'verify-disk' | 'skip' {
  if (e.isDirty) return 'skip';
  return e.contentChanges === 0 ? 'note' : 'verify-disk';
}

/** Whether `path` is a regular file whose bytes hash the same as `text` in UTF-8. Unreadable is false. */
export async function diskMatchesText(path: string, text: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return false;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size !== Buffer.byteLength(text, 'utf8')) return false;
    return sha256hex(await handle.readFile()) === sha256hex(Buffer.from(text, 'utf8'));
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {});
  }
}

export interface DocSnapshot {
  uri: string;
  scheme: string;
  path: string;
  isDirty: boolean;
  text: string;
}

/**
 * The dirty `file` documents inside the workspace (not the root itself) and the untitled ones that hold a text. Also
 * those with a path the drafts do not take: `DraftStore.write` counts them as failed.
 */
export function draftInputs(docs: readonly DocSnapshot[], hashes: CleanHashes): DraftInput[] {
  const out: DraftInput[] = [];
  for (const { uri, scheme, path, isDirty, text } of docs) {
    if (scheme === 'untitled' && text !== '') {
      out.push({ untitledName: path.split('/').pop() || 'Untitled', text });
    } else if (scheme === 'file' && isDirty) {
      const rel = workspaceRel(path);
      if (rel === undefined || rel === '') continue;
      const baseHash = hashes.baseOf(uri);
      out.push(baseHash === undefined ? { plainRel: rel, text } : { plainRel: rel, text, baseHash });
    }
  }
  return out;
}

/**
 * Key versions used in /repo (a failed scan throws) and in the drafts and vault folders (missing or
 * unreadable counts as none), merged and sorted.
 */
export async function scanAllVersions(
  projectId: string,
  roots: { repo: string; drafts: string; ignored: string } = { repo: REPO_ROOT, drafts: DRAFTS_ROOT, ignored: IGNORED_ROOT },
  scan: (root: string, projectId: string) => Promise<number[]> = scanRepoVersions,
): Promise<number[]> {
  const optional = (root: string) => scan(root, projectId).catch((): number[] => []);
  const [repo, drafts, ignored] = await Promise.all([scan(roots.repo, projectId), optional(roots.drafts), optional(roots.ignored)]);
  return [...new Set([...repo, ...drafts, ...ignored])].sort((a, b) => a - b);
}

/**
 * The text of a regular file of at most the size limit; undefined if absent. Checked on the opened
 * handle (no symbolic link followed, no blocking on a FIFO), and read up to one byte past the limit
 * so a file that grew meanwhile still reaches the parser's size check.
 */
export async function readProjectConfigFile(path: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error('not a regular file');
    if (st.size > MAX_PROJECT_CONFIG_BYTES) throw new Error('file too large');
    const buffer = Buffer.alloc(MAX_PROJECT_CONFIG_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return buffer.subarray(0, length).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * The restored drafts that `SyncEngine.contentRecord` gives one of `answers` for, once the queue is idle; none if the
 * engine has stopped.
 */
async function draftsRecorded(
  engine: Pick<EngineLike, 'idle' | 'runExclusive' | 'contentRecord'>,
  drafts: readonly ConsumedDraft[],
  answers: readonly ContentRecord[],
): Promise<ConsumedDraft[]> {
  if (drafts.length === 0) return [];
  await engine.idle();
  try {
    return await engine.runExclusive(async () => {
      const found: ConsumedDraft[] = [];
      for (const draft of drafts) {
        if (answers.includes(await engine.contentRecord(draft.plainRel, draft.plainHash))) found.push(draft);
      }
      return found;
    });
  } catch {
    return [];
  }
}

// ---- workspace-side notices ----------------------------------------------------------------
// These carry plaintext paths and are shown by this extension only; nothing here goes back to the UI.

const MAX_LISTED = 10;

function listed(items: readonly string[]): string {
  const shown = items.slice(0, MAX_LISTED).join(', ');
  return items.length > MAX_LISTED ? `${shown} 외 ${items.length - MAX_LISTED}개` : shown;
}

export const notWrittenMessage = (plainRels: readonly string[]): string =>
  `SchrodingerBuild: 저장소에 쓰지 못하고 있는 변경입니다: ${listed(plainRels)}`;

export const NO_DRAFTS_ROOT_MESSAGE = 'SchrodingerBuild: 이 컨테이너에는 임시본 폴더가 없어 그 기능을 끕니다.';
export const NO_IGNORED_ROOT_MESSAGE = 'SchrodingerBuild: 이 컨테이너에는 무시 파일 보관소 폴더가 없어 그 기능을 끕니다.';
export const PROJECT_CONFIG_FAILED_MESSAGE = 'SchrodingerBuild: schrodinger.yml을 읽지 못해 기본 보관 제외 목록만 씁니다.';
export const VAULT_RESTORE_FAILED_MESSAGE =
  'SchrodingerBuild: 보관한 무시 파일을 되살리지 못해 이번 세션에는 무시 파일을 보관하지 않습니다. 보관본은 그대로 두고 다음 편집 시작 때 다시 시도합니다.';
export const DRAFTS_RESTORE_FAILED_MESSAGE =
  'SchrodingerBuild: 임시본을 되살리지 못했습니다. 임시본은 그대로 두고 다음 편집 시작 때 다시 시도합니다.';

export function vaultSkippedMessage(reason: VaultSkipReason, plainRel: string, maxBytes: number): string {
  switch (reason) {
    case 'too-large':
      return `SchrodingerBuild: 무시 파일 ${plainRel}은(는) ${maxBytes}바이트를 넘어 보관하지 않습니다. 편집 세션이 끝나면 사라집니다.`;
    case 'limit':
      return (
        `SchrodingerBuild: 무시 파일 보관 한도(${DEFAULT_VAULT_MAX_FILES / 10_000}만 개 또는 ${DEFAULT_VAULT_MAX_TOTAL_BYTES / 1024 ** 2}MiB)에 이르러 ` +
        `${plainRel} 등은 보관하지 않습니다.`
      );
    case 'kept-record':
      return `SchrodingerBuild: ${plainRel}는 되살리지 못한 이전 보관본이 있어 새 내용을 보관하지 않습니다.`;
  }
}

export interface RestoreNotices {
  info: string[];
  warnings: string[];
}

export function restoreNotices(
  drafts: DraftRestore | undefined,
  ignored: { kept: number; discarded: number },
): RestoreNotices {
  const notices: RestoreNotices = { info: [], warnings: [] };
  const draftsDiscarded = drafts?.discarded ?? 0;
  if (draftsDiscarded > 0 || ignored.discarded > 0) {
    notices.warnings.push(
      `SchrodingerBuild: 서버가 파기한 키로 암호화된 임시본 ${draftsDiscarded}개·보관한 무시 파일 ${ignored.discarded}개를 지웠습니다(복구할 수 없습니다).`,
    );
  }
  if (drafts !== undefined) {
    if (drafts.savedInPlace.length > 0) {
      notices.info.push(
        `SchrodingerBuild: 저장소에 쓰지 못했던 파일 ${drafts.savedInPlace.length}개를 되살렸습니다: ${listed(drafts.savedInPlace)}`,
      );
    }
    if (drafts.inPlace.length > 0) {
      notices.info.push(`SchrodingerBuild: 저장하지 않았던 수정 ${drafts.inPlace.length}개를 되살렸습니다: ${listed(drafts.inPlace)}`);
    }
    const untitled = drafts.copies.filter((c) => c.untitled === true);
    const changed = drafts.copies.filter((c) => c.untitled !== true);
    if (untitled.length > 0) {
      notices.info.push(
        `SchrodingerBuild: 제목 없는 편집기 내용 ${untitled.length}개를 파일로 되살렸습니다: ${listed(untitled.map((c) => c.to))}`,
      );
    }
    if (changed.length > 0) {
      notices.warnings.push(
        `SchrodingerBuild: 원래 파일이 바뀌어 사본으로 남겼습니다: ${listed(changed.map((c) => `${c.from} → ${c.to}`))}` +
          '(사본은 무시 대상이 아니면 저장소에 암호화되어 반영됩니다)',
      );
    }
    if (drafts.kept > 0) {
      notices.warnings.push(
        `SchrodingerBuild: 임시본 ${drafts.kept}개는 키를 받지 못했거나 읽지 못해 남겨 두었습니다. 다음 편집 시작 때 다시 시도합니다.`,
      );
    }
  }
  if (ignored.kept > 0) {
    notices.warnings.push(
      `SchrodingerBuild: 보관한 무시 파일 ${ignored.kept}개는 키를 받지 못했거나, 보관본이 손상되어 열리지 않거나, ` +
        '지금은 무시 대상이 아니거나, 보관 제외 목록에 있거나, 크기나 개수 한도를 넘거나, ' +
        '같은 경로에 저장소 파일이 있어 되살리지 않고 남겨 두었습니다.',
    );
  }
  return notices;
}

// ---- session -------------------------------------------------------------------------------

/** One editing session: the engine, the keys it owns and whatever feeds it. */
interface Session {
  readonly engine: EngineLike;
  readonly keys: Disposable;
  readonly reporter: IssueReporter;
  readonly feeds: Disposable[];
}

export interface ControllerDeps {
  createEngine(opts: SyncEngineOptions): EngineLike;
  /** Calls `onChange` with a workspace-relative path for every created, changed or deleted entry. */
  watchWorkspace(onChange: (plainRel: string) => void): Disposable;
  showWarning(message: string): void;
  showInfo(message: string): void;
  aliveFile?: string;
  /** Monotonic clock in ms. */
  now?: () => number;
  repoRoot?: string;
  workspaceRoot?: string;
  draftsRoot?: string;
  ignoredRoot?: string;
  importRoot?: string;
  /** The engine's folder for the record of what was last synced (`syncRecordDir`); without it no record is kept. */
  recordRoot?: string;
  /** Default `existsSync`. A missing drafts or vault folder turns that feature off for the session; a missing import folder fails the import. */
  rootExists?(path: string): boolean;
  /** The workspace's schrodinger.yml text; undefined if there is none. */
  readProjectConfig?(): Promise<string | undefined>;
  rescanIntervalMs?: number;
  deadlineCheckMs?: number;
  /** The editors whose text is in no file, as drafts. Asked when a session ends and the window stays. */
  editorDrafts(): readonly DraftInput[];
  /**
   * M7: the engine writes the repo through the host (`HostRepoWriter`); `/repo` is mounted read-only. A session needs
   * the outbox folder for it and does not start without one.
   */
  createRepoWriter(): RepoWriter;
  outboxRoot?: string;
  endSignalCheckMs?: number;
  /** Looks for the end signal; tests only. */
  lstat?(path: string): Promise<unknown>;
  /** The UI extension's git commands; without it every object read and resolve fails. */
  git?: GitHost;
  /** Called when the session's git model changes, and once more when a stopped session drops it. */
  onGitChange?(): void;
  /** M9: the UI extension's history commands; without it every history read fails. */
  history?: HistoryHost;
  /** Called when the session's history model changes (keys, cleared), and once more when a stopped session drops it. */
  onHistoryChange?(): void;
}

export class NoOutboxError extends Error {
  constructor() {
    super('no outbox folder');
    this.name = 'NoOutboxError';
  }
}

/** Answers like a UI extension that cannot help: reads fail, nothing is marked, no workspace file. */
const NO_GIT_HOST: GitHost = {
  stage: async () => ({ ok: false, reason: 'failed' }),
  unstage: async () => ({ ok: false, reason: 'failed' }),
  commit: async () => ({ ok: false, reason: 'failed' }),
  readObjects: async () => ({ ok: false, reason: 'failed' }),
  markResolved: async () => ({ ok: false, reason: 'failed' }),
  readWorkspaceFile: async () => undefined,
  statWorkspaceFile: async () => undefined,
};

/** Answers like a UI extension without history: every command and read fails. */
const NO_HISTORY_HOST: HistoryHost = {
  refs: async () => ({ ok: false, reason: 'failed' }),
  log: async () => ({ ok: false, reason: 'failed' }),
  changes: async () => ({ ok: false, reason: 'failed' }),
  compare: async () => ({ ok: false, reason: 'failed' }),
  readObjects: async () => ({ ok: false, reason: 'failed' }),
};

/** Everything the commands do, without the editor API. */
export class WorkspaceController {
  private session: Session | undefined;
  /** The session once its start has completed; rekey and importCode wait for this. */
  private readySession: Session | undefined;
  /** The session's drafts store; undefined without a session or a drafts folder. */
  private drafts: DraftStore | undefined;
  private held = new HeldDrafts();
  /** What the last complete `flush` of the session left, and what of it was named to the user. */
  private left: { rels: ReadonlySet<string>; named: ReadonlySet<string>; from?: Unwritten } = { rels: new Set(), named: new Set() };
  /** What the last end step answered, until the next start. */
  private ended: StopResult | undefined;
  /** The session's git model; undefined without a session. */
  private gitModel: GitModel | undefined;
  /** The session's index writes (M11); undefined without a session. */
  private gitWriter: GitWriter | undefined;
  /** The session's history model (M9); undefined without a session. */
  private historyModel: HistoryModel | undefined;
  /** Rename-pairing features of this session (M10), shared by the change list and history. */
  private featureCache: FeatureCache | undefined;
  private deadline: PingDeadline | undefined;
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private lastIssues = 0;
  private isLocked = false;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly deps: ControllerDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  get locked(): boolean {
    return this.isLocked;
  }

  get active(): boolean {
    return this.session !== undefined;
  }

  /** The session's git model (Task 7 wires it to the editor); undefined without a session. */
  get git(): GitModel | undefined {
    return this.gitModel;
  }

  /** The session's staging and commit (M11); undefined without a session. */
  get writer(): GitWriter | undefined {
    return this.gitWriter;
  }

  /** The session's history model (M9 Task 9 wires it to the editor); undefined without a session. */
  get history(): HistoryModel | undefined {
    return this.historyModel;
  }

  /** The session's rename-pairing feature cache (M10); undefined without a session. */
  get features(): FeatureCache | undefined {
    return this.featureCache;
  }

  /** `WS.gitState`: false without a session, for a malformed state or an old `seq`. */
  gitState(raw: unknown): boolean {
    return this.gitModel?.apply(raw) ?? false;
  }

  /** `WS.gitSummary`: counts only. */
  gitSummary(): GitSummary {
    return this.gitModel?.summary() ?? emptyGitSummary();
  }

  /** The command's arguments as they arrived: `(meta, nameKey, ...keys)`. */
  async start(raw: readonly unknown[]): Promise<StartResult> {
    // Copy and zero the incoming key views right away, before queueing behind anything.
    const args = takeStartArgs(raw);
    return this.serial(async () => {
      if (this.isLocked) {
        zeroize(args.nameKey);
        for (const { key } of args.keys) zeroize(key);
        throw new Error('editing is locked');
      }
      // Its editors stay in the window.
      await this.stopSession({ host: true, editors: () => [] });
      this.ended = undefined;
      this.left = { rels: new Set(), named: new Set() };
      return this.startSession(args);
    });
  }

  async ping(): Promise<PingResult> {
    if (this.isLocked || (this.deadline !== undefined && !this.deadline.ping())) {
      void this.lock();
      return { pendingVersions: [], issues: this.issueCount(), engineStopped: true, ignoredSkipped: 0 };
    }
    await touchAlive(this.deps.aliveFile ?? ALIVE_FILE);
    const engine = this.session?.engine;
    return {
      pendingVersions: engine?.pendingVersions() ?? [],
      issues: this.issueCount(),
      engineStopped: engine === undefined || engine.stopped(),
      ignoredSkipped: engine?.vaultSkipped() ?? 0,
    };
  }

  /** The command's arguments as they arrived: `(meta, ...keys)`. */
  async addKeys(raw: readonly unknown[]): Promise<void> {
    const args = takeAddKeysArgs(raw);
    const session = this.session;
    if (session === undefined) {
      for (const { key } of args.keys) zeroize(key);
      throw new Error('no editing session');
    }
    const git = this.gitModel;
    const history = this.historyModel;
    // The engine's KeyRing owns each buffer from here on (and zeroes duplicates).
    for (const { version, key } of args.keys) await session.engine.addKey(version, key);
    for (const version of args.unavailable) await session.engine.markUnavailable(version);
    if (args.activeVersion !== undefined) session.engine.setActive(args.activeVersion);
    // Only the model of the session these keys were for; a stop meanwhile has cleared it.
    if (git !== undefined && this.gitModel === git) git.keysChanged(args.destroyed);
    if (history !== undefined && this.historyModel === history) history.keysChanged(args.destroyed);
  }

  repoChanged(raw: unknown): void {
    const engine = this.session?.engine;
    if (engine === undefined) return;
    for (const rel of cleanRepoRels(raw)) engine.enqueueRepo(rel);
  }

  // rekey and importCode stay out of the serial chain so stop and the lock never wait for them; the engine queue orders
  // them, and the end step interrupts them.

  /**
   * A stop that first writes what is left (session-end design 5.2): the last sync of the end step, with the session open.
   * Also out of the chain: the end must not wait for it. The engine cuts off a rekey or an import for it.
   */
  async flush(): Promise<FlushResult> {
    const session = this.isLocked ? undefined : this.readySession;
    if (session === undefined) throw new Error('no editing session');
    const found = await session.engine.flushWorkspace({ timeoutMs: FLUSH_MS });
    const { files, deleted, complete } = found;
    if (this.readySession !== session) throw new Error('no editing session');
    if (!complete) return {};
    const rels = [...files.map((file) => file.plainRel), ...deleted];
    // Two calls at once get one answer of the engine: nothing had the time to be written between them.
    if (this.left.from !== found) this.nameLeft(rels, found);
    return { left: rels.length };
  }

  /** Names in this window what does not get written. While anything of the last answer was, the rest only waits. */
  private nameLeft(rels: readonly string[], from: Unwritten): void {
    const now = new Set(rels);
    const before = this.left.rels;
    const named = new Set([...this.left.named].filter((rel) => now.has(rel)));
    const staying = [...before].every((rel) => now.has(rel)) ? [...before] : [];
    this.left = { rels: now, named, from };
    if (staying.every((rel) => named.has(rel))) return;
    for (const rel of staying) named.add(rel);
    this.deps.showWarning(notWrittenMessage(staying));
  }

  /** Rewrites the repo files of older key versions with the active one. Rejects until a session has started. */
  async rekey(): Promise<RekeyResult> {
    const session = this.isLocked ? undefined : this.readySession;
    if (session === undefined) throw new Error('no editing session');
    const r = await session.engine.rekeyRepo();
    return {
      version: r.version,
      rewritten: r.rewritten,
      current: r.current,
      unavailable: r.unavailable,
      unavailableVersions: [...r.unavailableVersions],
      newer: r.newer,
      changed: r.changed,
      failed: r.failed,
      missingVersions: [...r.missingVersions],
      skipped: r.skipped,
    };
  }

  /** Copies the plaintext at the import folder into the empty workspace; the engine encrypts it into the repo. */
  async importCode(): Promise<ImportCodeResult> {
    const session = this.isLocked ? undefined : this.readySession;
    if (session === undefined) return { ok: false, reason: 'no-session' };
    const importRoot = this.deps.importRoot ?? IMPORT_ROOT;
    if (!(this.deps.rootExists ?? existsSync)(importRoot)) return { ok: false, reason: 'no-source' };
    try {
      const r = await session.engine.importFrom(importRoot);
      return { ok: true, files: r.files, bytes: r.bytes, ignored: r.ignored, skipped: r.skipped, issues: session.reporter.count };
    } catch (err) {
      if (err instanceof ImportTargetNotEmptyError) return { ok: false, reason: 'not-empty' };
      if (err instanceof ImportTooLargeError) return { ok: false, reason: 'too-large' };
      return { ok: false, reason: 'failed' };
    }
  }

  /** `WS.stop`: the end step. Once the session is over, its answer stays the same until the next start. */
  stop(): Promise<StopResult> {
    return this.end({ host: true, editors: () => this.deps.editorDrafts() });
  }

  /** The window closes or reloads: no host answers any more, and the editor itself keeps what was not saved (hot exit). */
  async close(): Promise<void> {
    await this.end({ host: false, editors: () => [] });
  }

  private end(how: Pick<EndStepDeps, 'host' | 'editors'>): Promise<StopResult> {
    const asked = performance.now();
    return this.serial(async () => {
      // The start it may have waited for was on the caller's time too.
      this.ended ??= await this.stopSession({ ...how, elapsedMs: performance.now() - asked });
      return this.ended ?? { editors: { saved: 0, failed: how.editors().length }, files: { kept: 0 } };
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private issueCount(): number {
    return this.session?.reporter.count ?? this.lastIssues;
  }

  private async startSession(args: TakenStart): Promise<StartResult> {
    const { projectId, nameKey, activeVersion } = args;
    const active = args.keys.find((k) => k.version === activeVersion)!;
    const keys = new KeyRing(nameKey, active);
    for (const k of args.keys) if (k !== active) keys.add(k.version, k.key);

    const reporter = new IssueReporter((message) => this.deps.showWarning(message));
    const feeds: Disposable[] = [reporter];
    const workspaceRoot = this.deps.workspaceRoot ?? WORKSPACE_ROOT;
    const draftsRoot = this.deps.draftsRoot ?? DRAFTS_ROOT;
    const ignoredRoot = this.deps.ignoredRoot ?? IGNORED_ROOT;
    const rootExists = (path: string) => (this.deps.rootExists ?? existsSync)(path);
    let session: Session | undefined;
    try {
      // An older UI extension's container has no outbox: its /repo is writable and nothing would apply the writes.
      if (!rootExists(this.deps.outboxRoot ?? OUTBOX_ROOT)) {
        this.deps.showWarning(NO_OUTBOX_MESSAGE);
        throw new NoOutboxError();
      }
      const repoWriter = this.deps.createRepoWriter();
      const engine = this.deps.createEngine({
        repoRoot: this.deps.repoRoot ?? REPO_ROOT,
        workspaceRoot,
        projectId,
        keys,
        onIssue: (issue) => reporter.report(issue),
        ...(this.deps.recordRoot === undefined ? {} : { recordDir: this.deps.recordRoot }),
        repoWriter,
        // A full rescan and a rekey send their writes in batches (M7 Task 5).
        batch: { maxOps: REPO_BATCH_OPS, maxBytes: REPO_BATCH_BYTES },
      });
      session = { engine, keys, reporter, feeds };
      this.session = session;
      this.lastIssues = 0;
      // From here on: an end during the start waits for it, and that is time the end step has no more.
      this.watchEndSignal(session, join(this.deps.outboxRoot ?? OUTBOX_ROOT, args.endSignal));
      // A destroyed key never comes. Told before the initial load, the engine reads files and git objects of
      // these versions as unavailable instead of waiting for them, and so never asks the server for them.
      // The same state the UI's WS.addKeys right after start reaches, which covers only versions in /repo.
      for (const version of args.destroyedVersions) await engine.markUnavailable(version);
      const features = new FeatureCache();
      this.featureCache = features;
      const git = new GitModel(engine, this.deps.git ?? NO_GIT_HOST, () => this.deps.onGitChange?.(), features);
      this.gitModel = git;
      git.keysChanged(args.destroyedVersions);
      // Its writes act on this session's model only: after WS.stop the model getter no longer answers with it.
      this.gitWriter = new GitWriter(
        () => (this.gitModel === git ? git : undefined),
        engine,
        this.deps.git ?? NO_GIT_HOST,
        (line) => this.deps.showWarning(line),
      );
      const history = new HistoryModel(engine, this.deps.history ?? NO_HISTORY_HOST, () => this.deps.onHistoryChange?.(), features);
      this.historyModel = history;
      history.keysChanged(args.destroyedVersions);

      const drafts = rootExists(draftsRoot)
        ? new DraftStore({
            draftsRoot,
            workspaceRoot,
            projectId,
            keys,
            isIgnored: (rel) => engine.isIgnoredPath(rel),
          })
        : undefined;
      this.drafts = drafts;
      // After a window reload the files are still here, also those the clone never got. The load would take each of them
      // for a change on both sides.
      if (drafts !== undefined && (await readdir(workspaceRoot).catch(() => [])).length > 0) {
        await engine.adoptBases(await drafts.savedBases());
      }

      const { files } = await engine.initialLoad();

      // Restores run before the watcher and the rescan, so the rescan syncs whatever they wrote.
      const ignored = { restored: 0, kept: 0, discarded: 0 };
      const { destroyedVersions } = args;
      if (args.ignoredMaxBytes > 0) {
        if (!rootExists(ignoredRoot)) {
          this.deps.showWarning(NO_IGNORED_ROOT_MESSAGE);
        } else {
          const maxBytes = args.ignoredMaxBytes;
          engine.enableVault({
            root: ignoredRoot,
            excludes: [...DEFAULT_VAULT_EXCLUDES, ...(await this.configExcludes())],
            maxBytes,
            onSkipped: (reason, plainRel) => this.deps.showWarning(vaultSkippedMessage(reason, plainRel, maxBytes)),
          });
          try {
            const result = await engine.restoreVault({ destroyedVersions });
            ignored.restored = result.restored;
            ignored.kept = result.kept;
            ignored.discarded = result.discarded;
          } catch (err) {
            // The vault stays off for the session and its records untouched.
            if (engine.stopped()) throw err;
            this.deps.showWarning(VAULT_RESTORE_FAILED_MESSAGE);
          }
        }
      }

      let restoredDrafts: DraftRestore | undefined;
      if (drafts === undefined) {
        this.deps.showWarning(NO_DRAFTS_ROOT_MESSAGE);
      } else {
        try {
          // Inside the engine queue, so it never overlaps a reverse write from repoChanged.
          restoredDrafts = await engine.runExclusive(async () => {
            const result = await drafts.restore({ destroyedVersions });
            // Asked before anything else runs: from here on the engine remembers that such a content was held.
            for (const { plainRel, plainHash } of result.consumed) await engine.contentRecord(plainRel, plainHash);
            return result;
          });
        } catch (err) {
          if (engine.stopped()) throw err;
          this.deps.showWarning(DRAFTS_RESTORE_FAILED_MESSAGE);
        }
      }

      // The restored files go out ahead of the rescan, which takes long on a large project. The user may go on with
      // such a file meanwhile; once its restored content was recorded, that is an edit like any other.
      const consumed = restoredDrafts?.consumed ?? [];
      for (const { plainRel } of consumed) engine.enqueueWorkspace(plainRel);
      const recorded = await draftsRecorded(engine, consumed, ['recorded']);

      feeds.push(this.deps.watchWorkspace((rel) => engine.enqueueWorkspace(rel)));
      // Catches changes made while the initial load and the restores ran.
      await engine.fullRescan();

      // Now a draft goes if its content is in the repo or the vault, or if neither takes such a file (it would come back
      // at every start). One whose write failed stays: the workspace is lost with the container.
      const spent = new Set([...recorded, ...(await draftsRecorded(engine, consumed, ['recorded', 'never']))]);
      for (const { names } of spent) if (!engine.stopped()) await drafts?.remove(names);
      const held = new HeldDrafts(consumed.filter((draft) => !spent.has(draft)));
      this.held = held;

      const notices = restoreNotices(restoredDrafts, ignored);
      for (const message of notices.info) this.deps.showInfo(message);
      for (const message of notices.warnings) this.deps.showWarning(message);

      // A rescan also sends what failed before. A kept draft goes once that has worked: if the user then went back to the
      // text it was made on, the next start would put it into the file again.
      const rescanOnce = async () => {
        await engine.fullRescan();
        for (const { plainRel, names } of await draftsRecorded(engine, held.all(), ['recorded', 'never'])) {
          // Once the engine has stopped, the end step counts on what is held.
          if (engine.stopped()) return;
          held.delete(plainRel);
          await drafts?.remove(names);
        }
      };
      // One at a time: a rescan ends once the queue is empty, which it never is if others queue up behind it.
      let rescanning = false;
      const rescan = async () => {
        if (rescanning) return;
        rescanning = true;
        await rescanOnce().finally(() => (rescanning = false));
      };

      this.deadline = new PingDeadline(this.now);
      this.timers.push(
        unref(setInterval(() => void rescan(), this.deps.rescanIntervalMs ?? RESCAN_INTERVAL_MS)),
        unref(
          setInterval(() => {
            if (this.deadline?.check()) void this.lock();
          }, this.deps.deadlineCheckMs ?? DEADLINE_CHECK_MS),
        ),
      );
      this.readySession = session;
      return {
        files,
        pendingVersions: engine.pendingVersions(),
        issues: reporter.count,
        drafts: {
          restored: (restoredDrafts?.inPlace.length ?? 0) + (restoredDrafts?.savedInPlace.length ?? 0),
          copies: restoredDrafts?.copies.length ?? 0,
          kept: restoredDrafts?.kept ?? 0,
          discarded: restoredDrafts?.discarded ?? 0,
        },
        ignored,
      };
    } catch (err) {
      if (session === undefined) keys.dispose();
      else await this.stopSession({ host: true, editors: () => [] }).catch(() => {});
      throw err;
    }
  }

  /**
   * The same end as `WS.stop`, also where the window delays that command (session-end design 5.4). The name reaches no
   * message: whatever knows it can end the session.
   */
  private watchEndSignal(session: Session, path: string): void {
    const look = this.deps.lstat ?? lstat;
    /** When the last look that found nothing began: the signal is younger, and the UI extension has waited no longer. */
    let absentAt = -Infinity;
    let looking = false;
    const check = async (): Promise<void> => {
      if (looking) return;
      looking = true;
      const began = performance.now();
      try {
        await look(path);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') absentAt = began;
        return;
      } finally {
        looking = false;
      }
      clearInterval(timer);
      const seenAt = performance.now();
      const lateMs = Math.min(seenAt - absentAt, END_SIGNAL_LATE_MAX_MS);
      await this.serial(async () => {
        // Ended meanwhile, or even the next one: this signal was not for it.
        if (this.session !== session) return;
        // What it has just waited for, such as the rest of the start, counts as in `end`.
        const elapsedMs = lateMs + performance.now() - seenAt;
        this.ended = await this.stopSession({ host: true, editors: () => this.deps.editorDrafts(), elapsedMs });
      }).catch(() => {
        // As in `lock`: the keys are gone either way.
      });
    };
    const timer = unref(setInterval(() => void check(), this.deps.endSignalCheckMs ?? END_SIGNAL_CHECK_MS));
    this.timers.push(timer);
    void check();
  }

  /** `ignoredVault.exclude` from schrodinger.yml; on any failure one warning (no content) and none. */
  private async configExcludes(): Promise<string[]> {
    try {
      const text = await this.deps.readProjectConfig?.();
      return text === undefined ? [] : parseProjectConfig(text).ignoredExclude;
    } catch {
      this.deps.showWarning(PROJECT_CONFIG_FAILED_MESSAGE);
      return [];
    }
  }

  /** Runs the end step of the session, if there is one. */
  private async stopSession(how: Pick<EndStepDeps, 'host' | 'editors' | 'elapsedMs'>): Promise<StopResult | undefined> {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
    this.deadline = undefined;
    const { session, held } = this;
    const drafts = session === this.readySession ? this.drafts : undefined;
    this.drafts = undefined;
    this.readySession = undefined;
    // Before the engine stops: no new state or read reaches the model, and its decrypted texts go now.
    // The writer first: a write in flight takes no further step and its answer is dropped.
    const writer = this.gitWriter;
    this.gitWriter = undefined;
    writer?.clear();
    const git = this.gitModel;
    this.gitModel = undefined;
    git?.clear();
    // The same for history: its table, names and texts go, and walks and reads in flight answer no-session.
    const history = this.historyModel;
    this.historyModel = undefined;
    history?.clear();
    // After both models: their pairings in flight are cut off first, so none puts features back.
    const features = this.featureCache;
    this.featureCache = undefined;
    features?.clear();
    if (session === undefined) return undefined;
    this.session = undefined;
    this.lastIssues = session.reporter.count;
    const disposeKeys = (): void => {
      session.keys.dispose();
      for (const feed of session.feeds) {
        try {
          feed.dispose();
        } catch {
          // Keep releasing the rest.
        }
      }
    };
    return endStep({ ...how, engine: session.engine, ...(drafts === undefined ? {} : { drafts }), held, disposeKeys });
  }

  private async lock(): Promise<void> {
    if (this.isLocked) return;
    this.isLocked = true;
    try {
      await this.end({ host: false, editors: () => this.deps.editorDrafts() });
    } catch {
      // The end step zeroes the keys even when the engine fails to stop.
    }
    this.deps.showWarning(LOCKED_MESSAGE);
  }
}

function unref<T>(timer: T): T {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}
