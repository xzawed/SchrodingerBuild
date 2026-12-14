import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptFile, encryptPath, parseHeader } from '@sbuild/crypto';
import type { SyncEngine, SyncEngineOptions, SyncIssue } from '../src/engine.js';
import { isRetryable, nodeFs } from '../src/fs-util.js';
import { KeyRing } from '../src/keyring.js';
import { type RepoWrite, type RepoWriter, directRepoWriter } from '../src/repo-writer.js';
import {
  PROJECT_ID,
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

const keys0 = makeKeys();
const cipher = (text: string) =>
  encryptFile({ key: keys0.active.key, projectId: PROJECT_ID, dekVersion: 1, relPath: 'x', plaintext: Buffer.from(text) });
const nonceOf = (data: Buffer) => parseHeader(data).nonce.toString('hex');

// ---- direct writer -------------------------------------------------------------------------

test('put with expect absent writes a new file and answers changed when a file is already there', async () => {
  const dir = await tmpDir();
  const writer = directRepoWriter(nodeFs, dir);
  const first = cipher('first');

  expect(await writer.apply([{ op: 'put', repoRel: 'a/b', data: first, expect: { kind: 'absent' } }])).toEqual([{ kind: 'ok' }]);
  expect(await fsp.readFile(join(dir, 'a', 'b'))).toEqual(first);

  expect(await writer.apply([{ op: 'put', repoRel: 'a/b', data: cipher('second'), expect: { kind: 'absent' } }])).toEqual([
    { kind: 'changed' },
  ]);
  expect(await fsp.readFile(join(dir, 'a', 'b'))).toEqual(first);
  expect(await listTree(dir)).toEqual(['a/b']);
});

test('put with a nonce expect answers changed when the nonce differs or the target is a folder', async () => {
  const dir = await tmpDir();
  const writer = directRepoWriter(nodeFs, dir);
  const first = cipher('first');
  const second = cipher('second');
  await fsp.writeFile(join(dir, 'f'), first);
  await fsp.mkdir(join(dir, 'd'));

  const results = await writer.apply([
    { op: 'put', repoRel: 'f', data: second, expect: { kind: 'nonce', nonce: nonceOf(first) } },
    { op: 'put', repoRel: 'f', data: cipher('third'), expect: { kind: 'nonce', nonce: nonceOf(first) } },
    { op: 'put', repoRel: 'd', data: cipher('x'), expect: { kind: 'nonce', nonce: nonceOf(first) } },
    { op: 'put', repoRel: 'd', data: cipher('x'), expect: { kind: 'absent' } },
    { op: 'put', repoRel: 'missing', data: cipher('x'), expect: { kind: 'nonce', nonce: nonceOf(first) } },
  ]);

  expect(results).toEqual([{ kind: 'ok' }, { kind: 'changed' }, { kind: 'changed' }, { kind: 'changed' }, { kind: 'changed' }]);
  expect(await fsp.readFile(join(dir, 'f'))).toEqual(second);
  expect((await fsp.lstat(join(dir, 'd'))).isDirectory()).toBe(true);
  expect(existsSync(join(dir, 'missing'))).toBe(false);
});

test('remove deletes only a matching nonce and answers ok for a missing file', async () => {
  const dir = await tmpDir();
  const writer = directRepoWriter(nodeFs, dir);
  const data = cipher('x');
  await fsp.writeFile(join(dir, 'f'), data);
  await fsp.mkdir(join(dir, 'd'));

  expect(await writer.apply([{ op: 'remove', repoRel: 'f', nonce: nonceOf(cipher('other')) }])).toEqual([{ kind: 'changed' }]);
  expect(existsSync(join(dir, 'f'))).toBe(true);
  expect(
    await writer.apply([
      { op: 'remove', repoRel: 'f', nonce: nonceOf(data) },
      { op: 'remove', repoRel: 'f', nonce: nonceOf(data) },
      { op: 'remove', repoRel: 'd', nonce: nonceOf(data) },
    ]),
  ).toEqual([{ kind: 'ok' }, { kind: 'ok' }, { kind: 'changed' }]);
  expect(existsSync(join(dir, 'f'))).toBe(false);
  expect(existsSync(join(dir, 'd'))).toBe(true);
});

test('prune returns the levels removed, ok with 0 for a missing folder, changed for a file', async () => {
  const dir = await tmpDir();
  const writer = directRepoWriter(nodeFs, dir);
  await fsp.mkdir(join(dir, 'a', 'b', 'c'), { recursive: true });
  await fsp.mkdir(join(dir, 'k', 'b', 'c'), { recursive: true });
  await fsp.writeFile(join(dir, 'k', 'keep'), 'x');
  await fsp.writeFile(join(dir, 'f'), 'x');

  expect(
    await writer.apply([
      { op: 'prune', repoRel: 'a/b/c' },
      { op: 'prune', repoRel: 'k/b/c' },
      { op: 'prune', repoRel: 'missing' },
      { op: 'prune', repoRel: 'f' },
    ]),
  ).toEqual([{ kind: 'ok', levels: 3 }, { kind: 'ok', levels: 2 }, { kind: 'ok', levels: 0 }, { kind: 'changed' }]);
  expect(await fsp.readdir(dir)).toEqual(['f', 'k']);
  expect(await fsp.readdir(join(dir, 'k'))).toEqual(['keep']);
});

test('the direct writer answers changed under a linked folder and touches nothing outside', async () => {
  const dir = await tmpDir();
  const outside = await tmpDir();
  const writer = directRepoWriter(nodeFs, dir);
  const kept = cipher('kept');
  await fsp.writeFile(join(outside, 'b'), kept);
  await fsp.mkdir(join(outside, 'f'));
  // A junction needs no admin rights on Windows; elsewhere the type is a folder symlink.
  await fsp.symlink(outside, join(dir, 'l'), process.platform === 'win32' ? 'junction' : 'dir');

  expect(
    await writer.apply([
      { op: 'put', repoRel: 'l/a', data: cipher('a'), expect: { kind: 'absent' } },
      { op: 'remove', repoRel: 'l/b', nonce: nonceOf(kept) },
      { op: 'mkdir', repoRel: 'l/e' },
      { op: 'prune', repoRel: 'l/f' },
    ]),
  ).toEqual(Array(4).fill({ kind: 'changed' }));
  expect((await fsp.readdir(outside)).sort()).toEqual(['b', 'f']);
  expect((await fsp.lstat(join(dir, 'l'))).isSymbolicLink()).toBe(true);
});

test('EROFS is not retryable', () => {
  expect(isRetryable({ code: 'EROFS' })).toBe(false);
});

// ---- the engine through a writer -------------------------------------------------------------

const FIXED = new Date('2026-12-14T00:00:00Z');

function scriptedEngine(pair: Pair, keys: KeyRing, overrides: Partial<SyncEngineOptions> = {}) {
  const writer = new ScriptedWriter(pair.repo);
  const started = startEngine(pair, keys, {
    fs: readOnlyRepoFs(pair.repo),
    repoWriter: writer,
    retryDelaysMs: [0, 0, 0],
    now: () => FIXED,
    ...overrides,
  });
  return { ...started, writer };
}

const puts = (writes: RepoWrite[]) => writes.filter((w): w is Extract<RepoWrite, { op: 'put' }> => w.op === 'put');

async function scenario(pair: Pair, keys: KeyRing, overrides: Partial<SyncEngineOptions>): Promise<{ engine: SyncEngine; issues: SyncIssue[] }> {
  const source = await tmpDir();
  for (const [rel, text] of Object.entries({
    'imp/a.txt': 'imported\n',
    'keep.txt': 'keep\n',
    'd/1.txt': '1\n',
    'd/sub/2.txt': '2\n',
    k: 'file k\n',
    'c.txt': 'base\n',
  })) {
    await putPlain(source, rel, text);
  }
  const { engine, issues } = startEngine(pair, keys, { now: () => FIXED, retryDelaysMs: [0, 0, 0], ...overrides });
  await engine.initialLoad();
  await engine.importFrom(source);

  await putPlain(pair.ws, 'keep.txt', 'edited\n');
  engine.enqueueWorkspace('keep.txt');
  await putPlain(pair.ws, 'new/sub/n.txt', 'n\n');
  engine.enqueueWorkspace('new');
  await fsp.unlink(join(pair.ws, 'imp', 'a.txt'));
  engine.enqueueWorkspace('imp/a.txt');
  await fsp.rm(join(pair.ws, 'd'), { recursive: true });
  engine.enqueueWorkspace('d');
  await fsp.unlink(join(pair.ws, 'k'));
  await putPlain(pair.ws, 'k/x.txt', 'x\n');
  engine.enqueueWorkspace('k');
  await engine.idle();

  await putPlain(pair.ws, 'c.txt', 'mine\n');
  await putCipher(pair.repo, keys, 'c.txt', 'theirs\n');
  engine.enqueueWorkspace('c.txt');
  await engine.idle();

  await engine.addKey(2, Buffer.from(V2));
  engine.setActive(2);
  await engine.rekeyRepo();

  // The git loop's two entry points write the repo as well.
  const keepRel = encryptPath(keys.nameKey, 'keep.txt');
  const baseCipher = await fsp.readFile(join(pair.repo, ...keepRel.split('/')));
  expect(await engine.writeMergeResult({ plainRel: 'keep.txt', repoRel: keepRel, baseCipher, text: Buffer.from('merged\n') })).toBe('written');
  const settleRel = encryptPath(keys.nameKey, 'new/sub/n.txt');
  expect(await engine.settlePath({ plainRel: 'new/sub/n.txt', repoRel: settleRel, deleteWorkspace: true })).toBe('absent');

  await fsp.writeFile(join(pair.repo, '.sbtmp-stale'), 'x');
  await engine.fullRescan();
  return { engine, issues };
}

const NAME_KEY = randomBytes(32);
const V1 = randomBytes(32);
const V2 = randomBytes(32);
const sameKeys = () => new KeyRing(Buffer.from(NAME_KEY), { version: 1, key: Buffer.from(V1) });

test('the engine writes the repo only through the writer', async () => {
  const direct = await tmpPair();
  const directKeys = sameKeys();
  const expected = await scenario(direct, directKeys, {});

  const pair = await tmpPair();
  const keys = sameKeys();
  const writer = new ScriptedWriter(pair.repo);
  const { engine, issues } = await scenario(pair, keys, { fs: readOnlyRepoFs(pair.repo), repoWriter: writer });

  expect(issues.filter((i) => i.code === 'IO_ERROR')).toEqual([]);
  expect(issues).toEqual(expected.issues);
  expect(issues.map((i) => i.code)).toEqual(['CONFLICT']);
  const ws = await listTree(pair.ws);
  expect(ws).toEqual(await listTree(direct.ws));
  expect(ws).toContain('k/x.txt');
  expect(ws.some((rel) => rel.includes('conflict'))).toBe(true);
  expect(ws).not.toContain('new/sub/n.txt');
  expect((await decryptAt(pair.repo, keys, 'keep.txt')).text).toBe('merged\n');
  expect(await listTree(pair.repo)).toEqual(await listTree(direct.repo));
  expect(await listTree(pair.repo)).toHaveLength(ws.length);
  for (const rel of ws) expect(await decryptAt(pair.repo, keys, rel)).toEqual(await decryptAt(direct.repo, directKeys, rel));
  expect(new Set(writer.writes.map((w) => w.op))).toEqual(new Set(['put', 'remove', 'mkdir', 'prune']));
  expect(engine.stats()).toEqual(expected.engine.stats());
});

test('state changes only after ok', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  writer.next({ kind: 'changed' });

  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  expect(puts(writer.writes)).toHaveLength(1);
  expect(engine.stats().repoWrites).toBe(0);
  expect(await listTree(pair.repo)).toEqual([]);
  expect(issues).toEqual([]);

  // Not recorded as synced: the next pass writes it.
  engine.enqueueWorkspace('a.txt');
  await engine.idle();
  expect(engine.stats().repoWrites).toBe(1);
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('a\n');
});

