import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { encryptFile, encryptPath } from '@sbuild/crypto';
import { type GitEntry, type GitStateArgs, type UnmergedCode, parseGitState } from '@sbuild/ext-protocol';
import { gitSupport, gitVersion } from '../src/git-status.js';
import {
  type GitContext,
  addPaths,
  allowedObjectIds,
  guardArgs,
  openGitContext,
  readBlobs,
  readGitState,
  scrubbedGitEnv,
  stillUnmerged,
  withoutGitPointers,
} from '../src/host-git.js';

// These tests run the real git of the machine (CI: ubuntu-latest and windows-latest). Every test starts many git processes.
const GIT_TIMEOUT_MS = 120_000;
const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const DEK = Buffer.alloc(32, 7);
const NAME_KEY = Buffer.alloc(32, 9);
const SHA1_EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SHA256_EMPTY_TREE = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';

const temps: string[] = [];
let globalConfig = '';
let restoreConfigEnv: () => void = () => {};

/** Sets process environment variables (`undefined` removes) and returns a function that puts the old values back. */
function setEnv(vars: Record<string, string | undefined>): () => void {
  const saved = Object.entries(vars).map(([key]) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

beforeAll(async () => {
  const version = execFileSync('git', ['--version'], { encoding: 'utf8' }).trim();
  console.log(`host-git tests use: ${version}`);
  if (gitSupport(version) !== 'ok') {
    throw new Error(`host-git tests need git 2.41.0 or newer (global --attr-source); found "${version}"`);
  }
  // The code under test reads the user's global and system config like any git call. Point both away so a
  // developer's merge.conflictStyle, core.autocrlf or core.fsmonitor cannot change what these tests see.
  const dir = await tempDir('sbuild-git-config-');
  globalConfig = join(dir, 'global.gitconfig');
  await writeFile(globalConfig, '');
  restoreConfigEnv = setEnv({ GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' });
});

afterAll(async () => {
  restoreConfigEnv();
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

afterEach(async () => {
  // Keep the config directory (first entry) for the whole file.
  for (const dir of temps.splice(1)) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function tempDir(prefix: string): Promise<string> {
  // realpath: git answers with the resolved path (macOS /var → /private/var, Windows short names).
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

function setupEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_EDITOR: 'true' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i.test(key)) delete env[key];
  }
  return env;
}

const SETUP_CONFIG = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];

/** Test setup git: fixed identity, no user config. Not the code under test. */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...SETUP_CONFIG, ...args], { encoding: 'utf8', env: setupEnv() });
}

function gitBytes(cwd: string, args: string[]): Buffer {
  return execFileSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], { env: setupEnv() });
}

/** For commands that are expected to stop on a conflict. */
function gitMayFail(cwd: string, args: string[]): number | null {
  return spawnSync('git', ['-C', cwd, ...SETUP_CONFIG, ...args], { env: setupEnv(), encoding: 'utf8' }).status;
}

