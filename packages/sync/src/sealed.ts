import {
  HEADER_LENGTH,
  MAX_NAME_BYTES,
  TAG_LENGTH,
  decryptFile,
  encryptFile,
  isEncrypted,
  parseHeader,
} from '@sbuild/crypto';
import { isZeroKey } from './keyring.js';

export type SealedKind = 'draft' | 'ignored';

export interface SealedMeta {
  /** Workspace-relative plaintext path. Untitled drafts: 'Untitled' or 'Untitled-<n>'. */
  path: string;
  /** Drafts: sha256 hex of the editor text (UTF-8) when it was last clean. */
  baseHash?: string;
  untitled?: boolean;
  /** Drafts: the content was a saved file's bytes. */
  saved?: true;
  /** Drafts of saved files: like `baseHash`, for texts that were on their way to the clone; the newest `MAX_SENT`. */
  sent?: string[];
}

export type RecordErrorCode = 'NOT_ENCRYPTED' | 'WRONG_PROJECT' | 'BAD_META';

export class RecordError extends Error {
  readonly code: RecordErrorCode;

  constructor(code: RecordErrorCode) {
    super(code);
    this.name = 'RecordError';
    this.code = code;
  }
}

const FILE_NAMES: Record<SealedKind, RegExp> = {
  draft: /^[0-9a-f]{32}$/,
  ignored: /^[0-9a-f]{64}$/,
};
const UNTITLED_PATH = /^Untitled(?:-\d{1,6})?$/;
const HASH = /^[0-9a-f]{64}$/;
const LENGTH_BYTES = 4;
export const MAX_SENT = 8;
export const MAX_META_BYTES = 64 * 1024;
/** Bytes a sealed record adds around its content, at most. */
export const RECORD_OVERHEAD_BYTES = HEADER_LENGTH + TAG_LENGTH + LENGTH_BYTES + MAX_META_BYTES;

export function isSafeRecordPath(path: string): boolean {
  if (typeof path !== 'string' || path === '' || path.normalize('NFC') !== path) return false;
  if (/[\\\u0000-\u001f\u007f]/.test(path)) return false;
  return path
    .split('/')
    .every(
      (segment) =>
        segment !== '' &&
        segment !== '.' &&
        segment !== '..' &&
        segment !== '.git' &&
        Buffer.byteLength(segment) <= MAX_NAME_BYTES,
    );
}

function isValidMeta(meta: unknown): meta is SealedMeta {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return false;
  const { path, baseHash, untitled, saved, sent } = meta as Record<string, unknown>;
  if (typeof path !== 'string' || !isSafeRecordPath(path)) return false;
  if (baseHash !== undefined && (typeof baseHash !== 'string' || !HASH.test(baseHash))) return false;
  if (untitled !== undefined && typeof untitled !== 'boolean') return false;
  if (saved !== undefined && (saved !== true || untitled === true)) return false;
  if (sent !== undefined && !(Array.isArray(sent) && sent.length <= MAX_SENT && sent.every((hash) => typeof hash === 'string' && HASH.test(hash)))) {
    return false;
  }
  return untitled !== true || UNTITLED_PATH.test(path);
}

/** The known fields only. */
function knownMeta({ path, baseHash, untitled, saved, sent }: SealedMeta): SealedMeta {
  return {
    path,
    ...(baseHash === undefined ? {} : { baseHash }),
    ...(untitled === undefined ? {} : { untitled }),
    ...(saved === undefined ? {} : { saved }),
    ...(sent === undefined ? {} : { sent }),
  };
}

const recordPath = (kind: SealedKind, fileName: string) => `.sbuild-${kind}/${fileName}`;

export function sealRecord(p: {
  kind: SealedKind;
  fileName: string;
  projectId: string;
  dekVersion: number;
  key: Buffer;
  meta: SealedMeta;
  content: Buffer;
}): Buffer {
  if (!FILE_NAMES[p.kind].test(p.fileName) || !isValidMeta(p.meta)) throw new RecordError('BAD_META');
  if (isZeroKey(p.key)) throw new Error('refusing to encrypt with a zeroed key');
  const json = Buffer.from(JSON.stringify(knownMeta(p.meta)), 'utf8');
  if (json.length > MAX_META_BYTES) throw new RecordError('BAD_META');
  const length = Buffer.alloc(LENGTH_BYTES);
  length.writeUInt32BE(json.length);
  return encryptFile({
    key: p.key,
    projectId: p.projectId,
    dekVersion: p.dekVersion,
    relPath: recordPath(p.kind, p.fileName),
    plaintext: Buffer.concat([length, json, p.content]),
  });
}

/** `missing-key` when there is no key for the record's version. Tampering throws DecryptionError as is. */
export function openRecord(p: {
  kind: SealedKind;
  fileName: string;
  projectId: string;
  data: Buffer;
  getKey: (version: number) => Buffer | undefined;
}): { kind: 'ok'; meta: SealedMeta; content: Buffer; dekVersion: number } | { kind: 'missing-key'; version: number } {
  if (!FILE_NAMES[p.kind].test(p.fileName)) throw new RecordError('BAD_META');
  if (!isEncrypted(p.data)) throw new RecordError('NOT_ENCRYPTED');
  const header = parseHeader(p.data);
  if (header.projectId !== p.projectId) throw new RecordError('WRONG_PROJECT');
  if (p.getKey(header.dekVersion) === undefined) return { kind: 'missing-key', version: header.dekVersion };
  const { plaintext } = decryptFile({
    data: p.data,
    relPath: recordPath(p.kind, p.fileName),
    getKey: (projectId, version) => (projectId === p.projectId ? p.getKey(version) : undefined),
  });
  if (plaintext.length < LENGTH_BYTES) throw new RecordError('BAD_META');
  const metaLength = plaintext.readUInt32BE(0);
  const metaEnd = LENGTH_BYTES + metaLength;
  if (metaLength > MAX_META_BYTES || metaEnd > plaintext.length) throw new RecordError('BAD_META');
  let meta: unknown;
  try {
    meta = JSON.parse(plaintext.subarray(LENGTH_BYTES, metaEnd).toString('utf8'));
  } catch {
    throw new RecordError('BAD_META');
  }
  if (!isValidMeta(meta)) throw new RecordError('BAD_META');
  return {
    kind: 'ok',
    meta: knownMeta(meta),
    content: plaintext.subarray(metaEnd),
    dekVersion: header.dekVersion,
  };
}
