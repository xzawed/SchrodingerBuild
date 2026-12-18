import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeRelPath } from '@sbuild/crypto';
import { compileGlob } from '@sbuild/targets/glob';
import { HelperError } from './errors.js';
import { removeTreeNoFollow } from './remove.js';
import type { SourceRecord } from './tree.js';

/** A report to export: its path relative to the target's `dir`, and its bytes. */
export interface ReportFile {
  rel: string;
  data: Buffer;
}

/** M12 design 5.4; the spike S1 measured writing and removing this much. Exactly the limit is taken. */
export const REPORT_LIMITS = { files: 1000, fileBytes: 8 * 1024 * 1024, totalBytes: 64 * 1024 * 1024 } as const;

// Windows has no O_NOFOLLOW or O_NONBLOCK; OR-ing undefined would make the flags NaN (tree.ts readNoFollow).
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const FOLDER_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

// Names Windows will not open or keeps apart only by case (design 5.4). Checked on every host, so the
// folder still opens when it is moved to Windows. Wider than the design's list on purpose: Windows'
// naming rules also reserve COM0, LPT0 and the superscript digits, and CONIN$ and CONOUT$ open the console.
const DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])(?: *\..*)?$/iu;
const RESERVED = /[<>:"|?*\\\u0000-\u001f]/u;

interface Entry {
  rel: string;
  abs: string;
  regular: boolean;
}

interface Chosen extends Entry {
  /** The first pattern that matched it: errors name that one. */
  pattern: number;
}

const byRel = (a: { rel: string }, b: { rel: string }) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * `/work/src/<dir>`, reached from `work` one segment at a time with lstat, so a test that replaced
 * `src`, `dir` or a parent with a symlink cannot send the walk into the helper's own folders.
 * `undefined` when the test never made the folder.
 */
async function startFolder(work: string, dir: string): Promise<string | undefined> {
  let at = work;
  for (const segment of ['src', ...(dir === '' ? [] : dir.split('/'))]) {
    at = join(at, segment);
    let st: Stats;
    try {
      st = await lstat(at);
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
    if (st.isSymbolicLink()) throw new HelperError('NOT_REGULAR');
    if (!st.isDirectory()) return undefined;
  }
  return at;
}

/** Every entry under `root` that is not a folder. Symlinks are listed, never followed. */
async function listTree(root: string, signal: AbortSignal | undefined): Promise<Entry[]> {
  const out: Entry[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    signal?.throwIfAborted();
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs, childRel);
      else out.push({ rel: childRel, abs, regular: entry.isFile() });
    }
  };
  await walk(root, '');
  return out;
}

/**
 * One code point at a time, to its upper case when that is one code point too: NTFS does not fold
 * `ß` to `SS` (S2). `ς` and `σ` both fold to `Σ`, which refuses more than NTFS does.
 */
function fold(path: string): string {
  let out = '';
  for (const ch of path) {
    const upper = ch.toUpperCase();
    out += Array.from(upper).length === 1 ? upper : ch;
  }
  return out;
}

function goodSegment(segment: string): boolean {
  return !DEVICE.test(segment) && !RESERVED.test(segment) && !/[. ]$/u.test(segment);
}

function goodPath(rel: string): boolean {
  let normalized: string | undefined;
  try {
    normalized = normalizeRelPath(rel);
  } catch {
    normalized = undefined;
  }
  return normalized === rel && rel.split('/').every(goodSegment);
}

/** BAD_NAME for a name Windows would refuse or change, and for two paths (or folders) that differ only by case. */
function checkNames(chosen: readonly Chosen[]): void {
  const seen = new Map<string, string>();
  for (const file of chosen) {
    if (!goodPath(file.rel)) throw new HelperError('BAD_NAME', { pattern: file.pattern });
    const segments = file.rel.split('/');
    for (let n = 1; n <= segments.length; n++) {
      const path = segments.slice(0, n).join('/');
      const key = fold(path);
      const before = seen.get(key);
      if (before === undefined) seen.set(key, path);
      else if (before !== path) throw new HelperError('BAD_NAME', { pattern: file.pattern });
    }
  }
}

