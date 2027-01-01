import { execFile } from 'node:child_process';
import { END_STEP, NO_HOST_STEP, parseStopResult } from '@sbuild/ext-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLONE_SCAN_START_TIMEOUT_MS,
  END_CLEANUP_BUDGET_MS,
  END_CLONE_SCAN_TIMEOUT_MS,
  reopenDecision,
  dropsSessionRecord,
  endStateWrites,
  tokenAtEnd,
  END_CLOSE_TIMEOUT_MS,
  END_GONE_RETRY_MS,
  END_GONE_TIMEOUT_MS,
  END_HOST_CLEANUP_TIMEOUT_MS,
  END_REMOVE_TIMEOUT_MS,
  END_REPO_APPLY_WAIT_MS,
  END_SAVE_TIMEOUT_MS,
  END_TOKEN_DELETE_TIMEOUT_MS,
  END_TOKEN_TIMEOUT_MS,
  END_WRITE_TIMEOUT_MS,
  UntitledSeen,
  asksWorkspaceToFinish,
  confirmedGone,
  countsToSay,
  endCounts,
  endToken,
  finishedLine,
  trustOutcome,
  untitledAction,
} from '../src/end-rules.js';
import { END_REASONS, type EndSessionReason } from '../src/notices.js';
import { BUTTONS, MESSAGE_IDS } from '../src/prompt-ids.js';
import { activeKey, cloneTrustKey, installAttemptsKey, noticeCountsKey, noticeKey, type ActiveRecord, type CloneTrust } from '../src/state-keys.js';

describe('tokenAtEnd', () => {
  it('says for every end reason what happens to the server session and the stored token', () => {
    expect(Object.fromEntries(END_REASONS.map((reason) => [reason, tokenAtEnd(reason)]))).toEqual({
      stopped: 'revoke',
      expired: 'delete',
      revoked: 'delete',
      unreachable: 'keep',
      container_gone: 'keep',
      workspace_lost: 'keep',
      port_exposed: 'keep',
      host_forwarding: 'keep',
      forwarding_unchecked: 'keep',
    });
  });
});

describe('endToken', () => {
  afterEach(() => vi.useRealTimers());

  /** What was done, in order, with the time since the start of what did not happen at once. */
  async function steps(reason: EndSessionReason, p: { token?: string; stored?: string | Error; server?: 'fails' | 'hangs'; store?: 'fails' | 'hangs' } = {}) {
    vi.useFakeTimers();
    const from = performance.now();
    const done: string[] = [];
    const at = (what: string) => done.push(performance.now() === from ? what : `${what} @${performance.now() - from}`);
    const answer = (how: 'fails' | 'hangs' | undefined): Promise<void> =>
      how === 'hangs' ? new Promise(() => {}) : how === 'fails' ? Promise.reject(new Error('x')) : Promise.resolve();
    const pending = endToken(reason, {
      token: p.token,
      stored: async () => {
        at('read');
        if (p.stored instanceof Error) throw p.stored;
        return p.stored;
      },
      endAtServer: (token) => {
        at(`end ${token}`);
        return answer(p.server);
      },
      deleteStored: () => {
        at('delete');
        return answer(p.store);
      },
      log: at,
    }).then(() => at('over'));
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    return done;
  }

  it('ends the server session before the token is deleted, and only when the user stopped', async () => {
    expect(await steps('stopped', { token: 'T' })).toEqual(['end T', 'delete', 'over']);
    expect(await steps('expired', { token: 'T' })).toEqual(['delete', 'over']);
    expect(await steps('revoked', { token: 'T' })).toEqual(['delete', 'over']);
    for (const reason of END_REASONS.filter((r) => tokenAtEnd(r) === 'keep')) expect(await steps(reason, { token: 'T' })).toEqual(['over']);
  });

  it('a stop before the window has read its token ends the session of the stored one, and none without one', async () => {
    expect(await steps('stopped', { stored: 'S' })).toEqual(['read', 'end S', 'delete', 'over']);
    expect(await steps('stopped')).toEqual(['read', 'delete', 'over']);
    expect(await steps('stopped', { stored: new Error('x') })).toEqual(['read', 'delete', 'over']);
  });

  it('a server or a store that fails or does not answer holds nothing up past its limit', async () => {
    expect(await steps('stopped', { token: 'T', server: 'fails' })).toEqual(['end T', 'delete', 'over']);
    expect(await steps('stopped', { token: 'T', store: 'fails' })).toEqual(['end T', 'delete', 'over']);
    const late = END_TOKEN_TIMEOUT_MS;
    expect(await steps('stopped', { token: 'T', server: 'hangs' })).toEqual([
      'end T',
      `ending the server session timed out @${late}`,
      `delete @${late}`,
      `over @${late}`,
    ]);
    expect(await steps('expired', { store: 'hangs' })).toEqual([
      'delete',
      `token delete timed out @${END_TOKEN_DELETE_TIMEOUT_MS}`,
      `over @${END_TOKEN_DELETE_TIMEOUT_MS}`,
    ]);
  });
});

