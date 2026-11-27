# M2-B6 M2-B5 최종 검토 후속 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** M2-B5 최종 검토가 남긴 지적과 제안 가운데 요청자 결정이 필요 없는 것을 고친다.
- 세션 폐기 전에 발급된 빌드 토큰을 교환하지 못하게 한다.
- 무시되는 폴더 안의 `.gitignore` 때문에 걸을 때마다 규칙을 다시 읽는 것을 없앤다.
- 폴더 단위 `.gitignore` 대조를 지키는 시험을 더한다.
- 병렬 PR이 같은 작업 공간 확장 버전으로 올리는 경우를 master에서 잡는다.
- e2e 스크립트가 이 PC의 다른 SchrodingerBuild 컨테이너를 지우지 않게 한다.
- 문서 두 곳을 코드에 맞춘다.

**Architecture:**
- **서버.** 빌드 토큰에도 세션 세대를 둔다(`build_tokens.session_epoch`). 발급은 발급한 액세스 토큰의 세대를 적는다. 교환은 트랜잭션 안에서 users 행을 `FOR SHARE`로 먼저 읽고, 사용자의 지금 세대와 같을 때만 받는다. 진행 중인 폐기나 비활성화가 있으면 그것을 기다린 뒤 다시 읽는다. M2-B5 Task 1의 `users.session_epoch`와 편집 세션 발급의 잠금 순서(users 행 먼저)를 그대로 쓴다.
- **동기화 엔진.** `dirRulesOutdated`는 지금 규칙이 무시하는 폴더에서는 거짓을 돌려준다. 규칙 로더(`IgnoreRules.reload`)가 그런 폴더의 `.gitignore`를 읽지 않으니, 대조해도 늘 "다름"이 나와 쓸모가 없다.
- **CI.** master push에서도 `check-ws-bump.mjs`를 직전 master(`HEAD^1`)와 비교해 돌린다.
- **e2e.** `agent-layer3.mjs`의 정리는 하네스 프로젝트의 라벨이 붙은 컨테이너만 지운다.

**Tech Stack:**
- 기존: Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, pnpm 작업 공간, Fastify, PostgreSQL 17, GitHub Actions
- 새 런타임 의존성: 없다.

