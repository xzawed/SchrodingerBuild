import { beforeEach, expect, test, vi } from 'vitest';
import type * as NodeCrypto from 'node:crypto';

/** What node hands the library: the derived keys, and the plaintext pieces of a decryption. */
const derived: Buffer[] = [];
const opened: Buffer[] = [];

vi.mock('node:crypto', async (original) => {
  const real = await original<typeof NodeCrypto>();
  return {
    ...real,
    hkdfSync: (...args: Parameters<typeof real.hkdfSync>) => {
      const key = real.hkdfSync(...args);
      derived.push(Buffer.from(key));
      return key;
    },
    createDecipheriv: (...args: Parameters<typeof real.createDecipheriv>) => {
      const decipher = real.createDecipheriv(...args);
      const update = decipher.update.bind(decipher) as (data: Buffer) => Buffer;
      decipher.update = ((data: Buffer) => {
        const piece = update(data);
        opened.push(piece);
        return piece;
      }) as typeof decipher.update;
      return decipher;
    },
  };
});

const { aeadDecrypt, aeadEncrypt, zeroize } = await import('../src/aead.js');
const { NameCipher, decryptName, decryptPath, encryptName, encryptPath } = await import('../src/names.js');

const k = Buffer.alloc(32, 0x42);
const isZero = (b: Buffer): boolean => b.every((byte) => byte === 0);

beforeEach(() => {
  derived.length = 0;
  opened.length = 0;
});

test('a name or a path leaves no derived key behind, also when it fails', () => {
  const name = encryptName(k, 'src', 'main.go');
  const path = encryptPath(k, 'src/a/main.go');
  decryptName(k, 'src', name);
  decryptPath(k, path);
  expect(() => encryptName(k, '', 'a/b')).toThrow();
  expect(() => encryptPath(k, `src/${'x'.repeat(200)}`)).toThrow();
  expect(() => decryptName(k, 'other', name)).toThrow();
  expect(() => decryptPath(k, 'not-base32!')).toThrow();
  expect(derived).toHaveLength(16);
  expect(derived.every(isZero)).toBe(true);
});

test('the keys are derived once for a path, however deep, and once for a cipher', () => {
  const path = encryptPath(k, 'a/b/c/d/e.txt');
  expect(derived).toHaveLength(2);
  derived.length = 0;
  decryptPath(k, path);
  expect(derived).toHaveLength(2);
  derived.length = 0;
  const names = new NameCipher(k);
  for (let i = 0; i < 10; i++) names.decryptPath(names.encryptPath(`a/b/${i}.txt`));
  expect(derived).toHaveLength(2);
  expect(derived.some(isZero)).toBe(false);
  names.dispose();
  expect(derived.every(isZero)).toBe(true);
});

test('a decryption leaves its plaintext only in the buffer it returns', () => {
  const { nonce, ciphertext, tag } = aeadEncrypt(k, Buffer.from('a wrapped key'), Buffer.alloc(0));
  const plaintext = aeadDecrypt(k, nonce, ciphertext, tag, Buffer.alloc(0));
  expect(plaintext.toString()).toBe('a wrapped key');
  expect(opened.length).toBeGreaterThan(0);
  zeroize(plaintext);
  expect(opened.every(isZero)).toBe(true);
});

test('a decryption that fails leaves none of what it had opened', () => {
  const { nonce, ciphertext, tag } = aeadEncrypt(k, Buffer.from('a wrapped key'), Buffer.alloc(0));
  tag[0] ^= 1;
  expect(() => aeadDecrypt(k, nonce, ciphertext, tag, Buffer.alloc(0))).toThrow();
  expect(opened.length).toBeGreaterThan(0);
  expect(opened.every(isZero)).toBe(true);
});
