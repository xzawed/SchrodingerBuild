import { expect, test } from 'vitest';
import { trimRel } from '../src/engine.js';

/** What `trimRel` means, in the words it was first written in. */
const reference = (rel: string): string => (rel === '.' ? '' : rel.replace(/^\.\//, '').replace(/\/+$/, ''));

const CASES: ReadonlyArray<readonly [string, string]> = [
  ['', ''],
  ['.', ''],
  ['./', ''],
  ['.//', ''],
  ['/', ''],
  ['///', ''],
  ['a', 'a'],
  ['a/', 'a'],
  ['a///', 'a'],
  ['./a', 'a'],
  ['./a/b//', 'a/b'],
  // Only one leading `./` goes, and only at the start.
  ['././a', './a'],
  ['.//a', '/a'],
  ['a/./b', 'a/./b'],
  ['/a', '/a'],
  // Slashes inside stay.
  ['a//b', 'a//b'],
  ['a///b///', 'a///b'],
  // Names that start or end with dots are names.
  ['..', '..'],
  ['../', '..'],
  ['./.', '.'],
  ['./..', '..'],
  ['.a/', '.a'],
  ['a/.', 'a/.'],
  // Only `/` is a separator, and a line end is part of the name.
  ['a\\', 'a\\'],
  ['a/\n', 'a/\n'],
  ['a\n/', 'a\n'],
  ['한글/이름/', '한글/이름'],
];

test('trimRel drops one leading ./ and every trailing slash, and nothing else', () => {
  for (const [rel, want] of CASES) {
    expect(trimRel(rel), JSON.stringify(rel)).toBe(want);
    expect(reference(rel), JSON.stringify(rel)).toBe(want);
  }
});

test('trimRel agrees with its reference on every short path over ".", "/" and a letter', () => {
  let words = [''];
  let checked = 0;
  for (let length = 0; length <= 7; length++) {
    for (const word of words) {
      expect(trimRel(word), JSON.stringify(word)).toBe(reference(word));
      checked++;
    }
    words = words.flatMap((word) => ['.', '/', 'a'].map((c) => word + c));
  }
  expect(checked).toBe((3 ** 8 - 1) / 2);
});

test('trimRel takes linear time on a long run of slashes', () => {
  const slashes = '/'.repeat(100_000);
  const started = performance.now();
  expect(trimRel(`a${slashes}`)).toBe('a');
  expect(trimRel(slashes)).toBe('');
  // A run that is not at the end stays.
  const inner = trimRel(`a${slashes}b`);
  expect(inner.length).toBe(100_002);
  expect(performance.now() - started).toBeLessThan(1_000);
});
