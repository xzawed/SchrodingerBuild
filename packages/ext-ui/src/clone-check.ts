// Host clone check (M3-B design 5.12). No vscode: the tests load it.
//
// The dev container mounts the host clone read-write so the engine can write ciphertext, so code running in the
// container can write any file there too. The engine only ever writes regular files and folders with encrypted
// names (and `.sbtmp-` temp files). Anything else — a nested `.git`, `.vscode/tasks.json`, a symlink — is foreign,
// and the host's git or editor might act on it when the clone is opened again. `.git` at the root is mounted
// read-only in the container (D6) and is skipped here.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readlink, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';

/** Lowercase RFC 4648 base32 of IV (16 bytes) + at least one name byte: 28 characters or more (`docs/crypto.md`). */
export const ENCRYPTED_NAME = /^[a-z2-7]{28,255}$/;

/** The sync engine's atomic-write prefix (`packages/sync/src/fs-util.ts` TEMP_PREFIX). Regular files only. */
const TEMP_PREFIX = '.sbtmp-';

/** Foreign files larger than this are recorded by size only; the threats here are small text files. */
const MAX_HASHED_BYTES = 16 * 1024 * 1024;

/** `foreign` is sorted SHA-256 hex, one per foreign entry: never a name, so it can go into the state. */
export type CloneScan = { kind: 'ok'; foreign: string[] } | { kind: 'timeout' };

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

function fileHash(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function contentHash(path: string, kind: 'file' | 'link' | 'dir' | 'other'): Promise<string> {
  try {
    if (kind === 'link') return sha256(await readlink(path));
    if (kind !== 'file') return '';
    const size = (await stat(path)).size;
    return size > MAX_HASHED_BYTES ? `size:${size}` : await fileHash(path);
  } catch {
    // Gone or unreadable between the listing and the read: still foreign, recorded without content.
    return 'unreadable';
  }
}

/**
 * Walks the clone without following links. Every folder is entered, so a change inside a foreign folder that was
 * already there (a host-made `.vscode`) is seen. Throws only when the clone root itself cannot be listed.
 */
export async function scanClone(root: string, opts: { deadlineMs: number; now?: () => number }): Promise<CloneScan> {
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.deadlineMs;
  const found = new Set<string>();
  const stack: Array<{ abs: string; rel: string; foreignDir: boolean }> = [{ abs: root, rel: '', foreignDir: false }];
  while (stack.length > 0) {
    if (now() > deadline) return { kind: 'timeout' };
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir.abs, { withFileTypes: true });
    } catch (err) {
      if (dir.rel === '') throw err;
      continue;
    }
    for (const entry of entries) {
      if (now() > deadline) return { kind: 'timeout' };
      if (dir.rel === '' && entry.name === '.git') continue;
      const rel = dir.rel === '' ? entry.name : `${dir.rel}/${entry.name}`;
      const abs = join(dir.abs, entry.name);
      const kind = entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'link' : 'other';
      const nameOk = ENCRYPTED_NAME.test(entry.name) || (kind === 'file' && entry.name.startsWith(TEMP_PREFIX));
      const foreign = dir.foreignDir || (kind !== 'dir' && kind !== 'file') || !nameOk;
      if (foreign) found.add(sha256(`${kind}\0${rel}\0${await contentHash(abs, kind)}`));
      if (kind === 'dir') stack.push({ abs, rel, foreignDir: foreign });
    }
  }
  return { kind: 'ok', foreign: [...found].sort() };
}

/**
 * The baseline when editing starts. A previous record still holding a baseline means that session never reached
 * the end check (editor crash): its container may have written into the clone. That baseline is kept, so what the
 * old container wrote stays new, and `newSincePrevious` says how much there is now (undefined when unknown).
 */
export function startBaseline(
  previous: readonly string[] | 'unknown' | undefined,
  scan: CloneScan | undefined,
): { baseline: string[] | 'unknown'; newSincePrevious: number | undefined } {
  if (previous === undefined) return { baseline: scan?.kind === 'ok' ? scan.foreign : 'unknown', newSincePrevious: undefined };
  return {
    baseline: previous === 'unknown' ? 'unknown' : [...previous],
    newSincePrevious: scan?.kind === 'ok' ? newForeignCount(previous, scan.foreign) : undefined,
  };
}

/**
 * The host file manager showing the clone selected in its parent folder. Opening the clone itself would let the
 * shell render files the container may have planted (shortcuts, `.scf`, `desktop.ini`), which can reach remote
 * servers (NTLM) or run shell handlers.
 */
export function revealCommand(platform: string, path: string): [string, string[]] {
  if (platform === 'win32') return ['explorer.exe', [`/select,${path}`]];
  if (platform === 'darwin') return ['open', ['-R', path]];
  return ['xdg-open', [posix.dirname(path)]];
}

/** Foreign entries not in the baseline. An unknown baseline (none taken, or too large) counts every one. */
export function newForeignCount(baseline: readonly string[] | 'unknown', current: readonly string[]): number {
  if (baseline === 'unknown') return current.length;
  const known = new Set(baseline);
  return current.filter((d) => !known.has(d)).length;
}
