import type { ServerClient } from '@sbuild/edit-client';
import { WS, type SaveDraftsResult, type UntitledDraft } from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import { endTrust, scanClone, type CloneScan } from './clone-check.js';
import { sessionDataDirs } from './container.js';
import { cloneContainerCount, containerGone, removeContainer } from './docker.js';
import {
  END_CLONE_SCAN_TIMEOUT_MS,
  END_CLOSE_TIMEOUT_MS,
  END_DRAFTS_TIMEOUT_MS,
  END_HOST_CLEANUP_TIMEOUT_MS,
  END_REMOVE_TIMEOUT_MS,
  END_SAVE_TIMEOUT_MS,
  END_TOKEN_DELETE_TIMEOUT_MS,
  END_TOKEN_TIMEOUT_MS,
  WS_STOP_TIMEOUT_MS,
  confirmedGone,
  dropsSessionRecord,
  endStateWrites,
  reopenDecision,
  tokenAtEnd,
  writesDrafts,
} from './end-rules.js';
import type { UiContext } from './extension.js';
import { safeErrorName, type EndSessionReason } from './notices.js';
import { BUTTONS } from './prompt-ids.js';
import { cleanupIfGoneWithin } from './repo-apply.js';
import { updateTogether } from './state-batch.js';
import type { ActiveRecord, CloneTrust } from './state-keys.js';

const MAX_CLOSE_ROUNDS = 200;

export interface EndTarget {
  name: string;
  record: ActiveRecord;
  client: ServerClient;
  token: string | undefined;
  /** Status checks, pings and the repo watcher. */
  stopLoops(): void;
  /** M7 design 5.6: no new repo apply call; waits up to END_REPO_APPLY_WAIT_MS for the calls already taken. */
  closeRepoApply(): Promise<void>;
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

export interface UntitledTab {
  tab: vscode.Tab;
  uri: vscode.Uri;
  /** Text editors only; notebooks and custom editors have no text document. */
  isText: boolean;
}

export function untitledTabs(): UntitledTab[] {
  const out: UntitledTab[] = [];
  for (const tab of vscode.window.tabGroups.all.flatMap((g) => g.tabs)) {
    const uri = tabUri(tab);
    if (uri?.scheme !== 'untitled') continue;
    const isText = tab.input instanceof vscode.TabInputText || tab.input instanceof vscode.TabInputTextDiff;
    out.push({ tab, uri, isText });
  }
  return out;
}

/** Untitled text documents that hold content, for WS.saveDrafts. Never logged. */
export function untitledDrafts(): UntitledDraft[] {
  const out: UntitledDraft[] = [];
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.scheme !== 'untitled') continue;
    const text = doc.getText();
    if (text.length === 0) continue;
    out.push({ name: doc.uri.path.split('/').pop() || 'Untitled', text });
  }
  return out;
}

const countText = (v: unknown): string => (typeof v === 'number' ? String(v) : 'n/a');

