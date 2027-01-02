import { ApiError, InvalidServerUrlError, NetworkError, type EndReason } from '@sbuild/edit-client';
import { TargetSelectError, TargetsConfigError } from '@sbuild/targets';
import { UsageError } from './args.js';
import { BindSourceError, DockerUnavailableError } from './docker.js';
import { HelperError, type HelperErrorCode } from './helper/errors.js';
import { MAX_FILES, MAX_MANIFEST_BYTES } from './helper/payload.js';
import { ImageError } from './images.js';
import { AppNotStarted, DockerFailed } from './job.js';
import { InputEnded, OtpFormatError, PromptCancelled } from './session.js';
import { MAX_CLONE_FILE_BYTES, RepoError } from './repo.js';
import { UnnamedFileError } from './unnamed-file.js';

// What the CLI says on screen (design 5.10): fixed text, counts, codes, the paths and target names the
// user gave, the bundle path, the server's address, and when and from which commit a bundle was made (bundle-info.ts).
// Never a source file name, a config value, a key, a token or an email.
// Errors are rendered from their codes, never from their messages (AGENTS.md).

const mib = (bytes: number) => `${bytes / (1024 * 1024)} MiB`;

const REPO: Record<RepoError['code'], string> = {
  GIT_MISSING: 'git 명령을 찾지 못했습니다. git을 설치하고 PATH에 있는지 확인하세요',
  NOT_A_CLONE: '현재 폴더가 git 클론 안에 있지 않습니다',
  NO_PROJECT: '클론의 git config에 올바른 sbuild.projectId가 없습니다. 편집기에서 한 번 연 클론인지 확인하세요',
  NO_SERVER: '클론의 git config에 sbuild.server가 없습니다',
  GIT_FAILED: 'git이 클론을 읽지 못했습니다. 클론에서 `git status`를 실행하면 이유가 보일 수 있습니다',
  FILE_MISSING: '설정이 가리키는 파일이 클론에 없습니다',
  FILE_UNREADABLE: `클론의 파일을 읽거나 복호화하지 못했습니다. 심볼릭 링크와 ${mib(MAX_CLONE_FILE_BYTES)}가 넘는 파일은 읽지 않습니다`,
};

const HELPER: Record<HelperErrorCode, string> = {
  BAD_FRAME: '도우미가 키 틀을 거부했습니다',
  BAD_COMMAND: '도우미가 명령을 거부했습니다',
  PING_TIMEOUT: '도우미가 CLI의 신호를 받지 못해 멈췄습니다',
  ABORTED: '도우미가 중단했습니다',
  NOT_TMPFS: '작업 볼륨이 메모리(tmpfs)에 있지 않아 평문을 쓰지 않고 멈췄습니다',
  DECRYPT_FAILED: '클론의 파일을 복호화하지 못했습니다',
  SOURCE_CHANGED: '소스를 푸는 동안 클론의 파일이 바뀌었습니다. 다시 실행하세요',
  NO_SPACE: '소스가 빌드 볼륨에 들어가지 않습니다. schrodinger.yml에서 대상의 build.memory를 늘리세요',
  NO_MATCH: 'artifacts 패턴에 맞는 파일이 없습니다',
  NOT_REGULAR: '결과물이 심볼릭 링크나 특수 파일이거나 빌드 폴더가 링크입니다',
  BAD_NAME: '결과물 경로가 NFC가 아닙니다',
  ARTIFACT_CHANGED: '봉인하는 동안 결과물이 바뀌었습니다',
  TOO_MANY_FILES: `결과물 파일이 ${MAX_FILES}개를 넘었습니다. 압축 파일 하나로 묶거나 artifacts를 좁히세요`,
  LIST_TOO_BIG: `결과물 목록이 ${mib(MAX_MANIFEST_BYTES)}를 넘었습니다. 파일 수나 경로 길이를 줄이거나 압축 파일 하나로 묶으세요`,
  MANIFEST_INVALID: '결과물 목록이 봉인 규칙에 맞지 않습니다',
  WRITE_FAILED: '출력 폴더에 봉인 파일을 쓰지 못했습니다',
  FROM_SOURCE: '리포트가 소스 파일과 같은 경로입니다',
  LINKED: '리포트에 하드 링크가 걸려 있습니다',
  SOURCE_COPY: '리포트가 소스 파일과 내용이 같습니다',
  TOO_MANY: '리포트가 상한을 넘었습니다(파일 1000개)',
  TOO_BIG: '리포트가 상한을 넘었습니다(파일 하나 8 MiB, 합계 64 MiB)',
  BAD_BUNDLE: '봉인 파일이 아니거나 일반 파일이 아닙니다',
  WRONG_PROJECT: '다른 프로젝트의 봉인 파일입니다',
  UNKNOWN_KEY: '봉인 파일의 키 판을 받지 못했습니다',
  TAMPERED: '봉인 파일이 손상되었거나 변조되었습니다',
  BAD_PAYLOAD: '봉인 파일의 목록이 올바르지 않습니다',
  UNSEAL_FAILED: '봉인 파일을 풀어 쓰지 못했습니다',
  INTERNAL: '도우미에서 예상하지 못한 오류가 났습니다',
};

