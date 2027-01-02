import { MAX_NAME_BYTES } from '@sbuild/crypto';
import { expect, test } from 'vitest';
import { conflictFolderOriginal, copyStamp, draftCopyOriginal, freeCopyName, isDraftCopyName } from '../src/copy-name.js';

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

test('isDraftCopyName knows every name freeCopyName gives a draft copy, cut ones included', async () => {
  for (const name of ['b.txt', '가'.repeat(47), 'a'.repeat(MAX_NAME_BYTES), 'x.sbuild-draft-20261103T010203Z']) {
    const taken = new Set<string>();
    for (let n = 1; n <= 11; n++) {
      const copy = await freeCopyName(name, 'draft', at, async (r) => taken.has(r));
      expect(isDraftCopyName(copy, name)).toBe(true);
      expect(isDraftCopyName(copy, `${name.slice(0, -1)}_`)).toBe(Buffer.byteLength(name) > 120);
      taken.add(copy);
    }
    expect(isDraftCopyName(await freeCopyName(name, 'conflict', at, async () => false), name)).toBe(false);
    expect(isDraftCopyName(name, name)).toBe(false);
  }
});

test('conflictFolderOriginal takes the conflict name off the folders above an entry, not off the entry', () => {
  const stamp = '.sbuild-conflict-20261103T010203Z';
  expect(conflictFolderOriginal(`app${stamp}/.env`)).toBe('app/.env');
  expect(conflictFolderOriginal(`a/app${stamp}-2/b/c.txt`)).toBe('a/app/b/c.txt');
  expect(conflictFolderOriginal(`a${stamp}${stamp}/b${stamp}/c.txt`)).toBe('a/b/c.txt');
  expect(conflictFolderOriginal(`a${stamp}/c.txt${stamp}`)).toBe(`a/c.txt${stamp}`);
  expect(conflictFolderOriginal(`a/app${stamp}`)).toBeUndefined();
  expect(conflictFolderOriginal('a/.env')).toBeUndefined();
  expect(conflictFolderOriginal('a.sbuild-conflict-2026/.env')).toBeUndefined();
  expect(conflictFolderOriginal('.sbuild-conflict-20261103T010203Z/.env')).toBeUndefined();
  expect(conflictFolderOriginal('a.sbuild-draft-20261103T010203Z/.env')).toBeUndefined();
});

test('draftCopyOriginal takes off one level of a copy of a copy', () => {
  const copy = 'a/.env.sbuild-draft-20261103T010203Z-2';
  expect(draftCopyOriginal(`${copy}.sbuild-draft-20261104T010203Z`)).toBe(copy);
});
