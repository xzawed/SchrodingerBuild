import { ApiError, NetworkError } from '@sbuild/edit-client';
import { MAX_DESTROYED_VERSIONS } from '@sbuild/ext-protocol';

const DEFAULT_RETRY_AFTER_SEC = 60;

/** The server's `:version` route takes 1..2^31-1; file headers carry any uint32. */
export const MAX_REQUEST_VERSION = 2_147_483_647;
const MAX_HEADER_VERSION = 0xffffffff;

export function isRequestableVersion(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_REQUEST_VERSION;
}

const isHeaderVersion = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_HEADER_VERSION;

/** Versions found in the repository that the server must still be asked for: all but the active one, ascending. */
export function versionsToFetch(repoVersions: number[], activeVersion: number): number[] {
  const out = new Set<number>();
  for (const v of repoVersions) if (isRequestableVersion(v) && v !== activeVersion) out.add(v);
  return [...out].sort((a, b) => a - b);
}

/**
 * Header versions the server can never answer (0, above 2^31-1): never requested, reported as
 * unavailable instead. Anything that is not a uint32 cannot come from a header and is dropped.
 */
export function unrequestableVersions(versions: unknown[]): number[] {
  const out = new Set<number>();
  for (const v of versions) if (isHeaderVersion(v) && !isRequestableVersion(v)) out.add(v);
  return [...out].sort((a, b) => a - b);
}

/** The server's code for each status it refuses a version with: rejected as a version, not found, destroyed. */
const REFUSED_CODES = new Map([
  [400, 'BAD_REQUEST'],
  [404, 'NOT_FOUND'],
  [410, 'KEY_DESTROYED'],
]);

/**
 * Answers that mean "this version will never come", told by the server's own code. A proxy's 404 and the like are not:
 * the workspace writes over the files of an unavailable version, so such a version stays pending and is asked for again.
 */
export function isUnavailableAnswer(err: unknown): boolean {
  return err instanceof ApiError && REFUSED_CODES.get(err.status) === err.code;
}

/**
 * Whether the start goes on without this key while it reads schrodinger.yml: the file then counts as unreadable, which
 * asks the user. By the status alone, so a proxy's answer counts too: nothing is written over or remembered for it, and
 * the user can choose, which the plain stop after any other failure does not offer.
 */
export function isRefusedVersion(err: unknown): boolean {
  return err instanceof ApiError && REFUSED_CODES.has(err.status);
}

/** The server's answer for a destroyed version: 410 with KEY_DESTROYED. A proxy's 410 and the like are not. */
export function isDestroyedAnswer(err: unknown): boolean {
  return err instanceof ApiError && err.status === 410 && err.code === 'KEY_DESTROYED';
}

/** `StartMeta.destroyedVersions`: distinct, ascending, at most `MAX_DESTROYED_VERSIONS`. */
export function startDestroyedVersions(versions: Iterable<number>): number[] {
  return [...new Set(versions)].sort((a, b) => a - b).slice(0, MAX_DESTROYED_VERSIONS);
}

/**
 * `AddKeysMeta.destroyed`: the versions of `unavailable` the server answered with 410 KEY_DESTROYED, so the
 * workspace can tell a destroyed version from a missing one (M4 design 6.6). Always a subset of `unavailable`;
 * distinct, ascending, at most `MAX_DESTROYED_VERSIONS`.
 */
export function addKeysDestroyed(unavailable: readonly number[], destroyed: ReadonlySet<number>): number[] {
  return startDestroyedVersions(unavailable.filter((v) => destroyed.has(v)));
}

export const CURRENT_KEYS_TRIES = 3;
const RETRY_BASE_MS = 2_000;
const RETRY_AFTER_CAP_MS = 30_000;

/**
 * Wait before trying again after `failures` failed attempts, or undefined to give up: only network
 * errors, 5xx and 429 are worth repeating, at most `CURRENT_KEYS_TRIES` attempts in all.
 */
export function retryDelayMs(err: unknown, failures: number): number | undefined {
  if (failures >= CURRENT_KEYS_TRIES) return undefined;
  const backoff = RETRY_BASE_MS * 2 ** (failures - 1);
  if (err instanceof NetworkError) return backoff;
  if (!(err instanceof ApiError)) return undefined;
  if (err.status >= 500) return backoff;
  if (err.status === 429) return Math.max(backoff, Math.min((err.retryAfterSec ?? 0) * 1000, RETRY_AFTER_CAP_MS));
  return undefined;
}

/**
 * Keeps key requests inside the server's per-session limit: a version the server refused (`isUnavailableAnswer`)
 * is never asked for again, and a 429 pauses every key request until its retry-after has passed.
 */
export class KeyRequestGate {
  readonly #clock: { now(): number };
  readonly #unavailable = new Set<number>();
  #pausedUntil = -Infinity;

  /** `clock.now()` is in milliseconds. */
  constructor(clock: { now(): number }) {
    this.#clock = clock;
  }

  filter(versions: number[]): number[] {
    if (this.#clock.now() < this.#pausedUntil) return [];
    return versions.filter((v) => !this.#unavailable.has(v));
  }

  markUnavailable(version: number): void {
    this.#unavailable.add(version);
  }

  markRateLimited(retryAfterSec?: number): void {
    this.#pausedUntil = this.#clock.now() + (retryAfterSec ?? DEFAULT_RETRY_AFTER_SEC) * 1000;
  }
}
