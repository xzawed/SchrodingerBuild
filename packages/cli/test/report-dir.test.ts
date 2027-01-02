import type { Stats } from 'node:fs';
import { lstat, lutimes, mkdir, readdir, realpath, rename, rm, rmdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { UsageError } from '../src/args.js';
import {
  COMMIT_BUDGET_MS,
  COMMIT_RETRY_DELAY_MS,
  commitReports,
  makeOutDir,
  PARTIAL_SWEEP_AGE_MS,
  recheckOutDir,
  resolveOutDir,
  sweepPartialBundles,
  sweepPartials,
} from '../src/report-dir.js';
import { listFiles, useTempDirs, win32, writeFiles } from './helper-fixtures.js';

const tempDir = useTempDirs();
const NAME = '20261217T143000Z-0123abcd';
const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 17, 15, 0, 0);

/** A folder link: a junction on Windows (no privilege needed), a symlink elsewhere. */
const linkFolder = (target: string, path: string) => symlink(target, path, win32 ? 'junction' : 'dir');

async function clone() {
  const parent = await realpath(await tempDir());
  const root = join(parent, 'clone');
  await mkdir(join(root, 'src', 'deep'), { recursive: true });
  return { parent, root };
}

async function usage(promise: Promise<unknown>): Promise<UsageError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(UsageError);
    return err as UsageError;
  }
  throw new Error('the folder was taken');
}

const eperm = () => Object.assign(new Error('EPERM'), { code: 'EPERM' });

