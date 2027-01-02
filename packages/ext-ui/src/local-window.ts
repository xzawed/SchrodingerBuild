import { randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zeroize } from '@sbuild/crypto';
import { ApiError, ServerClient } from '@sbuild/edit-client';
import { isBuiltinDevImage } from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import {
  DataDirOverlapError,
  ImportPathError,
  UnsupportedDataPathError,
  UnsupportedDotGitError,
  UnsupportedRepoPathError,
  attachedContainerUri,
  checkDataDirsApart,
  checkMountPaths,
  chooseDevImage,
  containerName,
  containerProxySetting,
  localPortHostVerdict,
  containersExtensionId,
  customImageVerdict,
  editorWritablePaths,
  dockerRunFailureLog,
  dotGitAliases,
  SECCOMP_RESOURCE,
  dotGitKind,
  editorKind,
  hostDataDirs,
  imageTag,
  machineSettings,
  machineSettingsScript,
  mountVerdict,
  resolveDataDirsApart,
  resolveImportSource,
  runArgs,
  sessionDataDirs,
  type DevImage,
} from './container.js';
import {
  buildDevImage,
  buildOverlayImage,
  buildTargetEnvImage,
  cloneContainerCount,
  containerLiveness,
  containerMounts,
  containerRunning,
  dockerAvailable,
  ensureDevCacheVolume,
  execScript,
  docker,
  imageExists,
  imageFacts,
  imageId,
  imagePlatform,
  isDevImage,
  overlayOnEnv,
  pullImage,
  removeCloneContainers,
  removeContainer,
  removeFailedStart,
  runContainer,
  runProbe,
} from './docker.js';
import { planStart, type StartConfig, type StartNotice } from './dev-target.js';
import { devTargetStopText, type StopTextId } from './dev-target-notices.js';
import { overlayRecipeHash, type ProbeCode } from './target-image.js';
import { prepareTargetImage, type TargetImageDeps, type TargetStep } from './target-start.js';
import { GIT_EMPTY_HOOKS } from './container-window.js';
import type { UiContext } from './extension.js';
import { OneAtATime, onChoice } from './flow-gate.js';
import { isRefusedVersion, isRequestableVersion } from './keys.js';
import { SESSION_NOT_ENDED_TEXT, confirmServer, endStoredSession, obtainToken, tokenCheckFailed } from './login.js';
import { MAVEN_SETTINGS_SCRIPT, mavenProxySettings } from './maven-settings.js';
import { endNotice, endNoticeLevel, isEndSessionReason, leftoverNotice, safeErrorName } from './notices.js';
import { detectOnOpen } from './open-detect.js';
import { readProjectConfigFile, type HostConfigRead } from './project-config-host.js';
import { cleanupIfGoneWithin } from './repo-apply.js';
import { BUTTONS, type MessageId } from './prompt-ids.js';
import {
  cloneIsEmpty,
  detectProtectedRepo,
  findEncryptedProjectId,
  gitExitCode,
  isCloneId,
  isProjectId,
  readSbuildConfig,
  writeSbuildConfig,
  type SbuildConfig,
} from './repo.js';
import {
  ACTIVE_PREFIX,
  activeKey,
  detachedKey,
  detectNoticeKey,
  editorConfigSeenKey,
  editorConfigUnreadKey,
  folderTrustedNoticeKey,
  installAttemptsKey,
  cloneTrustFor,
  cloneTrustKey,
  parseCloneTrust,
  type CloneTrust,
  normalizeClonePath,
  endUnconfirmed,
  noticeCountsKey,
  noticeKey,
  parseActiveRecord,
  parseEndCounts,
  workspaceTrustAskedKey,
  type ActiveRecord,
} from './state-keys.js';
import { foreignAtStartText, keptBaseline, newForeignCount, recordedStart, scanClone, startBaseline, type CloneScan } from './clone-check.js';
import { EDITOR_CONFIG_LOOK_TIMEOUT_MS, asksAboutEditorConfig, editorConfigText, lookForEditorConfig } from './editor-config-check.js';
import { CLONE_SCAN_START_TIMEOUT_MS, END_HOST_CLEANUP_TIMEOUT_MS } from './end-rules.js';
import { devImagePickItems } from './languages.js';
import { leftoverVerdict } from './leftover.js';
import { MIN_VSCODE_VERSION, editorTooOldNotice, editorVerdict } from './editor-support.js';
import { startStateWrites } from './install-attempts.js';
import { START_IN_PROGRESS_TEXT, cancelSignal, unlessCanceled } from './start-rules.js';
import { statusCommand, statusText } from './status.js';
import {
  CLONE_FOLDER_TRUSTED_TEXT,
  NEVER_ASK_TRUST,
  TRUST_OFF_TEXT,
  TRUST_SETTING,
  TRUST_WRITE_FAILED_TEXT,
  trustNotice,
  trustNoticeWrites,
} from './workspace-trust.js';

const PREFIX = 'SchrodingerBuild: ';

function info(ctx: UiContext, id: MessageId, message: string, ...items: string[]): Thenable<string | undefined> {
  return ctx.prompts.message(id, 'info', PREFIX + message, undefined, ...items);
}

function warn(ctx: UiContext, id: MessageId, message: string, ...items: string[]): Thenable<string | undefined> {
  return ctx.prompts.message(id, 'warn', PREFIX + message, undefined, ...items);
}

function error(ctx: UiContext, id: MessageId, message: string, ...items: string[]): Thenable<string | undefined> {
  return ctx.prompts.message(id, 'error', PREFIX + message, undefined, ...items);
}

/** Shows one error notice. */
type Show = (id: MessageId, message: string) => void;

/**
 * True (after telling the user) when this editor cannot pass the keys to the container (`editorVerdict`). Checked before
 * any prompt, login or container: on such an editor the session would otherwise be issued and the container started,
 * and only then would the workspace fail to start (M4 e2e, VS Code 1.120.0).
 */
function editorRefused(ctx: UiContext): boolean {
  const verdict = editorVerdict(editorKind(vscode.env.uriScheme), vscode.version);
  if (verdict.ok) return false;
  ctx.log(`editor version ${verdict.shown ?? '(unparsed)'} is below ${MIN_VSCODE_VERSION}; not starting`);
  void error(ctx, 'editorTooOld', editorTooOldNotice(verdict));
  return true;
}

/** The single local folder this window has open, if any. */
export function localRoot(): string | undefined {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length !== 1 || folders[0].uri.scheme !== 'file') return undefined;
  return folders[0].uri.fsPath;
}

function validServer(value: string): string | undefined {
  try {
    return ServerClient.normalizeBaseUrl(value.trim());
  } catch {
    return undefined;
  }
}

const SERVER_RULE = 'https:// 주소를 입력하세요. http://는 127.0.0.1, localhost, [::1]만 쓸 수 있습니다.';

async function askServer(ctx: UiContext): Promise<string | undefined> {
  const value = await ctx.prompts.input('server', {
    title: 'SchrodingerBuild 인증 서버 주소',
    prompt: '예: https://sbuild.example.com',
    ignoreFocusOut: true,
    validateInput: (v) => (validServer(v) === undefined ? SERVER_RULE : undefined),
  });
  return value === undefined ? undefined : validServer(value);
}

