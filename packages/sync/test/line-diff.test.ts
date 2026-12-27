import { diffIndices } from 'node-diff3';
import { expect, test } from 'vitest';
import { CLOCK_STEPS, LINE_DIFF_MAX_MS, lineDiffLimit, matchLines } from '../src/line-diff.js';

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The library's changed runs, as the map of the lines outside them. */
function libraryMap(oldLines: readonly string[], newLines: readonly string[]): Int32Array {
  const map = new Int32Array(newLines.length).fill(-1);
  let oldAt = 0;
  let newAt = 0;
  const pairUntil = (newEnd: number) => {
    for (; newAt < newEnd; newAt++, oldAt++) map[newAt] = oldAt;
  };
  for (const run of diffIndices(oldLines, newLines)) {
    pairUntil(run.buffer2[0]);
    oldAt = run.buffer1[0] + run.buffer1[1];
    newAt = run.buffer2[0] + run.buffer2[1];
  }
  pairUntil(newLines.length);
  return map;
}

const never = () => false;
const words = (next: () => number, length: number, kinds: number) => Array.from({ length }, () => `${Math.floor(next() * kinds)}\n`);

test('the matches are the ones node-diff3 finds, for the merge and the blame to rest on', () => {
  for (let seed = 1; seed <= 600; seed++) {
    const next = rng(seed);
    // Up to 400 lines of 1 to 40 kinds: classes on both sides of SMALL_CLASS, empty texts, common prefixes.
    const kinds = 1 + Math.floor(next() * 40);
    const prefix = next() < 0.3 ? words(next, Math.floor(next() * 20), kinds) : [];
    const longest = seed % 10 === 0 ? 400 : 60;
    const oldLines = [...prefix, ...words(next, Math.floor(next() * longest), kinds)];
    const newLines = [...prefix, ...words(next, Math.floor(next() * longest), kinds)];
    expect(matchLines(oldLines, newLines, never), `seed ${seed}`).toEqual(libraryMap(oldLines, newLines));
  }
  // A text edited in places, as most comparisons are.
  for (let seed = 1; seed <= 20; seed++) {
    const next = rng(seed);
    const oldLines = Array.from({ length: 2_000 }, (_, i) => (next() < 0.2 ? '\n' : `line ${i}\n`));
    const newLines = oldLines.flatMap((line) => (next() < 0.01 ? [] : next() < 0.01 ? [line, 'added\n'] : [line]));
    expect(matchLines(oldLines, newLines, never)).toEqual(libraryMap(oldLines, newLines));
  }
});

test('the clock is looked at every CLOCK_STEPS steps, and a late one ends the comparison', () => {
  const next = rng(1);
  const oldLines = words(next, 4_000, 10);
  const newLines = words(next, 4_000, 10);
  let looks = 0;
  expect(matchLines(oldLines, newLines, () => (looks++, false))).toBeDefined();
  // Between a hundredth of and all the pairs of equal lines (about 1,600,000).
  expect(looks).toBeGreaterThan(0);
  expect(looks * CLOCK_STEPS).toBeLessThan(1_700_000);
  let late = 0;
  expect(matchLines(oldLines, newLines, () => ++late >= 2)).toBeUndefined();
  expect(late).toBe(2);
  // Texts that differ in a few places end long before the first look.
  const edited = [...oldLines.slice(0, 100), 'added\n', ...oldLines.slice(100, 300)];
  expect(matchLines(oldLines.slice(0, 300), edited, () => true)).toBeDefined();
});

test('the limit is counted from when it was made', () => {
  let at = 500;
  const late = lineDiffLimit(() => at);
  at = 500 + LINE_DIFF_MAX_MS;
  expect(late()).toBe(false);
  at++;
  expect(late()).toBe(true);
  // A caller's own limit.
  const sooner = lineDiffLimit(() => at, 10);
  at += 10;
  expect(sooner()).toBe(false);
  at++;
  expect(sooner()).toBe(true);
});
