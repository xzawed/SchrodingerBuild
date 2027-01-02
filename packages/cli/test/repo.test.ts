import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cloneHead, findClone, MAX_CLONE_FILE_BYTES, readEncryptedFile, RepoError } from '../src/repo.js';
import { PROJECT, cipherPath, keyLookup, newKeys, useTempDirs, win32, writeCipherTree } from './helper-fixtures.js';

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
  afterEach(() => vi.unstubAllEnvs());

  test('a folder outside any work tree is no clone, in whatever language git speaks', async () => {
    const root = await newClone();
    // Inside .git there is no work tree, wherever the temp folder lies.
    await expect(findClone(join(root, '.git'))).rejects.toMatchObject({ code: 'NOT_A_CLONE' });
    // git with its translations installed answers in this language, unless the CLI sets another.
    vi.stubEnv('LC_ALL', 'C.UTF-8');
    vi.stubEnv('LANGUAGE', 'ko');
    await expect(findClone(join(root, '.git'))).rejects.toMatchObject({ code: 'NOT_A_CLONE' });
  });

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
    // A broken config already fails the toplevel lookup: it is a clone, and git cannot read it.
    const broken = await newClone();
    await writeFile(join(broken, '.git', 'config'), '[core\nthis is not a config');
    const unread = await findClone(broken).catch((e: unknown) => e);
    expect(unread).toMatchObject({ code: 'GIT_FAILED' });
    expect((unread as Error).message).not.toMatch(/sbuild-helper-|\.git|config/);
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

  /** A clone with one commit of `a.txt`, whose stat data is out of date: git reads the file again to compare it. */
  async function committedClone(): Promise<{ root: string; head: string }> {
    const root = await newClone();
    await writeFile(join(root, 'a.txt'), 'a');
    await git(root, 'add', 'a.txt');
    await git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'one');
    await utimes(join(root, 'a.txt'), new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
    return { root, head: await git(root, 'rev-parse', 'HEAD') };
  }

  /** Commands that write `marker-<name>` into the test's own folder, and the markers written so far. */
  async function markers(): Promise<{ command: (name: string) => string; seen: () => Promise<string[]> }> {
    const dir = await tempDir();
    const script = join(dir, 'mark.cjs');
    await writeFile(script, "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'marker-' + process.argv[2]), 'ran');\n");
    // git starts these through a shell; forward slashes and double quotes survive spaces and Windows paths.
    const quoted = (path: string) => `"${path.replaceAll('\\', '/')}"`;
    return {
      command: (name) => `${quoted(process.execPath)} ${quoted(script)} ${name}`,
      seen: async () => (await readdir(dir)).filter((name) => name.startsWith('marker-')).sort(),
    };
  }

  const PLACES: ReadonlyArray<readonly [string, (root: string, line: string) => Promise<void>]> = [
    ['.gitattributes of the work tree', (root, line) => writeFile(join(root, '.gitattributes'), line)],
    [
      '.git/info/attributes',
      async (root, line) => {
        await mkdir(join(root, '.git', 'info'), { recursive: true });
        await writeFile(join(root, '.git', 'info', 'attributes'), line);
      },
    ],
    [
      'core.attributesFile',
      async (root, line) => {
        const file = join(await tempDir(), 'attributes');
        await writeFile(file, line);
        await git(root, 'config', '--local', 'core.attributesFile', file);
      },
    ],
  ];

  test.each(PLACES.flatMap(([place, choose]) => (['clean', 'process'] as const).map((kind) => [kind, place, choose] as const)))(
    'runs neither an fsmonitor nor a required %s filter chosen in %s',
    async (kind, place, choose) => {
      const { root, head } = await committedClone();
      const marks = await markers();
      await git(root, 'config', '--local', 'core.fsmonitor', marks.command('fsmonitor'));
      await git(root, 'config', '--local', `filter.my.mark.${kind}`, marks.command('filter'));
      await git(root, 'config', '--local', 'filter.my.mark.required', 'true');
      await choose(root, '* filter=my.mark\n');

      // The attributes file in the work tree is itself an untracked file.
      expect(await cloneHead(root)).toEqual({ commit: head, dirty: place.startsWith('.gitattributes') });
      expect(await marks.seen()).toEqual([]);

      // Positive control: a plain status of the same clone runs both.
      await git(root, 'status', '--porcelain').catch(() => '');
      expect(await marks.seen()).toEqual(['marker-filter', 'marker-fsmonitor']);
    },
    60_000,
  );

  test('records the clone as dirty, without a status, when a filter name cannot be switched off', async () => {
    const { root, head } = await committedClone();
    const marks = await markers();
    expect(await cloneHead(root)).toEqual({ commit: head, dirty: false });
    // `=` would end the name in a `-c` argument.
    await appendFile(join(root, '.git', 'config'), `[filter "a=b"]\n\tclean = "${marks.command('filter').replaceAll('"', '\\"')}"\n`);
    await mkdir(join(root, '.git', 'info'), { recursive: true });
    await writeFile(join(root, '.git', 'info', 'attributes'), '* filter=a=b\n');

    expect(await cloneHead(root)).toEqual({ commit: head, dirty: true });
    expect(await marks.seen()).toEqual([]);

    await git(root, 'status', '--porcelain');
    expect(await marks.seen()).toEqual(['marker-filter']);
  });

  test('fails when git cannot read its settings', async () => {
    const { root } = await committedClone();
    await appendFile(join(root, '.git', 'config'), '[filter\nthis is not a config');
    await expect(cloneHead(root)).rejects.toMatchObject({ code: 'GIT_FAILED' });
  });

  test('asks no remote for an object that a partial clone lacks', async () => {
    const { root, head } = await committedClone();
    const marks = await markers();
    await git(root, 'config', '--local', 'extensions.partialClone', 'origin');
    await git(root, 'config', '--local', 'remote.origin.url', 'ssh://git.example.test/repo');
    await git(root, 'config', '--local', 'remote.origin.promisor', 'true');
    await git(root, 'config', '--local', 'core.sshCommand', marks.command('ssh'));
    // With every object the status needs, a partial clone is read like any other.
    expect(await cloneHead(root)).toEqual({ commit: head, dirty: false });

    const tree = await git(root, 'rev-parse', 'HEAD^{tree}');
    await rm(join(root, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
    await expect(cloneHead(root)).rejects.toMatchObject({ code: 'GIT_FAILED' });
    expect(await marks.seen()).toEqual([]);

    // Positive control: a plain status of the same clone asks the remote for the tree.
    await expect(git(root, 'status', '--porcelain')).rejects.toThrow();
    expect(await marks.seen()).toEqual(['marker-ssh']);
  });

  test('does not run git in a submodule', async () => {
    const { root } = await committedClone();
    const sub = await committedClone();
    await git(root, 'update-index', '--add', '--cacheinfo', `160000,${sub.head},sub`);
    await git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'sub');
    await git(root, 'init', '-q', 'sub');
    // A git that runs in there fails on this index.
    await writeFile(join(root, 'sub', '.git', 'index'), 'not an index file, long enough to be read');
    await expect(git(root, 'status', '--porcelain')).rejects.toThrow();

    expect(await cloneHead(root)).toEqual({ commit: await git(root, 'rev-parse', 'HEAD'), dirty: false });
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

  test('follows no link on the way to the file, whatever it points to', async () => {
    const root = await newClone();
    const keys = newKeys([3]);
    const read = (rel: string) => readEncryptedFile(root, keys.nameKey, rel, keyLookup(keys));
    await writeCipherTree(root, keys, { 'schrodinger.yml': 'targets: {}\n', 'services/api/run.Dockerfile': 'FROM alpine\n' });
    // Each points to the very bytes that decrypt.
    const away = await tempDir();
    const folder = cipherPath(root, keys, 'services');
    await rename(folder, join(away, 'folder'));
    await symlink(join(away, 'folder'), folder, win32 ? 'junction' : 'dir');
    await expect(read('services/api/run.Dockerfile')).rejects.toMatchObject({ code: 'FILE_UNREADABLE' });

    const file = cipherPath(root, keys, 'schrodinger.yml');
    await rename(file, join(away, 'file'));
    // A file link needs a privilege on Windows; a junction is a link too.
    await symlink(join(away, win32 ? 'folder' : 'file'), file, win32 ? 'junction' : 'file');
    await expect(read('schrodinger.yml')).rejects.toMatchObject({ code: 'FILE_UNREADABLE' });
  });

  test('takes only a regular file, and a file in place of a folder is a missing one', async () => {
    const root = await newClone();
    const keys = newKeys([3]);
    const read = (rel: string) => readEncryptedFile(root, keys.nameKey, rel, keyLookup(keys));
    await mkdir(cipherPath(root, keys, 'schrodinger.yml'));
    await expect(read('schrodinger.yml')).rejects.toMatchObject({ code: 'FILE_UNREADABLE' });
    await writeCipherTree(root, keys, { services: 'a file' });
    await expect(read('services/api/run.Dockerfile')).rejects.toMatchObject({ code: 'FILE_MISSING' });
  });

  test.skipIf(win32)('does not wait on a FIFO', async () => {
    const root = await newClone();
    const keys = newKeys([3]);
    const fifo = cipherPath(root, keys, 'schrodinger.yml');
    await run('mkfifo', [fifo]);
    let timer: NodeJS.Timeout | undefined;
    const blocked = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // A writer lets a read that waits go on, so the worker can end.
        void writeFile(fifo, 'x');
        reject(new Error('readEncryptedFile blocked on a FIFO'));
      }, 3000);
    });
    try {
      await expect(Promise.race([readEncryptedFile(root, keys.nameKey, 'schrodinger.yml', keyLookup(keys)), blocked])).rejects.toMatchObject({ code: 'FILE_UNREADABLE' });
    } finally {
      clearTimeout(timer);
    }
  });

  test('reads a file up to the size limit and refuses a larger one', async () => {
    const root = await newClone();
    const keys = newKeys([3]);
    const path = cipherPath(root, keys, 'schrodinger.yml');
    await writeCipherTree(root, keys, { 'schrodinger.yml': Buffer.alloc(1000, 'a') });
    const most = MAX_CLONE_FILE_BYTES - ((await stat(path)).size - 1000);

    await writeCipherTree(root, keys, { 'schrodinger.yml': Buffer.alloc(most, 'a') });
    expect((await stat(path)).size).toBe(MAX_CLONE_FILE_BYTES);
    expect((await readEncryptedFile(root, keys.nameKey, 'schrodinger.yml', keyLookup(keys))).length).toBe(most);

    await writeCipherTree(root, keys, { 'schrodinger.yml': Buffer.alloc(most + 1, 'a') });
    await expect(readEncryptedFile(root, keys.nameKey, 'schrodinger.yml', keyLookup(keys))).rejects.toMatchObject({ code: 'FILE_UNREADABLE' });
  });
});
