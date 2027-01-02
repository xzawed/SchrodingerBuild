import type { Dirent, Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DecryptionError,
  type NameCipher,
  NameTooLongError,
  decryptFile,
  encryptFile,
  isEncrypted,
  normalizeRelPath,
  parseHeader,
} from '@sbuild/crypto';
import { conflictFolderOriginal, draftCopyOriginal, freeCopyName } from './copy-name.js';
import {
  type Placing,
  type SyncFs,
  type UnreadableCode,
  atomicWrite,
  errorCode,
  headNonce,
  isRetryable,
  isTempPath,
  nodeFs,
  pruneEmptyDirs,
  readCipherNonce,
  readHead,
  removeStaleTemps,
  sha256hex,
  unreadableCode,
} from './fs-util.js';
import { IgnoreRules } from './ignore-rules.js';
import { type ImportResult, importTree } from './import.js';
import type { SavedBase } from './drafts.js';
import { type KeyRing, isZeroKey } from './keyring.js';
import { ByteBudget, READS_AT_ONCE, READ_BYTES_AT_ONCE, eachOf } from './parallel.js';
import { PathIndex } from './path-index.js';
import { type AheadFolder, RepoAhead } from './repo-ahead.js';
import { type RepoExpect, type RepoWrite, type RepoWriteResult, type RepoWriter, directRepoWriter } from './repo-writer.js';
import { InTurns } from './turns.js';
import { type RecordContent, SyncRecord, type SyncedFile } from './sync-record.js';
import { type Look, type Unwritten, UnwrittenScan, neverSynced, settledLook } from './unwritten.js';
import { type ContentRecord, IgnoredVault, type VaultConfig, type VaultHost, type VaultRestore } from './vault.js';

export type SyncIssueCode =
  | 'MALFORMED_NAME'
  | 'NOT_ENCRYPTED'
  | 'UNSUPPORTED_VERSION'
  | 'WRONG_PROJECT'
  | 'TAMPERED'
  | 'NAME_TOO_LONG'
  | 'INVALID_NAME'
  | 'UNSUPPORTED_ENTRY'
  | 'CONFLICT'
  | 'IO_ERROR'
  | 'KEYS_DISPOSED'
  | 'KEY_VERSION_UNAVAILABLE'
  /** The host refused a repo write (M7): the workspace file stays as it is. */
  | 'REPO_WRITE_REJECTED';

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
  /**
   * Every repo change goes through it. The default, a direct writer on the engine's guarded `fs`, is for tests: in the
   * container `/repo` is mounted read-only, and `ControllerDeps.createRepoWriter` is required.
   */
  repoWriter?: RepoWriter;
  retryDelaysMs?: number[];
  now?: () => Date;
  /** How long a write the repo does not show yet is remembered (M7 design 5.5). Default `UNCONFIRMED_TTL_MS`. */
  unconfirmedTtlMs?: number;
  /** When a path deferred for such a write is looked at again. Default `UNCONFIRMED_RECHECK_MS`. */
  unconfirmedRecheckMs?: number;
  /** Monotonic milliseconds for that memory. Default `performance.now`. */
  clock?: () => number;
  /**
   * Batches the repo writes of a full rescan and a rekey (M7 design 5.7): `put` and `mkdir`, at most `maxOps` writes
   * and `maxBytes` of `put` data per writer call. `maxOps` must not exceed the host's `MAX_REPO_OPS`. Default: none.
   */
  batch?: { maxOps: number; maxBytes: number };
  /**
   * A folder of the container's memory for the record of what was last synced (`SyncRecord`): the next engine of the
   * same workspace starts from it. Default: none, and every engine starts without one. It holds plaintext hashes, so
   * it must not be a folder of the host or a volume.
   */
  recordDir?: string;
  /** How long the queue is idle before the record is written. Default `RECORD_QUIET_MS`. */
  recordQuietMs?: number;
}

/** As long as the host call timeout, so a call that did not answer and lands late is still recognised. */
export const UNCONFIRMED_TTL_MS = 30_000;
/** M7 spike S2: host writes showed in the container within 5.1 ms (p99). */
export const UNCONFIRMED_RECHECK_MS = 250;
/** As the editor's auto-save delay: one write of the record for a burst of saves. */
export const RECORD_QUIET_MS = 1000;

export interface RepoRekeyResult {
  /** The active version the files were rewritten with (`keys.active.version` when the rekey started). */
  version: number;
  rewritten: number;
  /** Already at `version`. */
  current: number;
  /** Not rewritten because their version was marked unavailable; those versions, ascending. */
  unavailable: number;
  unavailableVersions: number[];
  /** Not rewritten because their header version is above `version`. */
  newer: number;
  /** Not rewritten because the nonce changed between the read and the write (e.g. host git). */
  changed: number;
  /** Not encrypted, another project, tampered, undecryptable name, missing key or write failure. */
  failed: number;
  missingVersions: number[];
  /** Entries that are not regular files or folders (symlinks etc.), and files named for a `.git` or `.sbtmp-` path. */
  skipped: number;
}

/** A git object's bytes, decrypted in memory for one plaintext path (`readGitObject`). */
export type GitObjectRead =
  | { kind: 'ok'; plaintext: Buffer; version: number }
  | { kind: 'missing-key'; version: number }
  | { kind: 'unavailable'; version: number }
  | { kind: 'rejected'; code: 'NOT_ENCRYPTED' | 'UNSUPPORTED_VERSION' | 'WRONG_PROJECT' | 'TAMPERED' }
  | { kind: 'stopped' };

/**
 * `writeMergeResult`: `stale` when the repo file is not the given worktree-side stage or the engine has not synced
 * it, `edited` when the workspace file changed since the last sync, `unsupported` when the paths do not belong together.
 */
export type MergeWriteOutcome = 'written' | 'stale' | 'edited' | 'unsupported';

/**
 * `settlePath`: `file` when the workspace file is the repo file's plaintext, `absent` when neither side has one,
 * `unsettled` otherwise (a folder or link, or a repo change the engine has not caught up with).
 */
export type SettleOutcome = 'file' | 'absent' | 'unsettled';

/** A long job (`rekeyRepo`, `importFrom`) ended or refused by `interruptLong()`. */
export class LongJobInterruptedError extends Error {
  constructor() {
    super('the long-running job was interrupted');
    this.name = 'LongJobInterruptedError';
  }
}

type RekeyOutcome =
  | { kind: 'rewritten' | 'current' | 'newer' | 'changed' | 'skipped' }
  /** The writer refused the write (already reported) or the session is ending: counted as failed. */
  | { kind: 'refused' }
  | { kind: 'unavailable' | 'missing-key'; version: number }
  | { kind: 'failed'; code: UnreadableCode | 'WRONG_PROJECT' | 'TAMPERED' | 'MALFORMED_NAME' | 'IO_ERROR' };

/**
 * The last state in which both sides agreed, per plaintext path. Kept outside this process only in the container's
 * memory, under the encrypted path (`SyncRecord`).
 */
type Entry = SyncedFile;

/** Where a conflict copy came from, to judge what lies below it. */
interface MovedEntry {
  original: string;
  /** For a folder: new paths of what was synced in it, or itself a conflict copy, and of the folders above those. */
  kept: ReadonlySet<string>;
}

interface Job {
  key: string;
  run: () => Promise<void>;
  /** Ends at its next entry when a flush is asked for (`checkYield`). */
  yields?: true;
  /** Not in one run with others (`forwardRun`): its write failed there, and it is retried by itself. */
  alone?: true;
}

type RepoContent = { plaintext: Buffer; nonce: string };

/** What the repo shows at a path: `absent`, `dir`, `nonce:<hex>`, `nonce:unreadable` or `other`. */
type RepoMark = string;

/** The record a remembered write brings once the repo shows it: a file's hash and nonce, or none (`plainHash` unset). */
interface MarkRecord {
  plainRel: string;
  plainHash?: string;
  nonce?: string;
}

/** What became of a write: `failed` also for `unanswered` (remembered first). */
type WriteOutcome = 'ok' | 'changed' | 'skipped' | 'failed';

/** A batched write and what its caller does once the result arrives (records, counters, requeue). */
interface BatchItem {
  w: RepoWrite;
  record?: MarkRecord;
  settle(outcome: WriteOutcome): void;
}

/**
 * A write the host took (`unconfirmed`) or that did not answer (`unanswered`) and the repo does not show yet
 * (M7 design 5.5). `afters` keeps every mark sent since `before`, in order: a retried write makes a new nonce and the
 * host applies at most one of them.
 */
interface Unconfirmed {
  before: RepoMark;
  afters: Array<{ mark: RepoMark; record?: MarkRecord; recorded: boolean }>;
  until: number;
}

type RepoRead =
  | ({ kind: 'ok' } & RepoContent)
  | { kind: 'unavailable'; nonce: string }
  | { kind: 'missing-key'; version: number }
  | { kind: 'rejected'; code: UnreadableCode | 'WRONG_PROJECT' | 'TAMPERED' };

const GITIGNORE = '.gitignore';
const GITIGNORE_DEBOUNCE_MS = 2000;
const DEFAULT_RETRY_DELAYS_MS = [100, 400, 1600];
const MUTATING_METHODS = ['writeFile', 'rename', 'link', 'unlink', 'mkdir', 'rmdir'] as const;

/** Unwinds the current job once the engine is disposed or its keys are gone. */
class Stopped extends Error {}

/** Unwinds a job that gives way to a flush: no failure, neither tried again nor reported. */
class Yielded extends Error {}

/** A caller of `flushWorkspace` stops waiting for the job this long before its deadline and goes on with the count itself. */
const FLUSH_COUNT_MS = 1_000;
/** What `cloneAbove` answers when it took rules. No string: that is a folder, and a folder can have any name. */
const NEW_RULES = Symbol('new rules');
/** What the count has found by then is written before it goes on. */
const FLUSH_SLICE_MS = 100;
/** The last flush does not wait longer than this for one answer of the host: a minimized window's takes 30 s and more. */
const HOST_SILENT_MS = 2_000;
const HOST_LOOK_MS = 50;
/** The first write of a run of saves does not wait longer than this for more: thousands of ignored paths may follow it. */
const BATCH_RUN_WAIT_MS = 100;

/** A rescan lets the queue have a turn after this many entries. */
const RESCAN_SLICE = 64;

/** With fewer files the walk goes one by one: nothing is gained there. */
const PARALLEL_FROM = +(process.env.PARALLEL_FROM ?? 32);

/** A walk over the whole repo and, in a rescan, the whole workspace. */
interface Walk {
  /** In turns with the rest of the queue (`fullRescan`), and not as one job. */
  turns?: InTurns;
  /** Since the last turn of the queue. */
  entries: number;
  /** Entries of the repo looked at so far. */
  looked: number;
  /** The repo folders the walk is in, the outermost first. */
  folders: AheadFolder[];
  ahead?: RepoAhead;
}

/** What `reverseDir` knows of the folder whose entries it goes through. */
interface WalkedFolder {
  plainRel: string;
  /** The workspace deleted it, and the forward direction has not seen that yet. */
  gone: boolean;
}

/** A `!flush` or `!last` job in the queue or under way; its callers wait for the same one. */
interface Flush {
  done: Promise<Unwritten | undefined>;
  finish(answer: Unwritten | undefined): void;
  /** Still in the queue. */
  waiting: boolean;
}

/** The tracked files; `onHeld` hears of every content the repo now holds, `record` and `onChange` of every change. */
class TrackedFiles extends Map<string, Entry> {
  /** What a tracked file held when it was last read (`unwritten`). */
  readonly looks = new Map<string, Look>();
  /** The tracked paths by folder, in the workspace and in the repo. */
  readonly inWorkspace = new PathIndex();
  readonly inRepo = new PathIndex();

  constructor(
    private readonly onHeld: (plainRel: string, plainHash: string) => void,
    private readonly onChange: (plainRel: string) => void,
    private readonly record: SyncRecord | undefined,
  ) {
    super();
  }

  override set(plainRel: string, entry: Entry): this {
    const old = this.get(plainRel);
    if (old === undefined) this.inWorkspace.add(plainRel);
    if (old?.repoRel !== entry.repoRel) {
      if (old !== undefined) this.inRepo.delete(old.repoRel);
      this.inRepo.add(entry.repoRel);
    }
    super.set(plainRel, entry);
    this.record?.set(entry);
    this.onHeld(plainRel, entry.plainHash);
    this.onChange(plainRel);
    return this;
  }

  override delete(plainRel: string): boolean {
    const entry = this.get(plainRel);
    if (entry !== undefined) {
      this.record?.forget(entry.repoRel);
      this.inWorkspace.delete(plainRel);
      this.inRepo.delete(entry.repoRel);
    }
    this.looks.delete(plainRel);
    const had = super.delete(plainRel);
    if (had) this.onChange(plainRel);
    return had;
  }

  /** `st` and `at` are from before the read, so a change since then shows in the file's times. */
  looked(plainRel: string, st: Stats, plainHash: string, at: number): void {
    const look = this.has(plainRel) ? settledLook(st, plainHash, at) : undefined;
    if (look === undefined) this.looks.delete(plainRel);
    else this.looks.set(plainRel, look);
  }
}

/** A repo write the writer answered `failed` (or could not confirm): retryable, so `retry` runs the path again. */
const repoWriteFailed = () => Object.assign(new Error('the repo write did not complete'), { code: 'EAGAIN' });

/** Deepest folder first, so pruning a child never races its parent's. */
const deepestFirst = (a: string, b: string) => b.split('/').length - a.split('/').length || (a < b ? -1 : a > b ? 1 : 0);

const stoppedError = () => new Error('the sync engine has stopped');

const joinRel = (dir: string, name: string) => (dir === '' ? name : `${dir}/${name}`);
const isUnder = (path: string, dir: string) => dir === '' || path.startsWith(`${dir}/`);
const isAtOrUnder = (path: string, dir: string) => path === dir || isUnder(path, dir);
const lastSegment = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const parentRel = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const nonceMark = (nonce: string): RepoMark => `nonce:${nonce}`;
/** Each new look needs another change by the host in a gap of microseconds. */
const REPO_MARK_ATTEMPTS = 10;

/** A path already in `normalizeRelPath` form: what `decryptPath` gives back, so nothing is rewritten before encrypting. */
function isCanonicalRel(rel: string): boolean {
  try {
    return normalizeRelPath(rel) === rel;
  } catch {
    return false;
  }
}

/** How many recorded paths are decrypted before other work of the process gets a turn. */
const RECORD_YIELD_EVERY = 500;

/** `decryptPath` for many paths: each folder's name is worked out once. `undefined` for a path that does not decrypt. */
function pathDecrypter(names: NameCipher): (repoRel: string) => string | undefined {
  const folders = new Map<string, string | undefined>([['', '']]);
  const decrypt = (repoRel: string): string | undefined => {
    const dir = parentRel(repoRel);
    if (!folders.has(dir)) folders.set(dir, decrypt(dir));
    const parent = folders.get(dir);
    if (parent === undefined) return undefined;
    try {
      return joinRel(parent, names.decryptName(parent, lastSegment(repoRel)));
    } catch (err) {
      if (err instanceof DecryptionError) return undefined;
      throw err;
    }
  };
  return decrypt;
}

/**
 * `rel` without one leading `./` and without trailing slashes; `.` is the root (`''`). One pass from the end, in time
 * linear in the length. Exported for its test.
 */
export function trimRel(rel: string): string {
  if (rel === '.') return '';
  const start = rel.startsWith('./') ? 2 : 0;
  let end = rel.length;
  while (end > start && rel[end - 1] === '/') end--;
  return rel.slice(start, end);
}

export class SyncEngine {
  private readonly repoRoot: string;
  private readonly workspaceRoot: string;
  private readonly projectId: string;
  private readonly keys: KeyRing;
  private readonly onIssue: (issue: SyncIssue) => void;
  /** Refuses changes once the engine has stopped. */
  private readonly fs: SyncFs;
  private readonly baseFs: SyncFs;
  private readonly repoWriter: RepoWriter;
  private readonly retryDelaysMs: number[];
  private readonly now: () => Date;
  private readonly rules: IgnoreRules;
  private readonly unconfirmedTtlMs: number;
  private readonly unconfirmedRecheckMs: number;
  private readonly clock: () => number;
  /** Keyed by repoRel. */
  private readonly unconfirmed = new Map<string, Unconfirmed>();
  /** `w:<plainRel>` / `r:<repoRel>` deferred while a write is unconfirmed; `halt()` clears them. */
  private readonly rechecks = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly batchLimits: { maxOps: number; maxBytes: number } | undefined;
  /** On while a full rescan or a rekey runs with `batch` (see `batched`). */
  private batching = false;
  private readonly batchItems: BatchItem[] = [];
  /** When the first of them was put there. */
  private batchSince = 0;
  /** While deletes go in batches: the repo folders the ones in this batch may leave empty. */
  private emptied: Set<string> | undefined;
  /** The writes of the writer call that runs now. */
  private inFlight: ReadonlyArray<Pick<BatchItem, 'w' | 'record'>> = [];
  private batchBytes = 0;

