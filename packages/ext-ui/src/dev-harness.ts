// Dev build only (esbuild.mjs --dev). Drives the sbuild-ui commands from a step queue and answers their
// prompts from it, so Task 5 Step 6 and Task 6 can be measured without a person at the keyboard.
// Active only when SBUILD_DEV_SCRIPT (queue JSON) and SBUILD_DEV_LOG (result JSONL) are set.
// Logs carry step names, times, outcomes, counts and hashes only: never absolute paths, contents, tokens,
// keys, canary values, e-mail addresses, passwords or OTPs. secretScan may add skipped counts and redacted
// relative hit locations (the canary name is already replaced there).
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { appendFile, lstat, mkdir, open, readFile, readdir, realpath, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HEADER_LENGTH, TAG_LENGTH, encryptPath, isEncrypted, parseHeader, zeroize } from '@sbuild/crypto';
import { ApiError, NetworkError, ServerClient } from '@sbuild/edit-client';
import { type HistorySummary, UI_GIT, UI_REPO, WS, WS_EXTENSION_ID, isEncryptedName, type PingResult } from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import { ATTACHED_CONTAINER, containerName, containerNameFromAuthority, hostDataDirs, reloadCanceled } from './container.js';
import { GIT_EMPTY_HOOKS } from './container-window.js';
import { untitledDrafts } from './end-session.js';
import { valueEquals, variableEquals } from './dev-debug.js';
import { formatLogLine, stepRecord } from './dev-log.js';
import {
  commitPlantThere,
  lockIndexFile,
  plantPlainFileIn,
  plantedCommitHooks,
  removeCommitPlant,
  unlockIndexFile,
  unplantPlainFileIn,
  writeCommitPlant,
} from './dev-plant.js';
import { httpGetBody, portCheckOk, waitForBody } from './dev-port.js';
import { countSearchResults } from './dev-search.js';
import { STATE_SETTLE, holdsFor, stopToJudge, unchanged } from './dev-settle.js';
import { withExtVolume } from './dev-volume.js';
import {
  bytesNeedles,
  hostProgram,
  scanCommand,
  scanGit,
  scanPath,
  scanVerdict,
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
  UI_GIT_PLAIN_NAME,
  UI_GIT_STALE_MESSAGE,
  commitObjectFacts,
  commitPlant,
  commitStepMessage,
  commitStepResult,
  m11MessageCanary,
  nulPaths,
  uiGitCallResult,
  writeStepArgs,
  writeStepResult,
  DONE_KEY,
  PENDING_KEY,
  PLANT_ATTRIBUTES,
  PLANT_SIGNATURE,
  PROGRESS_KEY,
  QueueError,
  TERMINAL_CANARY_FILE,
  boundPortCount,
  buttonLabel,
  channelCanary,
  countConflictMarkers,
  fixtureFiles,
  gitActionResult,
  gitBlobId,
  cloneHooksFolder,
  harnessGitEnv,
  HOST_CHECK_TIMEOUT_MS,
  insideFolder,
  markerCheckResult,
  m4DerivedCanary,
  m9DerivedCanary,
  HISTORY_PATH_SEARCH,
  HISTORY_PLANT_ATTRIBUTES,
  HISTORY_PLANT_SIGNATURE,
  historyPlant,
  historyMatches,
  readHistorySummary,
  parseCachedRaw,
  plantCommands,
  HOLD_POLL_MS,
  holdPoll,
  holdStart,
  holdVerdict,
  readGitSummary,
  summaryMatches,
  forwardedPort,
  parseDfSize,
  countHostFiles,
  countStateFamilies,
  excludedBy,
  isCopyOf,
  lookupAnswer,
  expectedStopOpens,
  startStepResult,
  switchesWindow,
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
  type GitSummaryCounts,
  type GitSummaryExpect,
  type HostDataDir,
  type M4Channel,
  type PathScanOptions,
  type Queue,
  JUNCTION_NAME,
  repoApplyVerdict,
  type Step,
  type TreeEntry,
  type WindowKind,
} from './dev-queue.js';
import type { UiContext } from './extension.js';
import { type GitContext, openGitContext, runGit } from './host-git.js';
import { localRoot } from './local-window.js';
import type { EndSessionReason } from './notices.js';
import { SECRET_INPUT_IDS, isButtonPrompt, type InputId, type MessageId, type PickFolderId, type PickId } from './prompt-ids.js';
import type { Prompter, Severity } from './prompts.js';
import { readSbuildConfig } from './repo.js';
import { activeKey, parseActiveRecord } from './state-keys.js';
import { base32Decode, hotp, planTotpStep } from './totp.js';

const SBUILD_COMMANDS = ['sbuild.connect', 'sbuild.startEditing', 'sbuild.stopEditing', 'sbuild.logout', 'sbuild.rekey', 'sbuild.importCode'];
const LANGUAGE_EXTENSIONS = ['golang.go', 'detachhead.basedpyright', 'rust-lang.rust-analyzer', 'vitest.explorer', 'llvm-vs-code-extensions.vscode-clangd', 'redhat.java', 'muhammad-sammy.csharp'];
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
/** M4: the workspace extension's virtual document scheme (git-scm-rules.ts `GIT_SCHEME`). */
const GIT_SCHEME = 'sbuild-git';
/** A `hostGit` step (a push or a pull to the local bare repository) may take this long. */
const HOST_GIT_TIMEOUT_MS = 5 * 60_000;
const GIT_POLL_MS = 1_000;
/** `diff --cached --raw` of a whole clone, staged entries only. */
const CACHED_RAW_MAX_BUFFER = 64 * 1024 * 1024;
const MARKER_KINDS = ['fsmonitor', 'clean', 'post-index-change'] as const;
const M4_CONTENT_CHANNELS = ['head', 'ours', 'theirs'] as const;
/** M9: the scan values of the `historyCanary` channels. */
const M9_SCAN_VALUES = [
  ['m9CanarySubject', 'subject'],
  ['m9CanaryEmail', 'email'],
  ['m9CanaryRef', 'ref'],
] as const;

/**
 * Every git this harness starts gets `harnessGitEnv`: a launching shell's `GIT_DIR` and the like would otherwise send
 * `git -C <clone>` to another repository (Grok review of PR #127). Other commands keep the process environment.
 */
function spawnEnv(argv: readonly string[]): { env?: NodeJS.ProcessEnv } {
  return argv[0] === 'git' ? { env: harnessGitEnv(process.env) } : {};
}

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
  /** The session a stop in a container window ends; the window that resumes the step judges it (stopToJudge). */
  container?: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** The scheme of an unsaved search editor's text model (VS Code's search editor). */
const SEARCH_EDITOR_SCHEME = 'search-editor';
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
  const file = hostProgram('git');
  if (file === undefined) return Promise.reject(named('GitFailed'));
  return new Promise((resolve, reject) => {
    const child = spawn(file, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd, env: harnessGitEnv(process.env) });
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
  const file = hostProgram(argv[0] as string);
  if (file === undefined) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = spawn(file, argv.slice(1), { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], ...spawnEnv(argv) });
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
  const file = hostProgram(argv[0] as string);
  if (file === undefined) return Promise.resolve({ code: null, stdout: '' });
  return new Promise((resolve) => {
    const child = spawn(file, argv.slice(1), { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], ...spawnEnv(argv) });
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

/** URI scheme for a log: the known ones, else `other` (a scheme is not a path, but keep the vocabulary closed). */
function schemeLabel(uri: vscode.Uri): string {
  return ['file', 'vscode-remote', 'sbuild-git', 'untitled', 'git'].includes(uri.scheme) ? uri.scheme : 'other';
}

/** M9: the history command `historyOpenCommit` calls (ext-workspace `HISTORY_COMMANDS.openCommit`). */
const HISTORY_OPEN_COMMIT = 'sbuild.history.openCommit';
/** M9: how every product line of a `sbuild-git:` document starts (failure, reopen, key wait; ext-workspace `viewText`). */
const PRODUCT_LINE = '(SchrodingerBuild:';
/** M9: a history document's query, `h.<commit>.<blob>` (ext-workspace `historyQuery`). */
const HISTORY_QUERY = /^h\.[0-9a-f]{40,64}\.[0-9a-f]{40,64}$/;
/** M9: how long `historyOpen` with `path` waits for one index's tab before it takes the list as ended. */
const PATH_SEARCH_WAIT_MS = 5_000;
/** How long a tab opened again with `preview: false` may take to stop being a preview. */
const KEEP_TAB_WAIT_MS = 2_000;

const isHistoryDoc = (uri: vscode.Uri): boolean => uri.scheme === GIT_SCHEME && HISTORY_QUERY.test(uri.query);

function allTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all.flatMap((g) => [...g.tabs]);
}

/**
 * The (original, modified) pairs of a multi-diff tab. `TabInputTextMultiDiff` (`textDiffs`) is newer than the API
 * types this package builds against (1.125), so it is read by shape.
 */
function multiDiffSides(input: unknown): Array<[vscode.Uri, vscode.Uri]> | undefined {
  const diffs = (input as { textDiffs?: unknown } | undefined)?.textDiffs;
  if (!Array.isArray(diffs)) return undefined;
  const out: Array<[vscode.Uri, vscode.Uri]> = [];
  for (const d of diffs) {
    const { original, modified } = (d ?? {}) as { original?: unknown; modified?: unknown };
    if (original instanceof vscode.Uri && modified instanceof vscode.Uri) out.push([original, modified]);
  }
  return out;
}

/** Closes the clean tabs (text, comparison, multi-diff) that show a `sbuild-git:` document. */
async function closeGitDocTabs(): Promise<void> {
  for (const tab of allTabs()) {
    if (tab.isDirty || !tabUris(tab.input).some((u) => u.scheme === GIT_SCHEME)) continue;
    await withTimeout(vscode.window.tabGroups.close(tab, true), 10_000).catch(() => false);
  }
}

/** The open tab that shows exactly these sides, read again from the tab model (a stale object does not say). */
function tabShowing(sides: readonly vscode.Uri[]): vscode.Tab | undefined {
  const want = sides.map((u) => u.toString());
  return allTabs().find((tab) => {
    const uris = tabUris(tab.input).map((u) => u.toString());
    return uris.length === want.length && uris.every((u, i) => u === want[i]);
  });
}

/**
 * Makes the tab that shows these sides a kept (not preview) tab, as a user does by double-clicking it: the same pair
 * opened again with `preview: false` in that tab's group. Not `workbench.action.keepEditor`: it acts on the active
 * editor, and Cursor's container window had an empty active group while the comparison opened in another one (M4,
 * Cursor Bugbot on PR #242). Returns a code for the log: kept, notPreview, noTab, openFailed, stillPreview.
 */
async function keepTab(sides: readonly vscode.Uri[]): Promise<string> {
  const t0 = performance.now();
  let tab = tabShowing(sides);
  if (tab === undefined) return 'noTab';
  if (!tab.isPreview) return 'notPreview';
  const options: vscode.TextDocumentShowOptions = { preview: false, preserveFocus: false, viewColumn: tab.group.viewColumn };
  try {
    if (sides.length === 2) await withTimeout(vscode.commands.executeCommand('vscode.diff', sides[0], sides[1], tab.label, options), 10_000);
    else await withTimeout(vscode.window.showTextDocument(sides[0], options), 10_000);
  } catch {
    return 'openFailed';
  }
  while (tab !== undefined && tab.isPreview && performance.now() - t0 < KEEP_TAB_WAIT_MS) {
    await sleep(100);
    tab = tabShowing(sides);
  }
  return tab === undefined ? 'noTab' : tab.isPreview ? 'stillPreview' : 'kept';
}

/** Every document URI a tab shows. */
function tabUris(input: unknown): vscode.Uri[] {
  if (input instanceof vscode.TabInputTextDiff) return [input.original, input.modified];
  if (input instanceof vscode.TabInputText) return [input.uri];
  return (multiDiffSides(input) ?? []).flat();
}

/**
 * The sides of the tab a history command opened or brought forward, from the tab events during the call: the last
 * opened tab of the kind with a `sbuild-git:` side, else the one of the changed tabs that is active (the command showed
 * a tab that was already open). Undefined until there is one.
 */
