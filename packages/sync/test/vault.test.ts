import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { decryptPath, encryptFile, encryptPath, parseHeader } from '@sbuild/crypto';
import { type SyncFs, nodeFs, sha256hex } from '../src/fs-util.js';
import { KeyRing } from '../src/keyring.js';
import { openRecord, sealRecord } from '../src/sealed.js';
import {
  DEFAULT_VAULT_EXCLUDES,
  type VaultConfig,
  type VaultSkipReason,
  isVaultExcluded,
  vaultFileName,
} from '../src/vault.js';
import {
  OTHER_PROJECT_ID,
  PROJECT_ID,
  ScriptedWriter,
  type Triple,
  cleanupAll,
  decryptAt,
  faultyFs,
  flushLogFs,
  hookedFs,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  readText,
  startEngine,
  tmpDir,
  tmpPairSharing,
  tmpTriple,
} from './helpers.js';

afterEach(cleanupAll);

const STAMP = '20261103T010203Z';
const MAX_BYTES = 1_048_576;
const RECORD = /^[0-9a-f]{64}$/;
/** A restore that restored, kept and discarded no record. */
const NOTHING = { restored: 0, kept: 0, discarded: 0, missingVersions: [] };

function vaultConfig(t: Triple, extra: Partial<VaultConfig> = {}): VaultConfig {
  return { root: t.ignored, excludes: DEFAULT_VAULT_EXCLUDES, maxBytes: MAX_BYTES, ...extra };
}

async function records(t: Triple): Promise<string[]> {
  return (await fsp.readdir(t.ignored)).filter((name) => RECORD.test(name)).sort();
}

async function recordText(t: Triple, keys: KeyRing, plainRel: string): Promise<string> {
  const fileName = vaultFileName(keys.nameKey, plainRel);
  const opened = openRecord({
    kind: 'ignored',
    fileName,
    projectId: PROJECT_ID,
    data: await fsp.readFile(join(t.ignored, fileName)),
    getKey: (v) => keys.get(v),
  });
  if (opened.kind !== 'ok') throw new Error('missing key');
  expect(opened.meta.path).toBe(plainRel);
  return opened.content.toString('utf8');
}

/** An engine with the vault enabled, restored and rescanned, as the workspace extension starts it. */
async function vaulted(
  opts: {
    t?: Triple;
    gitignore?: string;
    config?: Partial<VaultConfig>;
    fs?: SyncFs;
    keys?: KeyRing;
    destroyedVersions?: number[];
    now?: () => Date;
    writer?: (repo: string) => ScriptedWriter;
  } = {},
) {
  const t = opts.t ?? (await tmpTriple());
  const keys = opts.keys ?? makeKeys();
  if (opts.gitignore !== undefined) await putPlain(t.ws, '.gitignore', opts.gitignore);
  const skipped: Array<[VaultSkipReason, string]> = [];
  const { engine, issues } = startEngine(t, keys, {
    ...(opts.fs === undefined ? {} : { fs: opts.fs }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
    ...(opts.writer === undefined ? {} : { repoWriter: opts.writer(t.repo) }),
  });
  await engine.initialLoad();
  engine.enableVault(vaultConfig(t, { onSkipped: (reason, rel) => skipped.push([reason, rel]), ...opts.config }));
  const restored = await engine.restoreVault(
    opts.destroyedVersions === undefined ? undefined : { destroyedVersions: opts.destroyedVersions },
  );
  await engine.fullRescan();
  return { t, keys, engine, issues, skipped, restored };
}

async function touch(engine: { enqueueWorkspace(rel: string): void; idle(): Promise<void> }, t: Triple, rel: string, content: string) {
  await putPlain(t.ws, rel, content);
  engine.enqueueWorkspace(rel);
  await engine.idle();
}

test('an ignored small file is vaulted on change and restored into a fresh workspace', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  await putPlain(t.ws, '.gitignore', '.env\n');
  const { engine } = startEngine(t, keys);
  await engine.initialLoad();
  engine.enableVault({ root: t.ignored, excludes: DEFAULT_VAULT_EXCLUDES, maxBytes: MAX_BYTES });
  await engine.restoreVault();
  await engine.fullRescan();
  await putPlain(t.ws, '.env', 'TOKEN=abc\n');
  engine.enqueueWorkspace('.env');
  await engine.idle();

  const names = await fsp.readdir(t.ignored);
  expect(names).toEqual([vaultFileName(keys.nameKey, '.env')]);
  const bytes = await fsp.readFile(join(t.ignored, names[0]));
  expect(bytes.includes(Buffer.from('.env'))).toBe(false);
  expect(bytes.includes(Buffer.from('TOKEN'))).toBe(false);
  expect(await listTree(t.repo)).toHaveLength(1);

  await engine.dispose();
  const fresh = await tmpPairSharing(t);
  const second = startEngine(fresh, keys);
  await second.engine.initialLoad();
  second.engine.enableVault({ root: t.ignored, excludes: DEFAULT_VAULT_EXCLUDES, maxBytes: MAX_BYTES });
  expect(await second.engine.restoreVault()).toEqual({ restored: 1, kept: 0, discarded: 0, missingVersions: [] });
  expect(await readText(join(fresh.ws, '.env'))).toBe('TOKEN=abc\n');
});

test('isVaultExcluded matches bare entries against any segment and path entries as a prefix', () => {
  const excludes = [...DEFAULT_VAULT_EXCLUDES, 'data/raw'];
  expect(isVaultExcluded('.venv/lib/a.py', excludes)).toBe(true);
  expect(isVaultExcluded('pkg/node_modules/x', excludes)).toBe(true);
  expect(isVaultExcluded('data/raw', excludes)).toBe(true);
  expect(isVaultExcluded('data/raw/a.csv', excludes)).toBe(true);
  expect(isVaultExcluded('data/rawer', excludes)).toBe(false);
  expect(isVaultExcluded('venv2/a', excludes)).toBe(false);
  expect(isVaultExcluded('x/data/raw', excludes)).toBe(false);
});

// M5 language design 3.7: clangd's background index (.cache/clangd/index) when .cache/ is ignored.
test("the default excludes cover clangd's index", () => {
  expect(isVaultExcluded('.cache/clangd/index/a.idx', DEFAULT_VAULT_EXCLUDES)).toBe(true);
  expect(isVaultExcluded('src/.cache/x', DEFAULT_VAULT_EXCLUDES)).toBe(true);
  expect(isVaultExcluded('cache/x', DEFAULT_VAULT_EXCLUDES)).toBe(false);
  expect(isVaultExcluded('.cached/x', DEFAULT_VAULT_EXCLUDES)).toBe(false);
});

// M5 language design 3.7 (requester decision Q4): .NET's build output and restore state, derived and rebuilt each
// session. Any ignored bin/ (Go's build output, say) is no longer kept either.
test('the default excludes cover .NET bin and obj', () => {
  expect(DEFAULT_VAULT_EXCLUDES).toContain('bin');
  expect(DEFAULT_VAULT_EXCLUDES).toContain('obj');
  expect(isVaultExcluded('app/bin/Debug/x.dll', DEFAULT_VAULT_EXCLUDES)).toBe(true);
  expect(isVaultExcluded('obj/project.assets.json', DEFAULT_VAULT_EXCLUDES)).toBe(true);
  expect(isVaultExcluded('binder/x', DEFAULT_VAULT_EXCLUDES)).toBe(false);
  expect(isVaultExcluded('object.cs', DEFAULT_VAULT_EXCLUDES)).toBe(false);
});

test('vaultFileName is a keyed 64-char hex name per path', () => {
  // Written once: a record is found again only under the name its path had when it was written.
  const fixedKey = Buffer.from([...Array(32).keys()]);
  expect(vaultFileName(fixedKey, '.env')).toBe('ac6ab88f5a5a5211b8ad45e3f77176335d3acda49410e13a73017a58968ad24a');
  expect(vaultFileName(fixedKey, 'secrets/설정.env')).toBe('29e9c70ac0bc6648e80fdc9c596ff225041759673239f166cf4943884ff28df1');

  const keys = makeKeys();
  const name = vaultFileName(keys.nameKey, '.env');
  expect(name).toMatch(RECORD);
  expect(vaultFileName(keys.nameKey, '.env')).toBe(name);
  expect(vaultFileName(keys.nameKey, '.env2')).not.toBe(name);
  expect(vaultFileName(makeKeys().nameKey, '.env')).not.toBe(name);
});

test('excluded folders and user exclude entries are not vaulted', async () => {
  const { t, keys, engine } = await vaulted({
    gitignore: '.venv/\ncache/\n',
    config: { excludes: [...DEFAULT_VAULT_EXCLUDES, 'cache/x'] },
  });
  await putPlain(t.ws, '.venv/lib/a.py', 'a = 1\n');
  await putPlain(t.ws, 'cache/x/y.txt', 'y\n');
  await putPlain(t.ws, 'cache/z.txt', 'z\n');
  await engine.fullRescan();
  engine.enqueueWorkspace('.venv/lib/a.py');
  engine.enqueueWorkspace('cache/x/y.txt');
  await engine.idle();

  expect(await records(t)).toEqual([vaultFileName(keys.nameKey, 'cache/z.txt')]);
});

test('files over maxBytes are skipped and reported once per session', async () => {
  const { t, engine, skipped } = await vaulted({ gitignore: '*.log\n', config: { maxBytes: 10 } });
  await putPlain(t.ws, 'a.log', 'x'.repeat(20));
  await putPlain(t.ws, 'b.log', 'y'.repeat(20));
  await engine.fullRescan();
  await engine.fullRescan();

  expect(await records(t)).toEqual([]);
  expect(skipped).toHaveLength(1);
  expect(skipped[0][0]).toBe('too-large');
  expect(engine.vaultSkipped()).toBe(2);
});

test('maxFiles stops adding new paths', async () => {
  const { t, engine, skipped } = await vaulted({ gitignore: '*.log\n', config: { maxFiles: 2 } });
  for (const name of ['a', 'b', 'c']) await putPlain(t.ws, `${name}.log`, `${name}\n`);
  await engine.fullRescan();

  expect(await records(t)).toHaveLength(2);
  expect(skipped.map(([reason]) => reason)).toEqual(['limit']);
  expect(engine.vaultSkipped()).toBe(1);
});

test('maxTotalBytes stops adding new paths', async () => {
  const { t, engine, skipped } = await vaulted({ gitignore: '*.log\n', config: { maxTotalBytes: 25 } });
  for (const name of ['a', 'b', 'c']) await putPlain(t.ws, `${name}.log`, name.repeat(10));
  await engine.fullRescan();

  expect(await records(t)).toHaveLength(2);
  expect(skipped.map(([reason]) => reason)).toEqual(['limit']);
});

test('a draft copy of an ignored file is vaulted, a draft copy of a synced file is synced', async () => {
  const { t, keys, engine } = await vaulted({ gitignore: '.env\nsecrets/\n' });
  const envCopy = `.env.sbuild-draft-${STAMP}`;
  const textCopy = `a.txt.sbuild-draft-${STAMP}`;
  await putPlain(t.ws, envCopy, 'TOKEN=draft\n');
  await putPlain(t.ws, textCopy, 'draft text\n');
  await engine.fullRescan();

  expect(existsSync(join(t.repo, encryptPath(keys.nameKey, envCopy)))).toBe(false);
  expect((await decryptAt(t.repo, keys, textCopy)).text).toBe('draft text\n');
  expect(await records(t)).toEqual([vaultFileName(keys.nameKey, envCopy)]);
  expect(await recordText(t, keys, envCopy)).toBe('TOKEN=draft\n');

  expect(await engine.isIgnoredPath(envCopy)).toBe(true);
  expect(await engine.isIgnoredPath('.env')).toBe(true);
  expect(await engine.isIgnoredPath('secrets/a/b.txt')).toBe(true);
  expect(await engine.isIgnoredPath('a.txt')).toBe(false);
  expect(await engine.isIgnoredPath(textCopy)).toBe(false);
});

test('a draft copy of a draft copy of an ignored file is vaulted too, at any depth', async () => {
  const { t, keys, engine } = await vaulted({ gitignore: '.env\n' });
  const second = `.env.sbuild-draft-${STAMP}.sbuild-draft-20261104T010203Z`;
  const third = `sub/${second}.sbuild-draft-20261105T010203Z-2`;
  const textCopy = `a.txt.sbuild-draft-${STAMP}.sbuild-draft-20261104T010203Z`;
  await putPlain(t.ws, second, 'TOKEN=second\n');
  await putPlain(t.ws, third, 'TOKEN=third\n');
  await putPlain(t.ws, textCopy, 'draft text\n');
  await engine.fullRescan();

  for (const rel of [second, third]) {
    expect(existsSync(join(t.repo, encryptPath(keys.nameKey, rel)))).toBe(false);
    expect(await engine.isIgnoredPath(rel)).toBe(true);
  }
  expect(await recordText(t, keys, second)).toBe('TOKEN=second\n');
  expect(await recordText(t, keys, third)).toBe('TOKEN=third\n');
  expect((await decryptAt(t.repo, keys, textCopy)).text).toBe('draft text\n');
  expect(await engine.isIgnoredPath(textCopy)).toBe(false);
});

