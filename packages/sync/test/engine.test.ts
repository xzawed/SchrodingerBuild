import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { DecryptionError, decryptFile, decryptPath, encryptFile, encryptPath } from '@sbuild/crypto';
import { type SyncFs, nodeFs } from '../src/fs-util.js';
import { IgnoreRules } from '../src/ignore-rules.js';
import { KeyRing } from '../src/keyring.js';
import {
  OTHER_PROJECT_ID,
  PROJECT_ID,
  cleanupAll,
  decryptAt,
  faultyFs,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  readText,
  settle,
  startEngine,
  tmpDir,
  tmpPair,
} from './helpers.js';

afterEach(async () => {
  vi.useRealTimers();
  await cleanupAll();
});

const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

test('initialLoad decrypts names and contents into the workspace', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const files: Record<string, string> = {
    'main.go': 'package main\n',
    'a/__init__.py': 'A = 1\n',
    'b/__init__.py': 'B = 2\n',
  };
  for (const [rel, content] of Object.entries(files)) await putCipher(pair.repo, keys, rel, content);
  const { engine, issues } = startEngine(pair, keys);

  expect(await engine.initialLoad()).toEqual({ files: 3 });

  expect(await listTree(pair.ws)).toEqual(Object.keys(files).sort());
  for (const [rel, content] of Object.entries(files)) {
    expect(await readText(join(pair.ws, rel))).toBe(content);
  }
  const repoFiles = await listTree(pair.repo);
  expect(repoFiles).toHaveLength(3);
  expect(new Set(repoFiles.map((p) => p.split('/').at(-1))).size).toBe(3);
  expect(issues).toEqual([]);
});

test('initialLoad skips .git and reports foreign files without plaintext', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await fsp.writeFile(join(pair.repo, '.git', 'config'), '[core]\n\tbare = false\n');
  await fsp.writeFile(join(pair.repo, 'README.md'), '# readme\n');
  const plainContent = encryptPath(keys.nameKey, 'notes.txt');
  await fsp.writeFile(join(pair.repo, plainContent), 'plain text notes that are clearly long enough to parse\n');
  const otherProject = encryptPath(keys.nameKey, 'other.txt');
  await fsp.writeFile(
    join(pair.repo, otherProject),
    encryptFile({
      key: keys.active.key,
      projectId: OTHER_PROJECT_ID,
      dekVersion: 1,
      relPath: 'other.txt',
      plaintext: Buffer.from('other project\n'),
    }),
  );
  const { engine, issues } = startEngine(pair, keys);

  expect(await engine.initialLoad()).toEqual({ files: 0 });

  expect(await listTree(pair.ws)).toEqual([]);
  const byCode = Object.fromEntries(issues.map((i) => [i.code, i]));
  expect(Object.keys(byCode).sort()).toEqual(['MALFORMED_NAME', 'NOT_ENCRYPTED', 'WRONG_PROJECT']);
  expect(issues).toHaveLength(3);
  expect(byCode.MALFORMED_NAME.repoRel).toBe('README.md');
  expect(byCode.NOT_ENCRYPTED.repoRel).toBe(plainContent);
  expect(byCode.WRONG_PROJECT.repoRel).toBe(otherProject);
  for (const issue of issues) expect(issue.plainRel).toBeUndefined();
});

test('a file named like another name of .git syncs like any file, and an unencrypted one in the clone is reported', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  // On Windows `git~1` may be this clone's `.git` itself.
  const names = process.platform === 'win32' ? ['git~2', 'GIT~9'] : ['git~1', 'git~2', 'GIT~9'];
  await putCipher(pair.repo, keys, 'a/git~2', 'cipher\n');
  for (const name of names) await fsp.writeFile(join(pair.repo, name), 'plain\n');
  const { engine, issues } = startEngine(pair, keys);

  expect(await engine.initialLoad()).toEqual({ files: 1 });

  expect(await listTree(pair.ws)).toEqual(['a/git~2']);
  expect(issues.map((i) => [i.code, i.repoRel]).sort()).toEqual(names.map((name) => ['MALFORMED_NAME', name]).sort());
  for (const name of names) expect(await readText(join(pair.repo, name))).toBe('plain\n');
  // The other way: a workspace file of such a name goes to the clone under its encrypted name.
  await putPlain(pair.ws, 'git~3', 'mine\n');
  await engine.fullRescan();
  expect(await readText(join(pair.ws, 'git~3'))).toBe('mine\n');
  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'git~3')))).toBe(true);
});

test('saving over a repo file that is not ciphertext keeps the repo bytes and reports NOT_ENCRYPTED', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  const repoRel = encryptPath(keys.nameKey, 'notes.txt');
  const committed = Buffer.from('plaintext committed by mistake, long enough to fill a header\n');
  await fsp.writeFile(join(pair.repo, repoRel), committed);
  await putPlain(pair.ws, 'notes.txt', 'my edit\n');

  engine.enqueueWorkspace('notes.txt');
  await engine.idle();

  expect(await fsp.readFile(join(pair.repo, repoRel))).toEqual(committed);
  expect(issues).toEqual([{ code: 'NOT_ENCRYPTED', repoRel }]);
});

test('a format-2 repo file is never overwritten and is reported as UNSUPPORTED_VERSION', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'next.txt', 'written by a newer client\n');
  const bytes = await fsp.readFile(join(pair.repo, repoRel));
  bytes[4] = 2; // the format version byte, right after the magic
  await fsp.writeFile(join(pair.repo, repoRel), bytes);
  const { engine, issues } = startEngine(pair, keys);

  await engine.initialLoad();
  expect(existsSync(join(pair.ws, 'next.txt'))).toBe(false);
  engine.enqueueRepo(repoRel);
  await engine.idle();
  await putPlain(pair.ws, 'next.txt', 'my edit\n');
  engine.enqueueWorkspace('next.txt');
  await engine.idle();

  expect(issues).toEqual([
    { code: 'UNSUPPORTED_VERSION', repoRel },
    { code: 'UNSUPPORTED_VERSION', repoRel },
    { code: 'UNSUPPORTED_VERSION', repoRel },
  ]);
  expect(await fsp.readFile(join(pair.repo, repoRel))).toEqual(bytes);
});

test('a truncated repo file is not overwritten', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  const repoRel = await putCipher(pair.repo, keys, 'half.txt', 'git is still writing this file\n');
  // A reader can see the first bytes of a file git has not finished writing.
  const head = (await fsp.readFile(join(pair.repo, repoRel))).subarray(0, 20);
  await fsp.writeFile(join(pair.repo, repoRel), head);
  await putPlain(pair.ws, 'half.txt', 'my edit\n');

  engine.enqueueWorkspace('half.txt');
  await engine.idle();

  expect(await fsp.readFile(join(pair.repo, repoRel))).toEqual(head);
  expect(issues).toEqual([{ code: 'NOT_ENCRYPTED', repoRel }]);
});

