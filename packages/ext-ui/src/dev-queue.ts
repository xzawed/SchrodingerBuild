// Dev harness step queue: parsing, validation and scripted prompt answers. Dev build only; no vscode.
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { BUILTIN_DEV_IMAGES, type BuiltinDevImage, type PingResult, isBuiltinDevImage, parseRepoApplyResult } from '@sbuild/ext-protocol';
import { withoutGitPointers } from './host-git.js';
import { isEndSessionReason } from './notices.js';
import { BUTTONS, INPUT_IDS, MESSAGE_IDS, PICK_FOLDER_IDS, PICK_IDS, SECRET_INPUT_IDS, isButtonPrompt, type ButtonPromptId, type MessageId } from './prompt-ids.js';
import { activeKey, detectNoticeKey, installAttemptsKey, noticeKey } from './state-keys.js';

// ---- globalState / SecretStorage keys of the harness (never secrets, except the documented canary) ----

export const DEV_PREFIX = 'sbuild.dev/';
export const PROGRESS_KEY = `${DEV_PREFIX}progress`;
export const PENDING_KEY = `${DEV_PREFIX}pending`;
export const DONE_KEY = `${DEV_PREFIX}done`;
export const totpStepKey = (account: string) => `${DEV_PREFIX}totpStep/${account}`;
/** SecretStorage; the dev-build-only canary exception of the plan. */
export const CANARY_SECRET_KEY = `${DEV_PREFIX}canary`;

/**
 * Where an activating harness goes on. Before a step that switches windows the harness writes the next index
 * (`PROGRESS_KEY`) and then that step (`PENDING_KEY`). The window that came up without the clone after B11 read the
 * second write and an older first one (2026-11-29), so the switching step bounds the start from below.
 */
export function resumeAt(progressNext: number | undefined, pendingIndex: number | undefined): number {
  const next = progressNext ?? 0;
  return pendingIndex === undefined ? next : Math.max(next, pendingIndex + 1);
}

// ---- queue -------------------------------------------------------------------------------------

export type WindowKind = 'local' | 'container';
export interface Position {
  line: number;
  character: number;
}
export type Condition =
  | { kind: 'remoteName'; equals: WindowKind }
  | { kind: 'stateCount'; family: StateFamily; count: number }
  | { kind: 'wsEngineRunning' }
  | { kind: 'command'; id: string }
  /** A container workspace file whose content has this SHA-256 (hex). */
  | { kind: 'fileSha256'; path: string; sha256: string }
  /** A container workspace file whose content is the canary content. Exactly one of `path` or `dir`. */
  | { kind: 'fileMatchesCanary'; path: string }
  /** The file `canaryWrite {dir}` wrote: `<dir>/<canary name>`. */
  | { kind: 'fileMatchesCanary'; dir: string }
  /** The file is open, clean, and its editor text hashes the same as the disk bytes. */
  | { kind: 'docMatchesDisk'; path: string }
  /** This notification id was shown in this extension host since the harness started. */
  | { kind: 'messageShown'; id: MessageId };

/**
 * `canary`: the SecretStorage canary. `canaryTerminal`, `canaryTest`, `canaryDebug`: the per-channel canaries derived
 * from it (`channelCanary`). `session`: this container window's edit session token and its keys. `importSource`: the
 * queue's import folder path, both slash forms. `m4Canary`: the `head`, `ours` and `theirs` canaries derived from the
 * queue's `m4Seed` (content needles). `m4CanaryName`: the `name` canary (content and name needle, like `canary`'s name).
 */
export const SCAN_VALUES = ['canary', 'canaryTerminal', 'canaryTest', 'canaryDebug', 'session', 'importSource', 'm4Canary', 'm4CanaryName'] as const;
export type ScanValue = (typeof SCAN_VALUES)[number];
/** Values `containerCheck` may write to the command's standard input. `gitEmail` is the host's global git e-mail. */
export const CHECK_STDIN = ['canary', 'canaryTerminal', 'canaryTest', 'canaryDebug', 'gitEmail'] as const;
export type CheckStdin = (typeof CHECK_STDIN)[number];
/** Values `hostCheck` may write to standard input: the canaries that go into files (M5-B3: the cache volume search). */
export const HOST_CHECK_STDIN = ['canary', 'canaryTest'] as const;
export type HostCheckStdin = (typeof HOST_CHECK_STDIN)[number];
/** `hostCheck` without `timeoutMs` (M5-B3 plan, B4 harness): a `docker run` may pull its image first. */
export const HOST_CHECK_TIMEOUT_MS = 600_000;
export type CanaryChannel = 'terminal' | 'test' | 'debug';
export const FIXTURE_LANGS = BUILTIN_DEV_IMAGES;
export type FixtureLang = BuiltinDevImage;

/**
 * M3-B design 7: a different canary per channel, so a hit tells which channel it came from without reading the key.
 * An identifier in every fixture language: `c` + the channel's first letter + `_` + 32 hex digits.
 */
export function channelCanary(content: string, channel: CanaryChannel): string {
  return `c${channel[0]}_${createHash('sha256').update(`${content}\0${channel}`).digest('hex').slice(0, 32)}`;
}

// ---- M4 (plan 2026-12-05 Task 8, design chapter 8) ---------------------------------------------

/** First arguments `hostGit` takes: what a user does to the clone. Anything else (`gc`, `-c`, `--exec-path`) is refused. */
export const HOST_GIT_COMMANDS = [
  'add',
  'commit',
  'push',
  'pull',
  'fetch',
  'merge',
  'rebase',
  'cherry-pick',
  'checkout',
  'switch',
  'reset',
  'rm',
  'config',
  'worktree',
] as const;
export type HostGitCommand = (typeof HOST_GIT_COMMANDS)[number];
/** The counts of `WS.gitSummary` a `gitSummary` step can expect; `quickDiffServed` is a lower bound. */
export const GIT_SUMMARY_FIELDS = ['conflicts', 'changes', 'untracked', 'unreadable', 'quickDiffServed'] as const;
export type GitSummaryField = (typeof GIT_SUMMARY_FIELDS)[number];
export type GitSummaryExpect = Partial<Record<GitSummaryField, number>>;
/** `head`: `sbuild.git.open` (HEAD on the left). `ours`, `theirs`: `sbuild.git.compareSides` (ours left, theirs right). */
export const GIT_OPEN_SIDES = ['head', 'ours', 'theirs'] as const;
export type GitOpenSide = (typeof GIT_OPEN_SIDES)[number];
/** `sbuild.git.<action>`, always with `{ confirmed: true }`. */
export const GIT_ACTIONS = ['merge', 'markResolved', 'keepRemaining', 'deleteFile'] as const;
export type GitAction = (typeof GIT_ACTIONS)[number];
/** `merge-conflict.accept.all-<which>` of the editor's built-in merge conflict extension. */
export const ACCEPT_WHICH = ['current', 'incoming', 'both'] as const;
export type AcceptWhich = (typeof ACCEPT_WHICH)[number];
/** `head`, `ours`, `theirs`: a line of file content. `name`: a file name. */
export const M4_CHANNELS = ['head', 'ours', 'theirs', 'name'] as const;
export type M4Channel = (typeof M4_CHANNELS)[number];
export const MARKER_EXPECT = ['none', 'some'] as const;
export type MarkerExpect = (typeof MARKER_EXPECT)[number];
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * The canary of one channel: hex SHA-256 of `<seed>:<channel>`. Only the harness derives it, in memory; the rendered
 * queue holds the seed, never a canary, so a scan of `%TEMP%` does not find one there. 64 characters, well over the
 * 16-byte needle minimum.
 */
export function m4DerivedCanary(seed: string, channel: M4Channel): string {
  return createHash('sha256').update(`${seed}:${channel}`).digest('hex');
}

/** git's blob id of `data`: the object header and the bytes, hashed with the repository's object format. */
export function gitBlobId(data: Buffer, format: 'sha1' | 'sha256'): string {
  return createHash(format).update(`blob ${data.length}\0`).update(data).digest('hex');
}

