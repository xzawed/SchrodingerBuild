import { Secret, TOTP } from 'otpauth';
import { describe, expect, test } from 'vitest';
import { generateTotpSecret, matchTotpStep, totpUri } from '../src/auth/totp.js';

const STEP_MS = 30_000;

function codeAt(secret: string, step: number): string {
  return TOTP.generate({
    secret: Secret.fromBase32(secret),
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    timestamp: step * STEP_MS,
  });
}

describe('totp', () => {
  test('generateTotpSecret returns a random 160-bit base32 secret', () => {
    const a = generateTotpSecret();
    const b = generateTotpSecret();
    expect(a).toMatch(/^[A-Z2-7]{32}$/);
    expect(a).not.toBe(b);
  });

  test('totpUri encodes issuer, account, secret and parameters', () => {
    const secret = generateTotpSecret();
    const uri = new URL(totpUri('dev@x.com', secret));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.host).toBe('totp');
    expect(decodeURIComponent(uri.pathname)).toBe('/SchrodingerBuild:dev@x.com');
    expect(uri.searchParams.get('issuer')).toBe('SchrodingerBuild');
    expect(uri.searchParams.get('secret')).toBe(secret);
    expect(uri.searchParams.get('algorithm')).toBe('SHA1');
    expect(uri.searchParams.get('digits')).toBe('6');
    expect(uri.searchParams.get('period')).toBe('30');
  });

  test('matchTotpStep accepts current and ±1 step, rejects ±2', () => {
    const secret = generateTotpSecret();
    const step = 59_000_000;
    const now = step * STEP_MS + 12_345;

    expect(matchTotpStep(secret, codeAt(secret, step), now)).toBe(step);
    expect(matchTotpStep(secret, codeAt(secret, step - 1), now)).toBe(step - 1);
    expect(matchTotpStep(secret, codeAt(secret, step + 1), now)).toBe(step + 1);

    const accepted = new Set([step - 1, step, step + 1].map((s) => codeAt(secret, s)));
    for (const far of [step - 2, step + 2]) {
      const code = codeAt(secret, far);
      if (!accepted.has(code)) expect(matchTotpStep(secret, code, now)).toBeNull();
    }
  });

  test('matchTotpStep rejects malformed codes', () => {
    const secret = generateTotpSecret();
    const step = 59_000_000;
    const now = step * STEP_MS;
    const code = codeAt(secret, step);
    for (const bad of ['', code.slice(1), `${code}0`, ` ${code}`, 'abcdef', '12345a']) {
      expect(matchTotpStep(secret, bad, now)).toBeNull();
    }
  });
});
