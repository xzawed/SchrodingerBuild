import { describe, expect, it, test } from 'vitest';
import { BarWatch, endNoticeFlags, pickLabel } from '../src/dev-end.js';
import { endNotice, leftoverNotice, type EndSessionReason } from '../src/notices.js';
import { BUTTONS } from '../src/prompt-ids.js';
import { statusText, type UiState } from '../src/status.js';

const REASONS: EndSessionReason[] = ['stopped', 'expired', 'revoked', 'unreachable', 'container_gone', 'workspace_lost', 'port_exposed', 'host_forwarding', 'forwarding_unchecked'];

describe('end notice flags', () => {
  for (const reason of REASONS) {
    it(`${reason}: what the notice says of the last changes, and nothing else of it`, () => {
      const flags = (counts: Parameters<typeof endNotice>[1]) => endNoticeFlags(endNotice(reason, counts));
      expect(flags(undefined)).toEqual({ kept: false, lost: false, unconfirmed: false });
      expect(flags({ kept: 3, lost: 0 })).toEqual({ kept: true, lost: false, unconfirmed: false });
      expect(flags({ kept: 0, lost: 2 })).toEqual({ kept: false, lost: true, unconfirmed: false });
      expect(flags({ kept: 3, lost: 2 })).toEqual({ kept: true, lost: true, unconfirmed: false });
      expect(flags({ kept: 0, lost: 'unknown' })).toEqual({ kept: false, lost: false, unconfirmed: true });
      expect(flags({ kept: 3, lost: 'unknown' })).toEqual({ kept: true, lost: false, unconfirmed: true });
    });
  }
  it('a container that went without the end flow', () => {
    expect(endNoticeFlags(leftoverNotice({ unconfirmed: true, how: 'gone' })!.text)).toEqual({ kept: false, lost: false, unconfirmed: true });
    expect(endNoticeFlags(leftoverNotice({ unconfirmed: false, how: 'removed' })!.text)).toEqual({ kept: false, lost: false, unconfirmed: false });
  });
});

test('the status bar item: each change of what it says of the writing, once', () => {
  const text = (writing?: { left?: number }, more: Partial<Extract<UiState, { kind: 'editing' }>> = {}) =>
    statusText({ kind: 'editing', remainingSec: 3600, connected: true, failingForSec: 0, rekeyRequired: false, ...more, ...(writing === undefined ? {} : { writing }) });
  const watch = new BarWatch();
  expect(watch.look(text())).toBeUndefined();
  expect(watch.look(text({}))).toEqual({ kind: 'writing', left: null });
  expect(watch.look(text({ left: 1000 }))).toEqual({ kind: 'writing', left: 1000 });
  expect(watch.look(text({ left: 1000 }, { connected: false, failingForSec: 7 }))).toBeUndefined();
  expect(watch.look(text({ left: 3 }))).toEqual({ kind: 'writing', left: 3 });
  expect(watch.look(text())).toEqual({ kind: 'quiet', left: null });
  expect(watch.look(text())).toBeUndefined();
});

test('a pick of the stop is chosen by its button id; any other pick by its label', () => {
  expect(pickLabel('endWritingChoice', 'now')).toBe(BUTTONS.endWriting.now);
  expect(pickLabel('endWritingChoice', 'keep')).toBe(BUTTONS.endWriting.keep);
  expect(pickLabel('endWritingChoice', 'dismiss')).toBeUndefined();
  expect(pickLabel('endWritingChoice', undefined)).toBeUndefined();
  expect(pickLabel('devImage', 'node')).toBe('node');
});