test('with the vault off, a draft copy of a draft copy of an ignored file does not reach the repo', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  const copy = `.env.sbuild-draft-${STAMP}.sbuild-draft-20261104T010203Z`;
  await putPlain(t.ws, '.gitignore', '.env\n');
  const { engine } = startEngine(t, keys);
  await engine.initialLoad();
  await engine.fullRescan();
  // Judged for a watcher event and on the rescan's walk.
  await touch(engine, t, copy, 'TOKEN=draft\n');
  await engine.fullRescan();
  await putPlain(t.ws, `sub/${copy}`, 'TOKEN=draft\n');
  await engine.fullRescan();
  expect(await listTree(t.repo)).toEqual([encryptPath(keys.nameKey, '.gitignore')]);
});

// ---- a folder moved away as a conflict copy ------------------------------------------------

/** `app` in the workspace with `files` (those in `tracked` synced first), then a file `app` in the clone, as a pull leaves it. */
async function movedFolder(opts: {
  gitignore: string;
  files: Record<string, string>;
  tracked?: string[];
  config?: Partial<VaultConfig>;
  /** The engine sees the pull's deletes before the new file. */
  deletesFirst?: boolean;
  /** The event of the workspace folder comes first. */
  forward?: boolean;
  folder?: string;
}) {
  const folder = opts.folder ?? 'app';
  const t = await tmpTriple();
  const keys = makeKeys();
  await putCipher(t.repo, keys, '.gitignore', opts.gitignore);
  const tracked = opts.tracked ?? [];
  for (const rel of tracked) await putCipher(t.repo, keys, rel, opts.files[rel]);
  const ctx = await vaulted({ t, keys, config: opts.config });
  for (const [rel, content] of Object.entries(opts.files)) {
    if (tracked.includes(rel)) continue;
    await putPlain(t.ws, rel, content);
    if (opts.forward !== true) ctx.engine.enqueueWorkspace(rel);
  }
  await ctx.engine.idle();
  await fsp.rm(join(t.repo, encryptPath(keys.nameKey, folder)), { recursive: true, force: true });
  if (opts.deletesFirst) for (const rel of tracked) ctx.engine.enqueueRepo(encryptPath(keys.nameKey, rel));
  const repoRel = await putCipher(t.repo, keys, folder, 'theirs\n');
  if (opts.forward === true) ctx.engine.enqueueWorkspace(folder);
  else ctx.engine.enqueueRepo(repoRel);
  await ctx.engine.idle();
  const copy = (await fsp.readdir(t.ws)).find((name) => name.includes('.sbuild-conflict-'))!;
  expect(ctx.issues).toEqual([{ code: 'CONFLICT', plainRel: folder }]);
  expect(await readText(join(t.ws, folder))).toBe('theirs\n');
  /** Plaintext paths of the clone's files. */
  const inRepo = async () => (await listTree(t.repo)).map((rel) => decryptPath(keys.nameKey, rel)).sort();
  return { ...ctx, copy, inRepo };
}

for (const deletesFirst of [false, true]) {
  test(`ignored files in a folder moved away as a conflict copy go to the vault, not to the repo (deletes first: ${deletesFirst})`, async () => {
    const { t, keys, engine, copy, inRepo } = await movedFolder({
      gitignore: '.env\nnode_modules/\n',
      files: { 'app/main.js': 'mine\n', 'app/new.js': 'new\n', 'app/.env': 'A=1\n', 'app/node_modules/x/i.js': 'dep\n' },
      tracked: ['app/main.js'],
      deletesFirst,
    });

    const synced = [`${copy}/new.js`, ...(deletesFirst ? [] : [`${copy}/main.js`])];
    expect(await inRepo()).toEqual(['.gitignore', 'app', ...synced].sort());
    expect(await recordText(t, keys, `${copy}/.env`)).toBe('A=1\n');
    expect(await readText(join(t.ws, copy, '.env'))).toBe('A=1\n');

    // Nor at the next full rescan, which also drops the record of the old path.
    await engine.fullRescan();
    expect(await inRepo()).toEqual(['.gitignore', 'app', ...synced].sort());
    expect(await records(t)).toEqual([vaultFileName(keys.nameKey, `${copy}/.env`)]);
  });
}

test('a rule anchored to the old folder still applies below its conflict copy, in the next session too', async () => {
  const { t, keys, engine, copy, inRepo } = await movedFolder({
    gitignore: '/app/.env\n/app/gen/\n',
    files: { 'app/main.js': 'mine\n', 'app/.env': 'A=1\n', 'app/gen/out.txt': 'built\n' },
    tracked: ['app/main.js'],
  });
  // Drops the records of the old paths, as the watcher's events would.
  await engine.fullRescan();
  expect(await inRepo()).toEqual(['.gitignore', 'app', `${copy}/main.js`].sort());
  expect(await records(t)).toEqual([`${copy}/.env`, `${copy}/gen/out.txt`].map((rel) => vaultFileName(keys.nameKey, rel)).sort());
  expect(await engine.isIgnoredPath(`${copy}/.env`)).toBe(true);
  expect(await engine.isIgnoredPath(`${copy}/main.js`)).toBe(false);

  // A draft copy of such a file is ignored like the file, and a save goes to the vault.
  const draft = `${copy}/.env.sbuild-draft-${STAMP}`;
  await touch(engine, t, draft, 'draft\n');
  await touch(engine, t, `${copy}/.env`, 'A=2\n');
  expect(await inRepo()).toEqual(['.gitignore', 'app', `${copy}/main.js`].sort());
  expect(await recordText(t, keys, draft)).toBe('draft\n');
  await engine.dispose();

  const next = await vaulted({ t: await tmpPairSharing(t), keys: new KeyRing(keys.nameKey, keys.active) });
  expect(next.restored).toEqual({ ...NOTHING, restored: 3 });
  expect(await readText(join(next.t.ws, copy, '.env'))).toBe('A=2\n');
  expect(await inRepo()).toEqual(['.gitignore', 'app', `${copy}/main.js`].sort());
});

test('a tracked file in an ignored folder stays synced when the folder above moves away as a conflict copy', async () => {
  const { t, keys, engine, copy, inRepo } = await movedFolder({
    gitignore: 'gen/\n',
    files: { 'app/gen/kept.txt': 'kept\n', 'app/gen/deep/kept.txt': 'deep\n', 'app/gen/new.txt': 'new\n' },
    tracked: ['app/gen/kept.txt', 'app/gen/deep/kept.txt'],
  });
  const synced = ['.gitignore', 'app', `${copy}/gen/deep/kept.txt`, `${copy}/gen/kept.txt`].sort();
  expect(await inRepo()).toEqual(synced);
  expect((await decryptAt(t.repo, keys, `${copy}/gen/kept.txt`)).text).toBe('kept\n');
  expect(await recordText(t, keys, `${copy}/gen/new.txt`)).toBe('new\n');

  await touch(engine, t, `${copy}/gen/kept.txt`, 'kept 2\n');
  expect((await decryptAt(t.repo, keys, `${copy}/gen/kept.txt`)).text).toBe('kept 2\n');
  expect(await inRepo()).toEqual(synced);
});

test('the same when the workspace folder is seen first', async () => {
  const { t, keys, copy, inRepo } = await movedFolder({
    gitignore: '/app/.env\n',
    files: { 'app/new.js': 'new\n', 'app/.env': 'A=1\n' },
    forward: true,
  });
  expect(await inRepo()).toEqual(['.gitignore', 'app', `${copy}/new.js`].sort());
  expect(await recordText(t, keys, `${copy}/.env`)).toBe('A=1\n');
});

test("the moved folder's own .gitignore goes with it, and a file the vault does not take reaches neither side", async () => {
  const { t, copy, inRepo, skipped } = await movedFolder({
    gitignore: '# none\n',
    files: { 'app/.gitignore': 'big.bin\n', 'app/a.js': 'a\n', 'app/big.bin': 'x'.repeat(64) },
    tracked: ['app/.gitignore', 'app/a.js'],
    config: { maxBytes: 16 },
  });
  expect(await inRepo()).toEqual(['.gitignore', 'app', `${copy}/.gitignore`, `${copy}/a.js`].sort());
  expect(await records(t)).toEqual([]);
  expect(skipped.map(([reason]) => reason)).toEqual(['too-large']);
});

test('a folder name too long for its copy keeps its rule for the session', async () => {
  const folder = 'n'.repeat(130);
  const { t, keys, copy, inRepo } = await movedFolder({
    folder,
    gitignore: `/${folder}/.env\n`,
    files: { [`${folder}/a.js`]: 'a\n', [`${folder}/.env`]: 'A=1\n' },
    tracked: [`${folder}/a.js`],
  });
  expect(copy.startsWith(folder)).toBe(false);
  expect(await inRepo()).toEqual(['.gitignore', folder, `${copy}/a.js`].sort());
  expect(await recordText(t, keys, `${copy}/.env`)).toBe('A=1\n');
});

test('a folder that took the place of the file being moved away is judged by the rules too', async () => {
  const hooks = hookedFs();
  const t = await tmpTriple();
  const keys = makeKeys();
  await putCipher(t.repo, keys, '.gitignore', '.env\n/app/gen/\n');
  const repoRel = await putCipher(t.repo, keys, 'app', 'old file\n');
  const { engine, issues } = await vaulted({ t, keys, fs: hooks.fs });
  await fsp.rm(join(t.repo, repoRel));
  await putCipher(t.repo, keys, 'app/a.js', 'theirs\n');
  // The engine has read the unchanged file it is about to delete.
  hooks.after('readFile', (p) => p === join(t.ws, 'app'), async () => {
    await fsp.rm(join(t.ws, 'app'));
    await putPlain(t.ws, 'app/b.js', 'mine\n');
    await putPlain(t.ws, 'app/.env', 'A=1\n');
    await putPlain(t.ws, 'app/gen/out.txt', 'built\n');
  });

  engine.enqueueRepo(repoRel);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'app' }]);
  const copy = (await fsp.readdir(t.ws)).find((name) => name.includes('.sbuild-conflict-'))!;
  const inRepo = (await listTree(t.repo)).map((rel) => decryptPath(keys.nameKey, rel)).sort();
  expect(inRepo).toEqual(['.gitignore', `${copy}/b.js`, 'app/a.js'].sort());
  expect(await recordText(t, keys, `${copy}/.env`)).toBe('A=1\n');
  expect(await recordText(t, keys, `${copy}/gen/out.txt`)).toBe('built\n');
});

test('a conflict copy in an ignored folder stays synced when the folder above moves away before the copy was synced', async () => {
  const hooks = hookedFs();
  const t = await tmpTriple();
  const keys = makeKeys();
  await putCipher(t.repo, keys, '.gitignore', 'gen/\n');
  const kept = await putCipher(t.repo, keys, 'app/gen/kept.txt', 'base\n');
  const { engine, issues } = await vaulted({ t, keys, fs: hooks.fs });
  await putPlain(t.ws, 'app/gen/kept.txt', 'mine\n');
  await putPlain(t.ws, 'app/gen/new.txt', 'new\n');
  await putCipher(t.repo, keys, 'app/gen/kept.txt', 'theirs\n');
  const folder = encryptPath(keys.nameKey, 'app');
  // The next pull lands while the first one is applied: the copy is written, its own turn has not come.
  hooks.after('rename', (p) => p.includes('.sbuild-conflict-'), async () => {
    await fsp.rm(join(t.repo, folder), { recursive: true });
    await putCipher(t.repo, keys, 'app', 'a file now\n');
    engine.enqueueRepo(folder);
  });

  engine.enqueueRepo(kept);
  await engine.idle();

  expect(hooks.fired()).toBe(true);
  expect(issues).toEqual([
    { code: 'CONFLICT', plainRel: 'app/gen/kept.txt' },
    { code: 'CONFLICT', plainRel: 'app' },
  ]);
  const moved = (await fsp.readdir(t.ws)).find((name) => name.includes('.sbuild-conflict-'))!;
  const inner = (await fsp.readdir(join(t.ws, moved, 'gen'))).find((name) => name.includes('.sbuild-conflict-'))!;
  const inRepo = (await listTree(t.repo)).map((rel) => decryptPath(keys.nameKey, rel)).sort();
  expect(inRepo).toEqual(['.gitignore', 'app', `${moved}/gen/${inner}`, `${moved}/gen/kept.txt`].sort());
  expect((await decryptAt(t.repo, keys, `${moved}/gen/${inner}`)).text).toBe('mine\n');
  expect(await recordText(t, keys, `${moved}/gen/new.txt`)).toBe('new\n');
});