test('a refused path syncs again once the bad repo file is gone', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  const repoRel = encryptPath(keys.nameKey, 'notes.txt');
  await fsp.writeFile(join(pair.repo, repoRel), 'plaintext committed by mistake, long enough to fill a header\n');
  await putPlain(pair.ws, 'notes.txt', 'my edit\n');
  engine.enqueueWorkspace('notes.txt');
  await engine.idle();
  expect(issues).toEqual([{ code: 'NOT_ENCRYPTED', repoRel }]);

  // The user removes the bad file (git rm) and saves again.
  await fsp.unlink(join(pair.repo, repoRel));
  engine.enqueueWorkspace('notes.txt');
  await engine.idle();

  expect(await decryptAt(pair.repo, keys, 'notes.txt')).toEqual({ text: 'my edit\n', version: 1 });
  expect(issues).toHaveLength(1);
});

test('initialLoad defers files whose key version is missing and addKey completes them', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const key2 = randomBytes(32);
  await putCipher(pair.repo, keys, 'v2.txt', 'two\n', { version: 2, key: key2 });
  await putCipher(pair.repo, keys, 'v1.txt', 'one\n');
  const { engine, issues } = startEngine(pair, keys);

  expect(await engine.initialLoad()).toEqual({ files: 1 });
  expect(engine.pendingVersions()).toEqual([2]);
  expect(await listTree(pair.ws)).toEqual(['v1.txt']);

  await engine.addKey(2, Buffer.from(key2));

  expect(await readText(join(pair.ws, 'v2.txt'))).toBe('two\n');
  expect(engine.pendingVersions()).toEqual([]);
  expect(issues).toEqual([]);
});

test('initialLoad removes stale .sbtmp- files on both sides', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const encDir = join(pair.repo, encryptPath(keys.nameKey, 'src'));
  await fsp.mkdir(encDir);
  await fsp.writeFile(join(pair.repo, '.sbtmp-0123456789abcdef'), 'partial');
  await fsp.writeFile(join(encDir, '.sbtmp-fedcba9876543210'), 'partial');
  await fsp.writeFile(join(pair.repo, '.git', '.sbtmp-keep'), 'not ours');
  await putPlain(pair.ws, '.sbtmp-00112233aabbccdd', 'partial');
  await putPlain(pair.ws, 'deep/.sbtmp-44556677eeff0011', 'partial');
  const { engine, issues } = startEngine(pair, keys);

  await engine.initialLoad();

  expect(await listTree(pair.repo)).toEqual([]);
  expect(await listTree(pair.ws)).toEqual([]);
  expect(existsSync(join(pair.repo, '.git', '.sbtmp-keep'))).toBe(true);
  expect(issues).toEqual([]);
});

test('a workspace save writes ciphertext with the active version and the plaintext path as AAD', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  const content = 'package main\n\nfunc main() { println("hello") }\n';
  await putPlain(pair.ws, 'src/main.go', content);

  engine.enqueueWorkspace('src/main.go');
  await engine.idle();

  const data = await fsp.readFile(join(pair.repo, encryptPath(keys.nameKey, 'src/main.go')));
  expect(data.includes(Buffer.from('func main'))).toBe(false);
  const getKey = (_: string, v: number) => keys.get(v);
  const { plaintext, header } = decryptFile({ data, relPath: 'src/main.go', getKey });
  expect(plaintext.toString()).toBe(content);
  expect(header.dekVersion).toBe(keys.active.version);
  expect(() => decryptFile({ data, relPath: 'main.go', getKey })).toThrow();
  const segments = (await listTree(pair.repo)).flatMap((p) => p.split('/'));
  expect(segments).not.toContain('src');
  expect(segments).not.toContain('main.go');
  expect(engine.stats().repoWrites).toBe(1);
  expect(issues).toEqual([]);
});

test('two engines with the same keys write the same repo path (two clones)', async () => {
  const keysA = makeKeys();
  const keysB = new KeyRing(Buffer.from(keysA.nameKey), {
    version: 1,
    key: Buffer.from(keysA.active.key),
  });
  const trees: string[][] = [];
  for (const keys of [keysA, keysB]) {
    const pair = await tmpPair();
    await putPlain(pair.ws, 'cmd/app/main.go', 'package main\n');
    await putPlain(pair.ws, 'README.md', '# app\n');
    const { engine } = startEngine(pair, keys);
    await engine.initialLoad();
    engine.enqueueWorkspace('');
    await engine.idle();
    trees.push(await listTree(pair.repo));
  }
  expect(trees[0]).toHaveLength(2);
  expect(trees[0]).toEqual(trees[1]);
});

test('unchanged content is not rewritten and its own writes do not bounce back', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'x.txt', 'hello\n');
  engine.enqueueWorkspace('x.txt');
  await engine.idle();
  const first = engine.stats();
  expect(first.repoWrites).toBe(1);

  engine.enqueueRepo(encryptPath(keys.nameKey, 'x.txt'));
  await engine.idle();
  engine.enqueueWorkspace('x.txt');
  await engine.idle();
  engine.enqueueRepo('');
  engine.enqueueWorkspace('');
  await engine.idle();

  expect(engine.stats()).toEqual(first);
  expect(first.workspaceWrites).toBe(0);
  expect(issues).toEqual([]);
});

test('renaming a folder moves every file to new encrypted paths and re-encrypts with the new path', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a/x.go', 'package a // x\n');
  await putPlain(pair.ws, 'a/y.go', 'package a // y\n');
  engine.enqueueWorkspace('a');
  await engine.idle();
  const oldDir = join(pair.repo, encryptPath(keys.nameKey, 'a'));
  expect(existsSync(oldDir)).toBe(true);

  await fsp.rename(join(pair.ws, 'a'), join(pair.ws, 'b'));
  engine.enqueueWorkspace('a');
  engine.enqueueWorkspace('b');
  await engine.idle();

  expect(existsSync(oldDir)).toBe(false);
  expect((await decryptAt(pair.repo, keys, 'b/x.go')).text).toBe('package a // x\n');
  expect((await decryptAt(pair.repo, keys, 'b/y.go')).text).toBe('package a // y\n');
  expect(await listTree(pair.repo)).toHaveLength(2);
  expect(issues).toEqual([]);
});

test('a workspace delete removes the repo file and empty encrypted folders but never .git', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'd/e/f.txt', 'f\n');
  engine.enqueueWorkspace('d');
  await engine.idle();
  expect(await listTree(pair.repo)).toHaveLength(1);

  await fsp.rm(join(pair.ws, 'd'), { recursive: true });
  engine.enqueueWorkspace('d');
  await engine.idle();

  expect(await listTree(pair.repo)).toEqual([]);
  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'd')))).toBe(false);
  expect(existsSync(join(pair.repo, '.git', 'HEAD'))).toBe(true);
  expect(existsSync(pair.repo)).toBe(true);
  expect(engine.stats().repoDeletes).toBe(1);
  expect(issues).toEqual([]);
});

