import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

export const MIN_PASSWORD_LENGTH = 12;

const N = 32768;
const R = 8;
const P = 1;
const SALT_LENGTH = 16;
const HASH_LENGTH = 64;
const MAXMEM = 64 * 1024 * 1024;

function derive(pw: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pw.normalize('NFC'), salt, HASH_LENGTH, { ...options, maxmem: MAXMEM }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const hash = await derive(pw, salt, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function decodeBase64(text: string | undefined): Buffer | undefined {
  if (!text) return undefined;
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : undefined;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  // Only the parameters this module writes are accepted, so a tampered row cannot request unbounded work.
  if (parts[1] !== String(N) || parts[2] !== String(R) || parts[3] !== String(P)) return false;
  const salt = decodeBase64(parts[4]);
  const expected = decodeBase64(parts[5]);
  if (!salt || !expected || expected.length !== HASH_LENGTH) return false;
  const actual = await derive(pw, salt, { N, r: R, p: P });
  return timingSafeEqual(actual, expected);
}
