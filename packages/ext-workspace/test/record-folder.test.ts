import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { SYNC_RECORD_DIR, syncRecordDir } from '../src/record-folder.js';

test('the record folder is used only while the folder above it is a tmpfs', () => {
  const asked: string[] = [];
  const type = (value: number) => (path: string) => {
    asked.push(path);
    return value;
  };
  expect(syncRecordDir(type(0x01021994))).toBe(SYNC_RECORD_DIR);
  // overlayfs and ext4: the container's own disk, a volume or a folder of the host.
  expect(syncRecordDir(type(0x794c7630))).toBeUndefined();
  expect(syncRecordDir(type(0xef53))).toBeUndefined();
  expect(
    syncRecordDir(() => {
      throw new Error('ENOENT');
    }),
  ).toBeUndefined();
  expect(new Set(asked)).toEqual(new Set(['/root']));
});

test('the folder is in a tmpfs of the container, not in the 1 MiB of the alive file and not below a volume', () => {
  const flags = JSON.parse(readFileSync(join(__dirname, '../../ext-ui/src/run-flags.json'), 'utf8')) as string[];
  const mounts = flags.filter((_, i) => flags[i - 1] === '--tmpfs').map((mount) => mount.split(':')[0]);
  expect(mounts).toContain('/root');
  expect(SYNC_RECORD_DIR).toBe('/root/.sbuild-sync');
});

test.skipIf(process.platform !== 'linux')('a real tmpfs is recognised, another file system is not', () => {
  expect(syncRecordDir(undefined, '/dev/shm/record')).toBe('/dev/shm/record');
  expect(syncRecordDir(undefined, '/proc/record')).toBeUndefined();
});
