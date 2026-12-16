/*
 * The editor wiring's decisions for M4 (git-scm.ts), without the editor API: virtual document URIs and their table,
 * the text shown for each object view, resource context values and tooltips, what "open" and "compare sides" show,
 * command arguments and the container window's notices.
 *
 * Plaintext paths appear in these texts. They are shown only in this extension's own (container) window and are
 * never logged nor returned to the UI extension.
 */
import type { GitUnavailableReason } from '@sbuild/ext-protocol';
import type { GitItem, ItemGroup, MergeAction, ObjectView, ResolveOutcome } from './git-model.js';
import { workspaceRel } from './session.js';

export const GIT_SCHEME = 'sbuild-git';
/** The query of the empty document (a deleted file's other side). Object ids are hex, so it never collides. */
export const EMPTY_QUERY = 'empty';

export const SCM_ID = 'sbuild';
export const SCM_LABEL = 'SchrodingerBuild';

export const GIT_GROUPS: ReadonlyArray<{ id: ItemGroup; label: string }> = [
  { id: 'conflicts', label: '병합 충돌' },
  { id: 'changes', label: '변경' },
  { id: 'untracked', label: '추적하지 않음' },
];

export const GIT_COMMANDS = {
  open: 'sbuild.git.open',
  merge: 'sbuild.git.merge',
  compareSides: 'sbuild.git.compareSides',
  markResolved: 'sbuild.git.markResolved',
  keepRemaining: 'sbuild.git.keepRemaining',
  deleteFile: 'sbuild.git.deleteFile',
} as const;

export const OPEN_TITLE = '변경 열기';

// ---- virtual documents -----------------------------------------------------------------------

/**
 * What a `sbuild-git` URI was made for; looked up by the URI string, never parsed back from it. `commit`: a history
 * document (M9), the commit whose version of the file it shows; its blob is read through the history model.
 */
export interface DocTarget {
  readonly oid?: string;
  readonly plainRel: string;
  readonly commit?: string;
}

/** A history document's query: `h.<commit>.<blob>`. M4's queries are a hex id or `empty`, so they never collide. */
export function historyQuery(commit: string, blob: string): string {
  return `h.${commit}.${blob}`;
}

/**
 * The `Uri.from` components: the plaintext path stays raw (`#`, `?`, `%` included); `Uri.toString` encodes it. With
 * `commit`, a history document: the same blob in two commits is two documents (blame starts at the document's commit).
 */
export function docParts(plainRel: string, oid?: string, commit?: string): { scheme: string; path: string; query: string } {
  const query = oid === undefined ? EMPTY_QUERY : commit === undefined ? oid : historyQuery(commit, oid);
  return { scheme: GIT_SCHEME, path: `/${plainRel}`, query };
}

/** A URI this window did not make (a tab restored after a reload) or a read that failed. */
export const REOPEN_TEXT = '(SchrodingerBuild: 이 비교는 다시 열어야 합니다)';

const UNREADABLE_TEXT: Record<Extract<ObjectView, { kind: 'unreadable' }>['reason'], string> = {
  destroyed: '(SchrodingerBuild: 읽을 수 없음 — 파기된 키 판)',
  'no-key': '(SchrodingerBuild: 읽을 수 없음 — 서버가 이 키 판을 주지 않음)',
  'path-or-damaged': '(SchrodingerBuild: 읽을 수 없음 — 경로가 다르거나 손상됨)',
  'other-project': '(SchrodingerBuild: 읽을 수 없음 — 다른 프로젝트)',
  'not-encrypted': '(SchrodingerBuild: 읽을 수 없음 — 암호화된 파일이 아니거나 모르는 형식)',
  unsupported: '(SchrodingerBuild: 읽을 수 없음 — 암호화된 파일이 아니거나 모르는 형식)',
  missing: '(SchrodingerBuild: 읽을 수 없음 — 호스트 저장소에 이 git 객체가 없음)',
};

/** The document's content: the plaintext, or one fixed line. */
export function viewText(view: ObjectView): string {
  switch (view.kind) {
    case 'text':
      return view.text;
    case 'waiting-keys':
      return '(SchrodingerBuild: 옛 키 판을 받는 중입니다)';
    case 'unreadable':
      return UNREADABLE_TEXT[view.reason] ?? REOPEN_TEXT;
    case 'not-compared':
      return '(SchrodingerBuild: 비교하지 않음 — 텍스트가 아니거나 5 MiB를 넘음)';
    case 'gone':
      return '(SchrodingerBuild: git 상태가 바뀌었습니다. 목록에서 다시 여세요)';
    default:
      return REOPEN_TEXT;
  }
}

