import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMMIT_PLANT_HOOKS, INDEX_LOCK_TEXT, PLAIN_FILE_NAME, PLAIN_FILE_TEXT, commitPlant } from '../src/dev-queue.js';
import {
  commitPlantThere,
  lockIndexFile,
  plantPlainFileIn,
  plantedCommitHooks,
  removeCommitPlant,
  removePlantedFile,
  unlockIndexFile,
  unplantPlainFileIn,
  writeCommitPlant,
} from '../src/dev-plant.js';

// Plan Task 7 Step 1 (Grok review of PR #261): what the M11 steps did not make on the host, they leave as it was.
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sbuild-dev-plant-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const text = (path: string) => readFile(path, 'utf8');

describe('index lock (C11)', () => {
  it('locks with the harness text and takes back only that lock', async () => {
    const lock = join(dir, 'index.lock');
    expect(await lockIndexFile(lock)).toEqual({ ok: true, locked: true });
    expect(await text(lock)).toBe(INDEX_LOCK_TEXT);
    expect(await unlockIndexFile(lock)).toEqual({ ok: true, locked: false });
    expect(await readdir(dir)).toEqual([]);
    expect(await unlockIndexFile(lock)).toEqual({ ok: true, locked: false });
  });
  it('does not take over a lock that is already there, and leaves its bytes', async () => {
    const lock = join(dir, 'index.lock');
    await writeFile(lock, 'a host git\n');
    expect(await lockIndexFile(lock)).toEqual({ ok: false, error: 'EEXIST' });
    expect(await text(lock)).toBe('a host git\n');
  });
  it('does not remove someone else\'s lock, nor a folder in its place', async () => {
    const lock = join(dir, 'index.lock');
    await writeFile(lock, 'a host git\n');
    expect(await unlockIndexFile(lock)).toEqual({ ok: false, locked: true, error: 'NotOurs' });
    expect(await text(lock)).toBe('a host git\n');
    await rm(lock);
    await mkdir(lock);
    expect(await unlockIndexFile(lock)).toEqual({ ok: false, locked: true, error: 'NotOurs' });
    expect(await readdir(dir)).toEqual(['index.lock']);
  });
});

describe('plaintext-named file (C7)', () => {
  it('plants once and takes back only what it wrote', async () => {
    expect(await plantPlainFileIn(dir)).toEqual({ ok: true, planted: true });
    expect(await text(join(dir, PLAIN_FILE_NAME))).toBe(PLAIN_FILE_TEXT);
    expect(await plantPlainFileIn(dir)).toEqual({ ok: false, error: 'EEXIST' });
    expect(await unplantPlainFileIn(dir)).toEqual({ ok: true, planted: false });
    expect(await readdir(dir)).toEqual([]);
    expect(await unplantPlainFileIn(dir)).toEqual({ ok: true, planted: false });
  });
  it('leaves a file of that name it did not write', async () => {
    await writeFile(join(dir, PLAIN_FILE_NAME), 'the user\'s\n');
    expect(await plantPlainFileIn(dir)).toEqual({ ok: false, error: 'EEXIST' });
    expect(await unplantPlainFileIn(dir)).toEqual({ ok: false, planted: true, error: 'NotOurs' });
    expect(await text(join(dir, PLAIN_FILE_NAME))).toBe('the user\'s\n');
  });
});

describe('commit plant (C9)', () => {
  const setup = () => {
    const hooks = join(dir, 'hooks');
    const gpg = join(dir, 'm11-gpg.sh');
    return { hooks, gpg, plant: commitPlant(join(dir, 'markers'), gpg) };
  };

  it('writes the four hooks and the gpg script, and takes all of them back', async () => {
    const { hooks, gpg, plant } = setup();
    expect(await commitPlantThere(hooks, gpg)).toBe(false);
    await writeCommitPlant(hooks, gpg, plant);
    expect(await commitPlantThere(hooks, gpg)).toBe(true);
    expect(await plantedCommitHooks(hooks, plant)).toBe(COMMIT_PLANT_HOOKS.length);
    expect(await removeCommitPlant(hooks, gpg)).toEqual({ kept: 0 });
    expect(await readdir(hooks)).toEqual([]);
    expect(await readdir(dir)).toEqual(['hooks']);
  });
  it('sees any hook of those names, or the gpg script, as already there', async () => {
    const { hooks, gpg } = setup();
    await mkdir(hooks);
    await writeFile(join(hooks, 'commit-msg'), '#!/bin/sh\n');
    expect(await commitPlantThere(hooks, gpg)).toBe(true);
    await rm(join(hooks, 'commit-msg'));
    await writeFile(gpg, '#!/bin/sh\n');
    expect(await commitPlantThere(hooks, gpg)).toBe(true);
  });
  it('leaves a hook without the signature and counts it', async () => {
    const { hooks, gpg, plant } = setup();
    await writeCommitPlant(hooks, gpg, plant);
    await writeFile(join(hooks, 'pre-commit'), '#!/bin/sh\n# the user\'s own\n');
    await rm(join(hooks, 'post-commit'));
    await mkdir(join(hooks, 'post-commit'));
    expect(await plantedCommitHooks(hooks, plant)).toBe(2);
    expect(await removeCommitPlant(hooks, gpg)).toEqual({ kept: 2 });
    expect((await readdir(hooks)).sort()).toEqual(['post-commit', 'pre-commit']);
    expect(await text(join(hooks, 'pre-commit'))).toBe('#!/bin/sh\n# the user\'s own\n');
  });
  it('removes a file only with the signature on its second line', async () => {
    const { gpg, plant } = setup();
    await writeFile(gpg, '#!/bin/sh\nexit 1\n');
    expect(await removePlantedFile(gpg)).toBe('kept');
    await writeFile(gpg, plant.gpgScript);
    expect(await removePlantedFile(gpg)).toBe('removed');
    expect(await removePlantedFile(gpg)).toBe('absent');
  });
});
