/*
 * Pure helpers for the host git (M4): `git status --porcelain=v2 -z` parsing, the git version floor, the clone path
 * comparison and the in-progress operation. No `vscode`, no processes. Paths here are the encrypted repository
 * paths git reports; they are never logged.
 */
import { posix, win32 } from 'node:path';
import {
  type ChangedEntry,
  type ConflictStyle,
  type FileMode,
  type GitEntry,
  type GitOperation,
  MAX_GIT_ENTRIES,
  MIN_GIT_VERSION,
  type StagedChange,
  type UnmergedCode,
  type UnstagedChange,
  isRepoPath,
  parseGitState,
} from '@sbuild/ext-protocol';

export interface ParsedStatus {
  entries: GitEntry[];
  /** Records left out: submodules, symlinks, engine temp files, malformed records. */
  skipped: number;
  /** More valid entries than the limit; conflicts were kept first. */
  truncated: boolean;
}

const HEX_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_ID = /^0+$/;
const MODE = /^[0-7]{6}$/;
const SUBMODULE_FIELD = /^(?:N\.\.\.|S[C.][M.][U.])$/;
const CHANGE_XY = /^[.MTADRC]{2}$/;
const RENAME_SCORE = /^[RC]\d{1,3}$/;
/** Gitlinks and symlinks: the engine syncs neither, so the container has nothing to compare them with. */
const SPECIAL_MODES = new Set(['160000', '120000']);
/** The engine's atomic-write temp names (`.sbtmp-…`), the same rule as `clone-check.ts`. */
const TEMP_PREFIX = '.sbtmp-';
const FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);

/** `X` of a record (HEAD to index); `undefined` for a letter an ordinary record does not carry. */
function stagedOf(x: string): StagedChange | 'none' | undefined {
  if (x === '.') return 'none';
  if (x === 'A') return 'added';
  if (x === 'M' || x === 'T') return 'modified';
  if (x === 'D') return 'deleted';
  return undefined;
}

/** `Y` of a record (index to work tree); `A` is an intent-to-add entry. */
function unstagedOf(y: string): UnstagedChange | 'none' | undefined {
  if (y === '.') return 'none';
  if (y === 'A') return 'added';
  if (y === 'M' || y === 'T') return 'modified';
  if (y === 'D') return 'deleted';
  return undefined;
}

/** One side of an entry: the id and its mode when the path is in that tree, `null` for a mode git does not record for a regular file. */
function side(id: string, mode: string): { id: string; mode: FileMode } | undefined | null {
  if (ZERO_ID.test(id)) return undefined;
  return FILE_MODES.has(mode) ? { id, mode: mode as FileMode } : null;
}

/** A changed entry from its HEAD and index sides and its X/Y letters; `undefined` when the letters are not ones it can carry. */
function changedEntry(
  path: string,
  change: ChangedEntry['change'],
  head: { id: string; mode: FileMode } | undefined,
  index: { id: string; mode: FileMode } | undefined,
  staged: StagedChange | 'none' | undefined,
  unstaged: UnstagedChange | 'none' | undefined,
): ChangedEntry | undefined {
  if (staged === undefined || unstaged === undefined) return undefined;
  const entry: ChangedEntry = { kind: 'changed', path, change };
  if (head !== undefined) {
    entry.head = head.id;
    entry.headMode = head.mode;
  }
  if (index !== undefined) {
    entry.index = index.id;
    entry.indexMode = index.mode;
  }
  if (staged !== 'none') entry.staged = staged;
  if (unstaged !== 'none') entry.unstaged = unstaged;
  return entry;
}

/** The container's own check for one entry: a record it would refuse is left out here, not sent to fail the whole state. */
function acceptedByContainer(entry: GitEntry): boolean {
  const state = { seq: 0, available: true, operation: 'none', conflictStyle: 'merge', truncated: false, entries: [entry] };
  return parseGitState(state) !== undefined;
}

/** Stages (base, ours, theirs) that exist for each code; git derives the code from exactly this mask. */
const STAGE_MASK: Record<UnmergedCode, readonly [boolean, boolean, boolean]> = {
  UU: [true, true, true],
  AA: [false, true, true],
  DU: [true, false, true],
  UD: [true, true, false],
  DD: [true, false, false],
  AU: [false, true, false],
  UA: [false, false, true],
};

const utf8 = new TextDecoder('utf-8', { fatal: true });

