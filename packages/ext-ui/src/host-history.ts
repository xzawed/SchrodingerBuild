/*
 * Host git for history (M9, design 5.2): refs, commit lists, commit objects, object presence, changed entries
 * (`diff-tree`) and merge bases in the session's host clone. Every call goes through `runGit` (the M4 guard and environment, `host-git.ts`) with the history guard
 * (`historyArgs`) in front of the subcommand and a 64 MiB output cap.
 *
 * - The argument lists are fixed. A commit id from the container goes in only after `--end-of-options`, a path only
 *   after `--` (and the M4 guard makes it literal), numbers as one `--skip=<n>`/`--max-count=<n>` argument. Ids sent
 *   on stdin are full ids of this repository's format, checked here.
 * - No `git log`, `git show` or `git blame`: commit objects are read raw (`cat-file`) and parsed here. `diff-tree`
 *   gives raw rows only (`--raw -z --no-ext-diff --no-textconv --no-renames`; no patch, stat or combined diff).
 * - Messages, names, emails and ref names are returned and not kept. Errors carry fixed text only.
 *
 * Task 1 spike S1 (git 2.41, 2.43, 2.56): with these guards no planted program ran and the output did not change.
 */
import {
  type ChangeEntry,
  type CommitInfo,
  type GitPerson,
  type GitRef,
  type GitUnavailableReason,
  type HistoryUnavailableReason,
  MAX_BODY_CHARS,
  MAX_GIT_ENTRIES,
  MAX_PARENTS,
  MAX_PERSON_CHARS,
  MAX_REFS,
  MAX_REF_CHARS,
  MAX_SUBJECT_CHARS,
  type RefKind,
  isObjectId,
  isRepoPath,
} from '@sbuild/ext-protocol';
import { type GitContext, GitOutputError, type RunResult, runGit } from './host-git.js';

/** Output cap of every history call (design 5.8); the M4 default is 1 MiB. */
export const HISTORY_MAX_BUFFER = 64 * 1024 * 1024;

/** From this git on, `GIT_NO_LAZY_FETCH` keeps a partial clone from fetching (design 5.2 "부분 클론"). */
const NO_LAZY_FETCH_FROM = [2, 44, 1] as const;

/** Bytes per object in `cat-file --batch` output besides its content (`<id> commit <size>` LF and the closing LF). */
const BATCH_OVERHEAD = 128;

const CONTROL = /[\u0000-\u001f\u007f]/;

/** The history guard, placed after `runGit`'s M4 guard and before the subcommand. */
export function historyArgs(): string[] {
  return ['--no-pager', '--no-replace-objects', '-c', 'gc.auto=0', '-c', 'diff.submodule=short'];
}

/** An argument a history function refuses (not a full id of this repository, not a repo path, not a page). */
export class HistoryArgumentError extends Error {
  constructor() {
    super('history argument refused');
    this.name = 'HistoryArgumentError';
  }
}

function history(ctx: GitContext, args: string[], input?: string, maxBuffer = HISTORY_MAX_BUFFER): Promise<RunResult> {
  const argv = [...historyArgs(), ...args];
  return runGit(ctx, argv, input === undefined ? { maxBuffer } : { maxBuffer, input });
}

/** Caps the tests lower; the product uses the defaults. */
export interface HistoryLimits {
  /** git output cap in bytes (default `HISTORY_MAX_BUFFER`). */
  maxBuffer?: number;
}

const idLength = (ctx: GitContext): number => (ctx.objectFormat === 'sha1' ? 40 : 64);
const isId = (ctx: GitContext, value: unknown): value is string => isObjectId(value) && value.length === idLength(ctx);

/**
 * `'partial-clone-old-git'` when the clone is a partial clone (`extensions.partialClone`, or a `remote.*.promisor`
 * that is true) and git is older than 2.44.1: reading an old object could make git fetch it and run the user's ssh or
 * credential helper. M4 stays on from 2.41. Throws when git fails.
 */
