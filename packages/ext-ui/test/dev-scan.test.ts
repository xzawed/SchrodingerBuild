import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  StreamScanner,
  bytesNeedles,
  scanCommand,
  scanGit,
  scanPath,
  scanVerdict,
  textNeedles,
  tokenNeedles,
  uniqueNeedles,
  zeroHits,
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

// M5-B2 e2e: a crash dump in %TEMP%\wsl-crashes is plaintext memory whether or not a canary was in it at the time.
test('scanVerdict fails on hits, on target errors and on more new files than maxFiles; a missing capped folder holds none', async () => {
  const zero = {
    canary: 0,
    canaryTerminal: 0,
    canaryTest: 0,
    canaryDebug: 0,
    token: 0,
    key: 0,
    importSource: 0,
    m4Canary: 0,
    m4CanaryName: 0,
    m9CanarySubject: 0,
    m9CanaryEmail: 0,
    m9CanaryRef: 0,
    m11CanaryMessage: 0,
  };
  const clean = { hits: zero, files: 3 };
  expect(scanVerdict([clean])).toEqual({ ok: true, totalHits: 0, failedTargets: 0, overFileTargets: 0 });
  expect(scanVerdict([clean, { hits: { ...zero, canaryDebug: 2 }, files: 1 }])).toEqual({ ok: false, totalHits: 2, failedTargets: 0, overFileTargets: 0 });
  expect(scanVerdict([{ hits: zero, error: 'NotFound' }])).toMatchObject({ ok: false, failedTargets: 1 });
  expect(scanVerdict([{ hits: zero, files: 1, maxFiles: 0 }])).toEqual({ ok: false, totalHits: 0, failedTargets: 0, overFileTargets: 1 });
  expect(scanVerdict([{ hits: zero, files: 0, maxFiles: 0 }, { hits: zero, files: 2, maxFiles: 2 }]).ok).toBe(true);
  expect(scanVerdict([{ hits: zero, files: 0, error: 'NotFound', maxFiles: 0 }])).toEqual({ ok: true, totalHits: 0, failedTargets: 0, overFileTargets: 0 });
  expect(scanVerdict([{ hits: zero, files: 0, error: 'Timeout', maxFiles: 0 }])).toMatchObject({ ok: false, failedTargets: 1 });
  // A dump another process holds open is unreadable, not read: under a cap it still counts as a new file.
  expect(scanVerdict([{ hits: zero, files: 0, unreadable: 1, maxFiles: 0 }])).toEqual({ ok: false, totalHits: 0, failedTargets: 0, overFileTargets: 1 });
  expect(scanVerdict([{ hits: zero, files: 1, unreadable: 1, maxFiles: 1 }])).toMatchObject({ ok: false, overFileTargets: 1 });
  // Without a cap, an unreadable file stays what it was before caps: counted, not a failure.
  expect(scanVerdict([{ hits: zero, files: 0, unreadable: 1 }]).ok).toBe(true);

  // With modifiedSinceMs, files counts only what changed since; an old dump is skipped, a new one counts.
  const dir = await tempDir();
  await writeFile(join(dir, 'old.dmp'), 'x');
  await writeFile(join(dir, 'new.dmp'), 'x');
  const past = new Date('2019-01-01T00:00:00.000Z');
  await utimes(join(dir, 'old.dmp'), past, past);
  const r = await scanPath(dir, textNeedles('canary', randomBytes(24).toString('hex')), { modifiedSinceMs: past.getTime() + 86_400_000 });
  expect(scanVerdict([{ ...r, maxFiles: 0 }])).toMatchObject({ ok: false, overFileTargets: 1 });
});

test('modifiedSinceMs skips older files but walks old folders', async () => {
  const dir = await tempDir();
  const value = randomBytes(24).toString('hex');
  const folder = join(dir, 'old');
  await mkdir(folder);
  await writeFile(join(folder, 'new.txt'), value);
  await writeFile(join(folder, 'old.txt'), value);
  const past = new Date('2019-01-01T00:00:00.000Z');
  await utimes(join(folder, 'old.txt'), past, past);
  await utimes(folder, past, past);
  const r = await scanPath(dir, textNeedles('canary', value), { modifiedSinceMs: past.getTime() + 86_400_000 });
  expect(r.hits.canary).toBe(1);
  expect(r.skipped).toBe(1);
  expect(r.files).toBe(1);
});

test('skipExtensions and maxFileBytes skip files', async () => {
  const dir = await tempDir();
  const value = randomBytes(24).toString('hex');
  await writeFile(join(dir, 'a.vhdx'), value);
  await writeFile(join(dir, 'big.bin'), Buffer.concat([Buffer.alloc(32, 1), Buffer.from(value, 'utf8')]));
  const r = await scanPath(dir, textNeedles('canary', value), { skipExtensions: ['.vhdx'], maxFileBytes: 16 });
  expect(r.hits.canary).toBe(0);
  expect(r.skipped).toBe(2);
  expect(r.files).toBe(0);
});

