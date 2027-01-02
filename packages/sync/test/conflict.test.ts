import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { MAX_NAME_BYTES, encryptFile, encryptPath } from '@sbuild/crypto';
import {
  OTHER_PROJECT_ID,
  type Pair,
  ScriptedWriter,
  cleanupAll,
  decryptAt,
  faultyFs,
  hookedFs,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  readText,
  startEngine,
  tmpPair,
} from './helpers.js';
import type { SyncEngineOptions } from '../src/engine.js';
import { TEMP_PREFIX, nodeFs, readCipherNonce, sha256hex, type SyncFs } from '../src/fs-util.js';
import type { KeyRing } from '../src/keyring.js';

afterEach(cleanupAll);

const now = () => new Date('2026-11-01T06:25:00.123Z');
const STAMP = '20261101T062500Z';
const copyOf = (plainRel: string) => `${plainRel}.sbuild-conflict-${STAMP}`;

async function syncedFile(plainRel: string, content: string, overrides: Partial<SyncEngineOptions> = {}) {
  const pair = await tmpPair();
  const keys = makeKeys();
  const repoRel = await putCipher(pair.repo, keys, plainRel, content);
  const { engine, issues } = startEngine(pair, keys, { now, ...overrides });
  await engine.initialLoad();
  return { pair, keys, repoRel, engine, issues };
}

async function expectBothKept(pair: Pair, keys: KeyRing, plainRel: string) {
  expect(await readText(join(pair.ws, plainRel))).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf(plainRel)))).toBe('mine\n');
  expect((await decryptAt(pair.repo, keys, plainRel)).text).toBe('theirs\n');
  expect((await decryptAt(pair.repo, keys, copyOf(plainRel))).text).toBe('mine\n');
}

test('a repo change to a file edited in the workspace keeps both', async () => {
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n');
  await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');

  engine.enqueueRepo(repoRel);
  await engine.idle();

  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
  expect(engine.stats().conflicts).toBe(1);
});

test('a workspace save over a repo file that changed since the last sync does not overwrite it', async () => {
  const { pair, keys, engine, issues } = await syncedFile('x.txt', 'base\n');
  await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');

  engine.enqueueWorkspace('x.txt');
  await engine.idle();

  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
});

test('a same-size repo replacement with the old mtime is detected by the nonce', async () => {
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'aaaa\n');
  const old = new Date('2026-01-01T00:00:00Z');
  await fsp.utimes(join(pair.repo, repoRel), old, old);
  const before = await fsp.stat(join(pair.repo, repoRel));
  await putCipher(pair.repo, keys, 'x.txt', 'bbbb\n');
  await fsp.utimes(join(pair.repo, repoRel), old, old);
  const after = await fsp.stat(join(pair.repo, repoRel));
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBe(before.mtimeMs);

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(await readText(join(pair.ws, 'x.txt'))).toBe('bbbb\n');
  expect(issues).toEqual([]);
});

test('a new workspace file colliding with an unsynced repo file becomes a conflict', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await putPlain(pair.ws, 'x.txt', 'mine\n');
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');

  engine.enqueueWorkspace('x.txt');
  await engine.idle();

  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
});

test('identical content on both sides is adopted without a conflict', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await putPlain(pair.ws, 'x.txt', 'same\n');
  const repoRel = await putCipher(pair.repo, keys, 'x.txt', 'same\n');

  engine.enqueueWorkspace('x.txt');
  await engine.idle();
  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(issues).toEqual([]);
  expect(engine.stats()).toEqual({
    repoWrites: 0,
    workspaceWrites: 0,
    repoDeletes: 0,
    workspaceDeletes: 0,
    conflicts: 0,
  });
  expect(await listTree(pair.ws)).toEqual(['x.txt']);
});

async function editedOverMissingVersion() {
  const ctx = await syncedFile('x.txt', 'base\n');
  const key2 = randomBytes(32);
  await fsp.writeFile(join(ctx.pair.ws, 'x.txt'), 'mine\n');
  await putCipher(ctx.pair.repo, ctx.keys, 'x.txt', 'theirs\n', { version: 2, key: key2 });
  const repoBytes = await fsp.readFile(join(ctx.pair.repo, ctx.repoRel));

  ctx.engine.enqueueWorkspace('x.txt');
  await ctx.engine.idle();

  expect(ctx.engine.pendingVersions()).toEqual([2]);
  expect(await readText(join(ctx.pair.ws, 'x.txt'))).toBe('mine\n');
  expect((await fsp.readFile(join(ctx.pair.repo, ctx.repoRel))).equals(repoBytes)).toBe(true);
  expect(ctx.issues).toEqual([]);
  return { ...ctx, key2 };
}

test('a conflict on a file whose key version is missing is deferred until addKey', async () => {
  const { pair, keys, engine, issues, key2 } = await editedOverMissingVersion();

  await engine.addKey(2, Buffer.from(key2));

  expect(engine.pendingVersions()).toEqual([]);
  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
});

test('after markUnavailable the workspace edit is written with the active version and KEY_VERSION_UNAVAILABLE is reported', async () => {
  const { pair, keys, repoRel, engine, issues } = await editedOverMissingVersion();

  await engine.markUnavailable(2);

  expect(engine.pendingVersions()).toEqual([]);
  expect(await decryptAt(pair.repo, keys, 'x.txt')).toEqual({ text: 'mine\n', version: 1 });
  expect(await listTree(pair.ws)).toEqual(['x.txt']);
  expect(issues).toEqual([{ code: 'KEY_VERSION_UNAVAILABLE', repoRel }]);
});

// ---- a save while the engine is about to replace or delete the file -------------------------

/** The engine's temp file in the workspace root: written, not renamed yet. */
const tempIn = (dir: string) => (p: string) => dirname(p) === dir && basename(p).startsWith(TEMP_PREFIX);

async function expectNoTemps(pair: Pair) {
  for (const dir of [pair.ws, pair.repo]) expect((await listTree(dir)).filter((p) => basename(p).startsWith(TEMP_PREFIX))).toEqual([]);
}

test('a save that lands while the pulled content is being written is kept as a conflict copy', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: hooks.fs });
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
  hooks.after('writeFile', tempIn(pair.ws), () => fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n'));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
  await expectNoTemps(pair);
});