test('a put that finds a file git wrote meanwhile answers changed and the reverse pass keeps both texts', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const writer = new ScriptedWriter(pair.repo);
  let raced = false;
  // Git writes the file after the engine's own check and before the writer's.
  const racing = {
    apply: async (writes: readonly RepoWrite[]) => {
      if (!raced) {
        raced = true;
        await putCipher(pair.repo, keys, 'a.txt', 'theirs\n');
      }
      return writer.apply(writes);
    },
    removeTemps: () => writer.removeTemps(),
  };
  const { engine, issues } = startEngine(pair, keys, { fs: readOnlyRepoFs(pair.repo), repoWriter: racing, now: () => FIXED });
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'mine\n');

  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  const first = puts(writer.writes)[0];
  expect(first).toMatchObject({ repoRel: encryptPath(keys.nameKey, 'a.txt'), expect: { kind: 'absent' } });
  expect((await decryptAt(pair.repo, keys, 'a.txt')).text).toBe('theirs\n');
  expect(await fsp.readFile(join(pair.ws, 'a.txt'), 'utf8')).toBe('theirs\n');
  const copy = (await listTree(pair.ws)).find((rel) => rel !== 'a.txt');
  expect(copy).toBeDefined();
  expect(await fsp.readFile(join(pair.ws, copy!), 'utf8')).toBe('mine\n');
  expect(engine.stats().conflicts).toBe(1);
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'a.txt' }]);
});

