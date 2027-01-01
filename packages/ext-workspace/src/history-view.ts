/*
 * The editor wiring of M9 history (design 5.5, 5.6 "표시", 5.9): the "SchrodingerBuild 기록" tree, its commands and
 * QuickPicks, side-by-side and whole-commit comparisons of history documents, and blame decorations with hovers.
 * Decisions live in history-rules.ts; the history model and the blame runner do the reading.
 *
 * Plaintext paths, subjects and author names are shown here, in this (container) window only. Nothing is logged, tree
 * item ids and command URIs carry ids and indexes only, and `WS.historySummary` returns counts and codes.
 */
import { type CommitInfo, type CompareMode, type GitRef, type HistorySummary, noticeText } from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import { HeadCheck, isBehindHead, replacesLines, walkInTurn } from './blame-head.js';
import { BlameRunner, type BlameResult, type BlameTarget } from './blame-run.js';
import { workspaceFilePath } from './git-model.js';
import type { GitScm } from './git-scm.js';
import { GIT_SCHEME, PAIR_NOTICE } from './git-scm-rules.js';
import { HISTORY_PAIR_WAIT_MS, type HistoryChanges, type HistoryError, type HistoryFile, type HistoryModel, type HistoryPairing } from './history-model.js';
import {
  type BufferOwner,
  HISTORY_COMMANDS,
  HISTORY_VIEW_ID,
  type HistoryHeader,
  blameLabel,
  blameRuns,
  boundaryText,
  bufferLines,
  bufferOwners,
  changesNote,
  commitLabel,
  commitViewNote,
  commitViewRefusal,
  commitViewTitle,
  diffTitle,
  fewestFiles,
  fileDescription,
  fileTooltip,
  formatWhen,
  headerLabel,
  historyErrorText,
  type HistorySide,
  historySides,
  historySummary,
  isCurrentList,
  nextRev,
  pairedLoad,
  REFS_TRUNCATED_LINE,
  refLabel,
  remapDelay,
  requestLine,
  shortId,
  shouldPair,
  STALE_LIST_NOTICE,
  treeItemId,
} from './history-rules.js';
import { workspaceRel } from './session.js';

const NO_SESSION: HistoryError = { error: 'no-session' };
const WAITING_KEYS = 'SchrodingerBuild: 옛 키 판을 받는 중입니다';

function warn(message: string): void {
  vscode.window.showWarningMessage(noticeText(message)).then(undefined, () => {});
}

const isError = (value: unknown): value is HistoryError => typeof value === 'object' && value !== null && 'error' in value;

/**
 * A command's URI argument, also as a resource state (`resourceUri`) or as plain URI fields (from another extension
 * host, like M4's `commandTarget`).
 */
function uriArg(arg: unknown): vscode.Uri | undefined {
  if (arg instanceof vscode.Uri) return arg;
  if (typeof arg !== 'object' || arg === null) return undefined;
  const record = arg as { resourceUri?: unknown; scheme?: unknown; path?: unknown };
  if (record.resourceUri !== undefined) return uriArg(record.resourceUri);
  if (typeof record.scheme !== 'string' || typeof record.path !== 'string') return undefined;
  const parts = arg as { scheme: string; authority?: unknown; path: string; query?: unknown; fragment?: unknown };
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  return vscode.Uri.from({ scheme: parts.scheme, authority: text(parts.authority), path: parts.path, query: text(parts.query), fragment: text(parts.fragment) });
}

/**
 * A commit or file node carries its view's generation, a file node its list's revision too: the menu commands get the
 * node, and a stale one must not open another commit or file.
 */
type Node =
  | { kind: 'h' }
  | { kind: 'c'; commit: number; gen: number }
  | { kind: 'f'; commit: number; file: number; rev: number; gen: number }
  | { kind: 'm' }
  | { kind: 'e'; scope: string; index: number; text: string };

type CompareList = { files: HistoryFile[]; unreadable: number; skipped: number; truncated: boolean; bases?: 'none' | 'one' | 'many' };

const CMP = 'cmp';

interface View {
  readonly generation: number;
  readonly header: HistoryHeader;
  readonly kind: 'branch' | 'file' | 'compare';
  readonly start?: string;
  readonly plainRel?: string;
  commits: CommitInfo[];
  more: boolean;
  /** "더 보기" is reading the next page: a second click does nothing (the same page would be added twice). */
  loadingMore: boolean;
  /**
   * Per commit id, loaded when the commit is expanded, paired (M10). A failure is not kept: the next expand asks again.
   * The list from before pairing is never kept, so a second expand shows the pairs.
   */
  readonly changes: Map<string, HistoryChanges>;
  compare?: CompareList;
  /** Per result (commit id, or `cmp`): its list's revision, up when pairing changes the list (M10 design 5.4). */
  readonly revs: Map<string, number>;
  /** Results whose pair notice was shown: once per screen. */
  readonly noticed: Set<string>;
  /** Settles when another view replaces this one or the view is reset: waits for this view's keys give up. */
  readonly gone: Promise<void>;
  readonly retire: () => void;
}

/** A view's `gone` and `retire`. */
function viewEnd(): { gone: Promise<void>; retire: () => void } {
  let retire!: () => void;
  const gone = new Promise<void>((resolve) => (retire = resolve));
  return { gone, retire };
}

const raceWait = <T>(work: Promise<T>, ms: number): Promise<T | 'waited'> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<'waited'>((resolve) => (timer = setTimeout(() => resolve('waited'), ms)));
  return Promise.race([work, waited]).finally(() => clearTimeout(timer));
};