describe('cleanup time limits', () => {
  it('fit in 30 s with the container removal, its two questions and the token running side by side', () => {
    // The removal, then whether the container is gone: asked once, and once more after a wait.
    const removal = END_REMOVE_TIMEOUT_MS + END_GONE_TIMEOUT_MS + END_GONE_RETRY_MS + END_GONE_TIMEOUT_MS;
    expect(END_CLEANUP_BUDGET_MS).toBe(30_000);
    expect(END_CLEANUP_BUDGET_MS).toBeLessThanOrEqual(30_000);
    expect(END_CLEANUP_BUDGET_MS).toBe(
      END_SAVE_TIMEOUT_MS +
        END_WRITE_TIMEOUT_MS +
        END_REPO_APPLY_WAIT_MS +
        END_CLOSE_TIMEOUT_MS +
        Math.max(removal, END_TOKEN_TIMEOUT_MS + END_TOKEN_DELETE_TIMEOUT_MS),
    );
    expect(END_TOKEN_TIMEOUT_MS + END_TOKEN_DELETE_TIMEOUT_MS).toBeLessThanOrEqual(removal);
  });

  it('the end step of the workspace has its keys gone before the UI stops waiting', () => {
    expect(END_WRITE_TIMEOUT_MS).toBe(13_000);
    expect(END_STEP.filesMs).toBeLessThan(END_WRITE_TIMEOUT_MS);
    expect(NO_HOST_STEP.filesMs).toBeLessThan(END_STEP.filesMs);
  });

  it('the cleanup budget includes the repo apply wait; the host cleanup is outside it like the clone scan', () => {
    // M7 design 5.6: the wait sits between WS.stop and the container removal, so the plaintext lives that much longer.
    expect(END_REPO_APPLY_WAIT_MS).toBe(2_000);
    // Design 5.8: it runs once the container is confirmed gone, when the plaintext is gone too (like the clone scan).
    expect(END_HOST_CLEANUP_TIMEOUT_MS).toBe(5_000);
    expect(END_CLEANUP_BUDGET_MS).toBe(28_000 + END_REPO_APPLY_WAIT_MS);
  });
});

