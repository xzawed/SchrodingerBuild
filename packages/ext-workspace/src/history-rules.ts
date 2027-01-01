/*
 * The history view's decisions (M9 design 5.5, 5.6 "표시", 5.9), without the editor API: tree item ids, labels and
 * titles, the history document's text, blame runs and labels, error texts and the counts-only summary.
 *
 * Plaintext paths, commit subjects and author names appear in these texts. They are shown only in this extension's
 * own (container) window and are never logged nor returned to the UI extension; `historySummary` returns numbers and
 * protocol codes only.
 */
import { type CommitInfo, type CompareMode, type GitPerson, type HistoryBoundaryReason, type HistorySummary, isObjectId } from '@sbuild/ext-protocol';
import { type BlameOwner, type Clock, MAX_MERGE_BYTES, MAX_MERGE_LINES, mapBuffer } from '@sbuild/sync';
import type { BlameResult } from './blame-run.js';
import type { ObjectView } from './git-model.js';
import { type DocTarget, MIN_GIT_LABEL, REOPEN_TEXT, viewText } from './git-scm-rules.js';
import type { HistoryChanges, HistoryError, HistoryFile } from './history-model.js';

export const HISTORY_VIEW_ID = 'sbuild.history';

export const HISTORY_COMMANDS = {
  show: 'sbuild.history.show',
  file: 'sbuild.history.file',
  compare: 'sbuild.history.compare',
  blame: 'sbuild.history.blame',
  openChange: 'sbuild.history.openChange',
  openCommit: 'sbuild.history.openCommit',
  compareWorkspace: 'sbuild.history.compareWorkspace',
  openVersion: 'sbuild.history.openVersion',
  more: 'sbuild.history.more',
  blameMore: 'sbuild.history.blameMore',
  blameShowCommit: 'sbuild.history.blameShowCommit',
} as const;

/** A history document whose pair the history table no longer has (M4's "git 상태가 바뀜" does not fit history). */
export const HISTORY_GONE_TEXT = '(SchrodingerBuild: 목록에서 다시 엽니다)';

/** Which model serves a `sbuild-git` document. */
export function docSource(target: DocTarget): 'empty' | 'state' | 'history' {
  if (target.oid === undefined) return 'empty';
  return target.commit === undefined ? 'state' : 'history';
}

/** A history document's text. `cleared`: the history model was cleared during the read, so the session ended. */
export function historyDocText(view: ObjectView, cleared: boolean): string {
  if (cleared) return REOPEN_TEXT;
  return view.kind === 'gone' ? HISTORY_GONE_TEXT : viewText(view);
}

/**
 * `<generation>/<kind>/<commit id or cmp>/<index>`: no plaintext (the editor may keep expanded ids in workspace
 * state), and unique in the tree since the commit id scopes the index. The generation grows at every refill. A file's
 * index is `<list revision>.<index>` (M10 design 5.4): a pair makes one line of two, so a new list moves the indexes.
 * `scope` is a commit id or `cmp`; anything else (a wrong caller) becomes `x`, so no text reaches the id.
 */
export function treeItemId(generation: number, kind: 'h' | 'c' | 'f' | 'm' | 'e', scope: string, index: number | string): string {
  const safe = scope === 'cmp' || isObjectId(scope) ? scope : 'x';
  const at = typeof index === 'number' || /^\d+\.\d+$/.test(index) ? index : 'x';
  return `${generation}/${kind}/${safe}/${at}`;
}

/**
 * Requests for a new view (a log or a comparison). A request is `live` until a newer one has been `shown`: then it is
 * dropped, its error too, whether it was still loading, pairing or finishing later. A newer request that fails is
 * never shown, so an older one still opens; one shown before a newer one finishes is replaced when that one shows.
 */
export function requestLine(): { ask(): { live(): boolean; shown(): void } } {
  let asked = 0;
  let shown = 0;
  return {
    ask: () => {
      const ticket = ++asked;
      return {
        live: () => shown <= ticket,
        shown: () => {
          shown = Math.max(shown, ticket);
        },
      };
    },
  };
}

/** A command or a tree node from a list that has changed since (M10 design 5.4). */
export const STALE_LIST_NOTICE = 'SchrodingerBuild: 목록이 바뀌었습니다. 다시 고르세요.';

/**
 * Whether a node or command argument still names the list shown: the view's generation (another view reuses the same
 * indexes) and the list's revision must be the current ones. A field left out passes: `{ commit, file }` from the e2e
 * harness has neither and is looked up in the list as it is.
 */
