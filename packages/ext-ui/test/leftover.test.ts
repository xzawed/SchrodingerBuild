import { describe, expect, test } from 'vitest';
import { leftoverVerdict, parseLiveness } from '../src/leftover.js';

describe('leftoverVerdict', () => {
  test('a container pinged within 120 s is live', () => {
    expect(leftoverVerdict({ aliveAgeSec: 0 })).toBe('live');
    expect(leftoverVerdict({ aliveAgeSec: 119 })).toBe('live');
    expect(leftoverVerdict({ aliveAgeSec: 120 })).toBe('stale');
  });

  test('a negative age counts as zero', () => {
    expect(leftoverVerdict({ aliveAgeSec: -30 })).toBe('live');
    expect(leftoverVerdict({ startedAgeSec: -30 })).toBe('live');
  });

  test('without an alive file a container younger than 290 s is live', () => {
    expect(leftoverVerdict({ startedAgeSec: 10 })).toBe('live');
    expect(leftoverVerdict({ startedAgeSec: 289 })).toBe('live');
    expect(leftoverVerdict({ startedAgeSec: 290 })).toBe('stale');
  });

  test('the alive file decides when there is one', () => {
    expect(leftoverVerdict({ aliveAgeSec: 10, startedAgeSec: 100_000 })).toBe('live');
    expect(leftoverVerdict({ aliveAgeSec: 200, startedAgeSec: 10 })).toBe('stale');
  });

  test("the user's own window that just closed does not count as attached", () => {
    // Last ping 20 s ago, this profile's window on the container closed 10 s ago.
    expect(leftoverVerdict({ aliveAgeSec: 20, startedAgeSec: 600 }, 10)).toBe('stale');
    // A ping in flight when the window closed may land just after: within DETACH_MARGIN_SEC.
    expect(leftoverVerdict({ aliveAgeSec: 6, startedAgeSec: 600 }, 10)).toBe('stale');
  });

  test('a ping after the close means another window attached', () => {
    expect(leftoverVerdict({ aliveAgeSec: 4, startedAgeSec: 600 }, 10)).toBe('live');
    expect(leftoverVerdict({ aliveAgeSec: 3, startedAgeSec: 600 }, 60)).toBe('live');
  });

  test('a window closed before its first ping leaves nobody attached', () => {
    expect(leftoverVerdict({ startedAgeSec: 60 }, 10)).toBe('stale');
  });

  test('a close recorded before this container started is about an older container', () => {
    expect(leftoverVerdict({ startedAgeSec: 5 }, 10)).toBe('live');
    expect(leftoverVerdict({ aliveAgeSec: 2, startedAgeSec: 30 }, 60)).toBe('live');
    expect(leftoverVerdict({ startedAgeSec: 10 }, 10)).toBe('live');
  });

  test('a ping more than the margin after the close keeps the container attached', () => {
    // Touched 8 s after a close 20 s ago: another window pinged since.
    expect(leftoverVerdict({ aliveAgeSec: 12, startedAgeSec: 600 }, 20)).toBe('live');
  });

  test('a close time in the future (host clock moved back) is not used', () => {
    expect(leftoverVerdict({ aliveAgeSec: 3, startedAgeSec: 600 }, -30)).toBe('live');
    expect(leftoverVerdict({ aliveAgeSec: 200, startedAgeSec: 600 }, -30)).toBe('stale');
  });

  test('nothing known is unknown', () => {
    expect(leftoverVerdict(undefined)).toBe('unknown');
    expect(leftoverVerdict({})).toBe('unknown');
  });
});

describe('parseLiveness', () => {
  test('parseLiveness reads the clock, the alive mtime and the start time', () => {
    // Started at epoch 400 s, 600 s before the container clock's 1000.
    expect(parseLiveness('1000\n990\n', '1970-01-01T00:06:40.000Z')).toEqual({ aliveAgeSec: 10, startedAgeSec: 600 });
    expect(parseLiveness('1000\n-\n', '1970-01-01T00:06:40Z')).toEqual({ startedAgeSec: 600 });
    expect(parseLiveness('1000\r\n990\r\n', '1970-01-01T00:06:40Z')).toEqual({ aliveAgeSec: 10, startedAgeSec: 600 });
  });

  test('parseLiveness reads the start time in the shapes docker inspect prints', () => {
    // 2026-11-27T06:23:04Z is epoch 1795760584. Go trims trailing zeros, so the fraction has 0–9 digits.
    for (const startedAt of [
      '2026-11-27T06:23:04.123456789Z\n',
      '2026-11-27T06:23:04.5Z',
      '2026-11-27T06:23:04Z',
      '2026-11-27T06:23:04.12+00:00',
    ]) {
      expect(parseLiveness('1795760684\n-\n', startedAt)).toEqual({ startedAgeSec: 100 });
    }
  });

  test('parseLiveness gives up on anything it cannot read', () => {
    expect(parseLiveness('', '1970-01-01T00:06:40Z')).toBeUndefined();
    expect(parseLiveness('abc\n990\n', '1970-01-01T00:06:40Z')).toBeUndefined();
    expect(parseLiveness('1000\n99x\n', '1970-01-01T00:06:40Z')).toBeUndefined();
    expect(parseLiveness('1000\n990\n', 'not a date')).toBeUndefined();
    expect(parseLiveness('1000\n990\n', '')).toBeUndefined();
  });
});
