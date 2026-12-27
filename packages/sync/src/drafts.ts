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
  /**
   * What `inPlace` and `copies` came from. The records are still in the drafts folder, because the workspace is lost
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
    let total = 0;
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
      if (full || total + content.length > MAX_DRAFTS_TOTAL_BYTES) {
        full = true;
        failed++;
        continue;
      }
      total += content.length;
      this.requireKeys();
      const { version, key } = this.keys.active;
      const fileName = randomBytes(16).toString('hex');
      try {
        const data = sealRecord({ kind: 'draft', fileName, projectId: this.projectId, dekVersion: version, key, meta, content });
        await atomicWrite(this.fs, join(this.draftsRoot, fileName), data, { flush: true });
        saved++;
      } catch {
        failed++;
      }
    }
    return { saved, failed };
  }

  /** Deletes records that `restore` consumed. One that cannot be deleted is restored again at the next start. */
  async remove(names: readonly string[]): Promise<void> {
    for (const name of names) await this.fs.unlink(join(this.draftsRoot, name)).catch(() => undefined);
  }

  /** Drafts of a `destroyedVersions` version whose key is not in the ring are deleted; every other record stays. */
  async restore(opts: { destroyedVersions?: readonly number[] } = {}): Promise<DraftRestore> {
    const destroyed = new Set(opts.destroyedVersions ?? []);
    await removeStaleTemps(this.fs, this.draftsRoot);
    const entries: Array<{ name: string; mtimeMs: number; size: number }> = [];
    for (const name of await this.fs.readdir(this.draftsRoot)) {
      if (!DRAFT_NAME.test(name)) continue;
      const st = await this.lstat(join(this.draftsRoot, name));
      if (st?.isFile()) entries.push({ name, mtimeMs: st.mtimeMs, size: st.size });
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const result: DraftRestore = { inPlace: [], copies: [], consumed: [], kept: 0, discarded: 0, missingVersions: [] };
    const missing = new Set<number>();
    for (const { name, size } of entries) {
      let outcome: 'restored' | 'kept' | 'discarded' = 'kept';
      if (size > MAX_DRAFT_RECORD_BYTES) {
        result.kept++;
        continue;
      }
      try {
        outcome = await this.restoreOne(name, result, missing, destroyed);
      } catch (err) {
        if (err instanceof KeysDisposed) throw err;
      }
      if (outcome === 'kept') result.kept++;
      if (outcome === 'discarded') result.discarded++;
    }
    result.missingVersions = [...missing].sort((a, b) => a - b);
    return result;
  }

  /** `kept` if the workspace did not get the content. */
  private async restoreOne(
    fileName: string,
    result: DraftRestore,
    missing: Set<number>,
    destroyed: ReadonlySet<number>,
  ): Promise<'restored' | 'kept' | 'discarded'> {
    const draftAbs = join(this.draftsRoot, fileName);
    const data = await this.fs.readFile(draftAbs);
    this.requireKeys();
    let opened;
    try {
      opened = openRecord({ kind: 'draft', fileName, projectId: this.projectId, data, getKey: (v) => this.keys.get(v) });
    } catch (err) {
      if (err instanceof RecordError || err instanceof DecryptionError) return 'kept';
      throw err;
    }
    if (opened.kind === 'missing-key') {
      if (destroyed.has(opened.version)) {
        await this.fs.unlink(draftAbs);
        return 'discarded';
      }
      missing.add(opened.version);
      return 'kept';
    }
    const { meta, content } = opened;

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
      let inPlace = false;
      if (st?.isFile()) {
        const current = await this.fs.readFile(abs);
        if (current.equals(content)) {
          inPlace = true;
        } else if (meta.baseHash !== undefined && sha256hex(current) === meta.baseHash) {
          await atomicWrite(this.fs, abs, content);
          inPlace = true;
        }
      }
      if (inPlace) {
        result.inPlace.push(rel);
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
