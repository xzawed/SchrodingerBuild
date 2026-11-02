import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  StreamScanner,
  bytesNeedles,
  scanCommand,
  scanGit,
  scanPath,
  textNeedles,
  tokenNeedles,
  uniqueNeedles,
  type Needle,
} from '../src/dev-scan.js';

const temps: string[] = [];
const GIT_TIMEOUT_MS = 30_000;

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-ui-scan-'));
  temps.push(dir);
  return dir;
}

test('needle forms: raw, base64, base64url and hex as UTF-8 and UTF-16LE; tokens add their decoded bytes', () => {
  const key = randomBytes(32);
  const forms = bytesNeedles('key', key).map((n) => n.bytes);
  expect(forms).toHaveLength(9);
  expect(forms[0]).toEqual(key);
  expect(forms).toContainEqual(Buffer.from(key.toString('hex'), 'utf16le'));
  expect(forms).toContainEqual(Buffer.from(key.toString('base64').replace(/=+$/, ''), 'utf8'));

  expect(textNeedles('canary', 'ab'.repeat(24))).toHaveLength(2);
  const token = randomBytes(32).toString('base64url');
  expect(tokenNeedles('token', token)).toHaveLength(11);
  expect(tokenNeedles('token', `${token}.not-base64url`)).toHaveLength(2);
});

test('uniqueNeedles drops duplicates and needles shorter than 16 bytes', () => {
  const a = Buffer.alloc(16, 1);
  const out = uniqueNeedles([
    { category: 'key', bytes: Buffer.from(a) },
    { category: 'token', bytes: Buffer.from(a) },
    { category: 'canary', bytes: Buffer.alloc(15, 2) },
  ]);
  expect(out).toEqual([{ category: 'key', bytes: a }]);
});

test('StreamScanner counts each occurrence once at every chunk split', () => {
  const needle = Buffer.from('0123456789abcdef0123');
  const needles: Needle[] = [{ category: 'canary', bytes: needle }];
  const data = Buffer.concat([Buffer.from('xx'), needle, Buffer.from('yyy'), needle, needle, Buffer.from('z')]);
  for (let split = 0; split <= data.length; split++) {
    for (const size of [1, 3, 7, data.length]) {
      const s = new StreamScanner(needles);
      s.push(data.subarray(0, split));
      for (let i = split; i < data.length; i += size) s.push(data.subarray(i, Math.min(data.length, i + size)));
      expect(s.hits.canary, `split ${split} size ${size}`).toBe(3);
      expect(s.bytes).toBe(data.length);
    }
  }
});

test('scanPath walks folders and finds UTF-16LE text; a missing path is an error', async () => {
  const dir = await tempDir();
  const value = randomBytes(24).toString('hex');
  await mkdir(join(dir, 'a', 'b'), { recursive: true });
  await writeFile(join(dir, 'a', 'b', 'state.bin'), Buffer.concat([randomBytes(100), Buffer.from(value, 'utf16le')]));
  await writeFile(join(dir, 'clean.txt'), 'nothing here');
  const needles = textNeedles('canary', value);
  const r = await scanPath(dir, needles);
  expect(r).toMatchObject({ files: 2, unreadable: 0, hits: { canary: 1, token: 0, key: 0 } });
  expect((await scanPath(join(dir, 'missing'), needles)).error).toBe('NotFound');
});

test('scanCommand searches stdout and stderr and reports a failing exit code', async () => {
  const value = randomBytes(24).toString('hex');
  const needles = textNeedles('canary', value);
  const script = `process.stdout.write(${JSON.stringify(value)}); process.stderr.write(${JSON.stringify(value)}); process.exit(3)`;
  const r = await scanCommand([process.execPath, '-e', script], needles, { timeoutMs: 20_000 });
  expect(r).toMatchObject({ exitCode: 3, error: 'ExitCode', hits: { canary: 2 } });
  expect((await scanCommand(['sbuild-no-such-command'], needles, { timeoutMs: 20_000 })).error).toBe('SpawnFailed');
});

test(
  'scanGit finds a value that only exists inside compressed git objects',
  async () => {
    const dir = await tempDir();
    const value = randomBytes(24).toString('hex');
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    git('init', '-q');
    await writeFile(join(dir, 'f.txt'), value);
    git('add', 'f.txt');
    git('commit', '-q', '-m', 'c');
    git('rm', '-q', 'f.txt');
    git('commit', '-q', '-m', 'd');
    const needles = textNeedles('canary', value);
    expect((await scanPath(dir, needles)).hits.canary).toBe(0);
    const r = await scanGit(dir, needles, GIT_TIMEOUT_MS);
    expect(r.error).toBeUndefined();
    expect(r.hits.canary).toBeGreaterThanOrEqual(1);
  },
  GIT_TIMEOUT_MS * 2,
);
