/*
 * The host side of the M9 history commands in one container window (design 5.3, 5.4, 5.9): ref list, commit list,
 * a commit's changes and two-commit comparison, answered from host git. No `vscode`: the container window wires it
 * to `host-history.ts`, the commands and the log.
 *
 * Trust: the container runs untrusted code, and any extension in it can call the UI commands (M4 L5). So:
 * - A commit id argument must be one this session handed out (`IssuedIds`): a ref's or HEAD's commit, a returned
 *   commit or one of its parents, a compared parent, a merge base. Anything else is `unknown-commit` without git, and
 *   one such id fails the whole request.
 * - Blob ids join the set `readObjects` may serve only from entries this loop returned, never from arguments.
 * - Paths in arguments are encrypted repo paths (`ext-protocol` checks the shape); they only filter.
 * - Git runs in `GitLoop.withGit`, the one slot `readObjects` uses, so history adds no git process or host memory
 *   beyond M4's bound.
 * - Log lines carry counts and reason codes and error names only: never a path, an id, a ref name or commit text.
 */
import {
  type ChangeEntry,
  type ChangesResult,
  type CommitChanges,
  type CommitInfo,
  type CompareResult,
  type HistoryFailure,
  type HistoryUnavailableReason,
  type LogResult,
  type RefsResult,
  parseChangesArgs,
  parseCompareArgs,
  parseLogArgs,
} from '@sbuild/ext-protocol';
import type { GitLoop } from './git-loop.js';
import type { GitContext } from './host-git.js';
import {
  HistoryArgumentError,
  type diffCommits,
  type diffTwo,
  type existing,
  type mergeBases,
  type readCommits,
  type readRefs,
  type revList,
} from './host-history.js';
import { safeErrorName } from './notices.js';

/** Blob ids handed out; past this the oldest go. More than one result adds (2 × `MAX_GIT_ENTRIES`, design 5.4). */
export const ISSUED_BLOBS_MAX = 65_536;
/** Commit ids handed out; past this the oldest go. More than the ref list cap and one page's commits and parents. */
export const ISSUED_COMMITS_MAX = 32_768;

/** Ids in the order they were (last) handed out; past `max`, the oldest is dropped. */
export class IssuedIds {
  readonly #max: number;
  // A Set iterates in insertion order: deleting and adding again makes an id the newest.
  readonly #ids = new Set<string>();

  constructor(max: number) {
    this.#max = max;
  }

  add(id: string): void {
    this.#ids.delete(id);
    this.#ids.add(id);
    if (this.#ids.size > this.#max) {
      const oldest = this.#ids.values().next();
      if (!oldest.done) this.#ids.delete(oldest.value);
    }
  }

  has(id: string): boolean {
    return this.#ids.has(id);
  }

  clear(): void {
    this.#ids.clear();
  }

  get size(): number {
    return this.#ids.size;
  }
}

export interface HistoryDeps {
  support(ctx: GitContext): Promise<'ok' | 'partial-clone-old-git'>;
  readRefs: typeof readRefs;
  revList: typeof revList;
  readCommits: typeof readCommits;
  existing: typeof existing;
  diffCommits: typeof diffCommits;
  diffTwo: typeof diffTwo;
  mergeBases: typeof mergeBases;
  log(line: string): void;
}

const NO_SESSION = { ok: false, reason: 'no-session' } as const;
const NOT_READY = { ok: false, reason: 'not-ready' } as const;
const BAD_ARGS = { ok: false, reason: 'bad-args' } as const;
const UNKNOWN_COMMIT = { ok: false, reason: 'unknown-commit' } as const;
const BUSY = { ok: false, reason: 'busy' } as const;
const FAILED = { ok: false, reason: 'failed' } as const;

/** The log line of a `not-ready` answer, also of the window before the loops run. */
export const notReadyLine = (name: string): string => `git history ${name}: not-ready`;

/** A request's answer, or the failure that ends it. Thrown inside `#run` to leave the git slot with that answer. */
class Answer {
  constructor(readonly failure: HistoryFailure) {}
}

export class HistoryLoop {
  readonly #git: GitLoop;
  readonly #deps: HistoryDeps;
  readonly #commits = new IssuedIds(ISSUED_COMMITS_MAX);
  readonly #blobs = new IssuedIds(ISSUED_BLOBS_MAX);
  /** `support` once per session; set only by a successful answer. */
  #support: 'ok' | 'partial-clone-old-git' | undefined;
  #disposed = false;

  constructor(git: GitLoop, deps: HistoryDeps) {
    this.#git = git;
    this.#deps = deps;
  }

  /** Whether `readObjects` may serve this blob: a history result of this session handed it out. */
  hasIssuedBlob(id: string): boolean {
    return !this.#disposed && this.#blobs.has(id);
  }

