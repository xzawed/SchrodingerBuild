/*
 * History command formats (M9). Validators never throw: they return `undefined` for anything that is not
 * exactly the documented shape, read own fields only, copy what they accept and drop unknown fields.
 *
 * Direction and content: the workspace extension (container) calls these UI commands.
 * - Arguments go container -> host and carry commit ids the host issued in this session and ENCRYPTED
 *   repo-relative paths (`isEncryptedRepoPath`): a plaintext path must not reach the arguments of a host process.
 * - Results go host -> container and carry commit metadata (subject, body, names, emails and ref names: plaintext
 *   the developer wrote to git, shown in the container window), commit and blob ids, repo paths from host git and
 *   counts. Result paths are checked with `isRepoPath` like M4 entries: a plaintext name committed by mistake
 *   passes as one entry, and the container counts it as unreadable.
 * Caps: the host cuts text at UTF-8 byte caps on a character boundary; the container checks UTF-16 length, which is
 * never more than the UTF-8 byte count.
 */
import { MAX_GIT_ENTRIES, type GitUnavailableReason, isObjectId, isRepoPath } from './git.js';
import { isEncryptedRepoPath } from './repo.js';

/** Commands the UI extension (host) exposes to the workspace extension (container). */
export const UI_GIT_HISTORY = {
  refs: 'sbuild.ui.git.refs', // () => RefsResult
  log: 'sbuild.ui.git.log', // (LogArgs) => LogResult
  changes: 'sbuild.ui.git.changes', // (ChangesArgs) => ChangesResult
  compare: 'sbuild.ui.git.compare', // (CompareArgs) => CompareResult
} as const;

export const HISTORY_PAGE = 50;
export const MAX_CHANGE_COMMITS = 50;
export const MAX_REFS = 5000;
export const MAX_SKIP = 1_000_000;
export const MAX_SUBJECT_CHARS = 1024;
export const MAX_BODY_CHARS = 16_384;
export const MAX_PERSON_CHARS = 1024;
export const MAX_REF_CHARS = 1024;
/**
 * Parents of one commit in a result. The host keeps the first `MAX_PARENTS` (only the first is ever compared; more
 * than one marks a merge). Bounds what one log page adds to the host's issued commits (design 5.4, 5.8).
 */
export const MAX_PARENTS = 256;

export type HistoryUnavailableReason = GitUnavailableReason | 'partial-clone-old-git';
/** `not-ready`: the session's first git state is still to come (M9 5.3). */
export type HistoryFailure =
  | { ok: false; reason: 'no-session' | 'not-ready' | 'bad-args' | 'unknown-commit' | 'busy' | 'failed' }
  | { ok: false; reason: 'unavailable'; why: HistoryUnavailableReason };

export type RefKind = 'branch' | 'remote' | 'tag';
/** `name`: the full ref name (`refs/heads/…`, `refs/remotes/…`, `refs/tags/…`, matching `kind`). */
export interface GitRef {
  name: string;
  kind: RefKind;
  commit: string;
}
export type RefsResult = { ok: true; head?: { commit: string; ref?: string }; refs: GitRef[]; truncated: boolean } | HistoryFailure;

/** `time`: epoch seconds. `tz`: the commit's own offset, `+0900`. */
export interface GitPerson {
  name: string;
  email: string;
  time: number;
  tz: string;
}
export interface CommitInfo {
  id: string;
  parents: string[];
  author: GitPerson;
  committer: GitPerson;
  subject: string;
  body: string;
  messageTruncated: boolean;
}
export interface LogArgs {
  start: string;
  path?: string;
  skip: number;
  count: number;
  firstParent: boolean;
}
export type LogResult = { ok: true; commits: CommitInfo[]; more: boolean } | HistoryFailure;

