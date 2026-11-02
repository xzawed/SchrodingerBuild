import type { ServerClient } from '@sbuild/edit-client';
import { WS } from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import { removeContainer } from './docker.js';
import type { UiContext } from './extension.js';
import type { EndSessionReason } from './notices.js';
import { BUTTONS } from './prompt-ids.js';
import { activeKey, installAttemptsKey, noticeKey, type ActiveRecord } from './state-keys.js';

const WS_STOP_TIMEOUT_MS = 15_000;
const MAX_CLOSE_ROUNDS = 200;

export interface EndTarget {
  name: string;
  record: ActiveRecord;
  client: ServerClient;
  token: string | undefined;
  /** Status checks, pings and the repo watcher. */
  stopLoops(): void;
}

function tabUri(tab: vscode.Tab): vscode.Uri | undefined {
  const input = tab.input;
  if (input instanceof vscode.TabInputText) return input.uri;
  if (input instanceof vscode.TabInputTextDiff) return input.modified;
  if (input instanceof vscode.TabInputNotebook) return input.uri;
  if (input instanceof vscode.TabInputNotebookDiff) return input.modified;
  if (input instanceof vscode.TabInputCustom) return input.uri;
  return undefined;
}

function dirtyTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter((t) => t.isDirty));
}

export function untitledEditorCount(): number {
  return vscode.window.tabGroups.all
    .flatMap((g) => g.tabs)
    .filter((t) => tabUri(t)?.scheme === 'untitled').length;
}

/**
 * For `stopped`: asks before untitled editors are thrown away. Cancelling leaves the session running.
 * Runs before the loops stop, so a slow answer does not starve the container's liveness.
 */
export async function confirmStop(ctx: UiContext): Promise<boolean> {
  const n = untitledEditorCount();
  if (n === 0) return true;
  const choice = await ctx.prompts.message(
    'untitledModal',
    'warn',
    `SchrodingerBuild: 제목 없는 편집기 ${n}개는 저장되지 않습니다.`,
    { modal: true },
    BUTTONS.untitledModal.continue,
  );
  return choice === BUTTONS.untitledModal.continue;
}

/** Closes every dirty editor without saving, so no hot exit backup is left once the window switches. */
async function revertAndCloseDirty(): Promise<void> {
  for (let round = 0; round < MAX_CLOSE_ROUNDS; round++) {
    const tab = dirtyTabs()[0];
    if (tab === undefined) return;
    const uri = tabUri(tab);
    try {
      if (uri !== undefined) {
        await vscode.commands.executeCommand('vscode.open', uri, { viewColumn: tab.group.viewColumn, preview: false });
      } else {
        await vscode.window.tabGroups.close(tab, true);
        continue;
      }
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    } catch {
      // Try the next round; the loop is bounded.
    }
  }
}

async function withTimeout<T>(p: Thenable<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(p),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function endSession(ctx: UiContext, target: EndTarget, reason: EndSessionReason): Promise<void> {
  const { name, record, client } = target;
  // A stop pressed early in setup arrives before the window has read its token.
  const token = target.token ?? (await ctx.tokens.get(record.projectId, record.cloneId).catch(() => undefined));
  ctx.log(`ending the editing session: ${reason}`);

  // 1. Loops
  target.stopLoops();

  // 2. Save what can be saved while the workspace extension still holds the keys. Untitled editors were
  // confirmed already (confirmStop); saveFiles skips them instead of opening Save As dialogs.
  if (reason === 'stopped') {
    try {
      await vscode.commands.executeCommand('workbench.action.files.saveFiles');
    } catch {
      // Continue ending the session.
    }
  }

  // 3. Let the workspace extension flush and drop its keys. A gone container cannot answer; waiting
  // for the timeout only kept the window on a dead remote for 15 s.
  if (reason !== 'container_gone') {
    try {
      await withTimeout(vscode.commands.executeCommand(WS.stop), WS_STOP_TIMEOUT_MS);
    } catch {
      // The container is removed next anyway.
    }
  }

  // 4. Remaining dirty editors (untitled included) are closed unsaved.
  await revertAndCloseDirty();

  // 5. Container
  if (!(await removeContainer(name).catch(() => false))) ctx.log(`docker rm -f ${name} failed`);

  // 6. Token
  try {
    if (reason === 'stopped') {
      if (token !== undefined) await client.endEditSession(token).catch(() => {});
      await ctx.tokens.delete(record.projectId, record.cloneId);
    } else if (reason === 'expired' || reason === 'revoked') {
      await ctx.tokens.delete(record.projectId, record.cloneId);
    }
  } catch {
    // SecretStorage failures must not keep the window in the container.
  }

  // 7. State
  await ctx.ext.globalState.update(noticeKey(record.clonePath), reason);
  await ctx.ext.globalState.update(activeKey(name), undefined);
  await ctx.ext.globalState.update(installAttemptsKey(name), undefined);

  // 8. Back to the ciphertext view; the local window shows the notice (9).
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(record.clonePath), { forceNewWindow: false });
}