describe('resolveOutDir', () => {
  test('resolveOutDir refuses a folder inside the clone through a link or junction', async () => {
    const { parent, root } = await clone();
    await linkFolder(join(root, 'src'), join(parent, 'into-src'));
    await linkFolder(root, join(parent, 'into-root'));

    for (const out of [join(root, 'out'), root, join(parent, 'into-src'), join(parent, 'into-src', 'new', 'deeper'), join(parent, 'into-root')]) {
      const err = await usage(resolveOutDir({ cwd: parent, cloneRoot: root, out }));
      expect(err.message, out).toBe('출력 폴더는 클론 밖이어야 합니다');
    }
    // Nothing was made on the way.
    expect(await listFiles(root)).toEqual([]);
    expect(await readdir(join(root, 'src'))).toEqual(['deep']);
  });

  test('a path that cannot be followed is a usage error, and one in the clone is refused as such', async () => {
    const { parent, root } = await clone();
    await writeFile(join(root, 'file'), '');
    await linkFolder(join(root, 'loop'), join(root, 'loop'));
    for (const out of [join(root, 'file', 'child'), join(root, 'loop', 'child')]) {
      expect((await usage(resolveOutDir({ cwd: parent, cloneRoot: root, out }))).message, out).toBe('출력 폴더는 클론 밖이어야 합니다');
    }
    await linkFolder(join(parent, 'loop'), join(parent, 'loop'));
    expect((await usage(resolveOutDir({ cwd: parent, cloneRoot: root, out: join('loop', 'child') }))).message).toBe('출력 폴더의 경로를 따라갈 수 없습니다');
  });

  test('makeOutDir makes the folder with its parents, and a file in its place is a usage error', async () => {
    const { parent } = await clone();
    await makeOutDir(join(parent, 'a', 'b'));
    await makeOutDir(join(parent, 'a', 'b'));
    expect(await readdir(join(parent, 'a'))).toEqual(['b']);
    await writeFile(join(parent, 'file'), '');
    for (const path of [join(parent, 'file'), join(parent, 'file', 'below')]) {
      expect((await usage(makeOutDir(path))).message, path).toBe('출력 폴더를 만들 수 없습니다');
    }
  });

  test('resolveOutDir resolves a folder that does not exist yet without making it', async () => {
    const { parent, root } = await clone();
    await mkdir(join(parent, 'real'));
    await linkFolder(join(parent, 'real'), join(parent, 'alias'));

    expect(await resolveOutDir({ cwd: parent, cloneRoot: root, out: join('alias', 'a', 'b') })).toBe(join(parent, 'real', 'a', 'b'));
    expect(await readdir(join(parent, 'real'))).toEqual([]);
    // A folder named like a parent step is still a name.
    expect(await resolveOutDir({ cwd: parent, cloneRoot: root, out: '..clone-out' })).toBe(join(parent, '..clone-out'));
    await expect(resolveOutDir({ cwd: parent, cloneRoot: root, out: join('clone', '..inside') })).rejects.toBeInstanceOf(UsageError);
  });

  test('the default reports folder is next to the clone root when run from a subfolder', async () => {
    const { parent, root } = await clone();

    expect(await resolveOutDir({ cwd: join(root, 'src', 'deep'), cloneRoot: root, out: '' })).toBe(join(parent, 'clone-sbuild-out'));
  });

  test('recheckOutDir refuses a folder replaced by a link into the clone after the first check', async () => {
    const { parent, root } = await clone();
    const out = await resolveOutDir({ cwd: parent, cloneRoot: root, out: 'out' });
    await mkdir(out);
    expect(await recheckOutDir(out, root)).toBe(out);

    await rmdir(out);
    await linkFolder(root, out);

    await usage(recheckOutDir(out, root));
  });

  test('recheckOutDir refuses a folder that leads somewhere else than at the first check, also outside the clone', async () => {
    const { parent, root } = await clone();
    const out = await resolveOutDir({ cwd: parent, cloneRoot: root, out: join('made', 'out') });
    await mkdir(out, { recursive: true });
    const other = join(parent, 'other');
    await mkdir(join(other, 'out'), { recursive: true });

    // The folder itself, then one above it.
    await rmdir(out);
    await linkFolder(join(other, 'out'), out);
    expect((await usage(recheckOutDir(out, root))).message).toBe('출력 폴더가 처음 확인한 뒤 다른 곳으로 바뀌었습니다');
    await rm(join(parent, 'made'), { recursive: true });
    await linkFolder(other, join(parent, 'made'));
    expect((await usage(recheckOutDir(out, root))).message).toBe('출력 폴더가 처음 확인한 뒤 다른 곳으로 바뀌었습니다');
  });

  test('an output folder given through a link passes the second check', async () => {
    const { parent, root } = await clone();
    await mkdir(join(parent, 'real'));
    await linkFolder(join(parent, 'real'), join(parent, 'link'));
    const out = await resolveOutDir({ cwd: parent, cloneRoot: root, out: join('link', 'New Folder') });
    await makeOutDir(out);
    expect(await recheckOutDir(out, root)).toBe(join(parent, 'real', 'New Folder'));
  });

  test('recheckOutDir refuses a folder that went away or became a file with a usage error', async () => {
    const { parent, root } = await clone();
    const out = await resolveOutDir({ cwd: parent, cloneRoot: root, out: 'out' });

    expect((await usage(recheckOutDir(out, root))).message).toBe('출력 폴더가 없거나 폴더가 아닙니다');

    await writeFile(out, 'not a folder');
    expect((await usage(recheckOutDir(out, root))).message).toBe('출력 폴더가 없거나 폴더가 아닙니다');
  });
});

