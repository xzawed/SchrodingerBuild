// Time limits and decisions of ending a session. No vscode, so the tests can load it.
import { END_STEP, parseStopResult, type StopResult } from '@sbuild/ext-protocol';
import { newForeignCount, type CloneScan } from './clone-check.js';
import type { EndSessionReason } from './notices.js';
import { activeKey, cloneTrustKey, installAttemptsKey, noticeCountsKey, noticeKey, type ActiveRecord, type CloneTrust, type EndCounts } from './state-keys.js';

export const END_SAVE_TIMEOUT_MS = 2_000;
/** `WS.stop`: the editors' drafts, the last sync, the files it did not write, the keys. */
export const END_WRITE_TIMEOUT_MS = END_STEP.limitMs;
/**
 * M7 design 5.6: after step 3, how long the calls the host already took may still apply to the clone. Past it the
 * cleanup starts: no op starts and nothing is renamed into the clone.
 */
export const END_REPO_APPLY_WAIT_MS = 2_000;
export const END_CLOSE_TIMEOUT_MS = 3_000;
/** `docker rm -f`. Docker may still finish a removal whose client was stopped here. */
export const END_REMOVE_TIMEOUT_MS = 5_000;
/** The least time of each question whether the container is gone, and the wait between the two (`confirmedGone`). */
export const END_GONE_TIMEOUT_MS = 2_000;
export const END_GONE_RETRY_MS = 1_000;
/** The removal, the two questions and the wait together. */
export const END_REMOVAL_MS = END_REMOVE_TIMEOUT_MS + END_GONE_TIMEOUT_MS + END_GONE_RETRY_MS + END_GONE_TIMEOUT_MS;
export const END_TOKEN_TIMEOUT_MS = 3_000;
/** SecretStorage delete after the server session ends. */
export const END_TOKEN_DELETE_TIMEOUT_MS = 3_000;
/** The container (removal, then the two questions) and the token (end, then delete) run side by side. */
export const END_CLEANUP_BUDGET_MS =
  END_SAVE_TIMEOUT_MS +
  END_WRITE_TIMEOUT_MS +
  END_REPO_APPLY_WAIT_MS +
  END_CLOSE_TIMEOUT_MS +
  Math.max(END_REMOVAL_MS, END_TOKEN_TIMEOUT_MS + END_TOKEN_DELETE_TIMEOUT_MS);

/**
 * Whether the container is gone, by what Docker says of it and not by how `docker rm -f` ended: a removal past its
 * limit may still finish. Asked once more unless the first answer is yes. No answer (undefined, or `ask` failed) is no
 * yes. What a removal started at `removalFrom` (`performance.now()`) left of END_REMOVAL_MS goes to the questions: docker can be slow.
 */
export async function confirmedGone(removalFrom: number, ask: (limitMs: number) => Promise<boolean | undefined>): Promise<boolean> {
  const yes = async (keepMs: number) => {
    // Whole milliseconds: `execFile` throws on a fractional `timeout`, and a question that threw reads as no answer.
    const limitMs = Math.floor(Math.max(END_GONE_TIMEOUT_MS, removalFrom + END_REMOVAL_MS - performance.now() - keepMs));
    return (await ask(limitMs).catch(() => undefined)) === true;
  };
  if (await yes(END_GONE_RETRY_MS + END_GONE_TIMEOUT_MS)) return true;
  await new Promise((resolve) => setTimeout(resolve, END_GONE_RETRY_MS));
  return yes(0);
}

/**
 * M3-B design 5.12: the host clone is scanned after the container is gone and before it is opened again. Not part
 * of END_CLEANUP_BUDGET_MS, which bounds the time until the plaintext is gone; this only decides the reopen.
 */
export const END_CLONE_SCAN_TIMEOUT_MS = 10_000;
/**
 * M7 design 5.8: emptying the outbox and removing the host's `.sbtmp-` files once the container is confirmed gone,
 * before the clone scan. Outside END_CLEANUP_BUDGET_MS like the scan: the plaintext is gone by then.
 */
export const END_HOST_CLEANUP_TIMEOUT_MS = 5_000;
/** The baseline scan when editing starts, before the container runs. */
export const CLONE_SCAN_START_TIMEOUT_MS = 30_000;

/**
 * What a session's end does with its token: 'revoke' ends the server session and deletes the token, 'delete' deletes
 * the token of a session that is over at the server, 'keep' leaves both, so the next start needs no login while the
 * session still runs. Only the user's own stop revokes.
 */
export type TokenEnd = 'revoke' | 'delete' | 'keep';

export function tokenAtEnd(reason: EndSessionReason): TokenEnd {
  switch (reason) {
    case 'stopped':
      return 'revoke';
    case 'expired':
    case 'revoked':
      return 'delete';
    case 'unreachable':
    case 'container_gone':
    case 'workspace_lost':
    case 'port_exposed':
    case 'host_forwarding':
    case 'forwarding_unchecked':
      return 'keep';
  }
}

/** `promise`'s value, or undefined once `ms` have passed; what it does goes on then. */
export async function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** `tokenAtEnd` says what is done. The server session ends first, then the token leaves SecretStorage. */
export async function endToken(
  reason: EndSessionReason,
  p: {
    token: string | undefined;
    /** The token in SecretStorage: a stop pressed early in setup arrives before the window has read its token. */
    stored(): Promise<string | undefined>;
    endAtServer(token: string): Promise<void>;
    deleteStored(): Promise<void>;
    log(line: string): void;
  },
): Promise<void> {
  const todo = tokenAtEnd(reason);
  if (todo === 'keep') return;
  try {
    if (todo === 'revoke') {
      const revoke = async () => {
        const token = p.token ?? (await p.stored().catch(() => undefined));
        if (token !== undefined) await p.endAtServer(token).catch(() => {});
      };
      if ((await withTimeout(revoke().then(() => true).catch(() => true), END_TOKEN_TIMEOUT_MS)) === undefined) {
        p.log('ending the server session timed out');
      }
    }
    const deleting = p.deleteStored().then(() => true);
    if ((await withTimeout(deleting, END_TOKEN_DELETE_TIMEOUT_MS)) === undefined) p.log('token delete timed out');
  } catch {
    // SecretStorage failures must not keep the window in the container.
  }
}

