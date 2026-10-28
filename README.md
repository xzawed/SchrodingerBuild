# SchrodingerBuild

소스 코드가 저장소나 파일 형태로 밖에 나가더라도 읽을 수 없게 만드는 것이 목표인 프로젝트다. 언어에 관계없이 모든 소스를 발급된 키로 암호화해 디스크와 Git에는 암호문만 남긴다. 개발자는 에디터 안에서 그때그때 복호화해 평소처럼 편집하고, 빌드는 1회용 토큰으로 Docker 컨테이너 안에서만 복호화해 결과물만 꺼낸다.

지금 이 저장소에서 동작하는 것은 **암호 라이브러리와 인증 서버 두 가지뿐**이다. 에디터 확장, `sbuild` CLI, 복호화 컨테이너는 아직 없다. 아래 "현재 상태"에서 무엇이 되고 무엇이 계획인지 구분해 적었다.

## 해결하려는 문제

- Git 저장소, 백업, 소스 폴더가 통째로 유출되는 경우
- 퇴사자나 분실한 PC에 소스 사본이 남는 경우
- 퇴사자가 재직 중 빼낸 키로 퇴사 **이후**의 코드를 복호화하는 경우(계정 비활성화 시 키 자동 교체)

막지 못하는 것(화면의 평문 복사, 바이너리 리버스 엔지니어링, Cursor AI가 읽는 복호화된 코드 등)은 [SECURITY.md](SECURITY.md)의 위협 모델에 정리했다.

## 동작 방식 (요약)

### 키 계층

| 키 | 보관 위치 | 수명 | 역할 |
|---|---|---|---|
| 루트키 | 서버 환경변수(`ROOT_KEY`) 또는 키 파일(`ROOT_KEY_FILE`) | 장기, 수동 교체 | 마스터키를 감싼다 |
| 마스터키 | DB, 루트키로 감싼 상태 | 자동 교체(기본 7일, `MASTER_KEY_ROTATION_DAYS`) | 데이터 키를 감싼다 |
| 데이터 키(DEK) | DB, 마스터키로 감싼 상태 | 프로젝트별 버전 관리 | 소스 파일을 암호화한다 |

- 마스터키를 교체하면 DEK만 다시 감싼다. 소스 파일은 다시 암호화하지 않는다.
- 사용자를 비활성화하거나 프로젝트 멤버에서 빼면, 그 프로젝트에 새 DEK 버전이 생기고 "재암호화 필요" 상태가 된다. 이전 버전은 과거 이력 열람용으로 읽기 전용이 된다.
- 마스터키는 어떤 API로도 서버 밖으로 나가지 않는다.

### 파일 형식 v1

```
[매직 "SCHR" 4B][포맷 버전 1B][프로젝트 ID 16B][DEK 버전 4B][nonce 12B][암호문 ...][GCM 태그 16B]
```

- 내용은 AES-256-GCM으로 암호화하고, 파일마다 무작위 96비트 nonce를 쓴다.
- 연관 데이터(AAD)는 헤더 전체와 정규화된 상대 경로다. 그래서 암호화된 파일을 다른 경로로 옮기면 복호화가 실패한다.
- 경로 정규화 규칙(`packages/crypto/src/paths.ts`)은 형식의 일부라 바꿀 수 없다. 바꾸면 기존 파일을 열 수 없게 된다.
- 키 감싸기도 AES-256-GCM이며 Node.js 내장 `crypto`만 쓴다.

### 빌드 토큰

1. 개발자가 액세스 토큰으로 `POST /projects/:id/build-tokens`를 호출해 빌드 토큰을 받는다.
2. 복호화 컨테이너가 `POST /build-tokens/redeem`으로 토큰을 그 프로젝트의 DEK(현재 버전과 읽기 전용 이전 버전)와 바꾼다. 토큰은 1회만 쓸 수 있고 기본 5분(`BUILD_TOKEN_TTL_SEC=300`) 뒤 만료된다.
3. 컨테이너는 메모리 전용 공간(tmpfs)에서 소스를 복호화해 빌드하고 결과물만 내보낸다.

서버 쪽(1, 2단계)은 구현돼 있다. 3단계의 복호화 컨테이너와 이를 부르는 CLI는 아직 없다.

### 인증

