import { execFile } from 'node:child_process';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HEADER_LENGTH, TAG_LENGTH, isEncrypted, parseHeader } from '@sbuild/crypto';
import { isBuiltinDevImage } from '@sbuild/ext-protocol';
import { programPath, workFolders } from '@sbuild/host-tools';
import type { DevImage } from './container.js';
import { scrubbedGitEnv } from './host-git.js';

const run = promisify(execFile);

export interface SbuildConfig {
  server?: string;
  projectId?: string;
  cloneId?: string;
  devImage?: DevImage;
}

const KEYS = ['server', 'projectId', 'cloneId', 'devImage'] as const;
const DETECT_MAX_FILES = 200;
const CONFIG_FILE_TIMEOUT_MS = 30_000;

/** Same rule as the file header in `@sbuild/crypto`; `WS.start` and `WS.scanVersions` accept only this form. */
const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isProjectId(value: string): boolean {
  return LOWERCASE_UUID.test(value);
}

/** Clone IDs are `randomUUID()` values; anything else in git config is replaced. */
export function isCloneId(value: string): boolean {
  return LOWERCASE_UUID.test(value);
}

/** The git of PATH, never one from the clone. Without one, the error code Node gives for a missing program. */
function gitProgram(root: string): string {
  const file = programPath('git', { avoid: workFolders(root) });
  if (file === undefined) throw Object.assign(new Error('git was not found'), { code: 'ENOENT' });
  return file;
}

/** With `scrubbedGitEnv`: `GIT_DIR` would move `config --local` to another repository, and `GIT_CONFIG` makes git refuse it. */
async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await run(gitProgram(root), ['-C', root, ...args], { env: scrubbedGitEnv(), encoding: 'utf8', windowsHide: true });
  return stdout;
}

async function getLocal(root: string, key: string): Promise<string | undefined> {
  try {
    const value = (await git(root, ['config', '--local', '--get', key])).trim();
    return value === '' ? undefined : value;
  } catch (err) {
    // git config --get exits 1 when the key is missing.
    if ((err as { code?: unknown }).code === 1) return undefined;
    throw err;
  }
}

/**
 * `sbuild.projectId` as `<root>/.git/config` itself says, without running git in the folder: `git config --file` reads
 * that one file, from the working directory `cwd` (created if missing), and does not open the files an `include.path` in
 * it names, which `--local` does. `GIT_DIR` names a folder that does not exist, so git looks for no repository around
 * `cwd` either: that may be below an opened home folder. Undefined without the value and on any failure, and when `.git`
 * or `config` is a link or `.git` is the file of a linked worktree.
 */
