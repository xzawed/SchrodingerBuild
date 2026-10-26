import { expect, test } from 'vitest';
import { generateKey } from '../src/aead.js';
import { DecryptionError } from '../src/errors.js';
import { unwrapKey, wrapKey } from '../src/keywrap.js';

test('wrapKey output is 60 bytes for 32-byte key and unwraps with same context', () => {
  const kek = generateKey();
  const key = generateKey();
  const w = wrapKey(kek, key, 'dek:p:1');
  expect(w).toHaveLength(60);
  expect(unwrapKey(kek, w, 'dek:p:1').equals(key)).toBe(true);
});

test('unwrapKey rejects different context', () => {
  const kek = generateKey();
  const w = wrapKey(kek, generateKey(), 'dek:p:1');
  expect(() => unwrapKey(kek, w, 'dek:p:2')).toThrow(DecryptionError);
});

test('unwrapKey rejects wrong kek', () => {
  const w = wrapKey(generateKey(), generateKey(), 'dek:p:1');
  expect(() => unwrapKey(generateKey(), w, 'dek:p:1')).toThrow(DecryptionError);
});

test('unwrapKey rejects truncated input with code MALFORMED', () => {
  const kek = generateKey();
  const w = wrapKey(kek, generateKey(), 'dek:p:1');
  for (const truncated of [Buffer.alloc(0), w.subarray(0, 12), w.subarray(0, 27)]) {
    let caught: unknown;
    try {
      unwrapKey(kek, truncated, 'dek:p:1');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DecryptionError);
    expect((caught as DecryptionError).code).toBe('MALFORMED');
  }
});
