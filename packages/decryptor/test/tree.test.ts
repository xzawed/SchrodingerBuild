import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey, encryptFile, encryptPath } from '@sbuild/crypto';
import { afterEach, expect, test } from 'vitest';
import { decryptTree } from '../src/tree.js';

const PROJECT = '8d0f3c55-1b4e-4c55-9a43-2f4a3f1f6a10';
const OTHER = '11111111-1111-4111-8111-111111111111';
const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-decrypt-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function textsUnder(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const name of await readdir(dir)) {
      const child = rel === '' ? name : `${rel}/${name}`;
      const abs = join(dir, name);
      const data = await readFile(abs).catch(() => undefined);
      if (data !== undefined) out.set(child, data.toString('utf8'));
      else await walk(abs, child);
    }
  };
  await walk(root, '');
  return out;
}

test('decryptTree writes plaintext paths and skips git, symlinks, and unreadable files', async () => {
  const nameKey = generateKey();
  const dek = generateKey();
  const cipher = await tempDir();
  const plain = await tempDir();
  const put = async (rel: string, body: string, projectId = PROJECT, version = 1) => {
    const repoRel = encryptPath(nameKey, rel);
    await writeFile(
      join(cipher, repoRel),
      encryptFile({ key: dek, projectId, dekVersion: version, relPath: rel, plaintext: Buffer.from(body) }),
    );
  };
  await mkdir(join(cipher, encryptPath(nameKey, 'src')), { recursive: true });
  await put('README.md', 'readme');
  await put('src/main.txt', 'hello');
  await put('src/other.txt', 'nope', OTHER);
  await put('src/future.txt', 'later', PROJECT, 9);
  const rawRel = encryptPath(nameKey, 'src/raw.txt');
  await writeFile(join(cipher, rawRel), Buffer.from('not-ciphertext'));
  await mkdir(join(cipher, '.git'), { recursive: true });
  await writeFile(join(cipher, '.git', 'note'), Buffer.from('LEAK-MARKER-git'));
  await symlink('README.md', join(cipher, encryptPath(nameKey, 'src/link.txt')));

  try {
    const counts = await decryptTree({
      cipherRoot: cipher,
      plainRoot: plain,
      projectId: PROJECT,
      nameKey,
      keys: [{ version: 1, key: dek }],
    });
    expect(counts.files).toBe(2);
    expect(counts.directories).toBe(1);
    expect(counts.skipped).toBe(2);
    expect(counts.failed).toBe(3);
    expect(counts.reasons).toEqual({ SKIPPED: 1, UNSUPPORTED: 1, WRONG_PROJECT: 1, MISSING_KEY: 1, NOT_ENCRYPTED: 1 });
    const texts = await textsUnder(plain);
    expect(texts.get('README.md')).toBe('readme');
    expect(texts.get('src/main.txt')).toBe('hello');
    expect([...texts.values()].join('\n')).not.toContain('LEAK-MARKER-git');
    expect([...texts.keys()].some((name) => name.includes('.git'))).toBe(false);
  } finally {
    nameKey.fill(0);
    dek.fill(0);
  }
});
