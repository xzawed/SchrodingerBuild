# M2-B5 전체 분석 후속 수정 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 2026-11-27 전체 분석에서 코드로 확인한 결함을 고친다.
- 세션 폐기 뒤에도 남은 액세스 토큰으로 편집 세션을 새로 받는 경로를 막는다.
- 편집 내용을 임시본 없이 잃는 경로 둘을 막는다: 두 번째 로컬 창의 컨테이너 삭제, 핑 한 번 실패로 끝나는 세션.
- 옛 키를 파기하면 무시 파일 보관본이 사라지는 경로를 막는다.
- 헤더를 읽지 못하는 저장소 파일을 덮어쓰는 경로를 막는다.
- #64가 늘린 전체 재검사 비용을 줄인다.
- CI가 빌드, 개발 훅, 작업 공간 확장 버전 올림을 검사하게 한다.
- 낡은 문서를 고친다.

**Architecture:**
- **서버.** 사용자마다 세션 세대(`users.session_epoch`)를 둔다.
  - 액세스 토큰에 세대를 `sep` 클레임으로 넣는다.
  - 세션 폐기(`revokeAllSessions`)가 세대를 올린다.
  - 요청마다 사용자를 다시 읽을 때(`authenticate`) 세대가 다르면 거부한다.
  - 편집 세션 발급은 트랜잭션 안에서 세대를 한 번 더 본다.
- **UI 확장.**
  - 컨테이너 안 생존 파일의 나이로 "다른 창이 붙어 있는 컨테이너"를 가린다. 로컬 창은 그런 컨테이너를 지우지 않는다.
  - 핑이 연속 3번 실패해야 `workspace_lost`로 끝낸다.
- **동기화 엔진.**
  - 활성 버전이 바뀌면, 보관소 레코드는 내용이 같아도 다시 봉인한다.
  - 헤더를 읽지 못하는 저장소 파일은 정방향도 덮지 않는다. 형식 버전이 다른 파일은 `UNSUPPORTED_VERSION`으로 알린다.
  - 폴더를 걸을 때는 폴더마다 `.gitignore`를 한 번만 대조한다. 감시가 `.gitignore` 변경을 알리면 그 즉시 규칙을 낡은 것으로 표시한다.
- **CI.** push·PR마다 다음을 돌린다: 빌드, VSIX 패키징 뒤 개발 훅·번들 버전 검사, 서버 이미지 빌드. PR에서는 작업 공간 번들의 입력이 바뀌었는데 버전이 그대로면 실패한다.

**Tech Stack:**
- 기존: Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, pnpm 작업 공간, esbuild, Fastify, jose, PostgreSQL 17
- 새 런타임 의존성: 없다.

**Spec:**
- 근거 분석: 2026-11-27 세션의 전체 분석. 각 작업의 "근거"에 코드 위치를 적었다.
- 1단계 설계 `docs/superpowers/specs/2026-10-26-schrodinger-build-design.md` 5.3: "관리자가 계정을 비활성화하거나 세션을 강제 종료하면 … 복호화가 불가능하다"
- M2 설계 `docs/superpowers/specs/2026-10-28-m2-editor-core-design.md`(이하 "설계"):
  - 3장의 세션 종료 절차("`workspace_lost`는 임시본을 쓰지 않는다")
  - 생존 파일(`/run/sbuild/alive`) 절
  - 7.1 무시 파일 보관소(갱신, 복원)
  - 13장
- 서버 계약: `docs/server.md`. 파일 형식: `docs/crypto.md`.

## 범위

- **이 계획:** Task 1–8.
- **범위 밖.** 분석에서 나왔지만 이 계획에 넣지 않는다. 다음 계획의 후보다.
  - 컨테이너 준비 중 생존 파일 공백(`images/common/sbuild-watch:6-10`, `packages/ext-ui/src/container-window.ts:651`): 실측이 없다. VS Code를 다시 잴 때 첫 연결 시간과 함께 잰다.
  - `GET /projects/:id/keys/active`의 키 교체 경쟁(`packages/server/src/http/routes/projects.ts:47-64`): 지금 부르는 클라이언트가 없다. M3 계획의 Global Constraints로 넘긴다.
  - `scripts/e2e/agent-layer3.mjs:189-192`가 이 PC의 SchrodingerBuild 컨테이너를 모두 지우는 것
  - 서버:
    - 액세스 토큰 경로와 관리자 도메인 거부의 감사 누락
    - 관리자가 한 명일 때의 복구 경로
    - `ROOT_KEY_PREVIOUS_FILE`
    - 기동 검사가 봉인된 비밀을 실제로 풀어 보지 않는 것
    - 감사 조회 커서
    - 만료 행 정리
  - M3 설계·계획과 #52

## Global Constraints

AGENTS.md "지켜야 할 규칙"과 앞 계획들의 Global Constraints는 모두 그대로다. 특히 다음 둘이다.
- 비밀값(편집 세션 토큰, 액세스 토큰, DEK, 이름용 키, 비밀번호, OTP 비밀)은 로그, 출력 채널, 알림, `globalState`, 감사 `detail`, 오류 응답에 넣지 않는다.
- 평문 파일 이름과 내용은 호스트 디스크와 UI 확장의 로그·알림·상태에 넣지 않는다.

M2-B5에서 더하는 제약:
- **마이그레이션은 `006_session_epoch.sql`을 더한다.** 기존 파일은 고치지 않는다. 새 advisory lock 키를 만들지 않는다.
- **잠금 순서는 users 행 → 사용자 세션 잠금(`lockUserSessions`)이다.** 편집 세션 발급(`edit-session-service.ts:85-102`)이 이미 이 순서다. `revokeAllSessions`도 세대를 올리는 `UPDATE users`를 `lockUserSessions`보다 먼저 한다. 바꾼 순서는 `Lock order` 주석에 적는다.
- **`sep`가 없는 토큰은 세대 0으로 본다.** 배포 전에 발급된 토큰은 첫 세션 폐기 전까지 쓸 수 있다. **[M16 구현, 2026-12-27]** 그런 토큰이 남아 있을 수 없게 되어, 이제 `401 INVALID_TOKEN`으로 거부한다.
- **작업 공간 확장 버전은 병합 순서대로 하나씩 올린다.** #64 뒤 0.3.3이고, Task 4 → 0.3.4, Task 5 → 0.3.5, Task 6 → 0.3.6이다. `WS.*` 명령 형식은 바꾸지 않는다. UI 확장 버전은 그대로다(`images/`를 바꾸지 않는다).
- **UI 확장의 판단 로직은 `vscode` 없는 모듈에 두고 시험한다.** 해당하는 것: 생존 판정, 핑 실패 계수.
- **새 사용자 문구는 아래 표의 문장을 그대로 쓴다.** 표는 Task 2·5에 있다.

