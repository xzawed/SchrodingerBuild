import { existsSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import {
  ALIVE_FILE,
  OUTBOX_ROOT,
  PROJECT_CONFIG_FILE,
  REPO_ROOT,
  UI_GIT,
  UI_GIT_HISTORY,
  UI_REPO,
  WORKSPACE_ROOT,
  WS,
  type CommitArgs,
  type CommitResult,
  type MarkResolvedArgs,
  type MarkResolvedResult,
  type PathGroupsArgs,
  type ReadObjectsArgs,
  type ReadObjectsResult,
  type StageResult,
  type UnstageResult,
  noticeText,
} from '@sbuild/ext-protocol';
import { SyncEngine } from '@sbuild/sync';
import * as vscode from 'vscode';
import { registerLayer2 } from './dev-layer2.js';
import { type GitHost, hostCall, workspaceFilePath } from './git-model.js';
import { GIT_WRITE_TIMEOUT_MS } from './git-write.js';
import type { HistoryHost } from './history-model.js';
import { HostRepoWriter, REPO_APPLY_TIMEOUT_MS, callHost } from './host-repo-writer.js';
import { GLOB_EXCLUDE, GLOB_TIMEOUT_MS, activateLate, activationEventsOf, isGlobPattern } from './late-activation.js';
import { registerGitScm } from './git-scm.js';
import { registerHistoryView } from './history-view.js';
import { syncRecordDir } from './record-folder.js';
import {
  CleanHashes,
  type DocSnapshot,
  NOT_SBUILD_CONTAINER,
  WorkspaceController,
  autoSaveProblems,
  autoSaveWarning,
  cleanNoteOnChange,
  discardKeys,
  diskMatchesText,
  draftInputs,
  isSbuildContainer,
  parseProjectId,
  readProjectConfigFile,
  scanAllVersions,
  terminalProblems,
  terminalWarning,
  workspaceRel,
} from './session.js';

/** True only in the dev build (esbuild.mjs --dev); the default build drops the layer-2 test commands. */
declare const __SBUILD_DEV__: boolean;

let controller: WorkspaceController | undefined;

function warn(message: string): void {
  void vscode.window.showWarningMessage(noticeText(message));
}

function inform(message: string): void {
  void vscode.window.showInformationMessage(noticeText(message));
}

/**
 * Keeps the sha256 of each file document's text as of when it was last clean (opened, saved, back to the
 * saved text, or reloaded from a disk change).
 */
function trackCleanHashes(hashes: CleanHashes): vscode.Disposable {
  const noteIfClean = (doc: vscode.TextDocument) => {
    if (doc.uri.scheme === 'file' && !doc.isDirty) hashes.noteClean(doc.uri.toString(), doc.getText());
  };
  // A clean document's content change is a reload from disk only if the disk holds that text and the
  // document is still clean at that version once the read is done; otherwise it may be the user's edit.
  const noteIfDiskMatches = async (doc: vscode.TextDocument) => {
    const rel = workspaceRel(doc.uri.path);
    if (doc.uri.scheme !== 'file' || rel === undefined || rel === '') return;
    const text = doc.getText();
    const version = doc.version;
    if (!(await diskMatchesText(doc.uri.fsPath, text))) return;
    if (!doc.isClosed && !doc.isDirty && doc.version === version) hashes.noteClean(doc.uri.toString(), text);
  };
  for (const doc of vscode.workspace.textDocuments) noteIfClean(doc);
  return vscode.Disposable.from(
    vscode.workspace.onDidOpenTextDocument(noteIfClean),
    vscode.workspace.onDidSaveTextDocument(noteIfClean),
    vscode.workspace.onDidChangeTextDocument((e) => {
      switch (cleanNoteOnChange({ contentChanges: e.contentChanges.length, isDirty: e.document.isDirty })) {
        case 'note':
          noteIfClean(e.document);
          break;
        case 'verify-disk':
          void noteIfDiskMatches(e.document);
          break;
      }
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => hashes.forget(doc.uri.toString())),
  );
}

/** Untitled editors are in the window's list, which this extension host sees too (session-end spike S2). */
function unsavedDocs(): DocSnapshot[] {
  return vscode.workspace.textDocuments
    .filter((doc) => doc.isDirty || doc.isUntitled)
    .map((doc) => ({
      uri: doc.uri.toString(),
      scheme: doc.uri.scheme,
      path: doc.uri.path,
      isDirty: doc.isDirty,
      text: doc.getText(),
    }));
}

function inSbuildContainer(): boolean {
  return isSbuildContainer({
    remoteName: vscode.env.remoteName,
    folderPaths: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.path),
    runDirExists: existsSync(dirname(ALIVE_FILE)),
  });
}

function watchWorkspace(onChange: (plainRel: string) => void): vscode.Disposable {
  const folder = vscode.workspace.workspaceFolders![0];
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*'));
  const forward = (uri: vscode.Uri) => {
    const rel = workspaceRel(uri.path);
    if (rel !== undefined) onChange(rel);
  };
  return vscode.Disposable.from(
    watcher.onDidCreate(forward),
    watcher.onDidChange(forward),
    watcher.onDidDelete(forward),
    watcher,
  );
}

/**
 * The UI extension's M9 history commands and M4's `readObjects`, for the history model. They receive commit ids the
 * host issued, encrypted repo paths and blob ids only. A command that has not answered in 30 s counts as failed.
 */
function historyHost(): HistoryHost {
  return {
    refs: () => hostCall(() => vscode.commands.executeCommand<unknown>(UI_GIT_HISTORY.refs)),
    log: (args) => hostCall(() => vscode.commands.executeCommand<unknown>(UI_GIT_HISTORY.log, args)),
    changes: (args) => hostCall(() => vscode.commands.executeCommand<unknown>(UI_GIT_HISTORY.changes, args)),
    compare: (args) => hostCall(() => vscode.commands.executeCommand<unknown>(UI_GIT_HISTORY.compare, args)),
    readObjects: (ids) => {
      const args: ReadObjectsArgs = { ids };
      return hostCall(() => vscode.commands.executeCommand<ReadObjectsResult>(UI_GIT.readObjects, args));
    },
  };
}

/**
 * The UI extension's git commands. They receive object ids and encrypted repo paths only; the workspace file is
 * read here in the container. A command that has not answered in time counts as failed: 30 s for a read, 150 s for an
 * index write. The host answers each sooner (`READ_DEADLINE_MS` and `WRITE_DEADLINE_MS` in `ext-ui`).
 */
function gitHost(): GitHost {
  return {
    readObjects: (ids) => {
      const args: ReadObjectsArgs = { ids };
      return hostCall(() => vscode.commands.executeCommand<ReadObjectsResult>(UI_GIT.readObjects, args));
    },
    markResolved: (paths) => {
      const args: MarkResolvedArgs = { paths };
      return hostCall(() => vscode.commands.executeCommand<MarkResolvedResult>(UI_GIT.markResolved, args), GIT_WRITE_TIMEOUT_MS);
    },
    // M11: encrypted path groups, the digest and the message.
    stage: (groups) => {
      const args: PathGroupsArgs = { groups };
      return hostCall(() => vscode.commands.executeCommand<StageResult>(UI_GIT.stage, args), GIT_WRITE_TIMEOUT_MS);
    },
    unstage: (groups) => {
      const args: PathGroupsArgs = { groups };
      return hostCall(() => vscode.commands.executeCommand<UnstageResult>(UI_GIT.unstage, args), GIT_WRITE_TIMEOUT_MS);
    },
    commit: (args: CommitArgs) => hostCall(() => vscode.commands.executeCommand<CommitResult>(UI_GIT.commit, args), GIT_WRITE_TIMEOUT_MS),
    readWorkspaceFile: async (plainRel) => {
      const path = workspaceFilePath(plainRel);
      if (path === undefined) return undefined;
      try {
        return Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(path)));
      } catch {
        // The error names the plaintext path; absent or unreadable is all the caller needs.
        return undefined;
      }
    },
    statWorkspaceFile: async (plainRel) => {
      const path = workspaceFilePath(plainRel);
      if (path === undefined) return undefined;
      let stat: vscode.FileStat;
      try {
        stat = await vscode.workspace.fs.stat(vscode.Uri.file(path));
      } catch (error) {
        // A file that is gone is no rename candidate; any other failure leaves the pairing screen incomplete. The
        // error is not passed on: its message names the plaintext path.
        if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') return undefined;
        throw new Error('stat failed');
      }
      // Regular files only, not through a link.
      const regular = (stat.type & vscode.FileType.File) !== 0 && (stat.type & vscode.FileType.SymbolicLink) === 0;
      return regular ? { size: stat.size, mtimeMs: stat.mtime } : undefined;
    },
  };
}

