import { expect, test, vi } from 'vitest';
import { encryptFile } from '@sbuild/crypto';
import { MAX_OBJECT_BYTES, MAX_READ_OBJECTS } from '@sbuild/ext-protocol';
import { type GitObjectRead, type PairFeatures, pairFeatures } from '@sbuild/sync';
import type { Fetched } from '../src/git-model.js';
import {
  FEATURE_CACHE_MAX_BYTES,
  FEATURE_CACHE_MAX_ENTRIES,
  type FetchBatch,
  FeatureCache,
  MAX_WORKSPACE_CANDIDATE_BYTES,
  PAIR_RETRY_DELAYS_MS,
  type WorkspaceFiles,
  blobKey,
  fileKey,
  readBlobFeatures,
  readFileFeatures,
  serialFetcher,
} from '../src/pair-reads.js';

// ---- fakes -----------------------------------------------------------------------------------

const oid = (n: number) => n.toString(16).padStart(40, '0');
const CIPHER = 'CIPHER:';
const cipher = (text: string) => Buffer.from(CIPHER + text);
const plain = (n: number) => `content ${n}\n`;

/** Decrypts the fake ciphertext; a blob whose text starts with a kind name returns that kind. */
function fakeEngine(version = 1) {
  return {
    readGitObject: vi.fn((data: Buffer, _plainRel: string): GitObjectRead => {
      const text = data.subarray(CIPHER.length).toString();
      if (text.startsWith('missing-key')) return { kind: 'missing-key', version };
      if (text.startsWith('unavailable')) return { kind: 'unavailable', version };
      if (text.startsWith('rejected')) return { kind: 'rejected', code: 'TAMPERED' };
      if (text.startsWith('stopped')) return { kind: 'stopped' };
      return { kind: 'ok', plaintext: Buffer.from(text), version };
    }),
  };
}

type Answer = (ids: readonly string[], call: number) => Map<string, Fetched> | undefined | Promise<Map<string, Fetched> | undefined>;

/** A host fetch that records its calls and how many ran at once. */
function fakeFetch(answer: Answer = (ids) => dataFor(ids)) {
  const calls: string[][] = [];
  let running = 0;
  let maxRunning = 0;
  const fetch: FetchBatch = async (ids) => {
    calls.push([...ids]);
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((resolve) => setTimeout(resolve, 1));
    try {
      return await answer(ids, calls.length);
    } finally {
      running--;
    }
  };
  return { fetch, calls, maxRunning: () => maxRunning };
}

/** The blob for oid(n) holds plain(n), or the text in `texts` when given. */
function dataFor(ids: readonly string[], texts: Record<string, string> = {}): Map<string, Fetched> {
  return new Map(ids.map((id) => [id, { kind: 'data', data: cipher(texts[id] ?? plain(Number.parseInt(id, 16))) } as Fetched]));
}

const blobs = (count: number, from = 1) => Array.from({ length: count }, (_, i) => ({ oid: oid(from + i), plainRel: `dir/f${from + i}.txt` }));
const never = () => false;
const noSleep = { sleep: async () => {} };

const features = (memory: number, sha = 'x'): PairFeatures => ({ sha256: sha, size: 0, memory });

// ---- blobs -----------------------------------------------------------------------------------

test('blobs are read in the given order, MAX_READ_OBJECTS per call, one call at a time', async () => {
  expect(MAX_READ_OBJECTS).toBe(8);
  const host = fakeFetch();
  const list = blobs(20);
  const out = await readBlobFeatures(fakeEngine(), host.fetch, new FeatureCache(), list, never, noSleep);
  expect(host.calls.map((c) => c.length)).toEqual([8, 8, 4]);
  expect(host.calls.flat()).toEqual(list.map((b) => b.oid));
  expect(host.maxRunning()).toBe(1);
  expect(out.map((r) => r.kind)).toEqual(list.map(() => 'features'));
  const first = out[0];
  expect(first?.kind === 'features' && first.features.sha256).toBe((await pairFeatures(Buffer.from(plain(1)))).sha256);
});

