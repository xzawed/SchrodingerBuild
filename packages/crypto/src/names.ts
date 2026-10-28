import { createCipheriv, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { DecryptionError } from './errors.js';
import { normalizeRelPath } from './paths.js';

/**
 * Deterministic encryption of each file/folder name in a repository path. Once deployed, every
 * stored path depends on this rule, so it is frozen.
 *
 * 1. Name: Unicode NFC. Reject empty, `.`, `..`, `/`, `\`, U+0000–U+001F and U+007F. At most
 *    `MAX_NAME_BYTES` UTF-8 bytes.
 * 2. Parent: `''` for the root, otherwise the `normalizeRelPath` plaintext.
 * 3. Keys: `macKey`/`encKey` = HKDF-SHA256(nameKey, salt = empty, info = `sbuild name mac v1` /
 *    `sbuild name enc v1`, 32 bytes).
 * 4. IV: first 16 bytes of HMAC-SHA256(macKey, u32be(parentUtf8.length) ‖ parentUtf8 ‖ nameUtf8).
 * 5. Ciphertext: AES-256-CTR(encKey, iv, nameUtf8).
 * 6. Encoding: `iv ‖ ct` as RFC 4648 base32, lowercase alphabet, no padding. Decoding is strict:
 *    anything that is not the canonical encoding is MALFORMED.
 * 7. Paths: each segment is encrypted with the plaintext path before it as its parent.
 */

/** 16-byte IV + 143 bytes = 159 bytes → 255 base32 chars (the NTFS per-component limit). */
export const MAX_NAME_BYTES = 143;

const KEY_LENGTH = 32;
const IV_LENGTH = 16;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const MAC_INFO = 'sbuild name mac v1';
const ENC_INFO = 'sbuild name enc v1';

export class NameTooLongError extends Error {
  readonly maxBytes: number;
  readonly actualBytes: number;

  constructor(actualBytes: number) {
    super(`name must be at most ${MAX_NAME_BYTES} bytes, got ${actualBytes}`);
    this.name = 'NameTooLongError';
    this.maxBytes = MAX_NAME_BYTES;
    this.actualBytes = actualBytes;
  }
}

function assertLength(name: string, buf: Buffer, expected: number): void {
  if (buf.length !== expected) {
    throw new TypeError(`${name} must be ${expected} bytes, got ${buf.length}`);
  }
}

function deriveKeys(nameKey: Buffer): { macKey: Buffer; encKey: Buffer } {
  assertLength('nameKey', nameKey, KEY_LENGTH);
  const salt = Buffer.alloc(0);
  return {
    macKey: Buffer.from(hkdfSync('sha256', nameKey, salt, MAC_INFO, KEY_LENGTH)),
    encKey: Buffer.from(hkdfSync('sha256', nameKey, salt, ENC_INFO, KEY_LENGTH)),
  };
}

function canonicalParent(parentPath: string): Buffer {
  return Buffer.from(parentPath === '' ? '' : normalizeRelPath(parentPath), 'utf8');
}

function syntheticIv(macKey: Buffer, parent: Buffer, name: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(parent.length);
  const mac = createHmac('sha256', macKey).update(len).update(parent).update(name).digest();
  return mac.subarray(0, IV_LENGTH);
}

function ctr(encKey: Buffer, iv: Buffer, data: Buffer): Buffer {
  const cipher = createCipheriv('aes-256-ctr', encKey, iv);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function base32Encode(bytes: Buffer): string {
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function base32Decode(text: string): Buffer {
  const remainder = text.length % 8;
  if (remainder === 1 || remainder === 3 || remainder === 6) {
    throw new DecryptionError('MALFORMED', 'invalid base32 length');
  }
  const out = Buffer.alloc(Math.floor((text.length * 5) / 8));
  let value = 0;
  let bits = 0;
  let i = 0;
  for (const ch of text) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) {
      throw new DecryptionError('MALFORMED', 'invalid base32 character');
    }
    value = ((value << 5) | idx) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      out[i++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  if ((value & ((1 << bits) - 1)) !== 0) {
    throw new DecryptionError('MALFORMED', 'non-canonical base32 encoding');
  }
  return out;
}

function validateName(name: string): Buffer {
  const nfc = name.normalize('NFC');
  if (nfc === '' || nfc === '.' || nfc === '..') {
    throw new Error('name must not be empty, "." or ".."');
  }
  if (/[/\\]/.test(nfc)) {
    throw new Error('name must not contain "/" or "\\"');
  }
  if (/[\u0000-\u001f\u007f]/.test(nfc)) {
    throw new Error('name must not contain control characters');
  }
  const bytes = Buffer.from(nfc, 'utf8');
  if (bytes.length > MAX_NAME_BYTES) {
    throw new NameTooLongError(bytes.length);
  }
  return bytes;
}

export function encryptName(nameKey: Buffer, parentPath: string, name: string): string {
  const { macKey, encKey } = deriveKeys(nameKey);
  const nameBytes = validateName(name);
  const iv = syntheticIv(macKey, canonicalParent(parentPath), nameBytes);
  return base32Encode(Buffer.concat([iv, ctr(encKey, iv, nameBytes)]));
}

export function decryptName(nameKey: Buffer, parentPath: string, encoded: string): string {
  const { macKey, encKey } = deriveKeys(nameKey);
  const parent = canonicalParent(parentPath);
  const raw = base32Decode(encoded);
  if (raw.length < IV_LENGTH + 1) {
    throw new DecryptionError('MALFORMED', 'encrypted name too short');
  }
  const iv = raw.subarray(0, IV_LENGTH);
  const nameBytes = ctr(encKey, iv, raw.subarray(IV_LENGTH));
  if (!timingSafeEqual(iv, syntheticIv(macKey, parent, nameBytes))) {
    throw new DecryptionError('TAMPERED');
  }
  return nameBytes.toString('utf8');
}

export function encryptPath(nameKey: Buffer, relPath: string): string {
  const segments = normalizeRelPath(relPath).split('/');
  return segments
    .map((segment, i) => encryptName(nameKey, segments.slice(0, i).join('/'), segment))
    .join('/');
}

export function decryptPath(nameKey: Buffer, encryptedPath: string): string {
  const parts = encryptedPath.split('/');
  if (parts.includes('')) {
    throw new DecryptionError('MALFORMED', 'empty path segment');
  }
  const plain: string[] = [];
  for (const part of parts) {
    plain.push(decryptName(nameKey, plain.join('/'), part));
  }
  return plain.join('/');
}