export async function historySupport(ctx: GitContext): Promise<'ok' | Exclude<HistoryUnavailableReason, GitUnavailableReason>> {
  const differs = NO_LAZY_FETCH_FROM.findIndex((part, i) => ctx.version[i] !== part);
  if (differs === -1 || ctx.version[differs]! > NO_LAZY_FETCH_FROM[differs]!) return 'ok';
  return (await partialClone(ctx)) ? 'partial-clone-old-git' : 'ok';
}

async function partialClone(ctx: GitContext): Promise<boolean> {
  // Exit code 1: not set. Only the repository's own config: git ignores `extensions.*` anywhere else.
  const extension = await history(ctx, ['config', '--local', '--get', 'extensions.partialClone']);
  if (extension.code === 0) return true;
  if (extension.code !== 1) throw new GitOutputError('config');
  const promisor = await history(ctx, ['config', '--null', '--type=bool', '--get-regexp', '^remote\\..+\\.promisor$']);
  if (promisor.code === 1) return false;
  if (promisor.code !== 0) throw new GitOutputError('config');
  // `--null`: each record is the key, LF, the value, NUL.
  return promisor.stdout
    .toString('utf8')
    .split('\0')
    .some((record) => record.endsWith('\ntrue'));
}

// ---- refs

const REF_FORMAT = '--format=%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(refname)';
const PEEL_FORMAT = '--batch-check=%(objectname) %(objecttype)';
const REF_PREFIXES: ReadonlyArray<readonly [string, RefKind]> = [
  ['refs/heads/', 'branch'],
  ['refs/remotes/', 'remote'],
  ['refs/tags/', 'tag'],
];

function refKind(name: string): RefKind | undefined {
  for (const [prefix, kind] of REF_PREFIXES) if (name.startsWith(prefix) && name.length > prefix.length) return kind;
  return undefined;
}

/** A ref name the container accepts: no control characters, at most `MAX_REF_CHARS` UTF-8 bytes. */
const sendableRef = (name: string): boolean => !CONTROL.test(name) && Buffer.byteLength(name, 'utf8') <= MAX_REF_CHARS;

interface FoundRef {
  name: string;
  kind: RefKind;
  commit?: string;
  /** A tag object that `for-each-ref` peeled to another tag (git 2.41, 2.43): peeled with `cat-file`. */
  peel?: string;
}

/**
 * Branches, remote-tracking refs (a symbolic one such as `refs/remotes/origin/HEAD` too) and tags whose end is a
 * commit, in `for-each-ref` order; tags are peeled to the commit, nested ones included. Refs that end at a tree or a
 * blob, and a ref without an object (a dangling symbolic ref), are left out. Past `MAX_REFS`, with a name over
 * `MAX_REF_CHARS` bytes, or past the output cap (the complete lines are kept), refs are left out and `truncated`.
 * `head`: HEAD's commit, and its branch unless detached; absent while HEAD has no commit. Throws when git fails.
 */
