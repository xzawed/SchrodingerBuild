import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { MAX_NAME_BYTES, encryptFile, encryptPath } from '@sbuild/crypto';
import {
  OTHER_PROJECT_ID,
  type Pair,
  cleanupAll,
  decryptAt,
  hookedFs,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  readText,
  startEngine,
  tmpPair,
} from './helpers.js';
import type { SyncEngineOptions } from '../src/engine.js';
import { TEMP_PREFIX } from '../src/fs-util.js';
import type { KeyRing } from '../src/keyring.js';

afterEach(cleanupAll);

const now = () => new Date('2026-11-01T06:25:00.123Z');
const STAMP = '20261101T062500Z';
const copyOf = (plainRel: string) => `${plainRel}.sbuild-conflict-${STAMP}`;

async function syncedFile(plainRel: string, content: string, overrides: Partial<SyncEngineOptions> = {}) {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, plainRel, content);
  const { engine, issues } = startEngine(pair, keys, { now, ...overrides });
  await engine.initialLoad();
  return { pair, keys, repoRel, engine, issues };
}

async function expectBothKept(pair: Pair, keys: KeyRing, plainRel: string) {
  expect(await readText(join(pair.ws, plainRel))).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf(plainRel)))).toBe('mine\n');
  expect((await decryptAt(pair.repo, keys, plainRel)).text).toBe('theirs\n');
  expect((await decryptAt(pair.repo, keys, copyOf(plainRel))).text).toBe('mine\n');
}

test('a repo change to a file edited in the workspace keeps both', async () => {
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n');
  await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');

  engine.enqueueRepo(repoRel);
  await engine.idle();

  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
  expect(engine.stats().conflicts).toBe(1);
});

test('a workspace save over a repo file that changed since the last sync does not overwrite it', async () => {
  const { pair, keys, engine, issues } = await syncedFile('x.txt', 'base\n');
  await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');

  engine.enqueueWorkspace('x.txt');
  await engine.idle();

  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
});

test('a same-size repo replacement with the old mtime is detected by the nonce', async () => {
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'aaaa\n');
  const old = new Date('2026-01-01T00:00:00Z');
  await fsp.utimes(join(pair.repo, repoRel), old, old);
  const before = await fsp.stat(join(pair.repo, repoRel));
  await putCipher(pair.repo, keys, 'x.txt', 'bbbb\n');
  await fsp.utimes(join(pair.repo, repoRel), old, old);
  const after = await fsp.stat(join(pair.repo, repoRel));
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBe(before.mtimeMs);

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(await readText(join(pair.ws, 'x.txt'))).toBe('bbbb\n');
  expect(issues).toEqual([]);
});

test('a new workspace file colliding with an unsynced repo file becomes a conflict', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await putPlain(pair.ws, 'x.txt', 'mine\n');
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');

  engine.enqueueWorkspace('x.txt');
  await engine.idle();

  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
});

test('identical content on both sides is adopted without a conflict', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await putPlain(pair.ws, 'x.txt', 'same\n');
  const repoRel = await putCipher(pair.repo, keys, 'x.txt', 'same\n');

  engine.enqueueWorkspace('x.txt');
  await engine.idle();
  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(issues).toEqual([]);
  expect(engine.stats()).toEqual({
    repoWrites: 0,
    workspaceWrites: 0,
    repoDeletes: 0,
    workspaceDeletes: 0,
    conflicts: 0,
    repoUnapplied: 0,
  });
  expect(await listTree(pair.ws)).toEqual(['x.txt']);
});

async function editedOverMissingVersion() {
  const ctx = await syncedFile('x.txt', 'base\n');
  const key2 = randomBytes(32);
  await fsp.writeFile(join(ctx.pair.ws, 'x.txt'), 'mine\n');
  await putCipher(ctx.pair.repo, ctx.keys, 'x.txt', 'theirs\n', { version: 2, key: key2 });
  const repoBytes = await fsp.readFile(join(ctx.pair.repo, ctx.repoRel));

  ctx.engine.enqueueWorkspace('x.txt');
  await ctx.engine.idle();

  expect(ctx.engine.pendingVersions()).toEqual([2]);
  expect(await readText(join(ctx.pair.ws, 'x.txt'))).toBe('mine\n');
  expect((await fsp.readFile(join(ctx.pair.repo, ctx.repoRel))).equals(repoBytes)).toBe(true);
  expect(ctx.issues).toEqual([]);
  return { ...ctx, key2 };
}

