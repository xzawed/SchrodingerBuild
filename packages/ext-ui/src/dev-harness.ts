// Dev build only (esbuild.mjs --dev). Drives the sbuild-ui commands from a step queue and answers their
// prompts from it, so Task 5 Step 6 and Task 6 can be measured without a person at the keyboard.
// Active only when SBUILD_DEV_SCRIPT (queue JSON) and SBUILD_DEV_LOG (result JSONL) are set.
// Logs carry step names, times, outcomes, counts and hashes only: never absolute paths, contents, tokens,
// keys, canary values, e-mail addresses, passwords or OTPs. secretScan may add skipped counts and redacted
// relative hit locations (the canary name is already replaced there).
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { appendFile, lstat, open, readFile, readdir } from 'node:fs/promises';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HEADER_LENGTH, TAG_LENGTH, encryptPath, isEncrypted, parseHeader, zeroize } from '@sbuild/crypto';
import { ApiError, NetworkError, ServerClient } from '@sbuild/edit-client';
import { WS, WS_EXTENSION_ID, type PingResult } from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import { ATTACHED_CONTAINER, containerName, containerNameFromAuthority, hostDataDirs } from './container.js';
import { untitledDrafts } from './end-session.js';
import { formatLogLine } from './dev-log.js';
import {
  bytesNeedles,
  hitTotal,
  scanCommand,
  scanGit,
  scanPath,
  textNeedles,
  tokenNeedles,
  uniqueNeedles,
  wipeNeedles,
  zeroHits,
  type NameNeedle,
  type Needle,
  type ScanPathOptions,
  type TargetResult,
} from './dev-scan.js';
import {
  CANARY_SECRET_KEY,
  DEV_PREFIX,
  DONE_KEY,
  PENDING_KEY,
  PROGRESS_KEY,
  QueueError,
  TERMINAL_CANARY_FILE,
  boundPortCount,
  buttonLabel,
  channelCanary,
  fixtureFiles,
  forwardedPort,
  parseDfSize,
  countHostFiles,
  countStateFamilies,
  excludedBy,
  isCopyOf,
  lookupAnswer,
  noticeReasonValue,
  parseAccount,
  parseJsonText,
  parseQueue,
  pathHasPlainSegment,
  resumeAt,
  stateFamilyOf,
  stepAnswers,
  summarizePing,
  summarizeRepoVersions,
  testResultCounts,
  totpStepKey,
  treeDigest,
  type Account,
  type CanaryChannel,
  type CanarySuffix,
  type CheckStdin,
  type Condition,
  type CopyKind,
  type DevCommandId,
  type DevEndReason,
  type FixtureLang,
  type HostDataDir,
  type PathScanOptions,
  type Queue,
  type Step,
  type TreeEntry,
  type WindowKind,
} from './dev-queue.js';
import type { UiContext } from './extension.js';
import { localRoot } from './local-window.js';
import type { EndSessionReason } from './notices.js';
import { SECRET_INPUT_IDS, isButtonPrompt, type InputId, type MessageId, type PickFolderId, type PickId } from './prompt-ids.js';
import type { Prompter, Severity } from './prompts.js';
import { readSbuildConfig } from './repo.js';
import { activeKey, parseActiveRecord } from './state-keys.js';
import { base32Decode, hotp, planTotpStep } from './totp.js';

const SBUILD_COMMANDS = ['sbuild.connect', 'sbuild.startEditing', 'sbuild.stopEditing', 'sbuild.logout', 'sbuild.rekey', 'sbuild.importCode'];
const LANGUAGE_EXTENSIONS = ['golang.go', 'detachhead.basedpyright', 'rust-lang.rust-analyzer'];
const DEFAULT_SWITCH_TIMEOUT_MS = 60_000;
const WS_CALL_TIMEOUT_MS = 20_000;
const DEFAULT_SCAN_TIMEOUT_MS = 15 * 60_000;
/** Older key versions fetched for `secretScan`, on top of `currentKeys`; keeps within the 10/min edit session limit. */
const SCAN_OLDER_KEY_VERSIONS = 5;
const MAX_HIT_LOCATIONS = 50;
const SAFE_VERSION = /^[0-9A-Za-z.+-]{1,64}$/;
const CHECK_TIMEOUT_MS = 60_000;
/** How long `portCheck` waits for the editor's own port forwarding before asking for it (`asExternalUri`). */
const AUTO_FORWARD_WAIT_MS = 30_000;
const CHANNEL_VALUES = ['canaryTerminal', 'canaryTest', 'canaryDebug'] as const;
const CHANNEL_OF: Record<(typeof CHANNEL_VALUES)[number], CanaryChannel> = { canaryTerminal: 'terminal', canaryTest: 'test', canaryDebug: 'debug' };
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

type Result = { ok: boolean } & Record<string, unknown>;
interface Canary {
  name: string;
  content: string;
}
interface Pending {
  runId: string;
  index: number;
  step: string;
  startedAt: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const errorName = (err: unknown) => (err instanceof Error ? err.name : 'error');
const named = (name: string) => Object.assign(new Error(name), { name });
const isMissing = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/** `locations: true` becomes a cap. The canary name is a name needle, not a logged value. */
function toScanPathOptions(options: PathScanOptions | undefined, names: readonly NameNeedle[] | undefined): ScanPathOptions | undefined {
  const out: ScanPathOptions = {};
  if (options?.modifiedSinceMs !== undefined) out.modifiedSinceMs = options.modifiedSinceMs;
  if (options?.skipExtensions !== undefined) out.skipExtensions = options.skipExtensions;
  if (options?.maxFileBytes !== undefined) out.maxFileBytes = options.maxFileBytes;
  if (options?.skipDirs !== undefined) out.skipDirs = options.skipDirs;
  if (names !== undefined) out.names = names;
  if (options?.locations === true) out.maxLocations = MAX_HIT_LOCATIONS;
  return Object.keys(out).length === 0 ? undefined : out;
}

/** Host path of a git-listed file, or undefined when the listing could leave the clone. */
function safeCloneFile(root: string, rel: string): string | undefined {
  if (rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return undefined;
  const parts = rel.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) return undefined;
  return join(root, ...parts);
}

/** NUL-separated `git ls-files`. stderr is discarded; a non-zero exit rejects. */
function gitListedFiles(cwd: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunk.fill(0));
    child.on('error', () => reject(named('GitFailed')));
    child.on('close', (code) => {
      if (code !== 0) reject(named('GitFailed'));
      else resolve(Buffer.concat(chunks).toString('utf8').split('\0').filter((name) => name.length > 0));
    });
  });
}

/** Regular files under `abs`. Symbolic links are not followed and not counted. */
async function walkHostTree(abs: string, prefix: string, exclude: readonly string[], out: TreeEntry[]): Promise<void> {
  const entries = await readdir(abs, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = (prefix === '' ? entry.name : `${prefix}/${entry.name}`).normalize('NFC');
    if (excludedBy(rel, exclude)) continue;
    const full = join(abs, entry.name);
    if (entry.isDirectory()) await walkHostTree(full, rel, exclude, out);
    else if (entry.isFile()) {
      const data = await readFile(full);
      out.push({ path: rel, size: data.length, sha256: sha256(data) });
    }
  }
}

/** Header DEK version of an encrypted file, from its first bytes only; undefined if it has no valid header. */
async function headerVersion(path: string): Promise<{ dekVersion: number; projectId: string } | undefined> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(HEADER_LENGTH + TAG_LENGTH);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const data = buffer.subarray(0, bytesRead);
    if (!isEncrypted(data)) return undefined;
    const header = parseHeader(data);
    return { dekVersion: header.dekVersion, projectId: header.projectId };
  } finally {
    await handle.close().catch(() => {});
  }
}

function errorFields(err: unknown): Record<string, unknown> {
  if (err instanceof ApiError) {
    return { error: 'ApiError', status: err.status, code: ERROR_CODE.test(err.code) ? err.code : 'UNKNOWN' };
  }
  if (err instanceof NetworkError) return { error: 'NetworkError' };
  if (err instanceof QueueError) return { error: 'QueueError', at: err.at };
  return { error: errorName(err) };
}

