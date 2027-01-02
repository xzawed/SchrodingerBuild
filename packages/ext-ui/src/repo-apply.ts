import { randomBytes } from 'node:crypto';
import { type Dirent, constants } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { FORMAT_VERSION, HEADER_LENGTH, MAGIC, TAG_LENGTH, parseHeader } from '@sbuild/crypto';
import {
  type RepoApplyResult,
  type RepoExpect,
  type RepoOp,
  type RepoOpResult,
  isWellFormedOp,
  parseRepoApplyArgs,
} from '@sbuild/ext-protocol';
import { TEMP_PREFIX } from './clone-check.js';

/*
 * The host side of `sbuild.ui.repo.apply` (M7 design 5.4): the container writes ciphertext to the outbox and the host
 * checks it and writes the clone. No `vscode` here. Nothing is decrypted: names are checked for their shape only and
 * entries for their header. No link is followed in the clone or the outbox: every path is looked at with `lstat`, and a
 * symlink, junction or other entry is neither a folder nor a file. Results and log lines carry kinds and counts only.
 */

/** The session's own clone and outbox, from the host's session record, never from the container. */
export interface RepoApplySession {
  clonePath: string;
  projectId: string;
  outboxPath: string;
}

/** The `node:fs/promises` functions this module uses, so tests can inject failures. */
export interface RepoApplyFs {
  lstat: typeof fsp.lstat;
  open: typeof fsp.open;
  rename: typeof fsp.rename;
  unlink: typeof fsp.unlink;
  mkdir: typeof fsp.mkdir;
  rmdir: typeof fsp.rmdir;
  readdir: typeof fsp.readdir;
}

const nodeFs: RepoApplyFs = {
  lstat: fsp.lstat,
  open: fsp.open,
  rename: fsp.rename,
  unlink: fsp.unlink,
  mkdir: fsp.mkdir,
  rmdir: fsp.rmdir,
  readdir: fsp.readdir,
};

/** Header and tag: the shortest ciphertext the format allows. */
const MIN_ENTRY_BYTES = HEADER_LENGTH + TAG_LENGTH;
const COPY_BUFFER_BYTES = 1024 * 1024;
/** M7 spike S2: a rename over a file the container was reading failed with EPERM and cleared within 125 ms. */
export const RENAME_RETRY_MS: readonly number[] = [25, 75, 200];
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const posixFlag = (name: 'O_NONBLOCK' | 'O_NOFOLLOW'): number => (constants as Record<string, number | undefined>)[name] ?? 0;
/**
 * Reading what the container may have swapped since the `lstat`: a FIFO opens without waiting for a writer (a blocking
 * open would hold a libuv thread of the extension host for good), and a final symlink is refused. Both are POSIX only;
 * on Windows the handle's file ID check catches the swap.
 */
const READ_FLAGS = constants.O_RDONLY | posixFlag('O_NONBLOCK') | posixFlag('O_NOFOLLOW');

