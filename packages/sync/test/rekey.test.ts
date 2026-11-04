import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptFile, encryptPath } from '@sbuild/crypto';
import { LongJobInterruptedError, type RepoRekeyResult, type SyncEngine } from '../src/engine.js';
import { type SyncFs, nodeFs } from '../src/fs-util.js';
import { KeyRing } from '../src/keyring.js';
import {
  OTHER_PROJECT_ID,
  PROJECT_ID,
  type Pair,
  cleanupAll,
  decryptAt,
  faultyFs,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  startEngine,
  tmpDir,
  tmpPair,
} from './helpers.js';

afterEach(cleanupAll);

const MUTATING = new Set(['writeFile', 'rename', 'unlink', 'mkdir', 'rmdir']);

function result(overrides: Partial<RepoRekeyResult>): RepoRekeyResult {
  return {
    version: 2,
    rewritten: 0,
    current: 0,
    unavailable: 0,
    unavailableVersions: [],
    newer: 0,
    changed: 0,
    failed: 0,
    missingVersions: [],
    skipped: 0,
    ...overrides,
  };
}

/** The key rotation a heartbeat brings: a new version added and made active. */
async function rotate(engine: SyncEngine, version = 2): Promise<void> {
  await engine.addKey(version, randomBytes(32));
  engine.setActive(version);
}

/** Every file under the repo (including `.git`) with its bytes. */
async function repoBytes(pair: Pair): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  async function walk(rel: string): Promise<void> {
    for (const entry of await fsp.readdir(join(pair.repo, rel), { withFileTypes: true })) {
      const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile()) out.set(child, await fsp.readFile(join(pair.repo, child)));
    }
  }
  await walk('');
  return out;
}

/** Delays every repo `readFile` once enabled; `reached` resolves at the `at`-th delayed read. */
function slowRepoReads(repo: string, delayMs: number, at: number) {
  let enabled = false;
  let reads = 0;
  let notify!: () => void;
  const reached = new Promise<void>((resolve) => (notify = resolve));
  const readFile = (async (...args: unknown[]) => {
    if (enabled && typeof args[0] === 'string' && args[0].startsWith(repo)) {
      reads++;
      if (reads === at) notify();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return (nodeFs.readFile as (...a: unknown[]) => Promise<unknown>)(...args);
  }) as SyncFs['readFile'];
  return {
    fs: { ...nodeFs, readFile } as SyncFs,
    enable: () => (enabled = true),
    reached,
    reads: () => reads,
  };
}

test('older files are rewritten with the active version, paths and contents unchanged, the workspace untouched', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const files: Record<string, string> = { 'a.txt': 'a\n', 'dir/b.txt': 'b\n', 'dir/sub/c.txt': 'c\n' };
  for (const [rel, text] of Object.entries(files)) await putCipher(pair.repo, keys, rel, text);
  const ffs = faultyFs();
  const { engine, issues } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  await rotate(engine);
  await putCipher(pair.repo, keys, 'd.txt', 'd\n');
  engine.enqueueRepo(encryptPath(keys.nameKey, 'd.txt'));
  await engine.idle();
  const paths = await listTree(pair.repo);
  const workspaceWrites = engine.stats().workspaceWrites;
  ffs.calls.length = 0;

  expect(await engine.rekeyRepo()).toEqual(result({ rewritten: 3, current: 1 }));

  expect(await listTree(pair.repo)).toEqual(paths);
  for (const [rel, text] of Object.entries({ ...files, 'd.txt': 'd\n' })) {
    expect(await decryptAt(pair.repo, keys, rel)).toEqual({ text, version: 2 });
  }
  expect(engine.stats().workspaceWrites).toBe(workspaceWrites);
  expect(ffs.calls.filter((c) => MUTATING.has(c.method) && c.paths.some((p) => p.startsWith(pair.ws)))).toEqual([]);
  expect(issues).toEqual([]);

  expect(await engine.rekeyRepo()).toEqual(result({ current: 4 }));
});

