/*
 * M4 in the editor: the "SchrodingerBuild" source control provider, read-only `sbuild-git:` documents, quick diff and
 * the six `sbuild.git.*` commands. Editor wiring only: the decisions are in GitModel and git-scm-rules.ts. M11: four
 * groups; a row passes its group to "open", so a file staged and changed again opens the row that was clicked. The
 * five write commands (stage, unstage, both "all", commit) and the message box go through GitWriter (git-write.ts).
 *
 * Plaintext paths appear in this extension's own (container) window: resource labels, tab titles and notices. They
 * never go to a log, a return value for the UI extension or the host. Editor and model errors are swallowed here
 * without their message, which can name a plaintext path.
 */
import { WORKSPACE_ROOT, noticeText } from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import { type GitItem, type GitModel, type ItemGroup, type MergeAction, type ObjectView, type ResolveOutcome, workspaceFilePath } from './git-model.js';
import type { CommitOutcome, GitWriter, StageOutcome, UnstageOutcome, WriteTarget } from './git-write.js';
import type { HistoryModel } from './history-model.js';
import { docSource, historyDocText } from './history-rules.js';
import {
  DELETE_BUTTON,
  GIT_COMMANDS,
  GIT_GROUPS,
  GIT_SCHEME,
  GIT_WRITE_COMMANDS,
  STAGE_FALLBACK,
  UNSTAGE_FALLBACK,
  commandGroup,
  clearsCommitBox,
  commandTargets,
  commitMessageArg,
  commitPlaceholder,
  operationContext,
  type DocTarget,
  GitDocTable,
  MARK_BUTTON,
  MULTIPLE_NOTICE,
  OPEN_ORDER,
  OPEN_TITLE,
  QUICK_DIFF_GROUPS,
  REOPEN_TEXT,
  RESOLVE_NOT_RUN,
  SCM_ID,
  SCM_LABEL,
  StatusNotices,
  isPairNotice,
  commandTarget,
  contextValueOf,
  deletePrompt,
  docParts,
  isStableView,
  markersPrompt,
  mergeNotice,
  openFailedNotice,
  openPlan,
  originalOf,
  renamedSource,
  resolveNotices,
  runResolve,
  sidesPlan,
  tooltipOf,
  viewText,
} from './git-scm-rules.js';
import { mergeViewNotice, showsMerged } from './merge-view.js';
import { workspaceRel } from './session.js';

export interface GitScm extends vscode.Disposable {
  /** The model's list, status or views may have changed, or the model was replaced (`ControllerDeps.onGitChange`). */
  changed(): void;
  /** The history model's keys changed or it was cleared (`ControllerDeps.onHistoryChange`). */
  historyChanged(): void;
  /** A `sbuild-git` URI; with `commit`, a history document read through the history model (M9). */
  docUri(plainRel: string, oid?: string, commit?: string): vscode.Uri;
  /** What a `sbuild-git` URI this window made shows; undefined for any other. */
  target(uri: vscode.Uri): DocTarget | undefined;
  /** The old path of the rename pair whose new path is `plainRel` (M10); undefined when it is not one. */
  renamedFrom(plainRel: string): string | undefined;
}

/** Reads of one document that may each see a newer model before one answers for the model it started with. */
const MAX_PROVIDE_ATTEMPTS = 3;

function warn(message: string): void {
  vscode.window.showWarningMessage(noticeText(message)).then(undefined, () => {});
}

/** A modal question; undefined when dismissed or when the editor refuses to ask. */
async function ask(message: string, button: string): Promise<string | undefined> {
  try {
    return await vscode.window.showWarningMessage(noticeText(message), { modal: true }, button);
  } catch {
    return undefined;
  }
}

function fileUri(plainRel: string): vscode.Uri | undefined {
  const path = workspaceFilePath(plainRel);
  return path === undefined ? undefined : vscode.Uri.file(path);
}

/** The open editor document of a workspace file, if any. */
function openDocument(plainRel: string): vscode.TextDocument | undefined {
  const path = workspaceFilePath(plainRel);
  if (path === undefined) return undefined;
  return vscode.workspace.textDocuments.find((doc) => doc.uri.scheme === 'file' && doc.uri.path === path);
}

/** The `when` key of the write menus (git-scm-rules.ts `operationContext`). */
const OPERATION_CONTEXT = 'sbuild.git.operation';

