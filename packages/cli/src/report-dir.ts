import { lstat as fsLstat, mkdir, readdir, realpath, rename as fsRename, unlink } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { UsageError } from './args.js';
import { removeTreeNoFollow } from './helper/remove.js';

// The output folder on the host, of `sbuild build` and `sbuild test`: where it may be and its start sweep, and the
// reports a test leaves in it (M12 design 5.3 steps 1, 2, 11 and 12).

/** A `.partial` younger than this may be another `sbuild` still writing; the start sweep leaves it. */
export const PARTIAL_SWEEP_AGE_MS = 600_000;
/** How long the commit keeps retrying the rename, all retries together (spike S1). Far below the sweep's age. */
export const COMMIT_BUDGET_MS = 60_000;
export const COMMIT_RETRY_DELAY_MS = 250;

interface PartialKind {
  name: RegExp;
  is: (st: Stats) => boolean;
  remove: (path: string) => Promise<void>;
}
const PARTIAL_REPORTS: PartialKind = {
  name: /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}\.reports\.partial$/,
  is: (st) => st.isDirectory(),
  remove: removeTreeNoFollow,
};
/** What a helper that was killed while it sealed leaves (helper/seal.ts). */
const PARTIAL_BUNDLE: PartialKind = {
  name: /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}\.sbx\.partial$/,
  is: (st) => st.isFile(),
  remove: unlink,
};

const code = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

/** `path` inside `root` or `root` itself. `..name` is a name, not a step up. */
function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The real path of `path`, links, junctions and `subst` drives followed. A folder that does not exist
 * yet is the real path of its nearest existing ancestor with the rest added back, so nothing is made.
 */
async function realPathOf(path: string): Promise<string> {
  const rest: string[] = [];
  let at = resolve(path);
  for (;;) {
    try {
      return join(await realpath(at), ...rest.reverse());
    } catch (err) {
      const parent = dirname(at);
      if (code(err) !== 'ENOENT' || parent === at) throw err;
      rest.push(basename(at));
      at = parent;
    }
  }
}

async function outsideClone(dir: string, cloneRoot: string): Promise<string> {
  // In the clone, the host watcher would see a file that is not ciphertext, and it could be committed.
  const refused = () => new UsageError('출력 폴더는 클론 밖이어야 합니다');
  const real = await realPathOf(dir).catch(() => {
    // A link loop, or a file where a folder should be. As written it may still be in the clone.
    throw isInside(resolve(dir), resolve(cloneRoot)) ? refused() : new UsageError('출력 폴더의 경로를 따라갈 수 없습니다');
  });
  if (isInside(real, await realpath(cloneRoot))) throw refused();
  return real;
}

/**
 * The output folder's real path: `out`, or `<clone root>-sbuild-out` when it is empty. Checked
 * against the clone's real path before anything is made, so a link or junction into the clone is
 * refused (design 5.3 step 1, A6).
 */
export async function resolveOutDir(p: { cwd: string; cloneRoot: string; out: string }): Promise<string> {
  return outsideClone(resolve(p.cwd, p.out === '' ? `${p.cloneRoot}-sbuild-out` : p.out), p.cloneRoot);
}

/** Makes the folder `resolveOutDir` gave. One that cannot be made (a file is there, no permission) is the user's to fix (design 5.6: 2). */
export async function makeOutDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true }).catch(() => {
    throw new UsageError('출력 폴더를 만들 수 없습니다');
  });
}

/**
 * The same check again after every long step: making the helper image, the login. `dir` is the real path the first
 * check gave, so another real path now means that it, or a folder above it, became a link: the sweep would delete and
 * the helper would write there. A folder that went away or became a file is the user's to fix, like the first check
 * (design 5.6: 2).
 */
export async function recheckOutDir(dir: string, cloneRoot: string): Promise<string> {
  const real = await outsideClone(dir, cloneRoot);
  const st = await fsLstat(real).catch(() => undefined);
  if (st === undefined || !st.isDirectory()) throw new UsageError('출력 폴더가 없거나 폴더가 아닙니다');
  if (real !== dir) throw new UsageError('출력 폴더가 처음 확인한 뒤 다른 곳으로 바뀌었습니다');
  return real;
}

type SweepSeams = { lstat?: (path: string) => Promise<Stats> };

