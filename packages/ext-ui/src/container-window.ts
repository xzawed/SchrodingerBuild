import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zeroize } from '@sbuild/crypto';
import { ApiError, NetworkError, ServerClient, SessionMonitor, type HeartbeatStatus, type RekeyLease } from '@sbuild/edit-client';
import {
  WS,
  WS_EXTENSION_ID,
  encodeAddKeysArgs,
  encodeStartArgs,
  isBuiltinDevImage,
  type ChangesResult,
  type CompareResult,
  type HistoryFailure,
  type LogResult,
  type CommitResult,
  type MarkResolvedResult,
  type StageResult,
  type UnstageResult,
  type PingResult,
  type ReadObjectsResult,
  type RefsResult,
  type RekeyResult,
  type RepoApplyResult,
  type StartResult,
  parseFlushResult,
} from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import {
  containerCheckVerdict,
  containerNameFromAuthority,
  HOST_FORWARD_CLEANUP_SCRIPT,
  SETUP_ALIVE_SCRIPT,
  hostForwardCheck,
  hostForwardCleanupCount,
  hostForwardResult,
  ignoredMaxBytesSetting,
  localPortHostVerdict,
  listExtensionsScript,
  reloadCanceled,
  sessionDataDirs,
  watchStatus,
  type DevImage,
  type WatchState,
} from './container.js';
import { LANGUAGE_CLI_TIMEOUT_MS, LANGUAGE_VSIX_COPY_TIMEOUT_MS, WORKSPACE_CLI_TIMEOUT_MS, WORKSPACE_COPY_TIMEOUT_MS, runServerCliSteps, serverCliSteps, workspaceCliArgs, workspaceCopyScript } from './bundle-cli.js';
import { containerLang, containerLogs, containerRunning, execArgs, execScript, imageArchitecture } from './docker.js';
import { foreignAtStartText, scanClone } from './clone-check.js';
import {
  RUST_DEBUG_NOTICE_TEXT,
  adapterState,
  bundleNotice,
  bundleToInstall,
  declinedNotice,
  installOutcome,
  languageBundle,
  parseToolCheck,
  rustAdapterScript,
  rustDebugNotice,
  toolCheckScript,
  toolsNoticeText,
  type BundleItem,
} from './extension-bundles.js';
import { CSHARP_DOWNLOADING_TEXT, csharpDownloadFailedText, languageVsix } from './language-vsix.js';
import { LANGUAGES } from './languages.js';
import { pinnedFile } from './pinned-download.js';
import { END_REPO_APPLY_WAIT_MS, UntitledSeen, untitledAction } from './end-rules.js';
import { endSession, untitledTabs } from './end-session.js';
import { newEndSignalName } from './end-signal.js';
import type { UiContext } from './extension.js';
import { GitLoop, resolvedNotice, type ResolvedCounts, type WriteNotice } from './git-loop.js';
import { HistoryLoop, notReadyLine } from './history-loop.js';
import { MAX_INSTALL_ATTEMPTS, storedInstallAttempts } from './install-attempts.js';
import { watchGitDirs } from './git-watcher.js';
import {
  addPaths,
  commitIdentity,
  commitIndex,
  fileKinds,
  hasHead,
  openGitContext,
  readBlobs,
  readGitState,
  readIndexChanges,
  readOperation,
  signingOn,
  stagePaths,
  stillUnmerged,
  unstagePaths,
} from './host-git.js';
import { diffCommits, diffTwo, existing, historySupport, mergeBases, readCommits, readRefs, revList } from './host-history.js';
import {
  KeyRequestGate,
  addKeysDestroyed,
  isDestroyedAnswer,
  isRequestableVersion,
  isUnavailableAnswer,
  retryDelayMs,
  startDestroyedVersions,
  unrequestableVersions,
  versionsToFetch,
} from './keys.js';
import { forwardingEndReason, leftoverNotice, safeErrorName, writeOutNotice, type EndSessionReason } from './notices.js';
import { PING_FAILURES_BEFORE_LOST, PING_MS, PING_TIMEOUT_MS, PingRun } from './ping.js';
import { RepoApplier, noSessionResult } from './repo-apply.js';
import { BUTTONS, type MessageId } from './prompt-ids.js';
import type { Severity } from './prompts.js';
import {
  importDoneText,
  parseImportResult,
  parseRekeyResult,
  rekeyConfirmText,
  rekeyDoneText,
  rekeyIncompleteText,
  keepRenewing,
  rekeyRenewMs,
  rekeyVerdict,
} from './rekey-rules.js';
import { commitsBehindUpstream } from './repo.js';
import { SESSION_SCAN_TIMEOUT_MS, SessionScan, sessionScanNotice } from './session-scan.js';
import { watchRepo } from './repo-watcher.js';
import { clearWrites } from './state-batch.js';
import { activeKey, installAttemptsKey, noticeShownKey, parseActiveRecord, toolsNoticeKey, type ActiveRecord } from './state-keys.js';
import { statusCommand, statusText, type UiState } from './status.js';
import { WriteOut, stopAction, type WriteOutChoice, type WriteOutView } from './write-out.js';

/** Version of the bundled sbuild-workspace VSIX, set by esbuild.mjs. */
declare const __SBUILD_WS_VERSION__: string;

const STATUS_REFRESH_MS = 15_000;
const COMMAND_WAIT_MS = 30_000;
/** Shorter wait when getExtension does not see the workspace extension at all (it may not see remote ones). */
const COMMAND_PROBE_MS = 10_000;
const CONTAINER_CHECK_MS = 10_000;
/**
 * Cursor asks "Do you trust the publisher?" before installing from a publisher not yet trusted, and the install
 * waits for the answer (M3-B spike S1, S6). The workspace extension is installed before pings start, so the
 * setup refreshes the alive file itself while it installs, in VS Code as well (SETUP_ALIVE_SCRIPT, M3-B design 5.5).
 */
const VSIX_INSTALL_TIMEOUT_MS = 300_000;
/** Per bundle item. installExtension by ID never settles when the editor server cannot reach the gallery; it also waits on the trust dialog. */
const LANGUAGE_INSTALL_TIMEOUT_MS = 600_000;
const LIST_TIMEOUT_MS = 15_000;
const HEARTBEAT_TRIES = 3;
const HEARTBEAT_RETRY_MS = 5_000;
/**
 * Empty folder for `core.hooksPath` in host git calls, under the extension's global storage (M4 design 6.2). Also
 * the working directory of git calls that must not run in the clone: the rekey confirmation's (`commitsBehindUpstream`)
 * and the local window's look at an untrusted folder (`detectOnOpen`).
 */
export const GIT_EMPTY_HOOKS = 'git-empty-hooks';
/** Downloaded VSIX files, under the global storage folder. An offline PC gets them here by hand (offline-mirror.md). */
const PINNED_DIR = 'pinned';
const VSIX_IN_CONTAINER = '/tmp/sbuild-workspace.vsix';
const VSCODE_CLI_DIR = /^\/root\/\.vscode-server\/bin\/[A-Za-z0-9._-]+$/;
/** Fixed script: the first running VS Code server's install folder, from the process command lines. */
const FIND_VSCODE_SERVER =
  "for f in /proc/[0-9]*/cmdline; do tr '\\000' '\\n' < \"$f\" 2>/dev/null; done | grep -o '^/root/\\.vscode-server/bin/[^/]*' | head -n 1";

type Key = { version: number; key: Buffer };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A fresh copy for `executeCommand`, so no pooled Buffer memory travels with the key. */
const wire = (key: Buffer): Uint8Array => new Uint8Array(key);

function wipe(...buffers: Array<Uint8Array | undefined>): void {
  for (const b of buffers) if (b !== undefined) zeroize(b as Buffer);
}

const elapsedMs = (since: number): number => Math.round(performance.now() - since);
const errorName = safeErrorName;
const countText = (v: unknown): string => (typeof v === 'number' ? String(v) : 'n/a');

function extensionKindText(kind: vscode.ExtensionKind | undefined): string {
  if (kind === vscode.ExtensionKind.UI) return 'UI';
  if (kind === vscode.ExtensionKind.Workspace) return 'Workspace';
  return kind === undefined ? 'n/a' : String(kind);
}

function reasonFor401(err: ApiError): EndSessionReason {
  return err.code === 'EDIT_SESSION_EXPIRED' ? 'expired' : 'revoked';
}

const isApiError = (err: unknown, status: number, code?: string): err is ApiError =>
  err instanceof ApiError && err.status === status && (code === undefined || err.code === code);

/** ApiError codes are checked by the client; other errors give only their name. */
const failureText = (err: unknown): string => (err instanceof ApiError ? `${err.status} ${err.code}` : errorName(err));

class TimeoutError extends Error {
  constructor() {
    super('timed out');
    this.name = 'TimeoutError';
  }
}

/** Setup failures whose fixed message may be logged. */
class InstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallError';
  }
}