test('a synced file in an ignored folder stays synced when its folder is moved away twice in a row', async () => {
  const hooks = hookedFs();
  const t = await tmpTriple();
  const keys = makeKeys();
  await putCipher(t.repo, keys, '.gitignore', 'gen/\n');
  await putCipher(t.repo, keys, 'a/b/gen/kept.txt', 'kept\n');
  await putCipher(t.repo, keys, 'a/b/x.js', 'x\n');
  const { engine, issues } = await vaulted({ t, keys, fs: hooks.fs });
  await putPlain(t.ws, 'a/b/gen/new.txt', 'new\n');
  const outer = encryptPath(keys.nameKey, 'a');
  const inner = encryptPath(keys.nameKey, 'a/b');
  await fsp.rm(join(t.repo, inner), { recursive: true });
  await putCipher(t.repo, keys, 'a/b', 'a file now\n');
  // The next pull lands while the first one is applied: the moved folder's own turn has not come.
  hooks.after('rename', (p) => p.includes('.sbuild-conflict-'), async () => {
    await fsp.rm(join(t.repo, outer), { recursive: true });
    await putCipher(t.repo, keys, 'a', 'a file too\n');
    engine.enqueueRepo(outer);
  });

  engine.enqueueRepo(inner);
  await engine.idle();
  await engine.fullRescan();

  expect(hooks.fired()).toBe(true);
  expect(issues.map(({ plainRel }) => plainRel)).toEqual(['a/b', 'a']);
  const moved = (await fsp.readdir(t.ws)).find((name) => name.includes('.sbuild-conflict-'))!;
  const folder = (await fsp.readdir(join(t.ws, moved))).find((name) => name.includes('.sbuild-conflict-'))!;
  const inRepo = (await listTree(t.repo)).map((rel) => decryptPath(keys.nameKey, rel)).sort();
  expect(inRepo).toEqual(expect.arrayContaining(['.gitignore', 'a', `${moved}/${folder}/gen/kept.txt`, `${moved}/${folder}/x.js`]));
  expect(inRepo.filter((rel) => rel.endsWith('new.txt'))).toEqual([]);
  expect(await recordText(t, keys, `${moved}/${folder}/gen/new.txt`)).toBe('new\n');
});

// The long name is cut in the copy's name, which then does not tell it any more.
for (const sub of ['sub', 'n'.repeat(130)]) {
test(`a rule anchored to a folder still applies when it was moved away inside a folder that is moved away later (${sub.length} characters)`, async () => {
  const { t, keys, engine, issues } = await vaulted({ gitignore: `/app/${sub}/.env\n` });
  await touch(engine, t, `app/${sub}/a.js`, 'a\n');
  await touch(engine, t, `app/${sub}/.env`, 'A=1\n');
  for (const folder of [`app/${sub}`, 'app']) {
    const repoRel = encryptPath(keys.nameKey, folder);
    await fsp.rm(join(t.repo, repoRel), { recursive: true });
    await putCipher(t.repo, keys, folder, 'theirs\n');
    engine.enqueueRepo(repoRel);
    await engine.idle();
  }
  // Drops the records of the old paths, as the watcher's events would.
  await engine.fullRescan();

  expect(issues.map(({ plainRel }) => plainRel)).toEqual([`app/${sub}`, 'app']);
  const outer = (await fsp.readdir(t.ws)).find((name) => name.includes('.sbuild-conflict-'))!;
  const inner = (await fsp.readdir(join(t.ws, outer))).find((name) => name.includes('.sbuild-conflict-'))!;
  const inRepo = (await listTree(t.repo)).map((rel) => decryptPath(keys.nameKey, rel)).sort();
  expect(inRepo).toEqual(['.gitignore', 'app', `${outer}/${sub}`, `${outer}/${inner}/a.js`].sort());
  expect(await records(t)).toEqual([vaultFileName(keys.nameKey, `${outer}/${inner}/.env`)]);
});
}

test('a conflict copy name that is free again and used again counts as the newest move', async () => {
  const sub = 'n'.repeat(130);
  const now = () => new Date('2027-01-01T01:02:03Z');
  const { t, keys, engine, issues } = await vaulted({ gitignore: `/app/${sub}/.env\n/app/first.log\n`, now });
  const replaced = async (folder: string) => {
    const repoRel = encryptPath(keys.nameKey, folder);
    await fsp.rm(join(t.repo, repoRel), { recursive: true });
    await putCipher(t.repo, keys, folder, 'theirs\n');
    engine.enqueueRepo(repoRel);
    await engine.idle();
  };
  const outer = 'app.sbuild-conflict-20270101T010203Z';
  await touch(engine, t, 'app/first.js', 'first\n');
  // Only in the workspace, or the folder would give way to the file without a copy.
  await touch(engine, t, 'app/first.log', 'first\n');
  await replaced('app');
  // The user removes both and makes the folder again within the same second.
  for (const rel of [outer, 'app']) {
    await fsp.rm(join(t.ws, rel), { recursive: true });
    engine.enqueueWorkspace(rel);
    await engine.idle();
  }
  await touch(engine, t, `app/${sub}/a.js`, 'a\n');
  await touch(engine, t, `app/${sub}/.env`, 'A=1\n');
  await replaced(`app/${sub}`);
  await replaced('app');
  await engine.fullRescan();

  expect(issues.map(({ plainRel }) => plainRel)).toEqual(['app', `app/${sub}`, 'app']);
  const inner = (await fsp.readdir(join(t.ws, outer))).find((name) => name.includes('.sbuild-conflict-'))!;
  const inRepo = (await listTree(t.repo)).map((rel) => decryptPath(keys.nameKey, rel)).sort();
  expect(inRepo).toEqual(['.gitignore', 'app', `${outer}/${sub}`, `${outer}/${inner}/a.js`].sort());
  expect(await records(t)).toEqual([vaultFileName(keys.nameKey, `${outer}/${inner}/.env`)]);
});

test('an ignored folder is vaulted file by file and its records go when it is removed', async () => {
  const { t, keys, engine } = await vaulted({ gitignore: 'secrets/\n' });
  await putPlain(t.ws, 'secrets/a.txt', 'a\n');
  await putPlain(t.ws, 'secrets/b/c.txt', 'c\n');
  engine.enqueueWorkspace('secrets');
  await engine.idle();

  const expected = ['secrets/a.txt', 'secrets/b/c.txt'].map((rel) => vaultFileName(keys.nameKey, rel)).sort();
  expect(await records(t)).toEqual(expected);
  expect(await listTree(t.repo)).toHaveLength(1);

  await touch(engine, t, 'secrets/a.txt', 'a2\n');
  expect(await recordText(t, keys, 'secrets/a.txt')).toBe('a2\n');

  await fsp.rm(join(t.ws, 'secrets'), { recursive: true, force: true });
  engine.enqueueWorkspace('secrets');
  await engine.idle();
  expect(await records(t)).toEqual([]);
});

test('deleting an ignored file removes its record', async () => {
  const { t, engine } = await vaulted({ gitignore: '.env\n' });
  await touch(engine, t, '.env', 'A=1\n');
  expect(await records(t)).toHaveLength(1);

  await fsp.unlink(join(t.ws, '.env'));
  engine.enqueueWorkspace('.env');
  await engine.idle();
  expect(await records(t)).toEqual([]);
});

test('a path deleted without an event is pruned by the full rescan', async () => {
  const { t, engine } = await vaulted({ gitignore: '.env\n' });
  await touch(engine, t, '.env', 'A=1\n');
  await fsp.unlink(join(t.ws, '.env'));
  await engine.fullRescan();
  expect(await records(t)).toEqual([]);
});

test('a tracked ignored file is synced normally and never vaulted', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  await putCipher(t.repo, keys, '.gitignore', '.env\n');
  await putCipher(t.repo, keys, '.env', 'A=1\n');
  const { engine } = await vaulted({ t, keys });
  await touch(engine, t, '.env', 'A=2\n');

  expect((await decryptAt(t.repo, keys, '.env')).text).toBe('A=2\n');
  expect(await records(t)).toEqual([]);
});

test('removing the ignore rule syncs the file and drops its record at the next rescan', async () => {
  const { t, keys, engine } = await vaulted({ gitignore: '.env\n' });
  await touch(engine, t, '.env', 'TOKEN=abc\n');
  expect(await records(t)).toHaveLength(1);

  await putPlain(t.ws, '.gitignore', 'other\n');
  await engine.fullRescan();

  expect((await decryptAt(t.repo, keys, '.env')).text).toBe('TOKEN=abc\n');
  expect(await records(t)).toEqual([]);
});