- 로그인은 이메일 + 비밀번호 + TOTP(OTP 앱)다.
- 액세스 토큰 15분(`ACCESS_TOKEN_TTL_SEC=900`), 리프레시 토큰은 로그인 시점부터 8시간(`REFRESH_TOKEN_TTL_SEC=28800`)이다. 리프레시 토큰은 쓸 때마다 교체되고, 재사용이 감지되면 그 세션 계열이 모두 무효가 된다.
- 비밀번호를 맞힌 뒤 OTP를 연속 5번(`LOCK_TOTP_THRESHOLD`) 틀리거나, 비밀번호를 연속 20번(`LOCK_PASSWORD_THRESHOLD`) 틀리면 계정이 잠기고, 본인에게 잠금 해제 메일이 간다.
- 관리자는 초대, OTP 재등록, 비밀번호 재설정 링크를 발급한다. 각 링크는 두 번째 확인 수단을 요구한다.
- 로그인 성공·실패, DEK 조회, 빌드 토큰 발급·교환, 관리자 작업, 키 교체, 계정 잠금·해제, 링크 발급·사용은 감사 로그에 남는다. 감사 로그에는 키나 소스 내용을 넣지 않는다.

## 현재 상태와 로드맵

| 마일스톤 | 내용 | 상태 |
|---|---|---|
| M1 | 암호 라이브러리(`packages/crypto`), 인증 서버(`packages/server`), 온프레미스 `docker compose` 기동 | 완료 |
| M1.1 | 계정 복구(초대, OTP 재등록, 비밀번호 재설정 링크), 계정 잠금과 메일 해제, 관리자 사용자 관리 | 완료 |
| M2 | 편집 핵심: 개발 컨테이너의 tmpfs 평문 사본으로 편집, 저장 시 암호화, 파일·폴더 이름 암호화, 24시간 편집 세션(30초 상태 확인), 저장하지 않은 수정 내용 임시본 | 설계 완료, 구현 계획(M2-A) 작성, 구현 전 |
| M3 | Docker 안에서 실행, 테스트, 디버그, 프로젝트 빌드(`sbuild build`) | 계획 |
| M4 | Git 비교·병합을 평문으로 보기(diff/merge 드라이버) | 계획 |
| M5 | C#, Java, C/C++ 지원 | 계획 |

- 에디터 확장(`packages/extension`), `sbuild` CLI, 복호화·개발 컨테이너 이미지는 이 저장소에 아직 없다. 설계 문서에 나오는 `sbuild` 명령은 계획일 뿐 실행할 수 없다.
- 서버는 Railway + Supabase와 온프레미스 양쪽에 같은 이미지로 배포하도록 설계했다. 온프레미스 `docker compose` 기동은 실측했지만, Railway + Supabase 배포는 아직 실측하지 않았다.

## 저장소 구조

```
packages/
  crypto/            @sbuild/crypto — AES-256-GCM, 키 감싸기, 파일 형식 v1, 경로 정규화
  server/            @sbuild/server — Fastify 5 인증 서버
    src/db/migrations/   SQL 마이그레이션 (서버 기동 시 자동 적용)
    src/http/routes/     HTTP 라우트 (auth, projects, build-tokens, links, admin)
    src/bootstrap.ts     첫 관리자 생성 명령
    test/                Vitest 테스트 (실제 PostgreSQL 사용)
docker/server.Dockerfile 서버 이미지
docker-compose.yml       온프레미스 배포 (PostgreSQL + 서버)
docker-compose.dev.yml   개발·테스트용 PostgreSQL
.env.example             모든 환경변수와 기본값, 루트키 교체 절차
docs/superpowers/specs/  설계 문서
docs/superpowers/plans/  구현 계획
docs/operations/         운영 문서
```

## 요구 사항

- Node.js 22.12 이상 (`package.json`의 `engines`)
- pnpm 10.32.1 (`packageManager`). `corepack enable`을 한 번 실행하면 이 버전이 쓰인다.
- Docker. Windows에서는 Docker Desktop. 개발·테스트용 PostgreSQL과 온프레미스 배포에 쓴다.
- PostgreSQL 17 (두 compose 파일 모두 `postgres:17` 이미지를 쓴다)

## 개발 환경 준비와 검사

