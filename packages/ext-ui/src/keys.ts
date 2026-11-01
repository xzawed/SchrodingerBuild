const DEFAULT_RETRY_AFTER_SEC = 60;

/** Versions found in the repository that the server must still be asked for: all but the active one, ascending. */
export function versionsToFetch(repoVersions: number[], activeVersion: number): number[] {
  const out = new Set<number>();
  for (const v of repoVersions) if (Number.isInteger(v) && v >= 1 && v !== activeVersion) out.add(v);
  return [...out].sort((a, b) => a - b);
}

/**
 * Keeps key requests inside the server's per-session limit: a version answered with 404 or 410 is
 * never asked for again, and a 429 pauses every key request until its retry-after has passed.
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
