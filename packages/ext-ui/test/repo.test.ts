import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { HEADER_LENGTH, MAGIC, encryptFile } from '@sbuild/crypto';
import {
  cloneIsEmpty,
  commitsBehindUpstream,
  detectProtectedRepo,
  gitExitCode,
  readSbuildConfig,
  writeSbuildConfig,
} from '../src/repo.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const OTHER = 'fedcba98-7654-4321-8fed-cba987654321';
const temps: string[] = [];
// Every test here starts git processes, which take seconds on a loaded Windows machine.
const GIT_TIMEOUT_MS = 30_000;

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function gitRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-ui-repo-'));
  temps.push(dir);
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

const gitGet = (dir: string, key: string) =>
  execFileSync('git', ['-C', dir, 'config', '--local', '--get', key], { encoding: 'utf8' }).trim();

function encrypted(projectId: string, relPath: string): Buffer {
  return encryptFile({ key: Buffer.alloc(32, 7), projectId, dekVersion: 1, relPath, plaintext: Buffer.from('hello') });
}

/** A SCHR header for another project, padded to a valid length; it must never be read. */
function fakeHeader(projectId: string): Buffer {
  const buf = Buffer.alloc(HEADER_LENGTH + 32);
  MAGIC.copy(buf, 0);
  buf[MAGIC.length] = 1;
  Buffer.from(projectId.replace(/-/g, ''), 'hex').copy(buf, MAGIC.length + 1);
  return buf;
}

test('write then read sbuild config through git config --local and set core.longpaths', async () => {
  const dir = await gitRepo();
  expect(await readSbuildConfig(dir)).toEqual({});

  const cloneId = '11111111-2222-4333-8444-555555555555';
  await writeSbuildConfig(dir, { server: 'https://sbuild.example', projectId: PROJECT, cloneId, devImage: 'go' });

  expect(await readSbuildConfig(dir)).toEqual({ server: 'https://sbuild.example', projectId: PROJECT, cloneId, devImage: 'go' });
  expect(gitGet(dir, 'sbuild.projectId')).toBe(PROJECT);
  expect(gitGet(dir, 'core.longpaths')).toBe('true');

  await writeSbuildConfig(dir, { devImage: 'python' });
  expect(await readSbuildConfig(dir)).toEqual({ server: 'https://sbuild.example', projectId: PROJECT, cloneId, devImage: 'python' });

  execFileSync('git', ['-C', dir, 'config', '--local', 'sbuild.devImage', 'rust']);
  expect(await readSbuildConfig(dir)).toEqual({ server: 'https://sbuild.example', projectId: PROJECT, cloneId, devImage: 'rust' });

  execFileSync('git', ['-C', dir, 'config', '--local', 'sbuild.devImage', 'cobol']);
  execFileSync('git', ['-C', dir, 'config', '--local', 'sbuild.other.server', 'https://not-this.example']);
  expect(await readSbuildConfig(dir)).toEqual({ server: 'https://sbuild.example', projectId: PROJECT, cloneId });
}, GIT_TIMEOUT_MS);

test('GIT_DIR, GIT_WORK_TREE and GIT_CONFIG in the environment do not move the config calls to another repository', async () => {
  const dir = await gitRepo();
  const other = await gitRepo();
  await writeSbuildConfig(dir, { projectId: PROJECT });
  await writeSbuildConfig(other, { projectId: OTHER });

  vi.stubEnv('GIT_DIR', join(other, '.git'));
  vi.stubEnv('GIT_WORK_TREE', other);
  expect(await readSbuildConfig(dir)).toEqual({ projectId: PROJECT });
  await writeSbuildConfig(dir, { server: 'https://one.example' });
  vi.unstubAllEnvs();
  // git takes GIT_CONFIG for the file to work on, and refuses it together with --local.
  vi.stubEnv('GIT_CONFIG', join(other, '.git', 'config'));
  expect(await readSbuildConfig(dir)).toEqual({ projectId: PROJECT, server: 'https://one.example' });
  await writeSbuildConfig(dir, { devImage: 'go' });
  vi.unstubAllEnvs();

  expect(await readSbuildConfig(dir)).toEqual({ projectId: PROJECT, server: 'https://one.example', devImage: 'go' });
  expect(await readSbuildConfig(other)).toEqual({ projectId: OTHER });
}, GIT_TIMEOUT_MS);