test('failed retries the path with a new write', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  writer.next({ kind: 'failed' });

  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  const sent = puts(writer.writes);
  expect(sent).toHaveLength(2);
  expect(sent[0].repoRel).toBe(sent[1].repoRel);
  expect(nonceOf(sent[0].data)).not.toBe(nonceOf(sent[1].data));
  expect(engine.stats().repoWrites).toBe(1);
  expect(issues).toEqual([]);
});

test('failed past the retry limit reports IO_ERROR', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  writer.next({ kind: 'failed' }, { kind: 'failed' }, { kind: 'failed' }, { kind: 'failed' });

  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  expect(puts(writer.writes)).toHaveLength(4);
  expect(engine.stats().repoWrites).toBe(0);
  expect(issues).toEqual([{ code: 'IO_ERROR', plainRel: 'a.txt' }]);
});

test('a result count that differs from the writes counts as failed', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const writer = new ScriptedWriter(pair.repo);
  let calls = 0;
  const short = {
    apply: async (writes: readonly RepoWrite[]) => (++calls === 1 ? [] : writer.apply(writes)),
    removeTemps: () => writer.removeTemps(),
  };
  const { engine, issues } = startEngine(pair, keys, { fs: readOnlyRepoFs(pair.repo), repoWriter: short, retryDelaysMs: [0] });
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');

  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  expect(calls).toBe(2);
  expect(engine.stats().repoWrites).toBe(1);
  expect(issues).toEqual([]);
});

