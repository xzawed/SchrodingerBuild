import { expect, test } from 'vitest';
import { compileGlob, validateGlob } from '../src/glob.js';
import { TargetsConfigError } from '../src/targets.js';

test('matches the design grammar', () => {
  const cases: [pattern: string, path: string, expected: boolean][] = [
    ['target/release/hello', 'target/release/hello', true],
    ['out/**', 'out/app/__main__.py', true],
    ['out/**', 'outx/a', false],
    ['*.py', 'a.py', true],
    ['*.py', 'd/a.py', false],
    ['**/*.py', 'a.py', true],
    ['**/*.py', 'd/e/a.py', true],
    ['?.txt', 'a.txt', true],
    ['?.txt', 'ab.txt', false],
    ['A.txt', 'a.txt', false],
    ['*', '.env', true],
    ['out', 'out/a/b', true],
    ['out', 'outer', false],
    // Beyond the design table: what the grammar implies.
    ['a/**/b', 'a/b', true],
    ['a/**/b', 'a/x/y/b', true],
    ['a/**/b', 'a/x/y/c', false],
    ['out/*', 'out/app/x.py', false],
    ['*.py', 'a.pyc', false],
    ['a*b', 'ab', true],
    ['a*b', 'a/b', false],
    ['?', '가', true],
    ['?', '😀', true],
    ['[ab]', '[ab]', true],
    ['[ab]', 'a', false],
    ['{a,b}', '{a,b}', true],
    ['{a,b}', 'a', false],
    ['target/release/hello', 'target/release/hello2', false],
    // Several stars in one segment, and ** walking through folders whose names start with a dot.
    ['a*b*c', 'abc', true],
    ['a*b*c', 'aXXbYYc', true],
    ['*a*', 'bab', true],
    ['a*b*c', 'acb', false],
    ['**/*.py', '.hid/a.py', true],
    ['**/x', '.a/.b/x', true],
  ];
  for (const [pattern, path, expected] of cases) {
    expect(compileGlob(pattern)(path), `${pattern} ~ ${path}`).toBe(expected);
  }
});

test("validateGlob rejects '', '/abs', 'a/../b', 'a//b' and 'a\\b'", () => {
  for (const bad of ['', '/abs', 'a/../b', 'a//b', 'a\\b', './a', 'a/.', '..', 'a/']) {
    expect(() => validateGlob(bad), JSON.stringify(bad)).toThrow(TargetsConfigError);
  }
  for (const good of ['a', 'out/**', '**/*.py', '[x]', '{a,b}', '.env', 'a..b']) {
    expect(() => validateGlob(good), good).not.toThrow();
  }
});

test('the error names the item it was given and never the pattern', () => {
  const err = (() => {
    try {
      validateGlob('secret/../x', 'targets.api.build.artifacts[2]');
    } catch (e) {
      return e;
    }
    return undefined;
  })();
  expect(err).toBeInstanceOf(TargetsConfigError);
  expect((err as TargetsConfigError).item).toBe('targets.api.build.artifacts[2]');
  expect((err as Error).message).not.toContain('secret');
});

// A matcher that tries every split takes seconds of CPU for each of these; this one takes a few milliseconds. CPU time of
// this process, not the clock: other programs on the machine do not count.
test('patterns with many stars take little CPU time', () => {
  const started = process.cpuUsage();
  const stars = compileGlob(`${'*a'.repeat(8)}b`);
  expect(stars('a'.repeat(50))).toBe(false);
  const deep = compileGlob(`${'**/d/'.repeat(7)}x`);
  expect(deep(`${'d/'.repeat(50)}y`)).toBe(false);
  expect(deep(`${'d/'.repeat(50)}x`)).toBe(true);
  const { user, system } = process.cpuUsage(started);
  expect((user + system) / 1000).toBeLessThan(1000);
});