interface Blame {
  /** What `result` is of, or what the first walk is for; another HEAD's once that has been walked. */
  target: BlameTarget;
  /** A workspace file: its buffer is mapped onto HEAD's version. Both kinds are re-mapped when their text changes. */
  readonly workspace: boolean;
  result?: BlameResult;
  owners: BufferOwner[];
  /** Mapping the buffer onto `result` ran out of time: not tried again on this result. */
  slow: boolean;
  /** One walk at a time. `behind`: HEAD was seen to have moved during it. */
  walking: boolean;
  behind: boolean;
  waitingKeys: boolean;
  /** The status bar's line while the walk waits for keys. */
  status?: vscode.Disposable;
  lastEdit: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Wires the history view; `model` is read on every use (replaced at each session, undefined without one). */
export function registerHistoryView(
  model: () => HistoryModel | undefined,
  scm: GitScm,
): vscode.Disposable & { changed(): void; headMoved(): void; summary(): HistorySummary } {
  let bound: HistoryModel | undefined;
  let runner: BlameRunner | undefined;
  let view: View | undefined;
  let generation = 0;
  /** A log or comparison is dropped once a newer one has been shown. */
  const requests = requestLine();
  /** The last ref list: names given to commands are looked up here, never sent to the host. */
  let refs: { head?: { commit: string; ref?: string }; refs: GitRef[]; truncated: boolean } | undefined;
  const blames = new Map<string, Blame>();
  const tree = new vscode.EventEmitter<Node | undefined>();

  const labelType = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 3em' },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  const hoverType = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed });

  // ---- session ---------------------------------------------------------------------------------

  /** Takes a blame away with what it still has going; its walk's answer is not shown. */
  const dropBlame = (key: string): void => {
    const blame = blames.get(key);
    if (blame?.timer !== undefined) clearTimeout(blame.timer);
    blame?.status?.dispose();
    blames.delete(key);
  };

  const reset = (): void => {
    view?.retire();
    view = undefined;
    refs = undefined;
    runner?.clear();
    runner = undefined;
    headCheck.clear();
    for (const key of [...blames.keys()]) dropBlame(key);
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations(labelType, []);
      editor.setDecorations(hoverType, []);
    }
    tree.fire(undefined);
  };

  /** The session's model, with the view and blames of another session dropped. */
  const current = (): HistoryModel | undefined => {
    let m: HistoryModel | undefined;
    try {
      m = model();
    } catch {
      m = undefined;
    }
    if (m !== bound) {
      reset();
      bound = m;
      runner = m === undefined ? undefined : new BlameRunner(m);
    }
    return m;
  };

  const loadRefs = async (m: HistoryModel): Promise<typeof refs | HistoryError> => {
    const answer = await m.refs();
    if (isError(answer)) return answer;
    if (model() !== m) return NO_SESSION;
    refs = answer;
    return answer;
  };

  // ---- tree ------------------------------------------------------------------------------------

  /**
   * A commit's files as its tree node shows them (only the file's own in a file's history), read once per view; a
   * failure is not kept, so the next expand reads again. Undefined when the view changed during the read.
   */
  const loading = new WeakMap<View, Map<string, Promise<HistoryChanges | HistoryError | undefined>>>();
  const loadChanges = (v: View, info: CommitInfo): Promise<HistoryChanges | HistoryError | undefined> => {
    let pending = loading.get(v);
    if (pending === undefined) {
      pending = new Map();
      loading.set(v, pending);
    }
    let m: HistoryModel | undefined;
    return pairedLoad<HistoryChanges, HistoryError>(
      v.changes,
      pending,
      info.id,
      async () => {
        m = current();
        if (m === undefined || view !== v) return undefined;
        const answer = await m.changes([info.id], v.plainRel);
        if (view !== v) return undefined;
        return isError(answer) ? answer : (answer[0] ?? { error: 'failed' });
      },
      async (raw) => {
        const model = m as HistoryModel;
        if (!shouldPair(raw, v.plainRel !== undefined)) return { shown: raw };
        const live = () => view === v && current() === model;
        const paired = await pairScreen(model, raw, live);
        if (paired === undefined) return undefined;
        return {
          shown: { ...raw, files: paired.shown },
          follow: () =>
            paired.follow(v, info.id, live, (files) => {
              const kept = v.changes.get(info.id);
              if (kept !== undefined) v.changes.set(info.id, { ...kept, files });
            }),
        };
      },
      isError,
    );
  };

  /**
   * Pairs a result's D and A files for a screen (M10 design 5.4). `shown`: what to draw first, paired within
   * HISTORY_PAIR_WAIT_MS or else from the reads so far (one-to-one identical pairs only). `follow`, called once that is
   * drawn, puts each later, different list in place through `update` with the list's revision up, shows the pair
   * notice once, and pairs again after a key change while the screen lasts. `live` says whether the screen is still
   * the one asked for; `follow` takes the screen's own (a comparison's view is made after its pairs).
   */
  const pairScreen = async (
    m: HistoryModel,
    raw: { files: readonly HistoryFile[]; unseen: number },
    live: () => boolean,
  ): Promise<{ shown: HistoryFile[]; follow(v: View, key: string, liveAfter: () => boolean, update: (files: HistoryFile[]) => void): void } | undefined> => {
    let alive = live;
    const run = m.pairFiles(raw.files, raw.unseen, () => !alive());
    const first = await raceWait(run.done, HISTORY_PAIR_WAIT_MS);
    if (!alive()) return undefined;
    let shown: readonly HistoryFile[];
    if (first === 'waited') {
      const partial = await run.partial();
      if (!alive()) return undefined;
      shown = partial?.files ?? raw.files;
    } else {
      shown = first?.files ?? raw.files;
    }
    return {
      shown: [...shown],
      follow: (v, key, liveAfter, update) => {
        alive = liveAfter;
        void (async () => {
          let last = shown;
          let pairing = run;
          let result: HistoryPairing | undefined = first === 'waited' ? await pairing.done : first;
          for (;;) {
            if (!alive() || result === undefined) return;
            const skip = result.skipped;
            if ((skip === 'cap' || skip === 'unreadable') && !v.noticed.has(key)) {
              v.noticed.add(key);
              warn(PAIR_NOTICE[skip]);
            }
            const rev = v.revs.get(key) ?? 0;
            const next = nextRev(last, result.files, rev);
            if (next !== rev) {
              last = result.files;
              v.revs.set(key, next);
              update([...result.files]);
              tree.fire(undefined);
            }
            if (!result.waitingKeys) return;
            // Given up with the view: the wait does not outlive it.
            await m.whenKeysChange(pairing.since, v.gone);
            if (!alive()) return;
            pairing = m.pairFiles(raw.files, raw.unseen, () => !alive());
            result = await pairing.done;
          }
        })().catch(() => {});
      },
    };
  };