/**
 * Whether the view stays the same for as long as the state names the object at that path. An (object id, path) pair
 * always decrypts to the same text, or fails the same way; a missing key can still come, or turn out destroyed.
 */
export function isStableView(view: ObjectView): boolean {
  switch (view.kind) {
    case 'text':
    case 'not-compared':
      return true;
    case 'unreadable':
      return view.reason !== 'no-key';
    default:
      return false;
  }
}

/** Largest number of `sbuild-git` URIs remembered; the oldest go first. */
export const MAX_DOC_TARGETS = 4096;

/**
 * The URIs this window made, with what each was last served under. `M` is the session's model; another model (or
 * none) means another session, whose views must all be asked again.
 */
export class GitDocTable<M> {
  private readonly targets = new Map<string, DocTarget>();
  private readonly served = new Map<string, { model: M | undefined; stable: boolean }>();
  /** The model of the last `changed`. */
  private model: M | undefined;

  constructor(private readonly max: number = MAX_DOC_TARGETS) {}

  /**
   * The open keys to ask again after the model changed. When the session's model is replaced or gone, that is every
   * open `sbuild-git` document, known or not (one pushed out of the table may still show plaintext), and the table
   * starts over: those documents then read "reopen". Otherwise only the ones `stale` picks.
   */
  changed(open: Iterable<string>, model: M | undefined, names: (target: DocTarget) => boolean): string[] {
    if (model !== this.model) {
      this.model = model;
      this.targets.clear();
      this.served.clear();
      return [...open];
    }
    return this.stale(open, model, names);
  }

  /**
   * True when `key` was not in the table: a tab still open on that URI shows an old line until it is read again.
   *
   * Past the limit the oldest URIs go, but never one `isOpen` (a tab shows it) nor `key` itself: the table is the only
   * way back from a URI to its path, so a dropped open tab could only show the "reopen" line. When every other URI is
   * open the table goes over its limit; the open tabs bound it.
   */
  remember(key: string, target: DocTarget, isOpen: (key: string) => boolean = () => false): boolean {
    const known = this.targets.delete(key);
    this.targets.set(key, target);
    for (const oldest of this.targets.keys()) {
      if (this.targets.size <= this.max) break;
      if (oldest === key || isOpen(oldest)) continue;
      this.targets.delete(oldest);
      this.served.delete(oldest);
    }
    return !known;
  }

  target(key: string): DocTarget | undefined {
    return this.targets.get(key);
  }

  noteServed(key: string, model: M | undefined, stable: boolean): void {
    if (this.targets.has(key)) this.served.set(key, { model, stable });
  }

  /**
   * The open keys whose content may differ from what was last served: never served, served under another model, an
   * unstable view, or a stable one whose object the state no longer names. Unknown URIs and the empty document never change.
   */
  stale(open: Iterable<string>, model: M | undefined, names: (target: DocTarget) => boolean): string[] {
    const out: string[] = [];
    for (const key of open) {
      const target = this.targets.get(key);
      if (target?.oid === undefined) continue;
      const served = this.served.get(key);
      if (served === undefined || served.model !== model || !served.stable) out.push(key);
      else if (model !== undefined && !names(target)) out.push(key);
    }
    return out;
  }
}

// ---- resources -------------------------------------------------------------------------------

const CONFLICT_CONTEXT = {
  merge: 'sbuild.conflict.merge',
  'one-side': 'sbuild.conflict.oneSide',
  'resolve-only': 'sbuild.conflict.other',
} as const;

/** `scmResourceState` for the menus. */
export function contextValueOf(item: GitItem): string {
  if (item.group === 'conflicts') return CONFLICT_CONTEXT[item.actions ?? 'resolve-only'];
  return item.group === 'changes' ? 'sbuild.change' : 'sbuild.untracked';
}

const CHANGE_TOOLTIP = { modified: '고침', added: '새 파일', deleted: '지움' } as const;

export function tooltipOf(item: GitItem): string {
  if (item.group === 'conflicts') return `충돌(${item.code ?? ''})`;
  if (item.group === 'untracked') return '추적하지 않음';
  const from = item.renamedFrom;
  if (item.change === 'renamed' && from !== undefined) return `이름 바꿈: ${from.plainRel} → ${item.plainRel} (비슷함 ${from.percent}%)`;
  return CHANGE_TOOLTIP[item.change === 'added' || item.change === 'deleted' ? item.change : 'modified'];
}

