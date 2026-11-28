[English](README.md) | **한국어**

# SchrodingerBuild

**소스 코드를 Git, 백업, 노트북 등 저장되는 모든 곳에서 암호문으로 두고, 실제로 쓰는 곳에서만 복호화합니다.**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Status: pre-release](https://img.shields.io/badge/status-pre--release-orange)](#로드맵)
[![Encryption: AES-256-GCM](https://img.shields.io/badge/encryption-AES--256--GCM-6f42c1)](#동작-방식)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)](CONTRIBUTING.ko.md)

[![Node.js ≥22.12](https://img.shields.io/badge/Node.js-%E2%89%A522.12-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![pnpm 10.32.1](https://img.shields.io/badge/pnpm-10.32.1-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![TypeScript: strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](docker-compose.yml)

SchrodingerBuild는 언어에 관계없이 저장소의 모든 소스 파일을 암호화합니다. 저장소와 그 이력, 모든 클론에는 암호문만 있습니다. 개발자는 편집할 때 필요한 만큼만 복호화하고, 빌드는 1회용 토큰으로 잠깐 쓰고 버리는 컨테이너 안에서 복호화합니다. 유효한 키가 없으면 코드는 계속 암호문으로 남습니다.

> **상태: 초기 개발 단계.** 지금 동작하는 것은 암호 라이브러리, 인증 서버, 에디터 확장(컨테이너 안에서 편집, 실행, 테스트, 디버그), `sbuild` 명령(봉인 빌드와 보호된 실행)입니다. 확장과 명령은 이 저장소에서 빌드합니다. GitHub 릴리스를 게시하면 VSIX가 올라갑니다. [로드맵](#로드맵), [에디터 확장 사용법](docs/extension.md), [CLI 사용법](docs/cli.md)을 참고하세요.

## 목차

- [왜 필요한가](#왜-필요한가)
- [동작 방식](#동작-방식)
- [로드맵](#로드맵)
- [저장소 구조](#저장소-구조)
- [시작하기](#시작하기)
- [문서](#문서)
- [기여하기](#기여하기)
- [보안](#보안)
- [라이선스](#라이선스)

## 왜 필요한가

소스 코드는 흔한 방식으로 새어 나갑니다. 저장소가 복사되거나, 백업이 노출되거나, 노트북을 잃어버리거나, 팀을 떠난 사람이 클론을 그대로 갖고 있는 경우입니다. SchrodingerBuild는 이런 사본을 키 없이는 쓸모없게 만들면서, 평소 개발 방식은 최대한 그대로 유지하는 것을 목표로 합니다.

## 동작 방식

- **저장할 때는 암호문.** 파일마다 AES-256-GCM으로 암호화합니다. 파일 경로를 암호문에 묶어 두므로, 암호화된 파일을 옮기거나 바꿔치기하면 감지됩니다.
- **교체되는 키로 감싸는 봉투 암호화.** 프로젝트마다 데이터 키가 있습니다. 데이터 키는 마스터키로, 마스터키는 루트키로 감쌉니다. 마스터키는 자동으로 교체되고, 사용자의 접근 권한을 회수하면 그 사용자가 읽을 수 있던 프로젝트에 새 데이터 키 버전이 생깁니다.
- **중앙 키 서비스.** 직접 운영하는 인증 서버가 감싼 키를 보관합니다. 비밀번호와 1회용 코드(TOTP)로 인증한 멤버에게만 키를 내주고, 보안과 관련된 동작을 감사 로그에 남깁니다.
- **필요한 곳에서만 복호화.** 평문은 메모리에만 있게 하는 것이 목표입니다. 개발자가 작업하는 동안의 에디터, 빌드하는 동안의 임시 컨테이너가 그곳입니다. 빌드에는 오래 쓰는 자격 증명 대신 1회용 단기 토큰을 씁니다.

## 로드맵

| 영역 | 상태 |
|---|---|
| 암호 라이브러리(파일 형식, 키 감싸기, 경로와 파일 이름 암호화) | 완료 |
| 인증·키 서버(TOTP 로그인, 프로젝트와 멤버, 키 교체, 계정 복구, 감사 로그) | 완료 |
| Docker Compose로 직접 운영하는 배포 | 완료 |
| 에디터 연동(Cursor 우선, VS Code 호환): 컨테이너에서 편집, 저장 시 암호화, 파일 이름 암호화 | 완료 |
| 명령줄의 봉인 빌드와 보호된 실행(`sbuild build`, `sbuild run`): 평문은 tmpfs 볼륨에만 두고, 빌드 결과물은 따로 된 키로 봉인 | 완료 |
| 에디터의 컨테이너 안에서 실행·테스트·디버그(Go, Python, Rust 디버거, 전달된 포트는 이 PC에서만) | 완료 |
| 결과물만 풀고 소스는 풀 수 없는, 무인 실행용 배포 자격 증명 | 계획 |
| 암호화된 파일의 Git 비교·병합을 읽을 수 있게 표시 | 계획 |
| 지원 언어 추가(C#, Java, C/C++) | 계획 |

## 저장소 구조

```
packages/
  crypto/          @sbuild/crypto        - 암호 라이브러리(파일 형식, 키 감싸기, 경로, 이름)
  server/          @sbuild/server        - 인증·키 서버(Fastify, PostgreSQL)
  sync/            @sbuild/sync          - 암호문 저장소와 평문 작업 공간 사이 동기화
  edit-client/     @sbuild/edit-client   - 편집 세션 HTTP 클라이언트
  ext-protocol/    @sbuild/ext-protocol  - 두 확장이 공유하는 명령
  ext-ui/          sbuild-ui             - 호스트 확장(로그인, 컨테이너, 창)
  ext-workspace/   sbuild-workspace      - 컨테이너 확장(동기화). sbuild-ui 안에 들어 있다
  cli/             @sbuild/cli           - sbuild 명령: 봉인 빌드와 실행(M3-A). guard/는 Go로 쓴 감시
images/                                    - 개발 컨테이너 이미지(Go, Python)와 감시 프로세스
docker/                                    - 서버 컨테이너 이미지
docker-compose.yml                         - 직접 운영용 배포(PostgreSQL + 서버)
docker-compose.dev.yml                     - 로컬 개발·테스트용 PostgreSQL
.env.example                               - 모든 설정 변수와 기본값, 설명
docs/                                      - 설계 문서, 구현 계획, 운영 안내
scripts/                                   - CI와 개발 스크립트: check-ws-version, check-dev-hooks, check-ws-bump, test-linux, scripts/e2e의 e2e 하네스
spikes/                                    - 버린 프로토타입. 작업 공간과 시험에 들어 있지 않다
```

## 시작하기

### 요구 사항

- Node.js 22.12 이상
- pnpm 10.32.1 (`corepack enable`을 한 번 실행하면 고정된 버전을 씁니다)
- Docker (Windows와 macOS에서는 Docker Desktop)

### 빌드와 테스트

```sh
pnpm install
pnpm dev:db       # 개발·테스트용 PostgreSQL 17을 띄웁니다
pnpm typecheck
pnpm build
pnpm test
```

서버 테스트는 실제 PostgreSQL로 실행합니다. 테스트마다 임시 데이터베이스를 만들고 지웁니다. 패키지 하나만 실행하려면 `pnpm --filter <name> test`를 씁니다. `name`은 그 패키지 `package.json`의 `name`입니다(예: `@sbuild/sync`, `sbuild-ui`).

`node scripts/test-linux.mjs`는 `@sbuild/sync`, `sbuild-workspace`, `@sbuild/cli` 테스트를 Linux 컨테이너(Docker)에서 실행합니다. Windows에서 건너뛰는 심볼릭 링크와 파일 모드 테스트도 함께 실행합니다.

### 로컬에서 서버 실행

서버는 `.env`를 스스로 읽지 않습니다. Node.js의 `--env-file`로 넘깁니다.

1. `.env.example`을 `.env`로 복사합니다. `.env`는 커밋하지 않습니다.
2. `.env`에 새로 만든 `ROOT_KEY`를 넣고, 개발용으로 `MAIL_TRANSPORT=log`를 설정합니다. 모든 변수의 설명은 `.env.example`에 있습니다.
3. 빌드하고 실행합니다.

   ```sh
   pnpm dev:db
   pnpm build
   node --env-file=.env packages/server/dist/main.js
   ```

4. 다른 터미널에서 첫 관리자를 만듭니다.

   ```sh
   node --env-file=.env packages/server/dist/bootstrap.js create-admin --email admin@example.com --password "<12자 이상>"
   ```

5. `curl http://localhost:8080/healthz`가 `{"ok":true}`를 돌려주면 서버가 떠 있는 것입니다.

### 직접 운영하는 배포

`docker-compose.yml`은 PostgreSQL과 서버를 띄우고, 루트키는 Docker secret으로 넣습니다. 서버 앞에는 TLS 리버스 프록시를 두고, 루트키와 데이터베이스는 따로 백업하세요. 둘 다 잃으면 암호화된 코드를 복구할 수 없습니다. 운영 세부 사항은 `.env.example`과 [docs/operations/](docs/operations/)에 있습니다.

## 문서

- [전체 설계](docs/superpowers/specs/2026-10-26-schrodinger-build-design.md): 목표, 위협 모델, 키 계층, 파일 형식
- [에디터 연동 설계](docs/superpowers/specs/2026-10-28-m2-editor-core-design.md)와 [에디터 확장 사용법](docs/extension.md)
- [봉인 빌드와 실행 설계(M3-A)](docs/superpowers/specs/2026-11-27-m3a-sealed-build-run-design.md)와 [CLI 사용법](docs/cli.md)
- 끝까지 도는 실측 보고서: [M2-B1](docs/superpowers/reports/2026-11-02-m2b1-e2e.md), [M2-B2](docs/superpowers/reports/2026-11-04-m2b2-e2e.md), M2-B3([Windows·Cursor](docs/superpowers/reports/2026-11-05-m2b3-e2e.md), [Linux 에이전트](docs/superpowers/reports/2026-11-09-m2b3-e2e.md)), [M2-B4 최종 실측](docs/superpowers/reports/2026-11-10-m2b4-e2e.md), [M2 완료 판정](docs/superpowers/reports/2026-11-10-m2-completion.md), [M3-A 봉인 빌드와 실행](docs/superpowers/reports/2026-11-28-m3a-e2e.md)
- [서버 HTTP 레퍼런스](docs/server.md), [암호 라이브러리 레퍼런스](docs/crypto.md)
- [운영 안내](docs/operations/)

## 기여하기

설계를 먼저 쓰고, 작은 PR로 나눠, 실측으로 검증하는 방식으로 기여를 받습니다. [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md)를 참고하세요.

## 보안

취약점은 공개 이슈로 알리지 마세요. 비공개로 알리는 방법은 [SECURITY.ko.md](SECURITY.ko.md)에 있습니다.

## 라이선스

[Apache License 2.0](LICENSE)을 따릅니다. 라이선스 원문은 영어이며, 법적 효력은 원문에 있습니다.