const IMAGE: Record<ImageError['code'], string> = {
  GUARD_MISSING: '감시 바이너리가 없습니다. `pnpm --filter @sbuild/cli run build:guard`로 만드세요(Go가 필요합니다)',
  GUARD_ARCH: 'Docker의 아키텍처를 지원하지 않습니다(amd64, arm64만)',
  GUARD_MODE: '감시 바이너리에 실행 권한이 없습니다. CLI 패키지의 dist/guard/sbuild-guard-linux-*에 chmod 755를 주세요',
  HELPER_BUILD: '도우미 이미지를 만들지 못했습니다',
  ENV_BUILD: '환경 이미지를 만들지 못했습니다. 위의 docker build 출력을 보세요',
  ENV_INSPECT: '환경 이미지의 정보를 읽지 못해 컨테이너를 띄우지 않았습니다',
  // The path is a value of the project's Dockerfile, so the text says where to read it instead.
  ENV_VOLUME:
    '환경 이미지가 선언한 볼륨(VOLUME)에 이 컨테이너가 붙이지 않는 경로가 있습니다. 그대로 띄우면 그 경로에 쓴 것이 디스크에 남을 수 있어 멈췄습니다. ' +
    '그 경로를 대상의 writable(메모리)이나 build.caches(디스크, 내려받은 것만)에 더하세요. sbuild run은 -v로도 붙일 수 있습니다. ' +
    '이미지는 `docker image ls "sbuild-env-*"`로 찾고, 선언한 경로는 `docker image inspect`의 Config.Volumes에서 봅니다',
};

const ENDS: Record<EndReason, string> = { revoked: '폐기', expired: '만료', unreachable: '서버 연락 두절' };

/** Where the login or the credential goes: `ServerClient.baseUrl`, whose host is the one of the request, in ASCII. */
export function serverLine(baseUrl: string): string {
  return `서버: ${baseUrl}`;
}

/** `sbuild test`'s committed reports folder: the path the user gave or the default, and counts. */
export function reportsSaved(dir: string, files: number, bytes: number): string {
  return `리포트: ${dir} (파일 ${files}개, ${bytes}바이트)`;
}

/** The report patterns a partial export skipped, by index only (M3-A 5.10: never the pattern). */
export function reportsMissing(patterns: number[]): string {
  return `리포트 패턴에 맞는 파일이 없어 건너뜀: ${patterns.map((i) => `reports[${i}]`).join(', ')}`;
}

export function reportsNotSaved(): string {
  return '리포트를 꺼내지 못했습니다';
}

export function sessionEnded(reason: EndReason): string {
  return `로그인 세션이 끝나 작업을 멈춥니다(${ENDS[reason]}).`;
}

/** The same for a run with a deploy credential (M14). */
export function credentialEnded(reason: EndReason): string {
  return `배포 자격 증명이 끝나 앱을 멈춥니다(${ENDS[reason]}).`;
}

export function credentialExpires(days: number): string {
  return `배포 자격 증명이 ${days}일 안에 만료됩니다. 새로 만들어 바꾸세요.`;
}

/** The server no longer seals with the bundle's key version; it still opens. */
export function keyVersionRotated(): string {
  return '이 봉인 파일의 키 판은 교체된 옛 판입니다. 다시 빌드하면 새 판으로 봉인합니다.';
}

/** With a deploy credential the CLI's own exit code no longer says what the app's was. */
export function appExited(code: number): string {
  return `앱이 끝났습니다(종료 코드 ${code}).`;
}

function configError(err: TargetsConfigError): string {
  const what = err.problem === 'missing' ? '이 없습니다' : err.problem === 'unknown key' ? '은 알 수 없는 키입니다' : '이 올바르지 않습니다';
  return `schrodinger.yml: ${err.item} 항목${what}`;
}

