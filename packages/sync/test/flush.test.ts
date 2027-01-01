import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { encryptPath } from '@sbuild/crypto';
import type { SyncEngineOptions } from '../src/engine.js';
import type { KeyRing } from '../src/keyring.js';
import type { Unwritten } from '../src/unwritten.js';
import {
  type Fault,
  type Pair,
  ScriptedWriter,
  cleanupAll,
  decryptAt,
  faultyFs,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  readText,
  startEngine,
  tmpPair,
} from './helpers.js';

afterEach(cleanupAll);

// A save without an event is one `enqueueWorkspace` was not called for; a slow host is `ScriptedWriter.hold()`.

const LONG = { timeoutMs: 20_000 };
const BATCH = { maxOps: 64, maxBytes: 32 * 1024 * 1024 };
const DONE = { files: [], deleted: [], complete: true };
const names = (u: Unwritten) => ({ files: u.files.map((f) => f.plainRel).sort(), deleted: [...u.deleted].sort(), complete: u.complete });
const numbered = (count: number, dir = '') => Object.fromEntries(Array.from({ length: count }, (_, i) => [`${dir}f${i}.txt`, `${i}\n`]));

async function inParallel<T>(items: readonly T[], run: (item: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += 50) await Promise.all(items.slice(i, i + 50).map(run));
}

/** An engine as the product makes it (batched), with `files` in the clone and in the workspace. */
async function synced(files: Record<string, string>, overrides: Partial<SyncEngineOptions> = {}) {
  const pair = await tmpPair();
  const keys = makeKeys();
  await inParallel(Object.entries(files), ([rel, text]) => putCipher(pair.repo, keys, rel, text));
  const writer = new ScriptedWriter(pair.repo);
  const { engine, issues } = startEngine(pair, keys, { repoWriter: writer, retryDelaysMs: [0, 0, 0], batch: BATCH, ...overrides });
  await engine.initialLoad();
  return { pair, keys, writer, engine, issues };
}

/** One held call of `method` on a path `match` accepts, once `arm` was called. */
function held(method: Fault['method'], match: (path: string) => boolean) {
  let armed = false;
  const faulty = faultyFs([{ method, match: (path) => armed && match(path), times: 1, hold: true }]);
  return { ...faulty, arm: () => (armed = true) };
}

/** The clone, decrypted: path → text. */
async function inClone(pair: Pair, keys: KeyRing, paths: readonly string[]): Promise<Record<string, string | undefined>> {
  const there = new Set(await listTree(pair.repo));
  const out: Record<string, string | undefined> = {};
  for (const rel of paths) out[rel] = there.has(encryptPath(keys.nameKey, rel)) ? (await decryptAt(pair.repo, keys, rel)).text : undefined;
  return out;
}

const inRepo = (path: string) => /[\\/]repo[\\/]/.test(path);
const sentTo = (writer: ScriptedWriter, repoRel: string) => writer.writes.filter((w) => w.op === 'put' && w.repoRel === repoRel).length;

test('a save without an event is in the clone while a rescan runs', async () => {
  const { fs, calls, arm, held: atRepo, release } = held('open', inRepo);
  const { pair, keys, engine, issues } = await synced(numbered(1_500), { fs });
  calls.length = 0;
  arm();
  const rescan = engine.fullRescan();
  await atRepo;
  await putPlain(pair.ws, 'f700.txt', 'saved last\n');

  const flush = engine.flushWorkspace(LONG);
  release();

  expect(await flush).toEqual(DONE);
  expect((await decryptAt(pair.repo, keys, 'f700.txt')).text).toBe('saved last\n');
  // The rescan would have looked at every file of the clone by now.
  expect(calls.filter((c) => c.method === 'open' && inRepo(c.paths[0])).length).toBeLessThan(50);
  await rescan;
  expect(issues).toEqual([]);
});