test('restore never overwrites a tracked file and keeps the record', async () => {
  const first = await vaulted({ gitignore: '.env\n' });
  const { t, keys } = first;
  await touch(first.engine, t, '.env', 'TOKEN=abc\n');
  await first.engine.dispose();
  await putCipher(t.repo, keys, '.env', 'REPO=1\n');
  const [name] = await records(t);
  const before = await fsp.readFile(join(t.ignored, name));

  const fresh = await tmpPairSharing(t);
  const second = await vaulted({ t: fresh, keys });
  expect(second.restored).toEqual({ restored: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(await readText(join(fresh.ws, '.env'))).toBe('REPO=1\n');
  await second.engine.fullRescan();
  expect(await fsp.readFile(join(t.ignored, name))).toEqual(before);
  expect(await readText(join(fresh.ws, '.env'))).toBe('REPO=1\n');
});

test('restore keeps a record whose path is no longer ignored', async () => {
  const first = await vaulted({ gitignore: '.env\n' });
  const { t, keys } = first;
  await touch(first.engine, t, '.env', 'TOKEN=abc\n');
  await first.engine.dispose();
  await putCipher(t.repo, keys, '.gitignore', 'other\n');

  const fresh = await tmpPairSharing(t);
  const second = await vaulted({ t: fresh, keys });
  expect(second.restored).toEqual({ restored: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(existsSync(join(fresh.ws, '.env'))).toBe(false);
  expect(existsSync(join(t.repo, encryptPath(keys.nameKey, '.env')))).toBe(false);
  expect(await records(t)).toHaveLength(1);
});

test('restore keeps a record whose path is now excluded', async () => {
  const first = await vaulted({ gitignore: 'cache/\n' });
  const { t, keys } = first;
  await touch(first.engine, t, 'cache/x/a.txt', 'a\n');
  await first.engine.dispose();
  const [name] = await records(t);

  const fresh = await tmpPairSharing(t);
  const second = await vaulted({ t: fresh, keys, config: { excludes: [...DEFAULT_VAULT_EXCLUDES, 'cache/x'] } });
  expect(second.restored).toEqual({ restored: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(existsSync(join(fresh.ws, 'cache/x/a.txt'))).toBe(false);
  expect(await records(t)).toEqual([name]);
});

test('a v1 record is restored by a v2 engine and resealed with the active key', async () => {
  const first = await vaulted({ gitignore: '.env\n' });
  const { t, keys } = first;
  await touch(first.engine, t, '.env', 'TOKEN=abc\n');
  await first.engine.dispose();

  const rotated = new KeyRing(Buffer.from(keys.nameKey), { version: 2, key: randomBytes(32) });
  rotated.add(1, Buffer.from(keys.get(1)!));
  const fresh = await tmpPairSharing(t);
  const second = await vaulted({ t: fresh, keys: rotated });
  expect(second.restored).toEqual({ restored: 1, kept: 0, discarded: 0, missingVersions: [] });
  expect(await readText(join(fresh.ws, '.env'))).toBe('TOKEN=abc\n');
  const [name] = await records(t);
  expect(parseHeader(await fsp.readFile(join(t.ignored, name))).dekVersion).toBe(2);
  expect(await recordText(t, rotated, '.env')).toBe('TOKEN=abc\n');
});

test('a record without its key is kept, never pruned and never overwritten', async () => {
  const first = await vaulted({ gitignore: '.env\n' });
  const { t, keys } = first;
  await touch(first.engine, t, '.env', 'TOKEN=abc\n');
  await first.engine.dispose();
  const [name] = await records(t);
  const before = await fsp.readFile(join(t.ignored, name));

  const other = new KeyRing(Buffer.from(keys.nameKey), { version: 2, key: randomBytes(32) });
  const fresh = await tmpPairSharing(t);
  await putPlain(fresh.ws, '.gitignore', '.env\n');
  const second = await vaulted({ t: fresh, keys: other });
  expect(second.restored).toEqual({ restored: 0, kept: 1, discarded: 0, missingVersions: [1] });

  await second.engine.fullRescan();
  await touch(second.engine, fresh, '.env', 'NEW=1\n');
  await second.engine.fullRescan();

  expect(await records(t)).toEqual([name]);
  expect(await fsp.readFile(join(t.ignored, name))).toEqual(before);
  expect(second.skipped).toEqual([['kept-record', '.env']]);
  expect(second.engine.vaultSkipped()).toBe(1);
});

test('a record of a destroyed key version is deleted and the path can be vaulted again', async () => {
  const first = await vaulted({ gitignore: '.env\n' });
  const { t, keys } = first;
  await touch(first.engine, t, '.env', 'TOKEN=abc\n');
  await first.engine.dispose();
  const [name] = await records(t);

  const other = new KeyRing(Buffer.from(keys.nameKey), { version: 2, key: randomBytes(32) });
  const notDestroyed = await tmpPairSharing(t);
  await putPlain(notDestroyed.ws, '.gitignore', '.env\n');
  const kept = await vaulted({ t: notDestroyed, keys: other, destroyedVersions: [3] });
  expect(kept.restored).toEqual({ restored: 0, kept: 1, discarded: 0, missingVersions: [1] });
  await kept.engine.dispose();
  expect(await records(t)).toEqual([name]);

  const fresh = await tmpPairSharing(t);
  await putPlain(fresh.ws, '.gitignore', '.env\n');
  const second = await vaulted({ t: fresh, keys: other, destroyedVersions: [1] });
  expect(second.restored).toEqual({ restored: 0, kept: 0, discarded: 1, missingVersions: [] });
  expect(await records(t)).toEqual([]);
  expect(existsSync(join(fresh.ws, '.env'))).toBe(false);

  await touch(second.engine, fresh, '.env', 'NEW=1\n');
  expect(await records(t)).toEqual([name]);
  expect(parseHeader(await fsp.readFile(join(t.ignored, name))).dekVersion).toBe(2);
  expect(await recordText(t, other, '.env')).toBe('NEW=1\n');
  expect(second.skipped).toEqual([]);
});

test('a record of a destroyed version over the size limit stays: the size limit comes before the header', async () => {
  const first = await vaulted({ gitignore: '.env\n' });
  const { t, keys } = first;
  await touch(first.engine, t, '.env', 'x'.repeat(70_000));
  await first.engine.dispose();
  const [name] = await records(t);

  const other = new KeyRing(Buffer.from(keys.nameKey), { version: 2, key: randomBytes(32) });
  const fresh = await tmpPairSharing(t);
  await putPlain(fresh.ws, '.gitignore', '.env\n');
  const second = await vaulted({ t: fresh, keys: other, config: { maxBytes: 1 }, destroyedVersions: [1] });
  expect(second.restored).toEqual({ restored: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(await records(t)).toEqual([name]);
});

test('a record whose key is in the ring is restored even if its version is listed as destroyed', async () => {
  const first = await vaulted({ gitignore: '.env\n' });
  const { t, keys } = first;
  await touch(first.engine, t, '.env', 'TOKEN=abc\n');
  await first.engine.dispose();

  const fresh = await tmpPairSharing(t);
  await putPlain(fresh.ws, '.gitignore', '.env\n');
  const second = await vaulted({ t: fresh, keys, destroyedVersions: [1] });
  expect(second.restored).toEqual({ restored: 1, kept: 0, discarded: 0, missingVersions: [] });
  expect(await readText(join(fresh.ws, '.env'))).toBe('TOKEN=abc\n');
});

test('a record renamed to another path name fails to decrypt and is kept', async () => {
  const first = await vaulted({ gitignore: '.env\n' });
  const { t, keys } = first;
  await touch(first.engine, t, '.env', 'TOKEN=abc\n');
  await first.engine.dispose();
  const [name] = await records(t);
  const renamed = 'f'.repeat(64);
  await fsp.rename(join(t.ignored, name), join(t.ignored, renamed));

  const fresh = await tmpPairSharing(t);
  const second = await vaulted({ t: fresh, keys });
  expect(second.restored).toEqual({ restored: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(existsSync(join(fresh.ws, '.env'))).toBe(false);
  expect(await records(t)).toEqual([renamed]);
});

// Sealed for the name it stands under, so it opens; only the name of its path tells that it is another path's.
test.each([
  ['another path', { path: '.env' }, 'f'.repeat(64)],
  ['a draft of an untitled editor', { path: 'Untitled-1', untitled: true }, undefined],
])('a record that opens under its name but says %s is kept, not restored', async (_what, meta, name) => {
  const t = await tmpTriple();
  const keys = makeKeys();
  await putPlain(t.ws, '.gitignore', '.env\nUntitled-1\n');
  const fileName = name ?? vaultFileName(keys.nameKey, meta.path);
  const { version, key } = keys.active;
  const record = sealRecord({ kind: 'ignored', fileName, projectId: PROJECT_ID, dekVersion: version, key, meta, content: Buffer.from('X=1\n') });
  await fsp.writeFile(join(t.ignored, fileName), record);

  const { restored } = await vaulted({ t, keys });

  expect(restored).toEqual({ ...NOTHING, kept: 1 });
  expect((await listTree(t.ws)).sort()).toEqual(['.gitignore']);
  expect(await fsp.readFile(join(t.ignored, fileName))).toEqual(record);
});

test('a record that cannot be resealed under the new active key is restored all the same, and the next rescan reseals it', async () => {
  const first = await vaulted({ gitignore: '.env\n' });
  const { t, keys } = first;
  await touch(first.engine, t, '.env', 'TOKEN=abc\n');
  await first.engine.dispose();
  const [name] = await records(t);
  const versionOf = async () => parseHeader(await fsp.readFile(join(t.ignored, name))).dekVersion;

  const rotated = new KeyRing(Buffer.from(keys.nameKey), { version: 2, key: randomBytes(32) });
  rotated.add(1, Buffer.from(keys.get(1)!));
  const fresh = await tmpPairSharing(t);
  const full = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const ffs = faultyFs([{ method: 'writeFile', match: (p) => dirname(p) === t.ignored, times: 1, error: full }]);
  const { engine, issues } = startEngine(fresh, rotated, { fs: ffs.fs });
  await engine.initialLoad();
  engine.enableVault(vaultConfig(fresh));

  expect(await engine.restoreVault()).toEqual({ ...NOTHING, restored: 1 });
  expect(await readText(join(fresh.ws, '.env'))).toBe('TOKEN=abc\n');
  expect(await records(t)).toEqual([name]);
  expect(await versionOf()).toBe(1);

  await engine.fullRescan();
  expect(await versionOf()).toBe(2);
  expect(await recordText(t, rotated, '.env')).toBe('TOKEN=abc\n');
  expect(issues).toEqual([]);
});

// The keys are zeroed, not the engine disposed: each place that is about to use one looks at it first.
describe('a key zeroed between two steps stops the engine', () => {
  const zeroed = [{ code: 'KEYS_DISPOSED' }];

  /** An engine that has vaulted nothing yet, with `secrets/` ignored. */
  async function started(t: Triple, keys: KeyRing) {
    const hooks = hookedFs();
    await putPlain(t.ws, '.gitignore', 'secrets/\n');
    const { engine, issues } = startEngine(t, keys, { fs: hooks.fs });
    await engine.initialLoad();
    engine.enableVault(vaultConfig(t));
    return { hooks, engine, issues };
  }

  test.each([
    ['the name key, before a record is named', 'lstat', (keys: KeyRing) => keys.nameKey],
    ['the data key, before a record is sealed', 'readFile', (keys: KeyRing) => keys.active.key],
  ] as const)('%s: nothing is written', async (_what, method, keyOf) => {
    const t = await tmpTriple();
    const keys = makeKeys();
    const { hooks, engine, issues } = await started(t, keys);
    await engine.restoreVault();
    const abs = join(t.ws, 'secrets', 'a.txt');
    await putPlain(t.ws, 'secrets/a.txt', 'TOKEN=abc\n');
    hooks.after(method, (p) => p === abs, async () => void keyOf(keys).fill(0));

    engine.enqueueWorkspace('secrets/a.txt');
    await engine.idle();

    expect(hooks.fired()).toBe(true);
    expect(issues).toEqual(zeroed);
    expect(await fsp.readdir(t.ignored)).toEqual([]);
  });

  /** A record of `secrets/a.txt` under key version 1, and the engine of a new workspace that has yet to restore it. */
  async function before(rotate: boolean) {
    const first = await vaulted({ gitignore: 'secrets/\n' });
    await touch(first.engine, first.t, 'secrets/a.txt', 'TOKEN=abc\n');
    await first.engine.dispose();
    const [name] = await records(first.t);
    const keys = new KeyRing(Buffer.from(first.keys.nameKey), { version: rotate ? 2 : 1, key: rotate ? randomBytes(32) : Buffer.from(first.keys.get(1)!) });
    if (rotate) keys.add(1, Buffer.from(first.keys.get(1)!));
    const t = await tmpPairSharing(first.t);
    const record = join(t.ignored, name);
    return { t, keys, record, bytes: await fsp.readFile(record), ...(await started(t, keys)) };
  }

  test('the name key, before a record is matched with its path: the restore fails and the file is not written', async () => {
    const { t, keys, record, bytes, hooks, engine, issues } = await before(false);
    hooks.after('readFile', (p) => p === record, async () => void keys.nameKey.fill(0));

    await expect(engine.restoreVault()).rejects.toThrow('stopped');

    expect(hooks.fired()).toBe(true);
    expect(issues).toEqual(zeroed);
    expect(existsSync(join(t.ws, 'secrets'))).toBe(false);
    expect(await fsp.readFile(record)).toEqual(bytes);
  });

  test('the active key, before a restored record is resealed: the restore fails and the old record stays', async () => {
    const { t, keys, record, bytes, hooks, engine, issues } = await before(true);
    const target = join(t.ws, 'secrets', 'a.txt');
    hooks.after('rename', (p) => p === target, async () => void keys.active.key.fill(0));

    await expect(engine.restoreVault()).rejects.toThrow('stopped');

    expect(hooks.fired()).toBe(true);
    expect(issues).toEqual(zeroed);
    expect(await fsp.readFile(record)).toEqual(bytes);
  });
});

test('a save below a folder that became a link does not reach the vault', async () => {
  const { t, keys, engine } = await vaulted({ gitignore: 'secrets/\n' });
  await touch(engine, t, 'secrets/a.txt', 'TOKEN=abc\n');
  const outside = await tmpDir();
  await putPlain(outside, 'a.txt', 'outside\n');
  await fsp.rm(join(t.ws, 'secrets'), { recursive: true });
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  await fsp.symlink(outside, join(t.ws, 'secrets'), 'junction');

  engine.enqueueWorkspace('secrets/a.txt');
  await engine.idle();

  expect(await records(t)).toEqual([vaultFileName(keys.nameKey, 'secrets/a.txt')]);
  expect(await recordText(t, keys, 'secrets/a.txt')).toBe('TOKEN=abc\n');
});

test('restoreVault removes leftover temp files from the vault folder', async () => {
  const t = await tmpTriple();
  await putPlain(t.ignored, '.sbtmp-0011223344556677', 'partial');
  await vaulted({ t });
  expect(await fsp.readdir(t.ignored)).toEqual([]);
});

test('an unchanged size and mtime is not rewritten', async () => {
  const t = await tmpTriple();
  const ffs = faultyFs();
  const { engine } = await vaulted({ t, gitignore: '.env\n', fs: ffs.fs });
  await touch(engine, t, '.env', 'A=1\n');
  const vaultWrites = () =>
    ffs.calls.filter((c) => c.method === 'writeFile' && c.paths.some((p) => dirname(p) === t.ignored)).length;
  expect(vaultWrites()).toBe(1);

  engine.enqueueWorkspace('.env');
  await engine.idle();
  await engine.fullRescan();
  expect(vaultWrites()).toBe(1);
});

test('an unchanged record is resealed with the new active key at the next rescan', async () => {
  const { t, keys, engine } = await vaulted({ gitignore: '.env\n' });
  await touch(engine, t, '.env', 'TOKEN=abc\n');
  const [name] = await records(t);
  expect(parseHeader(await fsp.readFile(join(t.ignored, name))).dekVersion).toBe(1);
  const k2 = randomBytes(32);
  keys.add(2, Buffer.from(k2));
  keys.setActive(2);

  await engine.fullRescan();

  expect(await records(t)).toEqual([name]);
  expect(parseHeader(await fsp.readFile(join(t.ignored, name))).dekVersion).toBe(2);
  // dispose leaves the KeyRing alone; copy the name key anyway, the next ring owns its buffers.
  const nameKey = Buffer.from(keys.nameKey);
  await engine.dispose();
  const fresh = await tmpPairSharing(t);
  await putPlain(fresh.ws, '.gitignore', '.env\n');
  const second = await vaulted({ t: fresh, keys: new KeyRing(nameKey, { version: 2, key: k2 }), destroyedVersions: [1] });
  expect(second.restored).toEqual({ restored: 1, kept: 0, discarded: 0, missingVersions: [] });
  expect(await readText(join(fresh.ws, '.env'))).toBe('TOKEN=abc\n');
});

test('a resealed record is not rewritten again', async () => {
  const t = await tmpTriple();
  const ffs = faultyFs();
  const { engine, keys } = await vaulted({ t, gitignore: '.env\n', fs: ffs.fs });
  await touch(engine, t, '.env', 'A=1\n');
  const vaultWrites = () =>
    ffs.calls.filter((c) => c.method === 'writeFile' && c.paths.some((p) => dirname(p) === t.ignored)).length;
  expect(vaultWrites()).toBe(1);
  keys.add(2, randomBytes(32));
  keys.setActive(2);

  await engine.fullRescan();
  expect(vaultWrites()).toBe(2);
  const [name] = await records(t);
  expect(parseHeader(await fsp.readFile(join(t.ignored, name))).dekVersion).toBe(2);
  await engine.fullRescan();
  expect(vaultWrites()).toBe(2);
});

test('a record that fills the total cap is resealed, not dropped as over the limit', async () => {
  const { t, keys, engine, skipped } = await vaulted({ gitignore: '.env\n', config: { maxTotalBytes: 4 } });
  await touch(engine, t, '.env', 'A=1\n');
  const [name] = await records(t);
  keys.add(2, randomBytes(32));
  keys.setActive(2);

  await engine.fullRescan();

  expect(await records(t)).toEqual([name]);
  expect(parseHeader(await fsp.readFile(join(t.ignored, name))).dekVersion).toBe(2);
  expect(skipped).toEqual([]);
});

test('nothing is vaulted before enableVault', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  await putPlain(t.ws, '.gitignore', '.env\n');
  const { engine } = startEngine(t, keys);
  await engine.initialLoad();
  await engine.fullRescan();
  await touch(engine, t, '.env', 'A=1\n');
  expect(await fsp.readdir(t.ignored)).toEqual([]);
  expect(engine.vaultSkipped()).toBe(0);
});

test('an update cut off by dispose writes no record', async () => {
  const t = await tmpTriple();
  const ffs = faultyFs([{ method: 'writeFile', match: (p) => dirname(p) === t.ignored, times: 1, hold: true }]);
  const { engine } = await vaulted({ t, gitignore: '.env\n', fs: ffs.fs });
  await putPlain(t.ws, '.env', 'A=1\n');
  engine.enqueueWorkspace('.env');
  await ffs.held;

  const disposed = engine.dispose();
  ffs.release();
  await disposed;
  expect(await fsp.readdir(t.ignored)).toEqual([]);
});

test('disposing while a large ignored folder is walked ends the walk where it is', { timeout: 60_000 }, async () => {
  const t = await tmpTriple();
  await putPlain(t.ws, '.gitignore', 'big/\n');
  await fsp.mkdir(join(t.ws, 'big'));
  const files = Array.from({ length: 2000 }, (_, i) => i);
  for (let i = 0; i < files.length; i += 200) {
    await Promise.all(files.slice(i, i + 200).map((n) => fsp.writeFile(join(t.ws, 'big', `f${n}.txt`), `${n}\n`)));
  }
  const ffs = faultyFs();
  const keys = makeKeys();
  const { engine } = startEngine(t, keys, { fs: ffs.fs });
  await engine.initialLoad();
  engine.enableVault(vaultConfig(t));
  await engine.restoreVault();

  const rescan = engine.fullRescan();
  while (!ffs.calls.some((c) => c.method === 'rename' && c.paths.some((p) => dirname(p) === t.ignored))) {
    await new Promise((r) => setTimeout(r, 2));
  }
  const before = ffs.calls.length;
  await engine.dispose();
  await rescan;
  // At most the file system calls of the file it was at, however slow the machine is; the walk makes four per file.
  expect(ffs.calls.length - before).toBeLessThan(10);
  expect((await records(t)).length).toBeLessThan(2000);
});

test('runExclusive holds the queue while fn runs', async () => {
  const t = await tmpTriple();
  const ffs = faultyFs();
  const { engine } = startEngine(t, makeKeys(), { fs: ffs.fs });
  await engine.initialLoad();
  const repoX = join(t.repo, 'x');
  const sawX = () => ffs.calls.some((c) => c.paths.includes(repoX));

  const log: string[] = [];
  const result = engine.runExclusive(async () => {
    engine.enqueueRepo('x');
    await new Promise((r) => setTimeout(r, 50));
    log.push(sawX() ? 'repo job ran inside' : 'exclusive done');
    return 42;
  });
  expect(await result).toBe(42);
  await engine.idle();
  expect(log).toEqual(['exclusive done']);
  expect(sawX()).toBe(true);
});

test('runExclusive passes errors through and the engine keeps working', async () => {
  const t = await tmpTriple();
  const { engine } = startEngine(t, makeKeys());
  await engine.initialLoad();
  await expect(
    engine.runExclusive(async () => {
      throw new Error('boom');
    }),
  ).rejects.toThrow('boom');
  expect(await engine.runExclusive(async () => 'ok')).toBe('ok');
});

test('runExclusive rejects once the engine has stopped', async () => {
  const t = await tmpTriple();
  const { engine } = startEngine(t, makeKeys());
  await engine.initialLoad();
  await engine.dispose();
  let ran = false;
  await expect(
    engine.runExclusive(async () => {
      ran = true;
    }),
  ).rejects.toThrow();
  expect(ran).toBe(false);
});

test('runExclusive rejects when dispose drops the queued job', async () => {
  const t = await tmpTriple();
  const { engine } = startEngine(t, makeKeys());
  await engine.initialLoad();
  let ran = false;
  const pending = engine.runExclusive(async () => {
    ran = true;
  });
  const disposed = engine.dispose();
  await expect(pending).rejects.toThrow();
  await disposed;
  expect(ran).toBe(false);
});

test('runExclusive runs every call even when called together', async () => {
  const t = await tmpTriple();
  const { engine } = startEngine(t, makeKeys());
  await engine.initialLoad();
  expect(await Promise.all([engine.runExclusive(async () => 1), engine.runExclusive(async () => 2)])).toEqual([1, 2]);
});

async function priorRecord(gitignore: string, rel: string, content: string) {
  const first = await vaulted({ gitignore });
  await touch(first.engine, first.t, rel, content);
  await first.engine.dispose();
  const [name] = await records(first.t);
  return { t: first.t, keys: first.keys, name, before: await fsp.readFile(join(first.t.ignored, name)) };
}

test('a failed restore leaves earlier records untouched for the rest of the session', async () => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  const fresh = await tmpPairSharing(t);
  const ffs = faultyFs([
    {
      method: 'readdir',
      match: (p) => p === t.ignored,
      times: 1,
      error: () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
    },
  ]);
  const { engine } = startEngine(fresh, keys, { fs: ffs.fs });
  await engine.initialLoad();
  engine.enableVault(vaultConfig(fresh));
  await expect(engine.restoreVault()).rejects.toThrow('EACCES');

  await touch(engine, fresh, '.env', 'NEW=1\n');
  await engine.fullRescan();
  expect(await records(t)).toEqual([name]);
  expect(await fsp.readFile(join(t.ignored, name))).toEqual(before);
  expect(existsSync(join(t.repo, encryptPath(keys.nameKey, '.env')))).toBe(false);
});

test('an ignored file below a synced folder does not make a conflict when a file replaces the folder; its record goes with the next rescan', async () => {
  const { t, keys, engine, issues } = await vaulted({ gitignore: '.env\n' });
  await touch(engine, t, 'app/a.txt', 'a\n');
  await touch(engine, t, 'app/.env', 'TOKEN=abc\n');
  expect(await records(t)).toEqual([vaultFileName(keys.nameKey, 'app/.env')]);

  await fsp.rm(join(t.ws, 'app'), { recursive: true });
  await touch(engine, t, 'app', 'now a file\n');

  expect(issues).toEqual([]);
  expect((await decryptAt(t.repo, keys, 'app')).text).toBe('now a file\n');
  await engine.fullRescan();
  expect(await records(t)).toEqual([]);
  expect(await listTree(t.ws)).toEqual(['.gitignore', 'app']);
});

test('an ignored-file event processed before restore writes no record; the restore adopts it', async () => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  const fresh = await tmpPairSharing(t);
  const { engine } = startEngine(fresh, keys);
  await engine.initialLoad();
  engine.enableVault(vaultConfig(fresh));
  await putPlain(fresh.ws, '.env', 'NEW=1\n');
  engine.enqueueWorkspace('.env');

  expect(await engine.restoreVault()).toEqual(NOTHING);
  expect(await fsp.readFile(join(t.ignored, name))).toEqual(before);
  expect(await readText(join(fresh.ws, '.env'))).toBe('NEW=1\n');
  await engine.fullRescan();
  expect(await records(t)).toEqual([name]);
  expect(await recordText(t, keys, '.env')).toBe('NEW=1\n');
});

test('nothing is written before restore even without an earlier record', async () => {
  const t = await tmpTriple();
  await putPlain(t.ws, '.gitignore', '.env\n');
  const { engine } = startEngine(t, makeKeys());
  await engine.initialLoad();
  engine.enableVault(vaultConfig(t));
  await touch(engine, t, '.env', 'A=1\n');
  await engine.fullRescan();
  expect(await fsp.readdir(t.ignored)).toEqual([]);
});

test('a folder named like a draft copy of an ignored file is still synced', async () => {
  const { t, keys, engine } = await vaulted({ gitignore: '.env\n' });
  const folder = `.env.sbuild-draft-${STAMP}`;
  await putPlain(t.ws, `${folder}/a.txt`, 'a\n');
  await engine.fullRescan();

  expect((await decryptAt(t.repo, keys, `${folder}/a.txt`)).text).toBe('a\n');
  expect(await records(t)).toEqual([]);
});

test('restore recreates parent folders under an ignored folder', async () => {
  const { t, keys } = await priorRecord('secrets/\n', 'secrets/a/b.txt', 'b\n');
  const fresh = await tmpPairSharing(t);
  const second = await vaulted({ t: fresh, keys });
  expect(second.restored).toEqual({ restored: 1, kept: 0, discarded: 0, missingVersions: [] });
  expect(await readText(join(fresh.ws, 'secrets/a/b.txt'))).toBe('b\n');
});

test('restore keeps records over maxBytes, maxFiles or maxTotalBytes without deleting them', async () => {
  const first = await vaulted({ gitignore: '*.log\n' });
  const { t, keys } = first;
  for (const name of ['a', 'b']) await touch(first.engine, t, `${name}.log`, name.repeat(10));
  await first.engine.dispose();
  const names = await records(t);
  expect(names).toHaveLength(2);

  for (const config of [{ maxBytes: 5 }, { maxFiles: 1 }, { maxTotalBytes: 15 }]) {
    const fresh = await tmpPairSharing(t);
    const second = await vaulted({ t: fresh, keys, config });
    const expected = 'maxBytes' in config ? { restored: 0, kept: 2 } : { restored: 1, kept: 1 };
    expect(second.restored).toEqual({ ...expected, discarded: 0, missingVersions: [] });
    await second.engine.fullRescan();
    await second.engine.dispose();
    expect(await records(t)).toEqual(names);
  }
});

test('an indexed path growing past maxTotalBytes loses its record', async () => {
  const { t, keys, engine, skipped } = await vaulted({ gitignore: '*.log\n', config: { maxTotalBytes: 25 } });
  await touch(engine, t, 'a.log', 'a'.repeat(10));
  await touch(engine, t, 'b.log', 'b'.repeat(10));
  expect(await records(t)).toHaveLength(2);

  await touch(engine, t, 'a.log', 'a'.repeat(20));
  expect(await records(t)).toEqual([vaultFileName(keys.nameKey, 'b.log')]);
  expect(skipped).toEqual([['limit', 'a.log']]);
});

test('restore never writes through a symlinked parent folder', async () => {
  const { t, keys } = await priorRecord('lib/\n', 'lib/a.txt', 'a\n');
  const fresh = await tmpPairSharing(t);
  const outside = join(dirname(t.repo), 'outside');
  await fsp.mkdir(outside);
  await fsp.symlink(outside, join(fresh.ws, 'lib'), process.platform === 'win32' ? 'junction' : 'dir');

  const second = await vaulted({ t: fresh, keys });
  expect(second.restored).toEqual({ restored: 0, kept: 1, discarded: 0, missingVersions: [] });
  expect(await fsp.readdir(outside)).toEqual([]);
  expect(await records(t)).toHaveLength(1);
});

// ---- started again on a workspace that is already in use (window reload, reconnect) ----------

const SET_ASIDE = /^[0-9a-f]{64}\.aside-[0-9a-f]{16}$/;

async function setAside(t: Triple): Promise<string[]> {
  return (await fsp.readdir(t.ignored)).filter((name) => SET_ASIDE.test(name));
}

test('a file that is already in the workspace takes its record over, and its later saves and its deletion reach it', async () => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  const again = await vaulted({ t, keys });
  expect(again.restored).toEqual(NOTHING);
  // The same content under the same key is not written again.
  expect(await fsp.readFile(join(t.ignored, name))).toEqual(before);

  await touch(again.engine, t, '.env', 'TOKEN=new\n');
  expect(await recordText(t, keys, '.env')).toBe('TOKEN=new\n');
  expect(again.skipped).toEqual([]);

  await fsp.unlink(join(t.ws, '.env'));
  again.engine.enqueueWorkspace('.env');
  await again.engine.idle();
  expect(await records(t)).toEqual([]);
  expect(existsSync(join(t.repo, encryptPath(keys.nameKey, '.env')))).toBe(false);
});

test('a file changed while no engine ran gets a new record at the next rescan, and the old one is set aside', async () => {
  const { t, keys, name, before } = await priorRecord('secrets/\n', 'secrets/a.txt', 'old\n');
  await putPlain(t.ws, 'secrets/a.txt', 'newer\n');
  const again = await vaulted({ t, keys });
  expect(again.restored).toEqual(NOTHING);
  expect(await records(t)).toEqual([name]);
  expect(await recordText(t, keys, 'secrets/a.txt')).toBe('newer\n');
  expect(await readText(join(t.ws, 'secrets/a.txt'))).toBe('newer\n');
  const [aside, ...more] = await setAside(t);
  expect(more).toEqual([]);
  expect(aside.startsWith(`${name}.`)).toBe(true);
  expect(await fsp.readFile(join(t.ignored, aside))).toEqual(before);

  // Only the first comparison sets a record aside. Later saves write over the record of this session.
  await touch(again.engine, t, 'secrets/a.txt', 'newest\n');
  expect(await recordText(t, keys, 'secrets/a.txt')).toBe('newest\n');
  expect(await setAside(t)).toEqual([aside]);
});

// The first start could not open the record, so nobody has seen its content. Reloading is what a user would do next.
test('a record that an earlier start could not open is not lost when a new file at its path takes it over', async () => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=the only copy\n');
  const fresh = await tmpPairSharing(t);
  const ffs = faultyFs([{ method: 'readFile', match: (p) => p === join(t.ignored, name), times: 1 }]);
  const first = await vaulted({ t: fresh, keys, fs: ffs.fs });
  expect(first.restored).toEqual({ ...NOTHING, kept: 1 });
  await touch(first.engine, fresh, '.env', 'TOKEN=placeholder\n');
  expect(first.skipped).toEqual([['kept-record', '.env']]);
  await first.engine.dispose();

  const again = await vaulted({ t: fresh, keys });
  expect(again.restored).toEqual(NOTHING);
  expect(await recordText(t, keys, '.env')).toBe('TOKEN=placeholder\n');
  const [aside, ...more] = await setAside(t);
  expect(more).toEqual([]);
  expect(await fsp.readFile(join(t.ignored, aside))).toEqual(before);

  // The documented way back: with its own name again it restores in a new workspace.
  await again.engine.dispose();
  await fsp.unlink(join(t.ignored, name));
  await fsp.rename(join(t.ignored, aside), join(t.ignored, name));
  const back = await vaulted({ t: await tmpPairSharing(t), keys });
  expect(back.restored).toEqual({ ...NOTHING, restored: 1 });
  expect(await readText(join(back.t.ws, '.env'))).toBe('TOKEN=the only copy\n');
});

// The workspace is gone with its container, so a start after a crash has only what the record's own name holds.
test('the old record keeps its name until the new one is in its place', async () => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  await putPlain(t.ws, '.env', 'TOKEN=newer\n');
  const ffs = faultyFs([{ method: 'rename', match: (p) => p === join(t.ignored, name), times: 100 }]);
  const again = await vaulted({ t, keys, fs: ffs.fs });
  await again.engine.fullRescan();
  expect(await fsp.readFile(join(t.ignored, name))).toEqual(before);
  // Set aside once, however often the write is tried again.
  expect(await setAside(t)).toHaveLength(1);

  // The file goes back to what the record holds: nothing to write, and the record is there.
  await touch(again.engine, t, '.env', 'TOKEN=abc\n');
  expect(await fsp.readFile(join(t.ignored, name))).toEqual(before);
  await again.engine.dispose();
  const next = await vaulted({ t: await tmpPairSharing(t), keys });
  expect(next.restored).toEqual({ ...NOTHING, restored: 1 });
});

test('a damaged record keeps its name until the new one is in its place', async () => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  const damaged = Buffer.alloc(before.length);
  await fsp.writeFile(join(t.ignored, name), damaged);
  const fresh = await tmpPairSharing(t);
  const ffs = faultyFs([{ method: 'rename', match: (p) => p === join(t.ignored, name), times: 100 }]);
  const second = await vaulted({ t: fresh, keys, fs: ffs.fs });
  await touch(second.engine, fresh, '.env', 'TOKEN=new\n');
  expect(await fsp.readFile(join(t.ignored, name))).toEqual(damaged);
  expect(await setAside(t)).toHaveLength(1);
});

test('a taken-over file that is gone before it was compared leaves its record set aside', async () => {
  const { t, keys, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  await putPlain(t.ws, '.env', 'NEW=1\n');
  const { engine } = startEngine(t, keys);
  await engine.initialLoad();
  engine.enableVault(vaultConfig(t));
  expect(await engine.restoreVault()).toEqual(NOTHING);
  await fsp.unlink(join(t.ws, '.env'));
  await engine.fullRescan();
  expect(await records(t)).toEqual([]);
  const asides = await setAside(t);
  expect(asides).toHaveLength(1);
  expect(await fsp.readFile(join(t.ignored, asides[0]))).toEqual(before);
});

test('a taken-over record of an older key version is resealed with the active key', async () => {
  const { t, keys, name } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  const rotated = new KeyRing(Buffer.from(keys.nameKey), { version: 2, key: randomBytes(32) });
  rotated.add(1, Buffer.from(keys.get(1)!));
  const again = await vaulted({ t, keys: rotated });
  expect(again.restored).toEqual(NOTHING);
  expect(parseHeader(await fsp.readFile(join(t.ignored, name))).dekVersion).toBe(2);
  expect(await recordText(t, rotated, '.env')).toBe('TOKEN=abc\n');
});

// Its record may hold the only copy, and a record that was never restored looks the same, so it comes back.
test('a file deleted while no engine ran comes back at the next start, and deleting it again removes its record', async () => {
  const { t, keys } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  await fsp.unlink(join(t.ws, '.env'));
  const again = await vaulted({ t, keys });
  expect(again.restored).toEqual({ ...NOTHING, restored: 1 });
  expect(await readText(join(t.ws, '.env'))).toBe('TOKEN=abc\n');

  await fsp.unlink(join(t.ws, '.env'));
  await again.engine.fullRescan();
  expect(await records(t)).toEqual([]);
});

test('taken-over records count towards the total, with the size the file has now', async () => {
  const { t, keys } = await priorRecord('*.log\n', 'a.log', 'a'.repeat(10));
  await putPlain(t.ws, 'a.log', 'a'.repeat(20));
  const again = await vaulted({ t, keys, config: { maxTotalBytes: 25 } });
  expect(again.restored).toEqual(NOTHING);
  expect(await recordText(t, keys, 'a.log')).toBe('a'.repeat(20));

  await touch(again.engine, t, 'b.log', 'b'.repeat(6));
  expect(again.skipped).toEqual([['limit', 'b.log']]);
  await touch(again.engine, t, 'c.log', 'c'.repeat(5));
  expect(await records(t)).toEqual(['a.log', 'c.log'].map((rel) => vaultFileName(keys.nameKey, rel)).sort());
});

test('the record of a taken-over file that grew over a limit is set aside', async () => {
  const { t, keys, before } = await priorRecord('*.log\n', 'a.log', 'a'.repeat(10));
  await putPlain(t.ws, 'a.log', 'a'.repeat(30));
  const again = await vaulted({ t, keys, config: { maxBytes: 20 } });
  expect(again.restored).toEqual(NOTHING);
  expect(await records(t)).toEqual([]);
  expect(again.skipped).toEqual([['too-large', 'a.log']]);
  const asides = await setAside(t);
  expect(asides).toHaveLength(1);
  expect(await fsp.readFile(join(t.ignored, asides[0]))).toEqual(before);
});

test('records over the limits are kept as they are even if their files are in the workspace', async () => {
  const first = await vaulted({ gitignore: '*.log\n' });
  const { t, keys } = first;
  for (const name of ['a', 'b']) await touch(first.engine, t, `${name}.log`, name.repeat(10));
  await first.engine.dispose();
  const names = await records(t);
  const before = await Promise.all(names.map((name) => fsp.readFile(join(t.ignored, name))));

  for (const config of [{ maxBytes: 5 }, { maxFiles: 1 }, { maxTotalBytes: 15 }]) {
    const again = await vaulted({ t, keys, config });
    expect(again.restored).toEqual({ ...NOTHING, kept: 'maxBytes' in config ? 2 : 1 });
    await again.engine.dispose();
    expect(await records(t)).toEqual(names);
    expect(await Promise.all(names.map((name) => fsp.readFile(join(t.ignored, name))))).toEqual(before);
  }
});

test('a folder or a link at the path does not take the record over', async () => {
  for (const kind of ['folder', 'link']) {
    const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
    await fsp.unlink(join(t.ws, '.env'));
    if (kind === 'folder') await fsp.mkdir(join(t.ws, '.env'));
    else await fsp.symlink(join(t.ws, 'gone'), join(t.ws, '.env'), process.platform === 'win32' ? 'junction' : 'file');
    const again = await vaulted({ t, keys });
    expect(again.restored).toEqual({ ...NOTHING, kept: 1 });
    expect(await records(t)).toEqual([name]);
    expect(await fsp.readFile(join(t.ignored, name))).toEqual(before);
  }
});

// ---- damaged records -------------------------------------------------------------------------

const DAMAGE: Array<[string, (data: Buffer) => Buffer]> = [
  ['a flipped byte', (data) => Buffer.from(data.map((byte, i) => (i === data.length - 1 ? byte ^ 1 : byte)))],
  ['zeros', (data) => Buffer.alloc(data.length)],
  ['an empty file', () => Buffer.alloc(0)],
  ['a cut header', (data) => data.subarray(0, 20)],
  ['text', () => Buffer.from('TOKEN=abc\n'.repeat(10))],
];

test.each(DAMAGE)('a damaged record (%s) is set aside at the next save of its path, not deleted', async (_what, damage) => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  const damaged = damage(before);
  await fsp.writeFile(join(t.ignored, name), damaged);

  const fresh = await tmpPairSharing(t);
  const second = await vaulted({ t: fresh, keys });
  expect(second.restored).toEqual({ ...NOTHING, kept: 1 });
  // Without a save of the path it stays where it is.
  await second.engine.fullRescan();
  expect(await fsp.readdir(t.ignored)).toEqual([name]);

  await touch(second.engine, fresh, '.env', 'TOKEN=new\n');
  expect(second.skipped).toEqual([]);
  expect(second.issues).toEqual([]);
  expect(await recordText(t, keys, '.env')).toBe('TOKEN=new\n');
  const [aside, ...more] = await setAside(t);
  expect(more).toEqual([]);
  expect(aside.startsWith(`${name}.`)).toBe(true);
  expect(await fsp.readFile(join(t.ignored, aside))).toEqual(damaged);

  // Later saves replace the good record only, and a later start restores it and leaves the other alone.
  await touch(second.engine, fresh, '.env', 'TOKEN=newer\n');
  await second.engine.dispose();
  const third = await vaulted({ t: await tmpPairSharing(t), keys });
  expect(third.restored).toEqual({ ...NOTHING, restored: 1 });
  expect(await readText(join(third.t.ws, '.env'))).toBe('TOKEN=newer\n');
  expect(await fsp.readdir(t.ignored)).toEqual([name, aside]);
});

test('a damaged record whose file is still in the workspace is replaced from it at the next rescan', async () => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  await fsp.writeFile(join(t.ignored, name), Buffer.alloc(before.length));
  const again = await vaulted({ t, keys });
  expect(again.restored).toEqual({ ...NOTHING, kept: 1 });
  expect(await recordText(t, keys, '.env')).toBe('TOKEN=abc\n');
  expect(await setAside(t)).toHaveLength(1);
});

test('a failed write after the damaged record was set aside is tried again and sets nothing else aside', async () => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  await fsp.writeFile(join(t.ignored, name), Buffer.alloc(before.length));
  const fresh = await tmpPairSharing(t);
  const ffs = faultyFs([
    { method: 'rename', match: (p) => p === join(t.ignored, name), times: 1 },
    { method: 'writeFile', match: (p) => dirname(p) === t.ignored, times: 1 },
  ]);
  const second = await vaulted({ t: fresh, keys, fs: ffs.fs });
  await touch(second.engine, fresh, '.env', 'TOKEN=new\n');
  expect(await recordText(t, keys, '.env')).toBe('TOKEN=new\n');
  expect(await setAside(t)).toHaveLength(1);
  expect(second.issues).toEqual([]);
});

test('a damaged record that is gone by the next save of its path is no problem', async () => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  await fsp.writeFile(join(t.ignored, name), Buffer.alloc(before.length));
  const fresh = await tmpPairSharing(t);
  const second = await vaulted({ t: fresh, keys });
  await fsp.unlink(join(t.ignored, name));
  await touch(second.engine, fresh, '.env', 'TOKEN=new\n');
  expect(second.issues).toEqual([]);
  expect(await recordText(t, keys, '.env')).toBe('TOKEN=new\n');
  expect(await setAside(t)).toEqual([]);
});

