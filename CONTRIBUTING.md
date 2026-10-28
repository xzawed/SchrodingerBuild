# 기여 안내

이 문서는 이 저장소에서 실제로 써 온 개발 절차와 규칙을 적은 것이다. 보안 문제는 이슈나 PR이 아니라 [SECURITY.md](SECURITY.md)의 방법으로 알린다.

## 개발 절차

### 1. 설계 문서를 먼저 쓴다

기능은 코드보다 설계 문서가 먼저다. 설계 문서는 `docs/superpowers/specs/`에 `YYYY-MM-DD-<주제>-design.md` 형식으로 둔다(전체 설계만 `2026-10-26-schrodinger-build-design.md`).

- 의도와 배경, 목표·비목표·반목표(이렇게 되면 실패), 위협 모델에 주는 영향, 완료 조건을 적는다.
- 누가 정한 사항인지 표시한다.
  - **[결정]** 요청자가 정한 것
  - **[설계자 판단]** 설계자가 정한 것. 요청자가 바꿀 수 있다.
  - **[구현자 재량]** 구현자가 정하되, 적힌 조건은 지켜야 한다.
- 불확실한 부분은 본 구현 전에 기술 검증(스파이크)으로 실측한다. 불가능하다고 확인되면 요청자에게 돌아가 범위를 다시 정한다.
- 위험을 알고도 받아들이기로 했다면 그 내용과 이유를 문서에 적는다. 운영자가 알아야 하는 위험은 `docs/operations/`와 [SECURITY.md](SECURITY.md)에도 적는다.

설계 문서는 그 자체로 PR 하나다(예: `docs: M2 편집 핵심 설계 문서`).

### 2. 구현 계획을 쓴다

설계가 정해지면 `docs/superpowers/plans/`에 `YYYY-MM-DD-<마일스톤>-<주제>.md` 형식으로 구현 계획을 쓴다. 기존 계획([M1](docs/superpowers/plans/2026-10-26-m1-crypto-core-auth-server.md), [M1.1](docs/superpowers/plans/2026-10-27-m1.1-account-recovery-lockout.md), [M2-A](docs/superpowers/plans/2026-10-28-m2a-names-edit-sessions-spike.md))은 다음 구성을 따른다.

- 목표, 구조, 기술 스택, 근거가 되는 설계 문서
- **Global Constraints:** 모든 작업이 지켜야 하는 규칙
- **Review Focus:** 사용자가 가장 먼저 부딪힐 입력과 상황, 그리고 그것을 검증하는 테스트
- **Task:** 바꿀 파일, 인터페이스, 단계. 단계는 "실패하는 테스트 작성 → 실패 확인 → 구현 → 통과 확인 → 커밋" 순서다.

### 3. 작업 하나가 PR 하나다

- 각 작업은 최신 `origin/master`에서 새 브랜치로 시작한다. 다음 작업은 앞 작업이 병합된 `master`에서 시작한다.
- `master`는 보호돼 있다. 모든 변경은 PR로 들어가며, `master`에 직접 푸시하거나 강제 푸시하지 않는다.
- PR은 `master`를 대상으로 연다.

### 4. 추측이 아니라 실측으로 검증한다

- 병합 전에 저장소 루트에서 `pnpm test`, `pnpm typecheck`, `pnpm build`를 직접 실행하고, 결과 숫자(예: 통과한 테스트 수)를 PR 본문에 적는다.
- 배포나 설정을 바꾸는 작업은 실제 기동으로 확인한다. 예: 온프레미스 `docker compose`로 띄워 `/healthz`와 부트스트랩을 확인한다.
- 실행하지 못한 검증이 있으면 통과했다고 쓰지 말고, 못 한 이유와 함께 그대로 적는다.

### 5. 병합 전에 리뷰한다

- 리뷰어는 해당 작업의 테스트를 직접 실행하고, 그 출력을 근거로 판정한다.
- 리뷰에서 나온 수정은 같은 PR에 커밋으로 더한다. 마일스톤이 끝나면 전체를 다시 리뷰하고, 그 수정을 별도 PR로 모아 넣는다(예: `fix/m1.1-final-review`).

## 브랜치와 커밋 규칙

### 브랜치 이름

`<종류>/<마일스톤>-<작업>-<짧은 설명>` 형식을 쓴다. 지금까지 쓴 예는 다음과 같다.

- `feat/m1-crypto-core-auth-server`
- `feat/m1.1-t3-links`, `feat/m1.1-t7-admin` (`tN`은 구현 계획의 작업 번호)
- `fix/m1.1-final-review`
- `docs/m1.1-design-plan`, `docs/m2-editor-core-design`, `docs/m2a-plan`, `docs/m1.1-accepted-risk`

### 커밋 메시지

Conventional Commits 형식에 범위(scope)를 붙인다.

- `feat(server): per-account lockout with email unlock and relock sweep`
- `fix(crypto): reject drive-letter paths after dropping dot segments`
- `test(server): finish TOTP reset and invite over HTTP after a root key rotation`
- `docs: record accepted lockout-threshold password oracle risk`
- `chore: bind compose to loopback, tighten dockerignore, document root rotation and plan rulings`

코드 커밋 메시지는 영어 소문자로 시작하는 명령형으로 쓴다. 범위는 바꾼 패키지(`server`, `crypto`)다. 문서 커밋은 `docs:`를 쓰며 제목이 한국어여도 된다.

PR 제목은 커밋과 같은 형식에 마일스톤과 작업 번호를 넣는다. 예: `feat(server): M1.1 Task 5 - recovery link pages`.

## 개발 환경

