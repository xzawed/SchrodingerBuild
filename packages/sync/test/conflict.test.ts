import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { MAX_NAME_BYTES, encryptPath } from '@sbuild/crypto';
import {
  type Pair,
  cleanupAll,
  decryptAt,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  readText,
  startEngine,
  tmpPair,
} from './helpers.js';
import type { KeyRing } from '../src/keyring.js';

afterEach(cleanupAll);

const now = () => new Date('2026-11-01T06:25:00.123Z');
const STAMP = '20261101T062500Z';
const copyOf = (plainRel: string) => `${plainRel}.sbuild-conflict-${STAMP}`;

async function syncedFile(plainRel: string, content: string) {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, plainRel, content);
  const { engine, issues } = startEngine(pair, keys, { now });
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
