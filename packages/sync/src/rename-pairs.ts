/*
 * Pairing deleted and added files by content (M10 design 5.2). The container calls this with plaintext it has
 * just decrypted; only hashes, sizes and chunk tables come out, and they stay in the container's memory.
 * No editor API here.
 *
 * The measure is git's (diffcore-delta.c): text is cut into chunks at each newline or every 64 bytes, a CR right
 * before a LF is left out, and the score is the bytes both sides share chunk by chunk over the larger size.
 * The M10 Task 1 spike (S1) found the same scores as git 2.56 on its cases.
 */
import { createHash } from 'node:crypto';
import { isMergeableText } from './merge3.js';

/** The lowest score that makes a pair, as git's default `-M50%`. */
export const PAIR_MIN_PERCENT = 50;
/** Stage 2 (one file of a name on each side): git's `min_basename_score`, halfway from 50% to 100%. */
export const PAIR_BASENAME_MIN_PERCENT = 75;
/** A chunk ends at a newline or at this many bytes. */
export const MAX_CHUNK_BYTES = 64;
/** Text above this size gets no chunk table and pairs only when identical (the M4 compare cap). */
export const MAX_CHUNKED_BYTES = 5 * 1024 * 1024;
/** Stage 3 compares every remaining pair only up to this many (for example 64 x 64). */
export const MAX_ALL_PAIRS = 4096;
/** Building one chunk table yields after each this many bytes of input. */
export const FEATURE_YIELD_BYTES = 1024 * 1024;

const COMPARISONS_PER_YIELD = 64;
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
/** A chunk is packed as hash * LEN_SLOTS + length; the length is at most MAX_CHUNK_BYTES. */
const LEN_SLOTS = 128;
/** The estimated memory of features without a chunk table. */
const FEATURE_BASE_MEMORY = 128;

export interface ChunkTable {
  /** Chunk hashes, ascending, each once. */
  readonly hashes: Uint32Array;
  /** The bytes of all chunks with that hash. */
  readonly bytes: Uint32Array;
}

export interface PairFeatures {
  /** SHA-256 of the plaintext, hex. */
  readonly sha256: string;
  readonly size: number;
  /** `isMergeableText`; false above MAX_CHUNKED_BYTES, where it is not checked. */
  readonly text: boolean;
  /** Text up to MAX_CHUNKED_BYTES only. Without it the file pairs only when identical. */
  readonly chunks?: ChunkTable;
  /** Estimated bytes, for a feature cache. */
  readonly memory: number;
}

export interface FeatureOptions {
  readonly yieldNow?: () => Promise<void>;
}

/** The features of one plaintext. Building the chunk table yields every FEATURE_YIELD_BYTES of input. */
export async function pairFeatures(plaintext: Buffer, options: FeatureOptions = {}): Promise<PairFeatures> {
  const sha256 = createHash('sha256').update(plaintext).digest('hex');
  const size = plaintext.length;
  if (size > MAX_CHUNKED_BYTES || !isMergeableText(plaintext)) {
    return { sha256, size, text: false, memory: FEATURE_BASE_MEMORY };
  }
  const chunks = await chunkTable(plaintext, options.yieldNow);
  return { sha256, size, text: true, chunks, memory: FEATURE_BASE_MEMORY + 8 * chunks.hashes.length };
}

async function chunkTable(data: Buffer, yieldNow: (() => Promise<void>) | undefined): Promise<ChunkTable> {
  // Grown as chunks come: sized to the input, a 5 MiB file would take 40 MB here at once.
  let packed = new Float64Array(Math.max(16, data.length >>> 5));
  let count = 0;
  const push = (value: number): void => {
    if (count === packed.length) {
      const grown = new Float64Array(packed.length * 2);
      grown.set(packed);
      packed = grown;
    }
    packed[count++] = value;
  };
  let hash = FNV_OFFSET;
  let n = 0;
  const end = data.length;
  for (let start = 0; start < end; start += FEATURE_YIELD_BYTES) {
    const stop = Math.min(end, start + FEATURE_YIELD_BYTES);
    for (let i = start; i < stop; i++) {
      const c = data[i] as number;
      if (c === 0x0d && i + 1 < end && data[i + 1] === 0x0a) continue;
      hash = Math.imul(hash ^ c, FNV_PRIME) >>> 0;
      n++;
      if (n === MAX_CHUNK_BYTES || c === 0x0a) {
        push(hash * LEN_SLOTS + n);
        hash = FNV_OFFSET;
        n = 0;
      }
    }
    if (yieldNow !== undefined) await yieldNow();
  }
  if (n > 0) push(hash * LEN_SLOTS + n);
  const sorted = packed.subarray(0, count).sort();
  const hashes = new Uint32Array(count);
  const bytes = new Uint32Array(count);
  let distinct = 0;
  for (let i = 0; i < count; i++) {
    const value = sorted[i] as number;
    const h = Math.floor(value / LEN_SLOTS);
    const length = value - h * LEN_SLOTS;
    if (distinct > 0 && hashes[distinct - 1] === h) {
      bytes[distinct - 1] = (bytes[distinct - 1] as number) + length;
    } else {
      hashes[distinct] = h;
      bytes[distinct] = length;
      distinct++;
    }
  }
  return { hashes: hashes.slice(0, distinct), bytes: bytes.slice(0, distinct) };
}

