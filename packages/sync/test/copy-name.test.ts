import { MAX_NAME_BYTES } from '@sbuild/crypto';
import { expect, test } from 'vitest';
import { copyStamp, draftCopyOriginal, freeCopyName } from '../src/copy-name.js';

const at = new Date('2026-11-03T01:02:03.456Z');

test('copyStamp is UTC to the second', () => {
  expect(copyStamp(at)).toBe('20261103T010203Z');
});

test('freeCopyName numbers taken names', async () => {
  const taken = new Set(['a/b.txt.sbuild-draft-20261103T010203Z']);
  expect(await freeCopyName('a/b.txt', 'draft', at, async (r) => taken.has(r))).toBe('a/b.txt.sbuild-draft-20261103T010203Z-2');
  expect(await freeCopyName('b.txt', 'conflict', at, async () => false)).toBe('b.txt.sbuild-conflict-20261103T010203Z');
});

test('freeCopyName keeps the last segment within MAX_NAME_BYTES without splitting a character', async () => {
  const name = '가'.repeat(200);
  const copy = await freeCopyName(`d/${name}`, 'draft', at, async () => false);
  const segment = copy.split('/').at(-1)!;
  expect(Buffer.byteLength(segment)).toBeLessThanOrEqual(MAX_NAME_BYTES);
  expect(segment.endsWith('.sbuild-draft-20261103T010203Z')).toBe(true);
  expect(Buffer.from(segment).toString('utf8')).toBe(segment);
});

test('draftCopyOriginal recovers the original path of a draft copy only', () => {
  expect(draftCopyOriginal('.env.sbuild-draft-20261103T010203Z')).toBe('.env');
  expect(draftCopyOriginal('a/b.sbuild-draft-20261103T010203Z-2')).toBe('a/b');
  expect(draftCopyOriginal('x.sbuild-draft-2026')).toBeUndefined();
  expect(draftCopyOriginal('x.sbuild-conflict-20261103T010203Z')).toBeUndefined();
  expect(draftCopyOriginal('.sbuild-draft-20261103T010203Z')).toBeUndefined();
  expect(draftCopyOriginal('a/b.sbuild-draft-20261103T010203Z/c')).toBeUndefined();
});

test('draftCopyOriginal takes off one level of a copy of a copy', () => {
  const copy = 'a/.env.sbuild-draft-20261103T010203Z-2';
  expect(draftCopyOriginal(`${copy}.sbuild-draft-20261104T010203Z`)).toBe(copy);
});
