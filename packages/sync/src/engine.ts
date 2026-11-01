import { dirname, join } from 'node:path';
import {
  DecryptionError,
  MAX_NAME_BYTES,
  NameTooLongError,
  decryptFile,
  decryptPath,
  encryptFile,
  encryptPath,
  isEncrypted,
  parseHeader,
} from '@sbuild/crypto';
import {
  TEMP_PREFIX,
  type SyncFs,
  atomicWrite,
  errorCode,
  isRetryable,
  isTempPath,
  nodeFs,
  pruneEmptyDirs,
  readCipherNonce,
  removeStaleTemps,
  sha256hex,
} from './fs-util.js';
import { IgnoreRules } from './ignore-rules.js';
import { type KeyRing, isZeroKey } from './keyring.js';

export type SyncIssueCode =
  | 'MALFORMED_NAME'
  | 'NOT_ENCRYPTED'
  | 'WRONG_PROJECT'
  | 'TAMPERED'
  | 'NAME_TOO_LONG'
  | 'INVALID_NAME'
  | 'UNSUPPORTED_ENTRY'
  | 'CONFLICT'
  | 'IO_ERROR'
  | 'KEYS_DISPOSED'
  | 'KEY_VERSION_UNAVAILABLE';

export interface SyncIssue {
  code: SyncIssueCode;
  /** Repo-side problems: the encrypted path only. */
  repoRel?: string;
  /** Workspace-side problems and CONFLICT only. Must not be sent to the UI extension. */
  plainRel?: string;
}

export interface SyncEngineOptions {
  repoRoot: string;
  workspaceRoot: string;
  projectId: string;
  keys: KeyRing;
  onIssue(issue: SyncIssue): void;
  fs?: SyncFs;
  retryDelaysMs?: number[];
  now?: () => Date;
}

/** The last state in which both sides agreed, per plaintext path. Never persisted. */
interface Entry {
  repoRel: string;
  plainHash: string;
  cipherNonce: string;
}

interface Job {
  key: string;
  run: () => Promise<void>;
}

type RepoContent = { plaintext: Buffer; nonce: string };

type RepoRead =
  | ({ kind: 'ok' } & RepoContent)
  | { kind: 'unavailable' }
  | { kind: 'missing-key'; version: number }
  | { kind: 'rejected'; code: 'NOT_ENCRYPTED' | 'WRONG_PROJECT' | 'TAMPERED' };

const GITIGNORE = '.gitignore';
const GITIGNORE_DEBOUNCE_MS = 2000;
const DEFAULT_RETRY_DELAYS_MS = [100, 400, 1600];
const MUTATING_METHODS = ['writeFile', 'rename', 'unlink', 'mkdir', 'rmdir'] as const;

/** Unwinds the current job once the engine is disposed or its keys are gone. */
class Stopped extends Error {}

const joinRel = (dir: string, name: string) => (dir === '' ? name : `${dir}/${name}`);
const isUnder = (path: string, dir: string) => dir === '' || path.startsWith(`${dir}/`);
const isAtOrUnder = (path: string, dir: string) => path === dir || isUnder(path, dir);
const childOf = (path: string, dir: string) => (dir === '' ? path : path.slice(dir.length + 1)).split('/')[0];
const lastSegment = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function neverSynced(rel: string): boolean {
  return rel.split('/').includes('.git') || lastSegment(rel).startsWith(TEMP_PREFIX);
}

function trimRel(rel: string): string {
  return rel === '.' ? '' : rel.replace(/^\.\//, '').replace(/\/+$/, '');
}

function conflictStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replace(/[-:]/g, '');
}