export type ChangeStatus = 'A' | 'M' | 'D' | 'T';
/** A: `newId` only. D: `oldId` only. M: both. T: exactly one, the regular-file side. */
export interface ChangeEntry {
  path: string;
  status: ChangeStatus;
  oldId?: string;
  newId?: string;
}
export interface ChangesArgs {
  commits: string[];
  path?: string;
}
/**
 * `parent`: the first parent compared. No parent and `shallow` false: a root commit, compared with the empty tree.
 * `shallow` true: the parent is not in the repository; `entries` is empty.
 */
export interface CommitChanges {
  commit: string;
  parent?: string;
  shallow: boolean;
  entries: ChangeEntry[];
  skipped: number;
  truncated: boolean;
}
export type ChangesResult = { ok: true; changes: CommitChanges[] } | HistoryFailure;

export type CompareMode = 'tips' | 'since-base';
export interface CompareArgs {
  a: string;
  b: string;
  mode: CompareMode;
}
/** since-base only: `bases` and, unless `'none'`, `base` (one of the merge bases). `'none'` has no entries. */
export type CompareResult =
  | { ok: true; base?: string; bases?: 'none' | 'one' | 'many'; entries: ChangeEntry[]; skipped: number; truncated: boolean }
  | HistoryFailure;

/**
 * The same members as `@sbuild/sync`'s `BlameBoundaryReason`. sync does not depend on ext-protocol; M9 Task 8 pins
 * the equality with a type test.
 */
export const HISTORY_BOUNDARY_REASONS = [
  'destroyed',
  'no-key',
  'missing',
  'not-text',
  'too-large',
  'path-or-damaged',
  'walk-limit',
  'shallow',
  'not-regular',
  'gap',
  'failed',
] as const;
export type HistoryBoundaryReason = (typeof HISTORY_BOUNDARY_REASONS)[number];

/**
 * `WS.historySummary`: numbers (counts, ranks), booleans and protocol codes only (AGENTS.md: what sbuild-workspace
 * returns to the UI). For the e2e harness, like `WS.gitSummary`.
 */
export interface HistorySummary {
  view: 'none' | 'branch' | 'file' | 'compare';
  commits: number;
  /** Files listed in the view; a rename pair is one. */
  files: number;
  /** Rename pairs among `files` (M10): a count only, never a score or a path. */
  renamed: number;
  unreadable: number;
  more: boolean;
  truncated: boolean;
  bases?: 'none' | 'one' | 'many';
  /**
   * The active editor's blame. `runs`: [line count, owner rank] per run of equal owners, top to bottom. The rank is
   * the owning commit's place among the commits that own a line, newest first (0); -1 uncommitted, -2 a boundary.
   * A commit that owns no line (re-encryption) has no rank, so a plain git blame of the same versions compares.
   */
  blame?: {
    lines: number;
    uncommitted: number;
    boundary: number;
    boundaryReason?: HistoryBoundaryReason;
    waitingKeys: boolean;
    runs: Array<[number, number]>;
  };
}

/** Every leaf type of `T` (array elements and object fields, recursively). */
type Leaves<T> = T extends readonly (infer E)[] ? Leaves<E> : T extends object ? { [K in keyof T]-?: Leaves<T[K]> }[keyof T] : T;
// Spelled out, not taken from HistorySummary's fields: widening one of them to `string` must fail the check below.
type SummaryCode = 'none' | 'branch' | 'file' | 'compare' | 'one' | 'many' | HistoryBoundaryReason;
type Assert<T extends true> = T;
/** Compile-time check: no field of `HistorySummary` can carry free text. Fails to typecheck if one is added. */
export type HistorySummaryLeavesAreCodes = Assert<[Leaves<HistorySummary>] extends [number | boolean | undefined | SummaryCode] ? true : false>;
/** The check's value, so a test imports it: removing the check breaks the test as well as the typecheck. */
export const HISTORY_SUMMARY_HAS_CODES_ONLY: HistorySummaryLeavesAreCodes = true;

// ---- validation helpers

