import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi, type TestContext } from 'vitest';
import { encryptFile, encryptPath, parseHeader } from '@sbuild/crypto';
import type { RepoExpect, RepoOp } from '@sbuild/ext-protocol';
import { newEndSignalName, raiseEndSignal } from '../src/end-signal.js';
import { RepoApplier, type RepoApplyFs, SLOW_APPLY_MS, cleanupHostSide, cleanupIfGone, cleanupIfGoneWithin, noSessionResult } from '../src/repo-apply.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const OTHER_PROJECT = '9a8b7c6d-5555-4666-8777-888899990000';
const DEK = Buffer.alloc(32, 7);
const NAME_KEY = Buffer.alloc(32, 9);
const WIN = process.platform === 'win32';
const ONLY_KINDS = /^\{("invalid":true|"results":\[(\{"kind":"(ok|changed|rejected|failed|no-session)"(,"levels":\d+)?\},?)*\])\}$/;

const temps: string[] = [];
afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

interface World {
  clone: string;
  outbox: string;
  applier: RepoApplier;
  logs: string[];
}

async function world(opts: { fs?: RepoApplyFs; renameRetryMs?: readonly number[]; clone?: string; now?: () => number } = {}): Promise<World> {
  const clone = opts.clone ?? (await tempDir('sbuild-apply-clone-'));
  if (opts.clone === undefined) await mkdir(join(clone, '.git'));
  const outbox = await tempDir('sbuild-apply-outbox-');
  const logs: string[] = [];
  const applier = new RepoApplier(
    { clonePath: clone, projectId: PROJECT, outboxPath: outbox },
    { log: (line) => logs.push(line), fs: opts.fs, renameRetryMs: opts.renameRetryMs ?? [1, 1, 1], ...(opts.now === undefined ? {} : { now: opts.now }) },
  );
  // Every answer in every test: kinds and levels only, so no path, name or entry id can be in it.
  const apply = applier.apply.bind(applier);
  applier.apply = async (raw) => {
    const result = await apply(raw);
    expect(JSON.stringify(result)).toMatch(ONLY_KINDS);
    return result;
  };
  return { clone, outbox, applier, logs };
}

const enc = (plainRel: string) => encryptPath(NAME_KEY, plainRel);
const cipher = (text: string, projectId = PROJECT) =>
  encryptFile({ key: DEK, projectId, dekVersion: 1, relPath: 'x', plaintext: Buffer.from(text) });
const nonceOf = (data: Buffer) => parseHeader(data).nonce.toString('hex');
const at = (w: World, rel: string) => join(w.clone, ...rel.split('/'));
/** The last segment of an encrypted path (a name depends on its folder). */
const leaf = (plainRel: string) => enc(plainRel).split('/').at(-1)!;
const ABSENT: RepoExpect = { kind: 'absent' };

async function stage(w: World, data: Buffer): Promise<string> {
  const entry = randomBytes(16).toString('hex');
  await writeFile(join(w.outbox, entry), data);
  return entry;
}

async function putOp(w: World, path: string, data: Buffer, expect: RepoExpect = ABSENT): Promise<RepoOp> {
  return { op: 'put', path, entry: await stage(w, data), expect };
}

async function place(w: World, rel: string, data: Buffer): Promise<void> {
  await mkdir(join(at(w, rel), '..'), { recursive: true });
  await writeFile(at(w, rel), data);
}

/** Every file under `dir` (skipping a root `.git`), relative and `/`-separated. */
async function tree(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(rel: string): Promise<void> {
    for (const d of await readdir(join(dir, rel), { withFileTypes: true })) {
      if (rel === '' && d.name === '.git') continue;
      const child = rel === '' ? d.name : `${rel}/${d.name}`;
      if (d.isDirectory()) {
        out.push(`${child}/`);
        await walk(child);
      } else out.push(child);
    }
  }
  await walk('');
  return out.sort();
}

const hasTemp = async (w: World) => (await tree(w.clone)).some((p) => p.split('/').some((s) => s.startsWith('.sbtmp-')));

/** nodeFs with a hook that runs before each call and may throw; `open` results can be wrapped. */
function hookedFs(
  before: (method: keyof RepoApplyFs, args: unknown[]) => void | Promise<void>,
  wrapHandle?: (handle: fsp.FileHandle, args: unknown[]) => fsp.FileHandle,
): RepoApplyFs {
  const wrap =
    (method: keyof RepoApplyFs) =>
    async (...args: unknown[]) => {
      await before(method, args);
      const result = await (fsp[method] as (...a: unknown[]) => Promise<unknown>)(...args);
      return method === 'open' && wrapHandle !== undefined ? wrapHandle(result as fsp.FileHandle, args) : result;
    };
  return {
    lstat: wrap('lstat'),
    open: wrap('open'),
    rename: wrap('rename'),
    unlink: wrap('unlink'),
    mkdir: wrap('mkdir'),
    rmdir: wrap('rmdir'),
    readdir: wrap('readdir'),
  } as unknown as RepoApplyFs;
}

const fsError = (code: string) => Object.assign(new Error(code), { code });
const isTempPath = (p: unknown) => typeof p === 'string' && p.split(/[\\/]/).at(-1)!.startsWith('.sbtmp-');

/** A link to a file. Skips the test on a Windows without Developer Mode or the privilege, which cannot create one. */
async function fileLink(context: TestContext, target: string, path: string): Promise<void> {
  try {
    await symlink(target, path, 'file');
  } catch (err) {
    if (WIN && (err as NodeJS.ErrnoException).code === 'EPERM') context.skip('symlink creation refused (EPERM) on Windows');
    throw err;
  }
}

