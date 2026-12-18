import { constants } from 'node:fs';
import { lstat, open, readdir, rename as fsRename, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { BundleSealer, normalizeRelPath, type BundleHeader } from '@sbuild/crypto';
import { compileGlob } from '@sbuild/targets/glob';
import { HelperError } from './errors.js';
import { encodePayloadHead, type Manifest, type ManifestFile } from './payload.js';

const READ_SIZE = 1024 * 1024;
// Docker Desktop's file sharing refuses a rename while it holds the file; the sync engine retries the same way.
const RENAME_RETRIES = 20;
const RENAME_DELAY_MS = 100;

interface Entry {
  rel: string;
  abs: string;
  regular: boolean;
}

/** Every entry under `root` that is not a folder. Symlinks are listed, never followed. */
async function listTree(root: string): Promise<Entry[]> {
  const out: Entry[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      // A target folder the build never made holds no artifacts; NO_MATCH says which pattern missed.
      if (rel === '' && (err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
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
 * The regular files under `root` that the patterns match, sorted by path. Every pattern must match
 * at least one file, so a typo cannot drop an artifact quietly. A matched symlink or special file
 * is an error. The mode is 0o755 when the file has any executable bit, else 0o644 (design 5.3).
 */
export async function collectArtifacts(root: string, patterns: string[]): Promise<ManifestFile[]> {
  const entries = await listTree(root);
  const chosen = new Map<string, Entry>();
  patterns.forEach((pattern, i) => {
    const match = compileGlob(pattern);
    let matched = false;
    for (const entry of entries) {
      if (!match(entry.rel)) continue;
      if (!entry.regular) throw new HelperError('NOT_REGULAR');
      matched = true;
      chosen.set(entry.rel, entry);
    }
    if (!matched) throw new HelperError('NO_MATCH', { pattern: i });
  });
  const files: ManifestFile[] = [];
  for (const entry of [...chosen.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    let normalized: string | undefined;
    try {
      normalized = normalizeRelPath(entry.rel);
    } catch {
      normalized = undefined;
    }
    // The manifest path is the on-disk path, so a name that NFC would change cannot be sealed as is.
    if (normalized !== entry.rel) throw new HelperError('BAD_NAME');
    const st = await lstat(entry.abs);
    if (!st.isFile()) throw new HelperError('NOT_REGULAR');
    files.push({ path: entry.rel, mode: (st.mode & 0o111) !== 0 ? 0o755 : 0o644, size: st.size });
  }
  return files;
}

async function writeAll(fh: FileHandle, buffers: Buffer[]): Promise<void> {
  for (const buffer of buffers) {
    for (let at = 0; at < buffer.length; ) {
      const { bytesWritten } = await fh.write(buffer, at, buffer.length - at, null);
      at += bytesWritten;
    }
  }
}

/** Any failure of the output folder (full disk, no permission) is WRITE_FAILED; the cause stays inside. */
async function onOutput<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    throw new HelperError('WRITE_FAILED');
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Seals the artifacts of `root` into `outDir/outputName`. The bundle is written to `<name>.partial`
 * and renamed once complete, so the output folder never shows a half bundle under the final name.
 * On any failure the partial file is removed and the bundle key is wiped.
 */
export async function sealTo(p: {
  root: string;
  patterns: string[];
  outDir: string;
  outputName: string;
  artifactKey: Uint8Array;
  header: BundleHeader;
  manifest: Omit<Manifest, 'files'>;
  signal?: AbortSignal;
  /** Test seams. */
  rename?: (from: string, to: string) => Promise<void>;
  retryDelayMs?: number;
}): Promise<{ files: number; bytes: number }> {
  const files = await collectArtifacts(p.root, p.patterns);
  p.signal?.throwIfAborted();
  const head = encodePayloadHead({ ...p.manifest, files });
  const partial = join(p.outDir, `${p.outputName}.partial`);
  const sealer = new BundleSealer({ artifactKey: p.artifactKey, header: p.header });
  let out: FileHandle | undefined;
  let bytes = 0;
  try {
    out = await onOutput(() => open(partial, 'wx', 0o644));
    const fh = out;
    await onOutput(() => writeAll(fh, [sealer.header, ...sealer.update(head)]));
    head.fill(0);
    const buf = Buffer.alloc(READ_SIZE);
    try {
      for (const file of files) {
        p.signal?.throwIfAborted();
        const src = await open(join(p.root, ...file.path.split('/')), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        let read = 0;
        try {
          for (;;) {
            const { bytesRead } = await src.read(buf, 0, buf.length, null);
            if (bytesRead === 0) break;
            read += bytesRead;
            if (read > file.size) break;
            const sealed = sealer.update(buf.subarray(0, bytesRead));
            await onOutput(() => writeAll(fh, sealed));
            p.signal?.throwIfAborted();
          }
        } finally {
          await src.close();
        }
        if (read !== file.size) throw new HelperError('ARTIFACT_CHANGED');
        bytes += read;
      }
    } finally {
      buf.fill(0);
    }
    await onOutput(() => writeAll(fh, sealer.final()));
    await onOutput(() => fh.sync());
    await onOutput(() => fh.close());
    out = undefined;
  } catch (err) {
    head.fill(0);
    // final() wipes the bundle key, whether or not it can still seal.
    try {
      sealer.final();
    } catch {
      // Already finished, or nothing was sealed.
    }
    await out?.close().catch(() => undefined);
    await unlink(partial).catch(() => undefined);
    throw err;
  }
  const rename = p.rename ?? fsRename;
  const bundle = join(p.outDir, p.outputName);
  for (let attempt = 0; ; attempt++) {
    try {
      p.signal?.throwIfAborted();
      await rename(partial, bundle);
      break;
    } catch (err) {
      if (p.signal?.aborted) {
        await unlink(partial).catch(() => undefined);
        throw p.signal.reason;
      }
      if (attempt === RENAME_RETRIES) {
        await unlink(partial).catch(() => undefined);
        throw new HelperError('WRITE_FAILED');
      }
      await sleep(p.retryDelayMs ?? RENAME_DELAY_MS);
    }
  }
  // An abort that came while the rename ran: the CLI no longer wants this bundle.
  if (p.signal?.aborted) {
    await unlink(bundle).catch(() => undefined);
    throw p.signal.reason;
  }
  return { files: files.length, bytes };
}
