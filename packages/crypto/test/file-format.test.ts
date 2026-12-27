import { createCipheriv } from 'node:crypto';
import { expect, test } from 'vitest';
import { TAG_LENGTH, generateKey } from '../src/aead.js';
import { DecryptionError, type DecryptionErrorCode } from '../src/errors.js';
import {
  FORMAT_VERSION,
  HEADER_LENGTH,
  MAGIC,
  type KeyLookup,
  decryptFile,
  encryptFile,
  isEncrypted,
  parseHeader,
} from '../src/file-format.js';

const projectId = '0f6a1c2e-1111-4222-8333-444455556666';
const dekVersion = 3;
const relPath = 'src/A.java';
const plaintext = Buffer.from('public class A {}\n');

function setup(content: Buffer = plaintext) {
  const key = generateKey();
  const data = encryptFile({ key, projectId, dekVersion, relPath, plaintext: content });
  const getKey: KeyLookup = (id, version) =>
    id === projectId && version === dekVersion ? key : undefined;
  return { key, data, getKey };
}

function expectDecryptionError(fn: () => unknown, code: DecryptionErrorCode) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DecryptionError);
  expect((caught as DecryptionError).code).toBe(code);
}

test('round-trips and header fields match', () => {
  const { data, getKey } = setup();
  const { plaintext: out, header } = decryptFile({ data, relPath, getKey });
  expect(out.equals(plaintext)).toBe(true);
  expect(header.formatVersion).toBe(FORMAT_VERSION);
  expect(header.projectId).toBe(projectId);
  expect(header.dekVersion).toBe(dekVersion);
  expect(header.nonce).toHaveLength(12);
  expect(parseHeader(data)).toEqual(header);
});

test('output starts with SCHR and is HEADER_LENGTH + plaintext + 16 bytes', () => {
  const { data } = setup();
  expect(MAGIC.equals(Buffer.from('SCHR', 'ascii'))).toBe(true);
  expect(HEADER_LENGTH).toBe(37);
  expect(data.subarray(0, 4).toString('ascii')).toBe('SCHR');
  expect(data).toHaveLength(HEADER_LENGTH + plaintext.length + TAG_LENGTH);
});

test('empty plaintext round-trips', () => {
  const { data, getKey } = setup(Buffer.alloc(0));
  expect(data).toHaveLength(HEADER_LENGTH + TAG_LENGTH);
  expect(decryptFile({ data, relPath, getKey }).plaintext).toHaveLength(0);
});

test('isEncrypted is false for plaintext and short buffers', () => {
  expect(isEncrypted(Buffer.from('SCH'))).toBe(false);
  expect(isEncrypted(Buffer.alloc(0))).toBe(false);
  expect(isEncrypted(plaintext)).toBe(false);
  expect(isEncrypted(setup().data)).toBe(true);
  expect(isEncrypted(setup(Buffer.alloc(0)).data)).toBe(true);
});

test('isEncrypted is false for plaintext starting with SCHR', () => {
  expect(isEncrypted(Buffer.from('SCHRODINGER build notes: '.padEnd(200, 'x')))).toBe(false);
});

test('isEncrypted is false for a buffer with magic and version shorter than header + tag', () => {
  const short = Buffer.alloc(HEADER_LENGTH + TAG_LENGTH - 1);
  MAGIC.copy(short, 0);
  short[MAGIC.length] = FORMAT_VERSION;
  expect(isEncrypted(short)).toBe(false);
  expect(isEncrypted(Buffer.concat([short, Buffer.alloc(1)]))).toBe(true);
});

test('isEncrypted is false for an unknown format version', () => {
  const data = Buffer.from(setup().data);
  for (const version of [0, 2, 0xff]) {
    data[MAGIC.length] = version;
    expect(isEncrypted(data)).toBe(false);
  }
});

test('decrypt with backslash path equals forward-slash path', () => {
  const { data, getKey } = setup();
  const out = decryptFile({ data, relPath: 'src\\A.java', getKey });
  expect(out.plaintext.equals(plaintext)).toBe(true);
  expect(decryptFile({ data, relPath: './src//A.java', getKey }).plaintext.equals(plaintext)).toBe(
    true,
  );
});

test('moving file to another path fails with TAMPERED', () => {
  const { data, getKey } = setup();
  expectDecryptionError(() => decryptFile({ data, relPath: 'src/B.java', getKey }), 'TAMPERED');
});

// The limit docs/crypto.md states: the AAD binds content, path, project and key version, not time.
test('an older ciphertext of the path and one sealed later under an older key version open while that key is served', () => {
  const [oldKey, newKey] = [generateKey(), generateKey()];
  const seal = (key: Buffer, version: number, text: string) =>
    encryptFile({ key, projectId, dekVersion: version, relPath, plaintext: Buffer.from(text) });
  const before = seal(oldKey, 1, 'before');
  const current = seal(newKey, 2, 'current');
  const later = seal(oldKey, 1, 'later, old key');
  const open = (data: Buffer, served: Map<number, Buffer>) =>
    decryptFile({ data, relPath, getKey: (_id, version) => served.get(version) }).plaintext.toString();

  const both = new Map([[1, oldKey], [2, newKey]]);
  expect([before, current, later].map((data) => open(data, both))).toEqual(['before', 'current', 'later, old key']);

  // A client that asks the server has only what the server still gives out: destroying the version ends it there.
  const newOnly = new Map([[2, newKey]]);
  expect(open(current, newOnly)).toBe('current');
  for (const data of [before, later]) expectDecryptionError(() => open(data, newOnly), 'UNKNOWN_KEY');
});

