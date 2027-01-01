/*
 * The host git of M4 (design 6.2, 6.3, spikes S4 and S5): status, blob reads and resolve marking in the session's
 * host clone. Its work tree holds ciphertext the dev container asked for and whatever a pull brought. Since M7 `/repo`
 * is read-only in the container and only `repo-apply.ts` writes the clone for it; against the container the guards on
 * the work tree are kept as a second layer (M7 design 5.9). Every call is guarded:
 *
 * - `-c core.fsmonitor=false`: no fsmonitor hook or daemon.
 * - `-c core.hooksPath=<empty host folder>`: no hooks (`post-index-change` on `add`). The folder is checked empty
 *   before the first guarded call; it lives in the extension's global storage, which the container cannot write.
 * - `--attr-source=<empty tree>`: a planted work-tree `.gitattributes` (filters, `text`, `working-tree-encoding`)
 *   is ignored. `.git/info/attributes` and `core.attributesFile` still apply; the container cannot write either
 *   (design 7.1), so what they say of line ends and encodings is left alone.
 * - Filter drivers (`filter.<name>.clean`/`.process`), whichever attributes file picks them, are turned off by name
 *   (`filtersOff`): ciphertext has no use for one. The names are read before every call that can run one: status, and
 *   every write (`add`, `commit` and `rm --cached` ran a filter, `restore --staged` did not, measured with 2.56). The
 *   other calls, `host-history.ts` included, read objects, refs, config and the index, never the content of a work-tree
 *   file, and ran none.
 * - `--literal-pathspecs`, and `--` before path arguments (`add` reads its paths NUL-separated from stdin).
 * - Status: `--no-optional-locks` (no `index.lock`, so it does not get in the way of the user's git) and
 *   `--ignore-submodules=all` (it does not run git inside a populated submodule, whose git directory may sit in the
 *   work tree). Output past the cap keeps its complete records (conflicts and tracked changes come before untracked
 *   files) and is marked truncated.
 * - Resolve marking stages only regular files (or a deletion) under plain folders, in one `git add`: a folder (an
 *   embedded repository would become a gitlink), a symlink or a junction is refused, and a failing `add` writes no
 *   part of the index.
 * - An environment without variables that point git at another repository or add config, without pager, external
 *   diff, trace, replace-ref and graft variables (any spelling), no terminal prompt and no lazy fetch (git 2.44.1+;
 *   older git ignores `GIT_NO_LAZY_FETCH`). `GIT_GRAFT_FILE` names a file that does not exist in the empty hooks
 *   folder, so a planted `info/grafts` changes no parents (M9 spike S1: `--no-replace-objects` does not turn grafts
 *   off; a shallow clone's boundary stays).
 * - Blob reads take `--no-replace-objects`: the bytes are those of the id that was checked.
 * - Writes (M11 stage, unstage, commit, and M4's resolve marking) also take `writeGuardArgs`: no automatic gc or
 *   maintenance after the write, no editor (`core.editor=true`, and `GIT_EDITOR=true` for every call), no rerere, and no
 *   config-defined hooks. `git commit` runs rerere at its end, which replays recorded conflict resolutions through the
 *   merge driver the attributes pick; ciphertext has no use for it. No other call here started a merge driver (measured
 *   with 2.56). git 2.54 added hooks defined in config (`hook.<name>.command`/`.event`), which run whatever
 *   `core.hooksPath` says (measured with 2.56). git 2.55+ turns them off per event (`hook.<event>.enabled=false`);
 *   2.54 only per name, so every write first reads the names (`hook.<name>.command`), with those of the filters, and
 *   turns each off. `git commit` adds `--no-verify` and `-c commit.gpgSign=false`. The commit message goes in on
 *   standard input only.
 * - Time: a call that only reads is stopped at 30 s, or at the deadline of the command it serves
 *   (`GitContext.deadline`) when that comes first; past that deadline no git is started. The git that writes the index
 *   is never stopped: a stopped one leaves `index.lock` behind, on which every later write fails, or (a `git` that
 *   starts the real one as its child) goes on writing after it was reported failed. Past the deadline the write is
 *   answered as `StillRunning`, and the caller learns when git has exited.
 *
 * Every call goes through `runGit` (`execFile` of the git that `programPath` finds in PATH, no shell); only
 * `git --version` has no guard. Paths and object ids here are encrypted paths and git ids; they still never go into
 * errors or logs.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type FileMode,
  type GitOperation,
  type GitStateArgs,
  type GitUnavailableReason,
  MAX_OBJECT_BYTES,
  MAX_READ_OBJECTS,
  type StagedChange,
  type StagedRow,
  isEncryptedRepoPath,
  isObjectId,
  isRepoPath,
  parseGitState,
} from '@sbuild/ext-protocol';
import { FILTER_KEYS_ARGS, filterOffArgs, programPath, workFolders } from '@sbuild/host-tools';
import { conflictStyleFrom, gitSupport, gitVersion, operationFrom, parsePorcelainV2, sameFolder } from './git-status.js';

export interface GitContext {
  /** The clone (`record.clonePath`), resolved. */
  cwd: string;
  /** Absolute git directory: `<clone>/.git`, or `<main>/.git/worktrees/<name>` for a git worktree. */
  gitDir: string;
  /** Absolute common directory (refs, objects): `<main>/.git` for a git worktree. */
  commonDir: string;
  objectFormat: 'sha1' | 'sha256';
  /** The empty tree id of this repository's object format, for `--attr-source`. */
  emptyTree: string;
  /** Empty host folder for `core.hooksPath`. */
  hooksDir: string;
  /** `git --version`: major, minor, patch. */
  version: readonly [number, number, number];
  /** When the command these calls serve must be answered (`performance.now()` time); absent outside such a command. */
  deadline?: number;
}

