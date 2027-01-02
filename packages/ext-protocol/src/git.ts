/*
 * Git comparison and merge command formats. Validators never throw: they return `undefined` for anything
 * that is not exactly the documented shape, read own fields only, copy what they accept and drop unknown
 * fields.
 *
 * Direction and content: `GitStateArgs` goes host (UI extension) -> container (workspace extension) and
 * carries ENCRYPTED repo-relative paths from host git. `ReadObjectsArgs` and `MarkResolvedArgs` go
 * container -> host and carry git object ids and ENCRYPTED paths. Plaintext paths never cross this
 * boundary; they exist only in the container.
 *
 * History commands (M9, `history.ts`) carry, container -> host, commit ids the host issued and ENCRYPTED paths;
 * and host -> container, commit metadata (plaintext the developer wrote to git), commit and blob ids, repo paths
 * from host git and counts. Result paths, here and in `GitStateArgs`, are checked with `isRepoPath`, not
 * `isEncryptedRepoPath`: a plaintext name committed by mistake passes as one entry and the container counts it
 * as unreadable, rather than failing the whole result.
 *
 * Index writes (M11) go container -> host: `PathGroupsArgs` carries ENCRYPTED paths only (`isEncryptedRepoPath`:
 * the host passes them to git), and `CommitArgs` the commit message (plaintext the developer wrote, which git
 * keeps anyway) and the staged digest (a hash of encrypted paths, object ids and modes). Results are counts,
 * reason codes, a commit id and whether HEAD is detached.
 */
import { createHash } from 'node:crypto';
import { isEncryptedRepoPath } from './repo.js';

/** Commands the UI extension (host) exposes to the workspace extension (container); both carry encrypted paths and object ids only. */
export const UI_GIT = {
  readObjects: 'sbuild.ui.git.readObjects', // (ReadObjectsArgs) => ReadObjectsResult
  markResolved: 'sbuild.ui.git.markResolved', // (MarkResolvedArgs) => MarkResolvedResult
  stage: 'sbuild.ui.git.stage', // (PathGroupsArgs) => StageResult (M11)
  unstage: 'sbuild.ui.git.unstage', // (PathGroupsArgs) => UnstageResult (M11)
  commit: 'sbuild.ui.git.commit', // (CommitArgs) => CommitResult (M11)
} as const;

/** Oldest git the host can use: the guard of the host git calls (`guardArgs` in ext-ui) passes the global `--attr-source`, new in 2.41. */
export const MIN_GIT_VERSION = [2, 41, 0] as const;

export type GitOperation = 'none' | 'merge' | 'rebase' | 'cherry-pick' | 'revert';
export type ConflictStyle = 'merge' | 'diff3' | 'zdiff3';
export type UnmergedCode = 'DD' | 'AU' | 'UD' | 'UA' | 'DU' | 'AA' | 'UU';
export type GitUnavailableReason = 'no-git' | 'git-too-old' | 'not-a-repo' | 'hooks-folder' | 'failed';

/** HEAD to index (`X` of a status record): what a commit would record for the path. */
export type StagedChange = 'added' | 'modified' | 'deleted';
/** Index to work tree (`Y`): `added` is an intent-to-add entry (`git add -N`). */
export type UnstagedChange = 'added' | 'modified' | 'deleted';
/** The regular file modes git records; links and gitlinks are not listed. */
export type FileMode = '100644' | '100755';

/**
 * A changed entry (M11): `head`/`index` are the blob ids in HEAD and in the index, each with its mode, present only
 * when the path is in that tree. `staged` compares HEAD with the index, `unstaged` the index with the work tree; at
 * least one is set.
 */
export type ChangedEntry = {
  kind: 'changed';
  path: string;
  head?: string;
  headMode?: FileMode;
  index?: string;
  indexMode?: FileMode;
  staged?: StagedChange;
  unstaged?: UnstagedChange;
};