test('a save of the very content that is being pulled makes no conflict copy', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: hooks.fs });
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
  hooks.after('writeFile', tempIn(pair.ws), () => fsp.writeFile(join(pair.ws, 'x.txt'), 'theirs\n'));
  const { workspaceWrites } = engine.stats();

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  expect(await listTree(pair.ws)).toEqual(['x.txt']);
  expect(issues).toEqual([]);
  // The user's own save stays in place: it is not written over, not even with the same bytes.
  expect(engine.stats()).toMatchObject({ conflicts: 0, repoWrites: 0, workspaceWrites });
  await expectNoTemps(pair);
});

test('a file made while a new repo file is being written to its path is kept as a conflict copy', async () => {
  const hooks = hookedFs();
  const { pair, keys, engine, issues } = await syncedFile('other.txt', 'base\n', { fs: hooks.fs });
  const repoRel = await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
  hooks.after('writeFile', tempIn(pair.ws), () => fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n'));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
  await expectNoTemps(pair);
});

/** nodeFs that runs `save` in the last moment before something takes the place of `target`. */
function savingLast(target: () => string, save: () => Promise<void>): SyncFs {
  const late = <K extends 'rename' | 'link'>(method: K): SyncFs[K] =>
    (async (from: string, to: string) => {
      if (to === target()) await save();
      return nodeFs[method](from, to);
    }) as SyncFs[K];
  return { ...nodeFs, rename: late('rename'), link: late('link') };
}

/** What the conflict copies of `plainRel` hold, in the order of their numbers: the same in the workspace and the repo. */
async function copiesOf(pair: Pair, keys: KeyRing, plainRel: string): Promise<string[]> {
  const names = (await listTree(pair.ws)).filter((name) => name.startsWith(copyOf(plainRel)));
  const numberOf = (name: string) => Number(name.slice(copyOf(plainRel).length + 1) || 1);
  const texts: string[] = [];
  for (const name of names.sort((a, b) => numberOf(a) - numberOf(b))) {
    texts.push(await readText(join(pair.ws, name)));
    expect((await decryptAt(pair.repo, keys, name)).text).toBe(texts.at(-1));
  }
  return texts;
}

test('a save that lands while the pulled content is prepared is in the conflict copy', async () => {
  for (const enqueue of ['repo', 'workspace'] as const) {
    const hooks = hookedFs();
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: hooks.fs });
    await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine, first\n');
    await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
    hooks.after('writeFile', tempIn(pair.ws), () => fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n'));

    if (enqueue === 'repo') engine.enqueueRepo(repoRel);
    else engine.enqueueWorkspace('x.txt');
    await engine.idle();

    expect(hooks.fired()).toBe(true);
    await expectBothKept(pair, keys, 'x.txt');
    expect(await listTree(pair.ws)).toEqual(['x.txt', copyOf('x.txt')]);
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
    await expectNoTemps(pair);
  }
});

test('a save that lands after the conflict copy is there gets a copy of its own, also in the last moment', async () => {
  // 'base' is what was synced last: saved now, it is a change all the same.
  for (const [enqueue, text] of [['repo', 'mine, last\n'], ['workspace', 'mine, last\n'], ['repo', 'base\n'], ['workspace', 'base\n']] as const) {
    let target = '';
    let saves = 0;
    const fs = savingLast(() => target, async () => {
      if (saves++ === 0) await fsp.writeFile(target, text);
    });
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs });
    await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine, first\n');
    await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
    target = join(pair.ws, 'x.txt');

    if (enqueue === 'repo') engine.enqueueRepo(repoRel);
    else engine.enqueueWorkspace('x.txt');
    await engine.idle();

    expect(await readText(target)).toBe('theirs\n');
    expect((await decryptAt(pair.repo, keys, 'x.txt')).text).toBe('theirs\n');
    expect(await copiesOf(pair, keys, 'x.txt')).toEqual(['mine, first\n', text]);
    expect(issues).toEqual([
      { code: 'CONFLICT', plainRel: 'x.txt' },
      { code: 'CONFLICT', plainRel: 'x.txt' },
    ]);
    await expectNoTemps(pair);
  }
});

test('the text the conflict was found with is kept too when it is saved again after another save went to the copy', async () => {
  let target = '';
  const fs: SyncFs = {
    ...nodeFs,
    writeFile: (async (path: string, ...rest: [Buffer, object]) => {
      await nodeFs.writeFile(path, ...rest);
      if (target !== '' && !saved.second && tempIn(pair.ws)(path)) {
        saved.second = true;
        await fsp.writeFile(target, 'mine, second\n');
      }
    }) as SyncFs['writeFile'],
    rename: (async (from: string, to: string) => {
      await nodeFs.rename(from, to);
      if (from === target && !saved.first) {
        saved.first = true;
        await fsp.writeFile(target, 'mine, first\n');
      }
    }) as SyncFs['rename'],
  };
  const saved = { first: false, second: false };
  const { pair, keys, repoRel, engine } = await syncedFile('x.txt', 'base\n', { fs });
  await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine, first\n');
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
  target = join(pair.ws, 'x.txt');

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(saved).toEqual({ first: true, second: true });
  expect(await readText(target)).toBe('theirs\n');
  expect(await copiesOf(pair, keys, 'x.txt')).toEqual(['mine, second\n', 'mine, first\n']);
  await expectNoTemps(pair);
});

test('a file that is saved again at every conflict does not keep the other files waiting', async () => {
  let target = '';
  let saves = 0;
  let savesBeforeOther: number | undefined;
  const other = { ws: '' };
  const last = savingLast(() => target, async () => {
    if (saves < 20) await fsp.writeFile(target, `save ${++saves}\n`);
  });
  const fs: SyncFs = {
    ...last,
    rename: (async (from: string, to: string) => {
      if (to === other.ws) savesBeforeOther ??= saves;
      return last.rename(from, to);
    }) as SyncFs['rename'],
  };
  const { pair, keys, repoRel, engine } = await syncedFile('x.txt', 'base\n', { fs });
  await fsp.writeFile(join(pair.ws, 'x.txt'), 'save 0\n');
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
  const otherRel = await putCipher(pair.repo, keys, 'other.txt', 'pulled\n');
  target = join(pair.ws, 'x.txt');
  other.ws = join(pair.ws, 'other.txt');

  engine.enqueueRepo(repoRel);
  engine.enqueueRepo(otherRel);
  await engine.idle();

  expect(savesBeforeOther).toBe(1);
  expect(await readText(other.ws)).toBe('pulled\n');
  expect(await readText(target)).toBe('theirs\n');
  expect(await copiesOf(pair, keys, 'x.txt')).toEqual(Array.from({ length: 21 }, (_, i) => `save ${i}\n`));
  await expectNoTemps(pair);
});

