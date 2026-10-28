import { createCipheriv, createHmac, hkdfSync } from 'node:crypto';
import { expect, test } from 'vitest';
import { DecryptionError, type DecryptionErrorCode } from '../src/errors.js';
import {
  MAX_NAME_BYTES,
  NameTooLongError,
  decryptName,
  decryptPath,
  encryptName,
  encryptPath,
} from '../src/names.js';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const k = Buffer.alloc(32, 0x42);
const fixedKey = Buffer.from([...Array(32).keys()]);

function base32(bytes: Buffer): string {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  const padded = bits.padEnd(Math.ceil(bits.length / 5) * 5, '0');
  let out = '';
  for (let i = 0; i < padded.length; i += 5) {
    out += ALPHABET[parseInt(padded.slice(i, i + 5), 2)];
  }
  return out;
}

function expectCode(fn: () => unknown, code: DecryptionErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DecryptionError);
  expect((caught as DecryptionError).code).toBe(code);
}

test('round-trips ASCII, Korean and emoji names', () => {
  for (const n of ['main.go', '한글 파일.go', '🙂.txt']) {
    expect(decryptName(k, 'src', encryptName(k, 'src', n))).toBe(n);
  }
});

test('is deterministic and depends on the parent path', () => {
  expect(encryptName(k, 'src', 'main.go')).toBe(encryptName(k, 'src', 'main.go'));
  expect(encryptName(k, 'a', '__init__.py')).not.toBe(encryptName(k, 'b', '__init__.py'));
  expect(encryptName(Buffer.alloc(32, 0x43), 'src', 'main.go')).not.toBe(
    encryptName(k, 'src', 'main.go'),
  );
});

test('NFD and NFC names encrypt identically', () => {
  const nfd = '\u1112\u1161\u11ab.go';
  const nfc = '한.go';
  expect(nfd).not.toBe(nfc);
  expect(encryptName(k, 'src', nfd)).toBe(encryptName(k, 'src', nfc));
});

test('output uses only lowercase base32 and fits 255 chars', () => {
  const max = 'a'.repeat(MAX_NAME_BYTES);
  const out = encryptName(k, 'src', max);
  expect(out).toMatch(/^[a-z2-7]+$/);
  expect(out.length).toBeLessThanOrEqual(255);
  expect(decryptName(k, 'src', out)).toBe(max);

  const tooLong = '한'.repeat(48);
  let caught: unknown;
  try {
    encryptName(k, 'src', tooLong);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(NameTooLongError);
  expect((caught as NameTooLongError).maxBytes).toBe(143);
  expect((caught as NameTooLongError).actualBytes).toBe(144);
});

test('rejects invalid names', () => {
  for (const n of ['', '.', '..', 'a/b', 'a\\b', 'a\u0001', 'a\u001f', 'a\u007f']) {
    expect(() => encryptName(k, 'src', n)).toThrow();
  }
});

test('rejects a nameKey that is not 32 bytes with TypeError', () => {
  const good = encryptName(k, 'src', 'main.go');
  expect(() => encryptName(Buffer.alloc(16), 'src', 'main.go')).toThrow(TypeError);
  expect(() => decryptName(Buffer.alloc(16), 'src', good)).toThrow(TypeError);
});

test('decrypt rejects uppercase, bad length and non-canonical encodings as MALFORMED', () => {
  const good = encryptName(k, 'src', 'main.go');
  expectCode(() => decryptName(k, 'src', good.toUpperCase()), 'MALFORMED');
  expectCode(() => decryptName(k, 'src', `${good}a`), 'MALFORMED');

  const leftoverBits = (good.length * 5) % 8;
  expect(leftoverBits).toBeGreaterThan(0);
  const last = ALPHABET.indexOf(good.at(-1)!);
  const nonCanonical = good.slice(0, -1) + ALPHABET[last ^ 1];
  expectCode(() => decryptName(k, 'src', nonCanonical), 'MALFORMED');

  expectCode(() => decryptName(k, 'src', base32(Buffer.alloc(16, 7))), 'MALFORMED');
});

test('decrypt detects tampering and wrong parent as TAMPERED', () => {
  const good = encryptName(k, 'src', 'main.go');
  const mid = Math.floor(good.length / 2);
  const swapped = good[mid] === 'a' ? 'b' : 'a';
  const tampered = good.slice(0, mid) + swapped + good.slice(mid + 1);
  expectCode(() => decryptName(k, 'src', tampered), 'TAMPERED');
  expectCode(() => decryptName(k, 'lib', good), 'TAMPERED');
});

test('matches an independent re-derivation of the construction', () => {
  const parent = Buffer.from('src', 'utf8');
  const name = Buffer.from('main.go', 'utf8');
  const empty = Buffer.alloc(0);
  const macKey = Buffer.from(hkdfSync('sha256', fixedKey, empty, 'sbuild name mac v1', 32));
  const encKey = Buffer.from(hkdfSync('sha256', fixedKey, empty, 'sbuild name enc v1', 32));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(parent.length);
  const iv = createHmac('sha256', macKey)
    .update(Buffer.concat([len, parent, name]))
    .digest()
    .subarray(0, 16);
  const cipher = createCipheriv('aes-256-ctr', encKey, iv);
  const ct = Buffer.concat([cipher.update(name), cipher.final()]);
  expect(encryptName(fixedKey, 'src', 'main.go')).toBe(base32(Buffer.concat([iv, ct])));
});

test('known-answer vector stays frozen', () => {
  expect(encryptName(fixedKey, 'src', 'main.go')).toBe('umid7ibcvp75gufm34oa2p47z4ntli2kcfysw');
});

test('encryptPath/decryptPath round-trip and normalize', () => {
  const enc = encryptPath(k, 'src\\pkg//a.go');
  expect(decryptPath(k, enc)).toBe('src/pkg/a.go');
  const parts = enc.split('/');
  expect(parts).toHaveLength(3);
  expect(parts[0]).toBe(encryptName(k, '', 'src'));
});

test('renaming a folder changes every descendant segment', () => {
  const a = encryptPath(k, 'a/x/y.go').split('/');
  const b = encryptPath(k, 'b/x/y.go').split('/');
  expect(a).toHaveLength(3);
  for (let i = 0; i < a.length; i++) {
    expect(a[i]).not.toBe(b[i]);
  }
});

test('decryptPath rejects empty segments', () => {
  expectCode(() => decryptPath(k, 'abc//def'), 'MALFORMED');
});
