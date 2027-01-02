import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { decryptPath, encryptPath, parseHeader } from '@sbuild/crypto';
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

test('a full rescan sends a folder replaced by a file as its removals and then the file, among batched writes', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (const rel of ['k/a.txt', 'k/sub/b.txt', 'z.txt']) await putCipher(pair.repo, keys, rel, `${rel}\n`);
  const { engine, writer, issues } = batchedEngine(pair, keys);
  await engine.initialLoad();
  await fsp.rm(join(pair.ws, 'k'), { recursive: true });
  await putPlain(pair.ws, 'k', 'now a file\n');
  for (const rel of ['a.txt', 'm.txt']) await putPlain(pair.ws, rel, `${rel}\n`);

  await engine.fullRescan();
  await engine.idle();

  expect(issues).toEqual([]);
  expect(await listTree(pair.ws)).toEqual(['a.txt', 'k', 'm.txt', 'z.txt']);
  expect(await listTree(pair.repo)).toHaveLength(4);
  expect((await decryptAt(pair.repo, keys, 'k')).text).toBe('now a file\n');
  const k = encryptPath(keys.nameKey, 'k');
  const below = writer.writes.filter((w) => w.repoRel === k || w.repoRel.startsWith(`${k}/`));
  expect(below.filter((w) => w.op === 'remove')).toHaveLength(2);
  expect(below.at(-1)).toMatchObject({ op: 'put', repoRel: k, expect: { kind: 'absent' } });
  expect(recordOf(engine, 'k')?.cipherNonce).toBe(nonceOfPut(putsTo(writer, k)[0]));
  // A second look finds both sides in agreement.
  const sent = writer.writes.length;
  await engine.fullRescan();
  expect(writer.writes).toHaveLength(sent);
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

test('a single save is one call', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = batchedEngine(pair, keys);
  await engine.initialLoad();

  for (const rel of ['a.txt', 'b.txt', 'c.txt']) {
    await putPlain(pair.ws, rel, `${rel}\n`);
    engine.enqueueWorkspace(rel);
    await engine.idle();
  }

  expect(sizes(writer)).toEqual([1, 1, 1]);
  expect(engine.stats().repoWrites).toBe(3);
  expect(issues).toEqual([]);
});

// ---- Saves that wait behind a slow write (session-end design 5.4) ---------------------------

/** An engine whose first write, `first.txt`, waits for `writer.release()`: what is queued meanwhile waits behind it. */
async function behind(files: Record<string, string>, overrides: Partial<SyncEngineOptions> = {}, fsOf?: (repo: string) => SyncFs) {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (const [rel, text] of Object.entries(files)) await putCipher(pair.repo, keys, rel, text);
  // A slow disk must not end a batch early.
  const started = batchedEngine(pair, keys, { clock: () => 0, ...(fsOf === undefined ? {} : { fs: fsOf(pair.repo) }), ...overrides });
  const { engine, writer } = started;
  await engine.initialLoad();
  await putPlain(pair.ws, 'first.txt', 'first\n');
  writer.hold();
  engine.enqueueWorkspace('first.txt');
  await writer.held;
  const save = async (rel: string, text: string) => {
    await putPlain(pair.ws, rel, text);
    engine.enqueueWorkspace(rel);
  };
  const remove = async (rel: string) => {
    await fsp.rm(join(pair.ws, rel), { recursive: true });
    engine.enqueueWorkspace(rel);
  };
  const go = async () => {
    writer.release();
    await engine.idle();
  };
  const ops = () => writer.calls.slice(1).map((call) => call.map((w) => `${w.op} ${decryptPath(keys.nameKey, w.repoRel)}`));
  return { ...started, pair, keys, save, remove, go, ops };
}

const behindWith = (fsOf: (repo: string) => SyncFs, files: Record<string, string>) => behind(files, {}, fsOf);

/** A base fs that runs `hook` once, before the workspace file `rel` is read. */
function onRead(rel: string, hook: () => Promise<void> | void): (repo: string) => SyncFs {
  let armed = true;
  return (repo) => {
    const base = readOnlyRepoFs(repo);
    const readFile = (async (path: string, ...rest: never[]) => {
      if (armed && path.endsWith(join(sep, ...rel.split('/')))) {
        armed = false;
        await hook();
      }
      return base.readFile(path, ...rest);
    }) as SyncFs['readFile'];
    return { ...base, readFile };
  };
}

