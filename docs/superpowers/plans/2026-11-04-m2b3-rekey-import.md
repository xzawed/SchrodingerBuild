# M2-B3 저장소 재암호화·기존 코드 가져오기 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 설계 11장 11번("기존 코드 가져오기와 저장소 재암호화가 동작한다. 재암호화 뒤 서버의 재암호화 필요 상태가 해제된다")을 만족하고, M2-B2에서 넘어온 항목을 처리한다.
- 키 교체 뒤 상태 표시줄의 "재암호화 필요"를 누르면 저장소의 모든 파일이 새 DEK 버전으로 다시 쓰이고 서버의 재암호화 필요 상태가 풀린다. 두 멤버가 동시에 재암호화하지 못한다.
- 평문 폴더를 비어 있는 새 보호 저장소로 가져온다. 원본은 읽기만 하고, Git 이력과 `.gitignore` 대상은 가져오지 않는다.
- 서버가 파기한 키 버전(410)의 임시본·보관소 레코드는 다음 편집 시작 때 지운다.
- 열린 깨끗한 파일이 디스크에서 바뀐 경우에도 깨끗한 해시를 갱신한다.

**Architecture:**
- **재암호화 점유(서버).** 프로젝트 행에 점유한 편집 세션과 만료 시각을 둔다. 편집 세션이 점유를 얻어야(30분, 같은 세션이 다시 요청하면 갱신) 그 세션의 `rekey-complete`가 받아들여진다. 다른 살아 있는 세션이 점유 중이면 `409 REKEY_IN_PROGRESS`다. 완료하면 점유가 풀린다.
- **재암호화(컨테이너).** 작업 공간 확장의 `WS.rekey`가 동기화 엔진의 작업 큐 안에서(`runExclusive`) 저장소 파일을 하나씩 읽어, 활성 버전이 아니면 복호화해 활성 버전으로 다시 암호화해 쓴다. 이름용 키는 바뀌지 않으므로 경로는 그대로다(설계 3.8). 결과는 개수만 UI로 돌아간다.
- **재암호화 흐름(UI).** 컨테이너 창의 명령 `sbuild.rekey`: 확인 → 점유 → `WS.rekey` → 판정 → `rekey-complete` → "커밋하고 push하세요" 알림. 판정이 미완료면 점유를 풀고 알린다. 커밋·push는 사용자가 한다.
- **가져오기(컨테이너, 요청자 결정 D8).** 로컬 창의 명령 `sbuild.importCode`가 원본 폴더를 고르게 한 뒤, 편집 시작과 같은 흐름으로 컨테이너를 띄우되 원본을 `/import`에 **읽기 전용**으로 마운트한다. 컨테이너 창이 키를 보낸 뒤 `WS.importCode`를 한 번 부른다. 작업 공간 확장이 `/import`의 평문을 `/workspace`(tmpfs)로 복사하고, 기존 엔진이 이를 암호화해 `/repo`에 쓴다. 키는 지금처럼 컨테이너에만 있다.
- **파기된 버전 레코드 정리.** UI가 시작 때 키를 요청하며 410을 받은 버전을 `StartMeta.destroyedVersions`로 보낸다. 임시본·보관소 복원이 그 버전의 레코드를 지운다.

**Tech Stack:**
- 기존: Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, pnpm 작업 공간, esbuild, `@vscode/vsce`, Fastify, PostgreSQL
- 새 런타임 의존성: 없다.

**Spec:**
- 설계: `docs/superpowers/specs/2026-10-28-m2-editor-core-design.md`(이하 "설계")
- M2-B2 계획: `docs/superpowers/plans/2026-11-03-m2b2-drafts-ignored-config.md`(이하 "B2 계획")
- M2-B2 실측 보고서: `docs/superpowers/reports/2026-11-04-m2b2-e2e.md`(이하 "B2 보고서")

## 요청자 결정 (2026-11-04)

- **D6 범위 나누기:** B3는 재암호화(설계 3.8, 11장 11번), 기존 코드 가져오기(3.7, 11장 11번), B2에서 넘어온 수정(깨끗한 해시 갱신과 N5 재측정, 하네스 `fileMatchesCanary` 형식, `schrodinger.yml` symlink 시험의 Linux 실행), 파기된 버전 레코드 정리다. 나머지는 B4(끝의 예고).
- **D7 재암호화 동시 실행 = 서버 점유:** 서버에 짧은 점유(30분)를 두어 한 번에 한 세션만 재암호화한다. `rekey-complete`는 파일을 모두 다시 쓴 뒤 부르고, 커밋·push는 사용자가 한다고 알린다.
- **D8 가져오기 위치 = 개발 컨테이너 안:** 원본을 읽기 전용으로 마운트하고 기존 동기화 엔진이 암호화한다. 키는 지금처럼 컨테이너에만 간다.
- **N7c(B2):** 요청자가 남은 위험으로 수용했다(2026-11-04). B3에서 다루지 않는다.

**범위 밖 (M2-B4, 끝의 예고 참고):** VSIX 릴리스 CI, 누출 검사 도구의 저장소 이전, 누출 전체 재실측(11장 9번)과 수용 예외 위치 운영 문서, 오프라인 미러 운영 문서, VS Code `imageConfigs`, 서버 import 순환 정리, M2 최종 온프레미스 실측(11장 13번)과 M2 완료 판정.

## Global Constraints

B1·B2 계획의 Global Constraints는 모두 그대로다. 특히:
- 비밀값(편집 세션 토큰, DEK, 이름용 키)은 Docker 인자·환경변수·라벨·파일, 로그·출력 채널·알림·`globalState`·감사 기록 상세에 넣지 않는다.
- 키는 하나씩 최상위 인자로만 보낸다. 객체에는 메타데이터만 넣는다. 명령 형식을 바꾸면 `sbuild-workspace` 버전을 올린다. **B3는 `WS.rekey`·`WS.importCode` 추가와 `StartMeta`·`StartResult` 변경 때문에 0.2.1 → 0.3.0으로 올린다.**
- 평문 파일 이름과 내용은 호스트 디스크, UI 확장의 로그·알림·상태, 작업 공간 확장이 UI로 돌려주는 값에 넣지 않는다. `WS.rekey`·`WS.importCode`의 결과는 개수와 버전 번호뿐이다.
- 키 버퍼는 쓴 뒤 `zeroize`한다. 0으로 채운 키로는 아무것도 암호화하지 않는다(엔진의 `requireKey`).
- 테스트에는 에디터 API를 쓰지 않는다. 판단 로직은 `vscode` 없는 모듈로 빼고, 에디터 연결은 Task 6에서 실측한다.

B3에서 더하는 제약:
- **재암호화는 원자적으로 파일 하나씩 쓴다.** 중간에 끝나도 각 파일은 이전 버전이나 새 버전 중 하나로 온전하다(`atomicWrite`). 섞인 상태는 정상이며 다시 실행하면 이어서 쓴다.
- **재암호화는 작업 공간을 쓰지 않는다.** 저장소 파일만 다시 쓰고, 엔진 상태의 `cipherNonce`만 갱신한다. 평문 해시는 그대로다.
- **재암호화는 더 새로운 버전을 내리지 않는다.** 헤더 버전이 다시 쓰는 버전보다 크면(핑으로 새 키가 들어왔지만 활성 전환 전) 다시 쓰지 않고 `newer`로 센다. 제거된 멤버가 가진 옛 키로 내려 쓰는 일을 막는다.
- **재암호화는 그사이 바뀐 파일을 덮지 않는다.** 호스트 git은 엔진 큐 밖에서 `/repo`를 바꾼다. 쓰기 직전에 nonce를 다시 읽어 처음과 다르면 쓰지 않고 `changed`로 센다. 확인 모달에 "재암호화 중에는 git 명령을 실행하지 마세요"를 넣는다.
- **오래 걸리는 작업은 컨트롤러의 `serial` 체인을 잡지 않는다.** `rekey()`·`importCode()`는 세션 존재만 확인하고 엔진의 `runExclusive`에 순서를 맡긴다. 그래서 그 사이 세션이 끝나도 `saveDrafts`(5초 상한)와 `stop`·잠금이 기다리지 않는다.
- **세션이 끝나면 긴 작업을 먼저 끊고 남은 반영을 마친다.** 긴 작업은 엔진 큐의 작업 하나라서, 그 뒤에 줄 선 반영 작업(종료 직전 `saveFiles`로 저장한 파일 등)과 `Session.stop`의 `fullRescan`은 긴 작업이 끝나야 돈다. 6초 상한 뒤 `dispose`가 큐를 비우면 그 저장은 저장소에 가지 않고 tmpfs와 함께 사라진다. 그래서 `Session.stop`은 `fullRescan` 전에 `engine.interruptLong()`을 부르고, `rekeyRepo`·`importTree`는 파일마다 이를 확인해 `LongJobInterruptedError`로 바로 끝난다. 이미 쓴 파일은 온전하다(원자적 쓰기).
- **긴 작업 중에도 키 전달이 막히지 않는다.** `addKey`·`markUnavailable`은 큐가 빌 때까지 기다리는데(`engine.ts`), 긴 작업 중이면 핑의 키 전달이 그만큼 멈추고 290초 뒤 작업 공간이 잠긴다. 그래서 긴 작업이 도는 동안에는 키를 등록하고 다시 줄 세운 뒤 기다리지 않고 돌아온다.
- **재암호화 완료 판정**(`rekeyVerdict`, Task 4):
  - `failed === 0`, `newer === 0`, `changed === 0`이고, 다시 쓰지 못한 파일의 버전이 모두 서버가 파기한 버전이고, 다시 쓴 버전이 점유 응답의 활성 버전과 같을 때만 `rekey-complete`를 부른다.
  - 파기된 버전의 파일은 누구도 복호화할 수 없어 다시 쓸 수 없다. 이것이 완료를 막으면 그 프로젝트는 영원히 "재암호화 필요"로 남는다. 그래서 완료를 막지 않고 개수를 알린다. **[설계자 판단]** Task 6에서 설계 3.8·13장에 적는다.