/**
 * The bytes both files share, chunk by chunk. Undefined when either has no chunk table, when the smaller is below
 * half of the larger (it could not reach 50%), or when both are empty (identical files pair in stage 1).
 */
export function commonBytes(a: PairFeatures, b: PairFeatures): number | undefined {
  if (a.chunks === undefined || b.chunks === undefined) return undefined;
  const small = Math.min(a.size, b.size);
  const big = Math.max(a.size, b.size);
  if (big === 0 || 2 * small < big) return undefined;
  const x = a.chunks;
  const y = b.chunks;
  let i = 0;
  let j = 0;
  let sum = 0;
  while (i < x.hashes.length && j < y.hashes.length) {
    const hx = x.hashes[i] as number;
    const hy = y.hashes[j] as number;
    if (hx < hy) i++;
    else if (hx > hy) j++;
    else {
      sum += Math.min(x.bytes[i] as number, y.bytes[j] as number);
      i++;
      j++;
    }
  }
  return sum;
}

/** One candidate: its features once read, or why it was not. */
export interface PairSide {
  readonly plainRel: string;
  readonly features?: PairFeatures;
  readonly unread?: 'waiting-keys' | 'unreadable';
}

export interface PairInput {
  readonly deleted: readonly PairSide[];
  readonly added: readonly PairSide[];
  /** Candidate-kind entries left out because their name did not decrypt or repeated a path. */
  readonly unseen: number;
  /** Candidates were left unread by a read cap. */
  readonly capped: boolean;
}

export interface RenamePair {
  readonly oldRel: string;
  readonly newRel: string;
  /** floor(100 * common / larger size); 100 for identical files. */
  readonly percent: number;
  readonly stage: 1 | 2 | 3;
}

/** Why stages were skipped. A screen notice shows `cap` and `unreadable`; `waiting-keys` is not shown. */
export type PairSkip = 'cap' | 'unreadable' | 'waiting-keys';

export interface PairResult {
  readonly pairs: readonly RenamePair[];
  readonly skipped?: PairSkip;
  /** A candidate waited for a key: pair again when keys change. */
  readonly waitingKeys: boolean;
}

export interface PairOptions {
  readonly yieldNow?: () => Promise<void>;
  /** Checked at the start and after each yield. */
  readonly cancelled?: () => boolean;
  readonly maxAllPairs?: number;
}

interface Candidate {
  readonly rel: string;
  readonly features: PairFeatures;
  readonly base: string;
  readonly segments: readonly string[];
  /** Position in code point order (UTF-8 byte order) among its side. */
  readonly rank: number;
}

interface Match {
  readonly old: Candidate;
  readonly next: Candidate;
  readonly sameBase: boolean;
  readonly suffix: number;
}

interface Scored extends Match {
  readonly common: number;
  readonly big: number;
}

const CANCELLED = Symbol('cancelled');

/**
 * Pairs deleted with added files (design 5.2): identical content (stage 1), one file of a name on each side at
 * PAIR_BASENAME_MIN_PERCENT or more (stage 2), then every remaining pair when there are at most `maxAllPairs`
 * (stage 3). On an incomplete screen (a candidate unread, unseen or capped) only stage 1 runs, and only for content
 * that exactly one read deleted file and one read added file have. Undefined when cancelled.
 */