## Review Focus

1. **배포 전에 발급된 액세스 토큰(`sep` 없음).** 첫 세션 폐기 전까지는 받고, 폐기 뒤에는 거부한다. → Task 1 시험
2. **호스트와 Docker VM의 시계 차이.** 생존 파일 나이가 음수로 나와도 판정이 깨지지 않는다. 0으로 보고 `live`다. → Task 2 시험
3. **git이 저장소 파일을 쓰는 중에 저장.** 헤더가 잘린(53바이트 미만) 저장소 파일 위로 작업 공간을 저장해도 저장소 파일을 덮지 않고 `NOT_ENCRYPTED`로 알린다. → Task 5 시험
4. **전체 재검사 도중 생기거나 바뀐 `.gitignore`.** 걷는 중에 생긴 그 폴더의 `.gitignore`도, 이미 지나간 상위 폴더의 `.gitignore`도 아직 반영하지 않은 파일에 새 규칙으로 적용한다. → Task 6 시험 둘
5. **키가 없어 남겨 둔 보관소 레코드(`keptNames`).** 활성 버전이 바뀌어도 다시 봉인하지 않고 덮어쓰지 않는다. → Task 4 시험(기존 `a record without its key is kept, never pruned and never overwritten`이 그대로 통과)

## PR 규칙

- **계획 PR 먼저.** 계획 PR(`docs/m2b5-plan`)을 먼저 병합한다.
- **브랜치와 draft PR.** 작업마다 `origin/master` 최신에서 `feat/m2b5-t<N>-<slug>`를 만든다(Task 7은 `ci/m2b5-t7-checks`, Task 8은 `docs/m2b5-t8-cleanup`). 첫 커밋을 push해 draft PR을 연다. 브랜치는 지우지 않는다.
- **실행 순서.**
  - Task 7과 Task 1을 먼저 한다. 둘은 파일이 겹치지 않는다.
  - 그다음 2 → 3 → 4 → 5 → 6 → 8 순서다. Task 4–6은 같은 파일과 버전을 바꾸므로 앞 작업이 병합된 뒤 시작한다.
- **협업.** Task 1–6은 Claude가 구현한다. Task 7·8은 Grok이 격리 워크트리에서 구현하고 Claude가 검토한다. 모든 작업의 diff는 Grok의 읽기 전용 검토(`grok_build_plan`)를 거친다. 지적은 코드로 확인한 것만 반영한다.
- **병합 조건.** 아래가 모두 통과해야 한다. PR 본문에 숫자를 적는다.
  - 공통: `pnpm typecheck`, `pnpm build`
  - 서버를 바꾼 PR: `pnpm --filter @sbuild/server exec vitest run --maxWorkers=4 --exclude test/lockout.test.ts`와, 따로 `test/lockout.test.ts`
  - 바꾼 패키지마다 `pnpm --filter <name> exec vitest run`
  - 작업 공간 확장 번들을 바꾼 PR: `node scripts/test-linux.mjs`
  - UI 확장을 바꾼 PR: `pnpm --filter sbuild-ui package` 뒤 `node scripts/check-dev-hooks.mjs`
- **병합과 PR 본문.** 병합은 `gh pr merge N --merge`다. PR 본문과 댓글은 `--body-file`로 쓴다.

## File Structure

```
packages/server/
  src/db/migrations/006_session_epoch.sql  (새) users.session_epoch
  src/auth/token-service.ts                (변경) sep 클레임
  src/auth/auth-service.ts                 (변경) 세대 발급·확인·증가
  src/auth/session-locks.ts                (변경) Lock order 주석
  src/edit-sessions/edit-session-service.ts (변경) 발급 중 세대 확인, SessionEpochError
  src/http/routes/edit-sessions.ts         (변경) 세대를 넘기고 거부를 감사
  src/http/errors.ts                       (변경) SessionEpochError → 401 INVALID_TOKEN
  test/http-session-epoch.test.ts          (새)
packages/ext-ui/
  src/leftover.ts        (새) 생존 판정(vscode 없음)
  src/container.ts       (변경) ALIVE_TIMEOUT_SEC 내보내기
  src/docker.ts          (변경) containerLiveness
  src/local-window.ts    (변경) 남은 컨테이너 알림, 편집 시작, 로컬 편집 종료
  src/prompt-ids.ts      (변경) 새 알림 id·버튼
  src/dev-queue.ts       (변경) 새 버튼 알림의 기본 답
  src/ping.ts            (변경) 연속 실패 계수
  src/container-window.ts (변경) 계수 사용
  test/leftover.test.ts  (새), test/ping.test.ts (변경)
packages/sync/
  src/vault.ts           (변경) 활성 버전이 바뀌면 다시 봉인
  src/engine.ts          (변경) 정방향 덮어쓰기 금지, UNSUPPORTED_VERSION, 폴더 단위 규칙 대조
  test/vault.test.ts, test/engine.test.ts, test/rekey.test.ts (변경)
packages/ext-workspace/
  src/session.ts         (변경) UNSUPPORTED_VERSION 문구
  package.json           (변경) 0.3.4 → 0.3.5 → 0.3.6
  test/session.test.ts   (변경)
scripts/
  check-ws-bump.mjs      (새) 번들 입력이 바뀌면 버전 올림 확인
  lib/ws-bump.mjs        (새) 판정 함수, lib/ws-bump.test.mjs (새)
.github/workflows/ci.yml (변경)
AGENTS.md, CONTRIBUTING.md / CONTRIBUTING.ko.md, README.md / README.ko.md, .env.example,
docs/server.md, docs/crypto.md, docs/extension.md, docs/operations/*.md, scripts/e2e/README.md,
설계, 1단계 설계 (변경)
```

---

## Task 1: 세션 폐기가 액세스 토큰도 끊는다 (서버)

**근거:**
- 발급 검사가 비활성 여부와 멤버십만 본다: `packages/server/src/edit-sessions/edit-session-service.ts:92-101`, `packages/server/src/auth/auth-service.ts:260-270`
- 문서는 남는 위험을 "만료(15분)까지"로 적는다: `docs/server.md:24`, `docs/operations/account-recovery.md:32`
- 실제로는 로그인 5분 안의 토큰으로 24시간 편집 세션을 새로 받는다.

**Files:**
- Create: `packages/server/src/db/migrations/006_session_epoch.sql`
- Modify:
  - `packages/server/src/auth/token-service.ts`
  - `packages/server/src/auth/auth-service.ts` (`login`, `#rotate`, `revokeAllSessions`, `authenticate`, `#pair`)
  - `packages/server/src/edit-sessions/edit-session-service.ts` (`issue`, 새 오류 클래스)
  - `packages/server/src/http/routes/edit-sessions.ts` (발급 라우트)
  - `packages/server/src/http/errors.ts` (새 오류 → 401)