export async function readRefs(
  ctx: GitContext,
  limits: HistoryLimits = {},
): Promise<{ head?: { commit: string; ref?: string }; refs: GitRef[]; truncated: boolean }> {
  const list = await history(ctx, ['for-each-ref', REF_FORMAT, 'refs/heads', 'refs/remotes', 'refs/tags'], undefined, limits.maxBuffer);
  let truncated = false;
  let out = list.stdout;
  if (list.overflow) {
    // Ref names cannot hold a line feed: one record per line. Keep the complete ones.
    out = out.subarray(0, out.lastIndexOf(0x0a) + 1);
    truncated = true;
  } else if (list.code !== 0) {
    throw new GitOutputError('for-each-ref');
  }
  const text = out.toString('utf8');
  if (text !== '' && !text.endsWith('\n')) throw new GitOutputError('for-each-ref');
  const found: FoundRef[] = [];
  for (const line of text.split('\n').slice(0, -1)) {
    const fields = line.split('\0');
    if (fields.length !== 5) throw new GitOutputError('for-each-ref');
    const [object, type, peeled, peeledType, name] = fields;
    const kind = refKind(name);
    if (kind === undefined) continue;
    if (!sendableRef(name)) {
      truncated = true;
      continue;
    }
    if (!isId(ctx, object)) continue;
    if (type === 'commit') found.push({ name, kind, commit: object });
    else if (type === 'tag' && peeledType === 'commit' && isId(ctx, peeled)) found.push({ name, kind, commit: peeled });
    else if (type === 'tag' && peeledType === 'tag') found.push({ name, kind, peel: object });
    // Anything else ends at a tree or a blob.
  }
  await peelTags(ctx, found);

  const refs: GitRef[] = [];
  for (const ref of found) if (ref.commit !== undefined) refs.push({ name: ref.name, kind: ref.kind, commit: ref.commit });
  if (refs.length > MAX_REFS) {
    refs.length = MAX_REFS;
    truncated = true;
  }
  const head = await readHead(ctx);
  return head === undefined ? { refs, truncated } : { head, refs, truncated };
}

/** One `cat-file` for every tag `for-each-ref` left as a tag: `<tag>^{commit}`, or `<line> missing` (exit code 0). */
async function peelTags(ctx: GitContext, found: FoundRef[]): Promise<void> {
  const tags = found.filter((ref) => ref.peel !== undefined);
  if (tags.length === 0) return;
  const lines = tags.map((ref) => `${ref.peel}^{commit}`);
  const peel = await history(ctx, ['cat-file', PEEL_FORMAT], `${lines.join('\n')}\n`);
  if (peel.code !== 0) throw new GitOutputError('cat-file');
  const out = peel.stdout.toString('utf8').split('\n');
  if (out.length !== tags.length + 1 || out[tags.length] !== '') throw new GitOutputError('cat-file');
  tags.forEach((ref, k) => {
    // A tag that ends at a tree or a blob.
    if (out[k] === `${lines[k]} missing`) return;
    const match = /^([0-9a-f]+) ([a-z]+)$/.exec(out[k]);
    if (match === null || !isId(ctx, match[1])) throw new GitOutputError('cat-file');
    if (match[2] === 'commit') ref.commit = match[1];
  });
}