test('readGitObject gets each blob with its own path', async () => {
  const engine = fakeEngine();
  const list = [...blobs(3), { oid: oid(2), plainRel: 'other/f2.txt' }];
  const host = fakeFetch();
  await readBlobFeatures(engine, host.fetch, new FeatureCache(), list, never, noSleep);
  const pairs = (rows: string[][]) => rows.map((r) => r.join(' @ ')).sort();
  expect(pairs(engine.readGitObject.mock.calls.map(([data, rel]) => [data.toString(), rel]))).toEqual(
    pairs(list.map((b) => [cipher(plain(Number.parseInt(b.oid, 16))).toString(), b.plainRel])),
  );
  // The same blob for two paths is fetched once.
  expect(host.calls.flat()).toEqual([oid(1), oid(2), oid(3)]);
});

test('a failed call is retried after yielding and then succeeds', async () => {
  expect(PAIR_RETRY_DELAYS_MS).toEqual([100, 400, 1600]);
  const sleep = vi.fn(async (_ms: number) => {});
  const host = fakeFetch((ids, call) => (call <= 2 ? undefined : dataFor(ids)));
  const out = await readBlobFeatures(fakeEngine(), host.fetch, new FeatureCache(), blobs(3), never, { sleep });
  expect(out.map((r) => r.kind)).toEqual(['features', 'features', 'features']);
  expect(host.calls.length).toBe(3);
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([100, 400]);
});

test('three failed retries leave the blobs unreadable', async () => {
  const sleep = vi.fn(async (_ms: number) => {});
  const whole = fakeFetch(() => undefined);
  const cache = new FeatureCache();
  const out = await readBlobFeatures(fakeEngine(), whole.fetch, cache, blobs(2), never, { sleep });
  expect(out).toEqual([
    { kind: 'unread', why: 'unreadable' },
    { kind: 'unread', why: 'unreadable' },
  ]);
  expect(whole.calls.length).toBe(4);
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([100, 400, 1600]);
  expect(cache.stats().entries).toBe(0);
  // A `failed` item inside an answer is retried alone, the same way.
  const partial = fakeFetch((ids) => {
    const map = dataFor(ids);
    if (map.has(oid(2))) map.set(oid(2), { kind: 'failed' });
    return map;
  });
  const out2 = await readBlobFeatures(fakeEngine(), partial.fetch, new FeatureCache(), blobs(3), never, noSleep);
  expect(out2.map((r) => r.kind)).toEqual(['features', 'unread', 'features']);
  expect(partial.calls).toEqual([[oid(1), oid(2), oid(3)], [oid(2)], [oid(2)], [oid(2)]]);
});

test('too-large is excluded, missing and unknown are unreadable', async () => {
  const host = fakeFetch(
    (ids) =>
      new Map<string, Fetched>([
        [ids[0] as string, { kind: 'too-large' }],
        [ids[1] as string, { kind: 'missing' }],
        [ids[2] as string, { kind: 'unknown' }],
      ]),
  );
  const out = await readBlobFeatures(fakeEngine(), host.fetch, new FeatureCache(), blobs(3), never, noSleep);
  expect(out).toEqual([{ kind: 'excluded' }, { kind: 'unread', why: 'unreadable' }, { kind: 'unread', why: 'unreadable' }]);
  expect(host.calls.length).toBe(1);
});

test('engine read kinds map to features, waiting, unreadable or cancelled', async () => {
  const texts = { [oid(1)]: 'fine\n', [oid(2)]: 'missing-key', [oid(3)]: 'unavailable', [oid(4)]: 'rejected', [oid(5)]: 'stopped' };
  const host = fakeFetch((ids) => dataFor(ids, texts));
  const out = await readBlobFeatures(fakeEngine(7), host.fetch, new FeatureCache(), blobs(5), never, noSleep);
  expect(out.map((r) => (r.kind === 'unread' ? r.why : r.kind))).toEqual(['features', 'waiting-keys', 'unreadable', 'unreadable', 'cancelled']);
  const isDestroyed = vi.fn((version: number) => version === 7);
  const destroyed = await readBlobFeatures(fakeEngine(7), fakeFetch((ids) => dataFor(ids, texts)).fetch, new FeatureCache(), blobs(2), never, {
    ...noSleep,
    isDestroyed,
  });
  expect(destroyed.map((r) => (r.kind === 'unread' ? r.why : r.kind))).toEqual(['features', 'unreadable']);
  expect(isDestroyed).toHaveBeenCalledWith(7);
});