const text = async (pair: Pair, keys: KeyRing, rel: string) =>
  (await decryptAt(pair.repo, keys, rel).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? undefined : Promise.reject(err))))?.text;

async function foldersOf(root: string): Promise<string[]> {
  const entries = await fsp.readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory() && entry.name !== '.git').map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
}

test('saves queued behind a running write go in one call in queue order', async () => {
  const { save, go, ops, writer, engine, issues } = await behind({});
  const files = Array.from({ length: 70 }, (_, i) => `f${69 - i}.txt`);
  for (const rel of files) await save(rel, `${rel}\n`);

  await go();

  expect(sizes(writer)).toEqual([1, 64, 6]);
  expect(ops().flat()).toEqual(files.map((rel) => `put ${rel}`));
  expect(engine.stats().repoWrites).toBe(71);
  expect(issues).toEqual([]);
});

test('100 deletes and a renamed folder of 100 go in at most 10 calls', async () => {
  const names = Array.from({ length: 100 }, (_, i) => `f${i}.txt`);
  const files = names.flatMap((name, i) => [[`gone/d${i % 4}/${name}`, 'x\n'], [`old/sub/${name}`, `${name}\n`]]);
  const { pair, keys, engine, remove, go, writer, issues } = await behind(Object.fromEntries(files));
  for (const [i, name] of names.entries()) await remove(`gone/d${i % 4}/${name}`);
  await fsp.rm(join(pair.ws, 'gone'), { recursive: true });
  await fsp.rename(join(pair.ws, 'old'), join(pair.ws, 'new'));
  engine.enqueueWorkspace('old');
  engine.enqueueWorkspace('new');

  await go();

  expect(writer.calls.length).toBeLessThanOrEqual(10);
  expect(engine.stats()).toMatchObject({ repoWrites: 101, repoDeletes: 200 });
  expect(await foldersOf(pair.repo)).toEqual([encryptPath(keys.nameKey, 'new'), encryptPath(keys.nameKey, 'new/sub')]);
  expect(await listTree(pair.repo)).toHaveLength(101);
  expect(issues).toEqual([]);
});

test('a full rescan with batching on still sends its deletes one by one', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (const rel of ['d/a.txt', 'd/b.txt']) await putCipher(pair.repo, keys, rel, `${rel}\n`);
  const { engine, writer } = batchedEngine(pair, keys);
  await engine.initialLoad();
  await fsp.rm(join(pair.ws, 'd'), { recursive: true });

  await engine.fullRescan();

  expect(writer.calls.map((call) => call.map((w) => w.op))).toEqual([['remove'], ['remove'], ['prune']]);
});

test('a file put back while its write waits ends with the put-back text', async () => {
  let t!: Awaited<ReturnType<typeof behind>>;
  const fsOf = onRead('b.txt', () => t.save('a.txt', 'v1\n'));
  t = await behindWith(fsOf, { 'a.txt': 'v1\n' });
  await t.save('a.txt', 'v2\n');
  await t.save('b.txt', 'b\n');

  await t.go();

  expect(await text(t.pair, t.keys, 'a.txt')).toBe('v1\n');
  expect(await text(t.pair, t.keys, 'b.txt')).toBe('b\n');
  expect(t.issues).toEqual([]);
});

test('a new file deleted while its write waits is not left in the clone', async () => {
  let t!: Awaited<ReturnType<typeof behind>>;
  const fsOf = onRead('b.txt', () => t.remove('dir'));
  t = await behindWith(fsOf, {});
  await t.save('dir/new.txt', 'new\n');
  await t.save('b.txt', 'b\n');

  await t.go();

  expect((await listTree(t.pair.repo)).sort()).toEqual(['first.txt', 'b.txt'].map((rel) => encryptPath(t.keys.nameKey, rel)).sort());
  expect(t.issues).toEqual([]);
});