// `sbuild test` reuses four build codes for its reports; their build wording (결과물, 봉인 파일) would mislead.
const REPORT_WORDING: Partial<Record<HelperErrorCode, string>> = {
  NO_MATCH: '리포트 패턴에 맞는 파일이 없습니다',
  NOT_REGULAR: '리포트가 심볼릭 링크나 특수 파일이거나 시험 폴더가 링크입니다',
  BAD_NAME: '리포트 이름을 쓸 수 없습니다(Windows 장치 이름, 끝의 점이나 공백, 예약 문자, 제어 문자, NFC가 아님, 대소문자만 다른 이름)',
  WRITE_FAILED: '리포트 폴더에 쓰지 못했습니다',
};

/** The counts of a helper event. What a container says is checked before it reaches the screen. */
export function filesAndBytes(event: { files?: unknown; bytes?: unknown }): string {
  const count = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? String(v) : '?');
  return `파일 ${count(event.files)}개, ${count(event.bytes)}바이트`;
}

/**
 * A helper `error` event: its code and a count or a pattern index. `list` names the setting the
 * index points into: `artifacts` for a build, `reports` for a test.
 */
export function helperFailed(code: string, detail: { failed?: number; pattern?: number }, list: 'artifacts' | 'reports' = 'artifacts'): string {
  const known = code as HelperErrorCode;
  const text = (list === 'reports' ? REPORT_WORDING[known] : undefined) ?? (Object.hasOwn(HELPER, code) ? HELPER[known] : '도우미 오류');
  if (code === 'DECRYPT_FAILED' && detail.failed !== undefined) return `${text}: ${detail.failed}개`;
  if (detail.pattern !== undefined) return `${text}: ${list}[${detail.pattern}]`;
  return text;
}

export function describeError(err: unknown): string {
  if (err instanceof UsageError) return err.message;
  if (err instanceof TargetsConfigError) return configError(err);
  if (err instanceof TargetSelectError) {
    return `${err.kind === 'required' ? '대상이 여럿이라 이름이 필요합니다' : '그런 대상이 없습니다'}: ${err.names.join(', ')}`;
  }
  if (err instanceof RepoError) return REPO[err.code];
  if (err instanceof BindSourceError) return err.code === 'MISSING' ? '컨테이너에 붙일 경로가 없습니다' : '컨테이너에 붙일 경로의 종류가 맞지 않습니다';
  if (err instanceof ImageError) return IMAGE[err.code];
  if (err instanceof HelperError) return helperFailed(err.code, err.detail);
  if (err instanceof DockerUnavailableError) return 'docker 명령을 실행하지 못했습니다. Docker가 설치되어 있고 실행 중인지 확인하세요';
  if (err instanceof UnnamedFileError) return '앱의 환경 변수를 docker에 넘길 파일을 만들지 못했습니다. /dev/shm이나 임시 폴더에 쓸 수 있는지 확인하세요';
  if (err instanceof DockerFailed) return 'docker가 tmpfs 볼륨을 만들지 못했습니다';
  if (err instanceof AppNotStarted) return '앱 컨테이너가 60초 안에 시작하지 않았습니다. 볼륨을 넘기지 않고 멈춥니다';
  if (err instanceof PromptCancelled) return '중단했습니다';
  if (err instanceof InputEnded) return '입력이 끝나 로그인 질문의 답을 받지 못했습니다. 표준입력으로 줄 때는 이메일, 비밀번호, OTP를 한 줄에 하나씩 주세요';
  if (err instanceof OtpFormatError) return 'OTP는 숫자 6자리입니다. 로그인 요청을 보내지 않았습니다. 명령을 다시 실행하세요';
  // docker-args refuses a value only after the command line and the bundle were checked: a fixed text.
  if (err instanceof TypeError && /^invalid [a-z ]+$/.test(err.message)) return '컨테이너 인자가 규칙에 맞지 않습니다';
  if (err instanceof InvalidServerUrlError) return '서버 주소가 올바르지 않습니다';
  if (err instanceof NetworkError) return '서버에 연결하지 못했습니다';
  // A server whose EDIT_SESSION_LOGIN_MAX_AGE_SEC is very short, or a PC that slept right after the login.
  if (err instanceof ApiError && err.code === 'REAUTH_REQUIRED') return '로그인한 지 오래되어 서버가 키를 주지 않았습니다. 명령을 다시 실행해 새로 로그인하세요';
  if (err instanceof ApiError) return `서버가 요청을 거부했습니다(${err.code})`;
  return `예상하지 못한 오류입니다(${err instanceof Error ? err.name : typeof err})`;
}
