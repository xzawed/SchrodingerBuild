import * as cp from 'node:child_process';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { encryptFile, encryptPath } from '@sbuild/crypto';
import { type GitStateArgs, parseGitState, stagedDigest, stagedRowsOf } from '@sbuild/ext-protocol';
import { gitSupport, gitVersion } from '../src/git-status.js';
import {
  COMMIT_READ_BACK_MS,
  type GitContext,
  addPaths,
  commitIdentity,
  commitIndex,
  fileKinds,
  guardArgs,
  hasHead,
  openGitContext,
  readGitState,
  readIndexChanges,
  readOperation,
  signingOn,
  stagePaths,
  unstagePaths,
  writeGuardArgs,
} from '../src/host-git.js';

// The code under test spawns git through `execFile`; the recorder wraps it to see every argument list, its stdin and
// its options.
const real = vi.hoisted(() => ({ execFile: undefined as unknown as typeof import('node:child_process').execFile }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  real.execFile = actual.execFile;
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

// Real git (CI: ubuntu-latest and windows-latest); every test starts many git processes.
const GIT_TIMEOUT_MS = 120_000;
const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const DEK = Buffer.alloc(32, 7);
const NAME_KEY = Buffer.alloc(32, 9);

const temps: string[] = [];
let globalConfig = '';
let restoreConfigEnv: () => void = () => {};

function setEnv(vars: Record<string, string | undefined>): () => void {
  const saved = Object.keys(vars).map((key) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of saved.reverse()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

beforeAll(async () => {
  const version = execFileSync('git', ['--version'], { encoding: 'utf8' }).trim();
  console.log(`host-git-write tests use: ${version}`);
  if (gitSupport(version) !== 'ok') throw new Error(`host-git-write tests need git 2.41.0 or newer; found "${version}"`);
  // The code under test reads the user's global and system config like any git call: point both away.
  const dir = await tempDir('sbuild-write-config-');
  globalConfig = join(dir, 'global.gitconfig');
  await writeFile(globalConfig, '');
  restoreConfigEnv = setEnv({ GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' });
});

afterAll(async () => {
  restoreConfigEnv();
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

afterEach(async () => {
  vi.mocked(cp.execFile).mockImplementation(real.execFile);
  await writeFile(globalConfig, '');
  for (const dir of temps.splice(1)) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function tempDir(prefix: string): Promise<string> {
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

/** Test setup git: fixed identity. Not the code under test. */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...SETUP_CONFIG, ...args], { encoding: 'utf8', env: setupEnv() });
}

function gitBytes(cwd: string, args: string[]): Buffer {
  return execFileSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], { env: setupEnv() });
}

function gitStatus(cwd: string, args: string[], extraConfig: string[] = SETUP_CONFIG): number | null {
  return spawnSync('git', ['-C', cwd, ...extraConfig, ...args], { env: setupEnv(), encoding: 'utf8' }).status;
}

async function newRepo(...init: string[]): Promise<string> {
  const dir = await tempDir('sbuild-write-');
  git(dir, ['init', '-q', '-b', 'main', ...init]);
  // Local, so it also binds the code under test, which does not take the setup flags.
  git(dir, ['config', 'core.autocrlf', 'false']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  return dir;
}

async function open(repo: string): Promise<GitContext> {
  const ctx = await openGitContext(repo, join(await tempDir('sbuild-write-hooks-'), 'git-empty-hooks'));
  if ('unavailable' in ctx) throw new Error(`context unavailable: ${ctx.unavailable}`);
  return ctx;
}

async function available(ctx: GitContext): Promise<Extract<GitStateArgs, { available: true }>> {
  const state = await readGitState(ctx, 1);
  if (!state.available) throw new Error(`state unavailable: ${state.reason}`);
  expect(parseGitState(state)).toEqual(state);
  return state;
}

const enc = (relPath: string) => encryptPath(NAME_KEY, relPath);

function cipher(relPath: string, text: string): Buffer {
  return encryptFile({ key: DEK, projectId: PROJECT, dekVersion: 1, relPath, plaintext: Buffer.from(text) });
}

const fileOf = (repo: string, path: string) => join(repo, ...path.split('/'));

/** Writes real ciphertext for a plaintext path under its encrypted name; returns the encrypted path and bytes. */
async function put(repo: string, relPath: string, text: string): Promise<{ path: string; bytes: Buffer }> {
  const path = enc(relPath);
  const bytes = cipher(relPath, text);
  await mkdir(dirname(fileOf(repo, path)), { recursive: true });
  await writeFile(fileOf(repo, path), bytes);
  return { path, bytes };
}

function commitAll(repo: string, message: string): void {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
}

const indexHash = async (repo: string) => createHash('sha256').update(await readFile(join(repo, '.git', 'index'))).digest('hex');

interface Call {
  args: string[];
  input: string;
  timeout: number | undefined;
  maxBuffer: number | undefined;
  env: NodeJS.ProcessEnv;
}
type ExecCallback = (err: cp.ExecFileException | null, stdout: Buffer, stderr: Buffer) => void;

/** Records every git the code under test starts from now on. */
function record(): Call[] {
  const calls: Call[] = [];
  vi.mocked(cp.execFile).mockImplementation(((file: string, args: string[], options: cp.ExecFileOptions, callback: ExecCallback) => {
    const call: Call = { args: [...args], input: '', timeout: options.timeout, maxBuffer: options.maxBuffer, env: options.env ?? {} };
    calls.push(call);
    const child = real.execFile(file, args, { ...options, encoding: 'buffer' }, (err, stdout, stderr) => callback(err, stdout as Buffer, stderr as Buffer));
    const stdin = child.stdin;
    if (stdin !== null) {
      const end = stdin.end.bind(stdin) as (chunk?: unknown) => typeof stdin;
      stdin.end = ((chunk?: unknown) => {
        if (typeof chunk === 'string') call.input += chunk;
        return end(chunk);
      }) as typeof stdin.end;
    }
    return child;
  }) as never);
  return calls;
}

/** The arguments after `-C <clone>` and the M4 guard. */
const afterGuard = (ctx: GitContext, call: Call): string[] => call.args.slice(2 + guardArgs(ctx).length);

/**
 * Marker programs: `command(name)` writes `marker-<name>` next to the script, outside the clone. git runs them through
 * a shell; forward slashes and double quotes survive spaces and Windows paths.
 */
async function markers(): Promise<{ dir: string; command: (name: string) => string; seen: () => Promise<string[]> }> {
  const dir = await tempDir('sbuild-write-marks-');
  const script = join(dir, 'mark.cjs');
  await writeFile(
    script,
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(__dirname, 'marker-' + process.argv[2]), 'ran');",
      // A pre-commit or commit-msg hook that ran would stop the commit.
      "process.exit(process.argv[2].startsWith('fail-') ? 1 : 0);",
      '',
    ].join('\n'),
  );
  const fwd = (p: string) => p.replace(/\\/g, '/');
  return {
    dir,
    command: (name) => `"${fwd(process.execPath)}" "${fwd(script)}" ${name}`,
    seen: async () => (await readdir(dir)).filter((name) => name !== 'mark.cjs').sort(),
  };
}

/** A git with config-defined hooks (2.54+) lists them; older git has no `git hook list`. */
function configHooksSupported(repo: string): boolean {
  const version = gitVersion(execFileSync('git', ['--version'], { encoding: 'utf8' }));
  if (version === undefined || version[0] < 2 || (version[0] === 2 && version[1] < 54)) return false;
  // The friendly name on a line of its own, not `mark.cjs` in a command.
  const list = spawnSync('git', ['-C', repo, 'hook', 'list', 'post-commit'], { env: setupEnv(), encoding: 'utf8' }).stdout;
  return list.split(/\r?\n/).some((line) => line.trim().split(/\s+/).includes('mark'));
}

test('writeGuardArgs turns off gc, maintenance, the editor, rerere and config hooks of every write event', () => {
  const args = writeGuardArgs();
  expect(args.slice(0, 8)).toEqual(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.editor=true', '-c', 'rerere.enabled=false']);
  for (const event of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-index-change', 'reference-transaction', 'post-rewrite', 'pre-auto-gc']) {
    expect(args).toContain(`hook.${event}.enabled=false`);
  }
  // Every value goes with its own -c.
  for (let k = 0; k < args.length; k += 2) expect(args[k]).toBe('-c');
});

test(
  'stagePaths is atomic: one missing untracked path stages nothing',
  async () => {
    const repo = await newRepo();
    await put(repo, 'seed.txt', 'seed');
    commitAll(repo, 'seed');
    const a = await put(repo, 'a.txt', 'a');
    const b = await put(repo, 'dir/b.txt', 'b');
    const missing = enc('missing.txt');
    const ctx = await open(repo);
    const before = await indexHash(repo);

    expect(await stagePaths(ctx, [a.path, b.path, missing])).toEqual({ ok: false });
    expect(await indexHash(repo)).toBe(before);

    const calls = record();
    expect(await stagePaths(ctx, [a.path, b.path])).toEqual({ ok: true });
    const state = await available(ctx);
    expect(state.entries.filter((e) => e.kind === 'changed' && e.staged === 'added').map((e) => e.path).sort()).toEqual([a.path, b.path].sort());
    // One add under the write guard, paths on stdin, never stopped: not by a time limit and not for its output.
    const add = calls.find((call) => afterGuard(ctx, call).includes('add'));
    expect(add).toBeDefined();
    expect(afterGuard(ctx, add!).slice(0, writeGuardArgs().length)).toEqual(writeGuardArgs());
    expect(add!.args.slice(-3)).toEqual(['add', '--pathspec-from-file=-', '--pathspec-file-nul']);
    expect(add!.input).toBe(`${a.path}\0${b.path}\0`);
    expect(add!.timeout).toBe(0);
    expect(add!.maxBuffer).toBe(Infinity);
    expect(add!.env.GIT_EDITOR).toBe('true');
    expect(calls.filter((call) => afterGuard(ctx, call).includes('add'))).toHaveLength(1);
  },
  GIT_TIMEOUT_MS,
);

/**
 * From now on the git of an index write waits for the file `gate`, in a process of its own that takes the same options.
 * Returns how each of them ended.
 */
function heldWrites(gate: string): Array<{ killed: boolean }> {
  const ended: Array<{ killed: boolean }> = [];
  const hold = [
    "const { spawnSync } = require('node:child_process');",
    "const { existsSync, readFileSync } = require('node:fs');",
    'const input = readFileSync(0);',
    'const [, gate, file, ...args] = process.argv;',
    'const timer = setInterval(() => {',
    '  if (!existsSync(gate)) return;',
    '  clearInterval(timer);',
    "  process.exit(spawnSync(file, args, { input, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true }).status ?? 99);",
    '}, 50);',
  ].join('\n');
  vi.mocked(cp.execFile).mockImplementation(((file: string, args: string[], options: cp.ExecFileOptions, callback: ExecCallback) => {
    if (!args.includes('core.editor=true')) return real.execFile(file, args, { ...options, encoding: 'buffer' }, callback as never);
    return real.execFile(process.execPath, ['-e', hold, gate, file, ...args], { ...options, encoding: 'buffer' }, (err, stdout, stderr) => {
      ended.push({ killed: err?.killed === true });
      callback(err, stdout as Buffer, stderr as Buffer);
    });
  }) as never);
  return ended;
}

test(
  'a write past the deadline is answered as running, is not stopped, and tells how it ended',
  async () => {
    const stagedIn = async (ctx: GitContext) => (await available(ctx)).entries.filter((e) => e.kind === 'changed' && e.staged !== undefined).map((e) => e.path);
    /** A repository with one commit and the untracked file `a.txt`. */
    const make = async () => {
      const repo = await newRepo();
      await put(repo, 'seed.txt', 'seed');
      commitAll(repo, 'seed');
      return { repo, a: (await put(repo, 'a.txt', 'a')).path, ctx: await open(repo) };
    };
    // One repository for each write, so that all four can wait at once.
    const [stage, unstage, resolve, commit] = [await make(), await make(), await make(), await make()];
    await stagePaths(unstage.ctx, [unstage.a]);
    await stagePaths(commit.ctx, [commit.a]);
    const seed = git(commit.repo, ['rev-parse', 'HEAD']);

    const gate = join(await tempDir('sbuild-write-gate-'), 'go');
    const ended = heldWrites(gate);
    const deadline = performance.now() + 5_000;
    const answers = await Promise.all([
      stagePaths({ ...stage.ctx, deadline }, [stage.a]),
      unstagePaths({ ...unstage.ctx, deadline }, [unstage.a], true),
      addPaths({ ...resolve.ctx, deadline }, [enc('missing.txt')]),
      // A commit keeps some of its time back for reading the new commit id.
      commitIndex({ ...commit.ctx, deadline: deadline + COMMIT_READ_BACK_MS }, 'late', false),
    ]);
    expect(answers.map((answer) => 'running' in answer)).toEqual([true, true, true, true]);
    expect(ended).toEqual([]);
    expect(await stagedIn(stage.ctx)).toEqual([]);

    await writeFile(gate, '');
    const running = answers.map((answer) => ('running' in answer ? answer.running : undefined));
    // Each git ended by itself, the one that was given a missing file with a failure.
    expect(await Promise.all(running)).toEqual([true, true, false, true]);
    expect(ended).toEqual(Array.from({ length: 4 }, () => ({ killed: false })));
    expect(await stagedIn(stage.ctx)).toEqual([stage.a]);
    expect(await stagedIn(unstage.ctx)).toEqual([]);
    expect(await stagedIn(resolve.ctx)).toEqual([]);
    expect(git(commit.repo, ['rev-parse', 'HEAD^'])).toBe(seed);
    for (const { repo } of [stage, unstage, resolve, commit]) expect(await readdir(join(repo, '.git'))).not.toContain('index.lock');
  },
  GIT_TIMEOUT_MS,
);

test(
  'past the deadline no git starts: a write does nothing and a read fails',
  async () => {
    const repo = await newRepo();
    await put(repo, 'seed.txt', 'seed');
    commitAll(repo, 'seed');
    const a = await put(repo, 'a.txt', 'a');
    const ctx = await open(repo);
    const late = { ...ctx, deadline: performance.now() - 1 };
    const before = await indexHash(repo);
    const calls = record();
    expect(await stagePaths(late, [a.path])).toEqual({ ok: false });
    expect(await addPaths(late, [a.path])).toEqual({ ok: false });
    expect(await unstagePaths(late, [a.path], true)).toEqual({ ok: false });
    expect(await commitIndex(late, 'late', false)).toEqual({ ok: false });
    await expect(hasHead(late)).rejects.toThrow();
    await expect(readIndexChanges(late, true)).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect(await indexHash(repo)).toBe(before);

    // Before it, a read is stopped at the deadline or at its own limit, whichever comes first.
    await hasHead({ ...ctx, deadline: performance.now() + 5_000 });
    await hasHead({ ...ctx, deadline: performance.now() + 500_000 });
    await hasHead(ctx);
    const limits = calls.map((call) => call.timeout ?? 0);
    expect(limits[0]).toBeGreaterThan(3_000);
    expect(limits[0]).toBeLessThanOrEqual(5_000);
    expect(limits.slice(1)).toEqual([30_000, 30_000]);
  },
  GIT_TIMEOUT_MS,
);

test(
  'staged blob equals the file bytes with core.autocrlf=true',
  async () => {
    const repo = await newRepo();
    git(repo, ['config', 'core.autocrlf', 'true']);
    // Real ciphertext with CRLF and LF inside: the header's NUL makes git treat it as binary (S1).
    let bytes: Buffer = Buffer.alloc(0);
    for (let k = 0; k < 200 && !(bytes.includes('\r\n') && bytes.includes('\n', bytes.indexOf('\r\n') + 2)); k++) bytes = cipher('crlf.bin', `text ${k} `.repeat(4000));
    expect(bytes.includes('\r\n')).toBe(true);
    const path = enc('crlf.bin');
    await writeFile(fileOf(repo, path), bytes);
    const ctx = await open(repo);
    expect(await stagePaths(ctx, [path])).toEqual({ ok: true });
    expect(gitBytes(repo, ['cat-file', 'blob', `:${path}`]).equals(bytes)).toBe(true);
  },
  GIT_TIMEOUT_MS,
);

test(
  'unstagePaths restores the index without touching the work tree',
  async () => {
    const repo = await newRepo();
    const m = await put(repo, 'm.txt', 'm');
    const d = await put(repo, 'd.txt', 'd');
    commitAll(repo, 'base');
    const m2 = await put(repo, 'm.txt', 'm changed');
    const a = await put(repo, 'a.txt', 'a');
    await unlink(fileOf(repo, d.path));
    git(repo, ['add', '-A']);
    const ctx = await open(repo);
    expect(await hasHead(ctx)).toBe(true);
    const mtimes = [(await stat(fileOf(repo, m.path))).mtimeMs, (await stat(fileOf(repo, a.path))).mtimeMs];

    const calls = record();
    expect(await unstagePaths(ctx, [m.path, a.path, d.path], true)).toEqual({ ok: true });
    const restore = calls.find((call) => afterGuard(ctx, call).includes('restore'));
    expect(restore!.args.slice(-4)).toEqual(['restore', '--staged', '--pathspec-from-file=-', '--pathspec-file-nul']);
    expect(afterGuard(ctx, restore!).slice(0, writeGuardArgs().length)).toEqual(writeGuardArgs());

    const state = await available(ctx);
    const head = git(repo, ['rev-parse', `HEAD:${m.path}`]).trim();
    expect(state.entries).toContainEqual({ kind: 'changed', path: m.path, head, headMode: '100644', index: head, indexMode: '100644', unstaged: 'modified' });
    expect(state.entries).toContainEqual({ kind: 'untracked', path: a.path });
    expect(state.entries).toContainEqual(expect.objectContaining({ kind: 'changed', path: d.path, unstaged: 'deleted' }));
    expect((await readFile(fileOf(repo, m.path))).equals(m2.bytes)).toBe(true);
    expect((await readFile(fileOf(repo, a.path))).equals(a.bytes)).toBe(true);
    expect([(await stat(fileOf(repo, m.path))).mtimeMs, (await stat(fileOf(repo, a.path))).mtimeMs]).toEqual(mtimes);

    // All or none: one path git does not know leaves the index as it was.
    git(repo, ['add', '-A']);
    const before = await indexHash(repo);
    expect(await unstagePaths(ctx, [m.path, enc('never-tracked.txt')], true)).toEqual({ ok: false });
    expect(await indexHash(repo)).toBe(before);
  },
  GIT_TIMEOUT_MS,
);

test(
  'unstagePaths before the first commit uses rm --cached',
  async () => {
    const repo = await newRepo();
    const x = await put(repo, 'x.txt', 'x');
    const y = await put(repo, 'y.txt', 'y');
    git(repo, ['add', '-A']);
    // AM: the index differs from the file too, which `rm --cached` refuses without -f.
    const y2 = await put(repo, 'y.txt', 'y changed');
    const ctx = await open(repo);
    expect(await hasHead(ctx)).toBe(false);

    const calls = record();
    expect(await unstagePaths(ctx, [x.path, y.path], false)).toEqual({ ok: true });
    expect(calls.find((call) => afterGuard(ctx, call).includes('rm'))!.args.slice(-6)).toEqual([
      'rm',
      '--cached',
      '-f',
      '-q',
      '--pathspec-from-file=-',
      '--pathspec-file-nul',
    ]);
    const state = await available(ctx);
    expect(state.entries).toEqual(expect.arrayContaining([{ kind: 'untracked', path: x.path }, { kind: 'untracked', path: y.path }]));
    expect((await readFile(fileOf(repo, x.path))).equals(x.bytes)).toBe(true);
    expect((await readFile(fileOf(repo, y.path))).equals(y2.bytes)).toBe(true);

    // All or none here too.
    git(repo, ['add', '-A']);
    const before = await indexHash(repo);
    expect(await unstagePaths(ctx, [x.path, enc('never-tracked.txt')], false)).toEqual({ ok: false });
    expect(await indexHash(repo)).toBe(before);
  },
  GIT_TIMEOUT_MS,
);

test(
  'readIndexChanges lists every staged change and counts symlinks, gitlinks and plaintext names as hidden',
  async () => {
    const repo = await newRepo();
    const m = await put(repo, 'src/m.txt', 'm');
    const d = await put(repo, 'd.txt', 'd');
    const x = await put(repo, 'run.sh', 'x');
    commitAll(repo, 'base');
    const headOf = (path: string) => git(repo, ['rev-parse', `HEAD:${path}`]).trim();
    const [hm, hd, hx] = [headOf(m.path), headOf(d.path), headOf(x.path)];

    await put(repo, 'src/m.txt', 'm changed');
    const a = await put(repo, 'a.txt', 'a');
    await unlink(fileOf(repo, d.path));
    git(repo, ['add', '-A']);
    git(repo, ['update-index', '--chmod=+x', '--', x.path]);
    // What the container cannot show: plaintext names, a link, a gitlink and an engine temp name.
    await writeFile(join(repo, 'plain.txt'), 'plain');
    git(repo, ['add', '--', 'plain.txt']);
    git(repo, ['update-index', '--add', '--cacheinfo', `100644,${hm},git~2`]);
    git(repo, ['update-index', '--add', '--cacheinfo', `120000,${hm},${enc('link')}`]);
    git(repo, ['update-index', '--add', '--cacheinfo', `160000,${git(repo, ['rev-parse', 'HEAD']).trim()},${enc('sub')}`]);
    git(repo, ['update-index', '--add', '--cacheinfo', `100644,${hm},${enc('dir')}/.sbtmp-0123`]);

    const ctx = await open(repo);
    const changes = await readIndexChanges(ctx, true);
    const indexOf = (path: string) => git(repo, ['rev-parse', `:${path}`]).trim();
    expect(changes.conflicts).toBe(false);
    expect(changes.hidden).toBe(5);
    expect([...changes.rows].sort((p, q) => (p.path < q.path ? -1 : 1))).toEqual(
      [
        { path: m.path, staged: 'modified', head: hm, headMode: '100644', index: indexOf(m.path), indexMode: '100644' },
        { path: d.path, staged: 'deleted', head: hd, headMode: '100644' },
        { path: x.path, staged: 'modified', head: hx, headMode: '100644', index: hx, indexMode: '100755' },
        { path: a.path, staged: 'added', index: indexOf(a.path), indexMode: '100644' },
      ].sort((p, q) => (p.path < q.path ? -1 : 1)),
    );
  },
  GIT_TIMEOUT_MS,
);

test(
  'an intent-to-add path is not a staged row and keeps the digest equal to the status state',
  async () => {
    const repo = await newRepo();
    const m = await put(repo, 'm.txt', 'm');
    const old = await put(repo, 'old/name.txt', 'moved');
    const x = await put(repo, 'run.sh', 'x');
    commitAll(repo, 'base');
    await put(repo, 'm.txt', 'm changed');
    // A rename pair: the state shows the old path deleted and the new one added (`--no-renames`).
    const moved = await put(repo, 'new/name.txt', 'moved');
    await rm(fileOf(repo, old.path));
    const a = await put(repo, 'a.txt', 'a');
    git(repo, ['add', '-A']);
    git(repo, ['update-index', '--chmod=+x', '--', x.path]);
    const ita = await put(repo, 'ita.txt', 'intent');
    git(repo, ['add', '-N', '--', ita.path]);

    const ctx = await open(repo);
    const state = await available(ctx);
    expect(state.entries).toContainEqual({ kind: 'changed', path: ita.path, unstaged: 'added' });
    const changes = await readIndexChanges(ctx, true);
    expect(changes.rows.map((row) => row.path)).not.toContain(ita.path);
    expect(changes.rows.map((row) => row.path).sort()).toEqual([m.path, old.path, moved.path, a.path, x.path].sort());
    expect(stagedDigest(changes.rows)).toBe(stagedDigest(stagedRowsOf(state.entries)));
  },
  GIT_TIMEOUT_MS,
);

test(
  'readIndexChanges reports conflict stages and reads the empty tree before the first commit',
  async () => {
    const repo = await newRepo();
    const f = await put(repo, 'f.txt', 'base');
    const ctx = await open(repo);
    git(repo, ['add', '-A']);
    const unborn = await readIndexChanges(ctx, false);
    expect(unborn).toEqual({
      conflicts: false,
      hidden: 0,
      rows: [{ path: f.path, staged: 'added', index: git(repo, ['rev-parse', `:${f.path}`]).trim(), indexMode: '100644' }],
    });
    expect(stagedDigest(unborn.rows)).toBe(stagedDigest(stagedRowsOf((await available(ctx)).entries)));
    git(repo, ['commit', '-q', '-m', 'base']);
    git(repo, ['switch', '-q', '-c', 'other']);
    await put(repo, 'f.txt', 'theirs');
    commitAll(repo, 'theirs');
    git(repo, ['switch', '-q', 'main']);
    await put(repo, 'f.txt', 'ours');
    commitAll(repo, 'ours');
    expect(gitStatus(repo, ['merge', '-q', 'other'])).toBe(1);
    expect((await readIndexChanges(ctx, true)).conflicts).toBe(true);
    expect(await readOperation(ctx)).toBe('merge');
  },
  GIT_TIMEOUT_MS,
);

test(
  'commitIndex takes the message from stdin and runs no hook, editor or signing program',
  async () => {
    const repo = await newRepo();
    await put(repo, 'seed.txt', 'seed');
    commitAll(repo, 'seed');
    const marks = await markers();
    const hooks = join(repo, '.git', 'hooks');
    await mkdir(hooks, { recursive: true });
    for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-index-change', 'reference-transaction']) {
      const name = hook === 'pre-commit' || hook === 'commit-msg' ? `fail-${hook}` : hook;
      await writeFile(join(hooks, hook), `#!/bin/sh\n${marks.command(name)}\n`);
      await chmod(join(hooks, hook), 0o755);
    }
    git(repo, ['config', 'core.editor', marks.command('editor')]);
    git(repo, ['config', 'gpg.program', marks.command('gpg')]);
    git(repo, ['config', 'commit.gpgSign', 'true']);
    // Hooks defined in config (git 2.54+): they run whatever core.hooksPath says.
    git(repo, ['config', 'hook.mark.command', marks.command('config-hook')]);
    for (const event of ['pre-commit', 'commit-msg', 'post-commit', 'post-index-change', 'reference-transaction']) git(repo, ['config', '--add', 'hook.mark.event', event]);

    const f = await put(repo, 'f.txt', 'f');
    const ctx = await open(repo);
    expect(await stagePaths(ctx, [f.path])).toEqual({ ok: true });
    const message = 'Subject 제목\n\n# not a comment with -F\nbody line  \n\n\n';
    const calls = record();
    const result = await commitIndex(ctx, message, false);
    expect(result).toEqual({ ok: true, commit: git(repo, ['rev-parse', 'HEAD']).trim(), detached: false });
    expect(await marks.seen()).toEqual([]);

    // The message went in on stdin only, never as an argument.
    const commit = calls.find((call) => afterGuard(ctx, call).includes('commit'))!;
    expect(commit.input).toBe(message);
    // `--quiet`, no summary on stdout: it lists every added or deleted path, past the output cap for a large commit (Bugbot).
    expect(commit.args.slice(-6)).toEqual(['commit', '--quiet', '--no-verify', '--cleanup=whitespace', '-F', '-']);
    expect(commit.args).toEqual(expect.arrayContaining(['--no-replace-objects', 'commit.gpgSign=false', 'i18n.commitEncoding=UTF-8', 'hook.mark.enabled=false']));
    for (const call of calls) for (const arg of call.args) expect(arg.includes('Subject') || arg.includes('제목')).toBe(false);
    // The `whitespace` cleanup: `#` lines stay, trailing blanks go.
    const body = gitBytes(repo, ['cat-file', 'commit', 'HEAD']).toString('utf8');
    expect(body.slice(body.indexOf('\n\n') + 2)).toBe('Subject 제목\n\n# not a comment with -F\nbody line\n');
    expect(gitBytes(repo, ['cat-file', 'commit', 'HEAD']).toString('utf8')).not.toContain('gpgsig');

    // Positive control: the same repository without the guard runs the hooks (and the config hook where git has them).
    await put(repo, 'g.txt', 'g');
    git(repo, ['add', '-A']);
    expect(gitStatus(repo, ['commit', '-q', '-m', 'unguarded'])).not.toBe(0);
    const seen = await marks.seen();
    expect(seen).toContain('marker-fail-pre-commit');
    if (configHooksSupported(repo)) expect(seen).toContain('marker-config-hook');
  },
  GIT_TIMEOUT_MS,
);

test(
  'commitIndex with noEdit concludes a merge with two parents and no Conflicts lines',
  async () => {
    const repo = await newRepo();
    const f = await put(repo, 'f.txt', 'base');
    commitAll(repo, 'base');
    git(repo, ['switch', '-q', '-c', 'other']);
    await put(repo, 'f.txt', 'theirs');
    commitAll(repo, 'theirs');
    git(repo, ['switch', '-q', 'main']);
    await put(repo, 'f.txt', 'ours');
    commitAll(repo, 'ours');
    expect(gitStatus(repo, ['merge', '-q', 'other'])).toBe(1);
    await put(repo, 'f.txt', 'resolved');
    const ctx = await open(repo);
    expect(await stagePaths(ctx, [f.path])).toEqual({ ok: true });
    expect(await readOperation(ctx)).toBe('merge');

    const calls = record();
    const result = await commitIndex(ctx, '', true);
    expect(result).toMatchObject({ ok: true, detached: false });
    expect(calls.find((call) => afterGuard(ctx, call).includes('commit'))?.args.slice(-5)).toEqual(['commit', '--quiet', '--no-verify', '--no-edit', '--cleanup=strip']);
    expect(git(repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ')).toHaveLength(3);
    const body = gitBytes(repo, ['cat-file', 'commit', 'HEAD']).toString('utf8');
    expect(body).toContain("Merge branch 'other'");
    expect(body).not.toContain('Conflicts');
    expect(body).not.toContain(f.path);
    expect(await readOperation(ctx)).toBe('none');
  },
  GIT_TIMEOUT_MS,
);

test.each([
  ['commit.cleanup', 'strip'],
  ['commit.cleanup', 'scissors'],
  ['commit.cleanup', 'verbatim'],
  ['i18n.commitEncoding', 'cp949'],
])(
  'the host setting %s=%s changes no message that was sent, nor its encoding',
  async (key, value) => {
    const repo = await newRepo();
    const path = await diverge(repo);
    const ctx = await open(repo);
    // The header and the message of the commit just made, as they are in the object.
    const head = (): [string, string] => {
      const object = gitBytes(repo, ['cat-file', 'commit', 'HEAD']).toString('utf8');
      const end = object.indexOf('\n\n');
      return [object.slice(0, end), object.slice(end + 2)];
    };
    const commit = async (text: string, message: string, noEdit: boolean) => {
      await put(repo, 'f.txt', text);
      expect(await stagePaths(ctx, [path])).toEqual({ ok: true });
      expect(await commitIndex(ctx, message, noEdit)).toMatchObject({ ok: true });
      const [header, body] = head();
      if (!noEdit) expect(header).not.toMatch(/^encoding /m);
      return body;
    };
    // The user's own config, as `git config --global` writes it.
    git(repo, ['config', '--global', key, value]);

    expect(await commit('one', '#12 고침', false)).toBe('#12 고침\n');
    const scissors = '# ------------------------ >8 ------------------------';
    expect(await commit('two', `제목  \n\n\n#12 관련\n${scissors}\n아래 줄\n\n\n`, false)).toBe(`제목\n\n#12 관련\n${scissors}\n아래 줄\n`);

    // git's own merge message, without the lines that name the conflicts.
    expect(gitStatus(repo, ['merge', '-q', 'other'])).toBe(1);
    expect(await commit('three', '', true)).toBe("Merge branch 'other'\n");
  },
  GIT_TIMEOUT_MS,
);

test(
  'a merge commit without a message keeps the encoding the host set: its words are from the host',
  async () => {
    const repo = await newRepo();
    const path = await diverge(repo);
    const ctx = await open(repo);
    // '한글' in cp949, which is not UTF-8: the user's name in the global config, and the message file of the merge.
    const words = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]);
    git(repo, ['config', '--unset', 'user.name']);
    await writeFile(globalConfig, Buffer.concat([Buffer.from('[i18n]\n\tcommitEncoding = cp949\n[user]\n\tname = '), words, Buffer.from('\n')]));
    const file = join(await tempDir('sbuild-write-message-'), 'message');
    await writeFile(file, words);
    expect(gitStatus(repo, ['merge', '-q', '-F', file, 'other'])).toBe(1);

    await put(repo, 'f.txt', 'merged');
    expect(await stagePaths(ctx, [path])).toEqual({ ok: true });
    expect(await commitIndex(ctx, '', true)).toMatchObject({ ok: true });
    // Byte for byte as the host wrote them (latin1 maps every byte to one character), under the name of their encoding.
    const object = gitBytes(repo, ['cat-file', 'commit', 'HEAD']).toString('latin1');
    const end = object.indexOf('\n\n');
    expect(object.slice(end + 2)).toBe(`${words.toString('latin1')}\n`);
    expect(object.slice(0, end)).toContain(`\nauthor ${words.toString('latin1')} <`);
    expect(object.slice(0, end)).toMatch(/^encoding cp949$/m);
  },
  GIT_TIMEOUT_MS,
);

test(
  'commitIndex reports detached HEAD',
  async () => {
    const repo = await newRepo();
    await put(repo, 'seed.txt', 'seed');
    commitAll(repo, 'seed');
    git(repo, ['switch', '-q', '--detach']);
    const f = await put(repo, 'f.txt', 'f');
    const ctx = await open(repo);
    expect(await stagePaths(ctx, [f.path])).toEqual({ ok: true });
    const result = await commitIndex(ctx, 'detached commit', false);
    expect(result).toEqual({ ok: true, commit: git(repo, ['rev-parse', 'HEAD']).trim(), detached: true });
  },
  GIT_TIMEOUT_MS,
);

test(
  'commitIdentity is false with an empty user.name or with user.useConfigOnly and no user.email',
  async () => {
    // Identity from the environment would hide what the config says.
    const restore = setEnv({
      GIT_AUTHOR_NAME: undefined,
      GIT_AUTHOR_EMAIL: undefined,
      GIT_COMMITTER_NAME: undefined,
      GIT_COMMITTER_EMAIL: undefined,
      EMAIL: undefined,
    });
    try {
      const repo = await newRepo();
      const ctx = await open(repo);
      expect(await commitIdentity(ctx)).toBe(true);

      git(repo, ['config', 'user.name', '']);
      expect(await commitIdentity(ctx)).toBe(false);

      git(repo, ['config', 'user.name', 'Test']);
      git(repo, ['config', '--unset', 'user.email']);
      git(repo, ['config', 'user.useConfigOnly', 'true']);
      expect(await commitIdentity(ctx)).toBe(false);
    } finally {
      restore();
    }
  },
  GIT_TIMEOUT_MS,
);

test(
  'signingOn reads commit.gpgSign as a bool',
  async () => {
    const repo = await newRepo();
    const ctx = await open(repo);
    expect(await signingOn(ctx)).toBe(false);
    for (const [value, on] of [
      ['true', true],
      ['yes', true],
      ['1', true],
      ['false', false],
      ['off', false],
    ] as const) {
      git(repo, ['config', 'commit.gpgSign', value]);
      expect(await signingOn(ctx), value).toBe(on);
    }
    git(repo, ['config', 'commit.gpgSign', 'maybe']);
    await expect(signingOn(ctx)).rejects.toThrow();
  },
  GIT_TIMEOUT_MS,
);

test(
  'a held index.lock fails stage, unstage and commit and leaves the index',
  async () => {
    const repo = await newRepo();
    const m = await put(repo, 'm.txt', 'm');
    commitAll(repo, 'base');
    await put(repo, 'm.txt', 'm staged');
    git(repo, ['add', '-A']);
    const a = await put(repo, 'a.txt', 'a');
    const ctx = await open(repo);
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    const before = await indexHash(repo);
    const lock = join(repo, '.git', 'index.lock');
    await writeFile(lock, 'held by the user');

    expect(await stagePaths(ctx, [a.path])).toEqual({ ok: false });
    expect(await unstagePaths(ctx, [m.path], true)).toEqual({ ok: false });
    expect(await commitIndex(ctx, 'blocked', false)).toEqual({ ok: false });
    expect(await indexHash(repo)).toBe(before);
    expect(git(repo, ['rev-parse', 'HEAD']).trim()).toBe(head);
    expect(await readFile(lock, 'utf8')).toBe('held by the user');
    await unlink(lock);
  },
  GIT_TIMEOUT_MS,
);

test(
  'fileKinds tells files, absent paths and anything else apart',
  async () => {
    const repo = await newRepo();
    const f = await put(repo, 'dir/f.txt', 'f');
    await mkdir(fileOf(repo, enc('folder')));
    const ctx = await open(repo);
    const kinds = await fileKinds(ctx, [f.path, enc('gone.txt'), `${enc('nodir')}/${enc('x')}`, enc('folder'), '../escape']);
    expect([...kinds.values()]).toEqual(['file', 'absent', 'absent', 'other', 'other']);
    // Past the command's deadline the container no longer waits: no further look at the disk, and no git after it.
    await expect(fileKinds({ ...ctx, deadline: performance.now() - 1 }, [f.path])).rejects.toThrow('deadline');
    expect(await addPaths({ ...ctx, deadline: performance.now() - 1 }, [f.path])).toEqual({ ok: false });
  },
  GIT_TIMEOUT_MS,
);

test(
  'readOperation is undefined when the git directory cannot be read',
  async () => {
    const repo = await newRepo();
    const ctx = await open(repo);
    expect(await readOperation(ctx)).toBe('none');
    expect(await readOperation({ ...ctx, gitDir: join(repo, 'no-such-dir') })).toBeUndefined();
  },
  GIT_TIMEOUT_MS,
);

/**
 * Two branches whose versions of one file conflict: merging, rebasing onto or picking `other` stops on `main`, and so
 * does reverting `HEAD~1`. Returns the path of the file.
 */
async function diverge(repo: string): Promise<string> {
  const { path } = await put(repo, 'f.txt', 'base');
  commitAll(repo, 'base');
  git(repo, ['switch', '-q', '-c', 'other']);
  await put(repo, 'f.txt', 'theirs');
  commitAll(repo, 'theirs');
  git(repo, ['switch', '-q', 'main']);
  for (const text of ['ours', 'ours again']) {
    await put(repo, 'f.txt', text);
    commitAll(repo, text);
  }
  return path;
}

test.each(['merge', 'apply'])(
  'a rebase is in progress while its folder exists, and no longer after --quit: the %s backend',
  async (backend) => {
    const repo = await newRepo();
    await diverge(repo);
    const ctx = await open(repo);
    expect(gitStatus(repo, ['rebase', '-q', `--${backend}`, 'other'])).toBe(1);
    expect(await readdir(ctx.gitDir)).toContain(`rebase-${backend}`);
    expect(await readOperation(ctx)).toBe('rebase');
    expect((await available(ctx)).operation).toBe('rebase');

    git(repo, ['rebase', '--quit']);
    // git 2.56 leaves this file here; written again so that the test does not depend on it.
    await writeFile(join(ctx.gitDir, 'REBASE_HEAD'), git(repo, ['rev-parse', 'main']));
    expect(gitStatus(repo, ['rebase', '--abort'])).toBe(128);
    expect(await readOperation(ctx)).toBe('none');
    expect((await available(ctx)).operation).toBe('none');
  },
  GIT_TIMEOUT_MS,
);

/** Skips a test that needs a newer git 2 than the one here. */
function needsGit(minor: number, what: string, context: { skip(reason: string): void }): void {
  const version = gitVersion(execFileSync('git', ['--version'], { encoding: 'utf8' }));
  if (version !== undefined && version[0] === 2 && version[1] < minor) context.skip(`git 2.${minor} or newer is needed for ${what}`);
}

/** A repository whose refs git keeps in a folder of its own, outside the git directory. */
async function newRepoWithRefsOutside(format: string): Promise<string> {
  const store = (await tempDir('sbuild-write-refs-')).replaceAll('\\', '/');
  const restore = setEnv({ GIT_REFERENCE_BACKEND: `${format}://${store}` });
  try {
    return await newRepo();
  } finally {
    restore();
  }
}

/** Where git can keep refs, and the minor version of git 2 that brought it. */
const REF_STORES = [
  { where: 'files', since: 41, make: () => newRepo() },
  { where: 'a reference table', since: 45, make: () => newRepo('--ref-format=reftable') },
  { where: 'a reference table outside the git directory', since: 54, make: () => newRepoWithRefsOutside('reftable') },
  { where: 'files outside the git directory', since: 54, make: () => newRepoWithRefsOutside('files') },
];

test.for(REF_STORES)(
  'an operation in progress is seen when git keeps its refs in $where',
  { timeout: GIT_TIMEOUT_MS },
  async ({ where, since, make }, context) => {
    needsGit(since, `refs in ${where}`, context);
    const repo = await make();
    await diverge(repo);
    // Ordinary refs of these names are no operation.
    git(repo, ['branch', 'CHERRY_PICK_HEAD']);
    git(repo, ['tag', 'REVERT_HEAD']);
    const ctx = await open(repo);
    const operations = [
      ['cherry-pick', ['cherry-pick', 'other']],
      ['revert', ['revert', '--no-edit', 'HEAD~1']],
      ['merge', ['merge', '-q', 'other']],
      ['rebase', ['rebase', '-q', 'other']],
    ] as const;
    // The first two are refs; the others are in the git directory wherever the refs are.
    for (const [operation, command] of where.includes('outside') ? operations.slice(0, 2) : operations) {
      expect(gitStatus(repo, [...command]), operation).toBe(1);
      expect(await readOperation(ctx)).toBe(operation);
      expect((await available(ctx)).operation).toBe(operation);
      git(repo, [operation, '--abort']);
      expect(await readOperation(ctx), `after ${operation}`).toBe('none');
    }

    // Refs that are files are read with the git directory; elsewhere it takes one git call, within the time left.
    const calls = record();
    const more = where === 'files' ? 0 : 1;
    await readOperation({ ...ctx, deadline: performance.now() + 20_000 });
    expect(calls).toHaveLength(more);
    for (const call of calls) expect(call.timeout).toBeLessThanOrEqual(20_000);
    calls.length = 0;
    await available(ctx);
    expect(calls).toHaveLength(3 + more);
    // An answer git did not give is not `none`.
    expect(await readOperation({ ...ctx, deadline: performance.now() - 1 })).toBe(more === 0 ? 'none' : undefined);
  },
);

test(
  'a git worktree of a reference table repository has its own operation',
  async (context) => {
    needsGit(45, 'a reference table', context);
    const repo = await newRepo('--ref-format=reftable');
    await diverge(repo);
    const worktree = join(await tempDir('sbuild-write-wt-'), 'wt');
    git(repo, ['worktree', 'add', '-q', '-b', 'wt', worktree]);
    expect(gitStatus(worktree, ['cherry-pick', 'other'])).toBe(1);
    expect(await readOperation(await open(worktree))).toBe('cherry-pick');
    expect(await readOperation(await open(repo))).toBe('none');
  },
  GIT_TIMEOUT_MS,
);

test(
  'the git of every index write has no limit, resolve marking included; the reads around it keep theirs',
  async () => {
    const repo = await newRepo();
    const ctx = await open(repo);
    const f = await put(repo, 'f.txt', 'f');
    const calls = record();
    expect(await addPaths(ctx, [f.path])).toEqual({ ok: true });
    expect(await unstagePaths(ctx, [f.path], false)).toEqual({ ok: true });
    expect(await stagePaths(ctx, [f.path])).toEqual({ ok: true });
    expect(await commitIndex(ctx, 'first', false)).toMatchObject({ ok: true });
    await put(repo, 'f.txt', 'f changed');
    expect(await stagePaths(ctx, [f.path])).toEqual({ ok: true });
    expect(await unstagePaths(ctx, [f.path], true)).toEqual({ ok: true });

    const isWrite = (call: Call) => call.args.includes('core.editor=true');
    const command = (call: Call) => ['add', 'rm', 'commit', 'restore'].find((name) => call.args.includes(name));
    const writes = calls.filter(isWrite);
    expect(writes.map(command)).toEqual(['add', 'rm', 'add', 'commit', 'add', 'restore']);
    for (const call of writes) expect([call.timeout, call.maxBuffer]).toEqual([0, Infinity]);
    // The names of hooks and filters before each write, and the new commit id after the commit.
    const reads = calls.filter((call) => !isWrite(call));
    expect(reads).toHaveLength(2 * writes.length + 2);
    for (const call of reads) {
      expect(call.timeout).toBeGreaterThan(0);
      expect(call.timeout).toBeLessThanOrEqual(30_000);
      expect(call.maxBuffer).toBeLessThan(Infinity);
    }
  },
  GIT_TIMEOUT_MS,
);

test(
  'a replace ref on the HEAD tree hides no staged change from the state or the digest',
  async () => {
    const repo = await newRepo();
    const a = await put(repo, 'a.txt', 'one');
    commitAll(repo, 'base');
    // Stage a.txt = two, then make HEAD's tree read as a tree that already has two.
    await put(repo, 'a.txt', 'two');
    git(repo, ['add', '-A']);
    const staged = git(repo, ['write-tree']).trim();
    const headTree = git(repo, ['rev-parse', 'HEAD^{tree}']).trim();
    git(repo, ['replace', headTree, staged]);
    // Positive control: through the replace ref, git sees nothing staged.
    expect(git(repo, ['diff-index', '--cached', '--name-only', 'HEAD'])).toBe('');
    const ctx = await open(repo);
    const changes = await readIndexChanges(ctx, true);
    expect(changes.rows.map((row) => [row.path, row.staged])).toEqual([[a.path, 'modified']]);
    const state = await available(ctx);
    const rows = stagedRowsOf(state.entries);
    expect(rows.map((row) => [row.path, row.staged])).toEqual([[a.path, 'modified']]);
    expect(stagedDigest(rows)).toBe(stagedDigest(changes.rows));
    // The commit sees it too: through the replace ref git would find nothing to commit (Grok).
    const parent = git(repo, ['rev-parse', 'HEAD']).trim();
    const result = await commitIndex(ctx, 'replaced', false);
    expect(result).toMatchObject({ ok: true, detached: false });
    expect(git(repo, ['--no-replace-objects', 'rev-parse', 'HEAD^']).trim()).toBe(parent);
    expect(git(repo, ['--no-replace-objects', 'rev-parse', 'HEAD^{tree}']).trim()).toBe(staged);
  },
  GIT_TIMEOUT_MS,
);

test(
  'unstagePaths restores the real HEAD blob when a replace ref points the HEAD tree elsewhere',
  async () => {
    const repo = await newRepo();
    const a = await put(repo, 'a.txt', 'one');
    commitAll(repo, 'base');
    const real = git(repo, ['rev-parse', `HEAD:${a.path}`]).trim();
    const headTree = git(repo, ['rev-parse', 'HEAD^{tree}']).trim();
    // A tree whose blob for this path is neither HEAD nor what will be staged.
    const replaced = await put(repo, 'a.txt', 'replaced');
    git(repo, ['add', '-A']);
    const replacedTree = git(repo, ['write-tree']).trim();
    const replacedBlob = git(repo, ['rev-parse', `:${a.path}`]).trim();
    const staged = await put(repo, 'a.txt', 'staged');
    git(repo, ['add', '-A']);
    const stagedBlob = git(repo, ['rev-parse', `:${a.path}`]).trim();
    expect(replacedBlob).not.toBe(real);
    expect(stagedBlob).not.toBe(real);
    expect(stagedBlob).not.toBe(replacedBlob);
    git(repo, ['replace', headTree, replacedTree]);
    const ctx = await open(repo);
    const calls = record();
    expect(await unstagePaths(ctx, [a.path], true)).toEqual({ ok: true });
    const restore = calls.find((call) => afterGuard(ctx, call).includes('restore'));
    expect(afterGuard(ctx, restore!)).toContain('--no-replace-objects');
    // Without the flag, restore writes `replacedBlob` (measured: git 2.43). The work tree stays the staged bytes.
    expect(git(repo, ['rev-parse', `:${a.path}`]).trim()).toBe(real);
    expect(await readFile(fileOf(repo, a.path))).toEqual(staged.bytes);
    expect(replaced.bytes).not.toEqual(staged.bytes);
  },
  GIT_TIMEOUT_MS,
);

test(
  'hasHead sees the real HEAD commit when a replace ref points it at a tree',
  async () => {
    const repo = await newRepo();
    await put(repo, 'a.txt', 'one');
    commitAll(repo, 'base');
    const commit = git(repo, ['rev-parse', 'HEAD']).trim();
    const tree = git(repo, ['rev-parse', 'HEAD^{tree}']).trim();
    // `-f` lets the replacement be another type; `HEAD^{commit}` then fails to peel unless replace refs are ignored.
    git(repo, ['replace', '-f', commit, tree]);
    expect(gitStatus(repo, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])).toBe(1);
    const ctx = await open(repo);
    // A false here makes unstaging run `rm --cached` (the entry would go) and the commit check diff the empty tree.
    expect(await hasHead(ctx)).toBe(true);
  },
  GIT_TIMEOUT_MS,
);

test(
  'a config hook whose name cannot be passed in -c stops the write',
  async () => {
    const repo = await newRepo();
    await put(repo, 'base.txt', 'base');
    commitAll(repo, 'base');
    const f = await put(repo, 'f.txt', 'f');
    const ctx = await open(repo);
    const config = join(repo, '.git', 'config');
    const plain = await readFile(config);
    // In a UTF-8 locale git's regex `.` does not match a byte that is not UTF-8: a pattern over the name missed the
    // second hook, which git still ran (git 2.56.1, Ubuntu 26.04 CI). Windows git ignores the locale.
    const restore = setEnv({ LC_ALL: 'C.UTF-8' });
    // Written as bytes: `=` would split the -c value, and bytes that are not UTF-8 cannot be passed back at all.
    for (const name of [Buffer.from('a=b'), Buffer.from([0x68, 0xff, 0x6b])]) {
      await writeFile(config, Buffer.concat([plain, Buffer.from('[hook "'), name, Buffer.from('"]\n\tcommand = exit 0\n\tevent = post-index-change\n')]));
      const before = await indexHash(repo);
      expect(await stagePaths(ctx, [f.path])).toEqual({ ok: false });
      expect(await indexHash(repo)).toBe(before);
    }
    // Without them, the same stage runs; `hook.` keys that name no command do not stop it.
    await writeFile(config, Buffer.concat([plain, Buffer.from('[hook "pre-commit"]\n\tenabled = true\n[hook]\n\tcommand = exit 0\n')]));
    expect(await stagePaths(ctx, [f.path])).toEqual({ ok: true });
    restore();
  },
  GIT_TIMEOUT_MS,
);

/** The places git learns from which files a filter is for that `--attr-source` leaves as they are. */
const ATTRIBUTE_PLACES: ReadonlyArray<readonly [string, (repo: string, line: string | Buffer) => Promise<void>]> = [
  [
    '.git/info/attributes',
    async (repo, line) => {
      await mkdir(join(repo, '.git', 'info'), { recursive: true });
      await writeFile(join(repo, '.git', 'info', 'attributes'), line);
    },
  ],
  [
    'core.attributesFile',
    async (repo, line) => {
      const file = join(await tempDir('sbuild-write-attributes-'), 'attributes');
      await writeFile(file, line);
      git(repo, ['config', 'core.attributesFile', file]);
    },
  ],
];

let ages = 0;
/** Another time and the same bytes: to tell whether the file changed, git reads it again, through its filter. */
async function age(repo: string, path: string): Promise<void> {
  const time = new Date(Date.UTC(2001, 0, 1) + ++ages * 60_000);
  await utimes(fileOf(repo, path), time, time);
}

test.each(ATTRIBUTE_PLACES.flatMap(([place, choose]) => (['clean', 'process'] as const).map((kind) => [kind, place, choose] as const)))(
  'a required %s filter chosen in %s runs for no status and no write',
  async (kind, _place, choose) => {
    const repo = await newRepo();
    const seed = await put(repo, 'seed.txt', 'seed');
    commitAll(repo, 'seed');
    const added = await put(repo, 'a.txt', 'a');
    const ctx = await open(repo);
    // After the context was opened: the names are read for every call, not once.
    const marks = await markers();
    git(repo, ['config', `filter.my.mark.${kind}`, marks.command(kind)]);
    git(repo, ['config', 'filter.my.mark.required', 'true']);
    await choose(repo, '* filter=my.mark\n');

    await age(repo, seed.path);
    expect((await available(ctx)).entries).toEqual([{ kind: 'untracked', path: added.path }]);
    expect(await stagePaths(ctx, [added.path])).toEqual({ ok: true });
    await age(repo, seed.path);
    expect(await unstagePaths(ctx, [added.path], true)).toEqual({ ok: true });
    expect(await addPaths(ctx, [added.path])).toEqual({ ok: true });
    await age(repo, seed.path);
    expect(await commitIndex(ctx, 'message', false)).toMatchObject({ ok: true });
    expect(await marks.seen()).toEqual([]);
    expect(gitBytes(repo, ['cat-file', 'blob', `HEAD:${added.path}`]).equals(added.bytes)).toBe(true);

    // Positive control: the same repository without the guard runs the filter.
    await age(repo, seed.path);
    gitStatus(repo, ['status', '--porcelain']);
    expect(await marks.seen()).toEqual([`marker-${kind}`]);
  },
  GIT_TIMEOUT_MS,
);

test(
  'no write replays a recorded conflict resolution, so none starts a merge driver',
  async () => {
    const repo = await newRepo();
    git(repo, ['config', 'rerere.enabled', 'true']);
    // Plain text: rerere leaves binary files, as ciphertext is, alone.
    const path = enc('f.txt');
    const write = (text: string) => writeFile(fileOf(repo, path), text);
    await write('base\n');
    commitAll(repo, 'base');
    git(repo, ['switch', '-q', '-c', 'other']);
    await write('theirs\n');
    commitAll(repo, 'theirs');
    git(repo, ['switch', '-q', 'main']);
    await write('ours\n');
    commitAll(repo, 'ours');
    // One merge records a resolution. The next has the same conflict, still open, and is listed for rerere.
    expect(gitStatus(repo, ['merge', '-q', 'other'])).toBe(1);
    const mergeRr = join(repo, '.git', 'MERGE_RR');
    const listed = await readFile(mergeRr);
    expect(listed.length).toBeGreaterThan(0);
    await write('both\n');
    commitAll(repo, 'merge');
    git(repo, ['reset', '-q', '--hard', 'HEAD^']);
    expect(gitStatus(repo, ['-c', 'rerere.enabled=false', 'merge', '-q', 'other'])).toBe(1);
    await writeFile(mergeRr, listed);
    const conflicted = await readFile(fileOf(repo, path), 'utf8');
    expect(conflicted).toContain('<<<<<<<');

    const marks = await markers();
    git(repo, ['config', 'merge.mark.driver', marks.command('merge')]);
    const [, choose] = ATTRIBUTE_PLACES[0];
    await choose(repo, '* merge=mark\n');
    const ctx = await open(repo);

    expect((await available(ctx)).operation).toBe('merge');
    expect(await stagePaths(ctx, [path])).toEqual({ ok: true });
    expect(await unstagePaths(ctx, [path], true)).toEqual({ ok: true });
    expect(await addPaths(ctx, [path])).toEqual({ ok: true });
    expect(await commitIndex(ctx, 'message', false)).toMatchObject({ ok: true });
    expect(await marks.seen()).toEqual([]);
    expect(await readFile(fileOf(repo, path), 'utf8')).toBe(conflicted);

    // Positive control: the same commit without the guard replays the resolution through the driver.
    expect((await readFile(mergeRr)).equals(listed)).toBe(true);
    git(repo, ['commit', '-q', '--amend', '--no-edit']);
    expect(await marks.seen()).toEqual(['marker-merge']);
  },
  GIT_TIMEOUT_MS,
);

test(
  'a filter whose name cannot be passed in -c turns host git off until it is gone',
  async () => {
    const repo = await newRepo();
    const seed = await put(repo, 'seed.txt', 'seed');
    commitAll(repo, 'seed');
    await put(repo, 'staged.txt', 'staged');
    git(repo, ['add', '-A']);
    const f = await put(repo, 'f.txt', 'f');
    const ctx = await open(repo);
    const config = join(repo, '.git', 'config');
    const plain = await readFile(config);
    const [, choose] = ATTRIBUTE_PLACES[0];
    const restore = setEnv({ LC_ALL: 'C.UTF-8' });
    try {
      // As for config hooks: `=` would split the -c value, and bytes that are not UTF-8 cannot be passed back at all.
      for (const name of [Buffer.from('a=b'), Buffer.from([0x68, 0xff, 0x6b])]) {
        const marks = await markers();
        const command = marks.command('clean').replace(/["\\]/g, '\\$&');
        await writeFile(config, Buffer.concat([plain, Buffer.from('[filter "'), name, Buffer.from(`"]\n\tclean = "${command}"\n`)]));
        await choose(repo, Buffer.concat([Buffer.from('* filter='), name, Buffer.from('\n')]));
        const before = await indexHash(repo);
        const head = git(repo, ['rev-parse', 'HEAD']);
        await age(repo, seed.path);

        expect(await readGitState(ctx, 7)).toEqual({ seq: 7, available: false, reason: 'failed' });
        expect(await stagePaths(ctx, [f.path])).toEqual({ ok: false });
        expect(await commitIndex(ctx, 'message', false)).toEqual({ ok: false });
        expect(await marks.seen()).toEqual([]);
        expect(await indexHash(repo)).toBe(before);
        expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);

        // Positive control: git itself runs a filter of that name.
        gitStatus(repo, ['--no-optional-locks', 'status', '--porcelain']);
        expect(await marks.seen()).toEqual(['marker-clean']);
      }
      await writeFile(config, plain);
      expect((await available(ctx)).entries).toContainEqual({ kind: 'untracked', path: f.path });
      expect(await stagePaths(ctx, [f.path])).toEqual({ ok: true });
    } finally {
      restore();
    }
  },
  GIT_TIMEOUT_MS,
);

test(
  'readIndexChanges reads a SHA-256 repository and its digest equals the status digest',
  async () => {
    const repo = await tempDir('sbuild-write-256-');
    git(repo, ['init', '-q', '-b', 'main', '--object-format=sha256']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    const m = await put(repo, 'm.txt', 'm');
    await put(repo, 'd.txt', 'd');
    commitAll(repo, 'base');
    await put(repo, 'm.txt', 'm changed');
    await put(repo, 'a.txt', 'a');
    await unlink(fileOf(repo, enc('d.txt')));
    git(repo, ['add', '-A']);
    const ctx = await open(repo);
    const changes = await readIndexChanges(ctx, true);
    expect(changes.conflicts).toBe(false);
    expect(changes.hidden).toBe(0);
    expect(changes.rows).toHaveLength(3);
    expect(changes.rows.find((row) => row.path === m.path)?.index).toMatch(/^[0-9a-f]{64}$/);
    expect(stagedDigest(changes.rows)).toBe(stagedDigest(stagedRowsOf((await available(ctx)).entries)));
  },
  GIT_TIMEOUT_MS,
);
