/*
 * Line comparison and the blame walk (M9 design 5.6). Pure: no I/O, no keys. The workspace extension reads the
 * versions, decrypts them and calls `step` once per version, yielding between versions; one comparison runs
 * synchronously and is bounded by the merge caps (`MAX_MERGE_BYTES`, `MAX_MERGE_LINES`) and in time
 * (`LINE_DIFF_MAX_MS`; the editor's buffer, `BUFFER_DIFF_MAX_MS`).
 *
 * Versions compare as bytes, line end included: an added or removed final newline changes that line, and `\r` is part
 * of the line (as git does). Only `mapBuffer` leaves the line ends and a leading BOM out, since the editor changes
 * both on its own. The line diff is node-diff3's (`line-diff.ts`); where a change can be split more than one way it may
 * choose other lines than git's xdiff (design L12). Tests pin the properties instead (design 5.6 "맞음의 기준").
 */
import { BUFFER_DIFF_MAX_MS, type Clock, lineDiffLimit, matchLines } from './line-diff.js';
import { MAX_MERGE_BYTES, MAX_MERGE_LINES, isMergeableText, splitLines } from './merge3.js';

/** Why the walk stopped before a line's commit was proven. The same members as ext-protocol's `HISTORY_BOUNDARY_REASONS`. */
export type BlameBoundaryReason =
  | 'destroyed'
  | 'no-key'
  | 'missing'
  | 'not-text'
  | 'too-large'
  | 'path-or-damaged'
  | 'walk-limit'
  | 'shallow'
  | 'not-regular'
  | 'gap'
  | 'failed';

export type BlameOwner = { kind: 'commit'; commit: string } | { kind: 'boundary'; reason: BlameBoundaryReason } | { kind: 'pending' };

/**
 * The lines of a version, each with its own line end (the last may have none). `not-text` when it is not UTF-8 or
 * has a NUL in its first 8000 bytes (`isMergeableText`), `too-large` past `MAX_MERGE_BYTES` or `MAX_MERGE_LINES`.
 */
export function blameLines(plaintext: Buffer): string[] | 'not-text' | 'too-large' {
  if (plaintext.length > MAX_MERGE_BYTES) return 'too-large';
  if (!isMergeableText(plaintext)) return 'not-text';
  const lines = splitLines(plaintext.toString('utf8'));
  return lines.length > MAX_MERGE_LINES ? 'too-large' : lines;
}

/**
 * For each line of `newLines`, the index of the same line in `oldLines`, or -1 for a line the change added or rewrote.
 * Undefined when the comparison did not end within `LINE_DIFF_MAX_MS`.
 */
export function unchangedMap(oldLines: readonly string[], newLines: readonly string[], now?: Clock): Int32Array | undefined {
  return matchLines(oldLines, newLines, lineDiffLimit(now));
}

const PENDING: BlameOwner = { kind: 'pending' };

/**
 * One blame walk down a file's first-parent history, newest version first. Each target line keeps its owner, or
 * while pending, its line number in the version the walk has reached.
 */
export class BlameWalk {
  private readonly found: BlameOwner[];
  /** Per target line: its index in `current` while pending, -1 once owned. */
  private readonly at: Int32Array;
  private current: readonly string[];
  private left: number;
  private finished = false;

  constructor(
    target: readonly string[],
    private readonly now?: Clock,
  ) {
    this.found = target.map(() => PENDING);
    this.at = Int32Array.from(target.keys());
    this.current = target;
    this.left = target.length;
  }

  /** Lines whose commit is not known yet; 0 once the walk is finished. */
  get pending(): number {
    return this.finished ? 0 : this.left;
  }

  /**
   * `commit` made the version the walk has reached from `parent` (its first parent's version of the file). Lines
   * the change added or rewrote are `commit`'s; the rest move to `parent`. Equal versions (a re-encryption commit) and
   * a parent with only more lines (a delete-only commit) give `commit` no line. `parent` undefined: `commit` created
   * the file (or recreated it, or made it a regular file); every pending line is `commit`'s and the walk is finished.
   * No-op once finished. False when the comparison ran out of time: the walk is where it was, and the caller stops it.
   */
  step(commit: string, parent: readonly string[] | undefined): boolean {
    if (this.finished) return true;
    const owner: BlameOwner = { kind: 'commit', commit };
    if (parent === undefined) {
      this.settle(owner);
      return true;
    }
    const map = unchangedMap(parent, this.current, this.now);
    if (map === undefined) return false;
    for (let line = 0; line < this.at.length; line++) {
      const pos = this.at[line];
      if (pos < 0) continue;
      const from = map[pos];
      if (from >= 0) {
        this.at[line] = from;
      } else {
        this.found[line] = owner;
        this.at[line] = -1;
        this.left--;
      }
    }
    this.current = parent;
    if (this.left === 0) this.finished = true;
    return true;
  }

  /** Final: every pending line becomes a boundary with `reason`, never the last commit read. No-op once finished. */
  stop(reason: BlameBoundaryReason): void {
    if (this.finished) return;
    this.settle({ kind: 'boundary', reason });
  }

  /** Owners per target line. Pending lines read as a `pendingAs` boundary when given; the walk itself can go on. */
  owners(pendingAs?: BlameBoundaryReason): BlameOwner[] {
    const shown: BlameOwner = pendingAs === undefined ? PENDING : { kind: 'boundary', reason: pendingAs };
    return this.found.map((owner, line) => (this.at[line] >= 0 ? shown : owner));
  }

  private settle(owner: BlameOwner): void {
    for (let line = 0; line < this.at.length; line++) {
      if (this.at[line] < 0) continue;
      this.found[line] = owner;
      this.at[line] = -1;
    }
    this.left = 0;
    this.finished = true;
  }
}

/** Lines without their line ends and without a leading BOM: what of a file the editor shows as text. */
function shownLines(lines: readonly string[]): string[] {
  return lines.map((line, k) => (k === 0 && line.startsWith('\ufeff') ? line.slice(1) : line).replace(/\r?\n$/, ''));
}

/**
 * The owners of an editor buffer from the owners of its HEAD version: a line the buffer keeps unchanged keeps its
 * owner (so lines below an inserted one keep theirs), a line it added or changed is `uncommitted`. The editor gives
 * the whole buffer one line end and leaves a BOM out, so neither makes a line a changed one, nor does an added or
 * removed final newline. `too-large`: the buffer is past the merge caps. `too-slow`: the comparison did not end within
 * `BUFFER_DIFF_MAX_MS`, and would not for this text later either.
 */
export function mapBuffer(
  headLines: readonly string[],
  headOwners: readonly BlameOwner[],
  bufferLines: readonly string[],
  now?: Clock,
): Array<BlameOwner | { kind: 'uncommitted' }> | 'too-large' | 'too-slow' {
  if (bufferLines.length > MAX_MERGE_LINES) return 'too-large';
  const shown = shownLines(bufferLines);
  let bytes = 0;
  for (const line of shown) bytes += Buffer.byteLength(line, 'utf8');
  if (bytes > MAX_MERGE_BYTES) return 'too-large';
  const map = matchLines(shownLines(headLines), shown, lineDiffLimit(now, BUFFER_DIFF_MAX_MS));
  if (map === undefined) return 'too-slow';
  return Array.from(map, (from) => (from >= 0 ? headOwners[from] : { kind: 'uncommitted' as const }));
}
