import { ApiError } from '@sbuild/edit-client';
import { describe, expect, test } from 'vitest';
import { MAX_FILES, MAX_MANIFEST_BYTES } from '../src/helper/payload.js';
import { ImageError } from '../src/images.js';
import { describeError, filesAndBytes, helperFailed } from '../src/messages.js';
import { MAX_CLONE_FILE_BYTES, RepoError } from '../src/repo.js';
import { InputEnded, OtpFormatError } from '../src/session.js';
import { UnnamedFileError } from '../src/unnamed-file.js';

describe('describeError', () => {
  test('a declared volume the container does not mount says what to change and where to read the path', () => {
    const text = describeError(new ImageError('ENV_VOLUME'));
    for (const part of ['VOLUME', 'writable', 'caches', '-v', 'docker image inspect']) expect(text).toContain(part);
    expect(describeError(new ImageError('ENV_INSPECT'))).toBe('환경 이미지의 정보를 읽지 못해 컨테이너를 띄우지 않았습니다');
  });

  test('no place for the env file says where to look', () => {
    expect(describeError(new UnnamedFileError())).toMatch(/^앱의 환경 변수를 docker에 넘길 파일을 만들지 못했습니다.*\/dev\/shm/);
  });
});

describe('git and the login questions', () => {
  test('no git, no clone and a git that fails read differently', () => {
    const texts = (['GIT_MISSING', 'NOT_A_CLONE', 'GIT_FAILED'] as const).map((code) => describeError(new RepoError(code)));
    expect(new Set(texts).size).toBe(3);
    expect(texts[0]).toMatch(/git 명령을 찾지 못했습니다.*PATH/);
    expect(texts[2]).toMatch(/^git이 클론을 읽지 못했습니다/);
  });

  test('a file of the clone that is not read names the size limit', () => {
    expect(describeError(new RepoError('FILE_UNREADABLE'))).toContain(`${MAX_CLONE_FILE_BYTES / 1024 / 1024} MiB`);
  });

  test('an input that ends says which answers were expected', () => {
    expect(describeError(new InputEnded())).toMatch(/입력이 끝나.*이메일, 비밀번호, OTP/);
  });

  test('an OTP of the wrong shape says what one looks like', () => {
    expect(describeError(new OtpFormatError())).toMatch(/OTP는 숫자 6자리.*다시 실행/);
  });

  test('a login that is too old for a build token says to run the command again', () => {
    expect(describeError(new ApiError('issueBuildToken', 401, 'REAUTH_REQUIRED'))).toMatch(/로그인한 지 오래.*다시 실행/);
    expect(describeError(new ApiError('login', 401, 'INVALID_CREDENTIALS'))).toBe('서버가 요청을 거부했습니다(INVALID_CREDENTIALS)');
  });
});

describe('what the helper reports', () => {
  test('counts reach the screen only as counts', () => {
    expect(filesAndBytes({ files: 3, bytes: 0 })).toBe('파일 3개, 0바이트');
    for (const bad of ['\u001b[2J', '3', -1, 1.5, NaN, undefined, null, {}]) expect(filesAndBytes({ files: bad, bytes: bad })).toBe('파일 ?개, ?바이트');
  });

  test('an unknown code is not repeated', () => {
    for (const code of ['\u001b[31m\nnot a bundle', 'toString', '__proto__']) expect(helperFailed(code, {})).toBe('도우미 오류');
  });
});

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
    expect(helperFailed('NOT_REGULAR', {})).toBe('결과물이 심볼릭 링크나 특수 파일이거나 빌드 폴더가 링크입니다');
    expect(helperFailed('BAD_NAME', {})).toBe('결과물 경로가 NFC가 아닙니다');
    expect(helperFailed('WRITE_FAILED', {})).toBe('출력 폴더에 봉인 파일을 쓰지 못했습니다');
    expect(helperFailed('DECRYPT_FAILED', { failed: 3 })).toBe('클론의 파일을 복호화하지 못했습니다: 3개');
  });

  test('each limit of the artifact list is named by itself', () => {
    const files = helperFailed('TOO_MANY_FILES', {});
    const list = helperFailed('LIST_TOO_BIG', {});
    expect(files).toContain(`${MAX_FILES}개`);
    expect(files).not.toContain('MiB');
    expect(list).toContain(`${MAX_MANIFEST_BYTES / 1024 / 1024} MiB`);
    expect(list).not.toContain(String(MAX_FILES));
    expect(helperFailed('MANIFEST_INVALID', {})).not.toMatch(/[0-9]|상한/);
  });

  test('a volume that is not on tmpfs reads the same for a build and a test', () => {
    for (const list of ['artifacts', 'reports'] as const) {
      expect(helperFailed('NOT_TMPFS', {}, list)).toBe('작업 볼륨이 메모리(tmpfs)에 있지 않아 평문을 쓰지 않고 멈췄습니다');
    }
  });
});
