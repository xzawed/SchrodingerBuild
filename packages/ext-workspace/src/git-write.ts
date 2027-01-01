/*
 * M11 in the container: staging, unstaging and committing through the UI extension's host git (design 5.7–5.9).
 * No editor API here; git-scm.ts wires the commands, the menus and the message box to it.
 *
 * The host receives the items' encrypted paths, the staged digest and the commit message only. Plaintext paths stay
 * in this extension: counts and codes go back as command results, and a notice naming one file shows in this
 * window only. The host announces what it did (its own refusals, failures and every commit); this side announces
 * only what stopped here, before or instead of a host call, so nothing is said twice.
 */
import {
  type CommitArgs,
  type CommitRefusal,
  type CommitResult,
  type GitOperation,
  MAX_COMMIT_MESSAGE_BYTES,
  MAX_WRITE_PATHS,
  type StageResult,
  type StagedRow,
  type UnstageResult,
  stagedDigest,
} from '@sbuild/ext-protocol';
import type { GitItem, GitModel, ItemGroup } from './git-model.js';
import type { EngineLike } from './session.js';

/**
 * How long the container waits for one host write, resolve marking included. The host answers within 120 s
 * (`WRITE_DEADLINE_MS` in `ext-ui`'s `host-git.ts`), with `still-running` when its git has not ended by then.
 */
export const GIT_WRITE_TIMEOUT_MS = 150_000;

/** What the writer asks of the UI extension: encrypted path groups, and the digest with the message. */
export interface GitWriteHost {
  stage(groups: string[][]): Promise<StageResult>;
  unstage(groups: string[][]): Promise<UnstageResult>;
  commit(args: CommitArgs): Promise<CommitResult>;
}

/** One row a command acts on: its plaintext path and its group. */
export interface WriteTarget {
  readonly plainRel: string;
  readonly group: ItemGroup;
}

export type WriteError = 'no-session' | 'busy' | 'operation' | 'still-running' | 'failed';
/** Counts are paths, as the host counts them: a rename pair is two. */
export type StageOutcome = { staged: number; failed: number; refused: number; unsettled: number; unsaved: number } | { error: WriteError };
export type UnstageOutcome = { unstaged: number; failed: number; refused: number } | { error: WriteError };
export type CommitOutcome =
  | { result: 'committed'; commit: string; detached: boolean }
  | { result: CommitRefusal | 'empty-message' | 'unreadable-staged' };

/** The shown state's values a commit is checked against (design 5.8): `GitModel.commitView`. */
export interface CommitView {
  readonly available: boolean;
  readonly operation: GitOperation;
  readonly truncated: boolean;
  readonly conflicts: number;
  readonly stagedRows: readonly StagedRow[];
  readonly stagedHidden: number;
}

// ---- notices (this window only) -------------------------------------------------------------

const BUSY_TEXT = '다른 git 쓰기가 진행 중입니다. 잠시 뒤 다시 하세요.';

/** The reason lines of a commit that stopped here; the host's own refusals are the host's to announce. */
export const COMMIT_LOCAL_TEXT = {
  'empty-message': '커밋 메시지를 쓰세요.',
  'bad-args': `커밋 메시지가 ${MAX_COMMIT_MESSAGE_BYTES / 1024} KiB를 넘거나 쓸 수 없는 글자(NUL)가 있습니다.`,
  'too-many': '변경이 많아 목록이 잘렸습니다. 호스트에서 커밋하세요.',
  conflicts: '해결하지 않은 충돌이 있습니다.',
  'nothing-staged': '스테이징된 변경이 없습니다.',
  operation: '호스트 git이 rebase, cherry-pick 또는 revert 중입니다. 호스트에서 마치세요.',
  busy: BUSY_TEXT,
  failed: '잠시 뒤 다시 하세요.',
} as const;

const commitLine = (reason: string): string => `SchrodingerBuild: 커밋하지 않았습니다. ${reason}`;

export function unreadableStagedText(count: number): string {
  return `이름을 풀지 못한 스테이징 항목 ${count}개가 있어 이 창에서 커밋하지 않습니다. 호스트에서 커밋하세요.`;
}

type Kind = 'stage' | 'unstage';
const VERB: Record<Kind, { not: string; failed: string }> = {
  stage: { not: '스테이징하지 않았습니다', failed: '스테이징하지 못했습니다' },
  unstage: { not: '스테이징에서 빼지 않았습니다', failed: '스테이징에서 빼지 못했습니다' },
};

