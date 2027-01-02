import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { decryptPath, encryptPath } from '@sbuild/crypto';
import type { SyncEngine, SyncEngineOptions } from '../src/engine.js';
import { type SyncFs, nodeFs } from '../src/fs-util.js';
import { IgnoreRules } from '../src/ignore-rules.js';
import { KeyRing } from '../src/keyring.js';
import { type CountedEngine, type Unwritten, UnwrittenScan } from '../src/unwritten.js';
import {
  type Pair,
  ScriptedWriter,
  cleanupAll,
  decryptAt,
  faultyFs,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  startEngine,
  tmpPair,
} from './helpers.js';

afterEach(cleanupAll);

const LONG = { timeoutMs: 20_000 };
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const names = (u: Unwritten) => ({ files: u.files.map((f) => f.plainRel).sort(), deleted: [...u.deleted].sort(), complete: u.complete });

/** An engine whose writes go through a `ScriptedWriter`, with `files` in the clone and in the workspace. */
async function synced(files: Record<string, string>, overrides: Partial<SyncEngineOptions> = {}) {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (const [rel, text] of Object.entries(files)) await putCipher(pair.repo, keys, rel, text);
  const writer = new ScriptedWriter(pair.repo);
  const { engine, issues } = startEngine(pair, keys, { repoWriter: writer, retryDelaysMs: [0, 0, 0], ...overrides });
  await engine.initialLoad();
  return { pair, keys, writer, engine, issues };
}

/** The engine's own records and queue, to show that a count leaves them alone. */
function insides(engine: SyncEngine) {
  const e = engine as unknown as { state: Map<string, unknown>; queue: unknown[] };
  return { records: JSON.stringify([...e.state]), queued: e.queue.length, stats: engine.stats() };
}