test('a record in a newer format, of another project or with another layout inside is not taken for a damaged one', async () => {
  const { t, keys, name, before } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  const sealed = { kind: 'ignored' as const, fileName: name, dekVersion: 1, key: keys.get(1)!, content: Buffer.from('x') };
  const newer = Buffer.from(before);
  newer[4]++;
  const others: Array<[string, Buffer]> = [
    ['newer format', newer],
    ['another project', sealRecord({ ...sealed, projectId: OTHER_PROJECT_ID, meta: { path: '.env' } })],
    ["another path's name", sealRecord({ ...sealed, projectId: PROJECT_ID, meta: { path: 'b.env' } })],
    ['another layout', encryptFile({ ...sealed, projectId: PROJECT_ID, relPath: `.sbuild-ignored/${name}`, plaintext: Buffer.from('{}') })],
  ];
  for (const [what, data] of others) {
    await fsp.writeFile(join(t.ignored, name), data);
    const fresh = await tmpPairSharing(t);
    const second = await vaulted({ t: fresh, keys });
    await touch(second.engine, fresh, '.env', 'TOKEN=new\n');
    await second.engine.dispose();
    expect(second.restored, what).toEqual({ ...NOTHING, kept: 1 });
    expect(second.skipped, what).toEqual([['kept-record', '.env']]);
    expect(await fsp.readdir(t.ignored), what).toEqual([name]);
    expect(await fsp.readFile(join(t.ignored, name)), what).toEqual(data);
  }
});

