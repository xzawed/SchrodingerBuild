import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { sameFolder } from './git-status.js';

/**
 * Where git keeps what changes the status without touching the work tree (design 6.2): the git directory, flat
 * (`HEAD`, `index`, `MERGE_HEAD`, `rebase-merge/`), the branch refs, recursively, and for a git worktree also the
 * common directory, flat (`packed-refs`). The work-tree watcher (`repo-watcher.ts`) drops everything under `.git`,
 * and a worktree's git directory is not under the clone at all.
 */
export function gitWatchTargets(gitDir: string, commonDir: string): Array<{ path: string; recursive: boolean }> {
  const targets = [
    { path: gitDir, recursive: false },
    { path: join(commonDir, 'refs'), recursive: true },
  ];
  if (!sameFolder(gitDir, commonDir, process.platform)) targets.push({ path: commonDir, recursive: false });
  return targets;
}

/**
 * Calls `onChange` on any change in the git directories; the caller batches (`GitLoop.trigger`). Only for reading the
 * state again: nothing here goes to the sync engine. A folder that cannot be watched is left out; the work-tree
 * watcher still brings reads.
 */
export function watchGitDirs(gitDir: string, commonDir: string, onChange: () => void): { dispose(): void } {
  let closed = false;
  const watchers: FSWatcher[] = [];
  const fire = () => {
    if (closed) return;
    try {
      onChange();
    } catch {
      // The next change calls again.
    }
  };
  for (const target of gitWatchTargets(gitDir, commonDir)) {
    try {
      const watcher = watch(target.path, { recursive: target.recursive }, fire);
      // A watcher that broke (its folder went away) reads once more.
      watcher.on('error', fire);
      watchers.push(watcher);
    } catch {
      // Missing folder, or recursion the platform does not offer.
    }
  }
  return {
    dispose() {
      closed = true;
      for (const watcher of watchers.splice(0)) watcher.close();
    },
  };
}