/** Closes every dirty editor without saving, so no hot exit backup is left once the window switches. */
async function revertAndCloseDirty(abort: { aborted: boolean }): Promise<void> {
  for (let round = 0; round < MAX_CLOSE_ROUNDS && !abort.aborted; round++) {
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
      if (abort.aborted) return;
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

/** `tokenAtEnd` says what is done. The server session ends first, then the token leaves SecretStorage. */
async function endToken(ctx: UiContext, target: EndTarget, reason: EndSessionReason): Promise<void> {
  const { record, client } = target;
  const todo = tokenAtEnd(reason);
  if (todo === 'keep') return;
  try {
    if (todo === 'revoke') {
      const revoke = async () => {
        // A stop pressed early in setup arrives before the window has read its token.
        const token = target.token ?? (await ctx.tokens.get(record.projectId, record.cloneId, client.baseUrl).catch(() => undefined));
        if (token !== undefined) await client.endEditSession(token).catch(() => {});
      };
      if ((await withTimeout(revoke().then(() => true).catch(() => true), END_TOKEN_TIMEOUT_MS)) === undefined) {
        ctx.log('ending the server session timed out');
      }
    }
    const deleting = ctx.tokens.delete(record.projectId, record.cloneId).then(() => true);
    if ((await withTimeout(deleting, END_TOKEN_DELETE_TIMEOUT_MS)) === undefined) ctx.log('token delete timed out');
  } catch {
    // SecretStorage failures must not keep the window in the container.
  }
}

/** Counts only. */
async function hostCleanup(ctx: UiContext, record: ActiveRecord): Promise<void> {
  try {
    // Stops walking at the limit, so it removes nothing once the next session may be using the outbox.
    const result = await cleanupIfGoneWithin({
      clonePath: record.clonePath,
      outboxPath: sessionDataDirs(record).outbox,
      containers: () => cloneContainerCount(record.cloneId),
      timeoutMs: END_HOST_CLEANUP_TIMEOUT_MS,
    });
    if (result === 'timed-out') ctx.log('end: host cleanup timed out');
    else if (result === 'skipped') ctx.log('end: host cleanup skipped (a container of the clone exists)');
    else ctx.log(`end: host cleanup outbox=${result.outbox} temps=${result.temps}`);
  } catch (err) {
    ctx.log(`end: host cleanup failed: ${safeErrorName(err)}`);
  }
}

export async function endSession(ctx: UiContext, target: EndTarget, reason: EndSessionReason): Promise<void> {
  const { name, record } = target;
  ctx.log(`ending the editing session: ${reason}`);
  const startedAt = performance.now();

  // 1. Loops
  target.stopLoops();

  // 2. Save what can be saved while the workspace extension still holds the keys. saveFiles skips
  // untitled editors instead of opening Save As dialogs; their content goes into the drafts (3).
  if (reason === 'stopped') {
    try {
      const saving = Promise.resolve(vscode.commands.executeCommand('workbench.action.files.saveFiles')).then(() => true);
      if ((await withTimeout(saving, END_SAVE_TIMEOUT_MS)) === undefined) ctx.log('saving files timed out');
    } catch {
      // Continue ending the session.
    }
  }

  // 3. Unsaved editors become encrypted drafts on the host. Only the counts come back.
  if (writesDrafts(reason)) {
    try {
      const saving = Promise.resolve(
        vscode.commands.executeCommand<Partial<SaveDraftsResult> | undefined>(WS.saveDrafts, { untitled: untitledDrafts() }),
      ).then((result) => ({ result }));
      const done = await withTimeout(saving, END_DRAFTS_TIMEOUT_MS);
      ctx.log(
        done === undefined
          ? 'drafts timed out'
          : `drafts saved=${countText(done.result?.saved)} failed=${countText(done.result?.failed)}`,
      );
    } catch (err) {
      ctx.log(`drafts failed: ${safeErrorName(err)}`);
    }
  }

  // 4. Let the workspace extension flush and drop its keys. A gone container cannot answer. A
  // saveDrafts still running past its limit delays WS.stop in the workspace; this limit bounds both.
  if (reason !== 'container_gone') {
    try {
      const stopping = Promise.resolve(vscode.commands.executeCommand(WS.stop)).then(() => true);
      ctx.log(`end: WS.stop ${(await withTimeout(stopping, WS_STOP_TIMEOUT_MS)) === undefined ? 'timed out' : 'done'}`);
    } catch {
      // The container is removed next anyway.
      ctx.log('end: WS.stop failed');
    }
  } else {
    ctx.log('end: WS.stop skipped');
  }

  // 4b. M7 design 5.6: the last sync of step 4 wrote through the host; from here no new write reaches the clone. The
  // calls already taken get END_REPO_APPLY_WAIT_MS, then nothing more is renamed into the clone.
  await target.closeRepoApply().catch(() => undefined);
  ctx.log('end: repo apply closed');

  // 5. Remaining dirty editors (untitled included) are closed unsaved.
  // After the limit no revert or close runs, also from a round still awaiting the editor.
  const closing = { aborted: false };
  await withTimeout(revertAndCloseDirty(closing), END_CLOSE_TIMEOUT_MS);
  closing.aborted = true;

  // 6. Container and token side by side
  const remove = async (): Promise<boolean> => {
    const from = performance.now();
    const ok = await withTimeout(
      removeContainer(name, END_REMOVE_TIMEOUT_MS).catch(() => false),
      END_REMOVE_TIMEOUT_MS,
    );
    if (ok !== true) ctx.log(`docker rm -f ${name} ${ok === undefined ? 'timed out' : 'failed'}`);
    // M3-B design 5.12: only a container confirmed gone can no longer write into the clone.
    return confirmedGone(from, (limitMs) => withTimeout(containerGone(name, limitMs), limitMs));
  };
  const [removed] = await Promise.all([remove(), endToken(ctx, target, reason)]);
  ctx.log(`end: container removed=${removed}`);

  // 7-8. Back to the ciphertext view; the local window shows the notice (9). M3-B design 5.12: only a clone with
  // no new foreign entries reopens, and only after the container is confirmed gone.
  ctx.log(`session ended: ${reason} cleanup=${Math.round(performance.now() - startedAt)} ms`);
  let scan: CloneScan | undefined;
  if (removed) {
    // M7 design 5.8: the outbox and the host's `.sbtmp-` files, before the scan; only with no container of the clone.
    await hostCleanup(ctx, record);
    try {
      scan = await scanClone(record.clonePath, { deadlineMs: END_CLONE_SCAN_TIMEOUT_MS });
    } catch (err) {
      ctx.log(`clone scan failed: ${safeErrorName(err)}`);
    }
  }
  const decision = reopenDecision({ removed, scan, baseline: record.cloneBaseline ?? 'unknown' });
  // The clone's lasting record: trusted again only after a clean check or an explicit open (M3-B design 5.12).
  const trust = async (outcome: 'open' | 'accepted' | 'flagged' | 'stay'): Promise<CloneTrust> => {
    // Never trusted while any container of this clone exists: another window may have started one meanwhile.
    const clear = outcome !== 'open' && outcome !== 'accepted' ? true : (await cloneContainerCount(record.cloneId).catch(() => undefined)) === 0;
    return endTrust(record.cloneBaseline ?? 'unknown', clear ? outcome : 'flagged', scan, record.clonePath);
  };
  // The only global state write of the end flow, once the slow work and the prompt are done (endStateWrites). The
  // record, with the clone baseline, stays until then: if the editor dies during the scan or the prompt, the next
  // start still compares against it (M3-B design 5.12).
  const writeState = async (clone: CloneTrust) => {
    if (dropsSessionRecord(decision)) ctx.onRecordDropped?.();
    await updateTogether(
      ctx.ext.globalState,
      endStateWrites({ reason, clonePath: record.clonePath, containerName: name, cloneId: record.cloneId, trust: clone, decision }),
    );
  };
  ctx.log(`clone reopen: ${decision.action}${decision.action === 'ask' ? ` (${decision.count ?? 'unknown'} new)` : ''}`);
  if (decision.action === 'open') {
    await writeState(await trust('open'));
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(record.clonePath), { forceNewWindow: false });
    return;
  }
  if (decision.action === 'stay') {
    // The record stays: the window that opens the clone later removes what is left and checks.
    await writeState(await trust('stay'));
    await ctx.prompts.message(
      'cloneNotReopened',
      'warn',
      'SchrodingerBuild: 컨테이너가 지워졌는지 확인하지 못해 저장소 폴더를 다시 열지 않았습니다. Docker Desktop을 확인한 뒤 폴더를 여세요.',
      { modal: true },
    );
  } else {
    // No file manager: Explorer showing the clone, or even its parent, can render a desktop.ini found there, which
    // reaches remote servers (NTLM). The container cannot write the clone or its attributes since M7 (`/repo` is
    // read-only); kept as a second layer (M7 design 5.9).
    const { copyPath, open } = BUTTONS.cloneForeignEntries;
    const count = decision.count === undefined ? '몇 개' : `${decision.count}개`;
    const choice = await ctx.prompts.message(
      'cloneForeignEntries',
      'warn',
      `SchrodingerBuild: 편집 중에 저장소 폴더에 암호문이 아닌 항목이 ${count} 새로 생기거나 바뀌었습니다. 편집 세션 중에 생긴 것입니다. 직접 만든 것이 아니면 확인하세요. 확인하기 전에는 이 폴더를 편집기로 열지 마세요. 파일 탐색기로 이 폴더나 이 폴더가 든 폴더를 열지 말고(바로가기·desktop.ini 같은 파일은 원격 서버에 연결할 수 있습니다), 경로를 복사해 명령줄에서 확인하세요.`,
      { modal: true },
      copyPath,
      open,
    );
    if (choice === open) {
      await writeState(await trust('accepted'));
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(record.clonePath), { forceNewWindow: false });
      return;
    }
    await writeState(await trust('flagged'));
    if (choice === copyPath) await Promise.resolve(vscode.env.clipboard.writeText(record.clonePath)).catch(() => ctx.log('copying the clone path failed'));
  }
  // Never stay in a remote window whose container is gone, and never fall through to opening the clone.
  try {
    await vscode.commands.executeCommand('vscode.newWindow', { reuseWindow: true, remoteAuthority: null });
  } catch (err) {
    ctx.log(`opening an empty local window failed: ${safeErrorName(err)}`);
  }
}