test('a host that answers failed to every write', async () => {
  const { save, go, writer, engine, issues } = await behind({});
  const files = ['a.txt', 'b.txt', 'c.txt'];
  for (const rel of files) await save(rel, `${rel}\n`);
  for (let i = 0; i < 40; i++) writer.next({ kind: 'failed' });
  // The first write was asked for before: it lands.
  writer.nextFor(writer.writes[0].repoRel, 'real');

  await go();

  // Together once, then each alone: one try and three more.
  expect(sizes(writer)).toEqual([1, 3, ...Array<number>(12).fill(1)]);
  expect(issues).toEqual(files.map((plainRel) => ({ code: 'IO_ERROR', plainRel })));
  expect(engine.stats().repoWrites).toBe(1);
});

test("a delete answered changed brings the host's file back", async () => {
  let t!: Awaited<ReturnType<typeof behind>>;
  const fsOf = onRead('b.txt', async () => void (await putCipher(t.pair.repo, t.keys, 'x.txt', 'theirs\n')));
  t = await behindWith(fsOf, { 'x.txt': 'x1\n' });
  await t.remove('x.txt');
  await t.save('b.txt', 'b\n');

  await t.go();

  expect(t.ops()).toEqual([['remove x.txt', 'put b.txt']]);
  expect(await fsp.readFile(join(t.pair.ws, 'x.txt'), 'utf8')).toBe('theirs\n');
  expect(await text(t.pair, t.keys, 'x.txt')).toBe('theirs\n');
  expect(t.engine.stats().repoDeletes).toBe(0);
});

test('a delete that fails among others is tried again', async () => {
  const { pair, keys, remove, go, writer, engine, issues } = await behind({ 'dir/one.txt': '1\n', 'b.txt': 'b\n' });
  await remove('dir/one.txt');
  await remove('b.txt');
  writer.nextFor(encryptPath(keys.nameKey, 'dir/one.txt'), { kind: 'failed' });

  await go();

  expect(await listTree(pair.repo)).toEqual([encryptPath(keys.nameKey, 'first.txt')]);
  expect(await foldersOf(pair.repo)).toEqual([]);
  expect(engine.stats().repoDeletes).toBe(2);
  expect(issues).toEqual([]);
});

test.each([
  ['once', 1],
  // The writer refuses for good: nothing is asked for without an end, the next rescan does it.
  ['every time', 50],
])('a folder replaced by a file, when a delete below it fails %s', async (_what, times) => {
  const { pair, keys, save, remove, go, writer, engine } = await behind({ 'k/a.txt': 'a\n', 'k/b.txt': 'b\n' });
  await remove('k');
  await save('k', 'a file now\n');
  const refused = encryptPath(keys.nameKey, 'k/a.txt');
  writer.nextFor(refused, ...Array(times).fill({ kind: 'failed' }));

  await go();

  if (times === 1) {
    expect((await listTree(pair.repo)).sort()).toEqual([encryptPath(keys.nameKey, 'first.txt'), encryptPath(keys.nameKey, 'k')].sort());
    expect((await decryptAt(pair.repo, keys, 'k')).text).toBe('a file now\n');
  } else {
    expect(await listTree(pair.repo)).toContain(refused);
    expect(writer.calls.length).toBeLessThan(20);
  }
  expect(engine.stats().conflicts).toBe(0);
});

test('a folder that could not be pruned with its last file is pruned also when the workspace keeps it', async () => {
  const { pair, keys, remove, go, writer, issues } = await behind({ 'dir/one.txt': '1\n', 'b.txt': 'b\n' });
  await remove('dir/one.txt');
  await remove('b.txt');
  writer.nextFor(encryptPath(keys.nameKey, 'dir'), { kind: 'failed' });

  await go();

  expect(await foldersOf(pair.repo)).toEqual([]);
  expect(await foldersOf(pair.ws)).toEqual(['dir']);
  expect(issues).toEqual([]);
});

