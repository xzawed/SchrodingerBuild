import { describe, expect, test } from 'vitest';
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from '../src/auth/password.js';

describe('password', () => {
  test('hashPassword/verifyPassword round-trip; wrong password false; tampered hash false', async () => {
    const stored = await hashPassword('correct horse battery staple');
    expect(stored).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*$/);
    const hash = Buffer.from(stored.split('$')[5]!, 'base64');
    expect(hash).toHaveLength(64);

    expect(await verifyPassword('correct horse battery staple', stored)).toBe(true);
    expect(await verifyPassword('correct horse battery stapler', stored)).toBe(false);
    expect(await verifyPassword('', stored)).toBe(false);

    const tamperedHash = Buffer.from(hash);
    tamperedHash[0]! ^= 1;
    const parts = stored.split('$');
    expect(await verifyPassword('correct horse battery staple', [...parts.slice(0, 5), tamperedHash.toString('base64')].join('$'))).toBe(false);
    const tamperedSalt = Buffer.from(parts[4]!, 'base64');
    tamperedSalt[0]! ^= 1;
    expect(
      await verifyPassword('correct horse battery staple', [...parts.slice(0, 4), tamperedSalt.toString('base64'), parts[5]].join('$')),
    ).toBe(false);
  });

  test('hashPassword salts every hash', async () => {
    const a = await hashPassword('same password here');
    const b = await hashPassword('same password here');
    expect(a).not.toBe(b);
    expect(await verifyPassword('same password here', a)).toBe(true);
    expect(await verifyPassword('same password here', b)).toBe(true);
  });

  test('verifyPassword returns false for malformed stored values', async () => {
    const stored = await hashPassword('another long password');
    const parts = stored.split('$');
    const malformed = [
      '',
      'not-a-hash',
      ['bcrypt', ...parts.slice(1)].join('$'),
      [parts[0], 'abc', ...parts.slice(2)].join('$'),
      [...parts.slice(0, 5), Buffer.alloc(32).toString('base64')].join('$'),
      [...parts, 'extra'].join('$'),
      parts.slice(0, 5).join('$'),
    ];
    for (const value of malformed) {
      expect(await verifyPassword('another long password', value)).toBe(false);
    }
  });

  test('MIN_PASSWORD_LENGTH is 12', () => {
    expect(MIN_PASSWORD_LENGTH).toBe(12);
  });
});
