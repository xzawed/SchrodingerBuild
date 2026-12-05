/*
 * Git comparison and merge command formats. Validators never throw: they return `undefined` for anything
 * that is not exactly the documented shape, copy what they accept and drop unknown fields. Paths here are
 * repo-relative plaintext paths and object ids are git object ids; neither is a secret, but plaintext paths
 * only travel from the container to the UI extension inside `GitStateArgs` for the Source Control view.
 */

/** Commands the UI extension (host) exposes to the workspace extension (container). */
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
  unreadable: number;
  quickDiffServed: number;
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

export function isObjectId(value: unknown): value is string {
  return typeof value === 'string' && OBJECT_ID.test(value) && !/^0+$/.test(value);
}

export function isRepoPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_PATH_CHARS) return false;
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/')) return false;
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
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
  if (!isRecord(raw) || !isRepoPath(raw.path)) return undefined;
  const path = raw.path;
  switch (raw.kind) {
    case 'untracked':
      return { kind: 'untracked', path };
    case 'changed': {
      if (!oneOf(CHANGES, raw.change)) return undefined;
      if (raw.change === 'added') {
        if (raw.head !== undefined) return undefined;
        return { kind: 'changed', path, change: 'added' };
      }
      if (!isObjectId(raw.head)) return undefined;
      ids.push(raw.head);
      return { kind: 'changed', path, change: raw.change, head: raw.head };
    }
    case 'unmerged': {
      if (typeof raw.code !== 'string' || !Object.hasOwn(STAGES, raw.code)) return undefined;
      const code = raw.code as UnmergedCode;
      const entry: GitEntry = { kind: 'unmerged', path, code };
      for (const stage of ALL_STAGES) {
        const value = raw[stage];
        if (STAGES[code].includes(stage)) {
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

export function parseGitState(raw: unknown): GitStateArgs | undefined {
  if (!isRecord(raw) || !isSeq(raw.seq)) return undefined;
  if (raw.available === false) {
    if (!oneOf(REASONS, raw.reason)) return undefined;
    return { seq: raw.seq, available: false, reason: raw.reason };
  }
  if (raw.available !== true) return undefined;
  if (!oneOf(OPERATIONS, raw.operation) || !oneOf(STYLES, raw.conflictStyle) || typeof raw.truncated !== 'boolean') return undefined;
  if (!Array.isArray(raw.entries) || raw.entries.length > MAX_GIT_ENTRIES) return undefined;
  const ids: string[] = [];
  const seen = new Set<string>();
  const entries: GitEntry[] = [];
  for (const item of raw.entries) {
    const entry = parseEntry(item, ids);
    if (entry === undefined) return undefined;
    const key = `${entry.kind}\0${entry.path}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    entries.push(entry);
  }
  if (ids.some((id) => id.length !== ids[0].length)) return undefined;
  return {
    seq: raw.seq,
    available: true,
    operation: raw.operation,
    conflictStyle: raw.conflictStyle,
    entries,
    truncated: raw.truncated,
  };
}

function parseList(raw: unknown, key: string, max: number, ok: (v: unknown) => v is string): string[] | undefined {
  if (!isRecord(raw)) return undefined;
  const list = raw[key];
  if (!Array.isArray(list) || list.length < 1 || list.length > max) return undefined;
  const out = new Set<string>();
  for (const item of list) {
    if (!ok(item)) return undefined;
    out.add(item);
  }
  return [...out];
}

export function parseReadObjectsArgs(raw: unknown): ReadObjectsArgs | undefined {
  const ids = parseList(raw, 'ids', MAX_READ_OBJECTS, isObjectId);
  return ids === undefined ? undefined : { ids };
}

export function parseMarkResolvedArgs(raw: unknown): MarkResolvedArgs | undefined {
  const paths = parseList(raw, 'paths', MAX_MARK_RESOLVED, isRepoPath);
  return paths === undefined ? undefined : { paths };
}