export type GitEntry =
  | ChangedEntry
  | { kind: 'untracked'; path: string }
  | { kind: 'unmerged'; path: string; code: UnmergedCode; base?: string; ours?: string; theirs?: string };

export type GitStateArgs =
  | { seq: number; available: true; operation: GitOperation; conflictStyle: ConflictStyle; entries: GitEntry[]; truncated: boolean }
  | { seq: number; available: false; reason: GitUnavailableReason };

export const MAX_GIT_ENTRIES = 10_000;

/** `WS.gitSummary`: counts only. */
export interface GitSummary {
  seq: number;
  available: boolean;
  conflicts: number;
  changes: number;
  untracked: number;
  /** Rename pairs in the list (M10); each is also one of `changes`, or (M11) one of `staged`. */
  renamed: number;
  unreadable: number;
  quickDiffServed: number;
  /** Rename-pair notices shown this session (M10), at most one per reason: the e2e harness cannot see notifications. */
  pairNotices: number;
  /** Items in the staged group (M11). */
  staged: number;
}

export interface ReadObjectsArgs {
  ids: string[];
}
export const MAX_READ_OBJECTS = 8;
export const MAX_OBJECT_BYTES = 8 * 1024 * 1024;

export type ReadObjectsResult =
  | { ok: true; objects: Array<{ id: string; data: string } | { id: string; error: 'unknown' | 'too-large' | 'missing' }> }
  | { ok: false; reason: 'no-session' | 'bad-args' | 'failed' };

export interface MarkResolvedArgs {
  paths: string[];
}
export const MAX_MARK_RESOLVED = 100;

/** `still-running` here and in the M11 results: host git was not done within the host's limit and goes on; what it did is not known yet. */
export type MarkResolvedResult =
  | { ok: true; resolved: number; failed: number; refused: number }
  | { ok: false; reason: 'no-session' | 'bad-args' | 'busy' | 'still-running' | 'failed' };

/** M11 stage and unstage: groups of one path, or the two paths of a rename pair, staged or refused together. */
export interface PathGroupsArgs {
  groups: string[][];
}
/** All paths of one call, the list cap: "stage all" is one atomic `git add`. */
export const MAX_WRITE_PATHS = 10_000;

export type WriteRefusal = 'no-session' | 'bad-args' | 'busy' | 'operation' | 'still-running' | 'failed';
/** Counts are paths. */
export type StageResult = { ok: true; staged: number; failed: number; refused: number } | { ok: false; reason: WriteRefusal };
export type UnstageResult = { ok: true; unstaged: number; failed: number; refused: number } | { ok: false; reason: WriteRefusal };

/** M11 commit: the message goes to git on standard input only; `digest` is `stagedDigest` of the shown staged rows. */
export interface CommitArgs {
  message: string;
  digest: string;
}
/** In UTF-8 bytes. */
export const MAX_COMMIT_MESSAGE_BYTES = 65_536;

export type CommitRefusal =
  | 'no-session'
  | 'bad-args'
  | 'busy'
  | 'too-many'
  | 'operation'
  | 'conflicts'
  | 'hidden'
  | 'nothing-staged'
  | 'changed'
  | 'no-identity'
  | 'signing'
  | 'still-running'
  | 'failed';
export type CommitResult = { ok: true; commit: string; detached: boolean } | { ok: false; reason: CommitRefusal };