/**
 * The error of a write and the waits between its tries: timers of up to a second, a git call's own time limit being
 * longer. Not the time that passed, which is mostly git's start and grows with the load of the machine.
 */
async function failingWrite(dir: string, config: Parameters<typeof writeSbuildConfig>[1]): Promise<{ failure: unknown; waits: number[] }> {
  const timers = vi.spyOn(globalThis, 'setTimeout');
  try {
    const failure = await writeSbuildConfig(dir, config).then(
      () => undefined,
      (err: unknown) => err,
    );
    return { failure, waits: timers.mock.calls.map(([, ms]) => ms ?? 0).filter((ms) => ms <= 1000) };
  } finally {
    timers.mockRestore();
  }
}

test('unchanged values are not written again; a write that keeps failing rejects after the retries', async () => {
  const dir = await gitRepo();
  const cloneId = '11111111-2222-4333-8444-555555555555';
  const config = { server: 'https://sbuild.example', projectId: PROJECT, cloneId, devImage: 'go' as const };
  await writeSbuildConfig(dir, config);
  // git refuses every config write while the lock file exists.
  await writeFile(join(dir, '.git', 'config.lock'), '');

  await writeSbuildConfig(dir, config);
  await writeSbuildConfig(dir, { projectId: PROJECT });

  const { failure, waits } = await failingWrite(dir, { ...config, devImage: 'python' });
  expect(failure).toBeInstanceOf(Error);
  expect(waits).toEqual([100, 250, 500, 1000]);
  expect(gitGet(dir, 'sbuild.devImage')).toBe('go');
}, GIT_TIMEOUT_MS);

test('a write that cannot succeed by waiting fails without the retries', async () => {
  const dir = await gitRepo();
  // Two values for one key: `git config <key> <value>` refuses with exit 5.
  execFileSync('git', ['-C', dir, 'config', '--local', '--add', 'sbuild.devImage', 'go']);
  execFileSync('git', ['-C', dir, 'config', '--local', '--add', 'sbuild.devImage', 'python']);
  const { failure, waits } = await failingWrite(dir, { devImage: 'go' });
  expect(gitExitCode(failure)).toBe(5);
  expect(waits).toEqual([]);
}, GIT_TIMEOUT_MS);

test('detect uses sbuild.projectId first', async () => {
  const dir = await gitRepo();
  await writeFile(join(dir, 'a.bin'), encrypted(OTHER, 'a.txt'));
  await writeSbuildConfig(dir, { projectId: PROJECT });
  expect(await detectProtectedRepo(dir)).toEqual({ projectId: PROJECT });
}, GIT_TIMEOUT_MS);

test('detect finds the projectId from the first encrypted file and ignores .git and plaintext files', async () => {
  const dir = await gitRepo();
  await writeFile(join(dir, '.git', 'aaa-header'), fakeHeader(OTHER));
  await mkdir(join(dir, 'sub', '.git'), { recursive: true });
  await writeFile(join(dir, 'sub', '.git', 'HEAD'), fakeHeader(OTHER));
  await writeFile(join(dir, 'README.md'), '# plaintext\n'.repeat(20));
  await writeFile(join(dir, 'short.bin'), Buffer.from('SCHR'));
  await mkdir(join(dir, 'sub', 'deep'), { recursive: true });
  await writeFile(join(dir, 'sub', 'deep', 'x.bin'), encrypted(PROJECT, 'sub/deep/x.txt'));

  expect(await detectProtectedRepo(dir)).toEqual({ projectId: PROJECT });
}, GIT_TIMEOUT_MS);