function activeRecords(ctx: UiContext, clonePath: string): Array<{ name: string; record: ActiveRecord }> {
  const want = normalizeClonePath(clonePath);
  const out: Array<{ name: string; record: ActiveRecord }> = [];
  for (const key of ctx.ext.globalState.keys()) {
    if (!key.startsWith(ACTIVE_PREFIX)) continue;
    const record = parseActiveRecord(ctx.ext.globalState.get(key));
    if (record !== undefined && normalizeClonePath(record.clonePath) === want) {
      out.push({ name: key.slice(ACTIVE_PREFIX.length), record });
    }
  }
  return out;
}

async function forgetContainer(ctx: UiContext, name: string): Promise<void> {
  await ctx.state.write([
    [activeKey(name), undefined],
    [installAttemptsKey(name), undefined],
    [detachedKey(name), undefined],
  ]);
}

async function openContainerWindow(name: string): Promise<void> {
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.parse(attachedContainerUri(name)), {
    forceNewWindow: false,
  });
}

async function showPendingNotice(ctx: UiContext, root: string): Promise<void> {
  const key = noticeKey(root);
  const reason = ctx.ext.globalState.get(key);
  if (reason === undefined) return;
  const counts = parseEndCounts(ctx.ext.globalState.get(noticeCountsKey(root)));
  await ctx.state.write([
    [key, undefined],
    [noticeCountsKey(root), undefined],
  ]);
  if (!isEndSessionReason(reason)) return;
  const show = endNoticeLevel(reason, counts) === 'info' ? info : warn;
  void show(ctx, `endNotice.${reason}`, endNotice(reason, counts));
}

/**
 * Whether a running container of this clone may still have a window attached: its alive file moved
 * recently, or it is too young to have one. A container that cannot be judged counts as attached.
 */
async function attachedElsewhere(ctx: UiContext, name: string): Promise<boolean> {
  const at = ctx.ext.globalState.get<unknown>(detachedKey(name));
  const detachedAgeSec = typeof at === 'number' && Number.isFinite(at) ? (Date.now() - at) / 1000 : undefined;
  return leftoverVerdict(await containerLiveness(name).catch(() => undefined), detachedAgeSec) !== 'stale';
}

/**
 * A running container of this clone that another window may be attached to. Judged now, not earlier. `unknown` is the
 * answer when Docker does not say whether the container runs.
 */
async function inUseElsewhere(ctx: UiContext, name: string, unknown = false): Promise<boolean> {
  const running = await containerRunning(name).catch(() => undefined);
  return running === undefined ? unknown : running && (await attachedElsewhere(ctx, name));
}

const IN_USE = '이 클론은 다른 창에서 편집 중입니다.';

async function checkLeftoverContainers(ctx: UiContext, root: string): Promise<void> {
  const { reconnect, cleanup } = BUTTONS.leftoverContainer;
  for (const { name, record } of activeRecords(ctx, root)) {
    const running = await containerRunning(name).catch(() => undefined);
    if (running === undefined) continue;
    if (!running) {
      // The session ended without the end flow (editor crash): the clone was opened without the reopen check.
      await hostCleanupAfterCrash(ctx, record);
      await warnForeignAfterCrash(ctx, record);
      await forgetContainer(ctx, name);
      sayLeftover(ctx, 'sessionEndedAlone', record, 'gone');
      continue;
    }
    if (await attachedElsewhere(ctx, name)) {
      void info(ctx, 'containerInUse', `${IN_USE} 그 창에서 계속하세요.`);
      continue;
    }
    void warn(ctx, 'leftoverContainer', '편집 중이던 컨테이너가 남아 있습니다.', reconnect, cleanup).then(async (choice) => {
      if (choice !== reconnect && choice !== cleanup) return;
      // The notice can wait for a long time: another window may have attached since it was shown.
      if (await inUseElsewhere(ctx, name)) {
        void info(ctx, 'containerInUse', `${IN_USE} 그 창에서 계속하세요.`);
        return;
      }
      if (choice === reconnect) await openContainerWindow(name);
      else await cleanupContainer(ctx, name);
    });
  }
}

/**
 * M7 design 5.8: the outbox and the host's `.sbtmp-` files of a session that never reached the end flow, once no
 * container of the clone exists. Counts only.
 */
async function hostCleanupAfterCrash(ctx: UiContext, record: ActiveRecord): Promise<void> {
  try {
    // The same limit as at the end (END_HOST_CLEANUP_TIMEOUT_MS): activation must not wait on a stuck folder read.
    const result = await cleanupIfGoneWithin({
      clonePath: record.clonePath,
      outboxPath: sessionDataDirs(record).outbox,
      containers: () => cloneContainerCount(record.cloneId),
      timeoutMs: END_HOST_CLEANUP_TIMEOUT_MS,
    });
    ctx.log(
      result === 'skipped'
        ? 'host cleanup after an unfinished session skipped (a container of the clone exists)'
        : result === 'timed-out'
          ? 'host cleanup after an unfinished session timed out'
          : `host cleanup after an unfinished session: outbox=${result.outbox} temps=${result.temps}`,
    );
  } catch (err) {
    ctx.log(`host cleanup after an unfinished session failed: ${safeErrorName(err)}`);
  }
}

/** M3-B design 5.12, L7: only a warning, since this window already opened the clone. Counts, never names. */
async function warnForeignAfterCrash(ctx: UiContext, record: ActiveRecord): Promise<void> {
  if (record.cloneBaseline === undefined) return;
  let count: number | undefined;
  try {
    const scan = await scanClone(record.clonePath, { deadlineMs: CLONE_SCAN_START_TIMEOUT_MS });
    count = scan.kind === 'ok' ? newForeignCount(record.cloneBaseline, scan.foreign) : undefined;
  } catch (err) {
    ctx.log(`clone scan after an abnormal end failed: ${safeErrorName(err)}`);
  }
  if (count === 0) return;
  warnForeign(ctx, count);
}

function warnForeign(ctx: UiContext, count: number | undefined): void {
  ctx.log(`clone after an unfinished session: ${count ?? 'unknown'} new foreign entries`);
  void warn(
    ctx,
    'cloneForeignEntriesAfterCrash',
    `지난 편집 세션이 정상적으로 끝나지 않았고, 그 뒤 저장소 폴더에 암호문이 아닌 항목이 ${count === undefined ? '몇 개' : `${count}개`} 새로 생기거나 바뀌어 있습니다. 직접 만든 것이 아니면 확인하세요. 파일 탐색기로 그 폴더 안을 열 때도 조심하세요.`,
  );
}

function dataDirOverlap(ctx: UiContext, show: Show = (id, message) => void error(ctx, id, message)): void {
  ctx.log('a data folder overlaps the clone');
  show(
    'dataDirOverlap',
    // M7 plan value table: the fixed text, no path in it.
    '사용자 데이터 폴더(임시본·보관소·보낼 곳)와 클론 폴더가 겹쳐 편집을 시작하지 않습니다.',
  );
}

function warnForeignAtStart(ctx: UiContext, count: number, baseline: 'kept' | 'adopted'): void {
  ctx.log(`clone at start: ${count} new foreign entries since the last check`);
  void warn(ctx, 'cloneForeignEntriesAtStart', foreignAtStartText(count, baseline));
}

function sayLeftover(ctx: UiContext, id: MessageId, record: ActiveRecord | undefined, how: 'removed' | 'gone'): void {
  const notice = leftoverNotice({ unconfirmed: endUnconfirmed(record), how });
  if (notice !== undefined) void (notice.level === 'info' ? info : warn)(ctx, id, notice.text);
}