/** How a session's end left the clone, for its lasting record (`endTrust`). */
export type TrustOutcome = 'open' | 'accepted' | 'flagged' | 'stay';

/**
 * A clone that is opened again is flagged while any container of it exists (`containers`, undefined when Docker does not
 * say): another window may have started one meanwhile.
 */
export async function trustOutcome(outcome: TrustOutcome, containers: () => Promise<number | undefined>): Promise<TrustOutcome> {
  if (outcome !== 'open' && outcome !== 'accepted') return outcome;
  return (await containers().catch(() => undefined)) === 0 ? outcome : 'flagged';
}

export type ReopenDecision = { action: 'open' } | { action: 'ask'; count: number | undefined } | { action: 'stay' };

/**
 * `removed` is false when the container's removal was not confirmed: it could still write into the clone after a
 * scan, so the clone is neither scanned nor opened. A scan that timed out or could not run is not clean.
 */
export function reopenDecision(p: {
  removed: boolean;
  scan: CloneScan | undefined;
  baseline: readonly string[] | 'unknown';
}): ReopenDecision {
  if (!p.removed) return { action: 'stay' };
  if (p.scan === undefined || p.scan.kind !== 'ok') return { action: 'ask', count: undefined };
  const count = newForeignCount(p.baseline, p.scan.foreign);
  return count === 0 ? { action: 'open' } : { action: 'ask', count };
}

/**
 * Whether the end flow drops the session record. Not after an unconfirmed removal ('stay'): the clone was neither
 * checked nor reopened, and the window that opens it later finds the record and runs the check that the activation
 * does after an abnormal end (design 5.12 "검사를 거치지 않을 때", M3-B final review).
 */
export function dropsSessionRecord(decision: ReopenDecision): boolean {
  return decision.action !== 'stay';
}

/**
 * Every global state change of the end flow, written as one change (`updateTogether`) after the clone scan, the
 * container count and the prompt: the notice for the clone's local window with its numbers, the install attempts, the
 * clone's trust and the session record, dropped or, after a removal that was not confirmed, without `syncStarted` and
 * `leftUnconfirmed`: the notices say what is known of the last changes. An end before this session's own start has no such
 * notice, and keeps the mark for the next window to say. Until then nothing is written, so the record and its
 * baseline stay if the editor dies in between (M3-B design 5.12). Written in parts, the echo of an earlier part
 * brought the dropped record back (M4 e2e, VS Code 1.149.0).
 */
export function endStateWrites(p: {
  reason: EndSessionReason;
  counts: EndCounts | undefined;
  record: ActiveRecord;
  containerName: string;
  trust: CloneTrust;
  decision: ReopenDecision;
}): Array<readonly [string, unknown]> {
  const { syncStarted, leftUnconfirmed, ...rest } = p.record;
  const record: ActiveRecord = syncStarted !== true && leftUnconfirmed === true ? { ...rest, leftUnconfirmed } : rest;
  return [
    [noticeKey(record.clonePath), p.reason],
    [noticeCountsKey(record.clonePath), p.counts],
    [installAttemptsKey(p.containerName), undefined],
    [cloneTrustKey(record.cloneId), p.trust],
    [activeKey(p.containerName), dropsSessionRecord(p.decision) ? undefined : record],
  ];
}

/** Also one that stopped by itself (`workspace_lost`): what it then kept is its answer. */
export function asksWorkspaceToFinish(reason: EndSessionReason): boolean {
  return reason !== 'container_gone';
}

/**
 * `pending`: the numbers of an earlier end that no window has shown yet. That is so after an unconfirmed removal, which
 * opens no folder, if the container is then opened again. Without this its next end would clear or replace them.
 */
export function countsToSay(pending: EndCounts | undefined, counts: EndCounts | undefined): EndCounts | undefined {
  if (pending === undefined || counts === undefined) return counts ?? pending;
  return { kept: counts.kept, lost: pending.lost === 'unknown' || counts.lost === 'unknown' ? 'unknown' : pending.lost + counts.lost };
}

/**
 * What the notice says of the last changes; undefined: nothing. `syncStarted` is the record's: also true in a window that
 * ends before its own `WS.start`, if an earlier one of this container had sent it.
 */
export function endCounts(p: { syncStarted: boolean; reason: EndSessionReason; result: StopResult | undefined }): EndCounts | undefined {
  if (!p.syncStarted) return undefined;
  if (p.result === undefined || p.reason === 'container_gone') return { kept: 0, lost: 'unknown' };
  const { editors, files } = p.result;
  const lost = files.lost === undefined ? 'unknown' : files.lost + editors.failed;
  return files.kept === 0 && lost === 0 ? undefined : { kept: files.kept, lost };
}

/** What `WS.stop` answered, for the log: written and not written, `?` where that is not known. */
export function finishedLine(result: StopResult | undefined): string {
  if (result === undefined) return 'editors=? files=?';
  const { editors, files } = result;
  return `editors=${editors.saved}/${editors.failed} files=${files.kept}/${files.lost ?? '?'}`;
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
