// Host clone check (M3-B design 5.12). No vscode: the tests load it.
//
// Since M7 the dev container mounts the host clone read-only, and only the host's repo apply (`repo-apply.ts`)
// writes it: regular files and folders with encrypted names (and `.sbtmp-` temp files). Anything else — a nested
// `.git`, `.vscode/tasks.json`, a symlink — is foreign, and the host's git or editor might act on it when the clone
// is opened again. This check backs that boundary up (a mount made writable again, a bad name let through) and
// also reports what appeared on the host during the session (M7 design 5.9). `.git` at the root is mounted
// read-only in the container (D6) and is skipped here.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_CLONE_BASELINE, type CloneTrust } from './state-keys.js';

/** Lowercase RFC 4648 base32 of IV (16 bytes) + at least one name byte: 28 characters or more (`docs/crypto.md`). */
export const ENCRYPTED_NAME = /^[a-z2-7]{28,255}$/;

/** The sync engine's atomic-write prefix (`packages/sync/src/fs-util.ts` TEMP_PREFIX). Regular files only. */
const TEMP_PREFIX = '.sbtmp-';

/** Foreign files larger than this are recorded by size only; the threats here are small text files. */
const MAX_HASHED_BYTES = 16 * 1024 * 1024;

/**
 * `foreign` is sorted SHA-256 hex, one per foreign entry: never a name, so it can go into the state. `incomplete`:
 * a folder below the root could not be listed, so what is under it is unknown.
 */
export type CloneScan = { kind: 'ok'; foreign: string[] } | { kind: 'timeout' } | { kind: 'incomplete' };

/** Thrown inside a file read when the scan's deadline passes. */
class PastDeadline extends Error {}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** The deadline is checked per chunk, so one slow file cannot hold the scan past it. */
function fileHash(path: string, pastDeadline: () => boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream
      .on('data', (chunk) => {
        if (pastDeadline()) {
          stream.destroy();
          reject(new PastDeadline());
          return;
        }
        hash.update(chunk);
      })
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function contentHash(path: string, kind: 'file' | 'link' | 'dir' | 'other', pastDeadline: () => boolean): Promise<string> {
  try {
    if (kind === 'link') return sha256(await readlink(path));
    if (kind !== 'file') return '';
    const size = (await stat(path)).size;
    return size > MAX_HASHED_BYTES ? `size:${size}` : await fileHash(path, pastDeadline);
  } catch (err) {
    if (err instanceof PastDeadline) throw err;
    // Gone or unreadable between the listing and the read: still foreign, recorded without content.
    return 'unreadable';
  }
}

/**
 * Walks the clone without following links. Every folder is entered, so a change inside a foreign folder that was
 * already there (a host-made `.vscode`) is seen. A folder below the root that cannot be listed makes the scan
 * `incomplete`: its contents could hide anything. Throws only when the clone root itself cannot be listed.
 * `pick` limits the walk by path: `enter` walks a folder without counting it, `skip` leaves the entry out.
 */
export async function scanClone(
  root: string,
  opts: { deadlineMs: number; now?: () => number; pick?: (rel: string) => 'count' | 'enter' | 'skip' },
): Promise<CloneScan> {
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.deadlineMs;
  const pastDeadline = () => now() > deadline;
  const found = new Set<string>();
  const stack: Array<{ abs: string; rel: string; foreignDir: boolean }> = [{ abs: root, rel: '', foreignDir: false }];
  while (stack.length > 0) {
    if (now() > deadline) return { kind: 'timeout' };
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir.abs, { withFileTypes: true });
    } catch (err) {
      if (dir.rel === '') throw err;
      // Gone since it was listed: nothing under it to hide. Anything else (no permission) leaves it unknown.
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') continue;
      return { kind: 'incomplete' };
    }
    for (const entry of entries) {
      if (now() > deadline) return { kind: 'timeout' };
      if (dir.rel === '' && entry.name === '.git') continue;
      const rel = dir.rel === '' ? entry.name : `${dir.rel}/${entry.name}`;
      const picked = opts.pick?.(rel) ?? 'count';
      if (picked === 'skip') continue;
      const abs = join(dir.abs, entry.name);
      const kind = entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'link' : 'other';
      const nameOk = ENCRYPTED_NAME.test(entry.name) || (kind === 'file' && entry.name.startsWith(TEMP_PREFIX));
      const foreign = dir.foreignDir || (kind !== 'dir' && kind !== 'file') || !nameOk;
      // A link is not entered, so one in place of a folder to enter is recorded itself.
      if (foreign && (picked === 'count' || kind !== 'dir')) {
        let content: string;
        try {
          content = await contentHash(abs, kind, pastDeadline);
        } catch (err) {
          if (err instanceof PastDeadline) return { kind: 'timeout' };
          throw err;
        }
        found.add(sha256(`${kind}\0${rel}\0${content}`));
      }
      if (kind === 'dir') stack.push({ abs, rel, foreignDir: foreign });
    }
  }
  return { kind: 'ok', foreign: [...found].sort() };
}

