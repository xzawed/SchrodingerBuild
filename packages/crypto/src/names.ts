import { createCipheriv, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { zeroize } from './aead.js';
import { DecryptionError } from './errors.js';
import { normalizeRelPath } from './paths.js';

/**
 * Deterministic encryption of each file/folder name in a repository path. Once deployed, every
 * stored path depends on this rule, so it is frozen.
 *
 * 1. Name: Unicode NFC. Reject empty, `.`, `..`, `/`, `\`, U+0000–U+001F, U+007F and lone
 *    surrogates. At most `MAX_NAME_BYTES` UTF-8 bytes. A root name (parent `''`) must not start
 *    with a drive letter `X:`, matching `normalizeRelPath`. Decryption applies the same rules to the result and also
 *    requires valid UTF-8 already in NFC; anything else is MALFORMED, because a holder of the name
 *    key can produce a valid ciphertext for any bytes.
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

// Messages never include the name: on the decrypt side it is untrusted plaintext.
function nameRuleViolation(nfc: string, parentPath: string): string | undefined {
  if (nfc === '' || nfc === '.' || nfc === '..') return 'name must not be empty, "." or ".."';
  if (/[/\\]/.test(nfc)) return 'name must not contain "/" or "\\"';
  if (/[\u0000-\u001f\u007f]/.test(nfc)) return 'name must not contain control characters';
  if (parentPath === '' && /^[A-Za-z]:/.test(nfc)) return 'a root name must not start with a drive letter';
  return undefined;
}

function validateName(name: string, parentPath: string): Buffer {
  const nfc = name.normalize('NFC');
  const violation = nameRuleViolation(nfc, parentPath);
  if (violation) throw new Error(violation);
  const bytes = Buffer.from(nfc, 'utf8');
  // Buffer.from turns a lone surrogate into U+FFFD, so the name would not decrypt to itself.
  if (bytes.toString('utf8') !== nfc) throw new Error('name must be well-formed Unicode');
  if (bytes.length > MAX_NAME_BYTES) {
    throw new NameTooLongError(bytes.length);
  }
  return bytes;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function checkDecryptedName(nameBytes: Buffer, parentPath: string): string {
  if (nameBytes.length > MAX_NAME_BYTES) {
    throw new DecryptionError('MALFORMED', 'decrypted name too long');
  }
  let name: string;
  try {
    name = strictUtf8.decode(nameBytes);
  } catch {
    throw new DecryptionError('MALFORMED', 'decrypted name is not valid UTF-8');
  }
  if (name.normalize('NFC') !== name) {
    throw new DecryptionError('MALFORMED', 'decrypted name is not NFC');
  }
  const violation = nameRuleViolation(name, parentPath);
  if (violation) throw new DecryptionError('MALFORMED', `decrypted ${violation}`);
  return name;
}

/**
 * The name rules above with one name key. It holds the two keys derived from it, so a path or a whole repository derives
 * them once. They outlive the name key: whoever makes a cipher must `dispose` it with that key.
 */
export class NameCipher {
  readonly #macKey: Buffer;
  readonly #encKey: Buffer;
  #disposed = false;

  constructor(nameKey: Buffer) {
    const { macKey, encKey } = deriveKeys(nameKey);
    this.#macKey = macKey;
    this.#encKey = encKey;
  }

  encryptName(parentPath: string, name: string): string {
    this.#assertLive();
    const nameBytes = validateName(name, parentPath);
    const iv = syntheticIv(this.#macKey, canonicalParent(parentPath), nameBytes);
    return base32Encode(Buffer.concat([iv, ctr(this.#encKey, iv, nameBytes)]));
  }

  decryptName(parentPath: string, encoded: string): string {
    this.#assertLive();
    const parent = canonicalParent(parentPath);
    const raw = base32Decode(encoded);
    if (raw.length < IV_LENGTH + 1) {
      throw new DecryptionError('MALFORMED', 'encrypted name too short');
    }
    const iv = raw.subarray(0, IV_LENGTH);
    const nameBytes = ctr(this.#encKey, iv, raw.subarray(IV_LENGTH));
    if (!timingSafeEqual(iv, syntheticIv(this.#macKey, parent, nameBytes))) {
      throw new DecryptionError('TAMPERED');
    }
    return checkDecryptedName(nameBytes, parentPath);
  }

  encryptPath(relPath: string): string {
    this.#assertLive();
    const segments = normalizeRelPath(relPath).split('/');
    return segments.map((segment, i) => this.encryptName(segments.slice(0, i).join('/'), segment)).join('/');
  }

  decryptPath(encryptedPath: string): string {
    this.#assertLive();
    const parts = encryptedPath.split('/');
    if (parts.includes('')) {
      throw new DecryptionError('MALFORMED', 'empty path segment');
    }
    const plain: string[] = [];
    for (const part of parts) {
      plain.push(this.decryptName(plain.join('/'), part));
    }
    return plain.join('/');
  }

  /** Wipes the derived keys. The name key stays the caller's. */
  dispose(): void {
    this.#disposed = true;
    zeroize(this.#macKey);
    zeroize(this.#encKey);
  }

  #assertLive(): void {
    if (this.#disposed) throw new Error('the keys of this name cipher were wiped');
  }
}

function once<T>(nameKey: Buffer, use: (names: NameCipher) => T): T {
  const names = new NameCipher(nameKey);
  try {
    return use(names);
  } finally {
    names.dispose();
  }
}

export function encryptName(nameKey: Buffer, parentPath: string, name: string): string {
  return once(nameKey, (names) => names.encryptName(parentPath, name));
}

export function decryptName(nameKey: Buffer, parentPath: string, encoded: string): string {
  return once(nameKey, (names) => names.decryptName(parentPath, encoded));
}

export function encryptPath(nameKey: Buffer, relPath: string): string {
  return once(nameKey, (names) => names.encryptPath(relPath));
}

export function decryptPath(nameKey: Buffer, encryptedPath: string): string {
  return once(nameKey, (names) => names.decryptPath(encryptedPath));
}