const RAW_RECORD = /^:[0-7]{6} [0-7]{6} (?:[0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([A-Z])[0-9]*$/;
const STAGED_STATUS = new Set(['A', 'M', 'T']);

/**
 * The staged blobs in `git diff --cached --raw -z --no-renames --no-abbrev` output: added, modified and type-changed
 * paths with their index object id. Deletions, unmerged paths and intent-to-add entries (no blob) are left out.
 * Undefined when the output does not frame exactly or a path could leave the clone.
 */
export function parseCachedRaw(out: Buffer): Array<{ path: string; oid: string }> | undefined {
  const text = out.toString('utf8');
  if (text === '') return [];
  if (!text.endsWith('\0')) return undefined;
  const parts = text.slice(0, -1).split('\0');
  if (parts.length % 2 !== 0) return undefined;
  const staged: Array<{ path: string; oid: string }> = [];
  for (let i = 0; i < parts.length; i += 2) {
    const match = RAW_RECORD.exec(parts[i] ?? '');
    const path = parts[i + 1];
    if (match === null || !isSafeRelPath(path)) return undefined;
    const [, oid, status] = match;
    if (oid === undefined || status === undefined || !STAGED_STATUS.has(status) || /^0+$/.test(oid)) continue;
    staged.push({ path, oid });
  }
  return staged;
}

const MARKER_LINE = /^(?:<{7}|\|{7}|>{7})(?: |\r?$)|^={7}\r?$/;

/** Lines of `text` that are conflict marker lines (`<<<<<<<`, `|||||||`, `=======`, `>>>>>>>`). */
export function countConflictMarkers(text: string): number {
  return text.split('\n').filter((line) => MARKER_LINE.test(line)).length;
}

export type GitSummaryCounts = { available: boolean } & Record<GitSummaryField, number>;

/** The counts of a `WS.gitSummary` answer; anything else in it is dropped. Undefined when it is not one. */
export function readGitSummary(raw: unknown): GitSummaryCounts | undefined {
  if (!isObj(raw) || typeof raw.available !== 'boolean') return undefined;
  const out = { available: raw.available } as GitSummaryCounts;
  for (const field of GIT_SUMMARY_FIELDS) {
    const v = raw[field];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return undefined;
    out[field] = v;
  }
  return out;
}

/** Every expected count is met (`quickDiffServed` at least), on a state the container has: zeros before one do not match. */
export function summaryMatches(summary: GitSummaryCounts, expect: GitSummaryExpect): boolean {
  if (!summary.available) return false;
  return GIT_SUMMARY_FIELDS.every((field) => {
    const want = expect[field];
    if (want === undefined) return true;
    return field === 'quickDiffServed' ? summary[field] >= want : summary[field] === want;
  });
}

/** `MergeAction` of the workspace extension (git-model.ts). */
const MERGE_ACTIONS = [
  'written',
  'stale',
  'edited',
  'unsaved',
  'binary',
  'too-large',
  'too-complex',
  'waiting-keys',
  'unreadable',
  'not-applicable',
  'failed',
] as const;
const RESOLVE_ERRORS = ['no-session', 'busy', 'failed'] as const;
const RESOLVE_COUNTS = ['resolved', 'failed', 'refused', 'unsettled'] as const;
export type ResolveCounts = Record<(typeof RESOLVE_COUNTS)[number], number>;
export type GitActionOutcome = string | ResolveCounts | { error: string };

/**
 * What a `sbuild.git.*` command returned, as a loggable outcome: a `MergeAction`, the resolve counts or the resolve
 * error code. Anything else is `invalid`. `ok` when the action was done: `written`, or one path resolved with nothing
 * failed or left unsettled.
 */
export function gitActionResult(action: GitAction, raw: unknown): { ok: boolean; outcome: GitActionOutcome } {
  if (action === 'merge') {
    return typeof raw === 'string' && oneOf(MERGE_ACTIONS)(raw) ? { ok: raw === 'written', outcome: raw } : { ok: false, outcome: 'invalid' };
  }
  if (!isObj(raw)) return { ok: false, outcome: 'invalid' };
  if (Object.hasOwn(raw, 'error')) {
    const error = raw.error;
    return typeof error === 'string' && oneOf(RESOLVE_ERRORS)(error) ? { ok: false, outcome: { error } } : { ok: false, outcome: 'invalid' };
  }
  const counts = {} as ResolveCounts;
  for (const field of RESOLVE_COUNTS) {
    const v = raw[field];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return { ok: false, outcome: 'invalid' };
    counts[field] = v;
  }
  return { ok: counts.resolved >= 1 && counts.failed === 0 && counts.unsettled === 0, outcome: counts };
}

/** First line after the shebang of the planted hook; `unplantHost` removes only a hook that has it. */
export const PLANT_SIGNATURE = '# sbuild-dev M4 plant';
/** The planted work-tree `.gitattributes`: every path through the `mark` filter. */
export const PLANT_ATTRIBUTES = '* filter=mark\n';

/**
 * E6's plant (design 8): a `core.fsmonitor` command, a `filter.mark.clean` command and a `post-index-change` hook, each
 * creating a new file in `markerDir` when git runs it. git runs all three through its shell (Git for Windows: MSYS sh),
 * so the folder goes in with `/` separators and single quotes; a folder whose path holds a quote is refused.
 */
export function plantCommands(markerDir: string): { fsmonitor: string; clean: string; hook: string; attributes: string } {
  if (markerDir.includes("'")) throw named('MarkerPathQuote');
  const dir = markerDir.replaceAll('\\', '/');
  const touch = (kind: string) => `mkdir -p '${dir}' && : > '${dir}/${kind}-'$$`;
  return {
    // git appends the hook's arguments ("$@"); `false` ignores them, and a failed query makes git scan the work tree.
    fsmonitor: `${touch('fsmonitor')}; false`,
    // Passes the content through: a control run's `git add` must stage what is on disk, since it gets committed.
    clean: `${touch('clean')}; cat`,
    hook: `#!/bin/sh\n${PLANT_SIGNATURE}\n${touch('post-index-change')}\nexit 0\n`,
    attributes: PLANT_ATTRIBUTES,
  };
}

/**
 * The clone's own hooks folder: `<common git dir>/hooks`, from `git rev-parse --git-common-dir` output resolved against
 * the clone (the common dir of a worktree is its main clone's). Not `--git-path hooks`, which follows `core.hooksPath`:
 * a global value would take the plant out of the clone (Grok review of PR #127).
 */
export function cloneHooksFolder(clone: string, commonDirOutput: string): string | undefined {
  const common = commonDirOutput.replace(/\r?\n$/, '');
  return common === '' ? undefined : join(resolve(clone, common), 'hooks');
}

/** `child` is under `parent` (not `parent` itself), compared as resolved paths. */
export function insideFolder(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

const SCRIPTED_GIT_ENV = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no', GIT_TERMINAL_PROMPT: '0' } as const;

/**
 * The environment of every git the harness starts: without what could point it at another repository (host-git.ts's
 * list, Grok review of PR #127), and with no editor or prompt waiting for a person (a merge or `rebase --continue`
 * message is taken as it is). Nothing else changes: `hostGit` models the user's own git, so no guard is added.
 */
export function harnessGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...withoutGitPointers(env, Object.keys(SCRIPTED_GIT_ENV)), ...SCRIPTED_GIT_ENV };
}

/**
 * `markerCheck`'s verdict. `none`: no marker and every staged blob is its file on disk. `some`: a marker, and the
 * control's `add` (if any) ran to an exit. Either way at least `minStaged` paths must be staged when it is given, since
 * `stagedMatches` also holds with nothing staged; `stagedEnough` is reported only then.
 */
export function markerCheckResult(r: {
  expect: MarkerExpect;
  markers: number;
  staged: number;
  stagedMatches: boolean | undefined;
  controlExit: number | null | undefined;
  minStaged?: number;
}): { ok: boolean; stagedEnough?: boolean } {
  const pass = r.expect === 'none' ? r.markers === 0 && r.stagedMatches === true : r.markers > 0 && r.controlExit !== null;
  if (r.minStaged === undefined) return { ok: pass };
  const stagedEnough = r.staged >= r.minStaged;
  return { ok: pass && stagedEnough, stagedEnough };
}

function named(name: string): Error {
  return Object.assign(new Error(name), { name });
}

/** Commands the harness may run. Anything else stays a `waitFor` registration check. */
export const DEV_COMMAND_IDS = ['sbuild.rekey', 'sbuild.importCode'] as const;
export type DevCommandId = (typeof DEV_COMMAND_IDS)[number];
/** Canary file name suffixes, so that a language server picks the file up: each fixture language's (`CANARY_FIXTURES`), then `.txt`. */
export const CANARY_SUFFIXES = ['.go', '.py', '.rs', '.ts', '.cpp', '.java', '.cs', '.txt'] as const;
export type CanarySuffix = (typeof CANARY_SUFFIXES)[number];
export const TREE_ROOTS = ['importSource', 'workspace'] as const;
export type TreeRoot = (typeof TREE_ROOTS)[number];
export const PROFILE_DIRS = ['logs', 'User/globalStorage', 'User/workspaceStorage', 'Backups'] as const;
export type ProfileDir = (typeof PROFILE_DIRS)[number];
/** `path` and `profile` only. `modifiedSinceMs` skips old files, not folders. `locations` asks for up to 50 redacted hit paths. */
export interface PathScanOptions {
  modifiedSinceMs?: number;
  skipExtensions?: string[];
  maxFileBytes?: number;
  skipDirs?: string[];
  locations?: true;
  /** The step fails when more files than this were read here; a missing folder then counts as none (`scanVerdict`). */
  maxFiles?: number;
}

/**
 * Labels are logged; paths, argv and cwd are not. In `command` argv, `{container}` becomes this
 * window's container name.
 */
export type ScanTarget =
  | { kind: 'path'; label: string; path: string; options?: PathScanOptions }
  | { kind: 'git'; label: string; path: string }
  | { kind: 'profile'; label: string; dir: ProfileDir; options?: PathScanOptions }
  | { kind: 'command'; label: string; argv: string[]; cwd?: string };

interface Common {
  /** Scripted answers by prompt id, for this step only. */
  answers?: Record<string, string>;
  continueOnFail?: boolean;
  /** Run only in this kind of window; elsewhere the harness waits for the next activation. */
  window?: WindowKind;
}

/** One value `debugValues` compares: `variable`, or its child by name (`[1]`, a field). */
export interface DebugValue {
  variable: string;
  child?: string;
  expect: string;
}

export type Step = Common &
  (
    | { step: 'login'; account: string; server?: string; expectError?: string }
    | { step: 'connect'; server: string; projectId: string }
    | { step: 'startEditing'; account?: string; devImage?: BuiltinDevImage; server?: string; switchTimeoutMs?: number }
    | { step: 'stopEditing'; switchTimeoutMs?: number }
    | { step: 'closeWindow'; switchTimeoutMs?: number }
    | { step: 'wait'; ms: number }
    | { step: 'mark'; label: string }
    | { step: 'writeFile'; path: string; content: string }
    | { step: 'renameFile'; from: string; to: string }
    | { step: 'deleteFile'; path: string; recursive?: boolean }
    | { step: 'mkdir'; path: string }
    | { step: 'openUntitled'; content: string }
    /** An untitled editor with the canary content. */
    | { step: 'openUntitled'; canary: true }
    /** Replaces a workspace file's editor text without saving (the editor stays dirty until auto save). */
    | { step: 'editUnsaved'; path: string; content: string }
    /** `editUnsaved` with the canary content. */
    | { step: 'editCanary'; path: string }
    /**
     * Editor and disk state of a workspace file: open, dirty, SHA-256 of the editor text and of the file.
     * With `matchCanary`, only whether each equals the canary content (no hashes).
     */
    | { step: 'docState'; path: string; matchCanary?: true }
    | { step: 'hashWorkspace'; paths: string[] }
    /**
     * Counts `<path>.sbuild-<kind>-*` copies next to `path` (kind defaults to `conflict`) and hashes their
     * contents; with `matchCanary`, only how many equal the canary content.
     */
    | { step: 'conflictCopies'; path: string; kind?: CopyKind; matchCanary?: true }
    | {
        step: 'languageCheck';
        path: string;
        completion?: Position;
        definition?: Position;
        diagnostics?: boolean;
        tries?: number;
        intervalMs?: number;
      }
    /** Writes the canary file (under `dir`); reuses the stored canary, so one run has one canary. */
    | { step: 'canaryWrite'; dir?: string; suffix?: CanarySuffix }
    /** Opens the canary file without editing it. */
    | { step: 'canaryOpen'; dir?: string; suffix?: CanarySuffix }
    /** Searches the workspace for the canary content (search view), then waits. */
    | { step: 'searchCanary'; waitMs?: number }
    /** Types the canary name into quick open, waits, and closes it. */
    | { step: 'quickOpenCanary'; waitMs?: number }
    /** Reads this extension's own status bar item; logs flags and the command id, not the text. */
    | { step: 'statusBar' }
    /** Ends this container window's session as if for `reason`. */
    | { step: 'endNow'; reason: DevEndReason }
    /** File count and counts per header DEK version in this clone's host data folder. */
    | { step: 'hostFiles'; dir: HostDataDir }
    /** Header DEK version of the repository file of a plaintext path (container window). */
    | { step: 'repoVersion'; path: string }
    | { step: 'untitledCount' }
    | { step: 'cleanup' }
    /**
     * Runs a UI command and waits until it returns. Modal answers come from the step or the queue. `account` answers
     * the login prompts inside it (`sbuild.importCode` logs in before it starts the container).
     */
    | { step: 'command'; id: DevCommandId; account?: string }
    /** Header versions of every non-ignored file in this window's host clone. Counts only; no paths. */
    | { step: 'repoVersions' }
    /** Opens a workspace file without editing it. */
    | { step: 'openFile'; path: string }
    /**
     * Closes every editor tab of the container window, so the next session of the clone does not restore them
     * (M8 Task 5). Refuses when a tab has unsaved changes, so no save prompt can stop the queue.
     */
    | { step: 'closeEditors' }
    /**
     * SHA-256 of the sorted (relative path, size, sha256) list of regular files under `root`.
     * `importSource` is the queue's host folder. `workspace` is this container window.
     */
    | { step: 'treeDigest'; root: TreeRoot; exclude?: string[] }
    | { step: 'secretScan'; values: ScanValue[]; targets: ScanTarget[]; timeoutMs?: number }
    /**
     * Writes a failing test whose name and failure text are `canaryTest` under `dir`, and `terminal-canary.b64` at the
     * workspace root: `canaryTerminal` in base64, so only a decoding command's output holds the terminal canary.
     */
    | { step: 'canaryFixture'; lang: FixtureLang; dir: string }
    /** A new terminal that echoes `canaryTerminal` and decodes `terminal-canary.b64`. */
    | { step: 'terminalCanary'; cwd?: string }
    /** Runs a workspace task by label and waits for its process to end (`detach`: to start). */
    | { step: 'runTask'; label: string; timeoutMs: number; detach?: true }
    /** `testing.runAll` after `discoverMs`. */
    | { step: 'runTests'; discoverMs: number; timeoutMs: number }
    /**
     * A breakpoint at `file:line` (1-based), then the launch configuration by name. Stops there, steps once, and
     * compares `variable` with `expect` in memory. Results: booleans and line numbers. `keepStopped` leaves it stopped.
     * `debugType` (here and in the next two): the stopped session must be of that type (M8: a CodeLLDB `lldb` session
     * left in the extension volume must not pass for `lldb-dap`).
     */
    | {
        step: 'debugRun';
        config: string;
        file: string;
        line: number;
        variable: string;
        expect: string;
        timeoutMs: number;
        keepStopped?: true;
        debugType?: string;
      }
    /** M8 R3: like `debugRun` without the step; where it stops, each value is compared in memory. Results: booleans. */
    | { step: 'debugValues'; config: string; file: string; line: number; values: DebugValue[]; debugType?: string; timeoutMs: number }
    /**
     * M8 R4: a breakpoint at `file:line`, then the lens at `pick` (from 0) of the editor's lens list for `lensLine`
     * (`codelens.showLensesInCurrentLine`), until it stops there. Lens titles are not logged.
     */
    | { step: 'lensDebug'; file: string; lensLine: number; pick: number; line: number; debugType?: string; timeoutMs: number }
    /** `canaryDebug` as a breakpoint condition, a logpoint, a function breakpoint, a watch and a debug console input. */
    | { step: 'debugInputs'; config: string; file: string; line: number; timeoutMs: number }
    /**
     * `docker exec -i <this window's container> ...argv` from the host. The value goes to standard input only; the
     * output is discarded and only the exit code is compared.
     */
    | { step: 'containerCheck'; label: string; argv: string[]; stdin?: CheckStdin; expectExit: number; timeoutMs?: number }
    /**
     * `docker ...argv` on the host, for what only the outside of the container can see (M5-B3: the Maven cache volume).
     * The value goes to standard input only; the output is discarded and only the exit code is compared.
     */
    | { step: 'hostCheck'; label: string; argv: string[]; stdin?: HostCheckStdin; expectExit: number; timeoutMs?: number }
    /** From the host: 127.0.0.1 connects, every non-loopback IPv4 does not, and docker publishes no port. */
    | { step: 'portCheck'; port: number; timeoutMs: number; expectBody?: string }
    /** `df -B1 --output=size /workspace` in this window's container equals `expect`. */
    | { step: 'workspaceBytes'; expect: number }
    | { step: 'probe' }
    | { step: 'stateCheck' }
    | { step: 'waitFor'; condition: Condition; timeoutMs: number; pollMs?: number }
    // ---- M4 (design chapter 8) ----
    /**
     * `git -C <this window's host clone> ...args`, as a user runs it: without the product's guard. The first argument
     * is one of `HOST_GIT_COMMANDS`. The output is discarded; only the exit code is compared (`expectExit`, default 0).
     */
    | { step: 'hostGit'; args: string[]; expectExit?: number }
    /** Polls `WS.gitSummary` until every count in `expect` matches (`quickDiffServed`: at least). */
    | { step: 'gitSummary'; expect: GitSummaryExpect; timeoutMs: number }
    /**
     * `head`: `sbuild.git.open`; `ours`, `theirs`: `sbuild.git.compareSides`. Checks that the diff tab's `sbuild-git:`
     * side is `/<path>` and, with `sha256`, that its text hashes to it. Logs booleans and a fixed reason only.
     */
    | { step: 'gitOpen'; path: string; side: GitOpenSide; sha256?: string; timeoutMs: number }
    /** `sbuild.git.<action>` with `{ confirmed: true }`; waits up to `timeoutMs` for it to return. */
    | { step: 'gitAction'; action: GitAction; path: string; timeoutMs: number }
    /** Opens the file, runs `merge-conflict.accept.all-<which>` and saves; logs the marker lines left. */
    | { step: 'acceptConflicts'; path: string; which: AcceptWhich }
    /**
     * `head`, `ours`, `theirs`: appends that channel's canary as a line at the end of the workspace file `path`.
     * `name`: creates the empty file `<path>/m4-<canary>.txt`; `open` also opens it (E4's positive control).
     */
    | { step: 'writeCanaryLine'; path: string; channel: M4Channel; open?: true }
    /** Plants E6's fsmonitor, clean filter, `post-index-change` hook and work-tree `.gitattributes` in this window's clone. */
    | { step: 'plantHost' }
    /** Removes what `plantHost` planted, and only that. */
    | { step: 'unplantHost' }
    /**
     * Counts the planted commands' marker files and removes them. `control` first runs an unguarded `git add` of the
     * staged paths. With `none`, also whether every staged blob equals its file on disk.
     */
    | { step: 'markerCheck'; expect: MarkerExpect; control?: true; minStaged?: number }
    // ---- M7 (Task 10) ----
    /**
     * Calls `sbuild.ui.repo.apply` with `{ ops }` as written (a wrong shape is allowed, to see `invalid`) and compares
     * the answer's result kinds with `expect`. Logs the kinds only.
     */
    | { step: 'repoApply'; label: string; ops: unknown[]; expect: RepoApplyKind[] | 'invalid' }
    /**
     * Makes `JUNCTION_NAME` in this window's clone, a junction (a folder symlink off Windows) to a folder outside the
     * clone holding a file and a `.sbtmp-` file, and remembers that folder's hash.
     */
    | { step: 'plantJunction' }
    /** Whether the outside folder still has that hash; then removes the junction and the folder. */
    | { step: 'unplantJunction' }
  );
export type StepName = Step['step'];

// ---- M7 (Task 10) ----

export const REPO_APPLY_KINDS = ['ok', 'changed', 'rejected', 'failed', 'no-session'] as const;
export type RepoApplyKind = (typeof REPO_APPLY_KINDS)[number];
/** More than `MAX_REPO_OPS` (256), so a queue can also send a call the command refuses for its size. */
const MAX_APPLY_OPS = 300;
/** `plantJunction`'s name in the clone: the encrypted-name form (32 base32 letters), so the host's path checks reach it. */
export const JUNCTION_NAME = 'j'.repeat(32);

/** The answer's result kinds (`invalid`, or `malformed` for any other shape) and whether they are `expect`. */
export function repoApplyVerdict(
  answer: unknown,
  opsCount: number,
  expect: readonly RepoApplyKind[] | 'invalid',
): { ok: boolean; got: string[] | 'invalid' | 'malformed' } {
  const parsed = parseRepoApplyResult(answer, opsCount);
  if (parsed === undefined) return { ok: false, got: 'malformed' };
  if ('invalid' in parsed) return { ok: expect === 'invalid', got: 'invalid' };
  const got = parsed.results.map((r) => r.kind);
  return { ok: expect !== 'invalid' && got.length === expect.length && got.every((k, i) => k === expect[i]), got };
}

export const COPY_KINDS = ['conflict', 'draft'] as const;
export type CopyKind = (typeof COPY_KINDS)[number];
export const DEV_END_REASONS = ['expired', 'revoked', 'unreachable'] as const;
export type DevEndReason = (typeof DEV_END_REASONS)[number];
/** M7 Task 10 (R4): `outbox` too, to see that a crashed session's entries were removed. */
export const HOST_DATA_DIRS = ['drafts', 'ignored', 'outbox'] as const;
export type HostDataDir = (typeof HOST_DATA_DIRS)[number];

const oneOf =
  <T extends string>(values: readonly T[]) =>
  (v: string): v is T =>
    (values as readonly string[]).includes(v);

export interface Queue {
  runId: string;
  /** Answers to notification buttons outside any step (e.g. at activation); by prompt id. */
  defaults: Record<string, string>;
  /** Absolute host path of the plaintext import folder. Never logged. Default answer of the folder prompt. */
  importSource?: string;
  /** 64 hex digits the M4 canaries are derived from (`m4DerivedCanary`). Never logged. */
  m4Seed?: string;
  steps: Step[];
}

/** `at` names the offending field (e.g. `steps.3.path`); it never carries a value. */
export class QueueError extends Error {
  constructor(readonly at: string) {
    super(`invalid queue at ${at}`);
    this.name = 'QueueError';
  }
}

export const SAFE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const COMMAND_ID = /^[A-Za-z0-9._-]{1,128}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_MS = 60 * 60_000;
const MAX_CONTENT = 1_000_000;
/** `portCheck`'s `expectBody`: a fixture marker only, so no canary or free text can be put there (M5-A plan). */
const EXPECT_BODY = /^m3b-[a-z0-9]{1,16}$/;

/** Workspace-relative path with `/` separators, no `.`/`..`/empty segments. */
export function isSafeRelPath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 4096) return false;
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0') || /^[A-Za-z]:/.test(p)) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function allowKeys(o: Obj, at: string, keys: readonly string[]): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new QueueError(`${at}.${k}`);
}

