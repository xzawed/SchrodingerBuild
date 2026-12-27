import { statfs } from 'node:fs/promises';

/** The `f_type` of tmpfs (linux/magic.h, TMPFS_MAGIC). */
const TMPFS_MAGIC = 0x01021994;

/** Whether `path` is there and on a tmpfs. Anything that keeps the answer from being read counts as no. */
export async function isTmpfs(path: string): Promise<boolean> {
  try {
    return (await statfs(path)).type === TMPFS_MAGIC;
  } catch {
    return false;
  }
}
