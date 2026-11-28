import { execFile } from 'node:child_process';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HEADER_LENGTH, TAG_LENGTH, isEncrypted, parseHeader } from '@sbuild/crypto';
import { isBuiltinDevImage } from '@sbuild/ext-protocol';
import type { DevImage } from './container.js';

const run = promisify(execFile);

export interface SbuildConfig {
  server?: string;
  projectId?: string;
  cloneId?: string;
  devImage?: DevImage;
}

const KEYS = ['server', 'projectId', 'cloneId', 'devImage'] as const;
const DETECT_MAX_FILES = 200;

/** Same rule as the file header in `@sbuild/crypto`; `WS.start` and `WS.scanVersions` accept only this form. */
const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isProjectId(value: string): boolean {
  return LOWERCASE_UUID.test(value);
}

/** Clone IDs are `randomUUID()` values; anything else in git config is replaced. */
export function isCloneId(value: string): boolean {
  return LOWERCASE_UUID.test(value);
}

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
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

/** Project ID from the first encrypted file header, breadth first over at most 200 files outside `.git`. */
export async function findEncryptedProjectId(root: string): Promise<string | undefined> {
  const queue = [root];
  let read = 0;
  while (queue.length > 0 && read < DETECT_MAX_FILES) {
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

/** `## <branch>...<upstream> [ahead A, behind B]`: B, 0 without a behind count, undefined without an upstream. */
export function parseBehind(statusFirstLine: string): number | undefined {
  if (!statusFirstLine.startsWith('## ')) return undefined;
  const branch = statusFirstLine.slice(3);
  if (!branch.includes('...') || branch.endsWith('[gone]')) return undefined;
  const behind = /\[(?:ahead \d+, )?behind (\d+)\]$/.exec(branch);
  return behind === null ? 0 : Number(behind[1]);
}

/** Commits the upstream has that the branch lacks, as of the last fetch (no network); undefined if unknown. */
export async function commitsBehindUpstream(root: string): Promise<number | undefined> {
  try {
    const out = await git(root, ['status', '-b', '--porcelain=v1', '--untracked-files=no']);
    return parseBehind(out.split('\n', 1)[0]!.trimEnd());
  } catch {
    return undefined;
  }
}

export async function detectProtectedRepo(root: string): Promise<{ projectId: string } | undefined> {
  // Outside a git repository there is no config to read; the headers still tell.
  const configured = await getLocal(root, 'sbuild.projectId').catch(() => undefined);
  if (configured !== undefined) return { projectId: configured };
  const projectId = await findEncryptedProjectId(root);
  return projectId === undefined ? undefined : { projectId };
}
