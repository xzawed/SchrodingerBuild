import { dirname, join } from 'node:path';
import {
  type SyncFs,
  atomicWrite,
  errorCode,
  hasSymlinkAncestor,
  pruneEmptyDirs,
  readCipherNonce,
  removeStaleTemps,
} from './fs-util.js';

/*
 * Every change the engine makes to the repo goes through a `RepoWriter` (M7 design 5.2). In the container `/repo` is
 * read-only and the writer asks the host (`HostRepoWriter` in `sbuild-workspace`). The direct writer below writes the
 * repo folder itself and is for tests; it makes the expected-state check of the host applier (`sbuild-ui`), so both
 * answer the same way. Paths are repo-relative, `/`-separated and encrypted.
 */

export type RepoExpect = { kind: 'absent' } | { kind: 'nonce'; nonce: string };

export type RepoWrite =
  | { op: 'put'; repoRel: string; data: Buffer; expect: RepoExpect }
  | { op: 'remove'; repoRel: string; nonce: string }
  | { op: 'mkdir'; repoRel: string }
  | { op: 'prune'; repoRel: string };

/**
 * `ok`: written. `changed`: the target was not in the expected state; nothing was written. `rejected`: the host
 * refused the write (format, name, link). `failed`: a retryable error. `no-session`: the session is ending.
 * `unconfirmed` and `unanswered` come from the host writer (M7 Task 4); `levels` is how many folders a `prune` removed.
 */
export type RepoWriteResult =
  | { kind: 'ok'; levels?: number }
  | { kind: 'unconfirmed'; levels?: number }
  | { kind: 'unanswered' }
  | { kind: 'changed' }
  | { kind: 'rejected' }
  | { kind: 'failed' }
  | { kind: 'no-session' };

export interface RepoWriter {
  /** One result per write, in order. The direct writer throws filesystem errors; the engine's retry handles them. */
  apply(writes: readonly RepoWrite[]): Promise<RepoWriteResult[]>;
  /** Removes leftover `.sbtmp-` files on the repo side; how many. */
  removeTemps(): Promise<number>;
  /** Ends a call in flight and every later one with `no-session`; `engine.dispose()` calls it right after halting. */
  abort?(): void;
}

type TargetState = { kind: 'absent' } | { kind: 'file'; nonce: string | undefined } | { kind: 'dir' } | { kind: 'other' };

async function targetState(fs: SyncFs, abs: string): Promise<TargetState> {
  let st;
  try {
    st = await fs.lstat(abs);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) return { kind: 'absent' };
    throw err;
  }
  if (st.isDirectory()) return { kind: 'dir' };
  if (!st.isFile()) return { kind: 'other' };
  return { kind: 'file', nonce: await readCipherNonce(fs, abs) };
}

function matches(state: TargetState, expect: RepoExpect): boolean {
  if (expect.kind === 'absent') return state.kind === 'absent';
  return state.kind === 'file' && state.nonce === expect.nonce;
}

/**
 * Writes `repoRoot` with `fs` (the engine passes its guarded fs), for tests. Like the host applier it answers `changed` when a
 * folder above the path is a link, so nothing is written through one even if the engine's own check missed it.
 */
export function directRepoWriter(fs: SyncFs, repoRoot: string): RepoWriter {
  const abs = (repoRel: string) => join(repoRoot, ...repoRel.split('/'));
  const one = async (w: RepoWrite): Promise<RepoWriteResult> => {
    if (await hasSymlinkAncestor(fs, repoRoot, w.repoRel)) return { kind: 'changed' };
    const target = abs(w.repoRel);
    switch (w.op) {
      case 'put': {
        await fs.mkdir(dirname(target), { recursive: true });
        if (!matches(await targetState(fs, target), w.expect)) return { kind: 'changed' };
        await atomicWrite(fs, target, w.data);
        return { kind: 'ok' };
      }
      case 'remove': {
        const state = await targetState(fs, target);
        if (state.kind === 'absent') return { kind: 'ok' };
        if (state.kind !== 'file' || state.nonce !== w.nonce) return { kind: 'changed' };
        await fs.unlink(target);
        return { kind: 'ok' };
      }
      case 'mkdir':
        await fs.mkdir(target, { recursive: true });
        return { kind: 'ok' };
      case 'prune': {
        const state = await targetState(fs, target);
        if (state.kind === 'absent') return { kind: 'ok', levels: 0 };
        if (state.kind !== 'dir') return { kind: 'changed' };
        return { kind: 'ok', levels: await pruneEmptyDirs(fs, repoRoot, target) };
      }
    }
  };
  return {
    async apply(writes) {
      const results: RepoWriteResult[] = [];
      for (const w of writes) results.push(await one(w));
      return results;
    },
    removeTemps: () => removeStaleTemps(fs, repoRoot),
  };
}