/**
 * Opens without following a link or blocking on a FIFO, and reads a regular file with one link: at
 * most the size fstat gave, so memory stays within the limits. The buffer is zeroed on any failure,
 * closing the file included.
 */
async function readReport(file: Chosen, room: number): Promise<Buffer> {
  let fh: FileHandle;
  try {
    fh = await open(file.abs, READ_FLAGS);
  } catch (err) {
    // A file that became a symlink after the walk; the test has exited, so this is a guard only.
    if ((err as NodeJS.ErrnoException | null)?.code === 'ELOOP') throw new HelperError('NOT_REGULAR', { pattern: file.pattern });
    throw err;
  }
  let data: Buffer | undefined;
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new HelperError('NOT_REGULAR', { pattern: file.pattern });
    if (st.nlink !== 1) throw new HelperError('LINKED', { pattern: file.pattern });
    if (st.size > REPORT_LIMITS.fileBytes) throw new HelperError('TOO_BIG', { pattern: file.pattern });
    if (st.size > room) throw new HelperError('TOO_BIG');
    data = Buffer.alloc(st.size);
    let at = 0;
    while (at < data.length) {
      const { bytesRead } = await fh.read(data, at, data.length - at, at);
      if (bytesRead === 0) break;
      at += bytesRead;
    }
    // A file that shrank is what is left of it; the tail past `at` was never written.
    if (at < data.length) data = data.subarray(0, at);
    await fh.close();
    return data;
  } catch (err) {
    data?.fill(0);
    await fh.close().catch(() => undefined);
    throw err;
  }
}

/**
 * The reports of `sbuild test` (M12 design 5.4): the regular files under `/work/src/<dir>` that the
 * patterns match, sorted by path. In `strict` a pattern that matches nothing is NO_MATCH; in
 * `partial` its index goes to `missing`. Any filter that trips fails the whole export with the code
 * and the index of the first pattern that matched the file, and every buffer read so far is zeroed.
 */
export async function collectReports(p: {
  work: string;
  dir: string;
  patterns: string[];
  mode: 'strict' | 'partial';
  source: SourceRecord;
  signal?: AbortSignal;
}): Promise<{ files: ReportFile[]; missing: number[] }> {
  p.signal?.throwIfAborted();
  const start = await startFolder(p.work, p.dir);
  const entries = start === undefined ? [] : await listTree(start, p.signal);

  const chosen = new Map<string, Chosen>();
  const missing: number[] = [];
  p.patterns.forEach((pattern, i) => {
    const match = compileGlob(pattern);
    let matched = false;
    for (const entry of entries) {
      if (!match(entry.rel)) continue;
      if (!entry.regular) throw new HelperError('NOT_REGULAR', { pattern: i });
      matched = true;
      if (!chosen.has(entry.rel)) chosen.set(entry.rel, { ...entry, pattern: i });
    }
    if (matched) return;
    if (p.mode === 'strict') throw new HelperError('NO_MATCH', { pattern: i });
    missing.push(i);
  });
  if (chosen.size > REPORT_LIMITS.files) throw new HelperError('TOO_MANY');

  const sorted = [...chosen.values()].sort(byRel);
  checkNames(sorted);
  for (const file of sorted) {
    const fromRoot = p.dir === '' ? file.rel : `${p.dir}/${file.rel}`;
    if (p.source.paths.has(fromRoot)) throw new HelperError('FROM_SOURCE', { pattern: file.pattern });
  }

  const files: ReportFile[] = [];
  let total = 0;
  try {
    for (const file of sorted) {
      p.signal?.throwIfAborted();
      const data = await readReport(file, REPORT_LIMITS.totalBytes - total);
      files.push({ rel: file.rel, data });
      total += data.length;
      if (data.length > 0 && p.source.hashes.has(createHash('sha256').update(data).digest('hex'))) {
        throw new HelperError('SOURCE_COPY', { pattern: file.pattern });
      }
    }
    p.signal?.throwIfAborted();
  } catch (err) {
    for (const file of files) file.data.fill(0);
    throw err;
  }
  return { files, missing };
}

