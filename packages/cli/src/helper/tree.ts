import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DecryptionError, decryptFile, decryptName, isEncrypted, parseHeader, type KeyLookup } from '@sbuild/crypto';
import { HelperError } from './errors.js';

// Moved from #52's packages/decryptor/src/tree.ts (branch cursor/m3-decryptor-44b6), with the rules of
// plan Task 7 and the sync engine's: what the editor never syncs is never decrypted here either.

const TEMP_PREFIX = '.sbtmp-';

export class TreeError extends HelperError {
  declare readonly code: 'DECRYPT_FAILED' | 'SOURCE_CHANGED';

  constructor(
    code: 'DECRYPT_FAILED' | 'SOURCE_CHANGED',
    readonly failed: number,
  ) {
    super(code, code === 'DECRYPT_FAILED' ? { failed } : {});
    this.name = 'TreeError';
  }
}

/** git's folder at any depth and sync temp files, by ciphertext name and again by plaintext name (sync engine.ts `neverSynced`). */
function neverSynced(name: string): boolean {
  return name === '.git' || name.startsWith(TEMP_PREFIX);
}

/** The listed entry is no longer a regular file. */
class KindChanged extends Error {}

/**
 * Reads a listed file without following a symlink that replaced it (O_NOFOLLOW), without blocking on
 * a FIFO that replaced it (O_NONBLOCK), and only if it is still a regular file.
 */
export async function readNoFollow(path: string): Promise<Buffer> {
  const fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await fh.stat()).isFile()) throw new KindChanged();
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

/**
 * Decrypts the clone at `cipherRoot` into `plainRoot`. Files are written 0644 and folders 0755: file
 * format v1 has no executable bit. A file that does not decrypt (name or content, another project's,
 * no key, not encrypted) is counted, the walk goes on, and any count fails the whole tree: a build on
 * part of the source would quietly give a wrong result. Errors carry counts only.
 */
/** What `sbuild test` keeps of the source it decrypted, to tell a report from a copy of the source (M12 design 5.4). */
export interface SourceRecord {
  /** Plaintext paths relative to the plaintext root. */
  paths: Set<string>;
  /** SHA-256 hex of every non-empty plaintext: an empty one would match every empty report. */
  hashes: Set<string>;
}

export async function decryptTree(p: {
  cipherRoot: string;
  plainRoot: string;
  projectId: string;
  nameKey: Uint8Array;
  getKey: KeyLookup;
  readFile?: (path: string) => Promise<Buffer>;
  signal?: AbortSignal;
  /** Filled as files are written; a build passes none and keeps nothing. */
  record?: SourceRecord;
}): Promise<{ files: number; bytes: number; skipped: number }> {
  // A view, not a copy: zeroing the caller's key also clears this one.
  const nameKey = Buffer.from(p.nameKey.buffer, p.nameKey.byteOffset, p.nameKey.byteLength);
  const read = p.readFile ?? readNoFollow;
  const counts = { files: 0, bytes: 0, skipped: 0 };
  let failed = 0;
  // The sync replaces files by rename, so an entry from the listing may be gone when it is read.
  const changed = (err: unknown): unknown => {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const gone = err instanceof KindChanged || code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR' || code === 'EISDIR';
    return gone ? new TreeError('SOURCE_CHANGED', failed) : err;
  };

  // A tmpfs that is full, in bytes or in inodes, refuses a write or a mkdir with ENOSPC.
  const writing = async (write: () => Promise<void>): Promise<void> => {
    try {
      await write();
    } catch (err) {
      throw (err as NodeJS.ErrnoException | null)?.code === 'ENOSPC' ? new HelperError('NO_SPACE') : err;
    }
  };

  const decryptContent = (data: Buffer, rel: string): Buffer | undefined => {
    if (!isEncrypted(data)) return undefined;
    let header;
    try {
      header = parseHeader(data);
    } catch {
      return undefined;
    }
    if (header.projectId !== p.projectId || p.getKey(header.projectId, header.dekVersion) === undefined) return undefined;
    try {
      return decryptFile({ data, relPath: rel, getKey: p.getKey }).plaintext;
    } catch (err) {
      if (err instanceof DecryptionError) return undefined;
      throw err;
    }
  };

  const walk = async (cipherDir: string, plainDir: string, plainRel: string): Promise<void> => {
    p.signal?.throwIfAborted();
    let entries;
    try {
      entries = await readdir(cipherDir, { withFileTypes: true });
    } catch (err) {
      throw changed(err);
    }
    for (const entry of entries) {
      p.signal?.throwIfAborted();
      if (neverSynced(entry.name)) continue;
      let name: string;
      try {
        name = decryptName(nameKey, plainRel, entry.name);
      } catch (err) {
        if (!(err instanceof DecryptionError)) throw err;
        failed++;
        continue;
      }
      if (neverSynced(name)) continue;
      const rel = plainRel === '' ? name : `${plainRel}/${name}`;
      const cipherAbs = join(cipherDir, entry.name);
      // decryptName refuses '', '.', '..', '/' and '\', so the name stays one segment inside plainDir.
      const plainAbs = join(plainDir, name);
      if (entry.isSymbolicLink()) {
        counts.skipped++;
      } else if (entry.isDirectory()) {
        await writing(async () => {
          await mkdir(plainAbs);
          await chmod(plainAbs, 0o755);
        });
        await walk(cipherAbs, plainAbs, rel);
      } else if (!entry.isFile()) {
        counts.skipped++;
      } else {
        let data: Buffer;
        try {
          data = await read(cipherAbs);
        } catch (err) {
          throw changed(err);
        }
        p.signal?.throwIfAborted();
        const plaintext = decryptContent(data, rel);
        if (plaintext === undefined) {
          failed++;
          continue;
        }
        try {
          await writing(async () => {
            await writeFile(plainAbs, plaintext, { flag: 'wx', mode: 0o644 });
            await chmod(plainAbs, 0o644);
          });
          counts.files++;
          counts.bytes += plaintext.length;
          if (p.record !== undefined) {
            p.record.paths.add(rel);
            if (plaintext.length > 0) p.record.hashes.add(createHash('sha256').update(plaintext).digest('hex'));
          }
        } finally {
          plaintext.fill(0);
        }
      }
    }
  };

  await writing(async () => {
    await mkdir(p.plainRoot, { recursive: true });
    await chmod(p.plainRoot, 0o755);
  });
  await walk(p.cipherRoot, p.plainRoot, '');
  if (failed > 0) throw new TreeError('DECRYPT_FAILED', failed);
  return counts;
}