```sh
pnpm install
pnpm dev:db        # docker-compose.dev.yml의 PostgreSQL 17을 localhost:54329에 띄운다 (계정·DB 모두 sbuild)
pnpm typecheck     # pnpm -r typecheck
pnpm build         # pnpm -r build
pnpm test          # pnpm -r test (Vitest)
```

- 서버 테스트는 실제 PostgreSQL이 필요하다. `TEST_DATABASE_URL`(없으면 `postgres://sbuild:sbuild@localhost:54329/sbuild`)에 관리자로 접속해, 테스트마다 `sbuild_test_<무작위>` 데이터베이스를 만들고 지운다.
- 패키지 하나만 돌리려면 `pnpm --filter @sbuild/crypto test`나 `pnpm --filter @sbuild/server test`를 쓴다.
- 개발용 DB를 내리려면 `docker compose -f docker-compose.dev.yml down`을 실행한다. 데이터까지 지우려면 `-v`를 붙인다.

## 로컬에서 서버 실행

서버 프로세스는 `.env` 파일을 스스로 읽지 않는다. 아래처럼 Node.js의 `--env-file` 옵션으로 넘긴다.

1. `.env.example`을 `.env`로 복사한다. `.env`는 커밋하지 않는다(`.gitignore`에 있다).
2. `.env`에서 개발용으로 다음을 바꾼다.
   - `ROOT_KEY=` 줄의 주석을 풀고 새로 만든 키를 넣는다. 키는 `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`로 만든다.
   - `MAIL_TRANSPORT=log`로 바꾼다. 메일 대신 링크와 코드가 서버 로그에 찍힌다. 개발 전용이다.
   - 내 PC에서만 접속하려면 `HOST=127.0.0.1`로 바꾼다. 기본값 `0.0.0.0`은 모든 네트워크 인터페이스에서 받는다.
   - `DATABASE_URL`과 `PUBLIC_BASE_URL`은 예시값이 `pnpm dev:db`와 `http://localhost:8080`에 맞춰져 있다.
3. 빌드하고 실행한다. 기동할 때 마이그레이션이 적용된다.

```sh
pnpm dev:db
pnpm build
node --env-file=.env packages/server/dist/main.js
```

4. 다른 터미널에서 첫 관리자를 만든다. 비밀번호는 12자 이상이어야 한다. 출력되는 `otpauth://` 주소는 그 자리에서 OTP 앱에 등록하고 어디에도 저장하지 않는다.

```sh
node --env-file=.env packages/server/dist/bootstrap.js create-admin --email admin@example.com --password "<12자 이상>"
```

`curl http://localhost:8080/healthz`가 `{"ok":true}`를 돌려주면 서버가 떠 있는 것이다.

- 값이 비어 있는 변수(예: `PORT=`)는 기본값이 아니라 설정 오류로 처리된다. 기본값을 쓰려면 그 줄을 주석으로 둔다.
- `pnpm server:start`도 같은 `main.js`를 실행하지만 `.env`를 읽지 않는다. 쓰려면 환경변수를 셸에 먼저 넣어야 한다.

## 온프레미스 배포 (`docker compose`)

`docker-compose.yml`은 프로젝트 이름 `sbuild`로 PostgreSQL 17과 서버를 띄운다. 루트키는 Docker secret(`./secrets/root_key`)으로 넣는다.

1. `.env.example`을 `.env`로 복사한다.
   - `POSTGRES_PASSWORD`를 정한다. URL에 그대로 들어가므로 영문·숫자만 쓴다. 예: `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`
   - `ROOT_KEY`와 `ROOT_KEY_FILE`은 주석으로 둔다. compose가 `ROOT_KEY_FILE=/run/secrets/root_key`를 직접 넣는다.
   - 메일(`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM`)과 `PUBLIC_BASE_URL`(https 주소)을 실제 값으로 넣는다. `MAIL_TRANSPORT=smtp`에서 `SMTP_HOST`나 `MAIL_FROM`이 없으면 서버가 뜨지 않는다.
2. 루트키 파일을 만든다.

```powershell
# Windows PowerShell
New-Item -ItemType Directory -Force secrets
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" | Set-Content -Encoding ascii secrets/root_key
```