function operationLine(kind: Kind): string {
  const what = kind === 'stage' ? 'rebase, cherry-pick 또는 revert' : '병합, rebase, cherry-pick 또는 revert';
  return `SchrodingerBuild: 호스트 git이 ${what} 중이라 ${VERB[kind].not}. 호스트에서 마치세요.`;
}

/** Paths that stopped here, by reason. A single path is named (this window only); more are counted. */
export function localLines(kind: Kind, stopped: { unsaved: string[]; unsettled: string[]; failed: string[]; refused: string[] }): string[] {
  const out: string[] = [];
  const line = (paths: string[], one: (p: string) => string, many: (n: number) => string) => {
    if (paths.length === 1) out.push(`SchrodingerBuild: ${one(paths[0] as string)}`);
    else if (paths.length > 1) out.push(`SchrodingerBuild: ${many(paths.length)}`);
  };
  const not = VERB[kind].not;
  line(stopped.unsaved, (p) => `${p}에 저장하지 않은 내용이 있어 ${not}.`, (n) => `저장하지 않은 내용이 있는 파일 ${n}개는 ${not}.`);
  line(stopped.unsettled, (p) => `${p}는 저장소에 아직 반영되지 않아 ${not}. 잠시 뒤 다시 하세요.`, (n) => `${n}개는 저장소에 아직 반영되지 않아 ${not}. 잠시 뒤 다시 하세요.`);
  line(stopped.failed, (p) => `${p}는 저장소 반영을 확인하지 못해 ${not}.`, (n) => `${n}개는 저장소 반영을 확인하지 못해 ${not}.`);
  if (kind === 'stage') line(stopped.refused, (p) => `${p}는 스테이징할 수 있는 목록 항목이 아니어서 건너뛰었습니다.`, (n) => `스테이징할 수 있는 목록 항목이 아닌 ${n}개는 건너뛰었습니다.`);
  else line(stopped.refused, (p) => `${p}는 스테이징된 변경 목록에 없어 건너뛰었습니다.`, (n) => `스테이징된 변경 목록에 없는 ${n}개는 건너뛰었습니다.`);
  return out;
}

// ---- the writer -----------------------------------------------------------------------------

/** One path of a row and what `settlePath` must answer for it to be staged (design 5.7, Bugbot). */
interface RowPath {
  readonly plainRel: string;
  readonly repoRel: string;
  readonly expect: 'file' | 'absent';
}

/** A row's paths, a rename pair's old one first: a deletion and a pair's old path must be gone, the rest files. */
function rowPaths(item: GitItem): RowPath[] {
  const own: RowPath = { plainRel: item.plainRel, repoRel: item.repoRel, expect: item.change === 'deleted' ? 'absent' : 'file' };
  const from = item.renamedFrom;
  return from === undefined ? [own] : [{ plainRel: from.plainRel, repoRel: from.repoRel, expect: 'absent' }, own];
}

const STAGEABLE: ReadonlySet<ItemGroup> = new Set(['changes', 'untracked']);
const UNSTAGEABLE: ReadonlySet<ItemGroup> = new Set(['staged']);
const isOther = (operation: GitOperation): boolean => operation !== 'none' && operation !== 'merge';

/**
 * One editing session's writes. One at a time (`busy`); `clear` at `WS.stop` ends the session's writes: a step not yet
 * taken is not taken, and an answer that comes later is dropped without a notice.
 */
export class GitWriter {
  private writing = false;
  private generation = 0;

  constructor(
    private readonly model: () => GitModel | undefined,
    private readonly engine: Pick<EngineLike, 'settlePath'>,
    private readonly host: GitWriteHost,
    private readonly notify: (line: string) => void = () => {},
  ) {}

  /** At `WS.stop`. */
  clear(): void {
    this.generation++;
  }

