import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zeroize } from '@sbuild/crypto';
import { ApiError, NetworkError, ServerClient, SessionMonitor, type HeartbeatStatus } from '@sbuild/edit-client';
import {
  WS,
  WS_EXTENSION_ID,
  encodeAddKeysArgs,
  encodeStartArgs,
  type PingResult,
  type StartResult,
} from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import {
  containerCheckVerdict,
  containerNameFromAuthority,
  extensionInListing,
  ignoredMaxBytesSetting,
  languageExtensionId,
  listExtensionsScript,
  type DevImage,
} from './container.js';
import { containerLang, containerRunning, execArgs, execScript } from './docker.js';
import { UntitledSeen, untitledAction } from './end-rules.js';
import { endSession, untitledTabs } from './end-session.js';
import type { UiContext } from './extension.js';
import {
  KeyRequestGate,
  isRequestableVersion,
  isUnavailableAnswer,
  retryDelayMs,
  unrequestableVersions,
  versionsToFetch,
} from './keys.js';
import { safeErrorName, type EndSessionReason } from './notices.js';
import { judgePing } from './ping.js';
import { watchRepo } from './repo-watcher.js';
import { activeKey, installAttemptsKey, parseActiveRecord, type ActiveRecord } from './state-keys.js';
import { statusText } from './status.js';

/** Version of the bundled sbuild-workspace VSIX, set by esbuild.mjs. */
declare const __SBUILD_WS_VERSION__: string;