- **완료의 의미는 "이 클론의 현재 체크아웃"이다.** 다른 브랜치와 git 이력은 옛 버전 그대로다. pull하지 않고 완료했다가 병합으로 옛 버전 파일이 돌아올 수 있으므로, 점유는 재암호화 필요 여부와 상관없이 얻을 수 있게 하고 명령도 언제든 돌 수 있게 한다(남은 옛 버전 파일만 다시 쓴다). 관리자는 옛 버전을 파기하기 전에 다른 브랜치를 확인해야 한다. Task 6에서 설계 3.8과 `docs/extension.md`에 적는다.
- **가져오기의 원본은 읽기 전용 마운트다.** `runArgs`만 마운트를 만든다. 원본 경로는 `checkMountPaths`와 같은 문자 규칙을 따르고, 클론과 같거나 서로 포함하면 거부한다.
- **가져오기 대상은 비어 있어야 한다.** 호스트 클론에 `.git` 말고 아무것도 없어야 하고(UI 검사), 컨테이너의 `/repo`도 `.git`만, `/workspace`는 비어 있어야 한다(작업 공간 확장 검사). 아니면 아무것도 쓰지 않는다.
- **가져오기는 한 번만 부른다.** `ActiveRecord.importPending`을 지운 뒤 `WS.importCode`를 부른다. 실패하면 다시 부르지 않고 알린다(부분 가져오기를 덮어쓰지 않는다).
- **가져오기는 상태 확인이 도는 동안 한다.** 컨테이너 창은 `startLoops()` 뒤에 `WS.importCode`를 부르고 `run()`은 그 완료를 기다리지 않는다. 그래서 가져오는 동안에도 비활성화·폐기·연락 두절을 판정한다. 세션이 끝나면 결과를 무시한다.
- **가져오기 원본 경로는 UI 로그에 남기지 않는다.** `importPath`가 있을 때 `docker run`이 실패하면 stderr(바인드 원본 경로가 들어갈 수 있다)를 기록하지 않고 종료 코드만 남긴다.
- **파기된 버전만 지운다.** `ApiError.status === 410 && code === 'KEY_DESTROYED'`로 답한 버전의 레코드만 지운다. 프록시의 410처럼 코드가 다르면 지우지 않는다. 404·400·요청할 수 없는 버전은 지금처럼 남긴다(404는 "버전 없음"이라 잘못된 헤더나 설정 문제일 수 있다). **[설계자 판단]** Task 6에서 13장에 적는다.
- **새 알림·로그 문구에 평문 경로를 넣지 않는다**(UI 쪽). 작업 공간 확장의 알림은 B2와 같이 자기 쪽에서만 보여 준다.

## Review Focus

1. **동시 재암호화가 막힌다.** 점유 획득·갱신·만료·해제, 폐기·종료된 세션의 점유는 살아 있지 않음, 점유 없는 `rekey-complete` 거부, 사용자 경로(`/projects/:id/rekey-complete`)도 점유 중에는 거부, 회원 제거와 겹칠 때의 잠금 순서. → Task 1
2. **재암호화가 내용을 바꾸지 않는다.** 다시 쓴 파일의 평문이 같고, 경로가 같고, 작업 공간을 건드리지 않고, 엔진 상태가 다음 동기화에서 충돌을 만들지 않는다. 0 키로 쓰지 않는다. 더 새로운 버전을 내리지 않고, 그사이 git이 바꾼 파일을 덮지 않는다. → Task 2
3. **완료 판정이 잘못 풀리지 않는다.** 실패·키 없음·다른 프로젝트·변조·더 새로운 버전·그사이 바뀐 파일이 있으면 완료를 부르지 않는다. 키가 그사이 다시 바뀌면(`REKEY_STALE`) 점유를 풀고 알린다. → Task 2, 4
4. **오래 걸리는 작업이 세션 종료를 막지 않고, 종료 직전 저장을 잃지 않는다.** 재암호화·가져오기 중에도 `saveDrafts`·`stop`·잠금이 기다리지 않고, 상태 확인과 핑의 키 전달이 돈다. `stop`은 긴 작업을 먼저 끊어 줄 선 반영 작업과 `fullRescan`이 상한 안에 돈다. → Task 2, 3, 4
5. **가져오기가 원본을 바꾸지 않고, 이력·무시 대상·심볼릭 링크를 가져오지 않는다.** 읽기 전용 마운트, `.git` 건너뛰기, 원본 `.gitignore` 적용, 크기 상한을 넘으면 아무것도 쓰지 않음, 비어 있지 않은 대상 거부, 원본 경로가 UI 로그에 없음. → Task 2, 3, 4
6. **파기된 버전 레코드만 지운다.** 410과 `KEY_DESTROYED`가 함께일 때만, 키가 링에 없을 때만. → Task 2, 4
7. **깨끗한 해시 갱신이 편집한 내용을 기준으로 적지 않는다.** dirty면 적지 않고, 내용 변경 이벤트에서는 디스크 바이트 해시가 버퍼 해시와 같을 때만 적는다. → Task 3

## PR 규칙

- 작업마다 `origin/master` 최신에서 `feat/m2b3-tN-<slug>` 브랜치를 만들고 PR 하나로 병합한다. master에 직접 push하지 않는다. 브랜치는 지우지 않는다.
- **실행 순서: 1 → 5 → 2 → 3 → 4 → 6.** Task 5(Linux 시험 스크립트)는 다른 작업과 독립이라 먼저 병합하고, 그 뒤 Task 2·3의 PR에서는 `node scripts/test-linux.mjs`도 돌려 Linux 전용 시험(심볼릭 링크)을 확인한다.
- 병합 조건: 아래가 모두 통과하고 리뷰 서브에이전트가 APPROVED.
  - `pnpm typecheck`, `pnpm build`
  - 서버: `TEST_DATABASE_URL=postgres://sbuild:sbuild@localhost:54341/sbuild pnpm --filter @sbuild/server exec vitest run --maxWorkers=4 --exclude test/lockout.test.ts`와 `test/lockout.test.ts` 따로
  - 패키지마다 `pnpm --filter <pkg> exec vitest run`: `@sbuild/crypto`, `@sbuild/sync`, `@sbuild/edit-client`, `@sbuild/ext-protocol`, `sbuild-ui`, `sbuild-workspace`
- 병합은 `gh pr merge N --merge`. PR 본문과 댓글은 `--body-file`로 쓴다(PowerShell 따옴표 문제).
- `.env`, `secrets/`, 임시 스크립트, `dist/`, `resources/`, `.vsix`, 계정 파일은 커밋하지 않는다.

## File Structure

```
packages/server/
  src/db/migrations/005_rekey_lease.sql (새) projects.rekey_lease_session, rekey_lease_expires_at
  src/config.ts        (변경) REKEY_LEASE_SEC → rekeyLeaseSec
  src/projects/project-service.ts (변경) acquireRekeyLease, releaseRekeyLease, completeRekey의 점유 검사, 새 오류
  src/http/routes/edit-sessions.ts (변경) POST·DELETE /edit-sessions/current/rekey-lease, rekey-complete에 세션 ID
  src/http/routes/projects.ts (변경 없음 또는 오류 매핑만)
  src/http/errors.ts   (변경) REKEY_IN_PROGRESS, REKEY_LEASE_REQUIRED
  src/deps.ts          (변경) ProjectService에 rekeyLeaseSec
  test/project-service.test.ts, test/http-edit-sessions.test.ts, test/http-projects.test.ts, test/migrate.test.ts (변경)
packages/edit-client/
  src/server-client.ts (변경) acquireRekeyLease, releaseRekeyLease, completeRekey
  test/server-client.test.ts (변경)
packages/sync/src/
  engine.ts            (변경) rekeyRepo, restoreVault(destroyedVersions)
  import.ts            (새) importTree, 상한, 오류
  drafts.ts, vault.ts  (변경) 파기된 버전 레코드 지우기, discarded 개수
  index.ts             (변경) 새 export
packages/sync/test/
  rekey.test.ts, import.test.ts (새), drafts.test.ts, vault.test.ts (변경)
packages/ext-protocol/src/index.ts (변경) WS.rekey, WS.importCode, IMPORT_ROOT, RekeyResult, ImportCodeResult,
                                   StartMeta.destroyedVersions, StartResult의 discarded
packages/ext-workspace/
  src/session.ts       (변경) destroyedVersions 검사, 컨트롤러 rekey·importCode, cleanNoteOnChange
  src/extension.ts     (변경) 두 명령 등록, 깨끗한 해시의 디스크 확인
  package.json         (변경) version 0.3.0
packages/ext-ui/
  src/rekey-rules.ts   (새, vscode 없음) rekeyVerdict
  src/container.ts     (변경) runArgs의 importPath, checkImportSource
  src/state-keys.ts    (변경) ActiveRecord.importPending
  src/local-window.ts  (변경) importCode 명령, startEditingOnce의 가져오기 옵션
  src/container-window.ts (변경) rekey, 파기된 버전 추적과 전달, 가져오기 호출, 상태 표시줄 명령
  src/extension.ts     (변경) sbuild.rekey, sbuild.importCode 등록
  src/prompts.ts, src/prompt-ids.ts (변경) pickFolder, 새 알림 ID·버튼
  src/dev-queue.ts, src/dev-harness.ts (변경, Task 6) pickFolder 답, 새 단계
  package.json         (변경) 명령 두 개
scripts/test-linux.mjs (새, Task 5) Linux 컨테이너에서 win32가 건너뛰는 시험 실행
scripts/e2e/onprem.mjs, scripts/e2e/README.md (변경, Task 6)
docs/ (Task 6) 보고서, 설계, docs/extension.md
```

---

## Task 1: 서버 재암호화 점유와 클라이언트 메서드

**Files:**
- Create: `packages/server/src/db/migrations/005_rekey_lease.sql`
- Modify: `packages/server/src/config.ts`, `packages/server/src/deps.ts`, `packages/server/src/projects/project-service.ts`, `packages/server/src/http/routes/edit-sessions.ts`, `packages/server/src/http/errors.ts`
- Modify: `packages/server/test/project-service.test.ts`, `packages/server/test/http-edit-sessions.test.ts`, `packages/server/test/http-projects.test.ts`, `packages/server/test/migrate.test.ts`(마이그레이션 목록을 고정해 둠), 설정 시험이 있으면 그것도
- Modify: `packages/edit-client/src/server-client.ts`, `packages/edit-client/test/server-client.test.ts`

**Migration:**

```sql
ALTER TABLE projects
  ADD COLUMN rekey_lease_session uuid REFERENCES edit_sessions(id) ON DELETE SET NULL,
  ADD COLUMN rekey_lease_expires_at timestamptz;
```

**살아 있는 점유:** `rekey_lease_expires_at > now()`이고 `rekey_lease_session`의 편집 세션이 `revoked_at IS NULL AND expires_at > now()`. 그 밖의 값(만료, 폐기된 세션, NULL)은 점유가 없는 것으로 본다.

**Interfaces:**