async function timeout<T>(p: Thenable<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(p),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForCommand(command: string, ms: number): Promise<boolean> {
  const until = performance.now() + ms;
  for (;;) {
    if ((await vscode.commands.getCommands(true)).includes(command)) return true;
    if (performance.now() >= until) return false;
    await sleep(1000);
  }
}

/** One container window: it owns the token, the status loop, the pings and the repo watcher. */
export class ContainerWindow {
  private readonly client: ServerClient;
  private readonly gate = new KeyRequestGate({ now: () => performance.now() });
  private token: string | undefined;
  private monitor: SessionMonitor | undefined;
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private containerTimer: ReturnType<typeof setInterval> | undefined;
  /** W8: the clone scanned for new foreign entries while the session is open. */
  private sessionScan: SessionScan | undefined;
  private checkingContainer = false;
  private startInFlight = false;
  private watcher: { dispose(): void } | undefined;
  /** Host git state for the container (M4); set once the workspace sync started. */
  private gitLoop: GitLoop | undefined;
  /** M7: applies the engine's writes to the clone; set before `WS.start`, never once the session is ending. */
  private repoApplier: RepoApplier | undefined;
  private gitWatch: { dispose(): void } | undefined;
  /** M9: the history commands; lives and ends with `gitLoop`. */
  private historyLoop: HistoryLoop | undefined;
  private untitledWatch: vscode.Disposable | undefined;
  private portHostWatch: vscode.Disposable | undefined;
  private untitledWarned = false;
  private untitledClosedNotified = false;
  /** Untitled URIs whose close is in flight, so a burst of tab events closes each once. */
  private readonly untitledClosing = new Set<string>();
  private readonly untitledSeen = new UntitledSeen();
  private ending: Promise<void> | undefined;
  /** A stop that first writes what is left (session-end design 5.2). The session is open, and `ending` not set yet. */
  private writeOut: WriteOut | undefined;
  private writing: { left?: number } | undefined;
  /** How many such phases began: each cut off a rekey or an import that was running. */
  private writeOuts = 0;
  /** Notices of what such a phase cut off; shown only if the editing goes on. */
  private heldNotices: Array<[MessageId, Severity, string]> = [];
  /** Aborted as the session begins to end: a running download stops at once. */
  private readonly endSignal = new AbortController();
  /** Periodic host forwarding cleanups in a row that could not run (`hostForwardCheck`). */
  private hostForwardFailures = 0;
  /** Time of the watch's last status line read. Only in this window: a reloaded one reads the log from its start again. */
  private watchReadTo: string | undefined;
  private activeVersion = 0;
  private rotation: Promise<void> | undefined;
  private pinging = false;
  private readonly pings = new PingRun();
  private deliveringKeys = false;
  private connected = true;
  private failingForSec = 0;
  private rekeyRequired = false;
  private workspaceReady = false;
  private rekeying = false;
  /** Notice records (`noticeShownKey`, `toolsNoticeKey`) to write with the import's record, still to come (M8). */
  private noticesForImportWrite: string[] = [];
  private importRecordWritten = false;
  /** Sent with `WS.start`; the end flow raises it in the outbox. Never logged or stored. */
  private endSignalName: string | undefined;
  /** Versions the server answered with 410 KEY_DESTROYED, at the start and on pings. */
  private readonly destroyed = new Set<number>();

  private constructor(
    private readonly ctx: UiContext,
    readonly name: string,
    private record: ActiveRecord,
  ) {
    this.client = new ServerClient(record.server);
  }

  /** Undefined when this attached container was not opened by sbuild-ui. */
  static create(ctx: UiContext): ContainerWindow | undefined {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const name = folder === undefined ? undefined : containerNameFromAuthority(folder.uri.authority);
    if (name === undefined) return undefined;
    const record = parseActiveRecord(ctx.ext.globalState.get(activeKey(name)));
    if (record === undefined) return undefined;
    try {
      return new ContainerWindow(ctx, name, record);
    } catch {
      // A stored server address that no longer validates.
      return undefined;
    }
  }

  async start(): Promise<void> {
    this.ctx.log('container window activated');
    try {
      await this.run();
    } catch (err) {
      if (this.ending !== undefined) return;
      this.ctx.log(`container window setup failed: ${errorName(err)}`);
      void this.ctx.prompts.message(
        'containerSetupFailed',
        'error',
        'SchrodingerBuild: 편집을 시작하지 못했습니다. 로컬 창으로 돌아갑니다.',
        undefined,
      );
      await this.end('workspace_lost');
    }
  }

  /** `sbuild.stopEditing`, and `sbuild.logout` in this window. */
  async requestStop(): Promise<void> {
    switch (stopAction({ ending: this.ending !== undefined, writing: this.writeOut !== undefined, ready: this.workspaceReady })) {
      case 'none':
        return;
      case 'ask':
        return this.writeOut?.askAgain();
      case 'end':
        return this.end('stopped');
      case 'write-out':
        return this.writeOutAndEnd();
    }
  }

  private async writeOutAndEnd(): Promise<void> {
    const { ctx } = this;
    const choices = Object.entries(BUTTONS.endWriting) as Array<[WriteOutChoice, string]>;
    const chosen = (label: string | undefined) => choices.find(([, text]) => text === label)?.[0];
    const labels = choices.map(([, text]) => text);
    this.writeOuts++;
    const writeOut = new WriteOut({
      save: async () => void (await vscode.commands.executeCommand('workbench.action.files.saveFiles')),
      flush: async () => parseFlushResult(await vscode.commands.executeCommand<unknown>(WS.flush)),
      show: (view) => this.showWriting(view),
      notice: async (view) => {
        const [id, level] = view.kind === 'stuck' ? (['endWritingStuck', 'warn'] as const) : (['endWriting', 'info'] as const);
        return chosen(await ctx.prompts.message(id, level, writeOutNotice(view), undefined, ...labels));
      },
      pick: async (view) => chosen((await ctx.prompts.pick('endWritingChoice', labels.map((label) => ({ label })), { placeHolder: writeOutNotice(view) }))?.label),
      log: (line) => ctx.log(line),
      stopAgain: () => void this.requestStop(),
    });
    this.writeOut = writeOut;
    const end = await writeOut.run();
    this.writeOut = undefined;
    this.writing = undefined;
    const held = this.heldNotices.splice(0);
    if (this.ending !== undefined) return this.ending;
    if (end !== 'keep') return this.end('stopped');
    this.refreshStatus();
    for (const notice of held) this.tell(...notice);
  }

  private showWriting(view: WriteOutView): void {
    this.writing = view.kind === 'quiet' ? undefined : { left: view.left };
    this.refreshStatus();
  }

  /** The session ends, or a stop writes what is left first: no rekey or import begins or goes on. */
  private leaving(): boolean {
    return this.ending !== undefined || this.writeOut !== undefined;
  }

  /** Shows a notice of a rekey or an import; during a stop only if the user goes on editing after all. */
  private tell(id: MessageId, severity: Severity, text: string): void {
    if (this.writeOut === undefined) void this.ctx.prompts.message(id, severity, text, undefined);
    else this.heldNotices.push([id, severity, text]);
  }

  /** `sbuild.rekey`: rewrites the repository with the active key under the server's lease, then clears the flag. */
  async rekey(): Promise<void> {
    if (this.rekeying || this.leaving()) return;
    if (!this.workspaceReady) {
      void this.ctx.prompts.message('rekeyNotReady', 'info', 'SchrodingerBuild: 작업 공간 동기화가 시작된 뒤 다시 실행하세요.', undefined);
      return;
    }
    this.rekeying = true;
    try {
      await this.rekeyOnce();
    } finally {
      this.rekeying = false;
    }
  }

  /** `UI_GIT.readObjects` from the container: `no-session` until the git loop runs and once the session ends. */
  readGitObjects(raw: unknown): Promise<ReadObjectsResult> {
    if (this.gitLoop === undefined || this.ending !== undefined) return Promise.resolve({ ok: false, reason: 'no-session' });
    return this.gitLoop.readObjects(raw);
  }

  /** `UI_GIT.markResolved` from the container: `no-session` until the git loop runs and once the session ends. */
  markGitResolved(raw: unknown): Promise<MarkResolvedResult> {
    if (this.gitLoop === undefined || this.ending !== undefined) return Promise.resolve({ ok: false, reason: 'no-session' });
    return this.gitLoop.markResolved(raw);
  }

  /** M11 `UI_GIT.stage` from the container: `no-session` until the git loop runs and once the session ends. */
  stageGit(raw: unknown): Promise<StageResult> {
    if (this.gitLoop === undefined || this.ending !== undefined) return Promise.resolve({ ok: false, reason: 'no-session' });
    return this.gitLoop.stage(raw);
  }

  /** M11 `UI_GIT.unstage` from the container: `no-session` until the git loop runs and once the session ends. */
  unstageGit(raw: unknown): Promise<UnstageResult> {
    if (this.gitLoop === undefined || this.ending !== undefined) return Promise.resolve({ ok: false, reason: 'no-session' });
    return this.gitLoop.unstage(raw);
  }

  /** M11 `UI_GIT.commit` from the container: `no-session` until the git loop runs and once the session ends. */
  commitGit(raw: unknown): Promise<CommitResult> {
    if (this.gitLoop === undefined || this.ending !== undefined) return Promise.resolve({ ok: false, reason: 'no-session' });
    return this.gitLoop.commit(raw);
  }

  /** The history commands' loop, or the answer without one: `not-ready` until the git loop runs, `no-session` once the session ends. */
  private historyOr(name: string): HistoryLoop | HistoryFailure {
    if (this.ending !== undefined) return { ok: false, reason: 'no-session' };
    if (this.historyLoop !== undefined) return this.historyLoop;
    this.ctx.log(notReadyLine(name));
    return { ok: false, reason: 'not-ready' };
  }

  /** M9 history commands from the container. */
  historyRefs(raw: unknown): Promise<RefsResult> {
    const loop = this.historyOr('refs');
    return loop instanceof HistoryLoop ? loop.refs(raw) : Promise.resolve(loop);
  }

  historyLog(raw: unknown): Promise<LogResult> {
    const loop = this.historyOr('log');
    return loop instanceof HistoryLoop ? loop.log(raw) : Promise.resolve(loop);
  }

  historyChanges(raw: unknown): Promise<ChangesResult> {
    const loop = this.historyOr('changes');
    return loop instanceof HistoryLoop ? loop.changes(raw) : Promise.resolve(loop);
  }

  historyCompare(raw: unknown): Promise<CompareResult> {
    const loop = this.historyOr('compare');
    return loop instanceof HistoryLoop ? loop.compare(raw) : Promise.resolve(loop);
  }

  /**
   * `UI_REPO.apply` from the container. Unlike the git commands it does not look at `ending`: the last sync of step 4
   * (`WS.stop`) writes through it, and the end flow closes it after that step (M7 design 5.6). `no-session` before.
   */
  applyRepo(raw: unknown): Promise<RepoApplyResult> {
    if (this.repoApplier === undefined) return Promise.resolve(noSessionResult(raw));
    return this.repoApplier.apply(raw);
  }

  /** Ends the session's writing to the clone: no new call, and up to END_REPO_APPLY_WAIT_MS for the calls taken. */
  private async closeRepoApply(): Promise<void> {
    await this.repoApplier?.close(END_REPO_APPLY_WAIT_MS);
  }

  end(reason: EndSessionReason): Promise<void> {
    this.writeOut?.supersede();
    this.ending ??= endSession(
      this.ctx,
      {
        name: this.name,
        record: this.record,
        client: this.client,
        token: this.token,
        stopLoops: () => this.stopLoops(),
        closeRepoApply: () => this.closeRepoApply(),
        endSignal: this.endSignalName,
      },
      reason,
    ).catch(() => {
      this.ctx.log('ending the session failed part way');
    });
    this.endSignal.abort();
    return this.ending;
  }

  private portHostExposed(): boolean {
    return localPortHostVerdict(vscode.workspace.getConfiguration('remote').get('localPortHost')) === 'exposed';
  }

  private stopLoops(): void {
    // First, so nothing below that throws leaves the container commands answering or the git directories watched.
    const { gitLoop, gitWatch, historyLoop } = this;
    this.gitLoop = undefined;
    this.gitWatch = undefined;
    this.historyLoop = undefined;
    try {
      historyLoop?.dispose();
      gitLoop?.dispose();
    } finally {
      gitWatch?.dispose();
    }
    this.sessionScan?.stop();
    this.sessionScan = undefined;
    this.monitor?.stop();
    for (const t of this.timers.splice(0)) clearInterval(t);
    this.pingTimer = undefined;
    this.containerTimer = undefined;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.untitledWatch?.dispose();
    this.untitledWatch = undefined;
    this.portHostWatch?.dispose();
    this.portHostWatch = undefined;
  }

  /**
   * Hot exit copies untitled editors in plaintext to the host's Backups folder within a second and keeps
   * them across a crash. `files.hotExit` is application scope, so the container's Machine settings cannot
   * turn it off. Untitled editors that open empty are closed; ones that already hold content (e.g. a
   * paste into a new window) or that the user emptied later are never closed. Content is warned about
   * once per window.
   */
  private watchUntitled(): void {
    if (this.ending !== undefined) return;
    const check = () => {
      if (this.ending !== undefined) return;
      const open = untitledTabs().map((t) => ({ ...t, key: t.uri.toString() }));
      this.untitledSeen.prune(open.map((t) => t.key));
      for (const { tab, key, isText } of open) {
        if (this.untitledClosing.has(key)) continue;
        let action: 'close' | 'warn' | 'none' = 'warn';
        if (isText) {
          const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
          // Not loaded yet: onDidOpenTextDocument checks it again.
          if (doc === undefined) continue;
          const empty = doc.lineCount === 1 && doc.lineAt(0).range.isEmpty;
          action = untitledAction({ empty, firstSeen: this.untitledSeen.firstSeen(key) });
        }
        if (action === 'close') this.closeUntitled(tab, key);
        else if (action === 'warn') this.warnUntitled();
      }
    };
    const tabs = vscode.window.tabGroups.onDidChangeTabs(check);
    const docs = vscode.workspace.onDidOpenTextDocument((doc) => {
      if (doc.uri.scheme === 'untitled') check();
    });
    this.untitledWatch = vscode.Disposable.from(tabs, docs);
    check();
  }

  private closeUntitled(tab: vscode.Tab, key: string): void {
    this.untitledClosing.add(key);
    Promise.resolve(vscode.window.tabGroups.close(tab, true))
      .then(
        (closed) => {
          if (this.ending !== undefined) return;
          if (!closed) {
            this.ctx.log('closing an untitled editor failed');
            return;
          }
          this.ctx.log('untitled editor closed');
          if (this.untitledClosedNotified) return;
          this.untitledClosedNotified = true;
          void this.ctx.prompts.message(
            'untitledClosed',
            'warn',
            'SchrodingerBuild: 제목 없는 편집기는 이 PC에 암호화되지 않은 백업을 남겨서 닫았습니다. 작업 폴더 안에 파일로 만드세요.',
            undefined,
          );
        },
        () => this.ctx.log('closing an untitled editor failed'),
      )
      .finally(() => this.untitledClosing.delete(key));
  }

  private warnUntitled(): void {
    if (this.untitledWarned) return;
    this.untitledWarned = true;
    this.ctx.log('untitled editor open; warned about the plaintext backup');
    void this.ctx.prompts.message(
      'untitledBackup',
      'warn',
      'SchrodingerBuild: 제목 없는 편집기의 내용은 저장하기 전까지 이 PC에 암호화되지 않은 백업으로 남습니다. 작업 폴더 안에 파일로 저장하세요.',
      undefined,
    );
  }

  /**
   * Removes what the container extension forwarded or copied from the host (M3-B 5.9, final review). Logs only counts.
   * 'left' when something is still there afterwards or VS Code's agent host had opened a channel, 'failed' when the
   * cleanup or the watch did not answer (`hostForwardResult`).
   */
  private async cleanHostForwarding(when: string): Promise<'clean' | 'left' | 'failed'> {
    const [r, watch] = await Promise.all([
      execScript(this.name, HOST_FORWARD_CLEANUP_SCRIPT).catch(() => undefined),
      this.readWatch(),
    ]);
    const counts = r !== undefined && r.code === 0 ? hostForwardCleanupCount(r.stdout) : undefined;
    if (counts === undefined) this.ctx.log(`host forwarding cleanup (${when}) failed`);
    else this.ctx.log(`host forwarding cleanup (${when}): removed ${counts.removed}, left ${counts.left}`);
    if (counts?.channel === true) this.ctx.log(`agent host channel (${when}): the cleanup found one`);
    if (watch !== undefined && (when === 'attach' || watch !== 'notSeen')) this.ctx.log(`agent host channel (${when}): the watch says ${watch}`);
    return hostForwardResult(counts, watch);
  }

  /** What the watch wrote since the last read (agent host block design 4); undefined in Cursor, which has no agent host. */
  private async readWatch(): Promise<WatchState | undefined> {
    if (this.record.kind === 'cursor') return undefined;
    const read = await containerLogs(this.name, this.watchReadTo).catch(() => undefined);
    if (read === undefined) return 'failed';
    const { state, last } = watchStatus(read, this.watchReadTo);
    if (last !== undefined) this.watchReadTo = last;
    return state;
  }

  private async run(): Promise<void> {
    const { ctx, name, record } = this;

    if (record.foreignAdopted !== undefined) {
      // The local window said so just before it was replaced (local-window.ts). Again when this window loads anew.
      // Before the checks below: they can end the session, and nothing says it later.
      const text = `SchrodingerBuild: ${foreignAtStartText(record.foreignAdopted, 'adopted')}`;
      void ctx.prompts.message('cloneForeignEntriesAtStart', 'warn', text, undefined);
    }

    if (record.leftUnconfirmed === true) {
      const notice = leftoverNotice({ unconfirmed: true, how: 'gone' });
      if (notice !== undefined) void ctx.prompts.message('sessionEndedAlone', notice.level, `SchrodingerBuild: ${notice.text}`, undefined);
    }

    // 1. Start state at the trust boundary
    if ((await containerRunning(name)) !== true) return this.end('container_gone');
    // M3-B design 5.9: the attach may have copied the host git config (the e-mail address) and forwarded host agents
    // before this window ran. First and awaited, on every attach: the setup below can wait minutes on trust dialogs or
    // reload the window. Again shortly after, since an extension can set its forwarding up late (final review).
    // `docker exec` from the host, so it needs nothing in the container.
    // Fail closed: a cleanup that could not run, or that left a socket behind, ends the session before anything runs. So
    // does a watch that has seen an agent host channel, or that says nothing about one (an old image).
    const forwarding = await this.cleanHostForwarding('attach');
    if (forwarding !== 'clean') return this.end(forwardingEndReason(forwarding));
    // M3-B design 5.10: a setting changed while the window was closed, or during the session, ends it.
    if (this.portHostExposed()) return this.end('port_exposed');
    this.portHostWatch = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('remote.localPortHost') && this.portHostExposed() && this.ending === undefined) {
        ctx.log('remote.localPortHost changed to a non-loopback value; ending the session');
        void this.end('port_exposed');
      }
    });
    // From here on, also while the setup below waits on the editor.
    this.startContainerCheck();
    this.startSessionScan();
    this.watchUntitled();
    this.token = await ctx.tokens.get(record.projectId, record.cloneId, this.client.baseUrl);
    if (this.token === undefined) return this.end('stopped');

    // 2. Status check
    const first = await this.firstHeartbeat();
    if (first === undefined || this.ending !== undefined) return;
    this.activeVersion = first.status.activeVersion;
    this.rekeyRequired = first.status.rekeyRequired;
    this.showStatus(first.status.expiresInSec);

    // 3. Workspace extension
    if (!(await this.ensureWorkspaceExtension()) || this.ending !== undefined) return;
    void this.ensureLanguageExtension().catch(() => ctx.log('checking the language extension failed'));

    // 4. Keys. The repo applier first: the load inside WS.start writes to the clone through it (M7). Made only while the
    // session is not ending, in the same turn as the check, so the end flow's close always finds it.
    if (this.ending !== undefined) return;
    this.repoApplier = new RepoApplier(
      { clonePath: record.clonePath, projectId: record.projectId, outboxPath: sessionDataDirs(record).outbox },
      { log: (line) => ctx.log(line) },
    );
    if (!(await this.sendInitialKeys()) || this.ending !== undefined) return;

    // 5. Loops
    this.startLoops(first.status, first.obtainedAt);

    // 6. Import, once; run() does not wait for it, so the loops judge the session meanwhile.
    if (record.importPending === true) void this.runImport().catch(() => ctx.log('the import failed part way'));
  }

  private async firstHeartbeat(): Promise<{ status: HeartbeatStatus; obtainedAt: number } | undefined> {
    for (let attempt = 1; ; attempt++) {
      const obtainedAt = performance.now();
      try {
        return { status: await this.client.heartbeat(this.token!), obtainedAt };
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          await this.end(reasonFor401(err));
          return undefined;
        }
        if (attempt >= HEARTBEAT_TRIES) {
          await this.end('unreachable');
          return undefined;
        }
        await sleep(HEARTBEAT_RETRY_MS);
      }
    }
  }

  // ---- workspace extension -------------------------------------------------------------------

  private async workspaceExtensionReady(): Promise<boolean> {
    const { ctx } = this;
    const probeStart = performance.now();
    const ext = vscode.extensions.getExtension(WS_EXTENSION_ID);
    ctx.log(
      ext === undefined
        ? 'workspace extension via getExtension: not found'
        : `workspace extension via getExtension: found (extensionKind=${extensionKindText(ext.extensionKind)})`,
    );
    if (!(await waitForCommand(WS.version, ext !== undefined ? COMMAND_WAIT_MS : COMMAND_PROBE_MS))) {
      ctx.log(`WS.version not available after ${elapsedMs(probeStart)} ms`);
      return false;
    }
    ctx.log(`WS.version available after ${elapsedMs(probeStart)} ms`);
    let version: unknown;
    try {
      version = await timeout(vscode.commands.executeCommand<unknown>(WS.version), PING_TIMEOUT_MS);
    } catch (err) {
      ctx.log(`WS.version failed: ${errorName(err)}`);
      return false;
    }
    const matches = version === __SBUILD_WS_VERSION__;
    const shown = typeof version === 'string' && /^[0-9A-Za-z.+-]{1,64}$/.test(version) ? version : 'n/a';
    ctx.log(
      matches
        ? `workspace extension version matches (${__SBUILD_WS_VERSION__})`
        : `workspace extension version differs (bundled ${__SBUILD_WS_VERSION__}, running ${shown})`,
    );
    return matches;
  }

  private async ensureWorkspaceExtension(): Promise<boolean> {
    const { ctx, name } = this;
    if (await this.workspaceExtensionReady()) {
      await this.clearInstallAttempts();
      return true;
    }
    const attempts = storedInstallAttempts(ctx.ext.globalState.get(installAttemptsKey(name)));
    if (attempts >= MAX_INSTALL_ATTEMPTS) {
      void ctx.prompts.message(
        'workspaceInstallFailed',
        'error',
        'SchrodingerBuild: 컨테이너에 작업 공간 확장을 설치하지 못했습니다. 로컬 창으로 돌아갑니다.',
        undefined,
      );
      await this.end('workspace_lost');
      return false;
    }
    await this.ctx.state.write([[installAttemptsKey(name), attempts + 1]]);
    ctx.log(`installing the workspace extension (attempt ${attempts + 1})`);

    const vsix = join(ctx.resourcesDir, 'sbuild-workspace.vsix');
    try {
      if (this.record.kind === 'cursor') {
        void ctx.prompts.message(
          'workspaceExtensionNotice',
          'info',
          'SchrodingerBuild: 작업 공간 확장을 컨테이너에 설치합니다. 편집기가 게시자를 신뢰할지 물으면 답해 주세요.',
          undefined,
        );
        await this.withSetupAlive(() => this.installWithCommand(vsix));
        if (await this.workspaceExtensionReady()) {
          await this.clearInstallAttempts();
          return true;
        }
      } else {
        await this.withSetupAlive(() => this.installWithServerCli(vsix));
      }
    } catch (err) {
      // The reload below counts as the attempt; after the last one the window goes back.
      // Editor errors may carry the VSIX path; only our own fixed messages are logged.
      const why = err instanceof InstallError || err instanceof TimeoutError ? err.message : errorName(err);
      ctx.log(`installing the workspace extension failed: ${why}`);
    }
    if (this.ending !== undefined) return false;
    // Taken for a failed setup, the cancellation of this very command ended the session and removed the container the
    // reloading window was attaching to; that window then waited on it for good (Cursor 3.31.15, follow-up e2e).
    await vscode.commands.executeCommand('workbench.action.reloadWindow').then(undefined, (err: unknown) => {
      if (!reloadCanceled(err)) throw err;
      try {
        ctx.log('window reload: this extension host is closing');
      } catch {
        // The output channel can already be closed ("Channel has been closed" from other extensions in that log).
      }
    });
    return false;
  }

  /** No write when nothing is stored: a normal start then writes nothing here (state-batch.ts). */
  private async clearInstallAttempts(): Promise<void> {
    const key = installAttemptsKey(this.name);
    await this.ctx.state.write(clearWrites(key, this.ctx.ext.globalState.get(key)));
  }

  private async installWithCommand(vsix: string): Promise<void> {
    await timeout(
      vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(vsix)),
      VSIX_INSTALL_TIMEOUT_MS,
    );
  }

  /**
   * The extensions volume is shared by every clone, so the workspace extension can be there while this
   * image's language extension is not (another image's clone set the volume up). Checked on every start,
   * after the workspace extension is ready; the setup does not wait for it.
   */
  private async ensureLanguageExtension(): Promise<void> {
    const devImage = await containerLang(this.name).catch(() => undefined);
    if (devImage === undefined) {
      this.ctx.log('the container has no language label; skipping the language extension');
      return;
    }
    const arch = await imageArchitecture(this.name).catch(() => undefined);
    const { items, skipped } = languageBundle(devImage, this.record.kind, arch);
    if (skipped.length > 0) {
      this.ctx.log(`language bundle: ${skipped.length} extension(s) not for this architecture`);
      // The language's own notice (M5 language design 7): one language's text must not show for another's skip.
      const notice = LANGUAGES[devImage].skipNotice;
      if (notice !== undefined) void this.ctx.prompts.message(notice.id, 'warn', notice.text, undefined);
    }
    const listing = await execScript(this.name, listExtensionsScript(this.record.kind), undefined, LIST_TIMEOUT_MS);
    const missing = bundleToInstall(listing, items);
    if (this.ending !== undefined) return;
    // M8 design 5.4: decided before the returns below, so a volume with nothing left to install still gets it.
    await this.rustDebugNotices(devImage, listing);
    if (this.ending !== undefined) return;
    // M13 design 5.8: every language, every image (default, changed, target).
    await this.toolNotices(devImage);
    if (this.ending !== undefined) return;
    if (missing === 'listingFailed') {
      this.ctx.log(`listing the container's extensions failed (${listing.code}); installing nothing`);
      this.languageExtensionFailed();
      return;
    }
    if (missing.length === 0) return;
    this.ctx.log(`language bundle: installing ${missing.length} extension(s)`);
    void this.ctx.prompts.message('languageBundleNotice', 'info', bundleNotice(missing, this.record.kind), undefined);
    if (this.record.kind === 'cursor') this.installBundleInBackground(missing);
    else await this.installBundleWithServerCli(missing);
  }

  /**
   * M8 design 5.4 and 5.10, Rust only. The adapter check gets the listing's short limit: the installs wait on it.
   * The record is written only when a notice shows (once per profile), and never once the end flow has begun: a
   * write after it drops the session record can store the record again (state-batch.ts).
   */
  private async rustDebugNotices(devImage: DevImage, listing: { code: number; stdout: string }): Promise<void> {
    if (devImage !== 'rust') return;
    const check = await execScript(this.name, rustAdapterScript(), undefined, LIST_TIMEOUT_MS).catch(() => undefined);
    const adapter = check === undefined ? 'unknown' : adapterState(check);
    this.ctx.log(`rust debug adapter check: ${adapter}`);
    const { globalState } = this.ctx.ext;
    const shown = {
      rustCodelldbLeftover: globalState.get(noticeShownKey('rustCodelldbLeftover')) === true,
      rustDebugAdapterMissing: globalState.get(noticeShownKey('rustDebugAdapterMissing')) === true,
    };
    const id = rustDebugNotice({ lang: devImage, listing, adapter, shown });
    if (id === undefined || this.ending !== undefined) return;
    this.ctx.log(`rust debug notice: ${id}`);
    void this.ctx.prompts.message(id, id === 'rustDebugAdapterMissing' ? 'warn' : 'info', RUST_DEBUG_NOTICE_TEXT[id], undefined);
    await this.recordNotice(noticeShownKey(id));
  }

  /**
   * M13 design 5.8: the language's tools on the login shell's PATH, as the editor server finds them. One warning per
   * profile, language and set of missing tools; editing goes on. A failed check shows nothing. The log gets the count.
   */
  private async toolNotices(devImage: DevImage): Promise<void> {
    if (!isBuiltinDevImage(devImage)) return;
    const check = await execArgs(this.name, ['/bin/sh', '-lc', toolCheckScript(devImage)], LIST_TIMEOUT_MS).catch(() => undefined);
    const missing = check === undefined ? undefined : parseToolCheck(check, devImage);
    this.ctx.log(`language tools check: ${missing === undefined ? 'unknown' : `${missing.length} missing`}`);
    if (missing === undefined || missing.length === 0 || this.ending !== undefined) return;
    const key = toolsNoticeKey(devImage, missing);
    if (this.ctx.ext.globalState.get(key) === true) return;
    void this.ctx.prompts.message('languageToolsMissing', 'warn', toolsNoticeText(devImage, missing), undefined);
    await this.recordNotice(key);
  }

  /**
   * The notice's record, never as the middle one of three writes within an echo, where the third would store the state
   * from before it (state-batch.ts, Grok review of #228). With the import's record write when that is still to come;
   * otherwise once this window's last write is past its echo. Not once the end flow has begun. A record that is never
   * written (the session ended first) only shows the notice again next time.
   */
  private async recordNotice(key: string): Promise<void> {
    if (this.record.importPending === true && !this.importRecordWritten) {
      this.noticesForImportWrite.push(key);
      return;
    }
    await this.ctx.state.writeLater([[key, true]], () => this.ending !== undefined);
  }

  /**
   * Not awaited by the setup: by ID the command needs the gallery, and Cursor waits for the trust dialog.
   * One item at a time, so one dialog at a time. A settle after the session ended does nothing.
   */
  private installBundleInBackground(items: BundleItem[]): void {
    void (async () => {
      for (const item of items) {
        if (this.ending !== undefined) return;
        const target = item.from === 'vsix' ? vscode.Uri.file(join(this.ctx.resourcesDir, item.resource)) : item.id;
        const startedAt = performance.now();
        try {
          await timeout(vscode.commands.executeCommand('workbench.extensions.installExtension', target), LANGUAGE_INSTALL_TIMEOUT_MS);
          if (this.ending === undefined) this.ctx.log(`language extension installed in ${elapsedMs(startedAt)} ms`);
        } catch (err) {
          if (this.ending !== undefined) return;
          this.ctx.log(`installing a language extension failed after ${elapsedMs(startedAt)} ms: ${errorName(err)}`);
          const outcome = installOutcome(err);
          if (outcome === 'declined') this.languageExtensionDeclined(item.id);
          else this.languageExtensionFailed();
          if (outcome === 'timeout') return;
        }
      }
    })();
  }

  /** While `install` runs, refreshes the alive file every ping interval: pings need the workspace extension. */
  private async withSetupAlive<T>(install: () => Promise<T>): Promise<T> {
    // Never once the session is ending: if removing the container fails, the watch must still end it in time.
    const touch = () => {
      if (this.ending === undefined) void execScript(this.name, SETUP_ALIVE_SCRIPT).catch(() => undefined);
    };
    touch();
    const timer = setInterval(touch, PING_MS);
    this.timers.push(timer);
    try {
      return await install();
    } finally {
      clearInterval(timer);
      const at = this.timers.indexOf(timer);
      if (at >= 0) this.timers.splice(at, 1);
    }
  }

  private async installWithServerCli(vsix: string): Promise<void> {
    const { name } = this;
    const put = await execScript(name, workspaceCopyScript(VSIX_IN_CONTAINER), await readFile(vsix), WORKSPACE_COPY_TIMEOUT_MS);
    if (put.code !== 0) throw new InstallError('copying the workspace extension into the container failed');
    const found = (await execScript(name, FIND_VSCODE_SERVER)).stdout.trim();
    if (!VSCODE_CLI_DIR.test(found)) throw new InstallError('VS Code server not found in the container');
    const installed = await execArgs(name, workspaceCliArgs(found, VSIX_IN_CONTAINER), WORKSPACE_CLI_TIMEOUT_MS);
    if (installed.code !== 0) throw new InstallError('installing the workspace extension failed');
  }

  /**
   * VS Code: the editor server CLI, item by item (`bundle-cli.ts`). A VSIX item (the C# fork) is downloaded or taken
   * from this PC's copy (`language-vsix.ts`) and copied into the container first: the bytes that were checked, never
   * the file read again. It asks no trust question; the notice was shown.
   */
  private async installBundleWithServerCli(items: BundleItem[]): Promise<void> {
    const { name } = this;
    const found = (await execScript(name, FIND_VSCODE_SERVER)).stdout.trim();
    if (this.ending !== undefined) return;
    if (!VSCODE_CLI_DIR.test(found)) {
      this.ctx.log('VS Code server not found for the language extension');
      this.languageExtensionFailed();
      return;
    }
    const { installed, failed, told } = await runServerCliSteps(
      serverCliSteps(items, found),
      {
        copy: async (step) => {
          const bytes = await this.languageVsix(step.resource);
          if (typeof bytes !== 'object') return bytes;
          if (this.ending !== undefined) return false;
          return (await execScript(name, step.copyScript, bytes, LANGUAGE_VSIX_COPY_TIMEOUT_MS)).code === 0;
        },
        // docker exec's timeout only stops the client; `timeout` in the argv also stops the CLI inside the container.
        install: async (step) => (await execArgs(name, step.argv, LANGUAGE_CLI_TIMEOUT_MS)).code === 0,
        remove: async (step) => {
          await execArgs(name, ['rm', '-f', step.copyTo], LIST_TIMEOUT_MS);
        },
      },
      () => this.ending !== undefined,
    );
    if (this.ending !== undefined) return;
    this.ctx.log(`language bundle: ${installed} installed, ${failed + told} failed`);
    if (failed > 0) this.languageExtensionFailed();
  }

  private languageVsix(resource: string): Promise<Buffer | 'told' | false> {
    const { ctx } = this;
    return languageVsix(resource, {
      readResource: (name) => readFile(join(ctx.resourcesDir, name)).catch(() => undefined),
      download: (name, pin) =>
        pinnedFile({
          name,
          pin,
          dir: join(ctx.ext.globalStorageUri.fsPath, PINNED_DIR),
          signal: this.endSignal.signal,
          // The extension host's own, which follows the editor's proxy settings (C# download design, spike S1).
          fetch: globalThis.fetch,
          onDownload: () => void ctx.prompts.message('csharpDownloading', 'info', CSHARP_DOWNLOADING_TEXT, undefined),
        }),
      failed: (why) => void ctx.prompts.message('csharpDownloadFailed', 'warn', csharpDownloadFailedText(why), undefined),
      log: (line) => ctx.log(line),
    });
  }

  private languageExtensionDeclined(id: string): void {
    void this.ctx.prompts.message(
      'languageExtensionDeclined',
      'warn',
      declinedNotice(id),
      undefined,
    );
  }

  private languageExtensionFailed(): void {
    void this.ctx.prompts.message(
      'languageExtensionFailed',
      'warn',
      'SchrodingerBuild: 언어 확장을 설치하지 못했습니다. 편집은 계속할 수 있습니다.',
      undefined,
    );
  }

  // ---- keys ----------------------------------------------------------------------------------

  /**
   * Keys for `versions`: versions the server can never answer are reported unavailable without a
   * request; the rest go through the gate one by one. The server's own 400·404·410 mark that version unavailable, 429
   * defers the rest to a later ping, 401 propagates, and any other failure skips only that version
   * (it stays pending in the workspace and is asked for again on a later ping).
   */
  private async fetchVersions(versions: number[]): Promise<{ keys: Key[]; unavailable: number[] }> {
    const keys: Key[] = [];
    const unavailable = unrequestableVersions(versions);
    const requestable = versions.filter(isRequestableVersion);
    try {
      for (const version of this.gate.filter([...new Set(requestable)].sort((a, b) => a - b))) {
        try {
          const k = await this.client.keyVersion(this.token!, version);
          if (k.version === version) keys.push({ version, key: k.key });
          else zeroize(k.key);
        } catch (err) {
          if (isUnavailableAnswer(err)) {
            this.gate.markUnavailable(version);
            unavailable.push(version);
            if (isDestroyedAnswer(err)) this.destroyed.add(version);
            continue;
          }
          if (err instanceof ApiError && err.status === 429) {
            this.gate.markRateLimited(err.retryAfterSec);
            break;
          }
          if (err instanceof ApiError && err.status === 401) throw err;
        }
      }
    } catch (err) {
      for (const k of keys) zeroize(k.key);
      throw err;
    }
    return { keys, unavailable };
  }

  private async sendKeys(keys: Key[], unavailable: number[], activeVersion?: number): Promise<void> {
    const sent = keys.map((k) => ({ version: k.version, key: wire(k.key) }));
    const destroyed = addKeysDestroyed(unavailable, this.destroyed);
    try {
      await vscode.commands.executeCommand(WS.addKeys, ...encodeAddKeysArgs({ keys: sent, unavailable, activeVersion, destroyed }));
    } finally {
      wipe(...sent.map((k) => k.key), ...keys.map((k) => k.key));
    }
  }

  /** 401 ends by its code; any other server failure, after retries, counts as the server being unreachable. */
  private async endForKeyError(err: unknown): Promise<void> {
    if (err instanceof ApiError && err.status === 401) await this.end(reasonFor401(err));
    else if (err instanceof NetworkError || err instanceof ApiError) await this.end('unreachable');
    else throw err;
  }

  /** `currentKeys` with a few spaced retries for network errors, 5xx and 429. */
  private async currentKeysWithRetry(): Promise<{ dek: Key; nameKey: Buffer }> {
    for (let failures = 1; ; failures++) {
      try {
        return await this.client.currentKeys(this.token!);
      } catch (err) {
        const delay = retryDelayMs(err, failures);
        if (delay === undefined || this.ending !== undefined) throw err;
        await sleep(delay);
      }
    }
  }

  /**
   * In the record before the first `WS.start` of this container: from then on its workspace may hold what the clone does
   * not, and whoever finds the record without an end says so. After the echo of this window's last write (`writeLater`),
   * or that echo would take it out again. Never throws: it is called with keys at hand.
   */
  private async noteSyncStart(): Promise<void> {
    if (this.record.syncStarted === true || this.ending !== undefined) return;
    const record: ActiveRecord = { ...this.record, syncStarted: true };
    try {
      await this.ctx.state.writeLater([[activeKey(this.name), record]], () => this.ending !== undefined);
    } catch (err) {
      this.ctx.log(`writing the session record failed: ${errorName(err)}`);
    }
    // Not for a start that is never sent: the end would call the last changes unconfirmed.
    if (this.ending === undefined) this.record = record;
  }

  private async sendInitialKeys(): Promise<boolean> {
    const { projectId } = this.record;
    const scanned = await vscode.commands.executeCommand<unknown>(WS.scanVersions, { projectId });
    const repoVersions = Array.isArray(scanned) ? scanned.filter((v): v is number => Number.isInteger(v)) : [];

    let current: { dek: Key; nameKey: Buffer };
    try {
      current = await this.currentKeysWithRetry();
    } catch (err) {
      await this.endForKeyError(err);
      return false;
    }
    const activeVersion = current.dek.version;
    let extra: { keys: Key[]; unavailable: number[] };
    try {
      extra = await this.fetchVersions([
        ...versionsToFetch(repoVersions, activeVersion),
        ...unrequestableVersions(repoVersions),
      ]);
    } catch (err) {
      wipe(current.dek.key, current.nameKey);
      await this.endForKeyError(err);
      return false;
    }
    await this.noteSyncStart();
    if (this.ending !== undefined) {
      wipe(current.dek.key, current.nameKey, ...extra.keys.map((k) => k.key));
      return false;
    }

    const ignoredMaxBytes = ignoredMaxBytesSetting(vscode.workspace.getConfiguration('sbuild').get<unknown>('ignoredMaxBytes'));
    const nameKey = wire(current.nameKey);
    const keys = [current.dek, ...extra.keys].map((k) => ({ version: k.version, key: wire(k.key) }));
    // Pings run during the initial load so the container watchdog sees liveness; see judgePing.
    this.startPingTimer();
    this.startInFlight = true;
    this.endSignalName = newEndSignalName();
    const startedAt = performance.now();
    try {
      const result = await vscode.commands.executeCommand<Partial<StartResult> | undefined>(
        WS.start,
        ...encodeStartArgs({
          projectId,
          nameKey,
          activeVersion,
          keys,
          ignoredMaxBytes,
          destroyedVersions: startDestroyedVersions(this.destroyed),
          endSignal: this.endSignalName,
        }),
      );
      const pending = Array.isArray(result?.pendingVersions) ? String(result.pendingVersions.length) : 'n/a';
      const drafts = result?.drafts;
      const ignored = result?.ignored;
      this.ctx.log(
        `WS.start done in ${elapsedMs(startedAt)} ms: files=${countText(result?.files)} pendingVersions=${pending} issues=${countText(result?.issues)}` +
          ` drafts=${countText(drafts?.restored)}/${countText(drafts?.copies)}/${countText(drafts?.kept)}/${countText(drafts?.discarded)}` +
          ` ignored=${countText(ignored?.restored)}/${countText(ignored?.kept)}/${countText(ignored?.discarded)}`,
      );
      this.ctx.onWorkspaceStarted?.();
    } catch (err) {
      this.ctx.log(`WS.start failed after ${elapsedMs(startedAt)} ms: ${errorName(err)}`);
      throw err;
    } finally {
      this.startInFlight = false;
      wipe(nameKey, current.nameKey, current.dek.key, ...keys.map((k) => k.key), ...extra.keys.map((k) => k.key));
    }
    this.activeVersion = activeVersion;
    if (extra.unavailable.length > 0) {
      // Not through sendKeys: no key goes with it. Destroyed versions are told apart from missing ones here too.
      const destroyed = addKeysDestroyed(extra.unavailable, this.destroyed);
      await vscode.commands.executeCommand(WS.addKeys, ...encodeAddKeysArgs({ keys: [], unavailable: extra.unavailable, destroyed }));
    }
    this.workspaceReady = true;
    this.ctx.log('workspace sync started');
    return true;
  }

  /** One rotation at a time; a call during one gets that one, so the rekey flow can wait for it. */
  private rotate(): Promise<void> {
    if (this.ending !== undefined) return Promise.resolve();
    this.rotation ??= this.rotateOnce().finally(() => {
      this.rotation = undefined;
    });
    return this.rotation;
  }

  private async rotateOnce(): Promise<void> {
    try {
      const current = await this.client.currentKeys(this.token!);
      zeroize(current.nameKey);
      if (current.dek.version <= this.activeVersion) {
        zeroize(current.dek.key);
        return;
      }
      const version = current.dek.version;
      await this.sendKeys([current.dek], [], version);
      this.activeVersion = version;
      this.ctx.log(`active key version is now ${version}`);
    } catch (err) {
      // The next status check tries again; 401 ends the session.
      if (err instanceof ApiError && err.status === 401) await this.end(reasonFor401(err));
    }
  }

  // ---- rekey and import ----------------------------------------------------------------------

  private async rekeyOnce(): Promise<void> {
    const { ctx } = this;
    const behind = await commitsBehindUpstream(this.record.clonePath, { cwd: join(ctx.ext.globalStorageUri.fsPath, GIT_EMPTY_HOOKS) });
    const { proceed } = BUTTONS.rekeyConfirm;
    const choice = await ctx.prompts.message('rekeyConfirm', 'warn', rekeyConfirmText(this.rekeyRequired, behind), { modal: true }, proceed);
    if (choice !== proceed || this.leaving()) return;

    const { writeOuts } = this;
    let lease: RekeyLease;
    try {
      lease = await this.client.acquireRekeyLease(this.token!);
    } catch (err) {
      ctx.log(`rekey lease failed: ${failureText(err)}`);
      if (this.ending !== undefined) return;
      if (isApiError(err, 409, 'REKEY_IN_PROGRESS')) {
        this.tell('rekeyInProgress', 'warn', 'SchrodingerBuild: 다른 멤버가 재암호화 중입니다. 끝난 뒤 git pull 하세요.');
      } else if (isApiError(err, 401)) {
        await this.end(reasonFor401(err));
      } else {
        this.rekeyFailed();
      }
      return;
    }
    ctx.log(`rekey lease acquired (version ${lease.activeVersion})`);
    let completed = false;
    try {
      completed = await this.rekeyUnderLease(lease, writeOuts);
    } finally {
      // Also while ending: only a stop revokes the server session, and a live lease blocks the others until it expires.
      if (!completed) await this.client.releaseRekeyLease(this.token!).catch(() => {});
    }
  }

  /**
   * True only when the server accepted `rekey-complete`, which also released the lease. `writeOuts`: the count as the rekey
   * began; another one now means that a stop cut it off.
   */
  private async rekeyUnderLease(lease: RekeyLease, writeOuts: number): Promise<boolean> {
    const { ctx } = this;
    // From here on, not only during WS.rekey: a rotation takes from the lease's time, too.
    const renewal = keepRenewing(rekeyRenewMs(lease.expiresInSec), async () => {
      if (this.ending !== undefined) return;
      await this.client.acquireRekeyLease(this.token!).catch((err: unknown) => ctx.log(`rekey lease renewal failed: ${failureText(err)}`));
    });
    let version: number;
    let result: RekeyResult | undefined;
    try {
      // A rotation already in flight may have read the server's keys before this lease; then once more.
      for (let i = 0; i < 2 && this.activeVersion < lease.activeVersion && !this.leaving(); i++) await this.rotate();
      version = this.activeVersion;
      if (!this.leaving() && version === lease.activeVersion) result = await this.runRekey();
    } finally {
      await renewal.stop();
    }
    if (this.ending !== undefined) return false;
    if (version !== lease.activeVersion) {
      ctx.log(`rekey: window key version ${version} is not the lease version ${lease.activeVersion}`);
      // Above it: the key changed again after the lease was taken.
      if (version > lease.activeVersion) this.rekeyStale();
      else if (this.writeOuts !== writeOuts) this.rekeyCut();
      else this.rekeyFailed();
      return false;
    }

    if (result === undefined) {
      if (this.writeOuts !== writeOuts) this.rekeyCut();
      else this.rekeyFailed();
      return false;
    }
    ctx.log(
      `rekey rewritten=${result.rewritten} current=${result.current} unavailable=${result.unavailable} newer=${result.newer}` +
        ` changed=${result.changed} failed=${result.failed} skipped=${result.skipped} version=${result.version}`,
    );
    if (rekeyVerdict(result, { leaseVersion: lease.activeVersion, destroyed: this.destroyed }) === 'incomplete') {
      this.tell('rekeyIncomplete', 'warn', rekeyIncompleteText(result, lease.activeVersion));
      return false;
    }

    try {
      await this.client.completeRekey(this.token!, result.version);
    } catch (err) {
      ctx.log(`rekey complete: ${err instanceof ApiError ? err.code : errorName(err)}`);
      if (this.ending !== undefined) return false;
      if (isApiError(err, 409, 'REKEY_STALE')) {
        this.rekeyStale();
      } else if (err instanceof NetworkError) {
        // The server may have completed it; the status bar tells.
        this.tell(
          'rekeyFailed',
          'warn',
          "SchrodingerBuild: 재암호화 완료 응답을 받지 못했습니다. 상태 표시줄이 계속 '재암호화 필요'면 다시 실행하세요.",
        );
      } else if (isApiError(err, 409, 'REKEY_LEASE_REQUIRED')) {
        this.tell(
          'rekeyLeaseLost',
          'warn',
          'SchrodingerBuild: 재암호화 점유가 만료되어 완료를 알리지 못했습니다. 다시 실행하세요.',
        );
      } else if (isApiError(err, 401)) {
        await this.end(reasonFor401(err));
      } else {
        this.rekeyFailed();
      }
      return false;
    }
    ctx.log('rekey complete: ok');
    if (this.ending !== undefined) return true;
    this.rekeyRequired = false;
    this.refreshStatus();
    this.tell('rekeyDone', 'info', rekeyDoneText(result));
    return true;
  }

  /** `WS.rekey` under a progress notification. Undefined on failure. */
  private async runRekey(): Promise<RekeyResult | undefined> {
    try {
      const answer = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'SchrodingerBuild: 재암호화 중' },
        () => Promise.resolve(vscode.commands.executeCommand<unknown>(WS.rekey)),
      );
      const result = parseRekeyResult(answer);
      if (result === undefined) this.ctx.log('WS.rekey answer is malformed');
      return result;
    } catch (err) {
      if (this.ending === undefined) this.ctx.log(`WS.rekey failed: ${errorName(err)}`);
      return undefined;
    }
  }

  private rekeyFailed(): void {
    this.tell('rekeyFailed', 'error', 'SchrodingerBuild: 재암호화하지 못했습니다. 출력 창을 확인하세요.');
  }

  /** A stop cut it off, and the user went on editing. */
  private rekeyCut(): void {
    this.tell('rekeyCut', 'warn', 'SchrodingerBuild: 재암호화가 편집 종료 때문에 중간에 멈췄습니다. 이미 쓴 파일은 온전합니다. 다시 실행하세요.');
  }

  private rekeyStale(): void {
    this.tell('rekeyStale', 'warn', 'SchrodingerBuild: 재암호화 중 키가 다시 바뀌었습니다. 다시 실행하세요.');
  }

  /** `WS.importCode` once: the record loses `importPending` first, so a reload never imports again. */
  private async runImport(): Promise<void> {
    const { ctx, name, writeOuts } = this;
    const record: ActiveRecord = { ...this.record };
    delete record.importPending;
    this.record = record;
    // A Rust debug notice decided before this write goes with it: one write instead of two within an echo.
    this.importRecordWritten = true;
    const entries: Array<readonly [string, unknown]> = [[activeKey(name), record]];
    for (const key of this.noticesForImportWrite) entries.push([key, true]);
    this.noticesForImportWrite = [];
    await this.ctx.state.write(entries);
    if (this.ending !== undefined) return;
    if (this.writeOut !== undefined) return this.importCut();

    let answer: unknown;
    try {
      answer = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'SchrodingerBuild: 기존 코드 가져오는 중' },
        () => Promise.resolve(vscode.commands.executeCommand<unknown>(WS.importCode)),
      );
    } catch (err) {
      if (this.ending === undefined) ctx.log(`WS.importCode failed: ${errorName(err)}`);
    }
    if (this.ending !== undefined) return;
    const result = parseImportResult(answer) ?? { ok: false, reason: 'failed' };
    if (result.ok) {
      ctx.log(`import files=${result.files} bytes=${result.bytes} ignored=${result.ignored} skipped=${result.skipped} issues=${result.issues}`);
      this.tell('importDone', 'info', importDoneText(result));
      return;
    }
    ctx.log(`import failed: ${result.reason}`);
    if (result.reason === 'failed' && this.writeOuts !== writeOuts) {
      this.importCut();
    } else if (result.reason === 'not-empty') {
      this.tell(
        'importNotEmpty',
        'error',
        'SchrodingerBuild: 저장소나 작업 공간이 비어 있지 않아 아무것도 가져오지 않았습니다. 비어 있는 새 저장소에서 다시 하세요.',
      );
    } else if (result.reason === 'too-large') {
      this.tell(
        'importTooLarge',
        'error',
        'SchrodingerBuild: 가져올 코드가 상한(1 GiB, 파일 10만 개)을 넘어 아무것도 가져오지 않았습니다. .gitignore로 빌드 결과물 등을 빼고 다시 하세요.',
      );
    } else {
      this.tell(
        'importFailed',
        'error',
        'SchrodingerBuild: 기존 코드를 가져오지 못했습니다. 일부만 들어갔을 수 있으니 클론의 새 파일과 출력 창을 확인하세요.',
      );
    }
  }

  /** A stop cut the import off, or came before it. The record asks for it no more, and the repository is not empty any more. */
  private importCut(): void {
    this.tell(
      'importCut',
      'warn',
      'SchrodingerBuild: 기존 코드 가져오기가 편집 종료 때문에 중간에 멈췄습니다. 이어서 할 수 없습니다. 비어 있는 새 저장소에서 다시 가져오세요.',
    );
  }

  // ---- loops ---------------------------------------------------------------------------------

  private startLoops(first: HeartbeatStatus, obtainedAt: number): void {
    const { ctx, record } = this;

    // After sendInitialKeys: the workspace sync runs, so the container can take the git state.
    this.startGitLoop();
    const onRepoChange = (repoRels: string[]) => {
      void Promise.resolve(vscode.commands.executeCommand(WS.repoChanged, { repoRels })).catch(() => {});
      this.gitLoop?.trigger();
    };
    this.watcher = watchRepo(record.clonePath, onRepoChange, (line) => ctx.log(line));

    this.startPingTimer();
    void this.ping();

    const monitor = new SessionMonitor({ heartbeat: () => this.client.heartbeat(this.token!) });
    this.monitor = monitor;
    monitor.onStatus((s) => {
      this.rekeyRequired = s.rekeyRequired;
      if (s.activeVersion > this.activeVersion) void this.rotate();
      this.refreshStatus();
    });
    monitor.onConnection((c) => {
      this.connected = c.ok;
      this.failingForSec = Math.floor(c.failingForMs / 1000);
      this.refreshStatus();
    });
    monitor.onEnd((reason) => void this.end(reason));
    monitor.start(first, obtainedAt);

    this.timers.push(setInterval(() => this.refreshStatus(), STATUS_REFRESH_MS));
    this.refreshStatus();
    ctx.log('status checks, pings and the repo watcher are running');
  }

  /**
   * M4: host git status for the container (`WS.gitState`), and the git directories watched for reads (design 6.2).
   * Decisions live in `GitLoop`; this only wires it to host git, the command and the notification.
   */
  private startGitLoop(): void {
    if (this.gitLoop !== undefined || this.ending !== undefined) return;
    const { ctx, record } = this;
    const hooksDir = join(ctx.ext.globalStorageUri.fsPath, GIT_EMPTY_HOOKS);
    // Set right below; readObjects asks it only once the loop has sent a state.
    let history: HistoryLoop | undefined;
    const loop: GitLoop = new GitLoop({
      open: async () => {
        const opened = await openGitContext(record.clonePath, hooksDir);
        // Not once the loop was replaced or the session is ending: stopLoops would not see the watcher.
        if (!('unavailable' in opened) && this.gitLoop === loop && this.ending === undefined) {
          this.gitWatch?.dispose();
          this.gitWatch = watchGitDirs(opened.gitDir, opened.commonDir, () => loop.trigger(), (line) => ctx.log(line));
        }
        return opened;
      },
      readState: (git, seq) => readGitState(git, seq),
      readBlobs: (git, ids) => readBlobs(git, ids),
      stillUnmerged: (git, paths) => stillUnmerged(git, paths),
      addPaths: (git, paths) => addPaths(git, paths),
      fileKinds: (git, paths) => fileKinds(git, paths),
      stagePaths: (git, paths) => stagePaths(git, paths),
      unstagePaths: (git, paths, head) => unstagePaths(git, paths, head),
      hasHead: (git) => hasHead(git),
      readOperation: (git) => readOperation(git),
      readIndexChanges: (git, head) => readIndexChanges(git, head),
      commitIdentity: (git) => commitIdentity(git),
      signingOn: (git) => signingOn(git),
      commitIndex: (git, message, noEdit) => commitIndex(git, message, noEdit),
      send: async (state) => {
        await timeout(vscode.commands.executeCommand(WS.gitState, state), PING_TIMEOUT_MS);
      },
      notifyResolved: (counts) => this.gitResolvedNotice(counts),
      notifyWrite: (notice) => this.gitWriteNotice(notice),
      log: (line) => ctx.log(line),
      extraAllowed: (id) => history?.hasIssuedBlob(id) === true,
    });
    history = new HistoryLoop(loop, {
      support: (git) => historySupport(git),
      readRefs: (git) => readRefs(git),
      revList: (git, page) => revList(git, page),
      readCommits: (git, ids) => readCommits(git, ids),
      existing: (git, ids) => existing(git, ids),
      diffCommits: (git, pairs, path) => diffCommits(git, pairs, path),
      diffTwo: (git, a, b) => diffTwo(git, a, b),
      mergeBases: (git, a, b) => mergeBases(git, a, b),
      log: (line) => ctx.log(line),
    });
    this.gitLoop = loop;
    this.historyLoop = history;
    loop.start();
  }

  /** One notification per `markResolved` call, also when every path was refused (M4 design L5). Counts only. */
  private gitResolvedNotice(counts: ResolvedCounts): void {
    // Also while ending: an add that already ran is still reported.
    const { id, severity, text } = resolvedNotice(counts);
    void this.ctx.prompts.message(id, severity, text, undefined);
  }

  /** M11 write notifications (design 5.3): counts, codes and a short commit id only. Also while ending, like resolve marking. */
  private gitWriteNotice({ id, severity, text }: WriteNotice): void {
    void this.ctx.prompts.message(id, severity, text, undefined);
  }

  /** Lives in `timers`, so stopLoops clears it; startLoops only adds timers and leaves it running. */
  private startContainerCheck(): void {
    if (this.containerTimer !== undefined || this.ending !== undefined) return;
    this.containerTimer = setInterval(() => void this.checkContainer(), CONTAINER_CHECK_MS);
    this.timers.push(this.containerTimer);
  }

  /**
   * W8 (roadmap 8.1): the end check's scanner and baseline on an interval, so an entry that is not ciphertext is
   * reported before the user commits on the host. /repo is read-only in the container since M7; kept as a second layer
   * (M7 design 5.9). Counts only; stopLoops stops it.
   */
  private startSessionScan(): void {
    if (this.sessionScan !== undefined || this.ending !== undefined) return;
    const { ctx, record } = this;
    this.sessionScan = new SessionScan({
      scan: () => scanClone(record.clonePath, { deadlineMs: SESSION_SCAN_TIMEOUT_MS }),
      baseline: record.cloneBaseline ?? 'unknown',
      notify: (count) => {
        const { id, severity, text } = sessionScanNotice(count);
        void ctx.prompts.message(id, severity, text, undefined);
      },
      log: (line) => ctx.log(line),
    });
    this.sessionScan.start();
  }

  private async checkContainer(): Promise<void> {
    if (this.checkingContainer || this.ending !== undefined) return;
    this.checkingContainer = true;
    try {
      const running = await containerRunning(this.name).catch(() => undefined);
      if (this.ending !== undefined) return;
      if (containerCheckVerdict(running) === 'gone') {
        this.ctx.log('the dev container is no longer running');
        await this.end('container_gone');
        return;
      }
      if (running !== true) return;
      // The whole session: an extension may set forwarding up again (a reload, a reconnect). Something left ends the
      // session, and so do failures in a row (container code could keep the cleanup failing); one is retried.
      const result = await this.cleanHostForwarding('check');
      const verdict = hostForwardCheck(this.hostForwardFailures, result);
      this.hostForwardFailures = verdict.failures;
      if (verdict.end && result !== 'clean' && this.ending === undefined) await this.end(forwardingEndReason(result));
    } finally {
      this.checkingContainer = false;
    }
  }

  private startPingTimer(): void {
    if (this.pingTimer !== undefined) return;
    this.pingTimer = setInterval(() => void this.ping(), PING_MS);
    this.timers.push(this.pingTimer);
  }

  private async ping(): Promise<void> {
    if (this.pinging || this.ending !== undefined) return;
    this.pinging = true;
    try {
      // A ping sent while WS.start runs may answer from before the session existed.
      const sentDuringStart = this.startInFlight;
      const ping = this.pings.sent();
      const answer = (async () => vscode.commands.executeCommand<PingResult>(WS.ping))();
      let result: PingResult | undefined;
      try {
        result = await timeout(answer, PING_TIMEOUT_MS);
      } catch (err) {
        // The next pings do not wait for a late answer, but it still counts when it comes (PingRun).
        if (err instanceof TimeoutError) {
          answer
            .then(async (late) => {
              if (late === undefined || this.ending !== undefined) return;
              this.ctx.log('WS.ping answered after its time');
              await this.pingAnswered(ping, late, sentDuringStart);
            })
            .catch(() => {
              // Counted as unanswered already.
            });
        }
      }
      await this.pingAnswered(ping, result, sentDuringStart);
    } finally {
      this.pinging = false;
    }
  }

  private async pingAnswered(ping: number, result: PingResult | undefined, sentDuringStart: boolean): Promise<void> {
    if (this.ending !== undefined) return;
    const step = this.pings.step(ping, result, sentDuringStart || this.startInFlight);
    if (step.lost) {
      await this.end('workspace_lost');
      return;
    }
    if (step.verdict === 'lost') {
      this.ctx.log(`WS.ping failed (${step.failures}/${PING_FAILURES_BEFORE_LOST})`);
      return;
    }
    if (step.pendingVersions.length === 0 || this.deliveringKeys) return;
    // Delivery waits on the server and on the workspace engine (WS.addKeys waits for it to go idle).
    // Pings keep the alive file and the workspace deadline moving, so they must not wait for it.
    this.deliveringKeys = true;
    void this.deliverPendingKeys(step.pendingVersions).finally(() => {
      this.deliveringKeys = false;
    });
  }

  private async deliverPendingKeys(pending: number[]): Promise<void> {
    try {
      const { keys, unavailable } = await this.fetchVersions(pending);
      if (this.ending !== undefined) {
        for (const k of keys) zeroize(k.key);
        return;
      }
      if (keys.length > 0 || unavailable.length > 0) await this.sendKeys(keys, unavailable);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) await this.end(reasonFor401(err));
    }
  }

  private showStatus(remainingSec: number): void {
    const { status } = this.ctx;
    const state: UiState = {
      kind: 'editing',
      remainingSec,
      connected: this.connected,
      failingForSec: this.failingForSec,
      rekeyRequired: this.rekeyRequired,
      ...(this.writing === undefined ? {} : { writing: this.writing }),
    };
    status.text = statusText(state);
    status.command = statusCommand(state);
    status.tooltip = status.command === 'sbuild.rekey' ? 'SchrodingerBuild: 저장소 재암호화' : 'SchrodingerBuild: 편집 종료';
    status.show();
  }

  private refreshStatus(): void {
    if (this.ending !== undefined) return;
    this.showStatus(this.monitor?.remainingSec() ?? 0);
  }
}
