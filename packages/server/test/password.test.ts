import { randomBytes, scryptSync } from 'node:crypto';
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

  // What a server that hashes with these parameters stores.
  function storedWith(password: string, N: number, r: number, p: number): string {
    const salt = randomBytes(16);
    const hash = scryptSync(password, salt, 64, { N, r, p, maxmem: 256 * 1024 * 1024 });
    return ['scrypt', N, r, p, salt.toString('base64'), hash.toString('base64')].join('$');
  }

  test('verifyPassword accepts the stronger parameters of the next release, and new hashes keep the present ones', async () => {
    const stored = storedWith('another long password', 32768, 8, 3);
    expect(await verifyPassword('another long password', stored)).toBe(true);
    expect(await verifyPassword('another long passwore', stored)).toBe(false);
    // The parameters are part of what is checked: the same hash under the other accepted set is wrong.
    expect(await verifyPassword('another long password', stored.replace('$8$3$', '$8$1$'))).toBe(false);

    expect(await hashPassword('another long password')).toMatch(/^scrypt\$32768\$8\$1\$/);
  });

  test.each([
    [16384, 8, 1],
    [16384, 8, 3],
    [65536, 8, 1],
    [32768, 4, 1],
    [32768, 16, 1],
    [32768, 8, 2],
    [32768, 8, 4],
  ])('verifyPassword refuses a right hash with other parameters: N=%i r=%i p=%i', async (N, r, p) => {
    expect(await verifyPassword('another long password', storedWith('another long password', N, r, p))).toBe(false);
  });

  test('verifyPassword refuses another spelling of accepted parameters', async () => {
    const stored = storedWith('another long password', 32768, 8, 3);
    for (const other of ['32768$8$03', '32768$8$+3', '32768$8$ 3', '32768$8$3.0', '0x8000$8$3', '32768$8$']) {
      expect(await verifyPassword('another long password', stored.replace('32768$8$3', other)), other).toBe(false);
    }
  });

  test('MIN_PASSWORD_LENGTH is 12', () => {
    expect(MIN_PASSWORD_LENGTH).toBe(12);
  });
});
