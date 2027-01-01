import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { DecryptionError } from '@sbuild/crypto';
import { draftCopyOriginal, freeCopyName, isDraftCopyName } from './copy-name.js';
import {
  type SyncFs,
  atomicWrite,
  errorCode,
  hasSymlinkAncestor,
  nodeFs,
  removeStaleTemps,
  sha256hex,
} from './fs-util.js';
import { type KeyRing, isZeroKey } from './keyring.js';
import {
  MAX_SENT,
  RECORD_OVERHEAD_BYTES,
  RecordError,
  type SealedMeta,
  isSafeRecordPath,
  openRecord,
  sealRecord,
} from './sealed.js';

export const MAX_DRAFT_BYTES = 10 * 1024 * 1024;
export const MAX_DRAFTS_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_DRAFT_RECORD_BYTES = MAX_DRAFT_BYTES + RECORD_OVERHEAD_BYTES;

export interface DraftInput {
  /** File editors: workspace-relative plaintext path. */
  plainRel?: string;
  /** Untitled editors: the last segment of the editor URI (e.g. 'Untitled-1'). */
  untitledName?: string;
  text: string;
  baseHash?: string;
}

/** A file saved in the workspace that the clone does not have as it is. */
export interface SavedFile {
  plainRel: string;
  /** sha256 hex of the text the clone had when the engine last looked. Absent: it had none. */
  baseHash?: string;
  /** Like `baseHash`, of texts that may have reached the clone since; oldest first. */
  sent?: string[];
  /** Content hash of a record of this path that is still in the drafts folder. */
  heldHash?: string;
}

/** `held`: the record of `heldHash` has this content already. */
export type SavedOutcome = 'written' | 'held' | 'failed';

/** A file with a record, and the texts the clone may have at its path. */
export interface SavedBase {
  plainRel: string;
  bases: string[];
}

export interface DraftStoreOptions {
  draftsRoot: string;
  workspaceRoot: string;
  projectId: string;
  keys: KeyRing;
  fs?: SyncFs;
  now?: () => Date;
  /** The engine's ignore check (`SyncEngine.isIgnoredPath`). Required: without it a copy of an ignored file could reach the repo. */
  isIgnored(plainRel: string): Promise<boolean>;
}

/** A workspace file that holds restored content, and the records the content came from. */
export interface ConsumedDraft {
  /** Record files, oldest first: more than one when a later draft of the file went over an earlier one's content. */
  names: string[];
  /** The original or its copy. Plaintext, as in `DraftRestore`. */
  plainRel: string;
  /** sha256 hex of the content. */
  plainHash: string;
}

export interface DraftRestore {
  /** Plaintext paths: for use inside the workspace extension only. */
  inPlace: string[];
  /** `from`: the original path, or 'Untitled-n' with `untitled` set for an untitled editor's draft. */
  copies: Array<{ from: string; to: string; untitled?: true }>;
  /** Saved files written back to their own path; not in `inPlace`. */
  savedInPlace: string[];
  /** Saved files whose content was already there. */
  present: number;
  /**
   * What the files above came from. The records are still in the drafts folder, because the workspace is lost
   * with its container: the caller `remove`s them once the repo or the vault has the content.
   */
  consumed: ConsumedDraft[];
  /** Drafts left in place: unreadable, missing a key, or not safely restorable. */
  kept: number;
  /** Drafts deleted because their key version was destroyed and is not in the ring. */
  discarded: number;
  missingVersions: number[];
}

const DRAFT_NAME = /^[0-9a-f]{32}$/;
const UNTITLED_NAME = /^Untitled-\d{1,6}$/;
const HASH = /^[0-9a-f]{64}$/;
const SAVED_CONCURRENCY = 8;

class KeysDisposed extends Error {}

function draftMeta(draft: DraftInput): SealedMeta | undefined {
  if (draft.plainRel !== undefined) {
    if (!isSafeRecordPath(draft.plainRel)) return undefined;
    const baseHash = typeof draft.baseHash === 'string' && HASH.test(draft.baseHash) ? draft.baseHash : undefined;
    return baseHash === undefined ? { path: draft.plainRel } : { path: draft.plainRel, baseHash };
  }
  if (draft.untitledName !== undefined) {
    const name = typeof draft.untitledName === 'string' && UNTITLED_NAME.test(draft.untitledName) ? draft.untitledName : 'Untitled';
    return { path: name, untitled: true };
  }
  return undefined;
}

