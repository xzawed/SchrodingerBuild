import { execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { FILTER_KEYS_ARGS, filterOffArgs } from '../src/git-filters.js';

const temps: string[] = [];
const GIT_TIMEOUT_MS = 60_000;

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** What `FILTER_KEYS_ARGS` prints for these keys. */
const listed = (...keys: string[]): Buffer => Buffer.from(keys.map((key) => `${key}\0`).join(''));

const off = (name: string): string[] => [
  '-c',
  `filter.${name}.clean=`,
  '-c',
  `filter.${name}.smudge=`,
  '-c',
  `filter.${name}.process=`,
  '-c',
  `filter.${name}.required=false`,
];

describe('filterOffArgs', () => {
  test('switches every driver off once, whatever keys it has', () => {
    expect(filterOffArgs(listed())).toEqual([]);
    expect(filterOffArgs(listed('filter.lfs.clean', 'filter.lfs.smudge', 'filter.lfs.process', 'filter.lfs.required'))).toEqual(off('lfs'));
    expect(filterOffArgs(listed('filter.b.required', 'filter.a.clean', 'filter.b.clean'))).toEqual([...off('b'), ...off('a')]);
  });

  test('takes the name as it is written: dots, spaces, quotes, a carriage return, no characters at all', () => {
    for (const name of ['a.b.c', 'two words', 'say "hi"', "it's", 'back\\slash\\', 'c\rr', '한글', '%PATH%', '-x', '']) {
      expect(filterOffArgs(listed(`filter.${name}.clean`))).toEqual(off(name));
    }
  });

  test('two spellings of a name are two drivers', () => {
    expect(filterOffArgs(listed('filter.LFS.clean', 'filter.lfs.clean'))).toEqual([...off('LFS'), ...off('lfs')]);
  });

  test('a key of the section itself names no driver', () => {
    expect(filterOffArgs(listed('filter.clean', 'filter.x.clean'))).toEqual(off('x'));
  });

  test('refuses a name that -c cannot carry', () => {
    // `=` ends the key, git takes no line feed in one, and other bytes than UTF-8 cannot be an argument.
    expect(filterOffArgs(listed('filter.x.clean', 'filter.a=b.clean'))).toBeUndefined();
    expect(filterOffArgs(listed('filter.a\nb.clean'))).toBeUndefined();
    expect(filterOffArgs(Buffer.concat([Buffer.from('filter.h'), Buffer.from([0xff]), Buffer.from('k.clean\0')]))).toBeUndefined();
  });

  test('refuses output that is not a whole list of filter keys', () => {
    expect(filterOffArgs(Buffer.from('filter.x.clean'))).toBeUndefined();
    expect(filterOffArgs(listed('core.editor'))).toBeUndefined();
  });
});

test(
  'git takes the arguments for every name a config file can hold',
  async () => {
    const repo = await mkdtemp(join(tmpdir(), 'sbuild-host-tools-'));
    temps.push(repo);
    await writeFile(join(repo, 'global'), '');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: join(repo, 'global'), GIT_CONFIG_NOSYSTEM: '1' };
    const git = (args: readonly string[]): Buffer => execFileSync('git', ['-C', repo, ...args], { env });
    git(['init', '-q']);
    const names = ['a.b', 'MiXed', 'mixed', 'two words', 'say "hi"', "it's", 'back\\', 'c\rr', '한글', '%PATH%', ''];
    const quoted = names.map((name) => name.replace(/[\\"]/g, '\\$&'));
    await appendFile(
      join(repo, '.git', 'config'),
      // Section and key in any case; the old `[section.name]` form reads as a lower-case name.
      quoted.map((name) => `[FiLter "${name}"]\n\tCLEAN = run\n\tprocess = run\n\trequired\n`).join('') + '[filter.Old.Form]\n\tsmudge = run\n',
    );

    const args = filterOffArgs(git(FILTER_KEYS_ARGS));

    expect(args).toBeDefined();
    // `<key>\n<value>`; the last value of a key counts.
    const values = new Map<string, string>();
    for (const entry of git([...args!, 'config', '--null', '--get-regexp', '^filter\\.']).toString('utf8').split('\0').slice(0, -1)) {
      const end = entry.indexOf('\n');
      values.set(end < 0 ? entry : entry.slice(0, end), end < 0 ? 'true' : entry.slice(end + 1));
    }
    const expected = [...names, 'old.form'].flatMap((name): Array<[string, string]> => [
      [`filter.${name}.clean`, ''],
      [`filter.${name}.smudge`, ''],
      [`filter.${name}.process`, ''],
      [`filter.${name}.required`, 'false'],
    ]);
    expect([...values].sort()).toEqual(expected.sort());
  },
  GIT_TIMEOUT_MS,
);