test('put copies a valid entry into the clone and deletes the outbox entry', async () => {
  const w = await world();
  const top = cipher('top');
  const nested = cipher('nested');

  const result = await w.applier.apply({ ops: [await putOp(w, enc('a.txt'), top), await putOp(w, enc('d/e/b.txt'), nested)] });

  expect(result).toEqual({ results: [{ kind: 'ok' }, { kind: 'ok' }] });
  expect(await readFile(at(w, enc('a.txt')))).toEqual(top);
  expect(await readFile(at(w, enc('d/e/b.txt')))).toEqual(nested);
  expect(await readdir(w.outbox)).toEqual([]);
  expect(await hasTemp(w)).toBe(false);
  expect(w.logs).toEqual([]);
});

test('put answers changed when the target differs from expect, or is a folder or a link', async () => {
  const w = await world();
  const old = cipher('old');
  await place(w, enc('f'), old);
  await mkdir(at(w, enc('d')));
  const outside = await tempDir('sbuild-apply-outside-');
  await symlink(outside, at(w, enc('l')), WIN ? 'junction' : 'dir');

  const result = await w.applier.apply({
    ops: [
      await putOp(w, enc('f'), cipher('x'), ABSENT),
      await putOp(w, enc('f'), cipher('x'), { kind: 'nonce', nonce: nonceOf(cipher('other')) }),
      await putOp(w, enc('d'), cipher('x'), ABSENT),
      await putOp(w, enc('d'), cipher('x'), { kind: 'nonce', nonce: nonceOf(old) }),
      await putOp(w, enc('l'), cipher('x'), ABSENT),
      await putOp(w, enc('missing'), cipher('x'), { kind: 'nonce', nonce: nonceOf(old) }),
      await putOp(w, enc('f'), cipher('new'), { kind: 'nonce', nonce: nonceOf(old) }),
    ],
  });

  expect(result).toEqual({
    results: [
      { kind: 'changed' },
      { kind: 'changed' },
      { kind: 'changed' },
      { kind: 'changed' },
      { kind: 'changed' },
      { kind: 'changed' },
      { kind: 'ok' },
    ],
  });
  expect(parseHeader(await readFile(at(w, enc('f')))).nonce).not.toEqual(parseHeader(old).nonce);
  expect(await readdir(outside)).toEqual([]);
  expect(await readdir(w.outbox)).toEqual([]);
  expect(await hasTemp(w)).toBe(false);
  expect(w.logs).toEqual(['repo apply: ok=1 changed=6 rejected=0 failed=0 no-session=0']);
});

test('an outbox entry that is a folder, a junction or a fifo fails without being opened and the clone is untouched', async () => {
  const opened: string[] = [];
  const w = await world({ fs: hookedFs((method, args) => void (method === 'open' && opened.push(String(args[0])))) });
  // Not an op: what the junction points at.
  const kept = randomBytes(16).toString('hex');
  await mkdir(join(w.outbox, kept));
  await writeFile(join(w.outbox, kept, 'inside'), cipher('inside'));
  const folder = randomBytes(16).toString('hex');
  await mkdir(join(w.outbox, folder, 'nested'), { recursive: true });
  await writeFile(join(w.outbox, folder, 'inside'), cipher('inside'));
  await writeFile(join(w.outbox, folder, 'nested', 'deep'), cipher('deep'));
  const junction = randomBytes(16).toString('hex');
  if (WIN) await symlink(join(w.outbox, kept), join(w.outbox, junction), 'junction');
  const fifo = randomBytes(16).toString('hex');
  if (!WIN) execFileSync('mkfifo', [join(w.outbox, fifo)]);
  const entries = [folder, WIN ? junction : fifo];

  const result = await w.applier.apply({
    ops: entries.map((entry, i) => ({ op: 'put', path: enc(`t${i}`), entry, expect: ABSENT })),
  });

  expect(result).toEqual({ results: entries.map(() => ({ kind: 'failed' })) });
  for (const entry of entries) expect(opened.some((p) => p.endsWith(entry))).toBe(false);
  expect(await tree(w.clone)).toEqual([]);
  // What the junction points at is not removed through it. A folder entry is not walked while the container runs: it
  // could become a link during the walk. The cleanup does it once no container of the clone exists.
  expect(existsSync(join(w.outbox, kept, 'inside'))).toBe(true);
  expect(existsSync(join(w.outbox, folder, 'nested', 'deep'))).toBe(true);
  await cleanupHostSide({ clonePath: w.clone, outboxPath: w.outbox });
  expect(await readdir(w.outbox)).toEqual([]);
});

test('an outbox entry that is a file link fails without being opened and what it points at stays', async (context) => {
  const opened: string[] = [];
  const w = await world({ fs: hookedFs((method, args) => void (method === 'open' && opened.push(String(args[0])))) });
  const real = await stage(w, cipher('real'));
  const link = randomBytes(16).toString('hex');
  await fileLink(context, join(w.outbox, real), join(w.outbox, link));

  const result = await w.applier.apply({ ops: [{ op: 'put', path: enc('t'), entry: link, expect: ABSENT }] });

  expect(result).toEqual({ results: [{ kind: 'failed' }] });
  expect(opened.some((p) => p.endsWith(link))).toBe(false);
  expect(await tree(w.clone)).toEqual([]);
  expect(existsSync(join(w.outbox, real))).toBe(true);
});

