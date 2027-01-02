import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { encryptPath } from '@sbuild/crypto';
import type { SyncEngine, SyncEngineOptions } from '../src/engine.js';
import { type SyncFs, nodeFs } from '../src/fs-util.js';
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
  tmpTriple,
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
  const { pair, keys, engine, issues } = await synced(numbered(300), { fs });
  calls.length = 0;
  arm();
  const rescan = engine.fullRescan();
  await atRepo;
  await putPlain(pair.ws, 'f170.txt', 'saved last\n');

  const flush = engine.flushWorkspace(LONG);
  release();

  expect(await flush).toEqual(DONE);
  expect((await decryptAt(pair.repo, keys, 'f170.txt')).text).toBe('saved last\n');
  // The rescan would have looked at every file of the clone by now.
  expect(calls.filter((c) => c.method === 'open' && inRepo(c.paths[0])).length).toBeLessThan(50);
  await rescan;
  expect(issues).toEqual([]);
});

test('150 changed files go in 3 calls', async () => {
  const { pair, keys, writer, engine } = await synced(numbered(150));
  const changed = Object.keys(numbered(150));
  await inParallel(changed, (rel) => putPlain(pair.ws, rel, `new ${rel}\n`));

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  expect(writer.calls.map((call) => call.length)).toEqual([64, 64, 22]);
  expect((await decryptAt(pair.repo, keys, 'f149.txt')).text).toBe('new f149.txt\n');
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
  // Among the saves, and then by itself.
  writer.next({ kind: 'failed' }, { kind: 'failed' });
  engine.enqueueWorkspace('a.txt');
  while (writer.calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a2\n');
  expect(issues).toEqual([]);
});

test('a flush asked for while a write fails does not wait for its retry', async () => {
  const { pair, keys, writer, engine, issues } = await synced({ 'a.txt': 'a1\n' }, { retryDelaysMs: [600_000] });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.next({ kind: 'failed' });
  writer.hold();
  engine.enqueueWorkspace('a.txt');
  await writer.held;
  const flush = engine.flushWorkspace(LONG);
  writer.release();

  expect(await flush).toEqual(DONE);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a2\n');
  expect(issues).toEqual([]);
});

test('a path that fails again after the wait was cut short gives way all the same', async () => {
  const { pair, keys, writer, engine } = await synced({ 'a.txt': 'a1\n' }, { retryDelaysMs: [600_000, 600_000] });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.next({ kind: 'failed' }, { kind: 'failed' }, { kind: 'failed' });
  engine.enqueueWorkspace('a.txt');
  while (writer.calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));

  const started = performance.now();
  expect(names(await engine.flushWorkspace(LONG)).files).toEqual(['a.txt']);
  expect(performance.now() - started).toBeLessThan(3_000);
  await engine.idle();
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a2\n');
});

test('a walk of the workspace gives way between two files', async () => {
  const { pair, keys, writer, engine } = await synced({});
  const files = Object.keys(numbered(100));
  for (const rel of files) await putPlain(pair.ws, rel, `${rel}\n`);
  writer.hold();
  // Outside a rescan each file is a call of its own.
  engine.enqueueWorkspace('');
  await writer.held;

  const flush = engine.flushWorkspace(LONG);
  writer.release();

  expect(await flush).toEqual(DONE);
  expect(writer.calls.length).toBeLessThan(5);
  expect(Object.keys(await inClone(pair, keys, files)).length).toBe(100);
});