test('a conflict on a file whose key version is missing is deferred until addKey', async () => {
  const { pair, keys, engine, issues, key2 } = await editedOverMissingVersion();

  await engine.addKey(2, Buffer.from(key2));

  expect(engine.pendingVersions()).toEqual([]);
  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
});

test('after markUnavailable the workspace edit is written with the active version and KEY_VERSION_UNAVAILABLE is reported', async () => {
  const { pair, keys, repoRel, engine, issues } = await editedOverMissingVersion();

  await engine.markUnavailable(2);

  expect(engine.pendingVersions()).toEqual([]);
  expect(await decryptAt(pair.repo, keys, 'x.txt')).toEqual({ text: 'mine\n', version: 1 });
  expect(await listTree(pair.ws)).toEqual(['x.txt']);
  expect(issues).toEqual([{ code: 'KEY_VERSION_UNAVAILABLE', repoRel }]);
});

// ---- a save while the engine is about to replace or delete the file -------------------------

/** The engine's temp file in the workspace root: written, not renamed yet. */
const tempIn = (dir: string) => (p: string) => dirname(p) === dir && basename(p).startsWith(TEMP_PREFIX);

async function expectNoTemps(pair: Pair) {
  for (const dir of [pair.ws, pair.repo]) expect((await listTree(dir)).filter((p) => basename(p).startsWith(TEMP_PREFIX))).toEqual([]);
}

test('a save that lands while the pulled content is being written is kept as a conflict copy', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: hooks.fs });
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
  hooks.after('writeFile', tempIn(pair.ws), () => fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n'));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
  await expectNoTemps(pair);
});

test('a save of the very content that is being pulled makes no conflict copy', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: hooks.fs });
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
  hooks.after('writeFile', tempIn(pair.ws), () => fsp.writeFile(join(pair.ws, 'x.txt'), 'theirs\n'));
  const { workspaceWrites } = engine.stats();

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  expect(await listTree(pair.ws)).toEqual(['x.txt']);
  expect(issues).toEqual([]);
  // The user's own save stays in place: it is not written over, not even with the same bytes.
  expect(engine.stats()).toMatchObject({ conflicts: 0, repoWrites: 0, workspaceWrites });
  await expectNoTemps(pair);
});

test('a file made while a new repo file is being written to its path is kept as a conflict copy', async () => {
  const hooks = hookedFs();
  const { pair, keys, engine, issues } = await syncedFile('other.txt', 'base\n', { fs: hooks.fs });
  const repoRel = await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
  hooks.after('writeFile', tempIn(pair.ws), () => fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n'));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
  await expectNoTemps(pair);
});

test('the conflict copy holds the last save, also one that lands after the copy was written', async () => {
  for (const enqueue of ['repo', 'workspace'] as const) {
    const hooks = hookedFs();
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: hooks.fs });
    await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine, first\n');
    await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
    hooks.after('rename', (p) => p === join(pair.ws, copyOf('x.txt')), () => fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n'));

    if (enqueue === 'repo') engine.enqueueRepo(repoRel);
    else engine.enqueueWorkspace('x.txt');
    await engine.idle();

    expect(hooks.fired()).toBe(true);
    await expectBothKept(pair, keys, 'x.txt');
    expect(await listTree(pair.ws)).toEqual(['x.txt', copyOf('x.txt')]);
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
    await expectNoTemps(pair);
  }
});

test('a file made where a folder was just moved away as a conflict copy is kept too', async () => {
  const hooks = hookedFs();
  const { pair, keys, engine, issues } = await syncedFile('other.txt', 'base\n', { fs: hooks.fs });
  await putPlain(pair.ws, 'x/a.txt', 'in the folder\n');
  const repoRel = await putCipher(pair.repo, keys, 'x', 'theirs\n');
  hooks.after('writeFile', tempIn(pair.ws), () => fsp.writeFile(join(pair.ws, 'x'), 'mine\n'));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  expect(await readText(join(pair.ws, 'x'))).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf('x'), 'a.txt'))).toBe('in the folder\n');
  expect(await readText(join(pair.ws, `${copyOf('x')}-2`))).toBe('mine\n');
  expect((await decryptAt(pair.repo, keys, `${copyOf('x')}-2`)).text).toBe('mine\n');
  expect(issues).toEqual([
    { code: 'CONFLICT', plainRel: 'x' },
    { code: 'CONFLICT', plainRel: 'x' },
  ]);
  await expectNoTemps(pair);
});