test('an outbox entry replaced between lstat and open fails', async () => {
  let swapped = false;
  let entryPath = '';
  const w = await world({
    fs: hookedFs(async (method, args) => {
      if (method === 'open' && args[0] === entryPath && !swapped) {
        swapped = true;
        const other = `${entryPath}.other`;
        await writeFile(other, cipher('swapped'));
        await fsp.rename(other, entryPath);
      }
    }),
  });
  const op = await putOp(w, enc('a'), cipher('a'));
  entryPath = join(w.outbox, (op as { entry: string }).entry);

  expect(await w.applier.apply({ ops: [op] })).toEqual({ results: [{ kind: 'failed' }] });
  expect(swapped).toBe(true);
  expect(await tree(w.clone)).toEqual([]);
  expect(await readdir(w.outbox)).toEqual([]);
});

test.skipIf(WIN)('an outbox entry swapped for a fifo between lstat and open fails without blocking', async () => {
  let entryPath = '';
  const w = await world({
    fs: hookedFs(async (method, args) => {
      if (method === 'open' && args[0] === entryPath) {
        await fsp.unlink(entryPath);
        execFileSync('mkfifo', [entryPath]);
      }
    }),
  });
  const op = await putOp(w, enc('a'), cipher('a'));
  entryPath = join(w.outbox, (op as { entry: string }).entry);

  // A blocking open would wait for a writer that never comes: the test would time out.
  expect(await w.applier.apply({ ops: [op] })).toEqual({ results: [{ kind: 'failed' }] });
  expect(await tree(w.clone)).toEqual([]);
  expect(await readdir(w.outbox)).toEqual([]);
});

test('a bad magic, version, project id or a short entry fails and no temp file is created in the clone', async () => {
  const created: string[] = [];
  const w = await world({ fs: hookedFs((method, args) => void (method === 'open' && args[1] === 'wx' && created.push(String(args[0])))) });
  const good = cipher('good');
  const badMagic = Buffer.from(good);
  badMagic.write('NOPE', 0, 'ascii');
  const badVersion = Buffer.from(good);
  badVersion[4] = 2;

  const result = await w.applier.apply({
    ops: [
      await putOp(w, enc('m'), badMagic),
      await putOp(w, enc('v'), badVersion),
      await putOp(w, enc('p'), cipher('other', OTHER_PROJECT)),
      await putOp(w, enc('s'), good.subarray(0, 52)),
      await putOp(w, enc('e'), Buffer.alloc(0)),
    ],
  });

  expect(result).toEqual({ results: Array(5).fill({ kind: 'failed' }) });
  expect(created).toEqual([]);
  expect(await tree(w.clone)).toEqual([]);
  expect(await readdir(w.outbox)).toEqual([]);
});

test('an entry changed during the copy fails', async () => {
  let entryPath = '';
  const w = await world({
    fs: hookedFs(async (method, args) => {
      // Right before the temp file is made: the container rewrites the entry in place (same file id).
      if (method === 'open' && args[1] === 'wx') {
        const handle = await fsp.open(entryPath, 'r+');
        await handle.write(Buffer.from([0xff]), 0, 1, 10);
        await handle.close();
      }
    }),
  });
  const op = await putOp(w, enc('a'), cipher('a'));
  entryPath = join(w.outbox, (op as { entry: string }).entry);

  expect(await w.applier.apply({ ops: [op] })).toEqual({ results: [{ kind: 'failed' }] });
  expect(await tree(w.clone)).toEqual([]);
  expect(await readdir(w.outbox)).toEqual([]);
});

/** Runs `change` on the entry right before the temp file is made, and counts the bytes and writes that go into it. */
async function putChangedDuringCopy(
  data: Buffer,
  change: (entryPath: string, w: World) => Promise<void>,
  onWrite: (w: World) => Promise<void> = async () => undefined,
): Promise<{ w: World; result: unknown; bytes: number; writes: number }> {
  let entryPath = '';
  let bytes = 0;
  let writes = 0;
  const w = await world({
    fs: hookedFs(
      async (method, args) => {
        if (method === 'open' && args[1] === 'wx') await change(entryPath, w);
      },
      (handle, args) =>
        args[1] === 'wx'
          ? (new Proxy(handle, {
              get(target, key) {
                if (key === 'write') {
                  return async (buffer: Buffer, offset: number, length: number, position: number) => {
                    writes++;
                    bytes += length;
                    await onWrite(w);
                    return target.write(buffer, offset, length, position);
                  };
                }
                const value = Reflect.get(target, key) as unknown;
                return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
              },
            }) as fsp.FileHandle)
          : handle,
    ),
  });
  const op = await putOp(w, enc('d/a'), data);
  entryPath = join(w.outbox, (op as { entry: string }).entry);
  return { w, result: await w.applier.apply({ ops: [op] }), bytes, writes };
}

test('an entry that grows during the copy fails without its new bytes being copied', async () => {
  const data = cipher('a');
  const { w, result, bytes } = await putChangedDuringCopy(data, (entry) => fsp.appendFile(entry, Buffer.alloc(100 * data.length, 1)));

  expect(result).toEqual({ results: [{ kind: 'failed' }] });
  // Never more than the size that was checked.
  expect(bytes).toBeLessThanOrEqual(data.length);
  expect(await tree(w.clone)).toEqual([`${enc('d')}/`]);
  expect(await readdir(w.outbox)).toEqual([]);
});