let lastAutoSaveWarning = '';

function checkAutoSave(): void {
  const files = vscode.workspace.getConfiguration('files');
  const problems = autoSaveProblems({
    autoSave: files.get('autoSave'),
    autoSaveDelay: files.get('autoSaveDelay'),
    localHistoryEnabled: vscode.workspace.getConfiguration('workbench').get('localHistory.enabled'),
  });
  const key = problems.join(',');
  if (key === lastAutoSaveWarning) return;
  lastAutoSaveWarning = key;
  if (problems.length > 0) warn(autoSaveWarning(problems));
}

let lastTerminalWarning = '';

function checkTerminal(): void {
  const terminal = vscode.workspace.getConfiguration('terminal.integrated');
  const problems = terminalProblems({
    enablePersistentSessions: terminal.get('enablePersistentSessions'),
    persistentSessionReviveProcess: terminal.get('persistentSessionReviveProcess'),
    shellIntegrationHistory: terminal.get('shellIntegration.history'),
  });
  const key = problems.join(',');
  if (key === lastTerminalWarning) return;
  lastTerminalWarning = key;
  if (problems.length > 0) warn(terminalWarning(problems));
}

/**
 * Starts the extensions whose workspaceContains event the extension host checked while /workspace was still empty
 * (late-activation.ts). Runs after WS.start or import has filled the folder, until `running` turns false. Nothing is
 * shown or returned: an extension that fails to start reports it itself.
 */