for (const pruning of [false, true]) {
  test(`${pruning ? 'the vault looking for what left it' : 'a vault walk'} gives way between two files`, async () => {
    const t = await tmpTriple();
    const ignored = Object.keys(numbered(60, 'ign/'));
    await putPlain(t.ws, '.gitignore', 'ign/\n');
    for (const rel of ignored) await putPlain(t.ws, rel, `${rel}\n`);
    // A first walk reads a file to keep it. Later a walk looks at it once, and the check at the end of the rescan again.
    let looks = 0;
    const first = (path: string) => /[\\/]ign[\\/]f0\.txt$/.test(path) && (!pruning || ++looks === 2);
    const { fs, calls, arm, held: atFile, release } = held(pruning ? 'lstat' : 'readFile', first);
    const { engine } = startEngine(t, makeKeys(), { fs, batch: BATCH });
    await engine.initialLoad();
    engine.enableVault({ root: t.ignored, excludes: [], maxBytes: 1_048_576 });
    await engine.restoreVault();
    if (pruning) await engine.fullRescan();
    arm();
    const rescan = engine.fullRescan();
    await atFile;
    calls.length = 0;

    const flush = engine.flushWorkspace(LONG);
    release();

    expect(await flush).toEqual(DONE);
    await rescan;
    const looked = new Set(calls.filter((c) => c.method === 'lstat' && /[\\/]ign[\\/]f\d+\.txt$/.test(c.paths[0])).map((c) => c.paths[0]));
    expect(looked.size).toBeLessThan(5);
  });
}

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

test('a save in the last moment of a conflict the flush found itself is not called written, and the last flush writes it', async () => {
  for (const last of [false, true]) {
    let target = '';
    let saves = 0;
    const fs: SyncFs = {
      ...nodeFs,
      link: (async (from: string, to: string) => {
        // No event tells the engine of this save.
        if (to === target && saves++ === 0) await fsp.writeFile(target, 'mine, last\n');
        return nodeFs.link(from, to);
      }) as SyncFs['link'],
    };
    const { pair, keys, engine } = await synced({ 'a.txt': 'base\n' }, { fs });
    await putPlain(pair.ws, 'a.txt', 'mine, first\n');
    await putCipher(pair.repo, keys, 'a.txt', 'theirs\n');
    target = join(pair.ws, 'a.txt');

    if (last) {
      expect(await engine.flushWorkspace({ timeoutMs: 9_000, last: true })).toEqual(DONE);
    } else {
      // A path is sent once in a flush. The turn that judges the save comes next.
      expect(names(await engine.flushWorkspace(LONG))).toEqual({ files: ['a.txt'], deleted: [], complete: true });
      await engine.idle();
    }

    const copies = (await listTree(pair.ws)).filter((rel) => rel !== 'a.txt');
    expect(copies).toHaveLength(2);
    expect(Object.values(await inClone(pair, keys, ['a.txt', ...copies]))).toEqual(['theirs\n', 'mine, first\n', 'mine, last\n']);
    expect(await readText(target)).toBe('theirs\n');
  }
});

test('conflicts of every kind, found by the flush itself', async () => {
  const { pair, keys, engine, issues } = await synced({ 'both.txt': 'base\n', '.gitignore': '*.tmp\n' });
  await putPlain(pair.ws, 'both.txt', 'mine\n');
  await putCipher(pair.repo, keys, 'both.txt', 'theirs\n');
  await putPlain(pair.ws, '.gitignore', '*.log\nlet-in/\n');
  await putCipher(pair.repo, keys, '.gitignore', '*.out\n');
  await putPlain(pair.ws, 'let-in/a.txt', 'not by theirs\n');
  await putPlain(pair.ws, 'here-a-file', 'mine\n');
  await putCipher(pair.repo, keys, 'here-a-file/below.txt', 'theirs\n');
  await putPlain(pair.ws, 'here-a-folder/below.txt', 'mine\n');
  await putCipher(pair.repo, keys, 'here-a-folder', 'theirs\n');
  await putPlain(pair.ws, 'new.out', 'left out by their rules\n');
  await putPlain(pair.ws, 'new.log', 'not by theirs\n');

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  const tree = await listTree(pair.ws);
  const copies = tree.filter((rel) => rel.includes('.sbuild-conflict-'));
  expect(copies.map((rel) => rel.replace(/\.sbuild-conflict-[^/]*/, '')).sort()).toEqual(['.gitignore', 'both.txt', 'here-a-file', 'here-a-folder/below.txt']);
  const there = ['both.txt', 'here-a-file/below.txt', 'here-a-folder'];
  expect(await inClone(pair, keys, [...copies, ...there, 'new.out', 'new.log', 'let-in/a.txt'])).toEqual({
    ...Object.fromEntries(copies.map((rel) => [rel, rel.startsWith('.gitignore') ? '*.log\nlet-in/\n' : 'mine\n'])),
    ...Object.fromEntries(there.map((rel) => [rel, 'theirs\n'])),
    'new.out': undefined,
    'new.log': 'not by theirs\n',
    'let-in/a.txt': 'not by theirs\n',
  });
  expect(issues.map((issue) => issue.code)).toEqual(['CONFLICT', 'CONFLICT', 'CONFLICT', 'CONFLICT']);
});