/** Every folder under `dir`, relative, without `.git`. */
async function folders(dir: string): Promise<string[]> {
  const entries = await fsp.readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join('/'))
    .filter((rel) => !rel.startsWith('.git'))
    .sort();
}

test('a folder deleted in the workspace does not come back empty when a full rescan sees it before its event', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'foo/sub/a.txt', 'a\n');
  await putCipher(pair.repo, keys, 'foo/b.txt', 'b\n');
  await putCipher(pair.repo, keys, 'keep/c.txt', 'c\n');
  await fsp.mkdir(join(pair.repo, encryptPath(keys.nameKey, 'foo/empty/deep')), { recursive: true });
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  expect(await folders(pair.ws)).toEqual(['foo', 'foo/empty', 'foo/empty/deep', 'foo/sub', 'keep']);

  await fsp.rm(join(pair.ws, 'foo'), { recursive: true });
  await engine.fullRescan();

  expect(await folders(pair.ws)).toEqual(['keep']);
  expect(await folders(pair.repo)).toEqual([encryptPath(keys.nameKey, 'keep')]);

  // The late event and the next rescan change nothing.
  engine.enqueueWorkspace('foo');
  await engine.idle();
  await engine.fullRescan();
  expect(await folders(pair.ws)).toEqual(['keep']);
  expect(await folders(pair.repo)).toEqual([encryptPath(keys.nameKey, 'keep')]);
  expect(await readText(join(pair.ws, 'keep/c.txt'))).toBe('c\n');
  expect(issues).toEqual([]);
});

test('a folder with empty subfolders deleted in the workspace goes from the repo with its event', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'foo/b.txt', 'b\n');
  await fsp.mkdir(join(pair.ws, 'foo/empty/deep'), { recursive: true });
  await fsp.mkdir(join(pair.ws, 'bare/empty'), { recursive: true });
  await fsp.mkdir(join(pair.ws, 'mixed/empty'), { recursive: true });
  await engine.fullRescan();
  expect(await folders(pair.repo)).toHaveLength(7);
  // Not the engine's: such a name stays, and so does the folder it is in.
  const foreign = `${encryptPath(keys.nameKey, 'mixed')}/by hand`;
  await fsp.mkdir(join(pair.repo, foreign));

  await fsp.rm(join(pair.ws, 'foo'), { recursive: true });
  await fsp.rm(join(pair.ws, 'bare'), { recursive: true });
  await fsp.rm(join(pair.ws, 'mixed'), { recursive: true });
  // The watcher names the folder only.
  for (const name of ['foo', 'bare', 'mixed']) engine.enqueueWorkspace(name);
  await engine.idle();
  expect(await folders(pair.repo)).toEqual([encryptPath(keys.nameKey, 'mixed'), foreign]);
  await fsp.rm(join(pair.repo, encryptPath(keys.nameKey, 'mixed')), { recursive: true });
  await engine.fullRescan();
  expect(await folders(pair.ws)).toEqual([]);
});

/** A synced file `app` that both sides replaced with a folder: `app/a.js` in the repo, `app/empty` in the workspace. */
async function folderOnBothSides() {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'app', 'old file\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await fsp.rm(join(pair.repo, repoRel));
  await putCipher(pair.repo, keys, 'app/a.js', 'theirs\n');
  await fsp.rm(join(pair.ws, 'app'));
  await fsp.mkdir(join(pair.ws, 'app/empty'), { recursive: true });
  await engine.fullRescan();
  expect(await folders(pair.ws)).toEqual(['app', 'app/empty']);
  expect(await folders(pair.repo)).toHaveLength(2);
  return { pair, keys, engine, issues };
}

test('a folder that was a synced file before does not come back empty when it is deleted in the workspace', async () => {
  const { pair, engine, issues } = await folderOnBothSides();
  await fsp.rm(join(pair.ws, 'app'), { recursive: true });
  engine.enqueueWorkspace('app');
  await engine.idle();
  expect(await folders(pair.repo)).toEqual([]);
  await engine.fullRescan();
  expect(await folders(pair.ws)).toEqual([]);
  expect(issues).toEqual([]);
});

test('a file with the content it had before it became a folder on both sides is synced again', async () => {
  const { pair, keys, engine, issues } = await folderOnBothSides();
  await fsp.rm(join(pair.ws, 'app'), { recursive: true });
  await fsp.writeFile(join(pair.ws, 'app'), 'old file\n');
  engine.enqueueWorkspace('app');
  await engine.idle();
  await engine.fullRescan();
  // Not taken for the file synced before the folders: it replaces the repo folder, which is as synced.
  expect(issues).toEqual([]);
  expect((await decryptAt(pair.repo, keys, 'app')).text).toBe('old file\n');
  expect(await listTree(pair.ws)).toEqual(['app']);
});

test('a folder made where the repo deleted the synced file does not keep the record of the file', async () => {
  // The workspace's event comes first: the engine makes the folder in the repo, where nothing is left at the path.
  const folderOverDeleted = async () => {
    const pair = await tmpPair();
    const keys = makeKeys();
    const repoRel = await putCipher(pair.repo, keys, 'app', 'old file\n');
    const { engine, issues } = startEngine(pair, keys);
    await engine.initialLoad();
    await fsp.rm(join(pair.repo, repoRel));
    await fsp.rm(join(pair.ws, 'app'));
    await fsp.mkdir(join(pair.ws, 'app/empty'), { recursive: true });
    engine.enqueueWorkspace('app');
    await engine.idle();
    expect(await folders(pair.repo)).toHaveLength(2);
    await fsp.rm(join(pair.ws, 'app'), { recursive: true });
    return { pair, keys, engine, issues };
  };

  const deleted = await folderOverDeleted();
  deleted.engine.enqueueWorkspace('app');
  await deleted.engine.idle();
  await deleted.engine.fullRescan();
  expect(await folders(deleted.pair.repo)).toEqual([]);
  expect(await folders(deleted.pair.ws)).toEqual([]);
  expect(deleted.issues).toEqual([]);

  // The old content again: a new file, not the one that was synced before.
  const again = await folderOverDeleted();
  await fsp.writeFile(join(again.pair.ws, 'app'), 'old file\n');
  again.engine.enqueueWorkspace('app');
  await again.engine.idle();
  await again.engine.fullRescan();
  expect(again.issues).toEqual([]);
  expect((await decryptAt(again.pair.repo, again.keys, 'app')).text).toBe('old file\n');
  expect(await listTree(again.pair.ws)).toEqual(['app']);
});