/**
 * A comparison: `left`/`right` are object ids, undefined for the empty document. `leftPath` is the path the left
 * object decrypts at: a renamed item's old path (M10), else the item's own.
 */
export type OpenPlan =
  | { kind: 'diff'; left: string | undefined; leftPath: string; right: 'workspace' | 'empty'; title: string }
  | { kind: 'file' };

/**
 * "Open": HEAD against the workspace file for a modified file, against nothing for a deleted one, HEAD at the old path
 * against the workspace file for a renamed one; else the file.
 */
export function openPlan(item: GitItem): OpenPlan {
  const from = item.renamedFrom;
  if (item.group === 'changes' && item.change === 'renamed' && from !== undefined) {
    return {
      kind: 'diff',
      left: from.head,
      leftPath: from.plainRel,
      right: 'workspace',
      title: `${item.plainRel} (HEAD ${from.plainRel} ↔ 작업 공간)`,
    };
  }
  if (item.group === 'changes' && (item.change === 'modified' || item.change === 'deleted')) {
    return {
      kind: 'diff',
      left: item.head,
      leftPath: item.plainRel,
      right: item.change === 'deleted' ? 'empty' : 'workspace',
      title: `${item.plainRel} (HEAD ↔ 작업 공간)`,
    };
  }
  return { kind: 'file' };
}

/** "Compare sides": ours against theirs, named as in a rebase too. Undefined unless a conflict has one of them. */
export function sidesPlan(item: GitItem | undefined): { left: string | undefined; right: string | undefined; title: string } | undefined {
  if (item?.group !== 'conflicts' || (item.ours === undefined && item.theirs === undefined)) return undefined;
  return { left: item.ours, right: item.theirs, title: `${item.plainRel} (현재(HEAD) ↔ 들어오는 변경)` };
}

/**
 * The quick diff original and the path it decrypts at: HEAD for a modified file, HEAD at the old path for a renamed
 * one (M10), ours for a conflict that has it.
 */
export function originalOf(item: GitItem | undefined): { oid: string; plainRel: string } | undefined {
  if (item?.group === 'changes') {
    if (item.change === 'renamed' && item.renamedFrom !== undefined) return { oid: item.renamedFrom.head, plainRel: item.renamedFrom.plainRel };
    return item.change === 'modified' && item.head !== undefined ? { oid: item.head, plainRel: item.plainRel } : undefined;
  }
  if (item?.group === 'conflicts' && item.ours !== undefined) return { oid: item.ours, plainRel: item.plainRel };
  return undefined;
}

// ---- command arguments -----------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** A `file:` URI (or its components) under the workspace root, as a workspace-relative path. */
function fileRel(uri: unknown): string | undefined {
  if (!isRecord(uri) || uri.scheme !== 'file' || typeof uri.path !== 'string') return undefined;
  const rel = workspaceRel(uri.path);
  return rel === undefined || rel === '' ? undefined : rel;
}

const isResourceState = (v: unknown): boolean => isRecord(v) && 'resourceUri' in v;

/**
 * The command's file and whether the caller confirmed: `(SourceControlResourceState | Uri, { confirmed: true }?)`.
 * A menu on several selected resources passes them all: only the first is used (`multiple`), and the others are no
 * confirmation.
 */
export function commandTarget(args: readonly unknown[]): { plainRel: string; confirmed: boolean; multiple: boolean } | undefined {
  const first = args[0];
  const plainRel = fileRel(isRecord(first) && isResourceState(first) ? first.resourceUri : first);
  if (plainRel === undefined) return undefined;
  const second = args[1];
  const confirmed = isRecord(second) && !isResourceState(second) && second.confirmed === true;
  const multiple = args.slice(1).some(isResourceState);
  return { plainRel, confirmed, multiple };
}

export const MULTIPLE_NOTICE = 'SchrodingerBuild: 여러 항목을 골랐습니다. 첫 항목만 처리했습니다.';

// ---- notices ---------------------------------------------------------------------------------

