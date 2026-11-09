import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey, encryptFile, encryptPath } from '@sbuild/crypto';
import { afterEach, expect, test } from 'vitest';
import { runDecryptor } from '../src/run.js';

const PROJECT = '8d0f3c55-1b4e-4c55-9a43-2f4a3f1f6a10';
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

test('runDecryptor redeems from stdin-supplied token and the summary has no secret', async () => {
  const token = 'bt-' + generateKey().toString('hex');
  const nameKey = generateKey();
  const dek = generateKey();
  const root = await mkdtemp(join(tmpdir(), 'sbuild-decrypt-run-'));
  dirs.push(root);
  const cipher = join(root, 'cipher');
  const plain = join(root, 'plain');
  await mkdir(cipher);
  await mkdir(plain);
  const rel = 'hello.txt';
  await writeFile(
    join(cipher, encryptPath(nameKey, rel)),
    encryptFile({ key: dek, projectId: PROJECT, dekVersion: 1, relPath: rel, plaintext: Buffer.from('plain-body') }),
  );
  const result = await runDecryptor({
    server: 'http://127.0.0.1:9',
    cipherRoot: cipher,
    plainRoot: plain,
    token,
    fetch: async () =>
      new Response(
        JSON.stringify({
          projectId: PROJECT,
          nameKey: nameKey.toString('base64'),
          keys: [{ version: 1, key: dek.toString('base64'), status: 'active' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  expect(result.ok).toBe(true);
  expect(result.summary).toBe('decryptor: files=1 directories=0 skipped=0 failed=0');
  expect(result.summary).not.toContain(token);
  expect(result.summary).not.toContain(nameKey.toString('base64'));
  expect(result.summary).not.toContain(dek.toString('base64'));
  expect(await (await import('node:fs/promises')).readFile(join(plain, rel), 'utf8')).toBe('plain-body');
  nameKey.fill(0);
  dek.fill(0);
});

test('a nested plain root is refused before the token is sent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sbuild-decrypt-nest-'));
  dirs.push(root);
  const cipher = join(root, 'cipher');
  const plain = join(cipher, 'plain');
  await mkdir(plain, { recursive: true });
  let called = 0;
  const result = await runDecryptor({
    server: 'http://127.0.0.1:9',
    cipherRoot: cipher,
    plainRoot: plain,
    token: 'not-sent',
    fetch: async () => {
      called += 1;
      return new Response(null, { status: 500 });
    },
  });
  expect(called).toBe(0);
  expect(result).toEqual({ ok: false, summary: 'decryptor: cipher and plain roots must be separate directories' });
});