test('a new repo file below a folder deleted in the workspace still arrives', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'foo/sub/a.txt', 'a\n');
  await putCipher(pair.repo, keys, 'foo/b.txt', 'b\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();

  await fsp.rm(join(pair.ws, 'foo'), { recursive: true });
  await putCipher(pair.repo, keys, 'foo/new.txt', 'new\n');
  await putCipher(pair.repo, keys, 'foo/more/deep/new.txt', 'deep\n');
  await engine.fullRescan();
  await engine.fullRescan();

  expect(await listTree(pair.ws)).toEqual(['foo/more/deep/new.txt', 'foo/new.txt']);
  expect(await folders(pair.ws)).toEqual(['foo', 'foo/more', 'foo/more/deep']);
  expect((await listTree(pair.repo)).map((rel) => decryptPath(keys.nameKey, rel)).sort()).toEqual(['foo/more/deep/new.txt', 'foo/new.txt']);
  expect(await folders(pair.repo)).toHaveLength(3);
  expect(issues).toEqual([]);
});

test('a workspace delete keeps a repo file that changed since the last sync and restores it', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'x.txt', 'mine\n');
  engine.enqueueWorkspace('x.txt');
  await engine.idle();
  const repoRel = await putCipher(pair.repo, keys, 'x.txt', 'pulled\n');

  await fsp.rm(join(pair.ws, 'x.txt'));
  engine.enqueueWorkspace('x.txt');
  await engine.idle();

  expect(existsSync(join(pair.repo, repoRel))).toBe(true);
  expect((await decryptAt(pair.repo, keys, 'x.txt')).text).toBe('pulled\n');
  expect(await readText(join(pair.ws, 'x.txt'))).toBe('pulled\n');
  expect(engine.stats().repoDeletes).toBe(0);
  expect(issues).toEqual([]);
});

test('a repo change updates the workspace and a repo delete removes an unmodified workspace file', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'src/x.txt', 'v1\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  expect(await readText(join(pair.ws, 'src/x.txt'))).toBe('v1\n');

  await putCipher(pair.repo, keys, 'src/x.txt', 'v2\n');
  engine.enqueueRepo(repoRel);
  await engine.idle();
  expect(await readText(join(pair.ws, 'src/x.txt'))).toBe('v2\n');

  await fsp.rm(join(pair.repo, repoRel));
  engine.enqueueRepo(repoRel);
  await engine.idle();
  expect(existsSync(join(pair.ws, 'src/x.txt'))).toBe(false);
  expect(existsSync(join(pair.ws, 'src'))).toBe(false);
  expect(engine.stats().workspaceDeletes).toBe(1);
  expect(issues).toEqual([]);
});

test('a repo delete keeps a workspace file edited after the last sync and writes it back', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'x.txt', 'v1\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();

  await fsp.writeFile(join(pair.ws, 'x.txt'), 'edited\n');
  await fsp.rm(join(pair.repo, repoRel));
  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(await readText(join(pair.ws, 'x.txt'))).toBe('edited\n');
  expect((await decryptAt(pair.repo, keys, 'x.txt')).text).toBe('edited\n');
  expect(engine.stats().workspaceDeletes).toBe(0);
  expect(issues).toEqual([]);
});

test('ignored files and any .git in the workspace never reach the repo', async () => {
  fakeTimers();
  const pair = await tmpPair();
  const keys = makeKeys();
  await putPlain(pair.ws, '.gitignore', 'build/\n*.log\n');
  await putPlain(pair.ws, 'sub/.gitignore', 'local.txt\n');
  await putPlain(pair.ws, 'build/out.bin', 'binary');
  await putPlain(pair.ws, 'x.log', 'log line\n');
  await putPlain(pair.ws, 'sub/local.txt', 'local\n');
  await putPlain(pair.ws, '.git/config', '[core]\n');
  await putPlain(pair.ws, 'sub/.git/HEAD', 'ref: refs/heads/main\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();

  engine.enqueueWorkspace('');
  await engine.idle();

  const gitignores = [
    encryptPath(keys.nameKey, '.gitignore'),
    encryptPath(keys.nameKey, 'sub/.gitignore'),
  ].sort();
  expect(await listTree(pair.repo)).toEqual(gitignores);
  expect(await fsp.readdir(join(pair.repo, '.git'))).toEqual(['HEAD']);

  await fsp.writeFile(join(pair.ws, '.gitignore'), 'build/\n');
  engine.enqueueWorkspace('.gitignore');
  await engine.idle();
  await vi.advanceTimersByTimeAsync(2000);
  await engine.idle();

  expect(await listTree(pair.repo)).toEqual(
    [...gitignores, encryptPath(keys.nameKey, 'x.log')].sort(),
  );
  expect(issues).toEqual([]);
});

test('a tracked file that matches .gitignore keeps syncing; a new matching file does not', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, '.gitignore', '*.local\n');
  await putCipher(pair.repo, keys, 'config.local', 'v1\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  expect(await readText(join(pair.ws, 'config.local'))).toBe('v1\n');

  await fsp.writeFile(join(pair.ws, 'config.local'), 'v2\n');
  await fsp.writeFile(join(pair.ws, 'other.local'), 'new\n');
  engine.enqueueWorkspace('config.local');
  engine.enqueueWorkspace('other.local');
  await engine.idle();

  expect((await decryptAt(pair.repo, keys, 'config.local')).text).toBe('v2\n');
  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'other.local')))).toBe(false);
  expect(issues).toEqual([]);
});

test('.gitignore changes within 2 s trigger one full forward pass', async () => {
  fakeTimers();
  const pair = await tmpPair();
  const keys = makeKeys();
  await putPlain(pair.ws, '.gitignore', '*.log\n');
  await putPlain(pair.ws, 'main.go', 'package main\n');
  const ffs = faultyFs();
  const { engine, issues } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  engine.enqueueWorkspace('');
  await engine.idle();
  await vi.advanceTimersByTimeAsync(2000);
  await engine.idle();
  ffs.calls.length = 0;

  for (let i = 0; i < 5; i++) {
    await fsp.writeFile(join(pair.ws, '.gitignore'), `*.log\n# edit ${i}\n`);
    engine.enqueueWorkspace('.gitignore');
    await engine.idle();
    await vi.advanceTimersByTimeAsync(1000);
  }
  await vi.advanceTimersByTimeAsync(2000);
  await engine.idle();

  const fullPasses = ffs.calls.filter((c) => c.method === 'readdir' && c.paths[0] === pair.ws);
  expect(fullPasses).toHaveLength(1);
  expect((await decryptAt(pair.repo, keys, '.gitignore')).text).toBe('*.log\n# edit 4\n');
  expect(issues).toEqual([]);
});

test('a file created right after a .gitignore change is judged by the new rules', async () => {
  fakeTimers();
  const pair = await tmpPair();
  const keys = makeKeys();
  await putPlain(pair.ws, 'main.go', 'package main\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  engine.enqueueWorkspace('');
  await engine.idle();

  // Both land before the debounced reload of the rules.
  await putPlain(pair.ws, '.gitignore', '.env\n');
  engine.enqueueWorkspace('.gitignore');
  await putPlain(pair.ws, '.env', 'SECRET=1\n');
  engine.enqueueWorkspace('.env');
  await engine.idle();

  const envInRepo = join(pair.repo, encryptPath(keys.nameKey, '.env'));
  expect(existsSync(envInRepo)).toBe(false);
  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, '.gitignore')))).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  await engine.idle();
  expect(existsSync(envInRepo)).toBe(false);
  expect(issues).toEqual([]);
});