test('a conflict is told once, and both sides are kept, when the pulled content takes its place at the second try', async () => {
  for (const enqueue of ['repo', 'workspace'] as const) {
    const faulty = faultyFs([{ method: 'link', match: () => true, times: 1 }]);
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: faulty.fs });
    await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
    await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');

    if (enqueue === 'repo') engine.enqueueRepo(repoRel);
    else engine.enqueueWorkspace('x.txt');
    await engine.idle();

    expect(faulty.calls.filter((c) => c.method === 'link')).toHaveLength(1);
    await expectBothKept(pair, keys, 'x.txt');
    expect(await listTree(pair.ws)).toEqual(['x.txt', copyOf('x.txt')]);
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
    await expectNoTemps(pair);
  }
});

test('a save is kept too when the pulled content failed to take its place before, also one of the text synced last', async () => {
  for (const enqueue of ['repo', 'workspace'] as const) {
    let target = '';
    let tries = 0;
    const fs: SyncFs = {
      ...nodeFs,
      link: (async (from: string, to: string) => {
        if (to !== target || tries++ > 0) return nodeFs.link(from, to);
        await fsp.writeFile(target, 'base\n');
        throw Object.assign(new Error('EIO: injected'), { code: 'EIO' });
      }) as SyncFs['link'],
    };
    const { pair, keys, repoRel, engine } = await syncedFile('x.txt', 'base\n', { fs });
    await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
    await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
    target = join(pair.ws, 'x.txt');

    if (enqueue === 'repo') engine.enqueueRepo(repoRel);
    else engine.enqueueWorkspace('x.txt');
    await engine.idle();

    expect(await readText(target)).toBe('theirs\n');
    expect(await copiesOf(pair, keys, 'x.txt')).toEqual(['mine\n', 'base\n']);
    await expectNoTemps(pair);
  }
});

test('a conflict that fails again and again before the file is moved is given up, and both sides stay as they are', async () => {
  for (const enqueue of ['repo', 'workspace'] as const) {
    // More faults than one job has tries.
    const faulty = faultyFs([{ method: 'rename', match: (path) => path.includes('.sbuild-conflict-'), times: 20 }]);
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: faulty.fs, retryDelaysMs: [0, 0, 0] });
    await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
    await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');

    if (enqueue === 'repo') engine.enqueueRepo(repoRel);
    else engine.enqueueWorkspace('x.txt');
    await engine.idle();

    expect(issues).toEqual([enqueue === 'repo' ? { code: 'IO_ERROR', repoRel } : { code: 'IO_ERROR', plainRel: 'x.txt' }]);
    expect(await listTree(pair.ws)).toEqual(['x.txt']);
    expect(await readText(join(pair.ws, 'x.txt'))).toBe('mine\n');
    expect((await decryptAt(pair.repo, keys, 'x.txt')).text).toBe('theirs\n');
  }
});

test('a conflicted file that is deleted before the pulled content takes its place leaves its text in the copy', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: hooks.fs });
  await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
  await putCipher(pair.repo, keys, 'x.txt', 'theirs\n');
  hooks.after('writeFile', tempIn(pair.ws), () => fsp.rm(join(pair.ws, 'x.txt')));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
  await expectNoTemps(pair);
});

test('a file made in the last moment where a folder was moved away as a conflict copy is kept too', async () => {
  let target = '';
  let saves = 0;
  const fs = savingLast(() => target, async () => {
    if (saves++ === 0) await fsp.writeFile(target, 'mine\n');
  });
  const { pair, keys, engine } = await syncedFile('other.txt', 'base\n', { fs });
  await putPlain(pair.ws, 'x/a.txt', 'in the folder\n');
  const repoRel = await putCipher(pair.repo, keys, 'x', 'theirs\n');
  target = join(pair.ws, 'x');

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(await readText(target)).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf('x'), 'a.txt'))).toBe('in the folder\n');
  expect(await readText(join(pair.ws, `${copyOf('x')}-2`))).toBe('mine\n');
  await expectNoTemps(pair);
});

test('a file made where a folder was just moved away as a conflict copy is kept too', async () => {
  const hooks = hookedFs();
  const { pair, keys, engine, issues } = await syncedFile('other.txt', 'base\n', { fs: hooks.fs });
  await putPlain(pair.ws, 'x/a.txt', 'in the folder\n');
  const repoRel = await putCipher(pair.repo, keys, 'x', 'theirs\n');
  hooks.after('writeFile', tempIn(pair.ws), () => fsp.writeFile(join(pair.ws, 'x'), 'mine\n'));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  expect(await readText(join(pair.ws, 'x'))).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf('x'), 'a.txt'))).toBe('in the folder\n');
  expect(await readText(join(pair.ws, `${copyOf('x')}-2`))).toBe('mine\n');
  expect((await decryptAt(pair.repo, keys, `${copyOf('x')}-2`)).text).toBe('mine\n');
  expect(issues).toEqual([
    { code: 'CONFLICT', plainRel: 'x' },
    { code: 'CONFLICT', plainRel: 'x' },
  ]);
  await expectNoTemps(pair);
});

test('a save right before a deletion pulled from the repo is written back instead of deleted', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x.txt', 'base\n', { fs: hooks.fs });
  await fsp.rm(join(pair.repo, repoRel));
  // Saved once the engine has read the unchanged content it is about to delete.
  hooks.after('readFile', (p) => p === join(pair.ws, 'x.txt'), () => fsp.writeFile(join(pair.ws, 'x.txt'), 'mine, longer\n'));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  expect(await readText(join(pair.ws, 'x.txt'))).toBe('mine, longer\n');
  expect((await decryptAt(pair.repo, keys, 'x.txt')).text).toBe('mine, longer\n');
  expect(engine.stats().workspaceDeletes).toBe(0);
  expect(issues).toEqual([]);
});

test('a save right before a pulled folder takes the place of its file is kept as a conflict copy', async () => {
  const hooks = hookedFs();
  const { pair, keys, repoRel, engine, issues } = await syncedFile('x', 'old file\n', { fs: hooks.fs });
  await fsp.rm(join(pair.repo, repoRel));
  await putCipher(pair.repo, keys, 'x/a.txt', 'theirs\n');
  hooks.after('readFile', (p) => p === join(pair.ws, 'x'), () => fsp.writeFile(join(pair.ws, 'x'), 'mine\n'));

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  expect(await readText(join(pair.ws, 'x', 'a.txt'))).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf('x')))).toBe('mine\n');
  expect(engine.stats().workspaceDeletes).toBe(0);
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
});