/**
 * Registers the provider, the document scheme and the commands. `model` is read on every use: it is replaced at each
 * `WS.start` and undefined without a session, when the groups are empty and the commands do nothing. `history` (M9)
 * serves the history documents the same way, and `writer` (M11) the index writes. `onCommitted`: a commit was made.
 */
export function registerGitScm(
  model: () => GitModel | undefined,
  history: () => HistoryModel | undefined = () => undefined,
  writer: () => GitWriter | undefined = () => undefined,
  onCommitted: () => void = () => {},
): GitScm {
  const docs = new GitDocTable<GitModel>();
  const notices = new StatusNotices<GitModel>();
  const emitter = new vscode.EventEmitter<vscode.Uri>();
  let disposed = false;

  /** The URI strings of the open `sbuild-git` documents. */
  const openGitKeys = (): Set<string> => {
    const keys = new Set<string>();
    for (const doc of vscode.workspace.textDocuments) if (doc.uri.scheme === GIT_SCHEME) keys.add(doc.uri.toString());
    return keys;
  };

  /**
   * A `sbuild-git` URI for the object at `plainRel` (the empty document without `oid`), remembered for its content.
   * With `commit`, a history document: its blob reads through the history model.
   */
  const docUri = (plainRel: string, oid?: string, commit?: string): vscode.Uri => {
    const uri = vscode.Uri.from(docParts(plainRel, oid, commit));
    const key = uri.toString();
    const open = openGitKeys();
    const target: DocTarget = oid === undefined ? { plainRel } : commit === undefined ? { oid, plainRel } : { oid, plainRel, commit };
    // Past its limit the table keeps every URI an open tab shows.
    const added = docs.remember(key, target, (k) => open.has(k));
    // A tab still open on this URI (from an ended session, or restored after a reload) shows the "reopen" line, and
    // the editor reuses that document instead of asking again: tell it to read the URI now that the table knows it.
    if (added && open.has(key)) emitter.fire(uri);
    return uri;
  };

  const readView = async (m: GitModel | HistoryModel, oid: string, plainRel: string): Promise<ObjectView> => {
    try {
      return await m.object(oid, plainRel);
    } catch {
      return { kind: 'failed' };
    }
  };

  /** The history model keeps the texts of open history documents past its cache caps. */
  const syncOpen = (): void => {
    try {
      const h = history();
      if (h === undefined) return;
      const pairs: Array<{ oid: string; plainRel: string }> = [];
      for (const key of openGitKeys()) {
        const target = docs.target(key);
        if (target !== undefined && docSource(target) === 'history') pairs.push({ oid: target.oid as string, plainRel: target.plainRel });
      }
      h.setOpen(pairs);
    } catch {
      // Tried again at the next open or close.
    }
  };

  const content: vscode.TextDocumentContentProvider = {
    onDidChange: emitter.event,
    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
      const key = uri.toString();
      for (let attempt = 0; attempt < MAX_PROVIDE_ATTEMPTS; attempt++) {
        // Looked up on every attempt: a replaced or ended session empties the table.
        const target = docs.target(key);
        if (target === undefined) return REOPEN_TEXT;
        const oid = target.oid;
        if (oid === undefined) return '';
        const m = model();
        if (m === undefined) {
          docs.noteServed(key, undefined, true);
          return REOPEN_TEXT;
        }
        if (docSource(target) === 'history') {
          // A history document: the history model's gate and cache (M9 design 5.5).
          const h = history();
          if (h === undefined) {
            docs.noteServed(key, m, true);
            return REOPEN_TEXT;
          }
          syncOpen();
          const generation = h.generation();
          const view = await readView(h, oid, target.plainRel);
          if (model() !== m || history() !== h || docs.target(key) === undefined) continue;
          const cleared = h.generation() !== generation;
          docs.noteServed(key, m, !cleared && isStableView(view));
          return historyDocText(view, cleared);
        }
        const view = await readView(m, oid, target.plainRel);
        // A view read for an ended or replaced session is not shown; the table and the model are asked again. (A key
        // always names the same path and object, so only whether it is still in the table matters.)
        if (model() !== m || docs.target(key) === undefined) continue;
        docs.noteServed(key, m, isStableView(view));
        return viewText(view);
      }
      return REOPEN_TEXT;
    },
  };

  const sc = vscode.scm.createSourceControl(SCM_ID, SCM_LABEL, vscode.Uri.file(WORKSPACE_ROOT));
  // M11: the commit message box. The editor keeps its text in the host's workspace state (S2, accepted in design 4 가);
  // the code never writes text into it, and only empties it after a commit of that very text (design 5.8).
  sc.inputBox.visible = false;
  sc.acceptInputCommand = { command: GIT_WRITE_COMMANDS.commit, title: '커밋' };
  let shownOperation: string | undefined;
  const groups = GIT_GROUPS.map(({ id, label }) => {
    const group = sc.createResourceGroup(id, label);
    group.hideWhenEmpty = true;
    return { id, group };
  });

  sc.quickDiffProvider = {
    provideOriginalResource(uri: vscode.Uri): vscode.Uri | undefined {
      try {
        const m = model();
        if (m === undefined || uri.scheme !== 'file') return undefined;
        const rel = workspaceRel(uri.path);
        // The changes row (its index blob), else the conflict; a file that is only staged has no original (design 5.5).
        const item = rel === undefined || rel === '' ? undefined : m.itemFor(rel, QUICK_DIFF_GROUPS);
        // A renamed item's original is the index blob at its old path: only there does the model name that blob.
        const original = originalOf(item);
        if (original === undefined) return undefined;
        m.noteQuickDiff();
        return docUri(original.plainRel, original.oid);
      } catch {
        return undefined;
      }
    },
  };

  const toState = (item: GitItem): vscode.SourceControlResourceState | undefined => {
    const uri = fileUri(item.plainRel);
    if (uri === undefined) return undefined;
    return {
      resourceUri: uri,
      contextValue: contextValueOf(item),
      decorations: { tooltip: tooltipOf(item), strikeThrough: item.change === 'deleted' },
      // The row's group goes with the URI: a file in both staged and changes opens the row that was clicked.
      command: { command: GIT_COMMANDS.open, title: OPEN_TITLE, arguments: [uri, { group: item.group }] },
    };
  };

  // Each part of a refresh in its own try: a failure must neither break the model's state update nor skip the
  // document refresh, which is what takes plaintext off the screen when a session ends.
  const refreshDocuments = (m: GitModel | undefined): void => {
    try {
      const open = new Map<string, vscode.Uri>();
      for (const doc of vscode.workspace.textDocuments) if (doc.uri.scheme === GIT_SCHEME) open.set(doc.uri.toString(), doc.uri);
      // A history document does not follow the state: only an unstable view (waiting for a key) is asked again. A state
      // document follows the model's own check, which names a renamed item's HEAD blob at its old path. Without a
      // model (the session ended) nothing is named, so open documents turn to "reopen".
      const names = (target: DocTarget) =>
        docSource(target) === 'history' || (target.oid !== undefined && m?.names(target.oid, target.plainRel) === true);
      for (const key of docs.changed(open.keys(), m, names)) {
        try {
          emitter.fire(open.get(key)!);
        } catch {
          // The next document still gets its refresh.
        }
      }
    } catch {
      // Tried again at the next change.
    }
  };

  const refreshGroups = (m: GitModel | undefined): void => {
    try {
      const items = m?.items() ?? [];
      for (const { id, group } of groups) {
        const states: vscode.SourceControlResourceState[] = [];
        for (const item of items) {
          if (item.group !== id) continue;
          const state = toState(item);
          if (state !== undefined) states.push(state);
        }
        group.resourceStates = states;
      }
    } catch {
      // Tried again at the next change.
    }
  };

  const refreshNotices = (m: GitModel | undefined): void => {
    try {
      for (const line of notices.next(m, m?.status())) {
        warn(line);
        if (isPairNotice(line)) m?.notePairNotice();
      }
    } catch {
      // Tried again at the next change.
    }
  };

  /** The box and the write menus follow the shown state: hidden during rebase, cherry-pick and revert (design 5.7). */
  const refreshWriting = (m: GitModel | undefined): void => {
    try {
      const operation = operationContext(m?.commitView());
      if (operation === shownOperation) return;
      shownOperation = operation;
      sc.inputBox.visible = operation !== 'other';
      if (operation !== 'other') sc.inputBox.placeholder = commitPlaceholder(operation);
      vscode.commands.executeCommand('setContext', OPERATION_CONTEXT, operation).then(undefined, () => {});
    } catch {
      // Tried again at the next change.
    }
  };

  const refresh = (): void => {
    if (disposed) return;
    let m: GitModel | undefined;
    try {
      m = model();
    } catch {
      m = undefined;
    }
    refreshDocuments(m);
    refreshGroups(m);
    refreshNotices(m);
    refreshWriting(m);
  };

  // ---- commands ------------------------------------------------------------------------------

  const showFile = async (plainRel: string): Promise<boolean> => {
    const uri = fileUri(plainRel);
    if (uri === undefined) return false;
    try {
      await vscode.commands.executeCommand('vscode.open', uri);
      return true;
    } catch {
      warn(openFailedNotice(plainRel));
      return false;
    }
  };

  const showDiff = async (left: vscode.Uri, right: vscode.Uri, title: string, plainRel: string): Promise<boolean> => {
    try {
      await vscode.commands.executeCommand('vscode.diff', left, right, title);
      return true;
    } catch {
      warn(openFailedNotice(plainRel));
      return false;
    }
  };

  const finishResolve = (outcome: ResolveOutcome): ResolveOutcome => {
    for (const line of resolveNotices(outcome)) warn(line);
    return outcome;
  };

  /** The command's file. A menu on several selected resources acts on the first, and says so. */
  const targetOf = (args: unknown[]) => {
    const target = commandTarget(args);
    if (target?.multiple) warn(MULTIPLE_NOTICE);
    return target;
  };

  const isDirty = (plainRel: string): boolean => openDocument(plainRel)?.isDirty ?? false;

  /** A conflict's resolve behind `runResolve`: save, the question, a clean editor again, then `run`. */
  const resolveConflict = (
    m: GitModel,
    plainRel: string,
    confirm: (() => Promise<boolean>) | undefined,
    run: () => Promise<ResolveOutcome>,
  ): Promise<ResolveOutcome> =>
    runResolve(plainRel, {
      isDirty: () => isDirty(plainRel),
      save: async () => {
        const doc = openDocument(plainRel);
        return doc === undefined ? true : doc.save();
      },
      confirm,
      live: () => model() === m,
      run,
      notify: warn,
    });

  const open = async (args: unknown[]): Promise<boolean> => {
    const target = targetOf(args);
    const m = model();
    // The clicked row's group, else the open order (design 5.5).
    const item = target === undefined ? undefined : m?.itemFor(target.plainRel, target.group === undefined ? OPEN_ORDER : [target.group]);
    if (item === undefined) return false;
    const plan = openPlan(item);
    if (plan.kind === 'file') return showFile(item.plainRel);
    const right = plan.right === 'workspace' ? fileUri(item.plainRel) : docUri(plan.right.path, plan.right.oid);
    if (right === undefined) return false;
    return showDiff(docUri(plan.leftPath, plan.left), right, plan.title, item.plainRel);
  };

  const compareSides = async (args: unknown[]): Promise<boolean> => {
    const target = targetOf(args);
    const m = model();
    const item = target === undefined ? undefined : m?.itemFor(target.plainRel, ['conflicts']);
    const plan = sidesPlan(item);
    if (item === undefined || plan === undefined) return false;
    return showDiff(docUri(item.plainRel, plan.left), docUri(item.plainRel, plan.right), plan.title, item.plainRel);
  };

  /** The editor of a file just written with markers shows them, or the user is told that it does not. */
  const showMerged = async (plainRel: string): Promise<void> => {
    const uri = fileUri(plainRel);
    if (uri === undefined) return;
    const outcome = await showsMerged({
      text: () => openDocument(plainRel)?.getText(),
      dirty: () => isDirty(plainRel),
      active: () => {
        const doc = openDocument(plainRel);
        return doc !== undefined && vscode.window.activeTextEditor?.document === doc;
      },
      disk: async () => {
        try {
          return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
        } catch {
          // The error names the plaintext path; unreadable is all that is needed.
          return undefined;
        }
      },
      focus: async () => vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup'),
      revert: async () => vscode.commands.executeCommand('workbench.action.files.revert'),
      changed: (ms) =>
        new Promise((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            changes.dispose();
            resolve();
          };
          const timer = setTimeout(done, ms);
          const changes = vscode.workspace.onDidChangeTextDocument((e) => {
            if (e.contentChanges.length > 0 && e.document === openDocument(plainRel)) done();
          });
        }),
    });
    const line = mergeViewNotice(outcome, plainRel);
    if (line !== undefined) warn(line);
  };

  const merge = async (args: unknown[]): Promise<MergeAction> => {
    const target = targetOf(args);
    const m = model();
    if (target === undefined || m === undefined) return 'failed';
    const { plainRel } = target;
    if (m.itemFor(plainRel, ['conflicts'])?.actions !== 'merge') return 'not-applicable';
    let action: MergeAction;
    if (isDirty(plainRel)) {
      // The markers would land under unsaved text, and the next save would overwrite them.
      action = 'unsaved';
    } else {
      try {
        // Asked again by the model right before the write: the host reads can take seconds, and typing meanwhile
        // leaves the disk (and so the engine's check) unchanged.
        action = await m.mergeWithMarkers(plainRel, () => !isDirty(plainRel));
      } catch {
        action = 'failed';
      }
    }
    const line = mergeNotice(action, plainRel);
    if (line !== undefined) warn(line);
    if (action === 'written' && model() === m && (await showFile(plainRel))) await showMerged(plainRel);
    return action;
  };

  // A path that is not a listed conflict goes to the model as it is: it counts it as refused, with nothing saved or asked.

  const markResolved = async (args: unknown[]): Promise<ResolveOutcome> => {
    const target = targetOf(args);
    const m = model();
    if (target === undefined || m === undefined) return RESOLVE_NOT_RUN;
    const { plainRel, confirmed } = target;
    const run = () => m.resolve([plainRel]);
    if (m.itemFor(plainRel, ['conflicts']) === undefined) return finishResolve(await run());
    const confirm = confirmed
      ? undefined
      : async () => !(await m.hasMarkers(plainRel)) || (await ask(markersPrompt(plainRel), MARK_BUTTON)) === MARK_BUTTON;
    return resolveConflict(m, plainRel, confirm, run);
  };

  const keepRemaining = async (args: unknown[]): Promise<ResolveOutcome> => {
    const target = targetOf(args);
    const m = model();
    if (target === undefined || m === undefined) return RESOLVE_NOT_RUN;
    const { plainRel } = target;
    const run = () => m.resolve([plainRel]);
    if (m.itemFor(plainRel, ['conflicts']) === undefined) return finishResolve(await run());
    return resolveConflict(m, plainRel, undefined, run);
  };

  const deleteFile = async (args: unknown[]): Promise<ResolveOutcome> => {
    const target = targetOf(args);
    const m = model();
    if (target === undefined || m === undefined) return RESOLVE_NOT_RUN;
    const { plainRel, confirmed } = target;
    const run = () => m.deleteAndResolve(plainRel);
    if (m.itemFor(plainRel, ['conflicts']) === undefined) return finishResolve(await run());
    // Saved before the question too: a dirty editor of a deleted file would write it back on the next auto-save.
    const confirm = confirmed ? undefined : async () => (await ask(deletePrompt(plainRel), DELETE_BUTTON)) === DELETE_BUTTON;
    return resolveConflict(m, plainRel, confirm, run);
  };

  // ---- staging and commit (M11) ----------------------------------------------------------------

  /** An open editor with unsaved text is saved first; a save that fails or leaves it dirty keeps the path back. */
  const saveForWrite = async (plainRel: string): Promise<boolean> => {
    const doc = openDocument(plainRel);
    if (doc === undefined || !doc.isDirty) return true;
    return (await doc.save()) && !doc.isDirty;
  };

  /** Each selected row, in the group it was found in; one not found keeps its first group and is counted refused. */
  const writeTargets = (m: GitModel, args: unknown[], fallback: readonly ItemGroup[]): WriteTarget[] =>
    commandTargets(args, fallback).map(({ plainRel, groups }) => ({ plainRel, group: m.itemFor(plainRel, groups)?.group ?? groups[0] ?? fallback[0]! }));

  /** Every row of a group header's group, as shown. */
  const groupTargets = (m: GitModel, group: ItemGroup): WriteTarget[] =>
    m
      .items()
      .filter((item) => item.group === group)
      .map((item) => ({ plainRel: item.plainRel, group }));

  const NONE_STAGED: StageOutcome = { staged: 0, failed: 0, refused: 0, unsettled: 0, unsaved: 0 };
  const NONE_UNSTAGED: UnstageOutcome = { unstaged: 0, failed: 0, refused: 0 };

  const stage = async (args: unknown[]): Promise<StageOutcome> => {
    const w = writer();
    const m = model();
    if (w === undefined || m === undefined) return { error: 'no-session' };
    return w.stage(writeTargets(m, args, STAGE_FALLBACK), saveForWrite, isDirty);
  };

  const stageAll = async (args: unknown[]): Promise<StageOutcome> => {
    const w = writer();
    const m = model();
    if (w === undefined || m === undefined) return { error: 'no-session' };
    const group = commandGroup(args);
    if (group !== 'changes' && group !== 'untracked') return NONE_STAGED;
    return w.stage(groupTargets(m, group), saveForWrite, isDirty);
  };

  const unstage = async (args: unknown[]): Promise<UnstageOutcome> => {
    const w = writer();
    const m = model();
    if (w === undefined || m === undefined) return { error: 'no-session' };
    return w.unstage(writeTargets(m, args, UNSTAGE_FALLBACK));
  };

  const unstageAll = async (args: unknown[]): Promise<UnstageOutcome> => {
    const w = writer();
    const m = model();
    if (w === undefined || m === undefined) return { error: 'no-session' };
    if (commandGroup(args) !== 'staged') return NONE_UNSTAGED;
    return w.unstage(groupTargets(m, 'staged'));
  };

  /** The box's text, or the harness's `{ message }`. Returns the result code and the commit id only. */
  const commit = async (args: unknown[]): Promise<CommitOutcome> => {
    const w = writer();
    if (w === undefined) return { result: 'no-session' };
    const fromHarness = commitMessageArg(args);
    const message = fromHarness ?? sc.inputBox.value;
    const outcome = await w.commit(message);
    if (clearsCommitBox(outcome, { fromHarness: fromHarness !== undefined, sent: message, boxNow: sc.inputBox.value })) sc.inputBox.value = '';
    if (outcome.result === 'committed') onCommitted();
    return outcome;
  };

  /** A command that never throws: a throw reads as `fallback`, without its message. */
  const command = <R>(id: string, run: (args: unknown[]) => Promise<R>, fallback: R): vscode.Disposable =>
    vscode.commands.registerCommand(id, async (...args: unknown[]) => {
      try {
        return await run(args);
      } catch {
        return fallback;
      }
    });

  // The menus read the key before any state: without it `!= other` would hold and show the write buttons.
  refreshWriting(undefined);

  const subscriptions = vscode.Disposable.from(
    vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, content),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (doc.uri.scheme === GIT_SCHEME) syncOpen();
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === GIT_SCHEME) syncOpen();
    }),
    command(GIT_COMMANDS.open, open, false),
    command(GIT_COMMANDS.compareSides, compareSides, false),
    command<MergeAction>(GIT_COMMANDS.merge, merge, 'failed'),
    command<ResolveOutcome>(GIT_COMMANDS.markResolved, markResolved, RESOLVE_NOT_RUN),
    command<ResolveOutcome>(GIT_COMMANDS.keepRemaining, keepRemaining, RESOLVE_NOT_RUN),
    command<ResolveOutcome>(GIT_COMMANDS.deleteFile, deleteFile, RESOLVE_NOT_RUN),
    command<StageOutcome>(GIT_WRITE_COMMANDS.stage, stage, { error: 'failed' }),
    command<StageOutcome>(GIT_WRITE_COMMANDS.stageAll, stageAll, { error: 'failed' }),
    command<UnstageOutcome>(GIT_WRITE_COMMANDS.unstage, unstage, { error: 'failed' }),
    command<UnstageOutcome>(GIT_WRITE_COMMANDS.unstageAll, unstageAll, { error: 'failed' }),
    command<CommitOutcome>(GIT_WRITE_COMMANDS.commit, commit, { result: 'failed' }),
    ...groups.map(({ group }) => group),
    sc,
    emitter,
  );

  return {
    changed: refresh,
    historyChanged: () => {
      if (disposed) return;
      syncOpen();
      let m: GitModel | undefined;
      try {
        m = model();
      } catch {
        m = undefined;
      }
      refreshDocuments(m);
    },
    docUri,
    target: (uri) => (uri.scheme === GIT_SCHEME ? docs.target(uri.toString()) : undefined),
    renamedFrom: (plainRel) => {
      try {
        const m = model();
        return m === undefined ? undefined : renamedSource(m, plainRel);
      } catch {
        return undefined;
      }
    },
    dispose: () => {
      disposed = true;
      subscriptions.dispose();
    },
  };
}
