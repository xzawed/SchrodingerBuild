import type { Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { HelperError } from './errors.js';

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * `/work/src/<dir>`, where the artifacts of a build and the reports of a test are collected, reached from `work` one
 * segment at a time with lstat: if the container replaced `src`, `dir` or a parent with a symlink, the walk must not
 * end in the helper's own folders. `undefined` when the container never made the folder.
 */
export async function startFolder(work: string, dir: string): Promise<string | undefined> {
  let at = work;
  for (const segment of ['src', ...(dir === '' ? [] : dir.split('/'))]) {
    at = join(at, segment);
    let st: Stats;
    try {
      st = await lstat(at);
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
    if (st.isSymbolicLink()) throw new HelperError('NOT_REGULAR');
    if (!st.isDirectory()) return undefined;
  }
  return at;
}