function str(o: Obj, k: string, at: string, test: (v: string) => boolean = () => true): string {
  const v = o[k];
  if (typeof v !== 'string' || !test(v)) throw new QueueError(`${at}.${k}`);
  return v;
}

function optStr(o: Obj, k: string, at: string, test?: (v: string) => boolean): string | undefined {
  return o[k] === undefined ? undefined : str(o, k, at, test);
}

function int(o: Obj, k: string, at: string, min: number, max: number): number {
  const v = o[k];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new QueueError(`${at}.${k}`);
  return v;
}

function optInt(o: Obj, k: string, at: string, min: number, max: number): number | undefined {
  return o[k] === undefined ? undefined : int(o, k, at, min, max);
}

function optBool(o: Obj, k: string, at: string): boolean | undefined {
  const v = o[k];
  if (v !== undefined && typeof v !== 'boolean') throw new QueueError(`${at}.${k}`);
  return v;
}

/** A flag that is either absent or exactly `true`. */
function optTrue(o: Obj, k: string, at: string): true | undefined {
  const v = o[k];
  if (v !== undefined && v !== true) throw new QueueError(`${at}.${k}`);
  return v;
}

function position(o: Obj, k: string, at: string): Position | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  if (!isObj(v)) throw new QueueError(`${at}.${k}`);
  allowKeys(v, `${at}.${k}`, ['line', 'character']);
  return { line: int(v, 'line', `${at}.${k}`, 0, 1_000_000), character: int(v, 'character', `${at}.${k}`, 0, 1_000_000) };
}

