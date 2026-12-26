import { expect, test } from 'vitest';
import { CLEANUP_GRACE_MS, HELPER_EXIT_FLUSH_MS } from '../src/helper/main.js';
import {
  DOCKER_STOP_TIMEOUT_S,
  GUARD_DEADLINE_S,
  GUARD_GRACE_S,
  GUARD_PING_MS,
  SERVER_REQUEST_TIMEOUT_MS,
  SESSION_CHECK_MS,
  UNREACHABLE_MS,
  worstCaseMs,
  type CleanupPath,
} from '../src/timing.js';

test('every cleanup path ends within 15 minutes', () => {
  // How long the plaintext volume can outlive each way a job ends, from the constants alone.
  const fromConstants: Record<CleanupPath, number> = {
    // The next check, then /me and the refresh that fails, each up to the request timeout.
    revoked: SESSION_CHECK_MS + 2 * SERVER_REQUEST_TIMEOUT_MS + DOCKER_STOP_TIMEOUT_S * 1000,
    // A deploy credential's check is one request. It expires and becomes unreachable as a login does.
    'credential-revoked': SESSION_CHECK_MS + SERVER_REQUEST_TIMEOUT_MS + DOCKER_STOP_TIMEOUT_S * 1000,
    expired: DOCKER_STOP_TIMEOUT_S * 1000,
    unreachable: UNREACHABLE_MS + DOCKER_STOP_TIMEOUT_S * 1000,
    'cli-exit': Math.max(GUARD_GRACE_S * 1000, CLEANUP_GRACE_MS + HELPER_EXIT_FLUSH_MS),
    'cli-hang': Math.max((GUARD_DEADLINE_S + GUARD_GRACE_S) * 1000, GUARD_DEADLINE_S * 1000 + CLEANUP_GRACE_MS + HELPER_EXIT_FLUSH_MS),
  };

  for (const [path, ms] of Object.entries(fromConstants) as [CleanupPath, number][]) {
    expect(worstCaseMs(path), path).toBe(ms);
    expect(ms, path).toBeLessThanOrEqual(900_000);
  }
  expect(fromConstants).toEqual({ revoked: 60_000, 'credential-revoked': 50_000, expired: 10_000, unreachable: 280_000, 'cli-exit': 10_000, 'cli-hang': 70_000 });
  expect(SERVER_REQUEST_TIMEOUT_MS).toBe(10_000);
});

test('the guard deadline leaves room for several pings and the session check matches M2', () => {
  expect(GUARD_PING_MS * 3).toBeLessThanOrEqual(GUARD_DEADLINE_S * 1000);
  expect(SESSION_CHECK_MS).toBe(30_000);
  expect(UNREACHABLE_MS).toBe(270_000);
});