test('rejected reports REPO_WRITE_REJECTED once and does not retry', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  writer.next({ kind: 'rejected' });

  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  expect(writer.writes).toHaveLength(1);
  expect(engine.stats().repoWrites).toBe(0);
  expect(issues).toEqual([{ code: 'REPO_WRITE_REJECTED', repoRel: encryptPath(keys.nameKey, 'a.txt') }]);
});

test('no-session counts repoUnapplied and does not retry', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  writer.next({ kind: 'no-session' });

  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  expect(writer.writes).toHaveLength(1);
  expect(engine.stats()).toMatchObject({ repoWrites: 0, repoUnapplied: 1 });
  expect(issues).toEqual([]);
});

test('unconfirmed and unanswered are retried as failed (until Task 4 remembers them)', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  writer.next({ kind: 'unconfirmed' }, { kind: 'unanswered' });

  engine.enqueueWorkspace('a.txt');
  await engine.idle();

  expect(puts(writer.writes)).toHaveLength(3);
  expect(engine.stats().repoWrites).toBe(1);
  expect(issues).toEqual([]);
});

async function oldVersionRepo(): Promise<{ pair: Pair; keys: KeyRing; repoRel: string; oldNonce: string }> {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, 'a.txt', 'a\n');
  const oldNonce = nonceOf(await fsp.readFile(join(pair.repo, repoRel)));
  return { pair, keys, repoRel, oldNonce };
}

test('rekey passes the old nonce as expect and counts changed', async () => {
  const { pair, keys, repoRel, oldNonce } = await oldVersionRepo();
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();
  await engine.addKey(2, randomBytes(32));
  engine.setActive(2);
  writer.next({ kind: 'changed' });

  expect(await engine.rekeyRepo()).toMatchObject({ version: 2, rewritten: 0, changed: 1, failed: 0 });

  expect(puts(writer.writes)).toEqual([expect.objectContaining({ repoRel, expect: { kind: 'nonce', nonce: oldNonce } })]);
  expect(engine.stats().repoWrites).toBe(0);
  expect(issues).toEqual([]);
});

test('a rejected rekey write reports REPO_WRITE_REJECTED and counts failed', async () => {
  const { pair, keys, repoRel } = await oldVersionRepo();
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();
  await engine.addKey(2, randomBytes(32));
  engine.setActive(2);
  writer.next({ kind: 'rejected' });

  expect(await engine.rekeyRepo()).toMatchObject({ rewritten: 0, changed: 0, failed: 1 });
  expect(issues).toEqual([{ code: 'REPO_WRITE_REJECTED', repoRel }]);
});

test('a rekey write without a session counts failed without a report', async () => {
  const { pair, keys } = await oldVersionRepo();
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();
  await engine.addKey(2, randomBytes(32));
  engine.setActive(2);
  writer.next({ kind: 'no-session' });

  expect(await engine.rekeyRepo()).toMatchObject({ rewritten: 0, failed: 1 });
  expect(engine.stats().repoUnapplied).toBe(1);
  expect(issues).toEqual([]);
});