test('a save right before a deletion pulled from the repo is written back instead of deleted', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: hooks.fs });
  await fsp.rm(join(pair.repo, repoRel));
  // Saved once the engine has read the unchanged content it is about to delete.
  hooks.after('readFile', (p) => p === join(pair.ws, 'x.txt'), () => fsp.writeFile(join(pair.ws, 'x.txt'), 'mine, longer\n'));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  expect(await readText(join(pair.ws, 'x.txt'))).toBe('mine, longer\n');
  expect((await decryptAt(pair.repo, keys, 'x.txt')).text).toBe('mine, longer\n');
  expect(engine.stats().workspaceDeletes).toBe(0);
  expect(issues).toEqual([]);
});

test('a save right before a pulled folder takes the place of its file is kept as a conflict copy', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x', 'old file\n', { fs: hooks.fs });
  await fsp.rm(join(pair.repo, repoRel));
  await putCipher(pair.repo, keys, 'x/a.txt', 'theirs\n');
  hooks.after('readFile', (p) => p === join(pair.ws, 'x'), () => fsp.writeFile(join(pair.ws, 'x'), 'mine\n'));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  expect(await readText(join(pair.ws, 'x', 'a.txt'))).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf('x')))).toBe('mine\n');
  expect(engine.stats().workspaceDeletes).toBe(0);
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
});

test('a key that arrives after markUnavailable is used: the new content comes, and a save over it becomes a conflict', async () => {
  const ctx = async () => {
    const synced = await syncedFile('x.txt', 'base\n');
    const key2 = randomBytes(32);
    await putCipher(synced.pair.repo, synced.keys, 'x.txt', 'theirs\n', { version: 2, key: key2 });
    synced.engine.enqueueRepo(synced.repoRel);
    await synced.engine.idle();
    await synced.engine.markUnavailable(2);
    expect(synced.issues).toEqual([{ code: 'KEY_VERSION_UNAVAILABLE', repoRel: synced.repoRel }]);
    synced.issues.length = 0;
    await synced.engine.addKey(2, Buffer.from(key2));
    return synced;
  };
  {
    const { pair, engine, issues } = await ctx();
    await engine.fullRescan();
    expect(await readText(join(pair.ws, 'x.txt'))).toBe('theirs\n');
    expect(issues).toEqual([]);
  }
  {
    const { pair, keys, engine, issues } = await ctx();
    await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
    engine.enqueueWorkspace('x.txt');
    await engine.idle();
    await expectBothKept(pair, keys, 'x.txt');
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
  }
});

test('a conflict copy under an ignored folder is still synced', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, '.gitignore', 'gen/\n');
  const repoRel = await putCipher(pair.repo, keys, 'gen/x.txt', 'base\n');
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await fsp.writeFile(join(pair.ws, 'gen/x.txt'), 'mine\n');
  await putCipher(pair.repo, keys, 'gen/x.txt', 'theirs\n');

  engine.enqueueRepo(repoRel);
  await engine.idle();

  await expectBothKept(pair, keys, 'gen/x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'gen/x.txt' }]);
});

test('a conflict copy name that would exceed MAX_NAME_BYTES is shortened', async () => {
  const name = `${'가'.repeat(46)}.txt`;
  expect(Buffer.byteLength(name)).toBe(142);
  const { pair, keys, repoRel, engine, issues } = await syncedFile(name, 'base\n');
  await fsp.writeFile(join(pair.ws, name), 'mine\n');
  await putCipher(pair.repo, keys, name, 'theirs\n');

  engine.enqueueRepo(repoRel);
  await engine.idle();

  const suffix = `.sbuild-conflict-${STAMP}`;
  const copies = (await fsp.readdir(pair.ws)).filter((n) => n.includes('.sbuild-conflict-'));
  expect(copies).toHaveLength(1);
  const copy = copies[0];
  expect(Buffer.byteLength(copy)).toBeLessThanOrEqual(MAX_NAME_BYTES);
  expect(copy.endsWith(suffix)).toBe(true);
  const kept = copy.slice(0, -suffix.length);
  expect(kept.length).toBeGreaterThan(0);
  expect(name.startsWith(kept)).toBe(true);
  expect(await readText(join(pair.ws, copy))).toBe('mine\n');
  expect((await decryptAt(pair.repo, keys, copy)).text).toBe('mine\n');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: name }]);
});