export function isCurrentList(given: { gen?: unknown; rev?: unknown }, generation: number, rev: number): boolean {
  const same = (value: unknown, current: number) => value === undefined || (Number.isSafeInteger(value) && value === current);
  return same(given.gen, generation) && same(given.rev, rev);
}

/** The next revision of a result's list: up by one when the list changed in any way (a pair came, went or changed). */
export function nextRev(shown: readonly HistoryFile[], next: readonly HistoryFile[], rev: number): number {
  const line = (f: HistoryFile) => [f.status, f.plainRel, f.oldPlainRel ?? '', f.percent ?? -1, f.oldId ?? '', f.newId ?? ''].join('\u0000');
  const same = shown.length === next.length && shown.every((f, k) => line(f) === line(next[k] as HistoryFile));
  return same ? rev : rev + 1;
}

/**
 * Whether a result's D and A files are paired (M10 design 5.4): not a truncated result, whose candidates are not all
 * known, and not one filtered to a path (a file's history), which has no other side to pair with.
 */
export function shouldPair(result: { truncated: boolean; files: readonly HistoryFile[] }, pathFiltered: boolean): boolean {
  if (result.truncated || pathFiltered) return false;
  return result.files.some((f) => f.status === 'D') && result.files.some((f) => f.status === 'A');
}

/** A file line's description: its status, or `R ← <old path>` for a pair. */
export function fileDescription(f: HistoryFile): string {
  return f.status === 'R' && f.oldPlainRel !== undefined ? `R ← ${f.oldPlainRel}` : f.status;
}

/** A pair's tooltip; none for any other file. */
export function fileTooltip(f: HistoryFile): string | undefined {
  if (f.status !== 'R' || f.oldPlainRel === undefined) return undefined;
  return `이름 바꿈: ${f.oldPlainRel} → ${f.plainRel} (비슷함 ${f.percent ?? 0}%)`;
}

/** One side of a file's comparison: the path the blob decrypts at, and the blob and commit when there is one. */
export interface HistorySide {
  plainRel: string;
  oid?: string;
  commit?: string;
}

/** A file's two documents: the left at the old path for a pair (its old blob decrypts only there), else both at `plainRel`. */
export function historySides(f: HistoryFile): { left: HistorySide; right: HistorySide } {
  const side = (plainRel: string, oid: string | undefined, commit: string | undefined): HistorySide =>
    oid === undefined ? { plainRel } : { plainRel, oid, ...(commit === undefined ? {} : { commit }) };
  return { left: side(f.oldPlainRel ?? f.plainRel, f.oldId, f.oldCommit), right: side(f.plainRel, f.newId, f.newCommit) };
}

/**
 * Loads a result once per key and keeps only its paired form (M10 design 5.4): a second ask gets the pairs, never the
 * list from before pairing. `pair` gives the list to keep and what to run once it is kept (later lists replace it
 * through the map; running that before the first is kept would let the first overwrite them).
 */