  const fileAt = (commit: number, file: number): { file: HistoryFile; commitInfo?: CommitInfo } | undefined => {
    if (view === undefined) return undefined;
    if (view.kind === 'compare') {
      const f = view.compare?.files[file];
      return f === undefined ? undefined : { file: f };
    }
    const info = view.commits[commit];
    const changes = info === undefined ? undefined : view.changes.get(info.id);
    const f = changes === undefined || isError(changes) ? undefined : changes.files[file];
    return f === undefined ? undefined : { file: f, commitInfo: info };
  };

  const fileItem = (v: View, node: Extract<Node, { kind: 'f' }>, f: HistoryFile, scope: string): vscode.TreeItem => {
    const item = new vscode.TreeItem(f.plainRel, vscode.TreeItemCollapsibleState.None);
    item.id = treeItemId(v.generation, 'f', scope, `${node.rev}.${node.file}`);
    item.description = fileDescription(f);
    const tooltip = fileTooltip(f);
    if (tooltip !== undefined) item.tooltip = tooltip;
    item.iconPath = new vscode.ThemeIcon('file');
    item.contextValue = 'sbuild.history.file';
    item.command = {
      command: HISTORY_COMMANDS.openChange,
      title: '변경 열기',
      arguments: [{ commit: node.commit, file: node.file, rev: node.rev, gen: node.gen }],
    };
    return item;
  };

  const provider: vscode.TreeDataProvider<Node> = {
    onDidChangeTreeData: tree.event,
    getTreeItem(node: Node): vscode.TreeItem {
      const v = view;
      if (v === undefined) return new vscode.TreeItem('', vscode.TreeItemCollapsibleState.None);
      switch (node.kind) {
        case 'h': {
          const item = new vscode.TreeItem(headerLabel(v.header), vscode.TreeItemCollapsibleState.None);
          item.id = treeItemId(v.generation, 'h', 'cmp', 0);
          item.iconPath = new vscode.ThemeIcon('history');
          return item;
        }
        case 'c': {
          // Like a file's row: one from a view since replaced shows nothing.
          const info = isCurrentList(node, v.generation, 0) ? v.commits[node.commit] : undefined;
          if (info === undefined) return new vscode.TreeItem('', vscode.TreeItemCollapsibleState.None);
          const label = commitLabel(info);
          const item = new vscode.TreeItem(label.label, vscode.TreeItemCollapsibleState.Collapsed);
          item.id = treeItemId(v.generation, 'c', info.id, node.commit);
          item.description = label.description;
          item.tooltip = label.tooltip;
          item.iconPath = new vscode.ThemeIcon('git-commit');
          item.contextValue = 'sbuild.history.commit';
          return item;
        }
        case 'f': {
          // A row from a list since replaced (before the tree asks again) shows nothing rather than another file.
          const key = v.kind === 'compare' ? CMP : v.commits[node.commit]?.id;
          const found = key !== undefined && isCurrentList(node, v.generation, v.revs.get(key) ?? 0) ? fileAt(node.commit, node.file) : undefined;
          if (found === undefined) return new vscode.TreeItem('', vscode.TreeItemCollapsibleState.None);
          return fileItem(v, node, found.file, v.kind === 'compare' ? 'cmp' : v.commits[node.commit].id);
        }
        case 'm': {
          const item = new vscode.TreeItem('더 보기', vscode.TreeItemCollapsibleState.None);
          item.id = treeItemId(v.generation, 'm', 'cmp', v.commits.length);
          item.command = { command: HISTORY_COMMANDS.more, title: '더 보기' };
          return item;
        }
        default: {
          const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
          item.id = treeItemId(v.generation, 'e', node.scope, node.index);
          item.iconPath = new vscode.ThemeIcon('info');
          return item;
        }
      }
    },
    async getChildren(node?: Node): Promise<Node[]> {
      const v = view;
      if (v === undefined) return [];
      if (node === undefined) {
        const top: Node[] = [{ kind: 'h' }];
        if (v.kind === 'compare') {
          const c = v.compare;
          if (c !== undefined) {
            const rev = v.revs.get(CMP) ?? 0;
            top.push(...c.files.map((_, file): Node => ({ kind: 'f', commit: 0, file, rev, gen: v.generation })));
            const note = changesNote({ shallow: false, unreadable: c.unreadable, skipped: c.skipped, truncated: c.truncated });
            if (note !== undefined) top.push({ kind: 'e', scope: 'cmp', index: 0, text: note });
          }
          return top;
        }
        top.push(...v.commits.map((_, commit): Node => ({ kind: 'c', commit, gen: v.generation })));
        if (v.more) top.push({ kind: 'm' });
        return top;
      }
      if (node.kind !== 'c' || !isCurrentList(node, v.generation, 0)) return [];
      const info = v.commits[node.commit];
      if (info === undefined) return [];
      const changes = await loadChanges(v, info);
      if (changes === undefined) return [];
      if (isError(changes)) return [{ kind: 'e', scope: info.id, index: 0, text: historyErrorText(changes) }];
      // The list as kept now: pairing may have replaced it since the load answered.
      const shown = v.changes.get(info.id) ?? changes;
      const rev = v.revs.get(info.id) ?? 0;
      const out: Node[] = shown.files.map((_, file): Node => ({ kind: 'f', commit: node.commit, file, rev, gen: v.generation }));
      const note = changesNote(shown);
      if (note !== undefined) out.push({ kind: 'e', scope: info.id, index: 0, text: note });
      return out;
    },
  };