test('a changed, a new and a deleted file and nothing else', async () => {
  const { pair, engine } = await synced({ 'a.txt': 'a1\n', 'dir/b.txt': 'b1\n', 'dir/same.txt': 's\n', 'gone/c.txt': 'c1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  await putPlain(pair.ws, 'new/deep/n.txt', 'n\n');
  await fsp.rm(join(pair.ws, 'gone'), { recursive: true });
  await fsp.mkdir(join(pair.ws, 'empty'));

  const count = await engine.unwritten(LONG);

  expect(names(count)).toEqual({ files: ['a.txt', 'new/deep/n.txt'], deleted: ['gone/c.txt'], complete: true });
  const byName = new Map(count.files.map((f) => [f.plainRel, f]));
  expect(byName.get('a.txt')).toEqual({ plainRel: 'a.txt', baseHash: sha('a1\n'), mtimeMs: (await fsp.stat(join(pair.ws, 'a.txt'))).mtimeMs });
  expect(byName.get('new/deep/n.txt')).not.toHaveProperty('baseHash');
});

test('ignored files are left out, tracked ignored files and conflict copies are not', async () => {
  const { pair, keys, engine } = await synced({ '.gitignore': '*.log\nboth*\nout/\n', 'kept.log': 'k1\n', 'out/kept.txt': 'o1\n', 'both.log': 'base\n' });
  // The clone and the workspace change the same ignored, tracked file: its workspace text becomes a conflict copy.
  await putPlain(pair.ws, 'both.log', 'mine\n');
  const repoRel = await putCipher(pair.repo, keys, 'both.log', 'theirs\n');
  engine.enqueueRepo(repoRel);
  await engine.idle();
  const copy = (await listTree(pair.ws)).find((rel) => rel.startsWith('both.log.sbuild-conflict-'))!;
  await putPlain(pair.ws, copy, 'mine, edited\n');
  // Left out: new ignored files, a draft copy of one, anything below `.git`, a temporary file.
  await putPlain(pair.ws, 'new.log', 'n\n');
  await putPlain(pair.ws, 'new.log.sbuild-draft-20270101T000000Z', 'd\n');
  await putPlain(pair.ws, 'out/new.txt', 'n\n');
  await putPlain(pair.ws, 'sub/.git/config', 'g\n');
  await putPlain(pair.ws, '.sbtmp-0011223344556677', 't\n');
  // Counted: a tracked file in spite of the rules, also below an ignored folder.
  await putPlain(pair.ws, 'kept.log', 'k2\n');
  await putPlain(pair.ws, 'out/kept.txt', 'o2\n');

  expect(names(await engine.unwritten(LONG))).toEqual({ files: [copy, 'kept.log', 'out/kept.txt'].sort(), deleted: [], complete: true });
});

for (const [what, mine, theirs] of [
  ['a file', 'x', 'x'],
  ['a folder', 'x/new.txt', 'x'],
] as const) {
  test(`${what} moved to a conflict copy in the moment the engine stops is counted, also when the count had passed its folder`, async () => {
    let armed = false;
    let stopped: Promise<void> | undefined;
    const faulty = faultyFs([{ method: 'readFile', match: (path) => armed && path.endsWith('held.txt'), times: 1, hold: true }]);
    const fs: SyncFs = {
      ...faulty.fs,
      rename: (async (from: string, to: string) => {
        await faulty.fs.rename(from, to);
        if (to.includes('.sbuild-conflict-')) stopped = engine.dispose();
      }) as SyncFs['rename'],
    };
    const { pair, keys, engine } = await synced({ 'held.txt': 'h1\n', ...(mine === theirs ? { [mine]: 'base\n' } : {}) }, { fs });
    await putPlain(pair.ws, 'held.txt', 'h2\n');
    armed = true;
    // The top folder is read by now, and the count is open.
    const first = engine.unwritten({ timeoutMs: 20_000 });
    await faulty.held;
    await putPlain(pair.ws, mine, 'mine\n');

    engine.enqueueRepo(await putCipher(pair.repo, keys, theirs, 'theirs\n'));
    await vi.waitFor(() => expect(stopped).toBeDefined(), { timeout: 5_000 });
    await stopped;
    faulty.release();
    await first;

    const copies = (await listTree(pair.ws)).filter((rel) => rel.includes('.sbuild-conflict-'));
    expect(copies).toHaveLength(1);
    // Nobody deleted what was moved.
    const expected = { files: ['held.txt', ...copies].sort(), deleted: [], complete: true };
    expect(names(await engine.unwritten(LONG))).toEqual(expected);
    expect(names(await first)).toEqual(expected);
  });
}

test('an edit that waits for a key is counted whatever the rules say', async () => {
  const { pair, keys, engine } = await synced({ '.gitignore': '*.log\n' });
  await putCipher(pair.repo, keys, 'late.log', 'theirs\n', { version: 2, key: Buffer.alloc(32, 7) });
  await putPlain(pair.ws, 'late.log', 'mine\n');
  engine.enqueueWorkspace('late.log');
  await engine.idle();
  expect(engine.pendingVersions()).toEqual([2]);

  expect(names(await engine.unwritten(LONG)).files).toEqual(['late.log']);
});

test('a link is left out, and a file whose place a link took is a deleted one', async (ctx) => {
  const { pair, engine } = await synced({ 'a.txt': 'a\n', 'dir/b.txt': 'b\n' });
  await fsp.rm(join(pair.ws, 'a.txt'));
  await fsp.rename(join(pair.ws, 'dir'), join(dirname(pair.ws), 'elsewhere'));
  try {
    await fsp.symlink(join(dirname(pair.ws), 'elsewhere', 'b.txt'), join(pair.ws, 'a.txt'), 'file');
    await fsp.symlink(join(dirname(pair.ws), 'elsewhere', 'b.txt'), join(pair.ws, 'new-link'), 'file');
    await fsp.symlink(join(dirname(pair.ws), 'elsewhere'), join(pair.ws, 'dir'), 'dir');
  } catch (err) {
    if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') return ctx.skip();
    throw err;
  }

  expect(names(await engine.unwritten(LONG))).toEqual({ files: [], deleted: ['a.txt', 'dir/b.txt'], complete: true });
});

test('a file that took the place of a folder, and a folder that took the place of a file', async () => {
  const { pair, engine } = await synced({ 'a.txt': 'a\n', 'dir/b.txt': 'b\n' });
  await fsp.rm(join(pair.ws, 'a.txt'));
  await putPlain(pair.ws, 'a.txt/inner.txt', 'i\n');
  await fsp.rm(join(pair.ws, 'dir'), { recursive: true });
  await putPlain(pair.ws, 'dir', 'now a file\n');

  expect(names(await engine.unwritten(LONG))).toEqual({ files: ['a.txt/inner.txt', 'dir'], deleted: ['a.txt', 'dir/b.txt'], complete: true });
});

test('a name that cannot be encrypted is counted', async () => {
  const { pair, engine, issues } = await synced({});
  // Not in NFC: the engine refuses the name. Written by its bytes, so the file system keeps it.
  const rel = `${'é'.normalize('NFD')}.txt`;
  await putPlain(pair.ws, rel, 'x\n');
  engine.enqueueWorkspace(rel);
  await engine.idle();
  expect(issues.map((i) => i.code)).toEqual(['INVALID_NAME']);

  expect(names(await engine.unwritten(LONG)).files).toEqual([rel]);
});

test('what cannot be read is counted', async () => {
  const denied = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  const { fs } = faultyFs([
    { method: 'readFile', match: (path) => path.endsWith('locked.txt') && armed, times: 99, error: denied },
    { method: 'readdir', match: (path) => path.endsWith('closed') && armed, times: 99, error: denied },
  ]);
  let armed = false;
  const { engine } = await synced({ 'a.txt': 'a\n', 'locked.txt': 'l\n', 'closed/b.txt': 'b\n' }, { fs });
  armed = true;

  // The folder stands for what it may hold; its tracked file can still be looked at.
  expect(names(await engine.unwritten(LONG))).toEqual({ files: ['closed', 'locked.txt'], deleted: [], complete: true });
  armed = false;
  expect(names(await engine.unwritten(LONG))).toEqual({ files: [], deleted: [], complete: true });
});

test('rules that cannot be read leave the number unknown', async () => {
  let armed = false;
  const { fs } = faultyFs([{ method: 'readFile', match: (path) => path.endsWith('.gitignore') && armed, times: 99 }]);
  const { pair, engine } = await synced({ '.gitignore': '*.log\n' }, { fs });
  await putPlain(pair.ws, 'n.log', 'n\n');
  armed = true;
  expect((await engine.unwritten(LONG)).complete).toBe(false);
  armed = false;
  expect(names(await engine.unwritten(LONG))).toEqual({ files: [], deleted: [], complete: true });
});

test('works after dispose with zeroed keys and changes no counter, record or queue', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'a.txt', 'a1\n');
  const { engine, issues } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  await putPlain(pair.ws, 'b.txt', 'b\n');
  await engine.dispose();
  keys.dispose();
  const before = insides(engine);

  expect(names(await engine.unwritten(LONG))).toEqual({ files: ['a.txt', 'b.txt'], deleted: [], complete: true });
  expect(insides(engine)).toEqual(before);
  expect(issues).toEqual([]);
});