test("dispose calls the writer's abort and does not wait for a write in flight", async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, writer } = scriptedEngine(pair, keys);
  await engine.initialLoad();
  await putPlain(pair.ws, 'a.txt', 'a\n');
  writer.hold();

  engine.enqueueWorkspace('a.txt');
  await writer.held;
  await engine.dispose();

  expect(writer.aborts).toBe(1);
  expect(engine.stats()).toMatchObject({ repoWrites: 0, repoUnapplied: 1 });
  expect(await listTree(pair.repo)).toEqual([]);
});

test('forwardDir sends mkdir only for a folder the repo does not have', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'dir/sub/a.txt', 'a\n');
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();

  await engine.fullRescan();
  expect(writer.writes).toEqual([]);

  await fsp.mkdir(join(pair.ws, 'dir', 'empty'));
  await engine.fullRescan();
  expect(writer.writes).toEqual([{ op: 'mkdir', repoRel: encryptPath(keys.nameKey, 'dir/empty') }]);
  expect((await fsp.lstat(join(pair.repo, encryptPath(keys.nameKey, 'dir/empty')))).isDirectory()).toBe(true);
  expect(issues).toEqual([]);
});

test('a remove that fails still prunes the folders the removes before it emptied', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'd/a/1.txt', '1\n');
  await putCipher(pair.repo, keys, 'd/b/2.txt', '2\n');
  const writer = new ScriptedWriter(pair.repo);
  let removes = 0;
  // The second remove fails once; the retry no longer sees the file the first one removed.
  const failing: RepoWriter = {
    apply: async (writes) => (writes[0]?.op === 'remove' && ++removes === 2 ? [{ kind: 'failed' }] : writer.apply(writes)),
    removeTemps: () => writer.removeTemps(),
  };
  const { engine, issues } = startEngine(pair, keys, {
    fs: readOnlyRepoFs(pair.repo),
    repoWriter: failing,
    retryDelaysMs: [0, 0, 0],
    now: () => FIXED,
  });
  await engine.initialLoad();

  await fsp.rm(join(pair.ws, 'd'), { recursive: true });
  engine.enqueueWorkspace('d');
  await engine.idle();

  expect(removes).toBe(3);
  expect(await fsp.readdir(pair.repo)).toEqual(['.git']);
  expect(engine.stats().repoDeletes).toBe(2);
  expect(issues).toEqual([]);
});

test("a prune that throws after a failed remove does not replace the remove's error", async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, 'd/a/1.txt', '1\n');
  await putCipher(pair.repo, keys, 'd/b/2.txt', '2\n');
  const writer = new ScriptedWriter(pair.repo);
  let removes = 0;
  let prunes = 0;
  // The second remove fails (retryable); the prune after it throws an error the retry would not retry.
  const failing: RepoWriter = {
    apply: async (writes) => {
      if (writes[0]?.op === 'remove' && ++removes === 2) return [{ kind: 'failed' }];
      if (writes[0]?.op === 'prune' && ++prunes === 1) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
      return writer.apply(writes);
    },
    removeTemps: () => writer.removeTemps(),
  };
  const { engine, issues } = startEngine(pair, keys, {
    fs: readOnlyRepoFs(pair.repo),
    repoWriter: failing,
    retryDelaysMs: [0, 0, 0],
    now: () => FIXED,
  });
  await engine.initialLoad();

  await fsp.rm(join(pair.ws, 'd'), { recursive: true });
  engine.enqueueWorkspace('d');
  await engine.idle();

  expect(issues).toEqual([]);
  expect(removes).toBe(3);
  expect(engine.stats().repoDeletes).toBe(2);
});

test('deleting a folder of 200 files sends 200 removes and one prune per parent folder', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (let i = 0; i < 100; i++) {
    await putCipher(pair.repo, keys, `big/f${i}.txt`, `${i}\n`);
    await putCipher(pair.repo, keys, `big/sub/g${i}.txt`, `${i}\n`);
  }
  const { engine, writer, issues } = scriptedEngine(pair, keys);
  await engine.initialLoad();

  await fsp.rm(join(pair.ws, 'big'), { recursive: true });
  engine.enqueueWorkspace('big');
  await engine.idle();

  expect(writer.writes.filter((w) => w.op === 'remove')).toHaveLength(200);
  expect(writer.writes.filter((w) => w.op === 'prune')).toEqual([
    { op: 'prune', repoRel: encryptPath(keys.nameKey, 'big/sub') },
    { op: 'prune', repoRel: encryptPath(keys.nameKey, 'big') },
  ]);
  expect(writer.writes).toHaveLength(202);
  expect(await fsp.readdir(pair.repo)).toEqual(['.git']);
  expect(engine.stats().repoDeletes).toBe(200);
  expect(issues).toEqual([]);
});