const isUrlish = (v: string) => v.length > 0 && v.length <= 2048;
const isUuidish = (v: string) => /^[0-9A-Fa-f-]{36}$/.test(v);
const isDevImage = (v: string): v is BuiltinDevImage => isBuiltinDevImage(v);

/** Button prompt choice ids plus `dismiss` (as if the notification were closed). */
export function isChoice(id: ButtonPromptId, choice: string): boolean {
  return choice === 'dismiss' || Object.hasOwn(BUTTONS[id], choice);
}

function answers(v: unknown, at: string, onlyButtons: boolean): Record<string, string> {
  if (v === undefined) return {};
  if (!isObj(v)) throw new QueueError(at);
  const out: Record<string, string> = {};
  for (const [id, value] of Object.entries(v)) {
    const where = `${at}.${id}`;
    if (typeof value !== 'string') throw new QueueError(where);
    if (isButtonPrompt(id)) {
      if (!isChoice(id, value)) throw new QueueError(where);
    } else if (onlyButtons || (SECRET_INPUT_IDS as readonly string[]).includes(id)) {
      throw new QueueError(where);
    } else if (id === 'devImage') {
      if (!isDevImage(value)) throw new QueueError(where);
    } else if (id === 'server') {
      if (!isUrlish(value)) throw new QueueError(where);
    } else if (id === 'projectId') {
      if (!isUuidish(value)) throw new QueueError(where);
    } else if ((PICK_FOLDER_IDS as readonly string[]).includes(id)) {
      if (!isAbsPath(value)) throw new QueueError(where);
    } else if (!(INPUT_IDS as readonly string[]).includes(id) && !(PICK_IDS as readonly string[]).includes(id)) {
      throw new QueueError(where);
    }
    out[id] = value;
  }
  return out;
}

export const STATE_FAMILIES = ['active', 'notice', 'detected', 'installAttempts', 'dev'] as const;
export type StateFamily = (typeof STATE_FAMILIES)[number];

function condition(v: unknown, at: string): Condition {
  if (!isObj(v)) throw new QueueError(at);
  switch (v.kind) {
    case 'remoteName':
      allowKeys(v, at, ['kind', 'equals']);
      return { kind: 'remoteName', equals: str(v, 'equals', at, (x) => x === 'local' || x === 'container') as WindowKind };
    case 'stateCount':
      allowKeys(v, at, ['kind', 'family', 'count']);
      return {
        kind: 'stateCount',
        family: str(v, 'family', at, (x) => (STATE_FAMILIES as readonly string[]).includes(x)) as StateFamily,
        count: int(v, 'count', at, 0, 1_000_000),
      };
    case 'wsEngineRunning':
      allowKeys(v, at, ['kind']);
      return { kind: 'wsEngineRunning' };
    case 'command':
      allowKeys(v, at, ['kind', 'id']);
      return { kind: 'command', id: str(v, 'id', at, (x) => COMMAND_ID.test(x)) };
    case 'fileSha256':
      allowKeys(v, at, ['kind', 'path', 'sha256']);
      return { kind: 'fileSha256', path: str(v, 'path', at, isSafeRelPath), sha256: str(v, 'sha256', at, (x) => /^[0-9a-f]{64}$/.test(x)) };
    case 'fileMatchesCanary': {
      allowKeys(v, at, ['kind', 'path', 'dir']);
      const hasPath = v.path !== undefined;
      const hasDir = v.dir !== undefined;
      if (hasPath === hasDir) throw new QueueError(hasPath ? `${at}.dir` : `${at}.path`);
      return hasPath
        ? { kind: 'fileMatchesCanary', path: str(v, 'path', at, isSafeRelPath) }
        : { kind: 'fileMatchesCanary', dir: str(v, 'dir', at, isSafeRelPath) };
    }
    case 'docMatchesDisk':
      allowKeys(v, at, ['kind', 'path']);
      return { kind: 'docMatchesDisk', path: str(v, 'path', at, isSafeRelPath) };
    case 'messageShown':
      allowKeys(v, at, ['kind', 'id']);
      return { kind: 'messageShown', id: str(v, 'id', at, oneOf(MESSAGE_IDS)) as MessageId };
    default:
      throw new QueueError(`${at}.kind`);
  }
}