test('a write in flight at the stop is in sent', async () => {
  const { pair, writer, engine } = await synced({ 'a.txt': 'v1\n' });
  await putPlain(pair.ws, 'a.txt', 'v2\n');
  writer.hold();
  engine.enqueueWorkspace('a.txt');
  await writer.held;
  await putPlain(pair.ws, 'a.txt', 'v3\n');
  engine.enqueueWorkspace('a.txt');
  await engine.dispose();

  const { files, complete } = await engine.unwritten(LONG);
  expect(complete).toBe(true);
  expect(files).toEqual([{ plainRel: 'a.txt', baseHash: sha('v1\n'), sent: [sha('v2\n')], mtimeMs: expect.any(Number) }]);
});

test('a batch in flight at the stop is in sent, file by file', async () => {
  const { pair, writer, engine } = await synced({ 'a.txt': 'a1\n' }, { batch: { maxOps: 64, maxBytes: 1 << 20 } });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  await putPlain(pair.ws, 'b.txt', 'b1\n');
  writer.hold();
  const rescan = engine.fullRescan();
  await writer.held;
  await engine.dispose();
  await rescan;

  const { files } = await engine.unwritten(LONG);
  expect(files.map((f) => [f.plainRel, f.baseHash, f.sent]).sort()).toEqual([
    ['a.txt', sha('a1\n'), [sha('a2\n')]],
    ['b.txt', undefined, [sha('b1\n')]],
  ]);
});

test('a write that got no answer is in sent', async () => {
  const { pair, writer, engine } = await synced({ 'a.txt': 'v1\n' }, { retryDelaysMs: [] });
  await putPlain(pair.ws, 'a.txt', 'v2\n');
  writer.next({ kind: 'unanswered' });
  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  expect((await engine.unwritten(LONG)).files).toEqual([{ plainRel: 'a.txt', baseHash: sha('v1\n'), sent: [sha('v2\n')], mtimeMs: expect.any(Number) }]);
});

for (const stopped of [false, true]) {
  const when = stopped ? 'at the stop' : 'without an answer yet';
  test(`a file put back to its old text while a newer one is on its way is counted, ${when}`, async () => {
    const { pair, writer, engine } = await synced({ 'a.txt': 'v1\n' });
    await putPlain(pair.ws, 'a.txt', 'v2\n');
    writer.hold();
    engine.enqueueWorkspace('a.txt');
    await writer.held;
    await putPlain(pair.ws, 'a.txt', 'v1\n');
    if (stopped) await engine.dispose();

    expect((await engine.unwritten(LONG)).files).toEqual([{ plainRel: 'a.txt', baseHash: sha('v1\n'), sent: [sha('v2\n')], mtimeMs: expect.any(Number) }]);
  });

  test(`a file made again while its delete is on its way is counted, ${when}`, async () => {
    const { pair, writer, engine } = await synced({ 'a.txt': 'v1\n' });
    await fsp.rm(join(pair.ws, 'a.txt'));
    writer.hold();
    engine.enqueueWorkspace('a.txt');
    await writer.held;
    await putPlain(pair.ws, 'a.txt', 'v1\n');
    if (stopped) await engine.dispose();

    expect((await engine.unwritten(LONG)).files).toEqual([{ plainRel: 'a.txt', baseHash: sha('v1\n'), mtimeMs: expect.any(Number) }]);
  });

  test(`a new file deleted while it is on its way is a deleted one, ${when}`, async () => {
    const { pair, writer, engine } = await synced({});
    await putPlain(pair.ws, 'a.txt', 'v1\n');
    writer.hold();
    engine.enqueueWorkspace('a.txt');
    await writer.held;
    await fsp.rm(join(pair.ws, 'a.txt'));
    if (stopped) await engine.dispose();

    expect(names(await engine.unwritten(LONG))).toEqual({ files: [], deleted: ['a.txt'], complete: true });
  });
}

test('a new file deleted while a rescan sends it is a deleted one', async () => {
  const { pair, writer, engine } = await synced({});
  await putPlain(pair.ws, 'a.txt', 'v1\n');
  writer.hold();
  const rescan = engine.fullRescan();
  await writer.held;
  await fsp.rm(join(pair.ws, 'a.txt'));

  expect(names(await engine.unwritten(LONG)).deleted).toEqual(['a.txt']);
  writer.release();
  await rescan;
});