async function readHead(ctx: GitContext): Promise<{ commit: string; ref?: string } | undefined> {
  // Exit code 1: HEAD has no commit yet.
  const commit = await history(ctx, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (commit.code === 1) return undefined;
  const id = commit.stdout.toString('utf8');
  if (commit.code !== 0 || !id.endsWith('\n') || !isId(ctx, id.slice(0, -1))) throw new GitOutputError('rev-parse');
  // Exit code 1: detached.
  const symbolic = await history(ctx, ['symbolic-ref', '--quiet', 'HEAD']);
  if (symbolic.code === 1) return { commit: id.slice(0, -1) };
  const ref = symbolic.stdout.toString('utf8');
  if (symbolic.code !== 0 || !ref.endsWith('\n')) throw new GitOutputError('symbolic-ref');
  const name = ref.slice(0, -1);
  return name.startsWith('refs/') && sendableRef(name) ? { commit: id.slice(0, -1), ref: name } : { commit: id.slice(0, -1) };
}

// ---- commit lists

/**
 * One page of `rev-list` from `start`: `git log`'s selection for a path (history simplification), `--first-parent`
 * when asked (blame). Asks for one more than `count` to know `more`. Throws when git fails or an argument is not a
 * full id of this repository, a repo path or a page.
 */
export async function revList(
  ctx: GitContext,
  p: { start: string; path?: string; skip: number; count: number; firstParent: boolean },
): Promise<{ ids: string[]; more: boolean }> {
  const page = Number.isSafeInteger(p.skip) && p.skip >= 0 && Number.isSafeInteger(p.count) && p.count >= 1;
  if (!isId(ctx, p.start) || (p.path !== undefined && !isRepoPath(p.path)) || !page) throw new HistoryArgumentError();
  const args = ['rev-list', `--skip=${p.skip}`, `--max-count=${p.count + 1}`];
  if (p.firstParent) args.push('--first-parent');
  args.push('--end-of-options', p.start);
  if (p.path !== undefined) args.push('--', p.path);
  const list = await history(ctx, args);
  if (list.code !== 0) throw new GitOutputError('rev-list');
  const text = list.stdout.toString('utf8');
  if (text !== '' && !text.endsWith('\n')) throw new GitOutputError('rev-list');
  const ids = text.split('\n').slice(0, -1);
  if (!ids.every((id) => isId(ctx, id))) throw new GitOutputError('rev-list');
  return { ids: ids.slice(0, p.count), more: ids.length > p.count };
}

// ---- objects

/** Unique full ids of this repository's format, in order; anything else never reaches git. */
function queryIds(ctx: GitContext, ids: readonly string[]): string[] {
  return [...new Set(ids)].filter((id) => isId(ctx, id));
}

/** `cat-file --batch-check` (default format): type and size per id, or `missing`. */
async function checkObjects(ctx: GitContext, ids: readonly string[]): Promise<Map<string, { type: string; size: number } | 'missing'>> {
  const result = new Map<string, { type: string; size: number } | 'missing'>();
  if (ids.length === 0) return result;
  const check = await history(ctx, ['cat-file', '--batch-check'], `${ids.join('\n')}\n`);
  if (check.code !== 0) throw new GitOutputError('cat-file --batch-check');
  const lines = check.stdout.toString('utf8').split('\n');
  if (lines.length !== ids.length + 1 || lines[ids.length] !== '') throw new GitOutputError('cat-file --batch-check');
  ids.forEach((id, k) => {
    if (lines[k] === `${id} missing`) {
      result.set(id, 'missing');
      return;
    }
    const match = /^([0-9a-f]+) ([a-z]+) (\d+)$/.exec(lines[k]);
    if (match === null || match[1] !== id) throw new GitOutputError('cat-file --batch-check');
    result.set(id, { type: match[2], size: Number(match[3]) });
  });
  return result;
}

/** Which of `ids` are objects in the repository (a shallow clone's boundary parent is not). Throws when git fails. */
export async function existing(ctx: GitContext, ids: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const [id, info] of await checkObjects(ctx, queryIds(ctx, ids))) if (info !== 'missing') found.add(id);
  return found;
}

/**
 * Commit objects by full id, parsed here (`parseCommitObject`). Every id given is a key, in order: trees, blobs, tags,
 * unknown ids, anything that is not a full id of this repository, a commit object that does not parse, and one
 * whose output alone would pass `HISTORY_MAX_BUFFER` are `missing`. Throws when git fails or its output does not
 * frame exactly.
 */
export async function readCommits(ctx: GitContext, ids: readonly string[]): Promise<Map<string, CommitInfo | 'missing'>> {
  const result = new Map<string, CommitInfo | 'missing'>();
  for (const id of ids) result.set(id, 'missing');
  const wanted: Array<{ id: string; size: number }> = [];
  for (const [id, info] of await checkObjects(ctx, queryIds(ctx, ids))) {
    if (info !== 'missing' && info.type === 'commit' && info.size + BATCH_OVERHEAD <= HISTORY_MAX_BUFFER) wanted.push({ id, size: info.size });
  }
  // Groups whose output fits the cap.
  let group: Array<{ id: string; size: number }> = [];
  let bytes = 0;
  for (const item of wanted) {
    if (group.length > 0 && bytes + item.size + BATCH_OVERHEAD > HISTORY_MAX_BUFFER) {
      await readCommitBatch(ctx, group, result);
      group = [];
      bytes = 0;
    }
    group.push(item);
    bytes += item.size + BATCH_OVERHEAD;
  }
  if (group.length > 0) await readCommitBatch(ctx, group, result);
  return result;
}

