import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const MIN_PASSWORD_LENGTH = 12;

interface HashParameters {
  N: number;
  r: number;
  p: number;
}

// New hashes are made with these.
const CURRENT: HashParameters = { N: 32768, r: 8, p: 1 };
// The next release makes its hashes with p=3. They are accepted already, so that going back from it to this
// release locks nobody out.
const ACCEPTED: readonly HashParameters[] = [CURRENT, { N: 32768, r: 8, p: 3 }];

const SALT_LENGTH = 16;
const HASH_LENGTH = 64;
// Every accepted set needs about 32 MiB; p adds time, not memory.
const MAXMEM = 64 * 1024 * 1024;

function derive(pw: string, salt: Buffer, parameters: HashParameters): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pw.normalize('NFC'), salt, HASH_LENGTH, { ...parameters, maxmem: MAXMEM }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const hash = await derive(pw, salt, CURRENT);
  const { N, r, p } = CURRENT;
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function decodeBase64(text: string | undefined): Buffer | undefined {
  if (!text) return undefined;
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : undefined;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  // Only the listed parameters are accepted, so a tampered row cannot request unbounded work.
  const parameters = ACCEPTED.find(({ N, r, p }) => parts[1] === String(N) && parts[2] === String(r) && parts[3] === String(p));
  if (!parameters) return false;
  const salt = decodeBase64(parts[4]);
  const expected = decodeBase64(parts[5]);
  if (!salt || !expected || expected.length !== HASH_LENGTH) return false;
  const actual = await derive(pw, salt, parameters);
  return timingSafeEqual(actual, expected);
}