필요한 것과 버전은 [README.md](README.md#요구-사항)에 있다(Node.js 22.12 이상, pnpm 10.32.1, Docker).

```sh
pnpm install
pnpm dev:db        # 개발·테스트용 PostgreSQL 17 (localhost:54329, 계정·DB 모두 sbuild)
pnpm typecheck
pnpm build
pnpm test
```

- 서버 테스트는 실제 PostgreSQL을 쓴다. `TEST_DATABASE_URL`(없으면 `postgres://sbuild:sbuild@localhost:54329/sbuild`)에 접속해 테스트마다 데이터베이스를 새로 만들고 지운다.
- 패키지 하나만 돌리려면 `pnpm --filter @sbuild/crypto test`나 `pnpm --filter @sbuild/server test`를 쓴다.
- 로컬 서버 실행과 온프레미스 배포 방법은 [README.md](README.md)에 있다.

## 코드 규칙

코드베이스에서 지켜 온 규칙이다. 새 코드도 같은 방식으로 쓴다.

### TypeScript

- `strict` 모드, ESM(`"type": "module"`), `module`·`moduleResolution`은 `NodeNext`다. 상대 경로 import에는 `.js` 접미사를 붙인다.
- 외부에서 들어오는 값은 경계에서 zod로 검증한다. 환경변수(`config.ts`), HTTP 본문·경로 매개변수·쿼리(라우트), 명령줄 인자(`bootstrap.ts`)가 해당한다. 라우트는 검증한 뒤에만 쿼리한다. 모르는 필드를 거부해야 하면 `z.strictObject`를 쓴다.
- 서버 서비스는 생성자 주입으로 의존성을 받는다. 트랜잭션은 `withTx`, 감사 기록은 `AuditService.record(entry, client?)`, HTTP 오류는 `HttpError`와 `{"error":"CODE"}` 본문을 쓴다.
- 주석은 코드만으로 드러나지 않는 제약을 적을 때만 쓴다. TypeScript 코드의 주석과 식별자는 영어로 쓴다. 사용자에게 보이는 메일 본문과 링크 페이지 문구는 한국어다.

### 데이터베이스

- 마이그레이션은 이미 있는 파일을 고치지 않고, 번호를 올린 새 SQL 파일(`003_...sql`)로 더한다.
- 동시성 제어는 트랜잭션 범위 advisory lock(`pg_advisory_xact_lock`)과 행 잠금만 쓴다. Supabase 트랜잭션 풀러와 호환되게 하기 위해서다. 새 잠금 키는 꼭 필요할 때만 만들고, 기존 잠금 순서(마스터 → 프로젝트 → projects 행 → 사용자 세션)를 지킨다.
- Supabase 고유 기능(Supabase Auth, Storage 등)에 의존하지 않는다. 클라우드와 온프레미스가 같은 코드를 쓰기 때문이다.

### 테스트

- Vitest를 쓰고, 테스트는 각 패키지의 `test/**/*.test.ts`에 둔다.
- DB를 흉내 내지 않고 실제 PostgreSQL로 테스트한다. 메일은 `MemoryNotifier`로, SMTP 구현은 `smtp-server`로 띄운 실제 SMTP 서버로 검증한다.
- 성공 경로뿐 아니라 거부 경로(권한 없음, 만료, 재사용, 변조, 동시 요청)를 테스트한다.

## 보안에 민감한 변경

암호, 키, 토큰, 인증, 감사 로그를 건드리는 변경은 다음을 지킨다.

- 암호는 Node.js 내장 `crypto`만 쓴다. 암호 알고리즘을 직접 구현하지 않는다.
- 평문 소스나 키를 디스크에 쓰지 않는다. 캐시, 임시 파일, 로그도 포함한다.
- 키 버퍼는 다 쓴 뒤 `zeroize`로 0으로 덮어쓴다. 키를 담은 HTTP 응답에는 `cache-control: no-store`를 붙인다.
- 다음 값은 로그, 감사 기록 상세, 오류 응답 본문에 넣지 않는다: 비밀번호, OTP 비밀값, 액세스·리프레시·빌드 토큰, 링크 토큰과 단계 토큰, 메일 코드, 데이터 키, 이메일 주소(감사 기록과 로그).
- 오류 객체를 그대로 출력하지 않는다. pg 오류는 `DATABASE_URL`을 포함하는 연결 설정을 참조한다. `main.ts`의 `errorSummary`처럼 이름과 메시지만 남긴다. 명령줄 인자 값도 오류 메시지에 그대로 되돌려 쓰지 않는다.
- 거부된 요청은 감사 로그에 `denied`로 남기고, 그 거부 경로를 테스트한다.
- 파일 형식 v1과 경로 정규화 규칙(`packages/crypto/src/paths.ts`)은 고정돼 있다. 바꾸면 기존 파일을 열 수 없다. 형식을 바꿔야 하면 새 형식 버전으로 추가하고, 골든 벡터 테스트(`packages/crypto/test/file-format.test.ts`)는 그대로 통과해야 한다.
- `.env`, `secrets/`, 실제 키나 토큰, 임시 스크립트는 커밋하지 않는다. 테스트에는 테스트용 값만 쓴다.

## 문서

- 사용자와 운영자가 읽는 문서(README, 설계, 계획, 운영 문서)는 한국어로 쓴다. 명령, 코드, 파일 이름, API 경로는 그대로 둔다.
- 기능을 바꾸면 관련 문서(`.env.example`, `docs/operations/`, 설계 문서의 결정 사항)도 같은 PR에서 고친다.
- 문서에 적는 명령과 설정은 실제 파일과 실행으로 확인한 것만 쓴다.