async function readCommitBatch(ctx: GitContext, wanted: Array<{ id: string; size: number }>, result: Map<string, CommitInfo | 'missing'>): Promise<void> {
  const read = await history(ctx, ['cat-file', '--batch'], `${wanted.map((w) => w.id).join('\n')}\n`);
  if (read.code !== 0) throw new GitOutputError('cat-file --batch');
  const out = read.stdout;
  let pos = 0;
  for (const { id, size } of wanted) {
    // `<id> commit <size>` LF, then exactly <size> bytes and one LF; a `<id> missing` line has no body.
    const newline = out.indexOf(0x0a, pos);
    if (newline < 0) throw new GitOutputError('cat-file --batch');
    const header = out.toString('latin1', pos, newline);
    pos = newline + 1;
    if (header === `${id} missing`) continue;
    if (header !== `${id} commit ${size}` || pos + size >= out.length || out[pos + size] !== 0x0a) throw new GitOutputError('cat-file --batch');
    result.set(id, parseCommitObject(id, out.subarray(pos, pos + size)) ?? 'missing');
    pos += size + 1;
  }
  if (pos !== out.length) throw new GitOutputError('cat-file --batch');
}

/** `text` cut to at most `maxBytes` UTF-8 bytes on a character boundary. */
function cutUtf8(text: string, maxBytes: number): { text: string; cut: boolean } {
  // One UTF-16 unit is at most 3 UTF-8 bytes.
  if (text.length * 3 <= maxBytes) return { text, cut: false };
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, cut: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: bytes.toString('utf8', 0, end), cut: true };
}

/**
 * git's `split_ident_line`: after the last `>`, optional spaces, unsigned digits, optional spaces, a sign and digits;
 * anything after that is ignored. A sign before the time, or a missing time or zone, reads as no date.
 */
const IDENT_DATE = /^[ \t\r]*(\d+)[ \t\r]*([+-])(\d+)/;

/**
 * `Name <email> <epoch> <+hhmm>`, read as git reads an ident (`split_ident_line`): the name before the first `<`
 * without trailing spaces, the email up to the next `>`, the date after the last `>`. A date git does not read, or a
 * time that is not a safe integer, shows as the epoch at `+0000`; a zone is written as git prints it (`+01` is
 * `+0001`, `-0000` is `+0000`), and one past four digits shows as `+0000`. No `<…>` is broken.
 */
function parsePerson(value: string): GitPerson | undefined {
  const lt = value.indexOf('<');
  const gt = lt < 0 ? -1 : value.indexOf('>', lt + 1);
  if (gt < 0) return undefined;
  const name = cutUtf8(value.slice(0, lt).replace(/[ \t\r]+$/, ''), MAX_PERSON_CHARS).text;
  const email = cutUtf8(value.slice(lt + 1, gt), MAX_PERSON_CHARS).text;
  const date = IDENT_DATE.exec(value.slice(value.lastIndexOf('>') + 1));
  const time = date === null ? NaN : Number(date[1]);
  if (date === null || !Number.isSafeInteger(time)) return { name, email, time: 0, tz: '+0000' };
  const zone = Number(date[3]);
  // git reads the zone as a number: zero prints as `+0000` whatever its sign.
  const sign = zone === 0 ? '+' : date[2];
  return { name, email, time, tz: zone <= 9999 ? `${sign}${String(zone).padStart(4, '0')}` : '+0000' };
}

/**
 * A raw commit object (design 5.2 "커밋 객체 구문 분석"). Headers run to the first blank line: `tree` first, then the
 * `parent` lines (the first `MAX_PARENTS` kept), then `author` and `committer` (the first of each). A line that
 * starts with a space continues the header before it and is dropped with it (`gpgsig`, `mergetag`); other headers,
 * `encoding` included, are dropped. The message reads as UTF-8 whatever `encoding` says (bytes that do not read
 * become U+FFFD; NUL stays): the subject is its first line, the body the rest without the blank lines around it.
 * Both are cut at their caps (`messageTruncated`). `undefined` when the headers are broken. Pure.
 */