function decode(bytes: Buffer): string | undefined {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

/** `n` space-separated fields, then the rest of the record (a path may contain spaces). */
function fields(text: string, n: number): { parts: string[]; rest: string } | undefined {
  const parts: string[] = [];
  let pos = 0;
  for (let k = 0; k < n; k++) {
    const space = text.indexOf(' ', pos);
    if (space < 0) return undefined;
    parts.push(text.slice(pos, space));
    pos = space + 1;
  }
  return { parts, rest: text.slice(pos) };
}

/** NUL-terminated records. An unterminated last record is returned as `undefined` (malformed). */
function records(out: Buffer): Array<Buffer | undefined> {
  const list: Array<Buffer | undefined> = [];
  let start = 0;
  for (;;) {
    const end = out.indexOf(0, start);
    if (end < 0) break;
    list.push(out.subarray(start, end));
    start = end + 1;
  }
  if (start < out.length) list.push(undefined);
  return list;
}

const isTempName = (path: string) => path.slice(path.lastIndexOf('/') + 1).startsWith(TEMP_PREFIX);

type Candidate = { entry: GitEntry } | 'skip' | 'malformed';

export function parsePorcelainV2(out: Buffer, maxEntries = MAX_GIT_ENTRIES): ParsedStatus {
  const conflicts: GitEntry[] = [];
  const others: GitEntry[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let idLength: number | undefined;

  /** All ids of one record: valid hex, one length, and the same length as the rest of the status. */
  const idsOk = (ids: string[]): boolean => {
    if (!ids.every((id) => HEX_ID.test(id))) return false;
    const length = ids[0].length;
    if (ids.some((id) => id.length !== length)) return false;
    if (idLength !== undefined && idLength !== length) return false;
    return true;
  };
  const accept = (ids: string[]) => {
    idLength ??= ids[0].length;
  };

  const add = (entry: GitEntry) => {
    if (isTempName(entry.path)) {
      skipped++;
      return;
    }
    if (!isRepoPath(entry.path)) {
      skipped++;
      return;
    }
    const key = `${entry.kind}\0${entry.path}`;
    if (seen.has(key)) {
      skipped++;
      return;
    }
    seen.add(key);
    (entry.kind === 'unmerged' ? conflicts : others).push(entry);
  };

  const list = records(out);
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    if (raw === undefined || raw.length === 0) {
      skipped++;
      continue;
    }
    const type = String.fromCharCode(raw[0]);
    if (type === '#') continue;
    // A rename or copy record carries its old path in the next NUL-terminated field.
    let origRaw: Buffer | undefined;
    if (type === '2') {
      origRaw = list[++i];
      if (origRaw === undefined) {
        skipped++;
        continue;
      }
    }
    const text = decode(raw);
    const orig = origRaw === undefined ? undefined : decode(origRaw);
    if (text === undefined || (type === '2' && orig === undefined)) {
      skipped++;
      continue;
    }

    let result: Candidate | Array<{ entry: GitEntry }>;
    switch (type) {
      case '1':
      case '2': {
        const f = fields(text, type === '1' ? 8 : 9);
        if (f === undefined) {
          result = 'malformed';
          break;
        }
        const [, xy, sub, mH, mI, mW, hH, hI, score] = f.parts;
        const modes = [mH, mI, mW];
        if (!CHANGE_XY.test(xy) || xy === '..' || !SUBMODULE_FIELD.test(sub) || !modes.every((m) => MODE.test(m)) || !idsOk([hH, hI])) {
          result = 'malformed';
          break;
        }
        if (type === '2' && !RENAME_SCORE.test(score)) {
          result = 'malformed';
          break;
        }
        accept([hH, hI]);
        if (sub !== 'N...' || modes.some((m) => SPECIAL_MODES.has(m))) {
          result = 'skip';
          break;
        }
        const path = f.rest;
        const head = side(hH, mH);
        const index = side(hI, mI);
        if (head === null || index === null) {
          result = 'malformed';
          break;
        }
        const unstaged = unstagedOf(xy[1]);
        const built: Array<ChangedEntry | undefined> = [];
        if (type === '2') {
          // Old path deleted (unless only copied), new path added: the same view as `--no-renames`. `Y` belongs to
          // the new path; the old path's mode is `mH`, the new path's `mI` (design 5.2).
          if (score.startsWith('R') && head !== undefined) built.push(changedEntry(orig!, 'deleted', head, undefined, 'deleted', 'none'));
          built.push(changedEntry(path, 'added', undefined, index, index === undefined ? undefined : 'added', unstaged));
        } else {
          // `change` compares HEAD with the work tree: not in HEAD is added whatever the work tree did since
          // (`AM`, `AD`), a `D` on either side is deleted, anything else modified.
          const change = head === undefined ? 'added' : xy.includes('D') ? 'deleted' : 'modified';
          built.push(changedEntry(path, change, head, index, stagedOf(xy[0]), unstaged));
        }
        if (built.some((entry) => entry === undefined || !acceptedByContainer(entry))) {
          result = 'malformed';
          break;
        }
        result = built.map((entry) => ({ entry: entry! }));
        break;
      }
      case 'u': {
        const f = fields(text, 10);
        if (f === undefined) {
          result = 'malformed';
          break;
        }
        const [, xy, sub, m1, m2, m3, mW, h1, h2, h3] = f.parts;
        const modes = [m1, m2, m3, mW];
        const ids = [h1, h2, h3];
        if (!Object.hasOwn(STAGE_MASK, xy) || !SUBMODULE_FIELD.test(sub) || !modes.every((m) => MODE.test(m)) || !idsOk(ids)) {
          result = 'malformed';
          break;
        }
        const code = xy as UnmergedCode;
        const present = ids.map((id) => !ZERO_ID.test(id));
        if (present.some((p, k) => p !== STAGE_MASK[code][k])) {
          result = 'malformed';
          break;
        }
        accept(ids);
        if (sub !== 'N...' || modes.some((m) => SPECIAL_MODES.has(m))) {
          result = 'skip';
          break;
        }
        const entry: GitEntry = { kind: 'unmerged', path: f.rest, code };
        if (present[0]) entry.base = h1;
        if (present[1]) entry.ours = h2;
        if (present[2]) entry.theirs = h3;
        result = { entry };
        break;
      }
      case '?': {
        result = text.startsWith('? ') ? { entry: { kind: 'untracked', path: text.slice(2) } } : 'malformed';
        break;
      }
      case '!':
        // Ignored files are not asked for (`--ignored` is not passed).
        result = 'skip';
        break;
      default:
        result = 'malformed';
    }

    if (result === 'skip' || result === 'malformed') {
      skipped++;
    } else if (Array.isArray(result)) {
      for (const r of result) add(r.entry);
    } else {
      add(result.entry);
    }
  }

  const total = conflicts.length + others.length;
  const entries = [...conflicts.slice(0, maxEntries), ...others.slice(0, Math.max(0, maxEntries - conflicts.length))];
  return { entries, skipped, truncated: total > maxEntries };
}

/** Major, minor and patch from `git --version` output (a missing patch is 0); `undefined` when it does not parse. */
export function gitVersion(versionOutput: string): readonly [number, number, number] | undefined {
  const match = /^git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(versionOutput.trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

/** `git --version` output against `MIN_GIT_VERSION` (global `--attr-source` needs 2.41). */
export function gitSupport(versionOutput: string): 'ok' | 'too-old' | 'unknown' {
  const version = gitVersion(versionOutput);
  if (version === undefined) return 'unknown';
  for (let k = 0; k < MIN_GIT_VERSION.length; k++) {
    if (version[k] !== MIN_GIT_VERSION[k]) return version[k] > MIN_GIT_VERSION[k] ? 'ok' : 'too-old';
  }
  return 'ok';
}

/**
 * Whether two absolute folder paths name the same folder after normalizing their form (separators, `..`, a trailing
 * separator). Case is ignored only on Windows. Links are not resolved.
 */
export function sameFolder(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();
  return posix.resolve(a) === posix.resolve(b);
}

/** The in-progress operation from the names in the git directory; the first matching row wins. */
export function operationFrom(names: ReadonlySet<string>): GitOperation {
  if (names.has('REBASE_HEAD') || names.has('rebase-merge') || names.has('rebase-apply')) return 'rebase';
  if (names.has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (names.has('REVERT_HEAD')) return 'revert';
  if (names.has('MERGE_HEAD')) return 'merge';
  return 'none';
}

/** `merge.conflictStyle` as git reads it (case-insensitive); anything unknown is the two-section `merge` style. */
export function conflictStyleFrom(value: string | undefined): ConflictStyle {
  const style = value?.trim().toLowerCase();
  if (style === 'diff3' || style === 'zdiff3') return style;
  return 'merge';
}