test('a file event queued before .gitignore still uses the rules already on disk', async () => {
  fakeTimers();
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  engine.enqueueWorkspace('');
  await engine.idle();

  // The workspace watcher reports each path on its own. Creation order is not
  // gitignore-then-file, and it does not enqueue the parent folder.
  await putPlain(pair.ws, '.gitignore', '.env\n');
  await putPlain(pair.ws, '.env', 'SECRET=1\n');
  await putPlain(pair.ws, 'proj/.gitignore', '*.log\n');
  await putPlain(pair.ws, 'proj/sub/a.log', 'log\n');
  await putPlain(pair.ws, 'proj/main.go', 'package main\n');
  engine.enqueueWorkspace('.env');
  engine.enqueueWorkspace('proj/sub/a.log');
  engine.enqueueWorkspace('.gitignore');
  engine.enqueueWorkspace('proj/.gitignore');
  engine.enqueueWorkspace('proj/main.go');
  await engine.idle();

  const envInRepo = join(pair.repo, encryptPath(keys.nameKey, '.env'));
  const logInRepo = join(pair.repo, encryptPath(keys.nameKey, 'proj/sub/a.log'));
  expect(existsSync(envInRepo)).toBe(false);
  expect(existsSync(logInRepo)).toBe(false);
  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'proj/main.go')))).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  await engine.idle();
  expect(existsSync(envInRepo)).toBe(false);
  expect(existsSync(logInRepo)).toBe(false);
  expect(issues).toEqual([]);
});

test('the .gitignore reads of a full rescan do not grow with the number of files', async () => {
  async function gitignoreReads(files: number): Promise<number> {
    const pair = await tmpPair();
    const keys = makeKeys();
    await putPlain(pair.ws, '.gitignore', '*.log\n');
    await putPlain(pair.ws, 'src/.gitignore', '*.tmp\n');
    for (let i = 0; i < files; i++) await putPlain(pair.ws, `src/f${i}.go`, `package f${i}\n`);
    const ffs = faultyFs();
    const { engine } = startEngine(pair, keys, { fs: ffs.fs });
    await engine.initialLoad();
    await engine.fullRescan();
    ffs.calls.length = 0;
    await engine.fullRescan();
    return ffs.calls.filter((c) => c.method === 'readFile' && c.paths.some((p) => p.endsWith('.gitignore'))).length;
  }

  expect(await gitignoreReads(40)).toBe(await gitignoreReads(10));
});

/** Holds the walk's first call into `dir` (its second lstat: the reverse pass stats it first). */
function holdWalkInto(dirAbs: string) {
  let armed = false;
  let seen = 0;
  const ffs = faultyFs([{ method: 'lstat', match: (p) => armed && p === dirAbs && ++seen === 2, times: 1, hold: true }]);
  return { ...ffs, arm: () => (armed = true) };
}

test("a .gitignore created in a folder during a full rescan applies to that folder's files", async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putPlain(pair.ws, 'proj/main.go', 'package main\n');
  const ffs = holdWalkInto(join(pair.ws, 'proj'));
  const { engine, issues } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  await engine.fullRescan();

  ffs.arm();
  const rescan = engine.fullRescan();
  await ffs.held;
  await putPlain(pair.ws, 'proj/.gitignore', '*.log\n');
  await putPlain(pair.ws, 'proj/a.log', 'log\n');
  ffs.release();
  await rescan;

  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'proj/a.log')))).toBe(false);
  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'proj/.gitignore')))).toBe(true);
  expect(issues).toEqual([]);
});

test('a parent .gitignore saved during a walk applies to the rest of the walk', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putPlain(pair.ws, '.gitignore', '');
  await putPlain(pair.ws, 'a/one.go', 'package a\n');
  await fsp.mkdir(join(pair.ws, 'b'));
  const ffs = holdWalkInto(join(pair.ws, 'b'));
  const { engine, issues } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  await engine.fullRescan();

  ffs.arm();
  const rescan = engine.fullRescan();
  await ffs.held;
  await putPlain(pair.ws, '.gitignore', '*.log\n');
  await putPlain(pair.ws, 'b/new.log', 'log\n');
  engine.enqueueWorkspace('.gitignore');
  ffs.release();
  await rescan;

  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'b/new.log')))).toBe(false);
  expect(issues).toEqual([]);
});

test('a .gitignore saved with no watcher event during a walk still keeps a new file out of the repo', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putPlain(pair.ws, 'proj/main.go', 'package main\n');
  let armed = false;
  const envAbs = join(pair.ws, 'proj', '.env');
  const ffs = faultyFs([{ method: 'lstat', match: (p) => armed && p === envAbs, times: 1, hold: true }]);
  const { engine, issues } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  await engine.fullRescan();
  // Created just before the rescan; its own event has not run, so the walk meets it untracked.
  await putPlain(pair.ws, 'proj/.env', 'SECRET=1\n');

  armed = true;
  const rescan = engine.fullRescan();
  // The walk has compared proj's rules on the way in and is about to judge proj/.env.
  await ffs.held;
  await putPlain(pair.ws, 'proj/.gitignore', '.env\n');
  ffs.release();
  await rescan;

  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'proj/.env')))).toBe(false);
  expect(issues).toEqual([]);
});

test('a tracked folder that is also ignored does not reload the rules on every walk', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putPlain(pair.ws, 'build/out.txt', 'v1\n');
  await putPlain(pair.ws, 'build/.gitignore', '*.tmp\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await engine.fullRescan();
  // The rule comes after build/ was synced: the folder is ignored and still tracked.
  await putPlain(pair.ws, '.gitignore', 'build/\n');
  await engine.fullRescan();
  const reload = vi.spyOn(IgnoreRules.prototype, 'reload');

  await engine.fullRescan();

  expect(reload).toHaveBeenCalledTimes(1);
  reload.mockRestore();
  await putPlain(pair.ws, 'build/out.txt', 'v2\n');
  engine.enqueueWorkspace('build/out.txt');
  await engine.idle();
  expect(await decryptAt(pair.repo, keys, 'build/out.txt')).toEqual({ text: 'v2\n', version: 1 });
  expect(issues).toEqual([]);
});

test('a folder un-ignored by its parent gets its own .gitignore applied', async () => {
  fakeTimers();
  const pair = await tmpPair();
  const keys = makeKeys();
  await putPlain(pair.ws, '.gitignore', 'build/\n');
  await putPlain(pair.ws, 'build/.gitignore', '*.tmp\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  engine.enqueueWorkspace('');
  await engine.idle();
  await vi.advanceTimersByTimeAsync(2000);
  await engine.idle();

  await putPlain(pair.ws, '.gitignore', '');
  await putPlain(pair.ws, 'build/x.tmp', 'tmp\n');
  await putPlain(pair.ws, 'build/y.txt', 'y\n');
  engine.enqueueWorkspace('.gitignore');
  await engine.idle();
  // idle() does not wait for the .gitignore debounce (GITIGNORE_DEBOUNCE_MS) and its full pass.
  await vi.advanceTimersByTimeAsync(2000);
  await engine.idle();

  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'build/x.tmp')))).toBe(false);
  expect(await decryptAt(pair.repo, keys, 'build/y.txt')).toEqual({ text: 'y\n', version: 1 });
  expect(issues).toEqual([]);
});