const PING_MS = 30_000;
const PING_TIMEOUT_MS = 20_000;
const STATUS_REFRESH_MS = 15_000;
const COMMAND_WAIT_MS = 30_000;
/** Shorter wait when getExtension does not see the workspace extension at all (it may not see remote ones). */
const COMMAND_PROBE_MS = 10_000;
const MAX_INSTALL_ATTEMPTS = 2;
const CONTAINER_CHECK_MS = 10_000;
const VSIX_INSTALL_TIMEOUT_MS = 60_000;
/** installExtension by ID never settles when the editor server cannot reach the gallery. */
const LANGUAGE_INSTALL_TIMEOUT_MS = 120_000;
/** The server CLI by ID needs the gallery too; it runs beside the session and must not linger. */
const LANGUAGE_CLI_TIMEOUT_MS = 90_000;
const LIST_TIMEOUT_MS = 15_000;
const HEARTBEAT_TRIES = 3;
const HEARTBEAT_RETRY_MS = 5_000;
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
  private checkingContainer = false;
  private startInFlight = false;
  private watcher: { dispose(): void } | undefined;
  private untitledWatch: vscode.Disposable | undefined;
  private untitledWarned = false;
  private untitledClosedNotified = false;
  /** Untitled URIs whose close is in flight, so a burst of tab events closes each once. */
  private readonly untitledClosing = new Set<string>();
  private readonly untitledSeen = new UntitledSeen();
  private ending: Promise<void> | undefined;
  private activeVersion = 0;
  private rotating = false;
  private pinging = false;
  private connected = true;
  private failingForSec = 0;
  private rekeyRequired = false;

  private constructor(
    private readonly ctx: UiContext,
    readonly name: string,
    private readonly record: ActiveRecord,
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

  async requestStop(): Promise<void> {
    if (this.ending !== undefined) return;
    await this.end('stopped');
  }

  end(reason: EndSessionReason): Promise<void> {
    this.ending ??= endSession(
      this.ctx,
      { name: this.name, record: this.record, client: this.client, token: this.token, stopLoops: () => this.stopLoops() },
      reason,
    ).catch(() => {
      this.ctx.log('ending the session failed part way');
    });
    return this.ending;
  }

  private stopLoops(): void {
    this.monitor?.stop();
    for (const t of this.timers.splice(0)) clearInterval(t);
    this.pingTimer = undefined;
    this.containerTimer = undefined;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.untitledWatch?.dispose();
    this.untitledWatch = undefined;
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

  private async run(): Promise<void> {
    const { ctx, name, record } = this;

    // 1. Start state at the trust boundary
    if ((await containerRunning(name)) !== true) return this.end('container_gone');
    // From here on, also while the setup below waits on the editor.
    this.startContainerCheck();
    this.watchUntitled();
    this.token = await ctx.tokens.get(record.projectId, record.cloneId);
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

    // 4. Keys
    if (!(await this.sendInitialKeys()) || this.ending !== undefined) return;

    // 5. Loops
    this.startLoops(first.status, first.obtainedAt);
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
      await ctx.ext.globalState.update(installAttemptsKey(name), undefined);
      return true;
    }
    const attempts = Number(ctx.ext.globalState.get(installAttemptsKey(name)) ?? 0);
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
    await ctx.ext.globalState.update(installAttemptsKey(name), attempts + 1);
    ctx.log(`installing the workspace extension (attempt ${attempts + 1})`);

    const vsix = join(ctx.resourcesDir, 'sbuild-workspace.vsix');
    try {
      if (this.record.kind === 'cursor') {
        await this.installWithCommand(vsix);
        if (await this.workspaceExtensionReady()) {
          await ctx.ext.globalState.update(installAttemptsKey(name), undefined);
          return true;
        }
      } else {
        await this.installWithServerCli(vsix);
      }
    } catch (err) {
      // The reload below counts as the attempt; after the last one the window goes back.
      // Editor errors may carry the VSIX path; only our own fixed messages are logged.
      const why = err instanceof InstallError || err instanceof TimeoutError ? err.message : errorName(err);
      ctx.log(`installing the workspace extension failed: ${why}`);
    }
    if (this.ending !== undefined) return false;
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
    return false;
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
    const listing = await execScript(this.name, listExtensionsScript(this.record.kind), undefined, LIST_TIMEOUT_MS);
    if (listing.code === 0 && extensionInListing(listing.stdout, languageExtensionId(devImage))) return;
    if (this.ending !== undefined) return;
    this.ctx.log('the language extension is not in the container; installing it');
    if (this.record.kind === 'cursor') this.installLanguageInBackground(devImage);
    else await this.installLanguageWithServerCli(devImage);
  }

  /**
   * Not awaited by the setup: by ID the command needs the gallery and may never settle. A settle after
   * the session ended (or after a reload dropped this window) does nothing.
   */
  private installLanguageInBackground(devImage: DevImage): void {
    const startedAt = performance.now();
    timeout(
      vscode.commands.executeCommand('workbench.extensions.installExtension', languageExtensionId(devImage)),
      LANGUAGE_INSTALL_TIMEOUT_MS,
    ).then(
      () => {
        if (this.ending === undefined) this.ctx.log(`language extension installed in ${elapsedMs(startedAt)} ms`);
      },
      (err: unknown) => {
        if (this.ending !== undefined) return;
        this.ctx.log(`installing the language extension failed after ${elapsedMs(startedAt)} ms: ${errorName(err)}`);
        this.languageExtensionFailed();
      },
    );
  }

  private async installWithServerCli(vsix: string): Promise<void> {
    const { name } = this;
    const put = await execScript(name, `cat > ${VSIX_IN_CONTAINER}`, await readFile(vsix));
    if (put.code !== 0) throw new InstallError('copying the workspace extension into the container failed');
    const found = (await execScript(name, FIND_VSCODE_SERVER)).stdout.trim();
    if (!VSCODE_CLI_DIR.test(found)) throw new InstallError('VS Code server not found in the container');
    const installed = await execArgs(name, [`${found}/bin/code-server`, '--install-extension', VSIX_IN_CONTAINER, '--force']);
    if (installed.code !== 0) throw new InstallError('installing the workspace extension failed');
  }

  private async installLanguageWithServerCli(devImage: DevImage): Promise<void> {
    const found = (await execScript(this.name, FIND_VSCODE_SERVER)).stdout.trim();
    if (this.ending !== undefined) return;
    if (!VSCODE_CLI_DIR.test(found)) {
      this.ctx.log('VS Code server not found for the language extension');
      this.languageExtensionFailed();
      return;
    }
    // docker exec's timeout only stops the client; `timeout` also stops the CLI inside the container.
    const lang = await execArgs(
      this.name,
      ['timeout', String(LANGUAGE_CLI_TIMEOUT_MS / 1000 - 5), `${found}/bin/code-server`, '--install-extension', languageExtensionId(devImage)],
      LANGUAGE_CLI_TIMEOUT_MS,
    );
    if (this.ending !== undefined) return;
    if (lang.code === 0) {
      this.ctx.log('language extension installed');
    } else {
      this.ctx.log(`installing the language extension exited ${lang.code}`);
      this.languageExtensionFailed();
    }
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
   * request; the rest go through the gate one by one. 400·404·410 mark that version unavailable, 429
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
    try {
      await vscode.commands.executeCommand(WS.addKeys, ...encodeAddKeysArgs({ keys: sent, unavailable, activeVersion }));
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
    const startedAt = performance.now();
    try {
      const result = await vscode.commands.executeCommand<Partial<StartResult> | undefined>(
        WS.start,
        ...encodeStartArgs({ projectId, nameKey, activeVersion, keys, ignoredMaxBytes, destroyedVersions: [] }),
      );
      const pending = Array.isArray(result?.pendingVersions) ? String(result.pendingVersions.length) : 'n/a';
      const drafts = result?.drafts;
      const ignored = result?.ignored;
      this.ctx.log(
        `WS.start done in ${elapsedMs(startedAt)} ms: files=${countText(result?.files)} pendingVersions=${pending} issues=${countText(result?.issues)}` +
          ` drafts=${countText(drafts?.restored)}/${countText(drafts?.copies)}/${countText(drafts?.kept)}` +
          ` ignored=${countText(ignored?.restored)}/${countText(ignored?.kept)}`,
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
      await vscode.commands.executeCommand(WS.addKeys, ...encodeAddKeysArgs({ keys: [], unavailable: extra.unavailable }));
    }
    this.ctx.log('workspace sync started');
    return true;
  }

  private async rotate(): Promise<void> {
    if (this.rotating || this.ending !== undefined) return;
    this.rotating = true;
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
    } finally {
      this.rotating = false;
    }
  }

  // ---- loops ---------------------------------------------------------------------------------

  private startLoops(first: HeartbeatStatus, obtainedAt: number): void {
    const { ctx, record } = this;

    this.watcher = watchRepo(record.clonePath, (repoRels) => {
      void Promise.resolve(vscode.commands.executeCommand(WS.repoChanged, { repoRels })).catch(() => {});
    });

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

  /** Lives in `timers`, so stopLoops clears it; startLoops only adds timers and leaves it running. */
  private startContainerCheck(): void {
    if (this.containerTimer !== undefined || this.ending !== undefined) return;
    this.containerTimer = setInterval(() => void this.checkContainer(), CONTAINER_CHECK_MS);
    this.timers.push(this.containerTimer);
  }

  private async checkContainer(): Promise<void> {
    if (this.checkingContainer || this.ending !== undefined) return;
    this.checkingContainer = true;
    try {
      const running = await containerRunning(this.name).catch(() => undefined);
      if (this.ending !== undefined || containerCheckVerdict(running) !== 'gone') return;
      this.ctx.log('the dev container is no longer running');
      await this.end('container_gone');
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
      let result: PingResult | undefined;
      try {
        result = await timeout(vscode.commands.executeCommand<PingResult>(WS.ping), PING_TIMEOUT_MS);
      } catch {
        result = undefined;
      }
      if (this.ending !== undefined) return;
      const { verdict, pendingVersions: pending } = judgePing(result, sentDuringStart || this.startInFlight);
      if (verdict === 'lost') {
        await this.end('workspace_lost');
        return;
      }
      if (pending.length === 0) return;
      try {
        const { keys, unavailable } = await this.fetchVersions(pending);
        if (keys.length > 0 || unavailable.length > 0) await this.sendKeys(keys, unavailable);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) await this.end(reasonFor401(err));
      }
    } finally {
      this.pinging = false;
    }
  }

  private showStatus(remainingSec: number): void {
    const { status } = this.ctx;
    status.text = statusText({
      kind: 'editing',
      remainingSec,
      connected: this.connected,
      failingForSec: this.failingForSec,
      rekeyRequired: this.rekeyRequired,
    });
    status.tooltip = 'SchrodingerBuild: 편집 종료';
    status.command = 'sbuild.stopEditing';
    status.show();
  }

  private refreshStatus(): void {
    if (this.ending !== undefined) return;
    this.showStatus(this.monitor?.remainingSec() ?? 0);
  }
}