async function activateLateExtensions(selfId: string, running: () => boolean): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder === undefined) return;
  const exists = async (pattern: string): Promise<boolean> => {
    if (!isGlobPattern(pattern)) {
      try {
        await vscode.workspace.fs.stat(vscode.Uri.joinPath(folder.uri, pattern));
        return true;
      } catch {
        return false;
      }
    }
    const cancel = new vscode.CancellationTokenSource();
    const timer = setTimeout(() => cancel.cancel(), GLOB_TIMEOUT_MS);
    try {
      return (await vscode.workspace.findFiles(new vscode.RelativePattern(folder, pattern), GLOB_EXCLUDE, 1, cancel.token)).length > 0;
    } finally {
      clearTimeout(timer);
      cancel.dispose();
    }
  };
  await activateLate({
    extensions: vscode.extensions.all.map((e) => ({ id: e.id, isActive: e.isActive, activationEvents: activationEventsOf(e.packageJSON) })),
    selfId,
    exists,
    running,
    activate: async (id) => {
      await vscode.extensions.getExtension(id)?.activate();
    },
  });
}

export function activate(context: vscode.ExtensionContext): void {
  // Set once the source control exists; the model only changes after WS.start, which comes later.
  let gitChanged = (): void => {};
  let historyChanged = (): void => {};
  let headMoved = (): void => {};
  const hashes = new CleanHashes();
  const ctl = new WorkspaceController({
    createEngine: (opts) => new SyncEngine(opts),
    recordRoot: syncRecordDir(),
    // M7: /repo is read-only here; the UI extension applies the engine's writes to the clone.
    createRepoWriter: () =>
      new HostRepoWriter({
        outboxRoot: OUTBOX_ROOT,
        repoRoot: REPO_ROOT,
        call: (args) => callHost(() => vscode.commands.executeCommand(UI_REPO.apply, args), REPO_APPLY_TIMEOUT_MS),
      }),
    watchWorkspace,
    editorDrafts: () => draftInputs(unsavedDocs(), hashes),
    showWarning: warn,
    showInfo: inform,
    readProjectConfig: () => readProjectConfigFile(posix.join(WORKSPACE_ROOT, PROJECT_CONFIG_FILE)),
    git: gitHost(),
    onGitChange: () => gitChanged(),
    history: historyHost(),
    onHistoryChange: () => historyChanged(),
  });
  controller = ctl;
  const gitScm = registerGitScm(
    () => ctl.git,
    () => ctl.history,
    () => ctl.writer,
    () => headMoved(),
  );
  gitChanged = () => gitScm.changed();
  const historyView = registerHistoryView(() => ctl.history, gitScm);
  historyChanged = () => {
    gitScm.historyChanged();
    historyView.changed();
  };
  headMoved = () => historyView.headMoved();
  const version = String(context.extension.packageJSON.version);
  const sessionRunning = (): boolean => ctl.active && !ctl.locked;

  const guarded =
    <A extends unknown[], R>(fn: (...args: A) => R, carriesKeys = false) =>
    (...args: A): R => {
      if (!inSbuildContainer()) {
        if (carriesKeys) discardKeys(args);
        throw new Error(NOT_SBUILD_CONTAINER);
      }
      return fn(...args);
    };

  context.subscriptions.push(
    gitScm,
    historyView,
    trackCleanHashes(hashes),
    // Dev build only (Linux agent layer 2); esbuild drops dev-layer2.ts from the default build.
    ...(__SBUILD_DEV__ && process.env.SBUILD_LAYER2 === '1' ? [registerLayer2(hashes)] : []),
    vscode.commands.registerCommand(WS.version, guarded(() => version)),
    vscode.commands.registerCommand(
      WS.scanVersions,
      guarded((args: unknown) => scanAllVersions(parseProjectId(args))),
    ),
    vscode.commands.registerCommand(
      WS.start,
      guarded(async (...args: unknown[]) => {
        const result = await ctl.start(args);
        lastAutoSaveWarning = '';
        checkAutoSave();
        lastTerminalWarning = '';
        checkTerminal();
        void activateLateExtensions(context.extension.id, sessionRunning).catch(() => undefined);
        return result;
      }, true),
    ),
    vscode.commands.registerCommand(WS.ping, guarded(() => ctl.ping())),
    vscode.commands.registerCommand(
      WS.addKeys,
      guarded(async (...args: unknown[]) => {
        await ctl.addKeys(args);
      }, true),
    ),
    vscode.commands.registerCommand(
      WS.repoChanged,
      guarded((args: unknown) => {
        ctl.repoChanged(args);
      }),
    ),
    vscode.commands.registerCommand(WS.stop, guarded(() => ctl.stop())),
    vscode.commands.registerCommand(WS.flush, guarded(() => ctl.flush())),
    vscode.commands.registerCommand(WS.rekey, guarded(() => ctl.rekey())),
    vscode.commands.registerCommand(
      WS.importCode,
      guarded(async () => {
        const result = await ctl.importCode();
        if (result.ok) void activateLateExtensions(context.extension.id, sessionRunning).catch(() => undefined);
        return result;
      }),
    ),
    vscode.commands.registerCommand(
      WS.gitState,
      guarded((args: unknown) => {
        // A state does not say where HEAD is, but one comes after it has moved.
        if (ctl.gitState(args)) headMoved();
      }),
    ),
    vscode.commands.registerCommand(WS.gitSummary, guarded(() => ctl.gitSummary())),
    vscode.commands.registerCommand(WS.historySummary, guarded(() => historyView.summary())),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!ctl.active) return;
      if (
        e.affectsConfiguration('files.autoSave') ||
        e.affectsConfiguration('files.autoSaveDelay') ||
        e.affectsConfiguration('workbench.localHistory.enabled')
      ) {
        checkAutoSave();
      }
      if (
        e.affectsConfiguration('terminal.integrated.enablePersistentSessions') ||
        e.affectsConfiguration('terminal.integrated.persistentSessionReviveProcess') ||
        e.affectsConfiguration('terminal.integrated.shellIntegration.history')
      ) {
        checkTerminal();
      }
    }),
  );
}

export async function deactivate(): Promise<void> {
  const ctl = controller;
  controller = undefined;
  await ctl?.close();
}
