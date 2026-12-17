import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const code = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

/**
 * Removes `path` without following a link anywhere: a missing path is nothing to do, a link, a
 * junction or a file is removed itself, and a real folder is emptied entry by entry and removed.
 * The helper uses it for a reports folder the test may have raced, and the CLI for one on the host.
 */
export async function removeTreeNoFollow(path: string): Promise<void> {
  let st;
  try {
    st = await lstat(path);
  } catch (err) {
    if (code(err) === 'ENOENT') return;
    throw err;
  }
  if (!st.isDirectory()) {
    // lstat reports a junction or a folder symlink as a link; libuv's unlink removes the link, not its target.
    try {
      await unlink(path);
    } catch (err) {
      if (code(err) !== 'ENOENT') throw err;
    }
    return;
  }
  let names: string[];
  try {
    names = await readdir(path);
  } catch (err) {
    // Gone between the lstat and the listing: nothing left to remove.
    if (code(err) === 'ENOENT') return;
    throw err;
  }
  for (const name of names) await removeTreeNoFollow(join(path, name));
  try {
    await rmdir(path);
  } catch (err) {
    if (code(err) !== 'ENOENT') throw err;
  }
}