test('a file-versus-folder conflict moves the workspace folder to the conflict name', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await putPlain(pair.ws, 'x/a.txt', 'mine\n');
  const repoRel = await putCipher(pair.repo, keys, 'x', 'theirs\n');

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(await readText(join(pair.ws, 'x'))).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf('x'), 'a.txt'))).toBe('mine\n');
  expect((await decryptAt(pair.repo, keys, 'x')).text).toBe('theirs\n');
  expect((await decryptAt(pair.repo, keys, `${copyOf('x')}/a.txt`)).text).toBe('mine\n');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
});

test('a folder-versus-file conflict moves the workspace file away so the repo folder can be expanded', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await putPlain(pair.ws, 'x', 'mine\n');
  await putCipher(pair.repo, keys, 'x/a.txt', 'theirs\n');

  engine.enqueueRepo(encryptPath(keys.nameKey, 'x'));
  await engine.idle();

  expect(await readText(join(pair.ws, 'x', 'a.txt'))).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf('x')))).toBe('mine\n');
  expect((await decryptAt(pair.repo, keys, copyOf('x'))).text).toBe('mine\n');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
});

test('a reverse pass on a file of an unavailable version reports KEY_VERSION_UNAVAILABLE and leaves the workspace alone', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const key2 = randomBytes(32);
  const newFile = await putCipher(pair.repo, keys, 'y.txt', 'two\n', { version: 2, key: key2 });
  const synced = await putCipher(pair.repo, keys, 'x.txt', 'base\n');
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  expect(engine.pendingVersions()).toEqual([2]);

  await engine.markUnavailable(2);

  expect(engine.pendingVersions()).toEqual([]);
  expect(existsSync(join(pair.ws, 'y.txt'))).toBe(false);
  expect(issues).toEqual([{ code: 'KEY_VERSION_UNAVAILABLE', repoRel: newFile }]);

  await putCipher(pair.repo, keys, 'x.txt', 'replaced\n', { version: 2, key: key2 });
  engine.enqueueRepo(synced);
  await engine.idle();

  expect(await readText(join(pair.ws, 'x.txt'))).toBe('base\n');
  expect(issues).toEqual([
    { code: 'KEY_VERSION_UNAVAILABLE', repoRel: newFile },
    { code: 'KEY_VERSION_UNAVAILABLE', repoRel: synced },
  ]);
  expect(engine.pendingVersions()).toEqual([]);
});

test('a synced file replaced by a folder in the workspace replaces the repo file only if the repo copy is unchanged', async () => {
  {
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x', 'old file\n');
    await fsp.rm(join(pair.ws, 'x'));
    await putPlain(pair.ws, 'x/a.txt', 'new\n');

    engine.enqueueWorkspace('x');
    await engine.idle();

    expect(issues).toEqual([]);
    expect((await fsp.lstat(join(pair.repo, repoRel))).isDirectory()).toBe(true);
    expect((await decryptAt(pair.repo, keys, 'x/a.txt')).text).toBe('new\n');
    expect(engine.stats()).toMatchObject({ repoDeletes: 1, conflicts: 0 });
  }
  {
    const { pair, keys, engine, issues } = await syncedFile('x', 'old file\n');
    await fsp.rm(join(pair.ws, 'x'));
    await putPlain(pair.ws, 'x/a.txt', 'mine\n');
    await putCipher(pair.repo, keys, 'x', 'theirs\n');

    engine.enqueueWorkspace('x');
    await engine.idle();

    expect(await readText(join(pair.ws, 'x'))).toBe('theirs\n');
    expect(await readText(join(pair.ws, copyOf('x'), 'a.txt'))).toBe('mine\n');
    expect((await decryptAt(pair.repo, keys, 'x')).text).toBe('theirs\n');
    expect((await decryptAt(pair.repo, keys, `${copyOf('x')}/a.txt`)).text).toBe('mine\n');
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
    expect(engine.stats().repoDeletes).toBe(0);
  }
});