- Test:
  - Create: `packages/server/test/http-session-epoch.test.ts`
  - Modify: 바뀐 시그니처를 부르는 기존 시험
    - `TokenService.issue`: `auth-service.test.ts:50, 67, 68, 71`
    - `EditSessionService.issue`: `edit-session-service.test.ts:25, 59`, `project-service.test.ts:305`
    - 둘 다 세대 0을 넘긴다.
- Docs: `docs/server.md`(21·24행 부근), `docs/operations/account-recovery.md`(25·32행)

**Interfaces:**
- Produces:

```ts
// token-service.ts
export interface AccessClaims {
  userId: string;
  role: 'admin' | 'developer';
  loginAt?: number;
  /** users.session_epoch when the token was issued; 0 for tokens without the `sep` claim. */
  sessionEpoch: number;
}
// JWT 클레임: sep(0 이상 정수). verify는 sep가 없거나 정수가 아니면 0을 돌려준다.

// edit-session-service.ts
export class SessionEpochError extends Error {}
issue(userId: string, projectId: string, cloneId: string, sessionEpoch: number): Promise<{ token: string; session: EditSession }>;
// users 행 FOR SHARE 읽기에 session_epoch를 더하고, 다르면 throw new SessionEpochError()
// AuthError를 쓰지 않는다: auth-service.ts:7이 이 모듈을 값으로 가져오므로 되가져오면 순환이 생긴다.

// http/errors.ts
// SessionEpochError → 401 {"error":"INVALID_TOKEN"}
```

- SQL: `ALTER TABLE users ADD COLUMN session_epoch integer NOT NULL DEFAULT 0;`
- `revokeAllSessions`: 먼저 `UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1`, 그다음 지금 순서(`lockUserSessions` → 리프레시 토큰 → 편집 세션).
- `login`: 로그인 트랜잭션의 `UPDATE users … RETURNING session_epoch`. `#rotate`: `RETURNING rt.id, rt.user_id, rt.family_id, u.role, u.session_epoch`.
- `authenticate`: `SELECT role, disabled_at, session_epoch`. 다르면 `AuthError('INVALID_TOKEN')`(감사 없음, 지금 `INVALID_TOKEN`과 같다).
- 발급 라우트:
  - `editSessionService.issue(user.userId, id, cloneId, user.sessionEpoch)`를 부른다.
  - `SessionEpochError`면 `record('edit_session.issue', 'denied', { reason: 'sessions_revoked' })` 뒤 다시 던진다(401).

- [ ] **Step 1: 실패하는 시험을 쓴다** (`http-session-epoch.test.ts`, `createTestApp`·`loginAs` 사용)
  - `an access token issued before sessions/revoke is refused`
    - 관리자가 `POST /admin/users/:id/sessions/revoke`를 한다.
    - 옛 토큰으로 `GET /me`를 부르면 `401 {"error":"INVALID_TOKEN"}`이다.
    - 새로 로그인한 토큰으로 `GET /me`를 부르면 200이다.
  - `an access token issued before a password reset cannot open an edit session`
    - 멤버가 로그인한 직후 관리자가 `POST /admin/users/:id/password/reset`을 한다.
    - 옛 토큰으로 `POST /projects/:id/edit-sessions`를 부르면 401 `INVALID_TOKEN`이다.
    - `edit_sessions`에 그 사용자의 살아 있는 행이 없다.
  - `logging out one refresh family leaves the other access tokens valid`
    - 같은 사용자가 두 번 로그인하고, 한쪽 리프레시 토큰으로 `POST /auth/logout`을 한다.
    - 다른 쪽 액세스 토큰으로 `GET /me`가 200이다.
  - `a token without the sep claim counts as epoch 0`
    - `deps`의 키로 `sep` 없는 토큰을 만든다. 기존 `TokenService.issue`가 내던 형식이다.
    - 그 토큰은 폐기 전에 200이고, 폐기 뒤에 401이다.
  - `a revoke that commits while an edit session is issued leaves no live session`
    - 다른 연결에서 `BEGIN; UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1`을 열어 둔다.
    - 발급 요청이 그 행에서 기다리는지 `waitForLockWait`로 확인한 뒤 커밋한다.
    - 발급이 401이고, 살아 있는 편집 세션이 0개다.
- [ ] **Step 2: 시험이 실패하는지 본다**
  - Run: `pnpm --filter @sbuild/server exec vitest run test/http-session-epoch.test.ts`
  - Expected:
    - 첫 번째, 두 번째, 네 번째(폐기 뒤 401 단언)가 FAIL
    - 다섯 번째는 `session_epoch` 열이 없어 FAIL
- [ ] **Step 3: 마이그레이션, `sep` 클레임, 세대 확인·증가, 발급 재확인을 구현한다**
  - `revokeAllSessions`를 부르는 `user-service.ts`의 흐름(비활성화, 초기화, 초대 재발급)은 이미 users 행을 갱신한 뒤 부른다(`users/user-service.ts:160` "every path takes the users row first").
  - 관리자 `sessions/revoke`(`routes/admin.ts:87`)만 users 행 없이 부르는데, 새 `UPDATE users`가 그 순서를 맞춘다.
  - 리프레시(`#rotate`)는 `lockUserSessions`만 잡고 users 행은 잠그지 않는다(`UPDATE … FROM users`).
  - 그러므로 새 순환이 없다. `auth/session-locks.ts:4`의 `Lock order` 주석에 "users 행이 먼저"를 더한다.
- [ ] **Step 4: 서버 스위트를 두 번 나눠 돌린다**(PR 규칙). 모두 통과해야 한다.
- [ ] **Step 5: 문서를 고친다**
  - `docs/server.md`: 액세스 토큰 클레임에 `sep`를 더한다. 세션 폐기가 이미 발급된 액세스 토큰도 즉시 `401 INVALID_TOKEN`으로 만든다고 적는다.
  - `docs/operations/account-recovery.md:32`: "만료까지 쓸 수 있으니" 문장을 지우고 위와 같이 고친다.
- [ ] **Step 6: 커밋한다**
  - `git commit -m "fix(server): 세션 폐기가 이미 발급된 액세스 토큰과 편집 세션 발급도 막는다 (M2-B5 Task 1)"`

## Task 2: 다른 창이 쓰는 컨테이너를 로컬 창이 지우지 않는다 (UI 확장)

