import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { TEMP_PREFIX, type SyncFs, atomicWrite, errorCode, hasSymlinkAncestor, nodeFs } from './fs-util.js';
import { IgnoreRules } from './ignore-rules.js';

/** Half the workspace tmpfs (2g). */
export const MAX_IMPORT_BYTES = 1024 ** 3;
export const MAX_IMPORT_FILES = 100_000;

export class ImportTargetNotEmptyError extends Error {
  constructor() {
    super('the import target is not empty');
    this.name = 'ImportTargetNotEmptyError';
  }
}

export class ImportTooLargeError extends Error {
  constructor() {
    super('the import source is over the size limits');
    this.name = 'ImportTooLargeError';
  }
}

export interface ImportResult {
  files: number;
  bytes: number;
  ignored: number;
  skipped: number;
}

export interface ImportLimits {
  maxBytes: number;
  maxFiles: number;
}

// The flags are 0 where the platform lacks them (Windows); the container is Linux.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const joinRel = (dir: string, name: string) => (dir === '' ? name : `${dir}/${name}`);

/**
 * Copies the plaintext tree at `sourceRoot` into an empty workspace, leaving out `.git`, `.sbtmp-` names,
 * whatever the source's .gitignore files exclude, symlinks and empty folders. Reads the source only.
 * Checks the limits before writing anything.
 */
export async function importTree(opts: {
  sourceRoot: string;
  workspaceRoot: string;
  repoRoot: string;
  /** Used for every read and the workspace writes. The engine passes its guarded fs. */
  fs?: SyncFs;
  /** Called for every entry. The engine passes one that throws once it stops or is interrupted. */
  check?: () => void;
  limits?: ImportLimits;
}): Promise<ImportResult> {
  const fs = opts.fs ?? nodeFs;
  const check = opts.check ?? (() => undefined);
  const limits = opts.limits ?? { maxBytes: MAX_IMPORT_BYTES, maxFiles: MAX_IMPORT_FILES };
  const { sourceRoot, workspaceRoot } = opts;

  if ((await fs.readdir(opts.repoRoot)).some((name) => name !== '.git') || (await fs.readdir(workspaceRoot)).length > 0) {
    throw new ImportTargetNotEmptyError();
  }
  const rules = new IgnoreRules(sourceRoot);
  await rules.reload();
  check();

  const result: ImportResult = { files: 0, bytes: 0, ignored: 0, skipped: 0 };
  const files: string[] = [];
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    const names = (await fs.readdir(join(sourceRoot, dir))).sort();
    for (const name of names) {
      check();
      if (name === '.git' || name.startsWith(TEMP_PREFIX)) continue;
      const rel = joinRel(dir, name);
      const st = await fs.lstat(join(sourceRoot, rel));
      if (st.isDirectory()) {
        if (rules.isIgnored(rel, true)) result.ignored++;
        else await walk(rel);
      } else if (!st.isFile()) {
        result.skipped++;
      } else if (rules.isIgnored(rel, false)) {
        result.ignored++;
      } else {
        files.push(rel);
        total += st.size;
        if (files.length > limits.maxFiles || total > limits.maxBytes) throw new ImportTooLargeError();
      }
    }
  };
  await walk('');

  for (const rel of files) {
    check();
    const data = await readRegular(fs, sourceRoot, rel);
    check();
    if (data === undefined) {
      result.skipped++;
      continue;
    }
    const target = join(workspaceRoot, rel);
    await fs.mkdir(dirname(target), { recursive: true });
    await atomicWrite(fs, target, data);
    result.files++;
    result.bytes += data.length;
  }
  return result;
}

/** The file's bytes, or undefined if it (or a parent folder) is no longer a regular file. */
async function readRegular(fs: SyncFs, root: string, rel: string): Promise<Buffer | undefined> {
  if (await hasSymlinkAncestor(fs, root, rel)) return undefined;
  let handle;
  try {
    handle = await fs.open(join(root, rel), OPEN_FLAGS);
  } catch (err) {
    if (['ELOOP', 'ENOENT', 'ENOTDIR', 'EISDIR'].includes(errorCode(err) ?? '')) return undefined;
    throw err;
  }
  try {
    if (!(await handle.stat()).isFile()) return undefined;
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