test('400 changed files go in 7 calls', async () => {
  const { pair, keys, writer, engine } = await synced(numbered(400));
  const changed = Object.keys(numbered(400));
  await inParallel(changed, (rel) => putPlain(pair.ws, rel, `new ${rel}\n`));

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  expect(writer.calls.map((call) => call.length)).toEqual([64, 64, 64, 64, 64, 64, 16]);
  expect((await decryptAt(pair.repo, keys, 'f399.txt')).text).toBe('new f399.txt\n');
});

test('nothing to write: no call, and each file is looked at once', async () => {
  const { fs, calls } = faultyFs();
  const { pair, writer, engine } = await synced(numbered(50), { fs });
  calls.length = 0;

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  expect(writer.calls).toEqual([]);
  const looks = calls.filter((c) => c.method === 'lstat' && c.paths[0].startsWith(pair.ws) && c.paths[0].endsWith('.txt'));
  expect(looks).toHaveLength(50);
});

test('a repo job that gave way runs again', async () => {
  const { fs, arm, held: atRepo, release } = held('readFile', inRepo);
  const { pair, keys, engine, issues } = await synced({ 'a.txt': 'a1\n' }, { fs });
  const pulled = Object.keys(numbered(30, 'pulled/'));
  for (const rel of pulled) await putCipher(pair.repo, keys, rel, `${rel}\n`);
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  arm();
  engine.enqueueRepo(encryptPath(keys.nameKey, 'pulled'));
  await atRepo;

  const flush = engine.flushWorkspace(LONG);
  release();

  expect(await flush).toEqual(DONE);
  // It gave way after the file it was at.
  expect((await listTree(pair.ws)).length).toBeLessThan(10);
  await engine.idle();
  expect(await listTree(pair.ws)).toEqual(['a.txt', ...pulled].sort());
  expect(issues).toEqual([]);
});

test('a rescan asked to give way inside a file-versus-folder conflict finishes it', async () => {
  const { fs, arm, held: atRepo, release } = held('readFile', inRepo);
  const { pair, keys, engine, issues } = await synced({}, { fs });
  const below = Object.keys(numbered(6, 'x/'));
  for (const rel of below) await putCipher(pair.repo, keys, rel, `${rel}\n`);
  await putPlain(pair.ws, 'x', 'a file here\n');
  arm();
  const rescan = engine.fullRescan();
  await atRepo;

  const flush = engine.flushWorkspace(LONG);
  release();

  expect(await flush).toEqual(DONE);
  const tree = await listTree(pair.ws);
  const copy = tree.find((rel) => rel.startsWith('x.sbuild-conflict-'))!;
  expect(tree).toEqual([copy, ...below].sort());
  expect(await inClone(pair, keys, [copy])).toEqual({ [copy]: 'a file here\n' });
  await rescan;
  expect(issues.map((issue) => issue.code)).toEqual(['CONFLICT']);
});