async function cleanupContainer(ctx: UiContext, name: string): Promise<void> {
  if (await removeContainer(name)) {
    // That container's session never reached the end check: compare before its baseline is dropped.
    const record = parseActiveRecord(ctx.ext.globalState.get(activeKey(name)));
    if (record !== undefined) {
      await hostCleanupAfterCrash(ctx, record);
      await warnForeignAfterCrash(ctx, record);
    }
    await forgetContainer(ctx, name);
    sayLeftover(ctx, 'cleanupDone', record, 'removed');
  } else {
    void error(ctx, 'cleanupFailed', '컨테이너를 지우지 못했습니다. Docker Desktop이 실행 중인지 확인하세요.');
  }
}

/** Only after the user's 켜기: this one user setting and nothing else. The editor itself then asks for its restart. */
async function enableWorkspaceTrust(ctx: UiContext): Promise<void> {
  try {
    await vscode.workspace.getConfiguration().update(TRUST_SETTING, true, vscode.ConfigurationTarget.Global);
    ctx.log('workspace trust turned on in the user settings');
  } catch (err) {
    ctx.log(`turning workspace trust on failed: ${safeErrorName(err)}`);
    void error(ctx, 'workspaceTrustWriteFailed', TRUST_WRITE_FAILED_TEXT);
  }
}

/** The editor start this window belongs to (`trustNotice`). */
const currentEditorRun = () => String(process.ppid);

/**
 * Shows the workspace trust notice that is due for this protected clone, if any (workspace-trust.ts), and returns its
 * record, for the caller to write with its own (state-batch.ts). Not modal, and nothing waits for the answer.
 */
function showTrustNotice(ctx: UiContext, root: string, trusted: boolean): Array<readonly [string, unknown]> {
  const state = ctx.ext.globalState;
  const editorRun = currentEditorRun();
  const notice = trustNotice({
    setting: vscode.workspace.getConfiguration().get<unknown>(TRUST_SETTING),
    trusted,
    editorRun,
    asked: state.get(workspaceTrustAskedKey),
    folderShown: state.get(folderTrustedNoticeKey(root)),
  });
  if (notice === 'workspaceTrustOff') {
    const { enable, later, never } = BUTTONS.workspaceTrustOff;
    void warn(ctx, notice, TRUST_OFF_TEXT, enable, later, never).then((choice) => {
      if (choice === enable) void enableWorkspaceTrust(ctx);
      else if (choice === never) void ctx.state.writeLater([[workspaceTrustAskedKey, NEVER_ASK_TRUST]]);
    });
  } else if (notice === 'cloneFolderTrusted') {
    const { manage } = BUTTONS.cloneFolderTrusted;
    onChoice(info(ctx, notice, CLONE_FOLDER_TRUSTED_TEXT, manage), manage, () => vscode.commands.executeCommand('workbench.trust.manage'));
  }
  return trustNoticeWrites(notice, { editorRun, root });
}

/**
 * The offer to turn workspace trust on, while a folder is connected or imported into. Only the offer: once the setting
 * was changed in this window, `isTrusted` still tells the state before it, so the note about a trusted clone waits for
 * the next window.
 */
function offerWorkspaceTrust(ctx: UiContext, root: string): void {
  void ctx.state.writeLater(showTrustNotice(ctx, root, false)).catch(() => {});
}

/** Fixed text, no name from the clone. The user's confirmation covers this content only (editor-config-check.ts). */
async function warnEditorConfig(ctx: UiContext, root: string): Promise<void> {
  const state = ctx.ext.globalState;
  const key = editorConfigSeenKey(root);
  const unreadKey = editorConfigUnreadKey(root);
  const editorRun = currentEditorRun();
  const look = await lookForEditorConfig(root, { deadlineMs: EDITOR_CONFIG_LOOK_TIMEOUT_MS });
  if (!look.present || !asksAboutEditorConfig(look, { seen: state.get(key), unreadRun: state.get(unreadKey), editorRun })) return;
  const { digest } = look;
  ctx.log(`editor configuration in the clone root: ${digest === undefined ? 'could not be read in full' : 'not confirmed'}`);
  if (digest === undefined) {
    // Nothing to confirm, so no button: closing it is remembered for this editor start.
    await warn(ctx, 'cloneEditorConfig', editorConfigText(false));
    await ctx.state.writeLater([[unreadKey, editorRun]]);
    return;
  }
  const { confirm } = BUTTONS.cloneEditorConfig;
  onChoice(warn(ctx, 'cloneEditorConfig', editorConfigText(true), confirm), confirm, () => ctx.state.writeLater([[key, digest]]));
}

async function showDetectNotice(ctx: UiContext, root: string): Promise<boolean> {
  const cwd = join(ctx.ext.globalStorageUri.fsPath, GIT_EMPTY_HOOKS);
  const detected = await detectOnOpen(root, { trusted: vscode.workspace.isTrusted, cwd }).catch(() => undefined);
  if (detected === undefined) return false;
  const { config } = detected;
  const key = detectNoticeKey(root);
  const offersStart = config.projectId === undefined && ctx.ext.globalState.get(key) === undefined;
  const trustWrites = showTrustNotice(ctx, root, vscode.workspace.isTrusted);
  // One write for both notices. A record that could not be stored only shows its notice once more.
  await ctx.state.write(offersStart ? [[key, true], ...trustWrites] : trustWrites).catch(() => {});
  if (offersStart) {
    const { start, later } = BUTTONS.detectNotice;
    void info(ctx, 'detectNotice', '보호된 프로젝트입니다. 편집을 시작할까요?', start, later).then((choice) => {
      if (choice === start) void vscode.commands.executeCommand('sbuild.startEditing');
    });
  }
  return true;
}

export async function activateLocalWindow(ctx: UiContext): Promise<void> {
  const root = localRoot();
  if (root === undefined) return;
  await showPendingNotice(ctx, root);
  await checkLeftoverContainers(ctx, root);
  const protectedRepo = await showDetectNotice(ctx, root);
  if (protectedRepo) {
    const state = { kind: 'local' } as const;
    ctx.status.text = statusText(state);
    ctx.status.tooltip = 'SchrodingerBuild: 편집 시작';
    ctx.status.command = statusCommand(state);
    ctx.status.show();
    void warnEditorConfig(ctx, root).catch((err) => ctx.log(`looking for editor configuration failed: ${safeErrorName(err)}`));
  }
}

export async function connect(ctx: UiContext): Promise<void> {
  const root = localRoot();
  if (root === undefined) {
    void error(ctx, 'noLocalFolder', '저장소 폴더 하나를 연 로컬 창에서 실행하세요.');
    return;
  }
  const server = await askServer(ctx);
  if (server === undefined) return;
  const input = await ctx.prompts.input('projectId', {
    title: 'SchrodingerBuild 프로젝트 ID',
    prompt: '관리자에게 받은 프로젝트 ID(UUID)',
    ignoreFocusOut: true,
    validateInput: (v) => (isProjectId(v.trim().toLowerCase()) ? undefined : '프로젝트 ID는 UUID 형식이어야 합니다.'),
  });
  if (input === undefined) return;
  const projectId = input.trim().toLowerCase();
  if (!isProjectId(projectId)) return;
  try {
    const inFiles = await findEncryptedProjectId(root);
    if (inFiles !== undefined && inFiles !== projectId) {
      void error(ctx, 'projectMismatch', '이 저장소의 암호문은 다른 프로젝트의 것입니다. 프로젝트 ID를 확인하세요.');
      return;
    }
    await writeSbuildConfig(root, { server, projectId });
  } catch {
    void error(ctx, 'gitConfigWriteFailed', 'git 설정을 쓰지 못했습니다. 이 폴더가 git 저장소인지 확인하세요.');
    return;
  }
  // Typed a moment ago: the first login there asks nothing.
  await confirmServer(ctx, server, projectId, { typed: true });
  ctx.log('connected the clone to a project');
  offerWorkspaceTrust(ctx, root);
  const choice = await info(ctx, 'connected', '보호된 프로젝트에 연결했습니다.', BUTTONS.connected.start);
  if (choice === BUTTONS.connected.start) await vscode.commands.executeCommand('sbuild.startEditing');
}