test('records are flushed to the disk before the rename, workspace and repo files are not', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  const log = flushLogFs();
  const first = await vaulted({ t, keys, gitignore: '.env\n', fs: log.fs });
  await touch(first.engine, t, '.env', 'TOKEN=abc\n');
  await first.engine.dispose();
  // Restored into a new workspace and resealed there under a newer key: a workspace write, then a record write.
  const rotated = new KeyRing(Buffer.from(keys.nameKey), { version: 2, key: randomBytes(32) });
  rotated.add(1, Buffer.from(keys.get(1)!));
  const fresh = await tmpPairSharing(t);
  const second = await vaulted({ t: fresh, keys: rotated, fs: log.fs });
  expect(second.restored).toEqual({ ...NOTHING, restored: 1 });

  const flushed = (dir: string) => log.writes.filter((w) => w.dir === dir).map((w) => w.flush);
  expect(flushed(t.ignored)).toEqual([true, true]);
  expect(flushed(fresh.ws)).toEqual([false, false]);
  expect(flushed(t.repo)).toEqual([false]);
});

// ---- contentRecord ----------------------------------------------------------------------

const hashOf = (text: string) => sha256hex(Buffer.from(text));

test('contentRecord: recorded while the repo or the vault holds that content of that path', async () => {
  const { t, engine } = await vaulted({ gitignore: '.env\n' });
  for (const rel of ['a.txt', '.env']) {
    expect(await engine.contentRecord(rel, hashOf('one'))).toBe('unrecorded');
    await touch(engine, t, rel, 'one');
    expect(await engine.contentRecord(rel, hashOf('one'))).toBe('recorded');
    // In the workspace only, so far.
    await putPlain(t.ws, rel, 'two');
    expect(await engine.contentRecord(rel, hashOf('two'))).toBe('unrecorded');
    await engine.fullRescan();
    expect(await engine.contentRecord(rel, hashOf('two'))).toBe('recorded');
    expect(await engine.runExclusive(() => engine.contentRecord(rel, hashOf('two')))).toBe('recorded');
    // Another content that was never there.
    expect(await engine.contentRecord(rel, hashOf('three'))).toBe('unrecorded');
  }
});