test('a key that arrives after markUnavailable is used: the new content comes, and a save over it becomes a conflict', async () => {
  const ctx = async () => {
    const synced = await syncedFile('x.txt', 'base\n');
    const key2 = randomBytes(32);
    await putCipher(synced.pair.repo, synced.keys, 'x.txt', 'theirs\n', { version: 2, key: key2 });
    synced.engine.enqueueRepo(synced.repoRel);
    await synced.engine.idle();
    await synced.engine.markUnavailable(2);
    expect(synced.issues).toEqual([{ code: 'KEY_VERSION_UNAVAILABLE', repoRel: synced.repoRel }]);
    synced.issues.length = 0;
    await synced.engine.addKey(2, Buffer.from(key2));
    return synced;
  };
  {
    const { pair, engine, issues } = await ctx();
    await engine.fullRescan();
    expect(await readText(join(pair.ws, 'x.txt'))).toBe('theirs\n');
    expect(issues).toEqual([]);
  }
  {
    const { pair, keys, engine, issues } = await ctx();
    await fsp.writeFile(join(pair.ws, 'x.txt'), 'mine\n');
    engine.enqueueWorkspace('x.txt');
    await engine.idle();
    await expectBothKept(pair, keys, 'x.txt');
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
  }
});

test('a conflict copy under an ignored folder is still synced', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  await putCipher(pair.repo, keys, '.gitignore', 'gen/\n');
  const repoRel = await putCipher(pair.repo, keys, 'gen/x.txt', 'base\n');
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await fsp.writeFile(join(pair.ws, 'gen/x.txt'), 'mine\n');
  await putCipher(pair.repo, keys, 'gen/x.txt', 'theirs\n');

  engine.enqueueRepo(repoRel);
  await engine.idle();

  await expectBothKept(pair, keys, 'gen/x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'gen/x.txt' }]);
});

test('a conflict copy name that would exceed MAX_NAME_BYTES is shortened', async () => {
  const name = `${'가'.repeat(46)}.txt`;
  expect(Buffer.byteLength(name)).toBe(142);
  const { pair, keys, repoRel, engine, issues } = await syncedFile(name, 'base\n');
  await fsp.writeFile(join(pair.ws, name), 'mine\n');
  await putCipher(pair.repo, keys, name, 'theirs\n');

  engine.enqueueRepo(repoRel);
  await engine.idle();

  const suffix = `.sbuild-conflict-${STAMP}`;
  const copies = (await fsp.readdir(pair.ws)).filter((n) => n.includes('.sbuild-conflict-'));
  expect(copies).toHaveLength(1);
  const copy = copies[0];
  expect(Buffer.byteLength(copy)).toBeLessThanOrEqual(MAX_NAME_BYTES);
  expect(copy.endsWith(suffix)).toBe(true);
  const kept = copy.slice(0, -suffix.length);
  expect(kept.length).toBeGreaterThan(0);
  expect(name.startsWith(kept)).toBe(true);
  expect(await readText(join(pair.ws, copy))).toBe('mine\n');
  expect((await decryptAt(pair.repo, keys, copy)).text).toBe('mine\n');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: name }]);
});

test('a file-versus-folder conflict moves the workspace folder to the conflict name', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await putPlain(pair.ws, 'x/a.txt', 'mine\n');
  const repoRel = await putCipher(pair.repo, keys, 'x', 'theirs\n');

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(await readText(join(pair.ws, 'x'))).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf('x'), 'a.txt'))).toBe('mine\n');
  expect((await decryptAt(pair.repo, keys, 'x')).text).toBe('theirs\n');
  expect((await decryptAt(pair.repo, keys, `${copyOf('x')}/a.txt`)).text).toBe('mine\n');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
});

test('a folder-versus-file conflict moves the workspace file away so the repo folder can be expanded', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await putPlain(pair.ws, 'x', 'mine\n');
  await putCipher(pair.repo, keys, 'x/a.txt', 'theirs\n');

  engine.enqueueRepo(encryptPath(keys.nameKey, 'x'));
  await engine.idle();

  expect(await readText(join(pair.ws, 'x', 'a.txt'))).toBe('theirs\n');
  expect(await readText(join(pair.ws, copyOf('x')))).toBe('mine\n');
  expect((await decryptAt(pair.repo, keys, copyOf('x'))).text).toBe('mine\n');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
});

test('a reverse pass on a file of an unavailable version reports KEY_VERSION_UNAVAILABLE and leaves the workspace alone', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const key2 = randomBytes(32);
  const newFile = await putCipher(pair.repo, keys, 'y.txt', 'two\n', { version: 2, key: key2 });
  const synced = await putCipher(pair.repo, keys, 'x.txt', 'base\n');
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  expect(engine.pendingVersions()).toEqual([2]);

  await engine.markUnavailable(2);

  expect(engine.pendingVersions()).toEqual([]);
  expect(existsSync(join(pair.ws, 'y.txt'))).toBe(false);
  expect(issues).toEqual([{ code: 'KEY_VERSION_UNAVAILABLE', repoRel: newFile }]);

  await putCipher(pair.repo, keys, 'x.txt', 'replaced\n', { version: 2, key: key2 });
  engine.enqueueRepo(synced);
  await engine.idle();

  expect(await readText(join(pair.ws, 'x.txt'))).toBe('base\n');
  expect(issues).toEqual([
    { code: 'KEY_VERSION_UNAVAILABLE', repoRel: newFile },
    { code: 'KEY_VERSION_UNAVAILABLE', repoRel: synced },
  ]);
  expect(engine.pendingVersions()).toEqual([]);
});