test('a folder whose place a file has in the clone is settled whatever its name is', async () => {
  const { pair, keys, engine, issues } = await synced({ 'a.txt': 'a\n' });
  await putPlain(pair.ws, 'rules/below.txt', 'mine\n');
  await putCipher(pair.repo, keys, 'rules', 'theirs\n');

  expect(await engine.flushWorkspace({ timeoutMs: 5_000 })).toEqual(DONE);

  expect(await readText(join(pair.ws, 'rules'))).toBe('theirs\n');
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
  const { pair, keys, writer, engine } = await synced({ 'a.txt': 'a\n', '.gitignore': '*.tmp\n' });
  await putPlain(pair.ws, '.gitignore', '*.tmp\n*.log\n');
  await putPlain(pair.ws, 'sub/new.log', 'left out\n');
  await putPlain(pair.ws, 'sub/new.txt', 'taken\n');

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  expect(await inClone(pair, keys, ['.gitignore', 'sub/new.log', 'sub/new.txt'])).toEqual({
    '.gitignore': '*.tmp\n*.log\n',
    'sub/new.log': undefined,
    'sub/new.txt': 'taken\n',
  });
  // The rules are in the clone before what they let in.
  expect(writer.writes[0].repoRel).toBe(encryptPath(keys.nameKey, '.gitignore'));
});