export async function pairRenames(input: PairInput, options: PairOptions = {}): Promise<PairResult | undefined> {
  const { yieldNow, cancelled } = options;
  const maxAllPairs = options.maxAllPairs ?? MAX_ALL_PAIRS;
  if (cancelled?.() === true) return undefined;

  const everyone = [...input.deleted, ...input.added];
  const waitingKeys = everyone.some((s) => s.features === undefined && s.unread === 'waiting-keys');
  const unreadable = input.unseen > 0 || everyone.some((s) => s.features === undefined && s.unread !== 'waiting-keys');
  const complete = !input.capped && !unreadable && !waitingKeys;
  const reason: PairSkip | undefined = input.capped ? 'cap' : unreadable ? 'unreadable' : waitingKeys ? 'waiting-keys' : undefined;
  const result = (pairs: RenamePair[], skipped: PairSkip | undefined): PairResult =>
    skipped === undefined ? { pairs, waitingKeys } : { pairs, skipped, waitingKeys };

  const deleted = candidates(input.deleted);
  const added = candidates(input.added);
  const pairs: RenamePair[] = [];
  const usedOld = new Set<Candidate>();
  const usedNew = new Set<Candidate>();
  const take = (m: Match, percent: number, stage: 1 | 2 | 3): void => {
    usedOld.add(m.old);
    usedNew.add(m.next);
    pairs.push({ oldRel: m.old.rel, newRel: m.next.rel, percent, stage });
  };

  // Stage 1: identical content.
  const groups = new Map<string, { old: Candidate[]; next: Candidate[] }>();
  for (const c of deleted) {
    const group = groups.get(c.features.sha256);
    if (group === undefined) groups.set(c.features.sha256, { old: [c], next: [] });
    else group.old.push(c);
  }
  for (const c of added) groups.get(c.features.sha256)?.next.push(c);
  const identical: Match[] = [];
  for (const group of groups.values()) {
    if (group.next.length === 0) continue;
    if (!complete) {
      // An unread file could be the better match, or one of the same content.
      if (group.old.length === 1 && group.next.length === 1) identical.push(match(group.old[0] as Candidate, group.next[0] as Candidate));
      continue;
    }
    for (const old of group.old) for (const next of group.next) identical.push(match(old, next));
  }
  identical.sort(tieOrder);
  for (const m of identical) if (!usedOld.has(m.old) && !usedNew.has(m.next)) take(m, 100, 1);
  if (!complete) return result(pairs, reason);

  let comparisons = 0;
  const compare = async (old: Candidate, next: Candidate): Promise<number | undefined | typeof CANCELLED> => {
    const common = commonBytes(old.features, next.features);
    if (++comparisons % COMPARISONS_PER_YIELD === 0) {
      await yieldNow?.();
      if (cancelled?.() === true) return CANCELLED;
    }
    return common;
  };

  // Stage 2: a name that one remaining deleted file and one remaining added file have.
  const leftOld = deleted.filter((c) => !usedOld.has(c));
  const leftNew = added.filter((c) => !usedNew.has(c));
  const oldByBase = byBase(leftOld);
  const newByBase = byBase(leftNew);
  for (const [base, olds] of oldByBase) {
    const nexts = newByBase.get(base);
    if (olds.length !== 1 || nexts === undefined || nexts.length !== 1) continue;
    const old = olds[0] as Candidate;
    const next = nexts[0] as Candidate;
    const common = await compare(old, next);
    if (common === CANCELLED) return undefined;
    if (common === undefined) continue;
    const big = Math.max(old.features.size, next.features.size);
    if (100 * common >= PAIR_BASENAME_MIN_PERCENT * big) take(match(old, next), Math.floor((100 * common) / big), 2);
  }

  // Stage 3: every remaining pair, within the cap.
  const restOld = leftOld.filter((c) => !usedOld.has(c));
  const restNew = leftNew.filter((c) => !usedNew.has(c));
  if (restOld.length * restNew.length > maxAllPairs) return result(pairs, 'cap');
  const scored: Scored[] = [];
  for (const old of restOld) {
    for (const next of restNew) {
      const common = await compare(old, next);
      if (common === CANCELLED) return undefined;
      if (common === undefined) continue;
      const big = Math.max(old.features.size, next.features.size);
      if (100 * common >= PAIR_MIN_PERCENT * big) scored.push({ ...match(old, next), common, big });
    }
  }
  // Higher score first: compare common/big by cross products (both below 2^23, so exact).
  scored.sort((p, q) => q.common * p.big - p.common * q.big || tieOrder(p, q));
  for (const s of scored) if (!usedOld.has(s.old) && !usedNew.has(s.next)) take(s, Math.floor((100 * s.common) / s.big), 3);
  return result(pairs, undefined);
}

/** The read sides in UTF-8 byte order of their paths, so that every stage walks them in the same order whatever the input order. */
function candidates(sides: readonly PairSide[]): Candidate[] {
  const read = sides.filter((s): s is PairSide & { features: PairFeatures } => s.features !== undefined);
  read.sort((a, b) => compareCodePoints(a.plainRel, b.plainRel));
  return read.map((s, rank) => {
    const segments = s.plainRel.split('/');
    return { rel: s.plainRel, features: s.features, base: segments[segments.length - 1] as string, segments, rank };
  });
}

function byBase(list: readonly Candidate[]): Map<string, Candidate[]> {
  const map = new Map<string, Candidate[]>();
  for (const c of list) {
    const same = map.get(c.base);
    if (same === undefined) map.set(c.base, [c]);
    else same.push(c);
  }
  return map;
}

function match(old: Candidate, next: Candidate): Match {
  let suffix = 0;
  const a = old.segments;
  const b = next.segments;
  while (suffix < a.length && suffix < b.length && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return { old, next, sameBase: old.base === next.base, suffix };
}

/** Same name first, then more equal path segments from the end, then the old path and the new path in byte order. */
function tieOrder(p: Match, q: Match): number {
  if (p.sameBase !== q.sameBase) return p.sameBase ? -1 : 1;
  if (p.suffix !== q.suffix) return q.suffix - p.suffix;
  if (p.old.rank !== q.old.rank) return p.old.rank - q.old.rank;
  return p.next.rank - q.next.rank;
}

/** UTF-8 byte order, which is code point order. Plain `<` compares UTF-16 units and puts U+10000.. before U+E000... */
function compareCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const surrogateX = x >= 0xd800 && x <= 0xdfff;
    const surrogateY = y >= 0xd800 && y <= 0xdfff;
    if (surrogateX !== surrogateY) return surrogateX ? 1 : -1;
    return x - y;
  }
  return a.length - b.length;
}