test('a synced file replaced by a folder in the workspace replaces the repo file only if the repo copy is unchanged', async () => {
  {
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x', 'old file\n');
    await fsp.rm(join(pair.ws, 'x'));
    await putPlain(pair.ws, 'x/a.txt', 'new\n');

    engine.enqueueWorkspace('x');
    await engine.idle();

    expect(issues).toEqual([]);
    expect((await fsp.lstat(join(pair.repo, repoRel))).isDirectory()).toBe(true);
    expect((await decryptAt(pair.repo, keys, 'x/a.txt')).text).toBe('new\n');
    expect(engine.stats()).toMatchObject({ repoDeletes: 1, conflicts: 0 });
  }
  {
    const { pair, keys, engine, issues } = await syncedFile('x', 'old file\n');
    await fsp.rm(join(pair.ws, 'x'));
    await putPlain(pair.ws, 'x/a.txt', 'mine\n');
    await putCipher(pair.repo, keys, 'x', 'theirs\n');

    engine.enqueueWorkspace('x');
    await engine.idle();

    expect(await readText(join(pair.ws, 'x'))).toBe('theirs\n');
    expect(await readText(join(pair.ws, copyOf('x'), 'a.txt'))).toBe('mine\n');
    expect((await decryptAt(pair.repo, keys, 'x')).text).toBe('theirs\n');
    expect((await decryptAt(pair.repo, keys, `${copyOf('x')}/a.txt`)).text).toBe('mine\n');
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
    expect(engine.stats().repoDeletes).toBe(0);
  }
  {
    // The folder is the user's change also when nothing is in it yet.
    const { pair, keys, engine, issues } = await syncedFile('x', 'old file\n');
    await fsp.rm(join(pair.ws, 'x'));
    await fsp.mkdir(join(pair.ws, 'x'));
    await putCipher(pair.repo, keys, 'x', 'theirs\n');

    engine.enqueueWorkspace('x');
    await engine.idle();

    expect(await readText(join(pair.ws, 'x'))).toBe('theirs\n');
    expect((await fsp.lstat(join(pair.ws, copyOf('x')))).isDirectory()).toBe(true);
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
  }
});

test('a synced file replaced by a folder in the repo replaces the workspace file only if it is unedited', async () => {
  {
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x', 'old file\n');
    await fsp.rm(join(pair.repo, repoRel));
    await putCipher(pair.repo, keys, 'x/a.txt', 'theirs\n');

    engine.enqueueRepo(repoRel);
    await engine.idle();

    expect(issues).toEqual([]);
    expect(await listTree(pair.ws)).toEqual(['x/a.txt']);
    expect(await readText(join(pair.ws, 'x', 'a.txt'))).toBe('theirs\n');
    expect(engine.stats()).toMatchObject({ workspaceDeletes: 1, conflicts: 0 });
  }
  {
    const { pair, keys, repoRel, engine, issues } = await syncedFile('x', 'old file\n');
    await fsp.writeFile(join(pair.ws, 'x'), 'mine\n');
    await fsp.rm(join(pair.repo, repoRel));
    await putCipher(pair.repo, keys, 'x/a.txt', 'theirs\n');

    engine.enqueueRepo(repoRel);
    await engine.idle();

    expect(await readText(join(pair.ws, 'x', 'a.txt'))).toBe('theirs\n');
    expect(await readText(join(pair.ws, copyOf('x')))).toBe('mine\n');
    expect((await decryptAt(pair.repo, keys, copyOf('x'))).text).toBe('mine\n');
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
    expect(engine.stats().workspaceDeletes).toBe(0);
  }
});

/** A synced folder `x` with two files, one of them in a subfolder, and a file beside it. */
async function syncedFolder(overrides: Partial<SyncEngineOptions> = {}) {
  const pair = await tmpPair();
  const keys = makeKeys();
  const a = await putCipher(pair.repo, keys, 'x/a.txt', 'a\n');
  const b = await putCipher(pair.repo, keys, 'x/sub/b.txt', 'b\n');
  await putCipher(pair.repo, keys, 'other.txt', 'other\n');
  const { engine, issues } = startEngine(pair, keys, { now, ...overrides });
  await engine.initialLoad();
  return { pair, keys, a, b, x: encryptPath(keys.nameKey, 'x'), engine, issues };
}

/** What a user or a script does in one go: the folder is gone and a file has its name. */
async function replaceByFile(ws: string, plainRel: string, content: string) {
  await fsp.rm(join(ws, plainRel), { recursive: true });
  await fsp.writeFile(join(ws, plainRel), content);
}

type Engine = Awaited<ReturnType<typeof syncedFolder>>['engine'];
/** The two ways the engine learns of it: the watcher's event, and a full rescan, which looks at the repo first. */
const NOTICED: Array<[string, (engine: Engine) => Promise<void>]> = [
  ['its event', async (engine) => {
    engine.enqueueWorkspace('x');
    await engine.idle();
  }],
  ['a full rescan', (engine) => engine.fullRescan()],
];