export async function projectIdInConfigFile(root: string, cwd: string): Promise<string | undefined> {
  const gitDir = join(resolve(root), '.git');
  const file = join(gitDir, 'config');
  try {
    if (!(await lstat(gitDir)).isDirectory() || !(await lstat(file)).isFile()) return undefined;
    await mkdir(cwd, { recursive: true });
    const { stdout } = await run(gitProgram(root), ['config', '--file', file, '--no-includes', '--get', 'sbuild.projectId'], {
      cwd,
      env: { ...scrubbedGitEnv(), GIT_DIR: join(cwd, 'no-repository') },
      encoding: 'utf8',
      windowsHide: true,
      timeout: CONFIG_FILE_TIMEOUT_MS,
    });
    const value = stdout.trim();
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

/** Every `sbuild.*` value of the local config in one git call, keyed by git's lowercase name; the last value wins, as with `--get`. */
async function getLocalSbuild(root: string): Promise<Map<string, string>> {
  let stdout: string;
  try {
    stdout = await git(root, ['config', '--local', '-z', '--get-regexp', '^sbuild\\.']);
  } catch (err) {
    // Exit code 1: no matching key.
    if ((err as { code?: unknown }).code === 1) return new Map();
    throw err;
  }
  const values = new Map<string, string>();
  // -z: each entry is `<name>\n<value>\0`, or `<name>\0` for a key without a value.
  for (const entry of stdout.split('\0')) {
    const newline = entry.indexOf('\n');
    if (newline < 0) continue;
    const value = entry.slice(newline + 1).trim();
    if (value !== '') values.set(entry.slice(0, newline).toLowerCase(), value);
  }
  return values;
}

export async function readSbuildConfig(root: string): Promise<SbuildConfig> {
  const c: SbuildConfig = {};
  const values = await getLocalSbuild(root);
  for (const key of KEYS) {
    const value = values.get(`sbuild.${key}`.toLowerCase());
    if (value === undefined) continue;
    if (key === 'devImage') {
      if (isBuiltinDevImage(value)) c.devImage = value;
    } else {
      c[key] = value;
    }
  }
  return c;
}

const WRITE_RETRY_DELAYS_MS = [100, 250, 500, 1000];

// On Windows, git's rename of config.lock over .git/config fails ("Permission denied", exit 4)
// while another process has the file open; right after a window opens this happens now and then.
// Exit 255 is a config.lock held by another git. Other codes (5: a multi-valued key) stay failed.
const TRANSIENT_WRITE_CODES = new Set([4, 255]);

/** git's exit code, or undefined when git itself could not run. */
export function gitExitCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : undefined;
}

async function gitWrite(root: string, args: string[]): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await git(root, args);
      return;
    } catch (err) {
      const code = gitExitCode(err);
      if (attempt >= WRITE_RETRY_DELAYS_MS.length || code === undefined || !TRANSIENT_WRITE_CODES.has(code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/** Writes only the values that differ, so restarting an existing clone touches no file. */
export async function writeSbuildConfig(root: string, c: SbuildConfig): Promise<void> {
  const current = await getLocalSbuild(root);
  for (const key of KEYS) {
    const value = c[key];
    if (value !== undefined && current.get(`sbuild.${key}`.toLowerCase()) !== value) {
      await gitWrite(root, ['config', '--local', `sbuild.${key}`, value]);
    }
  }
  if ((await getLocal(root, 'core.longpaths')) !== 'true') await gitWrite(root, ['config', '--local', 'core.longpaths', 'true']);
}

async function readHead(file: string, bytes: number): Promise<Buffer> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

const isGitEntry = (name: string) => name.toLowerCase() === '.git';

/**
 * Project ID from the first encrypted file header, breadth first over at most 200 files outside `.git`. `maxFolders`
 * limits the folders too, the root included.
 */
export async function findEncryptedProjectId(root: string, maxFolders = Infinity): Promise<string | undefined> {
  const queue = [root];
  let read = 0;
  for (let folders = 0; queue.length > 0 && read < DETECT_MAX_FILES && folders < maxFolders; folders++) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (isGitEntry(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        queue.push(path);
        continue;
      }
      if (!entry.isFile()) continue;
      if (read >= DETECT_MAX_FILES) break;
      read++;
      let head: Buffer;
      try {
        head = await readHead(path, HEADER_LENGTH + TAG_LENGTH);
      } catch {
        continue;
      }
      if (isEncrypted(head)) return parseHeader(head).projectId;
    }
  }
  return undefined;
}

/** An import target: nothing in the clone folder but `.git`. */
export async function cloneIsEmpty(root: string): Promise<boolean> {
  return (await readdir(root)).every(isGitEntry);
}

export interface BehindOptions {
  /** git's working directory: a host folder the container cannot write (the empty hooks folder), never the clone. Created if missing. */
  cwd: string;
  /** The environment to scrub and pass; the process environment by default. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Commits the upstream has that the branch lacks, as of the last fetch (no network); undefined without an upstream,
 * for a gone upstream or a detached HEAD, and on any failure.
 *
 * Runs during a container session. Its code cannot write the clone since M7 (`/repo` is read-only); the call is kept
 * this narrow as a second layer (M7 design 5.9). The only git call is
 * `git -C <clone> -c core.fsmonitor=false rev-list --count HEAD..@{upstream} --`: it reads refs, config and commit
 * objects in `.git`, not the work tree, the index or `.gitattributes` (one planted there could pick a filter from the
 * user's config, which `git status` would run). The trailing `--` keeps git from checking whether the range is also a
 * work-tree file name. As in `host-git.ts`, git gets `scrubbedGitEnv` (no `GIT_DIR` or `GIT_OBJECT_DIRECTORY`, which
 * a relative value would resolve inside the clone) and a working directory outside the clone. Not covered, as there:
 * a user config `include.path` or `includeIf` that points at a file in the clone (docs/extension.md "호스트 git").
 */
export async function commitsBehindUpstream(root: string, opts: BehindOptions): Promise<number | undefined> {
  try {
    await mkdir(opts.cwd, { recursive: true });
    const { stdout } = await run(
      gitProgram(root),
      ['-C', resolve(root), '-c', 'core.fsmonitor=false', 'rev-list', '--count', 'HEAD..@{upstream}', '--'],
      { cwd: opts.cwd, env: scrubbedGitEnv(opts.env), encoding: 'utf8', windowsHide: true },
    );
    const out = stdout.trim();
    return /^\d+$/.test(out) ? Number(out) : undefined;
  } catch {
    return undefined;
  }
}

export async function detectProtectedRepo(root: string, maxFolders?: number): Promise<{ projectId: string } | undefined> {
  // Outside a git repository there is no config to read; the headers still tell.
  const configured = await getLocal(root, 'sbuild.projectId').catch(() => undefined);
  if (configured !== undefined) return { projectId: configured };
  const projectId = await findEncryptedProjectId(root, maxFolders);
  return projectId === undefined ? undefined : { projectId };
}
