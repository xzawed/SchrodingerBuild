import { NONCE_LENGTH, TAG_LENGTH, aeadDecrypt, aeadEncrypt } from './aead.js';
import { DecryptionError } from './errors.js';

export function wrapKey(kek: Buffer, key: Buffer, context: string): Buffer {
  const { nonce, ciphertext, tag } = aeadEncrypt(kek, key, Buffer.from(context, 'utf8'));
  return Buffer.concat([nonce, ciphertext, tag]);
}

export function unwrapKey(kek: Buffer, wrapped: Buffer, context: string): Buffer {
  if (wrapped.length < NONCE_LENGTH + TAG_LENGTH) {
    throw new DecryptionError('MALFORMED', 'wrapped key is too short');
  }
  const nonce = wrapped.subarray(0, NONCE_LENGTH);
  const ciphertext = wrapped.subarray(NONCE_LENGTH, wrapped.length - TAG_LENGTH);
  const tag = wrapped.subarray(wrapped.length - TAG_LENGTH);
  return aeadDecrypt(kek, nonce, ciphertext, tag, Buffer.from(context, 'utf8'));
}
