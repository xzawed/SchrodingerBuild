# SchrodingerBuild

소스 파일을 디스크와 Git에 암호문으로만 두기 위한 키 계층과 인증 서버다. 지금 트리에 있는 것은 두 패키지뿐이다.

| 패키지 | 역할 |
|---|---|
| `packages/crypto` | 파일 형식 v1. AES-256-GCM, 경로를 AAD에 묶는다. [`docs/crypto.md`](docs/crypto.md) |
| `packages/server` | 사용자·프로젝트·데이터 키·세션·빌드 토큰·계정 링크. [`docs/server.md`](docs/server.md) |

에디터 확장, `sbuild` CLI, 복호화 컨테이너는 이 저장소에 없다. 그 설계는 [`docs/superpowers/specs/2026-10-26-schrodinger-build-design.md`](docs/superpowers/specs/2026-10-26-schrodinger-build-design.md)에 초안으로 있다. 동작의 기준은 그 초안이 아니라 코드와 아래 문서다.

계정 복구·잠금의 운영 절차는 [`docs/operations/account-recovery.md`](docs/operations/account-recovery.md)에 있다.

## 요구 사항

- Node.js `>=22.12` (`package.json`의 `engines`)
- pnpm `10.32.1` (`packageManager`. `corepack enable` 뒤 저장소 루트에서 쓰면 된다)
- PostgreSQL 17 (`docker-compose.dev.yml`과 `docker-compose.yml`이 `postgres:17`을 쓴다)

서버 프로세스는 `.env` 파일을 읽지 않는다. 로컬에서 `pnpm server:start`를 쓸 때는 변수를 셸에 넣어야 한다. Compose는 `env_file: .env`로 컨테이너에 넣는다.

## 로컬에서 서버 띄우기

```sh
cp .env.example .env
# .env 에서 개발용으로 바꿀 것:
#   MAIL_TRANSPORT=log
#   PUBLIC_BASE_URL=http://localhost:8080
#   ROOT_KEY_ID=root-1
#   ROOT_KEY=<32바이트 base64>
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

pnpm install
pnpm dev:db          # postgres를 127.0.0.1:54329 에 띄운다. 계정 sbuild/sbuild, DB sbuild
set -a && source .env && set +a
pnpm build
pnpm server:start    # node packages/server/dist/main.js — 기동 시 마이그레이션을 적용한다
```

`DATABASE_URL` 기본 예시 `postgres://sbuild:sbuild@localhost:54329/sbuild`는 `docker-compose.dev.yml`과 맞다. 빈 값(`PORT=`)은 기본값이 아니라 기동 오류다. 기본값을 쓰려면 그 줄을 주석으로 둔다.

첫 관리자는 서버가 뜬 같은 환경에서 만든다. 표준 출력의 `otpauth://`는 그 자리에서 OTP 앱에 넣고, 파일로 남기지 않는다.

```sh
node packages/server/dist/bootstrap.js create-admin --email admin@example.com --password '<12자 이상>'
```

이미 관리자가 있으면 종료 코드 1과 `admin already exists`다. 비밀번호가 12자 미만이면 종료 코드 2다.

테스트는 개발용 Postgres가 만든 데이터베이스를 추가로 만든다. `TEST_DATABASE_URL`을 비우면 `postgres://sbuild:sbuild@localhost:54329/sbuild`를 관리자 접속으로 쓴다.

```sh
pnpm test
pnpm typecheck
```

## 온프레미스 Compose

`docker-compose.yml`은 프로젝트 이름 `sbuild`로 Postgres와 서버를 띄운다. 서버 포트는 `127.0.0.1:8080`만 연다. 재시작 정책은 없다. 루트 키가 맞지 않아 죽는 프로세스가 반복되지 않게 하기 위해서다. 기동이 확인된 뒤에 `restart: unless-stopped`를 검토한다.

루트 키 파일, `TRUST_PROXY`, `REQUIRE_HTTPS`, SMTP는 `.env.example`이 기준이다. 루트 키 사본이 없으면 마스터 키를 풀 수 없고, 데이터베이스가 없으면 래핑된 키 행이 없다. 둘을 따로 백업한다.

```sh
mkdir -p secrets
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" > secrets/root_key
sudo chown 1000:1000 secrets/root_key && sudo chmod 0400 secrets/root_key
docker compose up --build
docker compose exec server node packages/server/dist/bootstrap.js create-admin \
  --email admin@example.com --password '<12자 이상>'
```

컨테이너의 `node` 사용자는 uid 1000이다. 루트 키 파일을 그 사용자가 읽지 못하면 서버는 뜨지 않는다.