function truncateUtf8(text: string, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

export class SyncEngine {
  private readonly repoRoot: string;
  private readonly workspaceRoot: string;
  private readonly projectId: string;
  private readonly keys: KeyRing;
  private readonly onIssue: (issue: SyncIssue) => void;
  private readonly fs: SyncFs;
  private readonly retryDelaysMs: number[];
  private readonly now: () => Date;
  private readonly rules: IgnoreRules;

  private readonly state = new Map<string, Entry>();
  /** Conflict copies, synced regardless of ignore rules (with everything under them). */
  private readonly forced = new Set<string>();
  /** Ignored folders with nothing tracked under them. */
  private readonly ignoredDirs = new Set<string>();
  /** Key version → `w:<plainRel>` / `r:<repoRel>` waiting for that key. */
  private readonly pending = new Map<number, Set<string>>();
  private readonly unavailable = new Set<number>();

  private readonly queue: Job[] = [];
  private readonly queued = new Set<string>();
  private pump: Promise<void> | undefined;
  private idleWaiters: Array<() => void> = [];
  private readonly wakers = new Set<() => void>();
  private gitignoreTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set during initialLoad/fullRescan, which reload the ignore rules themselves. */
  private bulk = false;
  private rulesDirty = false;
  private disposed = false;
  private keysDisposed = false;
  private readonly counters = {
    repoWrites: 0,
    workspaceWrites: 0,
    repoDeletes: 0,
    workspaceDeletes: 0,
    conflicts: 0,
  };

  constructor(opts: SyncEngineOptions) {
    this.repoRoot = opts.repoRoot;
    this.workspaceRoot = opts.workspaceRoot;
    this.projectId = opts.projectId;
    this.keys = opts.keys;
    this.onIssue = opts.onIssue;
    this.fs = this.guard(opts.fs ?? nodeFs);
    this.retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.now = opts.now ?? (() => new Date());
    this.rules = new IgnoreRules(opts.workspaceRoot);
  }

  async initialLoad(): Promise<{ files: number }> {
    await this.runJob('!initial', async () => {
      this.bulk = true;
      try {
        await this.removeTemps();
        await this.reverseSafe('');
        await this.reloadRulesSafe();
      } finally {
        this.bulk = false;
      }
    });
    return { files: this.state.size };
  }

  enqueueWorkspace(plainRel: string): void {
    const rel = trimRel(plainRel);
    this.schedule(`w:${rel}`, () => this.forwardSafe(rel));
  }

  enqueueRepo(repoRel: string): void {
    const rel = trimRel(repoRel);
    this.schedule(`r:${rel}`, () => this.reverseSafe(rel));
  }

  async fullRescan(): Promise<void> {
    await this.runJob('!rescan', async () => {
      this.bulk = true;
      try {
        await this.removeTemps();
        await this.reverseSafe('');
        await this.reloadRulesSafe();
        await this.forwardSafe('');
      } finally {
        this.bulk = false;
      }
      if (this.rulesDirty) {
        await this.reloadRulesSafe();
        await this.forwardSafe('');
      }
    });
  }

  async addKey(version: number, key: Buffer): Promise<void> {
    this.keys.add(version, key);
    this.requeuePending(version);
    await this.idle();
  }

  async markUnavailable(version: number): Promise<void> {
    this.unavailable.add(version);
    this.requeuePending(version);
    await this.idle();
  }

  setActive(version: number): void {
    this.keys.setActive(version);
  }

  pendingVersions(): number[] {
    return [...this.pending]
      .filter(([version, items]) => items.size > 0 && !this.unavailable.has(version))
      .map(([version]) => version)
      .sort((a, b) => a - b);
  }

  stopped(): boolean {
    return this.halted;
  }

  idle(): Promise<void> {
    if (this.pump === undefined && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  stats(): {
    repoWrites: number;
    workspaceWrites: number;
    repoDeletes: number;
    workspaceDeletes: number;
    conflicts: number;
  } {
    return { ...this.counters };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.halt();
    await this.pump;
    this.flushIdle();
  }

  // ---- queue -------------------------------------------------------------------------------

  private get halted(): boolean {
    return this.disposed || this.keysDisposed;
  }

  private schedule(key: string, run: () => Promise<void>): void {
    if (this.halted || this.queued.has(key)) return;
    this.queued.add(key);
    this.queue.push({ key, run });
    if (this.pump === undefined) this.pump = this.drain();
  }

  private async runJob(key: string, run: () => Promise<void>): Promise<void> {
    this.schedule(key, run);
    await this.idle();
  }

  private async drain(): Promise<void> {
    // Let synchronous enqueues of the same path merge before the first job starts.
    await Promise.resolve();
    while (this.queue.length > 0 && !this.halted) {
      const job = this.queue.shift()!;
      this.queued.delete(job.key);
      try {
        await job.run();
      } catch {
        // Stopped, or a bug already reported as IO_ERROR by attempt().
      }
    }
    if (this.halted) this.halt();
    this.pump = undefined;
    this.flushIdle();
  }

  private halt(): void {
    this.queue.length = 0;
    this.queued.clear();
    clearTimeout(this.gitignoreTimer);
    this.gitignoreTimer = undefined;
    for (const wake of [...this.wakers]) wake();
  }

  private flushIdle(): void {
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.wakers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.wakers.add(wake);
    });
  }

  private guard(base: SyncFs): SyncFs {
    const guarded: SyncFs = { ...base };
    for (const method of MUTATING_METHODS) {
      const original = base[method] as (...args: unknown[]) => Promise<unknown>;
      (guarded as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        // Removing our own temp file is the one change still allowed after a stop.
        if (this.halted && !(method === 'unlink' && isTempPath(args[0]))) {
          return Promise.reject(new Stopped());
        }
        return original(...args);
      };
    }
    return guarded;
  }

  private check(): void {
    if (this.halted) throw new Stopped();
  }

  private requireKey(key: Buffer): void {
    if (!isZeroKey(key)) return;
    if (!this.keysDisposed) {
      this.keysDisposed = true;
      this.report({ code: 'KEYS_DISPOSED' });
    }
    throw new Stopped();
  }

  private report(issue: SyncIssue): void {
    try {
      this.onIssue(issue);
    } catch {
      // A failing listener must not stop the queue.
    }
  }

  private async attempt(onFailure: SyncIssue, fn: () => Promise<void>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await fn();
        return;
      } catch (err) {
        if (err instanceof Stopped || this.halted) throw new Stopped();
        if (!isRetryable(err) || attempt >= this.retryDelaysMs.length) {
          this.report(onFailure);
          return;
        }
      }
      await this.sleep(this.retryDelaysMs[attempt]);
      this.check();
    }
  }

  private forwardSafe(plainRel: string): Promise<void> {
    return this.attempt({ code: 'IO_ERROR', plainRel }, () => this.forward(plainRel));
  }

  private reverseSafe(repoRel: string): Promise<void> {
    return this.attempt({ code: 'IO_ERROR', repoRel }, () => this.reverse(repoRel));
  }

  private async removeTemps(): Promise<void> {
    await this.attempt({ code: 'IO_ERROR', repoRel: '' }, async () => {
      await removeStaleTemps(this.fs, this.repoRoot);
    });
    await this.attempt({ code: 'IO_ERROR', plainRel: '' }, async () => {
      await removeStaleTemps(this.fs, this.workspaceRoot);
    });
  }

  private reloadRulesSafe(): Promise<void> {
    return this.attempt({ code: 'IO_ERROR', plainRel: GITIGNORE }, async () => {
      await this.rules.reload();
      this.check();
      this.ignoredDirs.clear();
      this.rulesDirty = false;
    });
  }

  private noteChange(plainRel: string): void {
    if (lastSegment(plainRel) !== GITIGNORE) return;
    if (this.bulk) {
      this.rulesDirty = true;
      return;
    }
    clearTimeout(this.gitignoreTimer);
    this.gitignoreTimer = setTimeout(() => {
      this.gitignoreTimer = undefined;
      this.schedule('!gitignore', async () => {
        await this.reloadRulesSafe();
        await this.forwardSafe('');
      });
    }, GITIGNORE_DEBOUNCE_MS);
    this.gitignoreTimer.unref?.();
  }

  private requeuePending(version: number): void {
    const items = this.pending.get(version);
    this.pending.delete(version);
    for (const item of items ?? []) {
      if (item.startsWith('w:')) this.enqueueWorkspace(item.slice(2));
      else this.enqueueRepo(item.slice(2));
    }
  }

  private addPending(version: number, item: string): void {
    let items = this.pending.get(version);
    if (items === undefined) {
      items = new Set();
      this.pending.set(version, items);
    }
    items.add(item);
  }

  private dropPending(match: (item: string) => boolean): void {
    for (const items of this.pending.values()) {
      for (const item of items) if (match(item)) items.delete(item);
    }
  }

  private dropPendingItems(...items: string[]): void {
    this.dropPending((item) => items.includes(item));
  }

  private dropPendingUnder(prefix: 'w:' | 'r:', rel: string): void {
    this.dropPending((item) => item.startsWith(prefix) && isAtOrUnder(item.slice(prefix.length), rel));
  }

  // ---- helpers -----------------------------------------------------------------------------

  private wsAbs(plainRel: string): string {
    return plainRel === '' ? this.workspaceRoot : join(this.workspaceRoot, plainRel);
  }

  private repoAbs(repoRel: string): string {
    return repoRel === '' ? this.repoRoot : join(this.repoRoot, repoRel);
  }

  private async lstat(abs: string) {
    try {
      return await this.fs.lstat(abs);
    } catch (err) {
      if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) return undefined;
      throw err;
    }
  }

  private async nonceOf(repoRel: string): Promise<string | undefined> {
    const nonce = await readCipherNonce(this.fs, this.repoAbs(repoRel));
    this.check();
    return nonce;
  }

  /**
   * False (after reporting UNSUPPORTED_ENTRY) if an existing ancestor of `rel` is a symlink.
   * `lstat` and `open` follow ancestors, so a symlinked folder lets reads and writes escape `root`.
   */
  private async insideTree(
    rel: string,
    abs: (rel: string) => string,
    issue: SyncIssue,
  ): Promise<boolean> {
    const segments = rel.split('/');
    for (let i = 1; i < segments.length; i++) {
      const st = await this.lstat(abs(segments.slice(0, i).join('/')));
      this.check();
      if (st === undefined) return true;
      if (st.isSymbolicLink()) {
        this.report(issue);
        return false;
      }
    }
    return true;
  }

  private insideWorkspace(plainRel: string): Promise<boolean> {
    return this.insideTree(plainRel, (rel) => this.wsAbs(rel), { code: 'UNSUPPORTED_ENTRY', plainRel });
  }

  /** Same rule on the repo side: a pulled symlink directory must not swallow a save or a delete. */
  private insideRepo(repoRel: string): Promise<boolean> {
    return this.insideTree(repoRel, (rel) => this.repoAbs(rel), { code: 'UNSUPPORTED_ENTRY', repoRel });
  }

  private isForced(plainRel: string): boolean {
    for (const copy of this.forced) if (isAtOrUnder(plainRel, copy)) return true;
    return false;
  }

  private forgetIgnoredDirs(plainRel: string): void {
    for (const dir of this.ignoredDirs) {
      if (isAtOrUnder(plainRel, dir) || isUnder(dir, plainRel)) this.ignoredDirs.delete(dir);
    }
  }

  /**
   * `encryptPath`, after rejecting names it would silently rewrite (`\` → `/`, NFC). Reports the
   * problem only when `reportProblems` is set; ignored paths fail silently.
   */
  private encryptRel(plainRel: string, reportProblems: boolean): string | undefined {
    for (const segment of plainRel.split('/')) {
      if (segment.includes('\\') || segment.normalize('NFC') !== segment) {
        if (reportProblems) this.report({ code: 'INVALID_NAME', plainRel });
        return undefined;
      }
    }
    this.requireKey(this.keys.nameKey);
    try {
      return encryptPath(this.keys.nameKey, plainRel);
    } catch (err) {
      if (reportProblems) {
        this.report({ code: err instanceof NameTooLongError ? 'NAME_TOO_LONG' : 'INVALID_NAME', plainRel });
      }
      return undefined;
    }
  }

  private async isTracked(plainRel: string, isDir: boolean): Promise<boolean> {
    if (this.state.has(plainRel)) return true;
    if (isDir) {
      for (const key of this.state.keys()) if (isUnder(key, plainRel)) return true;
    }
    const repoRel = this.encryptRel(plainRel, false);
    if (repoRel === undefined) return false;
    const st = await this.lstat(this.repoAbs(repoRel));
    this.check();
    return st !== undefined;
  }

  /** Decided before touching `plainRel` itself, so bulk writes under e.g. node_modules stay cheap. */
  private async underIgnoredDir(plainRel: string): Promise<boolean> {
    const segments = plainRel.split('/');
    const ancestors = segments.slice(1).map((_, i) => segments.slice(0, i + 1).join('/'));
    if (ancestors.some((dir) => this.ignoredDirs.has(dir))) return true;
    for (const dir of ancestors) {
      if (!this.rules.isIgnored(dir, true) || (await this.isTracked(dir, true))) continue;
      this.ignoredDirs.add(dir);
      return true;
    }
    return false;
  }

  private async readRepo(repoRel: string, plainRel: string): Promise<RepoRead> {
    const data = await this.fs.readFile(this.repoAbs(repoRel));
    this.check();
    if (!isEncrypted(data)) return { kind: 'rejected', code: 'NOT_ENCRYPTED' };
    const header = parseHeader(data);
    if (header.projectId !== this.projectId) return { kind: 'rejected', code: 'WRONG_PROJECT' };
    if (this.unavailable.has(header.dekVersion)) return { kind: 'unavailable' };
    const key = this.keys.get(header.dekVersion);
    if (key === undefined) return { kind: 'missing-key', version: header.dekVersion };
    this.requireKey(key);
    try {
      const { plaintext } = decryptFile({
        data,
        relPath: plainRel,
        getKey: (projectId, version) => (projectId === this.projectId ? this.keys.get(version) : undefined),
      });
      return { kind: 'ok', plaintext, nonce: header.nonce.toString('hex') };
    } catch (err) {
      if (err instanceof DecryptionError) return { kind: 'rejected', code: 'TAMPERED' };
      throw err;
    }
  }

  private async writeRepo(plainRel: string, repoRel: string, plaintext: Buffer, plainHash: string): Promise<void> {
    const { version, key } = this.keys.active;
    this.requireKey(key);
    const data = encryptFile({ key, projectId: this.projectId, dekVersion: version, relPath: plainRel, plaintext });
    const abs = this.repoAbs(repoRel);
    await this.fs.mkdir(dirname(abs), { recursive: true });
    this.check();
    await atomicWrite(this.fs, abs, data);
    this.state.set(plainRel, { repoRel, plainHash, cipherNonce: parseHeader(data).nonce.toString('hex') });
    this.counters.repoWrites++;
    this.noteChange(plainRel);
  }

  private async writeWorkspace(plainRel: string, repoRel: string, content: RepoContent): Promise<void> {
    if (!(await this.insideWorkspace(plainRel))) return;
    const abs = this.wsAbs(plainRel);
    await this.fs.mkdir(dirname(abs), { recursive: true });
    this.check();
    await atomicWrite(this.fs, abs, content.plaintext);
    this.state.set(plainRel, { repoRel, plainHash: sha256hex(content.plaintext), cipherNonce: content.nonce });
    this.counters.workspaceWrites++;
    this.noteChange(plainRel);
  }

  // ---- conflicts ---------------------------------------------------------------------------

  private async conflictName(plainRel: string): Promise<string> {
    const slash = plainRel.lastIndexOf('/');
    const parent = slash < 0 ? '' : plainRel.slice(0, slash);
    const name = plainRel.slice(slash + 1);
    const stamp = conflictStamp(this.now());
    for (let n = 1; ; n++) {
      const suffix = `.sbuild-conflict-${stamp}${n === 1 ? '' : `-${n}`}`;
      const candidate = joinRel(parent, truncateUtf8(name, MAX_NAME_BYTES - Buffer.byteLength(suffix)) + suffix);
      const st = await this.lstat(this.wsAbs(candidate));
      this.check();
      if (st === undefined) return candidate;
    }
  }

  private finishConflict(plainRel: string, copy: string): void {
    this.counters.conflicts++;
    this.report({ code: 'CONFLICT', plainRel });
    this.enqueueWorkspace(copy);
  }

  /** Both sides hold a file that changed since the last sync: keep the workspace one as a copy. */
  private async fileConflict(
    plainRel: string,
    repoRel: string,
    workspaceData: Buffer,
    repo: RepoContent,
  ): Promise<void> {
    if (!(await this.insideWorkspace(plainRel))) return;
    const copy = await this.conflictName(plainRel);
    await atomicWrite(this.fs, this.wsAbs(copy), workspaceData);
    this.check();
    this.forced.add(copy);
    await this.writeWorkspace(plainRel, repoRel, repo);
    this.finishConflict(plainRel, copy);
  }

  /** File on one side, folder on the other: move the workspace entry away and expand the repo one. */
  private async kindConflict(
    plainRel: string,
    repoRel: string,
    repo: { dir: true } | ({ dir: false } & RepoContent),
  ): Promise<void> {
    if (!(await this.insideWorkspace(plainRel))) return;
    const copy = await this.conflictName(plainRel);
    await this.fs.rename(this.wsAbs(plainRel), this.wsAbs(copy));
    this.check();
    this.forced.add(copy);
    for (const key of [...this.state.keys()]) if (isAtOrUnder(key, plainRel)) this.state.delete(key);
    if (repo.dir) await this.reverseDir(repoRel, plainRel);
    else await this.writeWorkspace(plainRel, repoRel, repo);
    this.finishConflict(plainRel, copy);
  }

  // ---- workspace → repo --------------------------------------------------------------------

  private async forward(plainRel: string): Promise<void> {
    this.check();
    if (plainRel === '') return this.forwardDir('');
    if (neverSynced(plainRel)) return;
    const forced = this.isForced(plainRel);
    if (!forced && (await this.underIgnoredDir(plainRel))) return;
    if (!(await this.insideWorkspace(plainRel))) return;
    const st = await this.lstat(this.wsAbs(plainRel));
    this.check();
    if (st === undefined) return this.forwardMissing(plainRel);
    const isDir = st.isDirectory();
    if (!isDir && !st.isFile()) {
      this.report({ code: 'UNSUPPORTED_ENTRY', plainRel });
      return;
    }
    if (!forced && this.rules.isIgnored(plainRel, isDir) && !(await this.isTracked(plainRel, isDir))) {
      if (isDir) this.ignoredDirs.add(plainRel);
      return;
    }
    return isDir ? this.forwardDir(plainRel) : this.forwardFile(plainRel);
  }

  private async forwardFile(plainRel: string): Promise<void> {
    const data = await this.fs.readFile(this.wsAbs(plainRel));
    this.check();
    const hash = sha256hex(data);
    const entry = this.state.get(plainRel);
    if (entry?.plainHash === hash) return;
    const repoRel = this.encryptRel(plainRel, true);
    if (repoRel === undefined) return;
    if (!(await this.insideRepo(repoRel))) return;
    this.dropPendingItems(`w:${plainRel}`);
    const nonce = await this.nonceOf(repoRel);
    if (nonce === undefined) {
      const st = await this.lstat(this.repoAbs(repoRel));
      this.check();
      if (st?.isDirectory()) return this.kindConflict(plainRel, repoRel, { dir: true });
    } else if (entry === undefined || nonce !== entry.cipherNonce) {
      const repo = await this.readRepo(repoRel, plainRel);
      switch (repo.kind) {
        case 'missing-key':
          this.addPending(repo.version, `w:${plainRel}`);
          return;
        case 'rejected':
          this.report({ code: repo.code, repoRel });
          return;
        case 'unavailable':
          // Nobody can decrypt the repo copy any more; keep the edit (the old ciphertext stays in git history).
          await this.writeRepo(plainRel, repoRel, data, hash);
          this.report({ code: 'KEY_VERSION_UNAVAILABLE', repoRel });
          return;
        case 'ok':
          if (sha256hex(repo.plaintext) === hash) {
            this.state.set(plainRel, { repoRel, plainHash: hash, cipherNonce: repo.nonce });
            return;
          }
          return this.fileConflict(plainRel, repoRel, data, repo);
      }
    }
    await this.writeRepo(plainRel, repoRel, data, hash);
  }

  private async forwardDir(plainRel: string): Promise<void> {
    if (plainRel !== '') {
      const repoRel = this.encryptRel(plainRel, true);
      if (repoRel === undefined) return;
      if (!(await this.insideRepo(repoRel))) return;
      const repoAbs = this.repoAbs(repoRel);
      const st = await this.lstat(repoAbs);
      this.check();
      if (st !== undefined && !st.isDirectory()) {
        if (!st.isFile()) {
          this.report({ code: 'UNSUPPORTED_ENTRY', repoRel });
          return;
        }
        this.dropPendingItems(`w:${plainRel}`);
        const entry = this.state.get(plainRel);
        const nonce = await this.nonceOf(repoRel);
        if (entry !== undefined && nonce !== undefined && nonce === entry.cipherNonce) {
          // The workspace replaced a synced, unchanged file with a folder.
          await this.fs.unlink(repoAbs);
          this.check();
          this.state.delete(plainRel);
          this.counters.repoDeletes++;
        } else {
          const repo = await this.readRepo(repoRel, plainRel);
          switch (repo.kind) {
            case 'missing-key':
              this.addPending(repo.version, `w:${plainRel}`);
              return;
            case 'rejected':
              this.report({ code: repo.code, repoRel });
              return;
            case 'unavailable':
              await this.fs.unlink(repoAbs);
              this.check();
              this.report({ code: 'KEY_VERSION_UNAVAILABLE', repoRel });
              break;
            case 'ok':
              return this.kindConflict(plainRel, repoRel, { dir: false, ...repo });
          }
        }
      }
      await this.fs.mkdir(repoAbs, { recursive: true });
      this.check();
    }
    const names = await this.fs.readdir(this.wsAbs(plainRel));
    this.check();
    for (const name of names) await this.forwardSafe(joinRel(plainRel, name));
    const present = new Set(names);
    const vanished = new Set<string>();
    for (const key of this.state.keys()) {
      if (isUnder(key, plainRel) && !present.has(childOf(key, plainRel))) vanished.add(childOf(key, plainRel));
    }
    for (const name of vanished) await this.forwardSafe(joinRel(plainRel, name));
  }

  private async forwardMissing(plainRel: string): Promise<void> {
    this.dropPendingUnder('w:', plainRel);
    let touched = false;
    for (const [key, entry] of [...this.state]) {
      if (!isAtOrUnder(key, plainRel)) continue;
      touched = true;
      if (!(await this.insideRepo(entry.repoRel))) continue;
      const repoAbs = this.repoAbs(entry.repoRel);
      const nonce = await this.nonceOf(entry.repoRel);
      if (nonce === entry.cipherNonce) {
        await this.fs.unlink(repoAbs);
        this.check();
        this.state.delete(key);
        this.counters.repoDeletes++;
        await pruneEmptyDirs(this.fs, this.repoRoot, dirname(repoAbs));
        this.check();
        this.noteChange(key);
        continue;
      }
      this.state.delete(key);
      if (nonce !== undefined) {
        // The repo changed since the last sync (e.g. git pull): bring its content back.
        this.enqueueRepo(entry.repoRel);
      }
    }
    if (touched) return;
    const repoRel = this.encryptRel(plainRel, false);
    if (repoRel === undefined) return;
    if (!(await this.insideRepo(repoRel))) return;
    const st = await this.lstat(this.repoAbs(repoRel));
    this.check();
    if (st?.isDirectory()) await pruneEmptyDirs(this.fs, this.repoRoot, this.repoAbs(repoRel));
  }

  // ---- repo → workspace --------------------------------------------------------------------

  private async reverse(repoRel: string): Promise<void> {
    this.check();
    if (repoRel === '') return this.reverseDir('', '');
    if (neverSynced(repoRel)) return;
    if (!(await this.insideRepo(repoRel))) return;
    const st = await this.lstat(this.repoAbs(repoRel));
    this.check();
    if (st === undefined) return this.reverseMissing(repoRel);
    if (!st.isFile() && !st.isDirectory()) {
      this.report({ code: 'UNSUPPORTED_ENTRY', repoRel });
      return;
    }
    const plainRel = this.decryptRel(repoRel);
    if (plainRel === undefined) {
      this.report({ code: 'MALFORMED_NAME', repoRel });
      return;
    }
    // decryptPath accepts `.git` and `.sbtmp-` names, so the plaintext path needs the same rule.
    if (neverSynced(plainRel)) return;
    this.forgetIgnoredDirs(plainRel);
    return st.isDirectory() ? this.reverseDir(repoRel, plainRel) : this.reverseFile(repoRel, plainRel);
  }

  private decryptRel(repoRel: string): string | undefined {
    this.requireKey(this.keys.nameKey);
    try {
      return decryptPath(this.keys.nameKey, repoRel);
    } catch (err) {
      if (err instanceof DecryptionError) return undefined;
      throw err;
    }
  }

  private async reverseFile(repoRel: string, plainRel: string): Promise<void> {
    const entry = this.state.get(plainRel);
    const nonce = await this.nonceOf(repoRel);
    if (entry !== undefined && entry.repoRel === repoRel && nonce !== undefined && entry.cipherNonce === nonce) return;
    if (!(await this.insideWorkspace(plainRel))) return;
    const repo = await this.readRepo(repoRel, plainRel);
    this.dropPendingItems(`r:${repoRel}`);
    switch (repo.kind) {
      case 'rejected':
        this.report({ code: repo.code, repoRel });
        return;
      case 'unavailable':
        this.report({ code: 'KEY_VERSION_UNAVAILABLE', repoRel });
        return;
      case 'missing-key':
        this.addPending(repo.version, `r:${repoRel}`);
        return;
    }
    this.dropPendingItems(`w:${plainRel}`);
    const repoHash = sha256hex(repo.plaintext);
    const wsAbs = this.wsAbs(plainRel);
    const st = await this.lstat(wsAbs);
    this.check();
    if (st?.isDirectory()) return this.kindConflict(plainRel, repoRel, { dir: false, ...repo });
    if (st !== undefined && !st.isFile()) {
      this.report({ code: 'UNSUPPORTED_ENTRY', plainRel });
      return;
    }
    const wsData = st === undefined ? undefined : await this.fs.readFile(wsAbs);
    this.check();
    const wsHash = wsData === undefined ? undefined : sha256hex(wsData);
    if (wsHash === repoHash) {
      this.state.set(plainRel, { repoRel, plainHash: repoHash, cipherNonce: repo.nonce });
    } else if (wsData === undefined || (entry !== undefined && wsHash === entry.plainHash)) {
      await this.writeWorkspace(plainRel, repoRel, repo);
    } else {
      await this.fileConflict(plainRel, repoRel, wsData, repo);
    }
  }

  private async reverseDir(repoRel: string, plainRel: string): Promise<void> {
    if (repoRel !== '') {
      if (!(await this.insideWorkspace(plainRel))) return;
      const wsAbs = this.wsAbs(plainRel);
      const st = await this.lstat(wsAbs);
      this.check();
      if (st !== undefined && !st.isDirectory()) {
        if (!st.isFile()) {
          this.report({ code: 'UNSUPPORTED_ENTRY', plainRel });
          return;
        }
        const entry = this.state.get(plainRel);
        const unchanged = entry !== undefined && sha256hex(await this.fs.readFile(wsAbs)) === entry.plainHash;
        this.check();
        if (!unchanged) return this.kindConflict(plainRel, repoRel, { dir: true });
        // The repo replaced a synced file with a folder and the workspace copy is unedited.
        await this.fs.unlink(wsAbs);
        this.check();
        this.state.delete(plainRel);
        this.counters.workspaceDeletes++;
        this.noteChange(plainRel);
      }
      await this.fs.mkdir(wsAbs, { recursive: true });
      this.check();
    }
    const names = await this.fs.readdir(this.repoAbs(repoRel));
    this.check();
    for (const name of names) await this.reverseSafe(joinRel(repoRel, name));
    const present = new Set(names);
    const vanished = new Set<string>();
    for (const entry of this.state.values()) {
      if (isUnder(entry.repoRel, repoRel) && !present.has(childOf(entry.repoRel, repoRel))) {
        vanished.add(childOf(entry.repoRel, repoRel));
      }
    }
    for (const name of vanished) await this.reverseSafe(joinRel(repoRel, name));
  }

  private async reverseMissing(repoRel: string): Promise<void> {
    this.dropPendingUnder('r:', repoRel);
    const missingPlain = this.decryptRel(repoRel);
    if (missingPlain !== undefined) this.dropPendingUnder('w:', missingPlain);
    let touched = false;
    for (const [plainRel, entry] of [...this.state]) {
      if (!isAtOrUnder(entry.repoRel, repoRel)) continue;
      touched = true;
      if (!(await this.insideWorkspace(plainRel))) continue;
      const wsAbs = this.wsAbs(plainRel);
      const st = await this.lstat(wsAbs);
      this.check();
      if (st === undefined || !st.isFile()) {
        this.state.delete(plainRel);
        continue;
      }
      const wsHash = sha256hex(await this.fs.readFile(wsAbs));
      this.check();
      if (wsHash !== entry.plainHash) {
        // Edited since the last sync: write it back instead of deleting it.
        await this.forwardSafe(plainRel);
        continue;
      }
      await this.fs.unlink(wsAbs);
      this.check();
      this.state.delete(plainRel);
      this.counters.workspaceDeletes++;
      await pruneEmptyDirs(this.fs, this.workspaceRoot, dirname(wsAbs));
      this.check();
      this.noteChange(plainRel);
    }
    if (touched || missingPlain === undefined || neverSynced(missingPlain)) return;
    if (!(await this.insideWorkspace(missingPlain))) return;
    const st = await this.lstat(this.wsAbs(missingPlain));
    this.check();
    if (st?.isDirectory()) await pruneEmptyDirs(this.fs, this.workspaceRoot, this.wsAbs(missingPlain));
  }
}
