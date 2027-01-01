import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { HelperError } from '../src/helper/errors.js';
import { collectReports, REPORT_LIMITS } from '../src/helper/reports.js';
import type { SourceRecord } from '../src/helper/tree.js';
import { useTempDirs, win32, writeFiles } from './helper-fixtures.js';

const tempDir = useTempDirs();
const MIB = 1024 * 1024;
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

function noSource(): SourceRecord {
  return { paths: new Set(), hashes: new Set() };
}

/** A work folder whose `src` holds these files. */
async function work(files: Record<string, string | Buffer>): Promise<string> {
  const root = await tempDir();
  await mkdir(join(root, 'src'));
  await writeFiles(join(root, 'src'), files);
  return root;
}

type Options = Partial<Parameters<typeof collectReports>[0]>;

function collect(root: string, patterns: string[], options: Options = {}) {
  return collectReports({ work: root, dir: '', patterns, mode: 'strict', source: noSource(), ...options });
}

async function failure(promise: Promise<unknown>): Promise<HelperError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(HelperError);
    return err as HelperError;
  }
  throw new Error('collectReports accepted the reports');
}

describe('collectReports', () => {
  test('collects the files the patterns match, relative to dir, sorted', async () => {
    const root = await work({ 'svc/out/b.xml': 'b', 'svc/out/a.xml': 'a', 'svc/out/c.txt': 'c', 'other/out/d.xml': 'd' });

    const { files, missing } = await collect(root, ['out/*.xml'], { dir: 'svc' });

    expect(files.map((f) => f.rel)).toEqual(['out/a.xml', 'out/b.xml']);
    expect(files.map((f) => f.data.toString())).toEqual(['a', 'b']);
    expect(missing).toEqual([]);
  });

  test('a literal pattern exports every file under that folder', async () => {
    const root = await work({ 'coverage/index.html': 'i', 'coverage/lib/a.html': 'a', 'coverage.txt': 'not under it' });

    const { files } = await collect(root, ['coverage']);

    expect(files.map((f) => f.rel)).toEqual(['coverage/index.html', 'coverage/lib/a.html']);
  });

  test('a file two patterns match is exported once and blamed on the first', async () => {
    const root = await work({ 'out/r.xml': 'r', 'out/s.xml': 's' });

    const { files } = await collect(root, ['out/*.xml', 'out/r.xml']);
    expect(files.map((f) => f.rel)).toEqual(['out/r.xml', 'out/s.xml']);

    const source: SourceRecord = { paths: new Set(['out/r.xml']), hashes: new Set() };
    const err = await failure(collect(root, ['out/*.xml', 'out/r.xml'], { source }));
    expect(err.code).toBe('FROM_SOURCE');
    expect(err.detail).toEqual({ pattern: 0 });
  });

  test('FROM_SOURCE compares the path with dir in front', async () => {
    const root = await work({ 'svc/out/r.xml': 'r', 'out/a.xml': 'a' });

    const inDir: SourceRecord = { paths: new Set(['svc/out/r.xml']), hashes: new Set() };
    expect((await failure(collect(root, ['out/*.xml'], { dir: 'svc', source: inDir }))).code).toBe('FROM_SOURCE');

    // The same path from the repository root is another file.
    const atRoot: SourceRecord = { paths: new Set(['out/r.xml']), hashes: new Set() };
    const { files } = await collect(root, ['out/*.xml'], { dir: 'svc', source: atRoot });
    expect(files.map((f) => f.rel)).toEqual(['out/r.xml']);

    // With no dir nothing goes in front, and no leading slash either.
    const plain: SourceRecord = { paths: new Set(['out/a.xml']), hashes: new Set() };
    const err = await failure(collect(root, ['out/*.xml'], { source: plain }));
    expect(err.code).toBe('FROM_SOURCE');
    expect(err.detail).toEqual({ pattern: 0 });
  });

  test('SOURCE_COPY refuses bytes equal to a source file, and an empty report passes', async () => {
    const root = await work({ 'out/copy.xml': 'src', 'out/empty.xml': '', 'out/own.xml': 'own' });
    const source: SourceRecord = { paths: new Set(['lib/a.py', 'lib/__init__.py']), hashes: new Set([sha('src')]) };

    const err = await failure(collect(root, ['out/own.xml', 'out/copy.xml'], { source }));
    expect(err.code).toBe('SOURCE_COPY');
    expect(err.detail).toEqual({ pattern: 1 });

    const { files } = await collect(root, ['out/empty.xml', 'out/own.xml'], { source });
    expect(files.map((f) => [f.rel, f.data.length])).toEqual([
      ['out/empty.xml', 0],
      ['out/own.xml', 3],
    ]);
  });

  test.skipIf(win32)('LINKED refuses a report with a hard link', async () => {
    const root = await work({ 'out/a.xml': 'a', 'keep/b': 'b' });
    await link(join(root, 'src', 'keep', 'b'), join(root, 'src', 'out', 'b.xml'));

    const err = await failure(collect(root, ['out']));

    expect(err.code).toBe('LINKED');
    expect(err.detail).toEqual({ pattern: 0 });
  });

  test.skipIf(win32)('NOT_REGULAR for a matched symlink, a FIFO without blocking, and a src or dir that is a symlink', async () => {
    const linked = await work({ 'out/a.xml': 'a', 'secret.txt': 's' });
    await symlink(join(linked, 'src', 'secret.txt'), join(linked, 'src', 'out', 'l.xml'));
    const err = await failure(collect(linked, ['out/*.xml']));
    expect(err.code).toBe('NOT_REGULAR');
    expect(err.detail).toEqual({ pattern: 0 });

    const fifo = await work({ 'out/a.xml': 'a' });
    execFileSync('mkfifo', [join(fifo, 'src', 'out', 'p.xml')]);
    let timer: NodeJS.Timeout | undefined;
    const blocked = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('collectReports blocked on a FIFO')), 5000);
    });
    try {
      const fifoErr = await failure(Promise.race([collect(fifo, ['out']), blocked]));
      expect(fifoErr.code).toBe('NOT_REGULAR');
    } finally {
      clearTimeout(timer);
    }

    // /work/src itself replaced by a link to a folder that has a matching file.
    const srcLink = await tempDir();
    await writeFiles(join(srcLink, 'real'), { 'out/a.xml': 'a' });
    await symlink(join(srcLink, 'real'), join(srcLink, 'src'));
    expect((await failure(collect(srcLink, ['out/*.xml']))).code).toBe('NOT_REGULAR');

    // A dir segment replaced by a link to another folder, such as the helper's own.
    const dirLink = await work({ 'keep.txt': 'k' });
    await writeFiles(join(dirLink, 'elsewhere'), { 'out/a.xml': 'a' });
    await mkdir(join(dirLink, 'src', 'svc'));
    await symlink(join(dirLink, 'elsewhere'), join(dirLink, 'src', 'svc', 'api'));
    expect((await failure(collect(dirLink, ['out/*.xml'], { dir: 'svc/api' }))).code).toBe('NOT_REGULAR');
    expect((await failure(collect(dirLink, ['out/*.xml'], { dir: 'svc/api/out' }))).code).toBe('NOT_REGULAR');
  });

  test.skipIf(win32)('BAD_NAME for device names, a trailing dot or space, reserved and control characters, non-NFC names and case collisions', async () => {
    const one = [
      'CON',
      'con.xml',
      'NUL.txt',
      'COM1.log',
      'LPT9',
      'aux.tar.gz',
      'COM0',
      'lpt\u00b9.txt',
      'CONIN$',
      'conout$.log',
      'a.',
      'a ',
      'a<b',
      'a>b',
      'a:b',
      'a"b',
      'a|b',
      'a?b',
      'a*b',
      'a\\b',
      'a\x01b',
      'a\x1fb',
      'é.xml',
    ];
    for (const name of one) {
      const root = await work({ 'ok.xml': 'ok', [`out/${name}`]: 'x' });
      const err = await failure(collect(root, ['ok.xml', 'out']));
      expect(err.code, JSON.stringify(name)).toBe('BAD_NAME');
      expect(err.detail, JSON.stringify(name)).toEqual({ pattern: 1 });
    }
    // A bad folder name is as bad as a bad file name.
    const folder = await work({ 'out/CON/a.xml': 'x' });
    expect((await failure(collect(folder, ['out'])))?.code).toBe('BAD_NAME');

    const pairs = [
      ['out/A.xml', 'out/a.xml'],
      ['out/Dir/x.xml', 'out/dir/y.xml'],
      ['out/a', 'out/A/b.xml'],
      ['out/σ.xml', 'out/ς.xml'],
    ];
    for (const [a, b] of pairs) {
      const root = await work({ [a!]: 'a', [b!]: 'b' });
      expect((await failure(collect(root, ['out']))).code, `${a} ${b}`).toBe('BAD_NAME');
    }
    // NTFS keeps ß and SS apart, so they do not collide.
    const sharp = await work({ 'out/ß.xml': 'a', 'out/SS.xml': 'b' });
    expect((await collect(sharp, ['out'])).files).toHaveLength(2);
    // Names Windows takes.
    const fine = await work({ 'out/CONSOLE.xml': 'a', 'out/COM10': 'b', 'out/.hidden': 'c', 'out/한글 이름.xml': 'd', 'out/a.b.c': 'e' });
    expect((await collect(fine, ['out'])).files).toHaveLength(5);
  });

  test('strict misses are NO_MATCH; partial lists them and keeps the rest', async () => {
    const root = await work({ 'a/r.xml': 'r' });

    const err = await failure(collect(root, ['a/*.xml', 'b/*.xml']));
    expect(err.code).toBe('NO_MATCH');
    expect(err.detail).toEqual({ pattern: 1 });

    const partial = await collect(root, ['a/*.xml', 'b/*.xml'], { mode: 'partial' });
    expect(partial.files.map((f) => f.rel)).toEqual(['a/r.xml']);
    expect(partial.missing).toEqual([1]);

    const none = await collect(root, ['c/*.xml', 'd'], { mode: 'partial' });
    expect(none).toEqual({ files: [], missing: [0, 1] });
  });

  test('a dir the test never made matches nothing', async () => {
    const root = await work({ 'other/a.xml': 'a' });

    const err = await failure(collect(root, ['out/*.xml'], { dir: 'svc' }));

    expect(err.code).toBe('NO_MATCH');
    expect(err.detail).toEqual({ pattern: 0 });
    expect(await collect(root, ['out/*.xml'], { dir: 'svc', mode: 'partial' })).toEqual({ files: [], missing: [0] });
  });

  test('1000 files are accepted and one more is refused', async () => {
    expect(REPORT_LIMITS).toEqual({ files: 1000, fileBytes: 8 * MIB, totalBytes: 64 * MIB });

    const many = Object.fromEntries(Array.from({ length: REPORT_LIMITS.files }, (_, i) => [`out/${String(i).padStart(4, '0')}.xml`, '']));
    const atLimit = await work(many);
    expect((await collect(atLimit, ['out'])).files).toHaveLength(REPORT_LIMITS.files);
    await writeFile(join(atLimit, 'src', 'out', 'one-more.xml'), '');
    const tooMany = await failure(collect(atLimit, ['out']));
    expect(tooMany.code).toBe('TOO_MANY');
    expect(tooMany.detail).toEqual({});
  });

  test('a file of 8 MiB is accepted and one more byte is refused', async () => {
    const big = await work({ 'ok.xml': 'ok', 'out/big.bin': Buffer.alloc(REPORT_LIMITS.fileBytes, 1) });
    expect((await collect(big, ['ok.xml', 'out'])).files[1]!.data.length).toBe(REPORT_LIMITS.fileBytes);
    await writeFile(join(big, 'src', 'out', 'big.bin'), Buffer.alloc(REPORT_LIMITS.fileBytes + 1, 1));
    const tooBig = await failure(collect(big, ['ok.xml', 'out']));
    expect(tooBig.code).toBe('TOO_BIG');
    expect(tooBig.detail).toEqual({ pattern: 1 });
  });

  // Eight files at the per-file limit fill the total; one more byte goes over it.
  test('64 MiB in total are accepted and one more byte is refused', async () => {
    const total = await work(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`out/${i}.bin`, Buffer.alloc(REPORT_LIMITS.fileBytes, i + 1)])));
    expect((await collect(total, ['out'])).files).toHaveLength(8);
    await writeFile(join(total, 'src', 'out', 'z.bin'), 'z');
    const overTotal = await failure(collect(total, ['out']));
    expect(overTotal.code).toBe('TOO_BIG');
    expect(overTotal.detail).toEqual({});
  });

  test('an aborted signal stops the collection with its reason', async () => {
    const root = await work({ 'out/a.xml': 'a', 'out/b.xml': 'b' });
    const reason = new HelperError('ABORTED');

    await expect(collect(root, ['out'], { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);

    // Every place the collection looks at the signal, between the files included: a signal that
    // turns aborted at its n-th look stops the collection there with the reason.
    let looks = 0;
    const counting = { throwIfAborted: () => void looks++ } as unknown as AbortSignal;
    await collect(root, ['out'], { signal: counting });
    expect(looks).toBeGreaterThan(3);
    for (let n = 1; n <= looks; n++) {
      let seen = 0;
      const signal = {
        throwIfAborted: () => {
          if (++seen === n) throw reason;
        },
      } as unknown as AbortSignal;
      await expect(collect(root, ['out'], { signal }), String(n)).rejects.toBe(reason);
    }
  });
});