test('an entry that shrinks during the copy fails', async () => {
  const data = cipher('a longer text');
  // The header stays whole, so only the length can tell.
  const { w, result } = await putChangedDuringCopy(data, (entry) => fsp.truncate(entry, data.length - 1));

  expect(result).toEqual({ results: [{ kind: 'failed' }] });
  expect(await tree(w.clone)).toEqual([`${enc('d')}/`]);
  expect(await readdir(w.outbox)).toEqual([]);
});

test('a copy stops at its next buffer once close stopped waiting', async () => {
  // Three buffers and a bit.
  const data = cipher('x'.repeat(3 * 1024 * 1024));
  const { w, result, writes } = await putChangedDuringCopy(data, async () => undefined, (at) => at.applier.close(0));

  expect(result).toEqual({ results: [{ kind: 'no-session' }] });
  expect(writes).toBe(1);
  expect(await tree(w.clone)).toEqual([`${enc('d')}/`]);
  expect(await readdir(w.outbox)).toEqual([]);
});

test('a folder someone else makes in between is used, and a file there answers changed', async () => {
  let make: 'folder' | 'file' | 'never' = 'folder';
  let mkdirs = 0;
  const w = await world({
    fs: hookedFs(async (method, args) => {
      if (method !== 'mkdir') return;
      mkdirs++;
      if (make === 'folder') await fsp.mkdir(String(args[0]));
      else if (make === 'file') await writeFile(String(args[0]), 'x');
      // Said to exist, but not there when it is looked at again.
      else throw fsError('EEXIST');
    }),
  });

  expect(await w.applier.apply({ ops: [{ op: 'mkdir', path: enc('d') }] })).toEqual({ results: [{ kind: 'ok' }] });
  expect((await fsp.lstat(at(w, enc('d')))).isDirectory()).toBe(true);
  make = 'file';
  expect(await w.applier.apply({ ops: [{ op: 'mkdir', path: enc('f') }] })).toEqual({ results: [{ kind: 'changed' }] });
  mkdirs = 0;
  make = 'never';
  expect(await w.applier.apply({ ops: [{ op: 'mkdir', path: enc('n') }] })).toEqual({ results: [{ kind: 'failed' }] });
  expect(mkdirs).toBe(2);
});

async function linkedAncestor(type: 'dir' | 'junction'): Promise<void> {
  const w = await world();
  const outside = await tempDir('sbuild-apply-outside-');
  const kept = cipher('kept');
  await writeFile(join(outside, leaf('d/b')), kept);
  await mkdir(join(outside, leaf('d/f')));
  await symlink(outside, at(w, enc('d')), type);
  const before = await tree(outside);

  const result = await w.applier.apply({
    ops: [
      await putOp(w, enc('d/a'), cipher('a')),
      { op: 'remove', path: enc('d/b'), expect: { kind: 'nonce', nonce: nonceOf(kept) } },
      { op: 'mkdir', path: enc('d/e') },
      { op: 'prune', path: enc('d/f') },
    ],
  });

  expect(result).toEqual({ results: Array(4).fill({ kind: 'changed' }) });
  expect(await tree(outside)).toEqual(before);
  expect(await readdir(w.outbox)).toEqual([]);
}

test.skipIf(WIN)('an ancestor that is a symlink answers changed and nothing outside is touched', () => linkedAncestor('dir'));

test.runIf(WIN)('an ancestor that is a junction answers changed and nothing outside is touched', () => linkedAncestor('junction'));

test.runIf(WIN)('a clone root that is a junction still applies', async () => {
  const real = await tempDir('sbuild-apply-real-');
  await mkdir(join(real, '.git'));
  const base = await tempDir('sbuild-apply-base-');
  const root = join(base, 'clone');
  await symlink(real, root, 'junction');
  const w = await world({ clone: root });
  const data = cipher('a');

  expect(await w.applier.apply({ ops: [await putOp(w, enc('d/a'), data)] })).toEqual({ results: [{ kind: 'ok' }] });
  expect(await readFile(join(real, ...enc('d/a').split('/')))).toEqual(data);
});

test('remove, mkdir and prune follow the table in design 5.4', async () => {
  const w = await world();
  const data = cipher('x');
  await place(w, enc('f'), data);
  await place(w, enc('g'), data);
  await mkdir(at(w, enc('dir')));
  await mkdir(at(w, enc('p/q/r')), { recursive: true });
  await place(w, enc('s/keep'), data);
  await mkdir(at(w, enc('s/t')));

  const result = await w.applier.apply({
    ops: [
      { op: 'remove', path: enc('missing'), expect: { kind: 'nonce', nonce: nonceOf(data) } },
      { op: 'remove', path: enc('f'), expect: { kind: 'nonce', nonce: nonceOf(data) } },
      { op: 'remove', path: enc('g'), expect: { kind: 'nonce', nonce: nonceOf(cipher('other')) } },
      { op: 'remove', path: enc('dir'), expect: { kind: 'nonce', nonce: nonceOf(data) } },
      { op: 'mkdir', path: enc('m/n') },
      { op: 'mkdir', path: enc('m/n') },
      { op: 'mkdir', path: enc('g/x') },
      { op: 'prune', path: enc('p/q/r') },
      { op: 'prune', path: enc('s/t') },
      { op: 'prune', path: enc('gone') },
      { op: 'prune', path: enc('g') },
    ],
  });

  expect(result).toEqual({
    results: [
      { kind: 'ok' },
      { kind: 'ok' },
      { kind: 'changed' },
      { kind: 'changed' },
      { kind: 'ok' },
      { kind: 'ok' },
      { kind: 'changed' },
      { kind: 'ok', levels: 3 },
      { kind: 'ok', levels: 1 },
      { kind: 'ok', levels: 0 },
      { kind: 'changed' },
    ],
  });
  expect(existsSync(at(w, enc('f')))).toBe(false);
  expect(existsSync(at(w, enc('g')))).toBe(true);
  expect((await fsp.lstat(at(w, enc('m/n')))).isDirectory()).toBe(true);
  expect(existsSync(at(w, enc('p')))).toBe(false);
  expect(existsSync(at(w, enc('s/keep')))).toBe(true);
  expect(existsSync(at(w, enc('s/t')))).toBe(false);
});