```ts
// project-service.ts
export class RekeyInProgressError extends Error {}    // 409 REKEY_IN_PROGRESS
export class RekeyLeaseRequiredError extends Error {} // 409 REKEY_LEASE_REQUIRED
export interface RekeyLease { expiresAt: string; expiresInSec: number; activeVersion: number }

constructor(pool, keys, audit, opts?: { rekeyLeaseSec?: number })   // 기본 1800
acquireRekeyLease(projectId: string, editSessionId: string, actor: AuditActor & { userId: string }): Promise<RekeyLease>;
releaseRekeyLease(projectId: string, editSessionId: string, actor: AuditActor & { userId: string }): Promise<void>;
/** editSessionId가 있으면 그 세션의 살아 있는 점유가 필요하다. 없으면(사용자 경로) 다른 살아 있는 점유가 없어야 한다. */
completeRekey(projectId: string, version: number, actor: AuditActor & { userId: string }, opts?: { editSessionId?: string }): Promise<void>;

// server-client.ts
export interface RekeyLease { expiresAt: string; expiresInSec: number; activeVersion: number }
acquireRekeyLease(token: string): Promise<RekeyLease>;   // POST /edit-sessions/current/rekey-lease
releaseRekeyLease(token: string): Promise<void>;         // DELETE /edit-sessions/current/rekey-lease
completeRekey(token: string, version: number): Promise<void>; // POST /edit-sessions/current/rekey-complete { version }
```

**규칙:**
- 세 메서드 모두 기존 `completeRekey`처럼 트랜잭션 안에서 `SELECT 1 FROM projects WHERE id = $1 FOR NO KEY UPDATE`로 먼저 잠근다. 회원 제거·키 교체가 같은 행을 갱신하므로 순서가 정해진다.
- `acquireRekeyLease`:
  1. 사용자가 살아 있는 회원이 아니면 `ProjectAccessDeniedError`(감사 `rekey.lease` denied `not_member`).
  2. 다른 세션의 살아 있는 점유가 있으면 `RekeyInProgressError`(denied `in_progress`). 상세에 상대 세션 ID나 사용자를 넣지 않는다.
  3. 같은 세션이면 갱신, 아니면 새로 잡는다: `rekey_lease_session = $session, rekey_lease_expires_at = now() + make_interval(secs => $lease)`. 응답의 `activeVersion`은 같은 트랜잭션에서 읽은 활성 DEK 버전이다. 감사 ok `{ version, leaseSec, rekeyRequired }`.
  - `rekey_required`가 거짓이어도 얻을 수 있다. 완료 뒤 병합으로 돌아온 옛 버전 파일을 다시 쓸 때도 동시 실행을 막아야 하기 때문이다(Global Constraints의 "완료의 의미"). 그때의 `completeRekey`는 플래그가 이미 거짓이라 상태를 바꾸지 않지만 감사 ok가 남는다.
- `releaseRekeyLease`: 점유 세션이 자기일 때만 비운다. 아니면 아무것도 하지 않는다. 늘 성공(204). 비웠을 때만 감사 `rekey.release` ok.
- `completeRekey`:
  - `editSessionId`가 있으면: 그 세션의 살아 있는 점유가 아니면 `RekeyLeaseRequiredError`(감사 `rekey.complete` denied `no_lease`, 플래그 그대로). 있으면 기존 조건으로 갱신하고 같은 `UPDATE`에서 점유 두 칸을 NULL로 비운다.
  - 없으면(사용자 경로 `/projects/:id/rekey-complete`): 살아 있는 점유가 있으면 `RekeyInProgressError`(denied `leased`). 없으면 기존 동작.
  - 회원 아님·옛 버전 판정은 지금과 같다(순서: 회원 → 점유 → 버전).
- 키 교체(`#rotate`)는 점유를 건드리지 않는다. 점유 중 키가 바뀌면 완료가 `REKEY_STALE`로 거부된다.
- 라우트: `POST /edit-sessions/current/rekey-lease`(본문 없음) → 200 `{ expiresAt, expiresInSec, activeVersion }`. `DELETE …/rekey-lease` → 204. `POST …/rekey-complete`는 `editSessionId: req.editSession!.id`를 넘긴다. 둘 다 `sessionOpts`(세션별 요청 제한 포함).
- 설정 `REKEY_LEASE_SEC`: `positiveInt(1800, 86400)` → `config.rekeyLeaseSec` → `deps.ts`가 `ProjectService`에 넘긴다.
- 감사 `action`은 제약 없는 `text`다(`001_init.sql`). 새 값 `rekey.lease`·`rekey.release`는 마이그레이션 없이 쓴다.

- [ ] **Step 1: 테스트 작성 → 실패 확인**

`project-service.test.ts`:
- 점유 획득: 재암호화 필요 프로젝트에서 세션 A가 얻는다. 응답 `activeVersion` = 활성 버전, `expiresInSec` ≈ 1800.
- 같은 세션 A의 재요청은 갱신(만료 시각이 뒤로)이고, 세션 B(다른 클론)는 `RekeyInProgressError`.
- A의 `rekey_lease_expires_at`을 과거로 바꾸면 B가 얻는다. A의 세션을 폐기(`revoked_at`)하면 B가 얻는다.
- 재암호화가 필요 없어도 얻는다(응답·감사에 `rekeyRequired: false`). 비활성·제거된 회원은 `ProjectAccessDeniedError`.
- `completeRekey(…, { editSessionId: A })`: 점유 없음 → `RekeyLeaseRequiredError`, 플래그 그대로, 감사 `no_lease`. 점유 있음 → 플래그 해제, 점유 두 칸 NULL. B의 점유로 A가 완료 → `RekeyLeaseRequiredError`.
- 사용자 경로(`editSessionId` 없음): 살아 있는 점유가 있으면 `RekeyInProgressError`, 만료된 점유만 있으면 기존대로 완료.
- `releaseRekeyLease`: 자기 점유만 비우고, 남의 점유에는 아무 일도 없다.
- 회원 제거가 점유를 잡고 기다리는 동안 획득을 부르면, 제거가 커밋된 뒤의 상태를 본다(기존 `completeRekey waiting on a concurrent removal` 시험과 같은 방식).

`http-edit-sessions.test.ts`:
- 기존 `rekey-complete via edit session clears rekeyRequired`는 점유를 먼저 얻게 바꾼다. 점유 없이 부르면 409 `REKEY_LEASE_REQUIRED`.
- `POST /edit-sessions/current/rekey-lease` 200 본문 형식, 두 번째 세션 409 `REKEY_IN_PROGRESS`, `DELETE` 204, 토큰 없음 401.

`migrate.test.ts`: 고정된 마이그레이션 목록에 `005_rekey_lease.sql`을 더하고, 두 칸이 생겼는지(`information_schema.columns`) 확인한다.
- 응답 본문에 토큰·키가 없다.

`http-projects.test.ts`: 편집 세션이 점유 중일 때 `/projects/:id/rekey-complete`가 409 `REKEY_IN_PROGRESS`.

`server-client.test.ts`: 세 메서드의 경로·메서드·헤더, 200 본문 검사(형식이 틀리면 `BAD_RESPONSE`), 204, 409 코드가 `ApiError.code`로 온다.

Run: 서버 스위트, `pnpm --filter @sbuild/edit-client exec vitest run` → FAIL.

- [ ] **Step 2: 구현 → 통과**

Run: 서버 스위트(lockout 따로), edit-client, `pnpm typecheck` → PASS.

- [ ] **Step 3: 커밋, PR, 리뷰, 병합**

```bash
git commit -m "feat(server): 재암호화 점유(30분)와 점유 없는 완료 거부, edit-client 메서드"
```

---

## Task 2: 재암호화·가져오기·파기된 버전 레코드 정리 (`@sbuild/sync`)

**Files:**
- Create: `packages/sync/src/import.ts`, `packages/sync/test/rekey.test.ts`, `packages/sync/test/import.test.ts`
- Modify: `packages/sync/src/engine.ts`, `packages/sync/src/drafts.ts`, `packages/sync/src/vault.ts`, `packages/sync/src/index.ts`
- Modify: `packages/sync/test/drafts.test.ts`, `packages/sync/test/vault.test.ts`

**Interfaces:**

```ts
// engine.ts
export interface RepoRekeyResult {
  /** 다시 쓸 때 쓴 활성 버전(시작 시점의 keys.active.version). */
  version: number;
  rewritten: number;
  /** 이미 활성 버전인 파일. */
  current: number;
  /** markUnavailable된 버전이라 다시 쓰지 못한 파일 수와 그 버전들(오름차순). */
  unavailable: number;
  unavailableVersions: number[];
  /** 헤더 버전이 version보다 커서 다시 쓰지 않은 파일. */
  newer: number;
  /** 읽은 뒤 쓰기 직전까지 nonce가 바뀌어(호스트 git 등) 다시 쓰지 않은 파일. */
  changed: number;
  /** 암호화되지 않음, 다른 프로젝트, 변조, 이름 복호화 실패, 키 없음, 쓰기 실패. */
  failed: number;
  missingVersions: number[];
  /** 일반 파일이 아닌 항목(심볼릭 링크 등). 완료를 막지 않는다. */
  skipped: number;
}
/** 엔진 큐 안에서(runExclusive) 저장소 전체를 돈다. 작업 공간은 쓰지 않는다. */
rekeyRepo(): Promise<RepoRekeyResult>;
/** 엔진 큐 안에서 importTree를 엔진의 보호된 fs와 check로 돌린 뒤 fullRescan. 멈추면 Stopped 대신 stoppedError로 거부. */
importFrom(sourceRoot: string, limits?: { maxBytes: number; maxFiles: number }): Promise<ImportResult>;
/** 도는 긴 작업(rekeyRepo·importFrom)을 다음 파일에서 끝내게 한다. 되돌리지 않는다(세션 종료용). 이후의 긴 작업은 바로 거부된다. */
interruptLong(): void;

// engine.ts 또는 errors
export class LongJobInterruptedError extends Error {}
restoreVault(opts?: { destroyedVersions?: readonly number[] }): Promise<{ restored: number; kept: number; discarded: number; missingVersions: number[] }>;

// import.ts
export const MAX_IMPORT_BYTES = 1024 ** 3;     // 1 GiB, 작업 공간 tmpfs(2g)의 절반
export const MAX_IMPORT_FILES = 100_000;
export class ImportTargetNotEmptyError extends Error {}
export class ImportTooLargeError extends Error {}
export interface ImportResult { files: number; bytes: number; ignored: number; skipped: number }
export async function importTree(opts: {
  sourceRoot: string; workspaceRoot: string; repoRoot: string;
  /** 작업 공간 쓰기에 쓰는 fs. 엔진은 보호된 fs를 넘겨 멈춘 뒤에는 쓰지 못하게 한다. */
  fs?: SyncFs;
  /** 파일마다 부른다. 엔진은 멈췄으면 던지는 check를 넘긴다. */
  check?: () => void;
  /** 시험용. 기본 { maxBytes: MAX_IMPORT_BYTES, maxFiles: MAX_IMPORT_FILES }. */
  limits?: { maxBytes: number; maxFiles: number };
}): Promise<ImportResult>;

// drafts.ts
restore(opts?: { destroyedVersions?: readonly number[] }): Promise<DraftRestore>;  // DraftRestore.discarded 추가
```