**근거:**
- 남은 컨테이너 알림의 `정리`(`packages/ext-ui/src/local-window.ts:146-165`), 편집 시작의 `removeCloneContainers`(`:624`), 로컬 `편집 종료`(`:679-687`)가 살아 있는 컨테이너를 지운다.
- 그러면 편집 창은 `container_gone`으로 임시본 없이 끝난다.

**Files:**
- Create: `packages/ext-ui/src/leftover.ts`, `packages/ext-ui/test/leftover.test.ts`
- Modify:
  - `packages/ext-ui/src/container.ts`: `export const ALIVE_TIMEOUT_SEC = 290;`, `ALIVE_TIMEOUT_ENV`를 이것으로 만든다
  - `packages/ext-ui/src/docker.ts`, `packages/ext-ui/src/local-window.ts`, `packages/ext-ui/src/prompt-ids.ts`, `packages/ext-ui/src/dev-queue.ts`
- Docs: `docs/extension.md`(로컬 창 명령과 남은 컨테이너), 설계의 생존 파일 절에 `**[M2-B5 구현]**` 한 문단

**Interfaces:**
- Produces:

```ts
// leftover.ts (vscode 없음)
export const ALIVE_FILE = '/run/sbuild/alive'; // images/common/sbuild-watch, ext-workspace session.ts와 같은 경로
/** 핑 30초 + 핑 시간 상한 20초 + 여유 */
export const LIVE_PING_AGE_SEC = 75;
export interface Liveness { aliveAgeSec?: number; startedAgeSec?: number }
/** live: 다른 창이 붙어 있거나 준비 중. stale: 핑이 끊긴 지 오래. unknown: 판단할 수 없음 */
export function leftoverVerdict(l: Liveness | undefined): 'live' | 'stale' | 'unknown';
// aliveAgeSec가 있으면 max(0, 나이) < LIVE_PING_AGE_SEC → live, 아니면 stale
// aliveAgeSec가 없고 startedAgeSec가 있으면 max(0, 나이) < ALIVE_TIMEOUT_SEC → live, 아니면 stale
// 둘 다 없거나 l === undefined → unknown
/** `date +%s`와 생존 파일 mtime 두 줄(없으면 '-'), docker inspect의 StartedAt(ISO) */
export function parseLiveness(execStdout: string, startedAtIso: string): Liveness | undefined;

// docker.ts
export async function containerLiveness(name: string): Promise<Liveness | undefined>;
// docker exec <name> sh -c 'date +%s; stat -c %Y /run/sbuild/alive 2>/dev/null || echo -'
// docker inspect -f '{{.State.StartedAt}}' <name>. 둘 중 하나라도 실패하면 undefined. 시간 상한 10초.
```

- 동작(`local-window.ts`).
  - 판정은 `containerRunning(name) === true`일 때만 한다. 컨테이너가 없거나 멈춰 있거나 Docker가 답하지 않으면 지금처럼 진행한다. 첫 편집 시작과 정상 종료 뒤가 이 경우다.
  - 돌고 있는 컨테이너에서는 `live`와 `unknown`을 같게 다룬다.
  - 편집 시작은 두 번 본다. 로그인을 묻기 전에 한 번, `removeCloneContainers(cloneId)`(624행) 바로 앞에서 한 번이다. 두 번째는 그 사이 다른 창이 같은 클론으로 편집을 시작한 경우를 막는다. 둘 다 아래 표의 동작이다.

| 자리 | live·unknown | stale |
|---|---|---|
| 창을 열 때의 남은 컨테이너 확인 | `info`, id `containerInUse`, 버튼 없음: "이 클론은 다른 창에서 편집 중입니다. 그 창에서 계속하세요." | 지금처럼 `leftoverContainer`(다시 연결, 정리) |
| 편집 시작(클론 ID 충돌 검사 바로 뒤, 그리고 624행 바로 앞) | `error`, id `cloneInUse`: "이 클론은 다른 창에서 편집 중입니다. 그 창에서 계속하거나, 그 창에서 편집을 끝낸 뒤 다시 시도하세요." 그리고 멈춘다 | 지금처럼 진행(624행이 지운다) |
| 로컬 창의 편집 종료 | 모달 `warn`, id `stopLiveConfirm`, 버튼 `{ stop: '끝내기' }`: "다른 창에서 편집 중인 세션을 끝냅니다. 그 창의 저장하지 않은 편집은 임시본 없이 사라집니다." 고르면 지운다 | 지금처럼 지운다 |

- `prompt-ids.ts`: `MESSAGE_IDS`에 `containerInUse`, `cloneInUse`, `stopLiveConfirm`을, `BUTTONS`에 `stopLiveConfirm: { stop: '끝내기' }`를 더한다. `dev-queue.ts`의 기본 답 표에 `stopLiveConfirm: 'dismiss'`를 더한다.

- [ ] **Step 1: 실패하는 시험을 쓴다** (`leftover.test.ts`)
  - `a container pinged within 75 s is live`: 나이 0과 74 → live, 75 → stale
  - `a negative age counts as zero`: 나이 -30 → live
  - `without an alive file a container younger than 290 s is live`: 시작 후 나이 10 → live, 290 → stale
  - `nothing known is unknown`: `undefined`와 `{}` → unknown
  - `parseLiveness reads the clock, the alive mtime and the start time`:
    - `"1000\n990\n"`, 시작 시각 = 1000 − 600초 → `{ aliveAgeSec: 10, startedAgeSec: 600 }`
    - `"1000\n-\n"` → `aliveAgeSec` 없음
    - Docker가 내는 나노초 표기(`2026-11-27T06:23:04.123456789Z`)도 읽는다. 소수 초는 3자리로 자른다.
    - 숫자가 아닌 줄이나 깨진 ISO → `undefined`
- [ ] **Step 2: 시험이 실패하는지 본다**
  - Run: `pnpm --filter sbuild-ui exec vitest run test/leftover.test.ts`
  - Expected: FAIL(모듈 없음)
- [ ] **Step 3: `leftover.ts`, `containerLiveness`, 세 자리의 동작, 알림 id를 구현한다**
- [ ] **Step 4: 시험이 통과하는지 본다**
  - 같은 명령과 `pnpm --filter sbuild-ui exec vitest run` 전체가 PASS다(`dev-queue.test.ts`의 id 검사 포함).
- [ ] **Step 5: 문서를 고치고 커밋한다**
  - `git commit -m "fix(ext-ui): 다른 창이 쓰는 컨테이너는 로컬 창에서 지우지 않는다 (M2-B5 Task 2)"`

## Task 3: 핑이 연속 3번 실패해야 연락 두절로 끝낸다 (UI 확장)

