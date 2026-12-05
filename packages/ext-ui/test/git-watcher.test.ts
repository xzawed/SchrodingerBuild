import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { gitWatchTargets, watchGitDirs } from '../src/git-watcher.js';

const temps: string[] = [];

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(25);
  }
  return check();
}

test('gitWatchTargets watches the gitdir flat, the common refs recursively and the common dir flat', () => {
  const common = resolve('main', '.git');
  const gitDir = join(common, 'worktrees', 'wt');
  expect(gitWatchTargets(gitDir, common)).toEqual([
    { path: gitDir, recursive: false },
    { path: join(common, 'refs'), recursive: true },
    { path: common, recursive: false },
  ]);
});

test('gitWatchTargets watches the worktree gitdir and the common refs', () => {
  const common = resolve('main', '.git');
  const worktree = join(common, 'worktrees', 'wt');
  // A git worktree: its own gitdir (HEAD, index, MERGE_HEAD), the shared refs and the shared dir (packed-refs).
  const separate = gitWatchTargets(worktree, common);
  expect(separate).toHaveLength(3);
  expect(separate.filter((t) => t.recursive)).toEqual([{ path: join(common, 'refs'), recursive: true }]);
  // A plain clone: one git directory, flat, and its refs.
  expect(gitWatchTargets(common, common)).toEqual([
    { path: common, recursive: false },
    { path: join(common, 'refs'), recursive: true },
  ]);
  // The same folder written differently is still one folder.
  expect(gitWatchTargets(join(common, '.'), common)).toHaveLength(2);
});

test('watchGitDirs calls back on a HEAD change and stops after dispose', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sbuild-git-watch-'));
  temps.push(root);
  const gitDir = join(root, '.git');
  await mkdir(join(gitDir, 'refs', 'heads'), { recursive: true });
  await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');

  let calls = 0;
  const watch = watchGitDirs(gitDir, gitDir, () => {
    calls++;
  });
  try {
    await sleep(100);
    calls = 0;
    await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/other\n');
    expect(await until(() => calls > 0, 5_000)).toBe(true);

    // A commit moves a branch ref under refs/ (recursive).
    calls = 0;
    await writeFile(join(gitDir, 'refs', 'heads', 'main'), `${'a'.repeat(40)}\n`);
    expect(await until(() => calls > 0, 5_000)).toBe(true);
  } finally {
    watch.dispose();
  }

  await sleep(100);
  calls = 0;
  await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(gitDir, 'refs', 'heads', 'main'), `${'b'.repeat(40)}\n`);
  await sleep(500);
  expect(calls).toBe(0);
  // A second dispose is harmless.
  watch.dispose();
});

test('watchGitDirs skips a folder it cannot watch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sbuild-git-watch-'));
  temps.push(root);
  const gitDir = join(root, '.git');
  // No refs folder.
  await mkdir(gitDir, { recursive: true });
  let calls = 0;
  const watch = watchGitDirs(gitDir, gitDir, () => {
    calls++;
  });
  try {
    await sleep(100);
    calls = 0;
    await writeFile(join(gitDir, 'index'), 'x');
    expect(await until(() => calls > 0, 5_000)).toBe(true);
  } finally {
    watch.dispose();
  }
});