/** Own data field only: inherited fields do not count. */
const field = (o: Record<string, unknown>, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const isCount = (v: unknown): v is number => isInt(v, 0, Number.MAX_SAFE_INTEGER);
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const oneOf = <T extends string>(set: readonly T[], v: unknown): v is T => typeof v === 'string' && (set as readonly string[]).includes(v);
const CONTROL = /[\u0000-\u001f\u007f]/;
const TZ = /^[+-]\d{4}$/;

/** Accepts object ids of one length only (SHA-1 or SHA-256, whichever comes first). */
function idChecker(): (v: unknown) => v is string {
  let length: number | undefined;
  return (v: unknown): v is string => {
    if (!isObjectId(v)) return false;
    length ??= v.length;
    return v.length === length;
  };
}

function guarded<T>(parse: (raw: unknown) => T | undefined): (raw: unknown) => T | undefined {
  return (raw) => {
    try {
      return parse(raw);
    } catch {
      return undefined;
    }
  };
}

const FAILURE_REASONS: Record<Exclude<HistoryFailure['reason'], 'unavailable'>, true> = {
  'no-session': true,
  'not-ready': true,
  'bad-args': true,
  'unknown-commit': true,
  busy: true,
  failed: true,
};
const UNAVAILABLE_REASONS: Record<HistoryUnavailableReason, true> = {
  'no-git': true,
  'git-too-old': true,
  'not-a-repo': true,
  'hooks-folder': true,
  failed: true,
  'partial-clone-old-git': true,
};
const REF_PREFIX: Record<RefKind, string> = { branch: 'refs/heads/', remote: 'refs/remotes/', tag: 'refs/tags/' };
const REF_KINDS = Object.keys(REF_PREFIX) as RefKind[];
const STATUSES: readonly ChangeStatus[] = ['A', 'M', 'D', 'T'];
const MODES: readonly CompareMode[] = ['tips', 'since-base'];
const BASES = ['none', 'one', 'many'] as const;

/** An optional field: absent (or `undefined`) passes as `undefined`; present must pass `ok`. `false` when it does not. */
function optional<T>(o: Record<string, unknown>, key: string, ok: (v: unknown) => v is T): T | undefined | false {
  const v = field(o, key);
  if (v === undefined) return undefined;
  return ok(v) ? v : false;
}

// ---- arguments (container -> host)

export const parseLogArgs = guarded((raw): LogArgs | undefined => {
  if (!isRecord(raw)) return undefined;
  const start = field(raw, 'start');
  const path = optional(raw, 'path', isEncryptedRepoPath);
  const skip = field(raw, 'skip');
  const count = field(raw, 'count');
  const firstParent = field(raw, 'firstParent');
  if (!isObjectId(start) || path === false || !isInt(skip, 0, MAX_SKIP) || !isInt(count, 1, HISTORY_PAGE)) return undefined;
  if (typeof firstParent !== 'boolean') return undefined;
  return path === undefined ? { start, skip, count, firstParent } : { start, path, skip, count, firstParent };
});

export const parseChangesArgs = guarded((raw): ChangesArgs | undefined => {
  if (!isRecord(raw)) return undefined;
  const list = field(raw, 'commits');
  const path = optional(raw, 'path', isEncryptedRepoPath);
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_CHANGE_COMMITS || path === false) return undefined;
  const isId = idChecker();
  const commits = new Set<string>();
  for (const item of list) {
    if (!isId(item)) return undefined;
    commits.add(item);
  }
  return path === undefined ? { commits: [...commits] } : { commits: [...commits], path };
});

export const parseCompareArgs = guarded((raw): CompareArgs | undefined => {
  if (!isRecord(raw)) return undefined;
  const isId = idChecker();
  const a = field(raw, 'a');
  const b = field(raw, 'b');
  const mode = field(raw, 'mode');
  if (!isId(a) || !isId(b) || !oneOf(MODES, mode)) return undefined;
  return { a, b, mode };
});

// ---- results (host -> container)

function parseFailure(raw: Record<string, unknown>): HistoryFailure | undefined {
  const reason = field(raw, 'reason');
  if (reason === 'unavailable') {
    const why = field(raw, 'why');
    return typeof why === 'string' && Object.hasOwn(UNAVAILABLE_REASONS, why)
      ? { ok: false, reason, why: why as HistoryUnavailableReason }
      : undefined;
  }
  return typeof reason === 'string' && Object.hasOwn(FAILURE_REASONS, reason)
    ? { ok: false, reason: reason as Exclude<HistoryFailure['reason'], 'unavailable'> }
    : undefined;
}