test('a stopped engine ends the whole read', async () => {
  const engine = fakeEngine();
  const host = fakeFetch((ids) => dataFor(ids, { [oid(2)]: 'stopped' }));
  const cache = new FeatureCache();
  const out = await readBlobFeatures(engine, host.fetch, cache, blobs(12), never, noSleep);
  expect(out[0]?.kind).toBe('features');
  expect(out.slice(1)).toEqual(Array.from({ length: 11 }, () => ({ kind: 'cancelled' })));
  // Neither the rest of the batch is decrypted nor the next batch fetched.
  expect(engine.readGitObject).toHaveBeenCalledTimes(2);
  expect(host.calls.length).toBe(1);
  expect(cache.stats().entries).toBe(1);
});

test('a cancel during the retry wait sends no more calls', async () => {
  let stop = false;
  const sleep = vi.fn(async (_ms: number) => {
    stop = true;
  });
  const host = fakeFetch(() => undefined);
  const out = await readBlobFeatures(fakeEngine(), host.fetch, new FeatureCache(), blobs(2), () => stop, { sleep });
  expect(out).toEqual([{ kind: 'cancelled' }, { kind: 'cancelled' }]);
  expect(host.calls.length).toBe(1);
  expect(sleep).toHaveBeenCalledTimes(1);
});

test('a cancel during the yield before a retry skips the wait', async () => {
  let stop = false;
  const sleep = vi.fn(async (_ms: number) => {});
  // Queued before the retry's own yield, so it runs first.
  const host = fakeFetch(() => {
    setImmediate(() => {
      stop = true;
    });
    return undefined;
  });
  const out = await readBlobFeatures(fakeEngine(), host.fetch, new FeatureCache(), blobs(1), () => stop, { sleep });
  expect(out).toEqual([{ kind: 'cancelled' }]);
  expect(sleep).not.toHaveBeenCalled();
});

test('cached features are not read again', async () => {
  const cache = new FeatureCache();
  const host = fakeFetch();
  const engine = fakeEngine();
  await readBlobFeatures(engine, host.fetch, cache, blobs(2), never, noSleep);
  expect(cache.get(blobKey(oid(1), 'dir/f1.txt'))).toBeDefined();
  const again = await readBlobFeatures(engine, host.fetch, cache, blobs(2), never, noSleep);
  expect(again.map((r) => r.kind)).toEqual(['features', 'features']);
  expect(host.calls.length).toBe(1);
  await readBlobFeatures(engine, host.fetch, cache, [{ oid: oid(1), plainRel: 'moved/f1.txt' }], never, noSleep);
  expect(host.calls).toEqual([[oid(1), oid(2)], [oid(1)]]);
  expect(blobKey(oid(1), 'a')).toBe(`b\u0000${oid(1)}\u0000a`);
});

test('clear cancels a read in flight and caches nothing from it', async () => {
  const cache = new FeatureCache();
  let stop = false;
  const host = fakeFetch((ids, call) => {
    if (call === 2) {
      cache.clear();
      stop = true;
    }
    return dataFor(ids);
  });
  const out = await readBlobFeatures(fakeEngine(), host.fetch, cache, blobs(12), () => stop, noSleep);
  expect(out.slice(0, 8).every((r) => r.kind === 'features')).toBe(true);
  expect(out.slice(8)).toEqual(Array.from({ length: 4 }, () => ({ kind: 'cancelled' })));
  expect(cache.stats().entries).toBe(0);
  expect(host.calls.length).toBe(2);
  // Cancelled before it starts: no host call at all.
  const idle = fakeFetch();
  const none = await readBlobFeatures(fakeEngine(), idle.fetch, new FeatureCache(), blobs(2), () => true, noSleep);
  expect(none).toEqual([{ kind: 'cancelled' }, { kind: 'cancelled' }]);
  expect(idle.calls.length).toBe(0);
});