async function newRepo(objectFormat: 'sha1' | 'sha256' = 'sha1'): Promise<string> {
  const dir = await tempDir('sbuild-host-git-');
  git(dir, ['init', '-q', '-b', 'main', `--object-format=${objectFormat}`]);
  // Local, so it also binds the code under test (which does not take the setup flags).
  git(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
}

async function hooksFolder(): Promise<string> {
  // Not created yet: openGitContext makes it.
  return join(await tempDir('sbuild-hooks-'), 'git-empty-hooks');
}

const enc = (relPath: string) => encryptPath(NAME_KEY, relPath);

function cipher(relPath: string, text: string): Buffer {
  return encryptFile({ key: DEK, projectId: PROJECT, dekVersion: 1, relPath, plaintext: Buffer.from(text) });
}

/** Writes real ciphertext for a plaintext path under its encrypted name; returns the encrypted path and bytes. */
async function put(repo: string, relPath: string, text: string): Promise<{ path: string; bytes: Buffer }> {
  const path = enc(relPath);
  const bytes = cipher(relPath, text);
  await writeAt(repo, path, bytes);
  return { path, bytes };
}

async function writeAt(repo: string, path: string, bytes: Buffer): Promise<void> {
  const file = join(repo, ...path.split('/'));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
}

function commitAll(repo: string, message: string): void {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
}

async function open(repo: string, hooks?: string): Promise<GitContext> {
  const ctx = await openGitContext(repo, hooks ?? (await hooksFolder()));
  if ('unavailable' in ctx) throw new Error(`context unavailable: ${ctx.unavailable}`);
  return ctx;
}

async function available(ctx: GitContext, seq = 1): Promise<Extract<GitStateArgs, { available: true }>> {
  const state = await readGitState(ctx, seq);
  if (!state.available) throw new Error(`state unavailable: ${state.reason}`);
  // Whatever the host sends must pass the container's validator unchanged.
  expect(parseGitState(state)).toEqual(state);
  return state;
}

/** Index stages from `ls-files -u`, an oracle independent of `status`. */
function stages(repo: string): Map<string, { base?: string; ours?: string; theirs?: string }> {
  const out = gitBytes(repo, ['ls-files', '-u', '-z']).toString('utf8');
  const map = new Map<string, { base?: string; ours?: string; theirs?: string }>();
  for (const record of out.split('\0').filter((r) => r !== '')) {
    const tab = record.indexOf('\t');
    const [, id, stage] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    const entry = map.get(path) ?? {};
    entry[(['base', 'ours', 'theirs'] as const)[Number(stage) - 1]] = id;
    map.set(path, entry);
  }
  return map;
}

const catBlob = (repo: string, id: string) => gitBytes(repo, ['cat-file', 'blob', id]);

/** Every given path is a both-modified (`UU`) conflict after `git merge other`. Paths are used as given. */
async function conflictsAt(repo: string, paths: readonly string[]): Promise<void> {
  const side = async (text: string) => {
    for (const path of paths) await writeAt(repo, path, cipher('content.txt', `${text} ${path}`));
  };
  await side('base');
  commitAll(repo, 'base');
  git(repo, ['switch', '-q', '-c', 'other']);
  await side('theirs');
  commitAll(repo, 'theirs');
  git(repo, ['switch', '-q', 'main']);
  await side('ours');
  commitAll(repo, 'ours');
  expect(gitMayFail(repo, ['merge', '-q', 'other'])).toBe(1);
}

const STATUS_ARGS = ['--no-optional-locks', '--no-replace-objects', 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all'];

interface Shape {
  operation: 'merge' | 'rebase' | 'cherry-pick';
  /** Expected unmerged entries: code and the bytes of each present stage. */
  expect: Array<{ path: string; code: UnmergedCode; base?: Buffer; ours?: Buffer; theirs?: Buffer }>;
}

async function bothModified(repo: string): Promise<Shape> {
  const base = await put(repo, 'src/main.go', 'base');
  commitAll(repo, 'base');
  git(repo, ['switch', '-q', '-c', 'other']);
  const theirs = await put(repo, 'src/main.go', 'theirs');
  commitAll(repo, 'theirs');
  git(repo, ['switch', '-q', 'main']);
  const ours = await put(repo, 'src/main.go', 'ours');
  commitAll(repo, 'ours');
  expect(gitMayFail(repo, ['merge', '-q', 'other'])).toBe(1);
  return { operation: 'merge', expect: [{ path: base.path, code: 'UU', base: base.bytes, ours: ours.bytes, theirs: theirs.bytes }] };
}

const SHAPES: Array<[string, (repo: string) => Promise<Shape>]> = [
  ['both modified', bothModified],
  [
    'we deleted',
    async (repo) => {
      const base = await put(repo, 'a.txt', 'base');
      commitAll(repo, 'base');
      git(repo, ['switch', '-q', '-c', 'other']);
      const theirs = await put(repo, 'a.txt', 'theirs');
      commitAll(repo, 'theirs');
      git(repo, ['switch', '-q', 'main']);
      git(repo, ['rm', '-q', '--', base.path]);
      git(repo, ['commit', '-q', '-m', 'delete']);
      expect(gitMayFail(repo, ['merge', '-q', 'other'])).toBe(1);
      return { operation: 'merge', expect: [{ path: base.path, code: 'DU', base: base.bytes, theirs: theirs.bytes }] };
    },
  ],
  [
    'they deleted',
    async (repo) => {
      const base = await put(repo, 'a.txt', 'base');
      commitAll(repo, 'base');
      git(repo, ['switch', '-q', '-c', 'other']);
      git(repo, ['rm', '-q', '--', base.path]);
      git(repo, ['commit', '-q', '-m', 'delete']);
      git(repo, ['switch', '-q', 'main']);
      const ours = await put(repo, 'a.txt', 'ours');
      commitAll(repo, 'ours');
      expect(gitMayFail(repo, ['merge', '-q', 'other'])).toBe(1);
      return { operation: 'merge', expect: [{ path: base.path, code: 'UD', base: base.bytes, ours: ours.bytes }] };
    },
  ],
  [
    'both added',
    async (repo) => {
      await put(repo, 'keep.txt', 'keep');
      commitAll(repo, 'base');
      git(repo, ['switch', '-q', '-c', 'other']);
      const theirs = await put(repo, 'new.txt', 'theirs');
      commitAll(repo, 'theirs');
      git(repo, ['switch', '-q', 'main']);
      const ours = await put(repo, 'new.txt', 'ours');
      commitAll(repo, 'ours');
      expect(gitMayFail(repo, ['merge', '-q', 'other'])).toBe(1);
      return { operation: 'merge', expect: [{ path: ours.path, code: 'AA', ours: ours.bytes, theirs: theirs.bytes }] };
    },
  ],
  [
    'rebase',
    async (repo) => {
      const base = await put(repo, 'a.txt', 'base');
      commitAll(repo, 'base');
      git(repo, ['switch', '-q', '-c', 'feature']);
      const mine = await put(repo, 'a.txt', 'mine');
      commitAll(repo, 'mine');
      git(repo, ['switch', '-q', 'main']);
      const upstream = await put(repo, 'a.txt', 'upstream');
      commitAll(repo, 'upstream');
      git(repo, ['switch', '-q', 'feature']);
      expect(gitMayFail(repo, ['rebase', 'main'])).not.toBe(0);
      // During a rebase stage 2 is the branch being rebased onto and stage 3 is my commit.
      return { operation: 'rebase', expect: [{ path: base.path, code: 'UU', base: base.bytes, ours: upstream.bytes, theirs: mine.bytes }] };
    },
  ],
  [
    'cherry-pick',
    async (repo) => {
      const base = await put(repo, 'a.txt', 'base');
      commitAll(repo, 'base');
      git(repo, ['switch', '-q', '-c', 'other']);
      const theirs = await put(repo, 'a.txt', 'picked');
      commitAll(repo, 'picked');
      git(repo, ['switch', '-q', 'main']);
      const ours = await put(repo, 'a.txt', 'ours');
      commitAll(repo, 'ours');
      expect(gitMayFail(repo, ['cherry-pick', 'other'])).not.toBe(0);
      return { operation: 'cherry-pick', expect: [{ path: base.path, code: 'UU', base: base.bytes, ours: ours.bytes, theirs: theirs.bytes }] };
    },
  ],
  [
    'rename/rename',
    async (repo) => {
      const a = await put(repo, 'a.txt', 'renamed content');
      commitAll(repo, 'base');
      git(repo, ['switch', '-q', '-c', 'other']);
      git(repo, ['mv', '--', a.path, enc('c.txt')]);
      git(repo, ['commit', '-q', '-m', 'a to c']);
      git(repo, ['switch', '-q', 'main']);
      git(repo, ['mv', '--', a.path, enc('b.txt')]);
      git(repo, ['commit', '-q', '-m', 'a to b']);
      expect(gitMayFail(repo, ['merge', '-q', 'other'])).toBe(1);
      return {
        operation: 'merge',
        expect: [
          { path: a.path, code: 'DD', base: a.bytes },
          { path: enc('b.txt'), code: 'AU', ours: a.bytes },
          { path: enc('c.txt'), code: 'UA', theirs: a.bytes },
        ],
      };
    },
  ],
];

// Grok review of PR #127 (H2): the dev harness shares this list, and a launching shell's GIT_DIR must not move a
// `git -C <clone>` to another repository.
test('withoutGitPointers drops repository pointers and config injection in any case, and keeps the rest', () => {
  const env = {
    PATH: '/bin',
    GIT_DIR: '/elsewhere/.git',
    git_work_tree: '/elsewhere',
    GIT_INDEX_FILE: 'i',
    GIT_OBJECT_DIRECTORY: 'o',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: 'a',
    Git_Common_Dir: 'c',
    GIT_NAMESPACE: 'ns',
    GIT_CEILING_DIRECTORIES: '/x',
    git_config: '/elsewhere/config',
    GIT_CONFIG_PARAMETERS: "'core.hookspath'='/h'",
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    git_config_value_0: 'evil',
    GIT_SSH_COMMAND: 'ssh -i k',
    GIT_TERMINAL_PROMPT: '1',
  };
  expect(withoutGitPointers(env)).toEqual({ PATH: '/bin', GIT_SSH_COMMAND: 'ssh -i k', GIT_TERMINAL_PROMPT: '1' });
  // Keys the caller sets itself go too, in any case, so Windows never gets two spellings of one variable.
  expect(withoutGitPointers(env, ['GIT_TERMINAL_PROMPT', 'git_ssh_command'])).toEqual({ PATH: '/bin' });
  expect(env.GIT_DIR).toBe('/elsewhere/.git');
});

test('guardArgs puts the hooks folder in verbatim and adds the attribute source and literal pathspecs', () => {
  expect(guardArgs({ hooksDir: 'C:\\x\\tbad\\bhooks', emptyTree: SHA1_EMPTY_TREE })).toEqual([
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=C:\\x\\tbad\\bhooks',
    `--attr-source=${SHA1_EMPTY_TREE}`,
    '--literal-pathspecs',
  ]);
});

test.each(SHAPES)(
  'the S4 conflict shapes: %s',
  async (_name, build) => {
    const repo = await newRepo();
    const shape = await build(repo);
    const ctx = await open(repo);
    const state = await available(ctx, 42);
    expect(state.seq).toBe(42);
    expect(state.operation).toBe(shape.operation);
    expect(state.conflictStyle).toBe('merge');

    const oracle = stages(repo);
    const unmerged = state.entries.filter((e): e is Extract<GitEntry, { kind: 'unmerged' }> => e.kind === 'unmerged');
    expect(unmerged.map((e) => e.path).sort()).toEqual(shape.expect.map((e) => e.path).sort());
    for (const want of shape.expect) {
      const entry = unmerged.find((e) => e.path === want.path);
      expect(entry).toEqual({ kind: 'unmerged', path: want.path, code: want.code, ...oracle.get(want.path) });
      for (const stage of ['base', 'ours', 'theirs'] as const) {
        const bytes = want[stage];
        const id = entry?.[stage];
        if (bytes === undefined) {
          expect(id).toBeUndefined();
          continue;
        }
        expect(id).toBeDefined();
        const blobs = await readBlobs(ctx, [id!]);
        const got = blobs.get(id!);
        expect(Buffer.isBuffer(got)).toBe(true);
        expect((got as Buffer).equals(catBlob(repo, id!))).toBe(true);
        expect((got as Buffer).equals(bytes)).toBe(true);
      }
    }
    // Every stage id is one the container may ask for.
    const allowed = allowedObjectIds(state);
    for (const entry of unmerged) for (const id of [entry.base, entry.ours, entry.theirs]) if (id) expect(allowed.has(id)).toBe(true);
  },
  GIT_TIMEOUT_MS,
);

test('allowedObjectIds serves index blobs of changed entries', () => {
  const h = (c: string) => c.repeat(40);
  const ids = allowedObjectIds({
    seq: 1,
    available: true,
    operation: 'none',
    conflictStyle: 'merge',
    truncated: false,
    entries: [
      { kind: 'changed', path: 'a', head: h('1'), headMode: '100644', index: h('2'), indexMode: '100644', staged: 'modified' },
      { kind: 'changed', path: 'b', index: h('3'), indexMode: '100644', staged: 'added' },
      { kind: 'changed', path: 'c', head: h('4'), headMode: '100644', staged: 'deleted' },
      { kind: 'changed', path: 'd', unstaged: 'added' },
      { kind: 'untracked', path: 'e' },
      { kind: 'unmerged', path: 'f', code: 'UU', base: h('5'), ours: h('6'), theirs: h('7') },
    ],
  });
  expect([...ids].sort()).toEqual(['1', '2', '3', '4', '5', '6', '7'].map(h));
  expect(allowedObjectIds({ seq: 1, available: false, reason: 'failed' }).size).toBe(0);
});

test(
  'status does not take index.lock and add fails while it is held',
  async () => {
    const repo = await newRepo();
    const shape = await bothModified(repo);
    const path = shape.expect[0].path;
    const ctx = await open(repo);
    const lock = join(ctx.gitDir, 'index.lock');
    await writeFile(lock, 'held by the user');

    const state = await available(ctx);
    expect(state.entries).toContainEqual(expect.objectContaining({ kind: 'unmerged', path, code: 'UU' }));
    expect(await addPaths(ctx, [path])).toEqual({ ok: false });
    expect(await readFile(lock, 'utf8')).toBe('held by the user');
    expect(await stillUnmerged(ctx, [path])).toEqual(new Set([path]));

    await unlink(lock);
    expect(await addPaths(ctx, [path])).toEqual({ ok: true });
    expect(await stillUnmerged(ctx, [path])).toEqual(new Set());
  },
  GIT_TIMEOUT_MS,
);

/** Real ciphertext that contains CRLF, so `text eol=lf` would change it when staged. */
function cipherWithCrlf(relPath: string): Buffer {
  const plaintext = Buffer.alloc(256 * 1024, 'x');
  for (let i = 0; i < 100; i++) {
    const bytes = encryptFile({ key: DEK, projectId: PROJECT, dekVersion: 1, relPath, plaintext });
    if (bytes.includes('\r\n')) return bytes;
  }
  throw new Error('no ciphertext with CRLF');
}

test(
  'guarded git runs nothing the repository asks for',
  async () => {
    const repo = await newRepo();
    const seed = await put(repo, 'seed.txt', 'seed');
    commitAll(repo, 'seed');
    await put(repo, 'seed.txt', 'seed changed');

    // Programs the repository asks for: each writes a marker file next to the script, outside the clone.
    const marks = await tempDir('sbuild-marks-');
    const script = join(marks, 'mark.cjs');
    await writeFile(
      script,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "fs.writeFileSync(path.join(__dirname, 'marker-' + process.argv[2]), 'ran');",
        "if (process.argv[2] === 'filter') process.stdin.pipe(process.stdout);",
        '',
      ].join('\n'),
    );
    // git runs these through a shell; forward slashes and double quotes survive spaces and Windows paths.
    const fwd = (p: string) => p.replace(/\\/g, '/');
    const command = (what: string) => `"${fwd(process.execPath)}" "${fwd(script)}" ${what}`;
    // `git config` writes the values with the escaping .git/config needs.
    git(repo, ['config', 'core.fsmonitor', command('fsmonitor')]);
    git(repo, ['config', 'filter.mark.clean', command('filter')]);
    const hook = join(repo, '.git', 'hooks', 'post-index-change');
    await mkdir(dirname(hook), { recursive: true });
    await writeFile(hook, `#!/bin/sh\n${command('hook')}\n`);
    await chmod(hook, 0o755);
    // Planted in the work tree, as code in the container could.
    await writeFile(join(repo, '.gitattributes'), '* filter=mark\n* text eol=lf\n');

    const guardedPath = enc('guarded.bin');
    const guardedBytes = cipherWithCrlf('guarded.bin');
    await writeAt(repo, guardedPath, guardedBytes);
    const controlPath = enc('control.bin');
    const controlBytes = cipherWithCrlf('control.bin');
    await writeAt(repo, controlPath, controlBytes);

    const ctx = await open(repo);
    const state = await available(ctx);
    expect(state.entries).toContainEqual({ kind: 'untracked', path: guardedPath });
    const head = state.entries.find((e) => e.path === seed.path);
    expect(head).toMatchObject({ kind: 'changed', unstaged: 'modified' });
    const blobs = await readBlobs(ctx, [...allowedObjectIds(state)]);
    expect((blobs.get((head as { head: string }).head) as Buffer).equals(seed.bytes)).toBe(true);
    expect(await addPaths(ctx, [guardedPath])).toEqual({ ok: true });

    expect((await readdir(marks)).sort()).toEqual(['mark.cjs']);
    expect(gitBytes(repo, ['cat-file', 'blob', `:${guardedPath}`]).equals(guardedBytes)).toBe(true);

    // Positive control: the same repository without the guard runs all three and changes the staged bytes.
    git(repo, ['status', '--porcelain=v2']);
    git(repo, ['add', '--', controlPath]);
    expect((await readdir(marks)).sort()).toEqual(['mark.cjs', 'marker-filter', 'marker-fsmonitor', 'marker-hook']);
    expect(gitBytes(repo, ['cat-file', 'blob', `:${controlPath}`]).equals(controlBytes)).toBe(false);
  },
  GIT_TIMEOUT_MS,
);

test(
  'status does not descend into submodules',
  async () => {
    const repo = await newRepo();
    await put(repo, 'a.txt', 'a');
    commitAll(repo, 'a');
    const commit = git(repo, ['rev-parse', 'HEAD']).trim();
    const sub = enc('sub');
    git(repo, ['update-index', '--add', '--cacheinfo', `160000,${commit},${sub}`]);
    git(repo, ['commit', '-q', '-m', 'sub']);
    // A populated submodule whose git directory lives in the work tree, where the container can write.
    // Its index is garbage, so any git that runs inside it fails.
    execFileSync('git', ['init', '-q', join(repo, sub)], { env: setupEnv() });
    await writeFile(join(repo, sub, '.git', 'index'), 'not an index file, long enough to be read');

    // Positive control: plain status runs git inside the submodule and fails.
    expect(spawnSync('git', ['-C', repo, 'status', '--porcelain=v2'], { env: setupEnv() }).status).not.toBe(0);

    const ctx = await open(repo);
    const state = await available(ctx);
    expect(state.entries.filter((e) => e.path.startsWith(sub))).toEqual([]);
  },
  GIT_TIMEOUT_MS,
);

test(
  'a worktree clone reports its own gitdir and the common dir',
  async () => {
    const main = await newRepo();
    const file = await put(main, 'a.txt', 'base');
    commitAll(main, 'base');
    const wt = join(await tempDir('sbuild-wt-'), 'wt');
    git(main, ['worktree', 'add', '-q', '-b', 'wt-branch', wt]);
    await writeAt(wt, file.path, cipher('a.txt', 'changed in worktree'));

    const ctx = await open(wt);
    expect(ctx.cwd).toBe(resolve(wt));
    expect(ctx.gitDir).toBe(resolve(main, '.git', 'worktrees', 'wt'));
    expect(ctx.commonDir).toBe(resolve(main, '.git'));

    const state = await available(ctx);
    const id = expect.any(String);
    expect(state.entries).toEqual([
      { kind: 'changed', path: file.path, head: id, headMode: '100644', index: id, indexMode: '100644', unstaged: 'modified' },
    ]);
    const head = (state.entries[0] as { head: string }).head;
    expect(((await readBlobs(ctx, [head])).get(head) as Buffer).equals(file.bytes)).toBe(true);
    await writeFile(join(ctx.gitDir, 'MERGE_HEAD'), `${git(main, ['rev-parse', 'HEAD']).trim()}\n`);
    expect((await available(ctx)).operation).toBe('merge');
  },
  GIT_TIMEOUT_MS,
);

test.each([
  ['sha1', SHA1_EMPTY_TREE],
  ['sha256', SHA256_EMPTY_TREE],
] as const)(
  'each object format gets its own empty tree: %s',
  async (format, emptyTree) => {
    const repo = await newRepo(format);
    await put(repo, 'a.txt', 'a');
    commitAll(repo, 'a');
    const added = await put(repo, 'b.txt', 'b');

    const ctx = await open(repo);
    expect(ctx.objectFormat).toBe(format);
    expect(ctx.emptyTree).toBe(emptyTree);
    expect(guardArgs(ctx)).toContain(`--attr-source=${emptyTree}`);
    expect((await available(ctx)).entries).toEqual([{ kind: 'untracked', path: added.path }]);
    expect(await addPaths(ctx, [added.path])).toEqual({ ok: true });
    const index = git(repo, ['rev-parse', `:${added.path}`]).trim();
    expect(index).toHaveLength(emptyTree.length);
    expect((await available(ctx)).entries).toEqual([
      { kind: 'changed', path: added.path, index, indexMode: '100644', staged: 'added' },
    ]);
  },
  GIT_TIMEOUT_MS,
);

test(
  'readBlobs serves only blobs within the size limit',
  async () => {
    const repo = await newRepo();
    const file = await put(repo, 'a.txt', 'content');
    const empty = enc('empty.txt');
    await writeAt(repo, empty, Buffer.alloc(0));
    commitAll(repo, 'a');
    const blob = git(repo, ['rev-parse', `HEAD:${file.path}`]).trim();
    const emptyBlob = git(repo, ['rev-parse', `HEAD:${empty}`]).trim();
    const tree = git(repo, ['rev-parse', 'HEAD^{tree}']).trim();
    const commit = git(repo, ['rev-parse', 'HEAD']).trim();
    const missing = 'deadbeef'.repeat(5);
    const ctx = await open(repo);

    const got = await readBlobs(ctx, [blob, tree, commit, missing, emptyBlob, blob]);
    expect([...got.keys()].sort()).toEqual([blob, tree, commit, missing, emptyBlob].sort());
    expect((got.get(blob) as Buffer).equals(file.bytes)).toBe(true);
    expect((got.get(emptyBlob) as Buffer).length).toBe(0);
    expect(got.get(tree)).toBe('missing');
    expect(got.get(commit)).toBe('missing');
    expect(got.get(missing)).toBe('missing');

    expect(Buffer.isBuffer((await readBlobs(ctx, [blob], file.bytes.length)).get(blob))).toBe(true);
    expect((await readBlobs(ctx, [blob], file.bytes.length - 1)).get(blob)).toBe('too-large');

    // Names, revisions and ids of the other object format never reach git.
    const names = [`HEAD:${file.path}`, 'HEAD', 'e'.repeat(64), blob.toUpperCase(), `${blob}\n${tree}`];
    const refused = await readBlobs(ctx, names);
    for (const name of names) expect(refused.get(name)).toBe('missing');

    expect((await readBlobs(ctx, [])).size).toBe(0);
  },
  GIT_TIMEOUT_MS,
);

test('a non-empty hooks folder makes the context unavailable', async () => {
  const repo = await newRepo();
  const hooks = await hooksFolder();
  await mkdir(hooks);
  await writeFile(join(hooks, 'post-index-change'), '#!/bin/sh\n');
  expect(await openGitContext(repo, hooks)).toEqual({ unavailable: 'hooks-folder' });

  const file = join(await tempDir('sbuild-hooks-file-'), 'git-empty-hooks');
  await writeFile(file, '');
  expect(await openGitContext(repo, file)).toEqual({ unavailable: 'hooks-folder' });
});

test('the hooks folder is created and stays empty', async () => {
  const repo = await newRepo();
  const hooks = await hooksFolder();
  await open(repo, hooks);
  expect(await readdir(hooks)).toEqual([]);
});

test('a folder that is not a repository is not-a-repo', async () => {
  const dir = await tempDir('sbuild-not-repo-');
  expect(await openGitContext(dir, await hooksFolder())).toEqual({ unavailable: 'not-a-repo' });
  expect(await openGitContext(join(dir, 'missing'), await hooksFolder())).toEqual({ unavailable: 'not-a-repo' });
});

test('the clone must be the top of its work tree', async () => {
  const repo = await newRepo();
  await mkdir(join(repo, 'sub'));
  expect(await openGitContext(join(repo, 'sub'), await hooksFolder())).toEqual({ unavailable: 'not-a-repo' });
  // Another spelling of the top itself is still the top.
  const ctx = await openGitContext(`${repo}${process.platform === 'win32' ? '\\' : '/'}`, await hooksFolder());
  expect('unavailable' in ctx).toBe(false);
});

test('a missing git executable is no-git', async () => {
  const repo = await newRepo();
  const hooks = await hooksFolder();
  const restore = setEnv({ PATH: await tempDir('sbuild-no-git-') });
  try {
    expect(await openGitContext(repo, hooks)).toEqual({ unavailable: 'no-git' });
  } finally {
    restore();
  }
});

test(
  'stillUnmerged lists only paths that are still conflicted',
  async () => {
    const repo = await newRepo();
    const one = await put(repo, 'dir/one.txt', 'base one');
    const two = await put(repo, 'dir/two.txt', 'base two');
    const clean = await put(repo, 'clean.txt', 'clean');
    commitAll(repo, 'base');
    git(repo, ['switch', '-q', '-c', 'other']);
    await put(repo, 'dir/one.txt', 'theirs one');
    await put(repo, 'dir/two.txt', 'theirs two');
    commitAll(repo, 'theirs');
    git(repo, ['switch', '-q', 'main']);
    await put(repo, 'dir/one.txt', 'ours one');
    await put(repo, 'dir/two.txt', 'ours two');
    commitAll(repo, 'ours');
    expect(gitMayFail(repo, ['merge', '-q', 'other'])).toBe(1);
    git(repo, ['add', '--', one.path]);

    const ctx = await open(repo);
    expect(await stillUnmerged(ctx, [one.path, two.path, clean.path])).toEqual(new Set([two.path]));
    // A folder of a conflicted file matches it as a pathspec, but is not itself conflicted.
    expect(await stillUnmerged(ctx, [enc('dir')])).toEqual(new Set());
    expect(await stillUnmerged(ctx, [])).toEqual(new Set());
  },
  GIT_TIMEOUT_MS,
);

test(
  'adding a deleted conflicted file records the deletion',
  async () => {
    const repo = await newRepo();
    const base = await put(repo, 'a.txt', 'base');
    commitAll(repo, 'base');
    git(repo, ['switch', '-q', '-c', 'other']);
    git(repo, ['rm', '-q', '--', base.path]);
    git(repo, ['commit', '-q', '-m', 'delete']);
    git(repo, ['switch', '-q', 'main']);
    await put(repo, 'a.txt', 'ours');
    commitAll(repo, 'ours');
    expect(gitMayFail(repo, ['merge', '-q', 'other'])).toBe(1);

    const ctx = await open(repo);
    expect((await available(ctx)).entries).toEqual([expect.objectContaining({ kind: 'unmerged', path: base.path, code: 'UD' })]);
    await unlink(join(repo, ...base.path.split('/')));
    expect(await addPaths(ctx, [base.path])).toEqual({ ok: true });
    const head = git(repo, ['rev-parse', `HEAD:${base.path}`]).trim();
    expect((await available(ctx)).entries).toEqual([{ kind: 'changed', path: base.path, head, headMode: '100644', staged: 'deleted' }]);
  },
  GIT_TIMEOUT_MS,
);

test(
  'conflictStyle comes from the repository config',
  async () => {
    const repo = await newRepo();
    const ctx = await open(repo);
    expect((await available(ctx)).conflictStyle).toBe('merge');
    git(repo, ['config', 'merge.conflictStyle', 'zdiff3']);
    expect((await available(ctx)).conflictStyle).toBe('zdiff3');
    git(repo, ['config', 'merge.conflictStyle', 'diff3']);
    expect((await available(ctx)).conflictStyle).toBe('diff3');
  },
  GIT_TIMEOUT_MS,
);

test(
  'environment variables cannot point git at another repository or drop the guard',
  async () => {
    const repo = await newRepo();
    const other = await newRepo();
    const added = await put(repo, 'a.txt', 'a');
    await put(other, 'other.txt', 'other');
    const hooks = await hooksFolder();
    const restore = setEnv({
      GIT_DIR: join(other, '.git'),
      GIT_WORK_TREE: other,
      GIT_INDEX_FILE: join(other, '.git', 'index'),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'merge.conflictStyle',
      GIT_CONFIG_VALUE_0: 'diff3',
      GIT_CONFIG_PARAMETERS: "'merge.conflictstyle'='zdiff3'",
    });
    try {
      const ctx = await open(repo, hooks);
      expect(ctx.cwd).toBe(resolve(repo));
      expect(ctx.gitDir).toBe(resolve(repo, '.git'));
      const state = await available(ctx);
      expect(state.entries).toEqual([{ kind: 'untracked', path: added.path }]);
      expect(state.conflictStyle).toBe('merge');
    } finally {
      restore();
    }
  },
  GIT_TIMEOUT_MS,
);

test('scrubbedGitEnv drops the repository and config variables in any case, adds ours and leaves the base alone', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    GIT_AUTHOR_NAME: 'kept',
    GIT_DIR: 'forged/.git',
    git_object_directory: 'forged/.git/objects',
    Git_Work_Tree: 'w',
    GIT_INDEX_FILE: 'i',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: 'a',
    GIT_COMMON_DIR: 'c',
    // The list `withoutGitPointers` shares with the dev harness (Grok review of PR #127).
    GIT_NAMESPACE: 'ns',
    git_ceiling_directories: '/x',
    GIT_CONFIG: '/elsewhere/config',
    GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='x'",
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'x',
    GIT_TERMINAL_PROMPT: '1',
    git_no_lazy_fetch: '0',
  };
  const before = { ...base };
  // One spelling each of ours: a lower-case copy in the base is dropped, not left beside it.
  expect(scrubbedGitEnv(base)).toEqual({ PATH: '/usr/bin', GIT_AUTHOR_NAME: 'kept', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' });
  expect(base).toEqual(before);
});

test('scrubbedGitEnv drops pager, external diff, trace, replace and graft variables', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    GIT_PAGER: 'p',
    PAGER: 'p',
    git_external_diff: 'd',
    GIT_DIFF_OPTS: '-u9',
    GIT_REPLACE_REF_BASE: 'refs/other/',
    Git_Graft_File: 'g',
    GIT_TRACE: '1',
    GIT_TRACE2_EVENT: '/tmp/t',
    git_trace_packet: '1',
    GIT_TRACE_PERFORMANCE: '1',
    // Only names that start with GIT_TRACE.
    GIT_TRACKED: 'kept',
  };
  expect(scrubbedGitEnv(base)).toEqual({ PATH: '/usr/bin', GIT_TRACKED: 'kept', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' });
});

test(
  'readBlobs ignores replace refs',
  async () => {
    const repo = await newRepo();
    const file = await put(repo, 'a.txt', 'original');
    commitAll(repo, 'a');
    const original = git(repo, ['rev-parse', `HEAD:${file.path}`]).trim();
    const other = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: 'replaced', env: setupEnv(), encoding: 'utf8' }).trim();
    git(repo, ['replace', original, other]);
    // Positive control: plain git reads the replacement.
    expect(gitBytes(repo, ['cat-file', 'blob', original]).toString('utf8')).toBe('replaced');

    const ctx = await open(repo);
    expect((await readBlobs(ctx, [original])).get(original)).toEqual(file.bytes);
  },
  GIT_TIMEOUT_MS,
);

