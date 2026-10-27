export { DecryptionError, type DecryptionErrorCode } from './errors.js';
export {
  KEY_LENGTH,
  NONCE_LENGTH,
  TAG_LENGTH,
  aeadDecrypt,
  aeadEncrypt,
  generateKey,
  zeroize,
} from './aead.js';
export { unwrapKey, wrapKey } from './keywrap.js';
export { normalizeRelPath } from './paths.js';
export {
  FORMAT_VERSION,
  HEADER_LENGTH,
  MAGIC,
  type FileHeader,
  type KeyLookup,
  decryptFile,
  encryptFile,
  isEncrypted,
  parseHeader,
} from './file-format.js';