test('an op that is not ok does not stop the later ops in the same call', async () => {
  const w = await world();
  const data = cipher('a');

  const result = await w.applier.apply({
    ops: [
      await putOp(w, enc('a'), data, { kind: 'nonce', nonce: nonceOf(data) }),
      await putOp(w, enc('a'), data),
      { op: 'remove', path: enc('b'), expect: { kind: 'nonce', nonce: nonceOf(data) } },
    ],
  });

  expect(result).toEqual({ results: [{ kind: 'changed' }, { kind: 'ok' }, { kind: 'ok' }] });
  expect(await readFile(at(w, enc('a')))).toEqual(data);
});

test('prune never removes the clone root', async () => {
  const clone = await tempDir('sbuild-apply-bare-');
  const w = await world({ clone });
  await mkdir(at(w, enc('e/f')), { recursive: true });

  expect(await w.applier.apply({ ops: [{ op: 'prune', path: enc('e/f') }] })).toEqual({ results: [{ kind: 'ok', levels: 2 }] });
  expect(existsSync(clone)).toBe(true);
  expect(await readdir(clone)).toEqual([]);
});

test('a slow call is one more line with its op count and time, the wait for the calls before it included', async () => {
  let at = 1_000;
  /** How far each lstat of the clone moves the clock. */
  let step = 0;
  const w = await world({ fs: hookedFs((method) => void (method === 'lstat' && (at += step))), now: () => at });
  const mkdirOp = (rel: string): RepoOp => ({ op: 'mkdir', path: enc(rel) });

  expect(await w.applier.apply({ ops: [mkdirOp('quick')] })).toEqual({ results: [{ kind: 'ok' }] });
  expect(w.logs).toEqual([]);

  step = SLOW_APPLY_MS;
  // The second call waits for the first: the container's clock runs for it as well.
  const [first, second] = await Promise.all([w.applier.apply({ ops: [mkdirOp('a'), mkdirOp('b')] }), w.applier.apply({ ops: [mkdirOp('c')] })]);
  expect([first, second]).toEqual([{ results: [{ kind: 'ok' }, { kind: 'ok' }] }, { results: [{ kind: 'ok' }] }]);
  expect(w.logs).toHaveLength(2);
  const read = (line: string) => /^repo apply: slow: ops=(\d+) ms=(\d+)$/.exec(line)!.slice(1).map(Number);
  const [one, two] = w.logs.map(read);
  expect(one[0]).toBe(2);
  expect(two[0]).toBe(1);
  expect(one[1]).toBeGreaterThanOrEqual(2 * SLOW_APPLY_MS);
  expect(two[1]).toBeGreaterThan(one[1]);
  // Well before the container gives a call up (30 s).
  expect(SLOW_APPLY_MS).toBeLessThanOrEqual(10_000);
});

test('malformed arguments answer invalid and touch nothing', async () => {
  const w = await world();
  const entry = await stage(w, cipher('a'));

  for (const raw of [undefined, null, {}, { ops: [] }, { ops: [{ op: 'rename', path: enc('a') }] }, { ops: [{ op: 'put', path: enc('a'), entry, expect: {} }] }]) {
    expect(await w.applier.apply(raw)).toEqual({ invalid: true });
  }
  expect(await readdir(w.outbox)).toEqual([entry]);
  expect(await tree(w.clone)).toEqual([]);
  expect(new Set(w.logs)).toEqual(new Set(['repo apply: invalid arguments']));
});

test('an op with a bad path or entry id answers rejected and the other ops in the call still run', async () => {
  const w = await world();
  const good = await putOp(w, enc('a'), cipher('a'));

  const result = await w.applier.apply({
    ops: [
      { op: 'put', path: '.git', entry: 'f'.repeat(32), expect: ABSENT },
      { op: 'put', path: enc('b'), entry: 'F'.repeat(32), expect: ABSENT },
      { op: 'mkdir', path: `${enc('a')}/..` },
      { op: 'prune', path: `.sbtmp-${'a'.repeat(28)}` },
      good,
    ],
  });

  expect(result).toEqual({ results: [{ kind: 'rejected' }, { kind: 'rejected' }, { kind: 'rejected' }, { kind: 'rejected' }, { kind: 'ok' }] });
  expect(existsSync(at(w, enc('a')))).toBe(true);
});

test('results carry no path, name or entry id', async () => {
  const w = await world();
  const data = cipher('a');
  const ops: RepoOp[] = [
    await putOp(w, enc('a'), data),
    await putOp(w, enc('a'), data),
    { op: 'remove', path: enc('a'), expect: { kind: 'nonce', nonce: nonceOf(cipher('x')) } },
    { op: 'put', path: '.git', entry: 'f'.repeat(32), expect: ABSENT },
    { op: 'mkdir', path: enc('m') },
    { op: 'prune', path: enc('m') },
  ];

  const result = await w.applier.apply({ ops });

  const text = JSON.stringify(result) + w.logs.join('\n');
  for (const secret of [w.clone, w.outbox, enc('a'), enc('m'), ...ops.flatMap((op) => (op.op === 'put' ? [op.entry] : []))]) {
    expect(text).not.toContain(secret);
  }
  expect(text).not.toContain('nonce');
});

