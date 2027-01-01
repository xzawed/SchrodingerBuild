import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { draftCopyOriginal } from './copy-name.js';
import { type SyncFs, TEMP_PREFIX, errorCode, sha256hex } from './fs-util.js';
import { IgnoreRules } from './ignore-rules.js';

/*
 * What the clone does not have yet, found by looking at the workspace only (session-end design 5.1). The engine's queue
 * cannot tell: a save whose event has not come is in no queue, and a stopped engine has dropped its own.
 *
 * It runs beside the queue and after a stop. It reads the workspace and the engine's records; it decrypts nothing, asks
 * the clone nothing, and changes no record. The engine names every path it hears of, sends or records meanwhile, and the
 * count looks at those again.
 */

export interface UnwrittenFile {
  plainRel: string;
  /** The record's plaintext hash; absent for a file the clone never had. */
  baseHash?: string;
  /** Hashes of texts sent for this path that the host may still apply. */
  sent?: string[];
  mtimeMs: number;
}

/**
 * Everything found since the count last started over. Before a complete answer all of it was looked at again.
 * `complete: false`: the walk has not reached its end, so the sizes mean nothing and are never shown.
 */
export interface Unwritten {
  files: UnwrittenFile[];
  /** Recorded files that are no regular file any more. */
  deleted: string[];
  complete: boolean;
}

