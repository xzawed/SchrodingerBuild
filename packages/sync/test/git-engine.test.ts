import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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
  hookedFs,
  listTree,
  makeKeys,
  putCipher,
  readText,
  startEngine,
  tmpDir,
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

test('readGitObject reports an unavailable version even with its key in the ring', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine } = startEngine(pair, keys);
  const key7 = randomBytes(32);
  const data = encryptAs('a.txt', 'seven\n', { version: 7, key: key7 });
  await engine.addKey(7, Buffer.from(key7));
  expect(engine.readGitObject(data, 'a.txt')).toEqual({ kind: 'ok', plaintext: Buffer.from('seven\n'), version: 7 });

  await engine.markUnavailable(7);

  // markUnavailable keeps the key; the unavailable check comes before the key ring.
  expect(keys.get(7)).toEqual(key7);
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

// ---- encryptRepoPath -----------------------------------------------------------------------

test('encryptRepoPath is the inverse of decryptRepoPath', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine } = startEngine(pair, keys);
  for (const plain of ['a.txt', 'a b/c#?%.txt', 'dir/한글 이름.md', 'x/.hidden', 'café/😀.txt']) {
    const repoRel = engine.encryptRepoPath(plain);
    expect(repoRel).toBe(encryptPath(keys.nameKey, plain));
    expect(engine.decryptRepoPath(repoRel as string)).toBe(plain);
  }
  // Names the engine would not sync, or would rewrite before encrypting.
  for (const refused of ['cafe\u0301.txt', 'a\\b.txt', '.git/config', 'a/.git', 'a/.git/x', 'a/.sbtmp-1', '', '../x']) {
    expect(engine.encryptRepoPath(refused)).toBeUndefined();
  }
  // Not in normalizeRelPath form: encryptPath would rewrite these, a temp name with a trailing `/` included.
  for (const refused of ['dir/.sbtmp-x/', './dir/.sbtmp-x', 'a.txt/', './a.txt', 'a//b.txt', 'a/./b.txt', '/a.txt', '.']) {
    expect(engine.encryptRepoPath(refused)).toBeUndefined();
  }

  // The name key zeroed under a running engine: undefined, not a throw.
  keys.dispose();
  expect(engine.encryptRepoPath('a.txt')).toBeUndefined();

  const other = makeKeys();
  const disposed = startEngine(pair, other);
  await disposed.engine.dispose();
  expect(disposed.engine.encryptRepoPath('a.txt')).toBeUndefined();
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
  // Written first, the merge text stays in the workspace as an ordinary edit.
  expect(await fsp.readFile(join(pair.ws, 'a.txt'))).toEqual(MERGED);
});

test('writeMergeResult refuses without writing when the repo changes after the clean check', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced({ fs: hooks.fs });
  const baseCipher = await fsp.readFile(repoAbs);
  // The clean check reads the workspace file; git writes the repo file right after.
  hooks.after('readFile', (p) => p === wsAbs, () => putCipher(pair.repo, keys, 'a.txt', 'theirs\n').then(() => {}));

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).toBe('stale');

  expect(hooks.fired()).toBe(true);
  expect(await readText(wsAbs)).toBe('base\n');
  expect(await conflictCopies(pair.ws)).toEqual([]);
  // The engine then catches up with git's write as usual, without a conflict copy.
  await engine.fullRescan();
  expect(await readText(wsAbs)).toBe('theirs\n');
  expect(await conflictCopies(pair.ws)).toEqual([]);
  expect(engine.stats().conflicts).toBe(0);
});

test('writeMergeResult refuses when the workspace is saved during the catch-up', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced({ fs: hooks.fs });
  await putCipher(pair.repo, keys, 'a.txt', 'theirs\n');
  const baseCipher = await fsp.readFile(repoAbs);
  // The catch-up's first look at the repo file (its header); the user saves right after.
  hooks.after('open', (p) => p === repoAbs, () => fsp.writeFile(wsAbs, 'mine\n'));

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).toBe('edited');

  expect(hooks.fired()).toBe(true);
  expect((await fsp.readFile(wsAbs)).equals(MERGED)).toBe(false);
  expect(await fsp.readFile(repoAbs)).toEqual(baseCipher);
  // The save itself survives in the engine's usual conflict copy.
  const copies = await conflictCopies(pair.ws);
  expect(copies).toHaveLength(1);
  expect(await readText(join(pair.ws, copies[0]))).toBe('mine\n');
  await engine.idle();
});