**Spec:**
- 근거: M2-B5 최종 검토(2026-11-27, PR #74 본문의 "최종 검토의 나머지 지적")와 그 권고. 각 작업의 "근거"에 코드 위치를 적었다.
- 설계: 1단계 설계 5.3(세션 강제 종료 뒤 복호화 불가), M2 설계 7.1(무시 파일, `[M2-B5 구현]` 문단).
- 서버 계약: `docs/server.md`. 확장 동작: `docs/extension.md`.

## 범위

- **이 계획:** Task 1–5.
- **범위 밖**(다음 계획의 후보, 근거와 함께):
  - `.gitignore` 다시 읽기가 계속 실패하는 동안 새 파일을 저장소에 쓰지 않기(fail closed). 무시 파일 누출을 막는 대신, 세션이 끝날 때까지 다시 읽기가 성공하지 않으면 그 새 파일을 잃는다. 임시본으로 넘기는 방법까지 정해야 해서 요청자 결정이 필요하다.
  - 서버 하드닝(M2-B5 계획의 범위 밖 목록)
    - 액세스 토큰 경로와 관리자 도메인 거부의 감사 누락
    - 관리자가 한 명일 때의 복구 경로
    - `ROOT_KEY_PREVIOUS_FILE`
    - 기동 검사가 봉인된 비밀을 실제로 풀어 보지 않는 것
    - 감사 조회 커서
    - 만료 행 정리
  - M3에서 다룰 것: `GET /projects/:id/keys/active`의 키 교체 경쟁, 컨테이너 준비 중 생존 파일 공백, #52
  - master 규칙에 필수 검사·최신 브랜치 조건을 거는 것. Task 3은 병합 뒤에 잡을 뿐이다. 병합 전에 막으려면 저장소 설정을 바꿔야 해서 요청자가 정한다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"과 M2-B5 계획의 Global Constraints는 모두 그대로다. 특히 다음 둘이다.
- 비밀값(빌드 토큰, 편집 세션 토큰, 액세스 토큰, DEK, 이름용 키)은 로그, 감사 `detail`, 오류 응답에 넣지 않는다.
- 평문 파일 이름과 내용은 호스트 디스크와 UI 확장의 로그·알림·상태에 넣지 않는다.

M2-B6에서 더하는 제약:
- **마이그레이션은 `007_build_token_epoch.sql`을 더한다.** 기존 파일은 고치지 않는다. 새 advisory lock 키를 만들지 않는다.
- **빌드 토큰 교환이 잡는 잠금은 users 행의 `FOR SHARE` 하나다.** 편집 세션 발급(`edit-session-service.ts`)과 같이 users 행을 먼저 잡는다. 사용자 세션 잠금(`lockUserSessions`)은 잡지 않는다. 그래서 폐기(users 행 → 세션 잠금)와 순환이 생기지 않는다.
- **기존 빌드 토큰은 세대 0이다.** 배포 전에 발급된 토큰은 그 사용자의 세대가 0일 때만 교환된다. 수명이 `BUILD_TOKEN_TTL_SEC`(기본 300초)라 배포 직후 몇 분만 해당한다.
- **작업 공간 확장 버전은 Task 2에서 0.3.6 → 0.3.7로 한 번 올린다.** `WS.*` 명령 형식은 바꾸지 않는다. UI 확장 버전은 그대로다.
- **e2e 정리는 이 하네스가 만든 프로젝트의 컨테이너만 지운다.** 라벨 `io.sbuild.project=<하네스 프로젝트 ID>`로 좁힌다(전역 지침 "프로젝트 사이 가상화 격리").

## Review Focus

1. **세션 폐기와 겹친 빌드 토큰 발급·교환.** 발급 요청이 인증을 통과한 뒤 폐기가 커밋되면, 그 토큰은 옛 세대로 저장되어 교환이 거부된다. 폐기가 세대를 올리고 아직 커밋하지 않은 동안의 교환은 그 커밋을 기다린 뒤 거부된다. → Task 1 시험
2. **무시되지만 추적되는 폴더.** 규칙 대조를 건너뛰어도 그 폴더 안의 추적 파일은 계속 동기화되고, 새 파일은 무시된다. → Task 2 시험
3. **무시가 풀린 폴더.** 상위 `.gitignore`에서 규칙을 빼면, 그 폴더 자신의 `.gitignore`가 다음 다시 읽기부터 적용된다. → Task 2 시험
4. **버전을 제대로 올린 병합 커밋.** master push 검사가 정상 병합을 실패로 만들지 않는다. 번들 입력이 바뀌었는데 버전이 그대로인 병합만 실패한다. → Task 3 검증
5. **다른 프로젝트의 SchrodingerBuild 컨테이너.** e2e 하네스를 돌려도 사용자의 편집 컨테이너는 남는다. → Task 4 검증

## PR 규칙

- **계획 PR 먼저.** 이 계획 PR(`docs/m2b6-plan`)을 먼저 병합한다.
- **브랜치와 draft PR.** 작업마다 `origin/master` 최신에서 `feat/m2b6-t<N>-<slug>`를 만든다. Task 3은 `ci/m2b6-t3-master-bump`, Task 4는 `fix/m2b6-t4-e2e-cleanup`, Task 5는 `docs/m2b6-t5-nits`다. 첫 커밋을 push해 draft PR을 연다. 브랜치는 지우지 않는다.
- **실행 순서.** 다섯 작업은 파일이 겹치지 않아 동시에 진행한다. 병합 순서는 1 → 2 → 3 → 4 → 5다.
- **협업.**
  - Task 1·2는 Claude가 구현하고, Grok이 읽기 전용으로 diff를 검토한다(`grok_build_plan`).
  - Task 3·4·5는 Grok이 격리 워크트리에서 구현하고(`grok_build_delegate`, `worktree: true`), Claude가 코드와 대조해 검토한다.
  - 지적은 코드로 확인한 것만 반영한다.
- **병합 조건.** 아래가 모두 통과해야 한다. PR 본문에 숫자를 적는다.
  - 공통: `pnpm typecheck`, `pnpm build`, PR CI
  - 서버를 바꾼 PR: `pnpm --filter @sbuild/server exec vitest run --maxWorkers=4 --exclude test/lockout.test.ts`와, 따로 `test/lockout.test.ts`
  - 작업 공간 확장 번들을 바꾼 PR: sync·sbuild-workspace 시험과 CI의 `linux-suite`
  - PR에 붙는 Cursor 검사(Bugbot, Security, Approval)의 지적도 코드로 확인한다.
- **병합과 PR 본문.** 병합은 `gh pr merge N --merge`다. PR 본문과 댓글은 `--body-file`로 쓴다.

## File Structure

```
packages/server/
  src/db/migrations/007_build_token_epoch.sql  (새) build_tokens.session_epoch
  src/build-tokens/build-token-service.ts      (변경) 발급에 세대, 교환에서 세대 확인, 거부 이유 sessions_revoked
  src/http/routes/projects.ts                  (변경) 발급에 req.user.sessionEpoch
  test/build-token-service.test.ts             (변경) 기존 호출에 세대 0, 새 시험
  test/http-session-epoch.test.ts              (변경) 폐기 뒤 교환 거부와 감사
packages/sync/
  src/engine.ts             (변경) dirRulesOutdated가 무시되는 폴더를 건너뛴다
  test/engine.test.ts       (변경) 새 시험 셋
packages/ext-workspace/package.json  (변경) 0.3.7
.github/workflows/ci.yml   (변경) master push에서 check-ws-bump
scripts/e2e/agent-layer3.mjs (변경) 하네스 프로젝트 라벨로 정리 범위를 좁힌다
AGENTS.md, docs/server.md, docs/extension.md, docs/operations/offboarding.md,
M2 설계 (변경)
```

---

## Task 1: 세션 폐기 전에 발급된 빌드 토큰은 교환되지 않는다 (서버)

**근거:**
- 빌드 토큰 교환은 발급자가 비활성인지와 멤버인지만 본다(`packages/server/src/build-tokens/build-token-service.ts`의 `redeem`, 67–68행).
- 세션 폐기(M2-B5 Task 1) 뒤에도 그 전에 발급된 빌드 토큰은 수명(기본 300초) 동안 데이터 키와 이름 키를 받는다.

**Files:**
- Create: `packages/server/src/db/migrations/007_build_token_epoch.sql`
- Modify: `packages/server/src/build-tokens/build-token-service.ts`, `packages/server/src/http/routes/projects.ts`(113행)
- Test: `packages/server/test/build-token-service.test.ts`(기존 `svc.issue` 호출 7곳: 48, 58, 62, 69, 78, 92, 101행에 세대 0), `packages/server/test/http-session-epoch.test.ts`
- Docs: `docs/server.md`(127행 부근 교환 거부 문장)

**Interfaces:**
- SQL: `ALTER TABLE build_tokens ADD COLUMN session_epoch integer NOT NULL DEFAULT 0;`
- `issue(userId: string, projectId: string, sessionEpoch: number): Promise<{ token: string; expiresAt: string }>`
  - INSERT에 `session_epoch`를 넣는다.
- `redeem`은 `withTx` 안에서 돈다.
  - 먼저 `SELECT 1 FROM build_tokens bt JOIN users u ON u.id = bt.user_id WHERE bt.token_hash = $1 FOR SHARE OF u`로 users 행을 잡는다. 진행 중인 세대 올림이나 비활성화가 있으면 기다린다.
  - 이어지는 UPDATE의 사용자 EXISTS에 `AND u.session_epoch = bt.session_epoch`를 더한다. 같은 트랜잭션의 다음 문장이라 커밋된 새 세대를 본다.
  - 거부 판정(`#rejection`)도 같은 트랜잭션 연결로 읽는다.
- `#rejection`: `u.session_epoch <> bt.session_epoch AS revoked`를 읽는다. 순서는 used → expired → disabled → revoked → not_member → unavailable이다. revoked면 `new BuildTokenError('INVALID', 'sessions_revoked', owner)`(401 `BUILD_TOKEN_INVALID`)다.
- 라우트: `buildTokenService.issue(req.user!.userId, id, req.user!.sessionEpoch)`

- [ ] **Step 1: 실패하는 시험을 쓴다**
  - `build-token-service.test.ts`:
    - `a build token minted before a session revocation is refused as sessions_revoked`
      - 세대 0으로 발급한다.
      - `UPDATE users SET session_epoch = session_epoch + 1`을 한다.
      - `redeem`은 `BuildTokenError`, `code: 'INVALID'`, `reason: 'sessions_revoked'`다.
    - `a build token minted under the current epoch is redeemed`: 세대 1로 발급하고 사용자 세대도 1이면 교환된다.
    - `a redeem racing an uncommitted revocation waits for it and is refused`
      - 다른 연결에서 `BEGIN; UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1`을 열어 둔다.
      - `redeem`이 그 행에서 기다리는지 `waitForLockWait(t, 'FOR SHARE')`로 확인한 뒤 커밋한다.
      - `redeem`은 `sessions_revoked`로 거부되고, 토큰은 쓰이지 않은 채(`used_at IS NULL`) 남는다.
  - `http-session-epoch.test.ts`:
    - `a build token issued before sessions/revoke cannot be redeemed`
      - `POST /projects/:id/build-tokens`로 받는다.
      - 관리자가 `sessions/revoke`를 한다.
      - `POST /build-tokens/redeem`이 `401 {"error":"BUILD_TOKEN_INVALID"}`다.
      - 감사 `build_token.redeem` denied `{ reason: 'sessions_revoked' }`가 남는다.
- [ ] **Step 2: 시험이 실패하는지 본다**
  - Run: `pnpm --filter @sbuild/server exec vitest run test/build-token-service.test.ts test/http-session-epoch.test.ts`
  - Expected: 새 시험 FAIL. 마이그레이션 전이라 `session_epoch` 열이 없거나 교환이 성공한다. 경쟁 시험은 잠금이 없으면 `redeem`이 기다리지 않아 `waitForLockWait`가 실패한다.
- [ ] **Step 3: 마이그레이션, 발급의 세대, 교환의 세대 확인, 거부 이유를 구현한다**
- [ ] **Step 4: 서버 스위트를 두 번 나눠 돌린다**(PR 규칙). `migrate.test.ts`의 마이그레이션 목록에 `007_build_token_epoch.sql`을 더한다.
- [ ] **Step 5: 문서를 고치고 커밋한다**
  - `docs/server.md` 교환 거부 문장: "발급 뒤 그 사용자의 세션이 폐기됐으면(세대가 바뀌었으면) `401 BUILD_TOKEN_INVALID`이고 감사 reason은 `sessions_revoked`다"
  - `git commit -m "fix(server): 세션 폐기 전에 발급된 빌드 토큰은 교환하지 않는다 (M2-B6 Task 1)"`

## Task 2: 무시되는 폴더의 `.gitignore`는 대조하지 않는다 (동기화)

**근거:**
- `IgnoreRules.reload`는 이미 무시되는 폴더 안으로 들어가지 않는다(`packages/sync/src/ignore-rules.ts:70`). 그래서 그런 폴더의 `.gitignore`는 `loadedText`가 늘 `undefined`다.
- 무시되지만 추적되는 폴더(규칙을 나중에 더한 폴더)에 자기 `.gitignore`가 있으면, `dirRulesOutdated`(`packages/sync/src/engine.ts:743`)가 걸을 때마다 "다름"을 내고 규칙 전체를 다시 읽는다(M2-B5 최종 검토 Minor 3).
- M2-B5 Task 6 검토 반영 뒤에는 폴더 단위 대조(`forwardDir`의 `dirRulesOutdated`)를 지키는 시험이 없다(Minor 2). 그 대조가 빠지면, 새로 무시된 하위 폴더의 빈 암호화 폴더가 저장소에 생긴다.

**Files:**
- Modify: `packages/sync/src/engine.ts`(`dirRulesOutdated`), `packages/ext-workspace/package.json`(0.3.7)
- Test: `packages/sync/test/engine.test.ts`
- Docs: `docs/extension.md`의 "## `.gitignore`" 절, M2 설계 7.1의 `[M2-B5 구현]` 문단 뒤 `[M2-B6 구현]` 한 문장

**Interfaces:**
- `dirRulesOutdated(dirRel)`: `dirRel !== ''`이고 `this.rules.isIgnored(dirRel, true)`면 파일을 읽지 않고 `false`다.
  - 근거: 무시되는 폴더의 `.gitignore`는 결과를 바꾸지 않는다. 그 안의 추적 파일은 규칙과 상관없이 동기화되고, 새 파일은 상위 규칙으로 이미 무시된다.
  - `rulesOutdated`는 상위 폴더마다 이것을 쓰므로 같이 적용된다.

- [ ] **Step 1: 실패하는 시험을 쓴다** (`engine.test.ts`)
  - `a tracked folder that is also ignored does not reload the rules on every walk`
    - `build/out.txt`와 `build/.gitignore`(`*.tmp`)를 만들고 전체 재검사로 추적되게 한다.
    - 루트 `.gitignore`에 `build/`를 쓰고 전체 재검사를 한 번 더 한다.
    - `vi.spyOn(IgnoreRules.prototype, 'reload')`를 건다. 다음 전체 재검사 한 번에서 `reload` 호출이 1번이다(재검사 자신의 다시 읽기).
    - `build/out.txt`를 바꿔 저장하면 저장소에 반영된다. 추적 파일은 계속 동기화된다(Review Focus 2).
  - `a folder un-ignored by its parent gets its own .gitignore applied`
    - `fakeTimers()`로 시작한다(`engine.test.ts`의 기존 도우미, `setTimeout`만 가짜로 한다).
    - 루트 `.gitignore`에 `build/`가 있고, `build/.gitignore`는 `*.tmp`다.
    - 루트 규칙을 빼고 `.gitignore` 이벤트를 넣는다(`enqueueWorkspace('.gitignore')`).
    - `await engine.idle()` 뒤 `await vi.advanceTimersByTimeAsync(2000)`(`GITIGNORE_DEBOUNCE_MS`)와 `await engine.idle()`로 디바운스 작업을 끝낸다. `idle()`은 그 타이머를 기다리지 않는다.
    - 새 `build/x.tmp`는 저장소에 없고, 새 `build/y.txt`는 저장소에 있다(Review Focus 3).
  - `a .gitignore created in a folder during a rescan keeps its newly ignored subfolder out of the repo`
    - `holdWalkInto(proj)`로 재검사가 `proj`에 들어가는 첫 호출을 붙잡는다.
    - 붙잡힌 동안 `proj/.gitignore`(`sub/`)와 `proj/sub/x.txt`를 만들고 놓는다.
    - 재검사 뒤 `encryptPath(nameKey, 'proj/sub')` 폴더가 저장소에 없다. `dirRulesOutdated` 호출을 빼면 이 시험이 실패하는지도 확인한다(돌연변이).
- [ ] **Step 2: 시험이 실패하는지 본다**
  - Run: `pnpm --filter @sbuild/sync exec vitest run test/engine.test.ts`
  - Expected: 첫 시험 FAIL(`reload` 2번). 나머지 둘은 지금 코드로도 통과하는 회귀 방지 시험이다.
- [ ] **Step 3: `dirRulesOutdated`의 건너뛰기를 구현하고 0.3.7로 올린다**
- [ ] **Step 4: sync·sbuild-workspace 시험과 `node scripts/check-ws-bump.mjs origin/master`가 통과하는지 본다**
- [ ] **Step 5: 문서를 고치고 커밋한다**
  - `docs/extension.md` "`.gitignore`" 절: "무시되는 폴더 안의 `.gitignore`는 규칙에 쓰이지 않으므로 대조하지 않는다."
  - `git commit -m "perf(sync): 무시되는 폴더의 .gitignore는 걸을 때 대조하지 않는다 (M2-B6 Task 2)"`

## Task 3: master push에서도 작업 공간 버전 올림을 검사한다 (CI, Grok 구현)

**근거:**
- `check-ws-bump.mjs`는 PR에서만 돈다(`.github/workflows/ci.yml`).
- master 규칙은 PR을 요구하지만 통과한 검사나 최신 브랜치는 요구하지 않는다. 그래서 번들을 바꾼 두 PR이 같은 버전(예: 0.3.7 → 0.3.8)으로 올리면 둘 다 통과한다. 버전 줄이 같아서 두 번째도 충돌 없이 병합되고, 그 변경은 컨테이너에 이미 설치된 버전으로 나간다(#46·#49와 같은 실패).

**Files:**
- Modify: `.github/workflows/ci.yml`(`test` job), `AGENTS.md`("명령"의 CI 항목)

**Interfaces:**
- 새 단계: `if: github.event_name == 'push' && github.ref == 'refs/heads/master'`, `run: node scripts/check-ws-bump.mjs HEAD^1`
  - 병합 커밋의 첫 부모가 직전 master다. 스크립트는 병합 기준과 작업 트리를 비교하므로 `HEAD^1`이면 그 병합으로 들어온 변경 전체를 본다.
- AGENTS.md CI 항목에 한 문장을 더한다: "master push에서는 직전 master(`HEAD^1`)와 다시 비교해, 병렬 PR이 같은 버전으로 올린 경우를 병합 뒤에 알린다."

- [ ] **Step 1: 로컬에서 판정을 확인한다**
  - master의 마지막 병합 커밋에서 `node scripts/check-ws-bump.mjs HEAD^1`이 통과한다. 예: #74 병합(`617719e`)은 번들 입력 변경이 없다. #72 병합(`b129059`)은 0.3.5 → 0.3.6이다.
  - 임시 브랜치에서 번들 입력을 바꾸고 버전을 그대로 둔 병합 커밋을 만들면 실패한다. 확인한 뒤 지운다.
- [ ] **Step 2: 워크플로와 AGENTS.md를 고친다**
- [ ] **Step 3: PR CI가 통과하는지 본다.** 새 단계는 push에서만 돈다. 병합 뒤 master 실행에서 그 단계가 성공했는지 확인한다.
- [ ] **Step 4: 커밋한다**: `git commit -m "ci(scripts): master push에서도 작업 공간 확장 버전 올림을 검사한다 (M2-B6 Task 3)"`

## Task 4: e2e 하네스는 자기 프로젝트의 컨테이너만 지운다 (e2e, Grok 구현)

**근거:**
- `scripts/e2e/agent-layer3.mjs:189-192`가 끝날 때 라벨 `io.sbuild=1`이 붙은 컨테이너를 모두 지운다.
- 그래서 같은 PC에서 사용자가 편집 중인 SchrodingerBuild 컨테이너도 지운다. 그 창은 `container_gone`으로 임시본 없이 끝난다.

**Files:**
- Modify: `scripts/e2e/agent-layer3.mjs`, `scripts/e2e/README.md`(정리 범위를 설명하는 곳이 있으면)

**Interfaces:**
- `docker ps -a`의 필터에 `label=io.sbuild.project=${accounts.projectId}`를 더한다. 하네스 프로젝트 ID는 이 스크립트가 git 설정에 쓰는 값이다(120행). 라벨은 `runArgs`가 붙인다(`packages/ext-ui/src/container.ts`).
- `accounts.projectId`가 없거나 UUID가 아니면 아무것도 지우지 않고 `report.containersSeen = null`이다.

- [ ] **Step 1: 바꾼다.** `docker ps` 인자에 필터를 더하고, 프로젝트 ID 형식을 검사한다.
- [ ] **Step 2: 확인한다**
  - `node --check scripts/e2e/agent-layer3.mjs`
  - 필터만 그대로 떼어 돌려 본다: `docker ps -a --filter label=io.sbuild=1 --filter label=io.sbuild.project=<다른 UUID> --format '{{.Names}}'`가 빈 출력이다. Docker가 꺼져 있으면 이 확인은 돌리지 않았다고 적는다.
- [ ] **Step 3: 커밋한다**: `git commit -m "fix(e2e): 하네스 정리가 자기 프로젝트의 컨테이너만 지운다 (M2-B6 Task 4)"`

## Task 5: 문서 두 곳을 코드에 맞춘다 (문서, Grok 구현)

**근거:** M2-B5 최종 검토의 Minor 4·5.

**Files와 고칠 것:**
- [ ] `docs/operations/offboarding.md`: "교체 뒤 2분 안(전체 재검사)"을 고친다. 창은 30초 상태 확인으로 새 활성 버전을 알고, 다음 120초 전체 재검사에서 다시 봉인한다. 늦어도 약 2분 30초다. 상태 확인 주기는 `packages/edit-client/src/session-monitor.ts`의 기본값(`intervalMs` 30초, 컨테이너 창은 따로 정하지 않는다), 재검사 주기는 `packages/ext-workspace/src/session.ts`의 `RESCAN_INTERVAL_MS`다. `container-window.ts`의 15초 타이머는 상태 표시줄 갱신이라 상관없다.
- [ ] `docs/extension.md` "## 읽을 수 없는 저장소 파일": 저장소 파일의 헤더(nonce)가 마지막으로 동기화한 것과 같으면 바뀌지 않은 것으로 본다. 그래서 본문만 손상된 파일은, 작업 공간 내용이 마지막 동기화와 달라진 저장이 오면 새 암호문으로 덮인다(정상 파일로 돌아간다). 내용이 같으면 쓰지 않는다. `packages/sync/src/engine.ts`의 `forwardFile`(해시가 같으면 먼저 돌아가고, nonce가 같으면 `writeRepo`)에서 확인한다.
- [ ] 커밋: `git commit -m "docs: 키 교체 뒤 재봉인 시간과 손상된 저장소 파일의 저장 동작을 코드에 맞춘다 (M2-B6 Task 5)"`
