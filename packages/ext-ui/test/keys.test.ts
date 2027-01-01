import { expect, test } from 'vitest';
import { ApiError, NetworkError } from '@sbuild/edit-client';
import {
  CURRENT_KEYS_TRIES,
  KeyRequestGate,
  addKeysDestroyed,
  MAX_REQUEST_VERSION,
  isDestroyedAnswer,
  isRefusedVersion,
  isUnavailableAnswer,
  retryDelayMs,
  startDestroyedVersions,
  unrequestableVersions,
  versionsToFetch,
} from '../src/keys.js';
import { MAX_DESTROYED_VERSIONS } from '@sbuild/ext-protocol';

test('versions the server can never answer are not fetched but reported unavailable', () => {
  const versions = [0, 1, 3, MAX_REQUEST_VERSION, MAX_REQUEST_VERSION + 1, 0xffffffff, 2 ** 32, -1, 1.5, 0];
  expect(versionsToFetch(versions, 3)).toEqual([1, MAX_REQUEST_VERSION]);
  expect(unrequestableVersions(versions)).toEqual([0, MAX_REQUEST_VERSION + 1, 0xffffffff]);
  expect(unrequestableVersions([1, 2])).toEqual([]);
});

const SERVER_ANSWERS: Array<[number, string]> = [
  [400, 'BAD_REQUEST'],
  [404, 'NOT_FOUND'],
  [410, 'KEY_DESTROYED'],
];

test("only the server's own 400, 404 and 410 mean the version will never come", () => {
  for (const [status, code] of SERVER_ANSWERS) {
    expect(isUnavailableAnswer(new ApiError('keyVersion', status, code))).toBe(true);
    // A body that is not the server's gets HTTP_<status>; another code or the code of another status is not its answer.
    for (const foreign of [`HTTP_${status}`, 'X', 'BAD_RESPONSE']) {
      expect(isUnavailableAnswer(new ApiError('keyVersion', status, foreign))).toBe(false);
    }
    for (const [other, otherCode] of SERVER_ANSWERS) {
      if (other !== status) expect(isUnavailableAnswer(new ApiError('keyVersion', status, otherCode))).toBe(false);
    }
  }
  for (const status of [401, 403, 429, 500]) expect(isUnavailableAnswer(new ApiError('keyVersion', status, 'NOT_FOUND'))).toBe(false);
  expect(isUnavailableAnswer(new NetworkError('keyVersion'))).toBe(false);
});

test('reading schrodinger.yml goes on without the key after any 400, 404 or 410, and stops for the rest', () => {
  for (const [status, code] of SERVER_ANSWERS) {
    for (const each of [code, `HTTP_${status}`]) expect(isRefusedVersion(new ApiError('keyVersion', status, each))).toBe(true);
  }
  for (const status of [401, 403, 429, 500]) expect(isRefusedVersion(new ApiError('keyVersion', status, 'X'))).toBe(false);
  expect(isRefusedVersion(new NetworkError('keyVersion'))).toBe(false);
});

test('only 410 with KEY_DESTROYED counts as destroyed; a proxy 410 or a 404 does not', () => {
  expect(isDestroyedAnswer(new ApiError('keyVersion', 410, 'KEY_DESTROYED'))).toBe(true);
  expect(isDestroyedAnswer(new ApiError('keyVersion', 410, 'HTTP_410'))).toBe(false);
  expect(isDestroyedAnswer(new ApiError('keyVersion', 404, 'KEY_NOT_FOUND'))).toBe(false);
  expect(isDestroyedAnswer(new ApiError('keyVersion', 409, 'KEY_DESTROYED'))).toBe(false);
  expect(isDestroyedAnswer(new NetworkError('keyVersion'))).toBe(false);
  expect(isDestroyedAnswer(new Error('KEY_DESTROYED'))).toBe(false);
});

test('startDestroyedVersions is distinct, ascending and within the protocol limit', () => {
  expect(startDestroyedVersions([3, 1, 3, 2])).toEqual([1, 2, 3]);
  expect(startDestroyedVersions(new Set<number>())).toEqual([]);
  const many = Array.from({ length: MAX_DESTROYED_VERSIONS + 5 }, (_, i) => i + 1);
  expect(startDestroyedVersions(many)).toEqual(many.slice(0, MAX_DESTROYED_VERSIONS));
});

