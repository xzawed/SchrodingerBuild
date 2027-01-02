import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { DecryptionError, decryptFile, encryptFile } from '@sbuild/crypto';
import {
  MAX_META_BYTES,
  RecordError,
  isSafeRecordPath,
  openRecord,
  sealRecord,
  type SealedKind,
  type SealedMeta,
} from '../src/sealed.js';
import { OTHER_PROJECT_ID, PROJECT_ID } from './helpers.js';

const key = randomBytes(32);
const draftName = randomBytes(16).toString('hex');
const ignoredName = randomBytes(32).toString('hex');
const getKey = (version: number) => (version === 3 ? key : undefined);

function seal(path = 'src/secret-path.go', content = 'top secret content') {
  return sealRecord({
    kind: 'draft',
    fileName: draftName,
    projectId: PROJECT_ID,
    dekVersion: 3,
    key,
    meta: { path, baseHash: 'a'.repeat(64) },
    content: Buffer.from(content),
  });
}

/** A record built without the metadata checks of sealRecord. */
function rawRecord(meta: unknown, opts: { kind?: SealedKind; fileName?: string; lengthField?: number } = {}): Buffer {
  const json = Buffer.from(JSON.stringify(meta));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(opts.lengthField ?? json.length);
  return encryptFile({
    key,
    projectId: PROJECT_ID,
    dekVersion: 3,
    relPath: `.sbuild-${opts.kind ?? 'draft'}/${opts.fileName ?? draftName}`,
    plaintext: Buffer.concat([length, json, Buffer.from('body')]),
  });
}

function openDraft(data: Buffer, fileName = draftName, kind: SealedKind = 'draft') {
  return openRecord({ kind, fileName, projectId: PROJECT_ID, data, getKey });
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof RecordError) return err.code;
    throw err;
  }
  return undefined;
}

test('a sealed record opens to the same metadata, content and key version', () => {
  const opened = openDraft(seal());
  expect(opened).toEqual({
    kind: 'ok',
    meta: { path: 'src/secret-path.go', baseHash: 'a'.repeat(64) },
    content: Buffer.from('top secret content'),
    dekVersion: 3,
  });
});

test('record bytes contain neither the plaintext path nor the content', () => {
  const data = seal();
  expect(data.includes(Buffer.from('src/secret-path.go'))).toBe(false);
  expect(data.includes(Buffer.from('top secret content'))).toBe(false);
});

test('a record is bound to its file name and kind', () => {
  const data = seal();
  expect(() => openDraft(data, randomBytes(16).toString('hex'))).toThrow(DecryptionError);
  const vaulted = sealRecord({
    kind: 'ignored',
    fileName: ignoredName,
    projectId: PROJECT_ID,
    dekVersion: 3,
    key,
    meta: { path: '.env' },
    content: Buffer.from('x'),
  });
  expect(openDraft(vaulted, ignoredName, 'ignored').kind).toBe('ok');
  expect(() => openRecord({ kind: 'ignored', fileName: draftName, projectId: PROJECT_ID, data, getKey })).toThrow(
    RecordError,
  );
  const sameName = rawRecord({ path: 'a' }, { kind: 'ignored' });
  expect(() => openDraft(sameName)).toThrow(DecryptionError);
});

test('file names outside the kind pattern are rejected', () => {
  expect(codeOf(() => openDraft(seal(), 'notes.txt'))).toBe('BAD_META');
  expect(codeOf(() => openDraft(seal(), ignoredName))).toBe('BAD_META');
  expect(codeOf(() => openDraft(seal(), draftName.toUpperCase()))).toBe('BAD_META');
});

test('wrong project and plaintext data are rejected', () => {
  const other = sealRecord({
    kind: 'draft',
    fileName: draftName,
    projectId: OTHER_PROJECT_ID,
    dekVersion: 3,
    key,
    meta: { path: 'a' },
    content: Buffer.alloc(0),
  });
  expect(codeOf(() => openDraft(other))).toBe('WRONG_PROJECT');
  expect(codeOf(() => openDraft(Buffer.from('plain text, not a record at all, long enough to pass')))).toBe(
    'NOT_ENCRYPTED',
  );
});

test('a missing key is reported with its version', () => {
  const data = seal();
  expect(openRecord({ kind: 'draft', fileName: draftName, projectId: PROJECT_ID, data, getKey: () => undefined })).toEqual(
    { kind: 'missing-key', version: 3 },
  );
});

test.each(['../x', '/x', 'a\\b', 'a//b', '.git/config', 'a/.git/x', '', 'a/./b', 'a/', 'a\u0001b', 'e\u0301'])(
  'unsafe metadata path %j is BAD_META',
  (path) => {
    expect(codeOf(() => openDraft(rawRecord({ path })))).toBe('BAD_META');
  },
);