export function parseCommitObject(id: string, raw: Buffer): CommitInfo | undefined {
  if (!isObjectId(id)) return undefined;
  const blank = raw.indexOf('\n\n');
  const lines = raw.toString('utf8', 0, blank < 0 ? raw.length : blank).split('\n');
  const tree = /^tree ([0-9a-f]+)$/.exec(lines[0]);
  if (tree === null || tree[1].length !== id.length) return undefined;
  let k = 1;
  const parents: string[] = [];
  for (; k < lines.length && lines[k].startsWith('parent '); k++) {
    const parent = lines[k].slice('parent '.length);
    if (!isObjectId(parent) || parent.length !== id.length) return undefined;
    if (parents.length < MAX_PARENTS) parents.push(parent);
  }
  let author: GitPerson | undefined;
  let committer: GitPerson | undefined;
  for (; k < lines.length; k++) {
    const line = lines[k];
    if (line.startsWith(' ')) continue;
    const space = line.indexOf(' ');
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? '' : line.slice(space + 1);
    if (key === 'tree' || key === 'parent') return undefined;
    if (key === 'author' && author === undefined) {
      author = parsePerson(value);
      if (author === undefined) return undefined;
    } else if (key === 'committer' && committer === undefined) {
      committer = parsePerson(value);
      if (committer === undefined) return undefined;
    }
  }
  if (author === undefined || committer === undefined) return undefined;

  const message = blank < 0 ? '' : raw.toString('utf8', blank + 2);
  const newline = message.indexOf('\n');
  const subjectText = newline < 0 ? message : message.slice(0, newline);
  let start = newline < 0 ? message.length : newline + 1;
  while (start < message.length && message[start] === '\n') start++;
  let end = message.length;
  while (end > start && message[end - 1] === '\n') end--;
  const subject = cutUtf8(subjectText, MAX_SUBJECT_CHARS);
  const body = cutUtf8(message.slice(start, end), MAX_BODY_CHARS);
  return { id, parents, author, committer, subject: subject.text, body: body.text, messageTruncated: subject.cut || body.cut };
}

// ---- changed entries (Task 4)

const DIFF_TREE_FLAGS = ['-r', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv'];
/** `:<old mode> <new mode> <old id> <new id> <status>[score]`; the path is the next NUL-ended token. */
const RAW_META = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])(\d*)$/;
const isRegularMode = (mode: string): boolean => mode === '100644' || mode === '100755';
const isZeroId = (id: string): boolean => /^0+$/.test(id);

/** One commit's part of `diff-tree` output; `commit` is absent in the two-tree form, which has no header. */
export interface RawDiffRecord {
  commit?: string;
  entries: ChangeEntry[];
  /** Rows not passed: neither side a regular file (submodule, symlink), a path that is not a repo path, an odd status. */
  skipped: number;
  /** Entries were left out past the entry cap, or the output was cut in or before this record. */
  truncated: boolean;
}

/** A raw row as a change entry, or `undefined` when it is not passed (design 5.2 "바뀐 항목"). */
function toEntry(meta: RegExpExecArray, path: string): ChangeEntry | undefined {
  if (!isRepoPath(path)) return undefined;
  const [, oldMode, newMode, oldSha, newSha, status] = meta;
  // An all-zero id is "none"; only regular files (100644, 100755) have an id the container may read.
  const oldId = isRegularMode(oldMode) && !isZeroId(oldSha) ? oldSha : undefined;
  const newId = isRegularMode(newMode) && !isZeroId(newSha) ? newSha : undefined;
  switch (status) {
    case 'A':
      return newId !== undefined && oldId === undefined ? { path, status, newId } : undefined;
    case 'D':
      return oldId !== undefined && newId === undefined ? { path, status, oldId } : undefined;
    case 'M':
      return oldId !== undefined && newId !== undefined ? { path, status, oldId, newId } : undefined;
    case 'T':
      // A type change keeps only its regular-file side; between two non-regular kinds it is not passed.
      if (oldId !== undefined && newId === undefined) return { path, status, oldId };
      if (newId !== undefined && oldId === undefined) return { path, status, newId };
      return undefined;
    default:
      return undefined;
  }
}

