import { afterEach, expect, test } from 'vitest';
import { IgnoreRules } from '../src/ignore-rules.js';
import { cleanupAll, putPlain, tmpPair } from './helpers.js';

afterEach(cleanupAll);

test('nested .gitignore files apply relative to their folder', async () => {
  const { ws } = await tmpPair();
  await putPlain(ws, '.gitignore', '*.log\n!keep.log\n');
  await putPlain(ws, 'sub/.gitignore', 'tmp/\n');
  const rules = new IgnoreRules(ws);
  await rules.reload();

  expect(rules.isIgnored('x.log', false)).toBe(true);
  expect(rules.isIgnored('keep.log', false)).toBe(false);
  expect(rules.isIgnored('sub/a.log', false)).toBe(true);
  expect(rules.isIgnored('sub/keep.log', false)).toBe(false);
  expect(rules.isIgnored('sub/tmp', true)).toBe(true);
  expect(rules.isIgnored('sub/tmp/f.txt', false)).toBe(true);
  expect(rules.isIgnored('sub/tmp', false)).toBe(false);
  expect(rules.isIgnored('tmp', true)).toBe(false);
  expect(rules.isIgnored('tmp/f.txt', false)).toBe(false);
  expect(rules.isIgnored('X.LOG', false)).toBe(false);
  expect(rules.isIgnored('sub/.gitignore', false)).toBe(false);

  await putPlain(ws, 'sub/.gitignore', '\n');
  expect(rules.isIgnored('sub/tmp', true)).toBe(true);
  await rules.reload();
  expect(rules.isIgnored('sub/tmp', true)).toBe(false);
});

test('.git anywhere and .sbtmp- files are always ignored', async () => {
  const { ws } = await tmpPair();
  const rules = new IgnoreRules(ws);
  await rules.reload();

  expect(rules.isIgnored('.git', true)).toBe(true);
  expect(rules.isIgnored('.git/config', false)).toBe(true);
  expect(rules.isIgnored('sub/.git', true)).toBe(true);
  expect(rules.isIgnored('sub/.git/HEAD', false)).toBe(true);
  expect(rules.isIgnored('.sbtmp-0011223344556677', false)).toBe(true);
  expect(rules.isIgnored('a/.sbtmp-0011223344556677', false)).toBe(true);
  expect(rules.isIgnored('.gitignore', false)).toBe(false);
  expect(rules.isIgnored('.github/workflows/ci.yml', false)).toBe(false);
  expect(rules.isIgnored('main.go', false)).toBe(false);
});