  /**
   * Saves every path's open editor (`save`), settles each saved path in the engine's queue, then sends what is
   * settled in one host call (design 5.7). A row whose path fails a step is not sent; a pair goes or stays whole.
   * A path that must be absent (a deletion, a pair's old path) is never saved, which would write it back: a dirty
   * editor of it (`dirty`) keeps the row back as unsaved.
   */
  stage(
    targets: readonly WriteTarget[],
    save: (plainRel: string) => Promise<boolean>,
    dirty: (plainRel: string) => boolean = () => false,
  ): Promise<StageOutcome> {
    return this.exclusive<StageOutcome>('stage', async (live, m) => {
      const view = m.commitView();
      if (!view.available) return this.fail('stage', 'failed');
      if (isOther(view.operation)) return this.fail('stage', 'operation');
      const stopped = { unsaved: [] as string[], unsettled: [] as string[], failed: [] as string[], refused: [] as string[] };
      const rows: RowPath[][] = [];
      for (const target of actedOn(targets, STAGEABLE)) {
        const item = STAGEABLE.has(target.group) ? m.itemFor(target.plainRel, [target.group]) : undefined;
        if (item === undefined) stopped.refused.push(target.plainRel);
        else rows.push(rowPaths(item));
      }
      // 1. Save: a path not saved keeps its row back. A session that ended stops at the next path, not the next row.
      const saved: RowPath[][] = [];
      for (const paths of rows) {
        let ok = true;
        for (const p of paths) {
          if (p.expect === 'absent' ? isDirty(dirty, p.plainRel) : !(await saveOne(save, p.plainRel))) ok = false;
          if (!live()) return { error: 'no-session' };
        }
        if (ok) saved.push(paths);
        else stopped.unsaved.push(...paths.map((p) => p.plainRel));
      }
      // 2. Settle in the engine's queue, without deleting anything: each path must be what the row says.
      const groups: string[][] = [];
      for (const paths of saved) {
        let worst: 'ok' | 'unsettled' | 'failed' = 'ok';
        for (const p of paths) {
          const outcome = await this.settle(p);
          if (!live()) return { error: 'no-session' };
          if (outcome === 'failed') worst = 'failed';
          else if (outcome !== p.expect && worst === 'ok') worst = 'unsettled';
        }
        if (worst === 'ok') groups.push(paths.map((p) => p.repoRel));
        else stopped[worst].push(...paths.map((p) => p.plainRel));
      }
      for (const line of localLines('stage', stopped)) this.notify(line);
      const local = { refused: stopped.refused.length, unsettled: stopped.unsettled.length, unsaved: stopped.unsaved.length, failed: stopped.failed.length };
      if (groups.length === 0) return { staged: 0, failed: local.failed, refused: local.refused, unsettled: local.unsettled, unsaved: local.unsaved };
      if (groups.flat().length > MAX_WRITE_PATHS) return this.fail('stage', 'failed');
      // 3. One host call.
      const answer = readCounts(await call(() => this.host.stage(groups)), 'staged');
      if (!live()) return { error: 'no-session' };
      if ('error' in answer) return this.hostError('stage', answer);
      return { staged: answer.done, failed: answer.failed + local.failed, refused: answer.refused + local.refused, unsettled: local.unsettled, unsaved: local.unsaved };
    });
  }

  /** Unstaging leaves the workspace alone: no save, no settle (design 5.7). Refused during any operation. */
  unstage(targets: readonly WriteTarget[]): Promise<UnstageOutcome> {
    return this.exclusive<UnstageOutcome>('unstage', async (live, m) => {
      const view = m.commitView();
      if (!view.available) return this.fail('unstage', 'failed');
      if (view.operation !== 'none') return this.fail('unstage', 'operation');
      const refused: string[] = [];
      const groups: string[][] = [];
      for (const target of actedOn(targets, UNSTAGEABLE)) {
        const item = target.group === 'staged' ? m.itemFor(target.plainRel, ['staged']) : undefined;
        if (item === undefined) refused.push(target.plainRel);
        else groups.push(rowPaths(item).map((p) => p.repoRel));
      }
      for (const line of localLines('unstage', { unsaved: [], unsettled: [], failed: [], refused })) this.notify(line);
      if (groups.length === 0) return { unstaged: 0, failed: 0, refused: refused.length };
      if (groups.flat().length > MAX_WRITE_PATHS) return this.fail('unstage', 'failed');
      const answer = readCounts(await call(() => this.host.unstage(groups)), 'unstaged');
      if (!live()) return { error: 'no-session' };
      if ('error' in answer) return this.hostError('unstage', answer);
      return { unstaged: answer.done, failed: answer.failed, refused: answer.refused + refused.length };
    });
  }

