import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import { type SyncFs, readCipherNonce } from './fs-util.js';
import { READS_AT_ONCE } from './parallel.js';
import { neverSynced } from './unwritten.js';

/** Entries read and not asked for yet. */
export const AHEAD_MAX = +(process.env.AHEAD_MAX ?? 32);

/** What is left of one folder in a walk: the entries from `next` on. */
export interface AheadFolder {
  repoRel: string;
  entries: readonly Dirent[];
  next: number;
}

interface Slot {
  nonce: Promise<string | undefined>;
}

/**
 * Reads the heads of the files a walk of the repo will come to, side by side and in the order of the walk. What it says
 * may be used only to find that a file has not changed: it is older than the walk's own look.
 */
export class RepoAhead {
  private readonly slots = new Map<string, Slot>();
  private running = 0;
  private stopped = false;
  /** No more entries will come, or none before one is taken. */
  private ended = false;
  private full = false;
  private wakeReader: (() => void) | undefined;
  private wakeTaker: (() => void) | undefined;
  private readonly reading = new Set<Promise<unknown>>();
  private readonly done: Promise<void>;

  /** `rest`: the folders of the walk, the outermost first. */
  constructor(
    private readonly fs: SyncFs,
    private readonly root: string,
    rest: readonly AheadFolder[],
  ) {
    this.done = this.run(rest.map((folder) => ({ ...folder })));
  }

  /** The nonce of the regular file at `repoRel` when it was read; undefined when there is nothing to go by. */
  async take(repoRel: string): Promise<string | undefined> {
    while (!this.slots.has(repoRel)) {
      if (this.ended || this.full || this.stopped) return undefined;
      await new Promise<void>((wake) => (this.wakeTaker = wake));
    }
    // The walk has passed what comes before it.
    for (const [rel, slot] of this.slots) {
      this.slots.delete(rel);
      if (rel !== repoRel) continue;
      this.wakeReader?.();
      return slot.nonce;
    }
    return undefined;
  }

  /** Nothing is read any more once this resolves. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.wakeReader?.();
    this.wakeTaker?.();
    await this.done;
    await Promise.all(this.reading);
  }

  private async run(stack: AheadFolder[]): Promise<void> {
    try {
      while (stack.length > 0 && !this.stopped) {
        const folder = stack[stack.length - 1];
        const entry = folder.entries[folder.next++];
        if (entry === undefined) {
          stack.pop();
          continue;
        }
        const rel = folder.repoRel === '' ? entry.name : `${folder.repoRel}/${entry.name}`;
        if (neverSynced(rel)) continue;
        await this.room();
        if (this.stopped) return;
        if (entry.isFile()) {
          this.put(rel, this.read(rel));
          continue;
        }
        this.put(rel, Promise.resolve(undefined));
        if (!entry.isDirectory()) continue;
        const entries = await this.fs.readdir(join(this.root, rel), { withFileTypes: true }).catch(() => []);
        stack.push({ repoRel: rel, entries, next: 0 });
      }
    } finally {
      this.ended = true;
      this.wakeTaker?.();
    }
  }

  private put(rel: string, nonce: Promise<string | undefined>): void {
    this.slots.set(rel, { nonce });
    this.wakeTaker?.();
  }

  private async room(): Promise<void> {
    while (!this.stopped && (this.running >= READS_AT_ONCE || this.slots.size >= AHEAD_MAX)) {
      this.full = this.slots.size >= AHEAD_MAX;
      if (this.full) this.wakeTaker?.();
      await new Promise<void>((wake) => (this.wakeReader = wake));
    }
    this.full = false;
  }

  private read(rel: string): Promise<string | undefined> {
    this.running++;
    const abs = join(this.root, rel);
    const job = (async () => {
      try {
        return (await this.fs.lstat(abs)).isFile() ? await readCipherNonce(this.fs, abs) : undefined;
      } catch {
        return undefined;
      } finally {
        this.running--;
        this.wakeReader?.();
      }
    })();
    this.reading.add(job);
    void job.then(() => this.reading.delete(job));
    return job;
  }
}