**`rekeyRepo` 규칙:**
- 시작할 때 `const { version, key } = this.keys.active`를 잡고 `requireKey(key)`. 이 값으로만 쓴다.
- 저장소를 루트부터 `lstat`으로 돈다(따라가지 않음). `.git` 조각과 `.sbtmp-` 이름은 건너뛴다(`neverSynced`). 상위가 심볼릭 링크면 들어가지 않는다(`insideRepo`와 같은 규칙). 일반 파일·폴더가 아니면 `skipped`.
- 파일마다:
  1. 읽는다. 암호화되지 않았으면 `failed`(`NOT_ENCRYPTED` 보고), `projectId`가 다르면 `failed`(`WRONG_PROJECT`).
  2. 헤더 버전 = `version`이면 `current`. 헤더 버전 > `version`이면 `newer`(쓰지 않음).
  3. `unavailable`에 있는 버전이면 `unavailable`(버전 기록).
  4. 링에 키가 없으면 `failed`와 `missingVersions`.
  5. 경로를 `decryptRel`로 푼다. 실패하면 `failed`(`MALFORMED_NAME`). `decryptFile`이 `DecryptionError`면 `failed`(`TAMPERED`).
  6. `encryptFile({ key, projectId, dekVersion: version, relPath: plainRel, plaintext })`.
  7. 쓰기 직전에 `readCipherNonce`로 nonce를 다시 읽어 1번에서 읽은 nonce와 다르면 쓰지 않고 `changed`. 같으면 `atomicWrite`(엔진의 보호된 fs). 확인과 쓰기 사이의 아주 짧은 경쟁은 남는다(모달의 "git 명령을 실행하지 마세요"로 줄인다. Task 6에서 한계로 적는다).
  8. 엔진 상태에 `plainRel` 항목이 있고 그 `repoRel`이 같고 `cipherNonce`가 옛 nonce면 `cipherNonce`만 새 nonce로 바꾼다. `counters.repoWrites++`.
  9. 쓰기 오류는 `attempt`와 같은 재시도 뒤 `failed`(`IO_ERROR`).
- 평문 버퍼는 쓴 뒤 버린다(키가 아니므로 `zeroize` 대상은 아니다).
- 엔진이 멈추면(`Stopped`) 그대로 던진다. 이미 쓴 파일은 새 버전으로 온전하다.

**긴 작업 공통(`rekeyRepo`·`importFrom`):**
- 엔진은 `rekeyRepo`·`importFrom`이 불린 때(큐에 넣기 전)부터 그 promise가 끝날 때까지 `longRunning`을 센다(카운터, `finally`에서 뺀다). 긴 작업이 들어오기 전에 이미 `idle()`을 기다리던 `addKey`는 계속 기다릴 수 있다(아주 좁은 경쟁). 그때 핑이 290초를 넘기면 잠금이 되지만, 잠금도 `interruptLong`을 거치므로 데이터는 잃지 않는다. Task 6에서 한계로 적는다.
- 순회의 항목마다(폴더 포함, 다시 쓸 것이 없는 `current` 파일도) 먼저 `check()`(멈췄으면 `Stopped`)와 `interruptLong` 확인(`LongJobInterruptedError`)을 한다. `importTree`에는 둘을 합친 `check`를 넘긴다.
- `interruptLong()` 뒤에는 `rekeyRepo`·`importFrom`이 시작하자마자 `LongJobInterruptedError`로 거부한다. 일반 반영 작업과 `fullRescan`은 영향이 없다.
- `importFrom`이 끊기면 `fullRescan`을 하지 않고 던진다. 작업 공간에 이미 복사된 파일은 `Session.stop`의 `fullRescan`이 저장소에 쓴다(부분 가져오기). Task 6에서 `docs/extension.md`에 "가져오기 중 편집이 끝나면 일부만 들어간다. 다시 하려면 클론의 새 파일을 지우고(`git clean`) 다시 가져온다"를 적는다.
- `addKey`·`markUnavailable`: `longRunning`이면 `requeuePending` 뒤 `idle()`을 기다리지 않고 돌아온다. 아니면 지금처럼 기다린다.

**`importTree` 규칙:**
1. `repoRoot`에 `.git` 말고 항목이 있거나 `workspaceRoot`에 항목이 있으면 `ImportTargetNotEmptyError`. 아무것도 쓰지 않는다.
2. `new IgnoreRules(sourceRoot).reload()`로 원본의 `.gitignore`들을 읽는다.
3. 첫 번째 순회(쓰지 않음): `lstat`으로 돈다. `.git`과 `.sbtmp-` 이름은 건너뛴다(개수에 넣지 않는다). 무시 대상 폴더는 들어가지 않고 그 아래 일반 파일 수를 세지 않은 채 `ignored`에 1을 더한다. 무시 대상 파일은 `ignored`. 심볼릭 링크와 일반 파일·폴더가 아닌 것은 `skipped`. 나머지 일반 파일의 수와 크기를 더한다. 수가 `MAX_IMPORT_FILES` 또는 크기가 `MAX_IMPORT_BYTES`를 넘으면 `ImportTooLargeError`. 아무것도 쓰지 않는다.
4. 두 번째 순회: 첫 번째의 파일 목록을 차례로 복사한다. 파일마다 `check()`. 원본은 `open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`으로 열어(컨테이너는 Linux) 연 핸들의 `stat`이 일반 파일이 아니면 `skipped`. 상위 경로가 심볼릭 링크로 바뀐 경우를 막기 위해 원본 상위 경로도 `hasSymlinkAncestor`로 확인한다. 상위 폴더를 만들고 `atomicWrite(workspace)`(넘겨받은 fs).
5. 원본은 읽기만 한다(`sourceRoot`에 쓰기·지우기 호출이 없다는 것을 시험으로 고정한다).
6. 빈 폴더는 만들지 않는다(설계 13장).
7. 원본의 `.git/info/exclude`와 git의 `core.ignorecase`는 적용하지 않는다(`.gitignore` 파일만). Task 6에서 `docs/extension.md`에 적는다.
- 엔진과의 연결은 `SyncEngine.importFrom`이 한다: `runExclusive(() => importTree({ sourceRoot, workspaceRoot, repoRoot, fs: this.fs, check: () => this.check(), limits }))` 뒤 `fullRescan()`.

**파기된 버전 레코드 규칙(임시본·보관소 같음):**
- `openRecord`가 `missing-key`이고 그 버전이 `destroyedVersions`에 있으면 레코드를 지우고 `discarded`에 센다. `kept`·`missingVersions`에는 넣지 않는다.
- 링에 키가 있으면(정상적으로 열리면) `destroyedVersions`와 상관없이 지금처럼 복원한다.
- 보관소는 지운 레코드를 `keptNames`에 넣지 않는다(같은 경로의 새 내용을 이번 세션에 보관할 수 있다).
- 한계(바꾸지 않고 Task 6에서 문서에 적는다): 크기 상한을 넘는 레코드는 헤더를 읽기 전에 남기므로(`drafts.ts`의 `MAX_DRAFT_RECORD_BYTES`, 보관소의 `maxBytes`) 파기된 버전이어도 지워지지 않는다. 보관소를 끄면(`ignoredMaxBytes=0`) 보관소 레코드도 지워지지 않는다. 키와 상관없이 남긴 보관소 레코드(무시 대상이 아니게 됨 등)도 이 정리의 대상이 아니다.

- [ ] **Step 1: 테스트 작성 → 실패 확인**

`rekey.test.ts`(임시 폴더, 실제 암호 라이브러리):
- v1 파일 3개 + v2 파일 1개, 활성 v2 → `rewritten 3, current 1`. 다시 쓴 파일의 헤더 버전 2, 경로 그대로, `decryptFile`의 평문이 같다.
- 다시 부르면 `rewritten 0, current 4`.
- 재암호화 뒤 `fullRescan()`과, 다시 쓴 파일마다의 `enqueueRepo()`(호스트 감시가 보내는 것과 같음)가 작업 공간도 저장소도 쓰지 않는다(`stats()`의 `workspaceWrites`·`repoWrites` 변화가 재암호화한 수뿐, 충돌 0).
- 작업 공간에서 고쳤지만 아직 반영 안 된 파일: 재암호화 뒤 `fullRescan()`이 작업 공간 내용을 저장소에 쓴다(편집이 사라지지 않는다).
- 암호화되지 않은 파일, 다른 프로젝트 파일, 변조 파일, 키 없는 버전 파일 → 각각 `failed`, 그 파일 바이트는 그대로.
- `markUnavailable(1)` 뒤 → v1 파일은 `unavailable`, `unavailableVersions [1]`.
- 활성 v2인데 링에 v3가 있고 v3 파일이 있으면(활성 전환 전) → `newer 1`, v3 파일 바이트 그대로.
- 읽은 뒤 쓰기 전에 파일이 바뀌면(시험용 fs가 `readFile` 직후 그 파일을 다른 암호문으로 바꿈) → `changed 1`, 바뀐 바이트가 그대로 남는다.
- `.git` 안 파일과 `.sbtmp-` 파일은 세지도 쓰지도 않는다.
- 키를 지운 뒤(`requireKey`가 0 키) 부르면 멈추고 아무것도 쓰지 않는다.
- (Linux만, `skipIf(win32)`) 심볼릭 링크는 `skipped`, 링크된 폴더 안으로 들어가지 않는다.
- 끊기와 종료 직전 저장(실제 엔진, 저장소 `readFile`을 파일마다 늦추는 시험용 fs, v1 파일 30개, 활성 v2): `rekeyRepo()`가 도는 중에 작업 공간 파일 하나를 고치고 `enqueueWorkspace`한 뒤 `interruptLong()` → `rekeyRepo`가 `LongJobInterruptedError`로 거부되고 다시 쓴 파일 수 < 30, 그 뒤 `fullRescan()`·`idle()`이 늦춘 fs 기준으로 짧게 끝나며 고친 내용이 저장소에 v2로 들어 있다. 다시 쓴 파일은 모두 v2로 온전하고 나머지는 v1 그대로다.
- `interruptLong()` 뒤 `rekeyRepo()`·`importFrom()`은 바로 거부되고, 일반 `enqueueWorkspace`·`fullRescan`은 그대로 돈다.
- 긴 작업 중 `addKey(3, key)`·`markUnavailable(4)`는 긴 작업이 끝나기 전에 돌아온다. 긴 작업이 없으면 지금처럼 `idle` 뒤에 돌아온다(기존 시험 그대로).