/** One git call that only reads. */
const TIMEOUT_MS = 30_000;
/**
 * One command of the container, from its arrival to its answer: the wait for its turn and every git call in it. Each is
 * shorter than the container waits for that answer (`GIT_HOST_TIMEOUT_MS` and `GIT_WRITE_TIMEOUT_MS` in
 * `ext-workspace`), so the container hears what became of the command and not only that nobody answered.
 */
export const READ_DEADLINE_MS = 25_000;
/** An index write (M11 design 5.3): a large `add` or a commit of many files. */
export const WRITE_DEADLINE_MS = 120_000;
/** What a commit keeps of its time for reading back the new commit id. */
export const COMMIT_READ_BACK_MS = 5_000;
const STATUS_MAX_BUFFER = 64 * 1024 * 1024;
const SMALL_MAX_BUFFER = 1024 * 1024;
const STATUS_RETRY_MS = 1_000;
/** Path characters per `ls-files` call, well under the Windows command line limit (32,767). */
const PATH_CHARS_PER_CALL = 8_000;

/**
 * Variables that point git at another repository, index, object store or ref namespace, change where it looks for
 * one, add config that could lift the guard, or name the file `git config` works on (`GIT_CONFIG`).
 */
const GIT_POINTER_ENV = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
]);
const CONFIG_PAIR = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

/**
 * `env` without `GIT_POINTER_ENV` and the `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` pairs, and without `alsoRemove` (the
 * variables the caller sets itself), each in any case: Windows names are case-insensitive, and two spellings of one
 * variable would leave which one git sees to chance. Returns a new object; `env` is not changed. The dev harness uses
 * it alone for the user's (unguarded) git; product calls use `scrubbedGitEnv`.
 */
export function withoutGitPointers(env: NodeJS.ProcessEnv, alsoRemove: readonly string[] = []): NodeJS.ProcessEnv {
  const removed = new Set(alsoRemove.map((key) => key.toUpperCase()));
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (GIT_POINTER_ENV.has(upper) || CONFIG_PAIR.test(upper) || removed.has(upper)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Variables that would page output, run an external diff, change diff options, move the replace-ref namespace or
 * name a grafts file (design M9 5.2). `GIT_TRACE*` goes by prefix. `spawnGit` sets its own `GIT_GRAFT_FILE`.
 */
const NOT_FOR_GIT = [
  'GIT_PAGER',
  'PAGER',
  'GIT_EXTERNAL_DIFF',
  'GIT_DIFF_OPTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_GRAFT_FILE',
  // Editors (M11): `spawnGit` sets `GIT_EDITOR=true`, so no write can open one.
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'EDITOR',
  'VISUAL',
];

/**
 * `base` (the process environment by default) without repository pointers (`withoutGitPointers`), the variables in
 * `NOT_FOR_GIT` and those starting with `GIT_TRACE` (each in any case), plus ours. Returns
 * a new object; `base` is not changed. Used by `spawnGit` here and by every git call in `repo.ts`.
 */
export function scrubbedGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = withoutGitPointers(base, ['GIT_TERMINAL_PROMPT', 'GIT_NO_LAZY_FETCH', ...NOT_FOR_GIT]);
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('GIT_TRACE')) delete env[key];
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    // Partial clones: `cat-file` must not ask the remote for a missing object (git 2.44.1+; older git ignores it).
    GIT_NO_LAZY_FETCH: '1',
  };
}