/**
 * The clone's encrypted schrodinger.yml, decrypted with this session's keys, and with `withTarget` the target of its
 * `dev.target` and that target's build Dockerfile (M13 design 5.3 steps 1–2). `null` means stop (a key request
 * failed). What the read means for the start is `planStart`'s; values never reach the log, only kinds and counts.
 */
async function readHostProjectConfig(
  ctx: UiContext,
  client: ServerClient,
  token: string,
  root: string,
  projectId: string,
  withTarget: boolean,
): Promise<HostConfigRead | null> {
  const fetched: Buffer[] = [];
  let current: { dek: { version: number; key: Buffer }; nameKey: Buffer } | undefined;
  try {
    current = await client.currentKeys(token);
    const { dek, nameKey } = current;
    const read = await readProjectConfigFile({
      clonePath: root,
      projectId,
      nameKey,
      withTarget,
      keyFor: async (version) => {
        if (version === dek.version) return dek.key;
        if (!isRequestableVersion(version)) return undefined;
        try {
          const k = await client.keyVersion(token, version);
          fetched.push(k.key);
          return k.version === version ? k.key : undefined;
        } catch (err) {
          if (isRefusedVersion(err)) return undefined;
          throw err;
        }
      },
    });
    switch (read.kind) {
      case 'none':
      case 'unreadable':
        ctx.log(`schrodinger.yml: ${read.kind}`);
        break;
      case 'invalid':
        ctx.log(`schrodinger.yml: invalid (${read.field}, dev.target ${read.devTargetDeclared})`);
        break;
      case 'ok':
        ctx.log(
          `schrodinger.yml: ok (unknown keys ${read.config.unknownKeys}${read.config.devError !== undefined ? `, dev invalid (${read.config.devError})` : ''}` +
            `${read.target !== undefined ? `, target ${read.target.kind}` : ''})`,
        );
        break;
    }
    return read;
  } catch (err) {
    // The next start's token check sees a 401 and logs in again.
    ctx.log(`key request for schrodinger.yml failed: ${err instanceof ApiError ? err.status : safeErrorName(err)}`);
    tokenCheckFailed(ctx, err);
    return null;
  } finally {
    if (current !== undefined) {
      zeroize(current.dek.key);
      zeroize(current.nameKey);
    }
    for (const key of fetched) zeroize(key);
  }
}

async function pickDevImage(ctx: UiContext): Promise<DevImage | undefined> {
  const picked = await ctx.prompts.pick(
    'devImage',
    devImagePickItems(),
    { title: 'SchrodingerBuild 개발 이미지', ignoreFocusOut: true },
  );
  const label = picked?.label;
  return isBuiltinDevImage(label) ? label : undefined;
}

async function writeConfig(ctx: UiContext, root: string, c: SbuildConfig): Promise<boolean> {
  try {
    await writeSbuildConfig(root, c);
    return true;
  } catch (err) {
    ctx.log(`git config write failed (exit ${gitExitCode(err) ?? 'n/a'})`);
    void error(ctx, 'gitConfigWriteFailed', 'git 설정을 쓰지 못했습니다. 잠시 뒤 다시 시도하세요.');
    return false;
  }
}

/** Starting and importing share one gate: both end in this clone's container. */
const startGate = new OneAtATime();

function throughGate(ctx: UiContext, flow: () => Promise<void>): Promise<void> {
  return startGate.run(flow, () => void info(ctx, 'startInProgress', START_IN_PROGRESS_TEXT));
}

export function startEditing(ctx: UiContext): Promise<void> {
  return throughGate(ctx, () => startEditingOnce(ctx));
}

/** The same start with `dev.target` skipped (M13 design 5.3 step 8): nothing remembers it. */
export function startEditingWithoutTarget(ctx: UiContext): Promise<void> {
  return throughGate(ctx, () => startEditingOnce(ctx, { skipTarget: true }));
}

export function importCode(ctx: UiContext): Promise<void> {
  return throughGate(ctx, () => importCodeOnce(ctx));
}

/** Never names the path. */
function importPathNotice(err: ImportPathError): string {
  switch (err.code) {
    case 'unsafe':
      return '가져올 폴더 경로에 쉼표, 따옴표 또는 제어 문자가 있으면 가져올 수 없습니다.';
    case 'relative':
      return '가져올 폴더는 절대 경로여야 합니다(Windows에서는 드라이브 문자나 \\\\서버\\공유로 시작).';
    case 'unsupported':
      return '장치 경로(\\\\?\\ 등)나 이름 끝이 점·공백인 폴더는 가져올 수 없습니다. 다른 폴더를 고르세요.';
    case 'overlap':
      return '가져올 폴더가 이 클론과 같거나, 클론 안에 있거나, 클론을 포함합니다. 다른 폴더를 고르세요.';
    case 'missing':
      return '가져올 폴더를 찾지 못했거나 폴더가 아닙니다.';
  }
}

async function importCodeOnce(ctx: UiContext): Promise<void> {
  const root = localRoot();
  if (root === undefined) {
    void error(ctx, 'noLocalFolder', '저장소 폴더 하나를 연 로컬 창에서 실행하세요.');
    return;
  }
  if (editorRefused(ctx)) return;
  let config: SbuildConfig;
  try {
    config = await readSbuildConfig(root);
  } catch {
    void error(ctx, 'gitConfigReadFailed', 'git 설정을 읽지 못했습니다. 이 폴더가 git 저장소인지 확인하세요.');
    return;
  }
  if (config.projectId === undefined) {
    const { connect: connectLabel } = BUTTONS.importNotConnected;
    onChoice(
      error(ctx, 'importNotConnected', '가져오기 전에 이 빈 저장소를 "보호된 프로젝트에 연결"로 연결하세요.', connectLabel),
      connectLabel,
      () => vscode.commands.executeCommand('sbuild.connect'),
    );
    return;
  }
  offerWorkspaceTrust(ctx, root);
  if (!(await cloneIsEmpty(root).catch(() => false))) {
    void error(ctx, 'importRepoNotEmpty', '가져오기는 비어 있는 새 저장소에만 할 수 있습니다. 이 클론에 .git 말고 다른 항목이 있습니다.');
    return;
  }
  const source = await ctx.prompts.pickFolder('importSource', { title: '가져올 기존 코드 폴더', openLabel: '가져오기' });
  if (source === undefined) return;
  ctx.log('import source chosen');
  let importPath: string;
  try {
    importPath = await resolveImportSource({ source, repoPath: root });
  } catch (err) {
    if (!(err instanceof ImportPathError)) throw err;
    ctx.log(`import source rejected: ${err.code}`);
    void error(ctx, 'importSourceInvalid', importPathNotice(err));
    return;
  }
  const { import: importLabel } = BUTTONS.importConfirm;
  const confirmed = await ctx.prompts.message(
    'importConfirm',
    'info',
    `${PREFIX}원본 폴더는 읽기만 하고 바꾸지 않습니다. Git 이력과 .gitignore 대상은 가져오지 않습니다. 원본 정리는 직접 하세요.`,
    { modal: true },
    importLabel,
  );
  if (confirmed !== importLabel) return;
  await startEditingOnce(ctx, { importPath });
}

