import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DecryptionError, decryptFile, encryptPath, type KeyLookup } from '@sbuild/crypto';
import { FILTER_KEYS_ARGS, filterOffArgs, programPath, workFolders } from '@sbuild/host-tools';

const run = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type RepoErrorCode = 'GIT_MISSING' | 'NOT_A_CLONE' | 'NO_PROJECT' | 'NO_SERVER' | 'GIT_FAILED' | 'FILE_MISSING' | 'FILE_UNREADABLE';

const MESSAGES: Record<RepoErrorCode, string> = {
  GIT_MISSING: 'git was not found',
  NOT_A_CLONE: 'not inside a git clone',
  NO_PROJECT: 'the clone has no valid sbuild.projectId in its git config',
  NO_SERVER: 'the clone has no sbuild.server in its git config',
  GIT_FAILED: 'git could not read the clone',
  FILE_MISSING: 'a file the configuration names is not in the clone',
  FILE_UNREADABLE: 'a file of the clone cannot be read or does not decrypt',
};

/** Fixed messages: a plaintext file name or a git error text never reaches one. */
export class RepoError extends Error {
  constructor(readonly code: RepoErrorCode) {
    super(MESSAGES[code]);
    this.name = 'RepoError';
  }
}

/**
 * For every git the CLI starts. GIT_DIR, GIT_WORK_TREE and the rest would point git at another repository than the one
 * at `root`. GIT_NO_LAZY_FETCH: a git that needs an object a partial clone lacks fails instead of asking the remote,
 * which would start the ssh command or the credential helper of the settings. git 2.44.1 and later know it; an older one
 * may ignore it. LC_ALL: `findClone` reads git's English text.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
  return { ...env, GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' };
}

/** `root` is the clone or a folder in it; git is never taken from that clone. */
async function gitBytes(root: string, args: readonly string[]): Promise<Buffer> {
  const file = programPath('git', { avoid: workFolders(root) });
  if (file === undefined) throw new RepoError('GIT_MISSING');
  const { stdout } = await run(file, ['-C', root, ...args], {
    encoding: 'buffer',
    windowsHide: true,
    env: gitEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await gitBytes(root, args)).toString('utf8');
}

/** GIT_MISSING as it is, any other failure as GIT_FAILED: git's own text quotes the command line and the repository path. */
function gitFailure(err: unknown): RepoError {
  return err instanceof RepoError ? err : new RepoError('GIT_FAILED');
}

/** What git says where there is no clone, or no work tree (inside `.git`, a bare repository). */
const NO_CLONE = /not a git repository|must be run in a work tree/;

/** git config --get exits 1 for a missing key. */
async function localConfig(root: string, key: string): Promise<string | undefined> {
  try {
    const value = (await git(root, ['config', '--local', '--get', key])).trim();
    return value === '' ? undefined : value;
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return undefined;
    throw gitFailure(err);
  }
}

/** The clone around `cwd`, and the keys M2 writes to its git config (packages/ext-ui/src/repo.ts). */
export async function findClone(cwd: string): Promise<{ root: string; server: string; projectId: string }> {
  let root: string;
  try {
    root = resolve((await git(cwd, ['rev-parse', '--show-toplevel'])).trim());
  } catch (err) {
    // The text is only looked at, never shown.
    if (NO_CLONE.test(String((err as { stderr?: unknown }).stderr))) throw new RepoError('NOT_A_CLONE');
    throw gitFailure(err);
  }
  const projectId = await localConfig(root, 'sbuild.projectId');
  if (projectId === undefined || !UUID.test(projectId)) throw new RepoError('NO_PROJECT');
  const server = await localConfig(root, 'sbuild.server');
  if (server === undefined) throw new RepoError('NO_SERVER');
  return { root, server, projectId };
}

/** The `-c` arguments that turn off every configured filter driver; undefined when a name cannot be passed. */
async function filtersOff(root: string): Promise<string[] | undefined> {
  let listing: Buffer;
  try {
    listing = await gitBytes(root, FILTER_KEYS_ARGS);
  } catch (err) {
    // Exit code 1: no filter is configured.
    if ((err as { code?: unknown }).code === 1) return [];
    throw gitFailure(err);
  }
  return filterOffArgs(listing);
}

/**
 * The HEAD commit ('' before the first commit) and whether anything differs from it, untracked files included and
 * submodules left out. The status starts none of the programs the clone's git settings name for one: no fsmonitor, no
 * filter, no git inside a submodule, and nothing that would fetch an object a partial clone lacks (`gitEnv`, which says
 * from which git on; the status then fails). A clone whose filters cannot be turned off counts as dirty without a status.
 */
export async function cloneHead(root: string): Promise<{ commit: string; dirty: boolean }> {
  let commit = '';
  try {
    commit = (await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).trim();
  } catch {
    // No commit yet.
  }
  const filters = await filtersOff(root);
  if (filters === undefined) return { commit, dirty: true };
  let status: string;
  try {
    // A plain `git status` refreshes the index and rewrites it under index.lock, which can fail the
    // editor's own git command running at the same moment.
    status = await git(root, [
      '--no-optional-locks',
      '-c',
      'core.fsmonitor=false',
      ...filters,
      'status',
      '--porcelain',
      '--untracked-files=normal',
      '--ignore-submodules=all',
    ]);
  } catch (err) {
    throw gitFailure(err);
  }
  return { commit, dirty: status.trim() !== '' };
}

/** For what the CLI itself reads of a clone: schrodinger.yml and the Dockerfiles, which are far smaller. */
export const MAX_CLONE_FILE_BYTES = 4 * 1024 * 1024;

/**
 * The bytes of the regular file at `segments` below `root`. No link is followed on the way: each segment is looked at
 * with lstat, because O_NOFOLLOW covers only the last one and Windows has no such flag. A folder swapped in between is
 * not seen, but only the ciphertext of this very path decrypts.
 */
async function readRegular(root: string, segments: readonly string[]): Promise<Buffer> {
  let path = root;
  for (const [i, segment] of segments.entries()) {
    path = join(path, segment);
    const st = await lstat(path);
    if (st.isSymbolicLink()) throw new RepoError('FILE_UNREADABLE');
    if (i < segments.length - 1 && !st.isDirectory()) throw new RepoError('FILE_MISSING');
  }
  // O_NONBLOCK: opening a FIFO would wait for a writer.
  const fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_CLONE_FILE_BYTES) throw new RepoError('FILE_UNREADABLE');
    // Never more than fstat told: a file that grows meanwhile does not decrypt.
    const data = Buffer.alloc(st.size);
    let at = 0;
    while (at < data.length) {
      const { bytesRead } = await fh.read(data, at, data.length - at, at);
      if (bytesRead === 0) break;
      at += bytesRead;
    }
    return data.subarray(0, at);
  } finally {
    await fh.close();
  }
}

/** Decrypts one file of the clone in memory, found by encrypting its path with the name key. */
export async function readEncryptedFile(root: string, nameKey: Uint8Array, relPath: string, getKey: KeyLookup): Promise<Buffer> {
  const key = Buffer.from(nameKey.buffer, nameKey.byteOffset, nameKey.byteLength);
  let data: Buffer;
  try {
    data = await readRegular(root, encryptPath(key, relPath).split('/'));
  } catch (err) {
    if (err instanceof RepoError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') {
      throw new RepoError('FILE_MISSING');
    }
    throw new RepoError('FILE_UNREADABLE');
  }
  try {
    return decryptFile({ data, relPath, getKey }).plaintext;
  } catch (err) {
    if (err instanceof DecryptionError) throw new RepoError('FILE_UNREADABLE');
    throw err;
  }
}