  const show = (next: View): void => {
    view?.retire();
    view = next;
    tree.fire(undefined);
    void vscode.commands.executeCommand(`${HISTORY_VIEW_ID}.focus`).then(undefined, () => {});
  };

  const openLog = async (m: HistoryModel, header: HistoryHeader, start: string, plainRel?: string): Promise<void> => {
    const request = requests.ask();
    const page = await m.log(plainRel === undefined ? { start, skip: 0 } : { start, plainRel, skip: 0 });
    // A dropped request says nothing, its error neither: the user is on the newer view.
    if (current() !== m || !request.live()) return;
    if (isError(page)) return warn(historyErrorText(page));
    request.shown();
    generation++;
    show({
      generation,
      header,
      kind: plainRel === undefined ? 'branch' : 'file',
      start,
      ...(plainRel === undefined ? {} : { plainRel }),
      commits: page.commits,
      more: page.more,
      loadingMore: false,
      changes: new Map(),
      revs: new Map(),
      noticed: new Set(),
      ...viewEnd(),
    });
  };

  // ---- QuickPicks --------------------------------------------------------------------------------

  type Pick = vscode.QuickPickItem & { commit: string; ref?: string; name: string };

  const refPicks = (list: NonNullable<typeof refs>, extra: readonly CommitInfo[] = []): Pick[] => {
    const picks: Pick[] = [];
    if (list.head !== undefined) {
      const head = list.head;
      picks.push({ label: 'HEAD', description: head.ref === undefined ? shortId(head.commit) : refLabel(head.ref), commit: head.commit, ...(head.ref === undefined ? {} : { ref: head.ref }), name: 'HEAD' });
    }
    for (const r of list.refs) picks.push({ label: refLabel(r.name), description: `${r.kind} ${shortId(r.commit)}`, commit: r.commit, ref: r.name, name: refLabel(r.name) });
    for (const c of extra) picks.push({ label: shortId(c.id), description: c.subject, commit: c.id, name: shortId(c.id) });
    return picks;
  };

  /** The picks as a list to choose from; the first line says when the host left refs out. */
  const pickRef = (list: NonNullable<typeof refs>, picks: readonly Pick[], placeHolder: string): Thenable<Pick | undefined> => {
    const line: Pick = { label: REFS_TRUNCATED_LINE, kind: vscode.QuickPickItemKind.Separator, commit: '', name: '' };
    return vscode.window.showQuickPick(list.truncated ? [line, ...picks] : picks, { placeHolder });
  };

  /** A ref by its full or short name (or `HEAD`) from the last ref list; the host never sees the name. */
  const byName = (list: NonNullable<typeof refs>, name: string): Pick | undefined => {
    const picks = refPicks(list);
    if (name === 'HEAD') return picks.find((pick) => pick.name === 'HEAD');
    const named = picks.filter((pick) => pick.name !== 'HEAD');
    return named.find((pick) => pick.ref === name) ?? named.find((pick) => pick.name === name);
  };

  // ---- commands ----------------------------------------------------------------------------------

  const showHistory = async (ref?: unknown): Promise<void> => {
    const m = current();
    if (m === undefined) return warn(historyErrorText(NO_SESSION));
    const list = await loadRefs(m);
    if (isError(list) || list === undefined) return warn(historyErrorText(isError(list) ? list : { error: 'failed' }));
    let pick: Pick | undefined;
    if (typeof ref === 'string') {
      pick = byName(list, ref);
      if (pick === undefined) return warn('SchrodingerBuild: 그 브랜치를 찾을 수 없습니다.');
    } else {
      const picks = refPicks(list);
      if (picks.length === 0) return warn('SchrodingerBuild: 커밋이 없어 기록이 없습니다.');
      pick = await pickRef(list, picks, '기록을 볼 브랜치나 태그');
      if (pick === undefined) return;
    }
    const header: HistoryHeader = pick.ref === undefined ? { kind: 'branch', commit: pick.commit } : { kind: 'branch', ref: pick.ref, commit: pick.commit };
    await openLog(m, header, pick.commit);
  };

  /** The plaintext path of a workspace file or a `sbuild-git` document. */
  const plainRelOf = (uri: vscode.Uri | undefined): string | undefined => {
    if (uri === undefined) return undefined;
    if (uri.scheme === GIT_SCHEME) return scm.target(uri)?.plainRel;
    if (uri.scheme !== 'file') return undefined;
    const rel = workspaceRel(uri.path);
    return rel === undefined || rel === '' ? undefined : rel;
  };

  const showFile = async (arg?: unknown): Promise<void> => {
    const m = current();
    if (m === undefined) return warn(historyErrorText(NO_SESSION));
    const uri = uriArg(arg) ?? vscode.window.activeTextEditor?.document.uri;
    const plainRel = plainRelOf(uri);
    if (plainRel === undefined) return warn('SchrodingerBuild: 작업 공간의 파일에서 여세요.');
    const list = await loadRefs(m);
    if (isError(list) || list === undefined) return warn(historyErrorText(isError(list) ? list : { error: 'failed' }));
    if (list.head === undefined) return warn('SchrodingerBuild: 커밋이 없어 기록이 없습니다.');
    // The new path of a rename pair is not in HEAD: its history is the old path's (M10 design 5.3).
    const old = scm.renamedFrom(plainRel);
    if (old !== undefined) return openLog(m, { kind: 'file', plainRel: old, renamedTo: plainRel }, list.head.commit, old);
    await openLog(m, { kind: 'file', plainRel }, list.head.commit, plainRel);
  };

