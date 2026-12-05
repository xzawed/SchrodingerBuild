import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptFile, encryptPath } from '@sbuild/crypto';
import type { SyncEngine, SyncEngineOptions } from '../src/engine.js';
import { nodeFs, readCipherNonce, sha256hex } from '../src/fs-util.js';
import type { KeyRing } from '../src/keyring.js';
import {
  OTHER_PROJECT_ID,
  PROJECT_ID,
  cleanupAll,
  decryptAt,
  faultyFs,
  listTree,
  makeKeys,
  putCipher,
  readText,
  startEngine,
  tmpPair,
} from './helpers.js';

afterEach(cleanupAll);

const MERGED = Buffer.from('<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n');

/** `a.txt` holding `base\n`, synced by `initialLoad`. */
async function synced(overrides: Partial<SyncEngineOptions> = {}) {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'a.txt', 'base\n');
  const repoAbs = join(pair.repo, repoRel);
  const wsAbs = join(pair.ws, 'a.txt');
  const { engine, issues } = startEngine(pair, keys, overrides);
  await engine.initialLoad();
  return { pair, keys, repoRel, repoAbs, wsAbs, engine, issues };
}

function encryptAs(
  plainRel: string,
  content: string,
  dek: { version: number; key: Buffer },
  projectId = PROJECT_ID,
): Buffer {
  return encryptFile({
    key: dek.key,
    projectId,
    dekVersion: dek.version,
    relPath: plainRel,
    plaintext: Buffer.from(content),
  });
}

const activeDek = (keys: KeyRing) => ({ version: keys.active.version, key: keys.active.key });

const conflictCopies = async (dir: string) => (await listTree(dir)).filter((p) => p.includes('.sbuild-conflict-'));

/** The engine's private record for `plainRel`. */
function recordOf(engine: SyncEngine, plainRel: string) {
  type Entry = { repoRel: string; plainHash: string; cipherNonce: string };
  return (engine as unknown as { state: Map<string, Entry> }).state.get(plainRel);
}

// ---- readGitObject -------------------------------------------------------------------------

test('readGitObject decrypts with the plain path', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys);
  const data = encryptAs('src/a.txt', 'hello\n', activeDek(keys));

  expect(engine.readGitObject(data, 'src/a.txt')).toEqual({ kind: 'ok', plaintext: Buffer.from('hello\n'), version: 1 });
  expect(engine.readGitObject(data, 'src/b.txt')).toEqual({ kind: 'rejected', code: 'TAMPERED' });
  expect(engine.pendingVersions()).toEqual([]);
  expect(issues).toEqual([]);
});

test('readGitObject reports a missing key and asks for its version', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine } = startEngine(pair, keys);
  const key7 = randomBytes(32);
  const data = encryptAs('a.txt', 'seven\n', { version: 7, key: key7 });

  expect(engine.readGitObject(data, 'a.txt')).toEqual({ kind: 'missing-key', version: 7 });
  expect(engine.pendingVersions()).toEqual([7]);

  await engine.addKey(7, Buffer.from(key7));

  expect(engine.pendingVersions()).toEqual([]);
  expect(engine.readGitObject(data, 'a.txt')).toEqual({ kind: 'ok', plaintext: Buffer.from('seven\n'), version: 7 });
});

test('readGitObject marks unavailable versions', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine } = startEngine(pair, keys);
  const data = encryptAs('a.txt', 'seven\n', { version: 7, key: randomBytes(32) });
  expect(engine.readGitObject(data, 'a.txt')).toEqual({ kind: 'missing-key', version: 7 });

  await engine.markUnavailable(7);

  expect(engine.readGitObject(data, 'a.txt')).toEqual({ kind: 'unavailable', version: 7 });
  expect(engine.pendingVersions()).toEqual([]);
});

test('readGitObject rejects another project and plaintext', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine } = startEngine(pair, keys);
  const other = encryptAs('a.txt', 'other\n', { version: 9, key: randomBytes(32) }, OTHER_PROJECT_ID);
  const newer = Buffer.from(encryptAs('a.txt', 'newer\n', activeDek(keys)));
  newer[4] = 2;

  expect(engine.readGitObject(other, 'a.txt')).toEqual({ kind: 'rejected', code: 'WRONG_PROJECT' });
  expect(engine.readGitObject(Buffer.from('plain text that is clearly long enough to parse as a header\n'), 'a.txt')).toEqual({
    kind: 'rejected',
    code: 'NOT_ENCRYPTED',
  });
  expect(engine.readGitObject(Buffer.alloc(0), 'a.txt')).toEqual({ kind: 'rejected', code: 'NOT_ENCRYPTED' });
  expect(engine.readGitObject(newer, 'a.txt')).toEqual({ kind: 'rejected', code: 'UNSUPPORTED_VERSION' });
  // Another project's version is not one this project waits for.
  expect(engine.pendingVersions()).toEqual([]);
});