export class DraftStore {
  private readonly draftsRoot: string;
  private readonly workspaceRoot: string;
  private readonly projectId: string;
  private readonly keys: KeyRing;
  private readonly fs: SyncFs;
  private readonly now: () => Date;
  private readonly isIgnored: (plainRel: string) => Promise<boolean>;
  /** Bytes of content written by this store, by `write` and `writeSaved` together. */
  private total = 0;

  constructor(opts: DraftStoreOptions) {
    this.draftsRoot = opts.draftsRoot;
    this.workspaceRoot = opts.workspaceRoot;
    this.projectId = opts.projectId;
    this.keys = opts.keys;
    this.fs = opts.fs ?? nodeFs;
    this.now = opts.now ?? (() => new Date());
    this.isIgnored = (plainRel) => opts.isIgnored(plainRel);
  }

  /** Encrypts with the active key. Throws, writing nothing more, once the keys are zeroed. */
  async write(drafts: readonly DraftInput[]): Promise<{ saved: number; failed: number }> {
    this.requireKeys();
    let saved = 0;
    let failed = 0;
    let full = false;
    for (const draft of drafts) {
      const meta = draftMeta(draft);
      if (meta === undefined || typeof draft.text !== 'string') {
        failed++;
        continue;
      }
      const content = Buffer.from(draft.text, 'utf8');
      if (content.length > MAX_DRAFT_BYTES) {
        failed++;
        continue;
      }
      if (full || this.total + content.length > MAX_DRAFTS_TOTAL_BYTES) {
        full = true;
        failed++;
        continue;
      }
      this.requireKeys();
      if (await this.put(meta, content)) saved++;
      else failed++;
    }
    return { saved, failed };
  }

  /**
   * Seals the bytes of each file as they are; it reads the files itself. No new file starts once `signal` aborts, and
   * those under way end. `done` is called at most once per file: what it was called for is what is known. A file fails
   * if it is no regular file any more, over the size limits, or once the keys are zeroed. Never rejects.
   */
  async writeSaved(
    files: readonly SavedFile[],
    opts: { signal: AbortSignal; concurrency?: number; done(plainRel: string, outcome: SavedOutcome): void },
  ): Promise<void> {
    const queue = files[Symbol.iterator]();
    const worker = async () => {
      while (!opts.signal.aborted) {
        const next = queue.next();
        if (next.done) return;
        opts.done(next.value.plainRel, await this.putSaved(next.value).catch(() => 'failed' as const));
      }
    };
    await Promise.all(Array.from({ length: opts.concurrency ?? SAVED_CONCURRENCY }, worker));
  }

  private async putSaved({ plainRel, baseHash, sent, heldHash }: SavedFile): Promise<SavedOutcome> {
    if (!isSafeRecordPath(plainRel) || (await hasSymlinkAncestor(this.fs, this.workspaceRoot, plainRel))) return 'failed';
    const abs = join(this.workspaceRoot, plainRel);
    const st = await this.lstat(abs);
    if (!st?.isFile() || st.size > MAX_DRAFT_BYTES) return 'failed';
    const content = await this.fs.readFile(abs);
    if (heldHash !== undefined && sha256hex(content) === heldHash) return 'held';
    if (content.length > MAX_DRAFT_BYTES || this.total + content.length > MAX_DRAFTS_TOTAL_BYTES) return 'failed';
    const meta: SealedMeta = { path: plainRel, saved: true };
    if (baseHash !== undefined) meta.baseHash = baseHash;
    if (sent !== undefined && sent.length > 0) meta.sent = sent.slice(-MAX_SENT);
    return (await this.put(meta, content)) ? 'written' : 'failed';
  }

  /** False if the record is not in the drafts folder; its bytes do not count then. */
  private async put(meta: SealedMeta, content: Buffer): Promise<boolean> {
    this.total += content.length;
    try {
      const { version, key } = this.keys.active;
      const fileName = randomBytes(16).toString('hex');
      const data = sealRecord({ kind: 'draft', fileName, projectId: this.projectId, dekVersion: version, key, meta, content });
      await atomicWrite(this.fs, join(this.draftsRoot, fileName), data, { flush: true });
      return true;
    } catch {
      this.total -= content.length;
      return false;
    }
  }

