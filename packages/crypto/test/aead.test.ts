import { expect, test } from 'vitest';
import {
  KEY_LENGTH,
  NONCE_LENGTH,
  TAG_LENGTH,
  aeadDecrypt,
  aeadEncrypt,
  generateKey,
  zeroize,
} from '../src/aead.js';
import { DecryptionError } from '../src/errors.js';

test('round-trips plaintext with matching aad', () => {
  const key = generateKey();
  const { nonce, ciphertext, tag } = aeadEncrypt(key, Buffer.from('hello'), Buffer.from('aad'));
  expect(nonce).toHaveLength(NONCE_LENGTH);
  expect(tag).toHaveLength(TAG_LENGTH);
  expect(aeadDecrypt(key, nonce, ciphertext, tag, Buffer.from('aad')).toString()).toBe('hello');
});

test('rejects wrong aad, wrong key, flipped ciphertext bit', () => {
  const key = generateKey();
  const aad = Buffer.from('aad');
  const { nonce, ciphertext, tag } = aeadEncrypt(key, Buffer.from('hello'), aad);

  const expectTampered = (fn: () => unknown) => {
    expect(fn).toThrow(DecryptionError);
    try {
      fn();
    } catch (err) {
      expect((err as DecryptionError).code).toBe('TAMPERED');
    }
  };

  expectTampered(() => aeadDecrypt(key, nonce, ciphertext, tag, Buffer.from('other')));
  expectTampered(() => aeadDecrypt(generateKey(), nonce, ciphertext, tag, aad));
  const flipped = Buffer.from(ciphertext);
  flipped[0] ^= 0x01;
  expectTampered(() => aeadDecrypt(key, nonce, flipped, tag, aad));
  expectTampered(() => aeadDecrypt(key, nonce, ciphertext, tag.subarray(0, 12), aad));
});

test('generates distinct random nonces', () => {
  const key = generateKey();
  const seen = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    seen.add(aeadEncrypt(key, Buffer.from('x'), Buffer.alloc(0)).nonce.toString('hex'));
  }
  expect(seen.size).toBe(1000);
});

test('uses the supplied nonce when given', () => {
  const key = generateKey();
  const nonce = Buffer.alloc(NONCE_LENGTH, 7);
  const out = aeadEncrypt(key, Buffer.from('hello'), Buffer.alloc(0), nonce);
  expect(out.nonce.equals(nonce)).toBe(true);
});

test('rejects wrong key or nonce length with TypeError', () => {
  const plaintext = Buffer.from('hello');
  const aad = Buffer.alloc(0);
  expect(() => aeadEncrypt(Buffer.alloc(16), plaintext, aad)).toThrow(TypeError);
  expect(() => aeadEncrypt(generateKey(), plaintext, aad, Buffer.alloc(8))).toThrow(TypeError);
  expect(() =>
    aeadDecrypt(Buffer.alloc(16), Buffer.alloc(NONCE_LENGTH), plaintext, Buffer.alloc(TAG_LENGTH), aad),
  ).toThrow(TypeError);
  expect(() =>
    aeadDecrypt(generateKey(), Buffer.alloc(8), plaintext, Buffer.alloc(TAG_LENGTH), aad),
  ).toThrow(TypeError);
});

test('generateKey returns 32 bytes', () => {
  const key = generateKey();
  expect(key).toHaveLength(KEY_LENGTH);
  expect(KEY_LENGTH).toBe(32);
  expect(generateKey().equals(key)).toBe(false);
});

test('zeroize fills buffer with zeros', () => {
  const buf = Buffer.from([1, 2, 3, 4]);
  zeroize(buf);
  expect([...buf]).toEqual([0, 0, 0, 0]);
});
