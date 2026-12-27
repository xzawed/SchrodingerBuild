/*
 * Reads for rename pairing (M10 design 5.3 "읽기", "특징 캐시", 5.4, 5.7): deleted-side blobs through the host's
 * `readObjects`, added-side files from the workspace, both turned into features right away. Only features are kept
 * (hashes, sizes, chunk tables); the plaintext of a read is dropped once its features are made. No editor API here.
 */
import { HEADER_LENGTH, TAG_LENGTH } from '@sbuild/crypto';
import { MAX_OBJECT_BYTES, MAX_READ_OBJECTS } from '@sbuild/ext-protocol';
import { type PairFeatures, pairFeatures } from '@sbuild/sync';
import type { EngineLike } from './session.js';
import { type Fetched, fetchObjects } from './git-model.js';

/** One session's cache: 4096 deleted and 4096 added candidates. */
export const FEATURE_CACHE_MAX_ENTRIES = 8192;
export const FEATURE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
/** After a failed call or a `failed` item: yield, then wait these before each of three reads again. */
export const PAIR_RETRY_DELAYS_MS: readonly number[] = [100, 400, 1600];
/**
 * No readable blob has more plaintext than this (the host caps ciphertext at MAX_OBJECT_BYTES, and a v1 file adds its
 * header and tag), so a larger workspace file can pair with nothing and is not read.
 */
export const MAX_WORKSPACE_CANDIDATE_BYTES = MAX_OBJECT_BYTES - (HEADER_LENGTH + TAG_LENGTH);

/** The path is part of a blob's key: the same blob decrypts only with its own path. */
export const blobKey = (oid: string, plainRel: string): string => `b\u0000${oid}\u0000${plainRel}`;
export const fileKey = (plainRel: string, size: number, mtimeMs: number): string => `w\u0000${plainRel}\u0000${size}\u0000${mtimeMs}`;

/** Least recently used first out, past either cap. */
export class FeatureCache {
  private readonly entries = new Map<string, PairFeatures>();
  private bytes = 0;

  get(key: string): PairFeatures | undefined {
    const features = this.entries.get(key);
    if (features !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, features);
    }
    return features;
  }

  set(key: string, features: PairFeatures): void {
    this.drop(key);
    // One entry past the whole cap would empty the cache and then not fit.
    if (features.memory > FEATURE_CACHE_MAX_BYTES) return;
    this.entries.set(key, features);
    this.bytes += features.memory;
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= FEATURE_CACHE_MAX_ENTRIES && this.bytes <= FEATURE_CACHE_MAX_BYTES) break;
      this.drop(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  stats(): { entries: number; bytes: number } {
    return { entries: this.entries.size, bytes: this.bytes };
  }

  private drop(key: string): void {
    const old = this.entries.get(key);
    if (old === undefined) return;
    this.entries.delete(key);
    this.bytes -= old.memory;
  }
}

/** One host call: the answer per id, undefined when the call failed as a whole. */
export type FetchBatch = (ids: readonly string[]) => Promise<Map<string, Fetched> | undefined>;

/** `MAX_READ_OBJECTS` ids per call, one call at a time, for callers with no read line of their own. */
export function serialFetcher(host: { readObjects(ids: string[]): PromiseLike<unknown> }): FetchBatch {
  let tail: Promise<unknown> = Promise.resolve();
  return (ids) => {
    const run = tail.then(async () => {
      const out = new Map<string, Fetched>();
      for (let i = 0; i < ids.length; i += MAX_READ_OBJECTS) {
        const part = ids.slice(i, i + MAX_READ_OBJECTS);
        const answer = await fetchObjects(host, part);
        if (answer === undefined) {
          // One call failed as a whole: undefined as for a single call; within a longer list, its ids read as failed.
          if (ids.length <= MAX_READ_OBJECTS) return undefined;
          for (const id of part) out.set(id, { kind: 'failed' });
          continue;
        }
        for (const [id, fetched] of answer) out.set(id, fetched);
      }
      return out;
    });
    tail = run.catch(() => undefined);
    return run;
  };
}

export type FeatureRead =
  | { kind: 'features'; features: PairFeatures }
  | { kind: 'unread'; why: 'waiting-keys' | 'unreadable' }
  /** Host too-large, or a workspace file past MAX_WORKSPACE_CANDIDATE_BYTES or not a regular file. */
  | { kind: 'excluded' }
  | { kind: 'cancelled' };

export interface PairReadOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  /** A key version the session has learned was destroyed: its blobs will never be readable. */
  readonly isDestroyed?: (version: number) => boolean;
}

const yieldNow = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const CANCELLED: FeatureRead = { kind: 'cancelled' };
const UNREADABLE: FeatureRead = { kind: 'unread', why: 'unreadable' };

/**
 * Features of each blob as decrypted with its path, in the order given. Blobs not in the cache are fetched
 * MAX_READ_OBJECTS at a time, one call after the other; a call that fails, or an item it answers as `failed`, is read
 * again up to three times. Nothing read after `cancelled()` turns true is cached; the rest of the list is `cancelled`.
 */