/** Holds the first rename into the clone until `release()`. */
function gatedRename() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let notify!: () => void;
  const reached = new Promise<void>((resolve) => (notify = resolve));
  let held = false;
  const fs = hookedFs(async (method, args) => {
    if (method === 'rename' && isTempPath(args[0]) && !held) {
      held = true;
      notify();
      await gate;
    }
  });
  return { fs, release, reached };
}

test('calls are handled one at a time in order', async () => {
  const gate = gatedRename();
  const w = await world({ fs: gate.fs });
  const first = cipher('first');
  const firstCall = w.applier.apply({ ops: [await putOp(w, enc('a'), first)] });
  await gate.reached;
  // Only right after the first call: it expects the first call's file.
  const secondCall = w.applier.apply({ ops: [await putOp(w, enc('a'), cipher('second'), { kind: 'nonce', nonce: nonceOf(first) })] });
  gate.release();

  expect(await firstCall).toEqual({ results: [{ kind: 'ok' }] });
  expect(await secondCall).toEqual({ results: [{ kind: 'ok' }] });
});

test('after close new calls answer no-session and a call in progress still finishes', async () => {
  const gate = gatedRename();
  const w = await world({ fs: gate.fs });
  const running = w.applier.apply({ ops: [await putOp(w, enc('a'), cipher('a'))] });
  await gate.reached;

  const closing = w.applier.close(10_000);
  const late = await putOp(w, enc('b'), cipher('b'));
  expect(await w.applier.apply({ ops: [late, { op: 'mkdir', path: enc('m') }] })).toEqual({
    results: [{ kind: 'no-session' }, { kind: 'no-session' }],
  });
  gate.release();
  await closing;

  expect(await running).toEqual({ results: [{ kind: 'ok' }] });
  expect(existsSync(at(w, enc('a')))).toBe(true);
  expect(existsSync(at(w, enc('b')))).toBe(false);
  expect(existsSync(at(w, enc('m')))).toBe(false);
  expect(noSessionResult({ ops: [late] })).toEqual({ results: [{ kind: 'no-session' }] });
  expect(noSessionResult({ ops: [] })).toEqual({ invalid: true });
});

test('a put still copying when close stops waiting renames nothing and leaves no temp file', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let notify!: () => void;
  const reached = new Promise<void>((resolve) => (notify = resolve));
  const w = await world({
    fs: hookedFs(async (method, args) => {
      if (method === 'open' && args[1] === 'wx') {
        notify();
        await gate;
      }
    }),
  });
  const running = w.applier.apply({ ops: [await putOp(w, enc('a'), cipher('a'))] });
  await reached;

  await w.applier.close(20);
  release();

  expect(await running).toEqual({ results: [{ kind: 'no-session' }] });
  expect(await tree(w.clone)).toEqual([]);
  expect(await readdir(w.outbox)).toEqual([]);
});

test('a failure at each put step leaves no temp file and no outbox entry', async () => {
  const steps: Array<{ name: string; fail: (method: keyof RepoApplyFs, args: unknown[], entry: string) => boolean; handle?: 'write' | 'datasync' | 'read' }> = [
    { name: 'lstat entry', fail: (m, a, e) => m === 'lstat' && String(a[0]).endsWith(e) },
    { name: 'open entry', fail: (m, a, e) => m === 'open' && String(a[0]).endsWith(e) },
    { name: 'make temp', fail: (m, a) => m === 'open' && a[1] === 'wx' },
    { name: 'write temp', fail: () => false, handle: 'write' },
    { name: 'flush temp', fail: () => false, handle: 'datasync' },
    { name: 'reopen temp', fail: (m, a) => m === 'open' && isTempPath(a[0]) && a[1] !== 'wx' },
    { name: 'rename', fail: (m, a) => m === 'rename' && isTempPath(a[0]) },
  ];
  for (const step of steps) {
    let entry = '';
    const w = await world({
      fs: hookedFs(
        (method, args) => {
          if (step.fail(method, args, entry)) throw fsError('EIO');
        },
        (handle, args) =>
          step.handle !== undefined && args[1] === 'wx'
            ? (new Proxy(handle, {
                get(target, key) {
                  if (key === step.handle) return async () => Promise.reject(fsError('EIO'));
                  const value = Reflect.get(target, key) as unknown;
                  return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
                },
              }) as fsp.FileHandle)
            : handle,
      ),
    });
    const op = await putOp(w, enc('d/a'), cipher('a'));
    entry = (op as { entry: string }).entry;

    expect(await w.applier.apply({ ops: [op] }), step.name).toEqual({ results: [{ kind: 'failed' }] });
    expect(await hasTemp(w), step.name).toBe(false);
    expect(existsSync(at(w, enc('d/a'))), step.name).toBe(false);
    expect(await readdir(w.outbox), step.name).toEqual([]);
  }
});