test('a .gitignore created in a folder during a rescan keeps its newly ignored subfolder out of the repo', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putPlain(pair.ws, 'proj/main.go', 'package main\n');
  const ffs = holdWalkInto(join(pair.ws, 'proj'));
  const { engine, issues } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  await engine.fullRescan();

  ffs.arm();
  const rescan = engine.fullRescan();
  await ffs.held;
  await putPlain(pair.ws, 'proj/.gitignore', 'sub/\n');
  await putPlain(pair.ws, 'proj/sub/x.txt', 'x\n');
  ffs.release();
  await rescan;

  // Without the folder's own check on the way in, the walk would create an empty encrypted folder.
  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'proj/sub')))).toBe(false);
  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'proj/sub/x.txt')))).toBe(false);
  expect(issues).toEqual([]);
});

test('a new folder that brings its own .gitignore keeps the files it ignores out of the repo', async () => {
  fakeTimers();
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  engine.enqueueWorkspace('');
  await engine.idle();

  // Sorted by name, .env would be walked before .gitignore.
  await putPlain(pair.ws, 'proj/.env', 'SECRET=1\n');
  await putPlain(pair.ws, 'proj/.gitignore', '.env\n');
  await putPlain(pair.ws, 'proj/main.go', 'package main\n');
  engine.enqueueWorkspace('proj');
  await engine.idle();

  const envInRepo = join(pair.repo, encryptPath(keys.nameKey, 'proj/.env'));
  expect(existsSync(envInRepo)).toBe(false);
  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'proj/main.go')))).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  await engine.idle();
  expect(existsSync(envInRepo)).toBe(false);
  expect(issues).toEqual([]);
});

test.skipIf(process.platform === 'win32')('symlinks are skipped with UNSUPPORTED_ENTRY', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'target.txt', 'target\n');
  await fsp.symlink(join(pair.ws, 'target.txt'), join(pair.ws, 'link'));

  engine.enqueueWorkspace('link');
  await engine.idle();

  expect(issues).toEqual([{ code: 'UNSUPPORTED_ENTRY', plainRel: 'link' }]);
  expect(await listTree(pair.repo)).toEqual([]);
});

test('too long or invalid workspace names are reported with plainRel and nothing is written', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  const tooLong = `${'a'.repeat(140)}.txt`;
  const nfd = 'e\u0301.txt';
  const expected = [
    { code: 'NAME_TOO_LONG', plainRel: tooLong },
    { code: 'INVALID_NAME', plainRel: nfd },
  ];
  await putPlain(pair.ws, tooLong, 'long\n');
  await putPlain(pair.ws, nfd, 'nfd\n');
  engine.enqueueWorkspace(tooLong);
  engine.enqueueWorkspace(nfd);
  // A backslash is an ordinary name character only on Linux.
  if (process.platform !== 'win32') {
    await putPlain(pair.ws, 'a\\b.txt', 'backslash\n');
    engine.enqueueWorkspace('a\\b.txt');
    expected.push({ code: 'INVALID_NAME', plainRel: 'a\\b.txt' });
  }
  await engine.idle();

  expect(issues).toEqual(expected);
  expect(await listTree(pair.repo)).toEqual([]);
});

test('atomic writes leave no temp files and .sbtmp- names are ignored', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  engine.enqueueWorkspace('a.txt');
  await engine.idle();
  const repoFiles = await listTree(pair.repo);
  expect(repoFiles).toHaveLength(1);
  expect(repoFiles.some((p) => basename(p).startsWith('.sbtmp-'))).toBe(false);

  await fsp.writeFile(join(pair.repo, '.sbtmp-abc'), 'partial');
  engine.enqueueRepo('.sbtmp-abc');
  engine.enqueueRepo('');
  await engine.idle();

  expect(issues).toEqual([]);
  expect(await listTree(pair.ws)).toEqual(['a.txt']);
});

test('after setActive the next save uses the new version and old files still decrypt', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'old\n');
  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  await engine.addKey(2, randomBytes(32));
  engine.setActive(2);
  await putPlain(pair.ws, 'b.txt', 'new\n');
  engine.enqueueWorkspace('b.txt');
  await engine.idle();

  expect(await decryptAt(pair.repo, keys, 'a.txt')).toEqual({ text: 'old\n', version: 1 });
  expect(await decryptAt(pair.repo, keys, 'b.txt')).toEqual({ text: 'new\n', version: 2 });

  const fresh = await tmpPair();
  await fsp.cp(pair.repo, fresh.repo, { recursive: true });
  const { engine: second } = startEngine(fresh, keys);
  expect(await second.initialLoad()).toEqual({ files: 2 });
  expect(await readText(join(fresh.ws, 'a.txt'))).toBe('old\n');
  expect(issues).toEqual([]);
});

test('enqueueing the same path many times writes once', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'x.txt', 'x\n');

  for (let i = 0; i < 50; i++) engine.enqueueWorkspace('x.txt');
  await engine.idle();

  expect(engine.stats().repoWrites).toBe(1);
});

test('a failing path is retried three times, reported as IO_ERROR and the queue continues', async () => {
  fakeTimers();
  for (const failures of [4, 2]) {
    const pair = await tmpPair();
    const keys = makeKeys();
    const target = join(pair.repo, encryptPath(keys.nameKey, 'a.txt'));
    const ffs = faultyFs([{ method: 'rename', match: (p) => p === target, times: failures }]);
    const { engine, issues } = startEngine(pair, keys, { fs: ffs.fs });
    await engine.initialLoad();
    await putPlain(pair.ws, 'a.txt', 'a\n');
    await putPlain(pair.ws, 'b.txt', 'b\n');

    engine.enqueueWorkspace('a.txt');
    engine.enqueueWorkspace('b.txt');
    await settle(engine, (ms) => vi.advanceTimersByTimeAsync(ms));

    expect((await decryptAt(pair.repo, keys, 'b.txt')).text).toBe('b\n');
    const renames = ffs.calls.filter((c) => c.method === 'rename' && c.paths.includes(target));
    if (failures === 4) {
      expect(issues).toEqual([{ code: 'IO_ERROR', plainRel: 'a.txt' }]);
      expect(renames).toHaveLength(4);
      expect(existsSync(target)).toBe(false);
      expect((await listTree(pair.repo)).some((p) => basename(p).startsWith('.sbtmp-'))).toBe(false);
    } else {
      expect(issues).toEqual([]);
      expect(renames).toHaveLength(3);
      expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a\n');
    }
  }
});