test('detect reads at most 200 files, breadth first', async () => {
  const dir = await gitRepo();
  for (let i = 0; i < 199; i++) await writeFile(join(dir, `a${String(i).padStart(3, '0')}.txt`), 'plain');
  await mkdir(join(dir, 'deeper'));
  await writeFile(join(dir, 'deeper', 'x.bin'), encrypted(PROJECT, 'deeper/x.txt'));
  // 199 top-level files, then the 200th file read is the one in the subfolder.
  expect(await detectProtectedRepo(dir)).toEqual({ projectId: PROJECT });

  await writeFile(join(dir, 'b-extra.txt'), 'plain');
  // Now 200 top-level files come first; the encrypted one would be the 201st.
  expect(await detectProtectedRepo(dir)).toBeUndefined();
}, GIT_TIMEOUT_MS);

function commit(dir: string, message: string): void {
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message]);
}

/** An origin with `a.txt` and a clone of it; the clone's branch tracks the origin's. */
async function originAndClone(): Promise<{ origin: string; clone: string }> {
  const origin = await gitRepo();
  await writeFile(join(origin, 'a.txt'), 'a');
  commit(origin, 'a');
  const clone = await mkdtemp(join(tmpdir(), 'sbuild-ui-clone-'));
  temps.push(clone);
  execFileSync('git', ['clone', '-q', origin, clone]);
  return { origin, clone };
}

/** Two commits on the origin, fetched by the clone: the clone is 2 behind its upstream. */
async function twoBehind(): Promise<{ origin: string; clone: string }> {
  const repos = await originAndClone();
  await writeFile(join(repos.origin, 'b.txt'), 'b');
  commit(repos.origin, 'b');
  await writeFile(join(repos.origin, 'c.txt'), 'c');
  commit(repos.origin, 'c');
  execFileSync('git', ['-C', repos.clone, 'fetch', '-q']);
  return repos;
}

/** `commitsBehindUpstream` run from a folder outside every clone that does not exist yet (it is created). */
async function behind(root: string, env?: NodeJS.ProcessEnv): Promise<number | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-ui-run-'));
  temps.push(dir);
  return commitsBehindUpstream(root, { cwd: join(dir, 'git-empty-hooks'), env });
}

test('commitsBehindUpstream counts commits fetched but not merged, without the network', async () => {
  const { origin, clone } = await originAndClone();
  expect(await behind(clone)).toBe(0);

  await writeFile(join(origin, 'b.txt'), 'b');
  commit(origin, 'b');
  await writeFile(join(origin, 'c.txt'), 'c');
  commit(origin, 'c');
  expect(await behind(clone)).toBe(0);
  execFileSync('git', ['-C', clone, 'fetch', '-q']);
  expect(await behind(clone)).toBe(2);

  // Local commits the upstream lacks do not count.
  await writeFile(join(clone, 'd.txt'), 'd');
  commit(clone, 'd');
  expect(await behind(clone)).toBe(2);

  expect(await behind(origin)).toBeUndefined();
  expect(await behind(join(clone, 'missing'))).toBeUndefined();
}, GIT_TIMEOUT_MS);