const isAbsPath = (v: string) => v.length > 0 && v.length <= 4096 && !v.includes('\0') && (/^[A-Za-z]:[\\/]/.test(v) || v.startsWith('/') || v.startsWith('\\\\'));
const isArg = (v: string) => v.length > 0 && v.length <= 4096 && !v.includes('\0');
const SCAN_EXT = /^\.[a-z0-9]{1,16}$/;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;

function limitedStrings(v: unknown, at: string, max: number, test: (s: string) => boolean): string[] {
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && test(x))) throw new QueueError(at);
  return [...v];
}

function pathScanOptions(v: unknown, at: string): PathScanOptions | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v)) throw new QueueError(at);
  allowKeys(v, at, ['modifiedSinceMs', 'skipExtensions', 'maxFileBytes', 'skipDirs', 'locations', 'maxFiles']);
  const modifiedSinceMs = optInt(v, 'modifiedSinceMs', at, 0, MAX_SAFE_INT);
  const maxFileBytes = optInt(v, 'maxFileBytes', at, 1, MAX_SAFE_INT);
  const maxFiles = optInt(v, 'maxFiles', at, 0, MAX_SAFE_INT);
  const locations = optTrue(v, 'locations', at);
  const skipExtensions = v.skipExtensions === undefined ? undefined : limitedStrings(v.skipExtensions, `${at}.skipExtensions`, 32, (s) => SCAN_EXT.test(s));
  const skipDirs = v.skipDirs === undefined ? undefined : limitedStrings(v.skipDirs, `${at}.skipDirs`, 64, isSafeRelPath);
  const options: PathScanOptions = {};
  if (modifiedSinceMs !== undefined) options.modifiedSinceMs = modifiedSinceMs;
  if (skipExtensions !== undefined) options.skipExtensions = skipExtensions;
  if (maxFileBytes !== undefined) options.maxFileBytes = maxFileBytes;
  if (skipDirs !== undefined) options.skipDirs = skipDirs;
  if (locations !== undefined) options.locations = locations;
  if (maxFiles !== undefined) options.maxFiles = maxFiles;
  return Object.keys(options).length === 0 ? undefined : options;
}

function scanTarget(v: unknown, at: string): ScanTarget {
  if (!isObj(v)) throw new QueueError(at);
  const label = str(v, 'label', at, (x) => SAFE_NAME.test(x));
  switch (v.kind) {
    case 'path': {
      allowKeys(v, at, ['kind', 'label', 'path', 'options']);
      const options = pathScanOptions(v.options, `${at}.options`);
      const path = str(v, 'path', at, isAbsPath);
      return options === undefined ? { kind: 'path', label, path } : { kind: 'path', label, path, options };
    }
    case 'git':
      allowKeys(v, at, ['kind', 'label', 'path']);
      return { kind: 'git', label, path: str(v, 'path', at, isAbsPath) };
    case 'profile': {
      allowKeys(v, at, ['kind', 'label', 'dir', 'options']);
      const options = pathScanOptions(v.options, `${at}.options`);
      const dir = str(v, 'dir', at, (x) => (PROFILE_DIRS as readonly string[]).includes(x)) as ProfileDir;
      return options === undefined ? { kind: 'profile', label, dir } : { kind: 'profile', label, dir, options };
    }
    case 'command': {
      allowKeys(v, at, ['kind', 'label', 'argv', 'cwd']);
      const argv = v.argv;
      if (!Array.isArray(argv) || argv.length === 0 || argv.length > 64 || !argv.every((x) => typeof x === 'string' && isArg(x))) {
        throw new QueueError(`${at}.argv`);
      }
      const cwd = optStr(v, 'cwd', at, isAbsPath);
      return cwd === undefined ? { kind: 'command', label, argv: [...argv] } : { kind: 'command', label, argv: [...argv], cwd };
    }
    default:
      throw new QueueError(`${at}.kind`);
  }
}

function scanStep(v: Obj, at: string): { values: ScanValue[]; targets: ScanTarget[]; timeoutMs?: number } {
  const values = v.values;
  if (!Array.isArray(values) || values.length === 0 || !values.every((x) => typeof x === 'string' && oneOf(SCAN_VALUES)(x))) {
    throw new QueueError(`${at}.values`);
  }
  const targets = v.targets;
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > 100) throw new QueueError(`${at}.targets`);
  const parsed = targets.map((t, i) => scanTarget(t, `${at}.targets.${i}`));
  if (new Set(parsed.map((t) => t.label)).size !== parsed.length) throw new QueueError(`${at}.targets`);
  const timeoutMs = optInt(v, 'timeoutMs', at, 1_000, MAX_MS);
  return { values: [...new Set(values as ScanValue[])], targets: parsed, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
}

const COMMON = ['step', 'answers', 'continueOnFail', 'window'] as const;

function relList(v: unknown, at: string): string[] {
  if (!Array.isArray(v) || v.length > 1_000 || !v.every(isSafeRelPath)) throw new QueueError(at);
  return [...v];
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** `canaryFixture`'s file at the workspace root: `canaryTerminal` in base64, so only a decoding command prints it. */
export const TERMINAL_CANARY_FILE = 'terminal-canary.b64';

/**
 * Each fixture language's canary test file (M3-B design 7), failing with `canaryTest` as its name and text, and the
 * language's source suffix. Harness code, so it stays out of languages.ts; a missing language fails the type check.
 */
export const CANARY_FIXTURES: Record<
  FixtureLang,
  { suffix: Exclude<CanarySuffix, '.txt'>; files(dir: string, canaryTest: string): Array<{ path: string; content: string }> }
> = {
  go: {
    suffix: '.go',
    files: (dir, canaryTest) => [
      { path: `${dir}/canary.go`, content: 'package canary\n' },
      {
        path: `${dir}/canary_test.go`,
        content: `package canary\n\nimport "testing"\n\nfunc Test_${canaryTest}(t *testing.T) {\n\tt.Fatal("${canaryTest}")\n}\n`,
      },
    ],
  },
  python: {
    suffix: '.py',
    files: (dir, canaryTest) => [{ path: `${dir}/test_canary.py`, content: `def test_${canaryTest}():\n    assert False, "${canaryTest}"\n` }],
  },
  rust: {
    suffix: '.rs',
    files: (dir, canaryTest) => [{ path: `${dir}/canary.rs`, content: `#[test]\nfn ${canaryTest}() {\n    panic!("${canaryTest}");\n}\n` }],
  },
  node: {
    suffix: '.ts',
    files: (dir, canaryTest) => [
      { path: `${dir}/canary.test.ts`, content: `import { test } from 'vitest';\n\ntest('${canaryTest}', () => {\n  throw new Error('${canaryTest}');\n});\n` },
    ],
  },
  cpp: {
    suffix: '.cpp',
    files: (dir, canaryTest) => [
      { path: `${dir}/canary_test.cpp`, content: `#include <gtest/gtest.h>\n\nTEST(Canary, ${canaryTest}) {\n  FAIL() << "${canaryTest}";\n}\n` },
    ],
  },
  java: {
    suffix: '.java',
    // In package m3b, like the fixture's other test, so `dir` is src/test/java/m3b.
    files: (dir, canaryTest) => [
      {
        path: `${dir}/CanaryTest.java`,
        content:
          `package m3b;\n\nimport static org.junit.jupiter.api.Assertions.fail;\n\nimport org.junit.jupiter.api.Test;\n\n` +
          `class CanaryTest {\n  @Test\n  void ${canaryTest}() {\n    fail("${canaryTest}");\n  }\n}\n`,
      },
    ],
  },
  csharp: {
    suffix: '.cs',
    // `dir` is the test project's folder, whose `<Using Include="Xunit" />` brings `Fact` and `Assert`.
    files: (dir, canaryTest) => [
      {
        path: `${dir}/Canary.cs`,
        content: `namespace M3b.Tests;\n\npublic class Canary\n{\n    [Fact]\n    public void ${canaryTest}() => Assert.Fail("${canaryTest}");\n}\n`,
      },
    ],
  },
};

/** The files `canaryFixture` writes, by workspace-relative path. The test fails with `canaryTest` as its text. */
export function fixtureFiles(lang: FixtureLang, dir: string, canaryTest: string, canaryTerminal: string): Array<{ path: string; content: string }> {
  return [
    { path: TERMINAL_CANARY_FILE, content: `${Buffer.from(`${canaryTerminal}\n`, 'utf8').toString('base64')}\n` },
    ...CANARY_FIXTURES[lang].files(dir, canaryTest),
  ];
}

/** The local port of a forwarded URI (`asExternalUri`); none when the URI names no port (never a default 80). */
export function forwardedPort(uri: string): number | undefined {
  let port: string;
  try {
    port = new URL(uri).port;
  } catch {
    return undefined;
  }
  const n = Number(port);
  return port !== '' && Number.isInteger(n) && n > 0 && n < 65_536 ? n : undefined;
}

/** The size column of `df -B1 --output=size <path>`: a header line, then the number. */
export function parseDfSize(stdout: string): number | undefined {
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const size = lines[1];
  if (lines.length !== 2 || size === undefined || !/^[0-9]{1,16}$/.test(size)) return undefined;
  const n = Number(size);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** Ports with a host binding in a `docker inspect` port map (`{{json ...}}`); exposed-only ports (`null`) do not count. */
export function boundPortCount(json: string | undefined): number | undefined {
  if (json === undefined) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (v === null) return 0;
  if (!isObj(v)) return undefined;
  return Object.values(v).filter((b) => Array.isArray(b) && b.length > 0).length;
}

/** VS Code's `TestResultState` in a stored run record: passed, and failed or errored. */
const TEST_PASSED = 3;
const TEST_FAILED: readonly unknown[] = [4, 6];

/**
 * The counts of a stored test run record (`testResults/<id>.json`): its items, their own outcomes, and whether the
 * editor finished the run (`completedAt`). Only counts leave the harness, since the record holds test names and
 * failure messages (D5). Undefined when it is not a record.
 */
export function testResultCounts(record: unknown): { items: number; passed: number; failed: number; completed: boolean } | undefined {
  if (!isObj(record) || !Array.isArray(record.items)) return undefined;
  let passed = 0;
  let failed = 0;
  for (const item of record.items) {
    if (!isObj(item)) return undefined;
    if (item.ownComputedState === TEST_PASSED) passed += 1;
    else if (TEST_FAILED.includes(item.ownComputedState)) failed += 1;
  }
  return { items: record.items.length, passed, failed, completed: typeof record.completedAt === 'number' };
}

/** A launch configuration by name and a 1-based source line in the workspace. */
function debugTarget(v: Obj, at: string): { config: string; file: string; line: number; timeoutMs: number } {
  return {
    config: str(v, 'config', at, (x) => SAFE_NAME.test(x)),
    file: str(v, 'file', at, isSafeRelPath),
    line: int(v, 'line', at, 1, 1_000_000),
    timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
  };
}

/** A debug session type (`lldb-dap`, `go`, `coreclr`). */
const DEBUG_TYPE = /^[a-z][a-z0-9-]{0,63}$/;
/** A child in the debugger's variable tree: an index (`[1]`) or a field name. */
const CHILD = /^\[\d{1,4}\]$|^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function optDebugType(v: Obj, at: string): string | undefined {
  return optStr(v, 'debugType', at, (x) => DEBUG_TYPE.test(x));
}

/** `debugValues`' list: 1–8 values. */
function debugValueList(v: unknown, at: string): DebugValue[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 8) throw new QueueError(at);
  return v.map((x: unknown, i) => {
    const a = `${at}.${i}`;
    if (!isObj(x)) throw new QueueError(a);
    allowKeys(x, a, ['variable', 'child', 'expect']);
    const variable = str(x, 'variable', a, (s) => IDENTIFIER.test(s));
    const child = optStr(x, 'child', a, (s) => CHILD.test(s));
    const expect = str(x, 'expect', a, (s) => s.length > 0 && s.length <= 200);
    return child === undefined ? { variable, expect } : { variable, child, expect };
  });
}

/** A command line for `containerCheck` and `hostCheck`: 1–64 non-empty strings of at most 8192 characters, no NUL. */
function checkArgv(argv: unknown, at: string): string[] {
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    argv.length > 64 ||
    !argv.every((a) => typeof a === 'string' && a.length > 0 && a.length <= 8192 && !a.includes('\0'))
  ) {
    throw new QueueError(`${at}.argv`);
  }
  return [...(argv as string[])];
}

