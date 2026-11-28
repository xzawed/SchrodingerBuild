import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, test } from 'vitest';
import { cloneHead, findClone, readEncryptedFile, RepoError } from '../src/repo.js';
import { PROJECT, keyLookup, newKeys, useTempDirs, writeCipherTree } from './helper-fixtures.js';

const run = promisify(execFile);
const tempDir = useTempDirs();

async function git(root: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', root, ...args], { encoding: 'utf8' });
  return stdout.trim();
}

async function newClone(config: Record<string, string> = { 'sbuild.server': 'https://sbuild.example.test', 'sbuild.projectId': PROJECT }) {
  const root = await tempDir();
  await git(root, 'init', '-q');
  for (const [key, value] of Object.entries(config)) await git(root, 'config', '--local', key, value);
  return root;
}

describe('findClone', () => {
  test('finds the clone and its sbuild git config', async () => {
    const root = await newClone();
    const deep = join(root, 'a', 'b');
    await mkdir(deep, { recursive: true });

    const found = await findClone(deep);

    expect(await realpath(found.root)).toBe(await realpath(root));
    expect(found).toMatchObject({ server: 'https://sbuild.example.test', projectId: PROJECT });
  });

  test('fails without sbuild.projectId', async () => {
    const noProject = await newClone({ 'sbuild.server': 'https://sbuild.example.test' });
    await expect(findClone(noProject)).rejects.toMatchObject({ code: 'NO_PROJECT' });
    const badProject = await newClone({ 'sbuild.server': 'https://sbuild.example.test', 'sbuild.projectId': 'not-a-uuid' });
    await expect(findClone(badProject)).rejects.toMatchObject({ code: 'NO_PROJECT' });
    const noServer = await newClone({ 'sbuild.projectId': PROJECT });
    await expect(findClone(noServer)).rejects.toMatchObject({ code: 'NO_SERVER' });
    const notAClone = await tempDir();
    const err = await findClone(notAClone).catch((e: unknown) => e);
    // A temp folder can sit inside some other repository; then it is that one's missing config.
    expect(err).toBeInstanceOf(RepoError);
  });
});

describe('git environment', () => {
  test('GIT_DIR and GIT_WORK_TREE in the environment do not redirect the lookup', async () => {
    const mine = await newClone();
    const other = await newClone({ 'sbuild.server': 'https://elsewhere.test', 'sbuild.projectId': '7a6b5c4d-2222-4333-8444-555566667777' });
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = join(other, '.git');
    process.env.GIT_WORK_TREE = other;
    try {
      expect(await findClone(mine)).toMatchObject({ server: 'https://sbuild.example.test', projectId: PROJECT });
    } finally {
      if (saved.dir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved.dir;
      if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = saved.tree;
    }
  });

  test('a git failure is a fixed message without the path', async () => {
    // A broken config already fails the toplevel lookup, with a fixed message.
    const broken = await newClone();
    await writeFile(join(broken, '.git', 'config'), '[core\nthis is not a config');
    expect(await findClone(broken).catch((e: unknown) => e)).toMatchObject({ code: 'NOT_A_CLONE' });
    // A corrupt index fails git status after the clone was found: git's own message names the path.
    const root = await newClone();
    await writeFile(join(root, 'a.txt'), 'a');
    await writeFile(join(root, '.git', 'index'), 'this is not an index');

    const err = await cloneHead(root).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RepoError);
    expect(err).toMatchObject({ code: 'GIT_FAILED' });
    expect((err as Error).message).not.toContain(root);
    expect((err as Error).message).not.toMatch(/sbuild-helper-|\.git|index/);
  });
});

describe('cloneHead', () => {
  test('reports no commit, then the commit and whether the tree is dirty', async () => {
    const root = await newClone();
    expect(await cloneHead(root)).toEqual({ commit: '', dirty: false });
    await writeFile(join(root, 'a.txt'), 'a');
    expect(await cloneHead(root)).toEqual({ commit: '', dirty: true });
    await git(root, 'add', 'a.txt');
    await git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'one');
    const head = await git(root, 'rev-parse', 'HEAD');
    expect(await cloneHead(root)).toEqual({ commit: head, dirty: false });
    await writeFile(join(root, 'a.txt'), 'changed');
    expect(await cloneHead(root)).toEqual({ commit: head, dirty: true });
  });

  test('leaves the index alone, so it never holds index.lock while the editor runs git', async () => {
    const root = await newClone();
    await writeFile(join(root, 'a.txt'), 'a');
    await git(root, 'add', 'a.txt');
    await git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'one');
    // Same content, another mtime: the index's stat data is stale, so a plain `git status` refreshes and rewrites it.
    await utimes(join(root, 'a.txt'), new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
    const index = await readFile(join(root, '.git', 'index'));

    expect(await cloneHead(root)).toMatchObject({ dirty: false });

    expect((await readFile(join(root, '.git', 'index'))).equals(index)).toBe(true);
  });
});

describe('readEncryptedFile', () => {
  test('readEncryptedFile finds a file by its encrypted path', async () => {
    const root = await newClone();
    const keys = newKeys([3]);
    await writeCipherTree(root, keys, { 'schrodinger.yml': 'targets: {}\n', 'services/api/run.Dockerfile': 'FROM alpine\n' });

    expect((await readEncryptedFile(root, keys.nameKey, 'schrodinger.yml', keyLookup(keys))).toString()).toBe('targets: {}\n');
    expect((await readEncryptedFile(root, keys.nameKey, 'services/api/run.Dockerfile', keyLookup(keys))).toString()).toBe('FROM alpine\n');
    await expect(readEncryptedFile(root, keys.nameKey, 'missing.yml', keyLookup(keys))).rejects.toMatchObject({ code: 'FILE_MISSING' });
    const err = await readEncryptedFile(root, keys.nameKey, 'schrodinger.yml', () => undefined).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'FILE_UNREADABLE' });
    expect((err as Error).message).not.toContain('schrodinger');
  });
});
