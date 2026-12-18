import { constants, lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { decryptFile, encryptPath, isEncrypted, normalizeRelPath, parseHeader } from '@sbuild/crypto';
import {
  MAX_PROJECT_CONFIG_BYTES,
  PROJECT_CONFIG_FILE,
  ProjectConfigError,
  parseProjectConfig,
  type ProjectConfig,
} from '@sbuild/ext-protocol';
import { parseTarget, targetFilePath, type Target } from '@sbuild/targets';

/**
 * The chosen target of `dev.target` (M13 design 5.2, 5.3 steps 1–2): the target as the shared parser reads it and its
 * build Dockerfile, decrypted in memory. A failure is its kind only.
 */
export type TargetRead =
  | { kind: 'ok'; target: Target; dockerfile: string }
  | { kind: 'configInvalid' }
  | { kind: 'dockerfileUnreadable' };

export type HostConfigRead =
  | { kind: 'none' }
  /** `target` is there only when `config.dev.target` is and the target was asked for. */
  | { kind: 'ok'; config: ProjectConfig; target?: TargetRead }
  /** `devTargetDeclared`: the file's `dev` held a `target` key (false when the root could not be read). */
  | { kind: 'invalid'; field: ProjectConfigError['field']; devTargetDeclared: boolean }
  | { kind: 'unreadable' };

/** The largest build Dockerfile the editor reads (plaintext). */
export const MAX_TARGET_DOCKERFILE_BYTES = 1024 * 1024;

/** Room for the file header and the tag around the largest plaintext. */
const SEALED_OVERHEAD = 1024;

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';

interface ReadFs {
  lstat: typeof lstat;
  open: typeof open;
}

type Sealed = { kind: 'ok'; plaintext: Buffer } | { kind: 'none' } | { kind: 'size' } | { kind: 'unreadable' };

/**
 * Reads and decrypts `<clonePath>/<encryptPath(nameKey, relPath)>`. The folders below the clone root on the way must be
 * real folders: `lstat` and `open` follow a link there out of the clone (Grok review; `repo-apply.ts` refuses the same
 * on write). Then `lstat`: anything but a regular file is unreadable and one over `maxSealed` is not opened. The opened handle is checked again (no symbolic link followed
 * where the platform has O_NOFOLLOW, no blocking on a FIFO) and read up to one byte past the limit. A failed key
 * request propagates. The caller zeroes the plaintext.
 */
async function readSealed(
  fs: ReadFs,
  p: { clonePath: string; projectId: string; nameKey: Buffer; keyFor(version: number): Promise<Buffer | undefined> },
  relPath: string,
  maxSealed: number,
): Promise<Sealed> {
  let segments: string[];
  try {
    segments = encryptPath(p.nameKey, relPath).split('/');
  } catch {
    return { kind: 'unreadable' };
  }
  const path = join(p.clonePath, ...segments);

  try {
    for (let k = 1; k < segments.length; k++) {
      const folder = await fs.lstat(join(p.clonePath, ...segments.slice(0, k)));
      if (folder.isSymbolicLink() || !folder.isDirectory()) return { kind: 'unreadable' };
    }
    const st = await fs.lstat(path);
    if (!st.isFile()) return { kind: 'unreadable' };
    if (st.size > maxSealed) return { kind: 'size' };
  } catch (err) {
    return isMissing(err) ? { kind: 'none' } : { kind: 'unreadable' };
  }

  let data: Buffer;
  let handle;
  try {
    handle = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    return isMissing(err) ? { kind: 'none' } : { kind: 'unreadable' };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { kind: 'unreadable' };
    if (st.size > maxSealed) return { kind: 'size' };
    const buffer = Buffer.alloc(maxSealed + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxSealed) return { kind: 'size' };
    data = buffer.subarray(0, length);
  } catch {
    return { kind: 'unreadable' };
  } finally {
    await handle.close().catch(() => {});
  }

  if (!isEncrypted(data)) return { kind: 'unreadable' };
  const header = parseHeader(data);
  if (header.projectId !== p.projectId) return { kind: 'unreadable' };
  // A failed key request propagates: the caller stops as for any other key error.
  const key = await p.keyFor(header.dekVersion);
  if (key === undefined) return { kind: 'unreadable' };
  try {
    return {
      kind: 'ok',
      plaintext: decryptFile({
        data,
        relPath,
        getKey: (projectId, version) => (projectId === p.projectId && version === header.dekVersion ? key : undefined),
      }).plaintext,
    };
  } catch {
    return { kind: 'unreadable' };
  }
}

/** The chosen target from the configuration text, then its build Dockerfile. */
async function readTarget(
  fs: ReadFs,
  p: Parameters<typeof readSealed>[1],
  text: string,
  name: string,
): Promise<TargetRead> {
  let target: Target;
  let relPath: string;
  try {
    target = parseTarget(text, name);
    relPath = normalizeRelPath(targetFilePath(target, target.build.dockerfile));
  } catch {
    return { kind: 'configInvalid' };
  }
  const read = await readSealed(fs, p, relPath, MAX_TARGET_DOCKERFILE_BYTES + SEALED_OVERHEAD);
  if (read.kind !== 'ok') return { kind: 'dockerfileUnreadable' };
  try {
    if (read.plaintext.length > MAX_TARGET_DOCKERFILE_BYTES) return { kind: 'dockerfileUnreadable' };
    return { kind: 'ok', target, dockerfile: read.plaintext.toString('utf8') };
  } finally {
    read.plaintext.fill(0);
  }
}

/**
 * Reads, decrypts and parses `<clonePath>/<encryptPath(nameKey, 'schrodinger.yml')>`, and with `dev.target` (unless
 * `withTarget` is false) the chosen target and its build Dockerfile. The key buffers stay the caller's: neither
 * `nameKey` nor what `keyFor` returns is zeroized here. The configuration text does not leave this function.
 */
export async function readProjectConfigFile(p: {
  clonePath: string;
  projectId: string;
  nameKey: Buffer;
  keyFor(version: number): Promise<Buffer | undefined>;
  fs?: ReadFs;
  /** Read the target of `dev.target` and its Dockerfile; false for a start without the target. Default true. */
  withTarget?: boolean;
}): Promise<HostConfigRead> {
  const fs = p.fs ?? { lstat, open };
  const read = await readSealed(fs, p, PROJECT_CONFIG_FILE, MAX_PROJECT_CONFIG_BYTES + SEALED_OVERHEAD);
  if (read.kind === 'none' || read.kind === 'unreadable') return { kind: read.kind };
  if (read.kind === 'size') return { kind: 'invalid', field: 'size', devTargetDeclared: false };

  const { plaintext } = read;
  try {
    const text = plaintext.toString('utf8');
    let config: ProjectConfig;
    try {
      config = parseProjectConfig(text);
    } catch (err) {
      if (err instanceof ProjectConfigError) return { kind: 'invalid', field: err.field, devTargetDeclared: err.devTargetDeclared };
      return { kind: 'unreadable' };
    }
    const name = config.dev?.target;
    if (name === undefined || p.withTarget === false) return { kind: 'ok', config };
    return { kind: 'ok', config, target: await readTarget(fs, p, text, name) };
  } finally {
    plaintext.fill(0);
  }
}
