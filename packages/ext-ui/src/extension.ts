import { join } from 'node:path';
import {
  UI_GIT,
  UI_GIT_HISTORY,
  UI_REPO,
  type ChangesResult,
  type CompareResult,
  type LogResult,
  type CommitResult,
  type MarkResolvedResult,
  type StageResult,
  type UnstageResult,
  type ReadObjectsResult,
  type RefsResult,
  type RepoApplyResult,
} from '@sbuild/ext-protocol';
import * as vscode from 'vscode';
import { ATTACHED_CONTAINER } from './container.js';
import { ContainerWindow } from './container-window.js';
import { noSessionResult } from './repo-apply.js';
import { activateLocalWindow, connect, importCode, logoutLocal, startEditing, startEditingWithoutTarget, stopEditingLocal } from './local-window.js';
import { failureSummary, type EndSessionReason } from './notices.js';
import { vscodePrompter, type Prompter } from './prompts.js';
import { TokenStore } from './secrets.js';
import { WindowState, clearWrites } from './state-batch.js';
import { detachedKey } from './state-keys.js';

/** True only in the dev build (esbuild.mjs --dev); the default build drops the dev harness. */
declare const __SBUILD_DEV__: boolean;

export interface UiContext {
  ext: vscode.ExtensionContext;
  /** This window's writes to `ext.globalState`; reads go to `ext.globalState` itself. */
  state: WindowState;
  out: vscode.OutputChannel;
  status: vscode.StatusBarItem;
  tokens: TokenStore;
  /** Input boxes, quick picks and notifications; the dev harness swaps in scripted answers. */
  prompts: Prompter;
  /** Extension version; also the dev image tag. */
  version: string;
  resourcesDir: string;
  /** Output channel line. Never secrets, plaintext names or contents. */
  log(message: string): void;
  /** Dev harness hook: `WS.start` resolved in this window. */
  onWorkspaceStarted?: () => void;
  /** Dev harness hook: ends this container window's session. Set only in the dev build. */
  devEndSession?: (reason: EndSessionReason) => Promise<void>;
  /** Dev builds only, set by the harness: the container's arguments with another extensions volume. */
  devRunArgs?: (args: string[]) => string[];
  /** Container window: the end flow is about to drop this window's session record. */
  onRecordDropped?: () => void;
}

const NO_GIT_SESSION = { ok: false, reason: 'no-session' } as const;
const GIT_FAILED = { ok: false, reason: 'failed' } as const;
/** Never expected (the applier does not throw): every op `failed`, which the engine retries. */
function repoApplyFailed(raw: unknown): RepoApplyResult {
  const none = noSessionResult(raw);
  return 'invalid' in none ? none : { results: none.results.map(() => ({ kind: 'failed' })) };
}