/** True (after telling the user) when this clone's container is running and another window may be attached. */
async function cloneInUse(ctx: UiContext, name: string, show: Show = (id, message) => void error(ctx, id, message)): Promise<boolean> {
  if (!(await inUseElsewhere(ctx, name))) return false;
  show('cloneInUse', `${IN_USE} 그 창에서 계속하거나, 그 창에서 편집을 끝낸 뒤 다시 시도하세요.`);
  return true;
}

/** The warnings a start goes on with (fixed text, the field and counts only). */
function startNotice(ctx: UiContext, notice: StartNotice, read: HostConfigRead, start: StartConfig): void {
  switch (notice) {
    case 'projectConfigUnknownKeys':
      if (read.kind === 'ok') {
        void warn(ctx, notice, `schrodinger.yml에 이 버전이 모르는 키가 ${read.config.unknownKeys}개 있어 무시합니다.`);
      }
      return;
    case 'projectConfigDevInvalid':
      // Only the dev section is dropped; devImage and ignoredVault still apply (M3-B design 5.6).
      if (start.config?.devError !== undefined) {
        void warn(ctx, notice, `schrodinger.yml의 dev 절이 올바르지 않아(${start.config.devError}) dev 설정 없이 시작합니다.`);
      }
      return;
    case 'projectConfigInvalid':
      if (read.kind === 'invalid') void warn(ctx, notice, `schrodinger.yml이 올바르지 않아(${read.field}) 기본 설정으로 시작합니다.`);
      return;
  }
}

/**
 * A stop of M13 design 5.2/5.9 with its one button, as a modal: the start waits for the answer and goes on only with
 * the button. True when the user took it; never remembered.
 */
async function stopChoice(
  ctx: UiContext,
  id: StopTextId,
  p: { at?: string; codes?: ProbeCode[]; proxy?: boolean; unverified?: boolean; field?: Extract<HostConfigRead, { kind: 'invalid' }>['field'] },
): Promise<boolean> {
  const button = BUTTONS[id].open;
  const answer = await ctx.prompts.message(id, 'error', PREFIX + devTargetStopText(id, p), { modal: true }, button);
  return answer === button;
}

/** The progress text of each step of a target start: fixed words. */
const TARGET_STEP_TEXT: Record<TargetStep, string> = {
  env: '대상 환경 이미지 만드는 중',
  overlay: '대상 환경 위에 개발 컨테이너 층 얹는 중',
  probe: '대상 환경 이미지 검사',
};

/** The docker work of a target start (target-start.ts). */
const TARGET_DEPS: Omit<TargetImageDeps, 'recipeHash'> = {
  buildEnv: buildTargetEnvImage,
  facts: imageFacts,
  imageId,
  overlayOnEnv,
  buildOverlay: buildOverlayImage,
  removeImage: async (ref) => {
    await docker(['image', 'rm', ref], { timeoutMs: 30_000 });
  },
  runProbe,
};

