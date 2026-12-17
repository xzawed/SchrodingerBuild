/*
 * The host git of M4 (design 6.2, 6.3, spikes S4 and S5): status, blob reads and resolve marking in the session's
 * host clone. The clone's work tree is written by code in the dev container, so every call is guarded:
 *
 * - `-c core.fsmonitor=false`: no fsmonitor hook or daemon.
 * - `-c core.hooksPath=<empty host folder>`: no hooks (`post-index-change` on `add`). The folder is checked empty
 *   before the first guarded call; it lives in the extension's global storage, which the container cannot write.
 * - `--attr-source=<empty tree>`: a planted work-tree `.gitattributes` (filters, `text`, `working-tree-encoding`)
 *   is ignored. `.git/info/attributes` and a global `core.attributesFile` still apply; the container cannot
 *   write either (design 7.1).
 * - `--literal-pathspecs`, and `--` before path arguments (`add` reads its paths NUL-separated from stdin).
 * - Status: `--no-optional-locks` (no `index.lock`, so it does not get in the way of the user's git) and
 *   `--ignore-submodules=all` (it does not run git inside a populated submodule, whose git directory may sit in the
 *   work tree where the container can write). Output past the cap keeps its complete records (conflicts and tracked
 *   changes come before untracked files) and is marked truncated.
 * - Resolve marking stages only regular files (or a deletion) under plain folders, in one `git add`: a folder (an
 *   embedded repository would become a gitlink), a symlink or a junction is refused, and a failing `add` writes no
 *   part of the index.
 * - An environment without variables that point git at another repository or add config, without pager, external
 *   diff, trace, replace-ref and graft variables (any spelling), no terminal prompt and no lazy fetch (git 2.44+;
 *   older git ignores `GIT_NO_LAZY_FETCH`). `GIT_GRAFT_FILE` names a file that does not exist in the empty hooks
 *   folder, so a planted `info/grafts` changes no parents (M9 spike S1: `--no-replace-objects` does not turn grafts
 *   off; a shallow clone's boundary stays).
 * - Blob reads take `--no-replace-objects`: the bytes are those of the id that was checked.
 *
 * Every call goes through `runGit` (`execFile`, no shell); only the bare `git --version` has no guard. Paths and
 * object ids here are encrypted paths and git ids; they still never go into errors or logs.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type GitStateArgs,
  type GitUnavailableReason,
  MAX_OBJECT_BYTES,
  MAX_READ_OBJECTS,
  isObjectId,
  isRepoPath,
  parseGitState,
} from '@sbuild/ext-protocol';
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
}

const TIMEOUT_MS = 30_000;
const STATUS_MAX_BUFFER = 64 * 1024 * 1024;
const SMALL_MAX_BUFFER = 1024 * 1024;
const STATUS_RETRY_MS = 1_000;
/** Path characters per `ls-files` call, well under the Windows command line limit (32,767). */
const PATH_CHARS_PER_CALL = 8_000;

/**
 * Variables that point git at another repository, index, object store or ref namespace, change where it looks for
 * one, or add config that could lift the guard.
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
const NOT_FOR_GIT = ['GIT_PAGER', 'PAGER', 'GIT_EXTERNAL_DIFF', 'GIT_DIFF_OPTS', 'GIT_REPLACE_REF_BASE', 'GIT_GRAFT_FILE'];

/**
 * `base` (the process environment by default) without repository pointers (`withoutGitPointers`), the variables in
 * `NOT_FOR_GIT` and those starting with `GIT_TRACE` (each in any case), plus ours. Returns
 * a new object; `base` is not changed. Used by `spawnGit` here and by `commitsBehindUpstream` in `repo.ts`.
 */
export function scrubbedGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = withoutGitPointers(base, ['GIT_TERMINAL_PROMPT', 'GIT_NO_LAZY_FETCH', ...NOT_FOR_GIT]);
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('GIT_TRACE')) delete env[key];
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    // Partial clones: `cat-file` must not ask the remote for a missing object (git 2.44+; older git ignores it).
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
}