test(
  'openGitContext records the git version',
  async () => {
    const repo = await newRepo();
    const ctx = await open(repo);
    expect(ctx.version).toEqual(gitVersion(execFileSync('git', ['--version'], { encoding: 'utf8' })));
    expect(ctx.version).toHaveLength(3);
  },
  GIT_TIMEOUT_MS,
);

test(
  'addPaths refuses a conflicted path that is now a folder',
  async () => {
    const repo = await newRepo();
    const path = enc('a.txt');
    await conflictsAt(repo, [path]);
    const ctx = await open(repo);
    const target = join(repo, path);
    await unlink(target);
    await mkdir(target);
    // A repository of its own, as code in the container could make: `git add` would record it as a gitlink.
    git(target, ['init', '-q']);
    await writeFile(join(target, 'x'), 'x');
    commitAll(target, 'x');

    expect(await addPaths(ctx, [path])).toEqual({ ok: false });
    expect(await stillUnmerged(ctx, [path])).toEqual(new Set([path]));
    // Positive control: plain git add takes the folder and records a gitlink.
    git(repo, ['add', '--', path]);
    expect(git(repo, ['ls-files', '-s', '--', path])).toMatch(/^160000 /);
  },
  GIT_TIMEOUT_MS,
);

test(
  'addPaths refuses a conflicted path that is now a symlink (skipped where Windows refuses to create one)',
  async (context) => {
    const repo = await newRepo();
    const path = enc('a.txt');
    await conflictsAt(repo, [path]);
    const ctx = await open(repo);
    const outside = join(await tempDir('sbuild-link-target-'), 'target');
    await writeFile(outside, 'outside the clone');
    const target = join(repo, path);
    await unlink(target);
    try {
      await symlink(outside, target, 'file');
    } catch (err) {
      // Windows without Developer Mode or the privilege cannot create file symlinks; the junction test covers Windows.
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') {
        context.skip('symlink creation refused (EPERM) on Windows');
        return;
      }
      throw err;
    }
    expect(await addPaths(ctx, [path])).toEqual({ ok: false });
    expect(await stillUnmerged(ctx, [path])).toEqual(new Set([path]));
  },
  GIT_TIMEOUT_MS,
);