test('a file made again keeps its folder', async () => {
  const { pair, keys, save, remove, go, ops, issues } = await behind({ 'dir/one.txt': '1\n', 'dir/two.txt': '2\n' });
  await remove('dir/one.txt');
  await remove('dir/two.txt');
  await save('dir/new.txt', 'new\n');

  await go();

  // The folder is asked for once the whole call is through.
  expect(ops()).toEqual([['remove dir/one.txt', 'remove dir/two.txt', 'put dir/new.txt', 'prune dir']]);
  expect(await text(pair, keys, 'dir/new.txt')).toBe('new\n');
  expect(issues).toEqual([]);
});

test('a folder that could not be pruned with its last file is pruned after all', async () => {
  const { pair, keys, engine, remove, go, writer, issues } = await behind({ 'dir/one.txt': '1\n', 'b.txt': 'b\n' });
  // Only the file's event has come.
  await fsp.rm(join(pair.ws, 'dir'), { recursive: true });
  engine.enqueueWorkspace('dir/one.txt');
  await remove('b.txt');
  writer.nextFor(encryptPath(keys.nameKey, 'dir'), { kind: 'failed' });

  await go();

  expect(await foldersOf(pair.repo)).toEqual([]);
  expect(issues).toEqual([]);
});

test('a repo job between two saves splits the batch', async () => {
  const { pair, keys, engine, save, go, ops } = await behind({});
  await save('a.txt', 'a\n');
  engine.enqueueRepo(await putCipher(pair.repo, keys, 'pulled.txt', 'p\n'));
  await save('b.txt', 'b\n');

  await go();

  expect(ops()).toEqual([['put a.txt'], ['put b.txt']]);
  expect(await fsp.readFile(join(pair.ws, 'pulled.txt'), 'utf8')).toBe('p\n');
});

test('a .gitignore goes alone in its place', async () => {
  const { save, go, ops } = await behind({});
  await save('a.txt', 'a\n');
  await save('c.txt', 'c\n');
  await save('.gitignore', '*.log\n');
  await save('b.log', 'left out\n');
  await save('d.txt', 'd\n');

  await go();

  expect(ops()).toEqual([['put a.txt', 'put c.txt'], ['put .gitignore'], ['put d.txt']]);
});

test('a save followed by many ignored paths goes first', async () => {
  // A clock that moves on at every look: the batch has waited long enough after a hundred paths.
  let now = 0;
  const { engine, writer, save, go, ops } = await behind({ '.gitignore': 'node_modules/\n' }, { clock: () => now++ });
  await save('a.txt', 'a\n');
  for (let i = 0; i < 2_000; i++) engine.enqueueWorkspace(`node_modules/f${i}`);
  const apply = writer.apply.bind(writer);
  let waiting: number | undefined;
  writer.apply = (writes) => {
    waiting ??= (engine as unknown as { queue: unknown[] }).queue.length;
    return apply(writes);
  };

  await go();

  expect(ops()).toEqual([['put a.txt']]);
  expect(waiting).toBeGreaterThan(1_000);
});

test('a flush asked for during a run loses none of its saves', async () => {
  let t!: Awaited<ReturnType<typeof behind>>;
  let flush: Promise<unknown> | undefined;
  const fsOf = onRead('dir/f3.txt', () => void (flush = t.engine.flushWorkspace({ timeoutMs: 20_000 })));
  t = await behindWith(fsOf, {});
  await t.save('a.txt', 'a\n');
  for (let i = 0; i < 9; i++) await putPlain(t.pair.ws, `dir/f${i}.txt`, `${i}\n`);
  t.engine.enqueueWorkspace('dir');
  await t.save('z.txt', 'z\n');

  await t.go();

  expect(await flush).toEqual({ files: [], deleted: [], complete: true });
  // What the run had taken from the queue went before the flush began.
  expect(t.ops()[0]).toContain('put a.txt');
  expect(t.ops()[0]).not.toContain('put z.txt');
  expect(t.ops().flat().filter((op) => op === 'put a.txt')).toHaveLength(1);
  expect(await listTree(t.pair.repo)).toHaveLength(12);
  expect(t.issues).toEqual([]);
});