/** Before the empty tree is known only the two `-c` guards apply. */
type GitTarget = Pick<GitContext, 'cwd' | 'hooksDir'> & { emptyTree?: string };

function spawnGit(hooksDir: string, argv: string[], opts: RunOptions = {}): Promise<RunResult> {
  const maxBuffer = opts.maxBuffer ?? SMALL_MAX_BUFFER;
  return new Promise((done) => {
    const child = execFile(
      'git',
      argv,
      {
        // Never the clone: a working directory the container can write must not be where git is looked up or runs.
        // (Measured: Node 24 / libuv 1.51 on Windows did not search it; this does not rely on that.)
        cwd: hooksDir,
        // No grafts: the hooks folder is checked empty before the first guarded call, so this file does not exist.
        env: { ...scrubbedGitEnv(), GIT_GRAFT_FILE: join(hooksDir, 'no-grafts') },
        encoding: 'buffer',
        windowsHide: true,
        timeout: TIMEOUT_MS,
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
  return spawnGit(ctx.hooksDir, ['-C', ctx.cwd, ...guard, ...args], opts);
}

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

  const version = await spawnGit(hooks, ['--version']);
  if (version.notFound) return { unavailable: 'no-git' };
  if (version.code !== 0) return { unavailable: 'failed' };
  const versionText = version.stdout.toString('utf8');
  const support = gitSupport(versionText);
  if (support === 'too-old') return { unavailable: 'git-too-old' };
  const versionNumbers = gitVersion(versionText);
  if (support === 'unknown' || versionNumbers === undefined) return { unavailable: 'failed' };

  const cwd = resolve(clonePath);
  const target: GitTarget = { cwd, hooksDir: hooks };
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
  const status = await runGit(
    ctx,
    ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all'],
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
  let names: Set<string>;
  try {
    names = new Set(await readdir(ctx.gitDir));
  } catch {
    return undefined;
  }
  const style = await runGit(ctx, ['config', '--get', 'merge.conflictStyle']);
  // Exit code 1: not set.
  if (style.code !== 0 && style.code !== 1) return undefined;
  const parsed = parsePorcelainV2(output);
  const state: GitStateArgs = {
    seq,
    available: true,
    operation: operationFrom(names),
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

/**
 * Whether `<root>/<path>` is a regular file under plain folders, or does not exist (a deleted conflicted file is a
 * valid resolution). A folder (`git add` would take an embedded repository as a gitlink), a symlink, a junction
 * (Node reports it as a symlink on Windows) or a linked parent folder is not. git itself staged through a junction
 * parent (Git for Windows 2.56, measured).
 */
async function regularFileOrAbsent(root: string, path: string): Promise<boolean> {
  const parts = path.split('/');
  let current = root;
  for (let k = 0; k < parts.length; k++) {
    current = join(current, parts[k]);
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      return (err as { code?: unknown }).code === 'ENOENT';
    }
    if (info.isSymbolicLink()) return false;
    const last = k === parts.length - 1;
    if (last ? !info.isFile() : !info.isDirectory()) return false;
  }
  return true;
}

/**
 * Stages the paths in ONE `git add --pathspec-from-file=- --pathspec-file-nul` (paths on stdin, still literal):
 * git writes the index once under its lock, so a failing add (a held `index.lock`, a path that matches nothing)
 * stages none of them. Refused without running git when a path is not a regular file or absent (see
 * `regularFileOrAbsent`). The check and the add are not atomic against a concurrent writer.
 */
export async function addPaths(ctx: GitContext, paths: readonly string[]): Promise<{ ok: boolean }> {
  if (paths.length === 0) return { ok: true };
  if (!paths.every(isRepoPath)) return { ok: false };
  for (const path of paths) {
    if (!(await regularFileOrAbsent(ctx.cwd, path))) return { ok: false };
  }
  const add = await runGit(ctx, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
    input: paths.map((path) => `${path}\0`).join(''),
  });
  return { ok: add.code === 0 };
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