`import.test.ts`:
- 원본: `a.go`, `pkg/b.go`, `.gitignore`(`.env`, `node_modules/`), `.env`, `node_modules/x.js`, `.git/config` → 작업 공간에 `a.go`, `pkg/b.go`, `.gitignore`만, `files 3`, `ignored 2`, `bytes` = 세 파일 합.
- 하위 폴더의 `.gitignore`도 적용된다.
- 저장소에 `.git` 말고 파일이 있으면, 작업 공간에 파일이 있으면 `ImportTargetNotEmptyError`, 작업 공간에 아무것도 생기지 않는다.
- 상한: `limits: { maxBytes: 10, maxFiles: 100 }`과 `{ maxBytes: 1e9, maxFiles: 2 }`에서 각각 `ImportTooLargeError`, 작업 공간에 아무것도 생기지 않는다.
- 원본 쪽 fs의 `writeFile`·`rename`·`unlink`·`mkdir`·`rmdir`이 원본 경로로 한 번도 불리지 않는다(감시용 fs 래퍼).
- 빈 폴더는 만들지 않는다.
- `check`가 세 번째 파일에서 던지면 그 뒤로 아무것도 쓰지 않는다.
- `SyncEngine.importFrom` 중 `interruptLong()` → `LongJobInterruptedError`, `fullRescan`을 부르지 않는다(가져온 일부는 작업 공간에 있다).
- `SyncEngine.importFrom`: 가져온 파일이 `fullRescan`으로 저장소에 암호화되어 쓰인다(헤더 프로젝트·버전, 경로는 `encryptPath`). `dispose()` 뒤에 부르면 거부된다.
- (Linux만) 심볼릭 링크 파일·폴더는 `skipped`, 따라가지 않는다.

`drafts.test.ts`·`vault.test.ts`: v1 레코드 + 링에 v1 없음 + `destroyedVersions [1]` → 레코드 파일이 지워지고 `discarded 1`, `kept 0`. `destroyedVersions` 없이 → 지금처럼 `kept 1`. 링에 v1이 있으면 `destroyedVersions [1]`이어도 복원.

Run: `pnpm --filter @sbuild/sync exec vitest run` → FAIL.

- [ ] **Step 2: 구현 → 통과, export 추가**

Run: `pnpm --filter @sbuild/sync exec vitest run`, `pnpm typecheck` → PASS.

- [ ] **Step 3: 커밋, PR, 리뷰, 병합**

```bash
git commit -m "feat(sync): 저장소 재암호화, 기존 코드 가져오기, 파기된 키 버전의 임시본·보관소 레코드 정리"
```

---

## Task 3: 프로토콜·작업 공간 확장

**Files:**
- Modify: `packages/ext-protocol/src/index.ts`, `packages/ext-protocol/test/`(인코더 시험이 있으면)
- Modify: `packages/ext-workspace/src/session.ts`, `packages/ext-workspace/src/extension.ts`, `packages/ext-workspace/package.json`(0.3.0)
- Modify: `packages/ext-workspace/test/session.test.ts`

**Interfaces:**

```ts
// ext-protocol
WS.rekey = 'sbuild.ws.rekey';             // () => RekeyResult
WS.importCode = 'sbuild.ws.importCode';   // () => ImportCodeResult
export const IMPORT_ROOT = '/import';
export interface RekeyResult {
  version: number; rewritten: number; current: number;
  unavailable: number; unavailableVersions: number[];
  newer: number; changed: number;
  failed: number; missingVersions: number[]; skipped: number;
}
export type ImportCodeResult =
  | { ok: true; files: number; bytes: number; ignored: number; skipped: number; issues: number }
  | { ok: false; reason: 'no-session' | 'no-source' | 'not-empty' | 'too-large' | 'failed' };
export interface StartMeta { …; /** 서버가 410 KEY_DESTROYED로 답한 버전. 그 버전의 임시본·보관소 레코드를 지운다. */ destroyedVersions: number[] }
export interface StartResult {
  …; drafts: { restored; copies; kept; discarded: number }; ignored: { restored; kept; discarded: number };
}
encodeStartArgs({ …, destroyedVersions })

// ext-workspace session.ts
/** 문서 변경 이벤트에서 깨끗한 해시를 어떻게 다룰지. */
export function cleanNoteOnChange(e: { contentChanges: number; isDirty: boolean }): 'note' | 'verify-disk' | 'skip';
WorkspaceController.rekey(): Promise<RekeyResult>;
WorkspaceController.importCode(): Promise<ImportCodeResult>;
```

**규칙:**
- `takeStartArgs`: `destroyedVersions`는 uint32 배열(중복 허용하지 않음, 최대 1000개). 아니면 `TypeError`(키는 지금처럼 지운다).
- 시작: `restoreVault({ destroyedVersions })`, `drafts.restore({ destroyedVersions })`. `StartResult`에 `discarded`. 작업 공간 쪽 알림: 지운 것이 있으면 "SchrodingerBuild: 서버가 파기한 키로 암호화된 임시본 N개·보관한 무시 파일 M개를 지웠습니다(복구할 수 없습니다)." 한 번.
- `EngineLike`에 `rekeyRepo`·`importFrom`·`interruptLong`을 더한다. `Session`이 받는 `StoppableEngine`(`Pick<…, 'fullRescan' | 'stopped' | 'idle' | 'dispose'>`)에도 `interruptLong`을 더하고, 기존 시험의 가짜 엔진들을 같은 PR에서 맞춘다.
- `Session.stop`(`run()`)은 `fullRescan` 전에 `engine.interruptLong()`을 부른다(Global Constraints). 잠금(`lock`)도 `Session.stop`을 거치므로 같다.
- `rekey()`·`importCode()`는 **`serial` 밖에서** 돈다(Global Constraints). 호출 시점의 `this.session`을 잡고, 잠겼거나 세션이 없으면 거부한다. 그 뒤의 순서는 엔진의 `runExclusive`가 정한다. 세션이 그사이 멈추면 엔진이 `LongJobInterruptedError` 또는 `Stopped`로 끊고, 컨트롤러는 그 오류를 그대로 던진다(`rekey`) 또는 `failed`로 돌려준다(`importCode`).
- `rekey()`: 세션이 없거나 잠겼으면 `Error('no editing session')`. `engine.rekeyRepo()`의 결과를 `RekeyResult`로 그대로 돌려준다(평문 없음). 완료 알림은 UI가 띄우므로 여기서는 띄우지 않는다. 다시 쓰지 못한 파일은 엔진의 기존 문제 보고(작업 공간 쪽 경고)로 보인다.
- `importCode()`:
  1. 세션 없음·잠김 → `{ ok: false, reason: 'no-session' }`. `IMPORT_ROOT`가 없으면 `no-source`.
  2. `engine.importFrom(importRoot)`. `ImportTargetNotEmptyError` → `not-empty`, `ImportTooLargeError` → `too-large`, 그 밖(멈춤 포함) → `failed`.
  3. 성공하면 `{ ok: true, …개수, issues: reporter.count }`.
  - 경로(`IMPORT_ROOT`)는 `ControllerDeps.importRoot`로 바꿀 수 있게 한다(시험용, 기존 `draftsRoot`처럼).
- `cleanNoteOnChange`: `isDirty`면 `skip`. 내용 변경이 0이면 `note`(B2 동작). 내용 변경이 있고 깨끗하면 `verify-disk`.
- `extension.ts`의 `trackCleanHashes`: `verify-disk`일 때 이벤트 시점의 `text`와 `doc.version`을 잡고, `doc.uri.fsPath`(작업 공간 안의 `file` 스킴만)를 `readFile`해 `sha256(디스크) === sha256(Buffer.from(text, 'utf8'))`이고 그때도 `!doc.isDirty && doc.version === 잡은 version`이면 `noteClean`. 읽기 실패는 무시한다. `notesCleanOnChange`는 지운다(B2에서 미룬 시험 재구성도 이 함수로 바꾸며 한다).
- `WS.rekey`·`WS.importCode`는 `guarded`로 등록(키 없음).

- [ ] **Step 1: 테스트 → 실패 확인**

- `takeStartArgs`: `destroyedVersions` 정상, 빠짐·음수·문자열·중복·1001개 → `TypeError`이고 키 뷰가 0으로 지워진다.
- 컨트롤러 시작: 가짜 엔진·임시 폴더로 파기 버전 레코드가 지워지고 `StartResult.drafts.discarded`·`ignored.discarded`가 맞고 알림이 한 번.
- `rekey()`: 엔진의 `rekeyRepo` 결과를 그대로 돌려준다. 세션 없음·잠김 → 거부.
- `rekey()`가 끝나지 않은 동안(가짜 엔진의 `rekeyRepo`가 대기) `saveDrafts`가 바로 처리되고, `stop()`이 엔진을 멈춰 `rekey()`가 거부된다(키는 `stop`이 지운다).
- `stop()`이 가짜 엔진에 `interruptLong` → `fullRescan` → `idle` → `dispose` 순서로 부른다(호출 순서 기록).
- `importCode()`: 성공(개수, `importFrom` 호출됨), `no-source`, `not-empty`, `too-large`, 세션 없음, 진행 중 `stop()` → `failed`. 진행 중에도 `saveDrafts`가 바로 처리된다.
- `cleanNoteOnChange`: `{0,false}` → note, `{2,false}` → verify-disk, `{0,true}`·`{2,true}` → skip.
- 기존 `STOP_DRAIN_TIMEOUT_MS` 시험 등은 그대로 통과.

Run: `pnpm --filter sbuild-workspace exec vitest run` → FAIL.

- [ ] **Step 2: 구현 → 통과, 버전 0.3.0**

Run: `pnpm --filter sbuild-workspace exec vitest run`, `pnpm --filter @sbuild/ext-protocol exec vitest run`, `pnpm typecheck`, `pnpm build` → PASS.

- [ ] **Step 3: 커밋, PR, 리뷰, 병합**

```bash
git commit -m "feat(ext-workspace): WS.rekey·WS.importCode, 파기된 버전 레코드 정리, 디스크로 확인한 깨끗한 해시 (0.3.0)"
```

---

## Task 4: UI 확장 — 재암호화 명령, 가져오기 명령, 파기된 버전 전달

