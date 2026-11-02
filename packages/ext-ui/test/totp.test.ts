import { describe, expect, it } from 'vitest';
import { base32Decode, hotp, planTotpStep, totpStep } from '../src/totp.js';

// RFC 6238 appendix B, SHA-1, 8 digits; the seed is the ASCII string "12345678901234567890".
const SEED = Buffer.from('12345678901234567890', 'ascii');
const VECTORS: Array<[number, string]> = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];

describe('totp', () => {
  it('base32 decodes RFC 4648 text, ignoring case, spaces and padding', () => {
    expect(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')).toEqual(SEED);
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq')).toEqual(SEED);
    expect(base32Decode('MZXW6===').toString('ascii')).toBe('foo');
    expect(() => base32Decode('ABC1')).toThrow('invalid base32');
    expect(() => base32Decode('')).toThrow();
  });

  it('matches the RFC 6238 SHA-1 test vectors', () => {
    for (const [sec, code] of VECTORS) expect(hotp(SEED, totpStep(sec * 1000), 8)).toBe(code);
  });

  it('6-digit codes are the last six digits of the 8-digit ones', () => {
    for (const [sec, code] of VECTORS) expect(hotp(SEED, totpStep(sec * 1000))).toBe(code.slice(2));
  });

  it('RFC 4226 HOTP vectors (counter 0..2)', () => {
    expect([0, 1, 2].map((c) => hotp(SEED, c))).toEqual(['755224', '287082', '359152']);
  });
});

describe('planTotpStep', () => {
  const P = 30_000;

  it('uses the current step when nothing was used and enough time remains', () => {
    expect(planTotpStep(100 * P + 1_000, undefined)).toEqual({ step: 100, waitMs: 0 });
  });

  it('skips to the next step when the current one ends within minRemainingMs', () => {
    expect(planTotpStep(100 * P + 28_000, undefined)).toEqual({ step: 101, waitMs: 2_000 });
    expect(planTotpStep(100 * P + 26_999, undefined)).toEqual({ step: 100, waitMs: 0 });
  });

  it('never reuses the last used step: waits for the step after it', () => {
    expect(planTotpStep(100 * P + 5_000, 100)).toEqual({ step: 101, waitMs: 25_000 });
    expect(planTotpStep(100 * P + 5_000, 99)).toEqual({ step: 100, waitMs: 0 });
  });

  it('waits across several steps if the stored step is ahead of the clock', () => {
    expect(planTotpStep(100 * P, 102)).toEqual({ step: 103, waitMs: 3 * P });
  });

  it('a fake clock walking forward gets strictly increasing steps', () => {
    let now = 500 * P + 12_345;
    let last: number | undefined;
    const used: number[] = [];
    for (let i = 0; i < 5; i++) {
      const plan = planTotpStep(now, last);
      now += plan.waitMs + 50;
      expect(totpStep(now)).toBe(plan.step);
      used.push(plan.step);
      last = plan.step;
    }
    expect(used).toEqual([500, 501, 502, 503, 504]);
  });
});