test.skipIf(process.platform !== 'win32')(
  'addPaths refuses a conflicted path that is now a junction (Windows)',
  async () => {
    const repo = await newRepo();
    const path = enc('a.txt');
    await conflictsAt(repo, [path]);
    const ctx = await open(repo);
    const target = join(repo, path);
    await unlink(target);
    await symlink(await tempDir('sbuild-junction-target-'), target, 'junction');
    expect(await addPaths(ctx, [path])).toEqual({ ok: false });
    expect(await stillUnmerged(ctx, [path])).toEqual(new Set([path]));
  },
  GIT_TIMEOUT_MS,
);

test(
  'addPaths refuses a path under a linked folder',
  async () => {
    const repo = await newRepo();
    const path = enc('dir/a.txt');
    await conflictsAt(repo, [path]);
    const ctx = await open(repo);
    const [folder, name] = path.split('/');
    const outside = await tempDir('sbuild-linked-folder-');
    await writeFile(join(outside, name), 'outside the clone');
    await rm(join(repo, folder), { recursive: true });
    // Junctions need no privilege on Windows; folder symlinks need none elsewhere.
    await symlink(outside, join(repo, folder), process.platform === 'win32' ? 'junction' : 'dir');
    expect(await addPaths(ctx, [path])).toEqual({ ok: false });
    expect(await stillUnmerged(ctx, [path])).toEqual(new Set([path]));
  },
  GIT_TIMEOUT_MS,
);