  const compareCommits = async (arg?: unknown): Promise<void> => {
    const m = current();
    if (m === undefined) return warn(historyErrorText(NO_SESSION));
    const list = await loadRefs(m);
    if (isError(list) || list === undefined) return warn(historyErrorText(isError(list) ? list : { error: 'failed' }));
    let a: Pick | undefined;
    let b: Pick | undefined;
    let mode: CompareMode | undefined;
    const given = arg as { a?: unknown; b?: unknown; mode?: unknown } | undefined;
    if (given !== undefined && typeof given.a === 'string' && typeof given.b === 'string') {
      a = byName(list, given.a);
      b = byName(list, given.b);
      mode = given.mode === 'since-base' ? 'since-base' : given.mode === 'tips' ? 'tips' : undefined;
      if (a === undefined || b === undefined || mode === undefined) return warn('SchrodingerBuild: 그 브랜치를 찾을 수 없습니다.');
    } else {
      const picks = refPicks(list, view?.kind === 'compare' ? [] : (view?.commits ?? []));
      a = await pickRef(list, picks, '비교할 옛 쪽(A)');
      if (a === undefined) return;
      b = await pickRef(list, picks, '비교할 새 쪽(B)');
      if (b === undefined) return;
      const how = await vscode.window.showQuickPick(
        [
          { label: '두 끝 비교', description: 'A와 B를 그대로 견줍니다', mode: 'tips' as const },
          { label: '갈라진 뒤 비교', description: '공통 조상과 B를 견줍니다', mode: 'since-base' as const },
        ],
        { placeHolder: '비교 방식' },
      );
      if (how === undefined) return;
      mode = how.mode;
    }
    const request = requests.ask();
    const result = await m.compare(a.commit, b.commit, mode);
    if (current() !== m || !request.live()) return;
    if (isError(result)) return warn(historyErrorText(result));
    // Drawn with its pairs (M10 design 5.4): a log or comparison asked for meanwhile that shows first drops this one,
    // whatever order they finish in; one that fails does not.
    let files = result.files;
    let paired: Awaited<ReturnType<typeof pairScreen>> = undefined;
    if (shouldPair(result, false)) {
      paired = await pairScreen(m, result, () => request.live() && current() === m);
      if (paired === undefined) return;
      files = paired.shown;
    }
    generation++;
    const next: View = {
      generation,
      header: { kind: 'compare', a: a.name, b: b.name, mode, ...(result.bases === undefined ? {} : { bases: result.bases }) },
      kind: 'compare',
      commits: [],
      more: false,
      loadingMore: false,
      changes: new Map(),
      compare: {
        files,
        unreadable: result.unreadable,
        skipped: result.skipped,
        truncated: result.truncated,
        ...(result.bases === undefined ? {} : { bases: result.bases }),
      },
      revs: new Map(),
      noticed: new Set(),
      ...viewEnd(),
    };
    request.shown();
    show(next);
    paired?.follow(next, CMP, () => view === next && current() === m, (list) => {
      if (next.compare !== undefined) next.compare.files = list;
    });
  };

  const more = async (): Promise<void> => {
    const m = current();
    const v = view;
    if (m === undefined || v === undefined || v.kind === 'compare' || v.start === undefined || !v.more || v.loadingMore) return;
    v.loadingMore = true;
    try {
      const page = await m.log(v.plainRel === undefined ? { start: v.start, skip: v.commits.length } : { start: v.start, plainRel: v.plainRel, skip: v.commits.length });
      if (isError(page)) return warn(historyErrorText(page));
      if (view !== v) return;
      v.commits = [...v.commits, ...page.commits];
      v.more = page.more;
      tree.fire(undefined);
    } finally {
      v.loadingMore = false;
    }
  };

  const docOf = (side: HistorySide): vscode.Uri => (side.oid === undefined ? scm.docUri(side.plainRel) : scm.docUri(side.plainRel, side.oid, side.commit));

  /** A pair's left document is at its old path: the old blob decrypts only there (M10 design 5.4). */
  const sides = (f: HistoryFile) => {
    const both = historySides(f);
    return { left: docOf(both.left), right: docOf(both.right) };
  };

  /**
   * The file of `{ commit, file, rev, gen }` (list indexes, the list's revision and the view's generation). A commit
   * whose node was never expanded has its files read here, so the command works without the tree (the e2e harness
   * calls it so, without `rev` and `gen`). An argument from a list or a view that has changed since opens nothing
   * (M10 design 5.4).
   */
  const fileArg = async (arg: unknown): Promise<HistoryFile | undefined> => {
    const a = arg as { commit?: unknown; file?: unknown; rev?: unknown; gen?: unknown } | undefined;
    const v = view;
    if (v === undefined || a === undefined || !Number.isSafeInteger(a.commit) || !Number.isSafeInteger(a.file)) return undefined;
    const info = v.kind === 'compare' ? undefined : v.commits[a.commit as number];
    if (info !== undefined) {
      const changes = await loadChanges(v, info);
      if (changes === undefined) return undefined;
      if (isError(changes)) {
        warn(historyErrorText(changes));
        return undefined;
      }
    }
    if (view !== v) return undefined;
    const key = v.kind === 'compare' ? CMP : info?.id;
    if (key !== undefined && !isCurrentList(a, v.generation, v.revs.get(key) ?? 0)) {
      warn(STALE_LIST_NOTICE);
      return undefined;
    }
    return fileAt(a.commit as number, a.file as number)?.file;
  };

  const openFileChange = async (f: HistoryFile): Promise<void> => {
    const { left, right } = sides(f);
    await vscode.commands.executeCommand('vscode.diff', left, right, diffTitle(f.plainRel, f.oldCommit, f.newCommit, f.oldPlainRel));
  };

