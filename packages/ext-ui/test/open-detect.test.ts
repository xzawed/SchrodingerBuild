import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { encryptFile } from '@sbuild/crypto';
import { OPEN_SEARCH_MAX_FOLDERS, detectOnOpen } from '../src/open-detect.js';
import { detectProtectedRepo, findEncryptedProjectId } from '../src/repo.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const OTHER = 'fedcba98-7654-4321-8fed-cba987654321';
const temps: string[] = [];
// Every test here starts git processes, which take seconds on a loaded Windows machine.
const GIT_TIMEOUT_MS = 30_000;

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-ui-open-'));
  temps.push(dir);
  return dir;
}

async function gitRepo(): Promise<string> {
  const dir = await tempDir();
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

async function connectedRepo(): Promise<string> {
  const dir = await gitRepo();
  execFileSync('git', ['-C', dir, 'config', '--local', 'sbuild.projectId', PROJECT]);
  return dir;
}

/** An `include.path` to a file that is no config: any git that reads the folder's settings opens it and fails. */
async function addBrokenInclude(dir: string): Promise<void> {
  const broken = join(await tempDir(), 'broken');
  await writeFile(broken, '[this is not a config');
  await appendFile(join(dir, '.git', 'config'), `[include]\n\tpath = ${broken.replaceAll('\\', '/')}\n`);
  const read = spawnSync('git', ['-C', dir, 'config', '--local', '--get', 'sbuild.projectId'], { encoding: 'utf8' });
  expect(read.status).toBe(128);
}

const encrypted = (projectId: string) =>
  encryptFile({ key: Buffer.alloc(32, 7), projectId, dekVersion: 1, relPath: 'a.txt', plaintext: Buffer.from('hello') });

/** The empty hooks folder, not made yet. */
const outside = async () => join(await tempDir(), 'git-empty-hooks');

test('opening a folder looks for an encrypted file in a limited number of folders; the commands look in all of them', async () => {
  const cwd = await outside();
  const root = await gitRepo();
  // Breadth first and sorted: the root, then the empty ones, then the last.
  const name = (i: number) => join(root, `d${String(i).padStart(4, '0')}`);
  await Promise.all(Array.from({ length: OPEN_SEARCH_MAX_FOLDERS }, (_, i) => mkdir(name(i))));
  const last = join(name(OPEN_SEARCH_MAX_FOLDERS - 1), 'a.bin');
  await writeFile(last, encrypted(PROJECT));

  for (const trusted of [true, false]) expect(await detectOnOpen(root, { trusted, cwd }), String(trusted)).toBeUndefined();
  expect(await findEncryptedProjectId(root)).toBe(PROJECT);
  expect(await detectProtectedRepo(root)).toEqual({ projectId: PROJECT });

  // The last folder that is still looked at.
  await rename(last, join(name(OPEN_SEARCH_MAX_FOLDERS - 2), 'a.bin'));
  for (const trusted of [true, false]) expect(await detectOnOpen(root, { trusted, cwd }), String(trusted)).toEqual({ config: {} });
}, GIT_TIMEOUT_MS);

test('a trusted folder is read as before: the git config, else the file headers', async () => {
  const cwd = await outside();
  const connected = await connectedRepo();
  await writeFile(join(connected, 'a.bin'), encrypted(OTHER));
  expect(await detectOnOpen(connected, { trusted: true, cwd })).toEqual({ config: { projectId: PROJECT } });

  const encryptedOnly = await gitRepo();
  await writeFile(join(encryptedOnly, 'a.bin'), encrypted(OTHER));
  expect(await detectOnOpen(encryptedOnly, { trusted: true, cwd })).toEqual({ config: {} });

  expect(await detectOnOpen(await gitRepo(), { trusted: true, cwd })).toBeUndefined();
}, GIT_TIMEOUT_MS);

test('an untrusted folder gives the same answers', async () => {
  const cwd = await outside();
  const connected = await connectedRepo();
  expect(await detectOnOpen(connected, { trusted: false, cwd })).toEqual({ config: { projectId: PROJECT } });

  const encryptedOnly = await gitRepo();
  await writeFile(join(encryptedOnly, 'a.bin'), encrypted(OTHER));
  expect(await detectOnOpen(encryptedOnly, { trusted: false, cwd })).toEqual({ config: {} });

  expect(await detectOnOpen(await gitRepo(), { trusted: false, cwd })).toBeUndefined();
  expect(await detectOnOpen(await tempDir(), { trusted: false, cwd })).toBeUndefined();
}, GIT_TIMEOUT_MS);

test('in an untrusted folder no git reads the settings of the folder: a file they include is not opened', async () => {
  const dir = await connectedRepo();
  await addBrokenInclude(dir);
  // Positive control: the git of a trusted folder runs in it, opens the include and fails.
  expect(await detectOnOpen(dir, { trusted: true, cwd: await outside() })).toBeUndefined();

  expect(await detectOnOpen(dir, { trusted: false, cwd: await outside() })).toEqual({ config: { projectId: PROJECT } });
  // Also when the working directory is somewhere below the opened folder, as with an opened home folder.
  expect(await detectOnOpen(dir, { trusted: false, cwd: join(dir, 'app', 'git-empty-hooks') })).toEqual({ config: { projectId: PROJECT } });
}, GIT_TIMEOUT_MS);

test('a repository around the working directory of that git is not looked at', async () => {
  const dir = await connectedRepo();
  const around = await gitRepo();
  await writeFile(join(around, '.git', 'config'), '[this is not a config');
  expect(await detectOnOpen(dir, { trusted: false, cwd: join(around, 'app', 'git-empty-hooks') })).toEqual({ config: { projectId: PROJECT } });
}, GIT_TIMEOUT_MS);

test('an environment that points git at another repository or config does not change the answer', async () => {
  const other = await gitRepo();
  await addBrokenInclude(other);
  vi.stubEnv('GIT_DIR', join(other, '.git'));
  vi.stubEnv('GIT_CONFIG', join(other, '.git', 'config'));
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'sbuild.projectId');
  vi.stubEnv('GIT_CONFIG_VALUE_0', OTHER);
  const dir = await tempDir();
  await mkdir(join(dir, '.git'));
  await writeFile(join(dir, '.git', 'config'), `[sbuild]\n\tprojectId = ${PROJECT}\n`);
  expect(await detectOnOpen(dir, { trusted: false, cwd: await outside() })).toEqual({ config: { projectId: PROJECT } });
}, GIT_TIMEOUT_MS);