/** `promise`, or the abort reason as soon as `signal` aborts, so a hung step cannot hold the cleanup. */
function orAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** Any failure of the output folder (full disk, no permission, a name taken) is WRITE_FAILED; the cause stays inside. */
async function onOutput<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    throw new HelperError('WRITE_FAILED');
  }
}

async function writeAll(fh: FileHandle, data: Buffer): Promise<void> {
  for (let at = 0; at < data.length; ) {
    const { bytesWritten } = await fh.write(data, at, data.length - at, null);
    at += bytesWritten;
  }
}

type Chown = (fh: FileHandle, uid: number, gid: number) => Promise<void>;

/**
 * Writes the reports to `<outDir>/<name>.reports.partial/` (M12 design 5.4): folders 0700, files
 * 0600, never an executable bit. With an owner (a POSIX host) every folder and file is handed to it
 * through its own descriptor as soon as it is made, never by path, which would follow a link. An
 * existing partial folder may be someone else's and is left alone (WRITE_FAILED). Once the folder
 * is made, any failure or stop removes it without following links. The helper never renames it: the
 * CLI commits it on the host. Every report buffer is zeroed, written or not.
 */
export async function writeReports(p: {
  outDir: string;
  name: string;
  files: ReportFile[];
  owner?: { uid: number; gid: number };
  signal?: AbortSignal;
  /** Test seams: the change of owner, and a wait before each file. */
  chown?: Chown;
  beforeFile?: (index: number) => Promise<void>;
}): Promise<{ files: number; bytes: number }> {
  const chown: Chown = p.chown ?? ((fh, uid, gid) => fh.chown(uid, gid));
  const owner = p.owner;
  const root = join(p.outDir, `${p.name}.reports.partial`);

  /** 0700 and, with an owner, the owner's: through a descriptor opened without following a link. */
  const secureFolder = async (abs: string): Promise<void> => {
    if (owner === undefined) {
      // The mode mkdir got went through the umask; Docker Desktop's file sharing has no uid to give.
      await chmod(abs, 0o700);
      return;
    }
    const fh = await open(abs, FOLDER_FLAGS);
    try {
      await fh.chmod(0o700);
      await chown(fh, owner.uid, owner.gid);
    } finally {
      await fh.close();
    }
  };

  const writeOne = async (abs: string, data: Buffer): Promise<void> => {
    const fh = await open(abs, WRITE_FLAGS, 0o600);
    try {
      if (owner !== undefined) {
        await fh.chmod(0o600);
        await chown(fh, owner.uid, owner.gid);
      }
      await writeAll(fh, data);
    } finally {
      await fh.close();
    }
  };

  try {
    p.signal?.throwIfAborted();
    try {
      await mkdir(root, { mode: 0o700 });
    } catch {
      throw new HelperError('WRITE_FAILED');
    }
    // From here the folder is this export's own.
    try {
      await onOutput(() => secureFolder(root));
      const made = new Set<string>();
      let bytes = 0;
      for (const [index, file] of p.files.entries()) {
        p.signal?.throwIfAborted();
        if (p.beforeFile !== undefined) await orAbort(p.beforeFile(index), p.signal);
        p.signal?.throwIfAborted();
        const segments = file.rel.split('/');
        for (let n = 1; n < segments.length; n++) {
          const folder = segments.slice(0, n).join('/');
          if (made.has(folder)) continue;
          const abs = join(root, ...segments.slice(0, n));
          await onOutput(async () => {
            await mkdir(abs, { mode: 0o700 });
            await secureFolder(abs);
          });
          made.add(folder);
        }
        await onOutput(() => writeOne(join(root, ...segments), file.data));
        bytes += file.data.length;
        file.data.fill(0);
      }
      p.signal?.throwIfAborted();
      return { files: p.files.length, bytes };
    } catch (err) {
      await removeTreeNoFollow(root).catch(() => undefined);
      throw err;
    }
  } finally {
    for (const file of p.files) file.data.fill(0);
  }
}
