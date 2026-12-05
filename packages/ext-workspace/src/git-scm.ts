/*
 * M4 in the editor: the "SchrodingerBuild" source control provider, read-only `sbuild-git:` documents, quick diff and
 * the six `sbuild.git.*` commands. Editor wiring only: the decisions are in GitModel and git-scm-rules.ts.
 *
 * Plaintext paths appear in this extension's own (container) window: resource labels, tab titles and notices. They
 * never go to a log, a return value for the UI extension or the host. Editor and model errors are swallowed here
 * without their message, which can name a plaintext path.
 */
import { WORKSPACE_ROOT } from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import { type GitItem, type GitModel, type MergeAction, type ObjectView, type ResolveOutcome, workspaceFilePath } from './git-model.js';
import {
  DELETE_BUTTON,
  GIT_COMMANDS,
  GIT_GROUPS,
  GIT_SCHEME,
  GitDocTable,
  MARK_BUTTON,
  OPEN_TITLE,
  REOPEN_TEXT,
  RESOLVE_CANCELLED,
  RESOLVE_NOT_RUN,
  SCM_ID,
  SCM_LABEL,
  StatusNotices,
  commandTarget,
  contextValueOf,
  deletePrompt,
  docParts,
  isStableView,
  itemNames,
  markersPrompt,
  mergeNotice,
  openFailedNotice,
  openPlan,
  originalOf,
  resolveNotices,
  sidesPlan,
  tooltipOf,
  viewText,
} from './git-scm-rules.js';
import { workspaceRel } from './session.js';

export interface GitScm extends vscode.Disposable {
  /** The model's list, status or views may have changed, or the model was replaced (`ControllerDeps.onGitChange`). */
  changed(): void;
}

/** Reads of one document that may each see a newer model before one answers for the model it started with. */
const MAX_PROVIDE_ATTEMPTS = 3;

function warn(message: string): void {
  vscode.window.showWarningMessage(message).then(undefined, () => {});
}