test('dispose waits for the in-flight write and nothing is written after it resolves', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const ffs = faultyFs([
    {
      method: 'writeFile',
      match: (p) => dirname(p) === pair.repo && basename(p).startsWith('.sbtmp-'),
      times: 1,
      hold: true,
    },
  ]);
  const { engine } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  engine.enqueueWorkspace('a.txt');
  await ffs.held;

  let resolved = false;
  const disposed = engine.dispose().then(() => {
    resolved = true;
  });
  await new Promise((r) => setTimeout(r, 50));
  expect(resolved).toBe(false);
  ffs.release();
  await disposed;

  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'a.txt')))).toBe(false);
  expect(await listTree(pair.repo)).toEqual([]);
  expect(engine.stopped()).toBe(true);
  await putPlain(pair.ws, 'b.txt', 'b\n');
  engine.enqueueWorkspace('b.txt');
  await engine.idle();
  expect(await listTree(pair.repo)).toEqual([]);
});

test('a zeroed key is never used to encrypt', async () => {
  for (const which of ['dek', 'name'] as const) {
    const pair = await tmpPair();
    const keys = makeKeys();
    const { engine, issues } = startEngine(pair, keys);
    await engine.initialLoad();
    await putPlain(pair.ws, 'a.txt', 'a\n');
    if (which === 'dek') keys.active.key.fill(0);
    else keys.nameKey.fill(0);

    engine.enqueueWorkspace('a.txt');
    await engine.idle();

    expect(await listTree(pair.repo)).toEqual([]);
    expect(engine.stats().repoWrites).toBe(0);
    expect(issues).toEqual([{ code: 'KEYS_DISPOSED' }]);
    expect(engine.stopped()).toBe(true);
  }
});

test('a large untracked ignored folder is skipped without per-file checks', { timeout: 60_000 }, async () => {
  async function lstatCalls(count: number): Promise<number> {
    const pair = await tmpPair();
    const keys = makeKeys();
    await putPlain(pair.ws, '.gitignore', 'node_modules/\n');
    await putCipher(pair.repo, keys, '.gitignore', 'node_modules/\n');
    const ffs = faultyFs();
    const { engine, issues } = startEngine(pair, keys, { fs: ffs.fs });
    await engine.initialLoad();
    await fsp.mkdir(join(pair.ws, 'node_modules', 'pkg'), { recursive: true });
    for (let i = 0; i < count; i++) {
      await fsp.writeFile(join(pair.ws, 'node_modules', 'pkg', `f${i}.js`), 'module.exports = 1;\n');
    }
    ffs.calls.length = 0;

    for (let i = 0; i < count; i++) engine.enqueueWorkspace(`node_modules/pkg/f${i}.js`);
    await engine.idle();

    expect(await listTree(pair.repo)).toHaveLength(1);
    expect(issues).toEqual([]);
    return ffs.calls.filter((c) => c.method === 'lstat').length;
  }
  expect(await lstatCalls(10)).toBe(await lstatCalls(1000));
});

test('repo names that decrypt to .git or .sbtmp- paths never reach the workspace', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const gitConfig = await putCipher(pair.repo, keys, '.git/config', '[core]\n');
  const subHead = await putCipher(pair.repo, keys, 'sub/.git/HEAD', 'ref: refs/heads/main\n');
  const temp = await putCipher(pair.repo, keys, '.sbtmp-0011223344556677', 'partial\n');
  await putCipher(pair.repo, keys, 'sub/ok.txt', 'ok\n');
  const { engine, issues } = startEngine(pair, keys);

  await engine.initialLoad();
  for (const repoRel of [
    gitConfig,
    subHead,
    temp,
    encryptPath(keys.nameKey, '.git'),
    encryptPath(keys.nameKey, 'sub'),
    encryptPath(keys.nameKey, 'sub/.git'),
  ]) {
    engine.enqueueRepo(repoRel);
  }
  await engine.idle();
  await engine.fullRescan();

  expect(existsSync(join(pair.ws, '.git'))).toBe(false);
  expect(existsSync(join(pair.ws, 'sub', '.git'))).toBe(false);
  expect(existsSync(join(pair.ws, '.sbtmp-0011223344556677'))).toBe(false);
  expect(await listTree(pair.ws)).toEqual(['sub/ok.txt']);
  expect(engine.stats().workspaceWrites).toBe(1);
  expect(issues).toEqual([]);
});

test('a walk of the repo looks once at each file and not at the folders above it again', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (let i = 0; i < 20; i++) await putCipher(pair.repo, keys, `a/b/c/f${i}.txt`, `${i}\n`);
  const ffs = faultyFs();
  const { engine } = startEngine(pair, keys, { fs: ffs.fs });
  const looks = async (walk: () => Promise<unknown>) => {
    ffs.calls.length = 0;
    await walk();
    return ffs.calls.filter((c) => c.method === 'lstat' && c.paths[0].startsWith(pair.repo)).length;
  };
  // Three folders, each with those above it, and the files; the workspace walk looks at the folders too.
  expect(await looks(() => engine.initialLoad())).toBeLessThan(20 + 15);
  expect(await looks(() => engine.fullRescan())).toBeLessThan(20 + 30);
});

test('a walk does not look for what is gone from both sides', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'd/gone.txt', 'g\n');
  await putCipher(pair.repo, keys, 'd/stays.txt', 's\n');
  const ffs = faultyFs();
  const { engine, issues } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  await putPlain(pair.ws, 'd/gone.txt', 'saved again\n');
  await engine.fullRescan();
  await fsp.rm(join(pair.ws, 'd/gone.txt'));
  await engine.fullRescan();
  expect(await listTree(pair.repo)).toHaveLength(1);
  ffs.calls.length = 0;

  await engine.fullRescan();

  const gone = [join(pair.repo, repoRel), join(pair.ws, 'd/gone.txt')];
  expect(ffs.calls.filter((c) => gone.includes(c.paths[0]))).toEqual([]);
  expect(issues).toEqual([]);
});

test('a folder the host brings back is made again once the deletes of its files are through', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'd/a.txt', 'a\n');
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'd/a.txt', 'saved again\n');
  await engine.fullRescan();
  await fsp.rm(join(pair.ws, 'd'), { recursive: true });
  await engine.fullRescan();
  await fsp.mkdir(join(pair.repo, encryptPath(keys.nameKey, 'd')), { recursive: true });

  await engine.fullRescan();

  expect(await fsp.readdir(join(pair.ws, 'd'))).toEqual([]);
});

