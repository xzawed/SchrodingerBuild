// Dev harness step queue: parsing, validation and scripted prompt answers. Dev build only; no vscode.
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  BUILTIN_DEV_IMAGES,
  type BuiltinDevImage,
  HISTORY_BOUNDARY_REASONS,
  type HistoryBoundaryReason,
  type HistorySummary,
  type PingResult,
  isBuiltinDevImage,
  isEncryptedName,
  parseRepoApplyResult,
} from '@sbuild/ext-protocol';
import { isWriteOutChoice } from './dev-end.js';
import { DEV_TARGET_STOP_IDS, type StopTextId } from './dev-target-notices.js';
import { withoutGitPointers } from './host-git.js';
import { BUTTONS, INPUT_IDS, MESSAGE_IDS, PICK_FOLDER_IDS, PICK_IDS, SECRET_INPUT_IDS, isButtonPrompt, type ButtonPromptId, type MessageId } from './prompt-ids.js';
import { activeKey, detectNoticeKey, installAttemptsKey, noticeCountsKey, noticeKey } from './state-keys.js';
import type { WriteOutChoice } from './write-out.js';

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
 * M9: `m9CanarySubject`, `m9CanaryEmail` (content needles) and `m9CanaryRef` (content and name needle: a branch is a
 * file under `.git/refs`), the canaries `historyCanary` put into the clone's git. M11: `m11CanaryMessage` (content
 * needle), the commit message canary a `gitCommit` step with `canary` sends.
 */
export const SCAN_VALUES = [
  'canary',
  'canaryTerminal',
  'canaryTest',
  'canaryDebug',
  'session',
  'importSource',
  'm4Canary',
  'm4CanaryName',
  'm9CanarySubject',
  'm9CanaryEmail',
  'm9CanaryRef',
  'm11CanaryMessage',
] as const;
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
  'restore',
] as const;
/**
 * The counts of `WS.gitSummary` a `gitSummary` step can expect; `quickDiffServed` is a lower bound. M10: `renamed` (pairs
 * in the list) and `pairNotices` (rename-pair notices shown this session: the harness cannot see notifications). M11:
 * `staged` (rows in "스테이징된 변경").
 */
export const GIT_SUMMARY_FIELDS = ['conflicts', 'changes', 'untracked', 'renamed', 'unreadable', 'quickDiffServed', 'pairNotices', 'staged'] as const;
export type GitSummaryField = (typeof GIT_SUMMARY_FIELDS)[number];
export type GitSummaryExpect = Partial<Record<GitSummaryField, number>>;
/**
 * `head`: `sbuild.git.open` (HEAD on the left). `ours`, `theirs`: `sbuild.git.compareSides` (ours left, theirs right).
 * M11 `index`: `sbuild.git.open` with `{ group: 'staged' }` (HEAD left, the index version right; the right side is checked).
 */
export const GIT_OPEN_SIDES = ['head', 'ours', 'theirs', 'index'] as const;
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

// ---- M9 (plan 2026-12-16 Task 10, design 7.2) ------------------------------------------------

/** Commands a `history` step may call: the four a user calls, and "더 보기". */
export const HISTORY_STEP_COMMANDS = ['sbuild.history.show', 'sbuild.history.file', 'sbuild.history.compare', 'sbuild.history.blame', 'sbuild.history.more'] as const;
export type HistoryStepCommand = (typeof HISTORY_STEP_COMMANDS)[number];
/** `sbuild.history.<command>`, called with `{ commit, file }` (list indexes; `openVersion` also the side). */
export const HISTORY_OPEN_COMMANDS = ['openChange', 'compareWorkspace', 'openVersion'] as const;
export type HistoryOpenCommand = (typeof HISTORY_OPEN_COMMANDS)[number];
export const HISTORY_OPEN_SIDES = ['old', 'new'] as const;
export type HistoryOpenSide = (typeof HISTORY_OPEN_SIDES)[number];
/** `subject`: a commit's subject. `email`: its author e-mail. `ref`: a branch name. */
export const HISTORY_CANARY_CHANNELS = ['subject', 'email', 'ref'] as const;
export type HistoryCanaryChannel = (typeof HISTORY_CANARY_CHANNELS)[number];
const HISTORY_VIEW_CODES = ['none', 'branch', 'file', 'compare'] as const;
const HISTORY_BASES = ['none', 'one', 'many'] as const;
const COMPARE_MODES = ['tips', 'since-base'] as const;
/** A ref name a queue gives `sbuild.history.show` or `.compare`: `HEAD`, a short or full name, or a commit id; never an option. */
const REF_NAME = /^(?![-/.])(?!.*\.\.)[A-Za-z0-9._/-]{1,256}$/;
/** The most runs a `history` expect lists: one per line at the blame cap. */
const MAX_EXPECT_RUNS = 50_000;

export interface HistoryExpect {
  view?: HistorySummary['view'];
  commits?: number;
  files?: number;
  /** M10: rename pairs among `files`. */
  renamed?: number;
  unreadable?: number;
  more?: boolean;
  truncated?: boolean;
  bases?: NonNullable<HistorySummary['bases']>;
  blame?: {
    lines?: number;
    uncommitted?: number;
    boundary?: number;
    boundaryReason?: HistoryBoundaryReason;
    waitingKeys?: boolean;
    runs?: Array<[number, number]>;
  };
}