test('readGitObject after dispose is stopped', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine } = startEngine(pair, keys);
  const data = encryptAs('a.txt', 'hello\n', activeDek(keys));

  await engine.dispose();

  expect(engine.readGitObject(data, 'a.txt')).toEqual({ kind: 'stopped' });

  // Zeroed keys stop the engine the same way, without throwing.
  const secondKeys = makeKeys();
  const second = startEngine(pair, secondKeys);
  const secondData = encryptAs('a.txt', 'hello\n', activeDek(secondKeys));
  secondKeys.dispose();
  expect(second.engine.readGitObject(secondData, 'a.txt')).toEqual({ kind: 'stopped' });
  expect(second.engine.stopped()).toBe(true);
  expect(second.issues).toEqual([{ code: 'KEYS_DISPOSED' }]);
});

// ---- decryptRepoPath -----------------------------------------------------------------------

test('decryptRepoPath hides .git and engine temp names', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine } = startEngine(pair, keys);
  const plain = 'a b/c#?%.txt';
  const repoRel = encryptPath(keys.nameKey, plain);

  expect(engine.decryptRepoPath(encryptPath(keys.nameKey, 'a/.git/x'))).toBeUndefined();
  expect(engine.decryptRepoPath(encryptPath(keys.nameKey, '.git'))).toBeUndefined();
  expect(engine.decryptRepoPath(encryptPath(keys.nameKey, 'a/.sbtmp-1'))).toBeUndefined();
  expect(engine.decryptRepoPath(repoRel)).toBe(plain);
  expect(engine.decryptRepoPath('.git/HEAD')).toBeUndefined();
  expect(engine.decryptRepoPath('README.md')).toBeUndefined();
  expect(engine.decryptRepoPath('')).toBeUndefined();
  expect(engine.decryptRepoPath(encryptPath(makeKeys().nameKey, plain))).toBeUndefined();

  // The name key zeroed under a running engine: undefined, not a throw.
  keys.dispose();
  expect(engine.decryptRepoPath(repoRel)).toBeUndefined();

  const other = makeKeys();
  const disposed = startEngine(pair, other);
  const otherRel = encryptPath(other.nameKey, plain);
  await disposed.engine.dispose();
  expect(disposed.engine.decryptRepoPath(otherRel)).toBeUndefined();
});

// ---- writeMergeResult ----------------------------------------------------------------------

test('writeMergeResult writes through the queue and reaches the repo', async () => {
  const { pair, keys, repoRel, repoAbs, wsAbs, engine, issues } = await synced();
  const baseCipher = await fsp.readFile(repoAbs);

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).toBe('written');

  expect(await fsp.readFile(wsAbs)).toEqual(MERGED);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe(MERGED.toString());
  expect((await fsp.readFile(repoAbs)).equals(baseCipher)).toBe(false);
  expect(recordOf(engine, 'a.txt')).toEqual({
    repoRel,
    plainHash: sha256hex(MERGED),
    cipherNonce: await readCipherNonce(nodeFs, repoAbs),
  });

  const before = engine.stats();
  const repoBytes = await fsp.readFile(repoAbs);
  await engine.fullRescan();
  expect(engine.stats()).toEqual(before);
  expect(await fsp.readFile(repoAbs)).toEqual(repoBytes);
  expect(await fsp.readFile(wsAbs)).toEqual(MERGED);
  expect(await conflictCopies(pair.ws)).toEqual([]);
  expect(await listTree(pair.repo)).toEqual([repoRel]);
  expect(issues).toEqual([]);
});

test('writeMergeResult refuses when the repo file is not the worktree-side stage', async () => {
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced();
  const repoBytes = await fsp.readFile(repoAbs);
  const baseCipher = Buffer.from(repoBytes);
  baseCipher[baseCipher.length - 1] ^= 1;

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).toBe('stale');

  expect(await readText(wsAbs)).toBe('base\n');
  expect(await fsp.readFile(repoAbs)).toEqual(repoBytes);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('base\n');
});

test('writeMergeResult refuses a file the engine does not track yet', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  const repoRel = await putCipher(pair.repo, keys, 'a.txt', 'base\n');
  const baseCipher = await fsp.readFile(join(pair.repo, repoRel));

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).toBe('stale');

  expect(existsSync(join(pair.ws, 'a.txt'))).toBe(false);
  expect(await fsp.readFile(join(pair.repo, repoRel))).toEqual(baseCipher);
});