test('after a rekey, a full rescan and the watcher events for the rewritten files write nothing', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (const rel of ['a.txt', 'dir/b.txt', 'dir/c.txt']) await putCipher(pair.repo, keys, rel, `${rel}\n`);
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await rotate(engine);
  const before = engine.stats();

  const rekeyed = await engine.rekeyRepo();
  expect(rekeyed.rewritten).toBe(3);
  for (const repoRel of await listTree(pair.repo)) engine.enqueueRepo(repoRel);
  await engine.idle();
  await engine.fullRescan();

  expect(engine.stats()).toEqual({ ...before, repoWrites: before.repoWrites + 3 });
  expect(issues).toEqual([]);
});

test('a workspace edit not yet synced reaches the repo with the next rescan', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'a.txt', 'original\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await rotate(engine);
  await putPlain(pair.ws, 'a.txt', 'edited\n');

  expect((await engine.rekeyRepo()).rewritten).toBe(1);
  expect(await decryptAt(pair.repo, keys, 'a.txt')).toEqual({ text: 'original\n', version: 2 });
  await engine.fullRescan();

  expect(await decryptAt(pair.repo, keys, 'a.txt')).toEqual({ text: 'edited\n', version: 2 });
  expect(engine.stats().conflicts).toBe(0);
  expect(issues).toEqual([]);
});

test('plaintext, foreign, tampered, misnamed and keyless files fail and stay as they are', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'ok.txt', 'ok\n');
  const plain = encryptPath(keys.nameKey, 'plain.txt');
  await fsp.writeFile(join(pair.repo, plain), 'plain text that is clearly long enough to be parsed as a header\n');
  const foreign = encryptPath(keys.nameKey, 'foreign.txt');
  await fsp.writeFile(
    join(pair.repo, foreign),
    encryptFile({ key: keys.get(1)!, projectId: OTHER_PROJECT_ID, dekVersion: 1, relPath: 'foreign.txt', plaintext: Buffer.from('x') }),
  );
  const tampered = await putCipher(pair.repo, keys, 'tampered.txt', 'tampered\n');
  const bytes = await fsp.readFile(join(pair.repo, tampered));
  bytes[bytes.length - 1] ^= 1;
  await fsp.writeFile(join(pair.repo, tampered), bytes);
  await fsp.writeFile(
    join(pair.repo, 'README.md'),
    encryptFile({ key: keys.get(1)!, projectId: PROJECT_ID, dekVersion: 1, relPath: 'README.md', plaintext: Buffer.from('x') }),
  );
  const keyless = await putCipher(pair.repo, keys, 'keyless.txt', 'keyless\n', { version: 2, key: randomBytes(32) });
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await rotate(engine, 3);
  const before = await repoBytes(pair);
  issues.length = 0;

  expect(await engine.rekeyRepo()).toEqual(
    result({ version: 3, rewritten: 1, failed: 5, missingVersions: [2] }),
  );

  const after = await repoBytes(pair);
  for (const rel of [plain, foreign, tampered, 'README.md', keyless]) expect(after.get(rel)).toEqual(before.get(rel));
  expect(await decryptAt(pair.repo, keys, 'ok.txt')).toEqual({ text: 'ok\n', version: 3 });
  expect(issues).toHaveLength(4);
  expect(issues).toEqual(
    expect.arrayContaining([
      { code: 'NOT_ENCRYPTED', repoRel: plain },
      { code: 'WRONG_PROJECT', repoRel: foreign },
      { code: 'TAMPERED', repoRel: tampered },
      { code: 'MALFORMED_NAME', repoRel: 'README.md' },
    ]),
  );
});

test('files of a version marked unavailable are counted with their version and left alone', async () => {
  const pair = await tmpPair();
  const keys = new KeyRing(randomBytes(32), { version: 2, key: randomBytes(32) });
  const v1 = { version: 1, key: randomBytes(32) };
  await putCipher(pair.repo, keys, 'a.txt', 'a\n', v1);
  await putCipher(pair.repo, keys, 'b/c.txt', 'c\n', v1);
  await putCipher(pair.repo, keys, 'new.txt', 'new\n');
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  await engine.markUnavailable(1);
  const before = await repoBytes(pair);

  expect(await engine.rekeyRepo()).toEqual(result({ current: 1, unavailable: 2, unavailableVersions: [1] }));
  expect(await repoBytes(pair)).toEqual(before);
});

