import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptFile } from '@sbuild/crypto';
import { scanRepoVersions } from '../src/scan.js';
import { OTHER_PROJECT_ID, PROJECT_ID, cleanupAll, makeKeys, putCipher, tmpPair } from './helpers.js';

afterEach(cleanupAll);

test('scanRepoVersions returns sorted distinct versions of this project only', async () => {
  const { repo } = await tmpPair();
  const keys = makeKeys();
  const v2 = { version: 2, key: randomBytes(32) };
  await putCipher(repo, keys, 'b.txt', 'b\n', v2);
  await putCipher(repo, keys, 'src/a.txt', 'a\n');
  await putCipher(repo, keys, 'src/deep/c.txt', 'c\n', v2);
  await putCipher(repo, keys, 'd.txt', 'd\n');
  const encrypted = (projectId: string, dekVersion: number) =>
    encryptFile({ key: randomBytes(32), projectId, dekVersion, relPath: 'x', plaintext: Buffer.from('x') });
  await fsp.writeFile(join(repo, 'foreign'), encrypted(OTHER_PROJECT_ID, 9));
  await fsp.writeFile(join(repo, 'README.md'), '# plain text readme that is long enough to have a header\n');
  await fsp.writeFile(join(repo, 'short'), 'SCHR');
  await fsp.mkdir(join(repo, '.git', 'objects'), { recursive: true });
  await fsp.writeFile(join(repo, '.git', 'objects', 'pack'), encrypted(PROJECT_ID, 7));

  expect(await scanRepoVersions(repo, PROJECT_ID)).toEqual([1, 2]);
});