test('writeMergeResult catches up with a repo change when the workspace is clean', async () => {
  const { pair, keys, repoRel, repoAbs, wsAbs, engine, issues } = await synced();
  await putCipher(pair.repo, keys, 'a.txt', 'theirs\n');
  const baseCipher = await fsp.readFile(repoAbs);

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).toBe('written');

  expect(await fsp.readFile(wsAbs)).toEqual(MERGED);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe(MERGED.toString());
  expect(await conflictCopies(pair.ws)).toEqual([]);
  expect(engine.stats().conflicts).toBe(0);
  expect(issues).toEqual([]);
});

test('writeMergeResult refuses when the repo file it would catch up with does not decrypt', async () => {
  const { pair, keys, repoRel, repoAbs, wsAbs, engine, issues } = await synced();
  // Ciphertext bound to another path, written under this name as git would.
  await fsp.writeFile(repoAbs, encryptAs('b.txt', 'theirs\n', activeDek(keys)));
  const baseCipher = await fsp.readFile(repoAbs);

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).toBe('stale');

  expect(await readText(wsAbs)).toBe('base\n');
  expect(await fsp.readFile(repoAbs)).toEqual(baseCipher);
  expect(await conflictCopies(pair.ws)).toEqual([]);
  expect(issues).toEqual([{ code: 'TAMPERED', repoRel }]);
});

test('writeMergeResult refuses when the workspace changed since the last sync', async () => {
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced();
  await fsp.writeFile(wsAbs, 'mine\n');
  const baseCipher = await fsp.readFile(repoAbs);

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).toBe('edited');

  expect(await readText(wsAbs)).toBe('mine\n');
  expect(await fsp.readFile(repoAbs)).toEqual(baseCipher);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('base\n');
});

test('writeMergeResult refuses when both sides changed and makes no conflict copy', async () => {
  const { pair, keys, repoRel, repoAbs, wsAbs, engine, issues } = await synced();
  await fsp.writeFile(wsAbs, 'mine\n');
  await putCipher(pair.repo, keys, 'a.txt', 'theirs\n');
  const baseCipher = await fsp.readFile(repoAbs);
  const conflicts = engine.stats().conflicts;

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).toBe('edited');

  expect(await readText(wsAbs)).toBe('mine\n');
  expect(await fsp.readFile(repoAbs)).toEqual(baseCipher);
  expect(await conflictCopies(pair.ws)).toEqual([]);
  expect(engine.stats().conflicts).toBe(conflicts);
  expect(issues).toEqual([]);
});

test("writeMergeResult refuses a repoRel that is not the plain path's name", async () => {
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced();
  const baseCipher = await fsp.readFile(repoAbs);
  const otherRel = encryptPath(keys.nameKey, 'b.txt');

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel: otherRel, baseCipher, text: MERGED })).toBe(
    'unsupported',
  );
  expect(await engine.writeMergeResult({ plainRel: 'b.txt', repoRel, baseCipher, text: MERGED })).toBe('unsupported');
  const gitRel = encryptPath(keys.nameKey, '.git/config');
  expect(await engine.writeMergeResult({ plainRel: '.git/config', repoRel: gitRel, baseCipher, text: MERGED })).toBe(
    'unsupported',
  );

  expect(await readText(wsAbs)).toBe('base\n');
  expect(await fsp.readFile(repoAbs)).toEqual(baseCipher);
  expect(await listTree(pair.ws)).toEqual(['a.txt']);
});

test('writeMergeResult throws on an I/O failure and leaves the repo as it was', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'a.txt', 'base\n');
  const repoAbs = join(pair.repo, repoRel);
  const ffs = faultyFs([{ method: 'rename', match: (p) => p === repoAbs, times: Infinity }]);
  const { engine } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  const baseCipher = await fsp.readFile(repoAbs);

  await expect(engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).rejects.toMatchObject({
    code: 'EBUSY',
  });

  expect(await fsp.readFile(repoAbs)).toEqual(baseCipher);
  expect((await listTree(pair.repo)).some((p) => basename(p).startsWith('.sbtmp-'))).toBe(false);
  expect(engine.stopped()).toBe(false);
});

// ---- settlePath ----------------------------------------------------------------------------

test('settlePath reports file once the workspace text is in the repo', async () => {
  const { pair, keys, repoRel, wsAbs, engine } = await synced();
  await fsp.writeFile(wsAbs, 'resolved\n');

  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel })).toBe('file');

  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('resolved\n');
  expect(await readText(wsAbs)).toBe('resolved\n');

  // Already settled: still a file, nothing written.
  const writes = engine.stats().repoWrites;
  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel })).toBe('file');
  expect(engine.stats().repoWrites).toBe(writes);
});

