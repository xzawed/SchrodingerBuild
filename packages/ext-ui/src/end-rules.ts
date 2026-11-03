// Time limits and decisions of ending a session. No vscode, so the tests can load it.
import type { EndSessionReason } from './notices.js';

export const END_SAVE_TIMEOUT_MS = 2_000;
export const END_DRAFTS_TIMEOUT_MS = 5_000;
/** The workspace extension's STOP_DRAIN_TIMEOUT_MS (6 s) fits inside it. */
export const WS_STOP_TIMEOUT_MS = 8_000;
export const END_CLOSE_TIMEOUT_MS = 3_000;
export const END_REMOVE_TIMEOUT_MS = 10_000;
export const END_TOKEN_TIMEOUT_MS = 3_000;
/** Container removal and the token run side by side. */
export const END_CLEANUP_BUDGET_MS =
  END_SAVE_TIMEOUT_MS +
  END_DRAFTS_TIMEOUT_MS +
  WS_STOP_TIMEOUT_MS +
  END_CLOSE_TIMEOUT_MS +
  Math.max(END_REMOVE_TIMEOUT_MS, END_TOKEN_TIMEOUT_MS);

/** container_gone and workspace_lost: the workspace extension is gone or cannot be trusted to answer. */
export function writesDrafts(reason: EndSessionReason): boolean {
  return reason !== 'container_gone' && reason !== 'workspace_lost';
}

/** Empty untitled editors are closed; ones that already hold content stay open with a warning. */
export function untitledAction(doc: { textLength: number }): 'close' | 'warn' {
  return doc.textLength === 0 ? 'close' : 'warn';
}
