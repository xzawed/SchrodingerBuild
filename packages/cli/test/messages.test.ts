import { describe, expect, test } from 'vitest';
import { helperFailed } from '../src/messages.js';

describe('helperFailed', () => {
  test('helperFailed uses report wording for reused codes in test mode', () => {
    expect(helperFailed('NO_MATCH', { pattern: 2 }, 'reports')).toBe('리포트 패턴에 맞는 파일이 없습니다: reports[2]');
    expect(helperFailed('NOT_REGULAR', { pattern: 0 }, 'reports')).toBe('리포트가 심볼릭 링크나 특수 파일이거나 시험 폴더가 링크입니다: reports[0]');
    expect(helperFailed('NOT_REGULAR', {}, 'reports')).toBe('리포트가 심볼릭 링크나 특수 파일이거나 시험 폴더가 링크입니다');
    expect(helperFailed('BAD_NAME', { pattern: 1 }, 'reports')).toBe(
      '리포트 이름을 쓸 수 없습니다(Windows 장치 이름, 끝의 점이나 공백, 예약 문자, 제어 문자, NFC가 아님, 대소문자만 다른 이름): reports[1]',
    );
    expect(helperFailed('WRITE_FAILED', {}, 'reports')).toBe('리포트 폴더에 쓰지 못했습니다');
    for (const code of ['NO_MATCH', 'NOT_REGULAR', 'BAD_NAME', 'WRITE_FAILED']) {
      const text = helperFailed(code, { pattern: 3 }, 'reports');
      expect(text, code).not.toMatch(/결과물|봉인|artifacts/);
    }
  });

  test('the new report codes have their own wording and pattern index', () => {
    for (const code of ['FROM_SOURCE', 'LINKED', 'SOURCE_COPY', 'TOO_BIG']) {
      const text = helperFailed(code, { pattern: 4 }, 'reports');
      expect(text, code).toMatch(/리포트/);
      expect(text, code).toMatch(/: reports\[4\]$/);
      expect(text, code).not.toMatch(/도우미 오류/);
    }
    expect(helperFailed('TOO_MANY', {}, 'reports')).toMatch(/1000/);
    expect(helperFailed('TOO_BIG', {}, 'reports')).toMatch(/8 MiB.*64 MiB/);
  });

  test('build keeps its wording, and artifacts[N] only on NO_MATCH as before', () => {
    expect(helperFailed('NO_MATCH', { pattern: 2 })).toBe('artifacts 패턴에 맞는 파일이 없습니다: artifacts[2]');
    expect(helperFailed('NOT_REGULAR', {})).toBe('결과물에 심볼릭 링크나 특수 파일이 있습니다');
    expect(helperFailed('BAD_NAME', {})).toBe('결과물 경로가 NFC가 아닙니다');
    expect(helperFailed('WRITE_FAILED', {})).toBe('출력 폴더에 봉인 파일을 쓰지 못했습니다');
    expect(helperFailed('DECRYPT_FAILED', { failed: 3 })).toBe('클론의 파일을 복호화하지 못했습니다: 3개');
  });
});
