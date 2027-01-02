import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { decryptPath, encryptFile, encryptPath } from '@sbuild/crypto';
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
  readText,
  startEngine,
  tmpDir,
  tmpPair,
} from './helpers.js';

afterEach(cleanupAll);

const MUTATING = new Set(['writeFile', 'rename', 'link', 'unlink', 'mkdir', 'rmdir']);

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

type GatedMethod = 'readFile' | 'readdir' | 'lstat';

/** Once armed, holds the next call of `method` on a matching path until released. */
function gatedFs() {
  let armed: { method: GatedMethod; match: (p: string) => boolean; held: () => void; gate: Promise<void> } | undefined;
  const wrap = (method: GatedMethod) =>
    (async (...args: unknown[]) => {
      const a = armed;
      if (a !== undefined && a.method === method && typeof args[0] === 'string' && a.match(args[0])) {
        armed = undefined;
        a.held();
        await a.gate;
      }
      return (nodeFs[method] as (...x: unknown[]) => Promise<unknown>)(...args);
    }) as never;
  return {
    fs: { ...nodeFs, readFile: wrap('readFile'), readdir: wrap('readdir'), lstat: wrap('lstat') } as SyncFs,
    arm(method: GatedMethod, match: (p: string) => boolean) {
      let held!: () => void;
      let release!: () => void;
      const heldPromise = new Promise<void>((resolve) => (held = resolve));
      armed = { method, match, held, gate: new Promise<void>((resolve) => (release = resolve)) };
      return { held: heldPromise, release };
    },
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

test('a format-2 file fails as UNSUPPORTED_VERSION and stays as it is', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'next.txt', 'written by a newer client\n');
  const bytes = await fsp.readFile(join(pair.repo, repoRel));
  bytes[4] = 2;
  await fsp.writeFile(join(pair.repo, repoRel), bytes);
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await rotate(engine, 3);
  issues.length = 0;

  expect(await engine.rekeyRepo()).toEqual(result({ version: 3, failed: 1 }));

  expect(await fsp.readFile(join(pair.repo, repoRel))).toEqual(bytes);
  expect(issues).toEqual([{ code: 'UNSUPPORTED_VERSION', repoRel }]);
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
  // The walk follows readdir order, which stays the same while the folder is unchanged; its last file is never reached.
  const order = (await fsp.readdir(pair.repo)).filter((name) => name !== '.git');
  const edited = decryptPath(keys.nameKey, order.at(-1)!);
  slow.enable();

  const outcome = engine.rekeyRepo().then(
    () => 'resolved',
    (err: unknown) => err,
  );
  await slow.reached;
  await putPlain(pair.ws, edited, 'edited\n');
  engine.enqueueWorkspace(edited);
  engine.interruptLong();

  expect(await outcome).toBeInstanceOf(LongJobInterruptedError);
  const rewritten = engine.stats().repoWrites;
  expect(rewritten).toBeGreaterThan(0);
  expect(rewritten).toBeLessThan(30);
  const reads = slow.reads();
  await engine.fullRescan();
  await engine.idle();
  expect(slow.reads() - reads).toBeLessThanOrEqual(1);

  expect(await decryptAt(pair.repo, keys, edited)).toEqual({ text: 'edited\n', version: 2 });
  let upgraded = 0;
  for (const name of names.filter((n) => n !== edited)) {
    const { text, version } = await decryptAt(pair.repo, keys, name);
    expect(text).toBe(`${name}\n`);
    expect([1, 2]).toContain(version);
    if (version === 2) upgraded++;
  }
  expect(upgraded).toBe(rewritten);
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

test('files whose name decrypts to a .git or .sbtmp- path are skipped, not rewritten', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const gitConfig = await putCipher(pair.repo, keys, '.git/config', '[core]\n');
  const temp = await putCipher(pair.repo, keys, 'sub/.sbtmp-0011223344556677', 'partial\n');
  await putCipher(pair.repo, keys, 'sub/ok.txt', 'ok\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await rotate(engine);
  const before = await repoBytes(pair);

  expect(await engine.rekeyRepo()).toEqual(result({ rewritten: 1, skipped: 2 }));
  const after = await repoBytes(pair);
  expect(after.get(gitConfig)).toEqual(before.get(gitConfig));
  expect(after.get(temp)).toEqual(before.get(temp));
  expect(await decryptAt(pair.repo, keys, 'sub/ok.txt')).toEqual({ text: 'ok\n', version: 2 });
  expect(issues).toEqual([]);
});

test('a file deleted between the listing and the read counts as changed, without retries', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const target = join(pair.repo, await putCipher(pair.repo, keys, 'gone.txt', 'gone\n'));
  await putCipher(pair.repo, keys, 'ok.txt', 'ok\n');
  let armed = false;
  let reads = 0;
  const readFile = (async (...args: unknown[]) => {
    if (armed && args[0] === target && reads++ === 0) await fsp.unlink(target);
    return (nodeFs.readFile as (...a: unknown[]) => Promise<unknown>)(...args);
  }) as SyncFs['readFile'];
  const { engine, issues } = startEngine(pair, keys, { fs: { ...nodeFs, readFile } });
  await engine.initialLoad();
  await rotate(engine);
  armed = true;

  expect(await engine.rekeyRepo()).toEqual(result({ rewritten: 1, changed: 1 }));
  expect(reads).toBe(1);
  expect(existsSync(target)).toBe(false);
  expect(issues).toEqual([]);
});

test('an entry that cannot be inspected counts as failed with IO_ERROR and the rekey goes on', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const broken = await putCipher(pair.repo, keys, 'broken.txt', 'broken\n');
  await putCipher(pair.repo, keys, 'ok.txt', 'ok\n');
  let armed = false;
  const lstat = (async (...args: unknown[]) => {
    if (armed && args[0] === join(pair.repo, broken)) {
      throw Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' });
    }
    return (nodeFs.lstat as (...a: unknown[]) => Promise<unknown>)(...args);
  }) as SyncFs['lstat'];
  const { engine, issues } = startEngine(pair, keys, { fs: { ...nodeFs, lstat }, retryDelaysMs: [1] });
  await engine.initialLoad();
  await rotate(engine);
  armed = true;

  expect(await engine.rekeyRepo()).toEqual(result({ rewritten: 1, failed: 1 }));
  expect(issues).toEqual([{ code: 'IO_ERROR', repoRel: broken }]);
});