/** The start sweep of `sbuild test`: the `<UTC>-<8 hex>.reports.partial` folders. */
export function sweepPartials(dir: string, nowMs: number, seams: SweepSeams = {}): Promise<number> {
  return sweepKind(PARTIAL_REPORTS, dir, nowMs, seams);
}

/**
 * The start sweep of `sbuild build`: the `<UTC>-<8 hex>.sbx.partial` files. A build only writes into the folder, so
 * one that cannot be listed has nothing to remove and does not stop the build.
 */
export function sweepPartialBundles(dir: string, nowMs: number, seams: SweepSeams = {}): Promise<number> {
  return sweepKind(PARTIAL_BUNDLE, dir, nowMs, seams).catch(() => 0);
}

/**
 * Removes what `kind` names right under `dir`: real folders or regular files (never links or
 * junctions) not modified for PARTIAL_SWEEP_AGE_MS, looking at the age again right before each
 * removal: another `sbuild` may write into the same output folder. Returns how many went; rejects
 * only when `dir` cannot be listed.
 */
async function sweepKind(kind: PartialKind, dir: string, nowMs: number, seams: SweepSeams): Promise<number> {
  const look = seams.lstat ?? fsLstat;
  const stale = async (path: string): Promise<boolean> => {
    try {
      const st = await look(path);
      return kind.is(st) && nowMs - st.mtimeMs > PARTIAL_SWEEP_AGE_MS;
    } catch {
      return false;
    }
  };
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (code(err) === 'ENOENT') return 0;
    throw err;
  }
  const candidates: string[] = [];
  for (const name of names) {
    if (kind.name.test(name) && (await stale(join(dir, name)))) candidates.push(join(dir, name));
  }
  let removed = 0;
  for (const path of candidates) {
    if (!(await stale(path))) continue;
    try {
      await kind.remove(path);
      removed++;
    } catch {
      // Held open on the host (Explorer); the next sweep tries again.
    }
  }
  return removed;
}

/**
 * Commits the export: renames `<name>.reports.partial` to `<name>.reports` on the host, after the
 * helper has ended (design 5.3 step 11). The signal is looked at before every attempt, and a
 * refused rename is retried every COMMIT_RETRY_DELAY_MS within COMMIT_BUDGET_MS. A rename that
 * failed after it landed is committed, unless the job was cancelled meanwhile: then the `.reports`
 * folder goes, its removal retried on the same budget (a share that refused the rename may refuse
 * it too). What the budget cannot remove is renamed back to `.partial`, which the start sweep takes.
 * The `.partial` folder is never removed here otherwise; the caller removes it after the helper.
 */
export async function commitReports(p: {
  dir: string;
  name: string;
  signal: AbortSignal;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  rename?: (from: string, to: string) => Promise<void>;
  remove?: (path: string) => Promise<void>;
}): Promise<'committed' | 'cancelled' | 'failed'> {
  const rename = p.rename ?? fsRename;
  const remove = p.remove ?? removeTreeNoFollow;
  const sleep = p.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const from = join(p.dir, `${p.name}.reports.partial`);
  const to = join(p.dir, `${p.name}.reports`);
  const exists = async (path: string, test: (st: Stats) => boolean): Promise<boolean> => {
    try {
      return test(await fsLstat(path));
    } catch {
      return false;
    }
  };
  const start = p.now();
  const spent = () => p.now() - start + COMMIT_RETRY_DELAY_MS > COMMIT_BUDGET_MS;
  for (;;) {
    if (p.signal.aborted) return 'cancelled';
    try {
      await rename(from, to);
      return 'committed';
    } catch {
      if (!(await exists(from, () => true))) {
        if (!(await exists(to, (st) => st.isDirectory()))) return 'failed';
        // The rename landed and its result was lost.
        if (!p.signal.aborted) return 'committed';
        // Cancelled all the same: the exit code stays the cancel's.
        for (;;) {
          try {
            await remove(to);
            return 'cancelled';
          } catch {
            if (spent()) {
              // The start sweep only takes `.partial`. Should this fail too, the folder stays (M12 L11).
              await rename(to, from).catch(() => undefined);
              return 'cancelled';
            }
            await sleep(COMMIT_RETRY_DELAY_MS);
          }
        }
      }
    }
    if (spent()) return 'failed';
    await sleep(COMMIT_RETRY_DELAY_MS);
  }
}