  const openChange = async (arg?: unknown): Promise<void> => {
    const f = await fileArg(arg);
    if (f !== undefined) await openFileChange(f);
  };

  const workspaceUri = (plainRel: string): vscode.Uri => {
    const path = workspaceFilePath(plainRel);
    return path === undefined ? scm.docUri(plainRel) : vscode.Uri.file(path);
  };

  const compareWorkspace = async (arg?: unknown): Promise<void> => {
    const f = await fileArg(arg);
    if (f === undefined) return;
    const { left, right } = sides(f);
    const version = f.newId === undefined ? left : right;
    const commit = f.newId === undefined ? f.oldCommit : f.newCommit;
    const path = workspaceFilePath(f.plainRel);
    const workspace = path !== undefined && (await exists(vscode.Uri.file(path))) ? vscode.Uri.file(path) : scm.docUri(f.plainRel);
    await vscode.commands.executeCommand('vscode.diff', version, workspace, `${f.plainRel} (${commit === undefined ? '없음' : shortId(commit)} ↔ 작업 공간)`);
  };

  const openVersion = async (arg?: unknown, side?: unknown): Promise<void> => {
    const f = await fileArg(arg);
    if (f === undefined) return;
    const { left, right } = sides(f);
    const old = side === 'old' || f.newId === undefined;
    await vscode.window.showTextDocument(old ? left : right, { preview: true });
  };

  /** `{ commit, gen }` as a tree node has them; the e2e harness gives the index alone. */
  const openCommit = async (arg?: unknown): Promise<void> => {
    const m = current();
    const v = view;
    const given = arg as { commit?: unknown; gen?: unknown } | undefined;
    if (m === undefined || v === undefined || given === undefined || !Number.isSafeInteger(given.commit)) return;
    if (!isCurrentList({ gen: given.gen }, v.generation, 0)) return warn(STALE_LIST_NOTICE);
    const info = v.kind === 'compare' ? undefined : v.commits[given.commit as number];
    if (info === undefined) return;
    // Not the files the tree loaded: the whole commit, also in a file's history.
    const answer = await m.changes([info.id]);
    if (isError(answer)) return warn(historyErrorText(answer));
    const raw = answer[0];
    let files: readonly HistoryFile[] = raw?.files ?? [];
    // Too many whatever pairs up: said before the reads of pairing.
    const early = commitViewRefusal(fewestFiles(files));
    if (early !== undefined) return warn(early);
    // Opened once pairing has ended; a pair is one entry, also under the cap (M10 design 5.4). The view is not updated
    // later, so a key that came during the reads is used at once.
    if (raw !== undefined && shouldPair(raw, false)) {
      const paired = await m.pairFilesSettled(raw.files, raw.unseen, () => current() !== m);
      if (current() !== m) return;
      files = paired?.files ?? raw.files;
      const skip = paired?.skipped;
      if (skip === 'cap' || skip === 'unreadable') warn(PAIR_NOTICE[skip]);
    }
    const refusal = commitViewRefusal(files.length);
    if (refusal !== undefined) return warn(refusal);
    const note = raw === undefined ? undefined : commitViewNote(raw);
    if (note !== undefined) warn(note);
    // Nothing but what is left out: the notice alone, not an empty view.
    if (note !== undefined && files.length === 0) return;
    const resources = files.map((f) => {
      const { left, right } = sides(f);
      return [workspaceUri(f.plainRel), left, right];
    });
    await vscode.commands.executeCommand('vscode.changes', commitViewTitle(info.id), resources);
  };

  // ---- blame -----------------------------------------------------------------------------------

  const markdownHover = (owner: BufferOwner, result: BlameResult | undefined): vscode.MarkdownString => {
    const md = new vscode.MarkdownString();
    md.isTrusted = { enabledCommands: [HISTORY_COMMANDS.blameShowCommit, HISTORY_COMMANDS.blameMore] };
    if (owner.kind === 'commit' && result !== undefined) {
      const info = result.commits.get(owner.commit);
      md.appendText(owner.commit);
      if (info !== undefined) {
        md.appendText(`\n\n${info.author.name} <${info.author.email}>, ${formatWhen(info.author)}\n\n${info.subject}`);
        if (info.body !== '') md.appendText(`\n\n${info.body}`);
        if (info.messageTruncated) md.appendText('\n\n(메시지가 길어 잘렸습니다)');
      }
      const at = result.walkOrder.indexOf(owner.commit);
      if (at >= 0) {
        const args = encodeURIComponent(JSON.stringify([result.key, at]));
        md.appendMarkdown(`\n\n[이 커밋의 변경 보기](command:${HISTORY_COMMANDS.blameShowCommit}?${args})`);
      }
    } else if (owner.kind === 'boundary') {
      md.appendText(boundaryText(owner.reason));
      if (owner.reason === 'walk-limit' && result !== undefined) {
        const args = encodeURIComponent(JSON.stringify([result.key]));
        md.appendMarkdown(`\n\n[더 이전 기록 읽기](command:${HISTORY_COMMANDS.blameMore}?${args})`);
      }
    } else {
      md.appendText('커밋하지 않음');
    }
    return md;
  };