test('serialFetcher sends one call at a time and at most MAX_READ_OBJECTS ids', async () => {
  const sent: string[][] = [];
  let running = 0;
  let maxRunning = 0;
  const host = {
    readObjects: async (ids: string[]) => {
      sent.push(ids);
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
      return { ok: true, objects: ids.map((id) => ({ id, data: cipher('x').toString('base64') })) };
    },
  };
  const fetch = serialFetcher(host);
  const [a, b] = await Promise.all([fetch(blobs(10).map((x) => x.oid)), fetch([oid(50)])]);
  expect(maxRunning).toBe(1);
  expect(sent.map((s) => s.length)).toEqual([8, 2, 1]);
  expect(a?.size).toBe(10);
  expect(b?.get(oid(50))?.kind).toBe('data');
  const failing = serialFetcher({ readObjects: async () => ({ ok: false, reason: 'failed' }) });
  expect(await failing([oid(1)])).toBeUndefined();
});

// ---- workspace files --------------------------------------------------------------------------

function fakeFiles(entries: Record<string, { data?: Buffer; size?: number; mtimeMs?: number; regular?: boolean; readFails?: boolean }>) {
  const reads: string[] = [];
  const files: WorkspaceFiles = {
    stat: async (rel) => {
      const e = entries[rel];
      if (e === undefined || e.regular === false) return undefined;
      return { size: e.size ?? e.data?.length ?? 0, mtimeMs: e.mtimeMs ?? 1000 };
    },
    read: async (rel) => {
      reads.push(rel);
      const e = entries[rel];
      if (e === undefined || e.readFails === true) return undefined;
      return e.data;
    },
  };
  return { files, reads, entries };
}

test('workspace files are keyed by size and mtime', async () => {
  const cache = new FeatureCache();
  const { files, reads, entries } = fakeFiles({ 'a.txt': { data: Buffer.from('one\n') }, 'b.txt': { data: Buffer.from('two\n') } });
  const first = await readFileFeatures(files, cache, ['a.txt', 'b.txt'], never);
  expect(first.map((r) => r.kind)).toEqual(['features', 'features']);
  expect(fileKey('a.txt', 4, 1000)).toBe('w\u0000a.txt\u00004\u00001000');
  expect(cache.get(fileKey('a.txt', 4, 1000))).toBeDefined();
  await readFileFeatures(files, cache, ['a.txt', 'b.txt'], never);
  expect(reads).toEqual(['a.txt', 'b.txt']);
  entries['a.txt'] = { data: Buffer.from('one!\n') };
  entries['b.txt'] = { data: Buffer.from('two\n'), mtimeMs: 2000 };
  const changed = await readFileFeatures(files, cache, ['a.txt', 'b.txt'], never);
  expect(reads).toEqual(['a.txt', 'b.txt', 'a.txt', 'b.txt']);
  const a = changed[0];
  expect(a?.kind === 'features' && a.features.size).toBe(5);
});

test('workspace files larger than any readable blob are not read', async () => {
  expect(MAX_WORKSPACE_CANDIDATE_BYTES).toBe(MAX_OBJECT_BYTES - 53);
  // What encryption adds to a file: the largest one read is a blob of exactly the host's cap.
  const empty = { key: Buffer.alloc(32, 1), projectId: '7a1b2c3d-0000-4000-8000-000000000000', dekVersion: 1, relPath: 'a', plaintext: Buffer.alloc(0) };
  expect(MAX_OBJECT_BYTES - MAX_WORKSPACE_CANDIDATE_BYTES).toBe(encryptFile(empty).length);
  const { files, reads } = fakeFiles({
    'big.log': { size: MAX_WORKSPACE_CANDIDATE_BYTES + 1 },
    'small.txt': { data: Buffer.alloc(16, 'a'), size: 16 },
    'link': { regular: false },
    'gone.txt': { readFails: true, size: 3 },
  });
  const out = await readFileFeatures(files, new FeatureCache(), ['big.log', 'link', 'gone.txt', 'small.txt'], never);
  expect(out.map((r) => (r.kind === 'unread' ? r.why : r.kind))).toEqual(['excluded', 'excluded', 'unreadable', 'features']);
  expect(reads).toEqual(['gone.txt', 'small.txt']);
});