/** One staged change as both sides see it: the container from its shown state, the host from `git diff-index`. */
export interface StagedRow {
  path: string;
  staged: StagedChange;
  head?: string;
  headMode?: FileMode;
  index?: string;
  indexMode?: FileMode;
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_PATH_CHARS = 4096;
const CONTROL = /[\u0000-\u001f\u007f]/;
const DRIVE_PREFIX = /^[A-Za-z]:/;

/**
 * `.git` and what a host may read as it: the names of `DOT_GIT_ALIAS_CANDIDATES` in ext-ui (its case variants and the
 * 8.3 names `git~1` to `git~9` in every case), each also with the trailing dots and spaces that Windows drops.
 */
function isDotGitAlias(part: string): boolean {
  const name = part.replace(/[ .]+$/, '').toLowerCase();
  return name === '.git' || /^git~[1-9]$/.test(name);
}

export function isObjectId(value: unknown): value is string {
  return typeof value === 'string' && OBJECT_ID.test(value) && !/^0+$/.test(value);
}

export function isRepoPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_PATH_CHARS) return false;
  if (CONTROL.test(value) || value.includes('\\') || value.startsWith('/')) return false;
  const parts = value.split('/');
  if (DRIVE_PREFIX.test(parts[0])) return false;
  // A leading '-' is allowed on purpose: callers always pass '--' and --literal-pathspecs.
  return parts.every((part) => part !== '' && part !== '.' && part !== '..' && !isDotGitAlias(part));
}

/** Own data field only: inherited fields do not count. */
const field = (o: Record<string, unknown>, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);
const isRecord =(v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const oneOf = <T extends string>(set: readonly T[], v: unknown): v is T => typeof v === 'string' && (set as readonly string[]).includes(v);

const OPERATIONS = ['none', 'merge', 'rebase', 'cherry-pick', 'revert'] as const;
const STYLES = ['merge', 'diff3', 'zdiff3'] as const;
const REASONS = ['no-git', 'git-too-old', 'not-a-repo', 'hooks-folder', 'failed'] as const;
const SIDE_CHANGES = ['added', 'modified', 'deleted'] as const;
const FILE_MODES = ['100644', '100755'] as const;
const DIGEST = /^[0-9a-f]{64}$/;

type Stage = 'base' | 'ours' | 'theirs';
/** Which index stages exist for each unmerged code (measured; DD, AU and UA arise from rename conflicts). */
const STAGES: Record<UnmergedCode, readonly Stage[]> = {
  UU: ['base', 'ours', 'theirs'],
  AA: ['ours', 'theirs'],
  DU: ['base', 'theirs'],
  UD: ['base', 'ours'],
  DD: ['base'],
  AU: ['ours'],
  UA: ['theirs'],
};
const ALL_STAGES: readonly Stage[] = ['base', 'ours', 'theirs'];

function parseEntry(raw: unknown, ids: string[]): GitEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const path = field(raw, 'path');
  if (!isRepoPath(path)) return undefined;
  switch (field(raw, 'kind')) {
    case 'untracked':
      return { kind: 'untracked', path };
    case 'changed': {
      const head = field(raw, 'head');
      const entry: ChangedEntry = { kind: 'changed', path };
      if (head !== undefined) {
        if (!isObjectId(head)) return undefined;
        ids.push(head);
        entry.head = head;
      }
      return indexSide(raw, entry, ids) ? entry : undefined;
    }
    case 'unmerged': {
      const code = field(raw, 'code');
      if (typeof code !== 'string' || !Object.hasOwn(STAGES, code)) return undefined;
      const entry: GitEntry = { kind: 'unmerged', path, code: code as UnmergedCode };
      for (const stage of ALL_STAGES) {
        const value = field(raw, stage);
        if (STAGES[code as UnmergedCode].includes(stage)) {
          if (!isObjectId(value)) return undefined;
          ids.push(value);
          entry[stage] = value;
        } else if (value !== undefined) {
          return undefined;
        }
      }
      return entry;
    }
    default:
      return undefined;
  }
}

/**
 * The index side of a changed entry, checked against `entry.head`, copied into `entry` when valid. Design 5.2:
 * `staged` or `unstaged` is set; `staged: added` has an index and no head, `modified` both (and something differs),
 * `deleted` only the head; without `staged`, head and index are the same blob and mode, or both absent for an
 * intent-to-add entry. `unstaged: modified/deleted` needs the index.
 */
