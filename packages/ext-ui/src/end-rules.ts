// Time limits and decisions of ending a session. No vscode, so the tests can load it.
import type { EndSessionReason } from './notices.js';

export const END_SAVE_TIMEOUT_MS = 2_000;
export const END_DRAFTS_TIMEOUT_MS = 5_000;
/** The workspace extension's STOP_DRAIN_TIMEOUT_MS (6 s) fits inside it. */
export const WS_STOP_TIMEOUT_MS = 8_000;
export const END_CLOSE_TIMEOUT_MS = 3_000;
export const END_REMOVE_TIMEOUT_MS = 10_000;
export const END_TOKEN_TIMEOUT_MS = 3_000;
/** SecretStorage delete after the server session ends. */
export const END_TOKEN_DELETE_TIMEOUT_MS = 3_000;
/** Container removal and the token (end, then delete) run side by side. */
export const END_CLEANUP_BUDGET_MS =
  END_SAVE_TIMEOUT_MS +
  END_DRAFTS_TIMEOUT_MS +
  WS_STOP_TIMEOUT_MS +
  END_CLOSE_TIMEOUT_MS +
  Math.max(END_REMOVE_TIMEOUT_MS, END_TOKEN_TIMEOUT_MS + END_TOKEN_DELETE_TIMEOUT_MS);

/** container_gone and workspace_lost: the workspace extension is gone or cannot be trusted to answer. */
export function writesDrafts(reason: EndSessionReason): boolean {
  return reason !== 'container_gone' && reason !== 'workspace_lost';
}

/**
 * Only an untitled editor that was empty when its document was first seen is closed. One the user
 * emptied later keeps its undo history; one with content stays open with a warning.
 */
export function untitledAction(doc: { empty: boolean; firstSeen: boolean }): 'close' | 'warn' | 'none' {
  if (!doc.empty) return 'warn';
  return doc.firstSeen ? 'close' : 'none';
}

/** Untitled editors whose document has been seen while they stayed open. */
export class UntitledSeen {
  private readonly seen = new Set<string>();

  /** Forgets keys no longer open; untitled URIs such as Untitled-1 are reused. */
  prune(open: Iterable<string>): void {
    const keep = new Set(open);
    for (const key of this.seen) if (!keep.has(key)) this.seen.delete(key);
  }

  /** True the first time `key` is asked for since it was last open. */
  firstSeen(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }
}