test('an untrusted folder whose .git is not a plain folder is told by its file headers only', async () => {
  const dir = await connectedRepo();
  const moved = join(await tempDir(), 'elsewhere');
  await rename(join(dir, '.git'), moved);
  await writeFile(join(dir, '.git'), `gitdir: ${moved.replaceAll('\\', '/')}\n`);
  expect(await detectOnOpen(dir, { trusted: true, cwd: await outside() })).toEqual({ config: { projectId: PROJECT } });

  expect(await detectOnOpen(dir, { trusted: false, cwd: await outside() })).toBeUndefined();
  await writeFile(join(dir, 'a.bin'), encrypted(PROJECT));
  expect(await detectOnOpen(dir, { trusted: false, cwd: await outside() })).toEqual({ config: {} });
}, GIT_TIMEOUT_MS);

test('an untrusted folder whose .git is a link is told by its file headers only', async () => {
  const dir = await connectedRepo();
  const moved = join(await tempDir(), 'elsewhere');
  await rename(join(dir, '.git'), moved);
  // On Windows a junction, which needs no extra rights; elsewhere the type is ignored.
  await symlink(moved, join(dir, '.git'), 'junction');
  expect(await detectOnOpen(dir, { trusted: true, cwd: await outside() })).toEqual({ config: { projectId: PROJECT } });

  expect(await detectOnOpen(dir, { trusted: false, cwd: await outside() })).toBeUndefined();
}, GIT_TIMEOUT_MS);

test('without git the file headers still tell', async () => {
  const dir = await connectedRepo();
  await writeFile(join(dir, 'a.bin'), encrypted(PROJECT));
  vi.stubEnv('PATH', await tempDir());
  expect(await detectOnOpen(dir, { trusted: false, cwd: await outside() })).toEqual({ config: {} });
}, GIT_TIMEOUT_MS);