test('a path waiting for a retry gives way at once', async () => {
  const { pair, keys, writer, engine, issues } = await synced({ 'a.txt': 'a1\n' }, { retryDelaysMs: [600_000] });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.next({ kind: 'failed' });
  engine.enqueueWorkspace('a.txt');
  while (writer.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a2\n');
  expect(issues).toEqual([]);
});

test('the rescan inside an import does not give way', async () => {
  const { pair, keys, writer, engine } = await synced({});
  const source = join(pair.ws, '..', 'source');
  const files = Object.keys(numbered(100));
  for (const rel of files) await putPlain(source, rel, `${rel}\n`);
  writer.hold();
  const imported = engine.importFrom(source);
  await writer.held;

  const flush = engine.flushWorkspace({ timeoutMs: 200 });
  expect((await flush).files.length).toBeGreaterThan(0);
  writer.release();

  expect(await imported).toMatchObject({ files: 100 });
  expect(Object.values(await inClone(pair, keys, files)).filter((text) => text === undefined)).toEqual([]);
});

test('a file the host changed becomes a conflict copy and the copy is in the clone', async () => {
  const { pair, keys, engine, issues } = await synced({ 'a.txt': 'base\n' });
  await putPlain(pair.ws, 'a.txt', 'mine\n');
  await putCipher(pair.repo, keys, 'a.txt', 'theirs\n');

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  const copy = (await listTree(pair.ws)).find((rel) => rel.startsWith('a.txt.sbuild-conflict-'))!;
  expect(await inClone(pair, keys, ['a.txt', copy])).toEqual({ 'a.txt': 'theirs\n', [copy]: 'mine\n' });
  expect(await readText(join(pair.ws, 'a.txt'))).toBe('theirs\n');
  expect(issues.map((issue) => issue.code)).toEqual(['CONFLICT']);
});

test('a file that became a folder and a folder that became a file', async () => {
  const { pair, keys, engine, issues } = await synced({ 'a.txt': 'a\n', 'dir/b.txt': 'b\n', 'dir/c/d.txt': 'd\n' });
  await fsp.rm(join(pair.ws, 'a.txt'));
  await putPlain(pair.ws, 'a.txt/inner.txt', 'i\n');
  await fsp.rm(join(pair.ws, 'dir'), { recursive: true });
  await putPlain(pair.ws, 'dir', 'now a file\n');

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  expect((await listTree(pair.repo)).length).toBe(2);
  expect(await inClone(pair, keys, ['a.txt/inner.txt', 'dir'])).toEqual({ 'a.txt/inner.txt': 'i\n', dir: 'now a file\n' });
  expect(issues).toEqual([]);
});

test('a moved and a deleted file are gone from the clone', async () => {
  const { pair, keys, engine } = await synced({ 'a.txt': 'a\n', 'old/b.txt': 'b\n', 'c.txt': 'c\n' });
  await fsp.rm(join(pair.ws, 'a.txt'));
  await fsp.rename(join(pair.ws, 'old'), join(pair.ws, 'new'));

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  expect(await listTree(pair.repo)).toEqual(['new/b.txt', 'c.txt'].map((rel) => encryptPath(keys.nameKey, rel)).sort());
});

test('a workspace .gitignore changed just before is applied', async () => {
  const { pair, keys, engine } = await synced({ 'a.txt': 'a\n', '.gitignore': '*.tmp\n' });
  await putPlain(pair.ws, '.gitignore', '*.tmp\n*.log\n');
  await putPlain(pair.ws, 'sub/new.log', 'left out\n');
  await putPlain(pair.ws, 'sub/new.txt', 'taken\n');

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  expect(await inClone(pair, keys, ['.gitignore', 'sub/new.log', 'sub/new.txt'])).toEqual({
    '.gitignore': '*.tmp\n*.log\n',
    'sub/new.log': undefined,
    'sub/new.txt': 'taken\n',
  });
});

for (const edited of [false, true]) {
  test(`a merge and a settle in the queue keep their conditions${edited ? ', the merge of an edited file too' : ''}`, async () => {
    const { pair, keys, writer, engine } = await synced({ 'busy.txt': 'b1\n', 'm.txt': 'base\n', 's.txt': 's\n' });
    const mergeRel = encryptPath(keys.nameKey, 'm.txt');
    const baseCipher = await fsp.readFile(join(pair.repo, mergeRel));
    await putPlain(pair.ws, 'busy.txt', 'b2\n');
    writer.hold();
    engine.enqueueWorkspace('busy.txt');
    await writer.held;
    const merge = engine.writeMergeResult({ plainRel: 'm.txt', repoRel: mergeRel, baseCipher, text: Buffer.from('merged\n') });
    const settle = engine.settlePath({ plainRel: 's.txt', repoRel: encryptPath(keys.nameKey, 's.txt') });
    if (edited) await putPlain(pair.ws, 'm.txt', 'edited\n');
    const flush = engine.flushWorkspace(LONG);
    writer.release();

    expect(await flush).toEqual(DONE);
    expect(await merge).toBe(edited ? 'stale' : 'written');
    expect(await settle).toBe('file');
    const text = edited ? 'edited\n' : 'merged\n';
    expect(await readText(join(pair.ws, 'm.txt'))).toBe(text);
    expect((await decryptAt(pair.repo, keys, 'm.txt')).text).toBe(text);
  });
}

test('a writer that does not answer', async () => {
  const { pair, keys, writer, engine } = await synced({ 'a.txt': 'a1\n', 'b.txt': 'b1\n', 'c.txt': 'c1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  await putPlain(pair.ws, 'b.txt', 'b2\n');
  writer.hold();

  const started = performance.now();
  const first = await engine.flushWorkspace({ timeoutMs: 500 });
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(names(first)).toEqual({ files: ['a.txt', 'b.txt'], deleted: [], complete: true });
  expect(writer.aborts).toBe(0);

  // Saved while the host is silent.
  await putPlain(pair.ws, 'c.txt', 'c2\n');
  engine.enqueueWorkspace('c.txt');
  const second = engine.flushWorkspace(LONG);
  writer.release();

  expect(await second).toEqual(DONE);
  await engine.idle();
  for (const rel of ['a.txt', 'b.txt', 'c.txt']) expect(sentTo(writer, encryptPath(keys.nameKey, rel))).toBe(1);
  expect((await decryptAt(pair.repo, keys, 'c.txt')).text).toBe('c2\n');
});

test('a host that fails every write is asked once for each path', async () => {
  const { pair, keys, writer, engine } = await synced({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  await putPlain(pair.ws, 'b.txt', 'b2\n');
  writer.nextFor(encryptPath(keys.nameKey, 'a.txt'), ...Array.from({ length: 200 }, () => ({ kind: 'failed' }) as const));

  const left = await engine.flushWorkspace(LONG);

  expect(names(left)).toEqual({ files: ['a.txt'], deleted: [], complete: true });
  expect(writer.calls).toHaveLength(1);
});

test('a file saved again while the flush runs is sent again', async () => {
  const { pair, keys, writer, engine } = await synced({ 'a.txt': 'a1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.hold();
  const flush = engine.flushWorkspace(LONG);
  await writer.held;
  await putPlain(pair.ws, 'a.txt', 'a3\n');
  engine.enqueueWorkspace('a.txt');
  writer.release();

  expect(await flush).toEqual(DONE);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a3\n');
});

test('rules that cannot be read end the flush with an unknown number', async () => {
  let armed = false;
  const { fs } = faultyFs([{ method: 'readFile', match: (path) => path.endsWith('.gitignore') && armed, times: 1e9 }]);
  const { pair, keys, engine } = await synced({ '.gitignore': '*.log\n', 'a.txt': 'a1\n' }, { fs });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  // Whether the rules leave this one out is the question.
  await putPlain(pair.ws, 'new.txt', 'n\n');
  armed = true;

  expect((await engine.flushWorkspace({ timeoutMs: 1_500 })).complete).toBe(false);
  // The queue is free again.
  await engine.idle();
  armed = false;
  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a2\n');
});

test('a file saved again at each write does not hold the queue past the answer', async () => {
  const { pair, keys, writer, engine } = await synced({ 'log.txt': '0\n' });
  await putPlain(pair.ws, 'log.txt', '1\n');
  await putCipher(pair.repo, keys, 'pulled.txt', 'p\n');
  const apply = writer.apply.bind(writer);
  let busy = true;
  writer.apply = async (writes) => {
    const results = await apply(writes);
    if (busy) {
      await putPlain(pair.ws, 'log.txt', `${writer.calls.length + 1}\n`);
      engine.enqueueWorkspace('log.txt');
    }
    return results;
  };
  const flush = engine.flushWorkspace({ timeoutMs: 500 });
  engine.enqueueRepo(encryptPath(keys.nameKey, 'pulled.txt'));
  await flush;

  await vi.waitFor(async () => expect(await readText(join(pair.ws, 'pulled.txt'))).toBe('p\n'), { timeout: 2_000 });
  busy = false;
  await engine.idle();
});

test('on a stopped engine it only counts', async () => {
  const { pair, writer, engine } = await synced({ 'a.txt': 'a1\n' });
  await engine.dispose();
  await putPlain(pair.ws, 'a.txt', 'a2\n');

  expect(names(await engine.flushWorkspace(LONG))).toEqual({ files: ['a.txt'], deleted: [], complete: true });
  expect(writer.calls).toEqual([]);
});

for (const begun of [false, true]) {
  test(`a flush ${begun ? 'under way' : 'still in the queue'} when the engine stops answers with the count`, async () => {
    const { pair, writer, engine } = await synced({ 'a.txt': 'a1\n' });
    writer.hold();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    // Not a job that gives way: the flush has to wait behind it.
    if (!begun) void engine.runExclusive(() => gate).catch(() => undefined);
    await putPlain(pair.ws, 'a.txt', 'a2\n');
    const started = performance.now();
    const flush = engine.flushWorkspace(LONG);
    if (begun) await writer.held;
    const stopping = engine.dispose();
    open();
    await stopping;

    const { files, complete } = await flush;
    expect(complete).toBe(true);
    expect(files.map((f) => f.plainRel)).toContain('a.txt');
    expect(performance.now() - started).toBeLessThan(10_000);
  });
}

// ---- Saves without an event while a count is kept open -------------------------------------

test('a save after a flush the stop cut short is counted', async () => {
  const { pair, writer, engine } = await synced({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.hold();
  const flush = engine.flushWorkspace(LONG);
  await writer.held;
  await engine.dispose();
  await flush;
  await putPlain(pair.ws, 'b.txt', 'b2\n');

  expect(names(await engine.unwritten(LONG))).toEqual({ files: ['a.txt', 'b.txt'], deleted: [], complete: true });
});

test('a count while a flush waits for the host sees a save made since', async () => {
  const { pair, writer, engine } = await synced({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.hold();
  expect(names(await engine.flushWorkspace({ timeoutMs: 400 })).files).toEqual(['a.txt']);
  await putPlain(pair.ws, 'b.txt', 'b2\n');

  expect(names(await engine.unwritten(LONG)).files).toEqual(['a.txt', 'b.txt']);
  writer.release();
});

test('a second call that joins the flush writes what was saved since the first', async () => {
  const { pair, keys, writer, engine } = await synced({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.hold();
  await engine.flushWorkspace({ timeoutMs: 400 });
  await putPlain(pair.ws, 'a.txt', 'a3\n');
  await putPlain(pair.ws, 'b.txt', 'b2\n');
  const second = engine.flushWorkspace(LONG);
  writer.release();

  expect(await second).toEqual(DONE);
  expect(await inClone(pair, keys, ['a.txt', 'b.txt'])).toEqual({ 'a.txt': 'a3\n', 'b.txt': 'b2\n' });
});

test('a flush does not go on from a count that ran out of time', async () => {
  const files = Object.keys(numbered(20));
  const { fs, arm, held: atLook, release } = held('lstat', (path) => path.endsWith('f0.txt') && !inRepo(path));
  const { pair, keys, engine } = await synced(numbered(20), { fs });
  arm();
  const cut = engine.unwritten({ timeoutMs: 300 });
  await atLook;
  expect((await cut).complete).toBe(false);
  // Every file but the first was looked at.
  for (const rel of files) await putPlain(pair.ws, rel, `new ${rel}\n`);
  release();

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);
  expect(await inClone(pair, keys, files)).toEqual(Object.fromEntries(files.map((rel) => [rel, `new ${rel}\n`])));
});