/** A file's content at a moment its times can be trusted for: while they stay, so does the content. */
export interface Look {
  plainHash: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

/** What the count asks of the engine. Nothing here may wait for the queue, need a key, or throw after a stop. */
export interface CountedEngine {
  fs: Pick<SyncFs, 'lstat' | 'readFile' | 'readdir'>;
  workspaceRoot: string;
  /** Whether the sync leaves this path alone whatever it holds. */
  neverSynced(plainRel: string): boolean;
  record(plainRel: string): { plainHash: string } | undefined;
  recorded(): Iterable<string>;
  /** Files synced whatever the rules say although they have no record: conflict copies, and edits that wait for a key. */
  exempt(): Iterable<string>;
  isExempt(plainRel: string): boolean;
  /** The path by which the rules judge an entry of a moved folder as well. */
  movedFrom(plainRel: string): string | undefined;
  /** Workspace paths the engine still has to look at: the likeliest finds. */
  waiting(): Iterable<string>;
  /**
   * Per path, what the host was sent and may still do: the hash of a text, or `null` for a delete. While it differs from
   * the workspace, the clone may come to differ too, whatever the record says.
   */
  sent(): Map<string, Array<string | null>>;
  looks: Map<string, Look>;
  stopped(): boolean;
}

type Found = { kind: 'file'; mtimeMs: number } | { kind: 'deleted' };
/** `absent`: no file, and none recorded. `same`: as recorded. What is under way to the host may still make either differ. */
type Seen = Found | { kind: 'absent' } | { kind: 'same'; plainHash: string; mtimeMs: number } | { kind: 'left-out' };

const GITIGNORE = '.gitignore';
/** Files looked at together (session-end spike S3). */
const LOOKS_AT_ONCE = 8;
/**
 * A file changed this shortly before it was read may be changed again without a new time: the kernel's clock for file
 * times moves in steps of up to 10 ms. Such a look is not kept.
 */
const SETTLED_MS = 50;

const joinRel = (dir: string, name: string) => (dir === '' ? name : `${dir}/${name}`);
const parentRel = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const lastSegment = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const isGone = (err: unknown) => ['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '');

/** `at`: a time before the content was read. */
export function settledLook(st: Stats, plainHash: string, at: number): Look | undefined {
  if (at - st.ctimeMs <= SETTLED_MS) return undefined;
  return { plainHash, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
}

export const sameLook = (look: Look, st: Stats) =>
  look.size === st.size && look.mtimeMs === st.mtimeMs && look.ctimeMs === st.ctimeMs && look.ino === st.ino;

export class UnwrittenScan {
  /** Folders to read, and paths to look at; both are taken from the end. */
  private folders: string[] = [];
  private paths: string[] = [];
  /** Folders read, files looked at, and every folder above one of those. */
  private readonly walked = new Set<string>();
  private readonly visited = new Set<string>();
  private readonly above = new Set<string>();
  private readonly found = new Map<string, Found>();
  /** The files and folders this count has left out by the rules, until `takeLeft`. */
  private readonly left = new Set<string>();
  /** To look at, again or before the walk gets there. */
  private readonly touched = new Set<string>();
  private rules: IgnoreRules;
  private rulesLoaded = new Map<string, Promise<void>>();
  /** Whether a path and every folder above it is a real folder. Kept for a few looks only. */
  private readonly real = new Map<string, Promise<boolean>>();
  /** What the walk does not reach was added; what was found was looked at again. */
  private restAdded = false;
  private foundAgain = false;

  /** A count has begun and is not complete: its next call goes on. */
  private open = false;
  private startOver = false;
  private held = false;
  /** The open count was complete once: only a caller that says `goOn` may take it up. */
  private whole = false;
  /** The last count is complete and was so after the engine had stopped. */
  settled = false;
  /** The last walk ended at rules that cannot be read: more time does not help. */
  blocked = false;
  private running: Promise<Unwritten | undefined> | undefined;
  private deadline = 0;

  constructor(private readonly engine: CountedEngine) {
    this.rules = new IgnoreRules(engine.workspaceRoot);
  }

  /** Something may have changed at or below `plainRel`. */
  touch(plainRel: string): void {
    // Without a count under way the next one sees everything. A stopped engine has no queue to name these later.
    if (this.open || this.engine.stopped()) this.touched.add(plainRel);
  }

  /** Until `release`, a complete count stays open for calls with `goOn`: they look only at what was touched since. */
  hold(): void {
    this.held = true;
  }

  release(): void {
    this.held = false;
    if (this.whole) this.open = this.whole = false;
  }

  /** The next call begins anew: an open count does not know of a change nobody told it of. */
  again(): void {
    this.startOver = true;
  }

  /** As `again`, but one that is not complete yet goes on: begun anew at every call, a long one would never end. */
  againIfWhole(): void {
    if (this.whole) this.startOver = true;
  }

  /** The record of `plainRel` changed, or a write to it was answered. */
  recheck(plainRel: string): void {
    if (this.open && this.visited.has(plainRel)) this.touched.add(plainRel);
  }

  /** A write to `plainRel` goes out. What was found already stays so until the answer. */
  sending(plainRel: string): void {
    if (this.open && !this.found.has(plainRel)) this.touched.add(plainRel);
  }

  takeLeft(): string[] {
    const left = [...this.left];
    this.left.clear();
    return left;
  }

  async count(opts: { timeoutMs: number; fresh?: true; goOn?: true }): Promise<Unwritten> {
    if (opts.fresh === true || (this.whole && opts.goOn !== true)) this.startOver = true;
    const mine = performance.now() + opts.timeoutMs;
    // Calls at the same time share one walk; it goes on for the one with the most time.
    this.deadline = this.running === undefined ? mine : Math.max(this.deadline, mine);
    this.running ??= this.run().finally(() => (this.running = undefined));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), opts.timeoutMs)));
    try {
      return (await Promise.race([this.running, late])) ?? this.answer(false);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The complete answer, or undefined once the time is up. At least one step is made, so repeated calls get there. */
  private async run(): Promise<Unwritten | undefined> {
    this.blocked = false;
    try {
      do {
        if (this.startOver || !this.open) this.begin();
        if (!(await this.step()) && !this.startOver) {
          // In one turn with the last look at what was touched: nothing can change in between.
          this.open = this.whole = this.held;
          this.settled = this.engine.stopped();
          return this.answer(true);
        }
      } while (performance.now() < this.deadline);
    } catch {
      // A .gitignore that cannot be read: what is ignored is not known, and so is the number.
      this.blocked = this.startOver = true;
    }
    return undefined;
  }

  private begin(): void {
    this.open = true;
    this.startOver = this.whole = this.settled = false;
    this.folders = [''];
    this.paths = [];
    this.walked.clear();
    this.visited.clear();
    this.above.clear();
    this.found.clear();
    this.left.clear();
    this.real.clear();
    this.rules = new IgnoreRules(this.engine.workspaceRoot);
    this.rulesLoaded = new Map();
    this.restAdded = false;
    this.foundAgain = false;
    for (const rel of this.engine.waiting()) this.touched.add(rel);
    // A count that begins sees the whole workspace anyway; the job for it may stay in the queue for long.
    this.touched.delete('');
  }

  private answer(complete: boolean): Unwritten {
    const files: UnwrittenFile[] = [];
    const deleted: string[] = [];
    const sent = this.engine.sent();
    for (const [plainRel, item] of this.found) {
      if (item.kind === 'deleted') {
        deleted.push(plainRel);
        continue;
      }
      const baseHash = this.engine.record(plainRel)?.plainHash;
      const unanswered = [...new Set(sent.get(plainRel))].filter((hash) => hash !== null && hash !== baseHash) as string[];
      files.push({
        plainRel,
        ...(baseHash === undefined ? {} : { baseHash }),
        ...(unanswered.length === 0 ? {} : { sent: unanswered }),
        mtimeMs: item.mtimeMs,
      });
    }
    return { files, deleted, complete };
  }

  /** One piece of the work; false when there is none left. */
  private async step(): Promise<boolean> {
    if (this.touched.size > 0) {
      await this.takeTouched();
      return true;
    }
    if (this.paths.length > 0) {
      await Promise.all(this.paths.splice(-LOOKS_AT_ONCE).map((rel) => this.look(rel)));
      return true;
    }
    const folder = this.folders.pop();
    if (folder !== undefined) {
      await this.readFolder(folder);
      return true;
    }
    if (!this.restAdded) {
      // Tracked files in ignored folders, those that are gone, and new ones deleted while they are on their way.
      this.restAdded = true;
      this.real.clear();
      for (const rel of this.engine.recorded()) if (!this.visited.has(rel)) this.paths.push(rel);
      for (const rel of this.engine.exempt()) if (!this.visited.has(rel)) this.paths.push(rel);
      for (const rel of this.engine.sent().keys()) if (!this.visited.has(rel)) this.paths.push(rel);
      return true;
    }
    if (!this.foundAgain) {
      if (await this.rulesChanged()) {
        this.startOver = true;
        return true;
      }
      this.foundAgain = true;
      this.real.clear();
      this.paths.push(...this.found.keys());
      return true;
    }
    return false;
  }

  private async takeTouched(): Promise<void> {
    const rels = [...this.touched];
    this.touched.clear();
    this.real.clear();
    // The whole workspace, or other rules: what was left out or counted so far no longer stands.
    if (rels.includes('') || (rels.some((rel) => lastSegment(rel) === GITIGNORE) && (await this.rulesChanged()))) {
      this.startOver = true;
      return;
    }
    const folders = new Set(rels.filter((rel) => this.above.has(rel) || this.walked.has(rel)));
    if (folders.size > 0) {
      const below = (rel: string): boolean => {
        for (let dir = parentRel(rel); dir !== ''; dir = parentRel(dir)) if (folders.has(dir)) return true;
        return false;
      };
      for (const rel of this.visited) if (below(rel)) this.forget(rel);
      for (const rel of this.walked) if (folders.has(rel) || below(rel)) this.walked.delete(rel);
      // Records below it may be gone by now.
      this.restAdded = false;
    }
    for (const rel of rels) {
      this.forget(rel);
      if (!this.engine.neverSynced(rel)) this.paths.push(rel);
    }
  }

  private forget(rel: string): void {
    this.visited.delete(rel);
    this.found.delete(rel);
  }

  private async readFolder(dir: string): Promise<void> {
    if (this.walked.has(dir)) return;
    this.walked.add(dir);
    let entries;
    try {
      entries = await this.engine.fs.readdir(this.abs(dir), { withFileTypes: true });
    } catch (err) {
      if (errorCode(err) === 'ENOTDIR') {
        // A file by now.
        this.walked.delete(dir);
        this.paths.push(dir);
        return;
      }
      // Gone: its records are looked at one by one. Not readable: what it holds is not in the clone as far as anyone
      // can tell, so the folder itself is counted.
      if (!isGone(err)) this.found.set(dir, { kind: 'file', mtimeMs: 0 });
      return;
    }
    for (const entry of entries) {
      const rel = joinRel(dir, entry.name);
      if (this.engine.neverSynced(rel)) continue;
      if (entry.isDirectory()) {
        await this.addFolder(rel);
      } else if (entry.isFile() && !this.visited.has(rel)) {
        this.paths.push(rel);
      }
    }
  }

  private async addFolder(rel: string): Promise<void> {
    if (await this.leftOut(rel, true)) this.left.add(rel);
    else this.folders.push(rel);
  }

  private async look(rel: string): Promise<void> {
    if (rel !== '') {
      this.visited.add(rel);
      for (let dir = parentRel(rel); dir !== '' && !this.above.has(dir); dir = parentRel(dir)) this.above.add(dir);
    }
    const seen = await this.judge(rel);
    let item: Found | undefined;
    if (seen.kind === 'file' || seen.kind === 'deleted') {
      item = seen;
    } else if (seen.kind === 'left-out') {
      this.left.add(rel);
    } else {
      // Asked for only now, in one turn with what follows from it: a write may have gone out during the look, and
      // `sending` does not name what is found already.
      const sent = this.engine.sent().get(rel) ?? [];
      if (seen.kind === 'absent') item = sent.some((hash) => hash !== null) ? { kind: 'deleted' } : undefined;
      else item = sent.some((hash) => hash !== seen.plainHash) ? { kind: 'file', mtimeMs: seen.mtimeMs } : undefined;
    }
    if (item === undefined) this.found.delete(rel);
    else this.found.set(rel, item);
  }

  private async judge(rel: string): Promise<Seen> {
    const record = this.engine.record(rel);
    const gone = (): Seen => (record === undefined ? { kind: 'absent' } : { kind: 'deleted' });
    const at = Date.now();
    let st: Stats;
    try {
      if (!(await this.isReal(parentRel(rel)))) return gone();
      st = await this.engine.fs.lstat(this.abs(rel));
    } catch (err) {
      return isGone(err) ? gone() : { kind: 'file', mtimeMs: 0 };
    }
    if (st.isDirectory()) {
      if (!this.walked.has(rel)) await this.addFolder(rel);
      // Not readable when its turn came, and looked at again.
      const unread = this.found.get(rel);
      return record === undefined && this.walked.has(rel) && unread?.kind === 'file' ? unread : gone();
    }
    if (!st.isFile()) return gone();
    const file = { kind: 'file', mtimeMs: st.mtimeMs } as const;
    if (record === undefined) return (await this.leftOut(rel, false)) ? { kind: 'left-out' } : file;
    const known = this.engine.looks.get(rel);
    let plainHash: string;
    if (known !== undefined && sameLook(known, st)) {
      plainHash = known.plainHash;
    } else {
      try {
        plainHash = sha256hex(await this.engine.fs.readFile(this.abs(rel)));
      } catch (err) {
        return isGone(err) ? gone() : file;
      }
      const look = settledLook(st, plainHash, at);
      // Only for a tracked file: with its record the look goes too.
      if (look !== undefined && this.engine.record(rel) !== undefined) this.engine.looks.set(rel, look);
    }
    return plainHash === record.plainHash ? { kind: 'same', plainHash, mtimeMs: st.mtimeMs } : file;
  }

  /** `lstat` follows the folders above an entry, so a linked one would show files from elsewhere. */
  private isReal(dir: string): Promise<boolean> {
    if (dir === '') return Promise.resolve(true);
    let real = this.real.get(dir);
    if (real === undefined) {
      real = (async () => (await this.isReal(parentRel(dir))) && (await this.engine.fs.lstat(this.abs(dir))).isDirectory())();
      this.real.set(dir, real);
      // Only a yes is kept: the folder may come back before its files are looked at.
      const forget = () => void this.real.delete(dir);
      real.then((yes) => yes || forget(), forget);
    }
    return real;
  }

  // ---- rules -------------------------------------------------------------------------------

  /** Kept out of the clone by the rules, as in the engine's own judgement of a path without a record. */
  async leftOut(rel: string, isDir: boolean): Promise<boolean> {
    if (this.engine.isExempt(rel)) return false;
    if (await this.isIgnored(rel, isDir)) return true;
    if (isDir) return false;
    for (let from = draftCopyOriginal(rel); from !== undefined; from = draftCopyOriginal(from)) {
      if (await this.isIgnored(from, false)) return true;
    }
    return false;
  }

  private async isIgnored(rel: string, isDir: boolean): Promise<boolean> {
    for (;;) {
      const { rules } = this;
      await this.loadRules(parentRel(rel));
      const before = this.engine.movedFrom(rel);
      if (before !== undefined) await this.loadRules(parentRel(before));
      // The count started over meanwhile, and its rules are not loaded for this path yet. The vault asks beside it.
      if (rules !== this.rules) continue;
      return rules.isIgnored(rel, isDir) || (before !== undefined && rules.isIgnored(before, isDir));
    }
  }

  /** The `.gitignore` of a folder and of those above it, each read once, from the root down. */
  private loadRules(dir: string): Promise<void> {
    let loaded = this.rulesLoaded.get(dir);
    if (loaded === undefined) {
      const { rules } = this;
      loaded = (async () => {
        if (dir !== '') await this.loadRules(parentRel(dir));
        // As `IgnoreRules.reload`: one in an ignored folder does not count.
        if (dir !== '' && rules.isIgnored(dir, true)) return;
        const text = await this.rulesText(dir);
        if (text !== undefined) rules.add(dir, text);
      })();
      this.rulesLoaded.set(dir, loaded);
    }
    return loaded;
  }

  private async rulesText(dir: string): Promise<string | undefined> {
    const path = this.abs(joinRel(dir, GITIGNORE));
    try {
      if (!(await this.isReal(dir)) || !(await this.engine.fs.lstat(path)).isFile()) return undefined;
      return (await this.engine.fs.readFile(path)).toString('utf8');
    } catch (err) {
      if (isGone(err)) return undefined;
      throw err;
    }
  }

  /** Whether a `.gitignore` read for this count holds something else now, or one came where none was. */
  private async rulesChanged(): Promise<boolean> {
    const dirs = [...this.rulesLoaded.keys()];
    for (let i = 0; i < dirs.length; i += LOOKS_AT_ONCE) {
      const changed = await Promise.all(
        dirs.slice(i, i + LOOKS_AT_ONCE).map(async (dir) => {
          if (dir !== '' && this.rules.isIgnored(dir, true)) return false;
          return (await this.rulesText(dir)) !== this.rules.loadedText(dir);
        }),
      );
      if (changed.includes(true)) return true;
    }
    return false;
  }

  private abs(rel: string): string {
    return rel === '' ? this.engine.workspaceRoot : join(this.engine.workspaceRoot, rel);
  }
}

/** A `.git` path, or a file with the name of an engine's temporary one. */
export function neverSynced(rel: string): boolean {
  return rel.split('/').includes('.git') || lastSegment(rel).startsWith(TEMP_PREFIX);
}