  /** The session ended: every issued id is forgotten, and every command, running or new, is `no-session`. */
  dispose(): void {
    this.#disposed = true;
    this.#commits.clear();
    this.#blobs.clear();
  }

  /**
   * Why no command is taken now: the session is over, or its first git state is still to come. Asked before the
   * arguments, since no id was handed out by then.
   */
  #refusal(name: string): HistoryFailure | undefined {
    if (this.#disposed) return NO_SESSION;
    if (!this.#git.starting) return undefined;
    this.#deps.log(notReadyLine(name));
    return NOT_READY;
  }

  /** `UI_GIT_HISTORY.refs`: takes no arguments. */
  async refs(_raw: unknown): Promise<RefsResult> {
    const refusal = this.#refusal('refs');
    if (refusal !== undefined) return refusal;
    return this.#run('refs', async (ctx) => {
      const found = await this.#deps.readRefs(ctx);
      return () => {
        if (found.head !== undefined) this.#commits.add(found.head.commit);
        for (const ref of found.refs) this.#commits.add(ref.commit);
        this.#deps.log(`git history refs: refs=${found.refs.length} head=${found.head !== undefined} truncated=${found.truncated}`);
        const result: RefsResult = { ok: true, refs: found.refs, truncated: found.truncated };
        return found.head === undefined ? result : { ...result, head: found.head };
      };
    });
  }

  /** `UI_GIT_HISTORY.log`: one page of commits from an issued commit. */
  async log(raw: unknown): Promise<LogResult> {
    const refusal = this.#refusal('log');
    if (refusal !== undefined) return refusal;
    const args = parseLogArgs(raw);
    if (args === undefined) return BAD_ARGS;
    if (!this.#commits.has(args.start)) return UNKNOWN_COMMIT;
    return this.#run('log', async (ctx) => {
      const page = await this.#deps.revList(ctx, args);
      this.#live();
      const read = await this.#deps.readCommits(ctx, page.ids);
      const list: CommitInfo[] = [];
      for (const id of page.ids) {
        const commit = read.get(id);
        // rev-list just listed it: a commit that does not read is a failure, not a gap in the page.
        if (commit === undefined || commit === 'missing') throw new Answer(FAILED);
        list.push(commit);
      }
      return () => {
        for (const commit of list) {
          this.#commits.add(commit.id);
          for (const parent of commit.parents) this.#commits.add(parent);
        }
        this.#deps.log(`git history log: commits=${list.length} more=${page.more}`);
        return { ok: true, commits: list, more: page.more };
      };
    });
  }

  /**
   * `UI_GIT_HISTORY.changes`: each commit against its first parent, a root against the empty tree, in one `diff-tree`.
   * A commit whose first parent is not in the repository (a shallow boundary) is answered `shallow`, without `parent`
   * or entries, and never compared.
   */
  async changes(raw: unknown): Promise<ChangesResult> {
    const refusal = this.#refusal('changes');
    if (refusal !== undefined) return refusal;
    const args = parseChangesArgs(raw);
    if (args === undefined) return BAD_ARGS;
    if (!args.commits.every((id) => this.#commits.has(id))) return UNKNOWN_COMMIT;
    return this.#run('changes', async (ctx) => {
      const read = await this.#deps.readCommits(ctx, args.commits);
      this.#live();
      const parents = new Map<string, string | undefined>();
      for (const id of args.commits) {
        const commit = read.get(id);
        // Issued, but no longer readable (pruned since).
        if (commit === undefined || commit === 'missing') throw new Answer(FAILED);
        parents.set(id, commit.parents[0]);
      }
      const firstParents = [...new Set([...parents.values()].filter((p): p is string => p !== undefined))];
      const present = firstParents.length === 0 ? new Set<string>() : await this.#deps.existing(ctx, firstParents);
      this.#live();
      const pairs: Array<{ commit: string; parent?: string }> = [];
      for (const [commit, parent] of parents) {
        if (parent === undefined) pairs.push({ commit });
        else if (present.has(parent)) pairs.push({ commit, parent });
      }
      const diffs = pairs.length === 0 ? new Map() : await this.#deps.diffCommits(ctx, pairs, args.path);
      const changes: CommitChanges[] = args.commits.map((commit) => {
        const parent = parents.get(commit);
        const shallow = parent !== undefined && !present.has(parent);
        const diff = shallow ? undefined : diffs.get(commit);
        if (!shallow && diff === undefined) throw new Answer(FAILED);
        const base = { commit, shallow, entries: diff?.entries ?? [], skipped: diff?.skipped ?? 0, truncated: diff?.truncated ?? false };
        // A shallow row names no parent (the protocol refuses one): only `shallow` says the parent is missing.
        return parent === undefined || shallow ? base : { ...base, parent };
      });
      return () => {
        let entries = 0;
        for (const change of changes) {
          if (change.parent !== undefined) this.#commits.add(change.parent);
          this.#issueBlobs(change.entries);
          entries += change.entries.length;
        }
        const shallow = changes.filter((c) => c.shallow).length;
        const truncated = changes.some((c) => c.truncated);
        this.#deps.log(`git history changes: commits=${changes.length} shallow=${shallow} entries=${entries} truncated=${truncated}`);
        return { ok: true, changes };
      };
    });
  }

  /**
   * `UI_GIT_HISTORY.compare`: `tips` compares `a` with `b`; `since-base` compares the first merge base with `b`.
   * Without a merge base there is nothing to compare: `bases: 'none'`, no entries (the plan's value).
   */
  async compare(raw: unknown): Promise<CompareResult> {
    const refusal = this.#refusal('compare');
    if (refusal !== undefined) return refusal;
    const args = parseCompareArgs(raw);
    if (args === undefined) return BAD_ARGS;
    if (!this.#commits.has(args.a) || !this.#commits.has(args.b)) return UNKNOWN_COMMIT;
    return this.#run('compare', async (ctx) => {
      if (args.mode === 'tips') {
        const diff = await this.#deps.diffTwo(ctx, args.a, args.b);
        return () => this.#compared(diff);
      }
      const bases = await this.#deps.mergeBases(ctx, args.a, args.b);
      this.#live();
      if (bases.length === 0) {
        return () => this.#compared({ entries: [], skipped: 0, truncated: false }, { bases: 'none' });
      }
      const base = bases[0];
      const diff = await this.#deps.diffTwo(ctx, base, args.b);
      return () => {
        for (const id of bases) this.#commits.add(id);
        return this.#compared(diff, { base, bases: bases.length === 1 ? 'one' : 'many' });
      };
    });
  }

  /** Between git calls of one command: once the session ended, no further git runs. */
  #live(): void {
    if (this.#disposed) throw new Answer(NO_SESSION);
  }

  #compared(
    diff: { entries: ChangeEntry[]; skipped: number; truncated: boolean },
    since?: { base?: string; bases: 'none' | 'one' | 'many' },
  ): CompareResult {
    this.#issueBlobs(diff.entries);
    this.#deps.log(`git history compare: bases=${since?.bases ?? 'tips'} entries=${diff.entries.length} truncated=${diff.truncated}`);
    return { ok: true, ...since, entries: diff.entries, skipped: diff.skipped, truncated: diff.truncated };
  }

  #issueBlobs(entries: readonly ChangeEntry[]): void {
    for (const entry of entries) {
      if (entry.oldId !== undefined) this.#blobs.add(entry.oldId);
      if (entry.newId !== undefined) this.#blobs.add(entry.newId);
    }
  }

  /**
   * Runs `work` in the git slot after the once-per-session support check. `work` reads git and returns a function
   * that issues ids and builds the answer; it runs only if the session is still on when git is done, so a result
   * that arrives after the end issues nothing.
   */
  async #run<R>(name: string, work: (ctx: GitContext) => Promise<() => R>): Promise<R | HistoryFailure> {
    if (this.#disposed) return NO_SESSION;
    let outcome: (() => R) | Answer | 'no-session' | 'not-ready' | 'busy' | { unavailable: HistoryUnavailableReason };
    try {
      outcome = await this.#git.withGit(async (ctx): Promise<(() => R) | Answer> => {
        if (this.#disposed) return new Answer(NO_SESSION);
        if (this.#support === undefined) {
          const support = await this.#deps.support(ctx);
          if (this.#disposed) return new Answer(NO_SESSION);
          this.#support = support;
        }
        if (this.#support !== 'ok') return new Answer({ ok: false, reason: 'unavailable', why: this.#support });
        try {
          return await work(ctx);
        } catch (err) {
          if (err instanceof Answer) return err;
          throw err;
        }
      });
    } catch (err) {
      if (this.#disposed) return NO_SESSION;
      if (err instanceof HistoryArgumentError) {
        this.#deps.log(`git history ${name}: refused arguments`);
        return BAD_ARGS;
      }
      this.#deps.log(`git history ${name}: failed: ${safeErrorName(err)}`);
      return FAILED;
    }
    if (this.#disposed || outcome === 'no-session') return NO_SESSION;
    if (outcome === 'not-ready') return NOT_READY;
    if (outcome === 'busy') {
      this.#deps.log(`git history ${name}: busy`);
      return BUSY;
    }
    if (outcome instanceof Answer) {
      if (outcome.failure.reason === 'unavailable') this.#deps.log(`git history ${name}: unavailable: ${outcome.failure.why}`);
      else if (outcome.failure.reason !== 'no-session') this.#deps.log(`git history ${name}: ${outcome.failure.reason}`);
      return outcome.failure;
    }
    if (typeof outcome !== 'function') {
      this.#deps.log(`git history ${name}: unavailable: ${outcome.unavailable}`);
      return { ok: false, reason: 'unavailable', why: outcome.unavailable };
    }
    return outcome();
  }
}