async function startEditingOnce(ctx: UiContext, opts: { importPath?: string; skipTarget?: boolean } = {}): Promise<void> {
  // 1. Protected repository
  const root = localRoot();
  if (root === undefined) {
    void error(ctx, 'noLocalFolder', '저장소 폴더 하나를 연 로컬 창에서 실행하세요.');
    return;
  }
  // An editor too old to hand the keys over (editor-support.ts): refuse before any prompt, the connect offer below
  // included, any git config write or login, as importCode does.
  if (editorRefused(ctx)) return;
  const detected = await detectProtectedRepo(root);
  if (detected === undefined) {
    onChoice(
      info(ctx, 'notProtected', '보호된 프로젝트를 찾지 못했습니다. 빈 새 저장소라면 먼저 "보호된 프로젝트에 연결"을 실행하세요.', BUTTONS.notProtected.connect),
      BUTTONS.notProtected.connect,
      () => vscode.commands.executeCommand('sbuild.connect'),
    );
    return;
  }
  const projectId = detected.projectId.toLowerCase();
  if (!isProjectId(projectId)) {
    void error(ctx, 'badProjectId', 'git 설정의 프로젝트 ID가 UUID 형식이 아닙니다. "보호된 프로젝트에 연결"로 다시 설정하세요.');
    return;
  }
  const kind = editorKind(vscode.env.uriScheme);
  const containersExt = containersExtensionId(kind);
  if (vscode.extensions.getExtension(containersExt) === undefined) {
    ctx.log(`container extension ${containersExt} is not installed or not enabled`);
    void error(ctx, 'containersExtensionMissing', `컨테이너 연결 확장(${containersExt})이 설치되어 있지 않거나 꺼져 있습니다. 설치하거나 켠 뒤 다시 시도하세요.`);
    return;
  }
  // M3-B design 5.10: forwarded ports must stay on the host's loopback.
  if (localPortHostVerdict(vscode.workspace.getConfiguration('remote').get('localPortHost')) === 'exposed') {
    ctx.log('remote.localPortHost is not localhost; not starting');
    void error(ctx, 'localPortHostExposed', '편집기 설정 remote.localPortHost가 localhost가 아니면 전달한 포트가 LAN에 열립니다. localhost로 바꾼 뒤 다시 시도하세요.');
    return;
  }

  // 2. Settings
  let config;
  try {
    config = await readSbuildConfig(root);
  } catch {
    void error(ctx, 'gitConfigReadFailed', 'git 설정을 읽지 못했습니다. 이 폴더가 git 저장소인지 확인하세요.');
    return;
  }
  const configured = config.server === undefined ? undefined : validServer(config.server);
  const server = configured ?? (await askServer(ctx));
  if (server === undefined) return;
  const cloneId = config.cloneId !== undefined && isCloneId(config.cloneId) ? config.cloneId : randomUUID();
  const name = containerName(cloneId);
  // A folder copied together with .git shares the clone ID; do not take over the other folder's container.
  const other = parseActiveRecord(ctx.ext.globalState.get(activeKey(name)));
  const copied = other !== undefined && normalizeClonePath(other.clonePath) !== normalizeClonePath(root);
  if (copied) {
    if ((await containerRunning(name).catch(() => undefined)) !== false) {
      void error(
        ctx,
        'cloneIdInUse',
        '같은 클론 ID를 쓰는 다른 폴더가 편집 중입니다. 폴더를 .git째 복사했다면 이 폴더에서 "git config --local --unset sbuild.cloneId"를 실행한 뒤 다시 시도하세요.',
      );
      return;
    }
  }
  // Starting would remove a container another window may be editing in.
  if (await cloneInUse(ctx, name)) return;
  // 3. Mount paths, before any login
  const data = hostDataDirs({ projectId, cloneId, localAppData: process.env.LOCALAPPDATA, home: homedir() });
  const dataDirs = [data.drafts, data.ignored, data.outbox];
  try {
    checkMountPaths({ repoPath: root, draftsPath: data.drafts, ignoredPath: data.ignored, outboxPath: data.outbox });
    checkDataDirsApart({ repoPath: root, dataDirs });
  } catch (err) {
    if (err instanceof UnsupportedRepoPathError) {
      void error(ctx, 'unsupportedRepoPath', '클론 경로에 쉼표, 따옴표 또는 제어 문자가 있으면 편집할 수 없습니다. 다른 폴더에 클론하세요.');
      return;
    }
    if (err instanceof UnsupportedDataPathError) {
      void error(ctx, 'unsupportedDataPath', '사용자 데이터 폴더(LOCALAPPDATA) 경로에 쉼표, 따옴표 또는 제어 문자가 있어 편집할 수 없습니다.');
      return;
    }
    if (err instanceof DataDirOverlapError) {
      dataDirOverlap(ctx);
      return;
    }
    throw err;
  }
  // D6: the container mounts .git read-only, which needs a .git folder (clone) or file (git worktree).
  try {
    dotGitKind(await lstat(join(root, '.git')).catch(() => undefined));
  } catch (err) {
    if (err instanceof UnsupportedDotGitError) {
      ctx.log(`.git check failed: ${err.code}`);
      void error(ctx, 'dotGitUnsupported', '저장소의 .git이 폴더나 파일이 아니면(심볼릭 링크 등) 편집할 수 없습니다.');
      return;
    }
    throw err;
  }

  // 4. Without a token of this server a login comes next. Its address is confirmed before anything is written, so a stop
  // leaves the clone and the stored token as they were.
  const typed = configured === undefined;
  const confirmed = typed || (await ctx.tokens.get(projectId, cloneId, server)) === undefined;
  if (confirmed && !(await confirmServer(ctx, server, projectId, { typed }))) return;
  // The other folder's session is over: its container does not run (step 2).
  if (copied) await forgetContainer(ctx, name);
  // Written before the token: if a later step stops, the next start reuses this clone ID and its token.
  if (!(await writeConfig(ctx, root, { server, projectId, cloneId, devImage: config.devImage }))) return;

  // 5. Edit session token
  const client = new ServerClient(server);
  const token = await obtainToken(ctx, client, projectId, cloneId, { confirmed });
  if (token === undefined) return;

  // 6. schrodinger.yml, and the target of its dev.target (M13 design 5.2, 5.3 steps 1–2). A stop shows why, and its
  // button is the only way on (no second login).
  const skipTarget = opts.skipTarget === true;
  if (skipTarget) ctx.log('start without the target (command)');
  const read = await readHostProjectConfig(ctx, client, token, root, projectId, !skipTarget);
  if (read === null) return;
  const plan = planStart(read, { skipTarget });
  let start: StartConfig;
  if (plan.kind === 'stop') {
    ctx.log(`start stopped: ${plan.id}`);
    if (!(await stopChoice(ctx, plan.id, { field: read.kind === 'invalid' ? read.field : undefined }))) return;
    ctx.log('going on without the target (button)');
    start = plan.fallback;
  } else {
    start = plan.start;
    for (const notice of plan.notices) startNotice(ctx, notice, read, start);
  }

  // 5.8: a proxy for the image build and the container, where container DNS cannot resolve. Never logged.
  const proxySetting = containerProxySetting(vscode.workspace.getConfiguration('sbuild').get('containerProxy'));
  ctx.log(`container proxy: ${proxySetting.kind === 'ok' ? 'set' : proxySetting.kind}`);
  if (proxySetting.kind === 'invalid') {
    void warn(ctx, 'containerProxyInvalid', 'sbuild.containerProxy는 http(s)://호스트:포트 꼴만 쓸 수 있어 프록시 없이 시작합니다.');
  }
  const proxy = proxySetting.kind === 'ok' ? proxySetting.url : undefined;

  // M3-B design 5.12: foreign entries in the clone before the container runs, as hashes (never names).
  let cloneBaseline: string[] | 'unknown' = 'unknown';
  let foreignAdopted: number | undefined;
  let leftUnconfirmed = false;
  // A stop of the target's image goes on from step 7 without the target, with its button (M13 design 5.3 step 7).
  for (;;) {
    const projectConfig = start.config;
    // 7. Dev image: a target's comes from its build Dockerfile, in the file's language (M13 design 5.3 step 3).
    let image: { kind: 'builtin'; lang: DevImage } | { kind: 'image'; ref: string } | { kind: 'target'; lang: DevImage };
    const target = start.target;
    if (target !== undefined) {
      image = { kind: 'target', lang: target.lang };
    } else {
      const choice = chooseDevImage(projectConfig?.devImage, config.devImage);
      if (choice.kind === 'ask') {
        const picked = await pickDevImage(ctx);
        if (picked === undefined) return;
        if (!(await writeConfig(ctx, root, { devImage: picked }))) return;
        image = { kind: 'builtin', lang: picked };
      } else {
        image = choice.kind === 'builtin' ? { kind: 'builtin', lang: choice.lang } : choice;
      }
    }
    ctx.log(image.kind === 'builtin' ? `dev image: built-in ${image.lang}` : image.kind === 'target' ? 'dev image: target image' : 'dev image: custom image');

    // 8. Docker
    let targetStopped: { id: StopTextId; at?: string; codes?: ProbeCode[]; unverified?: true } | undefined;
    let targetTmpfs: string[] = [];
    const started = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `${PREFIX}개발 컨테이너 준비`, cancellable: true },
      async (progress, cancel) => {
        // A cancel ends an image build or pull at once and is looked at again around `docker run`. The start then ends
        // without a notice; the token stays for the next start, as after any other stop here. Only a cancel while a
        // target's image is prepared shows that step's stop, with its button (M13 design 5.9).
        const signal = cancelSignal(cancel);
        signal.addEventListener('abort', () => ctx.log('start canceled'));
        const fail = unlessCanceled(signal, (id: MessageId, message: string) => void error(ctx, id, message));
        progress.report({ message: 'Docker 확인' });
        if (!(await dockerAvailable())) {
          fail('dockerUnavailable', 'Docker Desktop이 실행 중인지 확인하세요.');
          return false;
        }
        let runImage: string;
        if (target !== undefined) {
          // M13 design 5.3 step 4: the target's env image, the overlay, the probe, then the overlay's facts. The
          // Dockerfile goes to docker's stdin only; the log gets the step's fixed reason and the tmpfs count.
          const imagesDir = join(ctx.resourcesDir, 'images');
          const prepared = await prepareTargetImage(
            { ...TARGET_DEPS, recipeHash: () => overlayRecipeHash(imagesDir) },
            {
              projectId,
              cloneId,
              lang: target.lang,
              target: target.target,
              dockerfile: target.dockerfile,
              devCaches: projectConfig?.dev?.caches ?? [],
              proxy,
              imagesDir,
              seccompProfile: join(ctx.resourcesDir, SECCOMP_RESOURCE),
              signal,
              step: (step) => progress.report({ message: TARGET_STEP_TEXT[step] }),
            },
          );
          if (prepared.kind === 'stop') {
            ctx.log(`target image stopped: ${prepared.id} (${prepared.reason})`);
            targetStopped = { id: prepared.id, at: prepared.at, codes: prepared.codes, unverified: prepared.unverified };
            return false;
          }
          ctx.log(`target image: env built ${prepared.envBuilt}, overlay built ${prepared.overlayBuilt}, tmpfs ${prepared.tmpfs.length}`);
          runImage = prepared.image;
          targetTmpfs = prepared.tmpfs;
        } else if (image.kind === 'builtin') {
          const tag = imageTag(image.lang, ctx.version);
          if (!(await imageExists(tag))) {
            progress.report({ message: `이미지 ${tag} 만드는 중` });
            ctx.out.show(true);
            ctx.log(`building ${tag}`);
            const built = await buildDevImage(
              tag,
              join(ctx.resourcesDir, 'images'),
              image.lang,
              (step) => ctx.log(`building ${tag}: step ${step}`),
              signal,
              proxy,
            );
            if (!built.ok) {
              if ('canceled' in built) return false;
              ctx.log(built.log);
              fail('imageBuildFailed', '개발 이미지를 만들지 못했습니다. 출력 창을 확인하세요.');
              return false;
            }
          }
          runImage = tag;
        } else if (image.kind === 'image') {
          if (!(await imageExists(image.ref))) {
            progress.report({ message: 'schrodinger.yml의 개발 이미지 받는 중' });
            const pulled = await pullImage(image.ref, signal);
            if (pulled === 'canceled') return false;
            if (pulled === 'failed') {
              ctx.log('pulling the custom image failed');
              fail('customImagePullFailed', 'schrodinger.yml의 개발 이미지를 받지 못했습니다. 이미지 이름과 레지스트리 접근을 확인하세요.');
              return false;
            }
          }
          const facts = await imageFacts(image.ref);
          const writable = editorWritablePaths({ devCaches: projectConfig?.dev?.caches ?? [], targetTmpfs: [] });
          if (facts === undefined || customImageVerdict(facts, writable) !== 'ok') {
            ctx.log(facts === undefined ? 'custom image inspect failed' : 'custom image rejected');
            fail(
              'customImageRejected',
              'schrodinger.yml의 개발 이미지는 SchrodingerBuild 기본 이미지를 바탕으로 해야 하고(라벨 io.sbuild.dev-image, io.sbuild.lang) 볼륨, SBUILD_ 환경변수, 로더 변수(비어 있지 않은 LD_PRELOAD·LD_AUDIT·GCONV_PATH, 편집기 컨테이너에서 쓸 수 있는 곳을 가리키는 LD_LIBRARY_PATH)를 선언하지 않아야 합니다.',
            );
            return false;
          }
          // Run what was inspected, not the tag, which could move in between.
          runImage = facts.id;
        } else {
          return false;
        }
        // M15 design 5.1: from here on only the inspected ID, for a tag could move to an image of another architecture,
        // whose editor volumes must not be mounted.
        const platform = await imagePlatform(runImage);
        if (platform === undefined) {
          fail('imageArchUnknown', '개발 이미지의 아키텍처를 읽지 못해 편집을 시작하지 않습니다. Docker가 켜져 있는지 확인하세요.');
          return false;
        }
        if (target === undefined && image.kind === 'builtin' && !(await isDevImage(platform.id))) {
          fail('imageLabelMissing', `${runImage} 이미지에 개발 이미지 라벨이 없습니다.`);
          return false;
        }
        ctx.log(`editor volumes: ${platform.arch}`);
        try {
          for (const dir of dataDirs) await mkdir(dir, { recursive: true });
          // Again with links resolved: a link in the data folders' path could lead into the clone (M7 design 5.1).
          await resolveDataDirsApart({ repoPath: root, dataDirs });
        } catch (err) {
          if (err instanceof DataDirOverlapError) {
            dataDirOverlap(ctx, fail);
            return false;
          }
          ctx.log(`creating the data folders failed: ${safeErrorName(err)}`);
          fail('dataDirFailed', '임시본·보관소·보낼 곳 폴더를 만들지 못했습니다.');
          return false;
        }
        const caches = projectConfig?.dev?.caches ?? [];
        for (const cache of caches) {
          const verdict = await ensureDevCacheVolume(projectId, cache);
          if (verdict === 'foreign') {
            ctx.log('a dev cache volume name is taken by a volume sbuild did not make');
            fail('devCacheForeign', '의존성 캐시 볼륨 이름을 다른 것이 쓰고 있어 편집을 시작하지 않습니다.');
            return false;
          }
          if (verdict === 'failed') {
            ctx.log('creating a dev cache volume failed');
            fail('devCacheFailed', '의존성 캐시 볼륨을 만들지 못했습니다.');
            return false;
          }
        }
        if (caches.length > 0) ctx.log(`dev caches: ${caches.length}`);
        // D6 on a case-insensitive host: the other names of .git get the same read-only mount (fixed names, no plaintext).
        const gitAliases = await dotGitAliases(root);
        ctx.log(`.git aliases mounted read-only: ${gitAliases.length}`);
        // Not logged: the path holds the user name.
        const seccompProfile = join(ctx.resourcesDir, SECCOMP_RESOURCE);
        const startId = randomUUID();
        const args = runArgs({
          name,
          image: platform.id,
          arch: platform.arch,
          projectId,
          cloneId,
          startId,
          repoPath: root,
          draftsPath: data.drafts,
          ignoredPath: data.ignored,
          outboxPath: data.outbox,
          kind,
          importPath: opts.importPath,
          workspaceBytes: projectConfig?.dev?.memoryBytes,
          caches,
          proxy,
          dotGitAliases: gitAliases,
          seccompProfile,
          targetTmpfs,
        });
        if (signal.aborted) return false;
        progress.report({ message: '컨테이너 시작' });
        // Again: another window may have started this clone while this one logged in.
        if (await cloneInUse(ctx, name, fail)) return false;
        // The clone's lasting record: a session that never reached its end check, or whose check was dismissed, left it
        // untrusted, and its baseline is kept (keptBaseline).
        const stored = cloneTrustFor(parseCloneTrust(ctx.ext.globalState.get(cloneTrustKey(cloneId))), root);
        // Nothing else will say it: the record of this start takes that one's place.
        leftUnconfirmed = endUnconfirmed(parseActiveRecord(ctx.ext.globalState.get(activeKey(name))));
        const leftover = await removeCloneContainers(cloneId);
        if (leftover.removed > 0 || !leftover.gone) ctx.log(`leftover containers: ${leftover.removed} removed, gone=${leftover.gone}`);
        // M7 design 5.8: no unchecked bytes left in the outbox and no host temp file in the clone before this session.
        try {
          const cleaned = await cleanupIfGoneWithin({
            clonePath: root,
            outboxPath: data.outbox,
            containers: () => cloneContainerCount(cloneId),
            timeoutMs: END_HOST_CLEANUP_TIMEOUT_MS,
          });
          ctx.log(
            cleaned === 'skipped'
              ? 'host cleanup at start skipped (a container of the clone exists)'
              : cleaned === 'timed-out'
                ? 'host cleanup at start timed out'
                : `host cleanup at start: outbox=${cleaned.outbox} temps=${cleaned.temps}`,
          );
        } catch (err) {
          ctx.log(`host cleanup at start failed: ${safeErrorName(err)}`);
        }
        let base: CloneScan | undefined;
        try {
          base = await scanClone(root, { deadlineMs: CLONE_SCAN_START_TIMEOUT_MS });
        } catch (err) {
          ctx.log(`clone baseline scan failed: ${safeErrorName(err)}`);
        }
        // Before the warning and the stored baseline: a canceled start changes neither.
        if (signal.aborted) return false;
        const kept = keptBaseline(stored, leftover, base);
        const { baseline, warning } = recordedStart(startBaseline(kept, base, leftover, stored), kept);
        cloneBaseline = baseline;
        // Before the baseline is stored: one taken from this scan makes the entries known.
        if (warning !== undefined) {
          warnForeignAtStart(ctx, warning.count, warning.baseline);
          // This window is replaced within seconds, and nothing asks about these entries again.
          if (warning.baseline === 'adopted') foreignAdopted = warning.count;
        }
        // Untrusted until this session's end check passes: a crash leaves it so for the next start.
        await ctx.state.write([[cloneTrustKey(cloneId), { baseline: cloneBaseline, trusted: false, clonePath: root } satisfies CloneTrust]]);
        ctx.log(`clone baseline: ${cloneBaseline === 'unknown' ? 'unknown' : cloneBaseline.length}${kept !== undefined ? ' (kept)' : ''}`);
        // Once more right before Docker resolves the paths: the clone scan above can take seconds.
        try {
          await resolveDataDirsApart({ repoPath: root, dataDirs });
        } catch (err) {
          if (err instanceof DataDirOverlapError) dataDirOverlap(ctx, fail);
          else {
            ctx.log(`checking the data folders failed: ${safeErrorName(err)}`);
            fail('dataDirFailed', '임시본·보관소·보낼 곳 폴더를 만들지 못했습니다.');
          }
          return false;
        }
        if (signal.aborted) return false;
        const run = await runContainer(ctx.devRunArgs?.(args) ?? args);
        if (run.code !== 0) {
          ctx.log(
            dockerRunFailureLog({
              code: run.code,
              stderr: run.stderr,
              custom: image.kind !== 'builtin',
              importing: opts.importPath !== undefined,
            }),
          );
          ctx.log(`the container of the failed start: ${await removeFailedStart(startId)}`);
          if (signal.aborted) return false;
          fail('dockerRunFailed', `개발 컨테이너를 시작하지 못했습니다(종료 코드 ${run.code}). 출력 창을 확인하세요.`);
          return false;
        }
        // Only from here on is the container of this name known to be this start's.
        const removeCanceled = async () => {
          ctx.log(`removing the container of the canceled start: ${await removeContainer(name)}`);
          return false;
        };
        if (signal.aborted) return removeCanceled();
        // M7 Task 9: before anything runs in it, the container must have the clone read-only and the outbox.
        const mounts = mountVerdict((await containerMounts(name)) ?? '');
        if (mounts !== 'ok') {
          ctx.log(`container mounts: ${mounts}`);
          await removeContainer(name);
          fail('repoMountUnsafe', '개발 컨테이너의 저장소 마운트가 읽기 전용이 아니어서 편집을 시작하지 않습니다.');
          return false;
        }
        const settings = await execScript(name, machineSettingsScript(kind), JSON.stringify(machineSettings(), null, 2));
        if (settings.code !== 0) {
          ctx.log(`writing Machine settings exited ${settings.code}`);
          await removeContainer(name);
          fail('machineSettingsFailed', '개발 컨테이너에 편집기 설정을 쓰지 못했습니다.');
          return false;
        }
        if (proxy !== undefined) {
          // M5 language design 6: Maven ignores HTTP(S)_PROXY. Without this file downloads fail but nothing leaks, so
          // a failure only warns (the M5-B3 plan), unlike the Machine settings above.
          const maven = await execScript(name, MAVEN_SETTINGS_SCRIPT, mavenProxySettings(proxy)).catch(() => undefined);
          if (maven?.code !== 0) {
            ctx.log(`writing Maven proxy settings ${maven === undefined ? 'failed to run' : `exited ${maven.code}`}`);
            if (!signal.aborted) void warn(ctx, 'mavenProxySettingsFailed', '개발 컨테이너에 Maven 프록시 설정을 쓰지 못했습니다. Maven 받기가 프록시를 쓰지 않습니다.');
          }
        }
        // The cancel button is there until here.
        return signal.aborted ? removeCanceled() : true;
      },
    );
    if (!started) {
      if (targetStopped === undefined) return;
      if (!(await stopChoice(ctx, targetStopped.id, { ...targetStopped, proxy: proxy !== undefined }))) return;
      ctx.log('going on without the target (button)');
      start = { config: start.config };
      continue;
    }
    break;
  }

  // 9. Record (no secrets), in one write with the install attempts cleared, and switch the window
  const record: ActiveRecord = {
    projectId,
    cloneId,
    clonePath: root,
    kind,
    server,
    ...(opts.importPath !== undefined ? { importPending: true as const } : {}),
    cloneBaseline,
    ...(foreignAdopted !== undefined ? { foreignAdopted } : {}),
    ...(leftUnconfirmed ? { leftUnconfirmed: true as const } : {}),
  };
  await ctx.state.write(startStateWrites(name, record));
  ctx.log(`container ${name} started; switching the window`);
  await openContainerWindow(name);
}

