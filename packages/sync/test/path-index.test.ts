import { expect, test } from 'vitest';
import { PathIndex } from '../src/path-index.js';

const children = (index: PathIndex, dir: string) => [...index.childrenOf(dir)].sort();

test('the children of a folder are the files and folders right below it', () => {
  const index = new PathIndex();
  for (const path of ['a.txt', 'src/b.txt', 'src/deep/c.txt', 'src/deep/d.txt', 'srcs/e.txt']) index.add(path);
  expect(children(index, '')).toEqual(['a.txt', 'src', 'srcs']);
  expect(children(index, 'src')).toEqual(['b.txt', 'deep']);
  expect(children(index, 'src/deep')).toEqual(['c.txt', 'd.txt']);
  expect(children(index, 'a.txt')).toEqual([]);
  expect(children(index, 'missing')).toEqual([]);
});

test('a folder is there as long as a path below it is', () => {
  const index = new PathIndex();
  index.add('src/deep/c.txt');
  index.add('src/deep/d.txt');
  expect([index.hasUnder(''), index.hasUnder('src'), index.hasUnder('src/deep'), index.hasUnder('src/deep/c.txt')]).toEqual([true, true, true, false]);
  index.delete('src/deep/c.txt');
  expect(children(index, 'src/deep')).toEqual(['d.txt']);
  expect(children(index, 'src')).toEqual(['deep']);
  index.delete('src/deep/d.txt');
  expect([index.hasUnder(''), index.hasUnder('src'), index.hasUnder('src/deep')]).toEqual([false, false, false]);
  expect(children(index, '')).toEqual([]);
});

test('a path that is a file and a folder at once keeps the one that is left', () => {
  const index = new PathIndex();
  index.add('x');
  index.add('x/a.txt');
  index.delete('x');
  expect(children(index, '')).toEqual(['x']);
  expect(children(index, 'x')).toEqual(['a.txt']);
});

test('names an object has by itself are names like any other', () => {
  const index = new PathIndex();
  index.add('__proto__/constructor');
  expect(children(index, '')).toEqual(['__proto__']);
  expect(children(index, '__proto__')).toEqual(['constructor']);
  expect(index.hasUnder('constructor')).toBe(false);
});