describe('sweepPartials', () => {
  async function partial(dir: string, name: string, ageMs: number): Promise<string> {
    const path = join(dir, name);
    await writeFiles(path, { 'out/r.xml': 'r' });
    const at = new Date(NOW - ageMs);
    await utimes(path, at, at);
    return path;
  }

  test('sweepPartials removes only exact-name real folders older than ten minutes', async () => {
    const dir = await tempDir();
    await partial(dir, `${NAME}.reports.partial`, 11 * MINUTE);
    await partial(dir, '20261217T143000Z-0123abce.reports.partial', 9 * MINUTE);
    await partial(dir, 'x.reports.partial', 11 * MINUTE);
    await partial(dir, '20261217T143000Z-0123abcf.reports', 11 * MINUTE);
    const target = await partial(await tempDir(), 'kept', 11 * MINUTE);
    const linkPath = join(dir, '20261217T143000Z-0123abd0.reports.partial');
    await linkFolder(target, linkPath);
    const at = new Date(NOW - 11 * MINUTE);
    await utimes(linkPath, at, at);

    expect(await sweepPartials(dir, NOW)).toBe(1);

    expect((await readdir(dir)).sort()).toEqual([
      '20261217T143000Z-0123abce.reports.partial',
      '20261217T143000Z-0123abcf.reports',
      '20261217T143000Z-0123abd0.reports.partial',
      'x.reports.partial',
    ]);
    expect(await listFiles(target)).toEqual(['out/r.xml']);
    expect(PARTIAL_SWEEP_AGE_MS).toBe(10 * MINUTE);
    expect(await sweepPartials(join(dir, 'missing'), NOW)).toBe(0);
  });

  test('sweepPartials looks at the age again right before it deletes', async () => {
    const dir = await tempDir();
    const path = await partial(dir, `${NAME}.reports.partial`, 11 * MINUTE);
    let reads = 0;
    const look = async (p: string): Promise<Stats> => {
      const st = await lstat(p);
      // Another sbuild test started writing into it between the two looks.
      if (p === path && ++reads === 2) return Object.assign(Object.create(Object.getPrototypeOf(st) as object) as Stats, st, { mtimeMs: NOW });
      return st;
    };

    expect(await sweepPartials(dir, NOW, { lstat: look })).toBe(0);

    expect(reads).toBe(2);
    expect(await listFiles(path)).toEqual(['out/r.xml']);
  });
});