function historyTabSides(events: ReadonlyArray<{ tab: vscode.Tab; opened: boolean }>, want: 'diff' | 'text'): { sides: vscode.Uri[]; opened?: vscode.Tab } | undefined {
  const sidesOf = (tab: vscode.Tab): vscode.Uri[] | undefined => {
    const input = tab.input;
    const uris = want === 'diff' ? (input instanceof vscode.TabInputTextDiff ? [input.original, input.modified] : undefined) : input instanceof vscode.TabInputText ? [input.uri] : undefined;
    return uris?.some((u) => u.scheme === GIT_SCHEME) ? uris : undefined;
  };
  const opened = events.filter((e) => e.opened && sidesOf(e.tab) !== undefined);
  const last = opened[opened.length - 1]?.tab;
  if (last !== undefined) return { sides: sidesOf(last) as vscode.Uri[], opened: last };
  const active = events.find((e) => !e.opened && e.tab.isActive && sidesOf(e.tab) !== undefined);
  return active === undefined ? undefined : { sides: sidesOf(active.tab) as vscode.Uri[] };
}

/** A history summary's log fields: counts and codes; `runs` itself only when short. */
function historyLogFields(summary: HistorySummary | undefined): Record<string, unknown> {
  if (summary === undefined) return {};
  const { blame, ...counts } = summary;
  if (blame === undefined) return counts;
  const { runs, ...rest } = blame;
  return { ...counts, blame: { ...rest, runCount: runs.length, ...(runs.length <= 40 ? { runs } : {}) } };
}

function tabKind(input: unknown): string {
  if (input instanceof vscode.TabInputTextDiff) return 'diff';
  if (input instanceof vscode.TabInputText) return 'text';
  if (multiDiffSides(input) !== undefined) return 'multiDiff';
  if (input === undefined) return 'none';
  return 'other';
}

/**
 * Comparison tabs whose `side` (`head`, `ours`: left; `theirs`: right) is a `sbuild-git:` document, in every group.
 * `key` is in memory only (it holds plaintext paths); `active` is the active tab of the active group.
 */
/** M10: plain (not diff) tabs of `uri`, in every group. */
function plainTabs(uri: vscode.Uri): number {
  const key = uri.toString();
  return allTabs().filter((t) => t.input instanceof vscode.TabInputText && t.input.uri.toString() === key).length;
}

function gitDiffTabs(side: 'head' | 'ours' | 'theirs' | 'index'): Array<{ key: string; side: vscode.Uri; active: boolean }> {
  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const out: Array<{ key: string; side: vscode.Uri; active: boolean }> = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (!(input instanceof vscode.TabInputTextDiff)) continue;
      // `theirs` and M11 `index` are the right side; `head` and `ours` the left.
      const uri = side === 'theirs' || side === 'index' ? input.modified : input.original;
      if (uri.scheme !== GIT_SCHEME) continue;
      out.push({ key: `${input.original.toString()}\n${input.modified.toString()}`, side: uri, active: tab === activeTab });
    }
  }
  return out;
}