  /**
   * Checks the shown state (design 5.8), then sends its staged rows' digest with the message. During a merge an
   * empty message is sent as empty (git's own merge message) and nothing staged is fine.
   */
  async commit(message: string): Promise<CommitOutcome> {
    const outcome = await this.exclusive<CommitOutcome | { error: WriteError }>('commit', async (live, m) => {
      const view = m.commitView();
      const local = localCommitRefusal(view, message);
      if (local !== undefined) {
        this.notify(commitLine(local === 'unreadable-staged' ? unreadableStagedText(view.stagedHidden) : COMMIT_LOCAL_TEXT[local]));
        return { result: local };
      }
      const blank = message.trim() === '';
      const args: CommitArgs = { message: view.operation === 'merge' && blank ? '' : message, digest: stagedDigest(view.stagedRows) };
      const answer = readCommit(await call(() => this.host.commit(args)));
      if (!live()) return { result: 'no-session' };
      // The host announces every commit that passed its argument check; a busy or bad-args answer from that check is
      // not announced there (git-loop.ts `commit`), so it is here. The one bad-args it does announce (a merge concluded
      // on the host meanwhile) is then told twice, a rare case.
      if (answer.result === 'busy') this.notify(commitLine(COMMIT_LOCAL_TEXT.busy));
      else if (answer.result === 'failed' && answer.unreadable === true) this.notify(commitLine(COMMIT_LOCAL_TEXT.failed));
      else if (answer.result === 'bad-args') this.notify(commitLine(COMMIT_LOCAL_TEXT.failed));
      return answer.result === 'committed' ? answer : { result: answer.result };
    });
    if (!('error' in outcome)) return outcome;
    if (outcome.error === 'busy') this.notify(commitLine(COMMIT_LOCAL_TEXT.busy));
    else if (outcome.error === 'failed') this.notify(commitLine(COMMIT_LOCAL_TEXT.failed));
    return { result: outcome.error === 'busy' ? 'busy' : outcome.error === 'no-session' ? 'no-session' : 'failed' };
  }

  // ---- internals ----------------------------------------------------------------------------

  private async exclusive<R>(kind: Kind | 'commit', run: (live: () => boolean, m: GitModel) => Promise<R>): Promise<R | { error: WriteError }> {
    const m = this.model();
    if (m === undefined) return { error: 'no-session' };
    if (this.writing) {
      if (kind !== 'commit') this.notify(`SchrodingerBuild: ${BUSY_TEXT}`);
      return { error: 'busy' };
    }
    this.writing = true;
    const generation = this.generation;
    const live = () => generation === this.generation && this.model() === m;
    try {
      return await run(live, m);
    } catch {
      if (!live()) return { error: 'no-session' };
      if (kind !== 'commit') this.notify(`SchrodingerBuild: ${VERB[kind].failed}.`);
      return { error: 'failed' };
    } finally {
      this.writing = false;
    }
  }

  /** A stage or unstage that stopped here as a whole: said here. */
  private fail(kind: Kind, error: 'operation' | 'failed'): { error: WriteError } {
    this.notify(error === 'operation' ? operationLine(kind) : `SchrodingerBuild: ${VERB[kind].failed}.`);
    return { error };
  }

  /** A host refusal: operation, still-running and failed are the host's to announce; busy and the rest are said here. */
  private hostError(kind: Kind, answer: { error: string; unreadable?: true }): { error: WriteError } {
    if (answer.error === 'no-session') return { error: 'no-session' };
    if (answer.error === 'operation' || answer.error === 'still-running') return { error: answer.error };
    if (answer.error === 'busy') {
      this.notify(`SchrodingerBuild: ${BUSY_TEXT}`);
      return { error: 'busy' };
    }
    if (answer.error !== 'failed' || answer.unreadable === true) this.notify(`SchrodingerBuild: ${VERB[kind].failed}.`);
    return { error: 'failed' };
  }

  private async settle(p: RowPath): Promise<'file' | 'absent' | 'unsettled' | 'failed'> {
    try {
      const outcome = await this.engine.settlePath({ plainRel: p.plainRel, repoRel: p.repoRel });
      return outcome === 'file' || outcome === 'absent' || outcome === 'unsettled' ? outcome : 'failed';
    } catch {
      return 'failed';
    }
  }
}