test('a text of the same size is vaulted although a tool gave the file its old time back', async () => {
  const { t, engine } = await vaulted({ gitignore: '.env\n' });
  const back = new Date('2027-01-01T00:00:00Z');
  const put = async (text: string) => {
    await putPlain(t.ws, '.env', text);
    await fsp.utimes(join(t.ws, '.env'), back, back);
  };
  await put('one');
  // Older than the settling time when the vault looks: these times would be trusted.
  await new Promise((resolve) => setTimeout(resolve, 80));
  await engine.fullRescan();
  await put('two');
  await engine.fullRescan();
  expect(await engine.contentRecord('.env', hashOf('two'))).toBe('recorded');
});

test('a vaulted file is not read again once its times can be trusted and stay', async () => {
  const { fs, calls } = faultyFs();
  const { t, engine } = await vaulted({ gitignore: '.env\n', fs });
  await touch(engine, t, '.env', 'one');
  const reads = async () => {
    calls.length = 0;
    await engine.fullRescan();
    return calls.filter((call) => call.method === 'readFile' && call.paths[0] === join(t.ws, '.env')).length;
  };
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(await reads()).toBe(1);
  expect(await reads()).toBe(0);
});

test('a text of the same size is vaulted although it was saved within one step of the clock for file times', async () => {
  // Both saves get the same times. In the future, so that no slow run makes them old enough to trust.
  const step = Date.now() + 3_600_000;
  const fs: SyncFs = {
    ...nodeFs,
    lstat: (async (path: string) => {
      const st = await nodeFs.lstat(path);
      if (path.endsWith('.env')) Object.assign(st, { mtimeMs: step, ctimeMs: step });
      return st;
    }) as SyncFs['lstat'],
  };
  const { t, engine } = await vaulted({ gitignore: '.env\n', fs });
  await touch(engine, t, '.env', 'one');
  await touch(engine, t, '.env', 'two');
  expect(await engine.contentRecord('.env', hashOf('two'))).toBe('recorded');
});

test('contentRecord: a content that was asked about stays recorded once it was held, whatever the file has by then', async () => {
  const { t, engine } = await vaulted({ gitignore: '.env\n' });
  for (const rel of ['a.txt', '.env']) {
    await touch(engine, t, rel, 'before');
    expect(await engine.contentRecord(rel, hashOf('one'))).toBe('unrecorded');
    await touch(engine, t, rel, 'one');
    await touch(engine, t, rel, 'two');
    expect(await engine.contentRecord(rel, hashOf('one'))).toBe('recorded');
    // Not asked about while the file had it, and never another path's.
    expect(await engine.contentRecord(rel, hashOf('before'))).toBe('unrecorded');
    expect(await engine.contentRecord(`x${rel}`, hashOf('one'))).toBe('unrecorded');
  }
});

test('contentRecord: a file whose write to the repo was refused is unrecorded, not never', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  const writer = new ScriptedWriter(t.repo);
  const { engine } = startEngine(t, keys, { repoWriter: writer });
  await engine.initialLoad();
  writer.nextFor(encryptPath(keys.nameKey, 'a.txt'), { kind: 'rejected' }, 'real');
  await touch(engine, t, 'a.txt', 'one');
  expect(await engine.contentRecord('a.txt', hashOf('one'))).toBe('unrecorded');
  await engine.fullRescan();
  expect(await engine.contentRecord('a.txt', hashOf('one'))).toBe('recorded');
});

test('contentRecord: never for an ignored file the vault does not take', async () => {
  const { t, engine, skipped } = await vaulted({
    gitignore: '.env\n*.log\nsecrets/\n',
    config: { maxBytes: 20, maxFiles: 1, excludes: [...DEFAULT_VAULT_EXCLUDES, 'data'] },
  });
  await touch(engine, t, '.env', 'TOKEN=1');
  await touch(engine, t, 'big.log', 'x'.repeat(21));
  await touch(engine, t, 'secrets/over.txt', 'x');
  await touch(engine, t, 'data/a.log', 'x');
  expect(skipped).toEqual([
    ['too-large', 'big.log'],
    ['limit', 'secrets/over.txt'],
  ]);
  expect(await engine.contentRecord('.env', hashOf('TOKEN=1'))).toBe('recorded');
  expect(await engine.contentRecord('big.log', hashOf('x'.repeat(21)))).toBe('never');
  expect(await engine.contentRecord('secrets/over.txt', hashOf('x'))).toBe('never');
  expect(await engine.contentRecord('data/a.log', hashOf('x'))).toBe('never');

  const off = await tmpTriple();
  await putPlain(off.ws, '.gitignore', '.env\n');
  const { engine: noVault } = startEngine(off, makeKeys());
  await noVault.initialLoad();
  await touch(noVault, off, '.env', 'TOKEN=1');
  expect(await noVault.contentRecord('.env', hashOf('TOKEN=1'))).toBe('never');
});

test('contentRecord: below a folder moved away as a conflict copy, the repo answers for what was synced and the vault for the rest', async () => {
  const { t, engine, copy } = await movedFolder({
    gitignore: '.env\ngen/\n',
    files: { 'app/gen/kept.txt': 'kept', 'app/.env': 'A=1' },
    tracked: ['app/gen/kept.txt'],
  });
  for (const [rel, content] of [['gen/kept.txt', 'kept'], ['.env', 'A=1']]) {
    expect(await engine.contentRecord(`${copy}/${rel}`, hashOf(content))).toBe('recorded');
    // Asked before it was held, and edited again since.
    expect(await engine.contentRecord(`${copy}/${rel}`, hashOf('one'))).toBe('unrecorded');
    await touch(engine, t, `${copy}/${rel}`, 'one');
    await touch(engine, t, `${copy}/${rel}`, 'two');
    expect(await engine.contentRecord(`${copy}/${rel}`, hashOf('one'))).toBe('recorded');
  }

  const off = await tmpTriple();
  const keys = makeKeys();
  await putCipher(off.repo, keys, '.gitignore', '.env\n');
  const { engine: noVault } = startEngine(off, keys);
  await noVault.initialLoad();
  await putPlain(off.ws, 'app/.env', 'A=1');
  noVault.enqueueRepo(await putCipher(off.repo, keys, 'app', 'theirs'));
  await noVault.idle();
  const moved = (await fsp.readdir(off.ws)).find((name) => name.includes('.sbuild-conflict-'))!;
  expect(await noVault.contentRecord(`${moved}/.env`, hashOf('A=1'))).toBe('never');
});

test('contentRecord: never for a name the engine syncs nowhere', async () => {
  const { engine } = await vaulted({ gitignore: '.env\n' });
  expect(await engine.contentRecord('.sbtmp-notes', hashOf('x'))).toBe('never');
  expect(await engine.contentRecord('src/.sbtmp-notes', hashOf('x'))).toBe('never');
  // `encryptPath` refuses a root name that starts like a drive letter.
  expect(await engine.contentRecord('c:notes.txt', hashOf('x'))).toBe('never');
  expect(await engine.contentRecord('src/c:notes.txt', hashOf('x'))).toBe('unrecorded');
});