test('commitsBehindUpstream is undefined for a deleted upstream, no upstream and a detached HEAD', async () => {
  const { clone } = await twoBehind();
  expect(await behind(clone)).toBe(2);

  const upstream = execFileSync('git', ['-C', clone, 'rev-parse', '--symbolic-full-name', '@{upstream}'], { encoding: 'utf8' }).trim();
  expect(upstream).toMatch(/^refs\/remotes\/origin\//);
  execFileSync('git', ['-C', clone, 'update-ref', '-d', upstream]);
  expect(await behind(clone)).toBeUndefined();

  execFileSync('git', ['-C', clone, 'fetch', '-q']);
  expect(await behind(clone)).toBe(2);
  execFileSync('git', ['-C', clone, 'branch', '--unset-upstream']);
  expect(await behind(clone)).toBeUndefined();

  execFileSync('git', ['-C', clone, 'checkout', '-q', '--detach']);
  expect(await behind(clone)).toBeUndefined();
}, GIT_TIMEOUT_MS);

test('commitsBehindUpstream reads no work tree: a planted .gitattributes filter does not run', async () => {
  const { clone } = await twoBehind();

  // A filter that writes a marker file next to the script, outside the clone, and passes the content through.
  const marks = await mkdtemp(join(tmpdir(), 'sbuild-ui-marks-'));
  temps.push(marks);
  const script = join(marks, 'mark.cjs');
  await writeFile(
    script,
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(__dirname, 'marker-' + process.argv[2]), 'ran');",
      'process.stdin.pipe(process.stdout);',
      '',
    ].join('\n'),
  );
  // git runs the filter through a shell; forward slashes and double quotes survive spaces and Windows paths.
  const fwd = (p: string) => p.replace(/\\/g, '/');
  // Stands in for a filter in the user's global config (e.g. `filter.lfs.clean`), which the container cannot write.
  execFileSync('git', ['-C', clone, 'config', '--local', 'filter.mark.clean', `"${fwd(process.execPath)}" "${fwd(script)}" filter`]);
  // Planted in the work tree, as code in the container could.
  await writeFile(join(clone, '.gitattributes'), '* filter=mark\n');
  // A file named like the revision range: git would stat it and refuse the argument as ambiguous.
  await writeFile(join(clone, 'HEAD..@{upstream}'), 'x');
  // Same content, new mtime: a stat check alone cannot tell it is clean, so `git status` would run the clean filter.
  const old = new Date(2001, 0, 1);
  await utimes(join(clone, 'a.txt'), old, old);

  expect(await behind(clone)).toBe(2);
  expect(await readdir(marks)).toEqual(['mark.cjs']);

  // Positive control: an unguarded status of the same clone runs the filter.
  execFileSync('git', ['-C', clone, 'status', '--porcelain=v1', '--untracked-files=no']);
  expect((await readdir(marks)).sort()).toEqual(['mark.cjs', 'marker-filter']);
}, GIT_TIMEOUT_MS);

test('commitsBehindUpstream ignores a relative GIT_DIR in the environment, which would resolve inside the clone', async () => {
  const { origin, clone } = await twoBehind();
  // Planted in the work tree, as code in the container could: a repository that is up to date with the origin.
  execFileSync('git', ['clone', '-q', origin, join(clone, 'forged')]);
  const env = { ...process.env, GIT_DIR: 'forged/.git' };

  expect(await behind(clone, env)).toBe(2);
  // Positive control: git with that environment as given counts the planted repository instead.
  const forged = execFileSync('git', ['-C', clone, 'rev-list', '--count', 'HEAD..@{upstream}', '--'], { encoding: 'utf8', env });
  expect(forged.trim()).toBe('0');
}, GIT_TIMEOUT_MS);

test('cloneIsEmpty: nothing but .git', async () => {
  const dir = await gitRepo();
  expect(await cloneIsEmpty(dir)).toBe(true);
  await mkdir(join(dir, 'empty'));
  expect(await cloneIsEmpty(dir)).toBe(false);
  await rm(join(dir, 'empty'), { recursive: true });
  await writeFile(join(dir, '.gitignore'), 'x\n');
  expect(await cloneIsEmpty(dir)).toBe(false);
}, GIT_TIMEOUT_MS);

test('detect returns undefined for an ordinary repository', async () => {
  const dir = await gitRepo();
  await writeFile(join(dir, 'main.go'), 'package main\n');
  await mkdir(join(dir, 'pkg'));
  await writeFile(join(dir, 'pkg', 'util.go'), 'package pkg\n');
  await writeFile(join(dir, '.git', 'sneaky'), fakeHeader(OTHER));
  expect(await detectProtectedRepo(dir)).toBeUndefined();
}, GIT_TIMEOUT_MS);