type LocalRefusal = Exclude<keyof typeof COMMIT_LOCAL_TEXT, 'busy'> | 'unreadable-staged';

/** The local refusals of a commit, in the design's order (5.8); undefined when the host is to be asked. */
function localCommitRefusal(view: CommitView, message: string): LocalRefusal | undefined {
  if (!view.available) return 'failed';
  if (view.truncated) return 'too-many';
  if (isOther(view.operation)) return 'operation';
  if (view.conflicts > 0) return 'conflicts';
  if (view.stagedHidden > 0) return 'unreadable-staged';
  const merge = view.operation === 'merge';
  if (view.stagedRows.length === 0 && !merge) return 'nothing-staged';
  if (message.includes('\0') || Buffer.byteLength(message, 'utf8') > MAX_COMMIT_MESSAGE_BYTES) return 'bad-args';
  if (message.trim() === '' && !merge) return 'empty-message';
  return undefined;
}

/**
 * Each (group, path) once, in the order given. A row of another group whose path also has a row this command acts on
 * is dropped without a count: selecting both rows of a file staged and changed again stages (or unstages) it once,
 * and the other row is no skip to report (Grok).
 */
function actedOn(targets: readonly WriteTarget[], groups: ReadonlySet<ItemGroup>): WriteTarget[] {
  const covered = new Set(targets.filter((target) => groups.has(target.group)).map((target) => target.plainRel));
  const seen = new Set<string>();
  const out: WriteTarget[] = [];
  for (const target of targets) {
    if (!groups.has(target.group) && covered.has(target.plainRel)) continue;
    const key = `${target.group}\u0000${target.plainRel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}

function isDirty(dirty: (plainRel: string) => boolean, plainRel: string): boolean {
  try {
    return dirty(plainRel);
  } catch {
    // Unknown: as if dirty, so nothing that may hold unsaved text is staged as gone.
    return true;
  }
}

async function saveOne(save: (plainRel: string) => Promise<boolean>, plainRel: string): Promise<boolean> {
  try {
    return (await save(plainRel)) === true;
  } catch {
    return false;
  }
}

/** A host call: a throw or a rejection reads as an answer this side could not read. */
async function call(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch {
    return undefined;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: Record<string, unknown>, key: string): unknown => (Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const WRITE_REFUSALS: readonly string[] = ['no-session', 'bad-args', 'busy', 'operation', 'still-running', 'failed'];
const COMMIT_REFUSALS: readonly string[] = [
  'no-session',
  'bad-args',
  'busy',
  'too-many',
  'operation',
  'conflicts',
  'hidden',
  'nothing-staged',
  'changed',
  'no-identity',
  'signing',
  'still-running',
  'failed',
];
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A stage or unstage answer by its own fields; anything else is an unreadable failure. */
function readCounts(result: unknown, done: 'staged' | 'unstaged'): { done: number; failed: number; refused: number } | { error: string; unreadable?: true } {
  if (!isRecord(result)) return { error: 'failed', unreadable: true };
  const ok = own(result, 'ok');
  if (ok === true) {
    const n = own(result, done);
    const failed = own(result, 'failed');
    const refused = own(result, 'refused');
    if (isCount(n) && isCount(failed) && isCount(refused)) return { done: n, failed, refused };
    return { error: 'failed', unreadable: true };
  }
  const reason = own(result, 'reason');
  return ok === false && typeof reason === 'string' && WRITE_REFUSALS.includes(reason) ? { error: reason } : { error: 'failed', unreadable: true };
}

function readCommit(
  result: unknown,
): { result: 'committed'; commit: string; detached: boolean } | { result: CommitRefusal; unreadable?: true } {
  if (!isRecord(result)) return { result: 'failed', unreadable: true };
  const ok = own(result, 'ok');
  if (ok === true) {
    const commit = own(result, 'commit');
    const detached = own(result, 'detached');
    if (typeof commit === 'string' && COMMIT_ID.test(commit) && typeof detached === 'boolean') return { result: 'committed', commit, detached };
    return { result: 'failed', unreadable: true };
  }
  const reason = own(result, 'reason');
  return ok === false && typeof reason === 'string' && COMMIT_REFUSALS.includes(reason) ? { result: reason as CommitRefusal } : { result: 'failed', unreadable: true };
}