test(
  'a failed add stages nothing',
  async () => {
    const repo = await newRepo();
    const resolved = enc('resolved.txt');
    // Enough tracked paths between the two that they would not share one command line.
    const filler = Array.from({ length: 250 }, (_, i) => enc(`filler/${i}.txt`));
    for (const path of filler) await writeAt(repo, path, cipher('filler.txt', path));
    await conflictsAt(repo, [resolved]);
    await writeAt(repo, resolved, cipher('resolved.txt', 'resolved by the user'));
    const ctx = await open(repo);
    // Neither in the index nor on disk: `git add` stops with "did not match any files".
    const unknown = enc('unknown.txt');

    expect(await addPaths(ctx, [resolved, ...filler, unknown])).toEqual({ ok: false });
    expect(await stillUnmerged(ctx, [resolved])).toEqual(new Set([resolved]));
    expect(await addPaths(ctx, [resolved, ...filler])).toEqual({ ok: true });
    expect(await stillUnmerged(ctx, [resolved])).toEqual(new Set());
  },
  GIT_TIMEOUT_MS,
);

test(
  'literal pathspecs: a name like a glob or an option stages and reports only itself',
  async () => {
    const repo = await newRepo();
    // `*` cannot be a file name on Windows; `[ab]` is a glob there too.
    const special = ['[ab]', '-x', ...(process.platform === 'win32' ? [] : ['*'])];
    const all = [...special, 'a', 'b', 'c'];
    await conflictsAt(repo, all);
    const ctx = await open(repo);
    const remaining = new Set(all);
    for (const name of special) {
      expect(await stillUnmerged(ctx, [name])).toEqual(new Set([name]));
      expect(await addPaths(ctx, [name])).toEqual({ ok: true });
      remaining.delete(name);
      expect(await stillUnmerged(ctx, all)).toEqual(remaining);
      expect(new Set(stages(repo).keys())).toEqual(remaining);
    }
  },
  GIT_TIMEOUT_MS,
);

