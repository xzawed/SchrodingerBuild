import { randomBytes } from 'node:crypto';
import { NONCE_LENGTH, TAG_LENGTH, aeadDecrypt, aeadEncrypt } from './aead.js';
import { DecryptionError } from './errors.js';
import { normalizeRelPath } from './paths.js';

export const MAGIC: Buffer = Buffer.from('SCHR', 'ascii');
export const FORMAT_VERSION = 1;
export const HEADER_LENGTH = 37;

const VERSION_OFFSET = MAGIC.length;
const PROJECT_ID_OFFSET = VERSION_OFFSET + 1;
const PROJECT_ID_LENGTH = 16;
const DEK_VERSION_OFFSET = PROJECT_ID_OFFSET + PROJECT_ID_LENGTH;
const NONCE_OFFSET = DEK_VERSION_OFFSET + 4;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface FileHeader {
  formatVersion: number;
  projectId: string;
  dekVersion: number;
  nonce: Buffer;
}

export type KeyLookup = (projectId: string, dekVersion: number) => Buffer | undefined;

function hasMagicAndLength(data: Buffer): boolean {
  return data.length >= HEADER_LENGTH + TAG_LENGTH && data.subarray(0, MAGIC.length).equals(MAGIC);
}

/**
 * True only for data long enough to hold a header and tag, with the magic and a known format
 * version. Clients must treat `false` as plaintext.
 */
export function isEncrypted(data: Buffer): boolean {
  return hasMagicAndLength(data) && data[VERSION_OFFSET] === FORMAT_VERSION;
}

export function parseHeader(data: Buffer): FileHeader {
  if (!hasMagicAndLength(data)) {
    throw new DecryptionError('MALFORMED', 'not a SchrodingerBuild encrypted file');
  }
  const formatVersion = data[VERSION_OFFSET];
  if (formatVersion !== FORMAT_VERSION) {
    throw new DecryptionError('UNSUPPORTED_VERSION', `unsupported format version ${formatVersion}`);
  }
  const hex = data.subarray(PROJECT_ID_OFFSET, DEK_VERSION_OFFSET).toString('hex');
  return {
    formatVersion,
    projectId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    dekVersion: data.readUInt32BE(DEK_VERSION_OFFSET),
    nonce: Buffer.from(data.subarray(NONCE_OFFSET, HEADER_LENGTH)),
  };
}

function serializeHeader(projectId: string, dekVersion: number, nonce: Buffer): Buffer {
  if (!UUID_PATTERN.test(projectId)) {
    throw new TypeError(`projectId must be a lowercase UUID, got ${projectId}`);
  }
  if (!Number.isInteger(dekVersion) || dekVersion < 0 || dekVersion > 0xffffffff) {
    throw new RangeError(`dekVersion must be a uint32, got ${dekVersion}`);
  }
  const header = Buffer.alloc(HEADER_LENGTH);
  MAGIC.copy(header, 0);
  header[VERSION_OFFSET] = FORMAT_VERSION;
  Buffer.from(projectId.replace(/-/g, ''), 'hex').copy(header, PROJECT_ID_OFFSET);
  header.writeUInt32BE(dekVersion, DEK_VERSION_OFFSET);
  nonce.copy(header, NONCE_OFFSET);
  return header;
}

function buildAad(header: Buffer, normalizedPath: string): Buffer {
  return Buffer.concat([header, Buffer.from(normalizedPath, 'utf8')]);
}

export function encryptFile(p: {
  key: Buffer;
  projectId: string;
  dekVersion: number;
  relPath: string;
  plaintext: Buffer;
}): Buffer {
  const path = normalizeRelPath(p.relPath);
  const header = serializeHeader(p.projectId, p.dekVersion, randomBytes(NONCE_LENGTH));
  const nonce = header.subarray(NONCE_OFFSET, HEADER_LENGTH);
  const { ciphertext, tag } = aeadEncrypt(p.key, p.plaintext, buildAad(header, path), nonce);
  return Buffer.concat([header, ciphertext, tag]);
}

export function decryptFile(p: {
  data: Buffer;
  relPath: string;
  getKey: KeyLookup;
}): { plaintext: Buffer; header: FileHeader } {
  const header = parseHeader(p.data);
  let path: string;
  try {
    path = normalizeRelPath(p.relPath);
  } catch (err) {
    throw new DecryptionError('MALFORMED', err instanceof Error ? err.message : undefined);
  }
  const key = p.getKey(header.projectId, header.dekVersion);
  if (key === undefined) {
    throw new DecryptionError(
      'UNKNOWN_KEY',
      `no key for project ${header.projectId} version ${header.dekVersion}`,
    );
  }
  const plaintext = aeadDecrypt(
    key,
    header.nonce,
    p.data.subarray(HEADER_LENGTH, p.data.length - TAG_LENGTH),
    p.data.subarray(p.data.length - TAG_LENGTH),
    buildAad(p.data.subarray(0, HEADER_LENGTH), path),
  );
  return { plaintext, header };
}