/** Set in a container window: records when it closes (see deactivate). */
let recordDetach: (() => Thenable<void>) | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const out = vscode.window.createOutputChannel('SchrodingerBuild');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  context.subscriptions.push(out, status);
  const ctx: UiContext = {
    ext: context,
    state: new WindowState(context.globalState),
    out,
    status,
    tokens: new TokenStore(context.secrets),
    prompts: vscodePrompter,
    version: String(context.extension.packageJSON.version),
    resourcesDir: join(context.extensionPath, 'resources'),
    log: (message) => out.appendLine(`[${new Date().toISOString()}] ${message}`),
  };

  const remote = vscode.env.remoteName;
  const containerWindow = remote === ATTACHED_CONTAINER ? ContainerWindow.create(ctx) : undefined;
  const local = remote === undefined;
  if (containerWindow !== undefined) {
    const name = containerWindow.name;
    // A window attaching again (reload, reconnect) undoes its earlier close; it pings from now on. No write when no
    // close is stored (a new session: startStateWrites cleared it), so an install count written next follows no write
    // of this window whose late echo could undo it (state-batch.ts, follow-up e2e "후속").
    void ctx.state.write(clearWrites(detachedKey(name), ctx.ext.globalState.get(detachedKey(name))));
    recordDetach = () => ctx.ext.globalState.update(detachedKey(name), Date.now());
    // The session ended and its container is gone: a close time would tell the leftover check nothing, so none is
    // written, and the end flow's write stays the last one. Where the removal was not confirmed (stay) the record and
    // the container may remain, and the close time is still written: one more write after the end flow's single write
    // did not store an older state in the measurements; a third write within the echo would (state-batch.ts).
    ctx.onRecordDropped = () => {
      recordDetach = undefined;
    };
  }

  const notHere = () =>
    void ctx.prompts.message(
      'notHere',
      'info',
      containerWindow !== undefined ? 'SchrodingerBuild: 이미 편집 중입니다.' : 'SchrodingerBuild: 저장소를 연 로컬 창에서 실행하세요.',
      undefined,
    );
  const guard = (fn: () => Promise<void>) => async () => {
    try {
      await fn();
    } catch (err) {
      ctx.log(`command failed: ${failureSummary(err)}`);
      void ctx.prompts.message('commandFailed', 'error', 'SchrodingerBuild: 명령을 실행하지 못했습니다. 출력 창을 확인하세요.', undefined);
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('sbuild.connect', guard(async () => (local ? connect(ctx) : notHere()))),
    vscode.commands.registerCommand('sbuild.startEditing', guard(async () => (local ? startEditing(ctx) : notHere()))),
    // M13 design 5.3 step 8: the same start with dev.target skipped, for a target image that starts but does not work.
    vscode.commands.registerCommand('sbuild.startEditingWithoutTarget', guard(async () => (local ? startEditingWithoutTarget(ctx) : notHere()))),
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
    vscode.commands.registerCommand(
      'sbuild.rekey',
      guard(async () => {
        if (containerWindow !== undefined) await containerWindow.rekey();
        else void ctx.prompts.message('rekeyNotHere', 'info', 'SchrodingerBuild: 편집 중인 컨테이너 창에서 실행하세요.', undefined);
      }),
    ),
    vscode.commands.registerCommand('sbuild.importCode', guard(async () => (local ? importCode(ctx) : notHere()))),
    // Called by the workspace extension in the container (M4). Every window answers; only an editing container
    // window has a session. They take object ids and encrypted paths, return base64 ciphertext and counts, and
    // never throw or notify on bad input.
    vscode.commands.registerCommand(
      UI_GIT.readObjects,
      (raw: unknown): Promise<ReadObjectsResult> =>
        (containerWindow?.readGitObjects(raw) ?? Promise.resolve(NO_GIT_SESSION)).catch(() => GIT_FAILED),
    ),
    vscode.commands.registerCommand(
      UI_GIT.markResolved,
      (raw: unknown): Promise<MarkResolvedResult> =>
        (containerWindow?.markGitResolved(raw) ?? Promise.resolve(NO_GIT_SESSION)).catch(() => GIT_FAILED),
    ),
    // M11 index writes: take groups of encrypted paths, or the commit message (handed to git on stdin only) and the
    // staged digest; return counts, reason codes, a commit id and whether HEAD is detached (design 5.4).
    vscode.commands.registerCommand(
      UI_GIT.stage,
      (raw: unknown): Promise<StageResult> => (containerWindow?.stageGit(raw) ?? Promise.resolve(NO_GIT_SESSION)).catch(() => GIT_FAILED),
    ),
    vscode.commands.registerCommand(
      UI_GIT.unstage,
      (raw: unknown): Promise<UnstageResult> => (containerWindow?.unstageGit(raw) ?? Promise.resolve(NO_GIT_SESSION)).catch(() => GIT_FAILED),
    ),
    vscode.commands.registerCommand(
      UI_GIT.commit,
      (raw: unknown): Promise<CommitResult> => (containerWindow?.commitGit(raw) ?? Promise.resolve(NO_GIT_SESSION)).catch(() => GIT_FAILED),
    ),
    // M9 history: take commit ids this session handed out and encrypted paths; return commit metadata, commit and
    // blob ids, repo paths and counts (design 5.3).
    vscode.commands.registerCommand(
      UI_GIT_HISTORY.refs,
      (raw: unknown): Promise<RefsResult> => (containerWindow?.historyRefs(raw) ?? Promise.resolve(NO_GIT_SESSION)).catch(() => GIT_FAILED),
    ),
    vscode.commands.registerCommand(
      UI_GIT_HISTORY.log,
      (raw: unknown): Promise<LogResult> => (containerWindow?.historyLog(raw) ?? Promise.resolve(NO_GIT_SESSION)).catch(() => GIT_FAILED),
    ),
    vscode.commands.registerCommand(
      UI_GIT_HISTORY.changes,
      (raw: unknown): Promise<ChangesResult> =>
        (containerWindow?.historyChanges(raw) ?? Promise.resolve(NO_GIT_SESSION)).catch(() => GIT_FAILED),
    ),
    vscode.commands.registerCommand(
      UI_GIT_HISTORY.compare,
      (raw: unknown): Promise<CompareResult> =>
        (containerWindow?.historyCompare(raw) ?? Promise.resolve(NO_GIT_SESSION)).catch(() => GIT_FAILED),
    ),
    // M7: the engine's writes to the clone. Takes encrypted paths, outbox entry IDs and nonces; returns result kinds
    // and prune level counts (design 5.3, 5.4).
    vscode.commands.registerCommand(
      UI_REPO.apply,
      (raw: unknown): Promise<RepoApplyResult> =>
        (containerWindow?.applyRepo(raw) ?? Promise.resolve(noSessionResult(raw))).catch(() => repoApplyFailed(raw)),
    ),
  );

  const begin = () => {
    if (containerWindow !== undefined) void containerWindow.start();
    else if (local) void activateLocalWindow(ctx).catch(() => ctx.log('local window setup failed'));
  };
  if (__SBUILD_DEV__) {
    // The harness must replace ctx.prompts before the window flows show their first prompt.
    // esbuild keeps this branch's text in the default build; only dev-harness.ts is dropped.
    void import('./dev-harness.js')
      .then((harness) => harness.installDevHarness(ctx, (reason) => containerWindow?.end(reason) ?? Promise.resolve()))
      .catch(() => ctx.log('dev harness failed to start'))
      .finally(begin);
  } else {
    begin();
  }
}

export function deactivate(): Thenable<void> | undefined {
  // Closing a container window leaves the container; the local window offers to reconnect or clean up.
  // The close time lets it tell this window apart from another one still attached (leftover.ts).
  return recordDetach?.();
}
