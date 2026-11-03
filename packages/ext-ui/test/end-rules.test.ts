import { describe, expect, it } from 'vitest';
import {
  END_CLEANUP_BUDGET_MS,
  END_CLOSE_TIMEOUT_MS,
  END_DRAFTS_TIMEOUT_MS,
  END_REMOVE_TIMEOUT_MS,
  END_SAVE_TIMEOUT_MS,
  END_TOKEN_TIMEOUT_MS,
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
        Math.max(END_REMOVE_TIMEOUT_MS, END_TOKEN_TIMEOUT_MS),
    );
  });
});

describe('writesDrafts', () => {
  it('writes drafts unless the workspace extension is gone or untrusted', () => {
    const writes = END_REASONS.filter(writesDrafts);
    expect(writes).toEqual(['stopped', 'expired', 'revoked', 'unreachable']);
    expect(writesDrafts('container_gone')).toBe(false);
    expect(writesDrafts('workspace_lost')).toBe(false);
  });
});

describe('untitledAction', () => {
  it('closes only empty untitled editors', () => {
    expect(untitledAction({ textLength: 0 })).toBe('close');
    expect(untitledAction({ textLength: 1 })).toBe('warn');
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