**Files:**
- Create: `packages/ext-ui/src/rekey-rules.ts`(`vscode` 없음), `packages/ext-ui/test/rekey-rules.test.ts`
- Modify: `packages/ext-ui/src/container.ts`, `packages/ext-ui/src/state-keys.ts`, `packages/ext-ui/src/local-window.ts`, `packages/ext-ui/src/container-window.ts`, `packages/ext-ui/src/extension.ts`, `packages/ext-ui/src/keys.ts`, `packages/ext-ui/src/repo.ts`, `packages/ext-ui/src/prompts.ts`, `packages/ext-ui/src/prompt-ids.ts`, `packages/ext-ui/src/dev-queue.ts`, `packages/ext-ui/src/dev-harness.ts`(`Prompter`에 `pickFolder`가 생기므로 하네스의 대본 `prompter`도 이 작업에서 맞춘다), `packages/ext-ui/package.json`
- Modify: `packages/ext-ui/test/container.test.ts`, `packages/ext-ui/test/keys.test.ts`, `packages/ext-ui/test/repo.test.ts`(있으면), `packages/ext-ui/test/state-keys.test.ts`(있으면), `packages/ext-ui/test/dev-queue.test.ts`, 알림 ID 목록 시험

**Interfaces:**

```ts
// rekey-rules.ts
export type RekeyVerdict = 'complete' | 'incomplete';
export function rekeyVerdict(r: RekeyResult, p: { leaseVersion: number; destroyed: ReadonlySet<number> }): RekeyVerdict;

// container.ts
export class ImportPathError extends Error { constructor(readonly code: 'unsafe' | 'relative' | 'overlap') }
/** 절대 경로, checkMountPaths와 같은 문자 규칙, 클론과 같거나 서로 포함하지 않음(대소문자·구분자 무시 비교). */
export function checkImportSource(p: { source: string; repoPath: string }): void;
runArgs({ …, importPath?: string })   // 있으면 --mount type=bind,source=<importPath>,target=/import,readonly

// state-keys.ts
ActiveRecord.importPending?: true

// keys.ts
/** 서버의 파기 답: 410이고 코드가 KEY_DESTROYED. 프록시의 410 등은 아니다. */
export function isDestroyedAnswer(err: unknown): boolean;

// repo.ts
/** `git status -b --porcelain=v1`(네트워크 없음)의 첫 줄에서 upstream보다 뒤처진 커밋 수. upstream이 없거나 읽지 못하면 undefined. */
export async function commitsBehindUpstream(root: string): Promise<number | undefined>;
export function parseBehind(statusFirstLine: string): number | undefined;

// prompts.ts
Prompter.pickFolder(id: PickFolderId, options: { title: string; openLabel: string }): Thenable<string | undefined>;  // 절대 경로
```

**재암호화(`ContainerWindow.rekey()`, 명령 `sbuild.rekey`):**
1. 로컬 창이면 `rekeyNotHere`(info, "편집 중인 컨테이너 창에서 실행하세요"). 컨테이너 창에서 작업 공간 동기화가 아직 시작되지 않았으면(`WS.start` 전) `rekeyNotReady`(info). 이미 실행 중이면 무시.
2. 모달 `rekeyConfirm`(warn). 문구는 `rekeyRequired`에 따라 둘:
   - 참: "저장소의 모든 파일을 새 키로 다시 씁니다. 먼저 호스트에서 git pull로 최신 상태를 받고, 끝날 때까지 git 명령을 실행하지 마세요. 끝나면 커밋하고 push해야 다른 멤버에게 반영됩니다."
   - 거짓: "재암호화가 필요한 상태는 아닙니다. 병합 등으로 옛 키의 파일이 남았다면 다시 씁니다. (나머지 같음)"
   - 호스트 클론이 upstream보다 뒤처졌으면(`commitsBehindUpstream > 0`) 문구 앞에 "이 클론은 upstream보다 N개 커밋 뒤처져 있습니다. 먼저 git pull 하세요."를 붙인다. 버튼 `진행`. 아니면 끝.
3. `acquireRekeyLease`. 409 `REKEY_IN_PROGRESS` → `rekeyInProgress`(warn, "다른 멤버가 재암호화 중입니다. 끝난 뒤 git pull 하세요."). 401 → `end(reasonFor401)`. 그 밖 → `rekeyFailed`.
4. 점유의 `activeVersion`이 창의 `activeVersion`보다 크면 `rotate()`를 기다린다. 지금의 `rotate()`는 교체 중(`rotating`)이면 바로 돌아오므로, 진행 중인 교체의 promise(`rotation`)를 두고 교체 중이면 그것을 돌려주게 바꾼다(하트비트 쪽 `void this.rotate()`는 그대로). 기다린 뒤에도 창의 버전이 작으면(그 교체가 점유 전에 서버 키를 읽은 경우) `rotate()`를 한 번 더 기다린다. 그래도 다르면 점유를 풀고 `rekeyFailed`.
5. 진행 알림(`withProgress`, "재암호화 중") 안에서 `WS.rekey`. 기다리는 동안 10분마다 `acquireRekeyLease`로 점유를 갱신한다(실패는 기록만). 로그 `rekey rewritten=N current=M unavailable=U newer=W changed=C failed=F skipped=S version=V`.
6. `rekeyVerdict`:
   - `complete` → `completeRekey(token, result.version)`. 성공 → `rekeyRequired = false`, 상태 갱신, `rekeyDone`(info, "파일 N개를 새 키로 다시 썼습니다. 호스트에서 커밋하고 push하세요." + 파기된 버전 파일이 있으면 "파기된 키의 파일 U개는 다시 쓸 수 없어 그대로 두었습니다"). 409 `REKEY_STALE` → `rekeyStale`(키가 다시 바뀜, 다시 실행). 409 `REKEY_LEASE_REQUIRED` → `rekeyLeaseLost`. 로그 `rekey complete: ok|<code>`.
   - `incomplete` → `rekeyIncomplete`(warn, 개수만. `changed > 0`이면 "재암호화 중 저장소가 바뀌었습니다. git 작업이 끝난 뒤 다시 실행하세요", 그 밖에는 "작업 공간 알림을 확인하세요").
7. `complete` 성공 말고는 모두 `releaseRekeyLease`(실패는 무시, 점유는 30분 뒤 만료). 세션이 끝나면(`ending`) 결과를 무시하고 점유는 세션 폐기로 살아 있지 않게 된다.
- 상태 표시줄: `rekeyRequired`면 `status.command = 'sbuild.rekey'`, 툴팁 "SchrodingerBuild: 저장소 재암호화". 아니면 지금처럼 `sbuild.stopEditing`. 그 동안 편집 종료는 명령 팔레트의 "편집 종료"로 한다(Task 6에서 `docs/extension.md`에 적는다).
- 파기된 버전 추적: `fetchVersions`가 `isDestroyedAnswer`인 버전을 `destroyed`로도 돌려준다(`unavailable`에도 그대로 들어간다). 창은 `destroyed` 집합을 계속 모은다(시작·핑의 키 요청 모두).

**파기된 버전 전달:** `sendInitialKeys`가 `encodeStartArgs`에 `destroyedVersions: extra.destroyed`를 넣는다. 로그의 `drafts=`·`ignored=`에 `discarded`를 더한다(`drafts=r/c/k/d`, `ignored=r/k/d`).

**가져오기(로컬 창 명령 `sbuild.importCode`):**
1. 로컬 폴더 하나가 열려 있지 않으면 `noLocalFolder`.
2. `readSbuildConfig(root)`의 `projectId`가 없으면 `importNotConnected`(error, 버튼 `연결` → `sbuild.connect`).
3. 클론 폴더에 `.git` 말고 항목이 있으면 `importRepoNotEmpty`(error, "가져오기는 비어 있는 새 저장소에만 할 수 있습니다").
4. `pickFolder('importSource', { title: '가져올 기존 코드 폴더', openLabel: '가져오기' })`. 취소면 끝.
5. `checkImportSource`. 실패 → `importSourceInvalid`(code별 문구. 경로는 문구에 넣지 않는다). 폴더가 아니면 같은 알림.
6. 모달 `importConfirm`(info): "원본 폴더는 읽기만 하고 바꾸지 않습니다. Git 이력과 .gitignore 대상은 가져오지 않습니다. 원본 정리는 직접 하세요." 버튼 `가져오기`.
7. `startEditingOnce(ctx, { importPath })`. 기존 흐름 그대로(토큰, yml, 이미지, Docker). `runArgs`에 `importPath`, `ActiveRecord`에 `importPending: true`. `startEditing`의 중복 방지 플래그를 같이 쓴다. `importPath`가 있으면 `docker run` 실패 때 stderr를 기록하지 않고 `docker run exited N`만 남긴다(Global Constraints).
- 원본 경로는 `globalState`·로그에 남기지 않는다(로그는 `import source chosen`만). Docker 메타데이터(`docker inspect`의 `Mounts`)에는 남는다. Task 6에서 설계 9장에 적는다.

**가져오기(컨테이너 창):** `run()`의 `startLoops()` 다음에, `record.importPending`이면 `run()`이 기다리지 않는 별도 흐름으로:
1. `globalState`의 기록에서 `importPending`을 먼저 지운다(한 번만 부른다).
2. `WS.importCode`(시간 상한 없음, 진행 알림 "기존 코드 가져오는 중"). 그동안 상태 확인·핑·저장소 감시는 그대로 돈다.
3. 세션이 끝났으면(`ending`) 결과를 무시한다. 아니면 로그 `import files=N bytes=B ignored=I skipped=S issues=K` 또는 `import failed: <reason>`.
4. 알림: `importDone`(info, "파일 N개를 암호화해 가져왔습니다. 무시 대상 I개와 링크 등 S개는 가져오지 않았습니다. 호스트에서 커밋하고 push하세요." + `issues > 0`이면 "저장소에 쓰지 못한 파일이 있습니다. 작업 공간 알림을 확인하세요(세션이 끝나면 사라집니다)"), `importNotEmpty`, `importTooLarge`(1 GiB·10만 개 상한), `importFailed`.

**알림 ID 추가:** `rekeyNotHere`, `rekeyNotReady`, `rekeyConfirm`, `rekeyInProgress`, `rekeyStale`, `rekeyLeaseLost`, `rekeyIncomplete`, `rekeyDone`, `rekeyFailed`, `importNotConnected`, `importRepoNotEmpty`, `importSourceInvalid`, `importConfirm`, `importDone`, `importNotEmpty`, `importTooLarge`, `importFailed`. 버튼 `rekeyConfirm.proceed`, `importConfirm.import`, `importNotConnected.connect`. 폴더 고르기 ID `importSource`.

**개발 큐:** `pickFolder` 답(`{ id: 'importSource', path }`, 절대 경로만)과 새 모달 기본 답. 파서 시험을 더한다.

