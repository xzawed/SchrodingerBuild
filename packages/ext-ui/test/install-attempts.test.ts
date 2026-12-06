import { describe, expect, it } from 'vitest';
import { readyStateWrites, startStateWrites, storedInstallAttempts } from '../src/install-attempts.js';
import { activeKey, installAttemptsKey, type ActiveRecord } from '../src/state-keys.js';

const record: ActiveRecord = {
  projectId: 'p',
  cloneId: 'c',
  clonePath: 'C:/clone',
  kind: 'code',
  server: 'http://127.0.0.1:8080',
  cloneBaseline: [],
};

describe('startStateWrites', () => {
  it('writes the session record and clears the install attempts as one change', () => {
    expect(startStateWrites('sbuild-x', record)).toEqual([
      [activeKey('sbuild-x'), record],
      [installAttemptsKey('sbuild-x'), undefined],
    ]);
  });
});

describe('readyStateWrites', () => {
  it('writes nothing when no attempt is stored', () => {
    expect(readyStateWrites('sbuild-x', undefined)).toEqual([]);
  });

  it('clears a stored count, and anything else stored under the key', () => {
    expect(readyStateWrites('sbuild-x', 1)).toEqual([[installAttemptsKey('sbuild-x'), undefined]]);
    expect(readyStateWrites('sbuild-x', 'x')).toEqual([[installAttemptsKey('sbuild-x'), undefined]]);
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