/** Undefined for an address that cannot be used. */
function clientFor(server: string | undefined): ServerClient | undefined {
  const base = server === undefined ? undefined : validServer(server);
  return base === undefined ? undefined : new ServerClient(base);
}

export async function logoutLocal(ctx: UiContext): Promise<void> {
  const root = localRoot();
  const config = root === undefined ? {} : await readSbuildConfig(root).catch(() => ({}));
  const { projectId, cloneId, server } = config as { projectId?: string; cloneId?: string; server?: string };
  if (projectId === undefined || cloneId === undefined) {
    void info(ctx, 'noSessionToLogout', '로그아웃할 편집 세션이 없습니다.');
    return;
  }
  const ended = await endStoredSession(ctx.tokens, projectId, cloneId, clientFor(server));
  if (ended === 'none') void info(ctx, 'noSessionToLogout', '로그아웃할 편집 세션이 없습니다.');
  else if (ended === 'ended') void info(ctx, 'loggedOut', '로그아웃했습니다.');
  else void warn(ctx, 'sessionNotEnded', SESSION_NOT_ENDED_TEXT);
}

export async function stopEditingLocal(ctx: UiContext): Promise<void> {
  const root = localRoot();
  const leftovers = root === undefined ? [] : activeRecords(ctx, root);
  if (leftovers.length === 0) {
    void info(ctx, 'notEditing', '편집 중이 아닙니다.');
    return;
  }
  for (const { name, record } of leftovers) {
    // Also without an answer: the stop ends the server session, and with it the session of a window that is attached.
    if (await inUseElsewhere(ctx, name, true)) {
      const { stop } = BUTTONS.stopLiveConfirm;
      const choice = await ctx.prompts.message(
        'stopLiveConfirm',
        'warn',
        `${PREFIX}다른 창에서 편집 중인 세션을 끝냅니다. 그 창의 저장하지 않은 편집은 임시본 없이 사라집니다.`,
        { modal: true },
        stop,
      );
      if (choice !== stop) continue;
    }
    await cleanupContainer(ctx, name);
    // As the stop in the container window does (`tokenAtEnd`), also when the container could not be removed.
    if ((await endStoredSession(ctx.tokens, record.projectId, record.cloneId, clientFor(record.server))) === 'left') {
      void warn(ctx, 'sessionNotEnded', SESSION_NOT_ENDED_TEXT);
    }
  }
}
