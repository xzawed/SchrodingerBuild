import { expect, test } from 'vitest';
import { normalizeRelPath } from '../src/paths.js';

const normalizes: Array<[string, string]> = [
  ['src\\a\\B.java', 'src/a/B.java'],
  ['./src//x.go', 'src/x.go'],
  ['src/a.ts', 'src/a.ts'],
  ['.\\src\\\\x.go', 'src/x.go'],
  ['a/./b', 'a/b'],
  ['./a//b/', 'a/b'],
  ['a/b/.', 'a/b'],
  ['a\\b', 'a/b'],
  ['Src/A.java', 'Src/A.java'],
];

test.each(normalizes)('normalizes %j', (input, expected) => {
  expect(normalizeRelPath(input)).toBe(expected);
});

test.each([
  '',
  '.',
  './',
  '..',
  'a/../b',
  'src/../x',
  '/a',
  '/etc/passwd',
  'C:/a',
  'C:\\x',
  'c:a',
  './C:/a',
  '.\\c:x',
  '\\\\srv\\x',
  '\\\\server\\share\\x',
  'a\u0000b',
  'a\nb',
  'a\u001fb',
  'a\u007fb',
])('rejects %j', (p) => {
  expect(() => normalizeRelPath(p)).toThrow();
});

test('NFD and NFC forms of a Hangul path normalize to the same NFC string', () => {
  const nfc = 'src/한글.ts';
  const nfd = nfc.normalize('NFD');
  expect(nfd).not.toBe(nfc);
  expect(normalizeRelPath(nfd)).toBe(nfc);
  expect(normalizeRelPath(nfc)).toBe(nfc);
});

test.each([...normalizes.map(([input]) => input), 'src/한글.ts'.normalize('NFD')])('is idempotent for %j', (p) => {
  const once = normalizeRelPath(p);
  expect(normalizeRelPath(once)).toBe(once);
});
