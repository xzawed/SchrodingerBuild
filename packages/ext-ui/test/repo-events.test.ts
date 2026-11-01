import { expect, test } from 'vitest';
import { normalizeRepoEvent } from '../src/repo-events.js';

test('null means the whole repository', () => {
  expect(normalizeRepoEvent(null)).toBe('');
});

test('backslashes become slashes', () => {
  expect(normalizeRepoEvent('a\\b')).toBe('a/b');
  expect(normalizeRepoEvent('a/b/c')).toBe('a/b/c');
});

test('anything inside .git is dropped', () => {
  expect(normalizeRepoEvent('.git\\index')).toBeUndefined();
  expect(normalizeRepoEvent('x/.git/HEAD')).toBeUndefined();
  expect(normalizeRepoEvent('.git')).toBeUndefined();
  expect(normalizeRepoEvent('.gitignore')).toBe('.gitignore');
  expect(normalizeRepoEvent('a/.github/x')).toBe('a/.github/x');
});