**근거:**
- 시작이 끝난 뒤에는 핑 한 번이 실패하거나 20초 안에 답하지 않으면 바로 `workspace_lost`다(`packages/ext-ui/src/container-window.ts:976-985`, `packages/ext-ui/src/ping.ts:13`).
- 이 경우는 임시본을 쓰지 않는다(`packages/ext-ui/src/end-rules.ts:22-24`).
- 설계 3장은 "응답하지 않아 끝날 때"라고만 쓰고 횟수를 정하지 않았다.

**Files:**
- Modify: `packages/ext-ui/src/ping.ts`, `packages/ext-ui/src/container-window.ts`(`ping()`), `packages/ext-ui/test/ping.test.ts`
- Docs:
  - `docs/extension.md`: 종료 이유 표의 `workspace_lost` 행
  - 설계 3장: 142행 뒤에 `**[M2-B5 구현]**` 한 문장

**Interfaces:**
- Produces:

```ts
// ping.ts
export const PING_FAILURES_BEFORE_LOST = 3;
/** 'lost'는 하나 늘리고, 'ok'는 0으로, 'wait'는 그대로 둔다. lost는 늘린 값이 PING_FAILURES_BEFORE_LOST 이상일 때 */
export function countPingFailure(failures: number, verdict: PingVerdict): { failures: number; lost: boolean };
```

- `container-window.ts`:
  - `private pingFailures = 0`을 두고, `judgePing` 뒤에 `countPingFailure`를 부른다.
  - `lost`면 `end('workspace_lost')`한다.
  - 실패했지만 아직 아니면 `ctx.log(`WS.ping failed (${n}/${PING_FAILURES_BEFORE_LOST})`)`만 남기고 돌아간다. 이때 키 요청(`pendingVersions`)은 하지 않는다.

- [ ] **Step 1: 실패하는 시험을 쓴다** (`ping.test.ts`)
  - `two failed pings in a row keep the session, the third ends it`: lost, lost → `lost: false`, 세 번째 → `lost: true`
  - `a healthy ping resets the count`: lost, lost, ok, lost → 마지막 `{ failures: 1, lost: false }`
  - `a ping during WS.start neither counts nor resets`: `failures: 2`에 wait → `{ failures: 2, lost: false }`
  - 기존 세 시험(`judgePing`)은 그대로 둔다.
- [ ] **Step 2: 시험이 실패하는지 본다**
  - Run: `pnpm --filter sbuild-ui exec vitest run test/ping.test.ts`
  - Expected: FAIL
- [ ] **Step 3: `countPingFailure`와 `ping()` 연결을 구현한다**
- [ ] **Step 4: `pnpm --filter sbuild-ui exec vitest run`이 PASS인지 본다**
- [ ] **Step 5: 문서를 고치고 커밋한다**
  - 표의 `workspace_lost` 행:
    - 기존 원인은 그대로 둔다. 창 준비 실패(`container-window.ts:217`)와 작업 공간 확장 설치 실패(`:433`)다.
    - 핑의 경우만 "작업 공간 확장이 핑에 연속 3번 답하지 않음(30초마다, 한 번에 20초까지 기다림)"으로 고친다.
  - `git commit -m "fix(ext-ui): 핑이 연속 3번 실패해야 작업 공간 연락 두절로 끝낸다 (M2-B5 Task 3)"`

## Task 4: 활성 버전이 바뀌면 보관소 레코드를 다시 봉인한다 (동기화)

**근거:**
- 크기와 수정 시각이 같으면 버전을 보지 않고 넘어간다(`packages/sync/src/vault.ts:297`). 내용 해시가 같을 때도 마찬가지다(`:306-308`).
- 다시 봉인하는 것은 복원 때뿐이다(`:263-282`).
- 그 버전을 파기하면 다음 시작에 레코드를 지운다(`:225-233`). `docs/operations/offboarding.md`는 git 이력만 경고한다.

**Files:**
- Modify: `packages/sync/src/vault.ts`(`updateFile`), `packages/sync/test/vault.test.ts`, `packages/ext-workspace/package.json`(0.3.4)
- Docs:
  - `docs/operations/offboarding.md`: 옛 버전 파기 절
  - 설계 7.1 "갱신" 항목에 `**[M2-B5 구현]**`

**Interfaces:**
- 바뀌는 판단(`updateFile`):
  - 넘어가는 조건(297행): 크기, 수정 시각, 그리고 `entry.version === keys.active.version`.
  - 해시만 갱신하는 조건(306행): 해시, 그리고 같은 버전 조건.
  - 그 밖에는 지금 코드대로 활성 키로 봉인해 쓴다.

- [ ] **Step 1: 실패하는 시험을 쓴다** (`vault.test.ts`, `vaulted`·`touch`·`records` 사용)
  - `an unchanged record is resealed with the new active key at the next rescan`
    - `vaulted({ keys, gitignore: '.env\n' })`와 `touch`로 v1에 `.env`를 보관한다.
    - `engine.dispose()`는 넘겨받은 `KeyRing`을 지우지 않는다(`engine.ts`의 `dispose`).
    - `keys.add(2, Buffer.from(k2)); keys.setActive(2)`를 하고 `fullRescan()`을 한다.
    - 레코드 헤더의 `dekVersion`이 2다.
    - `dispose` 전에 복사해 둔 이름 키와 v2만 든 `KeyRing`으로 `vaulted({ t: tmpPairSharing(t), destroyedVersions: [1] })`를 한다.
    - `restored`가 `{ restored: 1, kept: 0, discarded: 0, missingVersions: [] }`이고 `.env` 내용이 같다.
  - `a resealed record is not rewritten again`: 위 뒤 `fullRescan()`을 한 번 더 해도 보관소 쓰기 수(`an unchanged size and mtime is not rewritten`의 세는 법)가 늘지 않는다.
  - 기존 `an unchanged size and mtime is not rewritten`과 `a record without its key is kept, never pruned and never overwritten`이 그대로 통과한다(Review Focus 5).
- [ ] **Step 2: 시험이 실패하는지 본다**
  - Run: `pnpm --filter @sbuild/sync exec vitest run test/vault.test.ts`
  - Expected: 새 시험 FAIL(`dekVersion`이 1)
- [ ] **Step 3: `updateFile`의 두 조건에 버전을 더하고, 작업 공간 확장을 0.3.4로 올린다**
- [ ] **Step 4: sync·sbuild-workspace 시험과 `node scripts/test-linux.mjs`가 PASS인지 본다**
- [ ] **Step 5: 문서를 고치고 커밋한다**
  - `offboarding.md`에 적을 것:
    - 옛 버전을 파기하면, 그 버전으로 봉인된 임시본과 무시 파일 보관본도 영영 열 수 없다. 교체 뒤 편집을 시작하지 않은 PC의 것이 그렇다.
    - 편집 중인 세션은 교체 뒤 2분 안(전체 재검사)에 보관본을 새 버전으로 다시 봉인한다.
  - `git commit -m "fix(sync): 활성 키 버전이 바뀌면 바뀌지 않은 보관소 레코드도 다시 봉인한다 (M2-B5 Task 4)"`