test.skipIf(process.platform !== 'win32')(
  'git is not started from the clone folder (Windows)',
  async () => {
    const repo = await newRepo();
    // If git were looked up in the clone, this would answer `--version` with node's version.
    await copyFile(process.execPath, join(repo, 'git.exe'));
    const ctx = await open(repo);
    expect((await available(ctx)).entries).toEqual([{ kind: 'untracked', path: 'git.exe' }]);
  },
  GIT_TIMEOUT_MS,
);

test(
  'a status larger than the output cap keeps the conflicts and sets truncated',
  async () => {
    const repo = await newRepo();
    const conflicts = [enc('m/one.txt'), enc('z/two.txt')];
    await conflictsAt(repo, conflicts);
    const untracked = Array.from({ length: 40 }, (_, i) => enc(`new/${i}.txt`));
    for (const path of untracked) await writeAt(repo, path, cipher('new.txt', path));

    // git's own order: tracked and unmerged records (by path) first, then every untracked record.
    const full = gitBytes(repo, STATUS_ARGS);
    const records: Array<{ kind: string; path: string; end: number }> = [];
    for (let start = 0; start < full.length; ) {
      const end = full.indexOf(0, start);
      const text = full.toString('utf8', start, end);
      records.push({ kind: text[0], path: text.slice(text.lastIndexOf(' ') + 1), end: end + 1 });
      start = end + 1;
    }
    const firstUntracked = records.findIndex((r) => r.kind === '?');
    expect(firstUntracked).toBe(conflicts.length);
    expect(records.slice(firstUntracked).every((r) => r.kind === '?')).toBe(true);
    expect(records.length).toBe(conflicts.length + untracked.length);

    // The cap ends 5 bytes into the fourth untracked record.
    const cap = records[firstUntracked + 2].end + 5;
    const ctx = await open(repo);
    const capped = await readGitState(ctx, 3, { statusMaxBytes: cap });
    if (!capped.available) throw new Error(`state unavailable: ${capped.reason}`);
    expect(parseGitState(capped)).toEqual(capped);
    expect(capped.truncated).toBe(true);
    expect(capped.entries.filter((e) => e.kind === 'unmerged').map((e) => e.path).sort()).toEqual([...conflicts].sort());
    expect(capped.entries.filter((e) => e.kind === 'untracked')).toEqual(
      records.slice(firstUntracked, firstUntracked + 3).map((r) => ({ kind: 'untracked', path: r.path })),
    );

    const whole = await available(ctx);
    expect(whole.truncated).toBe(false);
    expect(whole.entries.filter((e) => e.kind === 'untracked')).toHaveLength(untracked.length);
  },
  GIT_TIMEOUT_MS,
);

test('allowedObjectIds takes the HEAD and stage ids of the state', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(40));
  expect(
    allowedObjectIds({
      seq: 1,
      available: true,
      operation: 'merge',
      conflictStyle: 'merge',
      truncated: false,
      entries: [
        { kind: 'changed', path: 'm', head: a, headMode: '100644', index: a, indexMode: '100644', unstaged: 'modified' },
        { kind: 'changed', path: 'n', unstaged: 'added' },
        { kind: 'untracked', path: 'u' },
        { kind: 'unmerged', path: 'x', code: 'UU', base: b, ours: c, theirs: d },
      ],
    }),
  ).toEqual(new Set([a, b, c, d]));
  expect(allowedObjectIds({ seq: 1, available: false, reason: 'failed' })).toEqual(new Set());
});