/**
 * The baseline when editing starts. A previous record still holding a baseline means that session never reached
 * the end check (editor crash): its container may have written into the clone. That baseline is kept, so what the
 * old container wrote stays new, and `newSincePrevious` says how much there is now (undefined when unknown).
 * Without one, a fresh scan is trusted only when no container of this clone was left and none can be still running
 * (`leftover`): otherwise the scan may already hold what such a container wrote, and the baseline is unknown.
 * `stored` is the clone's record. Where the fresh scan replaces a trusted one (`keptBaseline` gave no `previous`),
 * `newSincePrevious` counts against that record: a file that reached the clone on the host between two sessions, by a
 * pull for example, is reported once, before it becomes part of the baseline.
 */
export function startBaseline(
  previous: readonly string[] | 'unknown' | undefined,
  scan: CloneScan | undefined,
  leftover: { removed: number; gone: boolean },
  stored?: CloneTrust,
): { baseline: string[] | 'unknown'; newSincePrevious: number | undefined } {
  if (previous === undefined) {
    const trusted = scan?.kind === 'ok' && leftover.removed === 0 && leftover.gone;
    return {
      baseline: trusted ? scan.foreign : 'unknown',
      newSincePrevious: stored !== undefined && scan?.kind === 'ok' ? newForeignCount(stored.baseline, scan.foreign) : undefined,
    };
  }
  return {
    baseline: previous === 'unknown' ? 'unknown' : [...previous],
    newSincePrevious: scan?.kind === 'ok' ? newForeignCount(previous, scan.foreign) : undefined,
  };
}

/**
 * Which stored baseline a new session keeps (the clone's `cloneTrustKey` record). A fresh scan is trusted only when
 * the clone was found clean at its last end check, or the user opened it anyway, and no container of it was left.
 * Otherwise the stored baseline stays, so what a crashed or flagged session's container wrote keeps counting as new:
 * the session record that also holds the baseline is forgotten once that container is gone.
 */
export function keptBaseline(
  stored: CloneTrust | undefined,
  leftover: { removed: number; gone: boolean },
  scan: CloneScan | undefined,
): string[] | 'unknown' | undefined {
  if (stored === undefined) return undefined;
  // A fresh scan that did not complete would replace a precise baseline with 'unknown': keep the stored one.
  if (stored.trusted && leftover.removed === 0 && leftover.gone && scan?.kind === 'ok') return undefined;
  return stored.baseline;
}

/**
 * What a start stores of `startBaseline`'s answer, and the warning that is due. `kept` is `keptBaseline`'s answer. A
 * baseline with too many entries is not kept, so nothing is adopted: the end check then asks about every entry.
 */
export function recordedStart(
  start: { baseline: string[] | 'unknown'; newSincePrevious: number | undefined },
  kept: readonly string[] | 'unknown' | undefined,
): { baseline: string[] | 'unknown'; warning?: { count: number; baseline: 'kept' | 'adopted' } } {
  const baseline = Array.isArray(start.baseline) && start.baseline.length > MAX_CLONE_BASELINE ? 'unknown' : start.baseline;
  if (start.newSincePrevious === undefined || start.newSincePrevious === 0) return { baseline };
  return { baseline, warning: { count: start.newSincePrevious, baseline: kept === undefined && baseline !== 'unknown' ? 'adopted' : 'kept' } };
}

/**
 * The warning about foreign entries that are new when editing starts; the count only. `kept`: they stay new, so the
 * end check asks about them. `adopted`: they are part of the new baseline, and nothing asks about them again.
 */
export function foreignAtStartText(count: number, baseline: 'kept' | 'adopted'): string {
  const next = baseline === 'kept' ? '이 세션이 끝날 때 다시 묻습니다.' : '지금 상태를 새 기준으로 삼으므로 다음에는 알리지 않습니다.';
  return `저장소 폴더에 마지막 확인 뒤 암호문이 아닌 항목이 ${count}개 새로 생기거나 바뀌어 있습니다. 직접 만든 것이 아니면 확인하세요. ${next}`;
}

/**
 * The clone's record after the end check. Trusted only after a clean check (`open`) or an explicit open anyway
 * (`accepted`) with a complete scan, which then becomes the baseline; otherwise this session's baseline stays.
 */
export function endTrust(
  baseline: string[] | 'unknown',
  outcome: 'open' | 'accepted' | 'flagged' | 'stay',
  scan: CloneScan | undefined,
  clonePath: string,
): CloneTrust {
  // A scan too large to keep cannot be what is trusted: the next start would trust a fresh scan instead.
  if ((outcome === 'open' || outcome === 'accepted') && scan?.kind === 'ok' && scan.foreign.length <= MAX_CLONE_BASELINE) {
    return { baseline: scan.foreign, trusted: true, clonePath };
  }
  return { baseline, trusted: false, clonePath };
}

/** Foreign entries not in the baseline. An unknown baseline (none taken, or too large) counts every one. */
export function newForeignCount(baseline: readonly string[] | 'unknown', current: readonly string[]): number {
  if (baseline === 'unknown') return current.length;
  const known = new Set(baseline);
  return current.filter((d) => !known.has(d)).length;
}