/** The container window's line for a merge that did not write, if any. */
export function mergeNotice(action: MergeAction, plainRel: string): string | undefined {
  switch (action) {
    case 'written':
    case 'not-applicable':
      return undefined;
    case 'stale':
      return `SchrodingerBuild: ${plainRel}의 저장소 파일이 병합 기준과 달라 충돌 표시를 쓰지 않았습니다. 목록이 다시 읽힌 뒤 다시 하세요.`;
    case 'edited':
      return `SchrodingerBuild: ${plainRel}는 작업 공간에서 바뀐 내용이 아직 저장소에 반영되지 않아 충돌 표시로 덮지 않았습니다. 잠시 뒤 다시 하세요.`;
    case 'unsaved':
      return `SchrodingerBuild: ${plainRel}에 저장하지 않은 내용이 있습니다. 저장한 뒤 다시 하세요.`;
    case 'binary':
    case 'too-large':
    case 'too-complex':
      return `SchrodingerBuild: ${plainRel}는 텍스트가 아니거나 너무 크거나 복잡해 자동으로 합치지 않습니다. '양쪽 비교'를 보고 직접 고치세요.`;
    case 'waiting-keys':
      return `SchrodingerBuild: ${plainRel}의 옛 키 판을 받는 중입니다. 잠시 뒤 다시 하세요.`;
    case 'unreadable':
      return `SchrodingerBuild: ${plainRel}의 한쪽을 읽을 수 없어 합치지 않습니다.`;
    default:
      return `SchrodingerBuild: ${plainRel}를 충돌 표시로 합치지 못했습니다. 잠시 뒤 다시 하세요.`;
  }
}

export const RESOLVE_FAILED_NOTICE = 'SchrodingerBuild: 해결됨으로 표시하지 못했습니다. 잠시 뒤 다시 하세요.';

/**
 * The container window's lines for a resolve. Host-side results (resolved, failed, refused by git) are also the UI
 * extension's notice on every call (L5); these add what only the container knows.
 */
export function resolveNotices(outcome: ResolveOutcome): string[] {
  if ('error' in outcome) return [RESOLVE_FAILED_NOTICE];
  const out: string[] = [];
  if (outcome.unsettled > 0) {
    out.push(`SchrodingerBuild: ${outcome.unsettled}개는 저장소에 아직 반영되지 않아 해결됨으로 표시하지 않았습니다.`);
  }
  if (outcome.refused > 0) out.push(`SchrodingerBuild: ${outcome.refused}개는 더 이상 충돌 항목이 아니어서 건너뛰었습니다.`);
  return out;
}

/** Nothing done: the user dismissed the question. */
export const RESOLVE_CANCELLED: ResolveOutcome = Object.freeze({ resolved: 0, failed: 0, refused: 0, unsettled: 0 });
/** No session, or no conflict file in the arguments. */
export const RESOLVE_NOT_RUN: ResolveOutcome = Object.freeze({ error: 'failed' as const });

export const MARK_BUTTON = '표시';
export const DELETE_BUTTON = '지우기';

export function markersPrompt(plainRel: string): string {
  return `SchrodingerBuild: ${plainRel}에 충돌 표시가 남아 있습니다. 그래도 해결됨으로 표시할까요?`;
}

export function deletePrompt(plainRel: string): string {
  return `SchrodingerBuild: ${plainRel}를 지우고 해결됨으로 표시할까요?`;
}

/** The editor steps of "mark resolved", "keep remaining" and "delete" for one conflict file. */
export interface ResolveFlow {
  /** Whether the file's open editor holds unsaved text. */
  isDirty(): boolean;
  /** Saves that editor; false or a throw when it could not. */
  save(): PromiseLike<boolean>;
  /** The question before acting, true for yes; absent when there is none to ask (`{ confirmed: true }`, no markers). */
  confirm?(): PromiseLike<boolean>;
  /** Whether the session's model is still the one the command started with. */
  live(): boolean;
  run(): Promise<ResolveOutcome>;
  notify(line: string): void;
}

/**
 * Saves a dirty editor first (so the marker check and the settled repo file see what the editor shows), asks, and
 * checks once more that the editor is clean: text typed while the question was open is not on disk, and the file
 * must not be marked resolved, or deleted and then written back by an auto-save, without it.
 */
