import { join } from 'node:path';
import * as vscode from 'vscode';
import { ATTACHED_CONTAINER } from './container.js';
import { ContainerWindow } from './container-window.js';
import { activateLocalWindow, connect, logoutLocal, startEditing, stopEditingLocal } from './local-window.js';
import { failureSummary } from './notices.js';
import { TokenStore } from './secrets.js';

export interface UiContext {
  ext: vscode.ExtensionContext;
  out: vscode.OutputChannel;
  status: vscode.StatusBarItem;
  tokens: TokenStore;
  /** Extension version; also the dev image tag. */
  version: string;
  resourcesDir: string;
  /** Output channel line. Never secrets, plaintext names or contents. */
  log(message: string): void;
}

export function activate(context: vscode.ExtensionContext): void {
  const out = vscode.window.createOutputChannel('SchrodingerBuild');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  context.subscriptions.push(out, status);
  const ctx: UiContext = {
    ext: context,
    out,
    status,
    tokens: new TokenStore(context.secrets),
    version: String(context.extension.packageJSON.version),
    resourcesDir: join(context.extensionPath, 'resources'),
    log: (message) => out.appendLine(`[${new Date().toISOString()}] ${message}`),
  };

  const remote = vscode.env.remoteName;
  const containerWindow = remote === ATTACHED_CONTAINER ? ContainerWindow.create(ctx) : undefined;
  const local = remote === undefined;

  const notHere = () =>
    void vscode.window.showInformationMessage(
      containerWindow !== undefined ? 'SchrodingerBuild: 이미 편집 중입니다.' : 'SchrodingerBuild: 저장소를 연 로컬 창에서 실행하세요.',
    );
  const guard = (fn: () => Promise<void>) => async () => {
    try {
      await fn();
    } catch (err) {
      ctx.log(`command failed: ${failureSummary(err)}`);
      void vscode.window.showErrorMessage('SchrodingerBuild: 명령을 실행하지 못했습니다. 출력 창을 확인하세요.');
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('sbuild.connect', guard(async () => (local ? connect(ctx) : notHere()))),
    vscode.commands.registerCommand('sbuild.startEditing', guard(async () => (local ? startEditing(ctx) : notHere()))),
    vscode.commands.registerCommand(
      'sbuild.stopEditing',
      guard(async () => {
        if (containerWindow !== undefined) await containerWindow.requestStop();
        else if (local) await stopEditingLocal(ctx);
        else notHere();
      }),
    ),
    vscode.commands.registerCommand(
      'sbuild.logout',
      guard(async () => {
        if (containerWindow !== undefined) await containerWindow.requestStop();
        else await logoutLocal(ctx);
      }),
    ),
  );

  if (containerWindow !== undefined) void containerWindow.start();
  else if (local) void activateLocalWindow(ctx).catch(() => ctx.log('local window setup failed'));
}

export function deactivate(): void {
  // Closing a container window leaves the container; the local window offers to reconnect or clean up.
}
