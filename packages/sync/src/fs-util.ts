import { createHash, randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { DecryptionError, HEADER_LENGTH, TAG_LENGTH, parseHeader } from '@sbuild/crypto';

type FsPromises = typeof fsp;

/** The subset of `node:fs/promises` the engine uses, so tests can inject failures. */
export interface SyncFs {
  readFile: FsPromises['readFile'];
  writeFile: FsPromises['writeFile'];
  rename: FsPromises['rename'];
  link: FsPromises['link'];
  unlink: FsPromises['unlink'];
  mkdir: FsPromises['mkdir'];
  rmdir: FsPromises['rmdir'];
  readdir: FsPromises['readdir'];
  lstat: FsPromises['lstat'];
  open: FsPromises['open'];
}

export const nodeFs: SyncFs = {
  readFile: fsp.readFile,
  writeFile: fsp.writeFile,
  rename: fsp.rename,
  link: fsp.link,
  unlink: fsp.unlink,
  mkdir: fsp.mkdir,
  rmdir: fsp.rmdir,
  readdir: fsp.readdir,
  lstat: fsp.lstat,
  open: fsp.open,
};

export const TEMP_PREFIX = '.sbtmp-';

export const sha256hex = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

export function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

// ENOENT/ENOTDIR: the entry changed under us; a retry re-reads the current state.
const RETRYABLE_CODES = new Set([
  'EBUSY',
  'EACCES',
  'EPERM',
  'EIO',
  'ENOSPC',
  'EAGAIN',
  'EMFILE',
  'ENFILE',
  'ETXTBSY',
  'ENOENT',
  'ENOTDIR',
]);

/** Transient filesystem errors only; other errors that carry a `code` (e.g. DecryptionError) are not. */
export function isRetryable(err: unknown): boolean {
  return RETRYABLE_CODES.has(errorCode(err) ?? '');
}

/** What is asked of a path once the data for it is in the temporary file, right before it takes the final name. */
export interface Placing {
  /** False: the data is not wanted there any more. */
  ready?: () => Promise<boolean>;
  /** Only where nothing is. Unlike a look before a rename, this leaves no moment in which a new file is replaced. */
  fresh?: true;
}

/**
 * `flush`: the data reaches the disk before the rename, so a power loss does not leave an empty or partly written
 * file under the final name. For the records on the host's disk (drafts, vault); the workspace is a tmpfs. It is
 * `writeFile`'s own option because the engine's guard covers `writeFile` and not `open`.
 *
 * False when `placing` kept the data from the final name, where nothing was touched. Without it the answer is always true.
 */
export async function atomicWrite(
  fs: SyncFs,
  absPath: string,
  data: Buffer,
  opts: { flush?: boolean } & Placing = {},
): Promise<boolean> {
  const tmp = join(dirname(absPath), `${TEMP_PREFIX}${randomBytes(8).toString('hex')}`);
  try {
    await fs.writeFile(tmp, data, { flag: 'wx', flush: opts.flush ?? false });
    if (opts.ready !== undefined && !(await opts.ready())) {
      await fs.unlink(tmp).catch(() => undefined);
      return false;
    }
    if (opts.fresh === true) {
      const placed = await linkFresh(fs, tmp, absPath);
      await fs.unlink(tmp).catch(() => undefined);
      return placed;
    }
    await fs.rename(tmp, absPath);
    return true;
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/** Gives a file a second name. False when something has that name already; a rename would replace it. */
async function linkFresh(fs: SyncFs, from: string, to: string): Promise<boolean> {
  try {
    await fs.link(from, to);
    return true;
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return false;
    throw err;
  }
}

function isInsideGit(root: string, dir: string): boolean {
  const rel = relative(root, dir);
  return rel.split(sep).includes('.git');
}

/** Removes `fromDir` and its ancestors while they are empty, stopping before `root`. Returns how many it removed. */
export async function pruneEmptyDirs(fs: SyncFs, root: string, fromDir: string): Promise<number> {
  let removed = 0;
  let dir = fromDir;
  for (;;) {
    const rel = relative(root, dir);
    if (rel === '' || rel.startsWith('..') || isInsideGit(root, dir)) return removed;
    try {
      await fs.rmdir(dir);
      removed++;
    } catch (err) {
      const code = errorCode(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return removed;
    }
    dir = dirname(dir);
  }
}

/** First bytes of a file, enough for `isEncrypted`/`parseHeader`; `undefined` if it is not a readable file. */
export async function readHead(fs: SyncFs, absPath: string): Promise<Buffer | undefined> {
  let handle: fsp.FileHandle;
  try {
    handle = await fs.open(absPath, 'r');
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(errorCode(err) ?? '')) return undefined;
    throw err;
  }
  try {
    const buf = Buffer.alloc(HEADER_LENGTH + TAG_LENGTH);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } catch (err) {
    if (errorCode(err) === 'EISDIR') return undefined;
    throw err;
  } finally {
    await handle.close();
  }
}

export async function readCipherNonce(fs: SyncFs, absPath: string): Promise<string | undefined> {
  const head = await readHead(fs, absPath);
  return head === undefined ? undefined : headNonce(head);
}

/** The nonce in a file's first bytes; `undefined` if they are not a ciphertext header. */
export function headNonce(head: Buffer): string | undefined {
  try {
    return parseHeader(head).nonce.toString('hex');
  } catch {
    return undefined;
  }
}

export type UnreadableCode = 'NOT_ENCRYPTED' | 'UNSUPPORTED_VERSION';

/** Why a file's header does not read: only the format version is unknown, or it is not ciphertext at all. */
export function unreadableCode(head: Buffer): UnreadableCode {
  try {
    parseHeader(head);
  } catch (err) {
    if (err instanceof DecryptionError && err.code === 'UNSUPPORTED_VERSION') return 'UNSUPPORTED_VERSION';
  }
  return 'NOT_ENCRYPTED';
}

/** Deletes leftover temp files outside any `.git` folder. Returns how many were removed. */
export async function removeStaleTemps(fs: SyncFs, root: string): Promise<number> {
  let removed = 0;
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.name.startsWith(TEMP_PREFIX)) {
        await fs.unlink(abs);
        removed++;
      }
    }
  }
  await walk(root);
  return removed;
}

/**
 * True if an existing ancestor of `rel` under `root` is a symlink; stops at the first missing segment.
 * `lstat` and `open` follow ancestors, so a symlinked folder lets reads and writes escape `root`.
 */
export async function hasSymlinkAncestor(fs: SyncFs, root: string, rel: string): Promise<boolean> {
  const segments = rel.split('/');
  for (let i = 1; i < segments.length; i++) {
    let st;
    try {
      st = await fs.lstat(join(root, ...segments.slice(0, i)));
    } catch (err) {
      if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) return false;
      throw err;
    }
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

export function isTempPath(p: unknown): boolean {
  return typeof p === 'string' && basename(p).startsWith(TEMP_PREFIX);
}