test('a synced file replaced by a folder in the repo replaces the workspace file only if it is unedited', async () => {
  {
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x', 'old file\n');
    await fsp.rm(join(pair.repo, repoRel));
    await putCipher(pair.repo, keys, 'x/a.txt', 'theirs\n');

    engine.enqueueRepo(repoRel);
    await engine.idle();

    expect(issues).toEqual([]);
    expect(await listTree(pair.ws)).toEqual(['x/a.txt']);
    expect(await readText(join(pair.ws, 'x', 'a.txt'))).toBe('theirs\n');
    expect(engine.stats()).toMatchObject({ workspaceDeletes: 1, conflicts: 0 });
  }
  {
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x', 'old file\n');
    await fsp.writeFile(join(pair.ws, 'x'), 'mine\n');
    await fsp.rm(join(pair.repo, repoRel));
    await putCipher(pair.repo, keys, 'x/a.txt', 'theirs\n');

    engine.enqueueRepo(repoRel);
    await engine.idle();

    expect(await readText(join(pair.ws, 'x', 'a.txt'))).toBe('theirs\n');
    expect(await readText(join(pair.ws, copyOf('x')))).toBe('mine\n');
    expect((await decryptAt(pair.repo, keys, copyOf('x'))).text).toBe('mine\n');
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
    expect(engine.stats().workspaceDeletes).toBe(0);
  }
});

test('a workspace save over a WRONG_PROJECT or TAMPERED repo file reports it and does not overwrite', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  const wrongRel = encryptPath(keys.nameKey, 'wrong.txt');
  await fsp.writeFile(
    join(pair.repo, wrongRel),
    encryptFile({
      key: keys.active.key,
      projectId: OTHER_PROJECT_ID,
      dekVersion: 1,
      relPath: 'wrong.txt',
      plaintext: Buffer.from('other project\n'),
    }),
  );
  const tamperedRel = await putCipher(pair.repo, keys, 'tampered.txt', 'original\n');
  const tampered = await fsp.readFile(join(pair.repo, tamperedRel));
  tampered[tampered.length - 1] ^= 0xff;
  await fsp.writeFile(join(pair.repo, tamperedRel), tampered);
  const wrongBytes = await fsp.readFile(join(pair.repo, wrongRel));
  await putPlain(pair.ws, 'wrong.txt', 'mine\n');
  await putPlain(pair.ws, 'tampered.txt', 'mine\n');

  engine.enqueueWorkspace('wrong.txt');
  engine.enqueueWorkspace('tampered.txt');
  await engine.idle();

  expect(issues).toEqual([
    { code: 'WRONG_PROJECT', repoRel: wrongRel },
    { code: 'TAMPERED', repoRel: tamperedRel },
  ]);
  expect((await fsp.readFile(join(pair.repo, wrongRel))).equals(wrongBytes)).toBe(true);
  expect((await fsp.readFile(join(pair.repo, tamperedRel))).equals(tampered)).toBe(true);
  expect(engine.stats().repoWrites).toBe(0);
  expect(await readText(join(pair.ws, 'wrong.txt'))).toBe('mine\n');
});

test('a folder-versus-file conflict over an unavailable key version deletes the repo file and syncs the folder', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await putPlain(pair.ws, 'x/a.txt', 'mine\n');
  const repoRel = await putCipher(pair.repo, keys, 'x', 'theirs\n', { version: 2, key: randomBytes(32) });
  engine.enqueueWorkspace('x');
  await engine.idle();
  expect(engine.pendingVersions()).toEqual([2]);
  expect((await fsp.lstat(join(pair.repo, repoRel))).isFile()).toBe(true);
  expect(issues).toEqual([]);

  await engine.markUnavailable(2);

  expect(issues).toEqual([{ code: 'KEY_VERSION_UNAVAILABLE', repoRel }]);
  expect((await fsp.lstat(join(pair.repo, repoRel))).isDirectory()).toBe(true);
  expect((await decryptAt(pair.repo, keys, 'x/a.txt')).text).toBe('mine\n');
  expect(await listTree(pair.ws)).toEqual(['x/a.txt']);
  expect(engine.pendingVersions()).toEqual([]);
});
