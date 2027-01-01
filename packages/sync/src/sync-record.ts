import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * What the engine last synced, kept for the next engine of the same container: after a window reload or a reattach it
 * tells the files nobody edited from those somebody did.
 *
 * Where: a folder in the container's memory that the caller chose, never the workspace and never a folder of the host
 * or a volume. It holds encrypted paths, plaintext hashes and nonces; no plaintext name, no content and no key. At a
 * real end of the session the container is removed and the record goes with it.
 *
 * Form: a log. The first line says what it belongs to and how many lines were written with it in one atomic replace;
 * every line after those was appended. The last line about a path counts. Writing 20,000 files whole takes about 85 ms,
 * the lines of one file 0.05 ms, so a save appends what changed; the whole is written at the start and once the log is
 * long.
 *
 * It may lag behind, but it never says "in sync" about a path that no longer is: before the engine changes a path on
 * either side, and as soon as it learns of a new state, the old line is withdrawn (`changing`, `set`, `forget`), at
 * once and not at the next save. A path without a line is judged by its content, as in an engine without a record. The
 * calls are synchronous for that: nothing may run between the withdrawal and the change.
 *
 * What is written to or deleted in the workspace for the user (a merge result, a deletion that settles a path, a
 * draft, an import) keeps the line on purpose: it is the user's edit, and with the line the next engine sends it as one.
 */
export class SyncRecord {
  private readonly dir: string;
  private readonly projectId: string;
  private readonly workspaceRoot: string;
  /** Unset until `begin`, and again after a failed write: from then on nothing is kept. */
  private path: string | undefined;
  /** The number of the file `read` found. */
  private found = 0;
  /** What the engine knows, by encrypted path. */
  private readonly files = new Map<string, SyncedFile>();
  private readonly moved: MovedCopy[] = [];
  /** What the file on disk says of a path. */
  private readonly written = new Map<string, SyncedFile>();
  private movedWritten = 0;
  /** Paths whose state is not on disk yet. */
  private readonly dirty = new Set<string>();
  /** Paths with a change under way, or whose result the engine has not seen: not written until `agreed`. */
  private readonly unsure = new Set<string>();
  private lines = 0;

  constructor(opts: { dir: string; projectId: string; workspaceRoot: string }) {
    this.dir = opts.dir;
    this.projectId = opts.projectId;
    this.workspaceRoot = opts.workspaceRoot;
  }

  /**
   * What the last engine left, or undefined: nothing there, damaged, cut short, of another version or project, or of
   * another workspace folder (a new container has a new one). Nothing is taken from a record that is not whole.
   */
  read(): RecordContent | undefined {
    try {
      if (!lstatSync(this.dir).isDirectory()) return undefined;
      // The newest: an engine that still runs keeps writing to its own, older file.
      this.found = Math.max(0, ...readdirSync(this.dir).map((name) => Number(RECORD_NAME.exec(name)?.[1] ?? 0)));
      if (this.found === 0) return undefined;
      return parseRecord(readFileSync(join(this.dir, recordName(this.found)), 'utf8'), this.projectId, this.root());
    } catch {
      return undefined;
    }
  }

