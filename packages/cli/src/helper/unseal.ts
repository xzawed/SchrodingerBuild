import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { BUNDLE_HEADER_LENGTH, BundleOpener, DecryptionError, parseBundleHeader, type ArtifactKeyLookup, type BundleHeader } from '@sbuild/crypto';
import { HelperError } from './errors.js';
import { PayloadReader, type Manifest, type PayloadEvent } from './payload.js';

const READ_SIZE = 1024 * 1024;

/** The opener's refusals as helper codes; nothing of its message leaves. */
function openerError(err: unknown): unknown {
  if (!(err instanceof DecryptionError)) return err;
  if (err.code === 'TAMPERED') return new HelperError('TAMPERED');
  if (err.code === 'UNKNOWN_KEY') return new HelperError('UNKNOWN_KEY');
  return new HelperError('BAD_BUNDLE');
}

/** Writes the payload's files under `root`: folders 0755, each file created exclusively with its manifest mode. */
class AppWriter {
  readonly #root: string;
  readonly #dirs = new Set<string>();
  #manifest: Manifest | undefined;
  #index = -1;
  #file: FileHandle | undefined;
  files = 0;
  bytes = 0;

  constructor(root: string) {
    this.#root = root;
  }

  get manifest(): Manifest | undefined {
    return this.#manifest;
  }

  async apply(event: PayloadEvent): Promise<void> {
    if (event.kind === 'manifest') {
      this.#manifest = event.manifest;
    } else if (event.kind === 'data') {
      const fh = await this.#open(event.index);
      for (let at = 0; at < event.bytes.length; ) {
        const { bytesWritten } = await fh.write(event.bytes, at, event.bytes.length - at, null);
        at += bytesWritten;
      }
      this.bytes += event.bytes.length;
    } else {
      const fh = await this.#open(event.index);
      this.#file = undefined;
      await fh.close();
      const entry = this.#manifest!.files[event.index]!;
      // Set again after closing: the umask may have narrowed the mode given to open().
      await chmod(this.#abs(entry.path), entry.mode);
      this.files++;
    }
  }

  async close(): Promise<void> {
    await this.#file?.close().catch(() => undefined);
    this.#file = undefined;
  }

  async #open(index: number): Promise<FileHandle> {
    if (this.#index === index && this.#file !== undefined) return this.#file;
    const entry = this.#manifest!.files[index]!;
    const segments = entry.path.split('/');
    // The manifest paths passed normalizeRelPath and no file is another's folder, so these stay inside root.
    for (let i = 1; i < segments.length; i++) {
      const dir = segments.slice(0, i).join('/');
      if (this.#dirs.has(dir)) continue;
      await mkdir(this.#abs(dir)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
      await chmod(this.#abs(dir), 0o755);
      this.#dirs.add(dir);
    }
    this.#file = await open(this.#abs(entry.path), 'wx', entry.mode);
    this.#index = index;
    return this.#file;
  }

  #abs(rel: string): string {
    return join(this.#root, ...rel.split('/'));
  }
}

async function emptyFolder(root: string): Promise<void> {
  const names = await readdir(root).catch(() => [] as string[]);
  await Promise.all(names.map((name) => rm(join(root, name), { recursive: true, force: true })));
}

/**
 * Unseals the bundle at `bundlePath` into `appRoot`. The header's project is checked against
 * `projectId` before any key is looked up. Chunks are written only after they verify, and if
 * anything fails — a tampered chunk, a bad payload, a write, an abort — `appRoot` is emptied.
 */
export async function unsealTo(p: {
  bundlePath: string;
  appRoot: string;
  projectId: string;
  getArtifactKey: ArtifactKeyLookup;
  signal?: AbortSignal;
}): Promise<{ manifest: Manifest; keyVersion: number; files: number; bytes: number }> {
  const writer = new AppWriter(p.appRoot);
  let fh: FileHandle | undefined;
  try {
    const st = await lstat(p.bundlePath).catch(() => undefined);
    if (st === undefined || !st.isFile()) throw new HelperError('BAD_BUNDLE');
    fh = await open(p.bundlePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => {
      throw new HelperError('BAD_BUNDLE');
    });
    const head = Buffer.alloc(BUNDLE_HEADER_LENGTH);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    if (bytesRead < head.length) throw new HelperError('BAD_BUNDLE');
    let header: BundleHeader;
    try {
      header = parseBundleHeader(head);
    } catch {
      throw new HelperError('BAD_BUNDLE');
    }
    if (header.projectId !== p.projectId) throw new HelperError('WRONG_PROJECT');

    const opener = new BundleOpener({ getArtifactKey: p.getArtifactKey });
    const reader = new PayloadReader();
    const feed = async (chunks: Buffer[]) => {
      for (const chunk of chunks) {
        try {
          for (const event of reader.push(chunk)) await writer.apply(event);
        } finally {
          chunk.fill(0);
        }
      }
    };
    const buf = Buffer.alloc(READ_SIZE);
    for (let position = 0; ; ) {
      p.signal?.throwIfAborted();
      const { bytesRead: n } = await fh.read(buf, 0, buf.length, position);
      if (n === 0) break;
      position += n;
      let chunks: Buffer[];
      try {
        chunks = opener.push(buf.subarray(0, n));
      } catch (err) {
        throw openerError(err);
      }
      await feed(chunks);
    }
    let last: Buffer[];
    try {
      last = opener.end();
    } catch (err) {
      throw openerError(err);
    }
    await feed(last);
    reader.end();
    await writer.close();
    return { manifest: writer.manifest!, keyVersion: header.dekVersion, files: writer.files, bytes: writer.bytes };
  } catch (err) {
    await writer.close();
    await emptyFolder(p.appRoot);
    if (err instanceof HelperError || p.signal?.aborted) throw err;
    // A failed mkdir, open or write under /app.
    throw new HelperError('UNSEAL_FAILED');
  } finally {
    await fh?.close();
  }
}