## Task 5: 헤더를 읽지 못하는 저장소 파일은 정방향도 덮지 않는다 (동기화)

**근거:**
- `forwardFile`에서 `nonceOf`가 `undefined`이고 폴더가 아니면 `writeRepo`한다(`packages/sync/src/engine.ts:912-916, 939`, `packages/sync/src/fs-util.ts:115-123`).
- 역방향(`readRepo`, `engine.ts:772`)과 `forwardDir`(`:965-972`, `rejected`면 돌아감)은 같은 파일을 거부한다.
- 경고 문구도 "저장소 파일은 덮어쓰지 않았고"다(`packages/ext-workspace/src/session.ts:269`).
- 형식 버전 2 파일은 `isEncrypted`가 거짓이라 `NOT_ENCRYPTED`로 보인다(`packages/crypto/src/file-format.ts:34-36`).

**Files:**
- Modify:
  - `packages/sync/src/engine.ts`: `SyncIssueCode`, `RepoRead`, 재암호화 결과 형식, `readRepo`, `forwardFile`, 재암호화 판정(1287행)
  - `packages/ext-workspace/src/session.ts`(`repoIssueMessage`), `packages/ext-workspace/package.json`(0.3.5)
- Test: `packages/sync/test/engine.test.ts`, `packages/sync/test/rekey.test.ts`, `packages/ext-workspace/test/session.test.ts`
- Docs: `docs/crypto.md`(형식 버전 절), `docs/extension.md`(동기화 경고)

**Interfaces:**
- Produces:

```ts
// engine.ts
export type SyncIssueCode = /* 기존 */ | 'UNSUPPORTED_VERSION';
/** 매직과 길이가 맞고 형식 버전만 다르면 UNSUPPORTED_VERSION, 그 밖은 NOT_ENCRYPTED. parseHeader의 DecryptionError 코드로 가린다 */
function unreadableCode(head: Buffer): 'NOT_ENCRYPTED' | 'UNSUPPORTED_VERSION';
```

- `forwardFile`: `nonce === undefined`이고 저장소 경로가 일반 파일이면, `this.report({ code: unreadableCode(머리), repoRel })` 뒤 돌아간다(쓰지 않는다). 폴더면 지금처럼 `kindConflict`다.
- `readRepo`, 재암호화: `!isEncrypted(data)`일 때 `unreadableCode(data)`를 쓴다.
- 문구(`repoIssueMessage`), `KEPT`는 기존 상수: `` `${where}: 이 확장이 모르는 새 형식으로 암호화되어 작업 공간으로 가져오지 않았습니다. 확장을 업데이트하세요. ${KEPT}` ``

- [ ] **Step 1: 실패하는 시험을 쓴다**
  - `engine.test.ts`:
    - `saving over a repo file that is not ciphertext keeps the repo bytes and reports NOT_ENCRYPTED`
      - 암호화된 경로에 평문 바이트를 둔다.
      - 작업 공간에 같은 평문 경로를 만들고 `enqueueWorkspace`한다.
      - 저장소 바이트가 그대로이고, 문제 `{ code: 'NOT_ENCRYPTED', repoRel }`가 나온다.
    - `a format-2 repo file is never overwritten and is reported as UNSUPPORTED_VERSION`
      - v1 암호문의 다섯째 바이트를 2로 바꿔 둔다.
      - 역방향(`enqueueRepo`)과 정방향 모두 `UNSUPPORTED_VERSION`이고, 바이트가 그대로다.
    - `a truncated repo file is not overwritten`(Review Focus 3): 암호문 앞 20바이트만 둔다 → `NOT_ENCRYPTED`, 바이트 그대로
  - `rekey.test.ts`: 형식 2 파일 → 실패 목록에 `{ code: 'UNSUPPORTED_VERSION', repoRel }`
  - `session.test.ts`: `issueMessage({ code: 'UNSUPPORTED_VERSION', repoRel: 'x', plainRel: 'secret.go' })`
    - "확장을 업데이트하세요"와 `KEPT`를 담는다.
    - `secret.go`를 담지 않는다.
- [ ] **Step 2: 시험이 실패하는지 본다**
  - Run: `pnpm --filter @sbuild/sync exec vitest run test/engine.test.ts test/rekey.test.ts; pnpm --filter sbuild-workspace exec vitest run test/session.test.ts`
  - Expected: 새 시험 FAIL
- [ ] **Step 3: `unreadableCode`, `forwardFile`의 거부, 코드 추가, 문구를 구현하고 0.3.5로 올린다**
- [ ] **Step 4: sync·sbuild-workspace 시험과 `node scripts/test-linux.mjs`가 PASS인지 본다**
- [ ] **Step 5: 문서를 고치고 커밋한다**
  - `crypto.md`: 형식 버전을 더하면, 옛 클라이언트는 그 파일을 `UNSUPPORTED_VERSION`으로 알리고 덮어쓰지 않는다고 적는다.
  - `git commit -m "fix(sync): 헤더를 읽지 못하는 저장소 파일은 저장으로 덮어쓰지 않는다 (M2-B5 Task 5)"`

## Task 6: 폴더를 걸을 때 `.gitignore`를 폴더마다 한 번만 대조한다 (동기화)

**근거:**
- #64의 `rulesOutdated`가 `forward()`마다 모든 상위 `.gitignore`를 lstat하고 읽는다(`packages/sync/src/engine.ts` `forward`).
- 측정(Windows NTFS, 파일 4,000개, 깊이 5, 전체 재검사 다섯 번씩 두 회): master 4.3–5.1초, #64 7.4–8.1초.

**Files:**
- Modify: `packages/sync/src/engine.ts`, `packages/sync/test/engine.test.ts`, `packages/ext-workspace/package.json`(0.3.6)
- Docs: 설계 7.1의 M2-B4 구현 문단에 `**[M2-B5 구현]**` 한 문장

**Interfaces:**
- 바뀌는 시그니처: `private forwardSafe(plainRel: string, walked = false)`, `private async forward(plainRel: string, walked = false)`
  - `walked`는 `forwardDir`이 자식에게 넘길 때만 `true`다.
  - `walked`면 #64의 상위 대조를 건너뛴다.