test('a write without an answer counts only as long as it may still land', async () => {
  let now = 0;
  const { pair, writer, engine } = await synced({ 'a.txt': 'v1\n' }, { retryDelaysMs: [], clock: () => now, unconfirmedTtlMs: 30_000 });
  await putPlain(pair.ws, 'a.txt', 'v2\n');
  writer.next({ kind: 'unanswered' });
  engine.enqueueWorkspace('a.txt');
  await engine.idle();
  await putPlain(pair.ws, 'a.txt', 'v1\n');

  now = 29_999;
  expect(names(await engine.unwritten(LONG)).files).toEqual(['a.txt']);
  now = 30_000;
  expect(names(await engine.unwritten(LONG)).files).toEqual([]);
});

test('the texts the host may still apply are named oldest first', async () => {
  const { pair, writer, engine } = await synced({ 'a.txt': 'v1\n' }, { retryDelaysMs: [] });
  await putPlain(pair.ws, 'a.txt', 'v2\n');
  writer.next({ kind: 'unanswered' });
  engine.enqueueWorkspace('a.txt');
  await engine.idle();
  await putPlain(pair.ws, 'a.txt', 'v3\n');
  writer.hold();
  engine.enqueueWorkspace('a.txt');
  await writer.held;
  await putPlain(pair.ws, 'a.txt', 'v4\n');

  const { files } = await engine.unwritten(LONG);

  expect(files).toMatchObject([{ plainRel: 'a.txt', baseHash: sha('v1\n'), sent: [sha('v2\n'), sha('v3\n')] }]);
  writer.release();
});

