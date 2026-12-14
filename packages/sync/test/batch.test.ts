import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptPath, parseHeader } from '@sbuild/crypto';
import type { SyncEngine, SyncEngineOptions } from '../src/engine.js';
import type { SyncFs } from '../src/fs-util.js';
import type { KeyRing } from '../src/keyring.js';
import type { RepoWrite } from '../src/repo-writer.js';
import {
  type Pair,
  ScriptedWriter,
  cleanupAll,
  decryptAt,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  readOnlyRepoFs,
  startEngine,
  tmpDir,
  tmpPair,
} from './helpers.js';

afterEach(cleanupAll);

const BATCH = { maxOps: 64, maxBytes: 32 * 1024 * 1024 };

function batchedEngine(pair: Pair, keys: KeyRing, overrides: Partial<SyncEngineOptions> = {}) {
  const writer = new ScriptedWriter(pair.repo);
  const started = startEngine(pair, keys, {
    fs: readOnlyRepoFs(pair.repo),
    repoWriter: writer,
    retryDelaysMs: [0, 0, 0],
    batch: BATCH,
    ...overrides,
  });
  return { ...started, writer };
}

/** The engine's private record for `plainRel`. */
function recordOf(engine: SyncEngine, plainRel: string) {
  type Entry = { repoRel: string; plainHash: string; cipherNonce: string };
  return (engine as unknown as { state: Map<string, Entry> }).state.get(plainRel);
}

const sizes = (writer: ScriptedWriter) => writer.calls.map((call) => call.length);
const putsTo = (writer: ScriptedWriter, repoRel: string) => writer.writes.filter((w) => w.op === 'put' && w.repoRel === repoRel);
const nonceOfPut = (w: RepoWrite) => (w.op === 'put' ? parseHeader(w.data).nonce.toString('hex') : undefined);

test('a full rescan of 600 new files sends ten batches of at most 64', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = batchedEngine(pair, keys);
  await engine.initialLoad();
  for (let i = 0; i < 600; i++) await putPlain(pair.ws, `f${i}.txt`, `${i}\n`);

  await engine.fullRescan();

  expect(sizes(writer)).toEqual([...Array<number>(9).fill(64), 24]);
  expect(engine.stats().repoWrites).toBe(600);
  expect(await listTree(pair.repo)).toHaveLength(600);
  expect((await decryptAt(pair.repo, keys, 'f599.txt')).text).toBe('599\n');
  expect(issues).toEqual([]);
}, 60_000);

test('a batch is sent once its outbox bytes reach maxBytes', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  // 1000 bytes of plaintext are 1053 bytes in the outbox: three reach 3000.
  const { engine, writer, issues } = batchedEngine(pair, keys, { batch: { maxOps: 64, maxBytes: 3000 } });
  await engine.initialLoad();
  for (let i = 0; i < 7; i++) await putPlain(pair.ws, `f${i}.txt`, 'x'.repeat(1000));

  await engine.fullRescan();

  expect(sizes(writer)).toEqual([3, 3, 1]);
  expect(engine.stats().repoWrites).toBe(7);
  expect(issues).toEqual([]);
});

test('a batch is sent before a path in it is read again', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = batchedEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, '.gitignore', 'build/\n');
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await putPlain(pair.ws, name, `${name}\n`);

  await engine.fullRescan();

  // The .gitignore goes alone (the rules change) and makes the rescan walk the workspace again. The second walk reads
  // a.txt while the three writes still wait in the batch: the batch goes first, as one call, and each file is written
  // once. Unbatched, each write would be its own call; read without the batch sent, each would be written twice.
  const gitignore = encryptPath(keys.nameKey, '.gitignore');
  const files = ['a.txt', 'b.txt', 'c.txt'].map((name) => encryptPath(keys.nameKey, name));
  expect(writer.calls.map((call) => call.map((w) => w.repoRel))).toEqual([[gitignore], files]);
  for (const [i, name] of ['a.txt', 'b.txt', 'c.txt'].entries()) {
    expect(recordOf(engine, name)?.cipherNonce).toBe(nonceOfPut(putsTo(writer, files[i])[0]));
  }
  expect(engine.stats().repoWrites).toBe(4);
  expect(issues).toEqual([]);
});

test('records change only when the batch result arrives', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = batchedEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  await putPlain(pair.ws, 'b.txt', 'b\n');
  writer.hold();

  const rescan = engine.fullRescan();
  await writer.held;

  expect(sizes(writer)).toEqual([2]);
  expect(recordOf(engine, 'a.txt')).toBeUndefined();
  expect(recordOf(engine, 'b.txt')).toBeUndefined();
  expect(engine.stats().repoWrites).toBe(0);

  writer.release();
  await rescan;

  for (const rel of ['a.txt', 'b.txt']) {
    const repoRel = encryptPath(keys.nameKey, rel);
    expect(recordOf(engine, rel)?.cipherNonce).toBe(nonceOfPut(putsTo(writer, repoRel)[0]));
  }
  expect(engine.stats().repoWrites).toBe(2);
  expect(issues).toEqual([]);
});