for (const [how, notice] of NOTICED) {
  test(`a synced folder replaced by a file in the workspace replaces the repo folder (${how})`, async () => {
    const { pair, keys, x, engine, issues } = await syncedFolder();
    await replaceByFile(pair.ws, 'x', 'now a file\n');

    await notice(engine);
    await engine.idle();

    expect(issues).toEqual([]);
    expect(await listTree(pair.ws)).toEqual(['other.txt', 'x']);
    expect(await readText(join(pair.ws, 'x'))).toBe('now a file\n');
    expect((await fsp.lstat(join(pair.repo, x))).isFile()).toBe(true);
    expect((await decryptAt(pair.repo, keys, 'x')).text).toBe('now a file\n');
    expect(await listTree(pair.repo)).toHaveLength(2);
    expect(engine.stats()).toMatchObject({ repoDeletes: 2, repoWrites: 1, conflicts: 0 });
  });

  test(`a synced folder moved away with a file made in its place leaves both, and no copy (${how})`, async () => {
    const { pair, keys, engine, issues } = await syncedFolder();
    await fsp.rename(join(pair.ws, 'x'), join(pair.ws, 'x2'));
    await fsp.writeFile(join(pair.ws, 'x'), 'now a file\n');

    engine.enqueueWorkspace('x2');
    await notice(engine);
    await engine.idle();

    expect(issues).toEqual([]);
    expect(await listTree(pair.ws)).toEqual(['other.txt', 'x', 'x2/a.txt', 'x2/sub/b.txt']);
    expect(await listTree(pair.repo)).toHaveLength(4);
    expect((await decryptAt(pair.repo, keys, 'x')).text).toBe('now a file\n');
    expect((await decryptAt(pair.repo, keys, 'x2/sub/b.txt')).text).toBe('b\n');
  });

  const unlike: Array<[string, (pair: Pair, keys: KeyRing) => Promise<unknown>]> = [
    ['a changed file', (pair, keys) => putCipher(pair.repo, keys, 'x/sub/b.txt', 'theirs\n')],
    ['a new file', (pair, keys) => putCipher(pair.repo, keys, 'x/new.txt', 'theirs\n')],
    ['a new file in a new folder', (pair, keys) => putCipher(pair.repo, keys, 'x/deep/er/new.txt', 'theirs\n')],
    ['a file that does not read', (pair, keys) => fsp.writeFile(join(pair.repo, encryptPath(keys.nameKey, 'x/a.txt')), 'plain\n')],
    ['a name that is not an encrypted one', (pair, keys) => fsp.writeFile(join(pair.repo, encryptPath(keys.nameKey, 'x'), 'notes.txt'), 'plain\n')],
    ['a folder whose name is not an encrypted one', (pair, keys) => fsp.mkdir(join(pair.repo, encryptPath(keys.nameKey, 'x'), 'notes'))],
  ];
  for (const [what, change] of unlike) {
    test(`a synced folder replaced by a file stays a conflict when the repo folder has ${what} (${how})`, async () => {
      const { pair, keys, a, b, engine, issues } = await syncedFolder();
      await replaceByFile(pair.ws, 'x', 'mine\n');
      await change(pair, keys);
      const before = await listTree(pair.repo);

      await notice(engine);
      await engine.idle();

      expect(issues.filter((i) => i.code === 'CONFLICT')).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
      expect(await readText(join(pair.ws, copyOf('x')))).toBe('mine\n');
      expect((await decryptAt(pair.repo, keys, copyOf('x'))).text).toBe('mine\n');
      // Nothing of the repo folder is gone, and what reads is back in the workspace.
      expect(await listTree(pair.repo)).toEqual(expect.arrayContaining(before));
      expect(existsSync(join(pair.repo, a)) && existsSync(join(pair.repo, b))).toBe(true);
      expect((await fsp.lstat(join(pair.ws, 'x'))).isDirectory()).toBe(true);
      expect(engine.stats()).toMatchObject({ repoDeletes: 0, conflicts: 1 });
    });
  }

  test(`a synced folder replaced by a file goes also when the repo has lost some of its files already (${how})`, async () => {
    const { pair, keys, a, engine, issues } = await syncedFolder();
    await replaceByFile(pair.ws, 'x', 'now a file\n');
    await fsp.rm(join(pair.repo, a));

    await notice(engine);
    await engine.idle();

    expect(issues).toEqual([]);
    expect((await decryptAt(pair.repo, keys, 'x')).text).toBe('now a file\n');
    expect(await listTree(pair.ws)).toEqual(['other.txt', 'x']);
  });

  test(`a repo change that lands while the replaced folder is being removed keeps both sides (${how})`, async () => {
    const pair = await tmpPair();
    const keys = makeKeys();
    const writer = new ScriptedWriter(pair.repo);
    const removed: string[] = [];
    const { engine, issues } = startEngine(pair, keys, {
      now,
      repoWriter: {
        async apply(writes) {
          for (const w of writes) {
            if (w.op !== 'remove') continue;
            removed.push(w.repoRel);
            // Right after the engine judged the folder and before its first file goes: another one below changes.
            if (removed.length === 1) {
              const other = removed[0] === encryptPath(keys.nameKey, 'x/a.txt') ? 'x/sub/b.txt' : 'x/a.txt';
              await putCipher(pair.repo, keys, other, 'theirs\n');
            }
          }
          return writer.apply(writes);
        },
        removeTemps: () => writer.removeTemps(),
      },
    });
    await putCipher(pair.repo, keys, 'x/a.txt', 'a\n');
    await putCipher(pair.repo, keys, 'x/sub/b.txt', 'b\n');
    await engine.initialLoad();
    await replaceByFile(pair.ws, 'x', 'mine\n');

    await notice(engine);
    await engine.idle();

    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
    expect(await readText(join(pair.ws, copyOf('x')))).toBe('mine\n');
    expect((await decryptAt(pair.repo, keys, copyOf('x'))).text).toBe('mine\n');
    const kept = (await listTree(join(pair.ws, 'x'))).map((rel) => `x/${rel}`);
    expect(kept).toHaveLength(1);
    expect(await readText(join(pair.ws, kept[0]))).toBe('theirs\n');
    expect((await decryptAt(pair.repo, keys, kept[0])).text).toBe('theirs\n');
  });

  test(`a file in place of a synced folder that the ignore rules name does not reach the repo (${how})`, async () => {
    const pair = await tmpPair();
    const keys = makeKeys();
    await putCipher(pair.repo, keys, '.gitignore', '/x\n');
    await putCipher(pair.repo, keys, 'x/a.txt', 'a\n');
    const { engine, issues } = startEngine(pair, keys, { now });
    await engine.initialLoad();
    await replaceByFile(pair.ws, 'x', 'ignored now\n');

    await notice(engine);
    await engine.idle();

    // As when the deletion was synced first and the file came after it.
    expect(issues).toEqual([]);
    expect(await listTree(pair.repo)).toEqual([encryptPath(keys.nameKey, '.gitignore')]);
    expect(await readText(join(pair.ws, 'x'))).toBe('ignored now\n');
  });
}

for (const kind of ['rejected', 'no-session'] as const) {
  test(`a file in place of a synced folder stays as it is while the removal is answered ${kind}, and goes once it is not`, async () => {
    const pair = await tmpPair();
    const keys = makeKeys();
    const a = await putCipher(pair.repo, keys, 'x/a.txt', 'a\n');
    const writer = new ScriptedWriter(pair.repo);
    const { engine, issues } = startEngine(pair, keys, { now, repoWriter: writer });
    await engine.initialLoad();
    await replaceByFile(pair.ws, 'x', 'mine\n');
    writer.nextFor(a, { kind });

    engine.enqueueWorkspace('x');
    await engine.idle();

    expect(issues).toEqual(kind === 'rejected' ? [{ code: 'REPO_WRITE_REJECTED', repoRel: a }] : []);
    expect(await listTree(pair.ws)).toEqual(['x']);
    expect(await listTree(pair.repo)).toEqual([a]);

    await engine.fullRescan();
    expect((await decryptAt(pair.repo, keys, 'x')).text).toBe('mine\n');
    expect(await listTree(pair.ws)).toEqual(['x']);
  });
}

test('the events of a replaced folder and of a repo change below it keep both sides in either order', async () => {
  for (const first of ['workspace', 'repo'] as const) {
    const { pair, keys, a, engine, issues } = await syncedFolder();
    await replaceByFile(pair.ws, 'x', 'mine\n');
    await putCipher(pair.repo, keys, 'x/a.txt', 'theirs\n');

    if (first === 'workspace') engine.enqueueWorkspace('x');
    engine.enqueueRepo(a);
    if (first === 'repo') engine.enqueueWorkspace('x');
    await engine.idle();

    expect(issues.filter((i) => i.code === 'CONFLICT')).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
    expect(await readText(join(pair.ws, copyOf('x')))).toBe('mine\n');
    expect(await readText(join(pair.ws, 'x/a.txt'))).toBe('theirs\n');
    expect(await readText(join(pair.ws, 'x/sub/b.txt'))).toBe('b\n');
    expect((await decryptAt(pair.repo, keys, 'x/a.txt')).text).toBe('theirs\n');
    expect((await decryptAt(pair.repo, keys, copyOf('x'))).text).toBe('mine\n');
  }
});