test('contentRecord: unrecorded when only this session cannot keep an ignored file', async () => {
  const { t, keys } = await priorRecord('.env\n', '.env', 'TOKEN=abc\n');
  // The record needs a key that is not there: the vault leaves the path alone.
  const other = new KeyRing(Buffer.from(keys.nameKey), { version: 2, key: randomBytes(32) });
  const fresh = await tmpPairSharing(t);
  await putPlain(fresh.ws, '.gitignore', '.env\n');
  const kept = await vaulted({ t: fresh, keys: other });
  await touch(kept.engine, fresh, '.env', 'NEW=1\n');
  expect(kept.skipped).toEqual([['kept-record', '.env']]);
  expect(await kept.engine.contentRecord('.env', hashOf('NEW=1\n'))).toBe('unrecorded');

  // The vault did not open this session.
  const third = await tmpPairSharing(t);
  const { fs } = faultyFs([{ method: 'readdir', match: (p) => p === t.ignored, times: Infinity }]);
  const { engine } = startEngine(third, keys, { fs });
  await engine.initialLoad();
  engine.enableVault(vaultConfig(third));
  await expect(engine.restoreVault()).rejects.toThrow('EBUSY');
  await touch(engine, third, '.env', 'NEW=1\n');
  expect(await engine.contentRecord('.env', hashOf('NEW=1\n'))).toBe('unrecorded');

  // Its record could not be written.
  const fourth = await tmpPairSharing(t);
  const full = faultyFs([{ method: 'writeFile', match: (p) => p.startsWith(t.ignored), times: Infinity }]);
  const failing = startEngine(fourth, keys, { fs: full.fs, retryDelaysMs: [] });
  await failing.engine.initialLoad();
  failing.engine.enableVault(vaultConfig(fourth));
  await failing.engine.restoreVault();
  await touch(failing.engine, fourth, '.env', 'NEW=1\n');
  expect(await failing.engine.contentRecord('.env', hashOf('NEW=1\n'))).toBe('unrecorded');
  expect(await failing.engine.contentRecord('.env', hashOf('TOKEN=abc\n'))).toBe('recorded');
});

test('restoreVault requires enableVault', async () => {
  const t = await tmpTriple();
  const { engine } = startEngine(t, makeKeys());
  await engine.initialLoad();
  await expect(engine.restoreVault()).rejects.toThrow();
});

// ---- sealIgnored: the end of the session, after the engine has stopped ---------------------

const SEAL = { timeoutMs: 20_000 };
const SEALED = { missed: 0, complete: true };

test('sealIgnored takes a changed .env behind a write that never answers', async () => {
  const t = await tmpTriple();
  let writer!: ScriptedWriter;
  await putPlain(t.ws, '.env', 'A=1\n');
  await putPlain(t.ws, 'a.txt', 'a1\n');
  const { keys, engine } = await vaulted({ t, gitignore: '.env\nkeys/\n', writer: (repo) => (writer = new ScriptedWriter(repo)) });
  expect(await recordText(t, keys, '.env')).toBe('A=1\n');
  writer.hold();
  await putPlain(t.ws, 'a.txt', 'a2\n');
  engine.enqueueWorkspace('a.txt');
  await writer.held;
  await putPlain(t.ws, '.env', 'A=2\n');
  engine.enqueueWorkspace('.env');
  await putPlain(t.ws, 'keys/deep/new.key', 'k\n');
  await engine.dispose();

  expect((await engine.unwritten(SEAL)).files.map((file) => file.plainRel)).toEqual(['a.txt']);
  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
  expect(await recordText(t, keys, '.env')).toBe('A=2\n');
  expect(await recordText(t, keys, 'keys/deep/new.key')).toBe('k\n');
  // Nothing is left to do for a second call, and nothing counts twice.
  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
});

test('sealIgnored counts by itself when nobody has counted since the stop', async () => {
  const { t, keys, engine } = await vaulted({ gitignore: '.env\n' });
  expect((await engine.unwritten(SEAL)).complete).toBe(true);
  await engine.dispose();
  await putPlain(t.ws, 'sub/.env', 'B=1\n');

  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
  expect(await recordText(t, keys, 'sub/.env')).toBe('B=1\n');
});

test('sealIgnored counts a vault write that fails, not a file the vault refuses', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  const nameOf = (rel: string) => vaultFileName(keys.nameKey, rel);
  // A record whose key never comes is kept as it is: its path is refused.
  const kept = sealRecord({
    kind: 'ignored',
    fileName: nameOf('kept.env'),
    projectId: PROJECT_ID,
    dekVersion: 9,
    key: randomBytes(32),
    meta: { path: 'kept.env' },
    content: Buffer.from('old'),
  });
  await fsp.writeFile(join(t.ignored, nameOf('kept.env')), kept);
  let armed = false;
  const ffs = faultyFs([{ method: 'rename', match: (p) => armed && p.endsWith(nameOf('bad.env')), times: 99, error: () => Object.assign(new Error('EACCES'), { code: 'EACCES' }) }]);
  const { engine } = await vaulted({ t, keys, gitignore: '*.env\n', config: { maxBytes: 100, excludes: ['node_modules'] }, fs: ffs.fs });
  await engine.dispose();
  armed = true;
  await putPlain(t.ws, 'bad.env', 'lost\n');
  await putPlain(t.ws, 'big.env', 'x'.repeat(200));
  await putPlain(t.ws, 'node_modules/x.env', 'x\n');
  await putPlain(t.ws, 'kept.env', 'new\n');

  expect(await engine.sealIgnored(SEAL)).toEqual({ missed: 1, complete: true });
  expect(await records(t)).toEqual([nameOf('kept.env')]);
  expect(await fsp.readFile(join(t.ignored, nameOf('kept.env')))).toEqual(kept);
});

test('sealIgnored does not count what there is no room for', async () => {
  const { t, engine } = await vaulted({ gitignore: 'sub/\n', config: { maxFiles: 2 } });
  await engine.dispose();
  for (const name of ['1', '2', '3']) await putPlain(t.ws, `sub/${name}.env`, `${name}\n`);

  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
  expect(await records(t)).toHaveLength(2);
});

test('sealIgnored drops the record of a deleted file', async () => {
  const t = await tmpTriple();
  for (const rel of ['gone.env', 'stays.env', 'dir/gone.env']) await putPlain(t.ws, rel, `${rel}\n`);
  const { keys, engine } = await vaulted({ t, gitignore: '*.env\n' });
  expect(await records(t)).toHaveLength(3);
  await engine.dispose();
  await fsp.rm(join(t.ws, 'gone.env'));
  await fsp.rm(join(t.ws, 'dir'), { recursive: true });

  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
  expect(await records(t)).toEqual([vaultFileName(keys.nameKey, 'stays.env')]);
});

test('sealIgnored keeps the text of a file the host has just added to the repo', async () => {
  // The engine never saw the other one, so no conflict copy has this text.
  const t = await tmpTriple();
  await putPlain(t.ws, 'pulled.env', 'mine\n');
  const { keys, engine } = await vaulted({ t, gitignore: '*.env\n' });
  await engine.dispose();
  await putPlain(t.ws, 'pulled.env', 'mine, newer\n');
  await putCipher(t.repo, keys, 'pulled.env', 'theirs\n');

  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
  expect(await recordText(t, keys, 'pulled.env')).toBe('mine, newer\n');
});

test('sealIgnored leaves the tracked file in an ignored folder to the repo', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  await putCipher(t.repo, keys, 'sub/tracked.txt', 'in the repo\n');
  const { engine } = await vaulted({ t, keys, gitignore: 'sub/\n' });
  await putPlain(t.ws, 'sub/own.txt', 'own\n');
  await engine.dispose();

  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
  expect(await records(t)).toEqual([vaultFileName(keys.nameKey, 'sub/own.txt')]);
});

test('sealIgnored tries a failed write once more', async () => {
  let armed = false;
  const { fs } = faultyFs([{ method: 'rename', match: (p) => armed && /[0-9a-f]{64}$/.test(p), times: 1, error: () => Object.assign(new Error('EBUSY'), { code: 'EBUSY' }) }]);
  const { t, keys, engine } = await vaulted({ gitignore: '*.env\n', fs });
  await engine.dispose();
  armed = true;
  await putPlain(t.ws, 'a.env', 'a\n');

  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
  expect(await recordText(t, keys, 'a.env')).toBe('a\n');
});

test('sealIgnored tries a failed removal once more', async () => {
  const t = await tmpTriple();
  let armed = false;
  const { fs } = faultyFs([{ method: 'unlink', match: (p) => armed && /[0-9a-f]{64}$/.test(p), times: 1 }]);
  for (const rel of ['gone.env', 'stays.env']) await putPlain(t.ws, rel, `${rel}\n`);
  const { keys, engine } = await vaulted({ t, gitignore: '*.env\n', fs });
  expect(await records(t)).toHaveLength(2);
  await engine.dispose();
  armed = true;
  await fsp.rm(join(t.ws, 'gone.env'));

  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
  expect(await records(t)).toEqual([vaultFileName(keys.nameKey, 'stays.env')]);
});

test('sealIgnored ends with a record that cannot be removed', async () => {
  const t = await tmpTriple();
  let armed = false;
  const { fs } = faultyFs([{ method: 'unlink', match: (p) => armed && /[0-9a-f]{64}$/.test(p), times: 99 }]);
  await putPlain(t.ws, 'gone.env', 'g\n');
  const { engine } = await vaulted({ t, gitignore: '*.env\n', fs });
  await engine.dispose();
  armed = true;
  await fsp.rm(join(t.ws, 'gone.env'));

  // No file is missed: what stays is a record too many.
  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
  expect(await records(t)).toHaveLength(1);
});

test('sealIgnored drops the record of a file that goes after its write has failed', async () => {
  const t = await tmpTriple();
  let armed = false;
  const gone = () => {
    rmSync(join(t.ws, 'a.env'));
    return Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
  };
  const { fs } = faultyFs([{ method: 'rename', match: (p) => armed && /[0-9a-f]{64}$/.test(p), times: 1, error: gone }]);
  await putPlain(t.ws, 'a.env', 'old\n');
  const { engine } = await vaulted({ t, gitignore: '*.env\n', fs });
  expect(await records(t)).toHaveLength(1);
  await engine.dispose();
  armed = true;
  await putPlain(t.ws, 'a.env', 'newer\n');

  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
  expect(await records(t)).toEqual([]);
});

test('sealIgnored counts what a vault that was not restored cannot take', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  const { engine } = startEngine(t, keys);
  await engine.initialLoad();
  engine.enableVault(vaultConfig(t));
  await putPlain(t.ws, '.gitignore', '*.env\n');
  await putPlain(t.ws, 'a.env', 'a\n');
  await engine.dispose();

  expect(await engine.sealIgnored(SEAL)).toEqual({ missed: 1, complete: true });
  expect(await records(t)).toEqual([]);
});

test('sealIgnored cut by its limit is not complete and goes on', async () => {
  let slow = false;
  const { fs } = faultyFs();
  const readFile = (async (path: string) => {
    if (slow && path.endsWith('.env')) await new Promise((resolve) => setTimeout(resolve, 10));
    return fs.readFile(path);
  }) as SyncFs['readFile'];
  const { t, engine } = await vaulted({ gitignore: '*.env\n', fs: { ...fs, readFile } });
  const files = Array.from({ length: 30 }, (_, i) => `f${i}.env`);
  for (const rel of files) await putPlain(t.ws, rel, `${rel}\n`);
  await engine.dispose();
  await engine.unwritten(SEAL);
  slow = true;

  const first = await engine.sealIgnored({ timeoutMs: 60 });
  expect(first).toEqual({ missed: 0, complete: false });
  const answered = (await records(t)).length;
  expect(answered).toBeLessThan(30);
  // Nor does it go on by itself. Node's timers fire up to a millisecond early, so the answer can come before the limit:
  // then the file under way ends in time and one more begins.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const some = (await records(t)).length;
  expect(some).toBeLessThanOrEqual(answered + 2);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect((await records(t)).length).toBeLessThanOrEqual(some + 1);
  let calls = 1;
  while (!(await engine.sealIgnored({ timeoutMs: 60 })).complete && calls < 100) calls++;
  expect(await records(t)).toHaveLength(30);
  expect(calls).toBeLessThan(100);
});

test('sealIgnored rejects before dispose and writes nothing with zeroed keys', async () => {
  const { t, keys, engine } = await vaulted({ gitignore: '*.env\n' });
  await expect(engine.sealIgnored(SEAL)).rejects.toThrow();
  await putPlain(t.ws, 'a.env', 'a\n');
  await engine.dispose();
  await engine.unwritten(SEAL);
  keys.dispose();

  const started = performance.now();
  expect(await engine.sealIgnored(SEAL)).toEqual({ missed: 0, complete: false });
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(await records(t)).toEqual([]);
});

test('sealIgnored without a vault has nothing to do', async () => {
  const t = await tmpTriple();
  const { engine } = startEngine(t, makeKeys());
  await engine.initialLoad();
  await engine.dispose();
  expect(await engine.sealIgnored(SEAL)).toEqual(SEALED);
});