test('settlePath reports absent after a workspace delete', async () => {
  const { repoRel, repoAbs, wsAbs, engine } = await synced();
  await fsp.unlink(wsAbs);

  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel })).toBe('absent');

  expect(existsSync(repoAbs)).toBe(false);
});

test('settlePath with deleteWorkspace deletes in the same job', async () => {
  const { repoRel, repoAbs, wsAbs, engine } = await synced();

  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel, deleteWorkspace: true })).toBe('absent');

  expect(existsSync(wsAbs)).toBe(false);
  expect(existsSync(repoAbs)).toBe(false);
});

test('settlePath refuses before it deletes', async () => {
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced();
  await putCipher(pair.repo, keys, 'a.txt', 'theirs\n');
  const repoBytes = await fsp.readFile(repoAbs);

  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel, deleteWorkspace: true })).toBe('unsettled');

  expect(await readText(wsAbs)).toBe('base\n');
  expect(await fsp.readFile(repoAbs)).toEqual(repoBytes);
});

test('settlePath refuses a folder', async () => {
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced();
  await fsp.unlink(repoAbs);
  await putCipher(pair.repo, keys, 'a.txt/b.txt', 'nested\n');

  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel })).toBe('unsettled');

  expect(await readText(wsAbs)).toBe('base\n');
  expect(await conflictCopies(pair.ws)).toEqual([]);
  expect(engine.stats().conflicts).toBe(0);

  // The workspace side a folder.
  const second = await synced();
  await fsp.unlink(second.wsAbs);
  await fsp.mkdir(second.wsAbs);
  await fsp.writeFile(join(second.wsAbs, 'b.txt'), 'nested\n');

  expect(await second.engine.settlePath({ plainRel: 'a.txt', repoRel: second.repoRel })).toBe('unsettled');

  expect((await decryptAt(second.pair.repo, second.keys, 'a.txt')).text).toBe('base\n');
  expect(await conflictCopies(second.pair.ws)).toEqual([]);
  expect(second.engine.stats().conflicts).toBe(0);
});

test('settlePath reports unsettled when the repo changed since the last sync and makes no conflict copy', async () => {
  const { pair, keys, repoRel, repoAbs, wsAbs, engine, issues } = await synced();
  await fsp.writeFile(wsAbs, 'mine\n');
  await putCipher(pair.repo, keys, 'a.txt', 'theirs\n');
  const repoBytes = await fsp.readFile(repoAbs);

  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel })).toBe('unsettled');

  expect(await readText(wsAbs)).toBe('mine\n');
  expect(await fsp.readFile(repoAbs)).toEqual(repoBytes);
  expect(await conflictCopies(pair.ws)).toEqual([]);
  expect(engine.stats().conflicts).toBe(0);
  expect(issues).toEqual([]);
});

test("settlePath refuses a repoRel that is not the plain path's name", async () => {
  const { keys, repoRel, repoAbs, wsAbs, engine } = await synced();
  await fsp.writeFile(wsAbs, 'resolved\n');
  const repoBytes = await fsp.readFile(repoAbs);

  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel: encryptPath(keys.nameKey, 'b.txt') })).toBe('unsettled');
  expect(await engine.settlePath({ plainRel: 'b.txt', repoRel, deleteWorkspace: true })).toBe('unsettled');

  expect(await readText(wsAbs)).toBe('resolved\n');
  expect(await fsp.readFile(repoAbs)).toEqual(repoBytes);
});

test('the write methods throw once the engine has stopped', async () => {
  const { repoRel, repoAbs, wsAbs, engine } = await synced();
  const baseCipher = await fsp.readFile(repoAbs);
  await engine.dispose();

  await expect(engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).rejects.toThrow(
    'the sync engine has stopped',
  );
  await expect(engine.settlePath({ plainRel: 'a.txt', repoRel, deleteWorkspace: true })).rejects.toThrow(
    'the sync engine has stopped',
  );

  expect(await readText(wsAbs)).toBe('base\n');
  expect(await fsp.readFile(repoAbs)).toEqual(baseCipher);
});

// ---- pendingVersions -----------------------------------------------------------------------

test('pendingVersions keeps file items and wanted versions sorted', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'x.txt', 'nine\n', { version: 9, key: randomBytes(32) });
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  expect(engine.pendingVersions()).toEqual([9]);

  const data = encryptAs('y.txt', 'seven\n', { version: 7, key: randomBytes(32) });
  expect(engine.readGitObject(data, 'y.txt')).toEqual({ kind: 'missing-key', version: 7 });

  expect(engine.pendingVersions()).toEqual([7, 9]);
});