  /**
   * The path of each record of a file that opens, with the texts the clone may have there. For a start in a workspace
   * that still has its files (`SyncEngine.adoptBases`): the file holds the record's text or a later one, also that of an
   * editor once `restore` has put it there. What does not open is `restore`'s to report.
   */
  async savedBases(): Promise<SavedBase[]> {
    const found: SavedBase[] = [];
    for (const { name, size } of await this.records().catch(() => [])) {
      if (size > MAX_DRAFT_RECORD_BYTES) continue;
      try {
        const opened = await this.open(name);
        if (opened.kind !== 'ok' || opened.meta.untitled === true) continue;
        const { path, baseHash, sent = [] } = opened.meta;
        found.push({ plainRel: path, bases: [...(baseHash === undefined ? [] : [baseHash]), ...sent] });
      } catch (err) {
        if (err instanceof KeysDisposed) throw err;
      }
    }
    return found;
  }

  /** Deletes records that `restore` consumed. One that cannot be deleted is restored again at the next start. */
  async remove(names: readonly string[]): Promise<void> {
    for (const name of names) await this.fs.unlink(join(this.draftsRoot, name)).catch(() => undefined);
  }

  /** Drafts of a `destroyedVersions` version whose key is not in the ring are deleted; every other record stays. */
  async restore(opts: { destroyedVersions?: readonly number[] } = {}): Promise<DraftRestore> {
    const destroyed = new Set(opts.destroyedVersions ?? []);
    await removeStaleTemps(this.fs, this.draftsRoot);
    const result: DraftRestore = { inPlace: [], copies: [], savedInPlace: [], present: 0, consumed: [], kept: 0, discarded: 0, missingVersions: [] };
    const missing = new Set<number>();
    const each = async (names: readonly string[], savedOnly: boolean): Promise<string[]> => {
      const later: string[] = [];
      for (const name of names) {
        let outcome: 'restored' | 'kept' | 'discarded' | 'later' = 'kept';
        try {
          outcome = await this.restoreOne(name, result, missing, destroyed, savedOnly);
        } catch (err) {
          if (err instanceof KeysDisposed) throw err;
        }
        if (outcome === 'kept') result.kept++;
        if (outcome === 'discarded') result.discarded++;
        if (outcome === 'later') later.push(name);
      }
      return later;
    };
    const entries = await this.records();
    result.kept += entries.filter(({ size }) => size > MAX_DRAFT_RECORD_BYTES).length;
    // Saved files first: an editor's text was typed on top of the saved one. Only opening a record tells its kind.
    const editors = await each(entries.filter(({ size }) => size <= MAX_DRAFT_RECORD_BYTES).map(({ name }) => name), true);
    await each(editors, false);
    result.missingVersions = [...missing].sort((a, b) => a - b);
    return result;
  }

