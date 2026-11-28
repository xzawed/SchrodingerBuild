import { createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto';
import { KEY_LENGTH, NONCE_LENGTH, TAG_LENGTH, zeroize } from './aead.js';
import { DecryptionError } from './errors.js';

/**
 * Sealed bundle format v1 (M3-A design 5.3): the build artifacts of one target, encrypted with a key
 * derived from the project DEK. The header is plaintext and is the AAD of every chunk.
 */
export const BUNDLE_MAGIC: Buffer = Buffer.from('SBND', 'ascii');
export const BUNDLE_FORMAT_VERSION = 1;
export const BUNDLE_HEADER_LENGTH = 41;
export const BUNDLE_CHUNK_SIZE = 1_048_576;

const VERSION_OFFSET = BUNDLE_MAGIC.length;
const PROJECT_ID_OFFSET = VERSION_OFFSET + 1;
const DEK_VERSION_OFFSET = PROJECT_ID_OFFSET + 16;
const BUNDLE_ID_OFFSET = DEK_VERSION_OFFSET + 4;
const BUNDLE_ID_LENGTH = 16;
const SEALED_CHUNK_SIZE = BUNDLE_CHUNK_SIZE + TAG_LENGTH;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ARTIFACT_INFO = Buffer.from('sbuild artifact v1', 'utf8');
const BUNDLE_INFO = Buffer.from('sbuild bundle v1', 'utf8');

export interface BundleHeader {
  projectId: string;
  dekVersion: number;
  bundleId: Buffer;
}

export type ArtifactKeyLookup = (projectId: string, dekVersion: number) => Uint8Array | undefined;

function assertKey(name: string, key: Uint8Array): void {
  if (key.length !== KEY_LENGTH) {
    throw new TypeError(`${name} must be ${KEY_LENGTH} bytes, got ${key.length}`);
  }
}

// A view over the ArrayBuffer that hkdfSync returns, not a copy: zeroizing it clears the key bytes.
function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, KEY_LENGTH));
}

/** HKDF-SHA256(DEK, empty salt, "sbuild artifact v1"). A run token gets only this, never the DEK. */
export function deriveArtifactKey(dek: Uint8Array): Buffer {
  assertKey('dek', dek);
  return hkdf(dek, Buffer.alloc(0), ARTIFACT_INFO);
}

/** Different for every bundle, so counter nonces never repeat under one artifact key. */
function deriveBundleKey(artifactKey: Uint8Array, bundleId: Uint8Array): Buffer {
  return hkdf(artifactKey, bundleId, BUNDLE_INFO);
}

function chunkNonce(index: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(NONCE_LENGTH);
  nonce.writeUInt32BE(index, 7);
  nonce[NONCE_LENGTH - 1] = last ? 1 : 0;
  return nonce;
}

export function encodeBundleHeader(h: BundleHeader): Buffer {
  if (!UUID_PATTERN.test(h.projectId)) {
    throw new TypeError(`projectId must be a lowercase UUID, got ${h.projectId}`);
  }
  if (!Number.isInteger(h.dekVersion) || h.dekVersion < 0 || h.dekVersion > 0xffffffff) {
    throw new RangeError(`dekVersion must be a uint32, got ${h.dekVersion}`);
  }
  if (h.bundleId.length !== BUNDLE_ID_LENGTH) {
    throw new TypeError(`bundleId must be ${BUNDLE_ID_LENGTH} bytes, got ${h.bundleId.length}`);
  }
  const header = Buffer.alloc(BUNDLE_HEADER_LENGTH);
  BUNDLE_MAGIC.copy(header, 0);
  header[VERSION_OFFSET] = BUNDLE_FORMAT_VERSION;
  Buffer.from(h.projectId.replace(/-/g, ''), 'hex').copy(header, PROJECT_ID_OFFSET);
  header.writeUInt32BE(h.dekVersion, DEK_VERSION_OFFSET);
  header.set(h.bundleId, BUNDLE_ID_OFFSET);
  return header;
}

export function parseBundleHeader(data: Uint8Array): BundleHeader {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (buf.length < BUNDLE_HEADER_LENGTH || !buf.subarray(0, BUNDLE_MAGIC.length).equals(BUNDLE_MAGIC)) {
    throw new DecryptionError('MALFORMED', 'not a SchrodingerBuild sealed bundle');
  }
  const version = buf[VERSION_OFFSET];
  if (version !== BUNDLE_FORMAT_VERSION) {
    throw new DecryptionError('UNSUPPORTED_VERSION', `unsupported bundle format version ${version}`);
  }
  const hex = buf.subarray(PROJECT_ID_OFFSET, DEK_VERSION_OFFSET).toString('hex');
  return {
    projectId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    dekVersion: buf.readUInt32BE(DEK_VERSION_OFFSET),
    bundleId: Buffer.from(buf.subarray(BUNDLE_ID_OFFSET, BUNDLE_HEADER_LENGTH)),
  };
}

/** Bytes queued until a whole chunk can be cut off the front. */
class Queue {
  #pieces: Buffer[] = [];
  length = 0;

  /** `wipe`: the queue holds plaintext, so every copy it drops is zeroed first. */
  constructor(readonly wipe: boolean) {}

  push(data: Uint8Array): void {
    if (data.length === 0) return;
    this.#pieces.push(Buffer.from(data)); // a copy: the caller may reuse its buffer
    this.length += data.length;
  }

