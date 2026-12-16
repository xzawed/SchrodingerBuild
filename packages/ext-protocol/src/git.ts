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
 */

/** Commands the UI extension (host) exposes to the workspace extension (container); both carry encrypted paths and object ids only. */
export const UI_GIT = {
  readObjects: 'sbuild.ui.git.readObjects', // (ReadObjectsArgs) => ReadObjectsResult
  markResolved: 'sbuild.ui.git.markResolved', // (MarkResolvedArgs) => MarkResolvedResult
} as const;

/** Oldest git the host can use: `merge-file --diff3`/`zdiff3` and `status --porcelain=v2` behavior measured against it. */
export const MIN_GIT_VERSION = [2, 41, 0] as const;

export type GitOperation = 'none' | 'merge' | 'rebase' | 'cherry-pick' | 'revert';
export type ConflictStyle = 'merge' | 'diff3' | 'zdiff3';
export type UnmergedCode = 'DD' | 'AU' | 'UD' | 'UA' | 'DU' | 'AA' | 'UU';
export type GitUnavailableReason = 'no-git' | 'git-too-old' | 'not-a-repo' | 'hooks-folder' | 'failed';

export type GitEntry =
  | { kind: 'changed'; path: string; change: 'modified' | 'added' | 'deleted'; head?: string }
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
  /** Rename pairs in the list (M10); each is also one of `changes`. */
  renamed: number;
  unreadable: number;
  quickDiffServed: number;
  /** Rename-pair notices shown this session (M10), at most one per reason: the e2e harness cannot see notifications. */
  pairNotices: number;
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

export type MarkResolvedResult =
  | { ok: true; resolved: number; failed: number; refused: number }
  | { ok: false; reason: 'no-session' | 'bad-args' | 'busy' | 'failed' };

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_PATH_CHARS = 4096;
const CONTROL = /[\u0000-\u001f\u007f]/;
const DRIVE_PREFIX = /^[A-Za-z]:/;

/** `.git` and its case-insensitive host aliases (`.GIT`, `.git.`, `.git `, 8.3 `GIT~1`); the set `dotGitAliases` in ext-ui covers. */
function isDotGitAlias(part: string): boolean {
  const name = part.replace(/[ .]+$/, '').toLowerCase();
  return name === '.git' || name === 'git~1';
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
const CHANGES = ['modified', 'added', 'deleted'] as const;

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
      const change = field(raw, 'change');
      const head = field(raw, 'head');
      if (!oneOf(CHANGES, change)) return undefined;
      if (change === 'added') {
        if (head !== undefined) return undefined;
        return { kind: 'changed', path, change: 'added' };
      }
      if (!isObjectId(head)) return undefined;
      ids.push(head);
      return { kind: 'changed', path, change, head };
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

export function parseMarkResolvedArgs(raw: unknown): MarkResolvedArgs | undefined {
  const paths = parseList(raw, 'paths', MAX_MARK_RESOLVED, isRepoPath);
  return paths === undefined ? undefined : { paths };
}