test('a .gitignore that lets a folder in while the flush runs is applied', async () => {
  const { pair, keys, writer, engine } = await synced({ 'a.txt': 'a1\n', '.gitignore': 'let-in/\n' });
  await putPlain(pair.ws, 'let-in/x.txt', 'x\n');
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.hold();
  const first = engine.flushWorkspace(LONG);
  await writer.held;
  await putPlain(pair.ws, '.gitignore', '# nothing\n');
  const second = engine.flushWorkspace(LONG);
  writer.release();

  expect(await second).toEqual(DONE);
  expect(await first).toEqual(DONE);
  expect(await inClone(pair, keys, ['.gitignore', 'let-in/x.txt'])).toEqual({ '.gitignore': '# nothing\n', 'let-in/x.txt': 'x\n' });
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

test('calls too short for the whole count get there together', async () => {
  let slow = false;
  const lstat = (async (path: string) => {
    if (slow && path.endsWith('.txt')) await new Promise((resolve) => setTimeout(resolve, 5));
    return nodeFs.lstat(path);
  }) as SyncFs['lstat'];
  const { engine } = await synced(numbered(400), { fs: { ...nodeFs, lstat } });
  slow = true;

  let calls = 0;
  for (let complete = false; !complete && calls < 60; calls++) ({ complete } = await engine.flushWorkspace({ timeoutMs: 100 }));
  slow = false;
  expect(calls).toBeGreaterThan(1);
  expect(calls).toBeLessThan(60);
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

// ---- Rules the host changed (session-end design 5.1) ---------------------------------------

for (const known of ['recorded', 'new', 'queued'] as const) {
  test(`a .gitignore the host just changed keeps the new file out of the clone: ${known}`, async () => {
    const { pair, keys, engine, issues } = await synced({ 'a.txt': 'a\n', 'sub/b.txt': 'b\n', ...(known === 'recorded' ? { 'sub/.gitignore': '*.tmp\n' } : {}) });
    const repoRel = await putCipher(pair.repo, keys, 'sub/.gitignore', '*.log\n');
    await putPlain(pair.ws, 'sub/new.log', 'left out\n');
    await putPlain(pair.ws, 'sub/new.txt', 'taken\n');
    if (known === 'queued') engine.enqueueRepo(repoRel);

    expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

    expect(await inClone(pair, keys, ['sub/new.log', 'sub/new.txt'])).toEqual({ 'sub/new.log': undefined, 'sub/new.txt': 'taken\n' });
    expect(await readText(join(pair.ws, 'sub/.gitignore'))).toBe('*.log\n');
    expect(issues).toEqual([]);
  });
}

test('a .gitignore of the clone that cannot be looked at once is asked for again', async () => {
  let path = '';
  const { fs } = faultyFs([{ method: 'lstat', match: (p) => path !== '' && p === path, times: 1 }]);
  const { pair, keys, engine } = await synced({ 'sub/b.txt': 'b\n' }, { fs });
  path = join(pair.repo, await putCipher(pair.repo, keys, 'sub/.gitignore', '*.log\n'));
  await putPlain(pair.ws, 'sub/new.log', 'left out\n');

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  expect(await inClone(pair, keys, ['sub/new.log'])).toEqual({ 'sub/new.log': undefined });
});

test('a .gitignore in a folder that will be ignored is not taken', async () => {
  const { pair, keys, engine } = await synced({ 'a.txt': 'a\n' });
  await putCipher(pair.repo, keys, '.gitignore', 'out/\n');
  await putCipher(pair.repo, keys, 'out/.gitignore', '!*\n');
  await putPlain(pair.ws, 'out/new.txt', 'left out\n');

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  expect(await listTree(pair.ws)).toEqual(['.gitignore', 'a.txt', 'out/new.txt']);
  expect(await inClone(pair, keys, ['out/new.txt'])).toEqual({ 'out/new.txt': undefined });
});

test('a folder let in while the flush runs is judged by the rules the clone has in it', async () => {
  // The queued file is looked at first. While its rules are read the user empties the .gitignore, and the slice of the
  // count ends before that file is looked at itself.
  let seen = false;
  let emptied = false;
  const inWs = (path: string, rel: string) => path.endsWith(join('ws', ...rel.split('/')));
  const lstat = (async (path: string) => {
    if (inWs(path, 'build/new.txt')) seen = true;
    if (emptied && inWs(path, '.gitignore')) await new Promise((resolve) => setTimeout(resolve, 300));
    return nodeFs.lstat(path);
  }) as SyncFs['lstat'];
  const readFile = (async (path: string) => {
    if (seen && !emptied && inWs(path, '.gitignore')) {
      await fsp.writeFile(path, '');
      engine.enqueueWorkspace('.gitignore');
      emptied = true;
    }
    return nodeFs.readFile(path);
  }) as SyncFs['readFile'];
  const { pair, keys, engine } = await synced({ '.gitignore': 'build/\n' }, { fs: { ...nodeFs, lstat, readFile } });
  await putCipher(pair.repo, keys, 'build/.gitignore', '*.txt\n');
  const first = busy(engine);
  await putPlain(pair.ws, 'build/new.txt', 'left out\n');
  engine.enqueueWorkspace('build/new.txt');
  const flush = engine.flushWorkspace(LONG);
  first.open();

  await flush;
  expect(emptied).toBe(true);
  expect(await inClone(pair, keys, ['build/new.txt'])).toEqual({ 'build/new.txt': undefined });
});

/** An engine with a vault that holds the ignored ones of `files`. */
async function vaulted(files: Record<string, string>, clone: Record<string, string>, overrides: Partial<SyncEngineOptions> = {}, excludes: string[] = []) {
  const t = await tmpTriple();
  const keys = makeKeys();
  for (const [rel, text] of Object.entries(clone)) await putCipher(t.repo, keys, rel, text);
  for (const [rel, text] of Object.entries(files)) await putPlain(t.ws, rel, text);
  const writer = new ScriptedWriter(t.repo);
  const { engine, issues } = startEngine(t, keys, { repoWriter: writer, retryDelaysMs: [0, 0, 0], batch: BATCH, ...overrides });
  await engine.initialLoad();
  engine.enableVault({ root: t.ignored, excludes, maxBytes: 1_000 });
  await engine.restoreVault();
  await engine.fullRescan();
  return { t, keys, writer, engine, issues };
}

test('a .gitignore in a folder of the vault that the host ignores now is not taken', async () => {
  const { t, keys, engine } = await vaulted({ 'out/.env': 'A=1\n' }, { '.gitignore': '.env\n', 'a.txt': 'a\n' });
  expect(await inVault(t.ignored)).toHaveLength(1);
  await putCipher(t.repo, keys, '.gitignore', 'out/\n');
  await putCipher(t.repo, keys, 'out/.gitignore', '!*\n');

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  expect(await listTree(t.ws)).toEqual(['.gitignore', 'a.txt', 'out/.env']);
});

const inVault = async (root: string) => (await fsp.readdir(root)).filter((name) => /^[0-9a-f]{64}$/.test(name));

for (const where of ['a new .gitignore', 'the recorded .gitignore']) {
  test(`a rule the host lifted in ${where} sends the vault file to the clone`, async () => {
    const { t, keys, engine } = await vaulted({ 'sub/.env': 'A=1\n' }, { '.gitignore': '.env\n', 'sub/a.txt': 'a\n' });
    expect(await inVault(t.ignored)).toHaveLength(1);
    await (where === 'a new .gitignore' ? putCipher(t.repo, keys, 'sub/.gitignore', '!.env\n') : putCipher(t.repo, keys, '.gitignore', '*.tmp\n'));

    expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

    expect(await inClone(t, keys, ['sub/.env'])).toEqual({ 'sub/.env': 'A=1\n' });
  });
}

test('the clone is not walked', async () => {
  const { fs, calls } = faultyFs();
  const { pair, keys, engine } = await synced({ ...numbered(300, 'dir/'), '.gitignore': '*.log\n' }, { fs });
  await putPlain(pair.ws, 'dir/f7.txt', 'changed\n');
  calls.length = 0;

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  const asked = calls.filter((c) => inRepo(c.paths[0]) || c.paths[0] === pair.repo);
  expect(asked.filter((c) => c.method === 'readdir')).toEqual([]);
  const allowed = ['dir', 'dir/f7.txt', '.gitignore', 'dir/.gitignore'].map((rel) => join(pair.repo, encryptPath(keys.nameKey, rel)));
  expect([...new Set(asked.map((c) => c.paths[0]))].filter((path) => !allowed.includes(path) && !path.includes('.sbtmp-'))).toEqual([]);
});

test('folders of files the vault refuses are not asked', async () => {
  const { fs, calls } = faultyFs();
  const files = { 'sub/.env': 'A=1\n', 'big/.env': 'x'.repeat(2_000), 'cache/.env': 'A=2\n' };
  const { t, keys, engine } = await vaulted(files, { '.gitignore': '.env\n' }, { fs }, ['cache']);
  expect(await inVault(t.ignored)).toHaveLength(1);
  calls.length = 0;

  expect(await engine.flushWorkspace(LONG)).toEqual(DONE);

  const asked = new Set(calls.map((c) => c.paths[0]));
  const place = (dir: string) => join(t.repo, encryptPath(keys.nameKey, `${dir}/.gitignore`));
  expect(['sub', 'big', 'cache'].map((dir) => asked.has(place(dir)))).toEqual([true, false, false]);
});

// ---- The end of the session ----------------------------------------------------------------

const LAST = { timeoutMs: 6_000, last: true } as const;
const queuedKeys = (engine: SyncEngine) => (engine as unknown as { queue: Array<{ key: string }> }).queue.map((job) => job.key);

/** Keeps the queue busy with a job that does not give way until `open`. */
function busy(engine: SyncEngine) {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  return { done: engine.runExclusive(() => gate), open };
}

test('last drops every waiting job that gives way and takes no new one', async () => {
  const { pair, keys, engine, issues } = await synced({ 'a.txt': 'a1\n', '.gitignore': '*.tmp\n' });
  await putPlain(pair.ws, '.gitignore', '*.log\n');
  engine.enqueueWorkspace('.gitignore');
  await engine.idle();
  const first = busy(engine);
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  const pulled = await putCipher(pair.repo, keys, 'pulled.txt', 'p\n');
  engine.enqueueWorkspace('a.txt');
  engine.enqueueRepo(pulled);
  const rescan = engine.fullRescan();
  await vi.waitFor(() => expect(queuedKeys(engine).sort()).toEqual(['!gitignore', '!rescan', `r:${pulled}`, 'w:a.txt'].sort()), { timeout: 5_000 });

  const last = engine.flushWorkspace(LAST);
  expect(queuedKeys(engine)).toEqual(['!last']);
  first.open();

  expect(await last).toEqual(DONE);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a2\n');
  await rescan;
  engine.enqueueRepo(pulled);
  engine.enqueueWorkspace('a.txt');
  expect(queuedKeys(engine)).toEqual([]);
  expect(await listTree(pair.ws)).toEqual(['.gitignore', 'a.txt']);
  expect(issues).toEqual([]);
});

test('last waits for a merge that was already queued', async () => {
  const { pair, keys, engine } = await synced({ 'm.txt': 'base\n' });
  const repoRel = encryptPath(keys.nameKey, 'm.txt');
  const baseCipher = await fsp.readFile(join(pair.repo, repoRel));
  const first = busy(engine);
  const merge = engine.writeMergeResult({ plainRel: 'm.txt', repoRel, baseCipher, text: Buffer.from('merged\n') });
  const last = engine.flushWorkspace(LAST);
  const order: string[] = [];
  void merge.then(() => order.push('merge'));
  void last.then(() => order.push('last'));
  first.open();

  expect(await last).toEqual(DONE);
  expect(await merge).toBe('written');
  expect(order).toEqual(['merge', 'last']);
  expect((await decryptAt(pair.repo, keys, 'm.txt')).text).toBe('merged\n');
});

test('last gives up on a host that is silent for 2 s', async () => {
  const { pair, writer, engine } = await synced({ 'a.txt': 'a1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.hold();

  const started = performance.now();
  expect(names(await engine.flushWorkspace(LAST))).toEqual({ files: ['a.txt'], deleted: [], complete: true });
  const took = performance.now() - started;
  expect(took).toBeGreaterThan(1_900);
  expect(took).toBeLessThan(3_000);
  expect(writer.aborts).toBe(0);
});

test('last does not give up on a host that answers every 1.5 s', async () => {
  const { pair, keys, writer, engine } = await synced(numbered(3), { batch: { maxOps: 1, maxBytes: 1_000_000 } });
  const files = Object.keys(numbered(3));
  for (const rel of files) await putPlain(pair.ws, rel, `new ${rel}\n`);
  const apply = writer.apply.bind(writer);
  writer.apply = async (writes) => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    return apply(writes);
  };

  expect(await engine.flushWorkspace(LAST)).toEqual(DONE);
  expect(await inClone(pair, keys, files)).toEqual(Object.fromEntries(files.map((rel) => [rel, `new ${rel}\n`])));
  expect(writer.aborts).toBe(0);
});

test('last tries again after the retry delays until nothing is left', async () => {
  const { pair, keys, writer, engine } = await synced({ 'a.txt': 'a1\n' }, { retryDelaysMs: [20, 40] });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.next({ kind: 'failed' }, { kind: 'failed' }, { kind: 'failed' });

  expect(await engine.flushWorkspace(LAST)).toEqual(DONE);
  expect(writer.calls).toHaveLength(4);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a2\n');
});

test('last goes its own round after a flush that is under way', async () => {
  const { pair, keys, writer, engine } = await synced({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.hold();
  const flush = engine.flushWorkspace({ timeoutMs: 300 });
  await writer.held;
  expect(names(await flush).files).toEqual(['a.txt']);
  // No event tells of this one.
  await putPlain(pair.ws, 'b.txt', 'b2\n');
  const last = engine.flushWorkspace(LAST);
  writer.release();

  expect(await last).toEqual(DONE);
  expect(await inClone(pair, keys, ['a.txt', 'b.txt'])).toEqual({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' });
});

test('a last flush still in the queue when the engine stops answers with the count', async () => {
  const { pair, engine } = await synced({ 'a.txt': 'a1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  const first = busy(engine);
  void first.done.catch(() => undefined);
  const started = performance.now();
  const last = engine.flushWorkspace(LAST);
  const stopping = engine.dispose();
  first.open();
  await stopping;

  expect(names(await last)).toEqual({ files: ['a.txt'], deleted: [], complete: true });
  expect(performance.now() - started).toBeLessThan(5_000);
});
