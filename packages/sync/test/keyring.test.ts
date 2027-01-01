import { randomBytes } from 'node:crypto';
import { encryptPath } from '@sbuild/crypto';
import { expect, test } from 'vitest';
import { KeyRing, isZeroKey } from '../src/keyring.js';

test('add with the same buffer as an existing version keeps the key usable', () => {
  const key = randomBytes(32);
  const copy = Buffer.from(key);
  const ring = new KeyRing(randomBytes(32), { version: 1, key });

  ring.add(1, key);

  expect(ring.get(1)).toBe(key);
  expect(key.equals(copy)).toBe(true);
  expect(ring.active).toEqual({ version: 1, key });
});

test('add with a different buffer for an existing version zeroes the new buffer', () => {
  const key = randomBytes(32);
  const copy = Buffer.from(key);
  const ring = new KeyRing(randomBytes(32), { version: 1, key });
  const other = randomBytes(32);

  ring.add(1, other);

  expect(isZeroKey(other)).toBe(true);
  expect(ring.get(1)).toBe(key);
  expect(key.equals(copy)).toBe(true);
});

test('setActive requires a version already in the ring', () => {
  const ring = new KeyRing(randomBytes(32), { version: 1, key: randomBytes(32) });
  expect(() => ring.setActive(2)).toThrow();
  expect(ring.active.version).toBe(1);

  const key2 = randomBytes(32);
  ring.add(2, key2);
  ring.setActive(2);

  expect(ring.active).toEqual({ version: 2, key: key2 });
  expect(ring.get(1)).toBeDefined();
});

test('names works with the name key of the ring', () => {
  const nameKey = randomBytes(32);
  const ring = new KeyRing(nameKey, { version: 1, key: randomBytes(32) });
  expect(ring.names.decryptPath(encryptPath(nameKey, 'a/b.txt'))).toBe('a/b.txt');
});

test('dispose zeroes every key and the name key', () => {
  const nameKey = randomBytes(32);
  const key1 = randomBytes(32);
  const key2 = randomBytes(32);
  const ring = new KeyRing(nameKey, { version: 1, key: key1 });
  ring.add(2, key2);

  ring.dispose();

  expect(() => ring.names.encryptName('', 'a')).toThrow('wiped');
  expect(isZeroKey(nameKey)).toBe(true);
  expect(isZeroKey(key1)).toBe(true);
  expect(isZeroKey(key2)).toBe(true);
  const late = randomBytes(32);
  ring.add(3, late);
  expect(isZeroKey(late)).toBe(true);
});