test('a file of a newer version than the active one is never rewritten', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'old.txt', 'old\n');
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  await rotate(engine);
  await engine.addKey(3, randomBytes(32));
  const newer = await putCipher(pair.repo, keys, 'newer.txt', 'newer\n', 3);
  const before = await fsp.readFile(join(pair.repo, newer));

  expect(await engine.rekeyRepo()).toEqual(result({ rewritten: 1, newer: 1 }));
  expect(await fsp.readFile(join(pair.repo, newer))).toEqual(before);
  expect(await decryptAt(pair.repo, keys, 'newer.txt')).toEqual({ text: 'newer\n', version: 3 });
});

test('a file changed between the read and the write is not overwritten', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'a.txt', 'a\n');
  const target = join(pair.repo, repoRel);
  const replacement = encryptFile({
    key: keys.get(1)!,
    projectId: PROJECT_ID,
    dekVersion: 1,
    relPath: 'a.txt',
    plaintext: Buffer.from('pulled by git\n'),
  });
  let armed = false;
  const readFile = (async (...args: unknown[]) => {
    const data = await (nodeFs.readFile as (...a: unknown[]) => Promise<unknown>)(...args);
    if (armed && args[0] === target) {
      armed = false;
      await fsp.writeFile(target, replacement);
    }
    return data;
  }) as SyncFs['readFile'];
  const { engine } = startEngine(pair, keys, { fs: { ...nodeFs, readFile } });
  await engine.initialLoad();
  await rotate(engine);
  armed = true;

  expect(await engine.rekeyRepo()).toEqual(result({ changed: 1 }));
  expect(await fsp.readFile(target)).toEqual(replacement);
});

test('.git and .sbtmp- entries are neither counted nor written', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'dir/a.txt', 'a\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await rotate(engine);
  const dir = (await listTree(pair.repo))[0].split('/')[0];
  await putPlain(pair.repo, '.git/objects/ab/cdef', 'git object');
  await putPlain(pair.repo, '.sbtmp-0011223344556677', 'partial');
  await putPlain(pair.repo, `${dir}/.sbtmp-8899aabbccddeeff`, 'partial');
  const before = await repoBytes(pair);

  expect(await engine.rekeyRepo()).toEqual(result({ rewritten: 1 }));
  const after = await repoBytes(pair);
  for (const rel of ['.git/HEAD', '.git/objects/ab/cdef', '.sbtmp-0011223344556677', `${dir}/.sbtmp-8899aabbccddeeff`]) {
    expect(after.get(rel)).toEqual(before.get(rel));
  }
  expect(issues).toEqual([]);
});

test('with a zeroed active key the rekey stops the engine and writes nothing', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'a.txt', 'a\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await rotate(engine);
  const before = await repoBytes(pair);
  keys.active.key.fill(0);

  await expect(engine.rekeyRepo()).rejects.toThrow();
  expect(await repoBytes(pair)).toEqual(before);
  expect(engine.stats().repoWrites).toBe(0);
  expect(engine.stopped()).toBe(true);
  expect(issues).toEqual([{ code: 'KEYS_DISPOSED' }]);
});

test.skipIf(process.platform === 'win32')('symlinks are skipped and a linked folder is never entered', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'a.txt', 'a\n');
  const outside = await tmpDir();
  const outsideRel = await putCipher(outside, keys, 'b.txt', 'b\n');
  const outsideBytes = await fsp.readFile(join(outside, outsideRel));
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  await rotate(engine);
  await fsp.symlink(outside, join(pair.repo, 'linked-dir'));
  await fsp.symlink(join(outside, outsideRel), join(pair.repo, 'linked-file'));

  expect(await engine.rekeyRepo()).toEqual(result({ rewritten: 1, skipped: 2 }));
  expect(await fsp.readFile(join(outside, outsideRel))).toEqual(outsideBytes);
});