test('writeMergeResult refuses when the workspace is saved while its text is being written', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced({ fs: hooks.fs });
  const baseCipher = await fsp.readFile(repoAbs);
  hooks.after('writeFile', (p) => dirname(p) === pair.ws && basename(p).startsWith('.sbtmp-'), () => fsp.writeFile(wsAbs, 'mine\n'));

  expect(await engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: MERGED })).toBe('edited');

  expect(hooks.fired()).toBe(true);
  expect(await fsp.readdir(pair.ws)).toEqual(['a.txt']);
  expect(await readText(wsAbs)).toBe('mine\n');
  expect(await fsp.readFile(repoAbs)).toEqual(baseCipher);
  expect(engine.stats()).toMatchObject({ conflicts: 0, workspaceWrites: 1 });
  // An ordinary edit from here on.
  engine.enqueueWorkspace('a.txt');
  await engine.idle();
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('mine\n');
});

test.skipIf(process.platform === 'win32')(
  'writeMergeResult never writes through a workspace folder swapped for a symlink',
  async () => {
    const hooks = hookedFs();
    const pair = await tmpPair();
    const keys = makeKeys();
    const repoRel = await putCipher(pair.repo, keys, 'd/a.txt', 'base\n');
    const { engine } = startEngine(pair, keys, { fs: hooks.fs });
    await engine.initialLoad();
    const outside = await tmpDir();
    await fsp.writeFile(join(outside, 'a.txt'), 'base\n');
    const wsAbs = join(pair.ws, 'd', 'a.txt');
    const baseCipher = await fsp.readFile(join(pair.repo, repoRel));
    hooks.after('readFile', (p) => p === wsAbs, async () => {
      await fsp.rm(join(pair.ws, 'd'), { recursive: true });
      await fsp.symlink(outside, join(pair.ws, 'd'));
    });

    expect(await engine.writeMergeResult({ plainRel: 'd/a.txt', repoRel, baseCipher, text: MERGED })).toBe(
      'unsupported',
    );

    expect(hooks.fired()).toBe(true);
    expect(await fsp.readdir(outside)).toEqual(['a.txt']);
    expect(await readText(join(outside, 'a.txt'))).toBe('base\n');
    expect(await fsp.readFile(join(pair.repo, repoRel))).toEqual(baseCipher);
  },
);

test.skipIf(process.platform === 'win32')(
  'writeMergeResult never writes through a repo folder swapped for a symlink',
  async () => {
    const hooks = hookedFs();
    const pair = await tmpPair();
    const keys = makeKeys();
    const repoRel = await putCipher(pair.repo, keys, 'd/a.txt', 'base\n');
    const [repoDir, repoName] = repoRel.split('/');
    const { engine } = startEngine(pair, keys, { fs: hooks.fs });
    await engine.initialLoad();
    const outside = await tmpDir();
    const baseCipher = await fsp.readFile(join(pair.repo, repoRel));
    await fsp.writeFile(join(outside, repoName), baseCipher);
    const wsAbs = join(pair.ws, 'd', 'a.txt');
    // After the workspace write lands, the repo folder becomes a link to a copy holding the same ciphertext.
    hooks.after('rename', (p) => p === wsAbs, async () => {
      await fsp.rm(join(pair.repo, repoDir), { recursive: true });
      await fsp.symlink(outside, join(pair.repo, repoDir));
    });

    expect(await engine.writeMergeResult({ plainRel: 'd/a.txt', repoRel, baseCipher, text: MERGED })).toBe(
      'unsupported',
    );

    expect(hooks.fired()).toBe(true);
    expect(await fsp.readdir(outside)).toEqual([repoName]);
    expect(await fsp.readFile(join(outside, repoName))).toEqual(baseCipher);
    expect(await fsp.readFile(wsAbs)).toEqual(MERGED);
  },
);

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