test('addKeysDestroyed names only the unavailable versions the server reported destroyed', () => {
  // 4 is unavailable for another reason (400/404), 7 was destroyed but is not in this delivery.
  expect(addKeysDestroyed([9, 4, 2, 9], new Set([2, 7, 9]))).toEqual([2, 9]);
  expect(addKeysDestroyed([], new Set([1]))).toEqual([]);
  expect(addKeysDestroyed([1, 2], new Set<number>())).toEqual([]);
  const many = Array.from({ length: MAX_DESTROYED_VERSIONS + 5 }, (_, i) => i + 1);
  const destroyed = addKeysDestroyed(many, new Set(many));
  expect(destroyed).toHaveLength(MAX_DESTROYED_VERSIONS);
  // Always a subset of unavailable: the workspace rejects anything else.
  expect(destroyed.every((v) => many.includes(v))).toBe(true);
});

test('currentKeys retries only network errors, 5xx and 429, with growing waits, a bounded number of times', () => {
  const net = new NetworkError('currentKeys');
  expect(retryDelayMs(net, 1)).toBe(2_000);
  expect(retryDelayMs(net, 2)).toBe(4_000);
  expect(retryDelayMs(net, CURRENT_KEYS_TRIES)).toBeUndefined();
  expect(retryDelayMs(new ApiError('currentKeys', 503, 'HTTP_503'), 1)).toBe(2_000);
  expect(retryDelayMs(new ApiError('currentKeys', 429, 'RATE_LIMITED', 7), 1)).toBe(7_000);
  expect(retryDelayMs(new ApiError('currentKeys', 429, 'RATE_LIMITED', 600), 1)).toBe(30_000);
  expect(retryDelayMs(new ApiError('currentKeys', 429, 'RATE_LIMITED'), 2)).toBe(4_000);
  expect(retryDelayMs(new ApiError('currentKeys', 401, 'EDIT_SESSION_REVOKED'), 1)).toBeUndefined();
  expect(retryDelayMs(new ApiError('currentKeys', 403, 'FORBIDDEN'), 1)).toBeUndefined();
  expect(retryDelayMs(new Error('x'), 1)).toBeUndefined();
});

test('versionsToFetch leaves out the active version and sorts', () => {
  expect(versionsToFetch([1, 2, 3], 3)).toEqual([1, 2]);
  expect(versionsToFetch([3, 1, 2, 1], 2)).toEqual([1, 3]);
});

test('versionsToFetch of an empty repository is empty', () => {
  expect(versionsToFetch([], 1)).toEqual([]);
});

test('versionsToFetch asks for a version newer than the active one', () => {
  expect(versionsToFetch([4], 2)).toEqual([4]);
});

test('KeyRequestGate never returns a version marked unavailable', () => {
  const gate = new KeyRequestGate({ now: () => 0 });
  expect(gate.filter([1, 2, 3])).toEqual([1, 2, 3]);
  gate.markUnavailable(2);
  expect(gate.filter([1, 2, 3])).toEqual([1, 3]);
  gate.markUnavailable(1);
  expect(gate.filter([2, 1])).toEqual([]);
  expect(gate.filter([3])).toEqual([3]);
});

test('KeyRequestGate returns nothing until retry-after has passed, then everything again', () => {
  let now = 1_000;
  const gate = new KeyRequestGate({ now: () => now });
  gate.markUnavailable(5);

  gate.markRateLimited(17);
  expect(gate.filter([1, 2])).toEqual([]);
  now += 16_999;
  expect(gate.filter([1, 2])).toEqual([]);
  now += 1;
  expect(gate.filter([1, 2, 5])).toEqual([1, 2]);

  gate.markRateLimited();
  expect(gate.filter([1])).toEqual([]);
  now += 59_999;
  expect(gate.filter([1])).toEqual([]);
  now += 1;
  expect(gate.filter([1])).toEqual([1]);
});