```sh
# Linux / macOS
mkdir -p secrets
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" > secrets/root_key
sudo chown 1000:1000 secrets/root_key && sudo chmod 0400 secrets/root_key   # 컨테이너의 node 사용자(uid 1000)가 읽을 수 있어야 한다
```

3. 기동하고 첫 관리자를 만든다.

```sh
docker compose up -d --build
docker compose exec server node packages/server/dist/bootstrap.js create-admin --email admin@example.com --password "<12자 이상>"
curl http://127.0.0.1:8080/healthz
```

- 서버 포트는 `127.0.0.1:8080`에만 열린다. 앞에 TLS 리버스 프록시를 두고 `REQUIRE_HTTPS=true`와 그 프록시에 맞는 `TRUST_PROXY`를 설정한다. 비밀번호, OTP, 데이터 키가 이 연결로 오가므로 8080을 평문 HTTP로 LAN에 열지 않는다.
- 서버 컨테이너에는 일부러 재시작 정책이 없다. 루트키가 맞지 않는 등 기동에 실패하면 계속 재시작하지 않고 멈춰 있게 하려는 것이다. 배포를 확인한 뒤 `restart: unless-stopped`를 검토한다.
- **루트키와 DB를 모두 잃으면 모든 소스를 영구히 복구할 수 없다.** 루트키와 DB를 따로, 안전하게 백업한다.
- Railway에서 쓸 때의 설정(`TRUST_PROXY=1`, SMTP 릴레이 예시)은 `.env.example` 주석에 있다. 이 구성은 아직 실측하지 않았다.

## HTTP API 개요

| 경로 | 설명 |
|---|---|
| `GET /healthz` | 상태 확인 |
| `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `GET /me` | 로그인, 토큰 갱신, 로그아웃, 내 정보 |
| `GET /projects`, `GET /projects/:id` | 내가 멤버인 프로젝트 |
| `GET /projects/:id/keys/active`, `GET /projects/:id/keys/:version` | DEK 조회 |
| `POST /projects/:id/build-tokens`, `POST /build-tokens/redeem` | 빌드 토큰 발급과 1회 교환 |
| `POST /projects/:id/rekey-complete` | 저장소 재암호화 완료 보고 |
| `/links/:token/...` | 메일·Slack으로 전달되는 계정 링크 페이지(잠금 해제, OTP 재등록, 비밀번호 재설정, 초대) |
| `/admin/...` | 사용자·프로젝트·멤버 관리, 세션 폐기, 키 교체, 루트키 재포장, 감사 로그 조회 |

관리자 API의 상황별 사용법은 [docs/operations/account-recovery.md](docs/operations/account-recovery.md)에 있다.

## 문서

- [전체 설계](docs/superpowers/specs/2026-10-26-schrodinger-build-design.md) — 목표, 위협 모델(1.1절), 키 계층, 파일 형식, 서버, 빌드 흐름
- [계정 복구·잠금 설계 (M1.1)](docs/superpowers/specs/2026-10-27-account-recovery-lockout-design.md)
- [M2 편집 핵심 설계](docs/superpowers/specs/2026-10-28-m2-editor-core-design.md)
- 구현 계획: [M1](docs/superpowers/plans/2026-10-26-m1-crypto-core-auth-server.md), [M1.1](docs/superpowers/plans/2026-10-27-m1.1-account-recovery-lockout.md), [M2-A](docs/superpowers/plans/2026-10-28-m2a-names-edit-sessions-spike.md)
- [인증 서버 HTTP 계약](docs/server.md) — 라우트별 요청·응답, 오류 코드, 요청 한도, 기동 실패 대처
- [암호 라이브러리](docs/crypto.md) — 파일 형식 v1, 경로 정규화, 이름 암호화, 키 래핑
- 운영: [계정 복구·잠금 운영 안내](docs/operations/account-recovery.md)
- [SECURITY.md](SECURITY.md) — 취약점 신고, 위협 모델, 알고 감수한 위험, 운영자 안내
- [CONTRIBUTING.md](CONTRIBUTING.md) — 개발 절차, 브랜치·커밋 규칙, 코드 규칙

## 라이선스

아직 라이선스를 정하지 않았다. 저장소에 `LICENSE` 파일이 없으므로, 별도 허락 없이 이 코드를 복제·배포·수정할 권리는 주어지지 않는다.