**package.json:** 명령 `sbuild.rekey`("SchrodingerBuild: 저장소 재암호화"), `sbuild.importCode`("SchrodingerBuild: 기존 코드 가져오기").

- [ ] **Step 1: 테스트 → 실패 확인**

- `rekeyVerdict`: 완료(실패 0, 미사용 0), 실패 1 → 미완료, 키 없음 → 미완료, `newer 1` → 미완료, `changed 1` → 미완료, `unavailableVersions [1]` + `destroyed {1}` → 완료, `destroyed {}` → 미완료, `version ≠ leaseVersion` → 미완료.
- `isDestroyedAnswer`: `ApiError(410, 'KEY_DESTROYED')` → 참, `ApiError(410, 'HTTP_410')`·`ApiError(404, 'KEY_NOT_FOUND')`·`NetworkError` → 거짓.
- `parseBehind`: `## master...origin/master [behind 3]` → 3, `[ahead 1, behind 2]` → 2, `[ahead 1]`·`## master...origin/master` → 0, `## master`(upstream 없음)·`## HEAD (no branch)` → undefined.
- `runArgs`: `importPath` 없으면 지금과 같은 배열(기존 시험 그대로), 있으면 `/import` 읽기 전용 마운트 하나가 더해진다. `importPath`에 쉼표·따옴표·제어 문자 → `UnsupportedDataPathError` 또는 `ImportPathError('unsafe')`.
- `checkImportSource`: 상대 경로 → `relative`, 클론과 같음·클론 안·클론을 포함 → `overlap`(대소문자·`\`/`/` 차이 포함), 정상.
- `parseActiveRecord`: `importPending: true` 유지, 다른 값은 버린다.
- `docker run` 실패 로그를 만드는 부분을 순수 함수(`dockerRunFailureLog({ code, stderr, custom, importing })`)로 빼서, `importing`이나 `custom`이면 stderr가 들어가지 않음을 시험한다.
- 알림 ID·버튼 목록, 개발 큐 `pickFolder` 파서(상대 경로 거부).

Run: `pnpm --filter sbuild-ui exec vitest run` → FAIL.

- [ ] **Step 2: 구현 → 통과**

Run: `pnpm --filter sbuild-ui exec vitest run`, `pnpm typecheck`, `pnpm build` → PASS. `pnpm --filter sbuild-ui package`로 만든 기본 빌드에 `SBUILD_DEV_SCRIPT`·`devEndSession`이 0건인지 확인한다(B2와 같음).

- [ ] **Step 3: 커밋, PR, 리뷰, 병합**

```bash
git commit -m "feat(ext-ui): 저장소 재암호화·기존 코드 가져오기 명령, 파기된 키 버전 전달"
```

---

## Task 5: Linux에서 win32가 건너뛰는 시험 실행

**Files:**
- Create: `scripts/test-linux.mjs`
- Modify: `README.md`/`README.ko.md`의 개발 절(있으면) 또는 `scripts/e2e/README.md`에 한 줄

**규칙:**
- `docker run --rm`으로 `node:22-bookworm`을 띄운다(로컬에 없으면 `docker pull` 한 번. 프록시는 `SBUILD_BUILD_PROXY`를 B2의 `onprem.mjs`처럼 전달).
- 저장소를 읽기 전용(`/src:ro`)으로 마운트하고, 컨테이너 안에서 `node_modules`·`dist`·`resources`·`.git`을 빼고 `/w`로 복사한 뒤 `corepack enable && pnpm install --frozen-lockfile`.
- `pnpm --filter @sbuild/sync --filter sbuild-workspace exec vitest run`을 돌리고, 종료 코드와 Vitest 요약(통과·건너뜀 수)만 출력한다.
- 호스트에 아무것도 쓰지 않는다(이름 있는 볼륨도 만들지 않는다).
- 기대: 두 패키지 모두 건너뜀 0(win32 전용 `skipIf` 시험이 돈다). B4의 CI가 이 스크립트를 그대로 쓴다.

- [ ] **Step 1: 스크립트 작성, 실행**

Run: `node scripts/test-linux.mjs` → sync·ext-workspace 통과, 건너뜀 0. 결과를 PR 본문에 적는다. 이 단계에서 Linux에서만 실패하는 시험이 나오면 원인을 고치고 같은 PR에 넣는다.

- [ ] **Step 2: 커밋, PR, 리뷰, 병합**

```bash
git commit -m "test: Linux 컨테이너에서 symlink 시험을 돌리는 scripts/test-linux.mjs"
```

---

## Task 6: 끝까지 도는 실측, 보고서, 문서

**Files:**
- Modify: `packages/ext-ui/src/dev-queue.ts`, `packages/ext-ui/src/dev-harness.ts`, `packages/ext-ui/test/dev-queue.test.ts`
- Modify: `scripts/e2e/onprem.mjs`, `scripts/e2e/README.md`
- Create: `docs/superpowers/reports/2026-11-0X-m2b3-e2e.md`(측정 끝난 날짜)
- Modify: 설계, `docs/extension.md`, README.md / README.ko.md(문서 링크)

### Step 1: 하네스·스크립트 추가

지금 하네스에 있는 것과 없는 것(코드에서 확인): `command`는 `waitFor`의 조건(명령이 등록됐는지)으로만 있고 실행 단계는 없다. 파일 해시는 `hashWorkspace { paths }`와 조건 `fileSha256`으로 잰다(`fileHash` 단계는 없다). `docState`는 이미 열린 편집기만 보고 파일을 열지 않는다. `ScanValue`는 `'canary' | 'session'`뿐이다. 조건 `fileMatchesCanary`는 `path`만 받는다.

하네스 단계(개발 빌드만):
- `command { id: 'sbuild.rekey' | 'sbuild.importCode' }`: 명령을 실행하고 끝날 때까지 기다린다(모달·폴더 답은 큐의 기본 답 또는 단계의 `answers`).
- `repoVersions`(컨테이너 창): 호스트 클론에서 `git ls-files -z --cached --others --exclude-standard`로 경로를 얻고 각 파일의 헤더를 읽는다. 남기는 값: `files`, 버전별 파일 수, `otherProject`(헤더 프로젝트 ≠ 이 창의 프로젝트), `unreadable`(헤더를 못 읽음), `plainNames`(경로의 어느 조각이든 `^[a-z2-7]{27,255}$`가 아닌 파일 수 — 암호화된 이름은 소문자 base32, 최소 17바이트라서). 이름은 남기지 않는다.
- 조건 `fileMatchesCanary { dir }`(B2에서 넘어온 형식): `canaryWrite {dir}`이 만든 파일(이름은 `SecretStorage`의 canary 이름)을 가리킨다. `path`와 둘 중 하나만.
- `treeDigest { root: 'importSource' | 'workspace'; exclude?: string[] }`: (상대 경로, 크기, sha256) 목록을 정렬한 sha256과 파일 수만 남긴다. 상대 경로는 구분자를 `/`로 맞춘 NFC 문자열이고, UTF-8 바이트 순서로 정렬한다(호스트 Windows와 컨테이너의 값이 같아야 한다). 일반 파일만 세고 심볼릭 링크는 따라가지 않는다. `importSource`는 큐 최상위 설정 `importSource`(절대 경로, 로그에 남기지 않음)를 호스트에서 읽고, `workspace`는 컨테이너 창의 `/workspace`를 `vscode.workspace.fs`로 읽는다. `exclude`는 안전한 상대 경로이며 그 경로와 그 아래를 뺀다.
- `openFile { path }`: 작업 공간 파일을 편집하지 않고 연다(`openTextDocument` + `showTextDocument`). `open`·`dirty`를 남긴다.
- 조건 `docMatchesDisk { path }`: 그 파일이 열려 있고 깨끗하며 버퍼 sha256 = 디스크 sha256(`waitFor`용, R8).
- `ScanValue`에 `'importSource'`를 더한다: 큐의 `importSource` 경로 문자열(`\`·`/` 두 형태)을 찾는다.
- 큐의 `pickFolder` 기본 답은 `importSource`다.
- 각 단계의 파서 시험을 `dev-queue.test.ts`에 더한다.

`onprem.mjs`:
- `admin rotate [--project <name>]`(`POST /admin/projects/:id/keys/rotate`), `admin destroy <version> [--project <name>]`(`POST /admin/projects/:id/keys/:version/destroy`). 응답의 버전·`at=ms`를 찍는다. `--project`가 없으면 기본 프로젝트(`accounts.json`의 `projectId`).
- `admin create-project <name>`: 새 프로젝트를 만들고 dev1·dev2를 넣고 `accounts.json`의 `projects.<name>`에 ID를 적는다.
- `admin audit <action> [--project <name>] [--since <ms>]`: 감사 조회 HTTP 경로가 없으므로 `docker compose exec -T postgres psql`로 `audit_log`를 읽는다. 찍는 값은 행마다 `at`(ms)·`result`·`detail`의 정해진 키(`version`·`rekeyRequired`)뿐이다(사용자 ID·IP는 찍지 않는다).
- `lease <account> <acquire|release>`: `acquire`는 그 계정으로 로그인해 새 클론 ID로 편집 세션을 받고 점유를 얻는다(토큰은 `accounts.json`의 `leaseTokens.<account>`에 두고 출력하지 않는다. 발급 응답의 DEK·이름용 키는 받자마자 0으로 채워 버리고 파일·출력에 남기지 않는다). `release`는 점유를 풀고 `DELETE /edit-sessions/current`로 세션을 끝낸 뒤 토큰을 지운다. `down`도 남은 토큰을 지운다. HTTP 상태와 코드만 찍는다.
- `heartbeat <account>`: 위 토큰으로 `rekeyRequired`·`activeVersion`만 찍는다.
- 사용법 문구와 README 갱신.

### Step 2: 측정 (Cursor)

B2와 같이 온프레미스 compose(`node scripts/e2e/onprem.mjs up`)와 격리 프로필에서 한다. 기대와 다르면 원인을 찾아 고치고, 고친 뒤 같은 측정과 영향받는 앞 측정을 다시 한다. 고칠 수 없으면 실패로 기록하고 요청자에게 보고한다. 값은 로그에서 읽은 것만 적고, 재지 못한 것은 "NOT MEASURED"로 적는다.

| ID | 설계 | 절차 | 통과 기준 |
|---|---|---|---|
| R1 | 3.8, 11.11 재암호화 | 클론 A(dev1)에서 파일 10개 이상(하위 폴더 포함) 저장·커밋·push → `hashWorkspace`(그 파일들) → `admin remove-member dev2`(키 교체) → 상태 표시줄 → `command sbuild.rekey` → 호스트에서 커밋·push → 클론 B(dev1, 다른 폴더)에서 pull 뒤 편집 시작 → `hashWorkspace`(같은 경로) | 교체 뒤 `repoVersions`가 옛 버전만, 상태에 "재암호화 필요". 재암호화 뒤 로그 `failed=0 newer=0 changed=0`, `repoVersions`가 새 버전만(`plainNames=0`), `rekey complete: ok`, `heartbeat`의 `rekeyRequired=false`. `admin audit rekey.lease`·`admin audit rekey.complete`가 그 시각 뒤 ok 1건씩. 클론 B의 `combined`가 클론 A와 같고 충돌 사본 0 |
| R2 | D7 동시 실행 | dev2를 다시 넣는다(`admin add-member dev2`) → `admin rotate` → `lease dev2 acquire` → 클론 A에서 `command sbuild.rekey` → `lease dev2 release` → 다시 `command sbuild.rekey` | 첫 실행은 `rekeyInProgress`, `repoVersions` 변화 없음. 해제 뒤 완료 |
| R3 | 3.8 완료 거부 | `admin rotate` → 클론 A의 호스트 저장소 루트에 측정용 평문 파일 `plain.txt`를 둔다 → `command sbuild.rekey` → `plain.txt`를 지우고 다시 `command sbuild.rekey` | 첫 실행은 `failed≥1`, `rekeyIncomplete`, `admin audit rekey.complete --since <첫 실행 시각>` 0건, `heartbeat`의 `rekeyRequired=true`, 점유 해제(`lease dev2 acquire`가 200, 바로 `release`). 두 번째는 완료 |
| R4 | 3.7, 11.11 가져오기 | 호스트에 측정용 원본(파일 20개 이상, 하위 폴더, `.gitignore`의 `.env`와 `build/`, `.git` 폴더, 1 KiB 이상 파일 포함) → `treeDigest importSource`(전체)와 `treeDigest importSource exclude [.git, .env, build]` → `admin create-project imp` → 빈 bare + 빈 클론 C, `connect` → `command sbuild.importCode` → 커밋·push → 다른 클론 D에서 편집 시작 → `treeDigest workspace` → 마지막에 `treeDigest importSource`(전체) 다시 | 로그 `import files=` = 기대 수, `ignored=2`. 클론 C의 `repoVersions`: `files` = 기대 수, `plainNames=0`, `unreadable=0`, `otherProject=0`. 클론 D의 `treeDigest workspace` = 원본의 `exclude` 결과(수와 digest 모두). 원본 전체 digest 전후 같음. `docker inspect`의 `/import` 마운트가 `RW=false` |
| R5 | 가져오기 거부 | 비어 있지 않은 클론에서 `command sbuild.importCode` | `importRepoNotEmpty`, 컨테이너 없음 |
| R6 | 파기된 버전 정리 | `admin create-project r6` → 빈 bare + 빈 클론 E, `connect` → 편집 시작 → 내용 있는 제목 없는 편집기(canary)로 `stopEditing` → `hostFiles drafts`(1건 v1) → `admin rotate --project r6`(v2) → `admin destroy 1 --project r6` → 재시작 | 재시작 로그 `drafts=0/0/0/1`, `hostFiles drafts` 0건, 작업 공간 쪽 파기 알림 한 번. 보관소 쪽은 Task 2·3의 단위 시험으로 대신한다(보고서에 적는다) |
| R7 | B2 N5 재측정 | `editUnsaved` 직후 `endNow expired` → 재시작 | 원래 파일 해시 = 편집 내용, `conflictCopies kind=draft` 0건 |
| R8 | 디스크 변경 뒤 깨끗한 해시 | `openFile`(깨끗한 채로 연다) → `writeFile`로 디스크 내용을 바꾼다 → `waitFor docMatchesDisk` → `editUnsaved` → `endNow expired` → 재시작 | `writeFile` 뒤 `docState`의 `bufferSha256 = diskSha256`, `dirty=false`. 재시작 뒤 원래 파일 해시 = 편집 내용(사본 아님), `conflictCopies kind=draft` 0건 |
| R9 | 누출(부분) | R1–R8 뒤 `secretScan`: 값 `canary`·`importSource`, 대상 `path`(호스트 drafts·ignored, 클론 A·B·C·D, SchrodingerBuild 출력 채널 로그 파일 — `secretScan`은 대상별 개수만 내므로 따로 둔다, 측정 원본은 제외), `git`(bare 둘), `profile`(`logs`, `User/globalStorage`, `User/workspaceStorage`) | canary 0건. SchrodingerBuild 출력 채널 로그(`profile logs` 안의 이 확장 로그 파일)에 `importSource` 경로 문자열 0건. 다른 확장(컨테이너 연결 확장 등)의 로그에서 나오면 실패가 아니라 9장의 "Docker 메타데이터에 남음"으로 분류하고 위치와 개수를 보고서에 적는다 |

주: R6는 저장소 파일이 없는 새 프로젝트에서 한다(v1으로 쓴 저장소 파일도 파기 뒤 읽을 수 없게 되기 때문). 파기는 활성 버전이 아니어야 하므로 반드시 `rotate` 뒤에 한다. 보고서에 각 단계의 `hostFiles` 버전을 그대로 적는다.

### Step 3: 측정 (VS Code)

`code.cmd` 격리 프로필로 R1(재암호화)과 R4(가져오기). `WS.rekey`·`WS.importCode`의 결과가 VS Code에서도 개수로 오는지 로그로 확인한다.

### Step 4: 보고서와 문서

- 보고서: B2 보고서와 같은 형식. H1 다음 줄에 "실패 항목: …"을 먼저 적는다. 각 측정의 값, 고친 것, NOT MEASURED, Linux 시험 결과(Task 5)를 적는다. canary 값은 쓰지 않는다(CONTENT-CANARY / NAME-CANARY로만).
- 설계 갱신:
  - 3.7(컨테이너 안 가져오기, 읽기 전용 `/import`, 비어 있는 대상, 1 GiB·10만 개 상한, 무시 대상은 보관소에도 넣지 않음, 한 번만 부름, 상태 확인·핑과 함께 돌고 세션 직렬 큐를 막지 않음, `info/exclude`·`ignorecase`는 적용하지 않음, 원본 symlink는 건너뜀)
  - 3.8(작업 공간 tmpfs 사본을 다시 쓰는 대신 저장소 파일을 복호화·재암호화한다는 방식 변경과 그 이유 — 작업 공간을 건드리지 않아 편집 중인 내용과 충돌하지 않고, 작업 공간에 없는 파일(무시 규칙이 바뀐 파일 등)도 다시 쓴다. 점유 30분·작업 중 10분마다 갱신, 플래그가 거짓이어도 점유를 얻어 옛 버전 파일을 다시 쓸 수 있음, 완료는 파일을 다 쓴 뒤, "완료"는 서버 플래그를 내리는 것일 뿐 저장소 반영은 사용자의 커밋·push라는 의미, upstream 뒤처짐 경고와 "끝날 때까지 git 명령 금지", 새 버전 파일은 내리지 않음(`newer`), 쓰는 사이 바뀐 파일은 덮지 않음(`changed`), 파기된 버전 파일은 완료를 막지 않음 — 설계자 판단, `REKEY_STALE`·`REKEY_LEASE_REQUIRED` 처리)
  - API 표(편집 세션 `rekey-lease` POST·DELETE 추가, 편집 세션의 `rekey-complete`는 점유 필요, 사용자 경로 `rekey-complete`는 살아 있는 점유가 있으면 409 — "기존과 같은 처리" 문구 갱신)
  - 세션 종료 때 긴 작업을 먼저 끊는다는 점(`interruptLong`)과 끊긴 가져오기는 일부만 들어간다는 점
  - 7장·7.1(파기된 버전 레코드는 지움. 파기 판단은 410 + `KEY_DESTROYED`만이고 404 등은 지우지 않음 — 설계자 판단. 한계: 크기 상한을 넘는 레코드와 보관소가 꺼진 경우는 지우지 않고 남음)
  - 9장(가져오기 원본 경로가 Docker 메타데이터에 남음. UI 로그에는 남기지 않고, 가져오기 때 `docker run` 실패 stderr도 기록하지 않음)
  - 11장 11번의 B3 측정 위치, 13장(새 설계자 판단: 파기된 버전 파일과 완료, 404 레코드 보존, 플래그가 거짓일 때의 점유)
- `docs/extension.md`: 두 명령, 재암호화 순서(pull → 재암호화 → 커밋·push, 그동안 git 명령 금지), 재암호화가 필요할 때 상태 표시줄이 재암호화 명령으로 바뀌고 편집 종료는 명령 팔레트로 한다는 점, 가져오기 조건과 상한, 가져오기 중 쓰지 못한 파일 알림은 세션이 끝나면 사라진다는 점, 가져오기 뒤 저장소 반영 단계(`fullRescan`)는 끊을 수 없어 그 사이 종료하면 B2와 같이 6초 상한 뒤의 저장이 남지 않을 수 있다는 점, 긴 작업 직전에 키 전달이 걸리면 잠길 수 있다는 점, 파기된 버전 레코드 정리, 알려진 한계에서 "열린 깨끗한 파일의 디스크 변경"을 R8 결과로 갱신
- `scripts/e2e/README.md`: 새 단계와 `onprem.mjs` 명령

### Step 5: 정리

- 하네스 `cleanup`으로 `SecretStorage`의 canary를 지운 뒤 프로필 폴더를 지운다.
- `node scripts/e2e/onprem.mjs down`, 측정 폴더 삭제(절대 경로로), 측정이 만든 호스트 데이터 폴더 `%LOCALAPPDATA%\SchrodingerBuild\{drafts,ignored}\<측정 프로젝트 ID>`(두 프로젝트) 삭제(절대 경로, 측정 프로젝트 ID 아래만).
- `sbuild-<kind>-bin`·`sbuild-<kind>-ext` 볼륨은 지우지 않는다(요청자 결정: 남김).
- `git status --short --ignored`로 남은 것이 없는지 확인한다.

### Step 6: 리뷰·전체 스위트·PR·병합

---

## M2-B4 예고

- VSIX 릴리스 CI(`scripts/test-linux.mjs`를 CI에서도 실행), 누출 검사 도구의 저장소 이전
- 누출 전체 재실측(11장 9번): Cursor 컨테이너 안 git 바깥 연결과 B1에서 넘어온 평문 위치 후보 판정, 수용 예외 위치 운영 문서
- 오프라인 미러 운영 문서
- VS Code `imageConfigs`, 서버 import 순환 정리
- M2 최종 온프레미스 실측(11장 13번)과 M2 완료 판정