test('put and remove work under three 255-character folders', async () => {
  const w = await world();
  const rel = `${'a'.repeat(143)}/${'b'.repeat(143)}/${'c'.repeat(143)}/f.txt`;
  const path = enc(rel);
  expect(path.split('/').slice(0, 3).map((s) => s.length)).toEqual([255, 255, 255]);
  const data = cipher('deep');

  expect(await w.applier.apply({ ops: [await putOp(w, path, data)] })).toEqual({ results: [{ kind: 'ok' }] });
  expect(at(w, path).length).toBeGreaterThan(780);
  expect(await readFile(at(w, path))).toEqual(data);
  expect(await w.applier.apply({ ops: [{ op: 'remove', path, expect: { kind: 'nonce', nonce: nonceOf(data) } }] })).toEqual({
    results: [{ kind: 'ok' }],
  });
  expect(existsSync(at(w, path))).toBe(false);
});

test('a rename that fails with EPERM twice is retried and succeeds', async () => {
  let failures = 0;
  const w = await world({
    fs: hookedFs((method, args) => {
      if (method === 'rename' && isTempPath(args[0]) && failures < 2) {
        failures++;
        throw fsError('EPERM');
      }
    }),
  });
  const data = cipher('a');

  expect(await w.applier.apply({ ops: [await putOp(w, enc('a'), data)] })).toEqual({ results: [{ kind: 'ok' }] });
  expect(failures).toBe(2);
  expect(await readFile(at(w, enc('a')))).toEqual(data);
});

test('a rename that keeps failing answers failed and leaves no temp file', async () => {
  let attempts = 0;
  const w = await world({
    renameRetryMs: [1, 1, 1],
    fs: hookedFs((method, args) => {
      if (method === 'rename' && isTempPath(args[0])) {
        attempts++;
        throw fsError('EBUSY');
      }
    }),
  });

  expect(await w.applier.apply({ ops: [await putOp(w, enc('a'), cipher('a'))] })).toEqual({ results: [{ kind: 'failed' }] });
  expect(attempts).toBe(4);
  expect(await tree(w.clone)).toEqual([]);
  expect(await readdir(w.outbox)).toEqual([]);
});

test('a temp file whose unlink fails with EBUSY twice is retried and removed', async () => {
  let unlinks = 0;
  const w = await world({
    renameRetryMs: [1, 1, 1],
    fs: hookedFs((method, args) => {
      // A rename that fails for good, so the put removes its temp file.
      if (method === 'rename' && isTempPath(args[0])) throw fsError('EIO');
      if (method === 'unlink' && isTempPath(args[0]) && ++unlinks <= 2) throw fsError('EBUSY');
    }),
  });

  expect(await w.applier.apply({ ops: [await putOp(w, enc('a'), cipher('a'))] })).toEqual({ results: [{ kind: 'failed' }] });
  expect(unlinks).toBe(3);
  expect(await tree(w.clone)).toEqual([]);
  expect(await readdir(w.outbox)).toEqual([]);
});

test('remove and prune of a folder link answer changed and leave the link and what it points at', async () => {
  const w = await world();
  const outside = await tempDir('sbuild-apply-outside-');
  await mkdir(join(outside, 'dir'));
  await writeFile(join(outside, 'dir', 'kept'), 'kept');
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  await symlink(join(outside, 'dir'), at(w, enc('d')), 'junction');
  await removeAndPruneLeave(w, enc('d'), cipher('x'));
  expect(existsSync(join(outside, 'dir', 'kept'))).toBe(true);
});

test('remove and prune of a file link answer changed and leave the link and what it points at', async (context) => {
  const w = await world();
  const outside = await tempDir('sbuild-apply-outside-');
  const data = cipher('x');
  await writeFile(join(outside, 'file'), data);
  await fileLink(context, join(outside, 'file'), at(w, enc('f')));
  await removeAndPruneLeave(w, enc('f'), data);
  expect(existsSync(join(outside, 'file'))).toBe(true);
});

/** `data`: what the link points at when that is a file, so that only the link itself can refuse the remove. */
async function removeAndPruneLeave(w: World, path: string, data: Buffer): Promise<void> {
  const result = await w.applier.apply({
    ops: [
      { op: 'remove', path, expect: { kind: 'nonce', nonce: nonceOf(data) } },
      { op: 'prune', path },
    ],
  });
  expect(result).toEqual({ results: [{ kind: 'changed' }, { kind: 'changed' }] });
  expect((await fsp.lstat(at(w, path))).isSymbolicLink()).toBe(true);
}

test('cleanupHostSide empties the outbox and removes only .sbtmp- regular files from the clone', async () => {
  const w = await world();
  await stage(w, cipher('a'));
  await stage(w, cipher('b'));
  await mkdir(join(w.outbox, 'folder', 'inner'), { recursive: true });
  await writeFile(join(w.outbox, 'folder', 'inner', 'x'), 'x');
  await place(w, '.sbtmp-root', Buffer.from('t'));
  await place(w, `${enc('d')}/.sbtmp-nested`, Buffer.from('t'));
  await place(w, enc('d/keep'), cipher('keep'));
  await mkdir(at(w, '.sbtmp-folder'));
  await writeFile(join(w.clone, '.git', '.sbtmp-git'), 't');

  expect(await cleanupHostSide({ clonePath: w.clone, outboxPath: w.outbox })).toEqual({ outbox: 3, temps: 2 });
  expect(await readdir(w.outbox)).toEqual([]);
  expect(await tree(w.clone)).toEqual(['.sbtmp-folder/', `${enc('d')}/`, enc('d/keep')].sort());
  expect(existsSync(join(w.clone, '.git', '.sbtmp-git'))).toBe(true);
});

