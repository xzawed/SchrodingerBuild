import { describe, expect, it } from 'vitest';
import { startStateWrites, storedInstallAttempts } from '../src/install-attempts.js';
import { clearWrites } from '../src/state-batch.js';
import { activeKey, detachedKey, installAttemptsKey, type ActiveRecord } from '../src/state-keys.js';

const record: ActiveRecord = {
  projectId: 'p',
  cloneId: 'c',
  clonePath: 'C:/clone',
  kind: 'code',
  server: 'http://127.0.0.1:8080',
  cloneBaseline: [],
};

describe('startStateWrites', () => {
  it('writes the session record and clears the install attempts and the close time as one change', () => {
    expect(startStateWrites('sbuild-x', record)).toEqual([
      [activeKey('sbuild-x'), record],
      [installAttemptsKey('sbuild-x'), undefined],
      [detachedKey('sbuild-x'), undefined],
    ]);
  });

  it('leaves the new container window nothing to clear at activation', () => {
    const state = new Map<string, unknown>([
      [installAttemptsKey('sbuild-x'), 1],
      [detachedKey('sbuild-x'), 1_700_000_000_000],
    ]);
    for (const [key, value] of startStateWrites('sbuild-x', record)) state.set(key, value);
    expect(clearWrites(detachedKey('sbuild-x'), state.get(detachedKey('sbuild-x')))).toEqual([]);
    expect(clearWrites(installAttemptsKey('sbuild-x'), state.get(installAttemptsKey('sbuild-x')))).toEqual([]);
  });
});

describe('storedInstallAttempts', () => {
  it('reads a stored count', () => {
    expect(storedInstallAttempts(undefined)).toBe(0);
    expect(storedInstallAttempts(0)).toBe(0);
    expect(storedInstallAttempts(2)).toBe(2);
  });

  it('reads anything that is not a whole count as none', () => {
    for (const value of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, '2', null, {}]) {
      expect(storedInstallAttempts(value)).toBe(0);
    }
  });
});