function parseStep(v: unknown, at: string): Step {
  if (!isObj(v)) throw new QueueError(at);
  const common: Common = {};
  const a = answers(v.answers, `${at}.answers`, false);
  if (Object.keys(a).length > 0) common.answers = a;
  const cof = optBool(v, 'continueOnFail', at);
  if (cof !== undefined) common.continueOnFail = cof;
  const w = optStr(v, 'window', at, (x) => x === 'local' || x === 'container');
  if (w !== undefined) common.window = w as WindowKind;
  const keys = (...more: string[]) => allowKeys(v, at, [...COMMON, ...more]);
  const switchTimeoutMs = () => optInt(v, 'switchTimeoutMs', at, 1_000, MAX_MS);
  const drop = (o: Step): Step => {
    const rec = o as unknown as Obj;
    for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
    return o;
  };

  switch (v.step) {
    case 'login':
      keys('account', 'server', 'expectError');
      return drop({
        ...common,
        step: 'login',
        account: str(v, 'account', at, (x) => SAFE_NAME.test(x)),
        server: optStr(v, 'server', at, isUrlish),
        expectError: optStr(v, 'expectError', at, (x) => ERROR_CODE.test(x)),
      });
    case 'connect':
      keys('server', 'projectId');
      return { ...common, step: 'connect', server: str(v, 'server', at, isUrlish), projectId: str(v, 'projectId', at, isUuidish) };
    case 'startEditing':
      keys('account', 'devImage', 'server', 'switchTimeoutMs');
      return drop({
        ...common,
        step: 'startEditing',
        account: optStr(v, 'account', at, (x) => SAFE_NAME.test(x)),
        devImage: optStr(v, 'devImage', at, isDevImage) as BuiltinDevImage | undefined,
        server: optStr(v, 'server', at, isUrlish),
        switchTimeoutMs: switchTimeoutMs(),
      });
    case 'stopEditing':
    case 'closeWindow':
      keys('switchTimeoutMs');
      return drop({ ...common, step: v.step, switchTimeoutMs: switchTimeoutMs() });
    case 'wait':
      keys('ms');
      return { ...common, step: 'wait', ms: int(v, 'ms', at, 0, MAX_MS) };
    case 'mark':
      keys('label');
      return { ...common, step: 'mark', label: str(v, 'label', at, (x) => SAFE_NAME.test(x)) };
    case 'writeFile':
    case 'editUnsaved':
      keys('path', 'content');
      return {
        ...common,
        step: v.step,
        path: str(v, 'path', at, isSafeRelPath),
        content: str(v, 'content', at, (x) => x.length <= MAX_CONTENT),
      };
    case 'renameFile':
      keys('from', 'to');
      return { ...common, step: 'renameFile', from: str(v, 'from', at, isSafeRelPath), to: str(v, 'to', at, isSafeRelPath) };
    case 'deleteFile':
      keys('path', 'recursive');
      return drop({ ...common, step: 'deleteFile', path: str(v, 'path', at, isSafeRelPath), recursive: optBool(v, 'recursive', at) });
    case 'mkdir':
    case 'editCanary':
    case 'repoVersion':
      keys('path');
      return { ...common, step: v.step, path: str(v, 'path', at, isSafeRelPath) };
    case 'docState':
      keys('path', 'matchCanary');
      return drop({ ...common, step: 'docState', path: str(v, 'path', at, isSafeRelPath), matchCanary: optTrue(v, 'matchCanary', at) });
    case 'conflictCopies':
      keys('path', 'kind', 'matchCanary');
      return drop({
        ...common,
        step: 'conflictCopies',
        path: str(v, 'path', at, isSafeRelPath),
        kind: optStr(v, 'kind', at, oneOf(COPY_KINDS)) as CopyKind | undefined,
        matchCanary: optTrue(v, 'matchCanary', at),
      });
    case 'openUntitled':
      keys('content', 'canary');
      if (v.canary !== undefined) {
        if (v.canary !== true || v.content !== undefined) throw new QueueError(`${at}.canary`);
        return { ...common, step: 'openUntitled', canary: true };
      }
      return { ...common, step: 'openUntitled', content: str(v, 'content', at, (x) => x.length <= MAX_CONTENT) };
    case 'canaryWrite':
    case 'canaryOpen':
      keys('dir', 'suffix');
      return drop({
        ...common,
        step: v.step,
        dir: optStr(v, 'dir', at, isSafeRelPath),
        suffix: optStr(v, 'suffix', at, oneOf(CANARY_SUFFIXES)) as CanarySuffix | undefined,
      });
    case 'searchCanary':
    case 'quickOpenCanary':
      keys('waitMs');
      return drop({ ...common, step: v.step, waitMs: optInt(v, 'waitMs', at, 0, 60_000) });
    case 'statusBar':
      keys();
      return { ...common, step: 'statusBar' };
    case 'endNow':
      keys('reason');
      return { ...common, step: 'endNow', reason: str(v, 'reason', at, oneOf(DEV_END_REASONS)) as DevEndReason };
    case 'hostFiles':
      keys('dir');
      return { ...common, step: 'hostFiles', dir: str(v, 'dir', at, oneOf(HOST_DATA_DIRS)) as HostDataDir };
    case 'hashWorkspace': {
      keys('paths');
      const paths = v.paths;
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > 10_000 || !paths.every(isSafeRelPath)) {
        throw new QueueError(`${at}.paths`);
      }
      return { ...common, step: 'hashWorkspace', paths: [...paths] };
    }
    case 'languageCheck':
      keys('path', 'completion', 'definition', 'diagnostics', 'tries', 'intervalMs');
      return drop({
        ...common,
        step: 'languageCheck',
        path: str(v, 'path', at, isSafeRelPath),
        completion: position(v, 'completion', at),
        definition: position(v, 'definition', at),
        diagnostics: optBool(v, 'diagnostics', at),
        tries: optInt(v, 'tries', at, 1, 100),
        intervalMs: optInt(v, 'intervalMs', at, 100, 60_000),
      });
    case 'secretScan':
      keys('values', 'targets', 'timeoutMs');
      return { ...common, step: 'secretScan', ...scanStep(v, at) };
    case 'canaryFixture':
      keys('lang', 'dir');
      return {
        ...common,
        step: 'canaryFixture',
        lang: str(v, 'lang', at, oneOf(FIXTURE_LANGS)) as FixtureLang,
        dir: str(v, 'dir', at, isSafeRelPath),
      };
    case 'terminalCanary':
      keys('cwd');
      return drop({ ...common, step: 'terminalCanary', cwd: optStr(v, 'cwd', at, isSafeRelPath) });
    case 'runTask':
      keys('label', 'timeoutMs', 'detach');
      return drop({
        ...common,
        step: 'runTask',
        label: str(v, 'label', at, (x) => SAFE_NAME.test(x)),
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
        detach: optTrue(v, 'detach', at),
      });
    case 'runTests':
      keys('discoverMs', 'timeoutMs');
      return { ...common, step: 'runTests', discoverMs: int(v, 'discoverMs', at, 0, MAX_MS), timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS) };
    case 'debugRun':
      keys('config', 'file', 'line', 'variable', 'expect', 'timeoutMs', 'keepStopped', 'debugType');
      return drop({
        ...common,
        step: 'debugRun',
        ...debugTarget(v, at),
        variable: str(v, 'variable', at, (x) => IDENTIFIER.test(x)),
        expect: str(v, 'expect', at, (x) => x.length > 0 && x.length <= 200),
        keepStopped: optTrue(v, 'keepStopped', at),
        debugType: optDebugType(v, at),
      });
    case 'debugValues':
      keys('config', 'file', 'line', 'values', 'debugType', 'timeoutMs');
      return drop({ ...common, step: 'debugValues', ...debugTarget(v, at), values: debugValueList(v.values, `${at}.values`), debugType: optDebugType(v, at) });
    case 'lensDebug':
      keys('file', 'lensLine', 'pick', 'line', 'debugType', 'timeoutMs');
      return drop({
        ...common,
        step: 'lensDebug',
        file: str(v, 'file', at, isSafeRelPath),
        lensLine: int(v, 'lensLine', at, 1, 1_000_000),
        pick: int(v, 'pick', at, 0, 9),
        line: int(v, 'line', at, 1, 1_000_000),
        debugType: optDebugType(v, at),
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
      });
    case 'debugInputs':
      keys('config', 'file', 'line', 'timeoutMs');
      return { ...common, step: 'debugInputs', ...debugTarget(v, at) };
    case 'containerCheck': {
      keys('label', 'argv', 'stdin', 'expectExit', 'timeoutMs');
      const label = str(v, 'label', at, (x) => SAFE_NAME.test(x));
      return drop({
        ...common,
        step: 'containerCheck',
        label,
        argv: checkArgv(v.argv, at),
        stdin: optStr(v, 'stdin', at, oneOf(CHECK_STDIN)) as CheckStdin | undefined,
        expectExit: int(v, 'expectExit', at, 0, 255),
        timeoutMs: optInt(v, 'timeoutMs', at, 1_000, MAX_MS),
      });
    }
    case 'hostCheck': {
      keys('label', 'argv', 'stdin', 'expectExit', 'timeoutMs');
      const label = str(v, 'label', at, (x) => SAFE_NAME.test(x));
      const argv = checkArgv(v.argv, at);
      // A queue file runs no other host program: the checks look at Docker objects (volumes) only.
      if (argv[0] !== 'docker') throw new QueueError(`${at}.argv`);
      return drop({
        ...common,
        step: 'hostCheck',
        label,
        argv,
        stdin: optStr(v, 'stdin', at, oneOf(HOST_CHECK_STDIN)) as HostCheckStdin | undefined,
        expectExit: int(v, 'expectExit', at, 0, 255),
        timeoutMs: optInt(v, 'timeoutMs', at, 1_000, MAX_MS),
      });
    }
    case 'portCheck': {
      keys('port', 'timeoutMs', 'expectBody');
      const expectBody = optStr(v, 'expectBody', at, (s) => EXPECT_BODY.test(s));
      return {
        ...common,
        step: 'portCheck',
        port: int(v, 'port', at, 1, 65_535),
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
        ...(expectBody === undefined ? {} : { expectBody }),
      };
    }
    case 'workspaceBytes':
      keys('expect');
      return { ...common, step: 'workspaceBytes', expect: int(v, 'expect', at, 1, Number.MAX_SAFE_INTEGER) };
    case 'command':
      keys('id', 'account');
      return drop({
        ...common,
        step: 'command',
        id: str(v, 'id', at, (x) => (DEV_COMMAND_IDS as readonly string[]).includes(x)) as DevCommandId,
        account: optStr(v, 'account', at, (x) => SAFE_NAME.test(x)),
      });
    case 'repoVersions':
      keys();
      return { ...common, step: 'repoVersions' };
    case 'openFile':
      keys('path');
      return { ...common, step: 'openFile', path: str(v, 'path', at, isSafeRelPath) };
    case 'closeEditors':
      keys();
      return { ...common, step: 'closeEditors' };
    case 'treeDigest': {
      keys('root', 'exclude');
      const root = str(v, 'root', at, (x) => (TREE_ROOTS as readonly string[]).includes(x)) as TreeRoot;
      const exclude = v.exclude === undefined ? undefined : relList(v.exclude, `${at}.exclude`);
      return drop({ ...common, step: 'treeDigest', root, exclude });
    }
    case 'untitledCount':
    case 'cleanup':
    case 'probe':
    case 'stateCheck':
      keys();
      return { ...common, step: v.step };
    case 'waitFor':
      keys('condition', 'timeoutMs', 'pollMs');
      return drop({
        ...common,
        step: 'waitFor',
        condition: condition(v.condition, `${at}.condition`),
        timeoutMs: int(v, 'timeoutMs', at, 0, MAX_MS),
        pollMs: optInt(v, 'pollMs', at, 100, 60_000),
      });
    case 'hostGit':
      keys('args', 'expectExit');
      return drop({ ...common, step: 'hostGit', args: hostGitArgs(v.args, `${at}.args`), expectExit: optInt(v, 'expectExit', at, 0, 255) });
    case 'gitSummary':
      keys('expect', 'timeoutMs');
      return { ...common, step: 'gitSummary', expect: summaryExpect(v.expect, `${at}.expect`), timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS) };
    case 'gitOpen':
      keys('path', 'side', 'sha256', 'timeoutMs');
      return drop({
        ...common,
        step: 'gitOpen',
        path: str(v, 'path', at, isSafeRelPath),
        side: str(v, 'side', at, oneOf(GIT_OPEN_SIDES)) as GitOpenSide,
        sha256: optStr(v, 'sha256', at, (x) => SHA256_HEX.test(x)),
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
      });
    case 'gitAction':
      keys('action', 'path', 'timeoutMs');
      return {
        ...common,
        step: 'gitAction',
        action: str(v, 'action', at, oneOf(GIT_ACTIONS)) as GitAction,
        path: str(v, 'path', at, isSafeRelPath),
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
      };
    case 'acceptConflicts':
      keys('path', 'which');
      return { ...common, step: 'acceptConflicts', path: str(v, 'path', at, isSafeRelPath), which: str(v, 'which', at, oneOf(ACCEPT_WHICH)) as AcceptWhich };
    case 'writeCanaryLine': {
      keys('path', 'channel', 'open');
      const path = str(v, 'path', at, isSafeRelPath);
      const channel = str(v, 'channel', at, oneOf(M4_CHANNELS)) as M4Channel;
      const open = optTrue(v, 'open', at);
      if (open !== undefined && channel !== 'name') throw new QueueError(`${at}.open`);
      return drop({ ...common, step: 'writeCanaryLine', path, channel, open });
    }
    case 'plantHost':
    case 'unplantHost':
    case 'plantJunction':
    case 'unplantJunction':
      keys();
      return { ...common, step: v.step };
    case 'repoApply': {
      keys('label', 'ops', 'expect');
      const label = str(v, 'label', at, (x) => SAFE_NAME.test(x));
      const ops = v.ops;
      if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_APPLY_OPS || !ops.every(isObj)) throw new QueueError(`${at}.ops`);
      let expect: RepoApplyKind[] | 'invalid';
      if (v.expect === 'invalid') expect = 'invalid';
      else if (
        Array.isArray(v.expect) &&
        v.expect.length === ops.length &&
        v.expect.every((k) => (REPO_APPLY_KINDS as readonly unknown[]).includes(k))
      ) {
        expect = [...(v.expect as RepoApplyKind[])];
      } else throw new QueueError(`${at}.expect`);
      return { ...common, step: 'repoApply', label, ops: structuredClone(ops), expect };
    }
    case 'markerCheck':
      keys('expect', 'control', 'minStaged');
      return drop({
        ...common,
        step: 'markerCheck',
        expect: str(v, 'expect', at, oneOf(MARKER_EXPECT)) as MarkerExpect,
        control: optTrue(v, 'control', at),
        minStaged: optInt(v, 'minStaged', at, 0, 1_000_000),
      });
    default:
      throw new QueueError(`${at}.step`);
  }
}