test('a workspace file whose stat fails is unreadable, not excluded', async () => {
  const { files, reads } = fakeFiles({ 'a.txt': { data: Buffer.from('a\n') } });
  const failing: WorkspaceFiles = {
    stat: async (rel) => {
      if (rel === 'broken.txt') throw new Error('EIO');
      return files.stat(rel);
    },
    read: files.read,
  };
  const out = await readFileFeatures(failing, new FeatureCache(), ['broken.txt', 'a.txt'], never);
  expect(out.map((r) => (r.kind === 'unread' ? r.why : r.kind))).toEqual(['unreadable', 'features']);
  expect(reads).toEqual(['a.txt']);
});

test('a workspace file that changes while it is read is not cached', async () => {
  const cache = new FeatureCache();
  // stat says 3 bytes, the read gets 5: written in between.
  const { files } = fakeFiles({ 'a.txt': { data: Buffer.from('abcd\n'), size: 3 } });
  const out = await readFileFeatures(files, cache, ['a.txt'], never);
  expect(out.map((r) => r.kind)).toEqual(['features']);
  expect(cache.stats().entries).toBe(0);
});

test('a cancelled file read returns cancelled for the rest', async () => {
  let stop = false;
  const { files, reads } = fakeFiles({ 'a.txt': { data: Buffer.from('a\n') }, 'b.txt': { data: Buffer.from('b\n') } });
  const wrapped: WorkspaceFiles = {
    stat: files.stat,
    read: async (rel) => {
      const data = await files.read(rel);
      stop = true;
      return data;
    },
  };
  const cache = new FeatureCache();
  const out = await readFileFeatures(wrapped, cache, ['a.txt', 'b.txt'], () => stop);
  expect(out).toEqual([{ kind: 'cancelled' }, { kind: 'cancelled' }]);
  expect(reads).toEqual(['a.txt']);
  expect(cache.stats().entries).toBe(0);
});

// ---- cache ------------------------------------------------------------------------------------

test('the cache drops the oldest past its caps', () => {
  expect(FEATURE_CACHE_MAX_ENTRIES).toBe(8192);
  expect(FEATURE_CACHE_MAX_BYTES).toBe(32 * 1024 * 1024);
  const cache = new FeatureCache();
  for (let i = 0; i < FEATURE_CACHE_MAX_ENTRIES; i++) cache.set(`k${i}`, features(128));
  expect(cache.stats()).toEqual({ entries: FEATURE_CACHE_MAX_ENTRIES, bytes: 128 * FEATURE_CACHE_MAX_ENTRIES });
  // Reading k0 makes it the newest, so k1 goes first.
  expect(cache.get('k0')).toBeDefined();
  cache.set('extra', features(128));
  expect(cache.get('k1')).toBeUndefined();
  expect(cache.get('k0')).toBeDefined();
  expect(cache.stats().entries).toBe(FEATURE_CACHE_MAX_ENTRIES);

  const bytes = new FeatureCache();
  const eighth = FEATURE_CACHE_MAX_BYTES / 8;
  for (let i = 0; i < 8; i++) bytes.set(`m${i}`, features(eighth));
  expect(bytes.stats().bytes).toBe(FEATURE_CACHE_MAX_BYTES);
  bytes.set('m8', features(1));
  expect(bytes.get('m0')).toBeUndefined();
  expect(bytes.stats()).toEqual({ entries: 8, bytes: FEATURE_CACHE_MAX_BYTES - eighth + 1 });
  // Setting a key again replaces its size.
  bytes.set('m5', features(1));
  expect(bytes.stats().bytes).toBe(FEATURE_CACHE_MAX_BYTES - 2 * eighth + 2);
  // One feature over the whole cap is not kept and drops nothing.
  bytes.set('huge', features(FEATURE_CACHE_MAX_BYTES + 1));
  expect(bytes.get('huge')).toBeUndefined();
  expect(bytes.stats().entries).toBe(8);
  bytes.clear();
  expect(bytes.stats()).toEqual({ entries: 0, bytes: 0 });
});
