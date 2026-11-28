import { describe, expect, it } from 'vitest';
import {
  END_CLEANUP_BUDGET_MS,
  END_CLOSE_TIMEOUT_MS,
  END_DRAFTS_TIMEOUT_MS,
  END_REMOVE_TIMEOUT_MS,
  END_SAVE_TIMEOUT_MS,
  END_TOKEN_DELETE_TIMEOUT_MS,
  END_TOKEN_TIMEOUT_MS,
  UntitledSeen,
  WS_STOP_TIMEOUT_MS,
  untitledAction,
  writesDrafts,
} from '../src/end-rules.js';
import { END_REASONS } from '../src/notices.js';
import { BUTTONS, MESSAGE_IDS } from '../src/prompt-ids.js';

describe('cleanup time limits', () => {
  it('fit in 30 s with the container removal and the token running side by side', () => {
    expect(END_CLEANUP_BUDGET_MS).toBe(28_000);
    expect(END_CLEANUP_BUDGET_MS).toBeLessThanOrEqual(30_000);
    expect(END_CLEANUP_BUDGET_MS).toBe(
      END_SAVE_TIMEOUT_MS +
        END_DRAFTS_TIMEOUT_MS +
        WS_STOP_TIMEOUT_MS +
        END_CLOSE_TIMEOUT_MS +
        Math.max(END_REMOVE_TIMEOUT_MS, END_TOKEN_TIMEOUT_MS + END_TOKEN_DELETE_TIMEOUT_MS),
    );
    expect(END_TOKEN_TIMEOUT_MS + END_TOKEN_DELETE_TIMEOUT_MS).toBeLessThanOrEqual(END_REMOVE_TIMEOUT_MS);
  });
});

describe('writesDrafts', () => {
  it('writes drafts unless the workspace extension is gone or untrusted', () => {
    const writes = END_REASONS.filter(writesDrafts);
    expect(writes).toEqual(['stopped', 'expired', 'revoked', 'unreachable', 'port_exposed']);
    expect(writesDrafts('port_exposed')).toBe(true);
    expect(writesDrafts('container_gone')).toBe(false);
    expect(writesDrafts('workspace_lost')).toBe(false);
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