/** The canary of an M9 channel: like `m4DerivedCanary` (the channel names differ, so do the values). */
export function m9DerivedCanary(seed: string, channel: HistoryCanaryChannel): string {
  return createHash('sha256').update(`${seed}:${channel}`).digest('hex');
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** `WS.historySummary`'s answer when it has the protocol's shape (numbers, booleans and codes only); else undefined. */
export function readHistorySummary(raw: unknown): HistorySummary | undefined {
  if (!isObj(raw)) return undefined;
  const { view, commits, files, renamed, unreadable, more, truncated, bases, blame } = raw;
  if (!(HISTORY_VIEW_CODES as readonly unknown[]).includes(view)) return undefined;
  if (!isCount(commits) || !isCount(files) || !isCount(renamed) || !isCount(unreadable) || typeof more !== 'boolean' || typeof truncated !== 'boolean') return undefined;
  if (bases !== undefined && !(HISTORY_BASES as readonly unknown[]).includes(bases)) return undefined;
  const out: HistorySummary = { view: view as HistorySummary['view'], commits, files, renamed, unreadable, more, truncated };
  if (bases !== undefined) out.bases = bases as NonNullable<HistorySummary['bases']>;
  if (blame !== undefined) {
    if (!isObj(blame)) return undefined;
    const { lines, uncommitted, boundary, boundaryReason, waitingKeys, runs } = blame;
    if (!isCount(lines) || !isCount(uncommitted) || !isCount(boundary) || typeof waitingKeys !== 'boolean' || !Array.isArray(runs)) return undefined;
    if (boundaryReason !== undefined && !(HISTORY_BOUNDARY_REASONS as readonly unknown[]).includes(boundaryReason)) return undefined;
    const pairs: Array<[number, number]> = [];
    for (const run of runs) {
      if (!Array.isArray(run) || run.length !== 2 || !Number.isSafeInteger(run[0]) || !Number.isSafeInteger(run[1])) return undefined;
      pairs.push([run[0], run[1]]);
    }
    out.blame = { lines, uncommitted, boundary, waitingKeys, runs: pairs };
    if (boundaryReason !== undefined) out.blame.boundaryReason = boundaryReason as HistoryBoundaryReason;
  }
  return out;
}

/** Whether every field `expect` names has that value in `summary` (`runs`: the whole list). */
export function historyMatches(summary: HistorySummary, expect: HistoryExpect): boolean {
  for (const key of ['view', 'commits', 'files', 'renamed', 'unreadable', 'more', 'truncated', 'bases'] as const) {
    if (expect[key] !== undefined && summary[key] !== expect[key]) return false;
  }
  if (expect.blame === undefined) return true;
  const blame = summary.blame;
  if (blame === undefined) return false;
  for (const key of ['lines', 'uncommitted', 'boundary', 'boundaryReason', 'waitingKeys'] as const) {
    if (expect.blame[key] !== undefined && blame[key] !== expect.blame[key]) return false;
  }
  const runs = expect.blame.runs;
  return runs === undefined || (runs.length === blame.runs.length && runs.every(([n, rank], i) => blame.runs[i][0] === n && blame.runs[i][1] === rank));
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

/** `seq`: the status the shown list is of (M10 `newer`), when the answer has one. */
export type GitSummaryCounts = { available: boolean; seq?: number } & Record<GitSummaryField, number>;

/** The counts of a `WS.gitSummary` answer and its `seq`; anything else in it is dropped. Undefined when it is not one. */
export function readGitSummary(raw: unknown): GitSummaryCounts | undefined {
  if (!isObj(raw) || typeof raw.available !== 'boolean') return undefined;
  const out = { available: raw.available } as GitSummaryCounts;
  for (const field of GIT_SUMMARY_FIELDS) {
    const v = raw[field];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return undefined;
    out[field] = v;
  }
  if (typeof raw.seq === 'number' && Number.isSafeInteger(raw.seq) && raw.seq >= 0) out.seq = raw.seq;
  return out;
}

/** M10: how often a `gitSummary` hold reads the summary. */
export const HOLD_POLL_MS = 250;

/**
 * M10: a `gitSummary` hold so far. `readable`: readable answers during the hold (not the match that started it);
 * `newer`: an answer (the match included) was of a status newer than `since`; `broken`: the first readable answer
 * that did not match; `last`: the last readable answer.
 */
export interface HoldState {
  readonly readable: number;
  readonly newer: boolean;
  readonly broken?: GitSummaryCounts;
  readonly last?: GitSummaryCounts;
}

/** Newer than `since`, the last status an earlier step read; with none read before, any status is. */
function isNewer(summary: GitSummaryCounts, since: number | undefined): boolean {
  return since === undefined || (summary.seq !== undefined && summary.seq > since);
}

/** The hold that a match starts. */
export function holdStart(match: GitSummaryCounts, since: number | undefined): HoldState {
  return { readable: 0, newer: isNewer(match, since), last: match };
}

/** One read of a hold: an answer that cannot be read counts for nothing; a readable one must match. */
export function holdPoll(state: HoldState, poll: GitSummaryCounts | undefined, expect: GitSummaryExpect, since: number | undefined): HoldState {
  if (poll === undefined || state.broken !== undefined) return state;
  const next: HoldState = { readable: state.readable + 1, newer: state.newer || isNewer(poll, since), last: poll };
  return summaryMatches(poll, expect) ? next : { ...next, broken: poll };
}

/**
 * Where a hold is after `elapsedMs` of `holdMs` (`totalMs`: since the step began, against its `timeoutMs`): `broken`
 * at once; `holding` until `holdMs` and, with `newer`, until an answer of a newer status; then `held`, or `unread`
 * when no answer during the hold was readable. `stale`: with `newer`, `timeoutMs` passed without a newer status.
 */
export function holdVerdict(
  state: HoldState,
  o: { elapsedMs: number; holdMs: number; newer: boolean; totalMs: number; timeoutMs: number },
): 'holding' | 'held' | 'broken' | 'unread' | 'stale' {
  if (state.broken !== undefined) return 'broken';
  if (o.elapsedMs < o.holdMs) return 'holding';
  if (o.newer && !state.newer) return o.totalMs >= o.timeoutMs ? 'stale' : 'holding';
  return state.readable > 0 ? 'held' : 'unread';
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
const RESOLVE_ERRORS = ['no-session', 'busy', 'still-running', 'failed'] as const;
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

// ---- M11 (plan 2026-12-17 Task 7, design 7.2) ------------------------------------------------

/** The groups a `gitStage` or `gitUnstage` step may name for its `file:` URIs (the commands' last argument). */
export const WRITE_STEP_GROUPS = ['changes', 'untracked', 'staged'] as const;
export type WriteStepGroup = (typeof WRITE_STEP_GROUPS)[number];
/** Paths of one `gitStage` or `gitUnstage` step: a selection of rows (C3). */
export const MAX_WRITE_STEP_PATHS = 32;
/** Characters of a `gitCommit` step's `message`. */
export const MAX_COMMIT_STEP_MESSAGE = 4096;
export const WRITE_STEP_ERRORS = ['no-session', 'busy', 'operation', 'still-running', 'failed'] as const;
export type WriteStepError = (typeof WRITE_STEP_ERRORS)[number];
/** `CommitOutcome['result']` of the workspace extension (git-write.ts). */
export const COMMIT_STEP_RESULTS = [
  'committed',
  'no-session',
  'bad-args',
  'busy',
  'too-many',
  'operation',
  'conflicts',
  'hidden',
  'nothing-staged',
  'changed',
  'no-identity',
  'signing',
  'still-running',
  'failed',
  'empty-message',
  'unreadable-staged',
] as const;
export type CommitStepResult = (typeof COMMIT_STEP_RESULTS)[number];
export type StageExpect = { staged: number; failed: number; refused: number; unsettled?: number; unsaved?: number } | { error: WriteStepError };
export type UnstageExpect = { unstaged: number; failed: number; refused: number } | { error: WriteStepError };
/**
 * What `uiGitCall` sends straight to the UI extension (C7, C11): `plain` stages the plaintext name `plain.txt`, `clean`
 * the first path of the host's `git ls-files -z` (unchanged, so not in the last state), `staged` commits with a digest
 * of 64 zeros and the message `M11 stale` (`changed`).
 */
export const UI_GIT_PICKS = ['plain', 'clean', 'staged'] as const;
export type UiGitPick = (typeof UI_GIT_PICKS)[number];
export type UiGitExpect = { staged?: number; refused?: number; reason?: string };
export const UI_GIT_STALE_MESSAGE = 'M11 stale';
export const UI_GIT_PLAIN_NAME = 'plain.txt';

/** M11's commit message canary: hex SHA-256 of `<seed>:m11-message` (in memory only, like the M4 canaries). */
export function m11MessageCanary(seed: string): string {
  return createHash('sha256').update(`${seed}:m11-message`).digest('hex');
}

/** The message a `gitCommit` step sends: `M11 <canary>`, the step's `message`, or empty (a merge's own message). */
export function commitStepMessage(step: { message?: string; canary?: true }, seed: string | undefined): string {
  if (step.canary === true) {
    if (seed === undefined) throw named('NoM4Seed');
    return `M11 ${m11MessageCanary(seed)}`;
  }
  return step.message ?? '';
}

/** A write command's arguments: one `file:` URI per path, then `{ group }` when the step names one (C3). */
export function writeStepArgs<U>(paths: readonly string[], group: WriteStepGroup | undefined, toUri: (rel: string) => U): unknown[] {
  const uris: unknown[] = paths.map(toUri);
  return group === undefined ? uris : [...uris, { group }];
}

const STAGE_COUNTS = ['staged', 'failed', 'refused', 'unsettled', 'unsaved'] as const;
const UNSTAGE_COUNTS = ['unstaged', 'failed', 'refused'] as const;

/**
 * A stage or unstage answer, as numbers and codes only, and whether it is `expect`: the error, or every count `expect`
 * names (`unsettled` and `unsaved` only when named). Anything else is `invalid`.
 */
export function writeStepResult(
  kind: 'stage' | 'unstage',
  raw: unknown,
  expect: StageExpect | UnstageExpect,
): { ok: boolean; outcome: Record<string, number> | { error: string } | 'invalid' } {
  if (!isObj(raw)) return { ok: false, outcome: 'invalid' };
  if (Object.hasOwn(raw, 'error')) {
    const error = raw.error;
    if (typeof error !== 'string' || !oneOf(WRITE_STEP_ERRORS)(error)) return { ok: false, outcome: 'invalid' };
    return { ok: 'error' in expect && expect.error === error, outcome: { error } };
  }
  const fields = kind === 'stage' ? STAGE_COUNTS : UNSTAGE_COUNTS;
  const outcome: Record<string, number> = {};
  for (const field of fields) {
    const v = raw[field];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return { ok: false, outcome: 'invalid' };
    outcome[field] = v;
  }
  if ('error' in expect) return { ok: false, outcome };
  const want = expect as Record<string, number | undefined>;
  return { ok: fields.every((field) => want[field] === undefined || want[field] === outcome[field]), outcome };
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * A commit answer: its result code and, when committed, `detached`. The commit id is only checked to be one; the
 * message never comes back. `ok` when the code is `expect` and, if given, `detached` matches.
 */
export function commitStepResult(raw: unknown, expect: CommitStepResult, detached?: boolean): { ok: boolean; result: string; detached?: boolean } {
  if (!isObj(raw) || typeof raw.result !== 'string' || !oneOf(COMMIT_STEP_RESULTS)(raw.result)) return { ok: false, result: 'invalid' };
  if (raw.result !== 'committed') return { ok: raw.result === expect, result: raw.result };
  if (typeof raw.commit !== 'string' || !COMMIT_ID.test(raw.commit) || typeof raw.detached !== 'boolean') return { ok: false, result: 'invalid' };
  return { ok: expect === 'committed' && (detached === undefined || detached === raw.detached), result: 'committed', detached: raw.detached };
}

/**
 * The UI extension's answer to `uiGitCall`: the counts and the refusal code only, and whether it is `expect` (each
 * field it names). `stage` answers `{ ok, staged, failed, refused }` or `{ ok: false, reason }`; `commit` a reason.
 */
export function uiGitCallResult(raw: unknown, expect: UiGitExpect): { ok: boolean; got: Record<string, number | string> | 'invalid' } {
  if (!isObj(raw) || typeof raw.ok !== 'boolean') return { ok: false, got: 'invalid' };
  const got: Record<string, number | string> = {};
  if (raw.ok) {
    for (const field of ['staged', 'failed', 'refused'] as const) {
      const v = raw[field];
      if (v !== undefined && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)) return { ok: false, got: 'invalid' };
      if (v !== undefined) got[field] = v;
    }
  } else {
    if (typeof raw.reason !== 'string' || !/^[a-z-]{1,32}$/.test(raw.reason)) return { ok: false, got: 'invalid' };
    got.reason = raw.reason;
  }
  const want = expect as Record<string, number | string | undefined>;
  return { ok: Object.keys(want).every((field) => want[field] === undefined || want[field] === got[field]), got };
}

/** Paths in NUL-terminated git output (`--name-only -z`, `ls-files -z`). */
export function nulPaths(out: Buffer): string[] {
  const text = out.toString('utf8');
  return text === '' ? [] : text.split('\0').slice(0, text.endsWith('\0') ? -1 : undefined);
}

/** `git cat-file commit HEAD`: its parent count and whether its message holds `canary`. Logs neither text. */
export function commitObjectFacts(text: string, canary?: string): { parents: number; messageCanary: boolean } {
  const split = text.indexOf('\n\n');
  const head = split < 0 ? text : text.slice(0, split);
  const message = split < 0 ? '' : text.slice(split + 2);
  const parents = head.split('\n').filter((line) => line.startsWith('parent ')).length;
  return { parents, messageCanary: canary !== undefined && message.includes(canary) };
}

/** What `lockIndex` writes to `<git dir>/index.lock`; `unlockIndex` removes only a lock that holds exactly this. */
export const INDEX_LOCK_TEXT = 'sbuild-dev M11 lock\n';

export function ownsIndexLock(content: string | undefined): boolean {
  return content === INDEX_LOCK_TEXT;
}

/** First line after the shebang of what `plantCommit` writes; `unplantCommit` removes only a file that has it. */
export const COMMIT_PLANT_SIGNATURE = '# sbuild-dev M11 plant';
/** The hooks a commit could run, each planted in the clone's hooks folder (C9). */
export const COMMIT_PLANT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'] as const;

/**
 * C9: the hooks, `core.editor` and `gpg.program` the product's commit must not run. Each leaves `<kind>-<pid>` in
 * `markerDir`, so `markerCheck` counts them. `gpg.program` runs without a shell, so it is a script beside the markers.
 */
export function commitPlant(markerDir: string, gpgScriptPath: string): { hooks: Array<[string, string]>; config: Array<[string, string]>; gpgScript: string } {
  if (markerDir.includes("'") || gpgScriptPath.includes("'") || gpgScriptPath.includes('"')) throw named('MarkerPathQuote');
  const dir = markerDir.replaceAll('\\', '/');
  const touch = (kind: string) => `mkdir -p '${dir}' && : > '${dir}/${kind}-'$$`;
  return {
    hooks: COMMIT_PLANT_HOOKS.map((hook): [string, string] => [hook, `#!/bin/sh\n${COMMIT_PLANT_SIGNATURE}\n${touch(hook)}\nexit 0\n`]),
    config: [
      ['core.editor', `${touch('editor')}; true`],
      ['gpg.program', gpgScriptPath.replaceAll('\\', '/')],
    ],
    gpgScript: `#!/bin/sh\n${COMMIT_PLANT_SIGNATURE}\n${touch('gpg')}\nexit 1\n`,
  };
}

/** A planted hook or script: what `unplantCommit` may remove. */
export function isPlantedCommitFile(text: string | undefined): boolean {
  return text !== undefined && text.split('\n')[1] === COMMIT_PLANT_SIGNATURE;
}

/** C7's plaintext-named file in the clone root (`hidden`); `unplantPlainFile` removes it only with this content. */
export const PLAIN_FILE_NAME = 'm11-plain.txt';
export const PLAIN_FILE_TEXT = 'sbuild-dev M11 plaintext name\n';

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

/** M9 H8: the signature of the planted `post-checkout` hook and the gpg script. */
export const HISTORY_PLANT_SIGNATURE = '# sbuild-dev M9 plant';
/** M9 H8: `<common git dir>/info/attributes` sends every file to the planted diff driver `mk`. */
export const HISTORY_PLANT_ATTRIBUTES = '* diff=mk\n';
/** M9 H8: the pager settings planted for each git command the history's host git runs (Task 1 S1). */
export const HISTORY_PAGER_COMMANDS = ['rev-list', 'diff-tree', 'for-each-ref', 'cat-file', 'merge-base'] as const;

/**
 * M9 H8 (design 7.2, Task 1 S1): local config, attributes and a hook the history's host git must not run. Each command
 * leaves `<kind>-<pid>` in `markerDir`. `gpg.program` is run without a shell, so it is a script (`gpgScript`, written
 * beside the markers); the rest are shell commands git appends its arguments to.
 */
export function historyPlant(markerDir: string, gpgScriptPath: string): { config: Array<[string, string]>; hook: string; gpgScript: string; attributes: string } {
  if (markerDir.includes("'") || gpgScriptPath.includes("'") || gpgScriptPath.includes('"')) throw named('MarkerPathQuote');
  const dir = markerDir.replaceAll('\\', '/');
  const touch = (kind: string) => `mkdir -p '${dir}' && : > '${dir}/${kind}-'$$`;
  const pager = `${touch('pager')}; cat`;
  return {
    config: [
      ['gpg.program', gpgScriptPath.replaceAll('\\', '/')],
      ['log.showSignature', 'true'],
      ['diff.external', `${touch('external')}; true`],
      ['diff.mk.textconv', `${touch('textconv')}; cat`],
      ['diff.mk.command', `${touch('diffcmd')}; true`],
      ['core.pager', pager],
      ...HISTORY_PAGER_COMMANDS.map((c): [string, string] => [`pager.${c}`, pager]),
      ['color.ui', 'always'],
    ],
    hook: `#!/bin/sh\n${HISTORY_PLANT_SIGNATURE}\n${touch('post-checkout')}\nexit 0\n`,
    gpgScript: `#!/bin/sh\n${HISTORY_PLANT_SIGNATURE}\n${touch('gpg')}\nexit 1\n`,
    attributes: HISTORY_PLANT_ATTRIBUTES,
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
export const DEV_COMMAND_IDS = ['sbuild.rekey', 'sbuild.importCode', 'sbuild.startEditingWithoutTarget', 'workbench.action.reloadWindow'] as const;
/** The stops a start can expect (M13 design 5.9): each has a button that opens without the target or the file's settings. */
export const EXPECTED_STOP_IDS: readonly StopTextId[] = [...DEV_TARGET_STOP_IDS, 'projectConfigUnreadable', 'projectConfigInvalid'];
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
    | { step: 'connect'; server: string; projectId: string }
    | {
        step: 'startEditing';
        account?: string;
        devImage?: BuiltinDevImage;
        server?: string;
        switchTimeoutMs?: number;
        /** M13: the stop this start shows. Its answer (`open` or not) decides whether the window switches. */
        expectStop?: StopTextId;
      }
    /**
     * `again`: so long after the command, the command once more, and that choice in the pick it opens. `expectKept`: the
     * user goes on editing (`keep`), so the window stays and the session must still be there.
     */
    | { step: 'stopEditing'; switchTimeoutMs?: number; expectKept?: true; again?: { afterMs: number; choice: WriteOutChoice } }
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
    /** Searches for the canary content until the results hold exactly `matches` in `files` files; logs the counts only. */
    | { step: 'searchCount'; matches: number; files: number; timeoutMs: number }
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
    /** How many files below the workspace folder `dir` hold `text` (counted in the container, without the editor). */
    | { step: 'countText'; dir: string; text: string; expect?: number }
    | { step: 'probe' }
    | { step: 'waitFor'; condition: Condition; timeoutMs: number; pollMs?: number }
    // ---- M4 (design chapter 8) ----
    /**
     * `git -C <this window's host clone> ...args`, as a user runs it: without the product's guard. The first argument
     * is one of `HOST_GIT_COMMANDS`. The output is discarded; only the exit code is compared (`expectExit`, default 0).
     */
    | { step: 'hostGit'; args: string[]; expectExit?: number }
    /**
     * Polls `WS.gitSummary` until every count in `expect` matches (`quickDiffServed`: at least). M10 `holdMs`: then
     * polls every HOLD_POLL_MS for that long, from at once, and fails at the first readable answer that does not match
     * (a pair that drops between saves) or when none was readable. `newer`: the hold also lasts until a readable answer
     * of a status newer than the last one an earlier `gitSummary` step read (the state after this step's write).
     */
    | { step: 'gitSummary'; expect: GitSummaryExpect; timeoutMs: number; holdMs?: number; newer?: true }
    /**
     * `head`: `sbuild.git.open`; `ours`, `theirs`: `sbuild.git.compareSides`. Checks that the diff tab's `sbuild-git:`
     * side is `/<docPath>` (M10: a renamed file's HEAD side is its old path; default `path`) and, with `sha256`, that
     * its text hashes to it. Logs booleans and a fixed reason only. M10 `unpairedOk` (with `docPath`): a file the list
     * did not pair opens as the workspace file, which passes as `paired: false`; a diff must still match.
     */
    | { step: 'gitOpen'; path: string; side: GitOpenSide; docPath?: string; sha256?: string; unpairedOk?: true; timeoutMs: number }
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
    // ---- M9 (Task 10) ----
    /**
     * H8: plants `historyPlant` in this window's clone (local config, `<common>/info/attributes`, `post-checkout` hook)
     * unless any part is there. `unplantHistory` removes each part that is still as planted. Markers go where
     * `plantHost`'s do, so `markerCheck` counts them (as `other`).
     */
    | { step: 'plantHistory' }
    | { step: 'unplantHistory' }
    /**
     * Calls a container `sbuild.history.*` command, then polls `WS.historySummary` until it matches `expect` (the
     * same shape, the fields it names). `path`: the first argument is that workspace file's URI (`file`, `blame`; for
     * `blame` the file is shown first, so the summary's active editor is it). `args`: JSON arguments (`show`: a ref
     * name; `compare`: `{ a, b, mode }`). Without `command`, only the polling (a blame that follows a buffer edit).
     * Logs the summary's counts and `matched`.
     */
    | { step: 'history'; command?: HistoryStepCommand; path?: string; args?: unknown[]; expect: HistoryExpect; timeoutMs: number }
    /**
     * `sbuild.history.<command>` with `{ commit, file }` (`openVersion`: and the side); reads the new tab's documents
     * (the workspace side as the editor holds it) and compares their SHA-256 with `expectSha256` (old, new; one for
     * `openVersion`). A list of several files is in host git's order of the ENCRYPTED paths, which differs per
     * project: there `path` finds the file by the tab's `sbuild-git:` path (in memory only). Clean tabs that show a
     * `sbuild-git:` document are closed first (unless `keepOpen`), so the command opens a new tab even for a pair an
     * earlier step showed. Logs `opened`, `contentMatches` and, with `path`, the index found.
     */
    | {
        step: 'historyOpen';
        command: HistoryOpenCommand;
        commit: number;
        /** Exactly one of `file` (list index) or `path` (tries the indexes from 0 and keeps the tab of this file). */
        file?: number;
        path?: string;
        side?: HistoryOpenSide;
        /** M10: without it, the step only opens the tab (R9's first open, which loads the commit's list). */
        expectSha256?: string[];
        /** Keep the tabs that show a `sbuild-git:` document open (H11's second comparison); by default they are closed first. */
        keepOpen?: true;
        /** M10: the comparison's left side must be the `sbuild-git:` document of this path (a pair's old path). */
        oldPath?: string;
        timeoutMs: number;
      }
    /**
     * Closes every multi-diff tab, calls `sbuild.history.openCommit` with `{ commit }`, and checks the one new tab has
     * `expectDiffs` comparisons and no side showing a product line (`(SchrodingerBuild:`). Logs `opened`, `diffs`,
     * `stateSides` and the time to read them all.
     */
    | { step: 'historyOpenCommit'; commit: number; expectDiffs: number; timeoutMs: number }
    /** Puts the channel's derived canary (`m9DerivedCanary`) into the clone's git: a commit subject, an author e-mail or a branch. */
    | { step: 'historyCanary'; channel: HistoryCanaryChannel }
    /**
     * Before `stopEditing`: counts the open history documents (`h.` queries, each URI once), then listens in the
     * background until the window closes or `timeoutMs`: each one whose text becomes `reopenSha256` is logged as an
     * event, and at the first, `WS.historySummary`'s view and whether it has a blame. The step itself ends at once;
     * with `expectOpen` it passes only when that many are open.
     */
    | { step: 'historyEndWatch'; reopenSha256: string; expectOpen?: number; timeoutMs: number }
    // ---- M10 (Task 6) ----
    /**
     * Opens the workspace file `path` in an editor and waits for the editor's quick diff to open its original: a
     * `sbuild-git:` document of `/<docPath>` in this host's documents. Fails at once if one is open already (an earlier
     * comparison of the same version would read as the original). Compares its text's SHA-256. Logs booleans only.
     */
    | { step: 'gitQuickDiff'; path: string; docPath: string; sha256: string; timeoutMs: number }
    /** Writes the decoded bytes (canonical base64, at most `MAX_WRITE_BYTES`) to the workspace file `path`. */
    | { step: 'writeFileBytes'; path: string; base64: string }
    // ---- M11 (Task 7) ----
    /**
     * `sbuild.git.stage` / `unstage` with one `file:` URI per path (a selection, C3) and `{ group }` last when given.
     * Compares the counts or the error with `expect`. Logs numbers and codes only.
     */
    | { step: 'gitStage'; paths: string[]; group?: WriteStepGroup; expect: StageExpect; timeoutMs: number }
    | { step: 'gitUnstage'; paths: string[]; group?: WriteStepGroup; expect: UnstageExpect; timeoutMs: number }
    /** `sbuild.git.stageAll` / `unstageAll` with the group header's argument `{ id: group }`. */
    | { step: 'gitStageAll'; group: 'changes' | 'untracked'; expect: StageExpect; timeoutMs: number }
    | { step: 'gitUnstageAll'; group: 'staged'; expect: UnstageExpect; timeoutMs: number }
    /**
     * `sbuild.git.commit({ message })`: `canary` sends `M11 <m11CanaryMessage>`, else `message`, else an empty message
     * (a merge's own). Logs the result code and `detached`, never the message.
     */
    | { step: 'gitCommit'; message?: string; canary?: true; expect: CommitStepResult; detached?: boolean; timeoutMs: number }
    /** `UI_GIT.stage` (`plain`, `clean`) or `UI_GIT.commit` (`staged`) called straight from the harness (C7, C11). */
    | { step: 'uiGitCall'; command: 'stage' | 'commit'; pick: UiGitPick; expect: UiGitExpect }
    /**
     * The host index: how many paths `git diff --cached --name-only -z` lists, and with `sameBytes`, whether each staged
     * path that is not a deletion has its clone file's bytes as its index blob. No path is logged.
     */
    | { step: 'hostIndex'; staged: number; sameBytes?: true }
    /**
     * `git cat-file commit HEAD`: the parent count (0 for C8's first commit), whether the message holds
     * `m11CanaryMessage`, and whether every name in HEAD's tree is encrypted.
     */
    | { step: 'hostHead'; parents: 0 | 1 | 2; messageCanary?: true; encryptedTree?: true }
    /** C11: makes `<git dir>/index.lock` (exclusive) / removes it only when it is the one `lockIndex` wrote. */
    | { step: 'lockIndex' }
    | { step: 'unlockIndex' }
    /** C9: plants `commitPlant` in this window's clone unless any part is there / removes each part still as planted. */
    | { step: 'plantCommit' }
    | { step: 'unplantCommit' }
    /** C7: writes `PLAIN_FILE_NAME` into the clone root unless it is there / removes it only with `PLAIN_FILE_TEXT`. */
    | { step: 'plantPlainFile' }
    | { step: 'unplantPlainFile' }
  );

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
const MAX_MS = 60 * 60_000;
const MAX_CONTENT = 1_000_000;
/** The most bytes `writeFileBytes` writes (M10 R4's binary files are 4 KiB). */
export const MAX_WRITE_BYTES = 1024 * 1024;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** Canonical base64 (padded, no stray bits) of at most `MAX_WRITE_BYTES` bytes. */
const isWriteBase64 = (x: string): boolean =>
  x.length <= Math.ceil(MAX_WRITE_BYTES / 3) * 4 && BASE64.test(x) && Buffer.from(x, 'base64').toString('base64') === x && Buffer.byteLength(x, 'base64') <= MAX_WRITE_BYTES;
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
    } else if (id === 'endWritingChoice') {
      if (!isWriteOutChoice(value)) throw new QueueError(where);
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

export const STATE_FAMILIES = ['active', 'notice', 'noticeCounts', 'detected', 'installAttempts', 'dev'] as const;
export type StateFamily = (typeof STATE_FAMILIES)[number];

function condition(v: unknown, at: string): Condition {
  if (!isObj(v)) throw new QueueError(at);
  switch (v.kind) {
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
    case 'connect':
      keys('server', 'projectId');
      return { ...common, step: 'connect', server: str(v, 'server', at, isUrlish), projectId: str(v, 'projectId', at, isUuidish) };
    case 'startEditing':
      keys('account', 'devImage', 'server', 'switchTimeoutMs', 'expectStop');
      return drop({
        ...common,
        step: 'startEditing',
        account: optStr(v, 'account', at, (x) => SAFE_NAME.test(x)),
        devImage: optStr(v, 'devImage', at, isDevImage) as BuiltinDevImage | undefined,
        server: optStr(v, 'server', at, isUrlish),
        switchTimeoutMs: switchTimeoutMs(),
        expectStop: optStr(v, 'expectStop', at, (x) => (EXPECTED_STOP_IDS as readonly string[]).includes(x)) as StopTextId | undefined,
      });
    case 'stopEditing': {
      const expectKept = optTrue(v, 'expectKept', at);
      // A session that goes on switches no window to wait for.
      keys(...(expectKept ? [] : ['switchTimeoutMs']), 'expectKept', 'again');
      // A session that ended after all leaves no container window for the steps after it.
      if (expectKept && common.continueOnFail === true) throw new QueueError(`${at}.continueOnFail`);
      let again: { afterMs: number; choice: WriteOutChoice } | undefined;
      if (v.again !== undefined) {
        const where = `${at}.again`;
        if (!isObj(v.again)) throw new QueueError(where);
        allowKeys(v.again, where, ['afterMs', 'choice']);
        const { choice } = v.again;
        if (!isWriteOutChoice(choice) || (choice === 'keep') !== (expectKept === true)) throw new QueueError(`${where}.choice`);
        again = { afterMs: int(v.again, 'afterMs', where, 0, MAX_MS), choice };
      }
      return drop({ ...common, step: 'stopEditing', switchTimeoutMs: switchTimeoutMs(), expectKept, again });
    }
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
    case 'searchCount':
      keys('matches', 'files', 'timeoutMs');
      return {
        ...common,
        step: 'searchCount',
        matches: int(v, 'matches', at, 0, 10_000),
        files: int(v, 'files', at, 0, 10_000),
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
      };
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
    case 'countText':
      keys('dir', 'text', 'expect');
      return drop({
        ...common,
        step: 'countText',
        dir: str(v, 'dir', at, isSafeRelPath),
        text: str(v, 'text', at, (x) => /^[ -~]{1,200}$/.test(x)),
        expect: optInt(v, 'expect', at, 0, 1_000_000),
      });
    case 'command':
      keys('id', 'account');
      // `switchesWindow` knows the reload of a container window only.
      if (v.id === 'workbench.action.reloadWindow' && common.window !== 'container') throw new QueueError(`${at}.window`);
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
    case 'gitSummary': {
      keys('expect', 'timeoutMs', 'holdMs', 'newer');
      const holdMs = optInt(v, 'holdMs', at, 1_000, MAX_MS);
      const newer = optTrue(v, 'newer', at);
      // `newer` lengthens a hold; without one there is nothing to lengthen.
      if (newer !== undefined && holdMs === undefined) throw new QueueError(`${at}.newer`);
      return drop({
        ...common,
        step: 'gitSummary',
        expect: summaryExpect(v.expect, `${at}.expect`),
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
        holdMs,
        newer,
      });
    }
    case 'gitOpen': {
      keys('path', 'side', 'docPath', 'sha256', 'unpairedOk', 'timeoutMs');
      const docPath = optStr(v, 'docPath', at, isSafeRelPath);
      const unpairedOk = optTrue(v, 'unpairedOk', at);
      // Only a pair sample may open as a plain file: its HEAD side would be `docPath`.
      if (unpairedOk !== undefined && (docPath === undefined || v.side !== 'head')) throw new QueueError(`${at}.unpairedOk`);
      return drop({
        ...common,
        step: 'gitOpen',
        path: str(v, 'path', at, isSafeRelPath),
        side: str(v, 'side', at, oneOf(GIT_OPEN_SIDES)) as GitOpenSide,
        docPath,
        sha256: optStr(v, 'sha256', at, (x) => SHA256_HEX.test(x)),
        unpairedOk,
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
      });
    }
    case 'gitQuickDiff':
      keys('path', 'docPath', 'sha256', 'timeoutMs');
      return {
        ...common,
        step: 'gitQuickDiff',
        path: str(v, 'path', at, isSafeRelPath),
        docPath: str(v, 'docPath', at, isSafeRelPath),
        sha256: str(v, 'sha256', at, (x) => SHA256_HEX.test(x)),
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
      };
    case 'writeFileBytes':
      keys('path', 'base64');
      return { ...common, step: 'writeFileBytes', path: str(v, 'path', at, isSafeRelPath), base64: str(v, 'base64', at, isWriteBase64) };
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
    case 'gitStage':
    case 'gitUnstage': {
      keys('paths', 'group', 'expect', 'timeoutMs');
      const paths = v.paths;
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_WRITE_STEP_PATHS || !paths.every((x) => typeof x === 'string' && isSafeRelPath(x))) {
        throw new QueueError(`${at}.paths`);
      }
      const group = optStr(v, 'group', at, oneOf(WRITE_STEP_GROUPS)) as WriteStepGroup | undefined;
      const kind = v.step === 'gitStage' ? 'stage' : 'unstage';
      const expect = writeExpect(kind, v.expect, `${at}.expect`);
      const timeoutMs = int(v, 'timeoutMs', at, 1_000, MAX_MS);
      return drop({ ...common, step: v.step, paths: [...(paths as string[])], group, expect, timeoutMs } as Step);
    }
    case 'gitStageAll':
    case 'gitUnstageAll': {
      keys('group', 'expect', 'timeoutMs');
      const all = v.step === 'gitStageAll';
      const group = str(v, 'group', at, all ? (x) => x === 'changes' || x === 'untracked' : (x) => x === 'staged');
      const expect = writeExpect(all ? 'stage' : 'unstage', v.expect, `${at}.expect`);
      return { ...common, step: v.step, group, expect, timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS) } as Step;
    }
    case 'gitCommit': {
      keys('message', 'canary', 'expect', 'detached', 'timeoutMs');
      const message = optStr(v, 'message', at, (x) => x.length <= MAX_COMMIT_STEP_MESSAGE && !x.includes('\0'));
      const canary = optTrue(v, 'canary', at);
      if (message !== undefined && canary !== undefined) throw new QueueError(`${at}.canary`);
      const expect = str(v, 'expect', at, oneOf(COMMIT_STEP_RESULTS)) as CommitStepResult;
      const detached = optBool(v, 'detached', at);
      if (detached !== undefined && expect !== 'committed') throw new QueueError(`${at}.detached`);
      return drop({ ...common, step: 'gitCommit', message, canary, expect, detached, timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS) });
    }
    case 'uiGitCall': {
      keys('command', 'pick', 'expect');
      const command = str(v, 'command', at, (x) => x === 'stage' || x === 'commit') as 'stage' | 'commit';
      const pick = str(v, 'pick', at, oneOf(UI_GIT_PICKS)) as UiGitPick;
      // `staged` is a commit's digest; `plain` and `clean` are paths to stage.
      if ((command === 'commit') !== (pick === 'staged')) throw new QueueError(`${at}.pick`);
      const e = v.expect;
      const eat = `${at}.expect`;
      if (!isObj(e) || Object.keys(e).length === 0) throw new QueueError(eat);
      allowKeys(e, eat, command === 'stage' ? ['staged', 'refused', 'reason'] : ['reason']);
      const expect: UiGitExpect = {};
      const staged = optInt(e, 'staged', eat, 0, MAX_WRITE_STEP_PATHS);
      const refused = optInt(e, 'refused', eat, 0, MAX_WRITE_STEP_PATHS);
      const reason = optStr(e, 'reason', eat, (x) => /^[a-z-]{1,32}$/.test(x));
      if (staged !== undefined) expect.staged = staged;
      if (refused !== undefined) expect.refused = refused;
      if (reason !== undefined) expect.reason = reason;
      return { ...common, step: 'uiGitCall', command, pick, expect };
    }
    case 'hostIndex':
      keys('staged', 'sameBytes');
      return drop({ ...common, step: 'hostIndex', staged: int(v, 'staged', at, 0, 1_000_000), sameBytes: optTrue(v, 'sameBytes', at) });
    case 'hostHead': {
      keys('parents', 'messageCanary', 'encryptedTree');
      const parents = int(v, 'parents', at, 0, 2) as 0 | 1 | 2;
      return drop({ ...common, step: 'hostHead', parents, messageCanary: optTrue(v, 'messageCanary', at), encryptedTree: optTrue(v, 'encryptedTree', at) });
    }
    case 'lockIndex':
    case 'unlockIndex':
    case 'plantCommit':
    case 'unplantCommit':
    case 'plantPlainFile':
    case 'unplantPlainFile':
      keys();
      return { ...common, step: v.step };
    case 'plantHost':
    case 'unplantHost':
    case 'plantJunction':
    case 'unplantJunction':
    case 'plantHistory':
    case 'unplantHistory':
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
    case 'history': {
      keys('command', 'path', 'args', 'expect', 'timeoutMs');
      const command = optStr(v, 'command', at, oneOf(HISTORY_STEP_COMMANDS)) as HistoryStepCommand | undefined;
      const path = optStr(v, 'path', at, isSafeRelPath);
      const takesPath = command === 'sbuild.history.file' || command === 'sbuild.history.blame';
      if (takesPath !== (path !== undefined)) throw new QueueError(`${at}.path`);
      const args = historyArgs(command, v.args, `${at}.args`);
      // Without its argument, `show` and `compare` open a QuickPick, which no step answers.
      const needsArgs = command === 'sbuild.history.show' || command === 'sbuild.history.compare';
      if (needsArgs !== (args !== undefined)) throw new QueueError(`${at}.args`);
      return drop({ ...common, step: 'history', command, path, args, expect: historyExpect(v.expect, `${at}.expect`), timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS) });
    }
    case 'historyOpen': {
      keys('command', 'commit', 'file', 'path', 'side', 'expectSha256', 'keepOpen', 'oldPath', 'timeoutMs');
      const command = str(v, 'command', at, oneOf(HISTORY_OPEN_COMMANDS)) as HistoryOpenCommand;
      const side = optStr(v, 'side', at, oneOf(HISTORY_OPEN_SIDES)) as HistoryOpenSide | undefined;
      if (side !== undefined && command !== 'openVersion') throw new QueueError(`${at}.side`);
      const oldPath = optStr(v, 'oldPath', at, isSafeRelPath);
      // `openVersion` shows one document: there is no left side to name. `compareWorkspace`'s left side is the file's
      // new version when it has one, so it is never the old path of a pair.
      if (oldPath !== undefined && command !== 'openChange') throw new QueueError(`${at}.oldPath`);
      const hashes = v.expectSha256;
      const count = command === 'openVersion' ? 1 : 2;
      // M10: absent, the step only opens the tab; then there is no text to name a left side by either.
      if (hashes === undefined ? oldPath !== undefined : !Array.isArray(hashes) || hashes.length !== count || !hashes.every((h) => typeof h === 'string' && SHA256_HEX.test(h))) {
        throw new QueueError(`${at}.expectSha256`);
      }
      return drop({
        ...common,
        step: 'historyOpen',
        command,
        commit: int(v, 'commit', at, 0, 100_000),
        ...fileOrPath(v, at),
        side,
        expectSha256: hashes === undefined ? undefined : [...(hashes as string[])],
        keepOpen: optTrue(v, 'keepOpen', at),
        oldPath,
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
      });
    }
    case 'historyOpenCommit':
      keys('commit', 'expectDiffs', 'timeoutMs');
      return {
        ...common,
        step: 'historyOpenCommit',
        commit: int(v, 'commit', at, 0, 100_000),
        expectDiffs: int(v, 'expectDiffs', at, 1, 100),
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
      };
    case 'historyCanary':
      keys('channel');
      return { ...common, step: 'historyCanary', channel: str(v, 'channel', at, oneOf(HISTORY_CANARY_CHANNELS)) as HistoryCanaryChannel };
    case 'historyEndWatch':
      keys('reopenSha256', 'expectOpen', 'timeoutMs');
      return drop({
        ...common,
        step: 'historyEndWatch',
        reopenSha256: str(v, 'reopenSha256', at, (x) => SHA256_HEX.test(x)),
        expectOpen: optInt(v, 'expectOpen', at, 1, 1_000),
        timeoutMs: int(v, 'timeoutMs', at, 1_000, MAX_MS),
      });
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

/** The most indexes a `historyOpen` with `path` tries. */
export const HISTORY_PATH_SEARCH = 100;

function fileOrPath(v: Obj, at: string): { file: number } | { path: string } {
  const file = optInt(v, 'file', at, 0, 100_000);
  const path = optStr(v, 'path', at, isSafeRelPath);
  if ((file === undefined) === (path === undefined)) throw new QueueError(`${at}.file`);
  return file === undefined ? { path: path as string } : { file };
}

/** `show`: at most one ref name. `compare`: at most one `{ a, b, mode }`. Nothing for the others. */
function historyArgs(command: HistoryStepCommand | undefined, v: unknown, at: string): unknown[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length !== 1) throw new QueueError(at);
  const [arg] = v;
  if (command === 'sbuild.history.show' && typeof arg === 'string' && REF_NAME.test(arg)) return [arg];
  if (command === 'sbuild.history.compare' && isObj(arg)) {
    allowKeys(arg, `${at}.0`, ['a', 'b', 'mode']);
    const a = str(arg, 'a', `${at}.0`, (x) => REF_NAME.test(x));
    const b = str(arg, 'b', `${at}.0`, (x) => REF_NAME.test(x));
    const mode = str(arg, 'mode', `${at}.0`, oneOf(COMPARE_MODES));
    return [{ a, b, mode }];
  }
  throw new QueueError(at);
}

function historyExpect(v: unknown, at: string): HistoryExpect {
  if (!isObj(v) || Object.keys(v).length === 0) throw new QueueError(at);
  allowKeys(v, at, ['view', 'commits', 'files', 'renamed', 'unreadable', 'more', 'truncated', 'bases', 'blame']);
  const out: HistoryExpect = {};
  const view = optStr(v, 'view', at, oneOf(HISTORY_VIEW_CODES));
  if (view !== undefined) out.view = view as HistoryExpect['view'];
  for (const key of ['commits', 'files', 'renamed', 'unreadable'] as const) {
    const n = optInt(v, key, at, 0, 1_000_000);
    if (n !== undefined) out[key] = n;
  }
  for (const key of ['more', 'truncated'] as const) {
    const b = optBool(v, key, at);
    if (b !== undefined) out[key] = b;
  }
  const bases = optStr(v, 'bases', at, oneOf(HISTORY_BASES));
  if (bases !== undefined) out.bases = bases as HistoryExpect['bases'];
  if (Object.hasOwn(v, 'blame')) {
    const b = v.blame;
    const bat = `${at}.blame`;
    if (!isObj(b) || Object.keys(b).length === 0) throw new QueueError(bat);
    allowKeys(b, bat, ['lines', 'uncommitted', 'boundary', 'boundaryReason', 'waitingKeys', 'runs']);
    const blame: NonNullable<HistoryExpect['blame']> = {};
    for (const key of ['lines', 'uncommitted', 'boundary'] as const) {
      const n = optInt(b, key, bat, 0, 1_000_000);
      if (n !== undefined) blame[key] = n;
    }
    const reason = optStr(b, 'boundaryReason', bat, oneOf(HISTORY_BOUNDARY_REASONS));
    if (reason !== undefined) blame.boundaryReason = reason as HistoryBoundaryReason;
    const waiting = optBool(b, 'waitingKeys', bat);
    if (waiting !== undefined) blame.waitingKeys = waiting;
    if (Object.hasOwn(b, 'runs')) {
      const runs = b.runs;
      const ok =
        Array.isArray(runs) &&
        runs.length <= MAX_EXPECT_RUNS &&
        runs.every((r) => Array.isArray(r) && r.length === 2 && Number.isSafeInteger(r[0]) && r[0] >= 1 && Number.isSafeInteger(r[1]) && r[1] >= -2);
      if (!ok) throw new QueueError(`${bat}.runs`);
      blame.runs = (runs as Array<[number, number]>).map(([n, rank]) => [n, rank]);
    }
    out.blame = blame;
  }
  return out;
}

const MAX_HOST_GIT_ARGS = 64;

/**
 * 1–64 arguments without NUL; the first is a subcommand of `HOST_GIT_COMMANDS` (no option before it). A later one may
 * be empty: M11 C7 unsets the author with `config --local user.name ""`.
 */
function hostGitArgs(v: unknown, at: string): string[] {
  if (
    !Array.isArray(v) ||
    v.length === 0 ||
    v.length > MAX_HOST_GIT_ARGS ||
    !v.every((a, i) => typeof a === 'string' && (isArg(a) || (i > 0 && a === ''))) ||
    !(HOST_GIT_COMMANDS as readonly string[]).includes(v[0] as string)
  ) {
    throw new QueueError(at);
  }
  return [...(v as string[])];
}

/** `{ error }` alone, or the counts: `staged`/`unstaged`, `failed`, `refused` (and for a stage `unsettled`, `unsaved`). */
function writeExpect(kind: 'stage', v: unknown, at: string): StageExpect;
function writeExpect(kind: 'unstage', v: unknown, at: string): UnstageExpect;
function writeExpect(kind: 'stage' | 'unstage', v: unknown, at: string): StageExpect | UnstageExpect;
function writeExpect(kind: 'stage' | 'unstage', v: unknown, at: string): StageExpect | UnstageExpect {
  if (!isObj(v)) throw new QueueError(at);
  if (Object.hasOwn(v, 'error')) {
    allowKeys(v, at, ['error']);
    return { error: str(v, 'error', at, oneOf(WRITE_STEP_ERRORS)) as WriteStepError };
  }
  const done = kind === 'stage' ? 'staged' : 'unstaged';
  allowKeys(v, at, kind === 'stage' ? [...STAGE_COUNTS] : [...UNSTAGE_COUNTS]);
  const count = (k: string) => int(v, k, at, 0, 1_000_000);
  const out: Record<string, number> = { [done]: count(done), failed: count('failed'), refused: count('refused') };
  if (kind === 'stage') {
    for (const k of ['unsettled', 'unsaved']) {
      const n = optInt(v, k, at, 0, 1_000_000);
      if (n !== undefined) out[k] = n;
    }
  }
  return out as StageExpect | UnstageExpect;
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
  // Never change the profile's settings or confirm a clone's plaintext files unless a step says so.
  workspaceTrustOff: 'dismiss',
  cloneFolderTrusted: 'dismiss',
  cloneEditorConfig: 'dismiss',
  leftoverContainer: 'dismiss',
  stopLiveConfirm: 'dismiss',
  // The stop goes on writing and ends by itself, or once it is stuck: nobody is there to fix a file.
  endWriting: 'dismiss',
  endWritingStuck: 'now',
  connected: 'dismiss',
  // The driver made the clone and named its server; without this every first login of a profile would wait for a person.
  serverConfirm: 'proceed',
  notProtected: 'dismiss',
  rekeyConfirm: 'dismiss',
  importConfirm: 'dismiss',
  importNotConnected: 'dismiss',
  // Never reopen a clone with new foreign entries unless a step says so (M3-B design 5.12).
  cloneForeignEntries: 'dismiss',
  // Never open without the target or the file's settings unless a step says so (M13 design 5.2).
  projectConfigUnreadable: 'dismiss',
  projectConfigInvalid: 'dismiss',
  devTargetConfigInvalid: 'dismiss',
  devTargetNeedsLanguage: 'dismiss',
  devTargetDockerfileUnreadable: 'dismiss',
  devTargetBuildFailed: 'dismiss',
  devTargetOverlayFailed: 'dismiss',
  devTargetUnsupported: 'dismiss',
  devTargetHiddenContent: 'dismiss',
  devTargetRejected: 'dismiss',
  devTargetMountClash: 'dismiss',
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
  } else if (step.step === 'stopEditing' && step.again !== undefined) {
    out.endWritingChoice = step.again.choice;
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

/**
 * A start that expects a stop (M13): true when its answer opens without the target (the window switches), false when
 * it dismisses the stop (nothing starts), undefined for a start that expects none.
 */
export function expectedStopOpens(step: Step, defaults: Readonly<Record<string, string>>): boolean | undefined {
  if (step.step !== 'startEditing' || step.expectStop === undefined) return undefined;
  return lookupAnswer(step.expectStop, stepAnswers(step), defaults) === 'open';
}

/**
 * Whether a step replaces this window, so the harness records it as pending before running it and the next window
 * resumes after it. A start opens the container window, unless its expected stop is dismissed (M13); so does the start
 * without the target (M13 design 5.10). A stop opens the local window, unless the user goes on editing (`expectKept`).
 */
export function switchesWindow(step: Step, window: WindowKind | 'other', defaults: Readonly<Record<string, string>>): boolean {
  if (step.step === 'startEditing') return window === 'local' && expectedStopOpens(step, defaults) !== false;
  if (step.step === 'command' && step.id === 'sbuild.startEditingWithoutTarget') return window === 'local';
  // The same session goes on in the window that comes back: a new engine in the same container.
  if (step.step === 'command' && step.id === 'workbench.action.reloadWindow') return window === 'container';
  if (step.step === 'stopEditing' && step.expectKept === true) return false;
  if (step.step === 'stopEditing' || step.step === 'endNow') return window === 'container';
  return false;
}

/** Whether a stop should leave this window as it is. Recorded as pending too: a window that resumes it tells that it did not. */
export function keepsWindow(step: Step, window: WindowKind | 'other'): boolean {
  return step.step === 'stopEditing' && step.expectKept === true && window === 'container';
}

/**
 * The result of a start step. The expected stop is no error; any other error is. A start that opens must leave an
 * editing session, and one that dismissed the stop must leave none (M13 A2: no other image without the button). The
 * stop is the error of that id: `projectConfigInvalid` is also the warning of a start that goes on with the defaults.
 */
export function startStepResult(p: {
  expectStop?: string;
  opens?: boolean;
  messages: ReadonlyArray<{ id: string; severity: string }>;
  started: boolean;
}): { ok: boolean; error?: string; stopShown?: boolean } {
  if (p.messages.some((m) => m.severity === 'error' && m.id !== p.expectStop)) return { ok: false, error: 'ErrorShown' };
  if (p.expectStop === undefined) return p.started ? { ok: true } : { ok: false, error: 'NotStarted' };
  const stopShown = p.messages.some((m) => m.id === p.expectStop && m.severity === 'error');
  if (!stopShown) return { ok: false, error: 'NoStop', stopShown };
  if (p.opens === true) return p.started ? { ok: true, stopShown } : { ok: false, error: 'NotStarted', stopShown };
  return p.started ? { ok: false, error: 'StartedAnyway', stopShown } : { ok: true, stopShown };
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
  noticeCounts: noticeCountsKey(''),
  detected: detectNoticeKey(''),
  installAttempts: installAttemptsKey(''),
  dev: DEV_PREFIX,
};

function stateFamilyOf(key: string): StateFamily | undefined {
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

/** True when any `/`-separated segment is not an encrypted name. */
export function pathHasPlainSegment(rel: string): boolean {
  return rel.split('/').some((seg) => !isEncryptedName(seg));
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
