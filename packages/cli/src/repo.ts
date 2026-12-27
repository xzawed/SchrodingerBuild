import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DecryptionError, decryptFile, encryptPath, type KeyLookup } from '@sbuild/crypto';
import { programPath, workFolders } from '@sbuild/host-tools';

const run = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type RepoErrorCode = 'NOT_A_CLONE' | 'NO_PROJECT' | 'NO_SERVER' | 'GIT_FAILED' | 'FILE_MISSING' | 'FILE_UNREADABLE';

const MESSAGES: Record<RepoErrorCode, string> = {
  NOT_A_CLONE: 'not inside a git clone',
  NO_PROJECT: 'the clone has no valid sbuild.projectId in its git config',
  NO_SERVER: 'the clone has no sbuild.server in its git config',
  GIT_FAILED: 'git could not read the clone',
  FILE_MISSING: 'a file the configuration names is not in the clone',
  FILE_UNREADABLE: 'a file of the clone does not decrypt',
};

/** Fixed messages: a plaintext file name or a git error text never reaches one. */
export class RepoError extends Error {
  constructor(readonly code: RepoErrorCode) {
    super(MESSAGES[code]);
    this.name = 'RepoError';
  }
}

// GIT_DIR, GIT_WORK_TREE and the rest would point git at another repository than the one at `root`.
function gitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
}

/** `root` is the clone or a folder in it; git is never taken from that clone. */
async function git(root: string, args: string[]): Promise<string> {
  const file = programPath('git', { avoid: workFolders(root) });
  // Every caller has its own RepoError for a git that fails, and a missing one is no different.
  if (file === undefined) throw new Error('git was not found');
  const { stdout } = await run(file, ['-C', root, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: gitEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/** git config --get exits 1 for a missing key. */
async function localConfig(root: string, key: string): Promise<string | undefined> {
  try {
    const value = (await git(root, ['config', '--local', '--get', key])).trim();
    return value === '' ? undefined : value;
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return undefined;
    // git's message quotes the command line and the repository path.
    throw new RepoError('GIT_FAILED');
  }
}

/** The clone around `cwd`, and the keys M2 writes to its git config (packages/ext-ui/src/repo.ts). */
export async function findClone(cwd: string): Promise<{ root: string; server: string; projectId: string }> {
  let root: string;
  try {
    root = resolve((await git(cwd, ['rev-parse', '--show-toplevel'])).trim());
  } catch {
    throw new RepoError('NOT_A_CLONE');
  }
  const projectId = await localConfig(root, 'sbuild.projectId');
  if (projectId === undefined || !UUID.test(projectId)) throw new RepoError('NO_PROJECT');
  const server = await localConfig(root, 'sbuild.server');
  if (server === undefined) throw new RepoError('NO_SERVER');
  return { root, server, projectId };
}

/** The HEAD commit ('' before the first commit) and whether anything differs from it, untracked files included. */
export async function cloneHead(root: string): Promise<{ commit: string; dirty: boolean }> {
  let commit = '';
  try {
    commit = (await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).trim();
  } catch {
    // No commit yet.
  }
  let status: string;
  try {
    // A plain `git status` refreshes the index and rewrites it under index.lock, which can fail the
    // editor's own git command running at the same moment.
    status = await git(root, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal']);
  } catch {
    throw new RepoError('GIT_FAILED');
  }
  return { commit, dirty: status.trim() !== '' };
}

/** Decrypts one file of the clone in memory, found by encrypting its path with the name key. */
export async function readEncryptedFile(root: string, nameKey: Uint8Array, relPath: string, getKey: KeyLookup): Promise<Buffer> {
  const key = Buffer.from(nameKey.buffer, nameKey.byteOffset, nameKey.byteLength);
  let data: Buffer;
  try {
    data = await readFile(join(root, ...encryptPath(key, relPath).split('/')));
  } catch (err) {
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
