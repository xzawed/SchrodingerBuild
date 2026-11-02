import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { ALIVE_FILE, REPO_ROOT, WS } from '@sbuild/ext-protocol';
import { SyncEngine, scanRepoVersions } from '@sbuild/sync';
import * as vscode from 'vscode';
import {
  NOT_SBUILD_CONTAINER,
  WorkspaceController,
  autoSaveProblems,
  autoSaveWarning,
  discardKeys,
  isSbuildContainer,
  parseProjectId,
  workspaceRel,
} from './session.js';

let controller: WorkspaceController | undefined;

function warn(message: string): void {
  void vscode.window.showWarningMessage(message);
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

export function activate(context: vscode.ExtensionContext): void {
  const ctl = new WorkspaceController({
    createEngine: (opts) => new SyncEngine(opts),
    watchWorkspace,
    showWarning: warn,
  });
  controller = ctl;
  const version = String(context.extension.packageJSON.version);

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
    vscode.commands.registerCommand(WS.version, guarded(() => version)),
    vscode.commands.registerCommand(
      WS.scanVersions,
      guarded((args: unknown) => scanRepoVersions(REPO_ROOT, parseProjectId(args))),
    ),
    vscode.commands.registerCommand(
      WS.start,
      guarded(async (...args: unknown[]) => {
        const result = await ctl.start(args);
        lastAutoSaveWarning = '';
        checkAutoSave();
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
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!ctl.active) return;
      if (
        e.affectsConfiguration('files.autoSave') ||
        e.affectsConfiguration('files.autoSaveDelay') ||
        e.affectsConfiguration('workbench.localHistory.enabled')
      ) {
        checkAutoSave();
      }
    }),
  );
}

export async function deactivate(): Promise<void> {
  const ctl = controller;
  controller = undefined;
  await ctl?.stop();
}
