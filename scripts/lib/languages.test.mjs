import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IMAGE_DIRS, LANGS, LANGUAGES } from './languages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = JSON.parse(readFileSync(join(root, 'packages', 'ext-protocol', 'src', 'languages.json'), 'utf8'));

test('LANGUAGES is the language list as written', () => {
  assert.deepEqual(LANGUAGES, source);
});

test('LANGS are the ids of the language list, in its order', () => {
  assert.deepEqual(LANGS, source.map((entry) => entry.id));
});

test('IMAGE_DIRS is common, one dev folder per language and the target overlay', () => {
  assert.deepEqual(IMAGE_DIRS, ['common', 'dev-go', 'dev-python', 'dev-rust', 'dev-node', 'dev-cpp', 'dev-java', 'dev-csharp', 'dev-target']);
});

test('every image folder exists, and every dev folder has a Dockerfile', () => {
  for (const dir of IMAGE_DIRS) {
    const path = join(root, 'images', dir);
    assert.ok(existsSync(path) && statSync(path).isDirectory(), `images/${dir} is a folder`);
    if (dir.startsWith('dev-')) assert.ok(existsSync(join(path, 'Dockerfile')), `images/${dir}/Dockerfile exists`);
  }
});