  /** The record files, oldest first. */
  private async records(): Promise<Array<{ name: string; mtimeMs: number; size: number }>> {
    const entries: Array<{ name: string; mtimeMs: number; size: number }> = [];
    for (const name of await this.fs.readdir(this.draftsRoot)) {
      if (!DRAFT_NAME.test(name)) continue;
      const st = await this.lstat(join(this.draftsRoot, name));
      if (st?.isFile()) entries.push({ name, mtimeMs: st.mtimeMs, size: st.size });
    }
    return entries.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  private async open(fileName: string): Promise<ReturnType<typeof openRecord>> {
    const data = await this.fs.readFile(join(this.draftsRoot, fileName));
    this.requireKeys();
    return openRecord({ kind: 'draft', fileName, projectId: this.projectId, data, getKey: (v) => this.keys.get(v) });
  }

  /** `kept` if the workspace did not get the content, `later` if `savedOnly` and it is an editor's. */
  private async restoreOne(
    fileName: string,
    result: DraftRestore,
    missing: Set<number>,
    destroyed: ReadonlySet<number>,
    savedOnly: boolean,
  ): Promise<'restored' | 'kept' | 'discarded' | 'later'> {
    let opened;
    try {
      opened = await this.open(fileName);
    } catch (err) {
      if (err instanceof RecordError || err instanceof DecryptionError) return 'kept';
      throw err;
    }
    if (opened.kind === 'missing-key') {
      if (destroyed.has(opened.version)) {
        await this.fs.unlink(join(this.draftsRoot, fileName));
        return 'discarded';
      }
      missing.add(opened.version);
      return 'kept';
    }
    const { meta, content } = opened;
    if (savedOnly && meta.saved !== true) return 'later';

    if (meta.untitled) {
      const { to, present } = await this.copyTarget(meta.path, content);
      if (!present) await atomicWrite(this.fs, join(this.workspaceRoot, to), content);
      result.copies.push({ from: meta.path, to, untitled: true });
      this.consume(result, fileName, to, content);
    } else {
      const rel = meta.path;
      if (await hasSymlinkAncestor(this.fs, this.workspaceRoot, rel)) return 'kept';
      const abs = join(this.workspaceRoot, rel);
      const st = await this.lstat(abs);
      let at: 'here' | 'written' | 'elsewhere' = 'elsewhere';
      if (st?.isFile()) {
        const current = await this.fs.readFile(abs);
        if (current.equals(content)) {
          at = 'here';
        } else if ([meta.baseHash, ...(meta.sent ?? [])].includes(sha256hex(current))) {
          await atomicWrite(this.fs, abs, content);
          at = 'written';
        }
      } else if (st === undefined && meta.saved === true && meta.baseHash === undefined) {
        await this.fs.mkdir(dirname(abs), { recursive: true });
        await atomicWrite(this.fs, abs, content);
        at = 'written';
      }
      if (at !== 'elsewhere') {
        if (meta.saved !== true) result.inPlace.push(rel);
        else if (at === 'written') result.savedInPlace.push(rel);
        else result.present++;
        this.consume(result, fileName, rel, content);
      } else {
        const { to, present } = await this.copyTarget(rel, content);
        // A truncated name loses the draft-copy rule, so the copy of an ignored file would be synced.
        if (draftCopyOriginal(to) !== rel && (await this.isIgnored(rel))) return 'kept';
        if (!present) {
          const toAbs = join(this.workspaceRoot, to);
          await this.fs.mkdir(dirname(toAbs), { recursive: true });
          await atomicWrite(this.fs, toAbs, content);
        }
        result.copies.push({ from: rel, to });
        this.consume(result, fileName, to, content);
      }
    }
    return 'restored';
  }

  private consume(result: DraftRestore, fileName: string, plainRel: string, content: Buffer): void {
    const plainHash = sha256hex(content);
    const earlier = result.consumed.find((c) => c.plainRel === plainRel);
    if (earlier === undefined) {
      result.consumed.push({ names: [fileName], plainRel, plainHash });
    } else {
      earlier.names.push(fileName);
      earlier.plainHash = plainHash;
    }
  }

  /**
   * The path for a draft copy of `plainRel`. A copy beside it that already holds `content` is taken as it is
   * (`present`): the record outlived an earlier restore, and each further one must not add a copy.
   */
  private async copyTarget(plainRel: string, content: Buffer): Promise<{ to: string; present: boolean }> {
    const slash = plainRel.lastIndexOf('/') + 1;
    const [parent, name] = [plainRel.slice(0, slash), plainRel.slice(slash)];
    let siblings: string[] = [];
    try {
      siblings = await this.fs.readdir(join(this.workspaceRoot, parent));
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) throw err;
    }
    for (const sibling of siblings.filter((s) => isDraftCopyName(s, name)).sort()) {
      const abs = join(this.workspaceRoot, parent + sibling);
      const st = await this.lstat(abs);
      if (st?.isFile() && st.size === content.length && content.equals(await this.fs.readFile(abs))) {
        return { to: parent + sibling, present: true };
      }
    }
    const exists = async (rel: string) => (await this.lstat(join(this.workspaceRoot, rel))) !== undefined;
    return { to: await freeCopyName(plainRel, 'draft', this.now(), exists), present: false };
  }

  private requireKeys(): void {
    if (isZeroKey(this.keys.active.key)) throw new KeysDisposed('keys have been disposed');
  }

  private async lstat(abs: string) {
    try {
      return await this.fs.lstat(abs);
    } catch (err) {
      if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) return undefined;
      throw err;
    }
  }
}