/**
 * `diff-tree -r --raw -z` output: with `--stdin`, a NUL-ended commit id per input line, then its rows; in the two-tree
 * form, rows only. Tokens alternate strictly (a row, then its path), so a path that looks like an id is still a path.
 * At most `maxEntries` entries in all (default `MAX_GIT_ENTRIES`); later ones are left out and their record is
 * `truncated`. `cut`: git stopped at the output cap, so only complete rows count, and the result is `truncated`; so is
 * the last record, unless git stopped inside the next commit's header (that record is whole; the records after it are
 * missing). Throws when the output does not frame. Pure.
 */
export function parseRawDiff(
  out: Buffer,
  idLength: number,
  opts: { maxEntries?: number; cut?: boolean } = {},
): { records: RawDiffRecord[]; truncated: boolean } {
  const maxEntries = opts.maxEntries ?? MAX_GIT_ENTRIES;
  const cut = opts.cut === true;
  const data = cut ? out.subarray(0, out.lastIndexOf(0) + 1) : out;
  if (!cut && data.length > 0 && data[data.length - 1] !== 0) throw new GitOutputError('diff-tree');
  const tokens = data.length === 0 ? [] : data.toString('utf8', 0, data.length - 1).split('\0');
  const isHeader = (token: string) => token.length === idLength && /^[0-9a-f]+$/.test(token);
  const records: RawDiffRecord[] = [];
  let current: RawDiffRecord | undefined;
  let total = 0;
  let truncated = false;
  let pathCut = false;
  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k];
    if (!token.startsWith(':')) {
      if (!isHeader(token)) throw new GitOutputError('diff-tree');
      current = { commit: token, entries: [], skipped: 0, truncated: false };
      records.push(current);
      continue;
    }
    const meta = RAW_META.exec(token);
    if (meta === null || meta[3].length !== idLength || meta[4].length !== idLength) throw new GitOutputError('diff-tree');
    if (k + 1 === tokens.length) {
      // A row whose path was cut off.
      if (cut) {
        pathCut = true;
        break;
      }
      throw new GitOutputError('diff-tree');
    }
    const path = tokens[++k];
    if (current === undefined) {
      current = { entries: [], skipped: 0, truncated: false };
      records.push(current);
    }
    const entry = toEntry(meta, path);
    if (entry === undefined) {
      current.skipped++;
    } else if (total >= maxEntries) {
      current.truncated = true;
      truncated = true;
    } else {
      current.entries.push(entry);
      total++;
    }
  }
  if (cut) {
    truncated = true;
    // What git was writing when it stopped: a path or a row (the record lost rows), or the next commit's header (the
    // record is whole). Right after a NUL it could be either.
    const tail = out.subarray(data.length);
    const inNextHeader = !pathCut && tail.length > 0 && tail[0] !== 0x3a;
    if (current !== undefined && !inNextHeader) current.truncated = true;
  }
  return { records, truncated };
}

export interface DiffLimits extends HistoryLimits {
  /** Entries in all (default `MAX_GIT_ENTRIES`). */
  maxEntries?: number;
}

/**
 * The changes of several commits in ONE `diff-tree --stdin`: each against `parent` (its first parent), or, without
 * one, a root commit against the empty tree (`--root`; a `<root> <empty tree>` line would end the batch). A shallow
 * boundary commit must not be given: with its missing parent the whole batch fails, alone it would compare with the
 * empty tree. `path`: that path's change only (blame). Every commit is a key; a commit the output cap cut off has
 * no entries and is `truncated`. Throws when git fails (a missing parent too) or an argument is not a full id of this
 * repository or a repo path.
 */