  /** After `read`: writes a record of its own with what is known by now, and removes the ones before it. */
  begin(): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(this.dir).isDirectory()) return;
    } catch {
      return;
    }
    const path = join(this.dir, recordName(this.found + 1));
    this.path = path;
    this.writeWhole();
    // Also when that failed: an old record would tell the next engine of a state that has passed.
    try {
      for (const name of readdirSync(this.dir)) if (name !== basename(path)) rmSync(join(this.dir, name), { force: true });
    } catch {
      // The newest file counts.
    }
  }

  /** Both sides had this state when the engine last looked. Written at the next save. */
  set(file: SyncedFile): void {
    this.files.set(file.repoRel, file);
    const on = this.written.get(file.repoRel);
    if (on !== undefined && on.plainHash === file.plainHash && on.cipherNonce === file.cipherNonce) return;
    this.dirty.add(file.repoRel);
    this.withdraw([file.repoRel]);
  }

  /** The engine no longer tracks the path. */
  forget(repoRel: string): void {
    this.files.delete(repoRel);
    this.dirty.delete(repoRel);
    this.withdraw([repoRel]);
  }

  /** Right before the engine changes these paths, in the repo or in the workspace. */
  changing(repoRels: readonly string[]): void {
    for (const repoRel of repoRels) this.unsure.add(repoRel);
    this.withdraw(repoRels);
  }

  /** The change is known to be done, or the engine has read the path again: what `set` last said may be written. */
  agreed(repoRel: string): void {
    this.unsure.delete(repoRel);
  }

  /** A conflict copy of this session, which is synced whatever the ignore rules say. */
  move(moved: MovedCopy): void {
    this.moved.push(moved);
  }

  /** Whether a save would write something. */
  pending(): boolean {
    if (this.path === undefined) return false;
    if (this.movedWritten < this.moved.length) return true;
    for (const repoRel of this.dirty) if (!this.unsure.has(repoRel)) return true;
    return false;
  }

  save(): void {
    if (!this.pending()) return;
    const lines = this.moved.slice(this.movedWritten).map((moved) => JSON.stringify(moved));
    const files: SyncedFile[] = [];
    for (const repoRel of this.dirty) {
      const file = this.files.get(repoRel);
      if (file !== undefined && !this.unsure.has(repoRel)) files.push(file);
    }
    for (const file of files) lines.push(fileLine(file));
    if (this.lines + lines.length > 2 * this.files.size + LOG_SLACK) {
      this.writeWhole();
    } else if (this.append(lines)) {
      this.movedWritten = this.moved.length;
      this.markWritten(files);
    }
  }

  private withdraw(repoRels: readonly string[]): void {
    const lines: string[] = [];
    for (const repoRel of repoRels) {
      if (!this.written.delete(repoRel)) continue;
      if (this.files.has(repoRel)) this.dirty.add(repoRel);
      lines.push(JSON.stringify([repoRel]));
    }
    if (lines.length > 0) this.append(lines);
  }

  private markWritten(files: Iterable<SyncedFile>): void {
    for (const file of files) {
      this.written.set(file.repoRel, file);
      this.dirty.delete(file.repoRel);
    }
  }

  private append(lines: readonly string[]): boolean {
    if (this.path === undefined) return false;
    try {
      appendFileSync(this.path, `${lines.join('\n')}\n`, { mode: 0o600 });
      this.lines += lines.length;
      return true;
    } catch {
      this.giveUp();
      return false;
    }
  }

  private writeWhole(): void {
    if (this.path === undefined) return;
    const files = [...this.files.values()].filter((file) => !this.unsure.has(file.repoRel));
    const lines = [...this.moved.map((moved) => JSON.stringify(moved)), ...files.map(fileLine)];
    try {
      const head = JSON.stringify({ v: RECORD_VERSION, project: this.projectId, root: this.root(), lines: lines.length });
      writeFileSync(`${this.path}.tmp`, `${[head, ...lines].join('\n')}\n`, { mode: 0o600 });
      renameSync(`${this.path}.tmp`, this.path);
    } catch {
      this.giveUp();
      return;
    }
    this.lines = lines.length;
    this.movedWritten = this.moved.length;
    this.written.clear();
    this.markWritten(files);
  }

  /** A record that can no longer be kept up to date must not be read: emptied, which needs no room, or removed. */
  private giveUp(): void {
    const path = this.path;
    this.path = undefined;
    if (path === undefined) return;
    try {
      writeFileSync(path, '');
    } catch {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        // Nothing left to try. The folder is the engine's own, in the container's memory.
      }
    }
    try {
      // What a whole write left when it failed half way: it would take up the room that was short.
      rmSync(`${path}.tmp`, { force: true });
    } catch {
      // The next engine removes it.
    }
  }

  /** The workspace folder this record tells of. A new container mounts a new one. */
  private root(): string {
    const st = statSync(this.workspaceRoot, { bigint: true });
    return `${st.dev}:${st.ino}`;
  }
}

/** The last state in which both sides agreed. */
export interface SyncedFile {
  repoRel: string;
  plainHash: string;
  cipherNonce: string;
}

/** A conflict copy and what is kept below it, as the engine's `MovedEntry`; every path is the encrypted one. */
export interface MovedCopy {
  copy: string;
  original: string;
  kept: string[];
}

export interface RecordContent {
  files: SyncedFile[];
  moved: MovedCopy[];
}

const RECORD_VERSION = 1;
const RECORD_NAME = /^record-([1-9][0-9]{0,9})$/;
const recordName = (n: number) => `record-${n}`;
/** The log is written whole once it has this many lines more than twice the files. */
const LOG_SLACK = 1000;
const HASH = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{24}$/;

const fileLine = (file: SyncedFile): string => JSON.stringify([file.repoRel, file.plainHash, file.cipherNonce]);
const isPath = (value: unknown): value is string => typeof value === 'string' && value !== '';

function parseRecord(text: string, projectId: string, root: string): RecordContent | undefined {
  // Every write ends its last line.
  if (!text.endsWith('\n')) return undefined;
  const [head, ...lines] = text
    .slice(0, -1)
    .split('\n')
    .map((line) => JSON.parse(line) as unknown);
  const { v, project, root: of, lines: whole } = (head ?? {}) as Record<string, unknown>;
  if (v !== RECORD_VERSION || project !== projectId || of !== root) return undefined;
  if (typeof whole !== 'number' || lines.length < whole) return undefined;
  const files = new Map<string, SyncedFile>();
  const moved: MovedCopy[] = [];
  for (const line of lines) {
    if (Array.isArray(line)) {
      const [repoRel, plainHash, cipherNonce] = line as unknown[];
      if (!isPath(repoRel)) return undefined;
      // In the order of the lines: a path withdrawn and written again comes last.
      files.delete(repoRel);
      if (line.length === 1) continue;
      if (line.length !== 3 || !HASH.test(String(plainHash)) || !NONCE.test(String(cipherNonce))) return undefined;
      files.set(repoRel, { repoRel, plainHash: String(plainHash), cipherNonce: String(cipherNonce) });
      continue;
    }
    const { copy, original, kept } = (line ?? {}) as Record<string, unknown>;
    if (!isPath(copy) || !isPath(original) || !Array.isArray(kept) || !kept.every(isPath)) return undefined;
    moved.push({ copy, original, kept });
  }
  return { files: [...files.values()], moved };
}
