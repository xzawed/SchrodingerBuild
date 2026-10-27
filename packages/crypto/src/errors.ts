export type DecryptionErrorCode = 'MALFORMED' | 'TAMPERED' | 'UNKNOWN_KEY' | 'UNSUPPORTED_VERSION';

export class DecryptionError extends Error {
  readonly code: DecryptionErrorCode;

  constructor(code: DecryptionErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'DecryptionError';
    this.code = code;
  }
}