/** `{ ok: false, … }` is a failure; `{ ok: true, … }` goes to `ok`; anything else is `undefined`. */
function result<T>(parseOk: (raw: Record<string, unknown>) => T | undefined): (raw: unknown) => T | HistoryFailure | undefined {
  return guarded((raw) => {
    if (!isRecord(raw)) return undefined;
    const ok = field(raw, 'ok');
    if (ok === false) return parseFailure(raw);
    return ok === true ? parseOk(raw) : undefined;
  });
}

function isRefName(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_REF_CHARS && v.startsWith('refs/') && v.length > 'refs/'.length && !CONTROL.test(v);
}

export const parseRefsResult: (raw: unknown) => RefsResult | undefined = result((raw): Extract<RefsResult, { ok: true }> | undefined => {
  const isId = idChecker();
  const list = field(raw, 'refs');
  const truncated = field(raw, 'truncated');
  const headRaw = field(raw, 'head');
  if (!Array.isArray(list) || list.length > MAX_REFS || typeof truncated !== 'boolean') return undefined;
  let head: { commit: string; ref?: string } | undefined;
  if (headRaw !== undefined) {
    if (!isRecord(headRaw)) return undefined;
    const commit = field(headRaw, 'commit');
    const name = optional(headRaw, 'ref', isRefName);
    if (!isId(commit) || name === false) return undefined;
    head = name === undefined ? { commit } : { commit, ref: name };
  }
  const refs: GitRef[] = [];
  for (const item of list) {
    if (!isRecord(item)) return undefined;
    const name = field(item, 'name');
    const kind = field(item, 'kind');
    const commit = field(item, 'commit');
    if (!oneOf(REF_KINDS, kind) || !isRefName(name) || !name.startsWith(REF_PREFIX[kind]) || name.length === REF_PREFIX[kind].length) return undefined;
    if (!isId(commit)) return undefined;
    refs.push({ name, kind, commit });
  }
  return head === undefined ? { ok: true, refs, truncated } : { ok: true, head, refs, truncated };
});

function parsePerson(raw: unknown): GitPerson | undefined {
  if (!isRecord(raw)) return undefined;
  const name = field(raw, 'name');
  const email = field(raw, 'email');
  const time = field(raw, 'time');
  const tz = field(raw, 'tz');
  if (!isText(name, MAX_PERSON_CHARS) || !isText(email, MAX_PERSON_CHARS)) return undefined;
  if (!isInt(time, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) || typeof tz !== 'string' || !TZ.test(tz)) return undefined;
  return { name, email, time, tz };
}

function parseCommit(raw: unknown, isId: (v: unknown) => v is string): CommitInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const id = field(raw, 'id');
  const parentList = field(raw, 'parents');
  const author = parsePerson(field(raw, 'author'));
  const committer = parsePerson(field(raw, 'committer'));
  const subject = field(raw, 'subject');
  const body = field(raw, 'body');
  const messageTruncated = field(raw, 'messageTruncated');
  if (!isId(id) || !Array.isArray(parentList) || parentList.length > MAX_PARENTS || author === undefined || committer === undefined) return undefined;
  if (!isText(subject, MAX_SUBJECT_CHARS) || !isText(body, MAX_BODY_CHARS) || typeof messageTruncated !== 'boolean') return undefined;
  const parents: string[] = [];
  for (const parent of parentList) {
    if (!isId(parent)) return undefined;
    parents.push(parent);
  }
  return { id, parents, author, committer, subject, body, messageTruncated };
}

