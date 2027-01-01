import { statfsSync } from 'node:fs';
import { posix } from 'node:path';

/**
 * Where the sync engine keeps its record of what was last synced (`SyncRecord` in `@sbuild/sync`), so that it outlives
 * this extension host: a window reload or a reattach starts a new one in the same container. `/root` is a tmpfs of the
 * container (`run-flags.json`), so the record is in memory only and goes when the container is removed at the end of
 * the session. `/run/sbuild` holds 1 MiB, less than the record of a large project.
 */
export const SYNC_RECORD_DIR = '/root/.sbuild-sync';

/** `TMPFS_MAGIC` of linux/magic.h. */
const TMPFS_MAGIC = 0x01021994;

/**
 * `dir`, or undefined when the folder above it is not in memory (an image or a container this extension did not
 * expect): the record holds hashes of plaintext and must not reach a disk. The engine then runs without one.
 */
export function syncRecordDir(
  typeOf: (path: string) => number = (path) => statfsSync(path).type,
  dir: string = SYNC_RECORD_DIR,
): string | undefined {
  try {
    return typeOf(posix.dirname(dir)) === TMPFS_MAGIC ? dir : undefined;
  } catch {
    return undefined;
  }
}