- 새 메서드: `private async dirRulesOutdated(dirRel: string): Promise<boolean>`
  - `dirRel/.gitignore`가 일반 파일이면 읽은 텍스트를, 아니면 `undefined`를 `this.rules.loadedText(dirRel)`와 비교한다.
  - `rulesOutdated`는 상위 폴더마다 이것을 쓴다(심볼릭 링크 조상 검사는 지금대로 먼저).
- `forwardDir`:
  - `readdir` 바로 뒤, 자식을 반영하기 전에 `if (await this.dirRulesOutdated(plainRel)) await this.reloadRulesSafe();`
  - 자식과 사라진 항목에는 `walked = true`를 넘긴다.
- `enqueueWorkspace(plainRel)`: 마지막 조각이 `.gitignore`면, 큐에 넣기 전에 `this.rulesStale = true`로 둔다.
  - 감시가 알리는 즉시 세우므로, 걷는 중인 자식은 `forward()` 머리의 기존 `rulesStale` 검사로 규칙을 다시 읽는다.
  - 걷는 도중 이미 대조한 상위 폴더의 `.gitignore`가 바뀌는 경우(Grok 검토)가 이것으로 닫힌다. 남는 틈은 감시가 알리기까지의 지연뿐이다.
- `forwardSafe`의 다른 호출부는 `walked` 기본값(`false`)을 쓴다. 해당하는 것: `enqueueWorkspace`의 작업, `reverseMissing`(1166행 부근), 전체 재검사와 디바운스 작업의 루트 `forwardSafe('')`.

- [ ] **Step 1: 실패하는 시험을 쓴다** (`engine.test.ts`, `faultyFs`의 `calls`)
  - `the .gitignore reads of a full rescan do not grow with the number of files`
    - 같은 구조(`.gitignore`, `src/.gitignore`, `src/` 아래 파일)를 파일 10개와 40개로 만든다.
    - 각각 처음 반영과 디바운스가 끝난 뒤 `calls`를 비우고 `fullRescan()`을 한다.
    - 경로가 `.gitignore`로 끝나는 `readFile` 호출 수가 두 경우에 같다.
  - `a .gitignore created in a folder during a full rescan applies to that folder's files`(Review Focus 4)
    - 처음 상태: `proj/main.go`
    - `faultyFs`의 `hold`로, 재검사가 규칙을 다시 읽은 뒤 `proj`에 들어가는 첫 호출을 붙잡는다. 예: `forward('proj')`의 `lstat`.
      - `removeTemps`도 작업 공간을 걷는다. 붙잡을 호출은 `calls`로 순서를 확인해 고른다.
    - 붙잡힌 동안 `proj/.gitignore`(`*.log`)와 `proj/a.log`를 만들고 놓는다.
    - 재검사 뒤 `a.log`의 암호화 경로가 저장소에 없다.
    - 이 시험은 #64만으로도 통과한다. 상위 대조를 건너뛰어도 이 경우가 깨지지 않는지 지키는 시험이다.
  - `a parent .gitignore saved during a walk applies to the rest of the walk`
    - 처음 상태: 빈 루트 `.gitignore`, `a/one.go`, 빈 폴더 `b`(시험 준비에서 `mkdir`)
    - 재검사가 `b`에 들어가는 첫 호출을 `hold`로 붙잡는다(위와 같이 `calls`로 고른다).
    - 붙잡힌 동안 다음을 하고 놓는다.
      - 루트 `.gitignore`를 `*.log`로 바꾼다.
      - `b/new.log`를 만든다.
      - `engine.enqueueWorkspace('.gitignore')`를 부른다(감시가 알리는 것과 같다).
    - 재검사 뒤 `b/new.log`의 암호화 경로가 저장소에 없다.
    - `enqueueWorkspace`에서 표시를 세우지 않고 `walked`만 넣으면 이 시험이 실패한다.
  - #64의 `a file event queued before .gitignore still uses the rules already on disk`가 그대로 통과한다.
- [ ] **Step 2: 시험이 실패하는지 본다**
  - Run: `pnpm --filter @sbuild/sync exec vitest run test/engine.test.ts`
  - Expected: 첫 시험 FAIL(40개 쪽이 많다)
- [ ] **Step 3: `walked`, `dirRulesOutdated`, `forwardDir`의 폴더 대조를 구현하고 0.3.6으로 올린다**
- [ ] **Step 4: sync·sbuild-workspace 시험과 `node scripts/test-linux.mjs`가 PASS인지 본다**
  - 같은 측정 조건을 임시 시험(커밋하지 않음)으로 재서 PR 본문에 적는다.
- [ ] **Step 5: 설계 문장을 더하고 커밋한다**
  - `git commit -m "perf(sync): 폴더를 걸을 때 .gitignore 대조를 폴더마다 한 번만 한다 (M2-B5 Task 6)"`

## Task 7: CI가 빌드·개발 훅·번들 버전 올림을 검사한다 (Grok 구현, Claude 검토)