/** What a pull does: the folder `x` is gone in the repo and a file has its name. */
async function pullFileForFolder({ pair, keys, x }: { pair: Pair; keys: KeyRing; x: string }) {
  await fsp.rm(join(pair.repo, x), { recursive: true });
  await putCipher(pair.repo, keys, 'x', 'now a file\n');
}

/** The ways the engine learns of it. Only the first two look at the repo before the workspace. */
const PULLED: Array<[string, (engine: Engine, x: string) => Promise<void>]> = [
  ['its event', async (engine, x) => {
    engine.enqueueRepo(x);
    await engine.idle();
  }],
  ['a full rescan', (engine) => engine.fullRescan()],
  ['an event of the workspace folder', async (engine) => {
    engine.enqueueWorkspace('x');
    await engine.idle();
  }],
];

for (const [how, notice] of PULLED) {
  test(`a synced folder replaced by a file in the repo replaces the workspace folder (${how})`, async () => {
    const folder = await syncedFolder();
    const { pair, keys, x, engine, issues } = folder;
    // A folder without files holds nothing to keep, and a file deleted here meanwhile is gone on both sides.
    await fsp.mkdir(join(pair.ws, 'x', 'empty'));
    await fsp.rm(join(pair.ws, 'x', 'a.txt'));
    await pullFileForFolder(folder);

    await notice(engine, x);
    await engine.idle();

    expect(issues).toEqual([]);
    expect(await listTree(pair.ws)).toEqual(['other.txt', 'x']);
    expect(await readText(join(pair.ws, 'x'))).toBe('now a file\n');
    expect(await listTree(pair.repo)).toHaveLength(2);
    expect(engine.stats()).toMatchObject({ workspaceDeletes: 1, repoWrites: 0, repoDeletes: 0, conflicts: 0 });
    // The next save is an ordinary edit of the file.
    await fsp.writeFile(join(pair.ws, 'x'), 'mine\n');
    engine.enqueueWorkspace('x');
    await engine.idle();
    expect((await decryptAt(pair.repo, keys, 'x')).text).toBe('mine\n');
    expect(issues).toEqual([]);
  });

  const touched: Array<[string, (ws: string) => Promise<unknown>, string]> = [
    ['an edited file', (ws) => putPlain(ws, 'x/sub/b.txt', 'mine\n'), 'sub/b.txt'],
    ['a new file', (ws) => putPlain(ws, 'x/new.txt', 'mine\n'), 'new.txt'],
    ['a new file in a new folder', (ws) => putPlain(ws, 'x/deep/er/new.txt', 'mine\n'), 'deep/er/new.txt'],
    ['a file the ignore rules name', async (ws) => {
      await putPlain(ws, '.gitignore', '*.log\n');
      await putPlain(ws, 'x/debug.log', 'mine\n');
    }, 'debug.log'],
    // Links need a right on Windows that a test run does not have.
    ...(process.platform === 'win32'
      ? []
      : [['a link', async (ws: string) => {
          await putPlain(ws, 'mine.txt', 'mine\n');
          await fsp.symlink(join(ws, 'mine.txt'), join(ws, 'x', 'link'));
        }, 'link'] as [string, (ws: string) => Promise<unknown>, string]]),
  ];
  for (const [what, change, rel] of touched) {
    test(`a synced folder replaced by a file in the repo stays a conflict when the workspace folder has ${what} (${how})`, async () => {
      const folder = await syncedFolder();
      const { pair, keys, x, engine, issues } = folder;
      await change(pair.ws);
      const before = await listTree(join(pair.ws, 'x'));
      await pullFileForFolder(folder);

      await notice(engine, x);
      await engine.idle();

      expect(issues.filter((i) => i.code === 'CONFLICT')).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
      expect(await readText(join(pair.ws, 'x'))).toBe('now a file\n');
      expect((await decryptAt(pair.repo, keys, 'x')).text).toBe('now a file\n');
      // The whole folder is kept, what nobody edited in it too.
      expect(await listTree(join(pair.ws, copyOf('x')))).toEqual(before);
      expect(await readText(join(pair.ws, copyOf('x'), rel))).toBe('mine\n');
      expect((await decryptAt(pair.repo, keys, `${copyOf('x')}/a.txt`)).text).toBe('a\n');
      expect(engine.stats()).toMatchObject({ workspaceDeletes: 0, conflicts: 1 });
    });
  }

  const late: Array<[string, (ws: string, removed: string) => string]> = [
    ['a save', (ws, removed) => (removed === join(ws, 'x', 'a.txt') ? 'sub/b.txt' : 'a.txt')],
    ['a new file', () => 'sub/new.txt'],
  ];
  for (const [what, where] of late) {
    test(`${what} that lands while the replaced workspace folder is being removed is kept as a conflict copy (${how})`, async () => {
      const hooks = hookedFs();
      const folder = await syncedFolder({ fs: hooks.fs });
      const { pair, keys, x, engine, issues } = folder;
      await pullFileForFolder(folder);
      let removed = '';
      let rel = '';
      const inside = (path: string) => dirname(path).startsWith(join(pair.ws, 'x')) && (removed = path) !== '';
      hooks.after('unlink', inside, async () => {
        rel = where(pair.ws, removed);
        await putPlain(pair.ws, `x/${rel}`, 'mine\n');
      });

      await notice(engine, x);
      await engine.idle();

      expect(hooks.fired()).toBe(true);
      expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x' }]);
      expect(await readText(join(pair.ws, 'x'))).toBe('now a file\n');
      expect(await readText(join(pair.ws, copyOf('x'), rel))).toBe('mine\n');
      expect((await decryptAt(pair.repo, keys, `${copyOf('x')}/${rel}`)).text).toBe('mine\n');
    });
  }
}

