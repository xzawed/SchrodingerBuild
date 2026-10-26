import { expect, test } from 'vitest';
import { normalizeRelPath } from '../src/paths.js';

test.each([
  ['src\\a\\B.java', 'src/a/B.java'],
  ['./src//x.go', 'src/x.go'],
  ['src/a.ts', 'src/a.ts'],
  ['.\\src\\\\x.go', 'src/x.go'],
])('normalizes %s', (input, expected) => {
  expect(normalizeRelPath(input)).toBe(expected);
});

test.each(['/etc/passwd', 'C:\\x', 'src/../x', '..', '\\\\server\\share\\x', ''])(
  'rejects %s',
  (p) => {
    expect(() => normalizeRelPath(p)).toThrow();
  },
);
