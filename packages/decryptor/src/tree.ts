import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import {
  DecryptionError,
  decryptFile,
  decryptName,
  isEncrypted,
  parseHeader,
} from '@sbuild/crypto';

export interface DecryptKey {
  version: number;
  key: Buffer;
}

export interface DecryptCounts {
  files: number;
  directories: number;
  skipped: number;
  failed: number;
  reasons: Record<string, number>;
}

const TEMP_PREFIX = '.sbtmp-';

function emptyCounts(): DecryptCounts {
  return { files: 0, directories: 0, skipped: 0, failed: 0, reasons: {} };
}

function note(counts: DecryptCounts, field: 'skipped' | 'failed', reason: string): void {
  counts[field] += 1;
  counts.reasons[reason] = (counts.reasons[reason] ?? 0) + 1;
}

function staysInside(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('/');
}

async function atomicWrite(abs: string, data: Buffer): Promise<void> {
  const tmp = join(dirname(abs), `${TEMP_PREFIX}${randomBytes(8).toString('hex')}`);
  try {
    await writeFile(tmp, data, { flag: 'wx' });
    await rename(tmp, abs);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export async function decryptTree(opts: {
  cipherRoot: string;
  plainRoot: string;
  projectId: string;
  nameKey: Buffer;
  keys: readonly DecryptKey[];
}): Promise<DecryptCounts> {
  const counts = emptyCounts();
  const byVersion = new Map(opts.keys.map((k) => [k.version, k.key]));
  await mkdir(opts.plainRoot, { recursive: true });

  const walk = async (cipherDir: string, plainRel: string): Promise<void> => {
    const entries = await readdir(cipherDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name.startsWith(TEMP_PREFIX)) {
        note(counts, 'skipped', 'SKIPPED');
        continue;
      }
      let plainName: string;
      try {
        plainName = decryptName(opts.nameKey, plainRel, entry.name);
      } catch (err) {
        if (err instanceof DecryptionError) {
          note(counts, 'failed', 'MALFORMED_NAME');
          continue;
        }
        throw err;
      }
      if (plainName === '.git' || plainName.startsWith(TEMP_PREFIX) || plainName === '..' || plainName.includes('/')) {
        note(counts, 'skipped', 'SKIPPED');
        continue;
      }
      const childPlain = plainRel === '' ? plainName : `${plainRel}/${plainName}`;
      const cipherAbs = join(cipherDir, entry.name);
      const plainAbs = join(opts.plainRoot, childPlain);
      if (!staysInside(opts.cipherRoot, cipherAbs) || !staysInside(opts.plainRoot, plainAbs)) {
        note(counts, 'failed', 'PATH');
        continue;
      }
      const st = await lstat(cipherAbs);
      if (st.isSymbolicLink()) {
        note(counts, 'skipped', 'UNSUPPORTED');
        continue;
      }
      if (st.isDirectory()) {
        await mkdir(plainAbs, { recursive: true });
        counts.directories += 1;
        await walk(cipherAbs, childPlain);
        continue;
      }
      if (!st.isFile()) {
        note(counts, 'skipped', 'UNSUPPORTED');
        continue;
      }
      await decryptOne(cipherAbs, plainAbs, childPlain, counts, byVersion, opts.projectId);
    }
  };

  await walk(opts.cipherRoot, '');
  return counts;
}

async function decryptOne(
  cipherAbs: string,
  plainAbs: string,
  plainRel: string,
  counts: DecryptCounts,
  byVersion: ReadonlyMap<number, Buffer>,
  projectId: string,
): Promise<void> {
  const data = await readFile(cipherAbs);
  if (!isEncrypted(data)) {
    note(counts, 'failed', 'NOT_ENCRYPTED');
    return;
  }
  let header;
  try {
    header = parseHeader(data);
  } catch (err) {
    if (err instanceof DecryptionError) {
      note(counts, 'failed', err.code);
      return;
    }
    throw err;
  }
  if (header.projectId !== projectId) {
    note(counts, 'failed', 'WRONG_PROJECT');
    return;
  }
  const key = byVersion.get(header.dekVersion);
  if (key === undefined) {
    note(counts, 'failed', 'MISSING_KEY');
    return;
  }
  let plaintext: Buffer | undefined;
  try {
    plaintext = decryptFile({
      data,
      relPath: plainRel,
      getKey: (id, version) => (id === projectId && version === header.dekVersion ? key : undefined),
    }).plaintext;
    await mkdir(dirname(plainAbs), { recursive: true });
    await atomicWrite(plainAbs, plaintext);
    counts.files += 1;
  } catch (err) {
    if (err instanceof DecryptionError) {
      note(counts, 'failed', err.code);
      return;
    }
    throw err;
  } finally {
    plaintext?.fill(0);
  }
}