/** What the tabs look like when a comparison was not found: kinds and URI schemes only. */
function tabShapes(): Record<string, unknown> {
  const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
  const active = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  const diffs = tabs.map((t) => t.input).filter((i): i is vscode.TabInputTextDiff => i instanceof vscode.TabInputTextDiff);
  return {
    tabs: tabs.length,
    activeTab: tabKind(active),
    activeSchemes: active instanceof vscode.TabInputTextDiff ? [schemeLabel(active.original), schemeLabel(active.modified)] : active instanceof vscode.TabInputText ? [schemeLabel(active.uri)] : [],
    diffTabs: diffs.length,
    diffSchemes: diffs.map((d) => `${schemeLabel(d.original)}+${schemeLabel(d.modified)}`),
    gitDocs: vscode.workspace.textDocuments.filter((d) => d.uri.scheme === GIT_SCHEME).length,
  };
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

/** The frame is at 1-based `line` of the workspace file `file`. */
function atLine(frame: TopFrame, file: string, line: number): boolean {
  return frame.line === line && (frame.path ?? '').endsWith(`/${file}`);
}

interface Stopped {
  session: vscode.DebugSession;
  threadId: number;
}

/**
 * Waits until the debug focus (`activeStackItem`) is a frame of one of `started`. The focus is read instead of a debug
 * adapter tracker: trackers only see adapters in this extension host, and the language debuggers run in the
 * container's. A frame means stopped; a focused thread may still be running (Grok review of PR #106).
 */
async function waitStop(deadline: number, started: readonly vscode.DebugSession[]): Promise<Stopped | undefined> {
  while (Date.now() < deadline) {
    const item = vscode.debug.activeStackItem;
    if (item instanceof vscode.DebugStackFrame && started.some((s) => s.id === item.session.id)) {
      return { session: item.session, threadId: item.threadId };
    }
    await sleep(250);
  }
  return undefined;
}

/** `topFrame` within the step's deadline (at least a second), so an adapter that never answers cannot hold the step. */
function topFrameBy(stop: Stopped, deadline: number): Promise<TopFrame | undefined> {
  return withTimeout(topFrame(stop.session, stop.threadId), Math.max(1_000, deadline - Date.now()));
}

/** M8: with `debugType`, whether the stopped session is of that type. Only the boolean is logged. */
function sessionType(session: vscode.DebugSession, debugType: string | undefined): { sessionTypeMatches?: boolean } {
  return debugType === undefined ? {} : { sessionTypeMatches: session.type === debugType };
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
  /** M10: the status (`seq`) of the last summary a `gitSummary` step read in this window, for `newer`. */
  private lastGitSeq: number | undefined;

  constructor(
    private readonly ctx: UiContext,
    private readonly queue: Queue,
    private readonly log: DevLog,
    /** M4 E6: where the planted commands leave their markers (`<driver work folder>/m4-marker`). */
    private readonly markerDir: string,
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
    // The product records this answer at once, and the harness has just written its progress: not within that echo.
    if (id === 'serverConfirm') await holdsFor(unchanged(() => this.stateSnapshot()), STATE_SETTLE);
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

  /** The whole global state, compared in memory only (session records and harness keys; never logged). */
  private stateSnapshot(): string {
    return JSON.stringify([...this.state.keys()].sort().map((key) => [key, this.state.get(key)]));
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
    return switchesWindow(step, this.window, this.queue.defaults);
  }

  async run(): Promise<void> {
    const { runId, steps } = this.queue;
    await this.log.write({ type: 'activate', runId, window: this.window, trusted: vscode.workspace.isTrusted });
    // The product writes the global state as a window opens (the end notice, the detach time), and the editor can echo
    // an older state back for a few hundred ms after (state-batch.ts). A harness write then stores that older state:
    // after a resumed stopEditing on VS Code 1.144.0 the cleared `pending` came back and was stored with `done`
    // (follow-up e2e, 2026-12-06). Read and write only once the state stopped changing.
    const settleStart = performance.now();
    const quiet = await holdsFor(unchanged(() => this.stateSnapshot()), STATE_SETTLE);
    await this.log.write({ type: 'stateSettle', window: this.window, quiet, waitedMs: Math.round(performance.now() - settleStart) });
    const done = this.state.get<{ runId?: unknown }>(DONE_KEY);
    if (done?.runId === runId) {
      await this.log.write({ type: 'alreadyDone', runId });
      return;
    }

    const pending = this.state.get<Pending>(PENDING_KEY);
    const resumedFrom = pending?.runId === runId ? pending.index : undefined;
    if (pending?.runId === runId) {
      await this.state.update(PENDING_KEY, undefined);
      // A stop is judged again here, from the stored state: the old window's extension host can go away while it waits
      // for the record to stay gone (dev-settle.ts).
      const container = stopToJudge(pending);
      const stopped =
        container === undefined || (await holdsFor(() => parseActiveRecord(this.state.get(activeKey(container))) === undefined, STATE_SETTLE));
      await this.log.write({
        type: 'step',
        index: pending.index,
        step: pending.step,
        ok: stopped,
        ...(stopped ? {} : { error: 'NotStopped' }),
        phase: 'resumed',
        window: this.window,
        elapsedMs: Date.now() - pending.startedAt,
      });
      if (!stopped && steps[pending.index]?.continueOnFail !== true) {
        await this.finish(false, pending.index);
        return;
      }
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
        const container = step.step === 'stopEditing' || step.step === 'endNow' ? this.containerName() : undefined;
        const p: Pending = { runId, index: i, step: step.step, startedAt, ...(container !== undefined ? { container } : {}) };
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

      await this.log.write(stepRecord({ index: i, step: step.step, durationMs, messages }, result));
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

  /**
   * After the end flow: whether this window's session record stays gone (dev-settle.ts). A single read once judged a
   * normally ended session not stopped (M4 e2e, VS Code 1.149.0), and the progress the harness writes next would
   * have stored the record again.
   */
  private async recordStaysGone(name: string | undefined): Promise<boolean> {
    // The name is taken before the end flow runs: once it opens the clone or an empty window, this window's folder can be
    // gone while this extension host still runs, and no name would read as no record (Cursor Bugbot).
    if (name === undefined) return false;
    return holdsFor(() => parseActiveRecord(this.state.get(activeKey(name))) === undefined, STATE_SETTLE);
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
        return this.startEditing(step.account, step.expectStop, expectedStopOpens(step, this.queue.defaults));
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
      case 'gitStage':
      case 'gitUnstage':
      case 'gitStageAll':
      case 'gitUnstageAll':
        return this.gitWrite(step);
      case 'gitCommit':
        return this.gitCommit(step);
      case 'uiGitCall':
        return this.uiGitCall(step);
      case 'hostIndex':
        return this.hostIndex(step);
      case 'hostHead':
        return this.hostHead(step);
      case 'lockIndex':
        return this.lockIndex();
      case 'unlockIndex':
        return this.unlockIndex();
      case 'plantCommit':
        return this.plantCommit();
      case 'unplantCommit':
        return this.unplantCommit();
      case 'plantPlainFile':
        return this.plantPlainFile();
      case 'unplantPlainFile':
        return this.unplantPlainFile();
      case 'writeFileBytes': {
        const data = Buffer.from(step.base64, 'base64');
        await vscode.workspace.fs.writeFile(this.containerUri(step.path), data);
        return { ok: true, bytes: data.length, sha256: sha256(data) };
      }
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
      case 'searchCount':
        return this.searchCount(step);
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
      case 'closeEditors':
        return this.closeEditors();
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
      case 'debugValues':
        return this.debugValues(step);
      case 'lensDebug':
        return this.lensDebug(step);
      case 'debugInputs':
        return this.debugInputs(step);
      case 'containerCheck':
        return this.containerCheck(step);
      case 'hostCheck':
        return this.hostCheck(step);
      case 'portCheck':
        return this.portCheck(step.port, step.timeoutMs, step.expectBody);
      case 'workspaceBytes':
        return this.workspaceBytes(step.expect);
      case 'probe':
        return this.probe();
      case 'stateCheck':
        return this.stateCheck();
      case 'waitFor':
        return this.waitFor(step.condition, step.timeoutMs, step.pollMs ?? 1000);
      case 'hostGit':
        return this.hostGit(step.args, step.expectExit ?? 0);
      case 'gitSummary':
        return this.gitSummary(step);
      case 'gitOpen':
        return this.gitOpen(step);
      case 'gitQuickDiff':
        return this.gitQuickDiff(step);
      case 'gitAction':
        return this.gitAction(step);
      case 'acceptConflicts':
        return this.acceptConflicts(step);
      case 'writeCanaryLine':
        return this.writeCanaryLine(step);
      case 'plantHost':
        return this.plantHost();
      case 'unplantHost':
        return this.unplantHost();
      case 'markerCheck':
        return this.markerCheck(step);
      case 'repoApply':
        return this.repoApply(step);
      case 'plantJunction':
        return this.plantJunction();
      case 'unplantJunction':
        return this.unplantJunction();
      case 'history':
        return this.history(step);
      case 'historyOpen':
        return this.historyOpen(step);
      case 'historyOpenCommit':
        return this.historyOpenCommit(step);
      case 'historyCanary':
        return this.historyCanary(step);
      case 'historyEndWatch':
        return this.historyEndWatch(step);
      case 'plantHistory':
        return this.plantHistory();
      case 'unplantHistory':
        return this.unplantHistory();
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

  private async startEditing(accountName: string | undefined, expectStop?: string, opens?: boolean): Promise<Result> {
    if (this.window !== 'local') return { ok: false, error: 'NotInLocalWindow' };
    if (accountName !== undefined && this.current !== undefined) {
      this.current.account = { name: accountName, value: await this.loadAccount(accountName) };
    }
    await vscode.commands.executeCommand('sbuild.startEditing');
    const root = localRoot();
    const config = root === undefined ? undefined : await readSbuildConfig(root).catch(() => undefined);
    const name = config?.cloneId === undefined ? undefined : containerName(config.cloneId);
    // Read until it stays: an echo of the start flow's earlier write can hide the record for a moment (dev-settle.ts).
    const recorded = () => name !== undefined && parseActiveRecord(this.state.get(activeKey(name))) !== undefined;
    // A dismissed stop must leave no session, for the whole settle time (M13 A2).
    const dismissed = expectStop !== undefined && opens !== true;
    const started = dismissed ? !(await holdsFor(() => !recorded(), STATE_SETTLE)) : await holdsFor(recorded, STATE_SETTLE);
    return startStepResult({ expectStop, opens, messages: this.messages, started });
  }

  private async stopEditing(): Promise<Result> {
    const name = this.containerName();
    await vscode.commands.executeCommand('sbuild.stopEditing');
    if (this.window === 'container') {
      // endSession drops the active record right before switching the window back. Read until it stays gone.
      return (await this.recordStaysGone(name)) ? { ok: true } : { ok: false, error: 'NotStopped' };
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

  /**
   * Roadmap W10-11: whether the search view finds anything. No API returns its results, so they are moved to a search
   * editor ("Open in editor"), whose text extensions can read. The counts are logged, never the text.
   */
  private async searchCount(step: Extract<Step, { step: 'searchCount' }>): Promise<Result> {
    this.containerUri('.');
    const canary = await this.requireCanary();
    const deadline = Date.now() + step.timeoutMs;
    let seen = { matches: -1, files: -1 };
    for (let tries = 1; ; tries++) {
      await this.closeSearchEditors();
      await this.searchCanary(2_000);
      await vscode.commands.executeCommand('search.action.openInEditor');
      await sleep(1_000);
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === SEARCH_EDITOR_SCHEME && !d.isClosed);
      if (doc !== undefined) seen = countSearchResults(doc.getText(), canary.content);
      const ok = seen.matches === step.matches && seen.files === step.files;
      if (ok || Date.now() >= deadline) {
        const left = await this.closeSearchEditors();
        return { ok, ...seen, tries, editorShown: doc !== undefined, left, ...(!ok && { error: 'SearchCount' }) };
      }
    }
  }

  /** Closes search editors without saving; returns how many are left. */
  private async closeSearchEditors(): Promise<number> {
    const open = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input === undefined && t.isActive);
    for (let i = 0; i < 5 && vscode.workspace.textDocuments.some((d) => d.uri.scheme === SEARCH_EDITOR_SCHEME && !d.isClosed); i++) {
      if (open().length === 0) break;
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      await sleep(300);
    }
    return vscode.workspace.textDocuments.filter((d) => d.uri.scheme === SEARCH_EDITOR_SCHEME && !d.isClosed).length;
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
    const name = this.containerName();
    await this.ctx.devEndSession(reason);
    return (await this.recordStaysGone(name)) ? { ok: true, reason } : { ok: false, reason, error: 'NotStopped' };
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
    const token = record === undefined ? undefined : await this.ctx.tokens.get(record.projectId, record.cloneId, record.server);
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
    if (values.includes('m4Canary') || values.includes('m4CanaryName')) {
      const seed = this.queue.m4Seed;
      if (seed === undefined) {
        wipeNeedles(needles);
        return { error: 'NoM4Seed' };
      }
      if (values.includes('m4Canary')) {
        for (const channel of M4_CONTENT_CHANNELS) needles.push(...textNeedles('m4Canary', m4DerivedCanary(seed, channel)));
        summary.m4Canary = true;
      }
      if (values.includes('m4CanaryName')) {
        const name = m4DerivedCanary(seed, 'name');
        needles.push(...textNeedles('m4CanaryName', name));
        names = [...(names ?? []), { category: 'm4CanaryName', text: name }];
        summary.m4CanaryName = true;
      }
    }
    const m9Values = M9_SCAN_VALUES.filter(([value]) => values.includes(value));
    if (m9Values.length > 0) {
      const seed = this.queue.m4Seed;
      if (seed === undefined) {
        wipeNeedles(needles);
        return { error: 'NoM4Seed' };
      }
      for (const [value, channel] of m9Values) {
        const text = m9DerivedCanary(seed, channel);
        needles.push(...textNeedles(value, text));
        // A branch is also a file under `.git/refs` (and a log under `.git/logs/refs`).
        if (channel === 'ref') names = [...(names ?? []), { category: value, text }];
        summary[value] = true;
      }
    }
    if (values.includes('m11CanaryMessage')) {
      const seed = this.queue.m4Seed;
      if (seed === undefined) {
        wipeNeedles(needles);
        return { error: 'NoM4Seed' };
      }
      needles.push(...textNeedles('m11CanaryMessage', m11MessageCanary(seed)));
      summary.m11CanaryMessage = true;
    }
    if (values.includes('session')) {
      const record = this.activeRecordHere();
      const token = record === undefined ? undefined : await this.ctx.tokens.get(record.projectId, record.cloneId, record.server);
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
        else if (t.kind === 'git') r = await scanGit(t.path, needles, timeoutMs, names);
        else if (t.kind === 'profile') r = await scanPath(join(userDataDir, ...t.dir.split('/')), needles, toScanPathOptions(t.options, names));
        else if (container === undefined && t.argv.some((a) => a.includes('{container}'))) {
          r = { bytes: 0, error: 'NoContainer', hits: zeroHits() };
        } else {
          const argv = t.argv.map((a) => a.split('{container}').join(container ?? ''));
          r = await scanCommand(argv, needles, { cwd: t.cwd, timeoutMs });
        }
        const maxFiles = t.kind === 'path' || t.kind === 'profile' ? t.options?.maxFiles : undefined;
        targets.push({ label: t.label, ...r, ...(maxFiles === undefined ? {} : { maxFiles }), elapsedMs: Math.round(performance.now() - t0) });
      }
    } finally {
      wipeNeedles(needles);
    }
    const verdict = scanVerdict(targets);
    return { ...verdict, needles: needles.length, ...summary, targets };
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

  /** Starts a launch configuration and waits until one of the sessions it started is stopped (`waitStop`). */
  private async startAndWaitStop(
    folder: vscode.WorkspaceFolder,
    config: string,
    deadline: number,
    started: readonly vscode.DebugSession[],
  ): Promise<Stopped | { error: string }> {
    const ok = await withTimeout(vscode.debug.startDebugging(folder, config), Math.max(1_000, deadline - Date.now()));
    if (!ok) return { error: 'NotStarted' };
    return (await waitStop(deadline, started)) ?? { error: 'NoStop' };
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
      const first = await topFrameBy(stop, deadline);
      if (first === undefined) return { ok: false, stopped: true, error: 'NoFrame', elapsedMs: msSince(t0) };
      const atBreakpoint = atLine(first, step.file, step.line);
      const typed = sessionType(stop.session, step.debugType);
      const after = await stepOnce(stop.session, stop.threadId, first.line, deadline);
      const value = after === undefined ? { found: false, matches: false } : await variableEquals(stop.session, after.id, step.variable, step.expect);
      const ok = atBreakpoint && after !== undefined && value.matches && typed.sessionTypeMatches !== false;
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
        ...typed,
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

  /** M8 R3: stops at `file:line` and compares each value there, without stepping. Results: booleans per value. */
  private async debugValues(step: Extract<Step, { step: 'debugValues' }>): Promise<Result> {
    const folder = this.containerFolder();
    const t0 = performance.now();
    const deadline = Date.now() + step.timeoutMs;
    const bp = new vscode.SourceBreakpoint(new vscode.Location(this.containerUri(step.file), new vscode.Position(step.line - 1, 0)));
    const started: vscode.DebugSession[] = [];
    const sub = vscode.debug.onDidStartDebugSession((s) => started.push(s));
    vscode.debug.addBreakpoints([bp]);
    try {
      const stop = await this.startAndWaitStop(folder, step.config, deadline, started);
      if ('error' in stop) return { ok: false, error: stop.error, elapsedMs: msSince(t0) };
      const first = await topFrameBy(stop, deadline);
      if (first === undefined) return { ok: false, stopped: true, error: 'NoFrame', elapsedMs: msSince(t0) };
      const atBreakpoint = atLine(first, step.file, step.line);
      const typed = sessionType(stop.session, step.debugType);
      const found: boolean[] = [];
      const matches: boolean[] = [];
      for (const v of step.values) {
        const r = await withTimeout(valueEquals(stop.session, first.id, v.variable, v.child, v.expect), Math.max(1_000, deadline - Date.now()));
        found.push(r.found);
        matches.push(r.matches);
      }
      const ok = atBreakpoint && matches.every((m) => m) && typed.sessionTypeMatches !== false;
      return { ok, stopped: true, atBreakpoint, stoppedLine: first.line, found, matches, ...typed, elapsedMs: msSince(t0) };
    } catch (err) {
      return { ok: false, error: errorName(err), elapsedMs: msSince(t0) };
    } finally {
      sub.dispose();
      vscode.debug.removeBreakpoints([bp]);
      await Promise.resolve(vscode.debug.stopDebugging()).catch(() => undefined);
    }
  }

  /**
   * M8 R4: debugging through a code lens, picked from the editor's own list for `lensLine`
   * (`codelens.showLensesInCurrentLine`). The lens commands are not run directly: the rust-analyzer lenses this extension
   * host gets from `vscode.executeCodeLensProvider` had no command in either editor (spike S3). The list opens with its
   * first item selected, so `pick` 1 is the second (rust-analyzer: Run, then Debug). Lens titles are not read or logged.
   * An attempt that started no debug session within 45 seconds is picked again (in Cursor the test lens stopped on the
   * second attempt, S3). Once a session has started (a slow build of an earlier pick can start one in the middle of a
   * later attempt), the step stops picking, closes the list and only waits; `sessionsStarted` shows a second one. Nothing
   * is accepted after the deadline.
   */
  private async lensDebug(step: Extract<Step, { step: 'lensDebug' }>): Promise<Result> {
    this.containerFolder();
    const t0 = performance.now();
    const deadline = Date.now() + step.timeoutMs;
    const uri = this.containerUri(step.file);
    const bp = new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(step.line - 1, 0)));
    const started: vscode.DebugSession[] = [];
    let sub: vscode.Disposable | undefined;
    let attempts = 0;
    try {
      const doc = await withTimeout(vscode.workspace.openTextDocument(uri), Math.max(1_000, deadline - Date.now()));
      const editor = await withTimeout(vscode.window.showTextDocument(doc, { preserveFocus: false }), Math.max(1_000, deadline - Date.now()));
      // Before any pick: `waitStop` takes only the frames of sessions started from here on.
      sub = vscode.debug.onDidStartDebugSession((s) => started.push(s));
      vscode.debug.addBreakpoints([bp]);
      const at = new vscode.Position(step.lensLine - 1, 0);
      const sessionStarted = () => started.length > 0;
      let stop: Stopped | undefined;
      while (stop === undefined && Date.now() < deadline) {
        if (sessionStarted()) {
          stop = await waitStop(deadline, started);
          break;
        }
        attempts += 1;
        editor.selection = new vscode.Selection(at, at);
        editor.revealRange(new vscode.Range(at, at), vscode.TextEditorRevealType.InCenter);
        await commandRan('workbench.action.focusActiveEditorGroup');
        await sleep(1_000);
        if (sessionStarted()) continue;
        // It ends when the list closes, so it is not awaited.
        void Promise.resolve(vscode.commands.executeCommand('codelens.showLensesInCurrentLine')).catch(() => undefined);
        await sleep(1_500);
        for (let i = 0; i < step.pick && !sessionStarted(); i += 1) {
          await withTimeout(vscode.commands.executeCommand('workbench.action.quickOpenSelectNext'), 5_000).catch(() => undefined);
          await sleep(300);
        }
        if (sessionStarted() || Date.now() >= deadline) {
          await commandRan('workbench.action.closeQuickOpen');
          continue;
        }
        await withTimeout(vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem'), 5_000).catch(() => undefined);
        stop = await waitStop(Math.min(deadline, Date.now() + 45_000), started);
        if (stop === undefined && !sessionStarted()) await commandRan('workbench.action.closeQuickOpen');
      }
      if (stop === undefined) return { ok: false, stopped: false, attempts, sessionsStarted: started.length, error: 'NoStop', elapsedMs: msSince(t0) };
      const first = await topFrameBy(stop, deadline);
      if (first === undefined) return { ok: false, stopped: true, attempts, sessionsStarted: started.length, error: 'NoFrame', elapsedMs: msSince(t0) };
      const atBreakpoint = atLine(first, step.file, step.line);
      const typed = sessionType(stop.session, step.debugType);
      return {
        ok: atBreakpoint && typed.sessionTypeMatches !== false,
        stopped: true,
        attempts,
        sessionsStarted: started.length,
        atBreakpoint,
        stoppedLine: first.line,
        ...typed,
        elapsedMs: msSince(t0),
      };
    } catch (err) {
      return { ok: false, attempts, error: errorName(err), elapsedMs: msSince(t0) };
    } finally {
      sub?.dispose();
      vscode.debug.removeBreakpoints([bp]);
      await Promise.resolve(vscode.debug.stopDebugging()).catch(() => undefined);
      await commandRan('workbench.action.closeQuickOpen');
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

  /**
   * M5-B3: `docker …` on the host, for what only the outside of the container sees (the Maven cache volume). The value
   * goes to standard input only; output is discarded, a timeout ends the process. The result is ok and the exit code.
   */
  private async hostCheck(step: Extract<Step, { step: 'hostCheck' }>): Promise<Result> {
    const input = step.stdin === undefined ? undefined : await this.stdinBytes(step.stdin);
    if (step.stdin !== undefined && input === undefined) return { ok: false, error: 'NoValue' };
    try {
      const exitCode = await exitCodeOf(step.argv, input, step.timeoutMs ?? HOST_CHECK_TIMEOUT_MS);
      return { ok: exitCode === step.expectExit, exitCode };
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
   * With `expectBody` (M5-A), `GET /` must then answer that marker within the deadline; only whether it did and how
   * long it took are kept, never the body.
   */
  private async portCheck(port: number, timeoutMs: number, expectBody?: string): Promise<Result> {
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
    const body =
      expectBody === undefined
        ? undefined
        : localhost
          ? await waitForBody(() => httpGetBody('127.0.0.1', localPort, 2_000), expectBody, Math.max(0, deadline - Date.now()), {
              now: () => Date.now(),
              sleep,
            })
          : { matched: false, waitedMs: 0 };
    const lan = lanIPv4();
    let lanReachable = 0;
    for (const address of lan) if (await canConnect(address, localPort, 2_000)) lanReachable += 1;
    const r = await captureOutput(['docker', 'inspect', '--format', '{{json .HostConfig.PortBindings}}\n{{json .NetworkSettings.Ports}}', name], 20_000);
    const [hostConfig, network] = r.code === 0 ? r.stdout.trim().split('\n') : [];
    const hostBindings = boundPortCount(hostConfig);
    const publishedPorts = boundPortCount(network);
    const base = localhost && lanReachable === 0 && hostBindings === 0 && publishedPorts === 0;
    return {
      ok: portCheckOk(base, expectBody, body?.matched),
      localhost,
      autoForwarded,
      samePort: localPort === port,
      lanAddresses: lan.length,
      lanReachable,
      hostBindings: hostBindings ?? null,
      publishedPorts: publishedPorts ?? null,
      ...(body === undefined ? {} : { bodyMatched: body.matched, bodyWaitMs: body.waitedMs }),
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
        if (record !== undefined) tokenPresent = (await this.ctx.tokens.get(record.projectId, record.cloneId, record.server)) !== undefined;
      } else {
        const root = localRoot();
        const config = root === undefined ? undefined : await readSbuildConfig(root);
        if (config?.projectId !== undefined && config.cloneId !== undefined) {
          // Any stored value counts: after an end that deletes the token nothing may be left.
          tokenPresent = (await this.ctx.tokens.read(config.projectId, config.cloneId, undefined)) !== undefined;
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
    await vscode.commands.executeCommand(id).then(undefined, (err: unknown) => {
      // The reload cancels the command that asked for it, and this host can still run to see that: a switch, not a failure.
      if (id !== 'workbench.action.reloadWindow' || !reloadCanceled(err)) throw err;
    });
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

  private async closeEditors(): Promise<Result> {
    this.containerUri('.');
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
    if (tabs.some((t) => t.isDirty)) return { ok: false, error: 'DirtyEditors' };
    const closed = await vscode.window.tabGroups.close(tabs);
    const left = vscode.window.tabGroups.all.reduce((n, g) => n + g.tabs.length, 0);
    return { ok: closed && left === 0, closed: tabs.length, left };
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

  // ---- M4 (design chapter 8) ----------------------------------------------------------------------

  /** This window's host clone: the session's clone in a container window, the open folder in a local one. */
  private cloneHere(): string | undefined {
    if (this.window === 'container') return this.activeRecordHere()?.clonePath;
    return this.window === 'local' ? localRoot() : undefined;
  }

  private m4Canary(channel: M4Channel): string {
    const seed = this.queue.m4Seed;
    if (seed === undefined) throw named('NoM4Seed');
    return m4DerivedCanary(seed, channel);
  }

  /** A user's git in the clone, without the product's guard. Only the subcommand (a fixed list) and the exit code are logged. */
  private async hostGit(args: readonly string[], expectExit: number): Promise<Result> {
    const command = args[0];
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, command, error: 'NoClone' };
    const t0 = performance.now();
    const exitCode = await exitCodeOf(['git', '-C', clone, ...args], undefined, HOST_GIT_TIMEOUT_MS);
    return { ok: exitCode === expectExit, command, exitCode, expectExit, elapsedMs: msSince(t0) };
  }

  private async gitSummary(step: Extract<Step, { step: 'gitSummary' }>): Promise<Result> {
    this.containerUri('.');
    const { expect, timeoutMs, holdMs } = step;
    const t0 = performance.now();
    // M10 `newer`: the status before this step's write, as the last step read it.
    const since = this.lastGitSeq;
    let polls = 0;
    let last: GitSummaryCounts | undefined;
    const read = async () => {
      const summary = readGitSummary(await withTimeout(vscode.commands.executeCommand<unknown>(WS.gitSummary), WS_CALL_TIMEOUT_MS).catch(() => undefined));
      if (summary?.seq !== undefined) this.lastGitSeq = summary.seq;
      return summary;
    };
    for (;;) {
      polls += 1;
      const summary = await read();
      if (summary !== undefined) last = summary;
      if (summary !== undefined && summaryMatches(summary, expect)) {
        if (holdMs === undefined) return { ok: true, matched: true, ...summary, polls, elapsedMs: msSince(t0) };
        // M10: every readable answer for `holdMs` (and, with `newer`, until one of a newer status) must match.
        const held = performance.now();
        let state = holdStart(summary, since);
        let holdPolls = 0;
        for (;;) {
          const verdict = holdVerdict(state, { elapsedMs: msSince(held), holdMs, newer: step.newer === true, totalMs: msSince(t0), timeoutMs });
          const counts = { ...(state.broken ?? state.last ?? summary), polls, holdPolls, readable: state.readable, newer: state.newer, elapsedMs: msSince(t0) };
          if (verdict === 'held') return { ok: true, matched: true, held: true, ...counts };
          if (verdict === 'broken') return { ok: false, matched: true, held: false, error: 'NotHeld', ...counts };
          if (verdict === 'unread') return { ok: false, matched: true, held: false, error: 'NoReadableHold', ...counts };
          if (verdict === 'stale') return { ok: false, matched: true, held: false, error: 'NoNewerStatus', ...counts };
          holdPolls += 1;
          state = holdPoll(state, await read(), expect, since);
          await sleep(HOLD_POLL_MS);
        }
      }
      if (performance.now() - t0 >= timeoutMs) {
        return { ok: false, matched: false, ...(last ?? {}), error: last === undefined ? 'NoSummary' : 'Timeout', polls, elapsedMs: msSince(t0) };
      }
      await sleep(GIT_POLL_MS);
    }
  }

  /**
   * Opens the comparison as the Source Control view does and checks its `sbuild-git:` side: the path, and the text
   * read through this extension host. A document this host cannot get is `DocumentUnavailable`; the text and its hash
   * are never logged.
   */
  private async gitOpen(step: Extract<Step, { step: 'gitOpen' }>): Promise<Result> {
    const uri = this.containerUri(step.path);
    // M10: a renamed file's HEAD side is the old path's document.
    const want = `/${step.side === 'index' ? step.path : (step.docPath ?? step.path)}`;
    const side = step.side;
    const t0 = performance.now();
    const deadline = t0 + step.timeoutMs;
    // A tab left open on this path by an earlier step would read as opened by this one.
    await this.closeGitTabs(want);
    const before = new Set(gitDiffTabs(side).map((t) => t.key));
    // A plain tab of the file already open would read as the command's.
    const plainBefore = plainTabs(uri);
    let returned: unknown;
    try {
      const run =
        side === 'head'
          ? vscode.commands.executeCommand<unknown>('sbuild.git.open', uri)
          : side === 'index'
            ? vscode.commands.executeCommand<unknown>('sbuild.git.open', uri, { group: 'staged' })
            : vscode.commands.executeCommand<unknown>('sbuild.git.compareSides', uri);
      returned = await withTimeout(run, step.timeoutMs);
    } catch {
      return { ok: false, side, opened: false, error: performance.now() >= deadline ? 'Timeout' : 'CommandFailed', elapsedMs: msSince(t0) };
    }
    if (returned !== true) return { ok: false, side, opened: false, error: 'NotOpened', elapsedMs: msSince(t0) };
    // The new comparison tab in any group: Cursor's container window had an empty active group while the diff
    // opened in another one (measured 2026-12-06, `activeTab: none`).
    let doc: vscode.Uri | undefined;
    while (doc === undefined) {
      const added = gitDiffTabs(side).filter((t) => !before.has(t.key));
      doc = (added.find((t) => t.active) ?? added[0])?.side;
      if (doc === undefined) {
        // M10 `unpairedOk`: a file the list did not pair opens as the workspace file (R6 (a)'s samples past the cap).
        if (step.unpairedOk === true && plainBefore === 0 && plainTabs(uri) > 0) return { ok: true, side, opened: true, paired: false, elapsedMs: msSince(t0) };
        if (performance.now() >= deadline) return { ok: false, side, opened: false, error: 'NoDiffTab', ...tabShapes(), elapsedMs: msSince(t0) };
        await sleep(250);
      }
    }
    const uriMatches = doc.path === want;
    const content = await this.gitDocContent(doc, step.sha256, deadline);
    const result: Result = { ok: false, side, opened: true, uriMatches, ...(step.unpairedOk === true ? { paired: true } : {}), elapsedMs: msSince(t0) };
    if (step.sha256 === undefined) {
      result.contentReadable = content === 'Readable';
      result.ok = uriMatches && content === 'Readable';
    } else {
      result.contentMatches = content === 'Matches';
      result.ok = uriMatches && content === 'Matches';
    }
    if (content === 'Mismatch' || content === 'DocumentUnavailable') result.contentReason = content;
    return result;
  }

  /**
   * M10: opens the workspace file as a user does and waits for the editor's quick diff to open its original, the
   * `sbuild-git:` document of `docPath`, among this host's documents (Task 1 S2: 0.5–0.8 s in both editors). A document
   * of that path open before the step would read as the original, so the step refuses to start then. `appearedMs`:
   * from the file's open until the original was there. The text and its hash are never logged.
   */
  private async gitQuickDiff(step: Extract<Step, { step: 'gitQuickDiff' }>): Promise<Result> {
    const uri = this.containerUri(step.path);
    const want = `/${step.docPath}`;
    const original = () => vscode.workspace.textDocuments.find((d) => d.uri.scheme === GIT_SCHEME && d.uri.path === want);
    const t0 = performance.now();
    const deadline = t0 + step.timeoutMs;
    if (original() !== undefined) return { ok: false, opened: false, error: 'AlreadyOpen', elapsedMs: msSince(t0) };
    try {
      const doc = await withTimeout(vscode.workspace.openTextDocument(uri), step.timeoutMs);
      await withTimeout(vscode.window.showTextDocument(doc, { preview: false }), Math.max(1_000, deadline - performance.now()));
    } catch {
      return { ok: false, opened: false, error: performance.now() >= deadline ? 'Timeout' : 'OpenFailed', elapsedMs: msSince(t0) };
    }
    const opened = performance.now();
    let found = original();
    while (found === undefined) {
      if (performance.now() >= deadline) return { ok: false, opened: false, error: 'NoOriginal', elapsedMs: msSince(t0) };
      await sleep(100);
      found = original();
    }
    const appearedMs = msSince(opened);
    const content = await this.gitDocContent(found.uri, step.sha256, deadline);
    const result: Result = { ok: content === 'Matches', opened: true, contentMatches: content === 'Matches', appearedMs, elapsedMs: msSince(t0) };
    if (content !== 'Matches') result.contentReason = content;
    return result;
  }

  /**
   * The text of a `sbuild-git:` document, polled until it hashes to `sha256` (the side may first show "getting the
   * old key" and change) or the deadline. Without `sha256`, readable is enough.
   */
  private async gitDocContent(uri: vscode.Uri, sha256Hex: string | undefined, deadline: number): Promise<'Matches' | 'Readable' | 'Mismatch' | 'DocumentUnavailable'> {
    let seen = false;
    for (;;) {
      const key = uri.toString();
      let doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
      // Bounded: a document no provider answers for must end as unavailable, not hold the step.
      const left = Math.max(1_000, deadline - performance.now());
      if (doc === undefined) doc = await withTimeout(vscode.workspace.openTextDocument(uri), left).catch(() => undefined);
      if (doc !== undefined) {
        seen = true;
        if (sha256Hex === undefined) return 'Readable';
        if (sha256(doc.getText()) === sha256Hex) return 'Matches';
      }
      if (performance.now() >= deadline) return seen ? 'Mismatch' : 'DocumentUnavailable';
      await sleep(500);
    }
  }

  /** Closes clean comparison tabs that show a `sbuild-git:` document of `path`. */
  private async closeGitTabs(path: string): Promise<void> {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input;
        if (!(input instanceof vscode.TabInputTextDiff) || tab.isDirty) continue;
        if (![input.original, input.modified].some((u) => u.scheme === GIT_SCHEME && u.path === path)) continue;
        await withTimeout(vscode.window.tabGroups.close(tab, true), 10_000).catch(() => false);
      }
    }
  }

  /** `sbuild.git.<action>` as confirmed; waits `timeoutMs`, not `commandRan`'s 10 s (a merge reads objects first). */
  private async gitAction(step: Extract<Step, { step: 'gitAction' }>): Promise<Result> {
    const uri = this.containerUri(step.path);
    const t0 = performance.now();
    let raw: unknown;
    try {
      raw = await withTimeout(vscode.commands.executeCommand<unknown>(`sbuild.git.${step.action}`, uri, { confirmed: true }), step.timeoutMs);
    } catch {
      return { ok: false, action: step.action, outcome: performance.now() - t0 >= step.timeoutMs ? 'timeout' : 'threw', elapsedMs: msSince(t0) };
    }
    return { ...gitActionResult(step.action, raw), action: step.action, elapsedMs: msSince(t0) };
  }

  /**
   * The editor's merge conflict extension on the whole file, then a save. The extension declares no `extensionKind`, so
   * it runs in the container's extension host, and `all-both` acts on that host's active editor (it has no URI form).
   * Each attempt shows the file again, waits until it is the active editor here and lets that reach the other host,
   * then waits for the edit to come back. `activeHere` counts the attempts that found the file active in this host.
   */
  private async acceptConflicts(step: Extract<Step, { step: 'acceptConflicts' }>): Promise<Result> {
    const command = `merge-conflict.accept.all-${step.which}`;
    if (!(await vscode.commands.getCommands(true)).includes(command)) return { ok: false, which: step.which, error: 'NoMergeConflictCommand' };
    const doc = await vscode.workspace.openTextDocument(this.containerUri(step.path));
    const markersBefore = countConflictMarkers(doc.getText());
    const isActive = (): boolean => vscode.window.activeTextEditor?.document.uri.toString() === doc.uri.toString();
    let attempts = 0;
    let activeHere = 0;
    let changed = false;
    while (attempts < 3 && !changed) {
      attempts += 1;
      await withTimeout(vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false }), 10_000).catch(() => undefined);
      for (let i = 0; i < 20 && !isActive(); i++) await sleep(100);
      if (isActive()) activeHere += 1;
      await sleep(500);
      await withTimeout(vscode.commands.executeCommand(command), 10_000).catch(() => undefined);
      for (let i = 0; i < 20 && !changed; i++) {
        changed = countConflictMarkers(doc.getText()) !== markersBefore;
        if (!changed) await sleep(100);
      }
    }
    const saved = await doc.save();
    const markersLeft = countConflictMarkers(doc.getText());
    return { ok: saved && markersBefore > 0 && markersLeft === 0, which: step.which, markersBefore, markersLeft, attempts, activeHere, saved, dirty: doc.isDirty };
  }

  private async writeCanaryLine(step: Extract<Step, { step: 'writeCanaryLine' }>): Promise<Result> {
    const canary = this.m4Canary(step.channel);
    if (step.channel === 'name') {
      const dir = this.containerUri(step.path);
      await vscode.workspace.fs.createDirectory(dir);
      const file = vscode.Uri.joinPath(dir, `m4-${canary}.txt`);
      await vscode.workspace.fs.writeFile(file, new Uint8Array());
      let opened = false;
      if (step.open === true) {
        const doc = await vscode.workspace.openTextDocument(file);
        await vscode.window.showTextDocument(doc, { preview: false });
        opened = !doc.isClosed;
      }
      return { ok: step.open !== true || opened, channel: step.channel, written: true, opened };
    }
    const uri = this.containerUri(step.path);
    const old = await vscode.workspace.fs.readFile(uri).then(
      (data) => Buffer.from(data),
      () => Buffer.alloc(0),
    );
    const newline = old.length > 0 && old[old.length - 1] !== 0x0a ? '\n' : '';
    await vscode.workspace.fs.writeFile(uri, Buffer.concat([old, Buffer.from(`${newline}${canary}\n`, 'utf8')]));
    return { ok: true, channel: step.channel, written: true };
  }

  /**
   * The clone's own hooks folder, `<common git dir>/hooks` (the main clone's for a worktree), whatever `core.hooksPath`
   * says: a global value must not take the plant, or `unplantHost`'s removal, out of the clone (Grok review of PR
   * #127). Undefined unless the folder, followed through links where it exists, is inside the common git dir.
   */
  private async hooksFolder(clone: string): Promise<string | undefined> {
    const r = await captureOutput(['git', '-C', clone, '-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute', '--git-common-dir'], CHECK_TIMEOUT_MS);
    const hooks = r.code === 0 ? cloneHooksFolder(clone, r.stdout) : undefined;
    if (hooks === undefined) return undefined;
    const common = await realpath(dirname(hooks)).catch(() => undefined);
    const real = await realpath(hooks).catch((err: unknown) => (isMissing(err) ? join(common ?? '', 'hooks') : undefined));
    return common !== undefined && real !== undefined && insideFolder(common, real) ? hooks : undefined;
  }

  /** A regular file (not a link) with the plant's signature: what `plantHost` wrote. */
  private async isPlantedHook(hook: string): Promise<boolean> {
    const info = await lstat(hook).catch(() => undefined);
    if (info?.isFile() !== true) return false;
    return (await readFile(hook, 'utf8').catch(() => '')).includes(PLANT_SIGNATURE);
  }

  private async localConfig(clone: string, key: string): Promise<string | undefined> {
    const r = await captureOutput(['git', '-C', clone, '-c', 'core.fsmonitor=false', 'config', '--local', '--get', key], CHECK_TIMEOUT_MS);
    return r.code === 0 ? r.stdout.replace(/\r?\n$/, '') : undefined;
  }

  /** How many of the four planted parts are in the clone now. */
  private async plantedParts(clone: string, hook: string): Promise<number> {
    const plant = plantCommands(this.markerDir);
    const text = (path: string) => readFile(path, 'utf8').catch(() => undefined);
    const parts = [
      (await this.localConfig(clone, 'core.fsmonitor')) === plant.fsmonitor,
      (await this.localConfig(clone, 'filter.mark.clean')) === plant.clean,
      await this.isPlantedHook(hook),
      (await text(join(clone, '.gitattributes'))) === PLANT_ATTRIBUTES,
    ];
    return parts.filter(Boolean).length;
  }

  /**
   * E6's plant in this window's clone: what code in the container could have written there, set up here from the host.
   * Refuses a clone that already has any of the four, so `unplantHost` never removes something it did not make.
   */
  private async plantHost(): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, error: 'NoClone' };
    const plant = plantCommands(this.markerDir);
    const hooks = await this.hooksFolder(clone);
    if (hooks === undefined) return { ok: false, error: 'NoHooksFolder' };
    const hook = join(hooks, 'post-index-change');
    const attributes = join(clone, '.gitattributes');
    const exists = async (path: string) => lstat(path).then(
      () => true,
      (err: unknown) => !isMissing(err),
    );
    if (
      (await exists(hook)) ||
      (await exists(attributes)) ||
      (await this.localConfig(clone, 'core.fsmonitor')) !== undefined ||
      (await this.localConfig(clone, 'filter.mark.clean')) !== undefined
    ) {
      return { ok: false, error: 'AlreadyThere' };
    }
    await mkdir(this.markerDir, { recursive: true });
    await mkdir(hooks, { recursive: true });
    await writeFile(hook, plant.hook, { mode: 0o755 });
    await writeFile(attributes, plant.attributes);
    const set = async (key: string, value: string) =>
      exitCodeOf(['git', '-C', clone, '-c', 'core.fsmonitor=false', 'config', '--local', key, value], undefined, CHECK_TIMEOUT_MS);
    const configured = (await set('core.fsmonitor', plant.fsmonitor)) === 0 && (await set('filter.mark.clean', plant.clean)) === 0;
    const parts = await this.plantedParts(clone, hook);
    return { ok: configured && parts === 4, planted: parts === 4, parts };
  }

  /** Removes the four planted parts, each only when it is still what `plantHost` wrote. */
  private async unplantHost(): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, error: 'NoClone' };
    const plant = plantCommands(this.markerDir);
    const hooks = await this.hooksFolder(clone);
    if (hooks === undefined) return { ok: false, error: 'NoHooksFolder' };
    const hook = join(hooks, 'post-index-change');
    const attributes = join(clone, '.gitattributes');
    const unset = async (key: string, value: string) => {
      if ((await this.localConfig(clone, key)) !== value) return;
      await exitCodeOf(['git', '-C', clone, '-c', 'core.fsmonitor=false', 'config', '--local', '--unset', key], undefined, CHECK_TIMEOUT_MS);
    };
    await unset('core.fsmonitor', plant.fsmonitor);
    await unset('filter.mark.clean', plant.clean);
    if (await this.isPlantedHook(hook)) await rm(hook, { force: true });
    if ((await readFile(attributes, 'utf8').catch(() => undefined)) === PLANT_ATTRIBUTES) await rm(attributes, { force: true });
    const parts = await this.plantedParts(clone, hook);
    return { ok: parts === 0, planted: parts > 0, parts };
  }

  // ---- M7 (Task 10) ----

  /** R3: the host's repo apply command with ops as written. Logs the result kinds only. */
  private async repoApply(step: Extract<Step, { step: 'repoApply' }>): Promise<Result> {
    let answer: unknown;
    try {
      answer = await vscode.commands.executeCommand(UI_REPO.apply, { ops: step.ops });
    } catch (err) {
      return { ok: false, label: step.label, error: errorName(err) };
    }
    const verdict = repoApplyVerdict(answer, step.ops.length, step.expect);
    return { ok: verdict.ok, label: step.label, got: verdict.got };
  }

  /** Outside every clone, beside the marker folder: survives the window changes between plant and unplant. */
  private get junctionOutside(): string {
    return join(dirname(this.markerDir), 'm7-outside');
  }

  private get junctionHashFile(): string {
    return join(dirname(this.markerDir), 'm7-outside.sha256');
  }

  /** SHA-256 over the outside folder's entries (name and bytes, sorted by name). */
  private async outsideHash(): Promise<string> {
    const hash = createHash('sha256');
    for (const name of (await readdir(this.junctionOutside)).sort()) {
      hash.update(`${name}\0`);
      hash.update(await readFile(join(this.junctionOutside, name)));
      hash.update('\0');
    }
    return hash.digest('hex');
  }

  /**
   * R3: a junction (a folder symlink off Windows) named `JUNCTION_NAME` in this window's clone, to a folder outside it
   * that holds a file and a `.sbtmp-` file. A host write or cleanup that followed it would change that folder.
   */
  private async plantJunction(): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, error: 'NoClone' };
    const link = join(clone, JUNCTION_NAME);
    const there = async (path: string) => lstat(path).then(
      () => true,
      (err: unknown) => !isMissing(err),
    );
    if ((await there(link)) || (await there(this.junctionOutside))) return { ok: false, error: 'AlreadyThere' };
    await mkdir(this.junctionOutside, { recursive: true });
    await writeFile(join(this.junctionOutside, 'keep.txt'), randomBytes(32).toString('hex'));
    await writeFile(join(this.junctionOutside, '.sbtmp-bait'), randomBytes(32).toString('hex'));
    await symlink(this.junctionOutside, link, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(this.junctionHashFile, await this.outsideHash());
    const planted = (await lstat(link)).isSymbolicLink();
    return { ok: planted, planted };
  }

  /** Whether the outside folder is as planted; then removes the link (never what it points at) and that folder. */
  private async unplantJunction(): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, error: 'NoClone' };
    const link = join(clone, JUNCTION_NAME);
    const recorded = await readFile(this.junctionHashFile, 'utf8').catch(() => undefined);
    const now = await this.outsideHash().catch(() => undefined);
    const unchanged = recorded !== undefined && now === recorded;
    const st = await lstat(link).catch(() => undefined);
    if (st?.isSymbolicLink()) await (process.platform === 'win32' ? rmdir(link) : unlink(link));
    await rm(this.junctionOutside, { recursive: true, force: true });
    await rm(this.junctionHashFile, { force: true });
    return { ok: unchanged && st?.isSymbolicLink() === true, unchanged, wasLink: st?.isSymbolicLink() === true };
  }

  // ---- M9 (Task 10) ----------------------------------------------------------------------------

  /**
   * A container `sbuild.history.*` command, then `WS.historySummary` until it matches. The summary is numbers and codes
   * only; `runs` is logged when short (they are counts and ranks).
   */
  private async history(step: Extract<Step, { step: 'history' }>): Promise<Result> {
    const command = step.command;
    const args: unknown[] = step.path === undefined ? [...(step.args ?? [])] : [this.containerUri(step.path)];
    this.containerUri('.');
    const t0 = performance.now();
    try {
      if (command === 'sbuild.history.blame' && step.path !== undefined) {
        // The summary's blame is the active editor's.
        const doc = await withTimeout(vscode.workspace.openTextDocument(args[0] as vscode.Uri), 10_000);
        await withTimeout(vscode.window.showTextDocument(doc, { preview: false }), 10_000);
      }
      // Without a command, polling only.
      if (command !== undefined) await withTimeout(vscode.commands.executeCommand<unknown>(command, ...args), step.timeoutMs);
    } catch {
      return { ok: false, command, matched: false, error: performance.now() - t0 >= step.timeoutMs ? 'Timeout' : 'CommandFailed', elapsedMs: msSince(t0) };
    }
    let polls = 0;
    let last: HistorySummary | undefined;
    for (;;) {
      polls += 1;
      const raw = await withTimeout(vscode.commands.executeCommand<unknown>(WS.historySummary), WS_CALL_TIMEOUT_MS).catch(() => undefined);
      const summary = readHistorySummary(raw);
      if (summary !== undefined) last = summary;
      const matched = summary !== undefined && historyMatches(summary, step.expect);
      if (matched || performance.now() - t0 >= step.timeoutMs) {
        const error = matched ? undefined : last === undefined ? 'NoSummary' : 'Timeout';
        return { ok: matched, command, matched, ...historyLogFields(last), error, polls, elapsedMs: msSince(t0) };
      }
      await sleep(GIT_POLL_MS);
    }
  }

  /**
   * `sbuild.history.<command>` with list indexes; the tab it opened or brought forward (any group), then each side read
   * as M4 `gitOpen` reads its document, compared with the expected hash. Neither text nor hash is logged.
   */
  private async historyOpen(step: Extract<Step, { step: 'historyOpen' }>): Promise<Result> {
    this.containerUri('.');
    const command = step.command;
    const t0 = performance.now();
    const deadline = t0 + step.timeoutMs;
    let sides: vscode.Uri[] | undefined;
    let fileIndex: number | undefined;
    try {
      // A pair an earlier step showed would be brought forward with no tab event (Grok review of PR #242).
      if (step.keepOpen !== true) await closeGitDocTabs();
      if (step.path === undefined) {
        sides = (await this.openHistoryTab(step, step.file ?? 0, deadline))?.sides;
      } else {
        const want = `/${step.path}`;
        // M10: with `oldPath`, the file is the pair whose new side is `path`, not another entry with that path on its old side.
        const isWanted = (u: vscode.Uri | undefined) => u?.scheme === GIT_SCHEME && u.path === want;
        for (let i = 0; i < HISTORY_PATH_SEARCH && sides === undefined && performance.now() < deadline; i++) {
          // Past the list's end the command opens nothing: a short wait ends the search there.
          const found = await this.openHistoryTab(step, i, Math.min(deadline, performance.now() + PATH_SEARCH_WAIT_MS));
          if (found === undefined) break;
          if (step.oldPath === undefined ? found.sides.some(isWanted) : isWanted(found.sides[1])) {
            sides = found.sides;
            fileIndex = i;
          } else if (found.opened !== undefined && !found.opened.isDirty) {
            await withTimeout(vscode.window.tabGroups.close(found.opened, true), 10_000).catch(() => false);
          }
        }
      }
    } catch {
      return { ok: false, command, opened: false, error: performance.now() >= deadline ? 'Timeout' : 'CommandFailed', elapsedMs: msSince(t0) };
    }
    if (sides === undefined) return { ok: false, command, opened: false, error: step.path === undefined ? 'NoTab' : 'NoSuchPath', ...tabShapes(), elapsedMs: msSince(t0) };
    // The product opens with the editor's preview default: a later open (H11's second comparison, blame's file) would
    // take a preview tab's place, so keep it as the user would by editing or double-clicking (Grok review of PR #242).
    const pin = await keepTab(sides);
    // M10: without hashes the step only opens the tab (R9's first open loads the commit's list).
    if (step.expectSha256 === undefined) return { ok: true, command, opened: true, schemes: sides.map(schemeLabel), fileIndex, pin, elapsedMs: msSince(t0) };
    const contents: string[] = [];
    for (let i = 0; i < sides.length; i++) contents.push(await this.gitDocContent(sides[i], step.expectSha256[i], deadline));
    const contentMatches = contents.map((c) => c === 'Matches');
    // M10: a pair's left side is the old commit's document of the old path.
    const oldPathMatches = step.oldPath === undefined ? undefined : sides.length === 2 && sides[0].scheme === GIT_SCHEME && sides[0].path === `/${step.oldPath}`;
    return {
      ok: contentMatches.every(Boolean) && oldPathMatches !== false,
      command,
      opened: true,
      schemes: sides.map(schemeLabel),
      contentMatches,
      contentReasons: contents.map((c) => (c === 'Matches' ? 'ok' : c)),
      oldPathMatches,
      fileIndex,
      pin,
      elapsedMs: msSince(t0),
    };
  }

  /**
   * One history command on list index `file`, and the tab it opened or brought forward (`opened`: the tab when this
   * call opened it). Undefined when no such tab came by `deadline`.
   */
  private async openHistoryTab(
    step: Extract<Step, { step: 'historyOpen' }>,
    file: number,
    deadline: number,
  ): Promise<{ sides: vscode.Uri[]; opened?: vscode.Tab } | undefined> {
    const want = step.command === 'openVersion' ? 'text' : 'diff';
    const events: Array<{ tab: vscode.Tab; opened: boolean }> = [];
    const listener = vscode.window.tabGroups.onDidChangeTabs((e) => {
      for (const tab of e.opened) events.push({ tab, opened: true });
      for (const tab of e.changed) events.push({ tab, opened: false });
    });
    try {
      const arg = { commit: step.commit, file };
      const args = step.side === undefined ? [arg] : [arg, step.side];
      await withTimeout(vscode.commands.executeCommand<unknown>(`sbuild.history.${step.command}`, ...args), Math.max(1_000, deadline - performance.now()));
      for (;;) {
        const found = historyTabSides(events, want);
        if (found !== undefined || performance.now() >= deadline) return found;
        await sleep(250);
      }
    } finally {
      listener.dispose();
    }
  }

  /**
   * Closes the multi-diff tabs, opens a commit's whole change, and reads every side of the new tab: a side whose text
   * still starts with a product line (`(SchrodingerBuild:` failure, reopen or key wait) at the deadline is a state side.
   * `readMs` is from the command until every side read as content.
   */
  private async historyOpenCommit(step: Extract<Step, { step: 'historyOpenCommit' }>): Promise<Result> {
    this.containerUri('.');
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (multiDiffSides(tab.input) !== undefined && !tab.isDirty) await withTimeout(vscode.window.tabGroups.close(tab, true), 10_000).catch(() => false);
      }
    }
    const before = new Set(allTabs().filter((t) => multiDiffSides(t.input) !== undefined));
    const t0 = performance.now();
    const deadline = t0 + step.timeoutMs;
    try {
      await withTimeout(vscode.commands.executeCommand<unknown>(HISTORY_OPEN_COMMIT, { commit: step.commit }), step.timeoutMs);
    } catch {
      return { ok: false, opened: false, error: performance.now() >= deadline ? 'Timeout' : 'CommandFailed', elapsedMs: msSince(t0) };
    }
    let added: vscode.Tab[] = [];
    for (;;) {
      added = allTabs().filter((t) => !before.has(t) && multiDiffSides(t.input) !== undefined);
      if (added.length > 0 || performance.now() >= deadline) break;
      await sleep(250);
    }
    if (added.length === 0) return { ok: false, opened: false, error: 'NoTab', ...tabShapes(), elapsedMs: msSince(t0) };
    // The tab may list its comparisons after it opens, and not all at once: up to the step's deadline (Bugbot).
    let pairs = multiDiffSides(added[0].input) ?? [];
    while (pairs.length < step.expectDiffs && performance.now() < deadline) {
      await sleep(250);
      pairs = multiDiffSides(added[0].input) ?? [];
    }
    const pending = new Set(pairs.flat());
    const unavailable = new Set<vscode.Uri>();
    while (pending.size > 0 && performance.now() < deadline) {
      const left = Math.max(1_000, deadline - performance.now());
      await Promise.all(
        [...pending].map(async (uri) => {
          const text = await this.docText(uri, left);
          if (text === undefined) unavailable.add(uri);
          else unavailable.delete(uri);
          if (text !== undefined && !text.startsWith(PRODUCT_LINE)) pending.delete(uri);
        }),
      );
      if (pending.size > 0) await sleep(500);
    }
    const readMs = msSince(t0);
    const stateSides = [...pending].filter((u) => !unavailable.has(u)).length;
    const diffs = pairs.length;
    return {
      ok: added.length === 1 && diffs === step.expectDiffs && pending.size === 0,
      opened: true,
      tabs: added.length,
      diffs,
      expectDiffs: step.expectDiffs,
      stateSides,
      unavailableSides: [...pending].filter((u) => unavailable.has(u)).length,
      readMs: pending.size === 0 ? readMs : undefined,
      elapsedMs: readMs,
    };
  }

  /** The text of a document this host has, else opened through it (bounded); undefined when it cannot get one. */
  private async docText(uri: vscode.Uri, timeoutMs: number): Promise<string | undefined> {
    const key = uri.toString();
    const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    if (open !== undefined) return open.getText();
    const doc = await withTimeout(vscode.workspace.openTextDocument(uri), timeoutMs).catch(() => undefined);
    return doc?.getText();
  }

  /** The channel's canary into the host clone's git, from memory; the canary is never logged. */
  private async historyCanary(step: Extract<Step, { step: 'historyCanary' }>): Promise<Result> {
    const channel = step.channel;
    const seed = this.queue.m4Seed;
    if (seed === undefined) return { ok: false, channel, done: false, error: 'NoM4Seed' };
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, channel, done: false, error: 'NoClone' };
    const canary = m9DerivedCanary(seed, channel);
    const args =
      channel === 'subject'
        ? ['commit', '--allow-empty', '-m', canary]
        : channel === 'email'
          ? ['-c', `user.email=${canary}@canary.invalid`, 'commit', '--allow-empty', '-m', 'm9']
          : ['branch', `m9-${canary}`, 'HEAD'];
    const t0 = performance.now();
    const exitCode = await exitCodeOf(['git', '-C', clone, ...args], undefined, HOST_GIT_TIMEOUT_MS);
    return { ok: exitCode === 0, channel, done: exitCode === 0, exitCode, elapsedMs: msSince(t0) };
  }

  /**
   * Counts the open history documents and listens, past this step, for each to become the reopen line. A window that
   * closes takes the harness's memory, so every change is its own log record.
   */
  private async historyEndWatch(step: Extract<Step, { step: 'historyEndWatch' }>): Promise<Result> {
    this.containerUri('.');
    const watched = new Set<string>();
    for (const tab of allTabs()) for (const uri of tabUris(tab.input)) if (isHistoryDoc(uri)) watched.add(uri.toString());
    const changed = new Set<string>();
    let first = true;
    const listener = vscode.workspace.onDidChangeTextDocument((e) => {
      const key = e.document.uri.toString();
      if (!watched.has(key) || changed.has(key) || sha256(e.document.getText()) !== step.reopenSha256) return;
      changed.add(key);
      const record: Record<string, unknown> = { type: 'historyEndWatch', changed: changed.size, open: watched.size };
      if (!first) {
        void this.log.write(record);
        return;
      }
      first = false;
      void withTimeout(vscode.commands.executeCommand<unknown>(WS.historySummary), 5_000)
        .then(readHistorySummary, () => undefined)
        .then((summary) => this.log.write({ ...record, summary: summary !== undefined, view: summary?.view, blame: summary?.blame !== undefined }));
    });
    const timer = setTimeout(() => listener.dispose(), step.timeoutMs);
    this.ctx.ext.subscriptions.push(listener, { dispose: () => clearTimeout(timer) });
    return { ok: step.expectOpen === undefined ? watched.size > 0 : watched.size === step.expectOpen, open: watched.size, expectOpen: step.expectOpen };
  }

  /** H8: beside the marker folder, outside every clone (gpg.program is a path, run without a shell). */
  private get historyGpgScript(): string {
    return join(dirname(this.markerDir), 'm9-gpg.sh');
  }

  /** The clone's hook and attributes files for the H8 plant, under the common git dir; undefined when it is not safe. */
  private async historyPlantFiles(clone: string): Promise<{ hook: string; attributes: string } | undefined> {
    const hooks = await this.hooksFolder(clone);
    return hooks === undefined ? undefined : { hook: join(hooks, 'post-checkout'), attributes: join(dirname(hooks), 'info', 'attributes') };
  }

  /** How many of the H8 plant's parts (each config entry, the attributes, the hook) are in the clone now. */
  private async historyPlantedParts(clone: string, files: { hook: string; attributes: string }): Promise<number> {
    const plant = historyPlant(this.markerDir, this.historyGpgScript);
    let parts = 0;
    for (const [key, value] of plant.config) if ((await this.localConfig(clone, key)) === value) parts += 1;
    if ((await readFile(files.attributes, 'utf8').catch(() => undefined)) === HISTORY_PLANT_ATTRIBUTES) parts += 1;
    const hook = await lstat(files.hook).catch(() => undefined);
    if (hook?.isFile() === true && (await readFile(files.hook, 'utf8').catch(() => '')).includes(HISTORY_PLANT_SIGNATURE)) parts += 1;
    return parts;
  }

  private async plantHistory(): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, error: 'NoClone' };
    const files = await this.historyPlantFiles(clone);
    if (files === undefined) return { ok: false, error: 'NoHooksFolder' };
    const plant = historyPlant(this.markerDir, this.historyGpgScript);
    const exists = (path: string) => lstat(path).then(
      () => true,
      (err: unknown) => !isMissing(err),
    );
    let there = (await exists(files.hook)) || (await exists(files.attributes));
    for (const [key] of plant.config) there ||= (await this.localConfig(clone, key)) !== undefined;
    if (there) return { ok: false, error: 'AlreadyThere' };
    await mkdir(this.markerDir, { recursive: true });
    await writeFile(this.historyGpgScript, plant.gpgScript, { mode: 0o755 });
    await mkdir(dirname(files.hook), { recursive: true });
    await writeFile(files.hook, plant.hook, { mode: 0o755 });
    await mkdir(dirname(files.attributes), { recursive: true });
    await writeFile(files.attributes, plant.attributes);
    let configured = true;
    for (const [key, value] of plant.config) {
      configured &&= (await exitCodeOf(['git', '-C', clone, '-c', 'core.fsmonitor=false', 'config', '--local', key, value], undefined, CHECK_TIMEOUT_MS)) === 0;
    }
    const parts = await this.historyPlantedParts(clone, files);
    const all = plant.config.length + 2;
    return { ok: configured && parts === all, planted: parts === all, parts };
  }

  /** Removes each H8 part that is still what `plantHistory` wrote, and the gpg script. */
  private async unplantHistory(): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, error: 'NoClone' };
    const files = await this.historyPlantFiles(clone);
    if (files === undefined) return { ok: false, error: 'NoHooksFolder' };
    const plant = historyPlant(this.markerDir, this.historyGpgScript);
    for (const [key, value] of plant.config) {
      if ((await this.localConfig(clone, key)) !== value) continue;
      await exitCodeOf(['git', '-C', clone, '-c', 'core.fsmonitor=false', 'config', '--local', '--unset', key], undefined, CHECK_TIMEOUT_MS);
    }
    if ((await readFile(files.attributes, 'utf8').catch(() => undefined)) === HISTORY_PLANT_ATTRIBUTES) await rm(files.attributes, { force: true });
    const hook = await lstat(files.hook).catch(() => undefined);
    if (hook?.isFile() === true && (await readFile(files.hook, 'utf8').catch(() => '')).includes(HISTORY_PLANT_SIGNATURE)) await rm(files.hook, { force: true });
    if ((await readFile(this.historyGpgScript, 'utf8').catch(() => '')).includes(HISTORY_PLANT_SIGNATURE)) await rm(this.historyGpgScript, { force: true });
    const parts = await this.historyPlantedParts(clone, files);
    return { ok: parts === 0, planted: parts > 0, parts };
  }

  // ---- M11 (Task 7) -------------------------------------------------------------------------------

  /** A container command with the step's arguments; a throw or a timeout is an outcome. */
  private async containerCall(command: string, args: unknown[], timeoutMs: number): Promise<{ raw?: unknown; outcome?: 'timeout' | 'threw'; elapsedMs: number }> {
    const t0 = performance.now();
    try {
      const raw = await withTimeout(vscode.commands.executeCommand<unknown>(command, ...args), timeoutMs);
      return { raw, elapsedMs: msSince(t0) };
    } catch {
      return { outcome: performance.now() - t0 >= timeoutMs ? 'timeout' : 'threw', elapsedMs: msSince(t0) };
    }
  }

  /** `sbuild.git.stage`/`unstage`(`All`). Logs the counts or the error code, and how many paths, never one. */
  private async gitWrite(step: Extract<Step, { step: 'gitStage' | 'gitUnstage' | 'gitStageAll' | 'gitUnstageAll' }>): Promise<Result> {
    const kind = step.step === 'gitStage' || step.step === 'gitStageAll' ? 'stage' : 'unstage';
    let command: string;
    let args: unknown[];
    let paths: number | undefined;
    if (step.step === 'gitStageAll' || step.step === 'gitUnstageAll') {
      command = `sbuild.git.${kind}All`;
      args = [{ id: step.group }];
    } else {
      command = `sbuild.git.${kind}`;
      args = writeStepArgs(step.paths, step.group, (rel) => this.containerUri(rel));
      paths = step.paths.length;
    }
    const ran = await this.containerCall(command, args, step.timeoutMs);
    const common = { step: step.step, ...(paths === undefined ? {} : { paths }), elapsedMs: ran.elapsedMs };
    if (ran.outcome !== undefined) return { ok: false, ...common, outcome: ran.outcome };
    const verdict = writeStepResult(kind, ran.raw, step.expect);
    return { ok: verdict.ok, ...common, got: verdict.outcome };
  }

  /** `sbuild.git.commit({ message })`. Logs the result code and `detached`; the message stays in memory. */
  private async gitCommit(step: Extract<Step, { step: 'gitCommit' }>): Promise<Result> {
    let message: string;
    try {
      message = commitStepMessage(step, this.queue.m4Seed);
    } catch {
      return { ok: false, error: 'NoM4Seed' };
    }
    const ran = await this.containerCall('sbuild.git.commit', [{ message }], step.timeoutMs);
    const common = { canary: step.canary === true, empty: message === '', elapsedMs: ran.elapsedMs };
    if (ran.outcome !== undefined) return { ok: false, ...common, outcome: ran.outcome };
    const verdict = commitStepResult(ran.raw, step.expect, step.detached);
    return { ok: verdict.ok, ...common, result: verdict.result, ...(verdict.detached === undefined ? {} : { detached: verdict.detached }) };
  }

  /** This window's clone and a git context for reads (the product's guard), or the error to log. */
  private async cloneGit(): Promise<{ clone: string; git: GitContext } | { error: string }> {
    const clone = this.cloneHere();
    if (clone === undefined) return { error: 'NoClone' };
    const git = await openGitContext(clone, join(this.ctx.ext.globalStorageUri.fsPath, GIT_EMPTY_HOOKS));
    if ('unavailable' in git) return { error: 'GitUnavailable' };
    return { clone, git };
  }

  /** C7, C11: `UI_GIT.stage` or `UI_GIT.commit` from here, as another extension in the window could. Logs counts and the code. */
  private async uiGitCall(step: Extract<Step, { step: 'uiGitCall' }>): Promise<Result> {
    let args: unknown;
    if (step.pick === 'plain') {
      args = { groups: [[UI_GIT_PLAIN_NAME]] };
    } else if (step.pick === 'clean') {
      const opened = await this.cloneGit();
      if ('error' in opened) return { ok: false, pick: step.pick, error: opened.error };
      const listed = await runGit(opened.git, ['ls-files', '-z'], { maxBuffer: CACHED_RAW_MAX_BUFFER });
      const first = listed.code === 0 ? nulPaths(listed.stdout)[0] : undefined;
      if (first === undefined) return { ok: false, pick: step.pick, error: 'NoTrackedPath' };
      args = { groups: [[first]] };
    } else {
      args = { message: UI_GIT_STALE_MESSAGE, digest: '0'.repeat(64) };
    }
    let raw: unknown;
    try {
      raw = await vscode.commands.executeCommand<unknown>(step.command === 'stage' ? UI_GIT.stage : UI_GIT.commit, args);
    } catch (err) {
      return { ok: false, command: step.command, pick: step.pick, error: errorName(err) };
    }
    const verdict = uiGitCallResult(raw, step.expect);
    return { ok: verdict.ok, command: step.command, pick: step.pick, got: verdict.got };
  }

  /**
   * The host index: how many paths differ from HEAD, and with `sameBytes`, whether every staged blob (not a deletion)
   * is its clone file's bytes (by blob id, as `markerCheck`). Counts only.
   */
  private async hostIndex(step: Extract<Step, { step: 'hostIndex' }>): Promise<Result> {
    const opened = await this.cloneGit();
    if ('error' in opened) return { ok: false, error: opened.error };
    const { clone, git } = opened;
    // `u` leaves out unmerged paths: during a conflict they are the conflicts group, not staged (C7 rebase).
    const names = await runGit(git, ['--no-optional-locks', 'diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=u'], { maxBuffer: CACHED_RAW_MAX_BUFFER });
    if (names.code !== 0) return { ok: false, error: 'GitFailed' };
    const staged = nulPaths(names.stdout).length;
    const result: Result = { ok: staged === step.staged, staged, expectStaged: step.staged };
    if (step.sameBytes !== true) return result;
    const raw = await runGit(git, ['--no-optional-locks', 'diff', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev', '--diff-filter=u'], { maxBuffer: CACHED_RAW_MAX_BUFFER });
    const blobs = raw.code === 0 ? parseCachedRaw(raw.stdout) : undefined;
    if (blobs === undefined) return { ...result, ok: false, error: 'GitFailed' };
    let same = 0;
    for (const { path, oid } of blobs) {
      const full = safeCloneFile(clone, path);
      const info = full === undefined ? undefined : await lstat(full).catch(() => undefined);
      const data = full !== undefined && info?.isFile() === true ? await readFile(full).catch(() => undefined) : undefined;
      if (data !== undefined && gitBlobId(data, git.objectFormat) === oid) same += 1;
    }
    const sameBytes = same === blobs.length;
    return { ...result, ok: result.ok && sameBytes, blobs: blobs.length, same, sameBytes };
  }

  /** `git cat-file commit HEAD`: parents, the message canary (yes or no), and whether HEAD's tree names are all encrypted. */
  private async hostHead(step: Extract<Step, { step: 'hostHead' }>): Promise<Result> {
    const opened = await this.cloneGit();
    if ('error' in opened) return { ok: false, error: opened.error };
    const { git } = opened;
    const commit = await runGit(git, ['cat-file', 'commit', 'HEAD'], { maxBuffer: CACHED_RAW_MAX_BUFFER });
    if (commit.code !== 0) return { ok: false, error: 'NoHead' };
    let canary: string | undefined;
    if (step.messageCanary === true) {
      const seed = this.queue.m4Seed;
      if (seed === undefined) return { ok: false, error: 'NoM4Seed' };
      canary = m11MessageCanary(seed);
    }
    const facts = commitObjectFacts(commit.stdout.toString('utf8'), canary);
    const result: Result = {
      ok: facts.parents === step.parents && (step.messageCanary !== true || facts.messageCanary),
      parents: facts.parents,
      ...(step.messageCanary === true ? { messageCanary: facts.messageCanary } : {}),
    };
    if (step.encryptedTree === true) {
      const tree = await runGit(git, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], { maxBuffer: CACHED_RAW_MAX_BUFFER });
      if (tree.code !== 0) return { ...result, ok: false, error: 'GitFailed' };
      const paths = nulPaths(tree.stdout);
      const plain = paths.filter((path) => !path.split('/').every((segment) => isEncryptedName(segment))).length;
      result.treePaths = paths.length;
      result.plainTreePaths = plain;
      result.ok = result.ok && plain === 0 && paths.length > 0;
    }
    return result;
  }

  /** `<git dir>/index.lock` of this window's clone (a worktree's own). */
  private async indexLockPath(): Promise<string | undefined> {
    const clone = this.cloneHere();
    if (clone === undefined) return undefined;
    const r = await captureOutput(['git', '-C', clone, '-c', 'core.fsmonitor=false', 'rev-parse', '--absolute-git-dir'], CHECK_TIMEOUT_MS);
    const dir = r.code === 0 ? r.stdout.replace(/\r?\n$/, '') : '';
    return dir === '' ? undefined : join(dir, 'index.lock');
  }

  /** C11: holds the index lock as a host git would, made exclusively (an existing lock is not taken over). */
  private async lockIndex(): Promise<Result> {
    const lock = await this.indexLockPath();
    if (lock === undefined) return { ok: false, error: 'NoGitDir' };
    return lockIndexFile(lock);
  }

  /** Removes the index lock only when it is the one `lockIndex` wrote. */
  private async unlockIndex(): Promise<Result> {
    const lock = await this.indexLockPath();
    if (lock === undefined) return { ok: false, error: 'NoGitDir' };
    return unlockIndexFile(lock);
  }

  /** Outside every clone, beside the marker folder (like M9's). */
  private get commitGpgScript(): string {
    return join(dirname(this.markerDir), 'm11-gpg.sh');
  }

  /** C9's parts in this clone: how many of the hooks and config values are as `plantCommit` wrote them. */
  private async commitPlantedParts(clone: string, hooks: string): Promise<number> {
    const plant = commitPlant(this.markerDir, this.commitGpgScript);
    let parts = await plantedCommitHooks(hooks, plant);
    for (const [key, value] of plant.config) if ((await this.localConfig(clone, key)) === value) parts += 1;
    return parts;
  }

  /** C9: hooks, `core.editor` and `gpg.program` a commit could run, each leaving a marker. Refuses a clone with any of them. */
  private async plantCommit(): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, error: 'NoClone' };
    const hooks = await this.hooksFolder(clone);
    if (hooks === undefined) return { ok: false, error: 'NoHooksFolder' };
    const plant = commitPlant(this.markerDir, this.commitGpgScript);
    let there = await commitPlantThere(hooks, this.commitGpgScript);
    for (const [key] of plant.config) there ||= (await this.localConfig(clone, key)) !== undefined;
    if (there) return { ok: false, error: 'AlreadyThere' };
    await mkdir(this.markerDir, { recursive: true });
    await writeCommitPlant(hooks, this.commitGpgScript, plant);
    let configured = true;
    for (const [key, value] of plant.config) {
      configured &&= (await exitCodeOf(['git', '-C', clone, '-c', 'core.fsmonitor=false', 'config', '--local', key, value], undefined, CHECK_TIMEOUT_MS)) === 0;
    }
    const parts = await this.commitPlantedParts(clone, hooks);
    const all = plant.hooks.length + plant.config.length;
    return { ok: configured && parts === all, planted: parts === all, parts };
  }

  /** Removes each C9 part still as planted, and the gpg script; a hook without the signature stays. */
  private async unplantCommit(): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, error: 'NoClone' };
    const hooks = await this.hooksFolder(clone);
    if (hooks === undefined) return { ok: false, error: 'NoHooksFolder' };
    const plant = commitPlant(this.markerDir, this.commitGpgScript);
    for (const [key, value] of plant.config) {
      if ((await this.localConfig(clone, key)) !== value) continue;
      await exitCodeOf(['git', '-C', clone, '-c', 'core.fsmonitor=false', 'config', '--local', '--unset', key], undefined, CHECK_TIMEOUT_MS);
    }
    const { kept } = await removeCommitPlant(hooks, this.commitGpgScript);
    const parts = await this.commitPlantedParts(clone, hooks);
    return { ok: parts === 0, planted: parts > 0, parts, kept };
  }

  /** C7: a plaintext-named file in the clone root, for a host `git add` (`hidden`). Never over an existing one. */
  private async plantPlainFile(): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, error: 'NoClone' };
    return plantPlainFileIn(clone);
  }

  /** Removes the plaintext-named file only when it holds what `plantPlainFile` wrote. */
  private async unplantPlainFile(): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, error: 'NoClone' };
    return unplantPlainFileIn(clone);
  }

  /** Counts the marker files by kind and removes them. */
  private async takeMarkers(): Promise<{ markers: number; byKind: Record<string, number> }> {
    let names: string[] = [];
    try {
      names = await readdir(this.markerDir);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    const byKind: Record<string, number> = { fsmonitor: 0, clean: 0, 'post-index-change': 0, other: 0 };
    for (const name of names) {
      const kind = MARKER_KINDS.find((k) => name.startsWith(`${k}-`)) ?? 'other';
      byKind[kind] = (byKind[kind] ?? 0) + 1;
      await rm(join(this.markerDir, name), { recursive: true, force: true });
    }
    return { markers: names.length, byKind };
  }

  /**
   * E6: did a planted command run? Every git call here except the control's `add` carries the product's guard
   * (host-git.ts `runGit`, the same empty hooks folder). With `none`, also whether each staged blob is its file on disk.
   */
  private async markerCheck(step: Extract<Step, { step: 'markerCheck' }>): Promise<Result> {
    const clone = this.cloneHere();
    if (clone === undefined) return { ok: false, expect: step.expect, error: 'NoClone' };
    const git = await openGitContext(clone, join(this.ctx.ext.globalStorageUri.fsPath, GIT_EMPTY_HOOKS));
    if ('unavailable' in git) return { ok: false, expect: step.expect, error: 'GitUnavailable', reason: git.unavailable };
    const raw = await runGit(git, ['--no-optional-locks', 'diff', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev'], {
      maxBuffer: CACHED_RAW_MAX_BUFFER,
    });
    const staged = raw.code === 0 ? parseCachedRaw(raw.stdout) : undefined;
    if (staged === undefined) return { ok: false, expect: step.expect, error: 'GitFailed' };
    let controlExit: number | null | undefined;
    if (step.control === true) {
      if (staged.length === 0) return { ok: false, expect: step.expect, error: 'NoStagedPaths' };
      controlExit = await exitCodeOf(['git', '-C', clone, 'add', '--', ...staged.map((s) => s.path)], undefined, HOST_GIT_TIMEOUT_MS);
    }
    let stagedMatches: boolean | undefined;
    if (step.expect === 'none') {
      stagedMatches = true;
      for (const { path, oid } of staged) {
        const full = safeCloneFile(clone, path);
        const info = full === undefined ? undefined : await lstat(full).catch(() => undefined);
        const data = full !== undefined && info?.isFile() === true ? await readFile(full).catch(() => undefined) : undefined;
        if (data === undefined || gitBlobId(data, git.objectFormat) !== oid) stagedMatches = false;
      }
    }
    const { markers, byKind } = await this.takeMarkers();
    const verdict = markerCheckResult({ expect: step.expect, markers, staged: staged.length, stagedMatches, controlExit, minStaged: step.minStaged });
    return { ok: verdict.ok, expect: step.expect, markers, byKind, staged: staged.length, stagedEnough: verdict.stagedEnough, stagedMatches, controlExit };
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
  const harness = new Harness(ctx, queue, log, join(dirname(logFile), 'm4-marker'));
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
  const extVolume = process.env.SBUILD_DEV_EXT_VOLUME;
  // A bad name throws at the start of the container: the user's volume must not be used instead.
  if (extVolume !== undefined) ctx.devRunArgs = (args) => withExtVolume(args, extVolume);
  ctx.log('dev harness active');
  void harness.run().catch((err) => log.write({ type: 'harnessFailed', ...errorFields(err) }));
}