export async function diffCommits(
  ctx: GitContext,
  pairs: ReadonlyArray<{ commit: string; parent?: string }>,
  path?: string,
  limits: DiffLimits = {},
): Promise<Map<string, { entries: ChangeEntry[]; skipped: number; truncated: boolean }>> {
  const result = new Map<string, { entries: ChangeEntry[]; skipped: number; truncated: boolean }>();
  if (pairs.length === 0) return result;
  const commits = new Set(pairs.map((pair) => pair.commit));
  const ok = commits.size === pairs.length && pairs.every((pair) => isId(ctx, pair.commit) && (pair.parent === undefined || isId(ctx, pair.parent)));
  if (!ok || (path !== undefined && !isRepoPath(path))) throw new HistoryArgumentError();
  const input = pairs.map((pair) => (pair.parent === undefined ? pair.commit : `${pair.commit} ${pair.parent}`)).join('\n');
  const args = ['diff-tree', '--stdin', ...DIFF_TREE_FLAGS, '--root', '--always'];
  if (path !== undefined) args.push('--', path);
  const run = await history(ctx, args, `${input}\n`, limits.maxBuffer);
  if (!run.overflow && run.code !== 0) throw new GitOutputError('diff-tree');
  const parsed = parseRawDiff(run.stdout, idLength(ctx), { maxEntries: limits.maxEntries, cut: run.overflow });
  // `--always`: one record per input line, in order.
  if (parsed.records.length > pairs.length || (!run.overflow && parsed.records.length !== pairs.length)) throw new GitOutputError('diff-tree');
  pairs.forEach((pair, k) => {
    const record = parsed.records[k];
    if (record === undefined) {
      result.set(pair.commit, { entries: [], skipped: 0, truncated: true });
      return;
    }
    if (record.commit !== pair.commit) throw new GitOutputError('diff-tree');
    result.set(pair.commit, { entries: record.entries, skipped: record.skipped, truncated: record.truncated });
  });
  return result;
}

/** The changes from `oldCommit` to `newCommit` (two-tree form). Throws when git fails or an argument is not a full id. */
export async function diffTwo(
  ctx: GitContext,
  oldCommit: string,
  newCommit: string,
  limits: DiffLimits = {},
): Promise<{ entries: ChangeEntry[]; skipped: number; truncated: boolean }> {
  if (!isId(ctx, oldCommit) || !isId(ctx, newCommit)) throw new HistoryArgumentError();
  const run = await history(ctx, ['diff-tree', ...DIFF_TREE_FLAGS, '--end-of-options', oldCommit, newCommit], undefined, limits.maxBuffer);
  if (!run.overflow && run.code !== 0) throw new GitOutputError('diff-tree');
  const parsed = parseRawDiff(run.stdout, idLength(ctx), { maxEntries: limits.maxEntries, cut: run.overflow });
  if (parsed.records.length > 1 || parsed.records.some((record) => record.commit !== undefined)) throw new GitOutputError('diff-tree');
  const record = parsed.records[0];
  if (record === undefined) return { entries: [], skipped: 0, truncated: parsed.truncated };
  return { entries: record.entries, skipped: record.skipped, truncated: record.truncated || parsed.truncated };
}

/**
 * `merge-base --all`: the merge bases of two commits; `[]` when they have none (exit code 1). Throws for anything else
 * (a missing object exits 128) or when an argument is not a full id.
 */
export async function mergeBases(ctx: GitContext, a: string, b: string): Promise<string[]> {
  if (!isId(ctx, a) || !isId(ctx, b)) throw new HistoryArgumentError();
  const run = await history(ctx, ['merge-base', '--all', '--end-of-options', a, b]);
  if (run.code === 1) return [];
  const text = run.stdout.toString('utf8');
  if (run.code !== 0 || !text.endsWith('\n')) throw new GitOutputError('merge-base');
  const ids = text.split('\n').slice(0, -1);
  if (ids.length === 0 || !ids.every((id) => isId(ctx, id))) throw new GitOutputError('merge-base');
  return ids;
}