export function pairedLoad<T, E>(
  kept: Map<string, T>,
  pending: Map<string, Promise<T | E | undefined>>,
  key: string,
  raw: () => Promise<T | E | undefined>,
  pair: (raw: T) => Promise<{ shown: T; follow?: () => void } | undefined>,
  isErr: (value: T | E) => value is E,
): Promise<T | E | undefined> {
  const hit = kept.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  return sharedLoad(pending, key, async () => {
    const got = await raw();
    if (got === undefined || isErr(got)) return got;
    const paired = await pair(got);
    if (paired === undefined) return undefined;
    kept.set(key, paired.shown);
    paired.follow?.();
    return paired.shown;
  });
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The time in the commit's own zone, `YYYY-MM-DD HH:mm (+0900)`: the same on every PC. */
export function formatWhen(p: GitPerson): string {
  const zone = /^([+-])(\d{2})(\d{2})$/.exec(p.tz);
  const offset = zone === null ? 0 : (zone[1] === '-' ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3]));
  const at = new Date((p.time + offset * 60) * 1000);
  if (Number.isNaN(at.getTime())) return `(${p.tz})`;
  const date = `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
  return `${date} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} (${zone === null ? '+0000' : p.tz})`;
}

const dateOf = (p: GitPerson) => formatWhen(p).slice(0, 10);

export function commitLabel(c: CommitInfo): { label: string; description: string; tooltip: string } {
  const merge = c.parents.length > 1 ? ' · 병합 — 첫 부모와 비교' : '';
  const message = [c.subject, c.body].filter((part) => part !== '').join('\n\n');
  const tooltip = [
    c.id,
    `${c.author.name} <${c.author.email}>`,
    formatWhen(c.author),
    '',
    message,
    ...(c.messageTruncated ? ['', '(메시지가 길어 잘렸습니다)'] : []),
  ].join('\n');
  return { label: `${shortId(c.id)} ${c.subject}`, description: `${c.author.name}, ${formatWhen(c.author)}${merge}`, tooltip };
}

/** `<path> (<old> ↔ <new>)`; a missing side reads `없음`. A pair names its old path: `<new> (<old> <old path> ↔ <new>)`. */
export function diffTitle(plainRel: string, oldCommit?: string, newCommit?: string, oldPlainRel?: string): string {
  const side = (commit: string | undefined) => (commit === undefined ? '없음' : shortId(commit));
  const left = oldPlainRel === undefined ? side(oldCommit) : `${side(oldCommit)} ${oldPlainRel}`;
  return `${plainRel} (${left} ↔ ${side(newCommit)})`;
}

export const MAX_COMMIT_VIEW_FILES = 100;

/** No subject and no path in the tab title: just the commit. */
export function commitViewTitle(commit: string): string {
  return `${shortId(commit)} 커밋의 변경`;
}

export function commitViewRefusal(files: number): string | undefined {
  if (files <= MAX_COMMIT_VIEW_FILES) return undefined;
  return `SchrodingerBuild: 파일이 ${MAX_COMMIT_VIEW_FILES}개를 넘어 한 화면에 열지 않습니다. 파일마다 여세요.`;
}

/** The fewest files pairing can leave: every pair takes one D and one A. Past the limit, nothing has to be read for pairs. */
export function fewestFiles(files: readonly Pick<HistoryFile, 'status'>[]): number {
  const count = (status: HistoryFile['status']) => files.filter((f) => f.status === status).length;
  return files.length - Math.min(count('D'), count('A'));
}

/** What the whole-commit view leaves out, as a notice of its own: that view has no line for it. */
export function commitViewNote(c: Parameters<typeof changesNote>[0]): string | undefined {
  const note = changesNote(c);
  return note === undefined ? undefined : `SchrodingerBuild: 이 커밋의 변경 — ${note}`;
}

/** The first line of a branch list that is not complete. */
export const REFS_TRUNCATED_LINE = '브랜치와 태그가 많아 일부만 보입니다';

export type BufferOwner = BlameOwner | { kind: 'uncommitted' };

function sameOwner(a: BufferOwner, b: BufferOwner): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'commit') return a.commit === (b as { commit: string }).commit;
  if (a.kind === 'boundary') return a.reason === (b as { reason: string }).reason;
  return true;
}

/** Runs of equal owners, `end` exclusive: one decoration and one hover per run. */
export function blameRuns(owners: readonly BufferOwner[]): Array<{ start: number; end: number; owner: BufferOwner }> {
  const runs: Array<{ start: number; end: number; owner: BufferOwner }> = [];
  for (let line = 0; line < owners.length; line++) {
    const last = runs[runs.length - 1];
    if (last !== undefined && sameOwner(last.owner, owners[line])) last.end = line + 1;
    else runs.push({ start: line, end: line + 1, owner: owners[line] });
  }
  return runs;
}

const BOUNDARY_TEXT: Record<HistoryBoundaryReason, string> = {
  destroyed: '경계 — 파기된 키 판',
  'no-key': '경계 — 서버가 이 키 판을 주지 않음',
  missing: '경계 — 호스트 저장소에 이 git 객체가 없음',
  'not-text': '경계 — 텍스트가 아닌 판',
  'too-large': `경계 — 너무 크거나(${MAX_MERGE_BYTES / 1024 ** 2} MiB나 ${MAX_MERGE_LINES / 10_000}만 줄 넘음) 비교가 오래 걸리는 판`,
  'path-or-damaged': '경계 — 경로가 다르거나 손상된 판',
  'walk-limit': '경계 — 걷기 상한(더 이전 기록 읽기)',
  shallow: '경계 — 얕은 클론의 끝',
  'not-regular': '경계 — 일반 파일이 아니었던 판',
  gap: '경계 — 이어지지 않는 기록',
  failed: '경계 — 기록을 읽지 못함',
};

export function boundaryText(reason: HistoryBoundaryReason): string {
  return BOUNDARY_TEXT[reason] ?? BOUNDARY_TEXT.failed;
}

/** The decoration text of a run's first line. */
export function blameLabel(owner: BufferOwner, commits: ReadonlyMap<string, CommitInfo>): string {
  switch (owner.kind) {
    case 'commit': {
      const info = commits.get(owner.commit);
      return info === undefined ? shortId(owner.commit) : `${shortId(owner.commit)} ${info.author.name}, ${dateOf(info.author)}`;
    }
    case 'uncommitted':
      return '커밋하지 않음';
    case 'boundary':
      return boundaryText(owner.reason);
    default:
      return '확인 중';
  }
}

const UNAVAILABLE_TEXT: Record<Extract<HistoryError, { error: 'unavailable' }>['why'], string> = {
  'git-too-old': `SchrodingerBuild: 호스트 git이 ${MIN_GIT_LABEL}보다 낮아 기록을 볼 수 없습니다.`,
  'no-git': 'SchrodingerBuild: 호스트에서 git을 찾지 못해 기록을 볼 수 없습니다.',
  'not-a-repo': 'SchrodingerBuild: 클론이 git 저장소의 맨 위가 아니라 기록을 볼 수 없습니다.',
  'hooks-folder': 'SchrodingerBuild: 호스트의 빈 훅 폴더가 비어 있지 않아 기록을 볼 수 없습니다.',
  failed: 'SchrodingerBuild: 호스트 git 상태를 읽지 못해 기록을 볼 수 없습니다.',
  'partial-clone-old-git': 'SchrodingerBuild: 부분 클론에서는 호스트 git 2.44.1 이상이 있어야 기록을 볼 수 있습니다.',
};

export function historyErrorText(e: HistoryError): string {
  switch (e.error) {
    case 'no-session':
      return 'SchrodingerBuild: 편집 세션이 없어 기록을 볼 수 없습니다.';
    case 'not-ready':
      return 'SchrodingerBuild: 호스트 git 상태를 아직 읽는 중이라 기록을 볼 수 없습니다. 잠시 뒤 다시 하세요.';
    case 'unknown-commit':
      return 'SchrodingerBuild: 이 커밋은 이번 세션에서 받은 것이 아닙니다. 기록을 다시 여세요.';
    case 'busy':
      return 'SchrodingerBuild: 호스트 git이 바쁩니다. 잠시 뒤 다시 하세요.';
    case 'bad-path':
      return 'SchrodingerBuild: 이 파일의 기록은 볼 수 없습니다.';
    case 'unavailable':
      return UNAVAILABLE_TEXT[e.why] ?? UNAVAILABLE_TEXT.failed;
    default:
      return 'SchrodingerBuild: 기록을 읽지 못했습니다.';
  }
}

export type HistoryHeader =
  | { kind: 'branch'; ref?: string; commit: string }
  /** `renamedTo`: opened from a rename pair's new path, which HEAD does not have (M10): the history is the old path's. */
  | { kind: 'file'; plainRel: string; renamedTo?: string }
  | { kind: 'compare'; a: string; b: string; mode: CompareMode; bases?: 'none' | 'one' | 'many' };

/** `refs/heads/main` -> `main`, `refs/remotes/origin/x` -> `origin/x`, `refs/tags/v1` -> `v1`. */
export function refLabel(ref: string): string {
  return ref.replace(/^refs\/(heads|remotes|tags)\//, '');
}

export function headerLabel(h: HistoryHeader): string {
  switch (h.kind) {
    case 'branch':
      return `브랜치 기록: ${h.ref === undefined ? `${shortId(h.commit)}(분리된 HEAD)` : refLabel(h.ref)}`;
    case 'file':
      return h.renamedTo === undefined ? `파일 기록: ${h.plainRel}` : `파일 기록: ${h.plainRel} (지금 ${h.renamedTo})`;
    default: {
      const base = `비교: ${h.a} ↔ ${h.b}`;
      if (h.mode === 'tips') return base;
      if (h.bases === 'none') return `${base} — 공통 조상 없음 — 두 끝 비교를 쓰세요`;
      if (h.bases === 'many') return `${base} (갈라진 뒤, 공통 조상 여럿 가운데 하나와 비교)`;
      return `${base} (갈라진 뒤)`;
    }
  }
}

/** What a commit's (or a comparison's) file list leaves out; undefined when it is complete. */
export function changesNote(c: Pick<HistoryChanges, 'shallow' | 'unreadable' | 'skipped' | 'truncated'>): string | undefined {
  const parts: string[] = [];
  if (c.shallow) parts.push('이전 기록 없음(얕은 클론)');
  if (c.unreadable > 0) parts.push(`이름을 풀 수 없는 항목 ${c.unreadable}개 뺌`);
  // Also a file the product never shows: an engine temp file, another name of `.git`.
  if (c.skipped > 0) parts.push(`링크·하위 모듈 등 ${c.skipped}개 뺌`);
  if (c.truncated) parts.push('항목이 많아 잘렸습니다');
  return parts.length === 0 ? undefined : parts.join(', ');
}

/** An editor buffer's lines, each with its own line end; `mapBuffer` compares them without. */
export function bufferLines(text: string): string[] {
  const lines = text.split(/(?<=\n)/);
  return lines.length > 0 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
}

/** Re-mapping the blame onto a changed buffer waits this long after the last edit. */
export const REMAP_QUIET_MS = 300;

export function remapDelay(lastEditAt: number, now: number): number {
  return Math.max(0, lastEditAt + REMAP_QUIET_MS - now);
}

/**
 * One read per key at a time: a caller that comes while `key`'s read runs gets that read, so a tree expand and a
 * command on the same commit see one answer (Cursor Bugbot on PR #241). The entry goes when the read settles.
 */
export function sharedLoad<K, T>(pending: Map<K, Promise<T>>, key: K, start: () => Promise<T>): Promise<T> {
  const running = pending.get(key);
  if (running !== undefined) return running;
  const load = start();
  pending.set(key, load);
  const forget = (): void => {
    if (pending.get(key) === load) pending.delete(key);
  };
  load.then(forget, forget);
  return load;
}

/**
 * The editor buffer's owners: all uncommitted for a new file, all one boundary when HEAD's version does not read or the
 * buffer is not compared. `slow`: the comparison ran out of time. Given back in `opts`, it keeps later edits of that
 * buffer from comparing again. One that ends in time runs again at every pause of the typing and holds the extension
 * host up for as long each time, so its limit is lower than a walk's (`BUFFER_DIFF_MAX_MS`).
 */
export function bufferOwners(
  result: Pick<BlameResult, 'noFile' | 'whole' | 'owners' | 'lines'>,
  bufferLines: readonly string[],
  opts: { slow?: boolean; now?: Clock } = {},
): { owners: BufferOwner[]; slow: boolean } {
  if (result.noFile) return { owners: bufferLines.map(() => ({ kind: 'uncommitted' as const })), slow: false };
  const boundary = (reason: HistoryBoundaryReason): BufferOwner[] => bufferLines.map(() => ({ kind: 'boundary' as const, reason }));
  if (result.whole !== undefined) return { owners: boundary(result.whole), slow: false };
  const mapped = opts.slow === true ? 'too-slow' : mapBuffer(result.lines, result.owners, bufferLines, opts.now);
  if (typeof mapped === 'string') return { owners: boundary('too-large'), slow: mapped === 'too-slow' };
  return { owners: mapped, slow: false };
}

/** Counts, ranks and protocol codes only (`WS.historySummary`, AGENTS.md). */
export function historySummary(
  view:
    | { kind: 'branch' | 'file' | 'compare'; commits: number; files: number; renamed: number; unreadable: number; more: boolean; truncated: boolean; bases?: 'none' | 'one' | 'many' }
    | undefined,
  blame: { owners: readonly BufferOwner[]; walkOrder: readonly string[]; waitingKeys: boolean } | undefined,
): HistorySummary {
  const summary: HistorySummary =
    view === undefined
      ? { view: 'none', commits: 0, files: 0, renamed: 0, unreadable: 0, more: false, truncated: false }
      : {
          view: view.kind,
          commits: view.commits,
          files: view.files,
          renamed: view.renamed,
          unreadable: view.unreadable,
          more: view.more,
          truncated: view.truncated,
          ...(view.bases === undefined ? {} : { bases: view.bases }),
        };
  if (blame === undefined) return summary;
  // A commit's rank: its place among the walk's commits that own a line, newest first.
  const owning = new Set(blame.owners.flatMap((owner) => (owner.kind === 'commit' ? [owner.commit] : [])));
  const rank = new Map(blame.walkOrder.filter((commit) => owning.has(commit)).map((commit, k) => [commit, k]));
  let uncommitted = 0;
  let boundaries = 0;
  let boundaryReason: HistoryBoundaryReason | undefined;
  for (const owner of blame.owners) {
    if (owner.kind === 'uncommitted') uncommitted++;
    else if (owner.kind === 'boundary') {
      boundaries++;
      boundaryReason ??= owner.reason;
    }
  }
  const runs = blameRuns(blame.owners).map(({ start, end, owner }): [number, number] => {
    const at = owner.kind === 'commit' ? (rank.get(owner.commit) ?? -2) : owner.kind === 'uncommitted' ? -1 : -2;
    return [end - start, at];
  });
  return {
    ...summary,
    blame: {
      lines: blame.owners.length,
      uncommitted,
      boundary: boundaries,
      ...(boundaryReason === undefined ? {} : { boundaryReason }),
      waitingKeys: blame.waitingKeys,
      runs,
    },
  };
}