export function guardArgs(ctx: Pick<GitContext, 'hooksDir' | 'emptyTree'>): string[] {
  // The hooks path goes in as given: `-c` values are not unescaped (`\t`, `\b` stay, measured with 2.56).
  return ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${ctx.hooksDir}`, `--attr-source=${ctx.emptyTree}`, '--literal-pathspecs'];
}

export interface RunResult {
  /** Exit code; `undefined` when git did not run to an exit (not found, timeout, output over `maxBuffer`). */
  code: number | undefined;
  /** On `overflow`, the first `maxBuffer` bytes of the output. */
  stdout: Buffer;
  notFound: boolean;
  /** git was stopped because stdout reached `maxBuffer`. */
  overflow: boolean;
}

export interface RunOptions {
  input?: string;
  maxBuffer?: number;
  /** An index write (`runWriteGit`): never stopped, neither at a time limit nor for the size of its output. */
  write?: boolean;
}

/**
 * An index write whose git had not ended at the deadline. git goes on; `running` settles once it has exited, with
 * whether it did what it was asked, and never rejects. No other write may start before that.
 */
export interface StillRunning {
  running: Promise<boolean>;
}

/**
 * Hook events an index write or a commit can fire. git 2.55+ honours `hook.<event>.enabled=false` for hooks defined
 * in config; older git ignores the unknown key.
 */
const WRITE_HOOK_EVENTS = [
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'post-index-change',
  'reference-transaction',
  'post-rewrite',
  'post-checkout',
  'post-merge',
  'pre-auto-gc',
];

/** Config for every index write (M11 design 5.3), after `guardArgs` and before the subcommand. */
export function writeGuardArgs(): string[] {
  return [
    '-c',
    'gc.auto=0',
    '-c',
    'maintenance.auto=false',
    '-c',
    'core.editor=true',
    '-c',
    'rerere.enabled=false',
    ...WRITE_HOOK_EVENTS.flatMap((event) => ['-c', `hook.${event}.enabled=false`]),
  ];
}

/** Before the empty tree is known only the two `-c` guards apply. */
type GitTarget = Pick<GitContext, 'cwd' | 'hooksDir' | 'deadline'> & { emptyTree?: string };

const NOT_RUN: RunResult = { code: undefined, stdout: Buffer.alloc(0), notFound: false, overflow: false };

function spawnGit({ cwd: clone, hooksDir, deadline = Infinity }: GitTarget, argv: string[], opts: RunOptions = {}): Promise<RunResult> {
  const write = opts.write === true;
  const maxBuffer = write ? Infinity : (opts.maxBuffer ?? SMALL_MAX_BUFFER);
  // For `execFile` 0 is no limit, so a read with no time left is not started.
  const timeout = write ? 0 : Math.floor(Math.min(TIMEOUT_MS, deadline - performance.now()));
  if (!write && timeout < 1) return Promise.resolve(NOT_RUN);
  const file = programPath('git', { avoid: workFolders(clone) });
  if (file === undefined) return Promise.resolve({ ...NOT_RUN, notFound: true });
  return new Promise((done) => {
    const child = execFile(
      file,
      argv,
      {
        // Never the clone, whose content comes from the container and the remote (since M7 the container cannot write
        // it; kept as a second layer, M7 design 5.9). It takes no part in finding git: `file` is absolute. On Windows a
        // bare name is looked up in the working directory before PATH (measured: Node 24 / libuv 1.51, without
        // NoDefaultCurrentDirectoryInExePath in this process's environment).
        cwd: hooksDir,
        // No grafts: the hooks folder is checked empty before the first guarded call, so this file does not exist.
        // No editor for any call (M11): a write that would ask for a message gets it from `true`.
        env: { ...scrubbedGitEnv(), GIT_GRAFT_FILE: join(hooksDir, 'no-grafts'), GIT_EDITOR: 'true' },
        encoding: 'buffer',
        windowsHide: true,
        timeout,
        maxBuffer,
      },
      (err, stdout) => {
        if (err === null) {
          done({ code: 0, stdout, notFound: false, overflow: false });
          return;
        }
        const { code, killed } = err as { code?: unknown; killed?: boolean };
        done({
          code: typeof code === 'number' && killed !== true ? code : undefined,
          stdout,
          notFound: code === 'ENOENT',
          // Node stops the child and hands over stdout cut at exactly `maxBuffer` bytes.
          overflow: code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && stdout.length >= maxBuffer,
        });
      },
    );
    // git may exit before reading its input (e.g. a lock error); that is reported by the exit code.
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '');
  });
}

/** Exported for the dev harness (E6 `markerCheck`), whose own git calls carry the same guard. */
export function runGit(ctx: GitTarget, args: string[], opts?: RunOptions): Promise<RunResult> {
  const guard =
    ctx.emptyTree === undefined
      ? ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${ctx.hooksDir}`]
      : guardArgs({ hooksDir: ctx.hooksDir, emptyTree: ctx.emptyTree });
  return spawnGit(ctx, ['-C', ctx.cwd, ...guard, ...args], opts);
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The names of hooks defined in config (`hook.<name>.command`, git 2.54+), to turn each off for one write. `undefined`
 * when they cannot be read, or a name cannot be passed in `-c`: it holds `=`, or bytes that are not UTF-8 (the
 * argument would name another hook, and git 2.54 has no per-event switch to fall back on). The write then does not run.
 *
 * git lists every `hook.` key and the `.command` ones are picked here. A pattern over the name (`^hook\..+\.command$`)
 * misses a name that is not UTF-8 in a UTF-8 locale, where the regex `.` does not match such a byte, while git still
 * runs that hook (2026-12-17, git 2.56.1 on Ubuntu 26.04 with `LC_ALL=C.UTF-8`; the ASCII prefix matches in any locale).
 */
async function configHookNames(ctx: GitContext): Promise<string[] | undefined> {
  const list = await runGit(ctx, ['config', '--null', '--name-only', '--get-regexp', '^hook\\.']);
  // Exit code 1: none.
  if (list.code === 1) return [];
  if (list.code !== 0) return undefined;
  let text: string;
  try {
    text = strictUtf8.decode(list.stdout);
  } catch {
    return undefined;
  }
  const names: string[] = [];
  for (const key of text.split('\0').slice(0, -1)) {
    // `--name-only` prints the section and the key in lower case and the subsection as written.
    if (!key.startsWith('hook.')) return undefined;
    const rest = key.slice('hook.'.length);
    // `hook.<event>.enabled`, `hook.<name>.event` and the like name no command; `hook.command` has no name at all.
    if (!rest.endsWith('.command')) continue;
    const name = rest.slice(0, -'.command'.length);
    if (name === '' || name.includes('=')) return undefined;
    names.push(name);
  }
  return names;
}