test('a flush sends its deletes in batches too', async () => {
  const files = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`d${i % 2}/f${i}.txt`, `${i}\n`]));
  const pair = await tmpPair();
  const keys = makeKeys();
  for (const [rel, body] of Object.entries(files)) await putCipher(pair.repo, keys, rel, body);
  const { engine, writer } = batchedEngine(pair, keys);
  await engine.initialLoad();
  for (const dir of ['d0', 'd1']) await fsp.rm(join(pair.ws, dir), { recursive: true });
  await putPlain(pair.ws, 'd0', 'a file now\n');

  expect(await engine.flushWorkspace({ timeoutMs: 20_000 })).toEqual({ files: [], deleted: [], complete: true });

  expect(writer.calls.length).toBeLessThanOrEqual(3);
  expect(await foldersOf(pair.repo)).toEqual([]);
  expect(await listTree(pair.repo)).toEqual([encryptPath(keys.nameKey, 'd0')]);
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

test('an import sends its writes in batches although its copy raises a workspace event per entry', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const source = await tmpDir();
  await putPlain(source, '.gitignore', 'build/\n');
  for (let i = 0; i < 200; i++) await putPlain(source, `d${i % 4}/f${i}.txt`, `${i}\n`);
  // The editor's file watcher: an event for each folder the import makes and each file it copies into the workspace
  // (its rename into place), delivered while the copy still runs. Those jobs wait behind the import in the engine
  // queue (M7 R5).
  let watched: SyncEngine | undefined;
  const raised = new Set<string>();
  const raise = (abs: string) => {
    const rel = relative(pair.ws, abs);
    if (rel === '' || rel.startsWith('..')) return;
    raised.add(rel);
    setImmediate(() => watched?.enqueueWorkspace(rel.split(sep).join('/')));
  };
  const base = readOnlyRepoFs(pair.repo);
  const fs: SyncFs = {
    ...base,
    mkdir: (async (path: string, options?: { recursive?: boolean }) => {
      const made = await base.mkdir(path, options);
      if (made !== undefined) raise(path);
      return made;
    }) as SyncFs['mkdir'],
    rename: (async (from: string, to: string) => {
      await base.rename(from, to);
      raise(to);
    }) as SyncFs['rename'],
  };
  const { engine, writer, issues } = batchedEngine(pair, keys, { fs });
  watched = engine;
  await engine.initialLoad();

  expect(await engine.importFrom(source)).toMatchObject({ files: 201, skipped: 0 });

  expect(raised.size).toBe(205);
  // The .gitignore alone (a rules change is never batched), then four folders and 200 files, 64 at a time. Sent one by
  // one, the 200 puts would be 200 calls (4.1-4.5 times the direct write in spike S6). The watcher's jobs find their
  // records up to date and send nothing. `repoWrites` counts files only.
  expect(sizes(writer)).toEqual([1, 64, 64, 64, 12]);
  expect(writer.writes.filter((w) => w.op === 'mkdir')).toHaveLength(4);
  expect(engine.stats().repoWrites).toBe(201);
  expect(await listTree(pair.repo)).toHaveLength(201);
  expect((await decryptAt(pair.repo, keys, 'd3/f199.txt')).text).toBe('199\n');
  expect(issues).toEqual([]);
}, 60_000);

test('an import ends only once the writes its rescan requeued are retried or reported', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const source = await tmpDir();
  for (const rel of ['a.txt', 'b.txt', 'c.txt']) await putPlain(source, rel, `${rel}\n`);
  const { engine, writer, issues } = batchedEngine(pair, keys);
  await engine.initialLoad();
  const [a, b] = ['a.txt', 'b.txt'].map((rel) => encryptPath(keys.nameKey, rel));
  // a fails in the batch and lands on its requeued write; b fails in the batch and on all four tries after it.
  writer.nextFor(a, { kind: 'failed' });
  writer.nextFor(b, ...Array.from({ length: 5 }, () => ({ kind: 'failed' as const })));

  expect(await engine.importFrom(source)).toMatchObject({ files: 3, skipped: 0 });

  // No idle() here: importCode counts the issues as soon as importFrom resolves.
  expect(sizes(writer)).toEqual([3, 1, 1, 1, 1, 1]);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a.txt\n');
  expect(putsTo(writer, b)).toHaveLength(5);
  expect(issues).toEqual([{ code: 'IO_ERROR', plainRel: 'b.txt' }]);
});
