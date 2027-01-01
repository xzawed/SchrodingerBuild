/*
 * The line comparison of blame and of a merge, with a bound on its time. It runs synchronously in the extension host.
 * Lines of source code cost milliseconds, but two texts that repeat a few different lines in different orders cost a
 * time that grows with the square of their length, and neither a line count nor a count of equal lines tells the two
 * apart beforehand. So the work itself is bounded.
 *
 * The loop is `LCS` of node-diff3 4.0.0, which has no way to stop: MIT License, Copyright (c) 2006, 2008 Tony
 * Garnock-Jones, 2006, 2008 LShift Ltd., 2019-2026 Bryan Housel; the licence text is in
 * packages/ext-workspace/THIRD_PARTY_NOTICES.md. Changed here: the steps are counted and the clock is looked at every
 * `CLOCK_STEPS` of them, and the result is the map of matched lines. The matches are the library's own
 * (test/line-diff.test.ts compares the two), so a merge can use this loop to find out whether the library's would end.
 */

/** Milliseconds from any starting point. */
export type Clock = () => number;

/** The time one comparison may take; a merge has it once for its two comparisons. */
export const LINE_DIFF_MAX_MS = 2_000;
/** The same for an editor buffer: it is compared again at every pause of the typing. */
export const BUFFER_DIFF_MAX_MS = 500;
/** Steps of the loop between two looks at the clock: a few milliseconds. */
export const CLOCK_STEPS = 16_384;

/** Classes of equal lines up to this size are scanned; larger ones use the tree. */
const SMALL_CLASS = 16;

interface Match {
  oldAt: number;
  newAt: number;
  before: Match | undefined;
}

/** True once `maxMs` have passed since this call. */
export function lineDiffLimit(now: Clock = () => performance.now(), maxMs = LINE_DIFF_MAX_MS): () => boolean {
  const until = now() + maxMs;
  return () => now() > until;
}

/**
 * For each line of `newLines`, the index of the same line in `oldLines`, or -1 for a line the change added or rewrote.
 * Undefined when `late` answered true before the comparison was done.
 */
export function matchLines(oldLines: readonly string[], newLines: readonly string[], late: () => boolean): Int32Array | undefined {
  // A common prefix is always matched line for line.
  let prefixEnd: Match = { oldAt: -1, newAt: -1, before: undefined };
  const maxPrefix = Math.min(oldLines.length, newLines.length);
  for (let p = 0; p < maxPrefix && oldLines[p] === newLines[p]; p++) prefixEnd = { oldAt: p, newAt: p, before: prefixEnd };
  const prefixLength = prefixEnd.oldAt + 1;

  // The places of each line in `newLines`, ascending.
  const classes = new Map<string, number[]>();
  const largeClasses: number[][] = [];
  for (let j = prefixLength; j < newLines.length; j++) {
    const places = classes.get(newLines[j]);
    if (places === undefined) {
      classes.set(newLines[j], [j]);
      continue;
    }
    places.push(j);
    if (places.length === SMALL_CLASS + 1) largeClasses.push(places);
  }

  // `taken[j]`: a candidate ends at `j`. Each large class has a range of slots, one per place, and `free` is a segment
  // tree over the slots that counts the places no candidate ends at, so the next one is found in O(log n).
  const taken = new Uint8Array(newLines.length);
  const slotOf = new Int32Array(newLines.length).fill(-1);
  const slotStart = new Map<number[], number>();
  let slotCount = 0;
  for (const places of largeClasses) {
    slotStart.set(places, slotCount);
    for (let k = 0; k < places.length; k++) slotOf[places[k]] = slotCount + k;
    slotCount += places.length;
  }
  let size = 1;
  while (size < slotCount) size <<= 1;
  const free = new Int32Array(2 * size);
  free.fill(1, size, size + slotCount);
  for (let k = size - 1; k > 0; k--) free[k] = free[2 * k] + free[2 * k + 1];

  /** The first free slot at or after `slot`, or -1. */
  const nextFreeSlot = (slot: number): number => {
    if (slot >= slotCount) return -1;
    let k = slot + size;
    while (free[k] === 0) {
      // Out of the right children, then to the subtree just to the right.
      while (k & 1) k >>= 1;
      if (k === 0) return -1;
      k++;
    }
    while (k < size) k = free[2 * k] ? 2 * k : 2 * k + 1;
    return k - size;
  };
  const setTaken = (j: number, isTaken: boolean): void => {
    taken[j] = isTaken ? 1 : 0;
    const slot = slotOf[j];
    if (slot < 0) return;
    const delta = isTaken ? -1 : 1;
    for (let k = slot + size; k > 0; k >>= 1) free[k] += delta;
  };

  // `candidates[r]`: of the common subsequences of length `r` past the prefix, the one that ends first in `newLines`.
  const candidates: Match[] = [prefixEnd];
  const setCandidate = (r: number, c: Match): void => {
    const old = candidates[r];
    if (old === c) return;
    if (old !== undefined) setTaken(old.newAt, false);
    setTaken(c.newAt, true);
    candidates[r] = c;
  };

  let untilLook = CLOCK_STEPS;
  for (let i = prefixLength; i < oldLines.length; i++) {
    const places = classes.get(oldLines[i]);
    if (places === undefined) continue;
    const start = places.length > SMALL_CLASS ? (slotStart.get(places) as number) : -1;
    let r = 0;
    let c = candidates[0];
    let k = 0;
    for (;;) {
      if (--untilLook === 0) {
        if (late()) return undefined;
        untilLook = CLOCK_STEPS;
      }
      // Past the places at or before the end of candidate `r` …
      const after = candidates[r].newAt;
      let lo = k;
      let hi = places.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (places[mid] <= after) lo = mid + 1;
        else hi = mid;
      }
      // … and those a candidate already ends at.
      if (start < 0) {
        while (lo < places.length && taken[places[lo]]) lo++;
        if (lo === places.length) break;
        k = lo;
      } else {
        const slot = nextFreeSlot(start + lo);
        if (slot === -1 || slot >= start + places.length) break;
        k = slot - start;
      }
      const j = places[k];
      // `j` extends the last candidate that ends before it; the ends from `r` on are strictly increasing.
      lo = r + 1;
      hi = candidates.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (candidates[mid].newAt < j) lo = mid + 1;
        else hi = mid;
      }
      const next: Match = { oldAt: i, newAt: j, before: candidates[lo - 1] };
      setCandidate(r, c);
      r = lo;
      c = next;
      if (r === candidates.length) break;
      k++;
    }
    setCandidate(r, c);
  }

  const map = new Int32Array(newLines.length).fill(-1);
  for (let m: Match | undefined = candidates[candidates.length - 1]; m !== undefined && m.newAt >= 0; m = m.before) map[m.newAt] = m.oldAt;
  return map;
}
