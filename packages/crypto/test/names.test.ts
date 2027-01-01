import { createCipheriv, createHmac, hkdfSync } from 'node:crypto';
import { expect, test } from 'vitest';
import { DecryptionError, type DecryptionErrorCode } from '../src/errors.js';
import {
  MAX_NAME_BYTES,
  NameCipher,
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

// Encrypts raw bytes with the frozen construction, bypassing encryptName's checks: what a key
// holder could forge.
function forge(key: Buffer, parentPath: string, nameBytes: Buffer): string {
  const empty = Buffer.alloc(0);
  const macKey = Buffer.from(hkdfSync('sha256', key, empty, 'sbuild name mac v1', 32));
  const encKey = Buffer.from(hkdfSync('sha256', key, empty, 'sbuild name enc v1', 32));
  const parent = Buffer.from(parentPath, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(parent.length);
  const iv = createHmac('sha256', macKey).update(len).update(parent).update(nameBytes).digest().subarray(0, 16);
  const cipher = createCipheriv('aes-256-ctr', encKey, iv);
  return base32(Buffer.concat([iv, cipher.update(nameBytes), cipher.final()]));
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
  const cases: [string, RegExp][] = [
    ['', /empty/],
    ['.', /empty/],
    ['..', /empty/],
    ['a/b', /"\/"/],
    ['a\\b', /"\/"/],
    ['a\u0001', /control/],
    ['a\u001f', /control/],
    ['a\u007f', /control/],
    ['a\uD800', /well-formed/],
    ['\uDC00b', /well-formed/],
  ];
  for (const [n, message] of cases) {
    let caught: unknown;
    try {
      encryptName(k, 'src', n);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(DecryptionError);
    expect((caught as Error).message).toMatch(message);
  }
});

test('a root name must not start with a drive letter, like encryptPath', () => {
  expect(() => encryptPath(k, 'C:/a')).toThrow(/relative/);
  expect(() => encryptName(k, '', 'C:')).toThrow(/drive letter/);
  expect(() => encryptName(k, '', 'c:x')).toThrow(/drive letter/);
  expect(decryptName(k, 'src', encryptName(k, 'src', 'C:'))).toBe('C:');
});

test('a leading byte order mark survives the round trip', () => {
  const name = '\ufeffa.go';
  expect(decryptName(k, 'src', encryptName(k, 'src', name))).toBe(name);
});

test('decrypt rejects forged names that encryptName would refuse as MALFORMED', () => {
  const forged: [string, Buffer][] = [
    ['dot', Buffer.from('.')],
    ['dotdot', Buffer.from('..')],
    ['slash traversal', Buffer.from('../../home/dev/.bashrc')],
    ['backslash', Buffer.from('a\\b')],
    ['control', Buffer.from('a\u0001b')],
    ['DEL', Buffer.from('a\u007f')],
    ['NFD', Buffer.from('\u1112\u1161\u11ab.go')],
    ['invalid UTF-8', Buffer.from([0x61, 0xff, 0x62])],
    ['truncated UTF-8', Buffer.from([0x61, 0xed, 0x95])],
    ['too long', Buffer.alloc(MAX_NAME_BYTES + 1, 0x61)],
  ];
  for (const [label, bytes] of forged) {
    let caught: unknown;
    try {
      decryptName(k, 'src', forge(k, 'src', bytes));
    } catch (err) {
      caught = err;
    }
    expect(caught, label).toBeInstanceOf(DecryptionError);
    expect((caught as DecryptionError).code, label).toBe('MALFORMED');
    if (bytes.length >= 4) {
      expect((caught as DecryptionError).message, label).not.toContain(bytes.toString('latin1'));
    }
  }
  expectCode(() => decryptName(k, '', forge(k, '', Buffer.from('C:'))), 'MALFORMED');
  expect(decryptName(k, 'src', forge(k, 'src', Buffer.from('C:')))).toBe('C:');
});

test('decryptPath rejects a forged traversal segment as MALFORMED', () => {
  const dotdot = forge(k, '', Buffer.from('..'));
  expectCode(() => decryptPath(k, dotdot), 'MALFORMED');
  expectCode(() => decryptPath(k, `${dotdot}/${encryptName(k, 'x', 'y.go')}`), 'MALFORMED');
  expectCode(() => decryptPath(k, forge(k, '', Buffer.from('../../home/dev/.bashrc'))), 'MALFORMED');
  expectCode(() => decryptPath(k, forge(k, '', Buffer.from('C:'))), 'MALFORMED');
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
  for (const length of [33, 35, 38]) {
    expect([1, 3, 6]).toContain(length % 8);
    expectCode(() => decryptName(k, 'src', `${good}aaaa`.slice(0, length)), 'MALFORMED');
  }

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

  // The IV covers the first 25.6 characters; flip one that is ciphertext only, not the last
  // (whose low bits must stay zero).
  const ctIndex = good.length - 3;
  expect(ctIndex).toBeGreaterThanOrEqual(26);
  const ctFlipped = good.slice(0, ctIndex) + (good[ctIndex] === 'a' ? 'b' : 'a') + good.slice(ctIndex + 1);
  expectCode(() => decryptName(k, 'src', ctFlipped), 'TAMPERED');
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

test('a cipher gives what the functions give, and works on when the name key is zeroed', () => {
  const key = Buffer.from(fixedKey);
  const names = new NameCipher(key);
  key.fill(0);
  const path = 'src/한글 폴더/🙂.txt';
  expect(names.encryptPath(path)).toBe(encryptPath(fixedKey, path));
  expect(names.decryptPath(encryptPath(fixedKey, path))).toBe(path);
  expect(names.encryptName('src', 'main.go')).toBe(encryptName(fixedKey, 'src', 'main.go'));
  expect(names.decryptName('src', encryptName(fixedKey, 'src', 'main.go'))).toBe('main.go');
  expect(() => new NameCipher(Buffer.alloc(31))).toThrow(TypeError);
});

test('a disposed cipher refuses: it never works with zeroed keys', () => {
  const names = new NameCipher(fixedKey);
  const encrypted = names.encryptName('', 'a');
  names.dispose();
  names.dispose();
  expect(() => names.encryptName('', 'a')).toThrow('wiped');
  expect(() => names.decryptName('', encrypted)).toThrow('wiped');
  expect(() => names.encryptPath('a/b')).toThrow('wiped');
  expect(() => names.decryptPath(encrypted)).toThrow('wiped');
  // Not the caller's key.
  expect(fixedKey.some((byte) => byte !== 0)).toBe(true);
});
