import { CLEANUP_GRACE_MS, HELPER_EXIT_FLUSH_MS } from './helper/main.js';

// Every timing the cleanup rule depends on (design 5.9). [계획 결정] The session check and the
// unreachable verdict match M2's SessionMonitor defaults.

/** How often the CLI checks its login session. */
export const SESSION_CHECK_MS = 30_000;
/** The CLI's timeout for one server request. */
export const SERVER_REQUEST_TIMEOUT_MS = 10_000;
/** How long the server may stay unreachable before the session counts as ended. */
export const UNREACHABLE_MS = 270_000;
/** How often the CLI pings the guards and the helper. */
export const GUARD_PING_MS = 10_000;
/** A guard or helper that hears no ping for this long stops (the CLI hangs). */
export const GUARD_DEADLINE_S = 60;
/** How long a guard waits after SIGTERM before SIGKILL. */
export const GUARD_GRACE_S = 10;
/** The `docker stop -t` the CLI uses when a session ends. */
export const DOCKER_STOP_TIMEOUT_S = 10;

export type CleanupPath = 'revoked' | 'credential-revoked' | 'expired' | 'unreachable' | 'cli-exit' | 'cli-hang';

/**
 * The longest a plaintext volume can outlive each way a job ends. A test holds every path to
 * 15 minutes (D8), the way M2's end-rules.ts holds the editor's.
 */
export function worstCaseMs(path: CleanupPath): number {
  switch (path) {
    case 'revoked':
      // The next check sees it: /me and then the refresh that fails, each up to the request timeout.
      return SESSION_CHECK_MS + 2 * SERVER_REQUEST_TIMEOUT_MS + DOCKER_STOP_TIMEOUT_S * 1000;
    case 'credential-revoked':
      // A deploy credential's check is one request (M14). It expires and becomes unreachable as a login does.
      return SESSION_CHECK_MS + SERVER_REQUEST_TIMEOUT_MS + DOCKER_STOP_TIMEOUT_S * 1000;
    case 'expired':
      // A local timer fires at the expiry itself.
      return DOCKER_STOP_TIMEOUT_S * 1000;
    case 'unreachable':
      return UNREACHABLE_MS + DOCKER_STOP_TIMEOUT_S * 1000;
    case 'cli-exit':
      // The guards see EOF at once and give the command its grace; the helper gives a seal or an
      // unseal its cleanup time and then lets its last event leave.
      return Math.max(GUARD_GRACE_S * 1000, CLEANUP_GRACE_MS + HELPER_EXIT_FLUSH_MS);
    case 'cli-hang':
      // The same after the deadline, for the guards and the helper alike.
      return Math.max((GUARD_DEADLINE_S + GUARD_GRACE_S) * 1000, GUARD_DEADLINE_S * 1000 + CLEANUP_GRACE_MS + HELPER_EXIT_FLUSH_MS);
  }
}