test('skipDirs is not walked', async () => {
  const dir = await tempDir();
  const value = randomBytes(24).toString('hex');
  await mkdir(join(dir, 'cache'));
  await writeFile(join(dir, 'cache', 'x.txt'), value);
  const r = await scanPath(dir, textNeedles('canary', value), { skipDirs: ['cache'], maxLocations: 5 });
  expect(r.hits.canary).toBe(0);
  expect(r.files).toBe(0);
  expect(r.skipped).toBeUndefined();
  expect(r.locations).toEqual([]);
  expect(r.locationsTruncated).toBeUndefined();
});

test('names count a name-only hit', async () => {
  const dir = await tempDir();
  const canary = randomBytes(24).toString('hex');
  await writeFile(join(dir, `pre${canary}post.txt`), '');
  const names = [{ category: 'canary' as const, text: canary }];
  const r = await scanPath(dir, textNeedles('canary', canary), { names, maxLocations: 10 });
  expect(r.hits.canary).toBe(1);
  expect(r.locations).toEqual([
    { path: 'pre<canary>post.txt', name: true, hits: { ...zeroHits(), canary: 1 } },
  ]);
  for (const loc of r.locations ?? []) expect(loc.path.includes(canary)).toBe(false);

  await mkdir(join(dir, `SUB${canary.toUpperCase()}`));
  const again = await scanPath(dir, textNeedles('canary', canary), { names, maxLocations: 10 });
  expect(again.hits.canary).toBe(2);
  expect(again.locations?.map((l) => l.path).sort()).toEqual(['SUB<canary>', 'pre<canary>post.txt']);
  for (const loc of again.locations ?? []) {
    expect(loc.path.includes(canary)).toBe(false);
    expect(loc.path.toLowerCase().includes(canary)).toBe(false);
  }
});

test('locations report content hits with redacted paths and a cap', async () => {
  const dir = await tempDir();
  const value = randomBytes(24).toString('hex');
  await mkdir(join(dir, 'a'), { recursive: true });
  await writeFile(join(dir, 'a', 'b.txt'), value);
  await writeFile(join(dir, 'c.txt'), value);
  await writeFile(join(dir, 'd!.txt'), value);
  const needles = textNeedles('canary', value);
  const capped = await scanPath(dir, needles, { maxLocations: 2 });
  expect(capped.hits.canary).toBe(3);
  expect(capped.locations).toHaveLength(2);
  expect(capped.locationsTruncated).toBe(true);
  for (const loc of capped.locations ?? []) expect(loc.path.includes('\\')).toBe(false);

  const full = await scanPath(dir, needles, { maxLocations: 10 });
  expect(full.locationsTruncated).toBeUndefined();
  expect(full.locations?.map((l) => l.path).sort()).toEqual(['a/b.txt', 'c.txt', 'd?.txt']);
  expect(full.locations?.find((l) => l.path === 'a/b.txt')).toMatchObject({ path: 'a/b.txt', name: false, hits: { canary: 1 } });
});

// A mode-0 directory is still readable by root, and Windows does not enforce POSIX mode bits.
test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an unreadable entry is counted and the walk continues',
  async () => {
    const dir = await tempDir();
    const value = randomBytes(24).toString('hex');
    const locked = join(dir, 'locked');
    await mkdir(locked);
    await writeFile(join(locked, 'hidden.txt'), value);
    await chmod(locked, 0);
    try {
      await writeFile(join(dir, 'visible.txt'), value);
      const r = await scanPath(dir, textNeedles('canary', value));
      expect(r.unreadable).toBe(1);
      expect(r.hits.canary).toBe(1);
      expect(r.files).toBe(1);
    } finally {
      await chmod(locked, 0o755);
    }
  },
);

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

// Grok review of PR #127 (H3): a host work tree holds encrypted names only, so a plaintext name canary there is a leak
// even in an empty, untracked file or a folder name.
test(
  'scanGit finds a name needle in an untracked empty file name and a folder name',
  async () => {
    const dir = await tempDir();
    const canary = randomBytes(32).toString('hex');
    execFileSync('git', ['-C', dir, 'init', '-q']);
    await mkdir(join(dir, 'names'));
    await writeFile(join(dir, 'names', `m4-${canary}.txt`), '');
    await mkdir(join(dir, `dir-${canary}`));
    const names = [{ category: 'm4CanaryName' as const, text: canary }];
    const without = await scanGit(dir, [], GIT_TIMEOUT_MS);
    expect(without.hits.m4CanaryName).toBe(0);
    const r = await scanGit(dir, [], GIT_TIMEOUT_MS, names);
    expect(r.error).toBeUndefined();
    expect(r.hits.m4CanaryName).toBe(2);
  },
  GIT_TIMEOUT_MS * 2,
);