function indexSide(raw: Record<string, unknown>, entry: ChangedEntry, ids: string[]): boolean {
  const index = field(raw, 'index');
  const headMode = field(raw, 'headMode');
  const indexMode = field(raw, 'indexMode');
  const staged = field(raw, 'staged');
  const unstaged = field(raw, 'unstaged');
  if (index !== undefined && !isObjectId(index)) return false;
  if (staged !== undefined && !oneOf(SIDE_CHANGES, staged)) return false;
  if (unstaged !== undefined && !oneOf(SIDE_CHANGES, unstaged)) return false;
  if (staged === undefined && unstaged === undefined) return false;
  const head = entry.head;
  if ((head === undefined) !== (headMode === undefined) || (index === undefined) !== (indexMode === undefined)) return false;
  if (headMode !== undefined && !oneOf(FILE_MODES, headMode)) return false;
  if (indexMode !== undefined && !oneOf(FILE_MODES, indexMode)) return false;
  const inHead = head !== undefined;
  const inIndex = index !== undefined;
  const same = index === head && indexMode === headMode;
  switch (staged) {
    case 'added':
      if (inHead || !inIndex) return false;
      break;
    case 'modified':
      if (!inHead || !inIndex || same) return false;
      break;
    case 'deleted':
      if (!inHead || inIndex) return false;
      break;
    default:
      if (inHead !== inIndex || (inHead && !same)) return false;
  }
  if ((unstaged === 'modified' || unstaged === 'deleted') && !inIndex) return false;
  if (unstaged === 'added' && (inHead || inIndex || staged !== undefined)) return false;
  if (index !== undefined) {
    ids.push(index);
    entry.index = index;
  }
  if (headMode !== undefined) entry.headMode = headMode;
  if (indexMode !== undefined) entry.indexMode = indexMode;
  if (staged !== undefined) entry.staged = staged;
  if (unstaged !== undefined) entry.unstaged = unstaged;
  return true;
}