test('a failed write in a batch requeues its path', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = batchedEngine(pair, keys);
  await engine.initialLoad();
  for (const rel of ['a.txt', 'b.txt', 'c.txt']) await putPlain(pair.ws, rel, `${rel}\n`);
  const [a, b, c] = ['a.txt', 'b.txt', 'c.txt'].map((rel) => encryptPath(keys.nameKey, rel));
  writer.nextFor(b, { kind: 'failed' });
  // Unanswered: the host may still apply it. Remembered (M7 Task 4), and the path is requeued too.
  writer.nextFor(c, { kind: 'unanswered' });

  await engine.fullRescan();
  await engine.idle();

  // The batch, then one write each for the two requeued paths (a normal job: not batched).
  expect(sizes(writer)).toEqual([3, 1, 1]);
  expect(putsTo(writer, a)).toHaveLength(1);
  expect(putsTo(writer, b)).toHaveLength(2);
  expect(putsTo(writer, c)).toHaveLength(2);
  for (const rel of ['a.txt', 'b.txt', 'c.txt']) expect((await decryptAt(pair.repo, keys, rel)).text).toBe(`${rel}\n`);
  expect(engine.stats().repoWrites).toBe(3);
  expect(issues).toEqual([]);
});

test('normal saves are not batched', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = batchedEngine(pair, keys);
  await engine.initialLoad();

  for (const rel of ['a.txt', 'b.txt', 'c.txt']) {
    await putPlain(pair.ws, rel, `${rel}\n`);
    engine.enqueueWorkspace(rel);
  }
  await engine.idle();

  expect(sizes(writer)).toEqual([1, 1, 1]);
  expect(engine.stats().repoWrites).toBe(3);
  expect(issues).toEqual([]);
});

test('a rekey sends its rewrites in batches and counts each result when it arrives', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (let i = 0; i < 5; i++) await putCipher(pair.repo, keys, `r${i}.txt`, `${i}\n`);
  const { engine, writer, issues } = batchedEngine(pair, keys, { batch: { maxOps: 3, maxBytes: BATCH.maxBytes } });
  await engine.initialLoad();
  const rel = (i: number) => encryptPath(keys.nameKey, `r${i}.txt`);
  writer.nextFor(rel(1), { kind: 'failed' });
  writer.nextFor(rel(2), { kind: 'changed' });
  await engine.addKey(2, randomBytes(32));
  engine.setActive(2);

  const result = await engine.rekeyRepo();

  expect(sizes(writer)).toEqual([3, 2]);
  expect(result).toMatchObject({ version: 2, rewritten: 3, changed: 1, failed: 1 });
  expect(issues).toEqual([{ code: 'IO_ERROR', repoRel: rel(1) }]);
  expect(engine.stats().repoWrites).toBe(3);
  const version = async (i: number) => parseHeader(await fsp.readFile(join(pair.repo, rel(i)))).dekVersion;
  expect(await Promise.all([0, 1, 2, 3, 4].map(version))).toEqual([2, 1, 1, 2, 2]);
  expect(recordOf(engine, 'r0.txt')?.cipherNonce).toBe(nonceOfPut(putsTo(writer, rel(0))[0]));
});

test('an import sends its writes in batches although its copy raises a workspace event per file', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const source = await tmpDir();
  for (let i = 0; i < 200; i++) await putPlain(source, `d${i % 4}/f${i}.txt`, `${i}\n`);
  // The editor's file watcher: an event for each file the import copies into the workspace (its rename into place),
  // delivered while the copy still runs. Those jobs wait behind the import in the engine queue (M7 R5).
  let watched: SyncEngine | undefined;
  const base = readOnlyRepoFs(pair.repo);
  const fs: SyncFs = {
    ...base,
    rename: (async (from: string, to: string) => {
      await base.rename(from, to);
      const rel = relative(pair.ws, to);
      if (!rel.startsWith('..')) setImmediate(() => watched?.enqueueWorkspace(rel.split(sep).join('/')));
    }) as SyncFs['rename'],
  };
  const { engine, writer, issues } = batchedEngine(pair, keys, { fs });
  watched = engine;
  await engine.initialLoad();

  expect(await engine.importFrom(source)).toMatchObject({ files: 200, skipped: 0 });
  await engine.idle();

  // Four folders and 200 files, 64 at a time. Sent one by one, the 200 puts would be 200 calls (4.1-4.5 times the
  // direct write in spike S6). `repoWrites` counts files only.
  expect(sizes(writer)).toEqual([64, 64, 64, 12]);
  expect(writer.writes.filter((w) => w.op === 'mkdir')).toHaveLength(4);
  expect(engine.stats().repoWrites).toBe(200);
  expect(await listTree(pair.repo)).toHaveLength(200);
  expect((await decryptAt(pair.repo, keys, 'd3/f199.txt')).text).toBe('199\n');
  expect(issues).toEqual([]);
}, 60_000);