export const parseLogResult: (raw: unknown) => LogResult | undefined = result((raw): Extract<LogResult, { ok: true }> | undefined => {
  const isId = idChecker();
  const list = field(raw, 'commits');
  const more = field(raw, 'more');
  if (!Array.isArray(list) || list.length > HISTORY_PAGE || typeof more !== 'boolean') return undefined;
  const commits: CommitInfo[] = [];
  for (const item of list) {
    const commit = parseCommit(item, isId);
    if (commit === undefined) return undefined;
    commits.push(commit);
  }
  return { ok: true, commits, more };
});

function parseEntry(raw: unknown, isId: (v: unknown) => v is string): ChangeEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const path = field(raw, 'path');
  const status = field(raw, 'status');
  const oldId = optional(raw, 'oldId', isId);
  const newId = optional(raw, 'newId', isId);
  if (!isRepoPath(path) || !oneOf(STATUSES, status) || oldId === false || newId === false) return undefined;
  const hasOld = oldId !== undefined;
  const hasNew = newId !== undefined;
  const fits = { A: !hasOld && hasNew, D: hasOld && !hasNew, M: hasOld && hasNew, T: hasOld !== hasNew }[status];
  if (!fits) return undefined;
  const entry: ChangeEntry = { path, status };
  if (hasOld) entry.oldId = oldId;
  if (hasNew) entry.newId = newId;
  return entry;
}

/** Entries of one result share `budget.left` (the response's total is `MAX_GIT_ENTRIES`). */
function parseEntries(raw: unknown, isId: (v: unknown) => v is string, budget: { left: number }): ChangeEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length > budget.left) return undefined;
  budget.left -= raw.length;
  const entries: ChangeEntry[] = [];
  for (const item of raw) {
    const entry = parseEntry(item, isId);
    if (entry === undefined) return undefined;
    entries.push(entry);
  }
  return entries;
}

export const parseChangesResult: (raw: unknown) => ChangesResult | undefined = result((raw): Extract<ChangesResult, { ok: true }> | undefined => {
  const isId = idChecker();
  const list = field(raw, 'changes');
  if (!Array.isArray(list) || list.length > MAX_CHANGE_COMMITS) return undefined;
  const budget = { left: MAX_GIT_ENTRIES };
  const changes: CommitChanges[] = [];
  for (const item of list) {
    if (!isRecord(item)) return undefined;
    const commit = field(item, 'commit');
    const parent = optional(item, 'parent', isId);
    const shallow = field(item, 'shallow');
    const skipped = field(item, 'skipped');
    const truncated = field(item, 'truncated');
    if (!isId(commit) || parent === false || typeof shallow !== 'boolean' || !isCount(skipped) || typeof truncated !== 'boolean') return undefined;
    const entries = parseEntries(field(item, 'entries'), isId, budget);
    if (entries === undefined) return undefined;
    if (shallow && (parent !== undefined || entries.length > 0)) return undefined;
    changes.push(parent === undefined ? { commit, shallow, entries, skipped, truncated } : { commit, parent, shallow, entries, skipped, truncated });
  }
  return { ok: true, changes };
});

export const parseCompareResult: (raw: unknown) => CompareResult | undefined = result((raw): Extract<CompareResult, { ok: true }> | undefined => {
  const isId = idChecker();
  const base = optional(raw, 'base', isId);
  const bases = optional(raw, 'bases', (v): v is (typeof BASES)[number] => oneOf(BASES, v));
  const skipped = field(raw, 'skipped');
  const truncated = field(raw, 'truncated');
  if (base === false || bases === false || !isCount(skipped) || typeof truncated !== 'boolean') return undefined;
  // tips: neither. since-base: bases, and a base unless there is none (then no entries either).
  if (bases === undefined ? base !== undefined : (bases === 'none') !== (base === undefined)) return undefined;
  const entries = parseEntries(field(raw, 'entries'), isId, { left: MAX_GIT_ENTRIES });
  if (entries === undefined || (bases === 'none' && entries.length > 0)) return undefined;
  const out: Extract<CompareResult, { ok: true }> = { ok: true, entries, skipped, truncated };
  if (base !== undefined) out.base = base;
  if (bases !== undefined) out.bases = bases;
  return out;
});