**근거:**
- push·PR CI가 typecheck·test·test-linux만 돈다(`.github/workflows/ci.yml:32-45`).
- 개발 훅과 번들 버전 검사는 릴리스 때만 돈다(`release-vsix.yml`).
- 작업 공간 확장은 버전 문자열이 다를 때만 다시 설치된다(`packages/ext-ui/src/container-window.ts:409`). 그런데 sync만 고치고 버전을 그대로 둔 병합이 있었다(#46, #49).

**Files:**
- Create: `scripts/lib/ws-bump.mjs`, `scripts/lib/ws-bump.test.mjs`, `scripts/check-ws-bump.mjs`
- Modify: `.github/workflows/ci.yml`, `AGENTS.md`("명령"의 CI 항목, "지켜야 할 규칙"의 `WS.*` 버전 항목), `packages/ext-protocol/src/index.ts:3-4`의 주석, `docs/extension.md`의 같은 규칙 문장

**Interfaces:**

```js
// scripts/lib/ws-bump.mjs
export const BUNDLE_INPUTS: RegExp;
// ^packages/(ext-workspace/(src/|esbuild\.mjs$)|(sync|crypto|ext-protocol)/(src/|package\.json$))
/** inputs: 바뀐 번들 입력. ok가 false면 reason에 이유(버전 그대로·낮아짐·형식 오류) */
export function wsBumpVerdict(changed: string[], baseVersion: string, headVersion: string): { ok: boolean; inputs: string[]; reason?: string };
// scripts/check-ws-bump.mjs <baseRef>
//   git diff --name-only <baseRef>...HEAD 와 두 ref의 packages/ext-workspace/package.json version으로 판정
//   실패면 바뀐 입력과 이유를 찍고 종료 코드 1
```

- `ci.yml`의 `test` job:
  - `actions/checkout@v4`에 `fetch-depth: 0`
  - typecheck 뒤 `corepack pnpm build`
  - test 뒤 `corepack pnpm --filter sbuild-ui run package`, `node scripts/check-ws-version.mjs`, `node scripts/check-dev-hooks.mjs`, `node --test scripts/lib/ws-bump.test.mjs`
  - `pull_request`일 때만 `node scripts/check-ws-bump.mjs origin/${{ github.base_ref }}`
- 새 job `server-image`: `actions/checkout@v4` 뒤 `docker build -f docker/server.Dockerfile -t sbuild-server:check .`
- 알려진 한계: 번들에 들어가는 의존성(`ignore`, `yaml` 등, `esbuild.mjs`의 `external`은 `vscode`뿐)을 잠금 파일만 바꿔 올리면 `BUNDLE_INPUTS`가 잡지 못한다. 그런 PR은 직접 버전을 올린다고 AGENTS.md 규칙 문장에 적는다.

- [ ] **Step 1: 실패하는 시험을 쓴다** (`ws-bump.test.mjs`, `node:test`)
  - sync 소스가 바뀌고 버전이 같으면 `ok: false`
  - 버전이 0.3.3 → 0.3.4면 `ok: true`
  - 시험·문서만 바뀌면(`packages/sync/test/x.test.ts`, `docs/x.md`) 버전이 같아도 `ok: true`
  - 버전이 낮아지면 `ok: false`
  - `packages/ext-workspace/package.json`만 바뀌면 입력이 아니다
- [ ] **Step 2: `node --test scripts/lib/ws-bump.test.mjs`가 FAIL인지 본다**
- [ ] **Step 3: 판정 함수, 검사 스크립트, 워크플로를 구현한다**
- [ ] **Step 4: 로컬에서 검사한다**
  - `node --test scripts/lib/ws-bump.test.mjs`가 PASS다.
  - 이 브랜치에서 `node scripts/check-ws-bump.mjs origin/master`를 돌리면 입력이 없어 0이다.
  - 임시로 sync 소스를 한 줄 바꾸면 1이고, 되돌린다.
  - PR CI가 새 단계 모두에서 통과한다.
- [ ] **Step 5: 규칙 문장을 고치고 커밋한다**
  - AGENTS.md 규칙: "작업 공간 확장 번들에 들어가는 코드(ext-workspace·sync·crypto·ext-protocol의 `src`와 의존성)를 바꾸면 `packages/ext-workspace/package.json`의 버전을 올린다. CI가 PR마다 검사한다(`scripts/check-ws-bump.mjs`). 잠금 파일만 바꾸는 의존성 갱신은 검사가 잡지 못하므로 직접 올린다."
  - `git commit -m "ci: 빌드·VSIX 패키징·개발 훅·작업 공간 번들 버전 올림·서버 이미지를 push와 PR마다 검사한다 (M2-B5 Task 7)"`

## Task 8: 문서 정리 (Grok 구현, Claude 검토)

**근거:** 전체 분석의 문서 항목, 닫은 #63에서 옮기기로 한 것.
**원칙:** 코드·설정에 있는 사실은 옮겨 적지 않고 가리킨다. 루트 문서는 영·한을 함께 고친다.

**Files와 고칠 것:**
- [ ] 1단계 설계: 상태 줄 "초안 (승인 대기)"를 고친다. 머리에 한 문단을 둔다: 편집 구조는 M2 설계 1.2가 대체하고, 대체된 절은 4.3·4.4·5.3·6장·7.4다.
- [ ] `CONTRIBUTING.md` / `CONTRIBUTING.ko.md`: 커밋 규칙(100–101행)을 AGENTS.md "작업 방식"과 맞춘다(범위 목록, 요약 언어). 같은 내용을 복사하지 않고 AGENTS.md를 가리킨다.
- [ ] `README.md` / `README.ko.md` "Repository layout": `scripts/`, `spikes/`를 더한다.
- [ ] `docs/extension.md`:
  - 머리말의 실측 목록에 M2-B4 보고서와 M2 완료 판정을 더한다.
  - 명령 표(32–37행)에 창마다 다른 동작, `sbuild.rekey`, `sbuild.importCode`를 적는다(Task 2의 최종 동작 기준).
  - 실행 조건 표에 가져오기 때의 `/import`(읽기 전용, 가져오기 때만) 행을 더한다.
  - `container_gone`·`workspace_lost`로 끝나면 토큰과 서버 세션이 남는다고 적는다.
  - `schrodinger.yml`용 키 요청이 400·404·410이면 기본 설정, 그 밖의 오류면 편집 시작을 멈춘다(코드대로, 187행).
  - "알려진 한계"에 Windows `O_NOFOLLOW` 한계를 더한다(B2 보고서 149행).
  - `.gitignore` 판정의 짧은 절을 더한다. #63에서 옮기는 것이고, 재시도 코드와 간격은 `packages/sync/src/fs-util.ts`를 가리킨다.
- [ ] `docs/crypto.md`: "저장소에서 보이는 것"을 더한다.
  - 암호화된 이름 길이에서 평문 이름의 바이트 수가 드러난다.
  - 내용 크기는 평문 + 53바이트다.
  - 폴더 구조와 헤더 필드도 보인다.
- [ ] `docs/server.md`:
  - 70행: 추가 필드를 거부하는 바디(편집 세션 발급 포함)
  - 112행: 비활성 계정은 `requireUser`의 `401 USER_DISABLED`이고 `key.fetch` 감사가 없다
  - 범위 표: `SMTP_PORT`, `REKEY_LEASE_SEC`, `ROOT_KEY_PREVIOUS_ID`
- [ ] `docs/operations/offline-mirror.md:24`: Go 이미지는 `tini procps`를 설치한다.
- [ ] `.env.example:61`: `REQUIRE_HTTPS` 설명을 실제 판정(`packages/server/src/http/app.ts`와 config)에 맞춘다. 서버에는 TLS 리스너가 없다.
- [ ] `AGENTS.md`: 서버 로그 규칙을 코드에 맞춘다. 기동 실패는 `이름: 메시지`(`errorSummary`), 요청 중 5xx는 이름·코드·스택(`logServerError`)이고, 오류 객체는 통째로 찍지 않는다.
- [ ] `scripts/e2e/README.md`: 계획 목록에 M2-B4 계획을 더한다.
- [ ] 검사: 고친 문서가 가리키는 경로와 행이 실제로 있는지 본다. 루트 문서는 영·한을 절별로 비교한다.
- [ ] 커밋: `git commit -m "docs: 전체 분석에서 찾은 낡은 문서와 빠진 동작 설명을 고친다 (M2-B5 Task 8)"`
