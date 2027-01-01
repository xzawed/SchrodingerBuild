import * as cp from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { MAX_GIT_ENTRIES, MAX_PARENTS, MAX_PERSON_CHARS, MAX_REFS, MAX_REF_CHARS, MAX_SUBJECT_CHARS, MAX_BODY_CHARS, parseRefsResult } from '@sbuild/ext-protocol';
import { gitSupport } from '../src/git-status.js';
import { type GitContext, guardArgs, openGitContext } from '../src/host-git.js';
import {
  HISTORY_MAX_BUFFER,
  diffCommits,
  diffTwo,
  existing,
  historyArgs,
  historySupport,
  mergeBases,
  parseCommitObject,
  parseRawDiff,
  readCommits,
  readRefs,
  revList,
} from '../src/host-history.js';

// The code under test spawns git through `execFile`; the recorder wraps it to see every argument list, its stdin, its
// options, and (for one test) to rewrite what git printed.
const real = vi.hoisted(() => ({ execFile: undefined as unknown as typeof import('node:child_process').execFile }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  real.execFile = actual.execFile;
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

// Real git (CI: ubuntu-latest and windows-latest); every test starts many git processes.
const GIT_TIMEOUT_MS = 120_000;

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
  console.log(`host-history tests use: ${version}`);
  if (gitSupport(version) !== 'ok') throw new Error(`host-history tests need git 2.41.0 or newer; found "${version}"`);
  const dir = await tempDir('sbuild-hist-config-');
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

function setupEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_EDITOR: 'true', ...extra };
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|GRAFT_FILE)$/i.test(key) && !(key in extra)) delete env[key];
  }
  return env;
}

const SETUP_CONFIG = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];

