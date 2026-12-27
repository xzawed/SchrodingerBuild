import { noticeText } from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import type { InputId, MessageId, PickFolderId, PickId } from './prompt-ids.js';

export type Severity = 'info' | 'warn' | 'error';

/** Every input box, quick pick and notification of the flows goes through this. */
export interface Prompter {
  input(id: InputId, options: vscode.InputBoxOptions): Thenable<string | undefined>;
  pick<T extends vscode.QuickPickItem>(id: PickId, items: readonly T[], options: vscode.QuickPickOptions): Thenable<T | undefined>;
  message(
    id: MessageId,
    severity: Severity,
    message: string,
    options: vscode.MessageOptions | undefined,
    ...items: string[]
  ): Thenable<string | undefined>;
  /** One local folder; its absolute path, or undefined when cancelled. */
  pickFolder(id: PickFolderId, options: { title: string; openLabel: string }): Thenable<string | undefined>;
}

function showMessage(severity: Severity, message: string, ...items: string[]): Thenable<string | undefined> {
  if (severity === 'info') return vscode.window.showInformationMessage(noticeText(message), ...items);
  if (severity === 'warn') return vscode.window.showWarningMessage(noticeText(message), ...items);
  return vscode.window.showErrorMessage(noticeText(message), ...items);
}

function showMessageWith(
  severity: Severity,
  message: string,
  options: vscode.MessageOptions,
  ...items: string[]
): Thenable<string | undefined> {
  if (severity === 'info') return vscode.window.showInformationMessage(noticeText(message), options, ...items);
  if (severity === 'warn') return vscode.window.showWarningMessage(noticeText(message), options, ...items);
  return vscode.window.showErrorMessage(noticeText(message), options, ...items);
}

/** The real editor UI. */
export const vscodePrompter: Prompter = {
  input: (_id, options) => vscode.window.showInputBox(options),
  pick: (_id, items, options) => vscode.window.showQuickPick(items, options),
  message: (_id, severity, message, options, ...items) =>
    options === undefined ? showMessage(severity, message, ...items) : showMessageWith(severity, message, options, ...items),
  pickFolder: async (_id, { title, openLabel }) => {
    const picked = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, title, openLabel });
    const uri = picked?.[0];
    return uri?.scheme === 'file' ? uri.fsPath : undefined;
  },
};