export async function runResolve(plainRel: string, flow: ResolveFlow): Promise<ResolveOutcome> {
  const unsaved = (): ResolveOutcome => {
    flow.notify(mergeNotice('unsaved', plainRel)!);
    return RESOLVE_NOT_RUN;
  };
  if (flow.isDirty()) {
    let saved = false;
    try {
      saved = await flow.save();
    } catch {
      saved = false;
    }
    if (!saved || flow.isDirty()) return unsaved();
  }
  if (flow.confirm !== undefined) {
    let yes = false;
    try {
      yes = await flow.confirm();
    } catch {
      yes = false;
    }
    if (!yes) return RESOLVE_CANCELLED;
  }
  if (flow.isDirty()) return unsaved();
  if (!flow.live()) return RESOLVE_NOT_RUN;
  let outcome: ResolveOutcome;
  try {
    outcome = await flow.run();
  } catch {
    outcome = RESOLVE_NOT_RUN;
  }
  for (const line of resolveNotices(outcome)) flow.notify(line);
  return outcome;
}

export function openFailedNotice(plainRel: string): string {
  return `SchrodingerBuild: ${plainRel}를 열지 못했습니다.`;
}

const UNAVAILABLE_NOTICE: Record<GitUnavailableReason, string> = {
  'git-too-old': 'SchrodingerBuild: 호스트 git이 2.41보다 낮아 평문 비교·병합을 쓰지 않습니다.',
  'no-git': 'SchrodingerBuild: 호스트에서 git을 찾지 못해 평문 비교·병합을 쓰지 않습니다.',
  'not-a-repo': 'SchrodingerBuild: 클론이 git 저장소의 맨 위가 아니라 평문 비교·병합을 쓰지 않습니다.',
  'hooks-folder': 'SchrodingerBuild: 호스트의 빈 훅 폴더가 비어 있지 않아 평문 비교·병합을 쓰지 않습니다.',
  failed: 'SchrodingerBuild: 호스트 git 상태를 읽지 못했습니다. 저장소가 바뀌면 다시 읽습니다.',
};

export const TRUNCATED_NOTICE = 'SchrodingerBuild: 바뀐 파일이 1만 개를 넘어 일부만 보입니다.';

/** Why rename pairs were looked for in part (M10 design 5.2). No path goes in. */
export const PAIR_NOTICE: Record<'cap' | 'unreadable', string> = {
  cap: 'SchrodingerBuild: 바뀐 파일이 많아 이름 바꿈을 일부만 찾았습니다.',
  unreadable: 'SchrodingerBuild: 읽지 못한 파일이 있어 이름 바꿈을 일부만 찾았습니다.',
};

export interface StatusView {
  available: boolean;
  reason?: GitUnavailableReason;
  truncated: boolean;
  unreadable: number;
  pairSkipped?: 'cap' | 'unreadable';
}

/**
 * The state's notices for one session (`M` is its model). An unavailable reason shows once per session. Undecryptable
 * names show when their count changes, and truncation when it starts: the state is read again after every save, so
 * the same count would otherwise come back each time.
 */
/** Whether a notice line is a rename-pair notice: the view counts them for `WS.gitSummary`. */
export function isPairNotice(line: string): boolean {
  return line === PAIR_NOTICE.cap || line === PAIR_NOTICE.unreadable;
}

export class StatusNotices<M> {
  private model: M | undefined;
  private reasons = new Set<GitUnavailableReason>();
  private unreadable = 0;
  private truncated = false;
  private pairReasons = new Set<'cap' | 'unreadable'>();

  next(model: M | undefined, status: StatusView | undefined): string[] {
    if (model === undefined || status === undefined) return [];
    if (model !== this.model) {
      this.model = model;
      this.reasons = new Set();
      this.unreadable = 0;
      this.truncated = false;
      this.pairReasons = new Set();
    }
    const out: string[] = [];
    if (!status.available) {
      const reason = status.reason;
      if (reason !== undefined && !this.reasons.has(reason)) {
        this.reasons.add(reason);
        const line = UNAVAILABLE_NOTICE[reason];
        if (line !== undefined) out.push(line);
      }
      return out;
    }
    if (status.unreadable > 0 && status.unreadable !== this.unreadable) {
      out.push(`SchrodingerBuild: 이름을 풀지 못한 git 항목 ${status.unreadable}개는 목록에 넣지 않았습니다.`);
    }
    this.unreadable = status.unreadable;
    if (status.truncated && !this.truncated) out.push(TRUNCATED_NOTICE);
    this.truncated = status.truncated;
    // Once per reason per session: pairing runs after every save.
    const skip = status.pairSkipped;
    if (skip !== undefined && !this.pairReasons.has(skip)) {
      this.pairReasons.add(skip);
      out.push(PAIR_NOTICE[skip]);
    }
    return out;
  }
}