/** Test setup git (not the code under test). */
function git(cwd: string, args: string[], opts: { input?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return execFileSync('git', ['-C', cwd, ...SETUP_CONFIG, ...args], { encoding: 'utf8', env: setupEnv(opts.env), input: opts.input });
}

async function newRepo(objectFormat: 'sha1' | 'sha256' = 'sha1'): Promise<string> {
  const dir = await tempDir('sbuild-hist-');
  git(dir, ['init', '-q', '-b', 'main', `--object-format=${objectFormat}`]);
  git(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
}

async function write(repo: string, path: string, text: string): Promise<void> {
  const file = join(repo, ...path.split('/'));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

/** Commits the work tree; returns the new HEAD id. */
function commit(repo: string, message: string): string {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

/** `n` commits that each change `f.txt`; ids newest first. */
async function linear(n: number, objectFormat: 'sha1' | 'sha256' = 'sha1'): Promise<{ repo: string; ids: string[] }> {
  const repo = await newRepo(objectFormat);
  const ids: string[] = [];
  for (let k = 0; k < n; k++) {
    await write(repo, 'f.txt', `version ${k}\n`);
    ids.unshift(commit(repo, `c${k}`));
  }
  return { repo, ids };
}

async function hooksFolder(): Promise<string> {
  return join(await tempDir('sbuild-hist-hooks-'), 'git-empty-hooks');
}

async function open(repo: string): Promise<GitContext> {
  const ctx = await openGitContext(repo, await hooksFolder());
  if ('unavailable' in ctx) throw new Error(`context unavailable: ${ctx.unavailable}`);
  return ctx;
}

const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '');

interface Call {
  args: string[];
  input: string;
  maxBuffer: number | undefined;
  env: NodeJS.ProcessEnv;
}
type ExecCallback = (err: cp.ExecFileException | null, stdout: Buffer, stderr: Buffer) => void;

/** Records every git the code under test starts from now on; `transform` may rewrite a successful stdout. */
function record(transform?: (args: readonly string[], stdout: Buffer) => Buffer): Call[] {
  const calls: Call[] = [];
  vi.mocked(cp.execFile).mockImplementation(((file: string, args: string[], options: cp.ExecFileOptions, callback: ExecCallback) => {
    const call: Call = { args: [...args], input: '', maxBuffer: options.maxBuffer, env: options.env ?? {} };
    calls.push(call);
    const child = real.execFile(file, args, { ...options, encoding: 'buffer' }, (err, stdout, stderr) => {
      callback(err, err === null && transform !== undefined ? transform(call.args, stdout) : stdout, stderr);
    });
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

/** The subcommand of a recorded call (the first argument after the guards). */
const subcommand = (ctx: GitContext, call: Call): string => call.args[2 + guardArgs(ctx).length + historyArgs().length];

test('historyArgs is the history guard', () => {
  expect(historyArgs()).toEqual(['--no-pager', '--no-replace-objects', '-c', 'gc.auto=0', '-c', 'diff.submodule=short']);
  expect(HISTORY_MAX_BUFFER).toBe(64 * 1024 * 1024);
});

test(
  'every history call carries the M4 guard and the history guard',
  async () => {
    const { repo, ids } = await linear(4);
    git(repo, ['tag', '-a', '-m', 'tag', 't1']);
    git(repo, ['tag', '-a', '-m', 'tag', 't2', 't1']);
    const ctx = await open(repo);
    const calls = record();

    // Variables the product removes; with them left in, git would page, trace or run an external diff.
    const restore = setEnv({ GIT_PAGER: 'x', PAGER: 'x', GIT_EXTERNAL_DIFF: 'x', GIT_TRACE: '0' });
    try {
      await readRefs(ctx);
      await revList(ctx, { start: ids[0], path: 'f.txt', skip: 1, count: 2, firstParent: true });
      await revList(ctx, { start: ids[1], skip: 0, count: 50, firstParent: false });
      await readCommits(ctx, ids);
      await existing(ctx, ids);
      await historySupport({ ...ctx, version: [2, 43, 0] });
    } finally {
      restore();
    }

    const prefix = ['-C', ctx.cwd, ...guardArgs(ctx), ...historyArgs()];
    const seen = new Set<string>();
    expect(calls.length).toBeGreaterThanOrEqual(8);
    for (const call of calls) {
      expect(call.args.slice(0, prefix.length)).toEqual(prefix);
      expect(call.maxBuffer).toBe(HISTORY_MAX_BUFFER);
      expect(call.env.GIT_GRAFT_FILE).toBe(join(ctx.hooksDir, 'no-grafts'));
      for (const key of ['GIT_PAGER', 'PAGER', 'GIT_EXTERNAL_DIFF', 'GIT_TRACE']) expect(call.env[key]).toBeUndefined();
      const rest = call.args.slice(prefix.length + 1);
      for (const arg of rest) {
        expect(['-p', '--patch', '--stat', '--word-diff', '-m', '-c', '--cc', '--follow']).not.toContain(arg);
        expect(arg).not.toMatch(/^(-U|-L|--unified|--format=.*%N)/);
      }
      seen.add(subcommand(ctx, call));
    }
    expect([...seen].sort()).toEqual(['cat-file', 'config', 'for-each-ref', 'rev-list', 'rev-parse', 'symbolic-ref']);

    const revLists = calls.filter((call) => subcommand(ctx, call) === 'rev-list').map((call) => call.args.slice(prefix.length + 1));
    expect(revLists).toEqual([
      ['--skip=1', '--max-count=3', '--first-parent', '--end-of-options', ids[0], '--', 'f.txt'],
      ['--skip=0', '--max-count=51', '--end-of-options', ids[1]],
    ]);
    // Commit ids reach git only right after --end-of-options or on stdin.
    for (const call of calls) {
      call.args.forEach((arg, k) => {
        if (ids.includes(arg)) expect(call.args[k - 1]).toBe('--end-of-options');
      });
    }
  },
  GIT_TIMEOUT_MS,
);

/** Programs a repository or the user's config can ask git to run; each touches a marker in `marks`. */
async function plant(repo: string): Promise<{ marks: string; env: NodeJS.ProcessEnv; signed: string; config: string }> {
  const base = (await tempDir('sbuild-hist-plant-')).replace(/\\/g, '/');
  const bin = `${base}/bin`;
  const marks = `${base}/marks`;
  await mkdir(bin);
  await mkdir(marks);
  const names = ['gpg', 'extdiff', 'textconv', 'diffcmd', 'pager', 'corepager', 'alias', 'envextdiff', 'envpager', 'envpager2', 'ssh', 'cred', 'fsmon', 'askpass', 'hook'];
  for (const name of names) {
    const passThrough = name.includes('pager') ? 'cat\n' : '';
    await writeFile(`${bin}/m-${name}`, `#!/bin/sh\ntouch "${marks}/${name}"\n${passThrough}exit 0\n`);
    await chmod(`${bin}/m-${name}`, 0o755);
  }
  await writeFile(`${base}/alias.cfg`, `[alias]\n\trev-list = !${bin}/m-alias\n\tcat-file = !${bin}/m-alias\n\tfor-each-ref = !${bin}/m-alias\n`);
  await writeFile(`${base}/mailmap`, 'Other <other@example.invalid> <test@example.invalid>\n');
  const config = [
    '[gpg]',
    `\tprogram = ${bin}/m-gpg`,
    '[log]',
    '\tshowSignature = true',
    '\tfollow = true',
    '\tdecorate = full',
    '\tabbrevCommit = true',
    '[diff]',
    `\texternal = ${bin}/m-extdiff`,
    '\trenames = copies',
    '[diff "mk"]',
    `\ttextconv = ${bin}/m-textconv`,
    `\tcommand = ${bin}/m-diffcmd`,
    '[core]',
    `\tpager = ${bin}/m-corepager`,
    '\tabbrev = 7',
    `\taskPass = ${bin}/m-askpass`,
    `\tfsmonitor = ${bin}/m-fsmon`,
    `\tsshCommand = ${bin}/m-ssh`,
    '[credential]',
    `\thelper = ${bin}/m-cred`,
    '[pager]',
    ...['rev-list', 'cat-file', 'for-each-ref', 'rev-parse', 'symbolic-ref', 'config'].map((cmd) => `\t${cmd} = ${bin}/m-pager`),
    '[color]',
    '\tui = always',
    '[mailmap]',
    `\tfile = ${base}/mailmap`,
    '[include]',
    `\tpath = ${base}/alias.cfg`,
    '',
  ].join('\n');
  await mkdir(join(repo, '.git', 'info'), { recursive: true });
  await writeFile(join(repo, '.git', 'info', 'attributes'), '* diff=mk\n');
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true });
  await writeFile(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\n${bin}/m-hook\n`);
  await chmod(join(repo, '.git', 'hooks', 'post-checkout'), 0o755);
  // A commit with a signature header: gpg would be asked to verify it.
  const tree = git(repo, ['rev-parse', 'HEAD^{tree}']).trim();
  const parent = git(repo, ['rev-parse', 'HEAD']).trim();
  const signed = git(repo, ['hash-object', '-t', 'commit', '-w', '--stdin'], {
    input: `tree ${tree}\nparent ${parent}\nauthor Test <test@example.invalid> 1700000000 +0900\ncommitter Test <test@example.invalid> 1700000000 +0900\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----\n\nsigned\n`,
  }).trim();
  git(repo, ['update-ref', 'refs/heads/main', signed]);
  return {
    marks,
    signed,
    config,
    env: { GIT_EXTERNAL_DIFF: `${bin}/m-envextdiff`, GIT_PAGER: `${bin}/m-envpager`, PAGER: `${bin}/m-envpager2` },
  };
}

test(
  'planted programs do not run',
  async () => {
    const { repo } = await linear(3);
    git(repo, ['tag', '-a', '-m', 'tag', 't1']);
    git(repo, ['tag', '-a', '-m', 'tag', 't2', 't1']);
    const planted = await plant(repo);
    const ctx = await open(repo);
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    const all = lines(git(repo, ['rev-list', 'HEAD']));
    const run = async () => ({
      refs: await readRefs(ctx),
      log: await revList(ctx, { start: head, skip: 0, count: 50, firstParent: false }),
      file: await revList(ctx, { start: head, path: 'f.txt', skip: 0, count: 50, firstParent: true }),
      commits: await readCommits(ctx, all),
      present: await existing(ctx, all),
      support: await historySupport({ ...ctx, version: [2, 43, 0] }),
    });
    const before = await run();

    // The same plant in the user's global config and in the repository's own config.
    await writeFile(globalConfig, planted.config);
    git(repo, ['config', '--local', 'include.path', globalConfig.replace(/\\/g, '/')]);
    const restore = setEnv(planted.env);
    let after;
    try {
      after = await run();
    } finally {
      restore();
    }
    expect(await readdir(planted.marks)).toEqual([]);
    expect(after).toEqual(before);
    expect((after.commits.get(planted.signed) as { subject: string }).subject).toBe('signed');

    // Positive control: the same planted repository without the guards runs gpg and the external diff.
    execFileSync('git', ['-C', repo, 'log', '--show-signature', '-1', planted.signed], { env: setupEnv(), stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'diff', all[all.length - 1], planted.signed], { env: setupEnv(), stdio: 'ignore' });
    const marks = await readdir(planted.marks);
    expect(marks).toContain('gpg');
    // `git diff` takes the attribute's diff driver command over diff.external.
    expect(marks.some((mark) => mark === 'extdiff' || mark === 'diffcmd')).toBe(true);
  },
  GIT_TIMEOUT_MS,
);

test(
  'a user GIT_GRAFT_FILE does not reach git',
  async () => {
    const { repo, ids } = await linear(3);
    const grafts = join(await tempDir('sbuild-hist-grafts-'), 'grafts');
    await writeFile(grafts, `${ids[0]}\n`);
    // Positive control: unguarded git with that variable sees HEAD as a root.
    expect(lines(git(repo, ['rev-list', 'HEAD'], { env: { GIT_GRAFT_FILE: grafts } }))).toEqual([ids[0]]);

    const ctx = await open(repo);
    const page = { start: ids[0], skip: 0, count: 50, firstParent: false };
    expect(await revList(ctx, page)).toEqual({ ids, more: false });
    for (const spelling of ['GIT_GRAFT_FILE', 'Git_Graft_File']) {
      const restore = setEnv({ GIT_GRAFT_FILE: undefined, [spelling]: grafts });
      try {
        expect(await revList(ctx, page)).toEqual({ ids, more: false });
        expect((await readCommits(ctx, [ids[0]])).get(ids[0])).toMatchObject({ parents: [ids[1]] });
      } finally {
        restore();
      }
    }
  },
  GIT_TIMEOUT_MS,
);

test(
  'a planted info/grafts changes no history',
  async () => {
    const { repo, ids } = await linear(3);
    await mkdir(join(repo, '.git', 'info'), { recursive: true });
    await writeFile(join(repo, '.git', 'info', 'grafts'), `${ids[0]}\n`);
    // Positive control: unguarded git follows the grafts file.
    expect(lines(git(repo, ['rev-list', 'HEAD']))).toEqual([ids[0]]);

    const ctx = await open(repo);
    expect(await revList(ctx, { start: ids[0], skip: 0, count: 50, firstParent: false })).toEqual({ ids, more: false });
    expect((await readCommits(ctx, [ids[0]])).get(ids[0])).toMatchObject({ parents: [ids[1]] });

    // A shallow clone keeps its boundary: two commits, and the boundary's parent is not in the repository.
    const source = await linear(4);
    const shallow = join(await tempDir('sbuild-hist-shallow-'), 'clone');
    execFileSync('git', ['clone', '-q', '--depth', '2', pathToFileURL(source.repo).href, shallow], { env: setupEnv() });
    const sctx = await open(shallow);
    expect(await revList(sctx, { start: source.ids[0], skip: 0, count: 50, firstParent: false })).toEqual({ ids: source.ids.slice(0, 2), more: false });
    const boundary = (await readCommits(sctx, [source.ids[1]])).get(source.ids[1]);
    expect(boundary).toMatchObject({ parents: [source.ids[2]] });
    expect(await existing(sctx, [source.ids[0], source.ids[1], source.ids[2]])).toEqual(new Set([source.ids[0], source.ids[1]]));
  },
  GIT_TIMEOUT_MS,
);

test(
  'readRefs lists HEAD, branches, remotes and tags',
  async () => {
    const repo = await newRepo();
    await write(repo, 'f.txt', '1\n');
    const c1 = commit(repo, 'c1');
    git(repo, ['checkout', '-q', '-b', 'side']);
    await write(repo, 'side.txt', 's\n');
    const s1 = commit(repo, 's1');
    git(repo, ['checkout', '-q', 'main']);
    await write(repo, 'f.txt', '2\n');
    const c2 = commit(repo, 'c2');
    git(repo, ['update-ref', 'refs/remotes/origin/main', c1]);
    git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    git(repo, ['tag', '-a', '-m', 't1', 't1', c2]);
    git(repo, ['tag', '-a', '-m', 't2', 't2', 't1']);
    git(repo, ['tag', 'lt', c1]);
    git(repo, ['tag', '-a', '-m', 'tree', 'tt', `${c2}^{tree}`]);
    git(repo, ['tag', 'bt', git(repo, ['rev-parse', `${c2}:f.txt`]).trim()]);
    git(repo, ['notes', 'add', '-m', 'note', c2]);
    git(repo, ['update-ref', 'refs/stash', c1]);
    git(repo, ['update-ref', `refs/replace/${c1}`, s1]);

    const ctx = await open(repo);
    const result = await readRefs(ctx);
    expect(result).toEqual({
      head: { commit: c2, ref: 'refs/heads/main' },
      refs: [
        { name: 'refs/heads/main', kind: 'branch', commit: c2 },
        { name: 'refs/heads/side', kind: 'branch', commit: s1 },
        { name: 'refs/remotes/origin/HEAD', kind: 'remote', commit: c1 },
        { name: 'refs/remotes/origin/main', kind: 'remote', commit: c1 },
        { name: 'refs/tags/lt', kind: 'tag', commit: c1 },
        { name: 'refs/tags/t1', kind: 'tag', commit: c2 },
        { name: 'refs/tags/t2', kind: 'tag', commit: c2 },
      ],
      truncated: false,
    });
    expect(parseRefsResult({ ok: true, ...result })).toEqual({ ok: true, ...result });
  },
  GIT_TIMEOUT_MS,
);

test(
  'readRefs peels what for-each-ref left as a tag',
  async () => {
    const repo = await newRepo();
    await write(repo, 'f.txt', '1\n');
    const c = commit(repo, 'c');
    git(repo, ['tag', '-a', '-m', 't1', 't1', c]);
    git(repo, ['tag', '-a', '-m', 't2', 't2', 't1']);
    git(repo, ['tag', '-a', '-m', 'tt', 'tt', `${c}^{tree}`]);
    git(repo, ['tag', '-a', '-m', 't3', 't3', 'tt']);
    const obj = (name: string) => git(repo, ['rev-parse', `refs/tags/${name}`]).trim();
    // git 2.41 and 2.43 peel one level: a tag on a tag shows the inner tag and type `tag`.
    const oneLevel: Record<string, string> = { 'refs/tags/t2': obj('t1'), 'refs/tags/t3': obj('tt') };
    const ctx = await open(repo);
    const calls = record((args, stdout) => {
      if (!args.includes('for-each-ref')) return stdout;
      const out = stdout
        .toString('utf8')
        .split('\n')
        .map((line) => {
          const fields = line.split('\0');
          const inner = oneLevel[fields[4]];
          return inner === undefined ? line : [fields[0], fields[1], inner, 'tag', fields[4]].join('\0');
        })
        .join('\n');
      return Buffer.from(out, 'utf8');
    });

    const result = await readRefs(ctx);
    expect(result.refs).toEqual([
      { name: 'refs/heads/main', kind: 'branch', commit: c },
      { name: 'refs/tags/t1', kind: 'tag', commit: c },
      { name: 'refs/tags/t2', kind: 'tag', commit: c },
    ]);
    const peels = calls.filter((call) => subcommand(ctx, call) === 'cat-file');
    expect(peels).toHaveLength(1);
    expect(peels[0].args.slice(-1)).toEqual(['--batch-check=%(objectname) %(objecttype)']);
    expect(peels[0].input).toBe(`${obj('t2')}^{commit}\n${obj('t3')}^{commit}\n`);
  },
  GIT_TIMEOUT_MS,
);

test(
  'a ref without an object is left out, not a failure',
  async () => {
    const { repo, ids } = await linear(1);
    const ctx = await open(repo);
    // git 2.56 skips a dangling symbolic ref; a line with empty object fields must not fail the list either.
    record((args, stdout) => (args.includes('for-each-ref') ? Buffer.concat([Buffer.from('\0\0\0\0refs/remotes/origin/HEAD\n'), stdout]) : stdout));
    expect((await readRefs(ctx)).refs).toEqual([{ name: 'refs/heads/main', kind: 'branch', commit: ids[0] }]);
  },
  GIT_TIMEOUT_MS,
);

test(
  'refs past the output cap keep the complete lines and are marked',
  async () => {
    const { repo, ids } = await linear(1);
    const names = Array.from({ length: 200 }, (_, k) => `refs/heads/b${String(k).padStart(3, '0')}`);
    await writeFile(join(repo, '.git', 'packed-refs'), names.map((name) => `${ids[0]} ${name}\n`).join(''));
    const result = await readRefs(await open(repo), { maxBuffer: 4000 });
    expect(result.truncated).toBe(true);
    expect(result.refs.length).toBeGreaterThan(0);
    expect(result.refs.length).toBeLessThan(names.length);
    expect(result.refs.map((ref) => ref.name)).toEqual(names.slice(0, result.refs.length));
    expect(result.head).toEqual({ commit: ids[0], ref: 'refs/heads/main' });
  },
  GIT_TIMEOUT_MS,
);

test(
  'refs of a repository without commits has no head',
  async () => {
    const ctx = await open(await newRepo());
    expect(await readRefs(ctx)).toEqual({ refs: [], truncated: false });
  },
  GIT_TIMEOUT_MS,
);

test(
  'detached HEAD has a commit and no ref',
  async () => {
    const { repo, ids } = await linear(2);
    git(repo, ['checkout', '-q', '--detach', ids[1]]);
    const result = await readRefs(await open(repo));
    expect(result.head).toEqual({ commit: ids[1] });
    expect(result.refs).toEqual([{ name: 'refs/heads/main', kind: 'branch', commit: ids[0] }]);
  },
  GIT_TIMEOUT_MS,
);

test(
  'refs past MAX_REFS are cut and marked',
  async () => {
    const { repo, ids } = await linear(1);
    const packed = Array.from({ length: MAX_REFS + 1 }, (_, k) => `${ids[0]} refs/heads/b${String(k).padStart(5, '0')}\n`).join('');
    await writeFile(join(repo, '.git', 'packed-refs'), packed);
    const result = await readRefs(await open(repo));
    expect(result.refs).toHaveLength(MAX_REFS);
    expect(result.refs[0]).toEqual({ name: 'refs/heads/b00000', kind: 'branch', commit: ids[0] });
    expect(result.truncated).toBe(true);
    expect(result.head).toEqual({ commit: ids[0], ref: 'refs/heads/main' });
  },
  GIT_TIMEOUT_MS,
);

test(
  'a ref name over MAX_REF_CHARS is left out and marked',
  async () => {
    const { repo, ids } = await linear(1);
    // Bytes, not characters: 11 + 3 * 338 = 1025 bytes in 349 characters.
    const tooLong = `refs/heads/${'가'.repeat(338)}`;
    const atCap = `refs/heads/${'b'.repeat(MAX_REF_CHARS - 'refs/heads/'.length)}`;
    expect(Buffer.byteLength(tooLong)).toBe(MAX_REF_CHARS + 1);
    await writeFile(join(repo, '.git', 'packed-refs'), `${ids[0]} ${atCap}\n${ids[0]} ${tooLong}\n`);
    const result = await readRefs(await open(repo));
    expect(result.refs.map((ref) => ref.name)).toEqual([atCap, 'refs/heads/main']);
    expect(result.truncated).toBe(true);
  },
  GIT_TIMEOUT_MS,
);

test(
  'names and emails are cut at MAX_PERSON_CHARS on a UTF-8 boundary',
  async () => {
    const { repo, ids } = await linear(1);
    const tree = git(repo, ['rev-parse', 'HEAD^{tree}']).trim();
    const name = '가'.repeat(400);
    const email = `${'é'.repeat(600)}@example.invalid`;
    const id = git(repo, ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      input: `tree ${tree}\nparent ${ids[0]}\nauthor ${name} <${email}> 1700000000 +0900\ncommitter C <c@example.invalid> 1700000000 +0000\n\nm\n`,
    }).trim();
    const info = (await readCommits(await open(repo), [id])).get(id);
    if (info === undefined || info === 'missing') throw new Error('not read');
    expect(info.author.name).toBe('가'.repeat(341));
    expect(info.author.email).toBe('é'.repeat(512));
    expect(Buffer.byteLength(info.author.name)).toBeLessThanOrEqual(MAX_PERSON_CHARS);
    expect(info.committer).toEqual({ name: 'C', email: 'c@example.invalid', time: 1700000000, tz: '+0000' });
  },
  GIT_TIMEOUT_MS,
);

test(
  'revList pages with skip and count and reports more',
  async () => {
    const { repo, ids } = await linear(7);
    const ctx = await open(repo);
    const page = (skip: number) => revList(ctx, { start: ids[0], skip, count: 3, firstParent: false });
    expect(await page(0)).toEqual({ ids: ids.slice(0, 3), more: true });
    expect(await page(3)).toEqual({ ids: ids.slice(3, 6), more: true });
    expect(await page(6)).toEqual({ ids: ids.slice(6), more: false });
    expect(await page(7)).toEqual({ ids: [], more: false });
  },
  GIT_TIMEOUT_MS,
);

test(
  'file history selects like git log -- <path>',
  async () => {
    const repo = await newRepo();
    await write(repo, 'f.txt', 'a\n');
    await write(repo, 'g.txt', '1\n');
    commit(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'side']);
    await write(repo, 'f.txt', 'side\n');
    commit(repo, 'side');
    git(repo, ['checkout', '-q', 'main']);
    await write(repo, 'f.txt', 'main\n');
    await write(repo, 'g.txt', '2\n');
    commit(repo, 'main');
    // The merge takes the side's f.txt unchanged.
    git(repo, ['merge', '-q', '--no-ff', '-X', 'theirs', '-m', 'merge', 'side']);
    await write(repo, 'f.txt', 'after\n');
    const head = commit(repo, 'after');

    const ctx = await open(repo);
    const simplified = lines(git(repo, ['log', '--format=%H', '--', 'f.txt']));
    const firstParent = lines(git(repo, ['log', '--first-parent', '--format=%H', '--', 'f.txt']));
    expect(simplified).not.toEqual(firstParent);
    expect((await revList(ctx, { start: head, path: 'f.txt', skip: 0, count: 50, firstParent: false })).ids).toEqual(simplified);
    expect((await revList(ctx, { start: head, path: 'f.txt', skip: 0, count: 50, firstParent: true })).ids).toEqual(firstParent);
  },
  GIT_TIMEOUT_MS,
);

test(
  'readCommits reads commits and marks the rest missing',
  async () => {
    const { repo, ids } = await linear(2);
    const tree = git(repo, ['rev-parse', 'HEAD^{tree}']).trim();
    const blob = git(repo, ['rev-parse', 'HEAD:f.txt']).trim();
    const unknown = `${'0'.repeat(39)}1`;
    const ctx = await open(repo);
    const calls = record();
    const result = await readCommits(ctx, [ids[0], tree, blob, unknown, 'HEAD', ids[1].slice(0, 8), ids[0]]);
    expect([...result.keys()]).toEqual([ids[0], tree, blob, unknown, 'HEAD', ids[1].slice(0, 8)]);
    expect(result.get(ids[0])).toEqual({
      id: ids[0],
      parents: [ids[1]],
      author: { name: 'Test', email: 'test@example.invalid', time: expect.any(Number), tz: expect.stringMatching(/^[+-]\d{4}$/) },
      committer: { name: 'Test', email: 'test@example.invalid', time: expect.any(Number), tz: expect.stringMatching(/^[+-]\d{4}$/) },
      subject: 'c1',
      body: '',
      messageTruncated: false,
    });
    for (const other of [tree, blob, unknown, 'HEAD', ids[1].slice(0, 8)]) expect(result.get(other)).toBe('missing');
    // Names and short ids never reach git.
    for (const call of calls) expect(call.input).not.toMatch(/^(HEAD|[0-9a-f]{8})$/m);
    expect((await readCommits(ctx, [ids[1]])).get(ids[1])).toMatchObject({ parents: [], subject: 'c0' });
  },
  GIT_TIMEOUT_MS,
);

test(
  'a partial clone below git 2.44.1 is unavailable',
  async () => {
    const { repo } = await linear(2);
    const ctx = await open(repo);
    const old = { ...ctx, version: [2, 43, 0] as const };
    expect(await historySupport(old)).toBe('ok');
    git(repo, ['config', 'remote.origin.promisor', 'false']);
    expect(await historySupport(old)).toBe('ok');
    git(repo, ['config', 'remote.origin.promisor', 'true']);
    expect(await historySupport(old)).toBe('partial-clone-old-git');
    // 2.44.0 does not know GIT_NO_LAZY_FETCH.
    expect(await historySupport({ ...ctx, version: [2, 44, 0] })).toBe('partial-clone-old-git');
    for (const version of [[2, 44, 1], [2, 45, 0], [3, 0, 0]] as const) expect(await historySupport({ ...ctx, version })).toBe('ok');
    git(repo, ['config', '--unset', 'remote.origin.promisor']);
    // The remote name keeps its case; git prints the variable name in lower case.
    git(repo, ['config', 'remote.Origin.Promisor', 'true']);
    expect(await historySupport(old)).toBe('partial-clone-old-git');
    git(repo, ['config', '--unset', 'remote.Origin.Promisor']);
    // git reads extensions.* from the repository's own config only.
    await writeFile(globalConfig, '[extensions]\n\tpartialClone = origin\n');
    expect(await historySupport(old)).toBe('ok');
    git(repo, ['config', 'extensions.partialClone', 'origin']);
    expect(await historySupport(old)).toBe('partial-clone-old-git');

    // A real partial clone.
    const server = join(await tempDir('sbuild-hist-server-'), 'server.git');
    execFileSync('git', ['clone', '-q', '--bare', (await linear(2)).repo, server], { env: setupEnv() });
    git(server, ['config', 'uploadpack.allowFilter', 'true']);
    const partial = join(await tempDir('sbuild-hist-partial-'), 'clone');
    execFileSync('git', ['clone', '-q', '--no-checkout', '--filter=blob:none', pathToFileURL(server).href, partial], { env: setupEnv() });
    const pctx = await open(partial);
    expect(await historySupport({ ...pctx, version: [2, 43, 9] })).toBe('partial-clone-old-git');
    expect(await historySupport({ ...pctx, version: [2, 44, 1] })).toBe('ok');
    expect(await historySupport({ ...pctx, version: [3, 0, 0] })).toBe('ok');
  },
  GIT_TIMEOUT_MS,
);

test(
  'sha256 repository ids are 64 chars',
  async () => {
    const { repo, ids } = await linear(2, 'sha256');
    git(repo, ['tag', '-a', '-m', 't', 't1']);
    const ctx = await open(repo);
    const refs = await readRefs(ctx);
    expect(refs.head).toEqual({ commit: ids[0], ref: 'refs/heads/main' });
    expect(refs.refs.map((ref) => ref.commit)).toEqual([ids[0], ids[0]]);
    expect(ids[0]).toHaveLength(64);
    expect(await revList(ctx, { start: ids[0], skip: 0, count: 50, firstParent: false })).toEqual({ ids, more: false });
    expect((await readCommits(ctx, [ids[0]])).get(ids[0])).toMatchObject({ id: ids[0], parents: [ids[1]] });
    expect(await existing(ctx, ids)).toEqual(new Set(ids));
  },
  GIT_TIMEOUT_MS,
);

// ---- parseCommitObject (pure)

const T = 'a'.repeat(40);
const P1 = 'b'.repeat(40);
const ID = 'c'.repeat(40);
const obj = (text: string | Buffer[]): Buffer => (typeof text === 'string' ? Buffer.from(text, 'utf8') : Buffer.concat(text));
const HEAD = `tree ${T}\nparent ${P1}\nauthor A U Thor <a@example.invalid> 1700000000 +0900\ncommitter C <c@example.invalid> 1700000001 -0230\n`;

test('parseCommitObject reads headers until the first blank line', () => {
  const raw = obj([
    Buffer.from(
      `${HEAD}encoding ISO-8859-1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQE\n -----END PGP SIGNATURE-----\nmergetag object ${P1}\n type commit\n tag v1\n tagger T <t@x> 1 +0000\n \n tag message\n parent ${'d'.repeat(40)}\n\nsubject line\n\nbody `,
      'utf8',
    ),
    Buffer.from([0xe9]),
    Buffer.from(' with\0nul\nsecond\n\n', 'utf8'),
  ]);
  expect(parseCommitObject(ID, raw)).toEqual({
    id: ID,
    parents: [P1],
    author: { name: 'A U Thor', email: 'a@example.invalid', time: 1700000000, tz: '+0900' },
    committer: { name: 'C', email: 'c@example.invalid', time: 1700000001, tz: '-0230' },
    subject: 'subject line',
    body: 'body � with\0nul\nsecond',
    messageTruncated: false,
  });
  // No message at all, and a root commit.
  expect(parseCommitObject(ID, obj(`tree ${T}\nauthor A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\n`))).toMatchObject({ parents: [], subject: '', body: '' });
  // An odd date is shown as the epoch, not refused.
  expect(parseCommitObject(ID, obj(`tree ${T}\nauthor A <a@x> notadate\ncommitter A <a@x>\n\nm\n`))).toMatchObject({
    author: { name: 'A', email: 'a@x', time: 0, tz: '+0000' },
  });
  // A time past the safe integers shows as the epoch; a zone past four digits as +0000 (git would print it whole).
  expect(parseCommitObject(ID, obj(`tree ${T}\nauthor A <a@x> 99999999999999999999 +0100\ncommitter A <a@x> 1 +12345\n\nm\n`))).toMatchObject({
    author: { time: 0, tz: '+0000' },
    committer: { time: 1, tz: '+0000' },
  });
  // An empty name.
  expect(parseCommitObject(ID, obj(`tree ${T}\nauthor <a@x> 5 +0100\ncommitter <a@x> 5 +0100\n\nm\n`))).toMatchObject({
    author: { name: '', email: 'a@x', time: 5, tz: '+0100' },
  });
});

test(
  'author and committer read as git log reads them',
  async () => {
    const repo = await newRepo();
    const tree = git(repo, ['mktree'], { input: '' }).trim();
    const idents = [
      'Jane <legal> Doe <jane@x> 1700000000 +0100',
      'Jane <legal> Doe <jane@x> -5 +0100',
      'A <a@x> -5 +0100',
      'A <a@x>   7  +0100',
      'A <a@x> 7 +01',
      'A <a@x> 7 -0000',
      'A <a@x> 7 -00',
      'A <a@x> 7\t-0230',
      'A <a@x> 7 +0100 trailing',
      'A <a@x> 7',
      'A <a@x> x7 +0100',
      'A <a@x>',
      'A B  \t<a@x> 1700000000 +0900',
      'A <a>b@x> 7 +0100',
    ];
    const ids = idents.map((ident) =>
      git(repo, ['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], { input: `tree ${tree}\nauthor ${ident}\ncommitter ${ident}\n\nm\n` }).trim(),
    );
    const read = await readCommits(await open(repo), ids);
    for (const id of ids) {
      const [name, email, time, date] = git(repo, ['log', '-1', '--format=%an%x00%ae%x00%at%x00%ad', '--date=raw', id]).trimEnd().split('\0');
      const expected = time === '' ? { name, email, time: 0, tz: '+0000' } : { name, email, time: Number(time), tz: date.split(' ')[1] };
      const commit = read.get(id);
      expect(commit === 'missing' ? commit : commit?.author).toEqual(expected);
    }
  },
  GIT_TIMEOUT_MS,
);

test('parseCommitObject refuses broken headers', () => {
  const broken = [
    `parent ${P1}\ntree ${T}\nauthor A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\n\nm\n`, // tree not first
    `tree ${T.slice(1)}\nauthor A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\n\nm\n`, // short tree id
    `tree ${T}\nparent HEAD\nauthor A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\n\nm\n`, // parent not an id
    `tree ${T}\nparent ${'b'.repeat(64)}\nauthor A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\n\nm\n`, // other id length
    `tree ${T}\ncommitter A <a@x> 1 +0000\n\nm\n`, // no author
    `tree ${T}\nauthor A <a@x> 1 +0000\n\nm\n`, // no committer
    `tree ${T}\nauthor A a@x 1 +0000\ncommitter A <a@x> 1 +0000\n\nm\n`, // no <email>
    `tree ${T}\nauthor A <a@x> 1 +0000\nparent ${P1}\ncommitter A <a@x> 1 +0000\n\nm\n`, // parent after author
    '',
  ];
  for (const text of broken) expect(parseCommitObject(ID, obj(text))).toBeUndefined();
});

test('parents past MAX_PARENTS are cut', () => {
  const parents = Array.from({ length: MAX_PARENTS + 1 }, (_, k) => (k + 1).toString(16).padStart(40, '0'));
  const raw = obj(`tree ${T}\n${parents.map((p) => `parent ${p}\n`).join('')}author A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\n\nm\n`);
  expect(parseCommitObject(ID, raw)?.parents).toEqual(parents.slice(0, MAX_PARENTS));
});

test('subject and body are cut at their caps on a UTF-8 boundary', () => {
  const at = (message: string) => parseCommitObject(ID, obj(`${HEAD}\n${message}`));
  // 3-byte characters: 1024 bytes hold 341 of them (1023 bytes).
  expect(at(`${'가'.repeat(400)}\n\nshort body\n`)).toMatchObject({ subject: '가'.repeat(341), body: 'short body', messageTruncated: true });
  // 2-byte characters: 16384 bytes hold exactly 8192.
  expect(at(`s\n\n${'é'.repeat(9000)}\n`)).toMatchObject({ subject: 's', body: 'é'.repeat(8192), messageTruncated: true });
  expect(at(`${'x'.repeat(MAX_SUBJECT_CHARS)}\n\n${'y'.repeat(MAX_BODY_CHARS)}\n`)).toMatchObject({ messageTruncated: false });
  const cut = at(`s\n\n${'가'.repeat(6000)}\n`);
  expect(cut?.body).toBe('가'.repeat(5461));
  expect(Buffer.byteLength(cut?.body ?? '')).toBeLessThanOrEqual(MAX_BODY_CHARS);
});

// ---- Task 4: changed entries, two-commit comparison, merge bases

const raw = (tokens: string[]): Buffer => Buffer.from(tokens.map((t) => `${t}\0`).join(''), 'utf8');
const Z40 = '0'.repeat(40);
const B1 = '1'.repeat(40);
const B2 = '2'.repeat(40);
const C1 = 'c'.repeat(40);
const C2 = 'd'.repeat(40);

test('parseRawDiff splits records by commit and maps statuses to entry ids', () => {
  const out = raw([
    C1,
    `:000000 100644 ${Z40} ${B1} A`,
    'added.txt',
    `:100644 000000 ${B1} ${Z40} D`,
    'dir/deleted.txt',
    `:100644 100755 ${B1} ${B1} M`,
    'mode-only.sh',
    `:100644 100644 ${B1} ${B2} M`,
    'changed.txt',
    C2,
  ]);
  expect(parseRawDiff(out, 40)).toEqual({
    records: [
      {
        commit: C1,
        entries: [
          { path: 'added.txt', status: 'A', newId: B1 },
          { path: 'dir/deleted.txt', status: 'D', oldId: B1 },
          { path: 'mode-only.sh', status: 'M', oldId: B1, newId: B1 },
          { path: 'changed.txt', status: 'M', oldId: B1, newId: B2 },
        ],
        skipped: 0,
        truncated: false,
      },
      { commit: C2, entries: [], skipped: 0, truncated: false },
    ],
    truncated: false,
  });
  // The two-tree form has no commit header.
  expect(parseRawDiff(raw([`:100644 100644 ${B1} ${B2} M`, 'a.txt']), 40).records).toEqual([
    { entries: [{ path: 'a.txt', status: 'M', oldId: B1, newId: B2 }], skipped: 0, truncated: false },
  ]);
  expect(parseRawDiff(Buffer.alloc(0), 40)).toEqual({ records: [], truncated: false });
  // A path that looks like an id is still a path: tokens alternate.
  expect(parseRawDiff(raw([C1, `:000000 100644 ${Z40} ${B1} A`, C2]), 40).records).toEqual([
    { commit: C1, entries: [{ path: C2, status: 'A', newId: B1 }], skipped: 0, truncated: false },
  ]);
});

test('submodule and symlink rows are counted, not passed', () => {
  const out = raw([
    C1,
    `:000000 160000 ${Z40} ${B1} A`,
    'sub',
    `:000000 120000 ${Z40} ${B1} A`,
    'link',
    `:120000 120000 ${B1} ${B2} M`,
    'link2',
    `:160000 160000 ${B1} ${B2} M`,
    'sub2',
    `:120000 160000 ${B1} ${B2} T`,
    'odd',
    `:120000 100644 ${B1} ${B2} T`,
    'now-file',
    `:100755 120000 ${B1} ${B2} T`,
    'now-link',
  ]);
  expect(parseRawDiff(out, 40).records).toEqual([
    {
      commit: C1,
      entries: [
        { path: 'now-file', status: 'T', newId: B2 },
        { path: 'now-link', status: 'T', oldId: B1 },
      ],
      skipped: 5,
      truncated: false,
    },
  ]);
});

test('paths that are not repo paths are counted', () => {
  const added = `:000000 100644 ${Z40} ${B1} A`;
  const out = raw([C1, added, '../up', added, 'a\\b', added, 'git~1', added, 'git~2', added, 'ok']);
  expect(parseRawDiff(out, 40).records).toEqual([{ commit: C1, entries: [{ path: 'ok', status: 'A', newId: B1 }], skipped: 4, truncated: false }]);
});

test('mode-only changes are M with the same id, executable files are regular, an all-zero id reads as absent', () => {
  const out = raw([
    C1,
    `:100644 100755 ${B1} ${B1} M`,
    'x.sh',
    `:000000 100755 ${Z40} ${B2} A`,
    'run.sh',
    // An M whose new side has no id cannot be passed.
    `:100644 100644 ${B1} ${Z40} M`,
    'broken',
  ]);
  expect(parseRawDiff(out, 40).records[0]).toEqual({
    commit: C1,
    entries: [
      { path: 'x.sh', status: 'M', oldId: B1, newId: B1 },
      { path: 'run.sh', status: 'A', newId: B2 },
    ],
    skipped: 1,
    truncated: false,
  });
});

test('entries past MAX_GIT_ENTRIES are cut and marked', () => {
  const tokens = [C1];
  for (let k = 0; k < 3; k++) tokens.push(`:000000 100644 ${Z40} ${B1} A`, `f${k}`);
  tokens.push(C2, `:000000 100644 ${Z40} ${B1} A`, 'g');
  const parsed = parseRawDiff(raw(tokens), 40, { maxEntries: 2 });
  expect(parsed.truncated).toBe(true);
  expect(parsed.records.map((r) => [r.commit, r.entries.map((e) => e.path), r.truncated])).toEqual([
    [C1, ['f0', 'f1'], true],
    [C2, [], true],
  ]);
  expect(parseRawDiff(raw(tokens), 40, { maxEntries: MAX_GIT_ENTRIES }).truncated).toBe(false);
});

test('output cut short keeps complete records only', () => {
  const full = raw([C1, `:000000 100644 ${Z40} ${B1} A`, 'a', `:000000 100644 ${Z40} ${B1} A`, 'b', C2, `:000000 100644 ${Z40} ${B1} A`, 'c']);
  // Cut inside the second entry's path: the first entry stays, the record is marked.
  const cut = full.subarray(0, full.indexOf(Buffer.from(`b\0`)) + 1);
  expect(parseRawDiff(cut, 40, { cut: true })).toEqual({
    records: [{ commit: C1, entries: [{ path: 'a', status: 'A', newId: B1 }], skipped: 0, truncated: true }],
    truncated: true,
  });
  // Output that git did not cut must end on a NUL.
  expect(() => parseRawDiff(cut, 40)).toThrow();

  // Cut inside the next commit's header: the record before it is whole.
  const inHeader = full.subarray(0, full.indexOf(Buffer.from(C2)) + 5);
  expect(parseRawDiff(inHeader, 40, { cut: true })).toEqual({
    records: [
      {
        commit: C1,
        entries: [
          { path: 'a', status: 'A', newId: B1 },
          { path: 'b', status: 'A', newId: B1 },
        ],
        skipped: 0,
        truncated: false,
      },
    ],
    truncated: true,
  });
  // Cut inside a row, or right after a NUL: more rows may have followed.
  const inRow = full.subarray(0, full.indexOf(Buffer.from(':', 'latin1'), full.indexOf(Buffer.from('a\0')) ) + 7);
  expect(parseRawDiff(inRow, 40, { cut: true }).records).toEqual([{ commit: C1, entries: [{ path: 'a', status: 'A', newId: B1 }], skipped: 0, truncated: true }]);
  const atNul = full.subarray(0, full.indexOf(Buffer.from('b\0')) + 2);
  expect(parseRawDiff(atNul, 40, { cut: true }).records[0].truncated).toBe(true);
});

test('parseRawDiff refuses output that does not frame', () => {
  expect(() => parseRawDiff(raw(['not-an-id']), 40)).toThrow();
  expect(() => parseRawDiff(raw([C1, `:000000 100644 ${Z40} ${B1} A`]), 40)).toThrow();
  expect(() => parseRawDiff(raw([C1, ':garbage', 'p']), 40)).toThrow();
  expect(() => parseRawDiff(raw(['c'.repeat(64)]), 40)).toThrow();
});

/** A repository whose history exercises diffCommits: root, a commit, an empty commit, a merge. */
async function diffRepo(): Promise<{ repo: string; root: string; second: string; empty: string; merge: string; side: string; beforeMerge: string }> {
  const repo = await newRepo();
  await write(repo, 'a.txt', 'a\n');
  await write(repo, 'dir/sub/b.txt', 'b\n');
  const root = commit(repo, 'root');
  await write(repo, 'a.txt', 'a2\n');
  const second = commit(repo, 'second');
  const empty = commit(repo, 'empty');
  git(repo, ['checkout', '-q', '-b', 'side']);
  await write(repo, 'side.txt', 's\n');
  const side = commit(repo, 'side');
  git(repo, ['checkout', '-q', 'main']);
  await write(repo, 'main.txt', 'm\n');
  const beforeMerge = commit(repo, 'main');
  git(repo, ['merge', '-q', '--no-ff', '-m', 'merge', 'side']);
  const merge = git(repo, ['rev-parse', 'HEAD']).trim();
  return { repo, root, second, empty, merge, side, beforeMerge };
}

const blobOf = (repo: string, rev: string) => git(repo, ['rev-parse', rev]).trim();

test(
  'diffCommits compares a commit with its first parent and a root with the empty tree in one batch',
  async () => {
    const r = await diffRepo();
    const ctx = await open(r.repo);
    const calls = record();
    const changes = await diffCommits(ctx, [
      { commit: r.root },
      { commit: r.second, parent: r.root },
      { commit: r.empty, parent: r.second },
      { commit: r.merge, parent: r.beforeMerge },
    ]);
    expect(calls.filter((call) => subcommand(ctx, call) === 'diff-tree')).toHaveLength(1);
    expect(changes.get(r.root)).toEqual({
      entries: [
        { path: 'a.txt', status: 'A', newId: blobOf(r.repo, `${r.root}:a.txt`) },
        { path: 'dir/sub/b.txt', status: 'A', newId: blobOf(r.repo, `${r.root}:dir/sub/b.txt`) },
      ],
      skipped: 0,
      truncated: false,
    });
    expect(changes.get(r.second)).toEqual({
      entries: [{ path: 'a.txt', status: 'M', oldId: blobOf(r.repo, `${r.root}:a.txt`), newId: blobOf(r.repo, `${r.second}:a.txt`) }],
      skipped: 0,
      truncated: false,
    });
    // A commit without changes still has its record (--always).
    expect(changes.get(r.empty)).toEqual({ entries: [], skipped: 0, truncated: false });
    // The merge against its first parent: what the side brought.
    expect(changes.get(r.merge)).toEqual({
      entries: [{ path: 'side.txt', status: 'A', newId: blobOf(r.repo, `${r.side}:side.txt`) }],
      skipped: 0,
      truncated: false,
    });
    const diffTree = calls.find((call) => subcommand(ctx, call) === 'diff-tree') as Call;
    expect(diffTree.input).toBe(`${r.root}\n${r.second} ${r.root}\n${r.empty} ${r.second}\n${r.merge} ${r.beforeMerge}\n`);
    const prefix = ['-C', ctx.cwd, ...guardArgs(ctx), ...historyArgs()];
    expect(diffTree.args.slice(prefix.length)).toEqual([
      'diff-tree',
      '--stdin',
      '-r',
      '--raw',
      '-z',
      '--no-abbrev',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--root',
      '--always',
    ]);
    expect(diffTree.maxBuffer).toBe(HISTORY_MAX_BUFFER);
  },
  GIT_TIMEOUT_MS,
);

test(
  'a path filter returns only that path and counts a non-regular change',
  async () => {
    const r = await diffRepo();
    const ctx = await open(r.repo);
    const changes = await diffCommits(ctx, [{ commit: r.root }, { commit: r.second, parent: r.root }], 'dir/sub/b.txt');
    expect(changes.get(r.root)?.entries.map((e) => e.path)).toEqual(['dir/sub/b.txt']);
    expect(changes.get(r.second)).toEqual({ entries: [], skipped: 0, truncated: false });

    // The path becomes a symlink, then a submodule: changes at that path that are not regular files are counted.
    const blob = blobOf(r.repo, `${r.root}:a.txt`);
    git(r.repo, ['update-index', '--cacheinfo', `120000,${blob},a.txt`]);
    git(r.repo, ['commit', '-q', '-m', 'link']);
    const toLink = git(r.repo, ['rev-parse', 'HEAD']).trim();
    git(r.repo, ['update-index', '--cacheinfo', `160000,${r.root},a.txt`]);
    git(r.repo, ['commit', '-q', '-m', 'gitlink']);
    const toGitlink = git(r.repo, ['rev-parse', 'HEAD']).trim();
    const filtered = await diffCommits(ctx, [{ commit: toLink, parent: r.merge }, { commit: toGitlink, parent: toLink }], 'a.txt');
    expect(filtered.get(toLink)).toEqual({ entries: [{ path: 'a.txt', status: 'T', oldId: blobOf(r.repo, `${r.merge}:a.txt`) }], skipped: 0, truncated: false });
    expect(filtered.get(toGitlink)).toEqual({ entries: [], skipped: 1, truncated: false });
  },
  GIT_TIMEOUT_MS,
);

test(
  'one changes response holds at most MAX_GIT_ENTRIES entries in total',
  async () => {
    const repo = await newRepo();
    const ids: string[] = [];
    for (let c = 0; c < 3; c++) {
      for (let f = 0; f < 6; f++) await write(repo, `c${c}/f${f}.txt`, `${c}.${f}\n`);
      ids.push(commit(repo, `c${c}`));
    }
    const ctx = await open(repo);
    const pairs = [{ commit: ids[0] }, { commit: ids[1], parent: ids[0] }, { commit: ids[2], parent: ids[1] }];
    const changes = await diffCommits(ctx, pairs, undefined, { maxEntries: 10 });
    expect(pairs.map((p) => [changes.get(p.commit)?.entries.length, changes.get(p.commit)?.truncated])).toEqual([
      [6, false],
      [4, true],
      [0, true],
    ]);
  },
  GIT_TIMEOUT_MS,
);

test(
  'output over the cap keeps complete records',
  async () => {
    const repo = await newRepo();
    const ids: string[] = [];
    for (let c = 0; c < 3; c++) {
      for (let f = 0; f < 20; f++) await write(repo, `c${c}/f${f}.txt`, `${c}.${f}\n`);
      ids.push(commit(repo, `c${c}`));
    }
    const ctx = await open(repo);
    const pairs = [{ commit: ids[0] }, { commit: ids[1], parent: ids[0] }, { commit: ids[2], parent: ids[1] }];
    const full = await diffCommits(ctx, pairs);
    // About one and a half commits' worth of output.
    const changes = await diffCommits(ctx, pairs, undefined, { maxBuffer: 30 * 120 });
    expect(changes.get(ids[0])).toEqual(full.get(ids[0]));
    const second = changes.get(ids[1]);
    expect(second?.truncated).toBe(true);
    expect(second?.entries.length).toBeGreaterThan(0);
    expect(second?.entries.length).toBeLessThan(20);
    expect(second?.entries).toEqual(full.get(ids[1])?.entries.slice(0, second?.entries.length));
    expect(changes.get(ids[2])).toEqual({ entries: [], skipped: 0, truncated: true });
  },
  GIT_TIMEOUT_MS,
);

test(
  'a missing parent fails the batch',
  async () => {
    const source = await linear(4);
    const shallow = join(await tempDir('sbuild-hist-shallow-'), 'clone');
    execFileSync('git', ['clone', '-q', '--depth', '2', pathToFileURL(source.repo).href, shallow], { env: setupEnv() });
    const ctx = await open(shallow);
    await expect(diffCommits(ctx, [{ commit: source.ids[1], parent: source.ids[2] }])).rejects.toThrow();
    await expect(diffCommits(ctx, [{ commit: source.ids[0], parent: source.ids[1] }])).resolves.toBeInstanceOf(Map);
  },
  GIT_TIMEOUT_MS,
);

test(
  'a commit whose parent is missing is a shallow boundary',
  async () => {
    const source = await linear(4);
    const shallow = join(await tempDir('sbuild-hist-shallow-'), 'clone');
    execFileSync('git', ['clone', '-q', '--depth', '2', pathToFileURL(source.repo).href, shallow], { env: setupEnv() });
    const ctx = await open(shallow);
    const boundary = (await readCommits(ctx, [source.ids[1]])).get(source.ids[1]);
    expect(boundary).toMatchObject({ parents: [source.ids[2]] });
    expect(await existing(ctx, [source.ids[2]])).toEqual(new Set());
  },
  GIT_TIMEOUT_MS,
);

test(
  'diffTwo lists the difference of two tips',
  async () => {
    const r = await diffRepo();
    const ctx = await open(r.repo);
    const calls = record();
    const result = await diffTwo(ctx, r.root, r.merge);
    expect(result).toEqual({
      entries: [
        { path: 'a.txt', status: 'M', oldId: blobOf(r.repo, `${r.root}:a.txt`), newId: blobOf(r.repo, `${r.merge}:a.txt`) },
        { path: 'main.txt', status: 'A', newId: blobOf(r.repo, `${r.merge}:main.txt`) },
        { path: 'side.txt', status: 'A', newId: blobOf(r.repo, `${r.merge}:side.txt`) },
      ],
      skipped: 0,
      truncated: false,
    });
    const prefix = ['-C', ctx.cwd, ...guardArgs(ctx), ...historyArgs()];
    expect(calls[0].args.slice(prefix.length)).toEqual([
      'diff-tree',
      '-r',
      '--raw',
      '-z',
      '--no-abbrev',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--end-of-options',
      r.root,
      r.merge,
    ]);
    expect(await diffTwo(ctx, r.second, r.empty)).toEqual({ entries: [], skipped: 0, truncated: false });
  },
  GIT_TIMEOUT_MS,
);

test(
  'mergeBases has none, one or many',
  async () => {
    const repo = await newRepo();
    await write(repo, 'base.txt', 'b\n');
    const base = commit(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'x']);
    await write(repo, 'x.txt', 'x\n');
    const x1 = commit(repo, 'x1');
    git(repo, ['checkout', '-q', '-b', 'y', base]);
    await write(repo, 'y.txt', 'y\n');
    const y1 = commit(repo, 'y1');
    git(repo, ['checkout', '-q', 'x']);
    git(repo, ['merge', '-q', '--no-ff', '-m', 'm1', 'y']);
    const m1 = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['checkout', '-q', 'y']);
    git(repo, ['merge', '-q', '--no-ff', '-m', 'm2', x1]);
    const m2 = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['checkout', '-q', '--orphan', 'other']);
    git(repo, ['rm', '-q', '-r', '--cached', '.']);
    await write(repo, 'o.txt', 'o\n');
    git(repo, ['add', 'o.txt']);
    git(repo, ['commit', '-q', '-m', 'other root']);
    const other = git(repo, ['rev-parse', 'HEAD']).trim();

    const ctx = await open(repo);
    expect(await mergeBases(ctx, x1, y1)).toEqual([base]);
    expect((await mergeBases(ctx, m1, m2)).sort()).toEqual([x1, y1].sort());
    expect(await mergeBases(ctx, base, other)).toEqual([]);
    // A missing object is a failure, not "no base".
    await expect(mergeBases(ctx, base, `${'0'.repeat(39)}1`)).rejects.toThrow();
  },
  GIT_TIMEOUT_MS,
);

test(
  'planted programs do not run for diff-tree and merge-base',
  async () => {
    const r = await diffRepo();
    const planted = await plant(r.repo);
    const ctx = await open(r.repo);
    const run = async () => ({
      batch: await diffCommits(ctx, [{ commit: r.root }, { commit: r.second, parent: r.root }, { commit: r.merge, parent: r.beforeMerge }]),
      path: await diffCommits(ctx, [{ commit: r.second, parent: r.root }], 'a.txt'),
      two: await diffTwo(ctx, r.root, planted.signed),
      bases: await mergeBases(ctx, r.side, r.beforeMerge),
    });
    const before = await run();
    await writeFile(globalConfig, planted.config);
    git(r.repo, ['config', '--local', 'include.path', globalConfig.replace(/\\/g, '/')]);
    const restore = setEnv(planted.env);
    let after;
    try {
      after = await run();
    } finally {
      restore();
    }
    expect(await readdir(planted.marks)).toEqual([]);
    expect(after).toEqual(before);
    // Positive control: unguarded `git log -p` runs the diff driver (or the external diff).
    execFileSync('git', ['-C', r.repo, 'log', '-p', '-1', r.second], { env: setupEnv(), stdio: 'ignore' });
    expect((await readdir(planted.marks)).length).toBeGreaterThan(0);
  },
  GIT_TIMEOUT_MS,
);
