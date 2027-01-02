import { createHmac, randomBytes } from 'node:crypto';
import type { Dirent, Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { DecryptionError } from '@sbuild/crypto';
import {
  TEMP_PREFIX,
  type SyncFs,
  atomicWrite,
  errorCode,
  hasSymlinkAncestor,
  removeStaleTemps,
  sha256hex,
  unreadableCode,
} from './fs-util.js';
import type { KeyRing } from './keyring.js';
import { RECORD_OVERHEAD_BYTES, RecordError, isSafeRecordPath, openRecord, sealRecord } from './sealed.js';
import { type Look, sameLook, settledLook } from './unwritten.js';

export const DEFAULT_VAULT_EXCLUDES: readonly string[] = [
  '.venv',
  'venv',
  '__pycache__',
  'node_modules',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.tox',
  'build',
  'dist',
  'out',
  'target',
  // clangd's background index (.cache/clangd/index) and other tools' .cache folders: derived, rebuilt each session
  // (M5 language design 3.7).
  '.cache',
  // .NET's build output and restore state (M5 language design 3.7, requester decision Q4).
  'bin',
  'obj',
];
export const DEFAULT_VAULT_MAX_FILES = 10_000;
export const DEFAULT_VAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024;

const RECORD_NAME = /^[0-9a-f]{64}$/;
/** Before random hex: a damaged record set aside. `RECORD_NAME` does not match it, so no restore reads it. */
const SET_ASIDE_SUFFIX = '.aside-';

/** Entries without `/` match any path segment; entries with `/` match that path and everything under it. */
export function isVaultExcluded(plainRel: string, excludes: readonly string[]): boolean {
  const segments = plainRel.split('/');
  return excludes.some((entry) =>
    entry.includes('/') ? plainRel === entry || plainRel.startsWith(`${entry}/`) : segments.includes(entry),
  );
}

export function vaultFileName(nameKey: Buffer, plainRel: string): string {
  return createHmac('sha256', nameKey).update(`sbuild-ignored\0${plainRel}`, 'utf8').digest('hex');
}

export type VaultSkipReason = 'too-large' | 'limit' | 'kept-record';

/** What `SyncEngine.contentRecord` answers; see there. */
export type ContentRecord = 'recorded' | 'unrecorded' | 'never';

/** A record whose file was already in the workspace and took it over is counted nowhere. */
export interface VaultRestore {
  restored: number;
  /** Records left where they are, damaged ones included. */
  kept: number;
  /** Records deleted because their key version was destroyed and is not in the ring. */
  discarded: number;
  missingVersions: number[];
}

export interface VaultConfig {
  root: string;
  excludes: readonly string[];
  /** At least 1. With 0 (vault off) the workspace extension does not call enableVault. */
  maxBytes: number;
  maxFiles?: number;
  maxTotalBytes?: number;
  /**
   * Once per reason per session, with the first path not vaulted. too-large: over maxBytes.
   * limit: maxFiles or maxTotalBytes reached. kept-record: a kept record, not a damaged one, exists for the
   * same path.
   */
  onSkipped?(reason: VaultSkipReason, plainRel: string): void;
}

/** What the engine lends the vault: its guarded fs, keys and stop checks. */
export interface VaultHost {
  fs: SyncFs;
  workspaceRoot: string;
  projectId: string;
  keys: KeyRing;
  /** Throws once the engine has stopped. */
  check(): void;
  /** Between two files: as `check`, and ends the running job when it has to give way to a flush. */
  checkYield(): void;
  /** Throws, stopping the engine, if `key` has been zeroed. */
  requireKey(key: Buffer): void;
  /** Whether a regular file at `plainRel` belongs in the vault: ignored, untracked, not a conflict copy. */
  belongs(plainRel: string): Promise<boolean>;
  /** The vault now holds the content with this sha256 (hex) for `plainRel`. */
  held(plainRel: string, plainHash: string): void;
}

interface VaultEntry {
  fileName: string;
  size: number;
  /** The file when it held this content, if its times can be trusted: while they stay, it is not read again. */
  look?: Look;
  /** A taken-over record that has not been compared with its file yet. */
  unseen?: true;
  hash: string;
  version: number;
}

/**
 * The record's key was there and the record does not open: changed bytes, or not ciphertext at all. A newer format,
 * another project's record and one that opens to another layout are not damage.
 */
function isDamaged(err: RecordError | DecryptionError, data: Buffer): boolean {
  if (err instanceof DecryptionError) return err.code === 'TAMPERED';
  return err.code === 'NOT_ENCRYPTED' && unreadableCode(data) === 'NOT_ENCRYPTED';
}

const joinRel = (dir: string, name: string) => (dir === '' ? name : `${dir}/${name}`);
const isUnder = (path: string, dir: string) => dir === '' || path.startsWith(`${dir}/`);
const isAtOrUnder = (path: string, dir: string) => path === dir || isUnder(path, dir);

/**
 * Encrypted copies of small ignored files under `config.root`. Runs inside engine jobs only.
 * Deletes and overwrites only records in its in-memory index: written or restored this session, or taken over and
 * found equal to their file. Any other in the way of a save is copied to another name first.
 */
export class IgnoredVault {
  private readonly config: VaultConfig;
  private host: VaultHost;
  private readonly maxFiles: number;
  private readonly maxTotalBytes: number;
  private readonly index = new Map<string, VaultEntry>();
  private totalBytes = 0;
  /** Records left alone at restore: never written over or deleted. */
  private readonly keptNames = new Set<string>();
  /** Damaged records found at restore: set aside at the next save of their path. */
  private readonly damagedNames = new Set<string>();
  private readonly skippedPaths = new Map<VaultSkipReason, Set<string>>();
  private restoreStarted = false;
  /** Until restore() succeeds, records from earlier sessions are unread and must not be written over. */
  private ready = false;

  constructor(config: VaultConfig, host: VaultHost) {
    this.config = config;
    this.host = host;
    this.maxFiles = config.maxFiles ?? DEFAULT_VAULT_MAX_FILES;
    this.maxTotalBytes = config.maxTotalBytes ?? DEFAULT_VAULT_MAX_TOTAL_BYTES;
  }

  skipped(): number {
    let count = 0;
    for (const paths of this.skippedPaths.values()) count += paths.size;
    return count;
  }

  /**
   * `SyncEngine.contentRecord` for an ignored, untracked file. `never` for what the excludes and the limits refuse. A
   * failed restore, a failed write and a kept record may be over at the next start, so they are `unrecorded`.
   */
  contentRecord(plainRel: string, plainHash: string): ContentRecord {
    // An entry's hash describes the record in place, also while its file is newer.
    if (this.index.get(plainRel)?.hash === plainHash) return 'recorded';
    if (isVaultExcluded(plainRel, this.config.excludes)) return 'never';
    const skippedAs = (reason: VaultSkipReason) => this.skippedPaths.get(reason)?.has(plainRel) === true;
    return skippedAs('too-large') || skippedAs('limit') ? 'never' : 'unrecorded';
  }

  /** The files it holds a record for. */
  paths(): Iterable<string> {
    return this.index.keys();
  }

  /** True if the index holds `plainRel` or anything under it. */
  indexes(plainRel: string): boolean {
    if (this.index.has(plainRel)) return true;
    for (const key of this.index.keys()) if (isUnder(key, plainRel)) return true;
    return false;
  }

  /** Brings the records for an ignored, untracked `plainRel` (file or folder) in line with the workspace. */
  async update(plainRel: string): Promise<void> {
    if (!this.ready) return;
    if (isVaultExcluded(plainRel, this.config.excludes)) return this.forget(plainRel, isAtOrUnder);
    if (await hasSymlinkAncestor(this.host.fs, this.host.workspaceRoot, plainRel)) return;
    this.host.check();
    const st = await this.lstat(this.wsAbs(plainRel));
    this.host.check();
    if (st?.isFile()) {
      await this.forget(plainRel, isUnder);
      return this.updateFile(plainRel, st);
    }
    if (!st?.isDirectory()) return this.forget(plainRel, isAtOrUnder);
    await this.remove(plainRel);
    const seen = new Set<string>();
    await this.walk(plainRel, seen);
    await this.forget(plainRel, (key, rel) => isUnder(key, rel) && !seen.has(key));
  }

  /** Drops index entries whose path no longer holds a vaultable regular file. */
  async prune(): Promise<void> {
    if (!this.ready) return;
    for (const rel of [...this.index.keys()]) {
      this.host.checkYield();
      await this.pruneOne(rel);
    }
  }

  async pruneOne(rel: string): Promise<void> {
    if (!(await this.stillBelongs(rel))) await this.remove(rel);
  }

  /** Runs `fn` with another host: the engine's own refuses everything once the engine has stopped. */
  async lent<T>(host: VaultHost, fn: () => Promise<T>): Promise<T> {
    const own = this.host;
    this.host = host;
    try {
      return await fn();
    } finally {
      this.host = own;
    }
  }

  /**
   * For `SyncEngine.sealIgnored`, which asks for one path after another: brings the record of a file in line with it, if
   * the file belongs here. The entries of a folder are returned and not gone into. Throws if the vault takes the file
   * and could not hold it.
   */
  async seal(rel: string): Promise<'belongs' | string[]> {
    if (isVaultExcluded(rel, this.config.excludes)) return [];
    if (await hasSymlinkAncestor(this.host.fs, this.host.workspaceRoot, rel)) return [];
    const st = await this.lstat(this.wsAbs(rel));
    if (st?.isDirectory()) return (await this.entriesOf(rel)).map((entry) => joinRel(rel, entry.name));
    if (!st?.isFile() || !(await this.host.belongs(rel))) return [];
    if (!this.ready && st.size <= this.config.maxBytes) throw new Error('the records of earlier sessions are unread');
    await this.updateFile(rel, st);
    return 'belongs';
  }

  async restore(opts: { destroyedVersions?: readonly number[] } = {}): Promise<VaultRestore> {
    if (this.restoreStarted) throw new Error('the vault has already been restored');
    this.restoreStarted = true;
    const destroyed = new Set(opts.destroyedVersions ?? []);
    const { fs } = this.host;
    await removeStaleTemps(fs, this.config.root);
    this.host.check();
    let names: string[];
    try {
      names = await fs.readdir(this.config.root);
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
      names = [];
    }
    this.host.check();
    const result: VaultRestore = { restored: 0, kept: 0, discarded: 0, missingVersions: [] };
    const missing = new Set<number>();
    for (const fileName of names.filter((name) => RECORD_NAME.test(name)).sort()) {
      this.host.check();
      let outcome: 'restored' | 'taken-over' | 'kept' | 'damaged' | 'discarded' | 'not-a-record';
      try {
        outcome = await this.restoreOne(fileName, missing, destroyed);
      } catch {
        this.host.check();
        outcome = 'kept';
      }
      if (outcome === 'restored') result.restored++;
      if (outcome === 'discarded') result.discarded++;
      if (outcome === 'kept' || outcome === 'damaged') {
        result.kept++;
        (outcome === 'kept' ? this.keptNames : this.damagedNames).add(fileName);
      }
    }
    result.missingVersions = [...missing].sort((a, b) => a - b);
    this.ready = true;
    return result;
  }

  private async restoreOne(
    fileName: string,
    missing: Set<number>,
    destroyed: ReadonlySet<number>,
  ): Promise<'restored' | 'taken-over' | 'kept' | 'damaged' | 'discarded' | 'not-a-record'> {
    const { fs, keys } = this.host;
    const recordAbs = join(this.config.root, fileName);
    const st = await this.lstat(recordAbs);
    this.host.check();
    if (!st?.isFile()) return 'not-a-record';
    if (st.size > this.config.maxBytes + RECORD_OVERHEAD_BYTES) return 'kept';
    const data = await fs.readFile(recordAbs);
    this.host.check();
    let opened;
    try {
      opened = openRecord({ kind: 'ignored', fileName, projectId: this.host.projectId, data, getKey: (v) => keys.get(v) });
    } catch (err) {
      if (err instanceof RecordError || err instanceof DecryptionError) return isDamaged(err, data) ? 'damaged' : 'kept';
      throw err;
    }
    if (opened.kind === 'missing-key') {
      if (destroyed.has(opened.version)) {
        await fs.unlink(recordAbs);
        this.host.check();
        return 'discarded';
      }
      missing.add(opened.version);
      return 'kept';
    }
    const { meta, content } = opened;
    const rel = meta.path;
    this.host.requireKey(keys.nameKey);
    if (meta.untitled || vaultFileName(keys.nameKey, rel) !== fileName) return 'kept';
    if (isVaultExcluded(rel, this.config.excludes) || content.length > this.config.maxBytes) return 'kept';
    if (this.index.size >= this.maxFiles || this.totalBytes + content.length > this.maxTotalBytes) return 'kept';
    if (await hasSymlinkAncestor(fs, this.host.workspaceRoot, rel)) return 'kept';
    this.host.check();
    const target = this.wsAbs(rel);
    const existing = await this.lstat(target);
    this.host.check();
    if ((existing !== undefined && !existing.isFile()) || !(await this.host.belongs(rel))) return 'kept';
    if (existing !== undefined) {
      // A new tmpfs holds only what came from the repo, and that does not belong here. So this workspace was in use
      // before this start (window reload, reconnect), or another program was quicker than this restore. Without a
      // look, the next update compares the contents. If they differ, nobody may have seen the record's: an earlier
      // start may have failed to open it. So it is set aside, not written over.
      this.setEntry(rel, {
        fileName,
        size: content.length,
        unseen: true,
        hash: sha256hex(content),
        version: opened.dekVersion,
      });
      return 'taken-over';
    }

    await fs.mkdir(dirname(target), { recursive: true });
    this.host.check();
    await atomicWrite(fs, target, content);
    this.host.check();
    const entry: VaultEntry = {
      fileName,
      size: content.length,
      hash: sha256hex(content),
      version: opened.dekVersion,
    };
    this.setEntry(rel, entry);

    const active = keys.active;
    if (opened.dekVersion !== active.version) {
      this.host.requireKey(active.key);
      try {
        const resealed = sealRecord({
          kind: 'ignored',
          fileName,
          projectId: this.host.projectId,
          dekVersion: active.version,
          key: active.key,
          meta: { path: rel },
          content,
        });
        await atomicWrite(fs, recordAbs, resealed, { flush: true });
        this.setEntry(rel, { ...entry, version: active.version });
      } catch {
        // The old record still opens; the next change reseals it.
        this.host.check();
      }
    }
    return 'restored';
  }

  private async updateFile(rel: string, st: Stats): Promise<void> {
    if (!isSafeRecordPath(rel)) return;
    if (st.size > this.config.maxBytes) {
      await this.remove(rel);
      return this.skip('too-large', rel);
    }
    const { fs, keys } = this.host;
    this.host.requireKey(keys.nameKey);
    const fileName = vaultFileName(keys.nameKey, rel);
    if (this.keptNames.has(fileName)) return this.skip('kept-record', rel);
    const entry = this.index.get(rel);
    // A record sealed under an older version is resealed even when the file did not change: once
    // that version is destroyed, the next start discards the record.
    const current = entry !== undefined && entry.version === keys.active.version;
    if (current && entry.look !== undefined && sameLook(entry.look, st)) return;
    const total = this.totalBytes - (entry?.size ?? 0) + st.size;
    if ((entry === undefined && this.index.size >= this.maxFiles) || total > this.maxTotalBytes) {
      await this.remove(rel);
      return this.skip('limit', rel);
    }
    const at = Date.now();
    const content = await fs.readFile(this.wsAbs(rel));
    this.host.check();
    const hash = sha256hex(content);
    const look = settledLook(st, hash, at);
    if (current && entry.hash === hash) {
      this.setEntry(rel, { fileName, size: st.size, look, hash, version: entry.version });
      return;
    }
    const { version, key } = keys.active;
    this.host.requireKey(key);
    const data = sealRecord({
      kind: 'ignored',
      fileName,
      projectId: this.host.projectId,
      dekVersion: version,
      key,
      meta: { path: rel },
      content,
    });
    const unseen = entry?.unseen === true && entry.hash !== hash;
    if (unseen || this.damagedNames.has(fileName)) {
      await this.setAside(fileName);
      // Set aside once, also if the write below fails and is tried again. Its hash still describes the record in place.
      if (entry !== undefined) this.setEntry(rel, { ...entry, unseen: undefined, look: undefined });
    }
    await atomicWrite(fs, join(this.config.root, fileName), data, { flush: true });
    this.host.check();
    this.setEntry(rel, { fileName, size: st.size, look, hash, version });
  }

  /**
   * Copies a record to another name in its folder before it is written over or deleted: a damaged one, which may still
   * open with another key, or a taken-over one whose contents differ from its file. A copy, not a rename: until the new
   * record is in place, a crash must leave the old one under the name a restore reads.
   */
  private async setAside(fileName: string): Promise<void> {
    const recordAbs = join(this.config.root, fileName);
    let data: Buffer | undefined;
    try {
      data = await this.host.fs.readFile(recordAbs);
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
    }
    this.host.check();
    if (data !== undefined) {
      const aside = `${recordAbs}${SET_ASIDE_SUFFIX}${randomBytes(8).toString('hex')}`;
      await atomicWrite(this.host.fs, aside, data, { flush: true });
      this.host.check();
    }
    this.damagedNames.delete(fileName);
  }

  /** The guarded fs does not block reads, so every entry checks for a stop. */
  private async walk(dir: string, seen: Set<string>): Promise<void> {
    for (const entry of await this.entriesOf(dir)) {
      this.host.checkYield();
      const rel = joinRel(dir, entry.name);
      if (isVaultExcluded(rel, this.config.excludes)) continue;
      if (entry.isDirectory()) {
        await this.walk(rel, seen);
      } else if (entry.isFile()) {
        const st = await this.lstat(this.wsAbs(rel));
        this.host.check();
        if (!st?.isFile()) continue;
        seen.add(rel);
        await this.updateFile(rel, st);
      }
    }
  }

  private async entriesOf(dir: string): Promise<Dirent[]> {
    let entries: Dirent[];
    try {
      entries = await this.host.fs.readdir(this.wsAbs(dir), { withFileTypes: true });
    } catch (err) {
      if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) return [];
      throw err;
    }
    this.host.check();
    return entries.filter((entry) => entry.name !== '.git' && !entry.name.startsWith(TEMP_PREFIX) && !entry.isSymbolicLink());
  }

  private async stillBelongs(rel: string): Promise<boolean> {
    if (isVaultExcluded(rel, this.config.excludes)) return false;
    if (await hasSymlinkAncestor(this.host.fs, this.host.workspaceRoot, rel)) return false;
    this.host.check();
    const st = await this.lstat(this.wsAbs(rel));
    this.host.check();
    if (!st?.isFile() || st.size > this.config.maxBytes) return false;
    return this.host.belongs(rel);
  }

  private async forget(plainRel: string, match: (key: string, rel: string) => boolean): Promise<void> {
    const matched: string[] = [];
    for (const key of this.index.keys()) if (match(key, plainRel)) matched.push(key);
    for (const key of matched) await this.remove(key);
  }

  private async remove(rel: string): Promise<void> {
    const entry = this.index.get(rel);
    if (entry === undefined) return;
    if (entry.unseen === true) {
      await this.setAside(entry.fileName);
      this.setEntry(rel, { ...entry, unseen: undefined });
    }
    try {
      await this.host.fs.unlink(join(this.config.root, entry.fileName));
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
    }
    this.host.check();
    this.index.delete(rel);
    this.totalBytes -= entry.size;
  }

  private setEntry(rel: string, entry: VaultEntry): void {
    this.totalBytes += entry.size - (this.index.get(rel)?.size ?? 0);
    this.index.set(rel, entry);
    this.host.held(rel, entry.hash);
  }

  private skip(reason: VaultSkipReason, rel: string): void {
    let paths = this.skippedPaths.get(reason);
    if (paths === undefined) {
      paths = new Set();
      this.skippedPaths.set(reason, paths);
    }
    if (paths.has(rel)) return;
    paths.add(rel);
    if (paths.size !== 1) return;
    try {
      this.config.onSkipped?.(reason, rel);
    } catch {
      // A failing listener must not stop the queue.
    }
  }

  private wsAbs(plainRel: string): string {
    return join(this.host.workspaceRoot, plainRel);
  }

  private async lstat(abs: string) {
    try {
      return await this.host.fs.lstat(abs);
    } catch (err) {
      if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) return undefined;
      throw err;
    }
  }
}