test('a workspace save over a WRONG_PROJECT or TAMPERED repo file reports it and does not overwrite', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  const wrongRel = encryptPath(keys.nameKey, 'wrong.txt');
  await fsp.writeFile(
    join(pair.repo, wrongRel),
    encryptFile({
      key: keys.active.key,
      projectId: OTHER_PROJECT_ID,
      dekVersion: 1,
      relPath: 'wrong.txt',
      plaintext: Buffer.from('other project\n'),
    }),
  );
  const tamperedRel = await putCipher(pair.repo, keys, 'tampered.txt', 'original\n');
  const tampered = await fsp.readFile(join(pair.repo, tamperedRel));
  tampered[tampered.length - 1] ^= 0xff;
  await fsp.writeFile(join(pair.repo, tamperedRel), tampered);
  const wrongBytes = await fsp.readFile(join(pair.repo, wrongRel));
  await putPlain(pair.ws, 'wrong.txt', 'mine\n');
  await putPlain(pair.ws, 'tampered.txt', 'mine\n');

  engine.enqueueWorkspace('wrong.txt');
  engine.enqueueWorkspace('tampered.txt');
  await engine.idle();

  expect(issues).toEqual([
    { code: 'WRONG_PROJECT', repoRel: wrongRel },
    { code: 'TAMPERED', repoRel: tamperedRel },
  ]);
  expect((await fsp.readFile(join(pair.repo, wrongRel))).equals(wrongBytes)).toBe(true);
  expect((await fsp.readFile(join(pair.repo, tamperedRel))).equals(tampered)).toBe(true);
  expect(engine.stats().repoWrites).toBe(0);
  expect(await readText(join(pair.ws, 'wrong.txt'))).toBe('mine\n');
});

test('a folder-versus-file conflict over an unavailable key version deletes the repo file and syncs the folder', async () => {
  const pair = await tmpPair();
  const keys = makeKeys();
  const { engine, issues } = startEngine(pair, keys, { now });
  await engine.initialLoad();
  await putPlain(pair.ws, 'x/a.txt', 'mine\n');
  const repoRel = await putCipher(pair.repo, keys, 'x', 'theirs\n', { version: 2, key: randomBytes(32) });
  engine.enqueueWorkspace('x');
  await engine.idle();
  expect(engine.pendingVersions()).toEqual([2]);
  expect((await fsp.lstat(join(pair.repo, repoRel))).isFile()).toBe(true);
  expect(issues).toEqual([]);

  await engine.markUnavailable(2);

  expect(issues).toEqual([{ code: 'KEY_VERSION_UNAVAILABLE', repoRel }]);
  expect((await fsp.lstat(join(pair.repo, repoRel))).isDirectory()).toBe(true);
  expect((await decryptAt(pair.repo, keys, 'x/a.txt')).text).toBe('mine\n');
  expect(await listTree(pair.ws)).toEqual(['x/a.txt']);
  expect(engine.pendingVersions()).toEqual([]);
});

// ---- A start in a workspace that still has its files (session-end design 5.3) ---------------

const hashOf = (text: string) => sha256hex(Buffer.from(text));

/** A clone and a workspace with its files, and an engine that has neither loaded nor a record of them. */
async function restarted(clone: Record<string, string>, workspace: Record<string, string>) {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (const [rel, text] of Object.entries(clone)) await putCipher(pair.repo, keys, rel, text);
  for (const [rel, text] of Object.entries(workspace)) await putPlain(pair.ws, rel, text);
  const writer = new ScriptedWriter(pair.repo);
  const { engine, issues } = startEngine(pair, keys, { now, repoWriter: writer });
  return { pair, keys, writer, engine, issues };
}

test('a file ahead of its base goes out as an edit', async () => {
  const { pair, keys, writer, engine, issues } = await restarted({ 'src/x.txt': 'v1\n' }, { 'src/x.txt': 'mine\n' });
  const nonce = await readCipherNonce(nodeFs, join(pair.repo, encryptPath(keys.nameKey, 'src/x.txt')));

  await engine.adoptBases([{ plainRel: 'src/x.txt', bases: [hashOf('v0\n'), hashOf('v1\n')] }]);
  await engine.initialLoad();
  await engine.fullRescan();

  expect(issues).toEqual([]);
  expect(await listTree(pair.ws)).toEqual(['src/x.txt']);
  expect((await decryptAt(pair.repo, keys, 'src/x.txt')).text).toBe('mine\n');
  expect(writer.writes).toMatchObject([{ op: 'put', expect: { kind: 'nonce', nonce } }]);
});

test('with bases the clone has moved on from, a file becomes a conflict copy as before', async () => {
  const { pair, keys, engine, issues } = await restarted({ 'x.txt': 'theirs\n' }, { 'x.txt': 'mine\n' });
  await engine.adoptBases([{ plainRel: 'x.txt', bases: [hashOf('v1\n')] }]);
  await engine.initialLoad();
  await engine.fullRescan();
  await expectBothKept(pair, keys, 'x.txt');
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'x.txt' }]);
});

test('a base for a path with no workspace file brings the clone file in, and one without a clone file is a new file', async () => {
  const { pair, keys, engine, issues } = await restarted({ 'x.txt': 'v1\n' }, { 'new.txt': 'mine\n' });
  await engine.adoptBases([
    { plainRel: 'x.txt', bases: [hashOf('v1\n')] },
    { plainRel: 'new.txt', bases: [] },
    { plainRel: 'gone/too.txt', bases: [hashOf('v1\n')] },
  ]);
  await engine.initialLoad();
  await engine.fullRescan();
  expect(issues).toEqual([]);
  expect(await readText(join(pair.ws, 'x.txt'))).toBe('v1\n');
  expect((await decryptAt(pair.repo, keys, 'new.txt')).text).toBe('mine\n');
});

test('a base is taken neither through a link, nor from a clone file that does not open, nor for a path that is not synced', async () => {
  const { pair, keys, engine } = await restarted({ 'linked/x.txt': 'v1\n' }, { 'bad.txt': 'mine\n' });
  const outside = await tmpPair();
  await putPlain(outside.ws, 'x.txt', 'outside\n');
  await fsp.symlink(outside.ws, join(pair.ws, 'linked'), 'junction');
  await fsp.writeFile(join(pair.repo, encryptPath(keys.nameKey, 'bad.txt')), 'not encrypted');

  await engine.adoptBases(['linked/x.txt', 'bad.txt', '.git/config', '../up.txt', 'a//b', ''].map((plainRel) => ({ plainRel, bases: [hashOf('v1\n')] })));

  expect(await engine.initialLoad()).toEqual({ files: 0 });
  expect(await readText(join(outside.ws, 'x.txt'))).toBe('outside\n');
});