test('a key added during a long job completes its pending files after the job', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const key2 = randomBytes(32);
  await putCipher(pair.repo, keys, 'later.txt', 'later\n', { version: 2, key: key2 });
  const gated = gatedFs();
  const { engine } = startEngine(pair, keys, { fs: gated.fs });
  await engine.initialLoad();
  expect(engine.pendingVersions()).toEqual([2]);

  const gate = gated.arm('readdir', (p) => p === pair.repo);
  const rekey = engine.rekeyRepo();
  await gate.held;
  await engine.addKey(2, Buffer.from(key2));
  expect(existsSync(join(pair.ws, 'later.txt'))).toBe(false);
  gate.release();

  expect(await rekey).toEqual(result({ version: 1, newer: 1 }));
  await engine.idle();
  expect(await readText(join(pair.ws, 'later.txt'))).toBe('later\n');
  expect(engine.pendingVersions()).toEqual([]);
});

test('after a long job finishes, is interrupted or is refused, addKey waits for the queue again', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const gated = gatedFs();
  const { engine } = startEngine(pair, keys, { fs: gated.fs });
  await engine.initialLoad();
  await putCipher(pair.repo, keys, 'a.txt', 'a\n');
  await rotate(engine);

  async function addKeyWaitsForQueue(version: number): Promise<void> {
    const rel = `w${version}.txt`;
    await putPlain(pair.ws, rel, 'w\n');
    const gate = gated.arm('readFile', (p) => p === join(pair.ws, rel));
    engine.enqueueWorkspace(rel);
    await gate.held;
    let returned = false;
    const added = engine.addKey(version, randomBytes(32)).then(() => (returned = true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(returned).toBe(false);
    gate.release();
    await added;
  }

  expect((await engine.rekeyRepo()).rewritten).toBe(1);
  await addKeyWaitsForQueue(3);

  const gate = gated.arm('readdir', (p) => p === pair.repo);
  const interrupted = engine.rekeyRepo().then(
    () => 'resolved',
    (err: unknown) => err,
  );
  await gate.held;
  engine.interruptLong();
  gate.release();
  expect(await interrupted).toBeInstanceOf(LongJobInterruptedError);
  await addKeyWaitsForQueue(4);

  await expect(engine.rekeyRepo()).rejects.toBeInstanceOf(LongJobInterruptedError);
  await addKeyWaitsForQueue(5);
});

test.each(['readdir', 'readFile'] as const)(
  'interruptLong stops a walk that meets only folders and current files (held on %s)',
  async (method) => {
    const pair = await tmpPair();
    const keys = makeKeys();
    for (let i = 0; i < 10; i++) await putCipher(pair.repo, keys, `d${i}/sub/f.txt`, `${i}\n`);
    const gated = gatedFs();
    const { engine } = startEngine(pair, keys, { fs: gated.fs });
    await engine.initialLoad();

    const gate = gated.arm(method, (p) => p.startsWith(pair.repo) && p !== pair.repo);
    const outcome = engine.rekeyRepo().then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await gate.held;
    engine.interruptLong();
    gate.release();

    expect(await outcome).toBeInstanceOf(LongJobInterruptedError);
    expect(engine.stats().repoWrites).toBe(0);
  },
);

// ---- A flush cuts a long job short (session-end design 5.2) ---------------------------------

test('a running rekey ends at the next file, a queued one never starts, and one asked for after the cut runs', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (let i = 0; i < 10; i++) await putCipher(pair.repo, keys, `f${i}.txt`, `${i}\n`);
  const gated = gatedFs();
  const { engine, issues } = startEngine(pair, keys, { fs: gated.fs });
  await engine.initialLoad();
  await rotate(engine);
  await putPlain(pair.ws, 'f9.txt', 'edited\n');
  const gate = gated.arm('readFile', (p) => p.startsWith(pair.repo));
  const caught = (err: unknown) => err;
  const running = engine.rekeyRepo().catch(caught);
  const queued = engine.rekeyRepo().catch(caught);
  await gate.held;

  const flush = engine.flushWorkspace({ timeoutMs: 20_000 });
  const asked = engine.rekeyRepo();
  gate.release();

  expect(await running).toBeInstanceOf(LongJobInterruptedError);
  expect(await queued).toBeInstanceOf(LongJobInterruptedError);
  expect(await flush).toEqual({ files: [], deleted: [], complete: true });
  const { rewritten, current } = await asked;
  // The cut left most of the files for it: at most the one in hand, and the flush's, had the new version already.
  expect(rewritten).toBeGreaterThanOrEqual(8);
  expect(rewritten + current).toBe(10);
  expect(await decryptAt(pair.repo, keys, 'f9.txt')).toEqual({ text: 'edited\n', version: 2 });
  expect(issues).toEqual([]);
});