test('interruptLong ends a running rekey at the next file; the queued save and the rescan finish quickly', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const names = Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`);
  for (const name of names) await putCipher(pair.repo, keys, name, `${name}\n`);
  const slow = slowRepoReads(pair.repo, 40, 5);
  const { engine, issues } = startEngine(pair, keys, { fs: slow.fs });
  await engine.initialLoad();
  await rotate(engine);
  slow.enable();

  const outcome = engine.rekeyRepo().then(
    () => 'resolved',
    (err: unknown) => err,
  );
  await slow.reached;
  await putPlain(pair.ws, 'f00.txt', 'edited\n');
  engine.enqueueWorkspace('f00.txt');
  engine.interruptLong();

  expect(await outcome).toBeInstanceOf(LongJobInterruptedError);
  const rewritten = engine.stats().repoWrites;
  expect(rewritten).toBeGreaterThan(0);
  expect(rewritten).toBeLessThan(30);
  const reads = slow.reads();
  await engine.fullRescan();
  await engine.idle();
  expect(slow.reads() - reads).toBeLessThanOrEqual(1);

  expect(await decryptAt(pair.repo, keys, 'f00.txt')).toEqual({ text: 'edited\n', version: 2 });
  let upgraded = 0;
  for (const name of names.slice(1)) {
    const { text, version } = await decryptAt(pair.repo, keys, name);
    expect(text).toBe(`${name}\n`);
    expect([1, 2]).toContain(version);
    if (version === 2) upgraded++;
  }
  // The walk goes in encrypted-name order, so f00 may or may not be among the files the rekey rewrote.
  expect(upgraded).toBeLessThanOrEqual(rewritten);
  expect(upgraded).toBeGreaterThanOrEqual(rewritten - 1);
  expect(engine.stats().conflicts).toBe(0);
  expect(issues).toEqual([]);
});

test('after interruptLong, long jobs are refused at once while ordinary syncing goes on', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'a.txt', 'a\n');
  const source = await tmpDir();
  await putPlain(source, 'b.txt', 'b\n');
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  await rotate(engine);
  engine.interruptLong();

  await expect(engine.rekeyRepo()).rejects.toBeInstanceOf(LongJobInterruptedError);
  await expect(engine.importFrom(source)).rejects.toBeInstanceOf(LongJobInterruptedError);
  expect(await decryptAt(pair.repo, keys, 'a.txt')).toEqual({ text: 'a\n', version: 1 });

  await putPlain(pair.ws, 'c.txt', 'c\n');
  engine.enqueueWorkspace('c.txt');
  await engine.idle();
  expect(await decryptAt(pair.repo, keys, 'c.txt')).toEqual({ text: 'c\n', version: 2 });
  await putPlain(pair.ws, 'd.txt', 'd\n');
  await engine.fullRescan();
  expect(await decryptAt(pair.repo, keys, 'd.txt')).toEqual({ text: 'd\n', version: 2 });
});

test('addKey and markUnavailable return during a long job without waiting for it', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const ffs = faultyFs([{ method: 'readFile', match: (p) => p.startsWith(pair.repo), times: 1, hold: true }]);
  const { engine } = startEngine(pair, keys, { fs: ffs.fs });
  await engine.initialLoad();
  await putCipher(pair.repo, keys, 'a.txt', 'a\n');
  await rotate(engine);

  let settled = false;
  const rekey = engine.rekeyRepo().finally(() => (settled = true));
  await ffs.held;
  await engine.addKey(3, randomBytes(32));
  await engine.markUnavailable(4);
  expect(settled).toBe(false);

  ffs.release();
  expect((await rekey).rewritten).toBe(1);
  expect(await decryptAt(pair.repo, keys, 'a.txt')).toEqual({ text: 'a\n', version: 2 });
});