test('a repo folder that a link replaces during the walk takes no file from the workspace', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (let i = 0; i < 5; i++) await putCipher(pair.repo, keys, `lib/f${i}.txt`, `${i}\n`);
  const empty = await tmpDir();
  const folder = join(pair.repo, encryptPath(keys.nameKey, 'lib'));
  let armed = false;
  // As the walk comes to the first file: the folder has been looked at and its names are read.
  const lstat = (async (path: string) => {
    if (armed && dirname(path) === folder) {
      armed = false;
      await fsp.rename(folder, join(empty, 'old'));
      await fsp.symlink(empty, folder, 'junction');
    }
    return nodeFs.lstat(path);
  }) as SyncFs['lstat'];
  const { engine, issues } = startEngine(pair, keys, { fs: { ...nodeFs, lstat } });
  await engine.initialLoad();
  armed = true;

  await engine.fullRescan();

  expect(armed).toBe(false);
  expect(await listTree(pair.ws)).toEqual(['lib/f0.txt', 'lib/f1.txt', 'lib/f2.txt', 'lib/f3.txt', 'lib/f4.txt']);
  expect(new Set(issues.map((issue) => issue.code))).toEqual(new Set(['UNSUPPORTED_ENTRY']));
});

test.skipIf(process.platform === 'win32')('reverse never writes through a symlinked workspace folder', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const outside = await tmpDir();
  const synced = await putCipher(pair.repo, keys, 'lib/a.md', 'a\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await fsp.rm(join(pair.ws, 'lib'), { recursive: true });
  await fsp.writeFile(join(outside, 'a.md'), 'a\n');
  await fsp.symlink(outside, join(pair.ws, 'lib'));
  await fsp.symlink(outside, join(pair.ws, 'docs'));

  const docsFile = await putCipher(pair.repo, keys, 'docs/readme.md', 'plan\n');
  engine.enqueueRepo(docsFile);
  await engine.idle();
  engine.enqueueRepo(encryptPath(keys.nameKey, 'docs'));
  await engine.idle();
  await putCipher(pair.repo, keys, 'lib/a.md', 'changed\n');
  engine.enqueueRepo(synced);
  await engine.idle();
  await fsp.rm(join(pair.repo, synced));
  engine.enqueueRepo(synced);
  await engine.idle();

  expect(await fsp.readdir(outside)).toEqual(['a.md']);
  expect(await readText(join(outside, 'a.md'))).toBe('a\n');
  expect(issues).toEqual([
    { code: 'UNSUPPORTED_ENTRY', plainRel: 'docs/readme.md' },
    { code: 'UNSUPPORTED_ENTRY', plainRel: 'docs' },
    { code: 'UNSUPPORTED_ENTRY', plainRel: 'lib/a.md' },
    { code: 'UNSUPPORTED_ENTRY', plainRel: 'lib/a.md' },
  ]);
  expect(engine.stats().workspaceWrites).toBe(1);
  expect(engine.stats().workspaceDeletes).toBe(0);
});

test.skipIf(process.platform === 'win32')(
  'a symlinked repo folder cannot take a save, a delete, or a reverse read',
  async () => {
    const pair = await tmpPair();
    const keys = makeKeys();
    const repoRel = await putCipher(pair.repo, keys, 'lib/a.md', 'a\n');
    const parent = encryptPath(keys.nameKey, 'lib');
    const leaf = repoRel.slice(parent.length + 1);
    const { engine, issues } = startEngine(pair, keys);
    await engine.initialLoad();

    const outside = await tmpDir();
    const planted = encryptFile({
      key: keys.active.key,
      projectId: PROJECT_ID,
      dekVersion: keys.active.version,
      relPath: 'lib/a.md',
      plaintext: Buffer.from('pwned\n'),
    });
    await fsp.rm(join(pair.repo, parent), { recursive: true });
    await fsp.symlink(outside, join(pair.repo, parent));
    await fsp.writeFile(join(outside, 'keep-me'), 'safe\n');
    await fsp.writeFile(join(outside, leaf), planted);

    await fsp.writeFile(join(pair.ws, 'lib/a.md'), 'changed\n');
    engine.enqueueWorkspace('lib/a.md');
    await engine.idle();
    await fsp.writeFile(join(pair.ws, 'lib/b.md'), 'new\n');
    engine.enqueueWorkspace('lib/b.md');
    await engine.idle();
    await fsp.rm(join(pair.ws, 'lib/a.md'));
    engine.enqueueWorkspace('lib/a.md');
    await engine.idle();
    engine.enqueueRepo(repoRel);
    await engine.idle();

    expect((await fsp.readdir(outside)).sort()).toEqual(['keep-me', leaf].sort());
    expect(await fsp.readFile(join(outside, leaf))).toEqual(planted);
    expect(await readText(join(outside, 'keep-me'))).toBe('safe\n');
    expect(existsSync(join(pair.ws, 'lib/a.md'))).toBe(false);
    expect(await readText(join(pair.ws, 'lib/b.md'))).toBe('new\n');
    expect(engine.stats()).toMatchObject({ repoWrites: 0, repoDeletes: 0, workspaceWrites: 1, workspaceDeletes: 0 });
    const bRel = encryptPath(keys.nameKey, 'lib/b.md');
    expect(issues).toEqual([
      { code: 'UNSUPPORTED_ENTRY', repoRel },
      { code: 'UNSUPPORTED_ENTRY', repoRel: bRel },
      { code: 'UNSUPPORTED_ENTRY', repoRel },
      { code: 'UNSUPPORTED_ENTRY', repoRel },
    ]);
  },
);

test('a pending repo file replaced with an available version is no longer pending', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'y.txt', 'two\n', { version: 2, key: randomBytes(32) });
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  expect(engine.pendingVersions()).toEqual([2]);

  await putCipher(pair.repo, keys, 'y.txt', 'one\n');
  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(await readText(join(pair.ws, 'y.txt'))).toBe('one\n');
  expect(engine.pendingVersions()).toEqual([]);
  expect(issues).toEqual([]);
});

test('a workspace delete drops the deferred workspace path from the pending list', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'x.txt', 'base\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n', { version: 2, key: randomBytes(32) });
  engine.enqueueWorkspace('x.txt');
  await engine.idle();
  expect(engine.pendingVersions()).toEqual([2]);

  await fsp.rm(join(pair.ws, 'x.txt'));
  await fsp.rm(join(pair.repo, repoRel));
  engine.enqueueWorkspace('x.txt');
  await engine.idle();

  expect(engine.pendingVersions()).toEqual([]);
  expect(await listTree(pair.repo)).toEqual([]);
  expect(issues).toEqual([]);
});

test('a non-filesystem error such as DecryptionError is reported without retries', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const target = join(pair.ws, 'a.txt');
  const ffs = faultyFs([
    { method: 'readFile', match: (p) => p === target, times: 1, error: () => new DecryptionError('TAMPERED') },
  ]);
  const { engine, issues } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');

  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  expect(issues).toEqual([{ code: 'IO_ERROR', plainRel: 'a.txt' }]);
  expect(ffs.calls.filter((c) => c.method === 'readFile' && c.paths.includes(target))).toHaveLength(1);
  expect(existsSync(join(pair.repo, encryptPath(keys.nameKey, 'a.txt')))).toBe(false);
});