function parseState(raw: unknown): GitStateArgs | undefined {
  if (!isRecord(raw)) return undefined;
  const seq = field(raw, 'seq');
  if (!isSeq(seq)) return undefined;
  const available = field(raw, 'available');
  if (available === false) {
    const reason = field(raw, 'reason');
    if (!oneOf(REASONS, reason)) return undefined;
    return { seq, available: false, reason };
  }
  if (available !== true) return undefined;
  const operation = field(raw, 'operation');
  const conflictStyle = field(raw, 'conflictStyle');
  const truncated = field(raw, 'truncated');
  const list = field(raw, 'entries');
  if (!oneOf(OPERATIONS, operation) || !oneOf(STYLES, conflictStyle) || typeof truncated !== 'boolean') return undefined;
  if (!Array.isArray(list) || list.length > MAX_GIT_ENTRIES) return undefined;
  const ids: string[] = [];
  const seen = new Set<string>();
  const entries: GitEntry[] = [];
  for (const item of list) {
    const entry = parseEntry(item, ids);
    if (entry === undefined) return undefined;
    const key = `${entry.kind}\0${entry.path}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    entries.push(entry);
  }
  if (ids.some((id) => id.length !== ids[0].length)) return undefined;
  return { seq, available: true, operation, conflictStyle, entries, truncated };
}

/** Never throws: a hostile getter or proxy yields `undefined`. */
export function parseGitState(raw: unknown): GitStateArgs | undefined {
  try {
    return parseState(raw);
  } catch {
    return undefined;
  }
}

function parseList(raw: unknown, key: string, max: number, ok: (v: unknown) => v is string): string[] | undefined {
  try {
    if (!isRecord(raw)) return undefined;
    const list = field(raw, key);
    if (!Array.isArray(list) || list.length < 1 || list.length > max) return undefined;
    const out = new Set<string>();
    for (const item of list) {
      if (!ok(item)) return undefined;
      out.add(item);
    }
    return [...out];
  } catch {
    return undefined;
  }
}

export function parseReadObjectsArgs(raw: unknown): ReadObjectsArgs | undefined {
  const ids = parseList(raw, 'ids', MAX_READ_OBJECTS, isObjectId);
  return ids === undefined ? undefined : { ids };
}

/**
 * `paths` are the encrypted ones (`isEncryptedRepoPath`: the host passes them to git), each once. Any other string is
 * not passed on but counted in `refused`, so that one of them does not fail the call for the rest.
 */
export function parseMarkResolvedArgs(raw: unknown): (MarkResolvedArgs & { refused: number }) | undefined {
  const list = parseList(raw, 'paths', MAX_MARK_RESOLVED, (value): value is string => typeof value === 'string');
  if (list === undefined) return undefined;
  const paths = list.filter(isEncryptedRepoPath);
  return { paths, refused: list.length - paths.length };
}

/** The staged rows of a state's entries: changed entries with a staged side, in list order. */
export function stagedRowsOf(entries: readonly GitEntry[]): StagedRow[] {
  const rows: StagedRow[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'changed' || entry.staged === undefined) continue;
    const row: StagedRow = { path: entry.path, staged: entry.staged };
    if (entry.head !== undefined) row.head = entry.head;
    if (entry.headMode !== undefined) row.headMode = entry.headMode;
    if (entry.index !== undefined) row.index = entry.index;
    if (entry.indexMode !== undefined) row.indexMode = entry.indexMode;
    rows.push(row);
  }
  return rows;
}

const utf8Order = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

/**
 * SHA-256 hex of the staged rows (design 5.4): per row the six fields path, staged, head, headMode, index and
 * indexMode, each followed by NUL (an absent one is empty), rows in UTF-8 byte order of the path. Both extensions
 * call this one function, so the container's shown state and the host's index reading agree exactly when they
 * describe the same commit. No plaintext goes in: encrypted paths, object ids and modes only.
 */
export function stagedDigest(rows: readonly StagedRow[]): string {
  const hash = createHash('sha256');
  for (const row of [...rows].sort((a, b) => utf8Order(a.path, b.path))) {
    for (const cell of [row.path, row.staged, row.head ?? '', row.headMode ?? '', row.index ?? '', row.indexMode ?? '']) {
      hash.update(cell, 'utf8');
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

/** Never throws. Every path encrypted, used once in the call; groups of one or two; at most `MAX_WRITE_PATHS` paths. */
export function parsePathGroupsArgs(raw: unknown): PathGroupsArgs | undefined {
  try {
    if (!isRecord(raw)) return undefined;
    const list = field(raw, 'groups');
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_WRITE_PATHS) return undefined;
    const seen = new Set<string>();
    const groups: string[][] = [];
    for (const item of list) {
      if (!Array.isArray(item) || item.length < 1 || item.length > 2) return undefined;
      const group: string[] = [];
      for (const path of item) {
        if (!isEncryptedRepoPath(path) || seen.has(path)) return undefined;
        seen.add(path);
        group.push(path);
      }
      if (seen.size > MAX_WRITE_PATHS) return undefined;
      groups.push(group);
    }
    return { groups };
  } catch {
    return undefined;
  }
}

/** Never throws. The message: a string without NUL, at most `MAX_COMMIT_MESSAGE_BYTES` in UTF-8; the digest: 64 lowercase hex. */
export function parseCommitArgs(raw: unknown): CommitArgs | undefined {
  try {
    if (!isRecord(raw)) return undefined;
    const message = field(raw, 'message');
    const digest = field(raw, 'digest');
    if (typeof message !== 'string' || typeof digest !== 'string' || !DIGEST.test(digest)) return undefined;
    if (message.length > MAX_COMMIT_MESSAGE_BYTES || message.includes('\0')) return undefined;
    if (Buffer.byteLength(message, 'utf8') > MAX_COMMIT_MESSAGE_BYTES) return undefined;
    return { message, digest };
  } catch {
    return undefined;
  }
}