test('settlePath refuses before it deletes when the repo changes after its check', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced({ fs: hooks.fs });
  // The check reads the repo file's header; git writes the file right after.
  hooks.after('open', (p) => p === repoAbs, () => putCipher(pair.repo, keys, 'a.txt', 'theirs\n').then(() => {}));

  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel, deleteWorkspace: true })).toBe('unsettled');

  expect(hooks.fired()).toBe(true);
  expect(await readText(wsAbs)).toBe('base\n');
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('theirs\n');
  expect(await conflictCopies(pair.ws)).toEqual([]);
  await engine.idle();
  expect(await conflictCopies(pair.ws)).toEqual([]);
});

test('settlePath hands a deleted path to forward even when the repo changes after the delete', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced({ fs: hooks.fs });
  // Git writes the repo file right after this job deleted the workspace file.
  hooks.after('unlink', (p) => p === wsAbs, () => putCipher(pair.repo, keys, 'a.txt', 'theirs\n').then(() => {}));

  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel, deleteWorkspace: true })).toBe('unsettled');

  expect(hooks.fired()).toBe(true);
  // forward dropped the record and queued the reverse, which brings git's text back.
  await engine.idle();
  expect(await readText(wsAbs)).toBe('theirs\n');
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('theirs\n');
  expect(recordOf(engine, 'a.txt')).toEqual({
    repoRel,
    plainHash: sha256hex(Buffer.from('theirs\n')),
    cipherNonce: await readCipherNonce(nodeFs, repoAbs),
  });
  expect(await conflictCopies(pair.ws)).toEqual([]);
  expect(engine.stats().conflicts).toBe(0);
});

test('settlePath refuses before forward when the repo changes after its check', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, repoAbs, wsAbs, engine } = await synced({ fs: hooks.fs });
  await fsp.writeFile(wsAbs, 'resolved\n');
  hooks.after('open', (p) => p === repoAbs, () => putCipher(pair.repo, keys, 'a.txt', 'theirs\n').then(() => {}));

  expect(await engine.settlePath({ plainRel: 'a.txt', repoRel })).toBe('unsettled');

  expect(hooks.fired()).toBe(true);
  expect(await readText(wsAbs)).toBe('resolved\n');
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('theirs\n');
  expect(await conflictCopies(pair.ws)).toEqual([]);
  expect(engine.stats().conflicts).toBe(0);
});

test.skipIf(process.platform === 'win32')(
  'settlePath never deletes through a workspace folder swapped for a symlink',
  async () => {
    const hooks = hookedFs();
    const pair = await tmpPair();
    const keys = makeKeys();
    const repoRel = await putCipher(pair.repo, keys, 'd/a.txt', 'base\n');
    const repoAbs = join(pair.repo, repoRel);
    const { engine } = startEngine(pair, keys, { fs: hooks.fs });
    await engine.initialLoad();
    const outside = await tmpDir();
    await fsp.writeFile(join(outside, 'a.txt'), 'base\n');
    hooks.after('open', (p) => p === repoAbs, async () => {
      await fsp.rm(join(pair.ws, 'd'), { recursive: true });
      await fsp.symlink(outside, join(pair.ws, 'd'));
    });

    expect(await engine.settlePath({ plainRel: 'd/a.txt', repoRel, deleteWorkspace: true })).toBe('unsettled');

    expect(hooks.fired()).toBe(true);
    expect(await readText(join(outside, 'a.txt'))).toBe('base\n');
    expect((await decryptAt(pair.repo, keys, 'd/a.txt')).text).toBe('base\n');
  },
);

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
  const { engine } = startEngine(pair, keys);
  // Wanted 7 first, then file items waiting for 9 and 3: neither insertion order is sorted.
  const data = encryptAs('y.txt', 'seven\n', { version: 7, key: randomBytes(32) });
  expect(engine.readGitObject(data, 'y.txt')).toEqual({ kind: 'missing-key', version: 7 });
  await putCipher(pair.repo, keys, 'x.txt', 'nine\n', { version: 9, key: randomBytes(32) });
  await putCipher(pair.repo, keys, 'z.txt', 'three\n', { version: 3, key: randomBytes(32) });
  await engine.initialLoad();

  expect(engine.pendingVersions()).toEqual([3, 7, 9]);
});
