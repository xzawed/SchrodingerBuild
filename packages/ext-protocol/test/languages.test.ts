import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { BUILTIN_DEV_IMAGES, DEV_CACHE_NAMES } from '../src/index.js';

// The language list source (phase-1 roadmap design 6.2). Scripts read the JSON; TypeScript keeps literal tuples so the
// types stay unions, and these tests hold the two equal.
const languages = JSON.parse(readFileSync(join(__dirname, '..', 'src', 'languages.json'), 'utf8')) as Array<{
  id: string;
  caches: string[];
}>;

test('languages.json ids are BUILTIN_DEV_IMAGES in order', () => {
  expect(languages.map((l) => l.id)).toEqual([...BUILTIN_DEV_IMAGES]);
});

test('languages.json caches flatten to DEV_CACHE_NAMES, each owned once', () => {
  expect(languages.flatMap((l) => l.caches)).toEqual([...DEV_CACHE_NAMES]);
});

test('language ids are short lowercase words', () => {
  for (const { id } of languages) expect(id).toMatch(/^[a-z][a-z0-9]{0,15}$/);
});

test('languages.json entries have only id and caches', () => {
  for (const entry of languages) expect(Object.keys(entry).sort()).toEqual(['caches', 'id']);
});
