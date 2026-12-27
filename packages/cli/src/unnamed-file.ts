import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** No folder took the file. */
export class UnnamedFileError extends Error {
  constructor() {
    super('the file could not be made');
    this.name = 'UnnamedFileError';
  }
}

/**
 * A read-only descriptor of a new file that holds `text` and has no name any more; the caller closes it.
 * A child that inherits it can open it again as /dev/fd/<n>, which a pipe of Node's (a socket) does not
 * allow. /dev/shm comes first because it is memory; without it (macOS) the bytes are on the disk of the
 * temporary folder for as long as a process has the file open. Not for Windows: it has no /dev/fd.
 */
export function openUnnamed(text: string, parents: readonly string[] = ['/dev/shm', tmpdir()]): number {
  for (const parent of parents) {
    try {
      return unnamedIn(parent, text);
    } catch {
      // Not there, not writable or full: the next one.
    }
  }
  throw new UnnamedFileError();
}

/**
 * Both names go before the text is written, and no step waits for the event loop, so a CLI killed in
 * between leaves an empty folder (0700) or an empty file (0600) in it, never the text.
 */
function unnamedIn(parent: string, text: string): number {
  const dir = mkdtempSync(join(parent, 'sbuild-env-'));
  let write: number | undefined;
  let read: number | undefined;
  try {
    try {
      write = openSync(join(dir, 'env'), 'wx', 0o600);
      // A second open, not the same descriptor: on macOS /dev/fd/<n> shares the offset of <n>, and this one stays at 0.
      read = openSync(join(dir, 'env'), 'r');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    writeFileSync(write, text);
    return read;
  } catch (err) {
    if (read !== undefined) closeSync(read);
    throw err;
  } finally {
    if (write !== undefined) closeSync(write);
  }
}