  take(n: number): Buffer {
    const pieces = this.#pieces;
    const all = pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces, this.length);
    // The joined copy holds the bytes now; the pieces would otherwise wait for the GC with them.
    if (this.wipe && pieces.length > 1) for (const piece of pieces) piece.fill(0);
    const rest = all.subarray(n);
    this.#pieces = rest.length > 0 ? [rest] : [];
    this.length = rest.length;
    return all.subarray(0, n);
  }

  clear(): void {
    if (this.wipe) for (const piece of this.#pieces) piece.fill(0);
    this.#pieces = [];
    this.length = 0;
  }
}

/**
 * Seals plaintext into 1 MiB chunks. A full chunk leaves only once more plaintext follows it, so
 * `final()` can flag the last chunk even when the plaintext is an exact multiple of the chunk size.
 */
export class BundleSealer {
  readonly header: Buffer;
  #key: Buffer | undefined;
  readonly #queue = new Queue(true);
  #index = 0;
  #sawPlaintext = false;

  constructor(p: { artifactKey: Uint8Array; header: BundleHeader }) {
    assertKey('artifactKey', p.artifactKey);
    this.header = encodeBundleHeader(p.header);
    this.#key = deriveBundleKey(p.artifactKey, this.header.subarray(BUNDLE_ID_OFFSET));
  }

  update(plaintext: Uint8Array): Buffer[] {
    const key = this.#liveKey();
    try {
      if (plaintext.length > 0) this.#sawPlaintext = true;
      this.#queue.push(plaintext);
      const out: Buffer[] = [];
      while (this.#queue.length > BUNDLE_CHUNK_SIZE) out.push(this.#seal(key, this.#queue.take(BUNDLE_CHUNK_SIZE), false));
      return out;
    } catch (err) {
      this.#finish();
      throw err;
    }
  }

  final(): Buffer[] {
    const key = this.#liveKey();
    try {
      if (!this.#sawPlaintext) throw new Error('a sealed bundle needs at least one byte of plaintext');
      return [this.#seal(key, this.#queue.take(this.#queue.length), true)];
    } finally {
      this.#finish();
    }
  }

  #seal(key: Buffer, plaintext: Buffer, last: boolean): Buffer {
    try {
      const cipher = createCipheriv('aes-256-gcm', key, chunkNonce(this.#index, last));
      cipher.setAAD(this.header);
      const sealed = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
      this.#index += 1;
      return sealed;
    } finally {
      // Also when sealing throws: the queue no longer holds these bytes, so nothing else zeroes them.
      plaintext.fill(0);
    }
  }

  #liveKey(): Buffer {
    if (this.#key === undefined) throw new Error('the bundle sealer is finished');
    return this.#key;
  }

  #finish(): void {
    if (this.#key !== undefined) zeroize(this.#key);
    this.#key = undefined;
    this.#queue.clear();
  }
}

/**
 * Opens a sealed bundle fed in any pieces. A full chunk is opened only once more data follows it;
 * `end()` opens what remains as the last chunk and returns its plaintext. Only verified plaintext
 * leaves this class.
 */
export class BundleOpener {
  readonly #getArtifactKey: ArtifactKeyLookup;
  #headerBytes: Buffer | undefined;
  #header: BundleHeader | undefined;
  #key: Buffer | undefined;
  // Ciphertext: nothing to wipe.
  readonly #queue = new Queue(false);
  #index = 0;
  #finished = false;

  constructor(p: { getArtifactKey: ArtifactKeyLookup }) {
    this.#getArtifactKey = p.getArtifactKey;
  }

  get header(): BundleHeader | undefined {
    return this.#header;
  }

  push(data: Uint8Array): Buffer[] {
    this.#assertOpen();
    try {
      this.#queue.push(data);
      if (this.#headerBytes === undefined) {
        if (this.#queue.length < BUNDLE_HEADER_LENGTH) return [];
        this.#readHeader();
      }
      const out: Buffer[] = [];
      while (this.#queue.length > SEALED_CHUNK_SIZE) out.push(this.#open(this.#queue.take(SEALED_CHUNK_SIZE), false));
      return out;
    } catch (err) {
      this.#finish();
      throw err;
    }
  }

  end(): Buffer[] {
    this.#assertOpen();
    try {
      if (this.#headerBytes === undefined) throw new DecryptionError('MALFORMED', 'not a SchrodingerBuild sealed bundle');
      if (this.#queue.length < TAG_LENGTH + 1) throw new DecryptionError('TAMPERED', 'the sealed bundle is truncated');
      return [this.#open(this.#queue.take(this.#queue.length), true)];
    } finally {
      this.#finish();
    }
  }

  #readHeader(): void {
    const raw = Buffer.from(this.#queue.take(BUNDLE_HEADER_LENGTH));
    const header = parseBundleHeader(raw);
    const artifactKey = this.#getArtifactKey(header.projectId, header.dekVersion);
    if (artifactKey === undefined) {
      throw new DecryptionError('UNKNOWN_KEY', `no artifact key for key version ${header.dekVersion}`);
    }
    assertKey('artifactKey', artifactKey);
    this.#key = deriveBundleKey(artifactKey, header.bundleId);
    this.#headerBytes = raw;
    this.#header = header;
  }

  #open(sealed: Buffer, last: boolean): Buffer {
    const decipher = createDecipheriv('aes-256-gcm', this.#key!, chunkNonce(this.#index, last));
    decipher.setAAD(this.#headerBytes!);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_LENGTH));
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_LENGTH)), decipher.final()]);
    } catch {
      throw new DecryptionError('TAMPERED', 'the sealed bundle failed authentication');
    }
    this.#index += 1;
    return plaintext;
  }

  #assertOpen(): void {
    if (this.#finished) throw new Error('the bundle opener is finished');
  }

  #finish(): void {
    this.#finished = true;
    if (this.#key !== undefined) zeroize(this.#key);
    this.#key = undefined;
    this.#queue.clear();
  }
}