export async function readBlobFeatures(
  engine: Pick<EngineLike, 'readGitObject'>,
  fetch: FetchBatch,
  cache: FeatureCache,
  blobs: ReadonlyArray<{ oid: string; plainRel: string }>,
  cancelled: () => boolean,
  options: PairReadOptions = {},
): Promise<FeatureRead[]> {
  const sleep = options.sleep ?? defaultSleep;
  const isDestroyed = options.isDestroyed ?? (() => false);
  const out: Array<FeatureRead | undefined> = blobs.map(() => undefined);
  // The paths that want each blob not cached, in first-seen order.
  const wanted = new Map<string, Array<{ index: number; plainRel: string }>>();
  blobs.forEach((blob, index) => {
    const cached = cache.get(blobKey(blob.oid, blob.plainRel));
    if (cached !== undefined) {
      out[index] = { kind: 'features', features: cached };
      return;
    }
    const paths = wanted.get(blob.oid);
    if (paths === undefined) wanted.set(blob.oid, [{ index, plainRel: blob.plainRel }]);
    else paths.push({ index, plainRel: blob.plainRel });
  });

  const finish = (): FeatureRead[] => out.map((read) => read ?? CANCELLED);
  const ids = [...wanted.keys()];
  for (let start = 0; start < ids.length; start += MAX_READ_OBJECTS) {
    let pending = ids.slice(start, start + MAX_READ_OBJECTS);
    for (let attempt = 0; pending.length > 0; attempt++) {
      if (attempt > 0) {
        if (attempt > PAIR_RETRY_DELAYS_MS.length) {
          for (const id of pending) for (const { index } of wanted.get(id) ?? []) out[index] = UNREADABLE;
          break;
        }
        await yieldNow();
        if (cancelled()) return finish();
        await sleep(PAIR_RETRY_DELAYS_MS[attempt - 1] as number);
      }
      if (cancelled()) return finish();
      const answer = await fetch(pending);
      if (cancelled()) return finish();
      if (answer === undefined) continue;
      const failed: string[] = [];
      for (const id of pending) {
        const fetched = answer.get(id) ?? { kind: 'failed' };
        if (fetched.kind === 'failed') {
          failed.push(id);
          continue;
        }
        for (const { index, plainRel } of wanted.get(id) ?? []) {
          const read = await blobRead(engine, fetched, plainRel, isDestroyed);
          // `stopped`: the engine has halted, so every later read would be refused too.
          if (read.kind === 'cancelled' || cancelled()) return finish();
          if (read.kind === 'features') {
            // After the plaintext's scope is gone.
            await yieldNow();
            if (cancelled()) return finish();
            cache.set(blobKey(id, plainRel), read.features);
          }
          out[index] = read;
        }
      }
      pending = failed;
    }
  }
  return finish();
}

async function blobRead(
  engine: Pick<EngineLike, 'readGitObject'>,
  fetched: Exclude<Fetched, { kind: 'failed' }>,
  plainRel: string,
  isDestroyed: (version: number) => boolean,
): Promise<FeatureRead> {
  if (fetched.kind === 'too-large') return { kind: 'excluded' };
  if (fetched.kind !== 'data') return UNREADABLE;
  let read;
  try {
    read = engine.readGitObject(fetched.data, plainRel);
  } catch {
    return UNREADABLE;
  }
  switch (read.kind) {
    case 'ok':
      return { kind: 'features', features: await pairFeatures(read.plaintext, { yieldNow }) };
    case 'missing-key':
      return isDestroyed(read.version) ? UNREADABLE : { kind: 'unread', why: 'waiting-keys' };
    case 'stopped':
      return CANCELLED;
    default:
      return UNREADABLE;
  }
}

export interface WorkspaceFiles {
  /** Regular files only: undefined for anything else or a file that is gone. */
  stat(plainRel: string): Promise<{ size: number; mtimeMs: number } | undefined>;
  read(plainRel: string): Promise<Buffer | undefined>;
}

/**
 * Features of each workspace file, in the order given, keyed by path, size and modification time. A file larger
 * than MAX_WORKSPACE_CANDIDATE_BYTES is not read. A file whose size changed between `stat` and `read` is used but
 * not cached. After `cancelled()` turns true the rest of the list is `cancelled`.
 */
export async function readFileFeatures(
  files: WorkspaceFiles,
  cache: FeatureCache,
  plainRels: readonly string[],
  cancelled: () => boolean,
): Promise<FeatureRead[]> {
  const out: FeatureRead[] = [];
  const rest = (): FeatureRead[] => [...out, ...plainRels.slice(out.length).map(() => CANCELLED)];
  for (const plainRel of plainRels) {
    if (cancelled()) return rest();
    let stat: { size: number; mtimeMs: number } | undefined;
    try {
      stat = await files.stat(plainRel);
    } catch {
      // Not known to be something other than a file: the screen is incomplete.
      if (cancelled()) return rest();
      out.push(UNREADABLE);
      continue;
    }
    if (cancelled()) return rest();
    if (stat === undefined || stat.size > MAX_WORKSPACE_CANDIDATE_BYTES) {
      out.push({ kind: 'excluded' });
      continue;
    }
    const key = fileKey(plainRel, stat.size, stat.mtimeMs);
    const cached = cache.get(key);
    if (cached !== undefined) {
      out.push({ kind: 'features', features: cached });
      continue;
    }
    let data: Buffer | undefined;
    try {
      data = await files.read(plainRel);
    } catch {
      data = undefined;
    }
    if (cancelled()) return rest();
    if (data === undefined) {
      out.push(UNREADABLE);
      continue;
    }
    if (data.length > MAX_WORKSPACE_CANDIDATE_BYTES) {
      out.push({ kind: 'excluded' });
      continue;
    }
    const features = await pairFeatures(data, { yieldNow });
    const unchanged = data.length === stat.size;
    // The plaintext is not held across the yield.
    data = undefined;
    await yieldNow();
    if (cancelled()) return rest();
    if (unchanged) cache.set(key, features);
    out.push({ kind: 'features', features });
  }
  return out;
}