test('an outbox entry whose lstat fails with EACCES fails, and cleanup removes it with unlink or, on EPERM, rmdir', async () => {
  const denied = new Set<string>();
  const rmdirs: string[] = [];
  const fs = hookedFs((method, args) => {
    const p = String(args[0]);
    if (method === 'lstat' && denied.has(p)) throw fsError('EACCES');
    // A folder link made by the container: unlink refuses it, rmdir removes the link.
    if (method === 'unlink' && p.endsWith('dirlink')) throw fsError('EPERM');
    if (method === 'rmdir') rmdirs.push(p);
  });
  const w = await world({ fs });
  const file = await stage(w, cipher('a'));
  denied.add(join(w.outbox, file));
  await mkdir(join(w.outbox, 'dirlink'));
  denied.add(join(w.outbox, 'dirlink'));
  const keep = await stage(w, cipher('keep'));

  expect(await w.applier.apply({ ops: [{ op: 'put', path: enc('a'), entry: file, expect: ABSENT }] })).toEqual({
    results: [{ kind: 'failed' }],
  });
  expect(await tree(w.clone)).toEqual([]);

  expect(await cleanupHostSide({ clonePath: w.clone, outboxPath: w.outbox, fs })).toEqual({ outbox: 2, temps: 0 });
  expect(await readdir(w.outbox)).toEqual([]);
  expect(rmdirs).toEqual([join(w.outbox, 'dirlink')]);
  expect(existsSync(join(w.outbox, keep))).toBe(false);
});

test('the outbox cleanup removes the end signal', async () => {
  const w = await world();
  const lines: string[] = [];
  raiseEndSignal({ outboxPath: w.outbox, name: newEndSignalName(), log: (line) => lines.push(line) });
  await vi.waitFor(() => expect(lines).toEqual(['end: signal made']));
  expect(await cleanupHostSide({ clonePath: w.clone, outboxPath: w.outbox })).toEqual({ outbox: 1, temps: 0 });
  expect(await readdir(w.outbox)).toEqual([]);
});

test('cleanupHostSide follows no link in the outbox or the clone', async () => {
  const w = await world();
  const outside = await tempDir('sbuild-apply-outside-');
  await writeFile(join(outside, '.sbtmp-outside'), 't');
  await writeFile(join(outside, 'file'), 't');
  const type = WIN ? 'junction' : 'dir';
  await symlink(outside, join(w.outbox, 'link'), type);
  await symlink(outside, at(w, enc('link')), type);

  expect(await cleanupHostSide({ clonePath: w.clone, outboxPath: w.outbox })).toEqual({ outbox: 1, temps: 0 });
  expect((await readdir(outside)).sort()).toEqual(['.sbtmp-outside', 'file']);
  expect(await readdir(w.outbox)).toEqual([]);
});

test('a cleanup that runs past its time answers timed-out and removes nothing more', async () => {
  const slow: RepoApplyFs = {
    ...fsp,
    unlink: (async (path: Parameters<typeof fsp.unlink>[0]) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return fsp.unlink(path);
    }) as typeof fsp.unlink,
  } as RepoApplyFs;
  const w = await world();
  for (let i = 0; i < 6; i++) await stage(w, cipher(`e${i}`));
  const started = performance.now();

  const result = await cleanupIfGoneWithin({ clonePath: w.clone, outboxPath: w.outbox, containers: async () => 0, fs: slow, timeoutMs: 60 });

  expect(result).toBe('timed-out');
  expect(performance.now() - started).toBeLessThan(1_000);
  const left = (await readdir(w.outbox)).length;
  // The walk stops at its next entry: at most the unlink in flight lands after the answer.
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect((await readdir(w.outbox)).length).toBeGreaterThanOrEqual(left - 1);
  expect((await readdir(w.outbox)).length).toBeGreaterThanOrEqual(3);
});

test('a cleanup whose folder read never returns answers timed-out on time', async () => {
  const stuck = { ...fsp, readdir: (() => new Promise(() => undefined)) as unknown as typeof fsp.readdir } as RepoApplyFs;
  const w = await world();
  const started = performance.now();
  expect(await cleanupIfGoneWithin({ clonePath: w.clone, outboxPath: w.outbox, containers: async () => 0, fs: stuck, timeoutMs: 50 })).toBe(
    'timed-out',
  );
  expect(performance.now() - started).toBeLessThan(1_000);
  // Within its time it answers as cleanupIfGone does.
  expect(await cleanupIfGoneWithin({ clonePath: w.clone, outboxPath: w.outbox, containers: async () => 1, timeoutMs: 5_000 })).toBe('skipped');
  expect(await cleanupIfGoneWithin({ clonePath: w.clone, outboxPath: w.outbox, containers: async () => 0, timeoutMs: 5_000 })).toEqual({
    outbox: 0,
    temps: 0,
  });
});

test('cleanupIfGone does nothing while a container of the clone exists or docker cannot say', async () => {
  const w = await world();
  const entry = await stage(w, cipher('a'));
  await place(w, '.sbtmp-x', Buffer.from('t'));

  for (const count of [1, undefined]) {
    expect(await cleanupIfGone({ clonePath: w.clone, outboxPath: w.outbox, containers: async () => count })).toBe('skipped');
    expect(await readdir(w.outbox)).toEqual([entry]);
  }
  expect(await cleanupIfGone({ clonePath: w.clone, outboxPath: w.outbox, containers: async () => 0 })).toEqual({ outbox: 1, temps: 1 });
  expect(await readdir(w.outbox)).toEqual([]);
});