describe('confirmedGone', () => {
  afterEach(() => vi.useRealTimers());

  /** The verdict for these answers in order, how often and when it asked, and the limit each question got. */
  async function ask(removalMs: number, ...answers: Array<boolean | undefined | Error>): Promise<{ gone: boolean; askedAt: number[]; limits: number[] }> {
    vi.useFakeTimers();
    const from = performance.now();
    const askedAt: number[] = [];
    const limits: number[] = [];
    const pending = confirmedGone(from - removalMs, async (limitMs) => {
      askedAt.push(performance.now() - from);
      limits.push(limitMs);
      const answer = answers[askedAt.length - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    return { gone: await pending, askedAt, limits };
  }
  const verdict = async (...answers: Array<boolean | undefined | Error>) => {
    const { gone, askedAt } = await ask(END_REMOVE_TIMEOUT_MS, ...answers);
    return { gone, askedAt };
  };

  it('takes the first yes, and otherwise asks once more after the wait', async () => {
    expect(await verdict(true)).toEqual({ gone: true, askedAt: [0] });
    expect(await verdict(false, true)).toEqual({ gone: true, askedAt: [0, END_GONE_RETRY_MS] });
    expect(await verdict(undefined, true)).toEqual({ gone: true, askedAt: [0, END_GONE_RETRY_MS] });
    expect(END_GONE_RETRY_MS).toBe(1_000);
  });

  it('gives the questions what a quick removal left of its limit, and never less than their own', async () => {
    // The first keeps the wait and the second question free. The answers here take no time, so the second gets more.
    expect((await ask(END_REMOVE_TIMEOUT_MS, false, false)).limits).toEqual([2_000, 4_000]);
    expect((await ask(9_500, false, false)).limits).toEqual([2_000, 2_000]);
    expect((await ask(700, false, false)).limits).toEqual([6_300, 8_300]);
  });

  it('asks with a limit that a child process takes, also after a removal of a fractional time', async () => {
    // The real clock and a real process: `execFile` throws on a `timeout` that is no integer, and docker() passes it on.
    const run = (limitMs: number) =>
      new Promise<boolean>((resolve) => execFile(process.execPath, ['--version'], { timeout: limitMs }, (err) => resolve(err === null)));
    expect(await confirmedGone(performance.now() - 700.25, run)).toBe(true);
  });

  it('is not gone without a yes: no answer from Docker is none', async () => {
    for (const second of [false, undefined, new Error('x')]) {
      expect(await verdict(new Error('x'), second)).toEqual({ gone: false, askedAt: [0, END_GONE_RETRY_MS] });
    }
  });
});

// M3-B design 5.12: another window may have started a container of the same clone while this session ended.
describe('trustOutcome', () => {
  it('an opened clone is flagged unless Docker says that no container of it is there', async () => {
    for (const outcome of ['open', 'accepted'] as const) {
      expect(await trustOutcome(outcome, async () => 0)).toBe(outcome);
      expect(await trustOutcome(outcome, async () => 1)).toBe('flagged');
      expect(await trustOutcome(outcome, async () => undefined)).toBe('flagged');
      expect(await trustOutcome(outcome, () => Promise.reject(new Error('x')))).toBe('flagged');
    }
  });

  it('what is not trusted anyway stays as it is, without asking', async () => {
    const containers = vi.fn(async () => 0);
    expect(await trustOutcome('flagged', containers)).toBe('flagged');
    expect(await trustOutcome('stay', containers)).toBe('stay');
    expect(containers).not.toHaveBeenCalled();
  });
});

describe('the end step of the workspace', () => {
  it('is asked for unless the container is gone', () => {
    // One that stopped by itself (workspace_lost) says what it has kept.
    expect(END_REASONS.filter((reason) => !asksWorkspaceToFinish(reason))).toEqual(['container_gone']);
  });

  it('is logged with its counts only', () => {
    expect(finishedLine({ editors: { saved: 2, failed: 1 }, files: { kept: 3, lost: 0 } })).toBe('editors=2/1 files=3/0');
    expect(finishedLine({ editors: { saved: 0, failed: 0 }, files: { kept: 3 } })).toBe('editors=0/0 files=3/?');
    for (const raw of [undefined, null, {}, { editors: { saved: 'src/a.ts', failed: 0 }, files: { kept: 0 } }]) {
      expect(finishedLine(parseStopResult(raw))).toBe('editors=? files=?');
    }
  });
});

// After an unconfirmed removal no folder is open, so the notice waits. The container may be opened again before that.
describe('countsToSay', () => {
  it('an end that has nothing to say keeps what no window has said yet', () => {
    expect(countsToSay(undefined, undefined)).toBeUndefined();
    expect(countsToSay({ kept: 2, lost: 1 }, undefined)).toEqual({ kept: 2, lost: 1 });
    expect(countsToSay(undefined, { kept: 2, lost: 1 })).toEqual({ kept: 2, lost: 1 });
  });

  it('two ends: what either lost is lost, and only the last one knows what is in drafts', () => {
    expect(countsToSay({ kept: 5, lost: 1 }, { kept: 2, lost: 3 })).toEqual({ kept: 2, lost: 4 });
    expect(countsToSay({ kept: 5, lost: 'unknown' }, { kept: 2, lost: 3 })).toEqual({ kept: 2, lost: 'unknown' });
    expect(countsToSay({ kept: 5, lost: 1 }, { kept: 0, lost: 'unknown' })).toEqual({ kept: 0, lost: 'unknown' });
  });
});

describe('endCounts', () => {
  const answer = (saved: number, failed: number, kept: number, lost?: number) => ({ editors: { saved, failed }, files: { kept, ...(lost === undefined ? {} : { lost }) } });
  const unknown = { kept: 0, lost: 'unknown' };

  it('says nothing when the clone has everything; editors that became drafts are no loss', () => {
    expect(endCounts({ syncStarted: true, reason: 'stopped', result: answer(0, 0, 0, 0) })).toBeUndefined();
    expect(endCounts({ syncStarted: true, reason: 'stopped', result: answer(3, 0, 0, 0) })).toBeUndefined();
  });

  it('counts the files in drafts, and what is in neither: files, deletes and editors', () => {
    expect(endCounts({ syncStarted: true, reason: 'revoked', result: answer(1, 0, 4, 0) })).toEqual({ kept: 4, lost: 0 });
    expect(endCounts({ syncStarted: true, reason: 'expired', result: answer(0, 2, 0, 3) })).toEqual({ kept: 0, lost: 5 });
    expect(endCounts({ syncStarted: true, reason: 'expired', result: answer(0, 2, 7) })).toEqual({ kept: 7, lost: 'unknown' });
  });

  it('without an answer, and for a container that vanished, the last changes are not confirmed', () => {
    for (const reason of END_REASONS) expect(endCounts({ syncStarted: true, reason, result: undefined })).toEqual(unknown);
    expect(endCounts({ syncStarted: true, reason: 'container_gone', result: answer(0, 0, 0, 0) })).toEqual(unknown);
  });

  it('a reconnected window that ends before WS.start says unconfirmed: an earlier window had started the sync', () => {
    // The workspace has no session: it knows no number.
    expect(endCounts({ syncStarted: true, reason: 'expired', result: answer(0, 0, 0) })).toEqual(unknown);
    expect(endCounts({ syncStarted: true, reason: 'container_gone', result: undefined })).toEqual(unknown);
  });

  it('the first window that never started the sync says nothing', () => {
    for (const reason of END_REASONS) {
      expect(endCounts({ syncStarted: false, reason, result: undefined })).toBeUndefined();
      expect(endCounts({ syncStarted: false, reason, result: answer(0, 0, 0) })).toBeUndefined();
    }
  });
});

describe('end notices', () => {
  it('every end reason has a message id the e2e harness knows', () => {
    for (const r of END_REASONS) expect(MESSAGE_IDS as readonly string[]).toContain(`endNotice.${r}`);
  });

  it('the refusal of VS Code 1.149.0 and later is gone (agent host forwarding plan, Task 3)', () => {
    expect(MESSAGE_IDS as readonly string[]).not.toContain('editorHostForwarding');
    expect(MESSAGE_IDS as readonly string[]).not.toContain('endNotice.editor_forwarding');
  });
});

describe('untitledAction', () => {
  it('closes only untitled editors that were empty when first seen', () => {
    expect(untitledAction({ empty: true, firstSeen: true })).toBe('close');
    expect(untitledAction({ empty: false, firstSeen: true })).toBe('warn');
    expect(untitledAction({ empty: false, firstSeen: false })).toBe('warn');
    expect(untitledAction({ empty: true, firstSeen: false })).toBe('none');
  });

  it('never closes an editor the user emptied, and treats a reused URI as new once it was closed', () => {
    const seen = new UntitledSeen();
    const act = (key: string, empty: boolean) => untitledAction({ empty, firstSeen: seen.firstSeen(key) });

    seen.prune(['untitled:Untitled-1']);
    expect(act('untitled:Untitled-1', true)).toBe('close');

    seen.prune(['untitled:Untitled-2']);
    expect(act('untitled:Untitled-2', false)).toBe('warn');
    seen.prune(['untitled:Untitled-2']);
    expect(act('untitled:Untitled-2', true)).toBe('none');

    seen.prune([]);
    seen.prune(['untitled:Untitled-2']);
    expect(act('untitled:Untitled-2', true)).toBe('close');
  });
});

describe('untitled notification ids', () => {
  it('drops the stop confirmation and adds the closed notice', () => {
    expect((MESSAGE_IDS as readonly string[]).includes('untitledModal')).toBe(false);
    expect((MESSAGE_IDS as readonly string[]).includes('untitledClosed')).toBe(true);
    expect((MESSAGE_IDS as readonly string[]).includes('untitledBackup')).toBe(true);
    expect(Object.hasOwn(BUTTONS, 'untitledModal')).toBe(false);
  });
});

// M3-B Task 8: the host clone check at the end of a session (design 5.12).
describe('reopenDecision', () => {
  const ok = (foreign: string[]) => ({ kind: 'ok' as const, foreign });
  const D = (c: string) => c.repeat(64);

  it('an unconfirmed removal does not scan or reopen', () => {
    expect(reopenDecision({ removed: false, scan: undefined, baseline: [] })).toEqual({ action: 'stay' });
    expect(reopenDecision({ removed: false, scan: ok([]), baseline: [] })).toEqual({ action: 'stay' });
  });

  it('treats a timeout as not clean', () => {
    expect(reopenDecision({ removed: true, scan: { kind: 'timeout' }, baseline: [] })).toEqual({ action: 'ask', count: undefined });
    // A scan that could not run at all is not clean either.
    expect(reopenDecision({ removed: true, scan: undefined, baseline: [] })).toEqual({ action: 'ask', count: undefined });
  });

  it('counts new foreign entries', () => {
    expect(reopenDecision({ removed: true, scan: ok([D('a')]), baseline: [D('a')] })).toEqual({ action: 'open' });
    expect(reopenDecision({ removed: true, scan: ok([D('a'), D('b'), D('c')]), baseline: [D('a')] })).toEqual({ action: 'ask', count: 2 });
    expect(reopenDecision({ removed: true, scan: ok([]), baseline: 'unknown' })).toEqual({ action: 'open' });
    expect(reopenDecision({ removed: true, scan: ok([D('a')]), baseline: 'unknown' })).toEqual({ action: 'ask', count: 1 });
  });

  // Final review: the 'stay' path dropped the session record, so opening the clone later ran no check at all.
  it('only an unconfirmed removal keeps the session record, so the window that opens the clone checks it', () => {
    expect(dropsSessionRecord({ action: 'stay' })).toBe(false);
    expect(dropsSessionRecord({ action: 'open' })).toBe(true);
    expect(dropsSessionRecord({ action: 'ask', count: 1 })).toBe(true);
    expect(dropsSessionRecord({ action: 'ask', count: undefined })).toBe(true);
  });

  // M4 e2e (VS Code 1.149.0, queue 07): written one after another, the echo of an earlier write brought the dropped
  // record back, and a write in that time stored it again (race probe). The end flow writes everything at once.
  it('the end flow changes its keys in one change, the record only when it is dropped', () => {
    const trust: CloneTrust = { baseline: ['h1'], trusted: true, clonePath: 'C:\\w\\a' };
    const record: ActiveRecord = { projectId: 'p1', cloneId: 'c1', clonePath: 'C:\\w\\a', kind: 'code', server: 'https://s', cloneBaseline: ['h1'] };
    const p = { reason: 'stopped', record: { ...record, syncStarted: true }, counts: undefined, containerName: 'sbuild-x', trust } as const;
    const common = [
      [noticeKey('C:\\w\\a'), 'stopped'],
      // Cleared as well: an earlier session's numbers must not stay beside this reason.
      [noticeCountsKey('C:\\w\\a'), undefined],
      [installAttemptsKey('sbuild-x'), undefined],
      [cloneTrustKey('c1'), trust],
    ];
    expect(endStateWrites({ ...p, decision: { action: 'open' } })).toEqual([...common, [activeKey('sbuild-x'), undefined]]);
    expect(endStateWrites({ ...p, decision: { action: 'ask', count: 2 } })).toEqual([...common, [activeKey('sbuild-x'), undefined]]);
    // The notice has the numbers, and this window said what it was told: whoever removes the container later does not warn again.
    expect(endStateWrites({ ...p, decision: { action: 'stay' } })).toEqual([...common, [activeKey('sbuild-x'), record]]);
    expect(endStateWrites({ ...p, record: { ...p.record, leftUnconfirmed: true }, decision: { action: 'stay' } })).toEqual([...common, [activeKey('sbuild-x'), record]]);

    // An end before this session's own start has no numbers, and its window may be gone before anyone has read that line.
    const early = { ...record, leftUnconfirmed: true as const };
    expect(endStateWrites({ ...p, record: early, decision: { action: 'stay' } })).toEqual([...common, [activeKey('sbuild-x'), early]]);

    const counts = { kept: 2, lost: 'unknown' } as const;
    expect(endStateWrites({ ...p, counts, decision: { action: 'open' } })[1]).toEqual([noticeCountsKey('C:\\w\\a'), counts]);
  });

  it('the clone scan is outside the cleanup budget', () => {
    expect(END_CLONE_SCAN_TIMEOUT_MS).toBe(10_000);
    expect(CLONE_SCAN_START_TIMEOUT_MS).toBe(30_000);
    expect(END_CLEANUP_BUDGET_MS).toBe(30_000);
  });
});