test('malformed metadata is BAD_META', () => {
  expect(codeOf(() => openDraft(rawRecord({ path: 'a' }, { lengthField: 10_000 })))).toBe('BAD_META');
  expect(codeOf(() => openDraft(rawRecord({ path: 'a', pad: 'x'.repeat(MAX_META_BYTES) })))).toBe('BAD_META');
  expect(codeOf(() => openDraft(rawRecord({ nope: 1 })))).toBe('BAD_META');
  expect(codeOf(() => openDraft(rawRecord({ path: 'a', baseHash: 'zz' })))).toBe('BAD_META');
  expect(codeOf(() => openDraft(rawRecord({ path: 'a/b', untitled: true })))).toBe('BAD_META');
  expect(codeOf(() => openDraft(rawRecord(['a'])))).toBe('BAD_META');
});

test('sealRecord refuses unsafe paths, bad names and a zeroed key', () => {
  expect(() => seal('../x')).toThrow(RecordError);
  expect(() =>
    sealRecord({
      kind: 'draft',
      fileName: 'x',
      projectId: PROJECT_ID,
      dekVersion: 3,
      key,
      meta: { path: 'a' },
      content: Buffer.alloc(0),
    }),
  ).toThrow(RecordError);
  expect(() =>
    sealRecord({
      kind: 'draft',
      fileName: draftName,
      projectId: PROJECT_ID,
      dekVersion: 3,
      key: Buffer.alloc(32),
      meta: { path: 'a' },
      content: Buffer.alloc(0),
    }),
  ).toThrow();
});

test('isSafeRecordPath', () => {
  expect(isSafeRecordPath('src/main.go')).toBe(true);
  expect(isSafeRecordPath('.env')).toBe(true);
  expect(isSafeRecordPath('a/.gitignore')).toBe(true);
  expect(isSafeRecordPath('가/나.txt')).toBe(true);
  expect(isSafeRecordPath('a'.repeat(143))).toBe(true);
  expect(isSafeRecordPath('a'.repeat(144))).toBe(false);
  expect(isSafeRecordPath('a/..')).toBe(false);
  expect(isSafeRecordPath('.')).toBe(false);
  expect(isSafeRecordPath('a\u007f')).toBe(false);
  expect(isSafeRecordPath('a\u0000')).toBe(false);
});

// ---- A saved file as a draft (session-end design 5.3) ---------------------------------------

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function sealSaved(meta: object): Buffer {
  return sealRecord({
    kind: 'draft',
    fileName: draftName,
    projectId: PROJECT_ID,
    dekVersion: 3,
    key,
    meta: { path: 'a.bin', ...meta } as SealedMeta,
    content: Buffer.from([0xff, 0x00, 0x80]),
  });
}

test('saved and sent survive seal and open', () => {
  const meta = { baseHash: HASH_A, saved: true as const, sent: [HASH_B, HASH_A] };
  expect(openDraft(sealSaved(meta))).toMatchObject({ kind: 'ok', meta: { path: 'a.bin', ...meta }, content: Buffer.from([0xff, 0x00, 0x80]) });
});

test('a record without saved opens as before', () => {
  const opened = openDraft(seal());
  expect(opened.kind === 'ok' && Object.keys(opened.meta)).toEqual(['path', 'baseHash']);
});

test('saved with untitled, and a malformed saved or sent, are BAD_META', () => {
  for (const meta of [
    { path: 'Untitled-1', untitled: true, saved: true },
    { path: 'a', saved: false },
    { path: 'a', saved: 'yes' },
    { path: 'a', saved: true, sent: 'x' },
    { path: 'a', saved: true, sent: [HASH_A, 'zz'] },
    { path: 'a', saved: true, sent: Array(9).fill(HASH_A) },
  ]) {
    expect(codeOf(() => openDraft(rawRecord(meta)))).toBe('BAD_META');
    expect(codeOf(() => sealSaved(meta))).toBe('BAD_META');
  }
});

test('the previous version opens a saved record as a plain draft', () => {
  const data = sealSaved({ baseHash: HASH_A, saved: true, sent: [HASH_B] });
  const { plaintext } = decryptFile({ data, relPath: `.sbuild-draft/${draftName}`, getKey: () => key });
  const end = 4 + plaintext.readUInt32BE(0);
  const meta = JSON.parse(plaintext.subarray(4, end).toString('utf8')) as Record<string, unknown>;
  // The checks and the fields of 0.3.59: it looks at nothing else, and puts the text back where the file is at its base.
  const { path, baseHash, untitled } = meta;
  expect(typeof path === 'string' && isSafeRecordPath(path)).toBe(true);
  expect(typeof baseHash === 'string' && /^[0-9a-f]{64}$/.test(baseHash)).toBe(true);
  expect(untitled).toBeUndefined();
  expect({ path, baseHash, content: plaintext.subarray(end) }).toEqual({ path: 'a.bin', baseHash: HASH_A, content: Buffer.from([0xff, 0x00, 0x80]) });
});