const errorCode = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};
const isMissing = (err: unknown) => ['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Ends a put early with this result; anything else thrown is `failed`. */
class Answer extends Error {
  constructor(readonly result: RepoOpResult) {
    super(result.kind);
  }
}

type Target = { kind: 'absent' } | { kind: 'file'; nonce: string | undefined } | { kind: 'dir' } | { kind: 'other' };

/** Every op answers `no-session` when the arguments pass the check; otherwise the call is `invalid`. */
export function noSessionResult(raw: unknown): RepoApplyResult {
  const args = parseRepoApplyArgs(raw);
  if (args === undefined) return { invalid: true };
  return { results: args.ops.map(() => ({ kind: 'no-session' })) };
}

function countLine(results: readonly RepoOpResult[]): string | undefined {
  if (results.every((r) => r.kind === 'ok')) return undefined;
  const count = (kind: RepoOpResult['kind']) => results.filter((r) => r.kind === kind).length;
  return `repo apply: ok=${count('ok')} changed=${count('changed')} rejected=${count('rejected')} failed=${count('failed')} no-session=${count('no-session')}`;
}

/**
 * A call this slow gets a log line of its own. The container gives a call up after 30 s and then writes again, which
 * nothing here shows: what a slow disk or a scanner does to the clone's folder is seen in these times.
 */
export const SLOW_APPLY_MS = 5_000;

/**
 * Applies one session's calls, one at a time and in the order they came; the ops of a call in order, each on its own
 * (an op that is not `ok` does not stop the next). `close` ends the session's writing (design 5.6).
 */
export class RepoApplier {
  private readonly fs: RepoApplyFs;
  private readonly log: (line: string) => void;
  private readonly renameRetryMs: readonly number[];
  private readonly now: () => number;
  private chain: Promise<unknown> = Promise.resolve();
  /** Set by `close`: a call that comes after it answers `no-session` for every op. */
  private closed = false;
  /** Set once `close` stopped waiting: no op starts, a copy stops, and nothing is renamed into the clone. */
  private cleaning = false;

  constructor(
    private readonly session: RepoApplySession,
    opts: { log?(line: string): void; fs?: RepoApplyFs; renameRetryMs?: readonly number[]; now?: () => number } = {},
  ) {
    this.fs = opts.fs ?? nodeFs;
    this.log = opts.log ?? (() => undefined);
    this.renameRetryMs = opts.renameRetryMs ?? RENAME_RETRY_MS;
    this.now = opts.now ?? (() => performance.now());
  }

  /** Never throws. */
  apply(raw: unknown): Promise<RepoApplyResult> {
    const args = parseRepoApplyArgs(raw);
    if (args === undefined) {
      this.log('repo apply: invalid arguments');
      return Promise.resolve({ invalid: true });
    }
    if (this.closed) return Promise.resolve(this.answer(args.ops.map(() => ({ kind: 'no-session' }))));
    const came = this.now();
    const run = this.chain.then(async () => {
      const result = await this.run(args.ops);
      // From when the call came: the container's limit runs while it waits for the calls before it, too.
      const ms = Math.round(this.now() - came);
      if (ms >= SLOW_APPLY_MS) this.log(`repo apply: slow: ops=${args.ops.length} ms=${ms}`);
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Takes no new call, waits up to `waitMs` for the calls already taken (all their ops), then marks the start of the
   * cleanup: an op that has not started answers `no-session`, a `put` stops its copy at the next buffer, and one past
   * its copy renames nothing.
   */
  async close(waitMs: number): Promise<void> {
    this.closed = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.chain, new Promise((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);
    this.cleaning = true;
  }

  private async run(ops: readonly RepoOp[]): Promise<RepoApplyResult> {
    const results: RepoOpResult[] = [];
    for (const op of ops) {
      if (this.cleaning) {
        results.push({ kind: 'no-session' });
        continue;
      }
      try {
        results.push(await this.one(op));
      } catch {
        results.push({ kind: 'failed' });
      }
    }
    return this.answer(results);
  }

  private answer(results: RepoOpResult[]): RepoApplyResult {
    const line = countLine(results);
    if (line !== undefined) this.log(line);
    return { results };
  }

  private one(op: RepoOp): Promise<RepoOpResult> {
    if (!isWellFormedOp(op)) return Promise.resolve({ kind: 'rejected' });
    switch (op.op) {
      case 'put':
        return this.put(op.path, op.entry, op.expect);
      case 'remove':
        return this.remove(op.path, op.expect.nonce);
      case 'mkdir':
        return this.mkdir(op.path);
      case 'prune':
        return this.prune(op.path);
    }
  }

  private at(parts: readonly string[]): string {
    return join(this.session.clonePath, ...parts);
  }

  /** The existing folders from below the clone root to the parent of `path` are real folders (the root is not looked at). */
  private async ancestorsAreFolders(path: string): Promise<boolean> {
    const parts = path.split('/');
    for (let k = 1; k < parts.length; k++) {
      let st;
      try {
        st = await this.fs.lstat(this.at(parts.slice(0, k)));
      } catch (err) {
        if (isMissing(err)) return true;
        throw err;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    }
    return true;
  }

  private async target(abs: string): Promise<Target> {
    let st;
    try {
      st = await this.fs.lstat(abs);
    } catch (err) {
      if (isMissing(err)) return { kind: 'absent' };
      throw err;
    }
    if (st.isSymbolicLink()) return { kind: 'other' };
    if (st.isDirectory()) return { kind: 'dir' };
    if (!st.isFile()) return { kind: 'other' };
    return { kind: 'file', nonce: await this.headerNonce(abs) };
  }

  private async headerNonce(abs: string): Promise<string | undefined> {
    const handle = await this.fs.open(abs, READ_FLAGS);
    try {
      const head = Buffer.alloc(MIN_ENTRY_BYTES);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      return parseHeader(head.subarray(0, bytesRead)).nonce.toString('hex');
    } catch {
      return undefined;
    } finally {
      await handle.close();
    }
  }

  /** Makes the missing folders below the clone root up to `parts`; `false` if an existing one is not a real folder. */
  private async makeFolders(parts: readonly string[]): Promise<boolean> {
    for (let k = 1; k <= parts.length; k++) {
      const abs = this.at(parts.slice(0, k));
      for (let attempt = 0; ; attempt++) {
        let st;
        try {
          st = await this.fs.lstat(abs);
        } catch (err) {
          if (errorCode(err) !== 'ENOENT') throw err;
          try {
            await this.fs.mkdir(abs);
            break;
          } catch (made) {
            // Made by someone else in between: look at it again.
            if (errorCode(made) === 'EEXIST' && attempt === 0) continue;
            throw made;
          }
        }
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
        break;
      }
    }
    return true;
  }

  /** Header checks (design 5.4 step 3): magic, version 1, the session's project and at least the minimum size. */
  private headerOk(head: Buffer, size: number): boolean {
    if (size < MIN_ENTRY_BYTES || head.length < HEADER_LENGTH) return false;
    if (!head.subarray(0, MAGIC.length).equals(MAGIC) || head[MAGIC.length] !== FORMAT_VERSION) return false;
    try {
      return parseHeader(head).projectId === this.session.projectId;
    } catch {
      return false;
    }
  }

  private async put(path: string, entry: string, expect: RepoExpect): Promise<RepoOpResult> {
    const parts = path.split('/');
    const entryAbs = join(this.session.outboxPath, entry);
    const targetAbs = this.at(parts);
    let source: fsp.FileHandle | undefined;
    let temp: string | undefined;
    try {
      // 1. A regular file in the outbox: a link, folder or anything else is never opened.
      let st;
      try {
        st = await this.fs.lstat(entryAbs, { bigint: true });
      } catch {
        throw new Answer({ kind: 'failed' });
      }
      if (!st.isFile()) throw new Answer({ kind: 'failed' });
      // 2. The opened handle is the file looked at in 1.
      source = await this.fs.open(entryAbs, READ_FLAGS);
      const opened = await source.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino) throw new Answer({ kind: 'failed' });
      // 3. Before anything is made in the clone.
      const size = Number(opened.size);
      const head = Buffer.alloc(MIN_ENTRY_BYTES);
      const { bytesRead } = await source.read(head, 0, head.length, 0);
      if (bytesRead < head.length || !this.headerOk(head, size)) throw new Answer({ kind: 'failed' });
      // The ancestor check: every existing folder up to the parent is a real one; the missing ones are made.
      if (!(await this.makeFolders(parts.slice(0, -1)))) throw new Answer({ kind: 'changed' });
      // 4. Copied, never renamed out of the outbox (another volume; a hard link would keep it writable).
      temp = join(dirname(targetAbs), `${TEMP_PREFIX}${randomBytes(8).toString('hex')}`);
      const copied = await this.copy(source, temp, size);
      // 5. The container may have changed the entry in place during the copy.
      const check = await this.fs.open(temp, READ_FLAGS);
      let tempHead: Buffer;
      let tempSize: number;
      try {
        tempHead = Buffer.alloc(MIN_ENTRY_BYTES);
        await check.read(tempHead, 0, tempHead.length, 0);
        tempSize = Number((await check.stat({ bigint: true })).size);
      } finally {
        await check.close();
      }
      if (copied !== size || tempSize !== size || !tempHead.equals(head) || !this.headerOk(tempHead, tempSize)) {
        throw new Answer({ kind: 'failed' });
      }
      // 6. The target as expected; a folder or link there is `changed` too.
      if (!matches(await this.target(targetAbs), expect)) throw new Answer({ kind: 'changed' });
      // 7.
      await this.renameIntoClone(temp, targetAbs);
      temp = undefined;
      return { kind: 'ok' };
    } catch (err) {
      return err instanceof Answer ? err.result : { kind: 'failed' };
    } finally {
      // 8. Whatever happened: no temp file left behind, and the outbox entry is gone.
      await source?.close().catch(() => undefined);
      if (temp !== undefined) await this.removeTemp(temp);
      await removeEntry(this.fs, entryAbs);
    }
  }

  /**
   * Copies at most `size` bytes, the size that was checked: the container can still write the entry, and one that has
   * more by now ends the put. Between two buffers it also ends once `close` stopped waiting.
   */
  private async copy(source: fsp.FileHandle, temp: string, size: number): Promise<number> {
    const out = await this.fs.open(temp, 'wx');
    try {
      const buffer = Buffer.alloc(Math.min(COPY_BUFFER_BYTES, Math.max(size, 1)));
      let position = 0;
      for (;;) {
        if (this.cleaning) throw new Answer({ kind: 'no-session' });
        const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        if (position + bytesRead > size) throw new Answer({ kind: 'failed' });
        await out.write(buffer, 0, bytesRead, position);
        position += bytesRead;
      }
      await out.datasync();
      return position;
    } finally {
      await out.close();
    }
  }

  private async renameIntoClone(temp: string, targetAbs: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      if (this.cleaning) throw new Answer({ kind: 'no-session' });
      try {
        await this.fs.rename(temp, targetAbs);
        return;
      } catch (err) {
        if (!RENAME_RETRY_CODES.has(errorCode(err) ?? '') || attempt >= this.renameRetryMs.length) throw err;
      }
      await sleep(this.renameRetryMs[attempt]);
    }
  }

  /** Retried like the rename: something reading the file (the container through /repo) makes Windows refuse it. */
  private async removeTemp(temp: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.fs.unlink(temp);
        return;
      } catch (err) {
        // Left for the cleanup at the session's end (design 5.8).
        if (!RENAME_RETRY_CODES.has(errorCode(err) ?? '') || attempt >= this.renameRetryMs.length) return;
      }
      await sleep(this.renameRetryMs[attempt]);
    }
  }

  private async remove(path: string, nonce: string): Promise<RepoOpResult> {
    if (!(await this.ancestorsAreFolders(path))) return { kind: 'changed' };
    const abs = this.at(path.split('/'));
    const target = await this.target(abs);
    if (target.kind === 'absent') return { kind: 'ok' };
    if (target.kind !== 'file' || target.nonce !== nonce) return { kind: 'changed' };
    await this.fs.unlink(abs);
    return { kind: 'ok' };
  }

  private async mkdir(path: string): Promise<RepoOpResult> {
    return (await this.makeFolders(path.split('/'))) ? { kind: 'ok' } : { kind: 'changed' };
  }

  /** Removes the folder and then its parents while they are empty real folders; never the clone root. */
  private async prune(path: string): Promise<RepoOpResult> {
    if (!(await this.ancestorsAreFolders(path))) return { kind: 'changed' };
    const parts = path.split('/');
    const start = await this.target(this.at(parts));
    if (start.kind === 'absent') return { kind: 'ok', levels: 0 };
    if (start.kind !== 'dir') return { kind: 'changed' };
    let levels = 0;
    for (let k = parts.length; k >= 1; k--) {
      const abs = this.at(parts.slice(0, k));
      if ((await this.target(abs)).kind !== 'dir') break;
      try {
        await this.fs.rmdir(abs);
      } catch (err) {
        if (['ENOTEMPTY', 'EEXIST'].includes(errorCode(err) ?? '')) break;
        throw err;
      }
      levels++;
    }
    return { kind: 'ok', levels };
  }
}

function matches(target: Target, expect: RepoExpect): boolean {
  if (expect.kind === 'absent') return target.kind === 'absent';
  return target.kind === 'file' && target.nonce === expect.nonce;
}

/**
 * Removes one outbox entry without following it. `unlink` first; a folder link made by the container answers EPERM
 * (Windows) and `rmdir` removes the link only (M7 spike S4). Never `fs.rm`: it `lstat`s first and fails with EACCES.
 * A folder that is not empty stays: walking it while the container runs, the container could swap it for a link
 * between the check and the walk. `cleanupHostSide` empties it once no container of the clone exists.
 */
async function removeEntry(fs: RepoApplyFs, abs: string): Promise<boolean> {
  try {
    await fs.unlink(abs);
    return true;
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false;
    if (!['EPERM', 'EISDIR'].includes(errorCode(err) ?? '')) return false;
  }
  try {
    await fs.rmdir(abs);
    return true;
  } catch {
    return false;
  }
}

/** A real folder by both the directory entry and `lstat`; anything else (link, junction, EACCES) is not walked. */
async function isRealFolder(fs: RepoApplyFs, abs: string, dirent: { isDirectory(): boolean }): Promise<boolean> {
  if (!dirent.isDirectory()) return false;
  try {
    const st = await fs.lstat(abs);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function emptyFolder(fs: RepoApplyFs, dir: string, signal?: AbortSignal): Promise<void> {
  for (const dirent of await fs.readdir(dir, { withFileTypes: true })) {
    signal?.throwIfAborted();
    const abs = join(dir, dirent.name);
    if (await isRealFolder(fs, abs, dirent)) {
      await emptyFolder(fs, abs, signal);
      await fs.rmdir(abs).catch(() => undefined);
    } else {
      await removeEntry(fs, abs);
    }
  }
}

async function removeCloneTemps(fs: RepoApplyFs, dir: string, root: boolean, signal?: AbortSignal): Promise<number> {
  let removed = 0;
  let dirents;
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isMissing(err)) return 0;
    throw err;
  }
  for (const dirent of dirents) {
    signal?.throwIfAborted();
    if (root && dirent.name === '.git') continue;
    const abs = join(dir, dirent.name);
    if (await isRealFolder(fs, abs, dirent)) {
      removed += await removeCloneTemps(fs, abs, false, signal);
      continue;
    }
    if (!dirent.name.startsWith(TEMP_PREFIX)) continue;
    let st;
    try {
      st = await fs.lstat(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    await fs.unlink(abs).then(() => removed++, () => undefined);
  }
  return removed;
}

/**
 * Empties the outbox and removes the host's `.sbtmp-` files from the clone (design 5.8). Follows no link. Call it
 * through `cleanupIfGone`: while a container of the clone runs, it may still be writing the outbox.
 */
export async function cleanupHostSide(p: {
  clonePath: string;
  outboxPath: string;
  fs?: RepoApplyFs;
  /** Stops the walk before its next entry. */
  signal?: AbortSignal;
}): Promise<{ outbox: number; temps: number }> {
  const fs = p.fs ?? nodeFs;
  const signal = p.signal;
  let outbox = 0;
  let dirents: Dirent[] = [];
  try {
    dirents = await fs.readdir(p.outboxPath, { withFileTypes: true });
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  for (const dirent of dirents) {
    signal?.throwIfAborted();
    const abs = join(p.outboxPath, dirent.name);
    if (await isRealFolder(fs, abs, dirent)) {
      await emptyFolder(fs, abs, signal);
      if (await fs.rmdir(abs).then(() => true, () => false)) outbox++;
    } else if (await removeEntry(fs, abs)) {
      outbox++;
    }
  }
  return { outbox, temps: await removeCloneTemps(fs, p.clonePath, true, signal) };
}

/** `cleanupHostSide` only when no container of the clone exists (`containers()` exactly 0); `skipped` otherwise. */
export async function cleanupIfGone(p: {
  clonePath: string;
  outboxPath: string;
  containers(): Promise<number | undefined>;
  fs?: RepoApplyFs;
  signal?: AbortSignal;
}): Promise<{ outbox: number; temps: number } | 'skipped'> {
  if ((await p.containers()) !== 0) return 'skipped';
  return cleanupHostSide(p);
}

/**
 * `cleanupIfGone` bounded by `timeoutMs`: then it answers `timed-out` and the walk stops at its next entry, so it
 * removes nothing once a new session may be using the outbox. A folder read that never returns is left behind.
 */
export function cleanupIfGoneWithin(p: {
  clonePath: string;
  outboxPath: string;
  containers(): Promise<number | undefined>;
  fs?: RepoApplyFs;
  timeoutMs: number;
}): Promise<{ outbox: number; temps: number } | 'skipped' | 'timed-out'> {
  const abort = new AbortController();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      abort.abort();
      resolve('timed-out');
    }, p.timeoutMs);
    cleanupIfGone({ ...p, signal: abort.signal }).then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (err: unknown) => {
        clearTimeout(timer);
        // After the timeout the answer is given; a later failure is only the stopped walk.
        if (!abort.signal.aborted) reject(err);
      },
    );
  });
}
