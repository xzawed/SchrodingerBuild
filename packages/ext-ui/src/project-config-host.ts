import { constants, lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { decryptFile, encryptPath, isEncrypted, parseHeader } from '@sbuild/crypto';
import {
  MAX_PROJECT_CONFIG_BYTES,
  PROJECT_CONFIG_FILE,
  ProjectConfigError,
  parseProjectConfig,
  type ProjectConfig,
} from '@sbuild/ext-protocol';

export type HostConfigRead =
  | { kind: 'none' }
  | { kind: 'ok'; config: ProjectConfig }
  | { kind: 'invalid'; field: ProjectConfigError['field'] }
  | { kind: 'unreadable' };

/** Room for the file header and the tag around the largest plaintext. */
const MAX_SEALED_BYTES = MAX_PROJECT_CONFIG_BYTES + 1024;

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/**
 * Reads, decrypts and parses `<clonePath>/<encryptPath(nameKey, 'schrodinger.yml')>`. The key buffers stay
 * the caller's: neither `nameKey` nor what `keyFor` returns is zeroized here.
 * `lstat` first: anything but a regular file is unreadable and an oversized one is not opened. The opened
 * handle is checked again (no symbolic link followed where the platform has O_NOFOLLOW, no blocking on a
 * FIFO) and read up to one byte past the limit.
 */
export async function readProjectConfigFile(p: {
  clonePath: string;
  projectId: string;
  nameKey: Buffer;
  keyFor(version: number): Promise<Buffer | undefined>;
  fs?: { lstat: typeof lstat; open: typeof open };
}): Promise<HostConfigRead> {
  const fs = p.fs ?? { lstat, open };
  let path: string;
  try {
    path = join(p.clonePath, encryptPath(p.nameKey, PROJECT_CONFIG_FILE));
  } catch {
    return { kind: 'unreadable' };
  }

  try {
    const st = await fs.lstat(path);
    if (!st.isFile()) return { kind: 'unreadable' };
    if (st.size > MAX_SEALED_BYTES) return { kind: 'invalid', field: 'size' };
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
    if (st.size > MAX_SEALED_BYTES) return { kind: 'invalid', field: 'size' };
    const buffer = Buffer.alloc(MAX_SEALED_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_SEALED_BYTES) return { kind: 'invalid', field: 'size' };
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
  let plaintext: Buffer;
  try {
    plaintext = decryptFile({
      data,
      relPath: PROJECT_CONFIG_FILE,
      getKey: (projectId, version) => (projectId === p.projectId && version === header.dekVersion ? key : undefined),
    }).plaintext;
  } catch {
    return { kind: 'unreadable' };
  }

  try {
    return { kind: 'ok', config: parseProjectConfig(plaintext.toString('utf8')) };
  } catch (err) {
    if (err instanceof ProjectConfigError) return { kind: 'invalid', field: err.field };
    return { kind: 'unreadable' };
  } finally {
    plaintext.fill(0);
  }
}
