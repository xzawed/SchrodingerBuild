import { describe, expect, test } from 'vitest';
import { bundleInfo, bundleLine } from '../src/bundle-info.js';

const GOOD = { createdAt: '2026-11-28T12:00:00.123Z', commit: '0123456789abcdef0123456789abcdef01234567', dirty: false, keyVersion: 2 };
const UNKNOWN = '봉인 파일 정보: 만든 때 모름, 커밋 모름, 변경 여부 모름, 키 판 모름';

describe('what the CLI says about the bundle it starts', () => {
  test('one line with the build time, the short commit, whether the clone had changes, and the key version', () => {
    expect(bundleLine(bundleInfo(GOOD))).toBe('봉인 파일 정보: 만든 때 2026-11-28T12:00:00Z, 커밋 0123456789ab, 커밋하지 않은 변경 없음, 키 판 2');
    expect(bundleLine(bundleInfo({ ...GOOD, commit: 'ab'.repeat(32), dirty: true }))).toBe(
      '봉인 파일 정보: 만든 때 2026-11-28T12:00:00Z, 커밋 abababababab, 커밋하지 않은 변경 있음, 키 판 2',
    );
    // Built before the clone's first commit.
    expect(bundleLine(bundleInfo({ ...GOOD, commit: '' }))).toContain(', 커밋 없음, ');
  });

  test('a field that is missing or odd is unknown, and the others are still told', () => {
    for (const nothing of [undefined, null, 'x', 7, [], {}]) expect(bundleLine(bundleInfo(nothing)), JSON.stringify(nothing)).toBe(UNKNOWN);
    const { commit, ...rest } = GOOD;
    expect(bundleLine(bundleInfo(rest))).toBe('봉인 파일 정보: 만든 때 2026-11-28T12:00:00Z, 커밋 모름, 커밋하지 않은 변경 없음, 키 판 2');
    expect(bundleLine(bundleInfo({ commit }))).toBe('봉인 파일 정보: 만든 때 모름, 커밋 0123456789ab, 변경 여부 모름, 키 판 모름');
  });

  test('no text of the bundle reaches the line unless it is a time or a commit ID', () => {
    // Date.parse takes these, and so does the helper: a date that is not in the ISO form may hold any text in
    // parentheses, years may have six digits, and a day may be past the end of its month.
    const parsed = ['Sat Nov 28 2026 (\u001b[2J)', 'Sat Nov 28 2026 (canary)', '+012026-11-28T12:00:00.000Z', '2026-02-30T12:00:00.000Z'];
    for (const text of parsed) expect(Date.parse(text), JSON.stringify(text)).not.toBeNaN();
    const odd = {
      createdAt: [
        ...parsed,
        '2026-11-28T12:00:00.000Z\n',
        '2026-13-28T12:00:00.000Z',
        '2'.repeat(4096),
        1_795_000_000_000,
      ],
      commit: ['\u001b]0;x\u0007', 'main', '0123456789ab', `${GOOD.commit}\n`, `${GOOD.commit}canary`, GOOD.commit.toUpperCase(), 'a'.repeat(4096), 7, null],
      dirty: ['true', 1, null],
      keyVersion: ['2', -1, 1.5, 2 ** 32, Number.NaN, null],
    };
    const unknown = { createdAt: '만든 때 모름', commit: '커밋 모름', dirty: '변경 여부 모름', keyVersion: '키 판 모름' };
    for (const [field, values] of Object.entries(odd)) {
      for (const value of values) {
        const line = bundleLine(bundleInfo({ ...GOOD, [field]: value }));
        expect(line, `${field} ${JSON.stringify(value)?.slice(0, 40)}`).toContain(unknown[field as keyof typeof unknown]);
        expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]|canary/);
        expect(line.length).toBeLessThan(120);
      }
    }
  });

  test('a target name in the event is not repeated', () => {
    expect(bundleLine(bundleInfo({ ...GOOD, target: 'api' }))).toBe(bundleLine(bundleInfo(GOOD)));
  });
});