test('an answer that comes while the engine stops is still taken', async () => {
  const { pair, keys, writer, engine } = await synced({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' });
  // `abort` of this writer does not cut the call short: the host finishes it and says so.
  writer.abort = () => writer.release();
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.hold();
  engine.enqueueWorkspace('a.txt');
  await writer.held;
  await engine.dispose();
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a2\n');
  expect(names(await engine.unwritten(LONG))).toEqual({ files: [], deleted: [], complete: true });
});

test('a delete whose answer comes while the engine stops is still taken', async () => {
  const { pair, writer, engine } = await synced({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' });
  writer.abort = () => writer.release();
  await fsp.rm(join(pair.ws, 'a.txt'));
  writer.hold();
  engine.enqueueWorkspace('a.txt');
  await writer.held;
  await engine.dispose();

  expect(names(await engine.unwritten(LONG))).toEqual({ files: [], deleted: [], complete: true });
});

test('does not send a waiting batch', async () => {
  let entered!: () => void;
  const inGap = new Promise<void>((resolve) => (entered = resolve));
  let leave!: () => void;
  const gate = new Promise<void>((resolve) => (leave = resolve));
  let released = false;
  // The rescan stops at one of the new files, with what it has read so far in its batch.
  const fs: SyncFs = {
    ...nodeFs,
    readFile: (async (path: string, ...rest: unknown[]) => {
      if (String(path).endsWith('f3.txt') && !released) {
        entered();
        await gate;
      }
      return (nodeFs.readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as SyncFs['readFile'],
  };
  const { pair, writer, engine } = await synced({}, { fs, batch: { maxOps: 64, maxBytes: 1 << 20 } });
  for (let i = 0; i < 5; i++) await putPlain(pair.ws, `f${i}.txt`, `${i}\n`);
  const rescan = engine.fullRescan();
  await inGap;
  released = true;

  expect(names(await engine.unwritten(LONG)).files).toEqual(['f0.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt']);
  expect(writer.calls).toEqual([]);

  leave();
  await rescan;
  expect(names(await engine.unwritten(LONG)).files).toEqual([]);
});

test('running out of time is unknown and the next call goes on', async () => {
  const looked = new Map<string, number>();
  const fs: SyncFs = {
    ...nodeFs,
    readFile: (async (path: string, ...rest: unknown[]) => {
      looked.set(path, (looked.get(path) ?? 0) + 1);
      return (nodeFs.readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as SyncFs['readFile'],
  };
  const files = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`d${i % 10}/f${i}.txt`, `${i}\n`]));
  const { pair, engine } = await synced(files, { fs });
  looked.clear();

  let calls = 0;
  let count: Unwritten;
  do {
    count = await engine.unwritten({ timeoutMs: 1 });
    calls++;
    if (calls === 1) expect(count.complete).toBe(false);
  } while (!count.complete && calls < 5_000);

  expect(count).toEqual({ files: [], deleted: [], complete: true });
  expect(calls).toBeGreaterThan(2);
  const inWorkspace = [...looked].filter(([path]) => path.startsWith(pair.ws));
  expect(inWorkspace).toHaveLength(500);
  expect(new Set(inWorkspace.map(([, times]) => times))).toEqual(new Set([1]));
});

test('calls at the same time share one walk', async () => {
  const { fs, calls } = faultyFs();
  const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}.txt`, `${i}\n`]));
  const { pair, engine } = await synced(files, { fs });
  await putPlain(pair.ws, 'f7.txt', 'changed\n');
  calls.length = 0;

  const [a, b] = await Promise.all([engine.unwritten(LONG), engine.unwritten(LONG)]);

  expect(names(a)).toEqual({ files: ['f7.txt'], deleted: [], complete: true });
  expect(b).toEqual(a);
  const reads = calls.filter((c) => c.method === 'readFile' && c.paths[0].endsWith('.txt') && !c.paths[0].endsWith('f7.txt'));
  expect(reads).toHaveLength(59);
});

test('fresh starts over', async () => {
  const files = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`f${i}.txt`, `${i}\n`]));
  const { pair, engine } = await synced(files);
  expect((await engine.unwritten({ timeoutMs: 1 })).complete).toBe(false);
  // No event tells of these: a count that only went on could miss the ones it has passed.
  for (let i = 0; i < 200; i += 20) await putPlain(pair.ws, `f${i}.txt`, 'changed\n');

  expect((await engine.unwritten({ timeoutMs: 20_000, fresh: true })).files).toHaveLength(10);
});

test('an unchanged file is read once and then only looked at', async () => {
  const { fs, calls } = faultyFs();
  const { pair, engine } = await synced({ 'a.txt': 'aaaa\n', 'b.txt': 'bbbb\n', 'c.txt': 'cccc\n', 'd.txt': 'dddd\n' }, { fs });
  const readNow = async () => {
    calls.length = 0;
    const count = await engine.unwritten(LONG);
    return { files: names(count).files, read: calls.filter((c) => c.method === 'readFile' && !c.paths[0].endsWith('.gitignore')).length };
  };
  // A time in whole milliseconds, which `utimes` can set again below.
  const back = new Date('2027-01-01T00:00:00Z');
  await fsp.utimes(join(pair.ws, 'b.txt'), back, back);
  // Older than the settling time when they are looked at.
  await pause(80);
  await engine.fullRescan();
  expect(await readNow()).toEqual({ files: [], read: 0 });

  // The same size, and for `b.txt` the same mtime too.
  await putPlain(pair.ws, 'a.txt', 'AAAA\n');
  await putPlain(pair.ws, 'b.txt', 'BBBB\n');
  await fsp.utimes(join(pair.ws, 'b.txt'), back, back);
  expect((await fsp.stat(join(pair.ws, 'b.txt'))).mtimeMs).toBe(back.getTime());
  const second = await readNow();
  expect(second.files).toEqual(['a.txt', 'b.txt']);
  expect(second.read).toBeGreaterThanOrEqual(2);
});

test('a file checked right after its last change is read again', async () => {
  let writes = true;
  let reads = 0;
  // Written again, with what it held, right before every look at it: too soon to trust its times.
  const fs: SyncFs = {
    ...nodeFs,
    lstat: (async (path: string) => {
      if (writes && path.endsWith('a.txt')) await fsp.writeFile(path, 'aaaa\n');
      return nodeFs.lstat(path);
    }) as SyncFs['lstat'],
    readFile: (async (path: string, ...rest: unknown[]) => {
      if (path.endsWith('a.txt')) reads++;
      return (nodeFs.readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as SyncFs['readFile'],
  };
  const { engine } = await synced({ 'a.txt': 'aaaa\n' }, { fs });
  await engine.fullRescan();
  writes = false;
  reads = 0;

  expect(names(await engine.unwritten(LONG)).files).toEqual([]);
  expect(reads).toBe(1);
});

/** A count that ran out of time partway: the engine, and how far it got is unknown. */
async function partway(files: Record<string, string>) {
  const ctx = await synced(files);
  expect((await ctx.engine.unwritten({ timeoutMs: 1 })).complete).toBe(false);
  return ctx;
}
const MANY = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`d${String(i % 6)}/f${i}.txt`, `${i}\n`]));

for (const stopped of [false, true]) {
  test(`a save during the count is seen${stopped ? ' on a stopped engine' : ''}`, async () => {
    const { pair, writer, engine } = await partway(MANY);
    // Nothing gets through any more, on a running engine either.
    writer.next(...Array.from({ length: 400 }, () => ({ kind: 'failed' }) as const));
    if (stopped) await engine.dispose();
    for (const i of [0, 1, 150, 299]) {
      await putPlain(pair.ws, `d${i % 6}/f${i}.txt`, 'changed\n');
      engine.enqueueWorkspace(`d${i % 6}/f${i}.txt`);
    }
    await fsp.rm(join(pair.ws, 'd2'), { recursive: true });
    engine.enqueueWorkspace('d2');
    await fsp.mkdir(join(pair.ws, 'late'));
    await putPlain(pair.ws, 'late/x.txt', 'x\n');
    engine.enqueueWorkspace('late');
    if (!stopped) await engine.dispose();

    const count = names(await engine.unwritten(LONG));
    expect(count.complete).toBe(true);
    expect(count.files).toEqual(['d0/f0.txt', 'd1/f1.txt', 'd0/f150.txt', 'd5/f299.txt', 'late/x.txt'].sort());
    expect(count.deleted).toEqual(Array.from({ length: 50 }, (_, i) => `d2/f${i * 6 + 2}.txt`).sort());
  });
}

test('a changed .gitignore starts the count over', async () => {
  const { pair, engine } = await partway(MANY);
  await engine.dispose();
  await putPlain(pair.ws, 'd0/new.log', 'n\n');
  engine.enqueueWorkspace('d0/new.log');
  const first = await engine.unwritten(LONG);
  expect(names(first).files).toEqual(['d0/new.log']);

  const again = await synced(MANY);
  for (let i = 0; i < 6; i++) await putPlain(again.pair.ws, `d${i}/new.log`, 'n\n');
  await again.engine.dispose();
  expect((await again.engine.unwritten({ timeoutMs: 1 })).complete).toBe(false);
  await putPlain(again.pair.ws, '.gitignore', '*.log\n');
  // With its event, and without one: the files the count has already passed are judged by the new rules too.
  again.engine.enqueueWorkspace('.gitignore');
  expect(names(await again.engine.unwritten(LONG)).files).toEqual(['.gitignore']);
});

test('a .gitignore that changed without an event is found before the answer', async () => {
  const { pair, engine } = await synced(MANY);
  for (let i = 0; i < 6; i++) await putPlain(pair.ws, `d${i}/new.log`, 'n\n');
  await putPlain(pair.ws, '.gitignore', '*.tmp\n');
  await engine.dispose();
  expect((await engine.unwritten({ timeoutMs: 1 })).complete).toBe(false);
  await putPlain(pair.ws, '.gitignore', '*.log\n');

  expect(names(await engine.unwritten(LONG)).files).toEqual(['.gitignore']);
});

test('a file that was written meanwhile is not in the answer', async () => {
  const { pair, writer, engine } = await synced(MANY);
  for (let i = 0; i < 300; i++) await putPlain(pair.ws, `d${i % 6}/f${i}.txt`, `new ${i}\n`);
  const first = await engine.unwritten({ timeoutMs: 1 });
  expect(first.complete).toBe(false);
  await engine.fullRescan();
  expect(writer.writes).toHaveLength(300);

  expect(await engine.unwritten(LONG)).toEqual({ files: [], deleted: [], complete: true });
});

for (const now of ['*.env\n', '']) test(`a path asked about while a count starts over is judged by the rules of then: ${JSON.stringify(now)}`, async () => {
  const { ws } = await tmpPair();
  await putPlain(ws, '.gitignore', '*.env\n');
  await putPlain(ws, 'a.env', 'a\n');
  const reads: Array<() => void> = [];
  const readFile = (async (path: string) => {
    await new Promise<void>((resolve) => reads.push(resolve));
    return nodeFs.readFile(path);
  }) as SyncFs['readFile'];
  const engine: CountedEngine = {
    fs: { ...nodeFs, readFile },
    workspaceRoot: ws,
    neverSynced: () => false,
    record: () => undefined,
    recorded: () => [],
    exempt: () => [],
    isExempt: () => false,
    movedFrom: () => undefined,
    waiting: () => [],
    sent: () => new Map(),
    looks: new Map(),
    stopped: () => true,
  };
  const scan = new UnwrittenScan(engine);
  // The vault asks beside the count (the end step runs both).
  const asked = scan.leftOut('a.env', false);
  await expect.poll(() => reads.length).toBe(1);
  const count = scan.count({ ...LONG, fresh: true });
  await expect.poll(() => reads.length).toBe(2);
  reads[0]();
  await pause(20);
  await putPlain(ws, '.gitignore', now);
  for (const open of reads.splice(1)) open();
  const rest = setInterval(() => reads.splice(0).forEach((open) => open()), 5);
  try {
    expect(await asked).toBe(now !== '');
    expect(names(await count).files).toEqual(now === '' ? ['.gitignore', 'a.env'] : ['.gitignore']);
  } finally {
    clearInterval(rest);
  }
});

/** nodeFs that runs `run` once, before the `nth` lstat of a path `match` accepts, counted from `arm`. */
function beforeLook(match: (path: string) => boolean) {
  let left = 0;
  let run: () => Promise<unknown> = async () => undefined;
  const fs: SyncFs = {
    ...nodeFs,
    lstat: (async (path: string) => {
      if (left > 0 && match(path) && --left === 0) await run();
      return nodeFs.lstat(path);
    }) as SyncFs['lstat'],
  };
  return { fs, arm: (nth: number, fn: () => Promise<unknown>) => ((left = nth), (run = fn)) };
}

test('a file the engine writes after its last look is not in the answer', async () => {
  const { fs, arm } = beforeLook((path) => path.endsWith('.txt'));
  const { pair, writer, engine } = await synced({}, { fs });
  for (let i = 0; i < 20; i++) await putPlain(pair.ws, `f${i}.txt`, `${i}\n`);
  // Each is looked at on the walk and once more at the end, eight at a time: eight are past their last look by then.
  arm(20 + 9, () => engine.fullRescan());

  expect(await engine.unwritten(LONG)).toEqual({ files: [], deleted: [], complete: true });
  expect(writer.writes).toHaveLength(20);
});

for (const answered of [true, false]) {
  test(`a file put back before its newer text is sent is in the answer${answered ? '' : ', also while the host is silent'}`, async () => {
    const { fs, arm } = beforeLook((path) => path.endsWith('z.txt'));
    let atRepo!: () => void;
    const reading = new Promise<void>((resolve) => (atRepo = resolve));
    let goOn!: () => void;
    const gate = new Promise<void>((resolve) => (goOn = resolve));
    let repo: string | undefined;
    const open = (async (path: string, ...rest: unknown[]) => {
      if (repo !== undefined && String(path).startsWith(repo)) {
        atRepo();
        await gate;
      }
      return (nodeFs.open as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as SyncFs['open'];
    const { pair, writer, engine } = await synced({ 'a.txt': 'v1\n' }, { fs: { ...fs, open } });
    if (!answered) writer.hold();
    await putPlain(pair.ws, 'a.txt', 'v2\n');
    repo = pair.repo;
    engine.enqueueWorkspace('a.txt');
    await reading;
    // The engine has read the newer text and sent nothing yet; the count sees the old text again, as recorded.
    await putPlain(pair.ws, 'a.txt', 'v1\n');
    await putPlain(pair.ws, 'z.txt', 'z\n');
    arm(2, async () => {
      goOn();
      await (answered ? engine.idle() : writer.held);
    });

    const { files, complete } = await engine.unwritten(LONG);
    expect(complete).toBe(true);
    expect(new Map(files.map((file) => [file.plainRel, file.baseHash]))).toEqual(new Map([['a.txt', sha(answered ? 'v2\n' : 'v1\n')], ['z.txt', undefined]]));
  });
}

test('a job for the whole workspace that waits for the host does not keep a count from its end', async () => {
  const { pair, writer, engine } = await synced({ 'a.txt': 'a1\n' });
  await putPlain(pair.ws, 'a.txt', 'a2\n');
  writer.hold();
  engine.enqueueWorkspace('');
  await writer.held;

  expect(names(await engine.unwritten({ timeoutMs: 1_000 }))).toEqual({ files: ['a.txt'], deleted: [], complete: true });
  writer.release();
});

for (const back of [false, true]) {
  test(`a folder that became a file before it was read is counted${back ? ', and what it holds once it is a folder again' : ''}`, async () => {
    let dir = '';
    let looks = 0;
    const readdir = (async (path: string, options: never) => {
      if (path === dir && looks === 0) {
        await fsp.rm(dir, { recursive: true });
        await fsp.writeFile(dir, 'a file now\n');
      }
      return nodeFs.readdir(path, options);
    }) as SyncFs['readdir'];
    const lstat = (async (path: string) => {
      if (path === dir && ++looks === 2 && back) {
        await fsp.rm(dir);
        await putPlain(dir, 'new.txt', 'n\n');
      }
      return nodeFs.lstat(path);
    }) as SyncFs['lstat'];
    const { pair, engine } = await synced({}, { fs: { ...nodeFs, readdir, lstat } });
    await putPlain(pair.ws, 'dir/a.txt', 'a\n');
    dir = join(pair.ws, 'dir');

    expect(names(await engine.unwritten(LONG))).toEqual({ files: [back ? 'dir/new.txt' : 'dir'], deleted: [], complete: true });
  });
}

test('a folder that was a file for a moment is looked at again', async () => {
  let dir = '';
  let state: 'folder' | 'file' | 'back' = 'folder';
  let turn: Promise<unknown> = Promise.resolve();
  const readdir = (async (path: string, options: never) => {
    const entries = await nodeFs.readdir(path, options);
    if (path === dir && state === 'folder') {
      await fsp.rm(dir, { recursive: true });
      await fsp.writeFile(dir, 'a file now\n');
      state = 'file';
      engine.enqueueWorkspace('dir');
    }
    return entries;
  }) as SyncFs['readdir'];
  // The first look finds the file, every later one the folder.
  const lstat = ((path: string) => {
    if (path !== dir || state === 'folder') return nodeFs.lstat(path);
    const mine = turn.then(async () => {
      const st = await nodeFs.lstat(path);
      if (state === 'file') {
        await fsp.rm(dir);
        await putPlain(dir, 'new.txt', 'n\n');
        state = 'back';
      }
      return st;
    });
    turn = mine;
    return mine;
  }) as SyncFs['lstat'];
  const { pair, writer, engine } = await synced({ 'busy.txt': 'b1\n' }, { fs: { ...nodeFs, readdir, lstat } });
  // The queue stands still, so only the count looks.
  await putPlain(pair.ws, 'busy.txt', 'b2\n');
  writer.hold();
  engine.enqueueWorkspace('busy.txt');
  await writer.held;
  await putPlain(pair.ws, 'dir/a.txt', 'a\n');
  dir = join(pair.ws, 'dir');

  expect(names(await engine.unwritten(LONG)).files).toEqual(['busy.txt', 'dir/new.txt']);
  writer.release();
});

test('a write that goes out while its put back file is looked at is not missed', async () => {
  // The engine has read the newer text and waits before it sends it; the count looks at the file twice meanwhile.
  let file = '';
  let armed = false;
  let goOn!: () => void;
  const gate = new Promise<void>((resolve) => (goOn = resolve));
  let waiting!: () => void;
  const engineWaits = new Promise<void>((resolve) => (waiting = resolve));
  let looks = 0;
  const open = (async (path: string, ...rest: never[]) => {
    if (armed && /[\\/]repo[\\/]/.test(path)) {
      waiting();
      await gate;
    }
    return nodeFs.open(path, ...rest);
  }) as SyncFs['open'];
  const lstat = (async (path: string) => {
    if (armed && path === file && ++looks === 2) await fsp.writeFile(file, 'v1\n');
    return nodeFs.lstat(path);
  }) as SyncFs['lstat'];
  const readFile = (async (path: string) => {
    const data = await nodeFs.readFile(path);
    if (armed && path === file && looks === 2) {
      goOn();
      await writer.held;
    }
    return data;
  }) as SyncFs['readFile'];
  const { pair, writer, engine } = await synced({ 'a.txt': 'v1\n' }, { fs: { ...nodeFs, open, lstat, readFile } });
  file = join(pair.ws, 'a.txt');
  await putPlain(pair.ws, 'a.txt', 'v2\n');
  writer.hold();
  armed = true;
  engine.enqueueWorkspace('a.txt');
  await engineWaits;
  looks = 0;

  expect(names(await engine.unwritten(LONG))).toEqual({ files: ['a.txt'], deleted: [], complete: true });
  expect(looks).toBeGreaterThanOrEqual(2);
  writer.release();
});

test('a folder that goes at the very end is seen', async () => {
  const { fs, arm } = beforeLook((path) => path.endsWith('x.txt'));
  const { pair, engine } = await synced({ 'd/a.txt': 'a\n', 'd/sub/b.txt': 'b\n' }, { fs });
  await engine.dispose();
  await putPlain(pair.ws, 'x.txt', 'x\n');
  arm(2, async () => {
    await fsp.rm(join(pair.ws, 'd'), { recursive: true });
    engine.enqueueWorkspace('d');
  });

  expect(names(await engine.unwritten(LONG))).toEqual({ files: ['x.txt'], deleted: ['d/a.txt', 'd/sub/b.txt'], complete: true });
});

// ---- against the clone itself ----------------------------------------------------------------

function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What the clone lacks, worked out by decrypting all of it. */
async function difference(pair: Pair, keys: KeyRing): Promise<{ files: string[]; deleted: string[] }> {
  const rules = new IgnoreRules(pair.ws);
  await rules.reload();
  const inClone = new Set((await listTree(pair.repo)).map((rel) => decryptPath(keys.nameKey, rel)));
  const inWorkspace = await listTree(pair.ws);
  const files: string[] = [];
  for (const rel of inWorkspace) {
    const text = await fsp.readFile(join(pair.ws, rel), 'utf8');
    if (inClone.has(rel) ? (await decryptAt(pair.repo, keys, rel)).text !== text : !rules.isIgnored(rel, false)) files.push(rel);
  }
  return { files: files.sort(), deleted: [...inClone].filter((rel) => !inWorkspace.includes(rel)).sort() };
}

test('equals the difference between the workspace and the decrypted clone', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    const rnd = random(seed);
    const pick = (n: number) => Math.floor(rnd() * n);
    const batch = seed % 2 === 0 ? { maxOps: 1 + pick(8), maxBytes: 1 << 20 } : undefined;
    const start = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`d${i % 4}/${i % 3 === 0 ? 'sub/' : ''}f${i}.txt`, `${i}\n`]));
    const { pair, keys, engine } = await synced({ ...start, '.gitignore': '*.log\nskip/\n', 'd1/kept.log': 'k\n' }, { batch });
    const paths = [...Object.keys(start), 'd1/kept.log', 'd2/new.txt', 'd3/x.log', 'skip/y.txt', 'e/f/g.txt', 'z.txt'];
    let stop: Promise<void> | undefined;
    const until = pick(40);
    for (let step = 0; step < 40; step++) {
      if (step === until) stop = engine.dispose();
      const rel = paths[pick(paths.length)];
      const abs = join(pair.ws, rel);
      const what = rnd();
      try {
        if (what < 0.55) await putPlain(pair.ws, rel, `${seed}.${step}\n`);
        else if (what < 0.75) await fsp.rm(abs, { force: true });
        else if (what < 0.85) await fsp.rm(dirname(abs) === pair.ws ? abs : dirname(abs), { recursive: true, force: true });
        else if (what < 0.9) await putPlain(pair.ws, '.gitignore', rnd() < 0.5 ? '*.log\n' : 'skip/\nd2/\n');
        else void engine.fullRescan();
      } catch {
        // A folder went away between two calls of this step.
      }
      if (rnd() < 0.8) engine.enqueueWorkspace(rel);
      if (rnd() < 0.3) await engine.unwritten({ timeoutMs: pick(4) });
      if (rnd() < 0.3) await pause(pick(5));
    }
    await (stop ?? engine.dispose());

    const count = names(await engine.unwritten({ ...LONG, fresh: true }));
    expect({ seed, ...count }).toEqual({ seed, ...(await difference(pair, keys)), complete: true });
  }
}, 60_000);

test('encryptPath is not asked: a count never needs the name key', async () => {
  // A ring whose name key is zeroed from the start would stop the engine at its first path; the count does not look.
  const pair = await tmpPair();
  const keys = new KeyRing(Buffer.alloc(32, 1), { version: 1, key: Buffer.alloc(32, 2) });
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  keys.dispose();

  expect(names(await engine.unwritten(LONG)).files).toEqual(['a.txt']);
  expect(engine.stopped()).toBe(false);
  expect(() => encryptPath(keys.nameKey, 'a.txt')).not.toThrow();
});