  const render = (key: string): void => {
    const blame = blames.get(key);
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.toString() !== key) continue;
      if (blame === undefined) {
        editor.setDecorations(labelType, []);
        editor.setDecorations(hoverType, []);
        continue;
      }
      const labels: vscode.DecorationOptions[] = [];
      const hovers: vscode.DecorationOptions[] = [];
      const last = editor.document.lineCount - 1;
      for (const run of blameRuns(blame.owners)) {
        if (run.start > last) break;
        const text = blameLabel(run.owner, blame.result?.commits ?? new Map());
        const first = editor.document.lineAt(run.start).range;
        labels.push({ range: new vscode.Range(first.end, first.end), renderOptions: { after: { contentText: text } } });
        const end = editor.document.lineAt(Math.min(run.end - 1, last)).range.end;
        hovers.push({ range: new vscode.Range(first.start, end), hoverMessage: markdownHover(run.owner, blame.result) });
      }
      editor.setDecorations(labelType, labels);
      editor.setDecorations(hoverType, hovers);
    }
  };

  const remap = (key: string): void => {
    const blame = blames.get(key);
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    if (blame === undefined || doc === undefined || blame.result === undefined) return;
    ({ owners: blame.owners, slow: blame.slow } = bufferOwners(blame.result, bufferLines(doc.getText()), { slow: blame.slow }));
    render(key);
  };

  /** No commit yet: every line is uncommitted. */
  const showUncommitted = (key: string, blame: Blame): void => {
    const text = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key)?.getText() ?? '';
    blame.owners = bufferLines(text).map(() => ({ kind: 'uncommitted' }));
    render(key);
  };

  /** `next`: a walk for another HEAD, over lines already shown. They stay when the host fails it, and the next sign of a move asks again. */
  const runBlame = async (key: string, blame: Blame, walk: (r: BlameRunner) => Promise<BlameResult | HistoryError>, next?: BlameTarget): Promise<void> => {
    const r = runner;
    if (r === undefined) return warn(historyErrorText(NO_SESSION));
    blame.walking = true;
    let answer: BlameResult | HistoryError;
    try {
      answer = await walk(r);
    } finally {
      // The line in the status bar lasts as long as this walk (or its blame, `dropBlame`).
      blame.walking = false;
      blame.waitingKeys = false;
      blame.status?.dispose();
      blame.status = undefined;
    }
    if (blames.get(key) !== blame) return;
    if (next === undefined && isError(answer)) {
      dropBlame(key);
      render(key);
      return warn(historyErrorText(answer));
    }
    if (!isError(answer) && (next === undefined || replacesLines(answer))) {
      if (next !== undefined) blame.target = next;
      blame.result = answer;
      blame.slow = false;
      remap(key);
    }
    if (blame.behind) {
      blame.behind = false;
      headCheck.moved();
    }
  };

  const onWaiting = (key: string, blame: Blame) => (): void => {
    if (blames.get(key) !== blame || blame.waitingKeys) return;
    blame.waitingKeys = true;
    blame.status = vscode.window.setStatusBarMessage(WAITING_KEYS);
    render(key);
  };

  /**
   * Brings a workspace file's blame to the HEAD of now; its lines stay as they are until the walk has ended. `pass` is
   * called when it waits for keys.
   */
  const followHead = async (key: string, blame: Blame, head: string | undefined, pass: () => void): Promise<void> => {
    // Switched off or closed before its turn.
    if (blames.get(key) !== blame) return;
    if (blame.walking) {
      blame.behind = true;
      return;
    }
    const next: BlameTarget = { plainRel: blame.target.plainRel, commit: head ?? '' };
    if (head !== undefined) {
      const waiting = onWaiting(key, blame);
      const waits = (): void => {
        pass();
        waiting();
      };
      return runBlame(key, blame, (r) => r.run(next, waits, { follow: true }), next);
    }
    blame.target = next;
    blame.result = undefined;
    showUncommitted(key, blame);
  };

  const headCheck = new HeadCheck({
    open: () => [...blames.values()].some((blame) => blame.workspace),
    check: async () => {
      const m = current();
      if (m === undefined) return;
      // Through the one place of the host's reads. Without an answer the blames stay as they are.
      const list = await loadRefs(m);
      if (isError(list) || list === undefined || current() !== m) return;
      const head = list.head?.commit;
      const behind = [...blames].filter(([, blame]) => isBehindHead(blame, head));
      const visible = ([key]: [string, Blame]): boolean => vscode.window.visibleTextEditors.some((editor) => editor.document.uri.toString() === key);
      await walkInTurn(behind, visible, ([key, blame], pass) => followHead(key, blame, head, pass));
    },
  });

  const toggleBlame = async (arg?: unknown): Promise<void> => {
    const uri = uriArg(arg) ?? vscode.window.activeTextEditor?.document.uri;
    if (uri === undefined) return;
    const key = uri.toString();
    if (blames.has(key)) {
      dropBlame(key);
      render(key);
      return;
    }
    const m = current();
    if (m === undefined) return warn(historyErrorText(NO_SESSION));
    let target: BlameTarget;
    let workspace = false;
    const blameOf = (of: BlameTarget): Blame => {
      const blame: Blame = { target: of, workspace, owners: [], slow: false, walking: false, behind: false, waitingKeys: false, lastEdit: 0 };
      blames.set(key, blame);
      return blame;
    };
    const doc = scm.target(uri);
    if (doc !== undefined) {
      if (doc.commit === undefined || doc.oid === undefined) return warn('SchrodingerBuild: 기록에서 연 판에서만 blame을 봅니다.');
      target = { plainRel: doc.plainRel, commit: doc.commit, blob: doc.oid };
    } else {
      const plainRel = plainRelOf(uri);
      if (plainRel === undefined) return warn('SchrodingerBuild: 작업 공간의 파일에서 여세요.');
      const list = await loadRefs(m);
      if (isError(list) || list === undefined) return warn(historyErrorText(isError(list) ? list : { error: 'failed' }));
      workspace = true;
      if (list.head === undefined) return showUncommitted(key, blameOf({ plainRel, commit: '' }));
      target = { plainRel, commit: list.head.commit };
    }
    const blame = blameOf(target);
    await runBlame(key, blame, (r) => r.run(target, onWaiting(key, blame)));
  };

  const blameMore = async (resultKey?: unknown): Promise<void> => {
    if (!Number.isSafeInteger(resultKey)) return;
    for (const [key, blame] of blames) {
      if (blame.result?.key !== resultKey) continue;
      // The walk going on ends in a result with its own link.
      if (blame.walking) return;
      await runBlame(key, blame, (r) => r.continue(resultKey as number, onWaiting(key, blame)));
      return;
    }
  };

  // A command URI passes the elements of its argument array as separate arguments.
  const blameShowCommit = async (resultKey?: unknown, index?: unknown): Promise<void> => {
    if (!Number.isSafeInteger(resultKey) || !Number.isSafeInteger(index)) return;
    const result = runner?.result(resultKey as number);
    const commit = result?.walkOrder[index as number];
    const blame = [...blames.values()].find((b) => b.result?.key === resultKey);
    const m = current();
    if (m === undefined || commit === undefined || blame === undefined) return;
    // That file's change in that commit (G1).
    const answer = await m.changes([commit], blame.target.plainRel);
    if (isError(answer)) return warn(historyErrorText(answer));
    const file = answer[0]?.files.find((f) => f.plainRel === blame.target.plainRel);
    if (file !== undefined) await openFileChange(file);
  };

  const onEdit = (e: vscode.TextDocumentChangeEvent): void => {
    const key = e.document.uri.toString();
    const blame = blames.get(key);
    // A history document changes too: from the key wait or a reopen line to the version (Cursor Bugbot on PR #241).
    if (blame === undefined || e.contentChanges.length === 0) return;
    blame.lastEdit = Date.now();
    const schedule = (): void => {
      const wait = remapDelay(blame.lastEdit, Date.now());
      if (wait > 0) {
        blame.timer = setTimeout(schedule, wait);
        return;
      }
      blame.timer = undefined;
      if (blames.get(key) !== blame) return;
      if (blame.result !== undefined) remap(key);
      else if (blame.target.commit === '') showUncommitted(key, blame);
      // Otherwise the walk is still going; it maps onto the buffer as it is when it ends.
    };
    if (blame.timer === undefined) blame.timer = setTimeout(schedule, remapDelay(blame.lastEdit, Date.now()));
  };

  const command = (id: string, run: (...args: unknown[]) => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(id, async (...args: unknown[]) => {
      try {
        await run(...args);
      } catch {
        warn(historyErrorText({ error: 'failed' }));
      }
    });

  const treeView = vscode.window.createTreeView(HISTORY_VIEW_ID, { treeDataProvider: provider, showCollapseAll: true });
  // The tree keeps a node's children: a commit whose files failed to read is refreshed when it collapses, so the next
  // expand reads again (Cursor Bugbot on PR #241).
  const retryOnCollapse = treeView.onDidCollapseElement((e) => {
    const node = e.element;
    const v = view;
    if (node.kind !== 'c' || v === undefined || v.kind === 'compare' || !isCurrentList(node, v.generation, 0)) return;
    const info = v.commits[node.commit];
    if (info !== undefined && !v.changes.has(info.id)) tree.fire(node);
  });

  const subscriptions = vscode.Disposable.from(
    treeView,
    retryOnCollapse,
    tree,
    labelType,
    hoverType,
    command(HISTORY_COMMANDS.show, showHistory),
    command(HISTORY_COMMANDS.file, showFile),
    command(HISTORY_COMMANDS.compare, compareCommits),
    command(HISTORY_COMMANDS.blame, toggleBlame),
    command(HISTORY_COMMANDS.more, more),
    command(HISTORY_COMMANDS.openChange, openChange),
    command(HISTORY_COMMANDS.compareWorkspace, compareWorkspace),
    command(HISTORY_COMMANDS.openVersion, openVersion),
    command(HISTORY_COMMANDS.openCommit, openCommit),
    command(HISTORY_COMMANDS.blameMore, blameMore),
    command(HISTORY_COMMANDS.blameShowCommit, blameShowCommit),
    vscode.workspace.onDidChangeTextDocument(onEdit),
    vscode.workspace.onDidCloseTextDocument((doc) => dropBlame(doc.uri.toString())),
    vscode.window.onDidChangeVisibleTextEditors(() => {
      for (const key of blames.keys()) render(key);
    }),
  );

  return {
    /** The model's keys changed, or the session's model was replaced or dropped. */
    changed: () => {
      current();
    },
    /** A commit was made or a git state came: HEAD may be another commit than the open blames'. */
    headMoved: () => headCheck.moved(),
    summary: () => {
      const v = view;
      let files = 0;
      let renamed = 0;
      let unreadable = 0;
      let truncated = false;
      const count = (list: readonly HistoryFile[]) => {
        files += list.length;
        renamed += list.filter((f) => f.status === 'R').length;
      };
      if (v?.kind === 'compare') {
        count(v.compare?.files ?? []);
        unreadable = v.compare?.unreadable ?? 0;
        truncated = v.compare?.truncated ?? false;
      } else if (v !== undefined) {
        for (const changes of v.changes.values()) {
          count(changes.files);
          unreadable += changes.unreadable;
          truncated ||= changes.truncated;
        }
      }
      const counts =
        v === undefined
          ? undefined
          : {
              kind: v.kind,
              commits: v.commits.length,
              files,
              renamed,
              unreadable,
              more: v.more,
              truncated,
              ...(v.compare?.bases === undefined ? {} : { bases: v.compare.bases }),
            };
      const active = vscode.window.activeTextEditor?.document.uri.toString();
      const blame = active === undefined ? undefined : blames.get(active);
      return historySummary(counts, blame === undefined ? undefined : { owners: blame.owners, walkOrder: blame.result?.walkOrder ?? [], waitingKeys: blame.waitingKeys });
    },
    dispose: () => {
      reset();
      subscriptions.dispose();
    },
  };
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}