async function withTimeout<T>(p: Thenable<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(p),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const msSince = (t0: number) => Math.round(performance.now() - t0);

/** Runs argv with `input` on standard input; output is discarded. Null on timeout or when it could not start. */
function exitCodeOf(argv: readonly string[], input: Buffer | undefined, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(argv[0] as string, argv.slice(1), { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => {
      child.kill();
      resolve(null);
    }, timeoutMs);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

/** Standard output (up to 64 KiB) and exit code; standard error is discarded. */
function captureOutput(argv: readonly string[], timeoutMs: number): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(argv[0] as string, argv.slice(1), { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      child.kill();
      resolve({ code: null, stdout: '' });
    }, timeoutMs);
    child.stdout.on('data', (c: Buffer) => {
      if (size < 65_536) {
        chunks.push(c);
        size += c.length;
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: null, stdout: '' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

function canConnect(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** This PC's non-loopback IPv4 addresses (LAN, VPN, virtual adapters). */
function lanIPv4(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((i) => i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

async function commandRan(id: string, ...args: unknown[]): Promise<boolean> {
  try {
    await withTimeout(vscode.commands.executeCommand(id, ...args), 10_000);
    return true;
  } catch {
    return false;
  }
}

interface TopFrame {
  id: number;
  line: number;
  path?: string;
}

async function topFrame(session: vscode.DebugSession, threadId: number): Promise<TopFrame | undefined> {
  const r = (await session.customRequest('stackTrace', { threadId, startFrame: 0, levels: 1 })) as {
    stackFrames?: Array<{ id: number; line: number; source?: { path?: string } }>;
  };
  const f = r.stackFrames?.[0];
  return f === undefined ? undefined : { id: f.id, line: f.line, path: f.source?.path };
}

/** One `next`, then the top frame once it is on another line. */
async function stepOnce(session: vscode.DebugSession, threadId: number, fromLine: number, deadline: number): Promise<TopFrame | undefined> {
  await session.customRequest('next', { threadId });
  while (Date.now() < deadline) {
    await sleep(250);
    const f = await topFrame(session, threadId).catch(() => undefined);
    if (f !== undefined && f.line !== fromLine) return f;
  }
  return undefined;
}

/** Compared in memory; the value itself never leaves this function. */
async function variableEquals(session: vscode.DebugSession, frameId: number, name: string, expect: string): Promise<{ found: boolean; matches: boolean }> {
  const scopes = (await session.customRequest('scopes', { frameId })) as { scopes?: Array<{ variablesReference: number; expensive?: boolean }> };
  for (const scope of scopes.scopes ?? []) {
    if (scope.expensive === true || scope.variablesReference <= 0) continue;
    const vars = (await session.customRequest('variables', { variablesReference: scope.variablesReference })) as {
      variables?: Array<{ name?: string; value?: string }>;
    };
    const v = vars.variables?.find((x) => x.name === name);
    if (v !== undefined) return { found: true, matches: v.value === expect };
  }
  return { found: false, matches: false };
}

function kindText(kind: vscode.ExtensionKind | undefined): string {
  if (kind === vscode.ExtensionKind.UI) return 'UI';
  if (kind === vscode.ExtensionKind.Workspace) return 'Workspace';
  return kind === undefined ? 'n/a' : String(kind);
}

function extensionInfo(id: string): Record<string, unknown> {
  const ext = vscode.extensions.getExtension(id);
  return ext === undefined ? { found: false } : { found: true, kind: kindText(ext.extensionKind), active: ext.isActive };
}

function settingValue(v: unknown): unknown {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === undefined ? v : 'non-scalar';
}

function inspectSetting(section: string, key: string): Record<string, unknown> {
  const config = vscode.workspace.getConfiguration(section);
  const i = config.inspect(key);
  return {
    effective: settingValue(config.get(key)),
    defaultValue: settingValue(i?.defaultValue),
    globalValue: settingValue(i?.globalValue),
    workspaceValue: settingValue(i?.workspaceValue),
    workspaceFolderValue: settingValue(i?.workspaceFolderValue),
  };
}

class DevLog {
  private chain: Promise<void> = Promise.resolve();
  constructor(private readonly file: string) {}

  write(record: Record<string, unknown>): Promise<void> {
    const line = formatLogLine(record);
    this.chain = this.chain.then(() => appendFile(this.file, line, 'utf8')).catch(() => {});
    return this.chain;
  }
}

class Harness {
  private readonly window: WindowKind | 'other';
  private current: { index: number; answers: Record<string, string>; account?: { name: string; value: Account } } | undefined;
  private messages: Array<{ id: MessageId; severity: Severity }> = [];
  /** Every notification id shown in this extension host, for the `messageShown` condition (`messages` resets per step). */
  private readonly shown = new Set<MessageId>();
  private workspaceStarted = false;

  constructor(
    private readonly ctx: UiContext,
    private readonly queue: Queue,
    private readonly log: DevLog,
  ) {
    const remote = vscode.env.remoteName;
    this.window = remote === undefined ? 'local' : remote === ATTACHED_CONTAINER ? 'container' : 'other';
  }

  markWorkspaceStarted(): void {
    this.workspaceStarted = true;
    void this.log.write({ type: 'workspaceStarted', window: this.window });
  }

  // ---- prompts -----------------------------------------------------------------------------------

  readonly prompter: Prompter = {
    input: (id, _options) => this.answerInput(id),
    pick: (id, items, _options) => this.answerPick(id, items),
    message: (id, severity, _message, _options, ...items) => this.answerMessage(id, severity, items),
    pickFolder: (id, _options) => this.answerPickFolder(id),
  };

  private answer(id: string): string | undefined {
    return lookupAnswer(id, this.current?.answers, this.queue.defaults);
  }

  private async answerInput(id: InputId): Promise<string | undefined> {
    let value: string | undefined;
    try {
      if ((SECRET_INPUT_IDS as readonly string[]).includes(id)) {
        const account = this.current?.account;
        if (account !== undefined) {
          if (id === 'email') value = account.value.email;
          else if (id === 'password') value = account.value.password;
          else value = await this.nextOtp(account.name, account.value);
        }
      } else {
        value = this.answer(id) ?? (id === 'server' ? this.current?.account?.value.server : undefined);
      }
    } catch (err) {
      value = undefined;
      void this.log.write({ type: 'prompt', kind: 'input', id, answered: false, ...errorFields(err) });
      return undefined;
    }
    void this.log.write({ type: 'prompt', kind: 'input', id, answered: value !== undefined, index: this.current?.index });
    return value;
  }

  private async answerPick<T extends vscode.QuickPickItem>(id: PickId, items: readonly T[]): Promise<T | undefined> {
    const want = this.answer(id);
    const item = want === undefined ? undefined : items.find((i) => i.label === want);
    void this.log.write({ type: 'prompt', kind: 'pick', id, choice: item?.label, index: this.current?.index });
    return item;
  }

  private async answerPickFolder(id: PickFolderId): Promise<string | undefined> {
    const path = this.answer(id) ?? (id === 'importSource' ? this.queue.importSource : undefined);
    void this.log.write({ type: 'prompt', kind: 'pickFolder', id, answered: path !== undefined, index: this.current?.index });
    return path;
  }

  private async answerMessage(id: MessageId, severity: Severity, items: string[]): Promise<string | undefined> {
    this.messages.push({ id, severity });
    this.shown.add(id);
    if (items.length === 0 || !isButtonPrompt(id)) {
      void this.log.write({ type: 'prompt', kind: 'message', id, severity, index: this.current?.index });
      return undefined;
    }
    const choice = this.answer(id) ?? 'dismiss';
    const label = buttonLabel(id, choice);
    const pressed = label !== undefined && items.includes(label) ? label : undefined;
    void this.log.write({
      type: 'prompt',
      kind: 'message',
      id,
      severity,
      choice: pressed === undefined ? 'dismiss' : choice,
      index: this.current?.index,
    });
    return pressed;
  }

  // ---- accounts and OTP --------------------------------------------------------------------------

  private async loadAccount(name: string): Promise<Account> {
    const file = process.env.SBUILD_DEV_ACCOUNTS || join(tmpdir(), 'sbuild-e2e', 'accounts.json');
    return parseAccount(parseJsonText(await readFile(file, 'utf8')), name);
  }

  /** A code for a time step after the last one this profile used for the account. */
  private async nextOtp(name: string, account: Account): Promise<string> {
    const key = totpStepKey(name);
    const last = this.ctx.ext.globalState.get<unknown>(key);
    const plan = planTotpStep(Date.now(), typeof last === 'number' ? last : undefined);
    if (plan.waitMs > 0) {
      void this.log.write({ type: 'totpWait', waitMs: plan.waitMs, index: this.current?.index });
      await sleep(plan.waitMs + 100);
    }
    await this.ctx.ext.globalState.update(key, plan.step);
    const secret = base32Decode(account.totpSecret);
    try {
      return hotp(secret, plan.step);
    } finally {
      secret.fill(0);
    }
  }

  // ---- queue -------------------------------------------------------------------------------------

  private get state() {
    return this.ctx.ext.globalState;
  }

  private async setProgress(next: number): Promise<void> {
    await this.state.update(PROGRESS_KEY, { runId: this.queue.runId, next });
  }

  private async finish(ok: boolean, failedAt?: number): Promise<void> {
    await this.state.update(DONE_KEY, { runId: this.queue.runId, ok, failedAt });
    await this.log.write({ type: 'queueDone', runId: this.queue.runId, ok, failedAt, window: this.window });
  }

  /** Steps after which this extension host is expected to go away (the window reloads or closes). */
  private switches(step: Step): boolean {
    if (step.step === 'startEditing') return this.window === 'local';
    if (step.step === 'stopEditing' || step.step === 'endNow') return this.window === 'container';
    return step.step === 'closeWindow';
  }

  async run(): Promise<void> {
    const { runId, steps } = this.queue;
    await this.log.write({ type: 'activate', runId, window: this.window, trusted: vscode.workspace.isTrusted });
    const done = this.state.get<{ runId?: unknown }>(DONE_KEY);
    if (done?.runId === runId) {
      await this.log.write({ type: 'alreadyDone', runId });
      return;
    }

    const pending = this.state.get<Pending>(PENDING_KEY);
    const resumedFrom = pending?.runId === runId ? pending.index : undefined;
    if (pending?.runId === runId) {
      await this.state.update(PENDING_KEY, undefined);
      await this.log.write({
        type: 'step',
        index: pending.index,
        step: pending.step,
        ok: true,
        phase: 'resumed',
        window: this.window,
        elapsedMs: Date.now() - pending.startedAt,
      });
    }

    const progress = this.state.get<{ runId?: unknown; next?: unknown }>(PROGRESS_KEY);
    const start = resumeAt(progress?.runId === runId && typeof progress.next === 'number' ? progress.next : undefined, resumedFrom);
    await this.log.write({ type: 'harness', runId, window: this.window, steps: steps.length, startAt: start });

    for (let i = start; i < steps.length; i++) {
      const step = steps[i];
      if (step.window !== undefined && step.window !== this.window) {
        await this.log.write({ type: 'waitingForWindow', index: i, step: step.step, want: step.window, window: this.window });
        return;
      }
      const switching = this.switches(step);
      const startedAt = Date.now();
      if (switching) {
        // Recorded before the window goes away, so the next activation does not run this step again.
        await this.setProgress(i + 1);
        const p: Pending = { runId, index: i, step: step.step, startedAt };
        await this.state.update(PENDING_KEY, p);
      }

      this.messages = [];
      this.current = { index: i, answers: stepAnswers(step) };
      const t0 = performance.now();
      let result: Result;
      try {
        result = await this.execute(step);
      } catch (err) {
        result = { ok: false, ...errorFields(err) };
      }
      const durationMs = Math.round(performance.now() - t0);
      const messages = this.messages.map((m) => m.id);
      this.current = undefined;

      if (switching) {
        if (result.ok) {
          await this.log.write({ type: 'step', index: i, step: step.step, phase: 'switching', durationMs, messages });
          const timeout = 'switchTimeoutMs' in step && step.switchTimeoutMs !== undefined ? step.switchTimeoutMs : DEFAULT_SWITCH_TIMEOUT_MS;
          await sleep(timeout);
          const still = this.state.get<Pending>(PENDING_KEY);
          // Another extension host already resumed from this step.
          if (still?.runId !== runId || still.startedAt !== startedAt) return;
          result = { ok: false, error: 'NoWindowSwitch' };
        }
        await this.state.update(PENDING_KEY, undefined);
      }

      await this.log.write({ type: 'step', index: i, step: step.step, durationMs, messages, ...result });
      if (!switching) await this.setProgress(i + 1);
      if (!result.ok && step.continueOnFail !== true) {
        await this.finish(false, i);
        return;
      }
    }
    await this.finish(true);
  }

  // ---- steps -------------------------------------------------------------------------------------

  private errorShown(): boolean {
    return this.messages.some((m) => m.severity === 'error');
  }

  private folder(): vscode.WorkspaceFolder | undefined {
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders.length === 1 ? folders[0] : undefined;
  }

  /** File steps only touch the container's tmpfs workspace; plaintext never goes to a host folder. */
  private containerUri(rel: string): vscode.Uri {
    const folder = this.folder();
    if (this.window !== 'container' || folder === undefined || folder.uri.scheme !== 'vscode-remote') {
      throw Object.assign(new Error('not in a container window'), { name: 'NotInContainerWindow' });
    }
    return vscode.Uri.joinPath(folder.uri, ...rel.split('/'));
  }

  private containerName(): string | undefined {
    const folder = this.folder();
    return this.window === 'container' && folder !== undefined ? containerNameFromAuthority(folder.uri.authority) : undefined;
  }

  private activeRecordHere() {
    const name = this.containerName();
    return name === undefined ? undefined : parseActiveRecord(this.state.get(activeKey(name)));
  }

  private async execute(step: Step): Promise<Result> {
    switch (step.step) {
      case 'login':
        return this.login(step.account, step.server, step.expectError);
      case 'connect':
        return this.connect(step.projectId);
      case 'startEditing':
        return this.startEditing(step.account);
      case 'stopEditing':
        return this.stopEditing();
      case 'closeWindow':
        await vscode.commands.executeCommand('workbench.action.closeWindow');
        return { ok: true };
      case 'wait':
        await sleep(step.ms);
        return { ok: true, ms: step.ms };
      case 'mark':
        return { ok: true, label: step.label };
      case 'writeFile': {
        const data = Buffer.from(step.content, 'utf8');
        await vscode.workspace.fs.writeFile(this.containerUri(step.path), data);
        return { ok: true, bytes: data.length, sha256: sha256(data) };
      }
      case 'renameFile':
        await vscode.workspace.fs.rename(this.containerUri(step.from), this.containerUri(step.to), { overwrite: false });
        return { ok: true };
      case 'deleteFile':
        await vscode.workspace.fs.delete(this.containerUri(step.path), { recursive: step.recursive ?? false, useTrash: false });
        return { ok: true };
      case 'mkdir':
        await vscode.workspace.fs.createDirectory(this.containerUri(step.path));
        return { ok: true };
      case 'openUntitled': {
        this.containerUri('.');
        const content = 'canary' in step ? (await this.requireCanary()).content : step.content;
        const doc = await vscode.workspace.openTextDocument({ content });
        await vscode.window.showTextDocument(doc, { preview: false });
        return { ok: doc.isUntitled && doc.isDirty, untitled: doc.isUntitled, dirty: doc.isDirty };
      }
      case 'editUnsaved':
        return this.editUnsaved(step.path, step.content);
      case 'editCanary':
        return this.editUnsaved(step.path, (await this.requireCanary()).content);
      case 'docState':
        return this.docState(step.path, step.matchCanary === true);
      case 'hashWorkspace':
        return this.hashWorkspace(step.paths);
      case 'conflictCopies':
        return this.conflictCopies(step.path, step.kind ?? 'conflict', step.matchCanary === true);
      case 'languageCheck':
        return this.languageCheck(step);
      case 'canaryWrite':
        return this.canaryWrite(step.dir, step.suffix);
      case 'canaryOpen':
        return this.canaryOpen(step.dir, step.suffix);
      case 'searchCanary':
        return this.searchCanary(step.waitMs ?? 3_000);
      case 'quickOpenCanary':
        return this.quickOpenCanary(step.waitMs ?? 2_000);
      case 'statusBar':
        return this.statusBar();
      case 'endNow':
        return this.endNow(step.reason);
      case 'hostFiles':
        return this.hostFiles(step.dir);
      case 'repoVersion':
        return this.repoVersion(step.path);
      case 'untitledCount':
        return this.untitledCount();
      case 'cleanup':
        return this.cleanup();
      case 'command':
        return this.runCommand(step.id, step.account);
      case 'repoVersions':
        return this.repoVersions();
      case 'openFile':
        return this.openFile(step.path);
      case 'treeDigest':
        return this.treeDigestStep(step.root, step.exclude ?? []);
      case 'secretScan':
        return this.secretScan(step);
      case 'canaryFixture':
        return this.canaryFixture(step.lang, step.dir);
      case 'terminalCanary':
        return this.terminalCanary(step.cwd);
      case 'runTask':
        return this.runTask(step);
      case 'runTests':
        return this.runTests(step.discoverMs, step.timeoutMs);
      case 'debugRun':
        return this.debugRun(step);
      case 'debugInputs':
        return this.debugInputs(step);
      case 'containerCheck':
        return this.containerCheck(step);
      case 'portCheck':
        return this.portCheck(step.port, step.timeoutMs);
      case 'workspaceBytes':
        return this.workspaceBytes(step.expect);
      case 'probe':
        return this.probe();
      case 'stateCheck':
        return this.stateCheck();
      case 'waitFor':
        return this.waitFor(step.condition, step.timeoutMs, step.pollMs ?? 1000);
    }
  }

  private async login(name: string, server: string | undefined, expectError: string | undefined): Promise<Result> {
    const account = await this.loadAccount(name);
    const client = new ServerClient(server ?? account.server);
    const otp = await this.nextOtp(name, account);
    try {
      const tokens = await client.login(account.email, account.password, otp);
      // Login only; no edit session. Revoke the refresh token family right away.
      await client.logout(tokens.refreshToken).catch(() => {});
      return { ok: expectError === undefined, loggedIn: true };
    } catch (err) {
      const fields = errorFields(err);
      return { ok: expectError !== undefined && fields.code === expectError, loggedIn: false, ...fields };
    }
  }

  private async connect(projectId: string): Promise<Result> {
    await vscode.commands.executeCommand('sbuild.connect');
    const root = localRoot();
    const config = root === undefined ? undefined : await readSbuildConfig(root).catch(() => undefined);
    const configWritten = config?.projectId === projectId.toLowerCase();
    return { ok: !this.errorShown() && configWritten, configWritten };
  }

  private async startEditing(accountName: string | undefined): Promise<Result> {
    if (this.window !== 'local') return { ok: false, error: 'NotInLocalWindow' };
    if (accountName !== undefined && this.current !== undefined) {
      this.current.account = { name: accountName, value: await this.loadAccount(accountName) };
    }
    await vscode.commands.executeCommand('sbuild.startEditing');
    const root = localRoot();
    const config = root === undefined ? undefined : await readSbuildConfig(root).catch(() => undefined);
    const name = config?.cloneId === undefined ? undefined : containerName(config.cloneId);
    const recorded = name !== undefined && parseActiveRecord(this.state.get(activeKey(name))) !== undefined;
    if (this.errorShown() || !recorded) return { ok: false, error: this.errorShown() ? 'ErrorShown' : 'NotStarted' };
    return { ok: true };
  }

  private async stopEditing(): Promise<Result> {
    await vscode.commands.executeCommand('sbuild.stopEditing');
    if (this.window === 'container') {
      // endSession drops the active record right before switching the window back.
      return this.activeRecordHere() === undefined ? { ok: true } : { ok: false, error: 'NotStopped' };
    }
    return { ok: !this.errorShown() };
  }

  private async hashWorkspace(paths: string[]): Promise<Result> {
    const hashes: string[] = [];
    let missing = 0;
    for (const rel of paths) {
      try {
        const data = await vscode.workspace.fs.readFile(this.containerUri(rel));
        hashes.push(sha256(Buffer.concat([Buffer.from(rel, 'utf8'), Buffer.from([0]), Buffer.from(data)])));
      } catch (err) {
        if (errorName(err) === 'NotInContainerWindow') throw err;
        missing += 1;
      }
    }
    hashes.sort();
    return { ok: true, files: hashes.length, missing, hashes, combined: sha256(hashes.join('\n')) };
  }

  private async editUnsaved(rel: string, content: string): Promise<Result> {
    const uri = this.containerUri(rel);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), content);
    const applied = await vscode.workspace.applyEdit(edit);
    return { ok: applied && doc.isDirty, applied, dirty: doc.isDirty };
  }

  /** With `matchCanary`, only booleans: a hash of canary content would identify it in the log. */
  private async docState(rel: string, matchCanary: boolean): Promise<Result> {
    const uri = this.containerUri(rel);
    const canary = matchCanary ? Buffer.from((await this.requireCanary()).content, 'utf8') : undefined;
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    const disk = await vscode.workspace.fs.readFile(uri).then(undefined, () => undefined);
    const state = { ok: true, open: doc !== undefined, dirty: doc?.isDirty };
    if (canary !== undefined) {
      return {
        ...state,
        bufferMatchesCanary: doc === undefined ? undefined : Buffer.from(doc.getText(), 'utf8').equals(canary),
        diskMatchesCanary: disk === undefined ? undefined : Buffer.from(disk).equals(canary),
      };
    }
    return {
      ...state,
      bufferSha256: doc === undefined ? undefined : sha256(doc.getText()),
      diskSha256: disk === undefined ? undefined : sha256(Buffer.from(disk)),
    };
  }

  private async conflictCopies(rel: string, kind: CopyKind, matchCanary: boolean): Promise<Result> {
    const slash = rel.lastIndexOf('/');
    const base = rel.slice(slash + 1);
    const dir = slash < 0 ? this.containerUri('.') : this.containerUri(rel.slice(0, slash));
    const canary = matchCanary ? Buffer.from((await this.requireCanary()).content, 'utf8') : undefined;
    const hashes: string[] = [];
    let copies = 0;
    let matchingCanary = 0;
    for (const [name, type] of await vscode.workspace.fs.readDirectory(dir)) {
      if (type !== vscode.FileType.File || !isCopyOf(base, name, kind)) continue;
      const data = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, name)));
      copies += 1;
      if (canary === undefined) hashes.push(sha256(data));
      else if (data.equals(canary)) matchingCanary += 1;
    }
    return canary === undefined ? { ok: true, kind, copies, hashes: hashes.sort() } : { ok: true, kind, copies, matchingCanary };
  }

  private async languageCheck(step: Extract<Step, { step: 'languageCheck' }>): Promise<Result> {
    const uri = this.containerUri(step.path);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
    const tries = step.tries ?? 12;
    const intervalMs = step.intervalMs ?? 5_000;
    const wantDiagnostics = step.diagnostics ?? false;
    let completion: number | undefined;
    let definition: number | undefined;
    let errors = 0;
    let sources: string[] = [];
    let attempt = 0;
    const t0 = performance.now();
    for (attempt = 1; attempt <= tries; attempt++) {
      if (step.completion !== undefined) {
        const pos = new vscode.Position(step.completion.line, step.completion.character);
        const list = await vscode.commands
          .executeCommand<vscode.CompletionList | undefined>('vscode.executeCompletionItemProvider', uri, pos)
          .then(undefined, () => undefined);
        completion = list?.items.length ?? 0;
      }
      if (step.definition !== undefined) {
        const pos = new vscode.Position(step.definition.line, step.definition.character);
        const defs = await vscode.commands
          .executeCommand<unknown[] | undefined>('vscode.executeDefinitionProvider', uri, pos)
          .then(undefined, () => undefined);
        definition = Array.isArray(defs) ? defs.length : 0;
      }
      const diags = vscode.languages.getDiagnostics(uri).filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
      errors = diags.length;
      sources = [...new Set(diags.map((d) => d.source ?? 'n/a'))].sort();
      const satisfied =
        (completion === undefined || completion > 0) && (definition === undefined || definition > 0) && (!wantDiagnostics || errors > 0);
      if (satisfied) break;
      if (attempt < tries) await sleep(intervalMs);
    }
    const ok =
      (completion === undefined || completion > 0) && (definition === undefined || definition > 0) && (!wantDiagnostics || errors > 0);
    return {
      ok,
      tries: Math.min(attempt, tries),
      elapsedMs: Math.round(performance.now() - t0),
      completionItems: completion,
      definitions: definition,
      errorDiagnostics: errors,
      sources,
    };
  }

  private async storedCanary(): Promise<Canary | undefined> {
    const raw = await this.ctx.ext.secrets.get(CANARY_SECRET_KEY);
    let canary: { name?: unknown; content?: unknown } | undefined;
    try {
      canary = raw === undefined ? undefined : (JSON.parse(raw) as typeof canary);
    } catch {
      canary = undefined;
    }
    return typeof canary?.name === 'string' && typeof canary.content === 'string' ? { name: canary.name, content: canary.content } : undefined;
  }

  private async ensureCanary(): Promise<{ canary: Canary; reused: boolean }> {
    let canary = await this.storedCanary();
    const reused = canary !== undefined;
    if (canary === undefined) {
      canary = { name: randomBytes(24).toString('hex'), content: randomBytes(24).toString('hex') };
      await this.ctx.ext.secrets.store(CANARY_SECRET_KEY, JSON.stringify(canary));
    }
    return { canary, reused };
  }

  private async requireCanary(): Promise<Canary> {
    const canary = await this.storedCanary();
    if (canary === undefined) throw named('NoCanary');
    return canary;
  }

  /** One canary per run: a stored canary is reused, so a final `secretScan` finds every earlier measurement's copy. */
  private async canaryWrite(dir: string | undefined, suffix: CanarySuffix | undefined): Promise<Result> {
    this.containerUri('.');
    const { canary, reused } = await this.ensureCanary();
    if (dir !== undefined) await vscode.workspace.fs.createDirectory(this.containerUri(dir));
    await vscode.workspace.fs.writeFile(this.canaryUri(canary, dir, suffix), Buffer.from(canary.content, 'utf8'));
    return { ok: true, reused };
  }

  /** The suffix only makes a language server pick the file up; name searches use the bare canary name. */
  private canaryUri(canary: Canary, dir: string | undefined, suffix: CanarySuffix | undefined): vscode.Uri {
    const name = `${canary.name}${suffix ?? ''}`;
    return this.containerUri(dir === undefined ? name : `${dir}/${name}`);
  }

  private async canaryOpen(dir: string | undefined, suffix: CanarySuffix | undefined): Promise<Result> {
    const canary = await this.requireCanary();
    const doc = await vscode.workspace.openTextDocument(this.canaryUri(canary, dir, suffix));
    await vscode.window.showTextDocument(doc, { preview: false });
    return { ok: true, open: !doc.isClosed, dirty: doc.isDirty };
  }

  /** Chapter 10 item 4 "search": the search view holds the query, which is the canary content. */
  private async searchCanary(waitMs: number): Promise<Result> {
    this.containerUri('.');
    const canary = await this.requireCanary();
    await vscode.commands.executeCommand('workbench.action.findInFiles', {
      query: canary.content,
      triggerSearch: true,
      isRegex: false,
      isCaseSensitive: true,
      matchWholeWord: false,
    });
    await sleep(waitMs);
    return { ok: true };
  }

  /** Chapter 10 item 4 "quick open by name". */
  private async quickOpenCanary(waitMs: number): Promise<Result> {
    this.containerUri('.');
    const canary = await this.requireCanary();
    await vscode.commands.executeCommand('workbench.action.quickOpen', canary.name);
    await sleep(waitMs);
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
    return { ok: true };
  }

  /** The item's text has spaces and Korean, which the log filter drops; the flags carry what a measurement needs. */
  private statusBar(): Result {
    const item = this.ctx.status;
    const text = item.text ?? '';
    const command = typeof item.command === 'string' ? item.command : item.command?.command;
    return {
      ok: true,
      editing: text.includes('편집 중'),
      disconnected: text.includes('서버 연결 끊김'),
      rekeyRequired: text.includes('재암호화 필요'),
      command: command ?? 'none',
    };
  }

  private async endNow(reason: DevEndReason): Promise<Result> {
    if (this.window !== 'container') return { ok: false, error: 'NotInContainerWindow' };
    if (this.ctx.devEndSession === undefined) return { ok: false, error: 'NoEndSession' };
    await this.ctx.devEndSession(reason);
    return this.activeRecordHere() === undefined ? { ok: true, reason } : { ok: false, reason, error: 'NotStopped' };
  }

  /** This clone's project and clone IDs: the active record in a container window, the git settings in a local one. */
  private async cloneIds(): Promise<{ projectId: string; cloneId: string } | undefined> {
    if (this.window === 'container') return this.activeRecordHere();
    const root = localRoot();
    const config = root === undefined ? undefined : await readSbuildConfig(root).catch(() => undefined);
    return config?.projectId !== undefined && config.cloneId !== undefined ? { projectId: config.projectId, cloneId: config.cloneId } : undefined;
  }

  /** Counts only; file names in the host data folders are random or keyed and still not logged. */
  private async hostFiles(dir: HostDataDir): Promise<Result> {
    const ids = await this.cloneIds();
    if (ids === undefined) return { ok: false, error: 'NoClone' };
    const folder = hostDataDirs({ ...ids, localAppData: process.env.LOCALAPPDATA, home: homedir() })[dir];
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch (err) {
      if (isMissing(err)) return { ok: true, dir, exists: false, ...countHostFiles([]), nonFiles: 0, otherProject: 0 };
      throw err;
    }
    const versions: Array<number | undefined> = [];
    let nonFiles = 0;
    let otherProject = 0;
    for (const entry of entries) {
      if (!entry.isFile()) {
        nonFiles += 1;
        continue;
      }
      const header = await headerVersion(join(folder, entry.name)).catch(() => undefined);
      if (header !== undefined && header.projectId !== ids.projectId) otherProject += 1;
      versions.push(header?.dekVersion);
    }
    return { ok: true, dir, exists: true, ...countHostFiles(versions), nonFiles, otherProject };
  }

  /** Keys are fetched with this window's token, used for the path name only and zeroized right away. */
  private async repoVersion(rel: string): Promise<Result> {
    this.containerUri('.');
    const record = this.activeRecordHere();
    const token = record === undefined ? undefined : await this.ctx.tokens.get(record.projectId, record.cloneId);
    if (record === undefined || token === undefined) return { ok: false, error: 'NoSession' };
    const keys = await new ServerClient(record.server).currentKeys(token);
    const activeVersion = keys.dek.version;
    let encrypted: string;
    try {
      encrypted = encryptPath(keys.nameKey, rel);
    } finally {
      zeroize(keys.nameKey);
      zeroize(keys.dek.key);
    }
    const path = join(record.clonePath, ...encrypted.split('/'));
    try {
      if (!(await lstat(path)).isFile()) return { ok: false, activeVersion, error: 'NotAFile' };
    } catch (err) {
      if (isMissing(err)) return { ok: false, activeVersion, error: 'RepoFileMissing' };
      throw err;
    }
    const header = await headerVersion(path);
    if (header === undefined) return { ok: false, activeVersion, error: 'NotEncrypted' };
    return { ok: true, dekVersion: header.dekVersion, activeVersion, projectMatches: header.projectId === record.projectId };
  }

  private untitledCount(): Result {
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputText && t.input.uri.scheme === 'untitled').length;
    return { ok: true, untitledTabs: tabs, untitledDocs: vscode.workspace.textDocuments.filter((d) => d.isUntitled).length };
  }

  private async cleanup(): Promise<Result> {
    await this.ctx.ext.secrets.delete(CANARY_SECRET_KEY);
    let removed = 0;
    for (const key of this.state.keys()) {
      if (!key.startsWith(DEV_PREFIX) || key === DONE_KEY) continue;
      await this.state.update(key, undefined);
      removed += 1;
    }
    const canaryLeft = (await this.ctx.ext.secrets.get(CANARY_SECRET_KEY)) !== undefined;
    return { ok: !canaryLeft, removedKeys: removed, canaryLeft };
  }

  /** Secret values to search for. Keys are fetched again with this window's edit session token and wiped after. */
  private async scanNeedles(
    values: readonly string[],
  ): Promise<{ needles: Needle[]; names?: NameNeedle[]; summary: Record<string, unknown> } | { error: string }> {
    const needles: Needle[] = [];
    try {
      return await this.collectNeedles(values, needles);
    } catch (err) {
      wipeNeedles(needles);
      throw err;
    }
  }

  private async collectNeedles(
    values: readonly string[],
    needles: Needle[],
  ): Promise<{ needles: Needle[]; names?: NameNeedle[]; summary: Record<string, unknown> } | { error: string }> {
    const summary: Record<string, unknown> = {};
    let names: NameNeedle[] | undefined;
    if (values.includes('canary')) {
      const canary = await this.storedCanary();
      if (canary === undefined) return { error: 'NoCanary' };
      needles.push(...textNeedles('canary', canary.name), ...textNeedles('canary', canary.content));
      names = [{ category: 'canary', text: canary.name }];
      summary.canary = true;
    }
    for (const value of CHANNEL_VALUES) {
      if (!values.includes(value)) continue;
      const canary = await this.storedCanary();
      if (canary === undefined) {
        wipeNeedles(needles);
        return { error: 'NoCanary' };
      }
      const text = channelCanary(canary.content, CHANNEL_OF[value]);
      needles.push(...textNeedles(value, text));
      names = [...(names ?? []), { category: value, text }];
      summary[value] = true;
    }
    if (values.includes('importSource')) {
      const source = this.queue.importSource;
      if (source === undefined) {
        wipeNeedles(needles);
        return { error: 'NoImportSource' };
      }
      const slash = source.replaceAll('\\', '/');
      const back = source.replaceAll('/', '\\');
      needles.push(...textNeedles('importSource', slash));
      if (back !== slash) needles.push(...textNeedles('importSource', back));
      summary.importSource = true;
    }
    if (values.includes('session')) {
      const record = this.activeRecordHere();
      const token = record === undefined ? undefined : await this.ctx.tokens.get(record.projectId, record.cloneId);
      if (record === undefined || token === undefined) {
        wipeNeedles(needles);
        return { error: 'NoSession' };
      }
      needles.push(...tokenNeedles('token', token));
      const client = new ServerClient(record.server);
      const current = await client.currentKeys(token);
      const keys = [current.dek.key, current.nameKey];
      let olderFailed = 0;
      try {
        for (let v = Math.max(1, current.dek.version - SCAN_OLDER_KEY_VERSIONS); v < current.dek.version; v++) {
          try {
            keys.push((await client.keyVersion(token, v)).key);
          } catch {
            olderFailed += 1;
          }
        }
        for (const key of keys) needles.push(...bytesNeedles('key', key));
      } finally {
        for (const key of keys) key.fill(0);
      }
      Object.assign(summary, { token: true, activeVersion: current.dek.version, keys: keys.length, olderKeyFetchFailed: olderFailed });
    }
    return names === undefined ? { needles: uniqueNeedles(needles), summary } : { needles: uniqueNeedles(needles), summary, names };
  }

  private async secretScan(step: Extract<Step, { step: 'secretScan' }>): Promise<Result> {
    const prepared = await this.scanNeedles(step.values);
    if ('error' in prepared) return { ok: false, error: prepared.error };
    const { needles, names, summary } = prepared;
    const timeoutMs = step.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
    // globalStorageUri is <user data dir>/User/globalStorage/<extension id>.
    const userDataDir = dirname(dirname(dirname(this.ctx.ext.globalStorageUri.fsPath)));
    const container = this.containerName();
    const targets: Array<{ label: string; elapsedMs: number } & TargetResult> = [];
    try {
      for (const t of step.targets) {
        const t0 = performance.now();
        let r: TargetResult;
        if (t.kind === 'path') r = await scanPath(t.path, needles, toScanPathOptions(t.options, names));
        else if (t.kind === 'git') r = await scanGit(t.path, needles, timeoutMs);
        else if (t.kind === 'profile') r = await scanPath(join(userDataDir, ...t.dir.split('/')), needles, toScanPathOptions(t.options, names));
        else if (container === undefined && t.argv.some((a) => a.includes('{container}'))) {
          r = { bytes: 0, error: 'NoContainer', hits: zeroHits() };
        } else {
          const argv = t.argv.map((a) => a.split('{container}').join(container ?? ''));
          r = await scanCommand(argv, needles, { cwd: t.cwd, timeoutMs });
        }
        targets.push({ label: t.label, ...r, elapsedMs: Math.round(performance.now() - t0) });
      }
    } finally {
      wipeNeedles(needles);
    }
    const totalHits = targets.reduce((n, t) => n + hitTotal(t.hits), 0);
    const failedTargets = targets.filter((t) => t.error !== undefined).length;
    return { ok: totalHits === 0 && failedTargets === 0, needles: needles.length, ...summary, totalHits, failedTargets, targets };
  }

  // M3-B design 7: fixtures, terminal, tasks, tests, the debugger and host-side checks. Results hold booleans, counts
  // and line numbers; canaries go only into files, terminals, breakpoints and standard input.

  private async canaryFixture(lang: FixtureLang, dir: string): Promise<Result> {
    this.containerUri('.');
    const { canary } = await this.ensureCanary();
    const files = fixtureFiles(lang, dir, channelCanary(canary.content, 'test'), channelCanary(canary.content, 'terminal'));
    await vscode.workspace.fs.createDirectory(this.containerUri(dir));
    for (const f of files) await vscode.workspace.fs.writeFile(this.containerUri(f.path), Buffer.from(f.content, 'utf8'));
    return { ok: true, files: files.length };
  }

  /** The typed command holds `canaryTerminal`, and so does its output (echo, then the decoded file). */
  private async terminalCanary(cwd: string | undefined): Promise<Result> {
    const root = this.containerUri('.');
    const { canary } = await this.ensureCanary();
    const terminal = vscode.window.createTerminal({ name: 'sbuild-dev', cwd: cwd === undefined ? root : this.containerUri(cwd) });
    terminal.show(true);
    const pid = await withTimeout(terminal.processId, 30_000).catch(() => undefined);
    if (pid === undefined) return { ok: false, error: 'NoTerminalProcess' };
    terminal.sendText(`echo ${channelCanary(canary.content, 'terminal')}; base64 -d '${root.path}/${TERMINAL_CANARY_FILE}'`, true);
    await sleep(3_000);
    return { ok: true };
  }

  private async runTask(step: Extract<Step, { step: 'runTask' }>): Promise<Result> {
    this.containerUri('.');
    const t0 = performance.now();
    const task = (await vscode.tasks.fetchTasks()).find((t) => t.name === step.label && t.source === 'Workspace');
    if (task === undefined) return { ok: false, error: 'NoTask' };
    const same = (e: { execution: vscode.TaskExecution }) => e.execution.task.name === step.label && e.execution.task.source === 'Workspace';
    const disposables: vscode.Disposable[] = [];
    const outcome = new Promise<{ started: boolean; exitCode?: number }>((resolve) => {
      disposables.push(
        vscode.tasks.onDidStartTaskProcess((e) => {
          if (same(e) && step.detach === true) resolve({ started: true });
        }),
        vscode.tasks.onDidEndTaskProcess((e) => {
          if (same(e)) resolve({ started: true, exitCode: e.exitCode });
        }),
      );
    });
    try {
      await vscode.tasks.executeTask(task);
      const r = await withTimeout(outcome, step.timeoutMs);
      if (step.detach === true) return { ok: r.started, started: r.started, elapsedMs: msSince(t0) };
      return { ok: r.exitCode === 0, exitCode: r.exitCode ?? null, elapsedMs: msSince(t0) };
    } catch (err) {
      return { ok: false, error: errorName(err), elapsedMs: msSince(t0) };
    } finally {
      for (const d of disposables) d.dispose();
    }
  }

  /** `testing.runAll` returns when the run ends; results stay in the editor (no stable API reads them). */
  /**
   * Opens the Testing view first: some test controllers (Go, rust-analyzer) resolve their tests only when it is shown.
   * `testResultFiles` counts the run records the editor added to this workspace's storage (`testResults/`, M3-B S6).
   * `testing.runAll` runs only the tests the editor has found, so the step passes only when a new record holds a test
   * (M3-B Task 10: the first Rust and Go runs wrote records with no items). Only counts are read out of the records.
   */
  private async runTests(discoverMs: number, timeoutMs: number): Promise<Result> {
    this.containerUri('.');
    const storage = this.ctx.ext.storageUri;
    const resultsDir = storage === undefined ? undefined : join(dirname(storage.fsPath), 'testResults');
    const list = async (): Promise<string[]> => (resultsDir === undefined ? [] : await readdir(resultsDir).catch(() => []));
    const before = new Set(await list());
    await commandRan('workbench.view.testing.focus');
    void Promise.resolve(vscode.commands.executeCommand('testing.refreshTests')).catch(() => undefined);
    await sleep(discoverMs);
    const t0 = performance.now();
    try {
      await withTimeout(vscode.commands.executeCommand('testing.runAll'), timeoutMs);
      const elapsedMs = msSince(t0);
      // The editor writes the record shortly after the run ends. A record is read again until it parses and says the
      // run completed, so a file read while being written does not count (Grok review).
      const read = async (f: string) =>
        resultsDir === undefined ? undefined : testResultCounts(await readFile(join(resultsDir, f), 'utf8').then(JSON.parse).catch(() => undefined));
      const until = Date.now() + 15_000;
      let added: string[] = [];
      let records: Array<ReturnType<typeof testResultCounts>> = [];
      for (;;) {
        added = (await list()).filter((f) => !before.has(f));
        records = await Promise.all(added.filter((f) => f.endsWith('.json')).map(read));
        const settled = records.length > 0 && records.every((r) => r?.completed === true);
        if (settled || Date.now() >= until) break;
        await sleep(1_000);
      }
      let testItems = 0;
      let testsPassed = 0;
      let testsFailed = 0;
      let unreadableRecords = 0;
      for (const counts of records) {
        if (counts === undefined || !counts.completed) unreadableRecords += 1;
        else {
          testItems += counts.items;
          testsPassed += counts.passed;
          testsFailed += counts.failed;
        }
      }
      // A run passes only when a test reached an outcome; items alone can be parents or tests that never ran.
      return { ok: testsPassed + testsFailed > 0, elapsedMs, testResultFiles: added.length, testItems, testsPassed, testsFailed, unreadableRecords };
    } catch (err) {
      return { ok: false, error: errorName(err), elapsedMs: msSince(t0) };
    }
  }

  private containerFolder(): vscode.WorkspaceFolder {
    this.containerUri('.');
    const folder = this.folder();
    if (folder === undefined) throw named('NotInContainerWindow');
    return folder;
  }

  /**
   * Starts a launch configuration and waits until one of the sessions it started is stopped. The debug focus
   * (`activeStackItem`) is read instead of a debug adapter tracker: trackers only see adapters in this extension host,
   * and the language debuggers run in the container's.
   */
  private async startAndWaitStop(
    folder: vscode.WorkspaceFolder,
    config: string,
    deadline: number,
    started: readonly vscode.DebugSession[],
  ): Promise<{ session: vscode.DebugSession; threadId: number } | { error: string }> {
    const ok = await withTimeout(vscode.debug.startDebugging(folder, config), Math.max(1_000, deadline - Date.now()));
    if (!ok) return { error: 'NotStarted' };
    while (Date.now() < deadline) {
      // A frame means stopped; a focused thread may still be running (Grok review of PR #106).
      const item = vscode.debug.activeStackItem;
      if (item instanceof vscode.DebugStackFrame && started.some((s) => s.id === item.session.id)) {
        return { session: item.session, threadId: item.threadId };
      }
      await sleep(250);
    }
    return { error: 'NoStop' };
  }

  /** B1: stops at `file:line`, steps once to another line, then `variable` equals `expect` (compared in memory). */
  private async debugRun(step: Extract<Step, { step: 'debugRun' }>): Promise<Result> {
    const folder = this.containerFolder();
    const t0 = performance.now();
    const deadline = Date.now() + step.timeoutMs;
    const bp = new vscode.SourceBreakpoint(new vscode.Location(this.containerUri(step.file), new vscode.Position(step.line - 1, 0)));
    const started: vscode.DebugSession[] = [];
    const sub = vscode.debug.onDidStartDebugSession((s) => started.push(s));
    let keep = false;
    vscode.debug.addBreakpoints([bp]);
    try {
      const stop = await this.startAndWaitStop(folder, step.config, deadline, started);
      if ('error' in stop) return { ok: false, error: stop.error, elapsedMs: msSince(t0) };
      const first = await topFrame(stop.session, stop.threadId);
      if (first === undefined) return { ok: false, stopped: true, error: 'NoFrame', elapsedMs: msSince(t0) };
      const atBreakpoint = first.line === step.line && (first.path ?? '').endsWith(`/${step.file}`);
      const after = await stepOnce(stop.session, stop.threadId, first.line, deadline);
      const value = after === undefined ? { found: false, matches: false } : await variableEquals(stop.session, after.id, step.variable, step.expect);
      const ok = atBreakpoint && after !== undefined && value.matches;
      // Only a debuggee stopped where the step says stays stopped; anything else is cleaned up.
      keep = step.keepStopped === true && ok;
      return {
        ok,
        stopped: true,
        atBreakpoint,
        stoppedLine: first.line,
        lineAfterStep: after?.line ?? null,
        variableFound: value.found,
        valueMatches: value.matches,
        keptStopped: keep,
        elapsedMs: msSince(t0),
      };
    } catch (err) {
      return { ok: false, error: errorName(err), elapsedMs: msSince(t0) };
    } finally {
      sub.dispose();
      if (!keep) {
        vscode.debug.removeBreakpoints([bp]);
        await Promise.resolve(vscode.debug.stopDebugging()).catch(() => undefined);
      }
    }
  }

  /**
   * B3: `canaryDebug` as a breakpoint condition, a logpoint, a function breakpoint, a watch expression and a debug
   * console evaluation (DAP `evaluate`, context `repl`). The breakpoints and the watch stay: the editor keeps them in
   * its own records (D5), which the scan looks at. Typing into the console widget is not used: if focus were in a
   * source editor instead, the canary would land in a workspace file and its backup.
   */
  private async debugInputs(step: Extract<Step, { step: 'debugInputs' }>): Promise<Result> {
    const folder = this.containerFolder();
    const { canary } = await this.ensureCanary();
    const value = channelCanary(canary.content, 'debug');
    const uri = this.containerUri(step.file);
    const at = (line: number) => new vscode.Location(uri, new vscode.Position(line - 1, 0));
    const t0 = performance.now();
    const deadline = Date.now() + step.timeoutMs;
    const started: vscode.DebugSession[] = [];
    const sub = vscode.debug.onDidStartDebugSession((s) => started.push(s));
    const ended = new Set<string>();
    const subEnd = vscode.debug.onDidTerminateDebugSession((s) => ended.add(s.id));
    vscode.debug.addBreakpoints([
      new vscode.SourceBreakpoint(at(step.line), true, `"${value}" != ""`),
      new vscode.SourceBreakpoint(at(step.line + 1), true, undefined, undefined, value),
      new vscode.FunctionBreakpoint(value),
    ]);
    try {
      const stop = await this.startAndWaitStop(folder, step.config, deadline, started);
      if ('error' in stop) return { ok: false, error: stop.error, breakpoints: 3, elapsedMs: msSince(t0) };
      const watchAdded = await commandRan('debug.addToWatchExpressions', { variable: { evaluateName: value } });
      const frame = await topFrame(stop.session, stop.threadId).catch(() => undefined);
      // An adapter error (the canary is not a defined name) still means the input reached the adapter; a gone session
      // or a timeout does not.
      const evaluated = await withTimeout(stop.session.customRequest('evaluate', { expression: value, frameId: frame?.id, context: 'repl' }), 10_000).then(
        () => !ended.has(stop.session.id),
        (err: unknown) => !(err instanceof Error && err.message === 'timed out') && !ended.has(stop.session.id),
      );
      return { ok: watchAdded && evaluated, stopped: true, breakpoints: 3, watchAdded, evaluated, elapsedMs: msSince(t0) };
    } catch (err) {
      return { ok: false, error: errorName(err), elapsedMs: msSince(t0) };
    } finally {
      sub.dispose();
      subEnd.dispose();
      await Promise.resolve(vscode.debug.stopDebugging()).catch(() => undefined);
    }
  }

  /** The value goes to standard input only. Output is discarded; the exit code is the verdict. */
  private async containerCheck(step: Extract<Step, { step: 'containerCheck' }>): Promise<Result> {
    const name = this.containerName();
    if (name === undefined) return { ok: false, label: step.label, error: 'NoContainer' };
    const input = step.stdin === undefined ? undefined : await this.stdinBytes(step.stdin);
    if (step.stdin !== undefined && input === undefined) return { ok: false, label: step.label, error: 'NoValue' };
    const t0 = performance.now();
    try {
      const exitCode = await exitCodeOf(['docker', 'exec', '-i', name, ...step.argv], input, step.timeoutMs ?? CHECK_TIMEOUT_MS);
      return { ok: exitCode === step.expectExit, label: step.label, exitCode, elapsedMs: msSince(t0) };
    } finally {
      input?.fill(0);
    }
  }

  /** One value per line, so `grep -F -f -` reads each as a fixed pattern. */
  private async stdinBytes(kind: CheckStdin): Promise<Buffer | undefined> {
    if (kind === 'gitEmail') {
      const r = await captureOutput(['git', 'config', '--global', 'user.email'], 10_000);
      const email = r.code === 0 ? r.stdout.trim() : '';
      return email === '' ? undefined : Buffer.from(`${email}\n`, 'utf8');
    }
    const canary = await this.storedCanary();
    if (canary === undefined) return undefined;
    if (kind === 'canary') return Buffer.from(`${canary.name}\n${canary.content}\n`, 'utf8');
    return Buffer.from(`${channelCanary(canary.content, CHANNEL_OF[kind])}\n`, 'utf8');
  }

  /**
   * B2, from the host: the forwarded port answers on 127.0.0.1 and on no other IPv4 address of this PC, and docker
   * publishes nothing. The editor's own forwarding is waited for first; `asExternalUri` asks for one after that.
   */
  private async portCheck(port: number, timeoutMs: number): Promise<Result> {
    const name = this.containerName();
    if (name === undefined) return { ok: false, error: 'NoContainer' };
    const deadline = Date.now() + timeoutMs;
    const reach = async (p: number, until: number) => {
      while (Date.now() < until) {
        if (await canConnect('127.0.0.1', p, 2_000)) return true;
        await sleep(1_000);
      }
      return false;
    };
    let localPort = port;
    let localhost = await reach(port, Math.min(deadline, Date.now() + AUTO_FORWARD_WAIT_MS));
    const autoForwarded = localhost;
    if (!localhost) {
      const external = await withTimeout(vscode.env.asExternalUri(vscode.Uri.parse(`http://localhost:${port}/`)), Math.max(1_000, deadline - Date.now())).catch(
        () => undefined,
      );
      const parsed = external === undefined ? undefined : forwardedPort(external.toString(true));
      if (parsed !== undefined) {
        localPort = parsed;
        localhost = await reach(localPort, deadline);
      }
    }
    const lan = lanIPv4();
    let lanReachable = 0;
    for (const address of lan) if (await canConnect(address, localPort, 2_000)) lanReachable += 1;
    const r = await captureOutput(['docker', 'inspect', '--format', '{{json .HostConfig.PortBindings}}\n{{json .NetworkSettings.Ports}}', name], 20_000);
    const [hostConfig, network] = r.code === 0 ? r.stdout.trim().split('\n') : [];
    const hostBindings = boundPortCount(hostConfig);
    const publishedPorts = boundPortCount(network);
    return {
      ok: localhost && lanReachable === 0 && hostBindings === 0 && publishedPorts === 0,
      localhost,
      autoForwarded,
      samePort: localPort === port,
      lanAddresses: lan.length,
      lanReachable,
      hostBindings: hostBindings ?? null,
      publishedPorts: publishedPorts ?? null,
    };
  }

  /** B7: the size of the `/workspace` tmpfs as the container sees it. */
  private async workspaceBytes(expect: number): Promise<Result> {
    const name = this.containerName();
    if (name === undefined) return { ok: false, error: 'NoContainer' };
    const r = await captureOutput(['docker', 'exec', name, 'df', '-B1', '--output=size', '/workspace'], 20_000);
    const bytes = r.code === 0 ? parseDfSize(r.stdout) : undefined;
    return { ok: bytes === expect, bytes: bytes ?? null };
  }

  private async probe(): Promise<Result> {
    const commands = await vscode.commands.getCommands(true);
    const sbuildCommands = Object.fromEntries(SBUILD_COMMANDS.map((c) => [c, commands.includes(c)]));
    const out: Result = {
      ok: true,
      window: this.window,
      remoteName: vscode.env.remoteName ?? 'local',
      uriScheme: vscode.env.uriScheme,
      trusted: vscode.workspace.isTrusted,
      sbuildCommands,
      workspaceExtension: extensionInfo(WS_EXTENSION_ID),
      languageExtensions: Object.fromEntries(LANGUAGE_EXTENSIONS.map((id) => [id, extensionInfo(id)])),
      settings: {
        'files.autoSave': inspectSetting('files', 'autoSave'),
        'files.autoSaveDelay': inspectSetting('files', 'autoSaveDelay'),
        'workbench.localHistory.enabled': inspectSetting('workbench.localHistory', 'enabled'),
        'files.hotExit': inspectSetting('files', 'hotExit'),
      },
      editors: {
        tabs: vscode.window.tabGroups.all.reduce((n, g) => n + g.tabs.length, 0),
        dirtyTabs: vscode.window.tabGroups.all.reduce((n, g) => n + g.tabs.filter((t) => t.isDirty).length, 0),
        untitledDocs: vscode.workspace.textDocuments.filter((d) => d.isUntitled).length,
      },
    };
    if (this.window === 'container') {
      out.wsCommands = { version: commands.includes(WS.version), ping: commands.includes(WS.ping) };
      try {
        const v = await withTimeout(vscode.commands.executeCommand<unknown>(WS.version), WS_CALL_TIMEOUT_MS);
        out.wsVersion = typeof v === 'string' && SAFE_VERSION.test(v) ? v : 'n/a';
      } catch (err) {
        out.wsVersionError = errorName(err);
      }
      try {
        out.wsPing = summarizePing(await withTimeout(vscode.commands.executeCommand<PingResult>(WS.ping), WS_CALL_TIMEOUT_MS));
      } catch (err) {
        out.wsPingError = errorName(err);
      }
    }
    return out;
  }

  private async stateCheck(): Promise<Result> {
    const keys = this.state.keys();
    const counts = countStateFamilies(keys);
    const noticeReasons = keys
      .filter((k) => stateFamilyOf(k) === 'notice')
      .map((k) => noticeReasonValue(this.state.get(k)))
      .sort();
    let tokenPresent: boolean | undefined;
    try {
      if (this.window === 'container') {
        const record = this.activeRecordHere();
        if (record !== undefined) tokenPresent = (await this.ctx.tokens.get(record.projectId, record.cloneId)) !== undefined;
      } else {
        const root = localRoot();
        const config = root === undefined ? undefined : await readSbuildConfig(root);
        if (config?.projectId !== undefined && config.cloneId !== undefined) {
          tokenPresent = (await this.ctx.tokens.get(config.projectId, config.cloneId)) !== undefined;
        }
      }
    } catch {
      tokenPresent = undefined;
    }
    return { ok: true, window: this.window, counts, noticeReasons, tokenPresent };
  }

  private async conditionMet(c: Condition): Promise<boolean> {
    switch (c.kind) {
      case 'remoteName':
        return this.window === c.equals;
      case 'stateCount':
        return countStateFamilies(this.state.keys())[c.family] === c.count;
      case 'command':
        return (await vscode.commands.getCommands(true)).includes(c.id);
      case 'wsEngineRunning': {
        // The engine answers "not stopped" while WS.start is still loading; wait for WS.start itself.
        if (!this.workspaceStarted) return false;
        if (!(await vscode.commands.getCommands(true)).includes(WS.ping)) return false;
        const r = await withTimeout(vscode.commands.executeCommand<PingResult>(WS.ping), WS_CALL_TIMEOUT_MS).catch(() => undefined);
        return r !== undefined && r.engineStopped === false;
      }
      case 'fileSha256': {
        const data = await vscode.workspace.fs.readFile(this.containerUri(c.path)).then(undefined, () => undefined);
        return data !== undefined && sha256(Buffer.from(data)) === c.sha256;
      }
      case 'fileMatchesCanary': {
        const canary = await this.requireCanary();
        const rel = 'dir' in c ? `${c.dir}/${canary.name}` : c.path;
        const data = await vscode.workspace.fs.readFile(this.containerUri(rel)).then(undefined, () => undefined);
        return data !== undefined && Buffer.from(data).equals(Buffer.from(canary.content, 'utf8'));
      }
      case 'docMatchesDisk': {
        const uri = this.containerUri(c.path);
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
        if (doc === undefined || doc.isDirty) return false;
        const disk = await vscode.workspace.fs.readFile(uri).then(undefined, () => undefined);
        return disk !== undefined && sha256(doc.getText()) === sha256(Buffer.from(disk));
      }
      case 'messageShown':
        return this.shown.has(c.id);
    }
  }

  private async runCommand(id: DevCommandId, accountName: string | undefined): Promise<Result> {
    if (accountName !== undefined && this.current !== undefined) {
      this.current.account = { name: accountName, value: await this.loadAccount(accountName) };
    }
    await vscode.commands.executeCommand(id);
    return { ok: !this.errorShown(), id };
  }

  /** `git ls-files -z` of the host clone. Paths are not logged. A failing git is `GitFailed`. */
  private async repoVersions(): Promise<Result> {
    this.containerUri('.');
    const record = this.activeRecordHere();
    if (record === undefined) return { ok: false, error: 'NoSession' };
    let listed: string[];
    try {
      listed = await gitListedFiles(record.clonePath);
    } catch {
      return { ok: false, error: 'GitFailed' };
    }
    const rows = [];
    for (const rel of listed) {
      const full = safeCloneFile(record.clonePath, rel);
      const header = full === undefined ? undefined : await headerVersion(full).catch(() => undefined);
      rows.push({
        plain: pathHasPlainSegment(rel),
        version: header?.dekVersion,
        otherProject: header !== undefined && header.projectId !== record.projectId,
      });
    }
    return { ok: true, ...summarizeRepoVersions(rows) };
  }

  private async openFile(rel: string): Promise<Result> {
    const doc = await vscode.workspace.openTextDocument(this.containerUri(rel));
    await vscode.window.showTextDocument(doc, { preview: false });
    return { ok: true, open: !doc.isClosed, dirty: doc.isDirty };
  }

  private async treeDigestStep(root: 'importSource' | 'workspace', exclude: readonly string[]): Promise<Result> {
    let entries: TreeEntry[];
    try {
      entries = root === 'workspace' ? await this.workspaceTree(exclude) : await this.importTree(exclude);
    } catch (err) {
      if (errorName(err) === 'NotInContainerWindow' || errorName(err) === 'NoImportSource') throw err;
      return { ok: false, error: 'WalkFailed' };
    }
    return { ok: true, root, ...treeDigest(entries) };
  }

  private async importTree(exclude: readonly string[]): Promise<TreeEntry[]> {
    const source = this.queue.importSource;
    if (source === undefined) throw named('NoImportSource');
    const out: TreeEntry[] = [];
    await walkHostTree(source, '', exclude, out);
    return out;
  }

  private async workspaceTree(exclude: readonly string[]): Promise<TreeEntry[]> {
    const out: TreeEntry[] = [];
    await this.walkWorkspace(this.containerUri('.'), '', exclude, out);
    return out;
  }

  private async walkWorkspace(dir: vscode.Uri, prefix: string, exclude: readonly string[], out: TreeEntry[]): Promise<void> {
    for (const [name, type] of await vscode.workspace.fs.readDirectory(dir)) {
      if ((type & vscode.FileType.SymbolicLink) !== 0) continue;
      const rel = (prefix === '' ? name : `${prefix}/${name}`).normalize('NFC');
      if (excludedBy(rel, exclude)) continue;
      const uri = vscode.Uri.joinPath(dir, name);
      if ((type & vscode.FileType.Directory) !== 0) await this.walkWorkspace(uri, rel, exclude, out);
      else if ((type & vscode.FileType.File) !== 0) {
        const data = Buffer.from(await vscode.workspace.fs.readFile(uri));
        out.push({ path: rel, size: data.length, sha256: sha256(data) });
      }
    }
  }

  private async waitFor(c: Condition, timeoutMs: number, pollMs: number): Promise<Result> {
    const t0 = performance.now();
    let polls = 0;
    for (;;) {
      polls += 1;
      if (await this.conditionMet(c)) return { ok: true, condition: c.kind, polls, elapsedMs: Math.round(performance.now() - t0) };
      if (performance.now() - t0 >= timeoutMs) {
        return { ok: false, error: 'Timeout', condition: c.kind, polls, elapsedMs: Math.round(performance.now() - t0) };
      }
      await sleep(pollMs);
    }
  }
}

/** Installs the scripted prompter and starts the queue in the background. No-op without both env vars. */
/** `endSession` ends this container window's session; it becomes `ctx.devEndSession`. */
export async function installDevHarness(ctx: UiContext, endSession: (reason: EndSessionReason) => Promise<void>): Promise<void> {
  const script = process.env.SBUILD_DEV_SCRIPT;
  const logFile = process.env.SBUILD_DEV_LOG;
  if (!script || !logFile) return;
  const log = new DevLog(logFile);
  let queue: Queue;
  try {
    queue = parseQueue(parseJsonText(await readFile(script, 'utf8')));
  } catch (err) {
    await log.write({ type: 'queueInvalid', ...errorFields(err) });
    return;
  }
  const harness = new Harness(ctx, queue, log);
  ctx.prompts = harness.prompter;
  if (process.env.SBUILD_LAYER2 === '1') {
    // Counts only. The extension-host measurement reads the same collector endSession sends to the container.
    ctx.ext.subscriptions.push(
      vscode.commands.registerCommand('sbuild.layer2.untitled', () => {
        const drafts = untitledDrafts();
        return {
          count: drafts.length,
          namesOk: drafts.every((d) => d.name === 'Untitled' || /^Untitled-\d{1,6}$/.test(d.name)),
        };
      }),
    );
  }
  ctx.onWorkspaceStarted = () => harness.markWorkspaceStarted();
  ctx.devEndSession = endSession;
  ctx.log('dev harness active');
  void harness.run().catch((err) => log.write({ type: 'harnessFailed', ...errorFields(err) }));
}