test('flipping any single byte fails', () => {
  const { key, data } = setup();
  const anyKey: KeyLookup = () => key;
  const expectedCode = (i: number): DecryptionErrorCode =>
    i < MAGIC.length ? 'MALFORMED' : i === MAGIC.length ? 'UNSUPPORTED_VERSION' : 'TAMPERED';
  for (let i = 0; i < data.length; i++) {
    const flipped = Buffer.from(data);
    flipped[i] ^= 0x01;
    expectDecryptionError(() => decryptFile({ data: flipped, relPath, getKey: anyKey }), expectedCode(i));
  }
});

test('truncated to 10 bytes / HEADER_LENGTH bytes → MALFORMED', () => {
  const { data, getKey } = setup();
  for (const length of [0, 10, HEADER_LENGTH, HEADER_LENGTH + TAG_LENGTH - 1]) {
    const truncated = data.subarray(0, length);
    expectDecryptionError(() => parseHeader(truncated), 'MALFORMED');
    expectDecryptionError(() => decryptFile({ data: truncated, relPath, getKey }), 'MALFORMED');
  }
});

test('unknown key version → UNKNOWN_KEY', () => {
  const { data } = setup();
  const lookups: Array<[string, number]> = [];
  const getKey: KeyLookup = (id, version) => {
    lookups.push([id, version]);
    return undefined;
  };
  expectDecryptionError(() => decryptFile({ data, relPath, getKey }), 'UNKNOWN_KEY');
  expect(lookups).toEqual([[projectId, dekVersion]]);
});

test('format version 2 → UNSUPPORTED_VERSION', () => {
  const { data, getKey } = setup();
  const v2 = Buffer.from(data);
  v2[MAGIC.length] = 2;
  expectDecryptionError(() => parseHeader(v2), 'UNSUPPORTED_VERSION');
  expectDecryptionError(() => decryptFile({ data: v2, relPath, getKey }), 'UNSUPPORTED_VERSION');
});

test('non-SCHR data → MALFORMED', () => {
  const data = Buffer.alloc(HEADER_LENGTH + TAG_LENGTH + 8, 0x41);
  expectDecryptionError(() => parseHeader(data), 'MALFORMED');
});

test('invalid relPath on decrypt → MALFORMED', () => {
  const { data, getKey } = setup();
  expectDecryptionError(() => decryptFile({ data, relPath: '../A.java', getKey }), 'MALFORMED');
});

test('key of wrong length from getKey propagates TypeError', () => {
  const { data } = setup();
  expect(() => decryptFile({ data, relPath, getKey: () => Buffer.alloc(16) })).toThrow(TypeError);
});

test('encryptFile rejects invalid projectId, dekVersion and relPath', () => {
  const key = generateKey();
  const base = { key, projectId, dekVersion, relPath, plaintext };
  expect(() => encryptFile({ ...base, projectId: 'not-a-uuid' })).toThrow();
  expect(() => encryptFile({ ...base, projectId: projectId.toUpperCase() })).toThrow();
  expect(() => encryptFile({ ...base, dekVersion: -1 })).toThrow();
  expect(() => encryptFile({ ...base, dekVersion: 2 ** 32 })).toThrow();
  expect(() => encryptFile({ ...base, dekVersion: 1.5 })).toThrow();
  expect(() => encryptFile({ ...base, relPath: '/abs' })).toThrow();
});

test('decrypts the golden v1 file and its bytes match an independent AES-256-GCM computation', () => {
  const golden = Buffer.from(
    '53434852010f6a1c2e11114222833344445555666600000007cafebabefacedbaddecaf888' +
      'eccd804bcb1321336f2b26fd0b6fe051794cae70f73b191726ad6b15d7e7029adf72e87de1a943' +
      '35cf23aaee289558c918907464667f3c',
    'hex',
  );
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
  const nonce = Buffer.from('cafebabefacedbaddecaf888', 'hex');
  const goldenDekVersion = 7;
  const nfcPath = 'src/한글/main.ts'.normalize('NFC');
  const nfdPath = nfcPath.normalize('NFD');
  const content = Buffer.from('fn main() { println!("schrodinger"); }\n', 'utf8');
  expect(nfdPath).not.toBe(nfcPath);

  const getKey: KeyLookup = (id, version) => (id === projectId && version === goldenDekVersion ? key : undefined);
  const { plaintext: out, header } = decryptFile({ data: golden, relPath: nfdPath, getKey });
  expect(out.equals(content)).toBe(true);
  expect(header).toEqual({ formatVersion: 1, projectId, dekVersion: goldenDekVersion, nonce });

  const expectedHeader = Buffer.concat([
    Buffer.from('SCHR', 'ascii'),
    Buffer.from([1]),
    Buffer.from('0f6a1c2e111142228333444455556666', 'hex'),
    Buffer.from([0, 0, 0, goldenDekVersion]),
    nonce,
  ]);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.concat([expectedHeader, Buffer.from(nfcPath, 'utf8')]));
  const ciphertext = Buffer.concat([cipher.update(content), cipher.final()]);
  expect(golden.toString('hex')).toBe(Buffer.concat([expectedHeader, ciphertext, cipher.getAuthTag()]).toString('hex'));
});

test('encrypting the same input twice uses distinct nonces', () => {
  const key = generateKey();
  const a = encryptFile({ key, projectId, dekVersion, relPath, plaintext });
  const b = encryptFile({ key, projectId, dekVersion, relPath, plaintext });
  expect(parseHeader(a).nonce.equals(parseHeader(b).nonce)).toBe(false);
});
