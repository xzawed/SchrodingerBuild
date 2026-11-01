import { execFile } from 'node:child_process';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HEADER_LENGTH, TAG_LENGTH, isEncrypted, parseHeader } from '@sbuild/crypto';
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

export async function readSbuildConfig(root: string): Promise<SbuildConfig> {
  const c: SbuildConfig = {};
  for (const key of KEYS) {
    const value = await getLocal(root, `sbuild.${key}`);
    if (value === undefined) continue;
    if (key === 'devImage') {
      if (value === 'go' || value === 'python') c.devImage = value;
    } else {
      c[key] = value;
    }
  }
  return c;
}

export async function writeSbuildConfig(root: string, c: SbuildConfig): Promise<void> {
  for (const key of KEYS) {
    const value = c[key];
    if (value !== undefined) await git(root, ['config', '--local', `sbuild.${key}`, value]);
  }
  await git(root, ['config', '--local', 'core.longpaths', 'true']);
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

export async function detectProtectedRepo(root: string): Promise<{ projectId: string } | undefined> {
  // Outside a git repository there is no config to read; the headers still tell.
  const configured = await getLocal(root, 'sbuild.projectId').catch(() => undefined);
  if (configured !== undefined) return { projectId: configured };
  const projectId = await findEncryptedProjectId(root);
  return projectId === undefined ? undefined : { projectId };
}