/**
 * The arguments that turn off every configured filter driver for one call. `undefined` when the names cannot be read or
 * one cannot be passed in `-c` (`filterOffArgs`); the call then does not run.
 */
async function filtersOff(ctx: GitContext): Promise<string[] | undefined> {
  const list = await runGit(ctx, [...FILTER_KEYS_ARGS]);
  // Exit code 1: none.
  if (list.code === 1) return [];
  return list.code === 0 ? filterOffArgs(list.stdout) : undefined;
}

/** `ctx` for one index write: `WRITE_DEADLINE_MS` from now unless the command it serves has its own deadline. */
const forWrite = (ctx: GitContext): GitContext & { deadline: number } => ({ ...ctx, deadline: ctx.deadline ?? performance.now() + WRITE_DEADLINE_MS });

/**
 * An index write: `writeGuardArgs`, every config hook and filter turned off by name. Not started past the deadline; a git
 * that is still writing then is left alone (`StillRunning`).
 */
async function runWriteGit(target: GitContext, args: string[], input: string): Promise<RunResult | StillRunning> {
  const ctx = forWrite(target);
  const [names, filters] = await Promise.all([configHookNames(ctx), filtersOff(ctx)]);
  if (names === undefined || filters === undefined) return NOT_RUN;
  const left = ctx.deadline - performance.now();
  if (left <= 0) return NOT_RUN;
  const off = names.flatMap((name) => ['-c', `hook.${name}.enabled=false`]);
  const run = runGit(ctx, [...writeGuardArgs(), ...off, ...filters, ...args], { input, write: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<undefined>((late) => {
    timer = setTimeout(() => late(undefined), left);
  });
  try {
    const ended = await Promise.race([run, limit]);
    return ended ?? { running: run.then(({ code }) => code === 0, () => false) };
  } finally {
    clearTimeout(timer);
  }
}

/** All or none (S1), or not known yet. */
const writeEnd = (run: RunResult | StillRunning): { ok: boolean } | StillRunning => ('running' in run ? run : { ok: run.code === 0 });

/** Groups paths so one command line stays short. */
function chunks(paths: readonly string[]): string[][] {
  const out: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const path of paths) {
    if (current.length > 0 && chars + path.length + 1 > PATH_CHARS_PER_CALL) {
      out.push(current);
      current = [];
      chars = 0;
    }
    current.push(path);
    chars += path.length + 1;
  }
  if (current.length > 0) out.push(current);
  return out;
}

async function emptyHooksFolder(hooksDir: string): Promise<boolean> {
  try {
    await mkdir(hooksDir, { recursive: true });
    const info = await lstat(hooksDir);
    return info.isDirectory() && (await readdir(hooksDir)).length === 0;
  } catch {
    return false;
  }
}

export async function openGitContext(clonePath: string, hooksDir: string): Promise<GitContext | { unavailable: GitUnavailableReason }> {
  const hooks = resolve(hooksDir);
  // Before the first guarded call: a hooks path with anything in it would run it.
  if (!(await emptyHooksFolder(hooks))) return { unavailable: 'hooks-folder' };

  const cwd = resolve(clonePath);
  const target: GitTarget = { cwd, hooksDir: hooks };
  const version = await spawnGit(target, ['--version']);
  if (version.notFound) return { unavailable: 'no-git' };
  if (version.code !== 0) return { unavailable: 'failed' };
  const versionText = version.stdout.toString('utf8');
  const support = gitSupport(versionText);
  if (support === 'too-old') return { unavailable: 'git-too-old' };
  const versionNumbers = gitVersion(versionText);
  if (support === 'unknown' || versionNumbers === undefined) return { unavailable: 'failed' };

  const rev = await runGit(target, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir', '--show-object-format']);
  if (rev.notFound) return { unavailable: 'no-git' };
  if (rev.code === undefined) return { unavailable: 'failed' };
  // Not in a work tree (no repository, a bare repository, inside `.git`, an untrusted owner).
  if (rev.code !== 0) return { unavailable: 'not-a-repo' };
  const lines = rev.stdout.toString('utf8').split('\n');
  if (lines.length !== 5 || lines[4] !== '') return { unavailable: 'failed' };
  const [top, gitDir, commonDir, format] = lines;
  // The clone must be the top of its work tree, not a folder inside another repository. git resolves links in the
  // top it reports, so a clone opened through a link compares by its real path too.
  const real = await realpath(cwd).catch(() => cwd);
  if (!sameFolder(top, cwd, process.platform) && !sameFolder(top, real, process.platform)) return { unavailable: 'not-a-repo' };
  if (format !== 'sha1' && format !== 'sha256') return { unavailable: 'failed' };

  const tree = await runGit(target, ['hash-object', '-t', 'tree', '--stdin']);
  if (tree.code !== 0) return { unavailable: 'failed' };
  const emptyTree = tree.stdout.toString('utf8').trim();
  if (!isObjectId(emptyTree) || emptyTree.length !== (format === 'sha1' ? 40 : 64)) return { unavailable: 'failed' };

  return { cwd, gitDir: resolve(gitDir), commonDir: resolve(commonDir), objectFormat: format, emptyTree, hooksDir: hooks, version: versionNumbers };
}

export interface GitStateLimits {
  /** Status output cap in bytes (default 64 MiB); tests use a small one. */
  statusMaxBytes?: number;
}

async function readStateOnce(ctx: GitContext, seq: number, statusMaxBytes: number): Promise<GitStateArgs | undefined> {
  const filters = await filtersOff(ctx);
  if (filters === undefined) return undefined;
  const status = await runGit(
    ctx,
    [...filters, '--no-optional-locks', '--no-replace-objects', 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all'],
    { maxBuffer: statusMaxBytes },
  );
  let output = status.stdout;
  if (status.overflow) {
    // Keep only complete (NUL-terminated) records. git prints conflicts and tracked changes before untracked
    // files, so a huge untracked tree cannot push the conflicts out.
    output = output.subarray(0, output.lastIndexOf(0) + 1);
  } else if (status.code !== 0) {
    return undefined;
  }
  const operation = await readOperation(ctx);
  if (operation === undefined) return undefined;
  const style = await runGit(ctx, ['config', '--get', 'merge.conflictStyle']);
  // Exit code 1: not set.
  if (style.code !== 0 && style.code !== 1) return undefined;
  const parsed = parsePorcelainV2(output);
  const state: GitStateArgs = {
    seq,
    available: true,
    operation,
    conflictStyle: conflictStyleFrom(style.code === 0 ? style.stdout.toString('utf8') : undefined),
    entries: parsed.entries,
    truncated: parsed.truncated || status.overflow,
  };
  // What the container would reject is not sent.
  return parseGitState(state) === undefined ? undefined : state;
}

export async function readGitState(ctx: GitContext, seq: number, limits: GitStateLimits = {}): Promise<GitStateArgs> {
  const cap = limits.statusMaxBytes ?? STATUS_MAX_BUFFER;
  const first = await readStateOnce(ctx, seq, cap);
  if (first !== undefined) return first;
  await delay(STATUS_RETRY_MS);
  return (await readStateOnce(ctx, seq, cap)) ?? { seq, available: false, reason: 'failed' };
}

export class GitOutputError extends Error {
  constructor(what: string) {
    super(`unexpected git ${what} output`);
    this.name = 'GitOutputError';
  }
}

/**
 * Raw bytes of blobs by full object id. Trees, commits, tags and unknown ids are `missing`, blobs over `maxBytes`
 * are `too-large`. Anything that is not a full lowercase id of this repository's format (a name like `HEAD:path`)
 * never reaches git and is `missing`. Throws when git fails or its output does not frame exactly.
 */
export async function readBlobs(
  ctx: GitContext,
  ids: readonly string[],
  maxBytes = MAX_OBJECT_BYTES,
): Promise<Map<string, Buffer | 'too-large' | 'missing'>> {
  const result = new Map<string, Buffer | 'too-large' | 'missing'>();
  const idLength = ctx.objectFormat === 'sha1' ? 40 : 64;
  const query: string[] = [];
  for (const id of ids) {
    if (result.has(id) || query.includes(id)) continue;
    if (isObjectId(id) && id.length === idLength) query.push(id);
    else result.set(id, 'missing');
  }
  for (let start = 0; start < query.length; start += MAX_READ_OBJECTS) {
    await readBatch(ctx, query.slice(start, start + MAX_READ_OBJECTS), maxBytes, result);
  }
  return result;
}

async function readBatch(
  ctx: GitContext,
  ids: string[],
  maxBytes: number,
  result: Map<string, Buffer | 'too-large' | 'missing'>,
): Promise<void> {
  const check = await runGit(ctx, ['--no-replace-objects', 'cat-file', '--batch-check'], { input: `${ids.join('\n')}\n` });
  if (check.code !== 0) throw new GitOutputError('cat-file --batch-check');
  const lines = check.stdout.toString('utf8').split('\n');
  if (lines.length !== ids.length + 1 || lines[ids.length] !== '') throw new GitOutputError('cat-file --batch-check');
  const wanted: Array<{ id: string; size: number }> = [];
  ids.forEach((id, k) => {
    const line = lines[k];
    if (line === `${id} missing`) {
      result.set(id, 'missing');
      return;
    }
    const match = /^([0-9a-f]+) ([a-z]+) (\d+)$/.exec(line);
    if (match === null || match[1] !== id) throw new GitOutputError('cat-file --batch-check');
    const size = Number(match[3]);
    if (match[2] !== 'blob') result.set(id, 'missing');
    else if (size > maxBytes) result.set(id, 'too-large');
    else wanted.push({ id, size });
  });
  if (wanted.length === 0) return;

  const read = await runGit(ctx, ['--no-replace-objects', 'cat-file', '--batch'], {
    input: `${wanted.map((w) => w.id).join('\n')}\n`,
    maxBuffer: MAX_READ_OBJECTS * (maxBytes + 1024),
  });
  if (read.code !== 0) throw new GitOutputError('cat-file --batch');
  const out = read.stdout;
  let pos = 0;
  for (const { id, size } of wanted) {
    // `<id> blob <size>` LF, then exactly <size> bytes and one LF; a `<id> missing` line has no body.
    const newline = out.indexOf(0x0a, pos);
    if (newline < 0) throw new GitOutputError('cat-file --batch');
    const header = out.toString('latin1', pos, newline);
    pos = newline + 1;
    if (header === `${id} missing`) {
      result.set(id, 'missing');
      continue;
    }
    if (header !== `${id} blob ${size}` || pos + size >= out.length || out[pos + size] !== 0x0a) {
      throw new GitOutputError('cat-file --batch');
    }
    // A copy, so one kept blob does not hold the whole output buffer.
    result.set(id, Buffer.from(out.subarray(pos, pos + size)));
    pos += size + 1;
  }
  if (pos !== out.length) throw new GitOutputError('cat-file --batch');
}

export type FileKind = 'file' | 'absent' | 'other';

/**
 * `file` when `<root>/<path>` is a regular file under plain folders, `absent` when it (or a parent) does not exist,
 * `other` otherwise: a folder (`git add` would take an embedded repository as a gitlink), a symlink, a junction (Node
 * reports it as a symlink on Windows), a linked parent folder, or an error other than not found. git itself staged
 * through a junction parent (Git for Windows 2.56, measured).
 */
async function fileKind(root: string, path: string): Promise<FileKind> {
  const parts = path.split('/');
  let current = root;
  for (let k = 0; k < parts.length; k++) {
    current = join(current, parts[k]);
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      return (err as { code?: unknown }).code === 'ENOENT' ? 'absent' : 'other';
    }
    if (info.isSymbolicLink()) return 'other';
    const last = k === parts.length - 1;
    if (last ? !info.isFile() : !info.isDirectory()) return 'other';
  }
  return 'file';
}

/** Paths checked at once by `fileKinds`. */
const FILE_KIND_BATCH = 64;

/** `fileKind` of each path in the clone; a path that is not a repository path is `other`. Throws past the deadline. */
export async function fileKinds(ctx: GitContext, paths: readonly string[]): Promise<Map<string, FileKind>> {
  const kinds = new Map<string, FileKind>();
  for (let start = 0; start < paths.length; start += FILE_KIND_BATCH) {
    if (performance.now() >= (ctx.deadline ?? Infinity)) throw new Error('past the deadline of the command');
    const batch = paths.slice(start, start + FILE_KIND_BATCH);
    const found = await Promise.all(batch.map((path) => (isRepoPath(path) ? fileKind(ctx.cwd, path) : Promise.resolve<FileKind>('other'))));
    batch.forEach((path, k) => kinds.set(path, found[k]));
  }
  return kinds;
}

const pathspecInput = (paths: readonly string[]): string => paths.map((path) => `${path}\0`).join('');

/**
 * Resolve marking (M4): stages the paths in ONE `git add --pathspec-from-file=- --pathspec-file-nul` (paths on
 * stdin, still literal): git writes the index once under its lock, so a failing add (a held `index.lock`, a path
 * that matches nothing) stages none of them. Refused without running git when a path is not a regular file or absent
 * (see `fileKind`). The check and the add are not atomic against a concurrent writer.
 */
export async function addPaths(ctx: GitContext, paths: readonly string[]): Promise<{ ok: boolean } | StillRunning> {
  if (paths.length === 0) return { ok: true };
  if (!paths.every(isRepoPath)) return { ok: false };
  const kinds = await fileKinds(ctx, paths).catch(() => undefined);
  if (kinds === undefined || paths.some((path) => kinds.get(path) === 'other')) return { ok: false };
  return stagePaths(ctx, paths);
}

/**
 * M11 staging: ONE `git add --pathspec-from-file=- --pathspec-file-nul` under the write guard. All or none (S1). The
 * caller has checked each path (`fileKinds`, the last state); an absent tracked path stages its deletion.
 */
export async function stagePaths(ctx: GitContext, paths: readonly string[]): Promise<{ ok: boolean } | StillRunning> {
  if (paths.length === 0) return { ok: true };
  if (!paths.every(isRepoPath)) return { ok: false };
  return writeEnd(await runWriteGit(ctx, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], pathspecInput(paths)));
}

/**
 * M11 unstaging, all or none (S1): `git restore --staged` when HEAD exists, else `git rm --cached -f -q` (`-f` for an
 * `AM` entry whose index differs from the file too; `--cached` leaves the work tree alone).
 * `--no-replace-objects`: `restore --staged` reads HEAD. Without it a replace ref writes the replacement blob into the
 * index (git 2.43: the index then differs from the real HEAD blob, and the next commit records that blob).
 */
export async function unstagePaths(ctx: GitContext, paths: readonly string[], head: boolean): Promise<{ ok: boolean } | StillRunning> {
  if (paths.length === 0) return { ok: true };
  if (!paths.every(isRepoPath)) return { ok: false };
  const command = head ? ['restore', '--staged'] : ['rm', '--cached', '-f', '-q'];
  return writeEnd(await runWriteGit(ctx, ['--no-replace-objects', ...command, '--pathspec-from-file=-', '--pathspec-file-nul'], pathspecInput(paths)));
}

/**
 * Whether HEAD names a commit (false before the first commit). Throws when git fails.
 * `--no-replace-objects`: a replace ref may point the HEAD commit at a tree or a blob (`git replace -f`). Followed, the
 * peel fails with 1, read as "no HEAD": unstaging would then drop the entry (`rm --cached`) and the commit check would
 * diff the empty tree, while the state (without replace refs) still has HEAD.
 */
export async function hasHead(ctx: GitContext): Promise<boolean> {
  const rev = await runGit(ctx, ['--no-replace-objects', 'rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  if (rev.code === 0) return true;
  if (rev.code === 1) return false;
  throw new GitOutputError('rev-parse');
}

/**
 * `HEAD` in the git directory of a repository whose refs are not files there: they are in a reference table
 * (`extensions.refStorage=reftable`, git 2.45+) or outside the git directory (2.54+). git's reftable format fixes this
 * text, and no branch can have the name.
 */
const HEAD_ELSEWHERE = 'ref: refs/heads/.invalid';

/**
 * The operation in progress (`operationFrom`), for the state and again right before a write; `undefined` when it cannot
 * be read. The names in the git directory tell, except that a cherry-pick and a revert are refs: where refs are not
 * files, git is asked for the two by their full names (a branch or tag so called is neither). `MERGE_HEAD` and the
 * folder of a rebase are in the git directory either way (measured with 2.56).
 */
export async function readOperation(ctx: GitContext): Promise<GitOperation | undefined> {
  let names: Set<string>;
  try {
    names = new Set(await readdir(ctx.gitDir));
  } catch {
    return undefined;
  }
  const head = await readFile(join(ctx.gitDir, 'HEAD'), 'utf8').catch(() => '');
  if (head.trimEnd() === HEAD_ELSEWHERE) {
    const refs = await runGit(ctx, ['for-each-ref', '--include-root-refs', '--format=%(refname)', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']);
    if (refs.code !== 0) return undefined;
    for (const name of refs.stdout.toString('utf8').split('\n')) names.add(name);
  }
  return operationFrom(names);
}

const FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);
const NO_MODE = '000000';
const DIFF_RAW = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/;

export interface IndexChanges {
  /** The index has conflict stages. */
  conflicts: boolean;
  /** Staged changes the container cannot show: links, submodules, plaintext names, engine temp names, other modes. */
  hidden: number;
  rows: StagedRow[];
}

/**
 * Every change between HEAD (or the empty tree before the first commit) and the index, read fresh right before a
 * commit (M11 design 5.3, check 5): `ls-files -u` for conflict stages, then `diff-index --cached` (intent-to-add
 * entries left out, as `git commit` leaves them out). Throws when git fails or its output does not parse.
 */
export async function readIndexChanges(ctx: GitContext, head: boolean): Promise<IndexChanges> {
  const ls = await runGit(ctx, ['ls-files', '-u', '-z'], { maxBuffer: STATUS_MAX_BUFFER });
  if (ls.code !== 0) throw new GitOutputError('ls-files');
  if (ls.stdout.length > 0) return { conflicts: true, hidden: 0, rows: [] };
  const diff = await runGit(
    ctx,
    [
      // The real HEAD tree: `git commit` records the index against the real parent, and the state reads it the same way.
      '--no-replace-objects',
      'diff-index',
      '--cached',
      '--raw',
      '-z',
      '--no-abbrev',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      '--ita-invisible-in-index',
      head ? 'HEAD' : ctx.emptyTree,
      '--',
    ],
    { maxBuffer: STATUS_MAX_BUFFER },
  );
  if (diff.code !== 0) throw new GitOutputError('diff-index');
  const tokens = diff.stdout.toString('utf8').split('\0');
  if (tokens.pop() !== '' || tokens.length % 2 !== 0) throw new GitOutputError('diff-index');
  const idLength = ctx.objectFormat === 'sha1' ? 40 : 64;
  const result: IndexChanges = { conflicts: false, hidden: 0, rows: [] };
  for (let k = 0; k < tokens.length; k += 2) {
    const match = DIFF_RAW.exec(tokens[k]);
    const path = tokens[k + 1];
    if (match === null || path === '') throw new GitOutputError('diff-index');
    const [, headMode, indexMode, headId, indexId, status] = match;
    if (headId.length !== idLength || indexId.length !== idLength) throw new GitOutputError('diff-index');
    if (status === 'U') {
      result.conflicts = true;
      continue;
    }
    const inHead = headMode !== NO_MODE;
    const inIndex = indexMode !== NO_MODE;
    let staged: StagedChange;
    if (status === 'A' && !inHead && inIndex) staged = 'added';
    else if (status === 'D' && inHead && !inIndex) staged = 'deleted';
    else if ((status === 'M' || status === 'T') && inHead && inIndex) staged = 'modified';
    else throw new GitOutputError('diff-index');
    const shown =
      isEncryptedRepoPath(path) &&
      (!inHead || FILE_MODES.has(headMode)) &&
      (!inIndex || FILE_MODES.has(indexMode));
    if (!shown) {
      result.hidden++;
      continue;
    }
    const row: StagedRow = { path, staged };
    if (inHead) {
      row.head = headId;
      row.headMode = headMode as FileMode;
    }
    if (inIndex) {
      row.index = indexId;
      row.indexMode = indexMode as FileMode;
    }
    result.rows.push(row);
  }
  return result;
}

/** Whether git knows the author and the committer (`git var`, which fails as `git commit` would). Throws when git does not run. */
export async function commitIdentity(ctx: GitContext): Promise<boolean> {
  for (const name of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
    // The output holds the email address: it is never read.
    const run = await runGit(ctx, ['var', name]);
    if (run.code === undefined) throw new GitOutputError('var');
    if (run.code !== 0) return false;
  }
  return true;
}

/** Whether `commit.gpgSign` is true. Throws when git fails (a value that is not a bool). */
export async function signingOn(ctx: GitContext): Promise<boolean> {
  const run = await runGit(ctx, ['config', '--type=bool', '--get', 'commit.gpgSign']);
  if (run.code === 1) return false;
  if (run.code !== 0) throw new GitOutputError('config');
  return run.stdout.toString('utf8').trim() === 'true';
}

/**
 * `git commit` of the index (M11 design 5.3, step 8): `--no-verify --cleanup=whitespace -F -` with the message on
 * standard input, or for a merge without a message `--no-edit --cleanup=strip` (git's merge message without its
 * `# Conflicts:` lines). Then the new commit id and whether HEAD is detached. `{ ok: false }` when git fails; also when
 * the commit was made but its id could not be read back, which the next state shows.
 *
 * The host's `commit.cleanup` and `i18n.commitEncoding` have no say in a message that was sent: the first can drop lines
 * of it (or all of it, and the commit fails), the second names another encoding for its UTF-8 bytes. git's merge message
 * is the host's own text, in the encoding the host set, and keeps that setting: told it is UTF-8, git rewrites other
 * bytes as if they were Latin-1.
 */
export async function commitIndex(
  target: GitContext,
  message: string,
  noEdit: boolean,
): Promise<{ ok: true; commit: string; detached: boolean } | { ok: false } | StillRunning> {
  const ctx = forWrite(target);
  // `--quiet`: the summary lists every added or deleted path, which for a large commit runs past the output cap after
  // the commit is made (the commit would read as failed).
  const args = noEdit
    ? ['commit', '--quiet', '--no-verify', '--no-edit', '--cleanup=strip']
    : ['-c', 'i18n.commitEncoding=UTF-8', 'commit', '--quiet', '--no-verify', '--cleanup=whitespace', '-F', '-'];
  // `--no-replace-objects`: whether anything is staged is judged against the real HEAD tree, as the state and the digest
  // were (a replace ref matching the index would read as nothing to commit).
  const run = await runWriteGit(
    { ...ctx, deadline: ctx.deadline - COMMIT_READ_BACK_MS },
    ['--no-replace-objects', '-c', 'commit.gpgSign=false', ...args],
    noEdit ? '' : message,
  );
  if ('running' in run) return run;
  if (run.code !== 0) return { ok: false };
  const rev = await runGit(ctx, ['rev-parse', '--verify', '-q', 'HEAD']);
  const commit = rev.stdout.toString('utf8').trim();
  if (rev.code !== 0 || !isObjectId(commit) || commit.length !== ctx.emptyTree.length) return { ok: false };
  const symbolic = await runGit(ctx, ['symbolic-ref', '-q', 'HEAD']);
  if (symbolic.code !== 0 && symbolic.code !== 1) return { ok: false };
  return { ok: true, commit, detached: symbolic.code === 1 };
}

const LS_FILES_UNMERGED = /^[0-7]{6} [0-9a-f]+ [123]\t/;

/**
 * The given paths that still have conflict stages (`ls-files -u -z -- <paths>`). Only exact paths count: a folder
 * matches the files under it as a pathspec, but is not itself conflicted. Throws when git fails.
 */
export async function stillUnmerged(ctx: GitContext, paths: readonly string[]): Promise<Set<string>> {
  const wanted = new Set(paths.filter(isRepoPath));
  const found = new Set<string>();
  for (const chunk of chunks([...wanted])) {
    const ls = await runGit(ctx, ['ls-files', '-u', '-z', '--', ...chunk], { maxBuffer: STATUS_MAX_BUFFER });
    if (ls.code !== 0) throw new GitOutputError('ls-files');
    const out = ls.stdout.toString('utf8');
    if (out !== '' && !out.endsWith('\0')) throw new GitOutputError('ls-files');
    for (const record of out.split('\0').slice(0, -1)) {
      const match = LS_FILES_UNMERGED.exec(record);
      if (match === null) throw new GitOutputError('ls-files');
      const path = record.slice(match[0].length);
      if (wanted.has(path)) found.add(path);
    }
  }
  return found;
}

/** The object ids the container may read: HEAD and index ids of changed entries (M11) and the stages of conflicts. */
export function allowedObjectIds(state: GitStateArgs): Set<string> {
  const ids = new Set<string>();
  if (!state.available) return ids;
  for (const entry of state.entries) {
    if (entry.kind === 'changed') {
      if (entry.head !== undefined) ids.add(entry.head);
      if (entry.index !== undefined) ids.add(entry.index);
    } else if (entry.kind === 'unmerged') {
      for (const id of [entry.base, entry.ours, entry.theirs]) if (id !== undefined) ids.add(id);
    }
  }
  return ids;
}
