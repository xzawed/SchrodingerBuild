import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DecryptionError } from './errors.js';

export const KEY_LENGTH = 32;
export const NONCE_LENGTH = 12;
export const TAG_LENGTH = 16;

const ALGORITHM = 'aes-256-gcm';

function assertLength(name: string, buf: Buffer, expected: number): void {
  if (buf.length !== expected) {
    throw new TypeError(`${name} must be ${expected} bytes, got ${buf.length}`);
  }
}

export function generateKey(): Buffer {
  return randomBytes(KEY_LENGTH);
}

export function aeadEncrypt(
  key: Buffer,
  plaintext: Buffer,
  aad: Buffer,
  nonce: Buffer = randomBytes(NONCE_LENGTH),
): { nonce: Buffer; ciphertext: Buffer; tag: Buffer } {
  assertLength('key', key, KEY_LENGTH);
  assertLength('nonce', nonce, NONCE_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_LENGTH });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { nonce, ciphertext, tag: cipher.getAuthTag() };
}

export function aeadDecrypt(
  key: Buffer,
  nonce: Buffer,
  ciphertext: Buffer,
  tag: Buffer,
  aad: Buffer,
): Buffer {
  assertLength('key', key, KEY_LENGTH);
  assertLength('nonce', nonce, NONCE_LENGTH);
  let plaintext: Buffer | undefined;
  try {
    const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_LENGTH });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    // GCM gives all of it here, and `final` only checks the tag. Nothing is copied: the plaintext can be a key, and the
    // caller can wipe only the buffer it gets.
    plaintext = decipher.update(ciphertext);
    decipher.final();
    return plaintext;
  } catch (err) {
    if (plaintext !== undefined) zeroize(plaintext);
    throw new DecryptionError('TAMPERED', err instanceof Error ? err.message : undefined);
  }
}

export function zeroize(buf: Buffer): void {
  buf.fill(0);
}