describe('sweepPartialBundles', () => {
  const old = new Date(NOW - 11 * MINUTE);
  const file = async (path: string, at = old): Promise<string> => {
    await writeFile(path, 'half a bundle');
    await utimes(path, at, at);
    return path;
  };

  test('removes only exact-name regular files older than ten minutes', async () => {
    const dir = await tempDir();
    await file(join(dir, `${NAME}.sbx.partial`));
    const kept = [
      '20261217T143000Z-0123abce.sbx.partial',
      `${NAME}.sbx`,
      `${NAME}.partial`,
      `${NAME}.sbx.partial.bak`,
      `x${NAME}.sbx.partial`,
      'app.sbx.partial',
      '20261217T143000Z-0123ABCF.sbx.partial',
    ];
    await file(join(dir, kept[0]!), new Date(NOW - 9 * MINUTE));
    for (const name of kept.slice(1)) await file(join(dir, name));
    // A folder of that name, one with a bundle in it, and a file deeper down.
    const folder = '20261217T143000Z-0123abd1.sbx.partial';
    await mkdir(join(dir, folder));
    await file(join(dir, folder, `${NAME}.sbx.partial`));
    await utimes(join(dir, folder), old, old);
    // And a link to a folder outside.
    const outside = await tempDir();
    await file(join(outside, `${NAME}.sbx.partial`));
    const link = '20261217T143000Z-0123abd2.sbx.partial';
    await linkFolder(outside, join(dir, link));

    expect(await sweepPartialBundles(dir, NOW)).toBe(1);

    expect((await readdir(dir)).sort()).toEqual([...kept, folder, link].sort());
    expect(await readdir(join(dir, folder))).toEqual([`${NAME}.sbx.partial`]);
    expect(await readdir(outside)).toEqual([`${NAME}.sbx.partial`]);
    expect(await sweepPartialBundles(join(dir, 'missing'), NOW)).toBe(0);
  });

  test('a folder that cannot be listed has nothing to remove, while the sweep of sbuild test still fails there', async () => {
    // A file stands in for it: root, who runs the Linux suite in the container, may list any folder.
    const path = await file(join(await tempDir(), 'out'));

    expect(await sweepPartialBundles(path, NOW)).toBe(0);
    await expect(sweepPartials(path, NOW)).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  if (!win32) {
    test('a link of that name to a file stays, and so does the file', async () => {
      const dir = await tempDir();
      const target = await file(join(await tempDir(), 'kept.sbx'));
      const link = join(dir, `${NAME}.sbx.partial`);
      await symlink(target, link);
      await lutimes(link, old, old);

      expect(await sweepPartialBundles(dir, NOW)).toBe(0);

      expect(await readdir(dir)).toEqual([`${NAME}.sbx.partial`]);
      expect((await lstat(target)).isFile()).toBe(true);
    });
  }

  test('looks again right before it deletes', async () => {
    const dir = await tempDir();
    const path = await file(join(dir, `${NAME}.sbx.partial`));
    let reads = 0;
    const look = async (p: string): Promise<Stats> => {
      const st = await lstat(p);
      // Another sbuild build went on writing it between the two looks.
      if (++reads === 2) return Object.assign(Object.create(Object.getPrototypeOf(st) as object) as Stats, st, { mtimeMs: NOW });
      return st;
    };

    expect(await sweepPartialBundles(dir, NOW, { lstat: look })).toBe(0);

    expect(reads).toBe(2);
    expect(await readdir(dir)).toEqual([`${NAME}.sbx.partial`]);
    expect((await lstat(path)).isFile()).toBe(true);
  });
});

describe('commitReports', () => {
  async function partialFolder() {
    const dir = await tempDir();
    await writeFiles(join(dir, `${NAME}.reports.partial`), { 'out/r.xml': 'r' });
    return dir;
  }

  test('commitReports renames once the share lets go', async () => {
    const dir = await partialFolder();
    let attempts = 0;
    const slept: number[] = [];

    const result = await commitReports({
      dir,
      name: NAME,
      signal: new AbortController().signal,
      now: () => 0,
      sleep: async (ms) => void slept.push(ms),
      rename: async (from, to) => {
        if (++attempts <= 2) throw eperm();
        await rename(from, to);
      },
    });

    expect(result).toBe('committed');
    expect(attempts).toBe(3);
    expect(slept).toEqual([COMMIT_RETRY_DELAY_MS, COMMIT_RETRY_DELAY_MS]);
    expect(await readdir(dir)).toEqual([`${NAME}.reports`]);
    expect(await listFiles(join(dir, `${NAME}.reports`))).toEqual(['out/r.xml']);
  });

  test('commitReports looks at the signal before every attempt', async () => {
    const dir = await partialFolder();
    const controller = new AbortController();
    let attempts = 0;

    const result = await commitReports({
      dir,
      name: NAME,
      signal: controller.signal,
      now: () => 0,
      sleep: async () => undefined,
      rename: async () => {
        attempts++;
        controller.abort();
        throw eperm();
      },
    });

    expect(result).toBe('cancelled');
    expect(attempts).toBe(1);
    // The caller removes the partial folder once the helper has ended.
    expect(await readdir(dir)).toEqual([`${NAME}.reports.partial`]);

    expect(await commitReports({ dir, name: NAME, signal: AbortSignal.abort(), now: () => 0 })).toBe('cancelled');
    expect(await readdir(dir)).toEqual([`${NAME}.reports.partial`]);
  });

  test('commitReports gives up when the budget is spent', async () => {
    const dir = await partialFolder();
    let clock = 0;
    const tries: number[] = [];

    const result = await commitReports({
      dir,
      name: NAME,
      signal: new AbortController().signal,
      now: () => (clock += COMMIT_RETRY_DELAY_MS),
      sleep: async () => undefined,
      rename: async () => {
        tries.push(clock);
        throw eperm();
      },
    });

    expect(result).toBe('failed');
    expect(tries.length).toBeGreaterThan(1);
    expect(tries.at(-1)! - tries[0]!).toBeLessThanOrEqual(COMMIT_BUDGET_MS);
    expect(COMMIT_BUDGET_MS).toBe(60_000);
    expect(await readdir(dir)).toEqual([`${NAME}.reports.partial`]);
  });

  test('a rename that failed after it landed is committed unless cancelled', async () => {
    const landed = await partialFolder();
    expect(
      await commitReports({
        dir: landed,
        name: NAME,
        signal: new AbortController().signal,
        now: () => 0,
        rename: async (from, to) => {
          await rename(from, to);
          throw eperm();
        },
      }),
    ).toBe('committed');
    expect(await readdir(landed)).toEqual([`${NAME}.reports`]);

    const cancelled = await partialFolder();
    const controller = new AbortController();
    expect(
      await commitReports({
        dir: cancelled,
        name: NAME,
        signal: controller.signal,
        now: () => 0,
        rename: async (from, to) => {
          await rename(from, to);
          controller.abort();
          throw eperm();
        },
      }),
    ).toBe('cancelled');
    expect(await readdir(cancelled)).toEqual([]);
  });

  test('a partial folder that vanished is a failure at once', async () => {
    const dir = await tempDir();
    let attempts = 0;
    const result = await commitReports({
      dir,
      name: NAME,
      signal: new AbortController().signal,
      now: () => 0,
      sleep: async () => undefined,
      rename: async () => {
        attempts++;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    expect(result).toBe('failed');
    expect(attempts).toBe(1);
  });

  test('a cancelled landed rename retries removing the .reports folder within the budget', async () => {
    const dir = await partialFolder();
    const controller = new AbortController();
    let removals = 0;
    const result = await commitReports({
      dir,
      name: NAME,
      signal: controller.signal,
      now: () => 0,
      sleep: async () => undefined,
      rename: async (from, to) => {
        await rename(from, to);
        controller.abort();
        throw eperm();
      },
      // A share that still holds a file: refused twice, then it lets go.
      remove: async (path) => {
        if (++removals <= 2) throw eperm();
        await rm(path, { recursive: true });
      },
    });
    expect(result).toBe('cancelled');
    expect(removals).toBe(3);
    expect(await readdir(dir)).toEqual([]);

    // A share that never lets go: the budget ends the retries and the cancel stays a cancel.
    const held = await partialFolder();
    const again = new AbortController();
    let clock = 0;
    let tries = 0;
    expect(
      await commitReports({
        dir: held,
        name: NAME,
        signal: again.signal,
        now: () => (clock += COMMIT_RETRY_DELAY_MS),
        sleep: async () => undefined,
        rename: async (from, to) => {
          await rename(from, to);
          again.abort();
          throw eperm();
        },
        remove: async () => {
          tries++;
          throw eperm();
        },
      }),
    ).toBe('cancelled');
    expect(tries).toBeGreaterThan(1);
    expect(tries * COMMIT_RETRY_DELAY_MS).toBeLessThanOrEqual(COMMIT_BUDGET_MS);
    // Renamed back to .partial, so the start sweep takes it.
    expect(await readdir(held)).toEqual([`${NAME}.reports.partial`]);
  });

  // A junction on Windows: lstat does not take it for a folder either.
  test('a .reports that is a link is not taken as a landed rename', async () => {
    const dir = await tempDir();
    const elsewhere = await tempDir();
    await linkFolder(elsewhere, join(dir, `${NAME}.reports`));
    await writeFile(join(elsewhere, 'keep'), 'k');
    const result = await commitReports({
      dir,
      name: NAME,
      signal: new AbortController().signal,
      now: () => 0,
      sleep: async () => undefined,
      rename: async () => {
        throw eperm();
      },
    });
    expect(result).toBe('failed');
    expect(await readdir(elsewhere)).toEqual(['keep']);
  });
});