/** A modal question; undefined when dismissed or when the editor refuses to ask. */
async function ask(message: string, button: string): Promise<string | undefined> {
  try {
    return await vscode.window.showWarningMessage(message, { modal: true }, button);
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

/**
 * Registers the provider, the document scheme and the commands. `model` is read on every use: it is replaced at each
 * `WS.start` and undefined without a session, when the groups are empty and the commands do nothing.
 */
export function registerGitScm(model: () => GitModel | undefined): GitScm {
  const docs = new GitDocTable<GitModel>();
  const notices = new StatusNotices<GitModel>();
  const emitter = new vscode.EventEmitter<vscode.Uri>();
  let disposed = false;

  /** A `sbuild-git` URI for the object at `plainRel` (the empty document without `oid`), remembered for its content. */
  const docUri = (plainRel: string, oid?: string): vscode.Uri => {
    const uri = vscode.Uri.from(docParts(plainRel, oid));
    docs.remember(uri.toString(), oid === undefined ? { plainRel } : { oid, plainRel });
    return uri;
  };

  const readView = async (m: GitModel, oid: string, plainRel: string): Promise<ObjectView> => {
    try {
      return await m.object(oid, plainRel);
    } catch {
      return { kind: 'failed' };
    }
  };

  const content: vscode.TextDocumentContentProvider = {
    onDidChange: emitter.event,
    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
      const key = uri.toString();
      const target = docs.target(key);
      if (target === undefined) return REOPEN_TEXT;
      const oid = target.oid;
      if (oid === undefined) return '';
      for (let attempt = 0; attempt < MAX_PROVIDE_ATTEMPTS; attempt++) {
        const m = model();
        if (m === undefined) {
          docs.noteServed(key, undefined, true);
          return REOPEN_TEXT;
        }
        const view = await readView(m, oid, target.plainRel);
        // A view read for an ended or replaced session is not shown; the next model is asked instead.
        if (model() !== m) continue;
        docs.noteServed(key, m, isStableView(view));
        return viewText(view);
      }
      return REOPEN_TEXT;
    },
  };

  const sc = vscode.scm.createSourceControl(SCM_ID, SCM_LABEL, vscode.Uri.file(WORKSPACE_ROOT));
  // Commits happen on the host. The box's text would be kept in the host's workspace state (S6): never set its value.
  sc.inputBox.visible = false;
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
        const item = rel === undefined || rel === '' ? undefined : m.itemFor(rel);
        const oid = originalOf(item);
        if (item === undefined || oid === undefined) return undefined;
        m.noteQuickDiff();
        return docUri(item.plainRel, oid);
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
      decorations: { tooltip: tooltipOf(item), strikeThrough: item.group === 'changes' && item.change === 'deleted' },
      command: { command: GIT_COMMANDS.open, title: OPEN_TITLE, arguments: [uri] },
    };
  };

  const refresh = (): void => {
    if (disposed) return;
    try {
      const m = model();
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
      for (const line of notices.next(m, m?.status())) warn(line);
      const open = new Map<string, vscode.Uri>();
      for (const doc of vscode.workspace.textDocuments) if (doc.uri.scheme === GIT_SCHEME) open.set(doc.uri.toString(), doc.uri);
      const names = (target: { oid?: string; plainRel: string }) =>
        target.oid !== undefined && itemNames(m?.itemFor(target.plainRel), target.oid);
      for (const key of docs.stale(open.keys(), m, names)) emitter.fire(open.get(key)!);
    } catch {
      // A refresh must not break the model's state update; the next change tries again.
    }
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

  const open = async (args: unknown[]): Promise<boolean> => {
    const target = commandTarget(args);
    const m = model();
    const item = target === undefined ? undefined : m?.itemFor(target.plainRel);
    if (item === undefined) return false;
    const plan = openPlan(item);
    if (plan.kind === 'file') return showFile(item.plainRel);
    const right = plan.right === 'workspace' ? fileUri(item.plainRel) : docUri(item.plainRel);
    if (right === undefined) return false;
    return showDiff(docUri(item.plainRel, plan.left), right, plan.title, item.plainRel);
  };

  const compareSides = async (args: unknown[]): Promise<boolean> => {
    const target = commandTarget(args);
    const m = model();
    const item = target === undefined ? undefined : m?.itemFor(target.plainRel);
    const plan = sidesPlan(item);
    if (item === undefined || plan === undefined) return false;
    return showDiff(docUri(item.plainRel, plan.left), docUri(item.plainRel, plan.right), plan.title, item.plainRel);
  };

  const merge = async (args: unknown[]): Promise<MergeAction> => {
    const target = commandTarget(args);
    const m = model();
    if (target === undefined || m === undefined) return 'failed';
    const { plainRel } = target;
    if (m.itemFor(plainRel)?.actions !== 'merge') return 'not-applicable';
    let action: MergeAction;
    if (openDocument(plainRel)?.isDirty) {
      // The markers would land under unsaved text, and the next save would overwrite them.
      action = 'unsaved';
    } else {
      try {
        action = await m.mergeWithMarkers(plainRel);
      } catch {
        action = 'failed';
      }
    }
    const line = mergeNotice(action, plainRel);
    if (line !== undefined) warn(line);
    if (action === 'written' && model() === m) await showFile(plainRel);
    return action;
  };

  const markResolved = async (args: unknown[]): Promise<ResolveOutcome> => {
    const target = commandTarget(args);
    const m = model();
    if (target === undefined || m === undefined) return RESOLVE_NOT_RUN;
    const { plainRel, confirmed } = target;
    if (m.itemFor(plainRel)?.group === 'conflicts') {
      // Saved first, so the marker check and the resolve both see what the editor shows.
      const doc = openDocument(plainRel);
      if (doc?.isDirty) {
        let saved = false;
        try {
          saved = await doc.save();
        } catch {
          saved = false;
        }
        if (!saved || doc.isDirty) {
          warn(mergeNotice('unsaved', plainRel)!);
          return RESOLVE_NOT_RUN;
        }
      }
      if (!confirmed && (await m.hasMarkers(plainRel)) && (await ask(markersPrompt(plainRel), MARK_BUTTON)) !== MARK_BUTTON) {
        return RESOLVE_CANCELLED;
      }
      if (model() !== m) return RESOLVE_NOT_RUN;
    }
    return finishResolve(await m.resolve([plainRel]));
  };

  const keepRemaining = async (args: unknown[]): Promise<ResolveOutcome> => {
    const target = commandTarget(args);
    const m = model();
    if (target === undefined || m === undefined) return RESOLVE_NOT_RUN;
    return finishResolve(await m.resolve([target.plainRel]));
  };

  const deleteFile = async (args: unknown[]): Promise<ResolveOutcome> => {
    const target = commandTarget(args);
    const m = model();
    if (target === undefined || m === undefined) return RESOLVE_NOT_RUN;
    const { plainRel, confirmed } = target;
    if (m.itemFor(plainRel)?.group === 'conflicts') {
      if (!confirmed && (await ask(deletePrompt(plainRel), DELETE_BUTTON)) !== DELETE_BUTTON) return RESOLVE_CANCELLED;
      if (model() !== m) return RESOLVE_NOT_RUN;
    }
    return finishResolve(await m.deleteAndResolve(plainRel));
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

  const subscriptions = vscode.Disposable.from(
    vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, content),
    command(GIT_COMMANDS.open, open, false),
    command(GIT_COMMANDS.compareSides, compareSides, false),
    command<MergeAction>(GIT_COMMANDS.merge, merge, 'failed'),
    command<ResolveOutcome>(GIT_COMMANDS.markResolved, markResolved, RESOLVE_NOT_RUN),
    command<ResolveOutcome>(GIT_COMMANDS.keepRemaining, keepRemaining, RESOLVE_NOT_RUN),
    command<ResolveOutcome>(GIT_COMMANDS.deleteFile, deleteFile, RESOLVE_NOT_RUN),
    ...groups.map(({ group }) => group),
    sc,
    emitter,
  );

  return {
    changed: refresh,
    dispose: () => {
      disposed = true;
      subscriptions.dispose();
    },
  };
}
