import { ALIVE_TIMEOUT_SEC } from './container.js';

/**
 * Seconds since the alive file last moved below which another window is taken to be attached.
 * The window pings every PING_MS, waits up to PING_TIMEOUT_MS for each answer, and ends its session
 * only after PING_FAILURES_BEFORE_LOST pings in a row got none (ping.ts): 3 × 30 + 20 = 110 s, plus a
 * margin. ping.test.ts checks that relation.
 */
export const LIVE_PING_AGE_SEC = 120;

/** Ages on the container's clock, so a host and Docker VM clock difference does not matter. */
export interface Liveness {
  aliveAgeSec?: number;
  startedAgeSec?: number;
}

/** A ping in flight when a window closed can still touch the alive file just after the close. */
export const DETACH_MARGIN_SEC = 5;

/**
 * live: another window is attached or still preparing. stale: nobody pings any more. unknown: no data.
 * `detachedAgeSec`: how long ago this profile's own window on a container of this name closed (host
 * clock). Only ages are compared, each taken on its own clock, so a clock difference does not matter.
 */
export function leftoverVerdict(l: Liveness | undefined, detachedAgeSec?: number): 'live' | 'stale' | 'unknown' {
  if (l === undefined) return 'unknown';
  const alive = l.aliveAgeSec === undefined ? undefined : Math.max(0, l.aliveAgeSec);
  const started = l.startedAgeSec === undefined ? undefined : Math.max(0, l.startedAgeSec);
  // The closed window was on this very container (it started before the close), and nothing has
  // pinged since the close: the user's own window, not another one, so offer to reconnect at once.
  // A close in the future means the host clock moved back: the record says nothing then.
  if (detachedAgeSec !== undefined && detachedAgeSec >= 0 && started !== undefined && started > detachedAgeSec) {
    if (alive === undefined || alive + DETACH_MARGIN_SEC >= detachedAgeSec) return 'stale';
  }
  if (alive !== undefined) return alive < LIVE_PING_AGE_SEC ? 'live' : 'stale';
  // No ping has touched the file yet: the watchdog gives a new container ALIVE_TIMEOUT_SEC.
  if (started !== undefined) return started < ALIVE_TIMEOUT_SEC ? 'live' : 'stale';
  return 'unknown';
}

const EPOCH_SEC = /^\d+$/;

/**
 * `execStdout` is the container's `date +%s` and the alive file's mtime (or `-` without one), one per
 * line; `startedAtIso` is `docker inspect`'s `.State.StartedAt`. Undefined when either cannot be read.
 */
export function parseLiveness(execStdout: string, startedAtIso: string): Liveness | undefined {
  const [now, mtime] = execStdout.split(/\r?\n/);
  if (now === undefined || !EPOCH_SEC.test(now) || mtime === undefined || (mtime !== '-' && !EPOCH_SEC.test(mtime))) {
    return undefined;
  }
  // Docker prints nanoseconds; Date.parse is only specified for milliseconds.
  const startedMs = Date.parse(startedAtIso.trim().replace(/(\.\d{3})\d+/, '$1'));
  if (Number.isNaN(startedMs)) return undefined;
  const nowSec = Number(now);
  return {
    ...(mtime !== '-' && { aliveAgeSec: nowSec - Number(mtime) }),
    startedAgeSec: nowSec - Math.floor(startedMs / 1000),
  };
}