const MAX_HOST_GIT_ARGS = 64;

/** 1–64 arguments without NUL; the first is a subcommand of `HOST_GIT_COMMANDS` (no option before it). */
function hostGitArgs(v: unknown, at: string): string[] {
  if (
    !Array.isArray(v) ||
    v.length === 0 ||
    v.length > MAX_HOST_GIT_ARGS ||
    !v.every((a) => typeof a === 'string' && isArg(a)) ||
    !(HOST_GIT_COMMANDS as readonly string[]).includes(v[0] as string)
  ) {
    throw new QueueError(at);
  }
  return [...(v as string[])];
}

function summaryExpect(v: unknown, at: string): GitSummaryExpect {
  if (!isObj(v) || Object.keys(v).length === 0) throw new QueueError(at);
  allowKeys(v, at, GIT_SUMMARY_FIELDS);
  const out: GitSummaryExpect = {};
  for (const field of GIT_SUMMARY_FIELDS) {
    const n = optInt(v, field, at, 0, 1_000_000);
    if (n !== undefined) out[field] = n;
  }
  return out;
}

/** JSON from a queue or accounts file; PowerShell 5.1 `-Encoding utf8` writes a leading BOM. */
export function parseJsonText(text: string): unknown {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

export function parseQueue(raw: unknown): Queue {
  if (!isObj(raw)) throw new QueueError('root');
  allowKeys(raw, 'root', ['runId', 'defaults', 'steps', 'importSource', 'm4Seed']);
  const runId = str(raw, 'runId', 'root', (x) => SAFE_NAME.test(x));
  const defaults = answers(raw.defaults, 'defaults', true);
  const importSource = raw.importSource === undefined ? undefined : str(raw, 'importSource', 'root', isAbsPath);
  const m4Seed = optStr(raw, 'm4Seed', 'root', (x) => SHA256_HEX.test(x));
  if (!Array.isArray(raw.steps) || raw.steps.length > 10_000) throw new QueueError('steps');
  return {
    runId,
    defaults,
    ...(importSource === undefined ? {} : { importSource }),
    ...(m4Seed === undefined ? {} : { m4Seed }),
    steps: raw.steps.map((s, i) => parseStep(s, `steps.${i}`)),
  };
}

// ---- answers -----------------------------------------------------------------------------------

/** What the harness picks for a button prompt when neither the step nor the queue says. */
export const BUILTIN_DEFAULTS: Readonly<Record<ButtonPromptId, string>> = {
  detectNotice: 'later',
  leftoverContainer: 'dismiss',
  stopLiveConfirm: 'dismiss',
  connected: 'dismiss',
  notProtected: 'dismiss',
  rekeyConfirm: 'dismiss',
  importConfirm: 'dismiss',
  importNotConnected: 'dismiss',
  // Never reopen a clone with new foreign entries unless a step says so (M3-B design 5.12).
  cloneForeignEntries: 'dismiss',
};

/** Step fields that double as prompt answers, then the step's own `answers`. */
export function stepAnswers(step: Step): Record<string, string> {
  const out: Record<string, string> = {};
  if (step.step === 'connect') {
    out.server = step.server;
    out.projectId = step.projectId;
  } else if (step.step === 'startEditing') {
    if (step.server !== undefined) out.server = step.server;
    if (step.devImage !== undefined) out.devImage = step.devImage;
  }
  return { ...out, ...step.answers };
}

/** Step answer, else queue default, else built-in default. */
export function lookupAnswer(
  id: string,
  step: Readonly<Record<string, string>> | undefined,
  defaults: Readonly<Record<string, string>>,
): string | undefined {
  if (step !== undefined && Object.hasOwn(step, id)) return step[id];
  if (Object.hasOwn(defaults, id)) return defaults[id];
  if (Object.hasOwn(BUILTIN_DEFAULTS, id)) return BUILTIN_DEFAULTS[id as ButtonPromptId];
  return undefined;
}

/** Label of the button to press, or undefined to dismiss. */
export function buttonLabel(id: ButtonPromptId, choice: string | undefined): string | undefined {
  if (choice === undefined || choice === 'dismiss') return undefined;
  const labels = BUTTONS[id] as Readonly<Record<string, string>>;
  return Object.hasOwn(labels, choice) ? labels[choice] : undefined;
}

// ---- accounts ----------------------------------------------------------------------------------

export interface Account {
  server: string;
  email: string;
  password: string;
  totpSecret: string;
}

/** Throws an Error whose message never contains account values. */
export function parseAccount(raw: unknown, name: string): Account {
  if (!isObj(raw) || !SAFE_NAME.test(name) || !Object.hasOwn(raw, name)) throw new Error('account not found');
  const a = raw[name];
  if (!isObj(a)) throw new Error('account malformed');
  const ok = (k: string) => typeof a[k] === 'string' && (a[k] as string).length > 0;
  if (!ok('server') || !ok('email') || !ok('password') || !ok('totpSecret')) throw new Error('account malformed');
  return { server: a.server as string, email: a.email as string, password: a.password as string, totpSecret: a.totpSecret as string };
}

// ---- globalState summaries ---------------------------------------------------------------------

const FAMILY_PREFIX: Readonly<Record<StateFamily, string>> = {
  active: activeKey(''),
  notice: noticeKey(''),
  detected: detectNoticeKey(''),
  installAttempts: installAttemptsKey(''),
  dev: DEV_PREFIX,
};

export function stateFamilyOf(key: string): StateFamily | undefined {
  return STATE_FAMILIES.find((f) => key.startsWith(FAMILY_PREFIX[f]));
}

/** Count per family. Notice/detected keys embed clone paths, so callers only ever see counts. */
export function countStateFamilies(keys: readonly string[]): Record<StateFamily, number> {
  const counts = Object.fromEntries(STATE_FAMILIES.map((f) => [f, 0])) as Record<StateFamily, number>;
  for (const key of keys) {
    const f = stateFamilyOf(key);
    if (f !== undefined) counts[f] += 1;
  }
  return counts;
}

/** Notice values are end reasons; anything else is reported as `other`. */
export function noticeReasonValue(value: unknown): string {
  return isEndSessionReason(value) ? value : 'other';
}

// ---- step results ------------------------------------------------------------------------------

export function summarizePing(r: PingResult | undefined): Record<string, unknown> {
  if (r === undefined || typeof r !== 'object') return { answered: false };
  const count = (v: unknown) => (typeof v === 'number' ? v : 'n/a');
  return {
    answered: true,
    pendingVersions: Array.isArray(r.pendingVersions) ? r.pendingVersions.length : 'n/a',
    issues: count(r.issues),
    engineStopped: typeof r.engineStopped === 'boolean' ? r.engineStopped : 'n/a',
    ignoredSkipped: count(r.ignoredSkipped),
  };
}

/** Lowercase base32 (no padding) long enough to be an encrypted path segment. */
export const ENCRYPTED_NAME = /^[a-z2-7]{27,255}$/;

/** True when any `/`-separated segment is not an encrypted name. */
export function pathHasPlainSegment(rel: string): boolean {
  return rel.split('/').some((seg) => !ENCRYPTED_NAME.test(seg));
}

export interface RepoVersionRow {
  plain: boolean;
  /** Undefined when the header does not parse. */
  version: number | undefined;
  otherProject: boolean;
}

/** Counts for `repoVersions`. Names are not part of the result. */
export function summarizeRepoVersions(rows: readonly RepoVersionRow[]): {
  files: number;
  byVersion: Array<{ version: number; files: number }>;
  otherProject: number;
  unreadable: number;
  plainNames: number;
} {
  const per = new Map<number, number>();
  let otherProject = 0;
  let unreadable = 0;
  let plainNames = 0;
  for (const row of rows) {
    if (row.plain) plainNames += 1;
    if (row.otherProject) otherProject += 1;
    if (row.version === undefined) unreadable += 1;
    else per.set(row.version, (per.get(row.version) ?? 0) + 1);
  }
  const byVersion = [...per].sort(([a], [b]) => a - b).map(([version, files]) => ({ version, files }));
  return { files: rows.length, byVersion, otherProject, unreadable, plainNames };
}

/** True for `rel` and everything under it. `build` does not exclude `builder`. */
export function excludedBy(rel: string, exclude: readonly string[]): boolean {
  return exclude.some((rule) => rel === rule || rel.startsWith(`${rule}/`));
}

export interface TreeEntry {
  /** NFC relative path with `/` separators. */
  path: string;
  size: number;
  sha256: string;
}

/**
 * SHA-256 of the entries sorted by the UTF-8 bytes of `path`. Each line is
 * `JSON.stringify([path, size, sha256])`. The same files on Windows and in the container hash the same.
 */
export function treeDigest(entries: readonly TreeEntry[]): { files: number; digest: string } {
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  const body = sorted.map((e) => JSON.stringify([e.path, e.size, e.sha256])).join('\n');
  return { files: sorted.length, digest: createHash('sha256').update(body).digest('hex') };
}

/** One entry per file: its header DEK version, or undefined when the header does not parse. */
export function countHostFiles(versions: ReadonlyArray<number | undefined>): {
  files: number;
  unparsed: number;
  byVersion: Array<{ version: number; files: number }>;
} {
  const per = new Map<number, number>();
  let unparsed = 0;
  for (const v of versions) {
    if (v === undefined) unparsed += 1;
    else per.set(v, (per.get(v) ?? 0) + 1);
  }
  const byVersion = [...per].sort(([a], [b]) => a - b).map(([version, files]) => ({ version, files }));
  return { files: versions.length, unparsed, byVersion };
}

/** `entry` is a `<name>.sbuild-<kind>-*` copy of the file `name` in the same folder. */
export function isCopyOf(name: string, entry: string, kind: CopyKind): boolean {
  return entry.startsWith(`${name}.sbuild-${kind}-`);
}