  private readonly state: TrackedFiles;
  /** What the next engine of this container starts from; undefined without `recordDir`. */
  private readonly record: SyncRecord | undefined;
  private readonly recordQuietMs: number;
  private recordTimer: ReturnType<typeof setTimeout> | undefined;
  /** What `contentRecord` was asked about, and whether the repo or the vault has held it then or since. */
  private readonly asked = new Map<string, boolean>();
  /**
   * Conflict copies, synced regardless of ignore rules. Below a copy only what was synced before stays synced
   * regardless, and the rules judge the rest, at its old path too (`isIgnored`).
   */
  private readonly forced = new Map<string, MovedEntry>();
  /** Ignored folders with nothing tracked under them. */
  private readonly ignoredDirs = new Set<string>();
  /** Key version → `w:<plainRel>` / `r:<repoRel>` waiting for that key. */
  private readonly pending = new Map<number, Set<string>>();
  /** Key versions `readGitObject` found missing; dropped once the key arrives or the version is unavailable. */
  private readonly wanted = new Set<number>();
  private readonly unavailable = new Set<number>();

  private readonly queue: Job[] = [];
  private readonly queued = new Set<string>();
  /** The job `drain` runs now. */
  private current: Job | undefined;
  /** Above 0 while the running job is between two steps that belong together. */
  private pinned = 0;
  private flush: Flush | undefined;
  private last: Flush | undefined;
  /** A last flush was asked for: no job that gives way is taken any more. */
  private ending = false;
  /** When the writes under way were sent. */
  private sendingSince: number | undefined;
  /** Sent by that job already, and not touched from outside since. */
  private readonly flushSent = new Set<string>();
  /** When the last of its callers has its answer. From then on the job sends no path twice, so that it comes to an end. */
  private flushUntil = 0;
  private pump: Promise<void> | undefined;
  private readonly scan: UnwrittenScan;
  private idleWaiters: Array<() => void> = [];
  private readonly wakers = new Set<() => void>();
  private gitignoreTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set during initialLoad/fullRescan, which reload the ignore rules themselves. */
  private bulk = false;
  /** The rescan under way, also while the queue has its turn. `again`: another one was asked for meanwhile. */
  private rescan: { cut: number; again: boolean } | undefined;
  private rulesDirty = false;
  /**
   * A .gitignore changed and its debounced reload has not run. The next other path forwarded reloads
   * the rules first, so a file created right after the change does not reach the repo under the old rules.
   */
  private rulesStale = false;
  private disposed = false;
  private keysDisposed = false;
  private vault: IgnoredVault | undefined;
  private exclusiveCount = 0;
  /** Long jobs from their call until they settle, queued or running. */
  private longRunning = 0;
  private longInterrupted = false;
  /** A flush raises it: a long job asked for under an older number ends. */
  private longCut = 0;
  /** `sealIgnored`, over all its calls. `checked`: the files whose record is as it should be. */
  private readonly seal = { todo: [] as string[], checked: new Set<string>(), missed: new Set<string>(), until: 0 };
  private sealing: Promise<boolean> | undefined;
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
    this.baseFs = opts.fs ?? nodeFs;
    this.fs = this.guard(this.baseFs);
    this.repoWriter = opts.repoWriter ?? directRepoWriter(this.fs, this.repoRoot);
    this.retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.now = opts.now ?? (() => new Date());
    this.rules = new IgnoreRules(opts.workspaceRoot);
    this.unconfirmedTtlMs = opts.unconfirmedTtlMs ?? UNCONFIRMED_TTL_MS;
    this.unconfirmedRecheckMs = opts.unconfirmedRecheckMs ?? UNCONFIRMED_RECHECK_MS;
    this.clock = opts.clock ?? (() => performance.now());
    this.record =
      opts.recordDir === undefined
        ? undefined
        : new SyncRecord({ dir: opts.recordDir, projectId: opts.projectId, workspaceRoot: opts.workspaceRoot });
    this.recordQuietMs = opts.recordQuietMs ?? RECORD_QUIET_MS;
    this.state = new TrackedFiles(
      (plainRel, plainHash) => this.noteHeld(plainRel, plainHash),
      (plainRel) => this.scan.recheck(plainRel),
      this.record,
    );
    if (opts.batch !== undefined) {
      const { maxOps, maxBytes } = opts.batch;
      if (!Number.isInteger(maxOps) || maxOps < 1 || !Number.isInteger(maxBytes) || maxBytes < 1) {
        throw new RangeError('batch limits must be positive integers');
      }
      this.batchLimits = { maxOps, maxBytes };
    }
    this.scan = new UnwrittenScan({
      fs: this.fs,
      workspaceRoot: this.workspaceRoot,
      neverSynced,
      record: (plainRel) => this.state.get(plainRel),
      recorded: () => this.state.keys(),
      exempt: () => this.exemptPaths(),
      isExempt: (plainRel) => this.isForced(plainRel) || this.waitsForKey(plainRel),
      movedFrom: (plainRel) => this.movedFrom(plainRel),
      waiting: () => this.waitingPaths(),
      sent: () => this.sentHashes(),
      looks: this.state.looks,
      stopped: () => this.halted,
    });
  }

  /**
   * For a start in a workspace that still has its files, before `initialLoad`: a saved file that did not reach the clone
   * (`DraftStore.savedBases`) is an edit of the text the clone has, if that is one of `bases`. Without the record both
   * would be new, and the file a conflict copy. What cannot be read is left to the load.
   */
  async adoptBases(files: readonly SavedBase[]): Promise<void> {
    await this.runJob('!bases', async () => {
      for (const file of files) await this.retry(() => this.adoptBase(file));
    });
  }

  private async adoptBase({ plainRel, bases }: SavedBase): Promise<void> {
    if (bases.length === 0 || !isCanonicalRel(plainRel) || neverSynced(plainRel)) return;
    const repoRel = this.encryptRel(plainRel, false);
    if (repoRel === undefined || !(await this.insideWorkspace(plainRel)) || !(await this.insideRepo(repoRel))) return;
    const inBoth = (await this.lstat(this.wsAbs(plainRel)))?.isFile() && (await this.lstat(this.repoAbs(repoRel)))?.isFile();
    this.check();
    if (!inBoth) return;
    const repo = await this.readRepo(repoRel, plainRel);
    if (repo.kind !== 'ok') return;
    const plainHash = sha256hex(repo.plaintext);
    if (bases.includes(plainHash)) this.setSynced(plainRel, { repoRel, plainHash, cipherNonce: repo.nonce });
  }

  async initialLoad(): Promise<{ files: number }> {
    await this.runJob('!initial', async () => {
      this.bulk = true;
      try {
        await this.takeRecord();
        await this.removeTemps();
        if (!(await this.fillEmpty())) await this.walkRepo({ entries: 0, looked: 0, folders: [] });
        await this.reloadRulesSafe();
      } finally {
        this.bulk = false;
      }
    });
    return { files: this.state.size };
  }

  /**
   * The first load into an empty workspace, several files at a time. Only what raises no question is done here; the rest
   * goes the way of any change of the repo, one by one and in the order of the walk. False: nothing was decided.
   */
  private async fillEmpty(): Promise<boolean> {
    if (this.state.size > 0 || this.forced.size > 0 || this.unconfirmed.size > 0) return false;
    if ((await this.fs.readdir(this.workspaceRoot).catch(() => ['?'])).length > 0) return false;
    this.check();
    const found: Array<{ repoRel: string; plainRel: string; kind: 'dir' | 'file' | 'left' }> = [];
    try {
      await this.listRepo('', '', found);
    } catch (err) {
      if (err instanceof Stopped || this.halted) throw new Stopped();
      return false;
    }
    if (found.filter((item) => item.kind === 'file').length <= PARALLEL_FROM) return false;
    for (const item of found) {
      if (item.kind !== 'dir') continue;
      await this.fs.mkdir(this.wsAbs(item.plainRel), { recursive: true }).catch(() => (item.kind = 'left'));
      this.check();
    }
    const budget = new ByteBudget(READ_BYTES_AT_ONCE);
    await eachOf(found.filter((item) => item.kind === 'file'), +(process.env.FILL_K ?? READS_AT_ONCE), async (item) => {
      item.kind = 'left';
      let bytes = 0;
      try {
        const st = await this.lstat(this.repoAbs(item.repoRel));
        this.check();
        if (!st?.isFile()) return;
        await budget.take(st.size);
        bytes = st.size;
        const repo = await this.readRepo(item.repoRel, item.plainRel);
        if (repo.kind !== 'ok') return;
        const ready = async (): Promise<boolean> => (await this.lstat(this.wsAbs(item.plainRel))) === undefined;
        if ((await this.writeWorkspace(item.plainRel, item.repoRel, repo, { ready })) === 'ok') item.kind = 'file';
      } catch (err) {
        if (err instanceof Stopped || this.halted) throw new Stopped();
      } finally {
        if (bytes > 0) budget.give(bytes);
      }
    });
    for (const item of found) if (item.kind === 'left') await this.reverseSafe(item.repoRel);
    return true;
  }

  /** Everything in the repo in the order of a walk; `left`: what is not a file or a folder with a name of this project. */
  private async listRepo(repoRel: string, plainRel: string, out: Array<{ repoRel: string; plainRel: string; kind: 'dir' | 'file' | 'left' }>): Promise<void> {
    type Node = { repoRel: string; plainRel: string; kind: 'dir' | 'file' | 'left'; below: Node[] };
    const top: Node = { repoRel, plainRel, kind: 'dir', below: [] };
    for (let level = [top]; level.length > 0; ) {
      await eachOf(level, READS_AT_ONCE, async (dir) => {
        const entries = await this.fs.readdir(this.repoAbs(dir.repoRel), { withFileTypes: true });
        this.check();
        for (const entry of entries) {
          const rel = joinRel(dir.repoRel, entry.name);
          if (neverSynced(rel)) continue;
          const plain = entry.isDirectory() || entry.isFile() ? this.decryptIn(dir.plainRel, entry.name) : undefined;
          if (plain !== undefined && neverSynced(plain)) continue;
          dir.below.push({ repoRel: rel, plainRel: plain ?? '', kind: plain === undefined ? 'left' : entry.isDirectory() ? 'dir' : 'file', below: [] });
        }
      });
      level = level.flatMap((dir) => dir.below.filter((node) => node.kind === 'dir'));
    }
    const flat = (node: Node): void => {
      for (const child of node.below) {
        out.push({ repoRel: child.repoRel, plainRel: child.plainRel, kind: child.kind });
        flat(child);
      }
    };
    flat(top);
  }

  /** The reverse direction for the whole repo, with the heads of the files read ahead. */
  private async walkRepo(walk: Walk): Promise<void> {
    try {
      await this.reverseSafe('', undefined, walk);
    } finally {
      await walk.ahead?.stop();
      walk.ahead = undefined;
    }
  }

  /** Before anything is compared: what the last engine of this container knew, then a record of this engine's own. */
  private async takeRecord(): Promise<void> {
    const record = this.record;
    if (record === undefined) return;
    const found = record.read();
    // On a failure the files are judged by their content. The old record goes in any case.
    if (found !== undefined) await this.retry(() => this.adoptRecord(found));
    this.check();
    record.begin();
  }

  /**
   * The state of the last engine, as if this one had synced it: a file that still has the recorded hash follows the
   * repo, one that is gone was deleted by the user, any other was edited. All of it or nothing. Files the ignore rules
   * keep out of the repo are never in it: the vault, which has records of its own, judges those as without this one.
   */
  private async adoptRecord(found: RecordContent): Promise<void> {
    this.requireKey(this.keys.nameKey);
    const decrypt = pathDecrypter(this.keys.names);
    let count = 0;
    const plainOf = async (repoRel: string): Promise<string | undefined> => {
      if (++count % RECORD_YIELD_EVERY === 0) {
        await new Promise((resolve) => setImmediate(resolve));
        this.check();
      }
      const plainRel = decrypt(repoRel);
      return plainRel === undefined || neverSynced(plainRel) ? undefined : plainRel;
    };
    const files: Array<[string, Entry]> = [];
    for (const entry of found.files) {
      const plainRel = await plainOf(entry.repoRel);
      if (plainRel === undefined) return;
      files.push([plainRel, entry]);
    }
    const moves: Array<[string, MovedEntry]> = [];
    for (const moved of found.moved) {
      const copy = await plainOf(moved.copy);
      const original = await plainOf(moved.original);
      if (copy === undefined || original === undefined) return;
      const kept = new Set<string>();
      for (const repoRel of moved.kept) {
        const plainRel = await plainOf(repoRel);
        if (plainRel === undefined) return;
        kept.add(plainRel);
      }
      moves.push([copy, { original, kept }]);
    }
    // Not one of them left is no workspace its user cleaned file by file: it is filled again, not emptied in the repo.
    if (!(await this.anyFile(files.map(([plainRel]) => plainRel)))) return;
    for (const [plainRel, entry] of files) {
      // From `adoptBases`: what the clone has now, which the last engine may have sent without knowing of it.
      if (this.state.has(plainRel)) continue;
      // Nobody can decrypt the repo's copy any more: without an entry the workspace's text replaces it.
      if (this.unavailable.size > 0 && (await this.unavailableAt(entry.repoRel))) continue;
      this.state.set(plainRel, entry);
    }
    for (const [copy, moved] of moves) this.keepForced(copy, moved);
  }

  private async anyFile(plainRels: readonly string[]): Promise<boolean> {
    for (const plainRel of plainRels) {
      const st = await this.lstat(this.wsAbs(plainRel));
      this.check();
      if (st?.isFile()) return true;
    }
    return false;
  }

  private async unavailableAt(repoRel: string): Promise<boolean> {
    const head = await readHead(this.fs, this.repoAbs(repoRel));
    this.check();
    return head !== undefined && isEncrypted(head) && this.unavailable.has(parseHeader(head).dekVersion);
  }

  /** Once the queue has been idle for a while. A queue that is busy again by then comes back here when it drains. */
  private saveRecordLater(): void {
    if (this.halted || this.recordTimer !== undefined || !this.record?.pending()) return;
    this.recordTimer = setTimeout(() => {
      this.recordTimer = undefined;
      if (!this.halted && this.pump === undefined) this.record?.save();
    }, this.recordQuietMs);
    this.recordTimer.unref?.();
  }

  enqueueWorkspace(plainRel: string): void {
    const rel = trimRel(plainRel);
    // Marked now, not when the job runs: a walk in progress has already compared the folders it
    // passed, and reloads the rules before its next path.
    if (lastSegment(rel) === GITIGNORE) this.rulesStale = true;
    if (performance.now() < this.flushUntil) this.flushSent.delete(rel);
    this.scheduleForward(rel, {});
  }

  /** For the engine's own repeats: a flush that has sent the path does not send it once more for these. */
  private enqueueAgain(rel: string): void {
    this.scheduleForward(rel, { alone: true });
  }

  private scheduleForward(rel: string, opts: { alone?: true }): void {
    // Also after a stop, when no job comes of it any more.
    this.scan.touch(rel);
    this.schedule(`w:${rel}`, () => this.forwardSafe(rel), { yields: true, ...opts });
  }

  enqueueRepo(repoRel: string): void {
    const rel = trimRel(repoRel);
    this.schedule(`r:${rel}`, () => this.reverseSafe(rel), { yields: true });
  }

  async fullRescan(): Promise<void> {
    if (this.rescan === undefined) return this.runJob('!rescan', () => this.rescanInTurns(), { yields: true });
    this.rescan.again = true;
    await this.idle();
  }

  private rescanInTurns(): Promise<void> {
    const rescan = (this.rescan = { cut: this.longCut, again: false });
    const over = (): void => {
      this.rescan = undefined;
      if (rescan.again) this.schedule('!rescan', () => this.rescanInTurns(), { yields: true });
    };
    const turns = new InTurns((self) => this.rescanAll(self));
    const turn = async (): Promise<void> => {
      // A flush came between: it and the next rescan do what is left.
      if (rescan.cut !== this.longCut) return over();
      let ended = true;
      try {
        ended = await turns.next();
      } finally {
        if (ended) over();
      }
      if (!ended) this.schedule('!rescan+', turn, { yields: true });
    };
    return turn();
  }

  /** Between two entries of a walk: the queue has its turn once it is due one. */
  private async between(walk: Walk | undefined): Promise<void> {
    this.checkYield();
    if (walk?.turns === undefined || ++walk.entries < RESCAN_SLICE || this.queue.length === 0) return;
    await this.flushBatch();
    await walk.ahead?.stop();
    walk.ahead = undefined;
    const { bulk, rulesDirty } = this;
    this.bulk = false;
    this.batching = false;
    this.rulesDirty = false;
    await walk.turns.pause();
    this.check();
    this.bulk = bulk;
    this.batching = this.batchLimits !== undefined;
    this.rulesDirty ||= rulesDirty;
    walk.entries = 0;
  }

  /** Whether the file is as it was last synced, going by what was read ahead. Anything else is for `reverse` to say. */
  private async sameAhead(walk: Walk, repoRel: string, dir: string): Promise<boolean> {
    if (++walk.looked <= PARALLEL_FROM || neverSynced(repoRel) || this.unconfirmed.has(repoRel) || this.batchHas(repoRel, false)) return false;
    walk.ahead ??= new RepoAhead(this.fs, this.repoRoot, walk.folders);
    const nonce = await walk.ahead.take(repoRel);
    this.check();
    if (nonce === undefined) return false;
    const plainRel = this.decryptIn(dir, lastSegment(repoRel));
    const entry = plainRel === undefined ? undefined : this.state.get(plainRel);
    if (plainRel === undefined || entry?.repoRel !== repoRel || entry.cipherNonce !== nonce) return false;
    this.forgetIgnoredDirs(plainRel);
    this.record?.agreed(repoRel);
    return true;
  }

  /** The body of `fullRescan`, run inside a job already (it never waits for the queue). */
  private async rescanAll(turns?: InTurns): Promise<void> {
    const walk: Walk = { ...(turns === undefined ? {} : { turns }), entries: 0, looked: 0, folders: [] };
    await this.batched(async () => {
      this.bulk = true;
      try {
        await this.removeTemps();
        await this.walkRepo(walk);
        await this.reloadRulesSafe();
        await this.forwardSafe('', false, walk);
      } finally {
        this.bulk = false;
      }
      // A .gitignore is never batched, so rulesDirty is already set here.
      if (this.rulesDirty) {
        await this.reloadRulesSafe();
        await this.forwardSafe('', false, walk);
      }
    });
    const vault = this.vault;
    if (vault !== undefined) await this.attempt({ code: 'IO_ERROR', plainRel: '' }, () => vault.prune());
  }

  /** Once, after initialLoad and before restoreVault. Until then the ignored-path hooks do nothing. */
  enableVault(config: VaultConfig): void {
    if (this.vault !== undefined) throw new Error('the vault is already enabled');
    if (!Number.isInteger(config.maxBytes) || config.maxBytes < 1) {
      throw new RangeError('maxBytes must be a positive integer');
    }
    this.vault = new IgnoredVault(config, {
      fs: this.fs,
      workspaceRoot: this.workspaceRoot,
      projectId: this.projectId,
      keys: this.keys,
      check: () => this.check(),
      checkYield: () => this.checkYield(),
      requireKey: (key) => this.requireKey(key),
      belongs: (plainRel) => this.belongsInVault(plainRel),
      held: (plainRel, plainHash) => this.noteHeld(plainRel, plainHash),
    });
  }

  /**
   * Inside the engine queue: reads the records and restores those whose path is ignored, untracked and absent.
   * An ignored, untracked file already at the path takes its record over; the next update compares the two.
   * Records of a `destroyedVersions` version whose key is not in the ring are deleted.
   */
  restoreVault(opts: { destroyedVersions?: readonly number[] } = {}): Promise<VaultRestore> {
    const vault = this.vault;
    if (vault === undefined) return Promise.reject(new Error('the vault is not enabled'));
    return this.runExclusive(() => vault.restore(opts));
  }

  /**
   * Inside the engine queue: rewrites every repo file of an older key version with the active version.
   * Writes repo files only; the workspace and the plaintext hashes stay as they are.
   */
  rekeyRepo(): Promise<RepoRekeyResult> {
    return this.longJob((checkLong) => this.runExclusive(() => this.rekeyAll(checkLong)));
  }

  /**
   * Inside the engine queue: `importTree` into this engine's workspace with its guarded fs and checks, then a
   * full rescan writes the files to the repo. Interrupted, it throws without the rescan. Resolves once the queue
   * is idle, so the writes the rescan requeued are done or reported.
   */
  importFrom(sourceRoot: string): Promise<ImportResult> {
    return this.longJob(async (checkLong) => {
      const result = await this.runExclusive(async () => {
        const copied = await importTree({
          sourceRoot,
          workspaceRoot: this.workspaceRoot,
          repoRoot: this.repoRoot,
          fs: this.fs,
          check: checkLong,
        });
        // An interrupt during the last file's write finds no later entry to stop at.
        checkLong();
        // In the same job, before the jobs the editor's file watcher queued for each copied entry: run on their own,
        // each would send its write alone instead of in the rescan's batches (M7 design 5.7, R5). They find their
        // records up to date afterwards.
        await this.rescanAll();
        return copied;
      });
      // Outside the exclusive job (it must not wait for the queue): the watcher's jobs, and a write the rescan
      // requeued after a failed or unanswered result.
      await this.idle();
      if (this.halted) throw stoppedError();
      return result;
    });
  }

  /**
   * Ends a running long job at its next entry and refuses later ones. Irreversible (for the end of a session); a flush
   * ends only those asked for before it.
   */
  interruptLong(): void {
    this.longInterrupted = true;
  }

  /**
   * Runs `fn` as one job in the engine queue, never alongside another job. Rejects if the engine
   * has stopped or drops the job. `fn` must not wait for the queue (e.g. `idle()`, `fullRescan()`).
   */
  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.halted) throw stoppedError();
    let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
    let done!: () => void;
    const finished = new Promise<void>((resolve) => (done = resolve));
    this.schedule(`!exclusive:${++this.exclusiveCount}`, async () => {
      try {
        outcome = { ok: true, value: await fn() };
      } catch (error) {
        outcome = { ok: false, error: error instanceof Stopped ? stoppedError() : error };
      } finally {
        done();
      }
    });
    await Promise.race([finished, this.idle()]);
    if (outcome === undefined) throw stoppedError();
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  /**
   * Whether `plainRel` matches the ignore rules (itself or a parent folder, or a draft copy of an
   * ignored file). Tracked state is deliberately not checked. Enqueues nothing, so it is safe in runExclusive.
   */
  async isIgnoredPath(plainRel: string): Promise<boolean> {
    const rel = trimRel(plainRel);
    if (rel === '') return false;
    return this.isIgnored(rel, true) || this.ignoredAsFile(rel);
  }

  /**
   * Whether the content with `plainHash` (sha256 hex) at `plainRel` outlives the workspace. `recorded`: the repo or
   * the vault holds it for that path, or has since this was first asked: the file may have been edited again by now.
   * `never`: neither takes such a file (an ignored one while the vault is off, or that it excludes or has no room for;
   * a temp name of the engine; a name that cannot be encrypted). `unrecorded`: not yet, its write failed, or the file has
   * other content. Does not wait for the queue, so it is safe in runExclusive.
   */
  async contentRecord(plainRel: string, plainHash: string): Promise<ContentRecord> {
    const asked = `${plainRel}\0${plainHash}`;
    if (this.state.get(plainRel)?.plainHash === plainHash) this.asked.set(asked, true);
    if (this.asked.get(asked) === true) return 'recorded';
    if (neverSynced(plainRel)) return 'never';
    const answer = (await this.belongsInVault(plainRel))
      ? (this.vault?.contentRecord(plainRel, plainHash) ?? 'never')
      : this.encryptRel(plainRel, false) === undefined
        ? 'never'
        : 'unrecorded';
    if (answer !== 'never') this.asked.set(asked, answer === 'recorded');
    return answer;
  }

  private noteHeld(plainRel: string, plainHash: string): void {
    const asked = `${plainRel}\0${plainHash}`;
    if (this.asked.has(asked)) this.asked.set(asked, true);
  }

  /**
   * After `dispose()` only (rejects before): brings the vault up to date with the ignored files `unwritten` finds, then
   * prunes it, without the queue and the host. `missed`: files the vault takes but does not hold now. `complete: false`:
   * the count or this pass is not done, and the next call goes on. With zeroed keys it writes nothing.
   */
  async sealIgnored(opts: { timeoutMs: number }): Promise<{ missed: number; complete: boolean }> {
    if (!this.disposed) throw new Error('the engine is still running');
    const { vault, seal } = this;
    if (vault === undefined) return { missed: 0, complete: true };
    const end = performance.now() + opts.timeoutMs;
    // One pass at a time: a write that takes longer than its call is still at work on the vault.
    seal.until = this.sealing === undefined ? end : Math.max(seal.until, end);
    this.sealing ??= this.sealAll(vault).finally(() => (this.sealing = undefined));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => (timer = setTimeout(resolve, opts.timeoutMs, false)));
    try {
      const complete = await Promise.race([this.sealing, late]);
      return { missed: seal.missed.size, complete };
    } finally {
      clearTimeout(timer);
    }
  }

  /** True once all is done. The time is looked at between two files, so every call gets on. */
  private async sealAll(vault: IgnoredVault): Promise<boolean> {
    // The job the stop has ended may have been at work on the vault.
    await this.pump;
    const zeroed = (): boolean => isZeroKey(this.keys.nameKey) || isZeroKey(this.keys.active.key);
    const check = (): void => {
      if (zeroed()) throw new Stopped();
    };
    const host: VaultHost = {
      fs: this.baseFs,
      workspaceRoot: this.workspaceRoot,
      projectId: this.projectId,
      keys: this.keys,
      check,
      checkYield: check,
      requireKey: check,
      // Without a look at the repo: of a file that only the host has put there, no conflict copy was made, and the record
      // is all that holds the text of this workspace.
      belongs: async (plainRel) => !neverSynced(plainRel) && !this.state.has(plainRel) && (await this.scan.leftOut(plainRel, false)),
      held: (plainRel, plainHash) => this.noteHeld(plainRel, plainHash),
    };
    const { todo, checked, missed } = this.seal;
    let again = false;
    let old: string[] | undefined;
    const stuck: string[] = [];
    return vault.lent(host, async () => {
      do {
        if (zeroed()) return false;
        todo.push(...this.scan.takeLeft());
        const rel = todo.pop();
        if (rel !== undefined) {
          try {
            const seen = await vault.seal(rel);
            if (seen === 'belongs') {
              checked.add(rel);
            } else {
              todo.push(...seen);
              // Gone since it was counted, and maybe after the prune list was made.
              old?.push(rel);
            }
            missed.delete(rel);
          } catch {
            if (zeroed()) todo.push(rel);
            else missed.add(rel);
          }
          continue;
        }
        if (!this.scan.settled) {
          await this.scan.count({ timeoutMs: FLUSH_SLICE_MS, goOn: true });
          // What is ignored is not known.
          if (this.scan.blocked) return false;
          continue;
        }
        old ??= [...vault.paths()].filter((path) => !checked.has(path) && !missed.has(path));
        const path = old.pop();
        if (path !== undefined) {
          try {
            await vault.pruneOne(path);
            checked.add(path);
          } catch {
            stuck.push(path);
          }
          continue;
        }
        if ((missed.size === 0 && stuck.length === 0) || again) return true;
        // Another program may have had the file open. A record that stays brings back a file the user deleted.
        again = true;
        await this.sleep(this.retryDelaysMs[0] ?? 0);
        todo.push(...missed);
        old.push(...stuck.splice(0));
      } while (performance.now() < this.seal.until);
      return false;
    });
  }

  /** Paths not vaulted this session, summed over the reasons. */
  vaultSkipped(): number {
    return this.vault?.skipped() ?? 0;
  }

  /**
   * Waits for the queue to drain, except during a long job, which would hold up key delivery. A version marked
   * unavailable before is readable from here on: a full rescan brings its files.
   */
  async addKey(version: number, key: Buffer): Promise<void> {
    this.keys.add(version, key);
    this.unavailable.delete(version);
    this.wanted.delete(version);
    this.requeuePending(version);
    if (this.longRunning === 0) await this.idle();
  }

  async markUnavailable(version: number): Promise<void> {
    this.unavailable.add(version);
    this.wanted.delete(version);
    this.requeuePending(version);
    if (this.longRunning === 0) await this.idle();
  }

  setActive(version: number): void {
    this.keys.setActive(version);
  }

  /** Versions that queued paths or `readGitObject` wait for, ascending; unavailable versions are left out. */
  pendingVersions(): number[] {
    const versions = new Set(this.wanted);
    for (const [version, items] of this.pending) if (items.size > 0) versions.add(version);
    return [...versions].filter((version) => !this.unavailable.has(version)).sort((a, b) => a - b);
  }

  // ---- git ---------------------------------------------------------------------------------

  /**
   * Decrypts a git object's bytes in memory for `plainRel`, with `readRepo`'s checks in its order: ciphertext,
   * project, unavailable version, key ring, then the file's AEAD with the header and `plainRel` as the AAD.
   * Synchronous: reads no file and does not wait for the queue. A missing key's version joins `pendingVersions()`.
   */
  readGitObject(data: Buffer, plainRel: string): GitObjectRead {
    if (this.halted) return { kind: 'stopped' };
    if (!isEncrypted(data)) return { kind: 'rejected', code: unreadableCode(data) };
    const header = parseHeader(data);
    if (header.projectId !== this.projectId) return { kind: 'rejected', code: 'WRONG_PROJECT' };
    const version = header.dekVersion;
    if (this.unavailable.has(version)) return { kind: 'unavailable', version };
    const key = this.keys.get(version);
    if (key === undefined) {
      this.wanted.add(version);
      return { kind: 'missing-key', version };
    }
    try {
      // Without this, a zeroed key would fail as a DecryptionError and read as TAMPERED.
      this.requireKey(key);
      const { plaintext } = decryptFile({
        data,
        relPath: plainRel,
        getKey: (projectId, v) => (projectId === this.projectId ? this.keys.get(v) : undefined),
      });
      return { kind: 'ok', plaintext, version };
    } catch (err) {
      if (err instanceof Stopped) return { kind: 'stopped' };
      if (err instanceof DecryptionError) return { kind: 'rejected', code: 'TAMPERED' };
      throw err;
    }
  }

  /**
   * The plaintext path of an encrypted repo path. `undefined` when it does not decrypt, when it names a `.git` path
   * or an engine temp file, or once the engine has stopped (its name key may be zeroed); never throws for those.
   */
  decryptRepoPath(repoRel: string): string | undefined {
    if (this.halted) return undefined;
    let plainRel: string | undefined;
    try {
      plainRel = this.decryptRel(repoRel);
    } catch (err) {
      if (err instanceof Stopped) return undefined;
      throw err;
    }
    return plainRel === undefined || neverSynced(plainRel) ? undefined : plainRel;
  }

  /**
   * The encrypted repo path of a plaintext path: the inverse of `decryptRepoPath`. `undefined` for a path that is not
   * in `normalizeRelPath` form (`\`, not NFC, an empty or `.` segment, a trailing `/`: `encryptPath` would rewrite it,
   * so the checks below would see another path than the one encrypted), a path the engine would not sync (a `.git`
   * path, an engine temp file), a path `encryptPath` refuses, or once the engine has stopped (its name key may be
   * zeroed); never throws for those.
   */
  encryptRepoPath(plainRel: string): string | undefined {
    if (this.halted || !isCanonicalRel(plainRel) || neverSynced(plainRel)) return undefined;
    try {
      return this.encryptRel(plainRel, false);
    } catch (err) {
      if (err instanceof Stopped) return undefined;
      throw err;
    }
  }

  /**
   * Inside the engine queue: writes a merge result (conflict markers included) to the workspace, then the repo.
   * Only while the repo file is still `baseCipher`, the worktree-side stage the caller merged against, and the
   * workspace file is what the engine last synced. Refuses instead of making a conflict copy; I/O errors are thrown.
   */
  writeMergeResult(p: {
    plainRel: string;
    repoRel: string;
    baseCipher: Buffer;
    text: Buffer;
  }): Promise<MergeWriteOutcome> {
    return this.runExclusive(() => this.mergeWrite(p.plainRel, p.repoRel, p.baseCipher, p.text));
  }

  /**
   * Inside the engine queue: brings the repo to the workspace for one path (after "mark resolved" or "delete"),
   * but only when the engine has caught up with the repo file; it never makes a conflict copy. `deleteWorkspace`
   * deletes the workspace file in the same job, after that check. I/O errors are thrown.
   */
  settlePath(p: { plainRel: string; repoRel: string; deleteWorkspace?: boolean }): Promise<SettleOutcome> {
    return this.runExclusive(() => this.settle(p.plainRel, p.repoRel, p.deleteWorkspace === true));
  }

  stopped(): boolean {
    return this.halted;
  }

  /**
   * The workspace files the clone does not hold as they are, and the tracked ones that are gone; also on a stopped
   * engine and with zeroed keys. Beside the queue: it waits for no job and changes nothing. Once the time is up it
   * answers `complete: false`, and the next call goes on where it stopped; it starts over with `fresh` or after a
   * complete count.
   *
   * A file whose size and times are those of its last read is not read again. Only writes through a shared memory map
   * get past that: on a tmpfs the first one to a page changes the times, a later one does not. The rescan reads it.
   */
  unwritten(opts: { timeoutMs: number; fresh?: true }): Promise<Unwritten> {
    return this.scan.count(opts);
  }

  /**
   * Brings the clone to the workspace: writes what `unwritten` finds, and answers with what is left. Never rejects. The
   * clone is not walked. The job goes first in the queue, and a rescan or the work of a single path ends at its next
   * entry for it. `timeoutMs` bounds the answer and not the job: a write the host is silent about stays under way, and
   * the next call waits for the same job. On a stopped engine it only counts.
   *
   * `last`: the session ends, and `dispose()` comes next. The jobs that give way are dropped and none is taken any more;
   * it goes behind the others, which a user waits for (a merge). It tries again until nothing is left or the time is up,
   * and does not wait for a host that is silent.
   */
  async flushWorkspace(opts: { timeoutMs: number; last?: true }): Promise<Unwritten> {
    if (this.halted) return this.unwritten({ timeoutMs: opts.timeoutMs });
    this.longCut++;
    const end = performance.now() + opts.timeoutMs;
    this.flushUntil = Math.max(this.flushUntil, end);
    const job = opts.last ? this.askLast() : this.askFlush();
    const answer = await this.answerOf(job, Math.max(opts.timeoutMs - FLUSH_COUNT_MS, opts.timeoutMs / 2), opts.last);
    return answer ?? this.scan.count({ timeoutMs: Math.min(Math.max(1, end - performance.now()), FLUSH_COUNT_MS), goOn: true });
  }

  /** What `job` comes to; undefined after `ms` and, for the last one, once the host was silent for `HOST_SILENT_MS`. */
  private answerOf(job: Promise<Unwritten | undefined>, ms: number, last?: true): Promise<Unwritten | undefined> {
    const asked = performance.now();
    return new Promise((resolve) => {
      const finish = (answer: Unwritten | undefined): void => {
        clearTimeout(timer);
        clearInterval(looks);
        resolve(answer);
      };
      const timer = setTimeout(finish, ms, undefined);
      const look = (): void => {
        if (this.sendingSince !== undefined && performance.now() - Math.max(asked, this.sendingSince) >= HOST_SILENT_MS) finish(undefined);
      };
      const looks = last ? setInterval(look, HOST_LOOK_MS) : undefined;
      void job.then(finish);
    });
  }

  private askFlush(): Promise<Unwritten | undefined> {
    if (this.flush !== undefined) {
      // What was saved since is written too. Without an event it is seen if the count had been complete.
      if (!this.flush.waiting) {
        this.flushSent.clear();
        this.scan.againIfWhole();
      }
      return this.flush.done;
    }
    this.flush = this.startFlush('!flush', () => this.flushAll(), () => (this.flush = undefined));
    return this.flush.done;
  }

  private askLast(): Promise<Unwritten | undefined> {
    if (this.last !== undefined) return this.last.done;
    this.ending = true;
    clearTimeout(this.gitignoreTimer);
    this.gitignoreTimer = undefined;
    for (const rel of this.waitingPaths()) this.scan.touch(rel);
    for (const job of this.queue.splice(0)) {
      if (job.yields === true) this.queued.delete(job.key);
      else this.queue.push(job);
    }
    const rounds = async (): Promise<Unwritten> => {
      for (let round = 0; ; round++) {
        const answer = await this.flushAll();
        const left = answer.files.length + answer.deleted.length > 0 || !answer.complete;
        const delay = this.retryDelaysMs[Math.min(round, this.retryDelaysMs.length - 1)];
        if (!left || delay === undefined || performance.now() + delay >= this.flushUntil) return answer;
        await this.sleep(delay);
        this.check();
      }
    };
    this.last = this.startFlush('!last', rounds, () => undefined);
    return this.last.done;
  }

  private startFlush(key: '!flush' | '!last', work: () => Promise<Unwritten>, over: () => void): Flush {
    let resolve!: (answer: Unwritten | undefined) => void;
    const done = new Promise<Unwritten | undefined>((r) => (resolve = r));
    const finish = (answer: Unwritten | undefined): void => {
      flush.waiting = false;
      over();
      resolve(answer);
    };
    const flush: Flush = { done, finish, waiting: true };
    const run = async (): Promise<void> => {
      flush.waiting = false;
      let answer: Unwritten | undefined;
      try {
        answer = await work();
      } finally {
        finish(answer);
      }
    };
    this.schedule(key, run, key === '!flush' ? { front: true } : {});
    // A job that waits before a retry gives way now.
    if (this.current?.yields === true) for (const wake of [...this.wakers]) wake();
    return flush;
  }

  /** The body of the `!flush` job. The count leads: only what it finds is sent, and it finds on while that is written. */
  private async flushAll(): Promise<Unwritten> {
    this.flushSent.clear();
    this.scan.again();
    this.scan.hold();
    this.bulk = true;
    try {
      const seen = { folders: new Set<string>(), rules: new Set<string>() };
      return await this.batched(async () => {
        await this.takeRules(seen.rules);
        if (this.batchLimits !== undefined) this.emptied = new Set();
        sending: for (;;) {
          const count = await this.scan.count({ timeoutMs: FLUSH_SLICE_MS, goOn: true });
          this.check();
          // What is gone first: its place may be wanted. Rules before anything they judge.
          const found = [...count.deleted, ...count.files.map((file) => file.plainRel)].filter((rel) => !this.flushSent.has(rel));
          const isRules = (rel: string) => lastSegment(rel) === GITIGNORE;
          for (const rel of [...found.filter(isRules), ...found.filter((rel) => !isRules(rel))]) {
            // A .gitignore just sent, or saved meanwhile: it may let in what comes next.
            if (this.rulesDirty || this.rulesStale) await this.reloadRulesSafe();
            const above = await this.cloneAbove(rel, seen);
            if (above === NEW_RULES) {
              // Judged and counted anew.
              this.scan.again();
              continue sending;
            }
            const target = above ?? rel;
            this.flushSent.add(rel);
            if (target !== rel && this.flushSent.has(target)) continue;
            this.flushSent.add(target);
            await this.sendBefore(target);
            await this.forwardSafe(target);
          }
          if (this.rulesDirty) await this.reloadRulesSafe();
          if (found.length === 0 && (count.complete || this.scan.blocked)) {
            if (this.batchItems.length === 0) return count;
            await this.flushBatch();
          }
        }
      });
    } finally {
      this.emptied = undefined;
      this.scan.release();
      this.bulk = false;
    }
  }

  /**
   * The rules the repo has by now, whether an event told of them or not, before anything is judged by them. The repo is
   * not walked: looked at are the recorded .gitignore files and the folders of the files in the vault, which another
   * rule may let into the repo; the folders of a new file follow before it is sent (`cloneAbove`). `asked`: the folders
   * looked at.
   */
  private async takeRules(asked: Set<string>): Promise<void> {
    const rules = [...this.state].filter(([plainRel]) => lastSegment(plainRel) === GITIGNORE).sort(([a], [b]) => (a < b ? -1 : 1));
    for (const [, { repoRel }] of rules) await this.reverseSafe(repoRel);
    await this.reloadRulesSafe();
    const folders = new Set<string>();
    for (const plainRel of this.vault?.paths() ?? []) for (let dir = plainRel; dir !== ''; ) folders.add((dir = parentRel(dir)));
    // From the root down: what a folder's rules are worth depends on those above it.
    for (const dir of [...folders].sort()) await this.takeRulesOf(dir, asked);
  }

  /** Takes the .gitignore the repo has in `dir` if the engine does not know of it. True when it did. */
  private async takeRulesOf(dir: string, asked: Set<string>): Promise<boolean> {
    if (asked.has(dir)) return false;
    const plainRel = joinRel(dir, GITIGNORE);
    // One in an ignored folder does not count (`IgnoreRules.reload`).
    if (this.state.has(plainRel) || (dir !== '' && this.isIgnored(dir, true))) return false;
    asked.add(dir);
    const repoRel = this.encryptRel(plainRel, false);
    if (repoRel === undefined) return false;
    // Tried again like any look at the repo: a rule that is missed lets a file into the repo that it leaves out.
    const found = await this.retry(() => this.lstat(this.repoAbs(repoRel)));
    if (!found.ok || found.value === undefined) return false;
    await this.reverseSafe(repoRel);
    await this.reloadRulesSafe();
    return this.state.has(plainRel);
  }

  /**
   * What the repo has above `plainRel`, each folder looked at once. `NEW_RULES`: a .gitignore the engine did not know of,
   * taken now. A path: the folder whose place a file has in the repo. That is for the two of them to settle, and a write
   * below it is refused until then.
   */
  private async cloneAbove(plainRel: string, seen: { folders: Set<string>; rules: Set<string> }): Promise<string | typeof NEW_RULES | undefined> {
    if (await this.takeRulesOf('', seen.rules)) return NEW_RULES;
    for (let at = plainRel.indexOf('/'); at !== -1; at = plainRel.indexOf('/', at + 1)) {
      const dir = plainRel.slice(0, at);
      if (!seen.folders.has(dir)) {
        const repoRel = this.encryptRel(dir, false);
        const st = repoRel === undefined ? undefined : await this.inRepo(repoRel);
        if (st === undefined) return undefined;
        if (!st.isDirectory()) return dir;
        seen.folders.add(dir);
      }
      if (await this.takeRulesOf(dir, seen.rules)) return NEW_RULES;
    }
    return undefined;
  }

  /** Undefined also when it cannot be read: the write that follows finds out. */
  private async inRepo(repoRel: string): Promise<Stats | undefined> {
    const st = await this.lstat(this.repoAbs(repoRel)).catch(() => undefined);
    this.check();
    return st;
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
    // A host write in flight answers `no-session` now instead of holding the key wipe for its timeout.
    this.repoWriter.abort?.();
    await this.pump;
    // For the next engine after a window reload or a reattach. It needs no key: the paths in it are encrypted already.
    // At a real end of the session the container goes, and the record with it.
    this.record?.save();
    this.flushIdle();
  }

  // ---- queue -------------------------------------------------------------------------------

  private get halted(): boolean {
    return this.disposed || this.keysDisposed;
  }

  private schedule(key: string, run: () => Promise<void>, opts: { front?: true; yields?: true; alone?: true } = {}): void {
    if (this.halted || this.queued.has(key) || (this.ending && opts.yields)) return;
    this.queued.add(key);
    const job: Job = { key, run, ...(opts.yields ? { yields: true } : {}), ...(opts.alone ? { alone: true } : {}) };
    if (opts.front) this.queue.unshift(job);
    else this.queue.push(job);
    if (this.pump === undefined) this.pump = this.drain();
  }

  private async runJob(key: string, run: () => Promise<void>, opts: { yields?: true } = {}): Promise<void> {
    this.schedule(key, run, opts);
    await this.idle();
  }

  private async drain(): Promise<void> {
    // Let synchronous enqueues of the same path merge before the first job starts.
    await Promise.resolve();
    while (this.queue.length > 0 && !this.halted) {
      const job = this.takeJob();
      try {
        await (this.joins(job) ? this.forwardRun(job) : job.run());
      } catch (err) {
        // Stopped, or a bug already reported as IO_ERROR by attempt(). Of the jobs that gave way only a change of the repo
        // comes again: the flush and the next rescan do the work of the others.
        if (err instanceof Yielded && job.key.startsWith('r:')) this.schedule(job.key, job.run, { yields: true });
      }
      this.current = undefined;
    }
    if (this.halted) this.halt();
    this.pump = undefined;
    this.saveRecordLater();
    this.flushIdle();
  }

  private takeJob(): Job {
    const job = this.queue.shift()!;
    this.queued.delete(job.key);
    this.current = job;
    return job;
  }

  private joins(job: Job | undefined): boolean {
    return this.batchLimits !== undefined && job !== undefined && job.alone !== true && job.key.startsWith('w:');
  }

  /**
   * `first` and the changes of the workspace queued right behind it, their writes in batches (session-end design 5.4): with
   * a minimized window one call to the host takes 30 s and more. In the order of the queue; one save is one call, at once.
   */
  private forwardRun(first: Job): Promise<void> {
    return this.batched(async () => {
      this.emptied = new Set();
      try {
        for (let job = first; ; job = this.takeJob()) {
          await this.sendBefore(job.key.slice(2));
          await job.run();
          if (this.batchItems.length > 0 && this.clock() - this.batchSince >= BATCH_RUN_WAIT_MS) await this.flushBatch();
          if (!this.joins(this.queue[0])) break;
        }
        await this.flushBatch();
      } catch (err) {
        // The jobs before this one are out of the queue: nothing else would send what they wrote.
        if (!(err instanceof Stopped)) await this.flushBatch();
        throw err;
      } finally {
        this.emptied = undefined;
      }
    });
  }

  /**
   * Before `plainRel` is looked at again: the record does not know yet of a batched write at or below it, so a file put
   * back to its old text would pass for unchanged. A file that goes from a folder's place goes first, too.
   */
  private async sendBefore(plainRel: string): Promise<void> {
    const waits = this.batchItems.some(
      ({ w, record }) => record !== undefined && (isAtOrUnder(record.plainRel, plainRel) || (w.op === 'remove' && isUnder(plainRel, record.plainRel))),
    );
    if (waits) await this.flushBatch();
  }

  private halt(): void {
    for (const rel of this.waitingPaths()) this.scan.touch(rel);
    // Dropped from the queue below; one under way ends by itself.
    for (const flush of [this.flush, this.last]) if (flush?.waiting) flush.finish(undefined);
    this.queue.length = 0;
    this.queued.clear();
    clearTimeout(this.gitignoreTimer);
    this.gitignoreTimer = undefined;
    clearTimeout(this.recordTimer);
    this.recordTimer = undefined;
    for (const timer of this.rechecks.values()) clearTimeout(timer);
    this.rechecks.clear();
    this.batchItems.length = 0;
    this.batchBytes = 0;
    for (const wake of [...this.wakers]) wake();
  }

  /** The workspace paths of the running job, the queued ones and the deferred ones. */
  private waitingPaths(): string[] {
    const keys = [...(this.current === undefined ? [] : [this.current]), ...this.queue].map((job) => job.key).concat(...this.rechecks.keys());
    return keys.filter((key) => key.startsWith('w:')).map((key) => key.slice(2));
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

  /**
   * Between the entries of a walk: ends a job that gives way once a flush is asked for. Not in `forward` or `reverse`
   * themselves, which a merge and a settle call between the workspace and the repo.
   */
  private checkYield(): void {
    this.check();
    if ((this.flush?.waiting || this.last?.waiting) && this.pinned === 0 && this.current?.yields === true) throw new Yielded();
  }

  /** `fn` gets the check it runs between two entries: that one throws once the job is to end. */
  private async longJob<T>(fn: (checkLong: () => void) => Promise<T>): Promise<T> {
    const cut = this.longCut;
    const interrupt = (): void => {
      if (this.longInterrupted || this.longCut !== cut) throw new LongJobInterruptedError();
    };
    this.longRunning++;
    try {
      interrupt();
      return await fn(() => {
        this.check();
        interrupt();
      });
    } finally {
      this.longRunning--;
    }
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
    if (!(await this.retry(fn)).ok) this.report(onFailure);
  }

  /** `ok: false` once `fn` failed with a non-retryable error or ran out of retries. `check` runs after each backoff. */
  private async retry<T>(
    fn: () => Promise<T>,
    check: () => void = () => this.check(),
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return { ok: true, value: await fn() };
      } catch (err) {
        if (err instanceof Stopped || this.halted) throw new Stopped();
        if (err instanceof Yielded) throw err;
        if (!isRetryable(err) || attempt >= this.retryDelaysMs.length) return { ok: false };
      }
      // Asked for while `fn` ran: there was no sleep to cut short.
      this.checkYield();
      await this.sleep(this.retryDelaysMs[attempt]);
      check();
      this.checkYield();
    }
  }

  /** `walked`: reached from forwardDir, which already compared this path's folders with their rules. */
  private forwardSafe(plainRel: string, walked = false, walk?: Walk): Promise<void> {
    return this.attempt({ code: 'IO_ERROR', plainRel }, () => this.forward(plainRel, walked, walk));
  }

  /** `gone`: reached from reverseDir, below a folder the workspace deleted. */
  private reverseSafe(repoRel: string, folder?: WalkedFolder, walk?: Walk): Promise<void> {
    return this.attempt({ code: 'IO_ERROR', repoRel }, () => this.reverse(repoRel, folder, walk));
  }

  private async removeTemps(): Promise<void> {
    await this.attempt({ code: 'IO_ERROR', repoRel: '' }, async () => {
      await this.repoWriter.removeTemps();
    });
    await this.attempt({ code: 'IO_ERROR', plainRel: '' }, async () => {
      await removeStaleTemps(this.fs, this.workspaceRoot);
    });
  }

  private reloadRulesSafe(): Promise<void> {
    return this.attempt({ code: 'IO_ERROR', plainRel: GITIGNORE }, async () => {
      await this.rules.reload();
      // Only after a successful reload; a failed one keeps the next forward trying again.
      this.rulesStale = false;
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
    // A write whose answer came while the engine stopped: no rescan follows.
    if (this.halted) return;
    this.rulesStale = true;
    clearTimeout(this.gitignoreTimer);
    this.gitignoreTimer = setTimeout(() => {
      this.gitignoreTimer = undefined;
      this.schedule('!gitignore', async () => {
        await this.reloadRulesSafe();
        await this.forwardSafe('');
      }, { yields: true });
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

  private waitsForKey(plainRel: string): boolean {
    for (const items of this.pending.values()) if (items.has(`w:${plainRel}`)) return true;
    return false;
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
    // Asked at once and judged from the top: one wait for the host's folder, whatever the depth.
    const above = await Promise.all(segments.slice(1).map((_, i) => this.lstat(abs(segments.slice(0, i + 1).join('/')))));
    this.check();
    for (const st of above) {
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
    for (const [copy, moved] of this.forced) if (plainRel === copy || moved.kept.has(plainRel)) return true;
    return false;
  }

  /** The paths `isForced` and `waitsForKey` are true for. */
  private *exemptPaths(): Iterable<string> {
    for (const [copy, moved] of this.forced) {
      yield copy;
      yield* moved.kept;
    }
    for (const items of this.pending.values()) for (const item of items) if (item.startsWith('w:')) yield item.slice(2);
  }

  /**
   * Adds a conflict copy to `forced` and to the record. `forced` stays in the order of the moves (`movedFrom`), also when
   * the name of a copy that is gone is used again. Called right after the move, before any look at whether the engine
   * stops: an open count that has passed the folder finds the copy by this only, and what it misses gets no draft.
   */
  private keepForced(copy: string, moved: MovedEntry): void {
    this.forced.delete(copy);
    this.forced.set(copy, moved);
    this.scan.touch(copy);
    if (this.record === undefined) return;
    this.requireKey(this.keys.nameKey);
    // `kept` names the folders between the copy and each file too, so each path is one name below a known folder.
    const names = new Map<string, string>();
    const encrypt = (plainRel: string): string => {
      let repoRel = names.get(plainRel);
      if (repoRel === undefined) {
        const parent = parentRel(plainRel);
        const name = this.keys.names.encryptName(parent, lastSegment(plainRel));
        repoRel = parent === '' ? name : joinRel(encrypt(parent), name);
        names.set(plainRel, repoRel);
      }
      return repoRel;
    };
    try {
      this.record.move({ copy: encrypt(copy), original: encrypt(moved.original), kept: [...moved.kept].map(encrypt) });
    } catch {
      // A name that cannot be encrypted: the next engine judges this copy by its name alone.
    }
  }

  /** Where an entry was before the folders above it were moved away as conflict copies; undefined for any other path. */
  private movedFrom(plainRel: string): string | undefined {
    // Undone from the last move to the first: each is recorded under the names of its time. A copy's name alone does
    // not tell the folder's when it was cut to fit.
    let before = plainRel;
    for (const [copy, moved] of [...this.forced].reverse()) {
      if (isUnder(before, copy)) before = moved.original + before.slice(copy.length);
    }
    // Moved in an earlier session.
    return conflictFolderOriginal(before) ?? (before === plainRel ? undefined : before);
  }

  /** By the rules for its path or, below a moved folder, for its old path: a rule may name the old folder. */
  private isIgnored(plainRel: string, isDir: boolean): boolean {
    if (this.rules.isIgnored(plainRel, isDir)) return true;
    const before = this.movedFrom(plainRel);
    return before !== undefined && this.rules.isIgnored(before, isDir);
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
      return this.keys.names.encryptPath(plainRel);
    } catch (err) {
      if (reportProblems) {
        this.report({ code: err instanceof NameTooLongError ? 'NAME_TOO_LONG' : 'INVALID_NAME', plainRel });
      }
      return undefined;
    }
  }

  private async isTracked(plainRel: string, isDir: boolean): Promise<boolean> {
    if (this.state.has(plainRel)) return true;
    if (isDir && this.state.inWorkspace.hasUnder(plainRel)) return true;
    const repoRel = this.encryptRel(plainRel, false);
    if (repoRel === undefined) return false;
    if ((await this.unconfirmedAt(repoRel)) === 'stale') {
      // The repo does not show the engine's last write there yet: what that write leaves decides.
      const last = this.unconfirmed.get(repoRel)?.afters.at(-1)?.mark;
      return last !== undefined && last !== 'absent';
    }
    const st = await this.lstat(this.repoAbs(repoRel));
    this.check();
    return st !== undefined;
  }

  /**
   * True when a `.gitignore` already on disk, in this path's directory or a parent, differs from the
   * rules last loaded. A symlink ancestor is not read (that path is rejected later).
   */
  private async rulesOutdated(plainRel: string): Promise<boolean> {
    const segments = plainRel.split('/').filter((s) => s !== '');
    const parents: string[] = [''];
    for (let i = 0; i < segments.length - 1; i++) {
      const dir = segments.slice(0, i + 1).join('/');
      const st = await this.lstat(this.wsAbs(dir));
      this.check();
      if (st?.isSymbolicLink()) return false;
      parents.push(dir);
    }
    for (const dir of parents) if (await this.dirRulesOutdated(dir)) return true;
    return false;
  }

  /** True when `dirRel`'s own `.gitignore` on disk (or its absence) differs from the one last loaded. */
  private async dirRulesOutdated(dirRel: string): Promise<boolean> {
    // The loader never reads a .gitignore inside an ignored folder, and it would change nothing: tracked
    // files there sync whatever the rules say, and new ones are already ignored by the parent rule.
    if (dirRel !== '' && this.rules.isIgnored(dirRel, true)) return false;
    const rel = dirRel === '' ? GITIGNORE : `${dirRel}/${GITIGNORE}`;
    const st = await this.lstat(this.wsAbs(rel));
    this.check();
    let onDisk: string | undefined;
    if (st?.isFile()) {
      const data = await this.fs.readFile(this.wsAbs(rel));
      this.check();
      onDisk = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    }
    return onDisk !== this.rules.loadedText(dirRel);
  }

  /** Decided before touching `plainRel` itself, so bulk writes under e.g. node_modules stay cheap. */
  private async underIgnoredDir(plainRel: string): Promise<boolean> {
    const segments = plainRel.split('/');
    const ancestors = segments.slice(1).map((_, i) => segments.slice(0, i + 1).join('/'));
    if (ancestors.some((dir) => this.ignoredDirs.has(dir))) return true;
    for (const dir of ancestors) {
      if (!this.isIgnored(dir, true) || (await this.isTracked(dir, true))) continue;
      this.ignoredDirs.add(dir);
      return true;
    }
    return false;
  }

  /** A draft copy of an ignored file is ignored too, and so is a copy of that copy: none of them reaches the repo. */
  private draftCopyIgnored(plainRel: string): boolean {
    for (let rel = draftCopyOriginal(plainRel); rel !== undefined; rel = draftCopyOriginal(rel)) {
      if (this.isIgnored(rel, false)) return true;
    }
    return false;
  }

  private ignoredAsFile(plainRel: string): boolean {
    return this.isIgnored(plainRel, false) || this.draftCopyIgnored(plainRel);
  }

  private async belongsInVault(plainRel: string): Promise<boolean> {
    if (neverSynced(plainRel) || this.isForced(plainRel) || !this.ignoredAsFile(plainRel)) return false;
    return !(await this.isTracked(plainRel, false));
  }

  private async updateVault(plainRel: string): Promise<void> {
    const vault = this.vault;
    if (vault === undefined) return;
    await this.attempt({ code: 'IO_ERROR', plainRel }, () => vault.update(plainRel));
  }

  private async readRepo(repoRel: string, plainRel: string): Promise<RepoRead> {
    const data = await this.fs.readFile(this.repoAbs(repoRel));
    this.check();
    if (!isEncrypted(data)) return { kind: 'rejected', code: unreadableCode(data) };
    const header = parseHeader(data);
    if (header.projectId !== this.projectId) return { kind: 'rejected', code: 'WRONG_PROJECT' };
    if (this.unavailable.has(header.dekVersion)) return { kind: 'unavailable', nonce: header.nonce.toString('hex') };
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

  /**
   * The one way the engine changes the repo (M7 design 5.2, 5.6). `ok`: the caller updates its records. `changed`:
   * the target is not what the caller saw and nothing was written. `skipped`: refused (reported here) or the session
   * is ending; the caller leaves its records as they are. A failed write throws a retryable error, so `retry` runs the
   * whole path again with a fresh read.
   *
   * An answer is taken also when the engine stopped meanwhile: the caller updates its records before it checks for the
   * stop, and `unwritten` goes by them.
   */
  private async writeRepoOne(w: RepoWrite, record?: MarkRecord): Promise<'ok' | 'changed' | 'skipped'> {
    // After the batched writes made before it: the host applies writes in the order the engine made them.
    await this.flushBatch();
    this.check();
    const results = await this.send([{ w, record }]);
    const result = results.length === 1 ? results[0] : { kind: 'failed' as const };
    const outcome = this.writeOutcome(w, record, result);
    if (outcome === 'failed') throw repoWriteFailed();
    return outcome;
  }

  /** Whether they land or not is known only from their results: until then the record says nothing of these files. */
  private async send(items: ReadonlyArray<Pick<BatchItem, 'w' | 'record'>>): Promise<RepoWriteResult[]> {
    this.record?.changing(items.filter(({ w }) => w.op === 'put' || w.op === 'remove').map(({ w }) => w.repoRel));
    const paths = items.flatMap(({ record }) => (record === undefined ? [] : [record.plainRel]));
    this.inFlight = items;
    this.sendingSince = performance.now();
    for (const plainRel of paths) this.scan.sending(plainRel);
    try {
      return await this.repoWriter.apply(items.map(({ w }) => w));
    } finally {
      this.inFlight = [];
      this.sendingSince = undefined;
      for (const plainRel of paths) this.scan.recheck(plainRel);
    }
  }

  /** One write's result: its marks forgotten or remembered (M7 design 5.5), a refusal reported. */
  private writeOutcome(w: RepoWrite, record: MarkRecord | undefined, result: RepoWriteResult): WriteOutcome {
    switch (result.kind) {
      case 'ok':
        for (const [repoRel] of this.marksOf(w, result.levels)) this.unconfirmed.delete(repoRel);
        this.record?.agreed(w.repoRel);
        return 'ok';
      case 'unconfirmed':
        // Applied by the host but not visible yet: the caller records it as written.
        this.remember(w, record, true, result.levels);
        return 'ok';
      case 'unanswered':
        // The host may still apply it: remembered, then handled like a failure.
        this.remember(w, record, false);
        return 'failed';
      case 'changed':
        return 'changed';
      case 'rejected':
        if (!this.halted) this.report({ code: 'REPO_WRITE_REJECTED', repoRel: w.repoRel });
        return 'skipped';
      case 'no-session':
        // The stop cut the call short: the host may still apply it.
        if (this.halted) this.remember(w, record, false);
        return 'skipped';
      default:
        return 'failed';
    }
  }

  /**
   * Runs `fn` with batching on (when the engine has `batch`; M7 design 5.7) and sends what is left at its end. A batched
   * write's `settle` runs when its result arrives; until then no record or counter changes for it.
   */
  private async batched<T>(fn: () => Promise<T>): Promise<T> {
    if (this.batchLimits === undefined || this.batching) return fn();
    this.batching = true;
    try {
      const value = await fn();
      await this.flushBatch();
      return value;
    } finally {
      this.batching = false;
      // Left only when `fn` or the last send threw (the engine stopped, a long job was interrupted): never sent, and
      // no record changed for them.
      this.batchItems.length = 0;
      this.batchBytes = 0;
    }
  }

  /** Only while `batching`. Sent once the batch reaches a limit, a path in it is read again, or another write goes. */
  private async writeRepoLater(w: RepoWrite, record: MarkRecord | undefined, settle: (outcome: WriteOutcome) => void): Promise<void> {
    const limits = this.batchLimits;
    if (limits === undefined) throw new Error('not batching');
    if (this.batchItems.length === 0) this.batchSince = this.clock();
    this.batchItems.push({ w, record, settle });
    if (w.op === 'put') this.batchBytes += w.data.length;
    if (this.batchItems.length + (this.emptied?.size ?? 0) >= limits.maxOps || this.batchBytes >= limits.maxBytes) await this.flushBatch();
  }

  /** Sends the batch in one writer call; each write's `settle` runs with its own result, in order. */
  private async flushBatch(): Promise<void> {
    if (this.batchItems.length === 0) return;
    this.check();
    const items = this.batchItems.splice(0);
    this.batchBytes = 0;
    // Once each, after all else: a folder that got a new file stays.
    for (const repoRel of this.emptied ?? []) {
      items.push({
        w: { op: 'prune', repoRel },
        settle: (outcome) => {
          // By itself: nothing else asks for it while the workspace keeps the folder.
          if (outcome === 'failed') this.schedule(`p:${repoRel}`, () => this.attempt({ code: 'IO_ERROR', repoRel }, () => this.pruneRepo(repoRel)));
        },
      });
    }
    this.emptied?.clear();
    let results: RepoWriteResult[];
    try {
      results = await this.send(items);
    } catch {
      // A filesystem error of the direct writer: which writes landed is unknown, so each path is looked at again.
      results = [];
    }
    if (results.length !== items.length) results = items.map(() => ({ kind: 'failed' }));
    // Every item is settled, also when the engine stopped meanwhile (see `writeRepoOne`): the writes were sent and are
    // out of the batch, so one that throws must not drop the rest.
    let failure: { err: unknown } | undefined;
    items.forEach((item, i) => {
      try {
        item.settle(this.writeOutcome(item.w, item.record, results[i]));
      } catch (err) {
        failure ??= { err };
      }
    });
    if (failure !== undefined) throw failure.err;
    this.check();
  }

  private batchHas(repoRel: string, under: boolean): boolean {
    return this.batchItems.some((item) => (under ? isAtOrUnder(item.w.repoRel, repoRel) : item.w.repoRel === repoRel));
  }

  /** The marks a write leaves: `[repoRel, before, after]`. A prune's are the folders it removed, from its start up. */
  private marksOf(w: RepoWrite, levels?: number): Array<[string, RepoMark, RepoMark]> {
    switch (w.op) {
      case 'put':
        return [
          [w.repoRel, w.expect.kind === 'absent' ? 'absent' : nonceMark(w.expect.nonce), nonceMark(parseHeader(w.data).nonce.toString('hex'))],
        ];
      case 'remove':
        return [[w.repoRel, nonceMark(w.nonce), 'absent']];
      case 'mkdir':
        return [[w.repoRel, 'absent', 'dir']];
      case 'prune': {
        const out: Array<[string, RepoMark, RepoMark]> = [];
        let dir = w.repoRel;
        for (let i = 0; i < (levels ?? 0) && dir !== ''; i++, dir = parentRel(dir)) out.push([dir, 'dir', 'absent']);
        return out;
      }
    }
  }

  /** Per workspace path, oldest first: the texts and deletes (`null`) that got no answer, and those under way. They may still land. */
  private sentHashes(): Map<string, Array<string | null>> {
    const sent = new Map<string, Array<string | null>>();
    const add = (record: MarkRecord | undefined, deletes: boolean): void => {
      const hash = record?.plainHash ?? (deletes ? null : undefined);
      if (record !== undefined && hash !== undefined) sent.set(record.plainRel, [...(sent.get(record.plainRel) ?? []), hash]);
    };
    for (const { afters, until } of this.unconfirmed.values()) {
      if (this.clock() >= until) continue;
      for (const { mark, record, recorded } of afters) if (!recorded) add(record, mark === 'absent');
    }
    for (const { w, record } of this.inFlight) add(record, w.op === 'remove');
    return sent;
  }

  /** `recorded`: the caller updates its records as if the write showed (`unconfirmed`); not for `unanswered`. */
  private remember(w: RepoWrite, record: MarkRecord | undefined, recorded: boolean, levels?: number): void {
    const until = this.clock() + this.unconfirmedTtlMs;
    for (const [repoRel, before, after] of this.marksOf(w, levels)) {
      const entry = this.unconfirmed.get(repoRel) ?? { before, afters: [], until };
      const last = entry.afters.at(-1);
      if (last?.mark === after) {
        // The same write again (a retried remove, prune or mkdir): one mark, which the repo shows once.
        entry.afters[entry.afters.length - 1] = { mark: after, record: record ?? last.record, recorded: recorded || last.recorded };
      } else {
        entry.afters.push({ mark: after, record, recorded });
      }
      entry.until = until;
      this.unconfirmed.set(repoRel, entry);
    }
  }

  /**
   * `stale` while the repo still shows what was there before the remembered writes (M7 design 5.5), also when a later
   * mark looks the same (a new file put and removed: nothing shows either way). When the repo shows a remembered mark,
   * the earliest such write is adopted: its record is set (unless a later remembered write of the same path was already
   * recorded), the workspace path is queued, and the marks up to it are dropped. `echo` when that left nothing to wait
   * for: what the repo shows is the engine's own write.
   */
  private async unconfirmedAt(repoRel: string): Promise<'clear' | 'stale' | 'echo'> {
    // The path is about to be read again: a batched write to it goes first.
    if (this.batchHas(repoRel, false)) await this.flushBatch();
    const memory = this.unconfirmed.get(repoRel);
    if (memory === undefined) return 'clear';
    if (this.clock() >= memory.until) {
      this.unconfirmed.delete(repoRel);
      return 'clear';
    }
    const mark = await this.repoMark(repoRel);
    if (mark === memory.before) return 'stale';
    // The earliest: a later write that looks the same may still be on its way (put, remove, put, remove).
    const index = memory.afters.findIndex((after) => after.mark === mark);
    if (index >= 0) {
      const adopted = memory.afters[index];
      const later = memory.afters.slice(index + 1);
      const record = adopted.record;
      if (record !== undefined) {
        if (!later.some((a) => a.recorded && a.record?.plainRel === record.plainRel)) {
          if (record.plainHash !== undefined && record.nonce !== undefined) {
            this.state.set(record.plainRel, { repoRel, plainHash: record.plainHash, cipherNonce: record.nonce });
          } else {
            this.state.delete(record.plainRel);
          }
        }
        // Edited since? That edit goes out with the adopted nonce as expect.
        this.enqueueAgain(record.plainRel);
      }
      memory.before = mark;
      memory.afters = later;
      if (later.length > 0) return 'stale';
      this.unconfirmed.delete(repoRel);
      this.record?.agreed(repoRel);
      return 'echo';
    }
    // Someone else changed it: judged as before.
    this.unconfirmed.delete(repoRel);
    return 'clear';
  }

  /** `stale` if the path or anything under it is. */
  private async unconfirmedUnder(repoRel: string): Promise<'clear' | 'stale'> {
    if (this.batchHas(repoRel, true)) await this.flushBatch();
    let stale = false;
    for (const key of [...this.unconfirmed.keys()]) {
      if (isAtOrUnder(key, repoRel) && (await this.unconfirmedAt(key)) === 'stale') stale = true;
    }
    return stale ? 'stale' : 'clear';
  }

  /** Looks at a deferred path again later. Dropped on halt: what is lost then is a workspace about to go away. */
  private recheckLater(item: string): void {
    if (this.halted || this.rechecks.has(item)) return;
    const timer = setTimeout(() => {
      this.rechecks.delete(item);
      if (this.halted) return;
      const rel = item.slice(2);
      if (item.startsWith('w:')) this.enqueueAgain(rel);
      else this.enqueueRepo(rel);
    }, this.unconfirmedRecheckMs);
    timer.unref?.();
    this.rechecks.set(item, timer);
  }

  /**
   * On `changed` the repo moved on since the read: the reverse pass reads it again. `later`: batched, and settled when
   * its result arrives (a failed one requeues the path); `onOk` runs then.
   */
  private async writeRepo(
    plainRel: string,
    repoRel: string,
    plaintext: Buffer,
    plainHash: string,
    expect: RepoExpect,
    onOk?: () => void,
  ): Promise<'ok' | 'changed' | 'skipped' | 'later'> {
    const { version, key } = this.keys.active;
    this.requireKey(key);
    const data = encryptFile({ key, projectId: this.projectId, dekVersion: version, relPath: plainRel, plaintext });
    const nonce = parseHeader(data).nonce.toString('hex');
    const w: RepoWrite = { op: 'put', repoRel, data, expect };
    const record: MarkRecord = { plainRel, plainHash, nonce };
    const settle = (outcome: WriteOutcome): void => {
      if (outcome === 'changed') this.enqueueRepo(repoRel);
      // Only a batched write gets here failed: its path's job is over, so the path goes back in the queue.
      if (outcome === 'failed') this.enqueueAgain(plainRel);
      if (outcome !== 'ok') return;
      this.state.set(plainRel, { repoRel, plainHash, cipherNonce: nonce });
      this.counters.repoWrites++;
      this.noteChange(plainRel);
      onOk?.();
    };
    // A .gitignore goes at once: the rescan reads the rules again as soon as it is written.
    if (this.batching && lastSegment(plainRel) !== GITIGNORE) {
      await this.writeRepoLater(w, record, settle);
      return 'later';
    }
    const outcome = await this.writeRepoOne(w, record);
    settle(outcome);
    return outcome;
  }

  private async pruneRepo(repoRel: string): Promise<void> {
    if (repoRel === '') return;
    // `changed` (no longer a folder) and `skipped` leave nothing to do here.
    await this.writeRepoOne({ op: 'prune', repoRel });
  }

  /**
   * Whether a workspace path still holds what the caller decided on: a file with `hash`, or nothing (`undefined`).
   * Asked right before the path is replaced or deleted, so that a save since then is kept. The last look at the entry
   * catches one that lands while the content is read and hashed; what stays is the gap up to the next file operation.
   */
  private async stillHolds(abs: string, hash: string | undefined): Promise<boolean> {
    const before = await this.lstat(abs);
    this.check();
    if (before === undefined) return hash === undefined;
    const data = hash === undefined ? undefined : await this.regularFile(abs);
    if (data === undefined || sha256hex(data) !== hash) return false;
    const after = await this.lstat(abs);
    this.check();
    return after !== undefined && after.ino === before.ino && after.size === before.size && after.mtimeMs === before.mtimeMs;
  }

  /** `changed` when `placing` kept the file from taking its place and nothing was written. */
  private async writeWorkspace(
    plainRel: string,
    repoRel: string,
    content: RepoContent,
    placing: Placing,
  ): Promise<'ok' | 'changed' | 'skipped'> {
    if (!(await this.insideWorkspace(plainRel))) return 'skipped';
    const abs = this.wsAbs(plainRel);
    await this.fs.mkdir(dirname(abs), { recursive: true });
    this.check();
    this.record?.changing([repoRel]);
    if (!(await atomicWrite(this.fs, abs, content.plaintext, placing))) return 'changed';
    this.setSynced(plainRel, { repoRel, plainHash: sha256hex(content.plaintext), cipherNonce: content.nonce });
    this.counters.workspaceWrites++;
    this.noteChange(plainRel);
    return 'ok';
  }

  /** An entry whose repo side was read just now: no write of the engine is in doubt there any more. */
  private setSynced(plainRel: string, entry: Entry): void {
    this.record?.agreed(entry.repoRel);
    this.state.set(plainRel, entry);
  }

  // ---- conflicts ---------------------------------------------------------------------------

  private conflictName(plainRel: string): Promise<string> {
    return freeCopyName(plainRel, 'conflict', this.now(), async (rel) => {
      const st = await this.lstat(this.wsAbs(rel));
      this.check();
      return st !== undefined;
    });
  }

  private finishConflict(plainRel: string, copy: string): void {
    this.counters.conflicts++;
    this.report({ code: 'CONFLICT', plainRel });
    // What was counted there has moved to the copy.
    this.scan.touch(plainRel);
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
    let moved = false;
    let placed = false;
    try {
      const written = await this.writeWorkspace(plainRel, repoRel, repo, {
        fresh: true,
        ready: async () => {
          await this.moveToCopy(plainRel, copy, workspaceData);
          return (moved = true);
        },
      });
      placed = written === 'ok';
    } finally {
      // Not when the move itself failed: nothing has changed then, and the job's own tries are enough.
      if (moved && !placed) {
        // Saved again since the move, or the write failed. What is there now is judged in a turn of its own: a file
        // saved all the time holds up no other.
        this.enqueueRepo(repoRel);
        // An open count may have looked while nothing was there.
        this.scan.touch(plainRel);
      }
    }
  }

  /**
   * The file itself becomes the copy, with whatever it holds by now: no save can fall between a look and the move.
   * `seen` is what it held when the conflict was found, for a file that was deleted since.
   */
  private async moveToCopy(plainRel: string, copy: string, seen: Buffer): Promise<void> {
    // A folder may have taken the place of the file since.
    const moved = this.movedEntry(plainRel, copy);
    try {
      await this.fs.rename(this.wsAbs(plainRel), this.wsAbs(copy));
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
      await atomicWrite(this.fs, this.wsAbs(copy), seen);
    }
    this.keepForced(copy, moved);
    // The record went with the file: what is saved here from now on is a change, also the text that was synced last.
    this.state.delete(plainRel);
    // Told here: when the pulled content fails to take the place, the next try finds no conflict any more.
    this.finishConflict(plainRel, copy);
    this.check();
  }

  /** File on one side, folder on the other: move the workspace entry away and expand the repo one. */
  private async kindConflict(
    plainRel: string,
    repoRel: string,
    repo: { dir: true } | ({ dir: false } & RepoContent),
  ): Promise<void> {
    if (!(await this.insideWorkspace(plainRel))) return;
    const copy = await this.conflictName(plainRel);
    const gone = [...this.state].filter(([key]) => isAtOrUnder(key, plainRel));
    this.record?.changing(gone.map(([, entry]) => entry.repoRel));
    await this.fs.rename(this.wsAbs(plainRel), this.wsAbs(copy));
    // Also for what was a file when the conflict was found: a folder may have taken its place since.
    this.keepForced(copy, this.movedEntry(plainRel, copy));
    for (const [key] of gone) this.state.delete(key);
    this.check();
    if (repo.dir) {
      // The path is empty until this is done, and the copy is not announced yet.
      this.pinned++;
      try {
        await this.reverseDir(repoRel, plainRel);
      } finally {
        this.pinned--;
      }
    } else {
      const written = await this.writeWorkspace(plainRel, repoRel, repo, { fresh: true });
      // Something new took the path since the move: it is judged in a turn of its own.
      if (written === 'changed') this.enqueueRepo(repoRel);
    }
    this.finishConflict(plainRel, copy);
  }

  /** Read before the state forgets the folder's files. */
  private movedEntry(original: string, copy: string): MovedEntry {
    const kept = new Set<string>();
    // What an earlier move kept has no record until its turn, and this move may come before it.
    const waiting = [...this.forced.values()].flatMap((moved) => [...moved.kept]);
    for (const key of [...this.state.keys(), ...this.forced.keys(), ...waiting]) {
      if (!isUnder(key, original)) continue;
      for (let rel = copy + key.slice(original.length); rel !== copy && !kept.has(rel); rel = parentRel(rel)) kept.add(rel);
    }
    return { original, kept };
  }

  // ---- workspace → repo --------------------------------------------------------------------

  private async forward(plainRel: string, walked = false, walk?: Walk): Promise<void> {
    this.check();
    if (plainRel === '') return this.forwardDir('', walk);
    if (neverSynced(plainRel)) return;
    // The full pass still runs when the debounce fires; this only reloads the rules early.
    if (this.rulesStale && lastSegment(plainRel) !== GITIGNORE) await this.reloadRulesSafe();
    const forced = this.isForced(plainRel);
    // Cheap path: a directory already ignored (node_modules and the like) never reads sibling rules.
    if (!forced && (await this.underIgnoredDir(plainRel))) return this.updateVault(plainRel);
    // The watcher emits one path at a time and does not order .gitignore first. Judge this path
    // against .gitignore files already on disk, even when their own events have not run yet.
    // A walk compares each folder once on the way in (forwardDir), not every file again.
    if (!walked && lastSegment(plainRel) !== GITIGNORE && (await this.rulesOutdated(plainRel))) {
      await this.reloadRulesSafe();
      if (!this.isForced(plainRel) && (await this.underIgnoredDir(plainRel))) return this.updateVault(plainRel);
    }
    if (!(await this.insideWorkspace(plainRel))) return;
    const at = Date.now();
    const st = await this.lstat(this.wsAbs(plainRel));
    this.check();
    if (st === undefined) {
      if (this.vault?.indexes(plainRel)) await this.updateVault(plainRel);
      return this.forwardMissing(plainRel);
    }
    const isDir = st.isDirectory();
    if (!isDir && !st.isFile()) {
      this.report({ code: 'UNSUPPORTED_ENTRY', plainRel });
      return;
    }
    let ignored = this.isIgnored(plainRel, isDir) || (!isDir && this.draftCopyIgnored(plainRel));
    // A walk compared each folder's .gitignore once on the way in. One saved since then, whose event has
    // not run or was lost, must still keep a new file out of the repo: compare again before a file the
    // sync does not track yet is written. Tracked files sync whatever the rules say, so they skip this.
    if (
      walked &&
      !isDir &&
      !forced &&
      !ignored &&
      !this.state.has(plainRel) &&
      lastSegment(plainRel) !== GITIGNORE &&
      (await this.rulesOutdated(plainRel))
    ) {
      await this.reloadRulesSafe();
      ignored = this.ignoredAsFile(plainRel);
    }
    if (!forced && ignored && !(await this.isTracked(plainRel, isDir))) {
      if (isDir) this.ignoredDirs.add(plainRel);
      return this.updateVault(plainRel);
    }
    return isDir ? this.forwardDir(plainRel, walk) : this.forwardFile(plainRel, st, at);
  }

  /** `st`: the file before this read; `at`: the time before that. */
  private async forwardFile(plainRel: string, st: Stats, at: number): Promise<void> {
    const data = await this.fs.readFile(this.wsAbs(plainRel));
    this.check();
    const hash = sha256hex(data);
    this.state.looked(plainRel, st, hash, at);
    if (this.state.get(plainRel)?.plainHash === hash) return;
    const repoRel = this.encryptRel(plainRel, true);
    if (repoRel === undefined) return;
    if (!(await this.insideRepo(repoRel))) return;
    this.dropPendingItems(`w:${plainRel}`);
    const stale = (await this.unconfirmedAt(repoRel)) === 'stale';
    // Read after the check: adopting a remembered write sets the record.
    const entry = this.state.get(plainRel);
    if (entry?.plainHash === hash) return;
    if (stale) {
      // The repo does not show the engine's last write yet: the record stands for it, and the writer's expect check
      // decides (M7 design 5.5). Never deferred, so the end-of-session sync still sends it.
      await this.writeRepo(plainRel, repoRel, data, hash, entry === undefined ? { kind: 'absent' } : { kind: 'nonce', nonce: entry.cipherNonce });
      return;
    }
    const nonce = await this.nonceOf(repoRel);
    if (nonce === undefined) {
      const st = await this.lstat(this.repoAbs(repoRel));
      this.check();
      if (st?.isDirectory()) {
        if (!(await this.repoFolderAsSynced(repoRel))) return this.kindConflict(plainRel, repoRel, { dir: true });
        // The workspace replaced a synced, unchanged folder with this file: what lies below goes first.
        await this.forwardMissing(plainRel);
        // While the removals do not show yet, the writer's expect check decides (M7 design 5.5).
        if ((await this.unconfirmedUnder(repoRel)) !== 'stale') {
          const left = await this.lstat(this.repoAbs(repoRel));
          this.check();
          if (left?.isDirectory()) {
            if (await this.repoFolderAsSynced(repoRel)) {
              // A delete that failed in a batch is tried again by itself, and this file after it. Refused then too
              // (reported), or the session is ending: the file waits for the next pass, as after any such write.
              if (this.emptied !== undefined) this.enqueueAgain(plainRel);
              return;
            }
            // The repo changed below it meanwhile.
            return this.kindConflict(plainRel, repoRel, { dir: true });
          }
        }
        // The folder made this path a tracked one, whatever the rules say. A new file is judged by them.
        if (!this.isForced(plainRel) && this.ignoredAsFile(plainRel)) return this.updateVault(plainRel);
      }
      if (st?.isFile()) {
        // A repo file whose header does not read: plaintext committed by mistake, a newer format, or
        // a file git is still writing. The reverse direction refuses it too; never write over it.
        const head = await readHead(this.fs, this.repoAbs(repoRel));
        this.check();
        this.report({ code: unreadableCode(head ?? Buffer.alloc(0)), repoRel });
        return;
      }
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
          await this.writeRepo(plainRel, repoRel, data, hash, { kind: 'nonce', nonce: repo.nonce }, () =>
            this.report({ code: 'KEY_VERSION_UNAVAILABLE', repoRel }),
          );
          return;
        case 'ok':
          if (sha256hex(repo.plaintext) === hash) {
            this.setSynced(plainRel, { repoRel, plainHash: hash, cipherNonce: repo.nonce });
            return;
          }
          return this.fileConflict(plainRel, repoRel, data, repo);
      }
    }
    await this.writeRepo(plainRel, repoRel, data, hash, nonce === undefined ? { kind: 'absent' } : { kind: 'nonce', nonce });
  }

  private async forwardDir(plainRel: string, walk?: Walk): Promise<void> {
    if (plainRel !== '') {
      const repoRel = this.encryptRel(plainRel, true);
      if (repoRel === undefined) return;
      if (!(await this.insideRepo(repoRel))) return;
      if ((await this.unconfirmedAt(repoRel)) === 'stale') {
        if (!(await this.forwardDirUnconfirmed(plainRel, repoRel))) return;
        return this.forwardChildren(plainRel, walk);
      }
      const st = await this.lstat(this.repoAbs(repoRel));
      this.check();
      if (st !== undefined && !st.isDirectory()) {
        if (!st.isFile()) {
          this.report({ code: 'UNSUPPORTED_ENTRY', repoRel });
          return;
        }
        this.dropPendingItems(`w:${plainRel}`);
        const entry = this.state.get(plainRel);
        const nonce = await this.nonceOf(repoRel);
        // The workspace replaced a synced, unchanged file with a folder; or one nobody can decrypt any more.
        let removal: { nonce: string; unavailable: boolean };
        if (entry !== undefined && nonce !== undefined && nonce === entry.cipherNonce) {
          removal = { nonce, unavailable: false };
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
              removal = { nonce: repo.nonce, unavailable: true };
              break;
            case 'ok':
              if (await this.removeSyncedFolder(plainRel, repoRel)) return this.reverseFile(repoRel, plainRel);
              return this.kindConflict(plainRel, repoRel, { dir: false, ...repo });
          }
        }
        const removed = await this.writeRepoOne(
          { op: 'remove', repoRel, nonce: removal.nonce },
          removal.unavailable ? undefined : { plainRel },
        );
        if (removed === 'changed') this.enqueueRepo(repoRel);
        // Not removed: the folder is not made either.
        if (removed !== 'ok') return;
        if (removal.unavailable) {
          this.report({ code: 'KEY_VERSION_UNAVAILABLE', repoRel });
        } else {
          this.state.delete(plainRel);
          this.counters.repoDeletes++;
        }
      }
      // A folder here now: a record from when both sides held a file would pass for the present state.
      this.state.delete(plainRel);
      if (!st?.isDirectory()) {
        // Only for a folder the repo does not have: a full rescan must not send one write per folder.
        // The record makes a late echo queue the folder, so a workspace delete meanwhile still prunes it.
        if (this.batching) {
          // The children's puts make the folder too. One that did not land is looked at again.
          await this.writeRepoLater({ op: 'mkdir', repoRel }, { plainRel }, (made) => {
            if (made === 'changed') this.enqueueRepo(repoRel);
            if (made === 'failed') this.enqueueAgain(plainRel);
          });
        } else {
          const made = await this.writeRepoOne({ op: 'mkdir', repoRel }, { plainRel });
          if (made === 'changed') this.enqueueRepo(repoRel);
          if (made !== 'ok') return;
        }
      }
    }
    return this.forwardChildren(plainRel, walk);
  }

  /**
   * forwardDir while a write at the folder's path is unconfirmed: the repo is not read. A recorded file there is
   * removed with the recorded nonce as expect; the folder is made only after that (M7 design 5.5).
   */
  private async forwardDirUnconfirmed(plainRel: string, repoRel: string): Promise<boolean> {
    const entry = this.state.get(plainRel);
    if (entry !== undefined) {
      const removed = await this.writeRepoOne({ op: 'remove', repoRel, nonce: entry.cipherNonce }, { plainRel });
      if (removed === 'changed') this.enqueueRepo(repoRel);
      if (removed !== 'ok') return false;
      this.state.delete(plainRel);
      this.counters.repoDeletes++;
    }
    const made = await this.writeRepoOne({ op: 'mkdir', repoRel }, { plainRel });
    if (made === 'changed') this.enqueueRepo(repoRel);
    return made === 'ok';
  }

  private async forwardChildren(plainRel: string, walk?: Walk): Promise<void> {
    const names = await this.fs.readdir(this.wsAbs(plainRel));
    this.check();
    // A .gitignore written here since the rules were last read (even during this walk) applies to
    // everything below; the children skip this comparison.
    if (await this.dirRulesOutdated(plainRel)) await this.reloadRulesSafe();
    // The folder's own .gitignore first, so a new folder's siblings are judged by its rules.
    const ordered = [...names.filter((n) => n === GITIGNORE), ...names.filter((n) => n !== GITIGNORE)];
    for (const name of ordered) {
      await this.between(walk);
      await this.forwardSafe(joinRel(plainRel, name), true, walk);
    }
    const present = new Set(names);
    const vanished = [...this.state.inWorkspace.childrenOf(plainRel)].filter((name) => !present.has(name));
    for (const name of vanished) {
      await this.between(walk);
      await this.forwardSafe(joinRel(plainRel, name), true, walk);
    }
  }

  private async forwardMissing(plainRel: string): Promise<void> {
    this.dropPendingUnder('w:', plainRel);
    const wasFile = this.state.has(plainRel);
    // Emptied folders are pruned once each at the end, deepest first, not once per removed file.
    const parents = new Set<string>();
    try {
      for (const [key, entry] of [...this.state]) {
        if (!isAtOrUnder(key, plainRel)) continue;
        if (!(await this.insideRepo(entry.repoRel))) continue;
        const stale = (await this.unconfirmedAt(entry.repoRel)) === 'stale';
        // Adopting a remembered write may have changed or dropped the record.
        const current = this.state.get(key);
        if (current === undefined) continue;
        // While a write is unconfirmed the record stands for the repo (M7 design 5.5).
        const nonce = stale ? current.cipherNonce : await this.nonceOf(current.repoRel);
        if (nonce === current.cipherNonce) {
          const w: RepoWrite = { op: 'remove', repoRel: current.repoRel, nonce };
          const settle = (removed: WriteOutcome): void => {
            if (removed === 'ok') {
              this.state.delete(key);
              this.counters.repoDeletes++;
              this.noteChange(key);
            } else if (removed === 'changed') {
              // Written since the check above: bring its content back.
              this.state.delete(key);
              this.enqueueRepo(current.repoRel);
            } else if (removed === 'failed') {
              // Only a batched one gets here failed.
              this.enqueueAgain(key);
            }
          };
          if (this.emptied !== undefined) {
            const parent = parentRel(current.repoRel);
            if (parent !== '') this.emptied.add(parent);
            await this.writeRepoLater(w, { plainRel: key }, settle);
            continue;
          }
          const removed = await this.writeRepoOne(w, { plainRel: key });
          settle(removed);
          if (removed === 'ok') parents.add(parentRel(current.repoRel));
          continue;
        }
        this.state.delete(key);
        if (nonce !== undefined) {
          // The repo changed since the last sync (e.g. git pull): bring its content back.
          this.enqueueRepo(current.repoRel);
        }
      }
    } catch (err) {
      // A later remove threw: the retry no longer sees the files already removed, so their folders are pruned now or
      // stay behind. Best effort: the remove's error is the one the retry acts on. Not once the engine stops.
      for (const parent of [...parents].sort(deepestFirst)) {
        if (this.halted) break;
        await this.pruneRepo(parent).catch(() => undefined);
      }
      throw err;
    }
    for (const parent of [...parents].sort(deepestFirst)) await this.pruneRepo(parent);
    if (wasFile) return;
    // What is left of a folder: subfolders without files, which would bring it back at the next full rescan.
    const repoRel = this.encryptRel(plainRel, false);
    if (repoRel === undefined) return;
    if (!(await this.insideRepo(repoRel))) return;
    if ((await this.unconfirmedUnder(repoRel)) === 'stale') {
      // An unconfirmed mkdir does not show yet: look again once it does.
      this.recheckLater(`w:${plainRel}`);
      return;
    }
    const st = await this.lstat(this.repoAbs(repoRel));
    this.check();
    if (!st?.isDirectory()) return;
    for (const dir of await this.emptyRepoFolders(repoRel)) if (!parents.has(dir)) await this.pruneRepo(dir);
  }

  /** The folders at or below a repo folder that hold nothing. A name that is not an encrypted one is left alone. */
  private async emptyRepoFolders(dir: string): Promise<string[]> {
    const entries = await this.fs.readdir(this.repoAbs(dir), { withFileTypes: true });
    this.check();
    if (entries.length === 0) return [dir];
    const empty: string[] = [];
    for (const entry of entries) {
      const rel = joinRel(dir, entry.name);
      if (entry.isDirectory() && this.decryptRel(rel) !== undefined) empty.push(...(await this.emptyRepoFolders(rel)));
    }
    return empty;
  }

  /**
   * Whether a repo folder holds only files as they were last synced, at any depth: then it is the engine's own state and
   * no change of the repo. A file whose last write does not show yet counts as synced (M7 design 5.5).
   */
  private async repoFolderAsSynced(dir: string): Promise<boolean> {
    const entries = await this.fs.readdir(this.repoAbs(dir), { withFileTypes: true });
    this.check();
    for (const entry of entries) {
      const rel = joinRel(dir, entry.name);
      const plainRel = this.decryptRel(rel);
      if (plainRel === undefined || neverSynced(plainRel)) return false;
      if (entry.isDirectory()) {
        if (!(await this.repoFolderAsSynced(rel))) return false;
        continue;
      }
      if (!entry.isFile()) return false;
      if ((await this.unconfirmedAt(rel)) === 'stale') continue;
      const record = this.state.get(plainRel);
      if (record === undefined || (await this.nonceOf(rel)) !== record.cipherNonce) return false;
    }
    return true;
  }

  // ---- repo → workspace --------------------------------------------------------------------

  /**
   * `folder`: reached from `reverseDir`, which has come through the folders above and found no link. They are looked at
   * again only for a folder and for a path that is gone. What is read through a link that took a folder's place since
   * then is no more than this project's key made for this very path.
   */
  private async reverse(repoRel: string, folder?: WalkedFolder, walk?: Walk): Promise<void> {
    this.check();
    if (repoRel === '') return this.reverseDir('', '', undefined, walk);
    if (neverSynced(repoRel)) return;
    const walked = folder !== undefined && !this.unconfirmed.has(repoRel);
    if (!walked && !(await this.insideRepo(repoRel))) return;
    const seen = await this.unconfirmedAt(repoRel);
    if (seen === 'stale') {
      // The repo still shows what was there before the engine's own write: not a change to bring over.
      this.recheckLater(`r:${repoRel}`);
      return;
    }
    const st = await this.lstat(this.repoAbs(repoRel));
    this.check();
    if (walked && !st?.isFile() && !(await this.insideRepo(repoRel))) return;
    if (st === undefined) return this.reverseMissing(repoRel);
    if (!st.isFile() && !st.isDirectory()) {
      this.report({ code: 'UNSUPPORTED_ENTRY', repoRel });
      return;
    }
    const plainRel = folder === undefined ? this.decryptRel(repoRel) : this.decryptIn(folder.plainRel, lastSegment(repoRel));
    if (plainRel === undefined) {
      this.report({ code: 'MALFORMED_NAME', repoRel });
      return;
    }
    // decryptPath accepts `.git` and `.sbtmp-` names, so the plaintext path needs the same rule.
    if (neverSynced(plainRel)) return;
    this.forgetIgnoredDirs(plainRel);
    if (st.isDirectory() && seen === 'echo') {
      // The engine's own mkdir, shown late. A folder has no record to tell the echo apart, so if the workspace deleted
      // it meanwhile it is not made again: the forward the adoption queued prunes it.
      const ws = await this.lstat(this.wsAbs(plainRel));
      this.check();
      if (ws === undefined) return;
    }
    return st.isDirectory() ? this.reverseDir(repoRel, plainRel, folder, walk) : this.reverseFile(repoRel, plainRel);
  }

  private decryptRel(repoRel: string): string | undefined {
    return this.decrypted(() => this.keys.names.decryptPath(repoRel));
  }

  /** `decryptRel` for an entry of a folder whose own path is known. */
  private decryptIn(dir: string, name: string): string | undefined {
    return this.decrypted(() => joinRel(dir, this.keys.names.decryptName(dir, name)));
  }

  private decrypted(decrypt: () => string): string | undefined {
    this.requireKey(this.keys.nameKey);
    try {
      return decrypt();
    } catch (err) {
      if (err instanceof DecryptionError) return undefined;
      throw err;
    }
  }

  private async reverseFile(repoRel: string, plainRel: string): Promise<void> {
    const entry = this.state.get(plainRel);
    const nonce = await this.nonceOf(repoRel);
    if (entry !== undefined && entry.repoRel === repoRel && nonce !== undefined && entry.cipherNonce === nonce) {
      this.record?.agreed(repoRel);
      return;
    }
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
    if (st?.isDirectory()) {
      if (await this.removeSyncedFolder(plainRel, repoRel)) return this.reverseFile(repoRel, plainRel);
      return this.kindConflict(plainRel, repoRel, { dir: false, ...repo });
    }
    if (st !== undefined && !st.isFile()) {
      this.report({ code: 'UNSUPPORTED_ENTRY', plainRel });
      return;
    }
    const wsData = st === undefined ? undefined : await this.fs.readFile(wsAbs);
    this.check();
    const wsHash = wsData === undefined ? undefined : sha256hex(wsData);
    if (wsHash === repoHash) {
      this.setSynced(plainRel, { repoRel, plainHash: repoHash, cipherNonce: repo.nonce });
    } else if (wsData === undefined || (entry !== undefined && wsHash === entry.plainHash)) {
      const written = await this.writeWorkspace(plainRel, repoRel, repo, { ready: () => this.stillHolds(wsAbs, wsHash) });
      // Saved, made or deleted since it was read above: judged again as it is now.
      if (written === 'changed') return this.reverseFile(repoRel, plainRel);
    } else {
      await this.fileConflict(plainRel, repoRel, wsData, repo);
    }
  }

  /**
   * Makes room for a file the repo has in place of a synced folder. False when that folder is not only what was last
   * synced, or something is saved in it meanwhile: what is left there stays.
   */
  private async removeSyncedFolder(plainRel: string, repoRel: string): Promise<boolean> {
    // The repo does not show a write of the engine below it yet: what it shows may be older than that write.
    if ((await this.unconfirmedUnder(repoRel)) === 'stale') return false;
    const folders = await this.workspaceFolderAsSynced(plainRel);
    if (folders === undefined) return false;
    for (const [key, entry] of [...this.state]) {
      if (!isAtOrUnder(key, plainRel)) continue;
      const wsAbs = this.wsAbs(key);
      const st = await this.lstat(wsAbs);
      this.check();
      // Otherwise deleted here too.
      if (st !== undefined) {
        // Never for a record of the path itself: the user made a folder of a synced file.
        if (!(await this.stillHolds(wsAbs, entry.plainHash))) return false;
        this.record?.changing([entry.repoRel]);
        await this.fs.unlink(wsAbs);
        this.check();
        this.counters.workspaceDeletes++;
        this.noteChange(key);
      }
      this.state.delete(key);
    }
    for (const folder of folders) {
      try {
        await this.fs.rmdir(this.wsAbs(folder));
      } catch (err) {
        // Something new in it.
        if (['ENOTEMPTY', 'EEXIST'].includes(errorCode(err) ?? '')) return false;
        throw err;
      }
      this.check();
    }
    return true;
  }

  /**
   * As `repoFolderAsSynced`, for a workspace folder: it and the folders below it, deepest first, or undefined when
   * there is anything but files as they were last synced (an edited or a new file, an ignored one, a link). A folder
   * without files holds nothing to keep.
   */
  private async workspaceFolderAsSynced(dir: string): Promise<string[] | undefined> {
    const entries = await this.fs.readdir(this.wsAbs(dir), { withFileTypes: true });
    this.check();
    const folders: string[] = [];
    for (const entry of entries) {
      const plainRel = joinRel(dir, entry.name);
      if (entry.isDirectory()) {
        const below = await this.workspaceFolderAsSynced(plainRel);
        if (below === undefined) return undefined;
        folders.push(...below);
        continue;
      }
      const record = entry.isFile() ? this.state.get(plainRel) : undefined;
      if (record === undefined || !(await this.stillHolds(this.wsAbs(plainRel), record.plainHash))) return undefined;
    }
    return [...folders, dir];
  }

  private async reverseDir(repoRel: string, plainRel: string, folder?: WalkedFolder, walk?: Walk): Promise<void> {
    // The workspace deleted the folder and the forward direction has not seen that yet: not made again, or it would come
    // back empty. Its files keep their records, so they are not written either; a new one makes the folders above it.
    let gone = false;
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
        const unchanged = entry !== undefined && (await this.stillHolds(wsAbs, entry.plainHash));
        if (!unchanged) {
          // The workspace put the file where a synced folder was, and the repo still shows that folder.
          if (await this.repoFolderAsSynced(repoRel)) return this.forwardSafe(plainRel);
          return this.kindConflict(plainRel, repoRel, { dir: true });
        }
        // The repo replaced a synced file with a folder and the workspace copy is unedited.
        this.record?.changing([repoRel]);
        await this.fs.unlink(wsAbs);
        this.check();
        this.state.delete(plainRel);
        this.counters.workspaceDeletes++;
        this.noteChange(plainRel);
      }
      gone = st === undefined && ((folder?.gone ?? false) || this.state.inWorkspace.hasUnder(plainRel));
      // A walk has made the folders above it, so one that is missing was deleted since, and this one with it.
      if (!gone) gone = !(await this.makeFolder(wsAbs, folder !== undefined));
      this.check();
    }
    const entries: Dirent[] = await this.fs.readdir(this.repoAbs(repoRel), { withFileTypes: true });
    this.check();
    const at: AheadFolder = { repoRel, entries, next: 0 };
    walk?.folders.push(at);
    try {
      for (const { name } of entries) {
        await this.between(walk);
        const rel = joinRel(repoRel, name);
        if (walk !== undefined && (await this.sameAhead(walk, rel, plainRel))) {
          at.next++;
          continue;
        }
        at.next++;
        await this.reverseSafe(rel, { plainRel, gone }, walk);
      }
    } finally {
      walk?.folders.pop();
    }
    const present = new Set(entries.map(({ name }) => name));
    const vanished = [...this.state.inRepo.childrenOf(repoRel)].filter((name) => !present.has(name));
    for (const name of vanished) {
      await this.between(walk);
      await this.reverseSafe(joinRel(repoRel, name), { plainRel, gone: false }, walk);
    }
  }

  /** `below`: only in a folder that is there. False when it is not. */
  private async makeFolder(abs: string, below: boolean): Promise<boolean> {
    if (!below) {
      await this.fs.mkdir(abs, { recursive: true });
      return true;
    }
    try {
      await this.fs.mkdir(abs);
      return true;
    } catch (err) {
      const code = errorCode(err);
      if (code === 'ENOENT') return false;
      if (code !== 'EEXIST') throw err;
      // A folder is as good; anything else throws here.
      return this.makeFolder(abs, false);
    }
  }

  private async reverseMissing(repoRel: string): Promise<void> {
    this.dropPendingUnder('r:', repoRel);
    const missingPlain = this.decryptRel(repoRel);
    if (missingPlain !== undefined) this.dropPendingUnder('w:', missingPlain);
    let touched = false;
    for (const [plainRel, entry] of [...this.state]) {
      if (!isAtOrUnder(entry.repoRel, repoRel)) continue;
      touched = true;
      if ((await this.unconfirmedAt(entry.repoRel)) === 'stale') {
        this.recheckLater(`r:${repoRel}`);
        continue;
      }
      // Adopting a remembered write may have dropped the record.
      if (!this.state.has(plainRel)) continue;
      if (!(await this.insideWorkspace(plainRel))) continue;
      const wsAbs = this.wsAbs(plainRel);
      const st = await this.lstat(wsAbs);
      this.check();
      if (st === undefined || !st.isFile()) {
        this.state.delete(plainRel);
        continue;
      }
      if (!(await this.stillHolds(wsAbs, entry.plainHash))) {
        // Edited since the last sync: write it back instead of deleting it.
        await this.forwardSafe(plainRel);
        continue;
      }
      this.record?.changing([entry.repoRel]);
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
    if ((await this.unconfirmedUnder(repoRel)) === 'stale') {
      this.recheckLater(`r:${repoRel}`);
      return;
    }
    const st = await this.lstat(this.wsAbs(missingPlain));
    this.check();
    if (st?.isDirectory()) await pruneEmptyDirs(this.fs, this.workspaceRoot, this.wsAbs(missingPlain));
  }

  // ---- git writes --------------------------------------------------------------------------
  //
  // Both refuse before they change anything instead of going through reverseSafe/forwardSafe: those turn a file
  // changed on both sides into a conflict copy and report I/O failures instead of throwing.

  /**
   * `repoRel` is the encrypted name of `plainRel`, `plainRel` is canonical and a path the sync handles, and
   * neither side has a symlinked folder on the way.
   */
  private async gitPathPair(plainRel: string, repoRel: string): Promise<boolean> {
    if (neverSynced(plainRel) || this.encryptRel(plainRel, false) !== repoRel) return false;
    // encryptPath normalizes (`./a`, `a//b`); the records are keyed by the canonical path only.
    if (this.decryptRel(repoRel) !== plainRel) return false;
    return (await this.insideWorkspace(plainRel)) && (await this.insideRepo(repoRel));
  }

  /** The bytes of a regular file; `undefined` when it is absent, a folder or a link. */
  private async regularFile(abs: string): Promise<Buffer | undefined> {
    const st = await this.lstat(abs);
    this.check();
    if (st === undefined || !st.isFile()) return undefined;
    let data: Buffer;
    try {
      data = await this.fs.readFile(abs);
    } catch (err) {
      if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) return undefined;
      throw err;
    }
    this.check();
    return data;
  }

  /** What the repo holds at `repoRel`, to compare two moments: nothing, a ciphertext by its nonce, or anything else. */
  private async repoMark(repoRel: string): Promise<RepoMark> {
    for (let attempt = 1; ; attempt++) {
      const st = await this.lstat(this.repoAbs(repoRel));
      this.check();
      if (st === undefined) return 'absent';
      if (st.isDirectory()) return 'dir';
      if (!st.isFile()) return 'other';
      const head = await readHead(this.fs, this.repoAbs(repoRel));
      this.check();
      // Gone since the lstat: a write of the host landed in between. That is not an unreadable file, which would pass
      // for someone else's change and drop what is remembered about the engine's own writes. Look again.
      if (head === undefined && attempt < REPO_MARK_ATTEMPTS) continue;
      const nonce = head === undefined ? undefined : headNonce(head);
      return nonce === undefined ? 'nonce:unreadable' : nonceMark(nonce);
    }
  }

  private async mergeWrite(
    plainRel: string,
    repoRel: string,
    baseCipher: Buffer,
    text: Buffer,
  ): Promise<MergeWriteOutcome> {
    this.check();
    if (!(await this.gitPathPair(plainRel, repoRel))) return 'unsupported';
    // Before the repo is read or caught up with: it does not show the engine's last write yet.
    if ((await this.unconfirmedAt(repoRel)) === 'stale') return 'stale';
    const repoData = await this.regularFile(this.repoAbs(repoRel));
    if (repoData === undefined || !repoData.equals(baseCipher) || !isEncrypted(baseCipher)) return 'stale';
    const baseNonce = parseHeader(baseCipher).nonce.toString('hex');
    let entry = this.state.get(plainRel);
    // The engine has not synced this file yet.
    if (entry === undefined || entry.repoRel !== repoRel) return 'stale';
    const wsAbs = this.wsAbs(plainRel);
    const wsData = await this.regularFile(wsAbs);
    if (wsData === undefined || sha256hex(wsData) !== entry.plainHash) return 'edited';
    if (entry.cipherNonce !== baseNonce) {
      // Git wrote the repo file and the workspace is clean: catch up, then the records must match the stage.
      // reverse keeps the records exact, so a later failed repo write leaves the text as an ordinary edit.
      const conflicts = this.counters.conflicts;
      await this.reverse(repoRel);
      // A save that landed during the catch-up became a conflict copy; the path no longer holds what was checked.
      if (this.counters.conflicts !== conflicts) return 'edited';
      entry = this.state.get(plainRel);
      if (entry === undefined || entry.repoRel !== repoRel || entry.cipherNonce !== baseNonce) return 'stale';
      const caughtUp = await this.regularFile(wsAbs);
      if (caughtUp === undefined || sha256hex(caughtUp) !== entry.plainHash) return 'stale';
    }
    // Checked again right before each write: git may have written the repo file, or a folder on the way may
    // have become a symlink, since the checks above.
    if ((await this.nonceOf(repoRel)) !== baseNonce) return 'stale';
    if (!(await this.insideWorkspace(plainRel))) return 'unsupported';
    // The workspace first: should the repo write fail, the text stays there as an ordinary edit. For the next engine
    // too, so the record keeps its line here.
    const { plainHash } = entry;
    if (!(await atomicWrite(this.fs, wsAbs, text, { ready: () => this.stillHolds(wsAbs, plainHash) }))) return 'edited';
    this.check();
    this.counters.workspaceWrites++;
    this.noteChange(plainRel);
    // Host git writes the clone outside the queue. The host looks at the nonce once more right before it renames the
    // new file into place, so only the moment between the two remains. Should the repo move on here, the workspace
    // text and the repo both changed since the last sync, and the next forward keeps the text as the engine's usual
    // conflict copy.
    if ((await this.nonceOf(repoRel)) !== baseNonce) return 'stale';
    if (!(await this.insideRepo(repoRel))) return 'unsupported';
    const written = await this.writeRepo(plainRel, repoRel, text, sha256hex(text), { kind: 'nonce', nonce: baseNonce });
    // Not written: the workspace holds the text as an ordinary edit; the caller does not mark the path resolved.
    return written === 'ok' ? 'written' : 'stale';
  }

  private async settle(plainRel: string, repoRel: string, deleteWorkspace: boolean): Promise<SettleOutcome> {
    this.check();
    if (!(await this.gitPathPair(plainRel, repoRel))) return 'unsettled';
    if ((await this.unconfirmedUnder(repoRel)) === 'stale') return 'unsettled';
    const wsAbs = this.wsAbs(plainRel);
    const repoAbs = this.repoAbs(repoRel);
    const wsSt = await this.lstat(wsAbs);
    const repoSt = await this.lstat(repoAbs);
    this.check();
    // A folder would be walked by forward or moved aside as a conflict copy; a link is not synced.
    if ((wsSt !== undefined && !wsSt.isFile()) || (repoSt !== undefined && !repoSt.isFile())) return 'unsettled';
    let checked = 'absent';
    if (repoSt !== undefined) {
      // Checked before the delete. A repo file the engine has not caught up with is left to the queue.
      const entry = this.state.get(plainRel);
      const nonce = await this.nonceOf(repoRel);
      if (entry === undefined || entry.repoRel !== repoRel || nonce === undefined || entry.cipherNonce !== nonce) {
        return 'unsettled';
      }
      checked = `nonce:${nonce}`;
    }
    let deleted = false;
    if (deleteWorkspace && wsSt !== undefined) {
      // Checked again right before the delete: git may have written the repo file, or a workspace folder on
      // the way may have become a symlink, since the checks above.
      if ((await this.repoMark(repoRel)) !== checked) return 'unsettled';
      if (!(await this.insideWorkspace(plainRel))) return 'unsettled';
      // In this job: deleted outside the queue, a reverse pass in between would write the repo file back. The record
      // keeps its line, so that the next engine takes it for the user's deletion.
      await this.fs.unlink(wsAbs);
      this.check();
      this.counters.workspaceDeletes++;
      this.noteChange(plainRel);
      deleted = true;
    }
    const wsBefore = await this.regularFile(wsAbs);
    // Without a delete, narrows the window only: git may still write in the milliseconds between this read and
    // forward's. Then forward keeps both sides as usual (a conflict copy) and this ends `unsettled`, so the caller
    // never stages the path. After this job's delete, forward always runs: it deletes the repo file, or, when git
    // wrote it meanwhile, drops the record and queues the reverse that brings git's text back.
    if (!deleted && (await this.repoMark(repoRel)) !== checked) return 'unsettled';
    // Unless git wrote meanwhile, the repo side matches the records, so this writes the workspace file, deletes
    // the repo one, or does nothing.
    await this.forward(plainRel);
    const wsAfter = await this.regularFile(wsAbs);
    const wsNow = await this.lstat(wsAbs);
    const repoNow = await this.lstat(repoAbs);
    this.check();
    if (wsNow === undefined && repoNow === undefined) return 'absent';
    if (wsBefore === undefined || wsAfter === undefined || !wsAfter.equals(wsBefore)) return 'unsettled';
    const entry = this.state.get(plainRel);
    const nonce = await this.nonceOf(repoRel);
    const settled =
      entry !== undefined &&
      entry.repoRel === repoRel &&
      entry.plainHash === sha256hex(wsAfter) &&
      nonce !== undefined &&
      entry.cipherNonce === nonce;
    return settled ? 'file' : 'unsettled';
  }

  // ---- rekey -------------------------------------------------------------------------------

  private async rekeyAll(checkLong: () => void): Promise<RepoRekeyResult> {
    checkLong();
    const { version, key } = this.keys.active;
    this.requireKey(key);
    const result: RepoRekeyResult = {
      version,
      rewritten: 0,
      current: 0,
      unavailable: 0,
      unavailableVersions: [],
      newer: 0,
      changed: 0,
      failed: 0,
      missingVersions: [],
      skipped: 0,
    };
    const unavailable = new Set<number>();
    const missing = new Set<number>();
    const walk = async (dir: string): Promise<void> => {
      const listed = await this.retry(() => this.fs.readdir(this.repoAbs(dir)), checkLong);
      this.check();
      if (!listed.ok) {
        result.failed++;
        this.report({ code: 'IO_ERROR', repoRel: dir });
        return;
      }
      for (const name of listed.value) {
        checkLong();
        const repoRel = joinRel(dir, name);
        if (neverSynced(repoRel)) continue;
        const probed = await this.retry(() => this.rekeyEntry(repoRel), checkLong);
        if (!probed.ok) {
          result.failed++;
          this.report({ code: 'IO_ERROR', repoRel });
          continue;
        }
        if (probed.value === 'gone') continue;
        if (probed.value === 'dir') {
          await walk(repoRel);
          continue;
        }
        if (probed.value === 'skip') {
          result.skipped++;
          continue;
        }
        const done = await this.retry(
          () => this.rekeyFile(repoRel, version, key, (late) => count(repoRel, late)),
          checkLong,
        );
        if (!done.ok) {
          result.failed++;
          this.report({ code: 'IO_ERROR', repoRel });
          continue;
        }
        // Undefined: batched, counted when its result arrives.
        if (done.value !== undefined) count(repoRel, done.value);
      }
    };
    const count = (repoRel: string, outcome: RekeyOutcome): void => {
      switch (outcome.kind) {
        case 'rewritten':
        case 'current':
        case 'newer':
        case 'changed':
        case 'skipped':
          result[outcome.kind]++;
          break;
        case 'refused':
          result.failed++;
          break;
        case 'unavailable':
          result.unavailable++;
          unavailable.add(outcome.version);
          break;
        case 'missing-key':
          result.failed++;
          missing.add(outcome.version);
          break;
        case 'failed':
          result.failed++;
          this.report({ code: outcome.code, repoRel });
          break;
      }
    };
    await this.batched(() => walk(''));
    result.unavailableVersions = [...unavailable].sort((a, b) => a - b);
    result.missingVersions = [...missing].sort((a, b) => a - b);
    return result;
  }

  private async rekeyEntry(repoRel: string): Promise<'gone' | 'dir' | 'file' | 'skip'> {
    const st = await this.lstat(this.repoAbs(repoRel));
    this.check();
    if (st === undefined) return 'gone';
    if (st.isDirectory()) return 'dir';
    if (!st.isFile() || !(await this.insideRepo(repoRel))) return 'skip';
    return 'file';
  }

  /** `undefined` when the rewrite is batched: `late` gets its outcome when the result arrives. */
  private async rekeyFile(
    repoRel: string,
    version: number,
    key: Buffer,
    late: (outcome: RekeyOutcome) => void,
  ): Promise<RekeyOutcome | undefined> {
    if ((await this.unconfirmedAt(repoRel)) === 'stale') return { kind: 'changed' };
    const abs = this.repoAbs(repoRel);
    let data: Buffer;
    try {
      data = await this.fs.readFile(abs);
    } catch (err) {
      if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) return { kind: 'changed' };
      throw err;
    }
    this.check();
    if (!isEncrypted(data)) return { kind: 'failed', code: unreadableCode(data) };
    const header = parseHeader(data);
    if (header.projectId !== this.projectId) return { kind: 'failed', code: 'WRONG_PROJECT' };
    if (header.dekVersion === version) return { kind: 'current' };
    if (header.dekVersion > version) return { kind: 'newer' };
    if (this.unavailable.has(header.dekVersion)) return { kind: 'unavailable', version: header.dekVersion };
    const oldKey = this.keys.get(header.dekVersion);
    if (oldKey === undefined) return { kind: 'missing-key', version: header.dekVersion };
    this.requireKey(oldKey);
    const plainRel = this.decryptRel(repoRel);
    if (plainRel === undefined) return { kind: 'failed', code: 'MALFORMED_NAME' };
    // decryptPath accepts `.git` and `.sbtmp-` names; the sync never reads such files, so neither does the rekey.
    if (neverSynced(plainRel)) return { kind: 'skipped' };
    let plaintext: Buffer;
    try {
      ({ plaintext } = decryptFile({
        data,
        relPath: plainRel,
        getKey: (projectId, v) => (projectId === this.projectId ? this.keys.get(v) : undefined),
      }));
    } catch (err) {
      if (err instanceof DecryptionError) return { kind: 'failed', code: 'TAMPERED' };
      throw err;
    }
    this.requireKey(key);
    const next = encryptFile({ key, projectId: this.projectId, dekVersion: version, relPath: plainRel, plaintext });
    const oldNonce = header.nonce.toString('hex');
    // A cheap early answer; the writer checks the nonce again right before the rename.
    if ((await this.nonceOf(repoRel)) !== oldNonce) return { kind: 'changed' };
    const nextNonce = parseHeader(next).nonce.toString('hex');
    const before = this.state.get(plainRel);
    const synced = before !== undefined && before.repoRel === repoRel && before.cipherNonce === oldNonce;
    const w: RepoWrite = { op: 'put', repoRel, data: next, expect: { kind: 'nonce', nonce: oldNonce } };
    const record = synced ? { plainRel, plainHash: before.plainHash, nonce: nextNonce } : undefined;
    const settle = (written: WriteOutcome): RekeyOutcome => {
      if (written === 'changed') return { kind: 'changed' };
      if (written === 'skipped') return { kind: 'refused' };
      // Only a batched rewrite gets here failed; the file keeps its old version and the next rekey takes it.
      if (written === 'failed') return { kind: 'failed', code: 'IO_ERROR' };
      const entry = this.state.get(plainRel);
      if (entry !== undefined && entry.repoRel === repoRel && entry.cipherNonce === oldNonce) {
        this.state.set(plainRel, { ...entry, cipherNonce: nextNonce });
      }
      this.counters.repoWrites++;
      return { kind: 'rewritten' };
    };
    if (this.batching) {
      await this.writeRepoLater(w, record, (written) => late(settle(written)));
      return undefined;
    }
    return settle(await this.writeRepoOne(w, record));
  }
}
