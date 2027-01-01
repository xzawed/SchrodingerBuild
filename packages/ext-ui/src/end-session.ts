import type { ServerClient } from '@sbuild/edit-client';
import { WS, parseStopResult, type StopResult } from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import { endTrust, scanClone, type CloneScan } from './clone-check.js';
import { sessionDataDirs } from './container.js';
import { cloneContainerCount, containerGone, removeContainer } from './docker.js';
import {
  END_CLONE_SCAN_TIMEOUT_MS,
  END_CLOSE_TIMEOUT_MS,
  END_HOST_CLEANUP_TIMEOUT_MS,
  END_REMOVE_TIMEOUT_MS,
  END_SAVE_TIMEOUT_MS,
  END_WRITE_TIMEOUT_MS,
  asksWorkspaceToFinish,
  confirmedGone,
  countsToSay,
  dropsSessionRecord,
  endCounts,
  endStateWrites,
  endToken,
  finishedLine,
  reopenDecision,
  trustOutcome,
  withTimeout,
  type TrustOutcome,
} from './end-rules.js';
import { raiseEndSignal } from './end-signal.js';
import type { UiContext } from './extension.js';
import { safeErrorName, type EndSessionReason } from './notices.js';
import { BUTTONS } from './prompt-ids.js';
import { cleanupIfGoneWithin } from './repo-apply.js';
import { updateTogether } from './state-batch.js';
import { noticeCountsKey, parseEndCounts, type ActiveRecord, type CloneTrust } from './state-keys.js';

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
  /** The name this window sent with `WS.start`, if it sent one (end-signal.ts). */
  endSignal?: string;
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

function endTargetToken(ctx: UiContext, target: EndTarget, reason: EndSessionReason): Promise<void> {
  const { record, client } = target;
  return endToken(reason, {
    token: target.token,
    stored: () => ctx.tokens.get(record.projectId, record.cloneId, client.baseUrl),
    endAtServer: (token) => client.endEditSession(token),
    deleteStored: () => ctx.tokens.delete(record.projectId, record.cloneId),
    log: ctx.log,
  });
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
  // untitled editors instead of opening Save As dialogs; the workspace extension makes drafts of them (3).
  if (reason === 'stopped') {
    try {
      const saving = Promise.resolve(vscode.commands.executeCommand('workbench.action.files.saveFiles')).then(() => true);
      if ((await withTimeout(saving, END_SAVE_TIMEOUT_MS)) === undefined) ctx.log('saving files timed out');
    } catch {
      // Continue ending the session.
    }
  }

  // 3. The workspace extension's end step (session-end design 5.3): unsaved editors become drafts, the clone gets what it
  // does not have yet, the files it did not get become drafts too, and the keys go. Only the counts come back.
  let result: StopResult | undefined;
  if (asksWorkspaceToFinish(reason)) {
    // Beside the command: whichever comes first starts the step, and both get its answer.
    if (target.endSignal !== undefined) raiseEndSignal({ outboxPath: sessionDataDirs(record).outbox, name: target.endSignal, log: ctx.log });
    try {
      const finishing = Promise.resolve(vscode.commands.executeCommand<unknown>(WS.stop)).then((answer) => ({ answer }));
      const done = await withTimeout(finishing, END_WRITE_TIMEOUT_MS);
      result = parseStopResult(done?.answer);
      ctx.log(`end: WS.stop ${done === undefined ? 'timed out' : `done ${finishedLine(result)}`}`);
    } catch {
      // The container is removed next anyway.
      ctx.log('end: WS.stop failed');
    }
  } else {
    ctx.log('end: WS.stop skipped');
  }

  // 4. M7 design 5.6: the last sync of step 3 wrote through the host; from here no new write reaches the clone. The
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
  const [removed] = await Promise.all([remove(), endTargetToken(ctx, target, reason)]);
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
  const trust = async (outcome: TrustOutcome): Promise<CloneTrust> =>
    endTrust(record.cloneBaseline ?? 'unknown', await trustOutcome(outcome, () => cloneContainerCount(record.cloneId)), scan, record.clonePath);
  // The only global state write of the end flow, once the slow work and the prompt are done (endStateWrites). The
  // record, with the clone baseline, stays until then: if the editor dies during the scan or the prompt, the next
  // start still compares against it (M3-B design 5.12).
  const writeState = async (clone: CloneTrust) => {
    if (dropsSessionRecord(decision)) ctx.onRecordDropped?.();
    // Read only now: another window may have opened the clone and shown the waiting numbers while the prompt was open.
    const counts = countsToSay(
      parseEndCounts(ctx.ext.globalState.get(noticeCountsKey(record.clonePath))),
      endCounts({ syncStarted: record.syncStarted === true, reason, result }),
    );
    await updateTogether(
      ctx.ext.globalState,
      endStateWrites({ reason, counts, record, containerName: name, trust: clone, decision }),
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

