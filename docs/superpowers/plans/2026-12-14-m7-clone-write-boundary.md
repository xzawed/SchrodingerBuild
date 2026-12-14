# M7 클론 쓰기 경계 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 개발 컨테이너가 호스트 클론을 읽기 전용으로 붙인다. 클론에 들어가는 암호문은 컨테이너가 클론 밖의 보낼 곳(`/outbox`)에 쓰고, 호스트의 `sbuild-ui`가 형식을 확인한 뒤 직접 쓴다.

**Architecture:**
- **`@sbuild/ext-protocol`:** 반영 명령 `sbuild.ui.repo.apply`의 이름, 형식, 검사기. 암호화된 이름의 형식 확인(`isEncryptedName`)도 여기 둔다. 컨테이너와 호스트가 같은 함수를 쓴다.
- **`@sbuild/sync`:** 엔진의 저장소 쓰기가 모두 `RepoWriter`를 거친다. 기준 구현은 지금 동작에 기대 확인을 더한 직접 쓰기다. 결과에 따라 상태를 바꾸고, 결과가 `/repo`에 아직 보이지 않는 쓰기는 "확인되지 않은 쓰기"로 기억한다.
- **`sbuild-workspace`:** 호스트 반영 구현 `HostRepoWriter`. 암호문을 `/outbox/<항목 ID>`에 쓰고 명령을 부른 뒤, 결과가 `/repo`에 보일 때까지 기다린다.
- **`sbuild-ui`:** `RepoApplier`가 이름, 링크, 머리말, 기대 상태를 확인하고 자기 `.sbtmp-`로 복사한 뒤 이름을 바꾼다. 시작·끝·비정상 종료 뒤에 보낼 곳과 클론의 `.sbtmp-`를 정리한다. 마지막에 `/repo`를 읽기 전용으로 바꾸고, 띄운 뒤 `docker inspect`로 마운트를 확인한다.
- 판단은 `vscode`를 쓰지 않는 모듈(`repo.ts`, `repo-writer.ts`, `engine.ts`, `host-repo-writer.ts`, `repo-apply.ts`, `container.ts`)에 두고 시험한다. 편집기 연결(`container-window.ts`, `local-window.ts`, `end-session.ts`, 두 `extension.ts`)은 실측(Task 10)으로 잰다.

**Tech Stack:** Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, pnpm 작업 공간, esbuild, vsce, Docker Desktop(WSL2). 새 npm 의존성은 없다.

**Spec:** `docs/superpowers/specs/2026-12-14-m7-clone-write-boundary-design.md`(요청자 승인 2026-12-14). 근거는 그 문서의 절 번호로 단다. 작업과 설계의 대응:

| Task | 설계 | 무엇 |
|---|---|---|
| 1 | 7.1, 5.12 | 스파이크 S1–S4와 처리량 예측. 이 계획의 값을 실측으로 고친다 |
| 2 | 5.3, 5.4 이름 확인 | 프로토콜 |
| 3 | 5.2, 5.6 | 엔진 쓰기 경계와 결과 처리 |
| 4 | 5.5 | 확인되지 않은 쓰기 |
| 5 | 5.7 | 묶음. **Task 1의 결과가 요구할 때만 한다** |
| 6 | 5.4, 5.8 | 호스트 반영 모듈과 정리 함수 |
| 7 | 5.1 보낼 곳·겹침, 5.6, 5.8 | 호스트 연결. `/repo`는 아직 쓰기 가능 |
| 8 | 5.2 호스트 반영 구현, 5.5 | 작업 공간 확장의 호스트 반영 구현 |
| 9 | 5.1 읽기 전용·띄운 뒤 확인, 5.9, 5.11 | `/repo` 읽기 전용, 문서 |
| 10 | 7.2 | 실측 R1–R7과 보고서 |

## 계획에서 정한 값

설계가 **[구현자 재량]**(9장)이나 **[설계자 판단]**으로 둔 것이다. Grok의 의견을 받아 Claude가 정했다. 스파이크로 정할 값은 기본값을 적고, Task 1이 실측값으로 이 표를 고친다. Task 9에서 설계의 해당 절에 `**[M7 구현]**` 문단으로 옮긴다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 명령 한 번의 연산 수 | `MAX_REPO_OPS = 256` | 설계 5.3 기본값. S1에서 256개 묶음의 왕복 p95가 52–56 ms라 그대로 둔다(보고서 S1) |
| 명령 시간 상한 | `REPO_APPLY_TIMEOUT_MS = 30_000` | M4 `GIT_HOST_TIMEOUT_MS`와 같다(설계 5.5) |
| 보이기 기다림 | 상한 `VISIBLE_WAIT_MS = 250`, 간격 `VISIBLE_POLL_MS = 25` | S2에서 호스트 변경이 컨테이너에 보이기까지 p99 5.1 ms 이하였고, 편집기 안에서 하나씩 부른 반영 2,500건은 모두 답을 받은 뒤 첫 읽기에서 보였다. Task 1의 규칙(p99의 두 배, 최소 250 ms)대로다(보고서 S2) |
| 확인되지 않은 쓰기 | 기억 `UNCONFIRMED_TTL_MS = 30_000`, 다시 읽기 `UNCONFIRMED_RECHECK_MS = 250` | 기억은 명령 상한(30초)과 같게 둬, 답하지 않은 명령이 늦게 반영돼도 기억이 남아 있게 한다. 다시 읽기는 보이기 기다림과 같게 둔다(보고서 S2) |
| 호스트 이름 바꾸기 다시 시도 | `EPERM`·`EBUSY`·`EACCES`에 `[25, 75, 200]` ms. 다 실패하면 `failed` | S2: 컨테이너가 대상을 계속 읽는 동안 첫 시도의 6.5–44%가 `EPERM`이었고 모두 125 ms 안에 풀렸다. 컨테이너가 대상을 열어 둔 동안은 2초를 다시 해도 풀리지 않았다. 그래서 짧게 다시 하고 엔진의 다시 시도(100·400·1600 ms)에 맡긴다. 컨테이너에서 `/repo`의 파일을 여는 것은 엔진뿐이고 읽을 때만 잠깐 연다(설계 5.4, 8장, 보고서 S2) |
| 끝내기의 기다림 | 처리 중인 반영을 기다리는 `END_REPO_APPLY_WAIT_MS = 2_000`, 정리 상한 `END_HOST_CLEANUP_TIMEOUT_MS = 5_000`. 둘 다 `END_CLEANUP_BUDGET_MS` 합계에 넣는다 | 호스트 처리는 로컬 파일 입출력이다(설계 5.6). 합계는 시험이 고정한다(`end-rules.ts`) |
| 항목 ID | `randomBytes(16).toString('hex')` | 설계 5.2 |
| 호스트 복사 | 버퍼 1 MiB, 임시 파일을 닫기 전에 `datasync` | 설계 9장 재량 |
| 보낼 곳 항목 쓰기 | `open(…, 'wx')` → `write` → `close`. 플러시는 닫기다(`datasync`는 하지 않는다) | 설계 5.2 "쓰고 플러시한 뒤", 플러시 방법은 설계 9장 재량. S6에서 `datasync` 없이 쓴 1,004건(50 KiB 1,000건, 16 MiB 4건)을 호스트가 모두 같은 SHA-256으로 읽었다. 보낼 곳은 세션 동안의 통로라 내구성이 필요 없다(보고서 S6) |
| 형식 확인의 두 층 | 검사기(`parseRepoApplyArgs`)는 문서의 모양만 본다: `ops` 배열과 개수, 연산 종류, 필드의 타입과 길이, `expect`의 모양과 nonce 형식, 한 호출 안의 항목 ID 중복. 틀리면 `undefined`이고 호스트는 `{ invalid: true }`만 돌려준다. 경로가 암호화된 이름 형식인지와 항목 ID 형식은 연산마다 `isWellFormedOp`로 보고, 아니면 그 연산만 `rejected`다. 다른 연산은 그대로 한다 | 설계 5.3 "`rejected`: 경로 형식, 항목 ID 형식"과 "연산 하나의 실패가 묶음 전체를 실패로 만들지 않는다". 설계 6장의 "잘못된 경로·ID에 `undefined`"는 이 두 층으로 나눠 따른다(Grok 계획 검토) |
| 호스트의 처리 순서 | 한 세션의 명령을 하나씩 받은 순서대로 처리한다(앞 명령이 끝나야 다음 명령을 시작한다) | 답하지 않은 명령과 그 다시 시도가 호스트에서 엇갈리지 않게 한다. 다시 시도는 앞 명령이 끝난 뒤 `changed`를 받는다 |
| 확인되지 않은 쓰기에서 옛 상태가 보일 때 | 앞방향(`forwardFile`, `forwardDir`, `forwardMissing`의 기록)은 미루지 않는다. 보이는 저장소 대신 엔진의 기록을 저장소 상태로 보고, 그것을 기대로 쓴다. 호스트의 기대 확인이 판정한다. 역방향(`reverse`, `reverseMissing`)과 빈 폴더 정리, `settle`·`mergeWrite`·`rekeyFile`은 미루거나 거절한다 | 설계 5.5 "답하지 않은 경우: … 엔진은 지금처럼 다시 시도한다. 다시 시도가 `changed`를 받으면 다시 읽는다". 앞방향을 미루면 끝내기의 남은 동기화(6초)가 미룬 타이머를 기다리지 않아 저장을 잃는다(Grok 계획 검토 MUST). 역방향을 미뤄 잃는 것은 곧 사라질 작업 공간의 변경뿐이다 |
| 끝내기 때의 호스트 호출 | `engine.dispose()`가 `halt()` 바로 뒤 `repoWriter.abort?.()`를 부른다. `HostRepoWriter.abort()`는 처리 중인 호출을 기다리지 않고 그 쓰기와 뒤의 쓰기를 모두 `no-session`으로 끝낸다. `Session.stop`은 지금처럼 남은 동기화 상한(6초) 뒤 `dispose()`를 부르므로 고치지 않는다. 상한 안에 닿지 못한 쓰기를 잃는 것은 지금의 한계와 같다 | `dispose()`는 돌던 작업을 기다린다(`await this.pump`). 30초짜리 호출이 키 지우기를 늦추지 않게 한다(Grok 계획 검토). `WS.stop`을 호출이 끝날 때까지 붙잡는 방법은 UI의 기다림(8초)을 넘긴다. 호스트가 그 호출을 늦게 반영해도 클론에는 확인을 통과한 암호문만 들어간다 |
| 폴더 만들기 | `forwardDir`은 저장소에 폴더가 없을 때만 `mkdir`을 보낸다 | 지금은 걷기마다 `mkdir -p`를 부른다. 그대로 두면 2분마다의 전체 재검사가 폴더 수만큼 명령을 보낸다 |
| 빈 폴더 정리 | `forwardMissing`은 지운 파일마다가 아니라, 지운 파일의 부모 폴더마다 한 번 `prune`을 보낸다(깊은 폴더부터) | 결과는 지금과 같고 명령 수가 준다 |
| 묶음(Task 5) | **한다.** 엔진의 묶음 상한은 `REPO_BATCH_OPS = 64`, `REPO_BATCH_BYTES = 32 MiB`다 | S1: 편집기 명령 왕복이 두 편집기 모두 중앙값 48 ms였다(연산 수와 상관없음). S6: 하나씩 부르면 직접 쓰기의 4.1–4.5배, 16·64·256개씩 묶으면 1.84·1.72·1.70배였다. 64개와 256개의 차이는 작다. 64개 한 번은 보낼 곳 쓰기 약 0.45초와 명령 0.4–0.6초로 약 1초라, 끝내기의 남은 동기화(6초) 안에 다섯 번 남짓 끝난다(256개 한 번은 약 4초). 바이트 상한은 보낼 곳 쓰기 124 MB/s와 호스트 복사 155 MB/s에서 0.5초 남짓이다(보고서 S1, S6) |
| `sbuild-ui`의 Linux 실행 | `scripts/test-linux.mjs`에 넣지 않는다 | 그 스크립트는 건너뛴 시험을 실패로 친다. M7의 정션 시험은 Windows에서만 돈다. 심볼릭 링크 시험은 CI `test` 잡(`ubuntu-latest`)이 돌린다 |
| 저장소의 `.sbtmp-` 이름 | 엔진은 이미 건너뛴다. `reverse`와 `forward`가 `neverSynced`(마지막 조각이 `.sbtmp-`로 시작)로 판단 전에 돌아간다(`engine.ts`). 더 바꾸지 않는다 | 설계 5.8 마지막 항목의 확인 |
| 반영하지 못한 변경 | `no-session`은 `stats().repoUnapplied`로 센다. 보고(`onIssue`)하지 않는다 | 설계 5.6. 세션이 끝나는 중이라 작업 공간은 곧 사라진다 |
| 거부 보고 코드 | `REPO_WRITE_REJECTED`. 재암호화의 거부도 보고하고 결과의 `failed`로 센다. 작업 공간 확장의 문구는 "저장소 반영이 거부되어 이 변경을 클론에 쓰지 못했습니다. 작업 공간 파일은 그대로 둡니다." | 설계 5.6 |
| 새 알림 | `dataDirOverlap`(error): "SchrodingerBuild: 사용자 데이터 폴더(임시본·보관소·보낼 곳)와 클론 폴더가 겹쳐 편집을 시작하지 않습니다." / `repoMountUnsafe`(error): "SchrodingerBuild: 개발 컨테이너의 저장소 마운트가 읽기 전용이 아니어서 편집을 시작하지 않습니다." / 작업 공간 확장: "SchrodingerBuild: 이 컨테이너에는 보낼 곳 폴더(/outbox)가 없어 편집을 시작하지 않습니다." | 경로를 넣지 않는다(설계 5.1) |
| 판 | 작업 공간 번들에 드는 코드를 바꾸는 PR(Task 2, 3, 4, 5, 8)은 `packages/ext-workspace/package.json`의 패치 판을 올린다. `images/`는 바꾸지 않으므로 `sbuild-ui` 판은 올리지 않는다 | 설계 5.10, AGENTS.md |
| 브랜치와 제목 | `feat/m7-t<N>-<slug>`. 예: `feat(sync): M7 Task 3 엔진 저장소 쓰기 경계` | AGENTS.md "작업 방식" |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). 스파이크와 실측(Task 1, 10)도 Claude가 한다. 요청자가 정했을 판단은 Grok의 의견을 먼저 받고 Claude가 정해 PR에 적는다(CLAUDE.md).
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리로 만든 별도 worktree, `.superpowers/review/`).
- **요청자에게 묻는 것:** 설계 5.12의 멈춤 조건(R5 기준 초과, 이름 바꾸기가 늘 실패, 링크를 가려내지 못함, 보이기가 오래 걸림). 결과와 선택지(B를 작은 파일에만 쓰기, 기준 완화, 중단)를 함께 낸다. 그 밖의 [결정]을 바꿔야 할 때.
- **병합:** CI 통과, Grok 검토 반영, Cursor 승인 뒤 `gh pr merge <N> --merge`. 서버, 토큰, 키, 마이그레이션을 바꾸는 작업은 없다. Approval Agent가 `Risk: high`로 보면 요청자의 허락을 PR 댓글로 남긴 뒤 병합한다.
- **순서:** 1 → 2 → 3 → 4 → (5) → 6 → 7 → 8 → 9 → 10. 6은 2 뒤라면 3·4와 나란히 해도 된다. 7·8·9의 순서는 바꾸지 않는다. 병합할 때마다 `master`가 동작해야 하기 때문이다(7: 명령과 보낼 곳이 생김, 8: 작업 공간이 명령을 씀, 9: `/repo`를 닫음). 같은 파일(`packages/ext-workspace/package.json`의 판, `docs/extension.md`)을 만지는 PR은 하나씩 병합하고 다음 PR은 `master`를 받는다.
- **Docker와 편집기를 쓰는 단계**(Task 1, 10)는 CLAUDE.md "가상화 자원"과 "실측(e2e)"을 따른다. 자원에 `project=SchrodingerBuild` 라벨이나 `sbuild-` 접두사를 붙이고 내 것만 지운다. 편집기는 한 번에 하나만 띄우고, 끝나면 프로필을 지우고 메모리를 회수한다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **`sbuild-ui`는 복호화하지 않는다.** 받는 것은 암호화된 경로, 항목 ID(16진수 32자), nonce(소문자 16진수 24자), 개수뿐이다. 머리말은 `parseHeader`로 형식만 읽는다(설계 3장 반목표).
- **보낼 곳에는 암호문만 둔다.** 평문이 호스트 디스크에 닿지 않는다(반목표).
- **파일 내용은 명령 인자에 싣지 않는다.** 바이트는 `/outbox` 바인드 마운트로만 오간다(설계 4장 A).
- **호스트의 반영과 정리는 링크를 따라가지 않는다.** 항목마다 `lstat`으로 보고, 심볼릭 링크와 정션은 폴더로도 파일로도 치지 않는다. 파일 ID 비교는 `{ bigint: true }` 통계로 한다(설계 5.4).
- **보낼 곳 항목은 이름 바꾸기로 옮기지 않는다.** 호스트가 자기 `.sbtmp-`로 복사한다(설계 5.4의 4).
- **형식이 틀린 바이트는 클론에 임시 파일로도 들어가지 않는다.** 복사 전에 머리말(매직 `SCHR`, 버전 1, 세션의 프로젝트 ID, 53바이트 이상)을 본다(설계 5.4의 3).
- **검사기는 예외를 던지지 않는다.** 문서의 모양과 정확히 같지 않으면 `undefined`이고, 자기 필드만 읽어 복사한다(`git.ts`와 같은 규칙).
- **엔진은 호스트가 반영했다고 답한 뒤에만 상태와 계수를 바꾼다**(`ok`, `unconfirmed`). `/repo`에 직접 쓰다 난 `EROFS`는 다시 시도할 오류가 아니다(설계 5.2, 5.6).
- **로그에는 고정 문구, 결과별 개수, 종료 코드, 오류 이름만 쓴다.** 경로, 항목 ID, 오류 메시지는 쓰지 않는다(AGENTS.md).
- **파일 형식 v1, `normalizeRelPath`, 이름 암호화 규칙은 바꾸지 않는다.**
- **판단 로직은 `vscode`를 import하지 않는 모듈에 둔다.** 사용자에게 보이는 문구는 한국어, 코드·식별자·주석은 영어다.
- **시험의 플랫폼 규칙:** 심볼릭 링크 시험은 `it.skipIf(process.platform === 'win32')`, 정션 시험은 `it.runIf(process.platform === 'win32')`(`fs.symlink(target, path, 'junction')`)다.
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm test --workspace-concurrency=1`(서버 시험 DB는 메모리 `windows-vitest-cache-race`대로), 작업 공간 번들을 바꾸면 `pnpm --filter sbuild-ui package` 뒤 `node scripts/check-dev-hooks.mjs`, `sync`·`ext-workspace`를 바꾸면 `node scripts/test-linux.mjs`. 숫자를 PR 본문에 적는다. 돌리지 못한 검사는 그렇다고 적는다.

## Review Focus

설계가 다루지만 시험이 따로 붙지 않았던 입력이다. 각 줄의 시험을 해당 작업에 더했다.

1. **호스트 경로가 260자를 넘는 깊은 폴더.** 사용자는 깊은 폴더의 파일도 저장되기를 기대한다(설계 5.4 "긴 경로", S3, R6).
   - → Task 6 `put and remove work under three 255-character folders`
2. **다른 프로세스(백신, 색인기, 컨테이너의 읽기)가 대상 파일을 잡고 있어 이름 바꾸기가 실패.** 사용자는 저장이 조금 늦더라도 반영되기를 기대한다(설계 8장).
   - → Task 6 `a rename that fails with EPERM twice is retried and succeeds`, `a rename that keeps failing answers failed and leaves no temp file`
3. **작업 공간에서 파일 수백 개가 든 폴더를 지움.** 사용자는 지운 것이 클론에서도 곧 사라지기를 기대한다. 명령이 파일 수의 두 배로 늘지 않아야 한다.
   - → Task 3 `deleting a folder of 200 files sends 200 removes and one prune per parent folder`
4. **UI 확장 호스트가 멈춰 명령이 30초 안에 답하지 않음.** 사용자는 그 뒤에 늦게 반영되더라도 저장한 내용이 덮이거나 충돌 사본이 생기지 않기를 기대한다(설계 5.5).
   - → Task 4 `an unanswered put that shows later is adopted without a conflict copy`
   - → Task 8 `a call that does not answer in time maps every write to unanswered`
5. **정션을 거쳐 연 클론**(클론 루트 자체가 정션). 사용자는 지금처럼 편집할 수 있기를 기대한다. 설계 5.4는 루트를 보지 않는다.
   - → Task 6 `a clone root that is a junction still applies`(Windows)

## File Structure

| 경로 | 책임 | 작업 |
|---|---|---|
| `packages/ext-protocol/src/repo.ts`(새), `src/index.ts` | 명령 이름, 형식, 검사기, 이름 확인, `OUTBOX_ROOT` | 2 |
| `packages/sync/src/repo-writer.ts`(새), `src/fs-util.ts`, `src/engine.ts`, `src/index.ts` | 쓰기 경계, 직접 쓰기, 결과 처리, 확인되지 않은 쓰기, (묶음) | 3, 4, (5) |
| `packages/ext-ui/src/repo-apply.ts`(새) | 호스트의 확인과 반영, 정리 | 6 |
| `packages/ext-ui/src/container.ts`, `docker.ts`, `local-window.ts`, `container-window.ts`, `end-session.ts`, `end-rules.ts`, `extension.ts`, `prompt-ids.ts`, `package.json` | 마운트, 겹침 검사, 명령 등록, 끝내기 순서, 정리 시점, 띄운 뒤 확인 | 7, 9 |
| `packages/ext-workspace/src/host-repo-writer.ts`(새), `session.ts`, `extension.ts`, `package.json` | 호스트 반영 구현, 보낼 곳 요구 | 8 |
| `packages/ext-ui/src/dev-queue.ts`, `dev-harness.ts`, `scripts/e2e/m3b.mjs`, `scripts/e2e/m3b/queue-m7-*.json`(새), `queue-w8-scan.json`, `scripts/e2e/README.md` | 실측 하네스 | 10 |
| `AGENTS.md`, `docs/extension.md`, M3-B·M4·M7 설계, README(`.ko.md`), `docs/operations/plaintext-locations.md`, `docs/superpowers/reports/` | 문서와 보고서 | 1, 7, 9, 10 |

---

### Task 1: 스파이크 S1–S4와 처리량 예측

버리는 코드다. 스파이크 코드는 세션의 scratchpad에 두고 커밋하지 않는다. 커밋하는 것은 보고서와 이 계획의 값뿐이다.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m7-spikes.md`
- Modify: 이 계획의 "계획에서 정한 값", 설계 7.1 끝에 `**[M7 스파이크]**` 문단

**Interfaces:**
- Produces: `MAX_REPO_OPS`, `VISIBLE_WAIT_MS`, `VISIBLE_POLL_MS`, `UNCONFIRMED_TTL_MS`, `UNCONFIRMED_RECHECK_MS`, 호스트 이름 바꾸기 다시 시도, Task 5를 할지

- [ ] **Step 1: 조건을 맞춘다**

M5-A 스파이크(`docs/superpowers/reports/2026-12-12-m5a-spikes.md` "조건")처럼 한다. 버리는 확장 한 쌍(호스트 쪽 `extensionKind: ui`, 컨테이너 쪽 `workspace`)을 격리 프로필에 넣고, 라벨(`project=SchrodingerBuild`, `io.sbuild.spike=m7`)을 붙인 `node:22-bookworm-slim` 컨테이너에 붙인 창에서 잰다. 컨테이너 인자는 `run-flags.json`과 같게 하고 클론을 `/repo`에 `readonly`로, 임시 폴더를 `/outbox`에 붙인다. 편집기는 Cursor와 VS Code(1.144 이상) 둘 다다.

- [ ] **Step 2: S1 명령 왕복**

컨테이너 쪽 확장이 호스트 쪽 명령을 빈 인자, 연산 1·16·256개(경로 200자, 항목 ID 32자) 인자로 각각 200번 부른다. 중앙값·p95·최대를 편집기마다 적는다. 결정: 256개 묶음의 p95가 1초를 넘으면 `MAX_REPO_OPS`를 그 아래로 낮춘다.

- [ ] **Step 3: S2 보이는 시점과 이름 바꾸기**

`images/test-images.mjs` 8번 항목의 방법으로, 호스트 Node가 이름 바꾸기로 바꾼 파일·지운 파일·만든 폴더·지운 폴더가 컨테이너의 읽기 전용 `/repo`에서 새 상태로 보이기까지를 각 200번 잰다(중앙값·p95·최대). 같은 컨테이너에서 `/repo`의 만들기·쓰기·이름 바꾸기·지우기·`mkdir`가 `EROFS`인지 본다. 컨테이너가 대상 파일을 읽는 중(열어 둔 채)에 호스트의 이름 바꾸기가 `EPERM`·`EBUSY`로 실패하는 비율을 잰다. 결정: `VISIBLE_WAIT_MS`는 p99의 두 배(최소 250 ms), `UNCONFIRMED_TTL_MS`는 그대로, 이름 바꾸기 다시 시도는 실패가 풀리는 시간으로 정한다.

- [ ] **Step 4: S3 긴 경로**

호스트 Node로 임시 폴더 아래 255자 조각 셋 아래의 파일을 만들고, 이름 바꾸고, 지우고, 폴더를 만들고 지운다. 그 폴더를 git 저장소로 만들어 Git for Windows의 `git status`가 그 파일을 보는지(기본 설정, `core.longpaths=true`) 적는다. Node가 못 하면 Task 6에 확장 경로 형식(`\\?\`)을 쓰라고 적는다.

- [ ] **Step 5: S4 보낼 곳의 링크**

컨테이너가 `/outbox`에 심볼릭 링크(파일·폴더 대상), 다른 보낼 곳 파일로의 하드 링크, FIFO, 폴더를 만든다. 호스트 Node의 `lstat({ bigint: true })` 결과(`isFile`, `isSymbolicLink`, `isDirectory`, `ino`, `nlink`)와, 그 경로를 연 핸들의 `stat({ bigint: true })`가 같은 장치·파일 ID인지 적는다. 결정: Task 6의 put 1·2단계가 심볼릭 링크(정션 포함)·FIFO·폴더를 모두 `failed`로 가르는지. 하드 링크는 일반 파일(`nlink > 1`)이라 거부하지 않고 복사한다(설계 5.4의 4가 이름 바꾸기를 하지 않는 까닭). 하드 링크가 호스트에서 일반 파일로 보이는지만 적는다.

- [ ] **Step 6: 처리량 예측**

같은 컨테이너에서 50 KiB 암호문 500개를 (a) 쓰기 가능하게 붙인 `/repo`에 `.sbtmp-` → 이름 바꾸기로 직접 쓰고, (b) `/outbox`에 쓰고 명령 하나에 연산 하나로 부르고 호스트가 복사·이름 바꾸기를 한 뒤 컨테이너가 `/repo`에서 새 nonce를 볼 때까지 기다린다. 결정: (b)가 (a)의 2배를 넘으면 Task 5를 한다.

- [ ] **Step 7: 멈춤 조건을 본다**

설계 5.12의 넷 가운데 하나라도 나오면 Task 2로 가지 않고 요청자에게 결과와 선택지를 낸다.

- [ ] **Step 8: 보고서와 값을 커밋한다**

보고서(조건, 표, 결정), 이 계획의 값 표, 설계 7.1의 `[M7 스파이크]` 문단을 한 PR로 낸다. 제목: `docs(report): M7 Task 1 스파이크 S1–S4`. 만든 컨테이너, 이미지, 프로필을 지운다.

---

### Task 2: 반영 명령 형식 (`@sbuild/ext-protocol`)

**Files:**
- Create: `packages/ext-protocol/src/repo.ts`, `packages/ext-protocol/test/repo.test.ts`
- Modify: `packages/ext-protocol/src/index.ts`(내보내기, `OUTBOX_ROOT`), `packages/ext-workspace/package.json`(패치 판)

**Interfaces:**
- Produces(`@sbuild/ext-protocol`):
  - `UI_REPO = { apply: 'sbuild.ui.repo.apply' } as const`
  - `OUTBOX_ROOT = '/outbox'`(`index.ts`, `DRAFTS_ROOT` 옆)
  - `MAX_REPO_OPS = 256`
  - `type RepoExpect = { kind: 'absent' } | { kind: 'nonce'; nonce: string }`
  - `type RepoOp = { op: 'put'; path: string; entry: string; expect: RepoExpect } | { op: 'remove'; path: string; expect: { kind: 'nonce'; nonce: string } } | { op: 'mkdir'; path: string } | { op: 'prune'; path: string }`
  - `interface RepoApplyArgs { ops: RepoOp[] }`
  - `type RepoOpResult = { kind: 'ok'; levels?: number } | { kind: 'changed' } | { kind: 'rejected' } | { kind: 'failed' } | { kind: 'no-session' }`(`levels`는 `prune`의 `ok`에만, 0 이상의 정수)
  - `type RepoApplyResult = { results: RepoOpResult[] } | { invalid: true }`
  - `isEncryptedName(v: unknown): v is string`, `isEncryptedRepoPath(v: unknown): v is string`, `isEntryId(v: unknown): v is string`, `isNonceHex(v: unknown): v is string`
  - `parseRepoApplyArgs(raw: unknown): RepoApplyArgs | undefined`: 모양만 본다(값 표 "형식 확인의 두 층"). `path`는 1–4096자 문자열, `entry`는 1–64자 문자열이면 통과한다
  - `isWellFormedOp(op: RepoOp): boolean`: `path`가 `isEncryptedRepoPath`이고, `put`이면 `entry`가 `isEntryId`
  - `parseRepoApplyResult(raw: unknown, count: number): RepoApplyResult | undefined`

- [ ] **Step 1: 실패하는 시험을 쓴다** (`test/repo.test.ts`)

```ts
const name = (n: number, last = 'a') => 'a'.repeat(n - 1) + last; // 'a' decodes to zero bits
it('isEncryptedName accepts canonical lowercase base32 of 17 to 159 bytes only', () => {
  expect(isEncryptedName(name(28))).toBe(true);   // 17 bytes
  expect(isEncryptedName(name(255))).toBe(true);  // 159 bytes
  for (const n of [27, 30, 33, 256]) expect(isEncryptedName(name(n))).toBe(false); // impossible lengths
  expect(isEncryptedName(name(28, 'b'))).toBe(false); // nonzero padding bits: not canonical
  for (const s of [name(28).toUpperCase(), `${name(27)}=`, '.git', `.sbtmp-${'a'.repeat(28)}`, `${name(27)}1`]) {
    expect(isEncryptedName(s)).toBe(false);
  }
});
it('isEncryptedRepoPath splits on / and checks every segment', () => {
  expect(isEncryptedRepoPath(`${name(28)}/${name(29)}`)).toBe(true);
  for (const p of ['', `/${name(28)}`, `${name(28)}/`, `${name(28)}//${name(28)}`, `${name(28)}\\${name(28)}`, `${name(28)}/..`]) {
    expect(isEncryptedRepoPath(p)).toBe(false);
  }
});
it('parseRepoApplyArgs copies the documented shape and drops unknown fields', () => {
  const put = { op: 'put', path: name(28), entry: 'f'.repeat(32), expect: { kind: 'absent' }, extra: 1 };
  expect(parseRepoApplyArgs({ ops: [put], other: true })).toEqual({ ops: [{ op: 'put', path: name(28), entry: 'f'.repeat(32), expect: { kind: 'absent' } }] });
});
it('parseRepoApplyArgs rejects a bad shape: count, kind, types, expect, nonce, shared entry', () => {
  const bad = [
    { ops: [] },
    { ops: Array(MAX_REPO_OPS + 1).fill({ op: 'mkdir', path: name(28) }) },
    { ops: [{ op: 'put', path: 7, entry: 'f'.repeat(32), expect: { kind: 'absent' } }] },
    { ops: [{ op: 'put', path: 'x'.repeat(4097), entry: 'f'.repeat(32), expect: { kind: 'absent' } }] },
    { ops: [{ op: 'put', path: name(28), entry: 'f'.repeat(32), expect: { kind: 'nonce', nonce: 'A'.repeat(24) } }] },
    { ops: [{ op: 'remove', path: name(28), expect: { kind: 'absent' } }] },
    { ops: [{ op: 'rename', path: name(28) }] },
    { ops: [{ op: 'put', path: name(28), entry: 'f'.repeat(32), expect: { kind: 'absent' } }, { op: 'put', path: name(29), entry: 'f'.repeat(32), expect: { kind: 'absent' } }] }, // shared entry
  ];
  for (const raw of bad) expect(parseRepoApplyArgs(raw)).toBeUndefined();
});
it('a bad path or entry id passes the shape check and fails isWellFormedOp', () => {
  const parsed = parseRepoApplyArgs({ ops: [
    { op: 'put', path: '.git', entry: 'f'.repeat(32), expect: { kind: 'absent' } },
    { op: 'put', path: name(28), entry: 'F'.repeat(32), expect: { kind: 'absent' } },
    { op: 'mkdir', path: `${name(28)}/../x` },
    { op: 'prune', path: name(28) },
  ] });
  expect(parsed?.ops.map(isWellFormedOp)).toEqual([false, false, false, true]);
});
it('parseRepoApplyArgs never throws on hostile input', () => {
  const hostile = new Proxy({}, { get() { throw new Error('boom'); }, ownKeys() { throw new Error('boom'); } });
  expect(parseRepoApplyArgs(hostile)).toBeUndefined();
  expect(parseRepoApplyArgs({ ops: [Object.create({ op: 'mkdir', path: name(28) })] })).toBeUndefined(); // inherited fields
});
it('parseRepoApplyResult checks the count and the kinds', () => {
  expect(parseRepoApplyResult({ results: [{ kind: 'ok' }, { kind: 'ok', levels: 2 }] }, 2)).toEqual({ results: [{ kind: 'ok' }, { kind: 'ok', levels: 2 }] });
  expect(parseRepoApplyResult({ results: [{ kind: 'ok' }] }, 2)).toBeUndefined();
  expect(parseRepoApplyResult({ results: [{ kind: 'rejected' }] }, 1)).toEqual({ results: [{ kind: 'rejected' }] });
  expect(parseRepoApplyResult({ results: [{ kind: 'unknown' }] }, 1)).toBeUndefined();
  expect(parseRepoApplyResult({ results: [{ kind: 'changed', levels: 1 }] }, 1)).toBeUndefined();
  expect(parseRepoApplyResult({ invalid: true }, 3)).toEqual({ invalid: true });
});
```

- [ ] **Step 2: 시험이 실패하는지 본다**

Run: `pnpm --filter @sbuild/ext-protocol test test/repo.test.ts`
Expected: FAIL(`repo.js`가 없음)

- [ ] **Step 3: `src/repo.ts`를 구현한다**

`isEncryptedName`: `^[a-z2-7]+$`, 길이 28–255, base32로 풀어 17–159바이트이고 남는 비트가 0인 것만(`packages/crypto/src/names.ts`의 `base32Decode`와 같은 규칙, 그 함수를 옮기지 말고 길이 표와 마지막 글자 비트로 판단한다). 파일 머리 주석에 방향(컨테이너 → 호스트)과 실리는 것(암호화된 경로, 항목 ID, nonce)을 `git.ts`처럼 적는다. 검사기는 `git.ts`의 `field`/`isRecord`처럼 자기 필드만 읽고 전체를 `try`로 감싼다. `index.ts`에서 새 이름을 모두 내보낸다.

- [ ] **Step 4: 시험이 통과하는지 본다**

Run: `pnpm --filter @sbuild/ext-protocol test`
Expected: PASS

- [ ] **Step 5: 판을 올리고 커밋한다**

`packages/ext-workspace/package.json` 패치 판을 올린다. 커밋: `feat(ext-protocol): M7 Task 2 저장소 반영 명령 형식`.

---

### Task 3: 엔진 저장소 쓰기 경계 (`@sbuild/sync`)

**Files:**
- Create: `packages/sync/src/repo-writer.ts`, `packages/sync/test/repo-writer.test.ts`
- Modify: `packages/sync/src/fs-util.ts`(`pruneEmptyDirs`가 지운 단계 수를 돌려줌), `packages/sync/src/engine.ts`, `packages/sync/src/index.ts`, `packages/sync/test/helpers.ts`, `packages/ext-workspace/src/session.ts`(`REPO_WRITE_REJECTED` 문구), `packages/ext-workspace/package.json`(패치 판)

**Interfaces:**
- Produces(`@sbuild/sync`):
  - `type RepoExpect = { kind: 'absent' } | { kind: 'nonce'; nonce: string }`
  - `type RepoWrite = { op: 'put'; repoRel: string; data: Buffer; expect: RepoExpect } | { op: 'remove'; repoRel: string; nonce: string } | { op: 'mkdir'; repoRel: string } | { op: 'prune'; repoRel: string }`
  - `type RepoWriteResult = { kind: 'ok'; levels?: number } | { kind: 'unconfirmed'; levels?: number } | { kind: 'unanswered' } | { kind: 'changed' } | { kind: 'rejected' } | { kind: 'failed' } | { kind: 'no-session' }`(`unconfirmed`와 `unanswered`는 Task 4가 다룬다. 이 작업에서는 엔진이 받으면 `failed`처럼 다룬다)
  - `interface RepoWriter { apply(writes: readonly RepoWrite[]): Promise<RepoWriteResult[]>; removeTemps(): Promise<number>; abort?(): void }`. `apply`는 쓰기마다 결과 하나를 순서대로 돌려준다. 파일 시스템 오류는 지금처럼 던진다(엔진의 `retry`가 다룬다). `abort`는 `engine.dispose()`가 `halt()` 바로 뒤 부른다(값 표 "끝내기 때의 호스트 호출"). 직접 쓰기에는 없다.
  - `directRepoWriter(fs: SyncFs, repoRoot: string): RepoWriter`
  - `SyncEngineOptions.repoWriter?: RepoWriter`(없으면 엔진의 감싼 `fs`로 만든 `directRepoWriter`)
  - `SyncIssueCode`에 `'REPO_WRITE_REJECTED'`
  - `stats()`에 `repoUnapplied: number`
  - `pruneEmptyDirs(...)`: `Promise<number>`(지운 폴더 수)

직접 쓰기의 연산. 지금의 동작에 기대 확인만 더한다. 파일 시스템 오류(길에 파일이 있어 `mkdir`이 실패하는 경우 포함)는 지금처럼 던진다. 그래야 기존 엔진 시험이 그대로 통과한다. 호스트 반영(Task 6)은 같은 경우를 조상 확인으로 `changed`라 답한다(설계 5.4):

| 연산 | `ok` | `changed` |
|---|---|---|
| `put` | 부모를 `mkdir -p` 한 뒤, 대상의 지금 상태가 `expect`와 같으면 `atomicWrite` | 대상이 `expect`와 다름, 대상이 폴더·링크 |
| `remove` | 대상이 일반 파일이고 nonce가 같으면 지움. 없으면 `ok` | nonce가 다름, 대상이 폴더·링크 |
| `mkdir` | `mkdir -p` | — |
| `prune` | `pruneEmptyDirs`, `levels`는 지운 수. 없으면 `ok`, `levels: 0` | 시작 경로가 폴더가 아님 |

엔진이 쓰는 곳과 넘기는 기대(설계 2장의 목록 전부):

| 곳 | 연산과 기대 | `changed`일 때 |
|---|---|---|
| `writeRepo`(`forwardFile`, `mergeWrite`가 부름) | `put`. `forwardFile`은 방금 읽은 상태(없음이면 `absent`, 아니면 읽은 nonce), `mergeWrite`는 `baseNonce` | 상태를 바꾸지 않고 `enqueueRepo(repoRel)`. `mergeWrite`는 `'stale'` |
| `forwardDir` 파일 → 폴더 | `remove`, 기록의 nonce(키를 쓸 수 없는 파일은 방금 읽은 nonce) | `enqueueRepo` 하고 그 폴더를 만들지 않는다 |
| `forwardDir` 폴더 | 저장소에 없을 때만 `mkdir` | `enqueueRepo` |
| `forwardMissing` | 파일마다 `remove`(기록의 nonce). 지운 파일의 부모 폴더를 모아 끝에 깊은 것부터 `prune`. 끝의 폴더 정리도 `prune` | 기록을 지우고 `enqueueRepo`(지금의 nonce 불일치와 같다) |
| `rekeyFile` | `put`, `expect: { kind: 'nonce', nonce: oldNonce }` | `{ kind: 'changed' }` |
| `removeTemps` | 저장소 쪽은 `repoWriter.removeTemps()` | — |

다른 결과: `failed`는 다시 시도할 수 있는 오류(`code: 'EAGAIN'`)를 던져 지금의 `retry`가 그 경로를 처음부터 다시 하게 한다. `rejected`는 `report({ code: 'REPO_WRITE_REJECTED', repoRel })`만 하고 그 경로를 건너뛴다(재암호화도 보고하고 결과의 `failed`로 센다). `no-session`은 `repoUnapplied`를 하나 올리고 건너뛴다(재암호화는 보고 없이 `failed`로 센다). 결과 수가 쓰기 수와 다르면 모두 `failed`로 본다.

- [ ] **Step 1: 시험 도구를 더한다** (`test/helpers.ts`)

- `readOnlyRepoFs(repoRoot: string): SyncFs`: `nodeFs`를 감싸, 경로가 `repoRoot` 아래인 `writeFile`·`rename`·`unlink`·`mkdir`·`rmdir`과 쓰기 플래그의 `open`이 `code: 'EROFS'` 오류를 던진다.
- `class ScriptedWriter implements RepoWriter`: 기본은 `directRepoWriter(nodeFs, repoRoot)`로 실제로 쓴다. `next(...results: RepoWriteResult[])`로 다음 쓰기들의 결과를 정하면 그 쓰기는 하지 않고 그 결과를 돌려준다. `writes: RepoWrite[]`에 받은 쓰기를 모두 남긴다. `hold()` 뒤의 `apply`는 끝나지 않고 기다리며, `abort()`가 그 `apply`를 쓰기마다 `no-session`으로 끝내고 뒤의 `apply`도 모두 `no-session`으로 돌려준다. `aborts`에 `abort` 호출 수를 센다.

- [ ] **Step 2: 실패하는 시험을 쓴다** (`test/repo-writer.test.ts`)

직접 쓰기:
- `put with expect absent writes a new file and answers changed when a file is already there`
- `put with a nonce expect answers changed when the nonce differs or the target is a folder`
- `remove deletes only a matching nonce and answers ok for a missing file`
- `prune returns the levels removed, ok with 0 for a missing folder, changed for a file`

엔진(모두 `fs: readOnlyRepoFs(repo)`, `repoWriter: new ScriptedWriter(repo)`):
- `the engine writes the repo only through the writer`: 첫 적재, 저장, 새 폴더, 지우기, 폴더 지우기, 파일 → 폴더, 충돌 사본, 재암호화, 가져오기를 돌린다. `onIssue`에 `IO_ERROR`가 없고, 저장소 내용이 직접 쓰기 엔진과 같다.
- `state changes only after ok`: 첫 `put`을 `changed`로 정하면 `stats().repoWrites === 0`이고 같은 경로를 다시 읽는다(그 뒤 `idle()`에서 저장소 쪽 판단이 돈다).
- `failed retries the path with a new write`: `next({ kind: 'failed' })` 뒤 `writes`에 같은 경로의 `put`이 둘이고 두 `data`의 nonce가 다르다. `repoWrites === 1`.
- `failed past the retry limit reports IO_ERROR`
- `rejected reports REPO_WRITE_REJECTED once and does not retry`
- `no-session counts repoUnapplied and does not retry`
- `rekey passes the old nonce as expect and counts changed`
- `a rejected rekey write reports REPO_WRITE_REJECTED and counts failed`
- `dispose calls the writer's abort and does not wait for a write in flight`: `hold()`한 `ScriptedWriter`에서 저장을 일으킨 뒤 `dispose()`가 끝나고 `aborts === 1`, `stats().repoUnapplied === 1`
- `forwardDir sends mkdir only for a folder the repo does not have`: 폴더가 있는 저장소에서 `fullRescan()` 뒤 `writes`에 `mkdir`이 없다.
- `deleting a folder of 200 files sends 200 removes and one prune per parent folder`(Review Focus 3)
- `EROFS is not retryable`: `isRetryable({ code: 'EROFS' })`가 `false`.

- [ ] **Step 3: 시험이 실패하는지 본다**

Run: `pnpm --filter @sbuild/sync test test/repo-writer.test.ts`
Expected: FAIL(`repo-writer.js`가 없음)

- [ ] **Step 4: 구현한다**

`repo-writer.ts`에 형식과 `directRepoWriter`를 둔다. 대상 상태 읽기는 `readCipherNonce`와 `lstat`이다. 엔진에 `private async writeRepoOne(w: RepoWrite): Promise<'ok' | 'changed' | 'skipped'>`를 두고 위 표의 곳이 모두 그것을 부른다. 그 함수가 결과를 읽은 뒤 `this.check()`를 부른다. `no-session`은 `check()` 전에 센다(끝내기 중이면 `check()`가 `Stopped`를 던진다). `ok`일 때의 상태·계수·`noteChange`는 지금 그 자리에서 하던 것을 그대로 옮긴다.

- [ ] **Step 5: 시험이 통과하는지 본다**

Run: `pnpm --filter @sbuild/sync test`
Expected: PASS. 기존 엔진 시험은 고치지 않고 통과한다(설계 6장 "지금의 엔진 시험은 직접 쓰기 구현으로 그대로 통과").

- [ ] **Step 6: 작업 공간 문구를 더하고 판을 올린 뒤 커밋한다**

`session.ts`의 `repoIssueMessage`에 `REPO_WRITE_REJECTED` 문구(값 표)를 더하고 그 시험을 `packages/ext-workspace/test/session.test.ts`에 더한다. `node scripts/test-linux.mjs`를 돌린다. 커밋: `feat(sync): M7 Task 3 엔진 저장소 쓰기 경계`.

---

### Task 4: 확인되지 않은 쓰기 (`@sbuild/sync`)

**Files:**
- Modify: `packages/sync/src/engine.ts`, `packages/ext-workspace/package.json`(패치 판)
- Create: `packages/sync/test/unconfirmed.test.ts`

**Interfaces:**
- Consumes: Task 3의 `RepoWriteResult`(`unconfirmed`, `unanswered`)
- Produces: `SyncEngineOptions.unconfirmedTtlMs?: number`, `unconfirmedRecheckMs?: number`, `clock?: () => number`(단조 ms, 기본 `performance.now`), `UNCONFIRMED_TTL_MS`, `UNCONFIRMED_RECHECK_MS`(엔진 모듈에서 내보냄)

엔진 안의 기억(설계 5.5):

```ts
/** `absent`, `dir`, or `nonce:<hex>`: what the repo shows at a path. */
type RepoMark = string;
interface Unconfirmed {
  before: RepoMark;
  /** Every mark the engine sent for this path since `before`, in the order sent, each with the record it brings once it shows. */
  afters: Array<{ mark: RepoMark; plainRel?: string; plainHash?: string }>;
  until: number;
}
private readonly unconfirmed = new Map<string /* repoRel */, Unconfirmed>();
```

- **생기는 때:**
  - `unconfirmed`(호스트는 반영, 아직 안 보임): `ok`처럼 상태와 계수를 바꾸고 기억한다.
  - `unanswered`(답 없음): 상태를 바꾸지 않고 기억한 뒤 `code: 'EAGAIN'` 오류를 던진다. 엔진의 `retry`가 그 경로를 다시 하고, 다시 하는 쓰기는 아래 "앞방향" 규칙대로 실제로 호스트에 간다(미루지 않는다).
  - `put`은 `before`가 기대(`absent` 또는 `nonce:<기대>`), 뒤 표시가 `nonce:<새 nonce>`다. `remove`는 `nonce:<기대>` → `absent`, `mkdir`은 `absent` → `dir`이다. `prune`은 실제로 지운 폴더마다(시작 폴더부터 위로 `levels`개) `dir` → `absent`다. `levels`가 0이면 기억하지 않는다.
  - 같은 경로에 기억이 이미 있으면 `before`는 그대로 두고 `afters`에 더하고 기한을 늘린다. 답하지 않은 쓰기를 다시 시도할 때마다 새 nonce가 생기고(`encryptFile`), 호스트는 그중 하나만 반영한다. 어느 것이 반영될지 모르므로 모두 기억한다(Grok 계획 재검토 MUST).
  - `ok`는 그 경로(`prune`이면 지운 폴더들)의 기억을 지운다.
- **보는 함수:** `private async unconfirmedAt(repoRel): Promise<'clear' | 'stale'>`
  - 기억이 없거나 기한이 지났으면 지우고 `clear`다.
  - 지금 표시(`repoMark`, 폴더는 `dir`)가 `afters`의 하나(M)이면 엔진이 쓴 것이다.
    - 기록을 M의 것으로 맞춘다(`plainHash`가 있으면 그 nonce와 해시, `plainRel`만 있으면 기록을 지움). 단 기록이 이미 M보다 뒤에 보낸 표시이면(`unconfirmed`로 앞서 맞춘 경우) 그대로 둔다.
    - `afters`에서 M과 그보다 먼저 보낸 것을 지우고 `before`를 M으로 둔다. 그 뒤에 보낸 쓰기가 호스트에 이미 반영됐을 수 있기 때문이다(Grok 계획 재검토).
    - `plainRel`이 있으면 `enqueueWorkspace(plainRel)`를 한다. 그사이 작업 공간이 더 바뀌었으면 그 바뀜이 기록의 nonce를 기대로 다시 앞으로 간다(설계 5.5).
    - `afters`가 비면 기억을 지우고 `clear`, 남았으면 `stale`이다.
  - `before`이면 `stale`이다. 보이는 저장소가 아직 옛 것이다.
  - 그 밖이면(다른 쪽이 바꿈) 기억을 지우고 `clear`다.
  - `unconfirmedUnder(repoRel)`는 그 경로와 그 아래 기억마다 `unconfirmedAt`을 돌려 하나라도 `stale`이면 `stale`이다.
- **`stale`일 때 앞방향과 역방향이 다르다**(값 표 "확인되지 않은 쓰기에서 옛 상태가 보일 때"):
  - **앞방향은 미루지 않는다.** 보이는 저장소를 읽지 않고 엔진의 기록을 저장소 상태로 보고, 그것을 기대로 쓴다. 기록은 `unconfirmed`면 새 상태, `unanswered`면 옛 상태다. 어느 쪽이 맞는지는 호스트의 기대 확인이 판정하고, 틀리면 `changed` → 다시 읽기다.
  - **역방향과 빈 폴더 정리는 미룬다.** `private recheckLater(item: 'w:…' | 'r:…')`가 `unconfirmedRecheckMs` 뒤 `enqueueWorkspace`·`enqueueRepo`를 부른다. 타이머는 `unref`하고 `halt()`가 지운다. 끝내기 때 버려져도 잃는 것은 곧 사라질 작업 공간의 변경과 git이 담지 않는 빈 폴더뿐이다.
- **보는 곳**(설계 5.5 목록):

| 곳 | 보는 것 | `stale`일 때 |
|---|---|---|
| `forwardFile` | 해시 비교(기록과 같으면 끝) 뒤, `repoRel`을 구한 직후 `unconfirmedAt(repoRel)` | 저장소를 읽지 않고 `writeRepo`. 기대는 기록이 있으면 `{ kind: 'nonce', nonce: entry.cipherNonce }`, 없으면 `absent` |
| `forwardDir`(루트 밖) | `unconfirmedAt(repoRel)` | 저장소를 읽지 않는다. 그 경로에 파일 기록이 있으면 기록의 nonce를 기대로 `remove`하고, `ok`일 때만 `mkdir`한다(`changed`면 Task 3 표대로). 기록이 없으면 `mkdir`한다(호스트에서 이미 있으면 `ok`). 자식 걷기는 지금처럼 한다 |
| `forwardMissing` | 기록마다 `unconfirmedAt(entry.repoRel)`. 끝의 저장소 폴더 정리 전에 `unconfirmedUnder(repoRel)` | 기록은 저장소를 읽지 않고 기록의 nonce를 기대로 `remove`. 정리는 건너뛰고 `recheckLater('w:'+plainRel)` |
| `reverse`(루트 밖) | `insideRepo` 뒤, `lstat` 전에 `unconfirmedAt(repoRel)`. `reverseFile`, `reverseDir`, `reverseMissing`, 사라진 이름이 모두 여기를 지난다 | `recheckLater('r:'+repoRel)` |
| `reverseMissing` | 기록마다 `unconfirmedAt(entry.repoRel)`. 끝의 작업 공간 폴더 정리 전에 `unconfirmedUnder(repoRel)` | 그 기록·정리만 건너뛰고 `recheckLater('r:'+repoRel)` |
| `settle` | `gitPathPair` 바로 뒤 `unconfirmedUnder(repoRel)` | `'unsettled'` |
| `mergeWrite` | `gitPathPair` 바로 뒤, 저장소 읽기(`regularFile`)와 따라잡기(`reverse`) 전에 `unconfirmedAt(repoRel)` | `'stale'` |
| `rekeyFile` | 읽기 전에 `unconfirmedAt(repoRel)` | `{ kind: 'changed' }` |

- [ ] **Step 1: 실패하는 시험을 쓴다** (`test/unconfirmed.test.ts`)

모두 `ScriptedWriter`다. 앞방향 시험은 엔진이 보내는 쓰기(`writes`의 연산과 기대)를 본다. 호스트의 판정은 Task 6이 시험한다. "늦게 보임"은 `next({ kind: 'unconfirmed' })`로 쓰기를 하지 않은 채 결과만 주고, 시험이 나중에 같은 쓰기를 `directRepoWriter`로 한 뒤 다시 읽기를 기다리는 것이다. "답 없음 뒤 늦게 반영"은 `next({ kind: 'unanswered' })`로 결과만 주고 쓰기를 미뤄 두었다가, 다시 시도가 오기 전에 그 쓰기를 하는 것이다. 시간은 `clock` 옵션과 `vi.useFakeTimers()`로 움직인다.
- `an unconfirmed put moves the record to the new nonce`
- `an echo that still reads the old nonce does not overwrite the workspace`(`reverseFile`)
- `a save while the old nonce still shows is written with the recorded nonce as expect and makes no conflict copy`(`forwardFile`)
- `a file turned into a folder while its put is unconfirmed sends remove with the recorded nonce, then mkdir`(`forwardDir`): `next({ kind: 'unconfirmed' }, { kind: 'ok' }, { kind: 'ok' })`. `writes`의 `remove` 기대가 첫 `put`의 nonce이고, 그 뒤가 `mkdir`이며 자식 `put`이 이어진다. 이어서 `remove`를 `changed`로 정한 경우에는 `mkdir`이 없다
- `a workspace delete while an unconfirmed put shows the old nonce removes the file with the recorded nonce`(`forwardMissing`): `next({ kind: 'unconfirmed' }, { kind: 'ok' })`. `writes[1]`이 `remove`이고 기대 nonce가 `writes[0]`의 nonce다. 기록이 없어지고 `repoDeletes === 1`
- `an unconfirmed new file that is not visible yet is not deleted from the workspace`(`reverseMissing`)
- `an unconfirmed new folder that is not visible yet is not pruned from the workspace`(`reverse` → `reverseMissing`의 폴더 정리)
- `an unconfirmed prune does not recreate the workspace folder`(`reverseDir`)
- `settlePath is unsettled while a write is unconfirmed`
- `writeMergeResult is stale while a write is unconfirmed, before it reads or catches up with the repo`
- `rekey counts changed while a write is unconfirmed`
- `an unanswered put that shows later is adopted without a conflict copy`(Review Focus 4): 다시 시도가 호스트에 가서 `changed`를 받고, 새 nonce가 보이면 기록이 그것으로 맞춰진다. 그사이 작업 공간이 더 바뀌었으면 그 바뀜이 새 nonce를 기대로 다시 `put`된다. 충돌 사본 0.
- `two unanswered puts in a row: whichever nonce shows is adopted without a conflict copy`: `next({ kind: 'unanswered' }, { kind: 'unanswered' }, { kind: 'changed' })`. 두 가지로 돌린다. (가) 시험이 첫 `put`의 쓰기를 한다. (나) 둘째 `put`의 쓰기를 한다. 그 뒤 작업 공간을 더 바꾼다. 보인 nonce의 기록(그 `put`의 해시)이 맞춰지고, 바뀐 내용이 그 nonce를 기대로 `put`된다. 충돌 사본 0
- `adopting an earlier mark keeps the marks sent after it`: 첫 `put`은 `unconfirmed`, 둘째 `put`(첫 nonce를 기대로)도 `unconfirmed`. 기록은 둘째 nonce다. 첫 nonce가 먼저 보이면 기록은 둘째 그대로이고 기억에 둘째가 남으며 그 경로는 `stale`이다. 둘째가 보이면 기억이 없어지고 기록은 둘째 그대로다. 충돌 사본 0
- `the retry of an unanswered put reaches the writer within the same fullRescan`: `fullRescan()`이 끝났을 때 `writes`에 그 경로의 `put`이 둘이다(미룬 타이머에 기대지 않는다. Grok 계획 검토 MUST)
- `adopting a write queues the workspace path`
- `an ok result drops an older memory at the same path`
- `a prune with levels 0 leaves no memory`
- `after the memory expires an old nonce that keeps showing is taken from the repo as before`
- `a third nonce clears the memory and is judged as before`
- `no memory is kept for ok results`

- [ ] **Step 2: 시험이 실패하는지 본다**

Run: `pnpm --filter @sbuild/sync test test/unconfirmed.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현한다**

위 형식과 표대로다. `repoMark`가 폴더를 `'dir'`로 돌려주게 바꾼다(`settle`의 비교는 두 때를 같은 함수로 보므로 영향이 없다).

- [ ] **Step 4: 시험이 통과하는지 본다**

Run: `pnpm --filter @sbuild/sync test` 뒤 `node scripts/test-linux.mjs`
Expected: PASS, 건너뛴 시험 0

- [ ] **Step 5: 판을 올리고 커밋한다**

커밋: `feat(sync): M7 Task 4 확인되지 않은 쓰기`.

---

### Task 5: 묶음 (`@sbuild/sync`) — Task 1이 요구함

Task 1 Step 6에서 하나씩 부른 호스트 반영이 직접 쓰기의 4.1–4.5배였다. 묶으면 1.70–1.84배다(`docs/superpowers/reports/2026-12-14-m7-spikes.md` S6). 한다.

**Files:**
- Modify: `packages/sync/src/engine.ts`, `packages/ext-workspace/package.json`(패치 판)
- Create: `packages/sync/test/batch.test.ts`

**Interfaces:**
- Produces: `SyncEngineOptions.batch?: { maxOps: number; maxBytes: number }`(없으면 묶지 않는다. 작업 공간 확장은 Task 8의 `REPO_BATCH_OPS`와 `REPO_BATCH_BYTES`를 준다. `maxOps`는 `MAX_REPO_OPS`를 넘지 않는다)

뒤로 미뤄 쓰기(설계 5.7): `fullRescan`과 `rekeyAll`이 도는 동안만 켠다. 그동안 `writeRepoOne`은 쓰기를 묶음에 넣고, 결과가 오면 할 일(상태, 계수, `noteChange`)을 함께 둔다. 묶음은 개수나 바이트 합이 상한에 닿을 때, 그 묶음에 든 경로를 다시 읽기 직전(Task 4의 `unconfirmedAt`과 같은 자리), 그 일이 끝날 때 보낸다. 결과는 쓰기마다 Task 3·4의 규칙을 따른다. 단 `failed`와 `unanswered`는 다시 시도 대신 그 경로를 `enqueueWorkspace`로 다시 넣는다(그 경로의 일은 이미 끝났다).

- [ ] **Step 1: 실패하는 시험을 쓴다**

- `a full rescan of 600 new files sends ten batches of at most 64`
- `a batch is sent once its outbox bytes reach maxBytes`
- `a batch is sent before a path in it is read again`
- `records change only when the batch result arrives`
- `a failed write in a batch requeues its path`
- `normal saves are not batched`

- [ ] **Step 2–5:** 실패 확인 → 구현 → `pnpm --filter @sbuild/sync test`와 `node scripts/test-linux.mjs` 통과 → 판 올림, 커밋 `feat(sync): M7 Task 5 전체 재검사와 재암호화의 묶음`.

---

### Task 6: 호스트의 확인과 반영 (`sbuild-ui`, 연결 전)

**Files:**
- Create: `packages/ext-ui/src/repo-apply.ts`, `packages/ext-ui/test/repo-apply.test.ts`

**Interfaces:**
- Consumes: Task 2의 `parseRepoApplyArgs`, `isWellFormedOp`, `isEncryptedRepoPath`, `RepoApplyResult`, `RepoOpResult`. `@sbuild/crypto`의 `parseHeader`, `HEADER_LENGTH`, `TAG_LENGTH`(형식만 읽는다)
- Produces(`packages/ext-ui/src/repo-apply.ts`, `vscode` 없음):
  - `interface RepoApplySession { clonePath: string; projectId: string; outboxPath: string }`
  - `interface RepoApplyFs`: 이 모듈이 쓰는 `node:fs/promises` 함수의 부분 집합(시험에서 `rename` 실패를 넣으려고). 기본 `node:fs/promises`
  - `class RepoApplier { constructor(session: RepoApplySession, opts?: { log?(line: string): void; fs?: RepoApplyFs; renameRetryMs?: readonly number[] }); apply(raw: unknown): Promise<RepoApplyResult>; close(waitMs: number): Promise<void> }`
  - `noSessionResult(raw: unknown): RepoApplyResult`(검사기를 통과하면 연산마다 `no-session`, 아니면 `{ invalid: true }`)
  - `cleanupHostSide(p: { clonePath: string; outboxPath: string }): Promise<{ outbox: number; temps: number }>`
  - `cleanupIfGone(p: { clonePath: string; outboxPath: string; containers(): Promise<number | undefined> }): Promise<{ outbox: number; temps: number } | 'skipped'>`: `containers()`가 정확히 `0`일 때만 `cleanupHostSide`를 부른다. Task 7의 세 곳(시작, 끝, 비정상 종료 뒤)이 모두 이것을 `cloneContainerCount(cloneId)`로 부른다

동작(설계 5.4, 5.6, 5.8):
- `apply`는 예외를 던지지 않는다. 검사기가 `undefined`면 `{ invalid: true }`다. 호출은 한 번에 하나씩, 받은 순서대로 처리한다. 한 호출 안의 연산도 순서대로 하나씩 하고, 앞 연산이 `ok`가 아니어도 뒤 연산을 그대로 한다(설계 5.3). 연산마다 먼저 `isWellFormedOp`를 보고, 아니면 그 연산만 `rejected`다.
- **`close(waitMs)`:** 곧바로 새 호출을 받지 않는다(연산마다 `no-session`). 처리 중인 호출을 `waitMs`까지 기다린 뒤 "정리 시작"을 표시한다. 그 뒤에 이름을 바꾸려는 연산은 바꾸지 않고 자기 임시 파일을 지운 뒤 `no-session`이다.
- **조상 확인:** 클론 루트 아래부터 대상의 부모까지, 있는 조각은 모두 `lstat`으로 진짜 폴더여야 한다. 아니면 `changed`다. 루트 자체는 보지 않는다.
- **`put`:** 설계 5.4의 1–8 그대로다. 1의 `lstat`이 일반 파일이 아니거나(링크, 폴더, 그 밖) 오류를 내면(`EACCES` 포함) 열지 않고 `failed`다. 컨테이너가 보낼 곳에 만든 링크는 Windows 호스트에서 대개 `lstat`·`open`이 `EACCES`이고, 가끔 Windows 심볼릭 링크로 보여 `open`이 대상을 따라간다(보고서 S4). 그래서 1(`lstat`)과 2(연 핸들이 같은 파일 ID)가 둘 다 필요하다. 7의 "정리 시작" 확인은 이름 바꾸기 바로 앞이다. 이름 바꾸기가 `EPERM`·`EBUSY`·`EACCES`이면 `renameRetryMs`대로 다시 하고, 다 실패하면 `failed`다. 어느 단계에서 끝나든 남은 임시 파일과 보낼 곳 항목을 지운다.
- **`remove`, `mkdir`, `prune`:** 설계 5.4 그대로다. `prune`은 클론 루트에서 멈춘다.
- **로그:** 결과가 모두 `ok`가 아닌 호출마다 `repo apply: ok=<n> changed=<n> rejected=<n> failed=<n> no-session=<n>` 한 줄, `invalid`이면 `repo apply: invalid arguments` 한 줄이다.
- **`cleanupHostSide`:** 보낼 곳의 모든 항목을 링크를 따라가지 않고 지운다. `readdir`의 `Dirent`가 폴더이고 `lstat`도 링크 아닌 폴더이면 안을 걸어 지운 뒤 `rmdir`한다. 그 밖은 `unlink`하고, `EPERM`이면 `rmdir`한다(컨테이너가 만든 폴더 링크는 `unlink`가 `EPERM`이고 `rmdir`이 링크만 지운다). `fs.rm`은 쓰지 않는다(링크가 `EACCES`로 보이는 대부분의 회차에서 먼저 `lstat`해 실패했다. 보고서 S4). 클론을 링크를 따라가지 않고 걸어(루트 `.git`은 건너뜀) `.sbtmp-`로 시작하는 일반 파일만 지운다. 직접 부르지 않고 `cleanupIfGone`을 거친다.

- [ ] **Step 1: 실패하는 시험을 쓴다** (`test/repo-apply.test.ts`)

클론은 임시 폴더, 암호문은 `@sbuild/crypto`의 `encryptFile`과 `encryptPath`로 만든다(같은 프로젝트 ID와 다른 프로젝트 ID). 결과에 경로나 이름이 없는 것은 모든 시험에서 `JSON.stringify(result)`에 클론 경로·항목 ID·이름이 없음으로 본다.
- `put copies a valid entry into the clone and deletes the outbox entry`
- `put answers changed when the target differs from expect, or is a folder or a link`
- `an outbox entry that is a link, a folder or a fifo fails without being opened and the clone is untouched`(`fs` 주입으로 `open`이 불리지 않음을 본다. 정션은 `runIf(win32)`. 심볼릭 링크는 만들 권한이 없는 Windows에서 건너뛴다. FIFO는 `skipIf(win32)`)
- `an outbox entry replaced between lstat and open fails`(`fs` 주입으로 `fstat` 불일치)
- `a bad magic, version, project id or a short entry fails and no temp file is created in the clone`
- `an entry changed during the copy fails`(`fs` 주입으로 복사 뒤 머리말이 달라짐)
- `an ancestor that is a symlink answers changed and nothing outside is touched`(`skipIf(win32)`)
- `an ancestor that is a junction answers changed and nothing outside is touched`(`runIf(win32)`, put·remove·mkdir·prune 모두)
- `a clone root that is a junction still applies`(`runIf(win32)`, Review Focus 5)
- `remove, mkdir and prune follow the table in design 5.4`
- `an op that is not ok does not stop the later ops in the same call`
- `prune never removes the clone root`
- `malformed arguments answer invalid and touch nothing`
- `an op with a bad path or entry id answers rejected and the other ops in the call still run`
- `results carry no path, name or entry id`
- `calls are handled one at a time in order`
- `after close new calls answer no-session and a call in progress still finishes`
- `a call still running when close stops waiting renames nothing and leaves no temp file`
- `a failure at each put step leaves no temp file and no outbox entry`
- `put and remove work under three 255-character folders`(Review Focus 1)
- `a rename that fails with EPERM twice is retried and succeeds`(Review Focus 2)
- `a rename that keeps failing answers failed and leaves no temp file`(Review Focus 2)
- `cleanupHostSide empties the outbox and removes only .sbtmp- regular files from the clone`
- `an outbox entry whose lstat fails with EACCES fails, and cleanup removes it with unlink or, on EPERM, rmdir`(`fs` 주입)
- `cleanupHostSide follows no link in the outbox or the clone`(링크 `skipIf(win32)`, 정션 `runIf(win32)`)
- `cleanupIfGone does nothing while a container of the clone exists or docker cannot say`(`containers()`가 `1`, `undefined`)

- [ ] **Step 2: 시험이 실패하는지 본다**

Run: `pnpm --filter sbuild-ui test test/repo-apply.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현한다**

조상 확인과 걷기는 `host-git.ts`의 `regularFileOrAbsent`처럼 조각마다 `lstat`한다. `Dirent.isDirectory()`를 먼저 믿지 않는다(설계 5.4). 파일 ID는 `lstat(p, { bigint: true })`와 `handle.stat({ bigint: true })`의 `dev`, `ino`로 비교한다. 확장 경로 형식(`\\?\`)은 쓰지 않는다. S3에서 Node가 888자 호스트 경로를 그대로 다뤘다(보고서 S3).

- [ ] **Step 4: 시험이 통과하는지 본다**

Run: `pnpm --filter sbuild-ui test`
Expected: PASS(Windows에서는 심볼릭 링크 시험이 건너뛰어지고 정션 시험이 돈다)

- [ ] **Step 5: 커밋한다**

커밋: `feat(ext-ui): M7 Task 6 호스트의 저장소 반영 확인`. `sbuild-ui`의 `src`만 바꾸므로 판은 올리지 않는다.

---

### Task 7: 호스트 연결 — 보낼 곳, 명령, 끝내기, 정리 (`sbuild-ui`)

`/repo`는 아직 쓰기 가능하다. 이 작업이 병합돼도 엔진은 지금처럼 직접 쓴다.

**Files:**
- Modify: `packages/ext-ui/src/container.ts`, `local-window.ts`, `container-window.ts`, `end-session.ts`, `end-rules.ts`, `extension.ts`, `prompt-ids.ts`, `package.json`(명령 기여), `docs/extension.md`, `AGENTS.md`(UI 명령 항목)
- Test: `packages/ext-ui/test/container.test.ts`, `end-rules.test.ts`, `prompt-ids` 관련 기존 시험

**Interfaces:**
- Consumes: Task 6의 `RepoApplier`, `noSessionResult`, `cleanupIfGone`. Task 2의 `UI_REPO`, `OUTBOX_ROOT`
- Produces(`container.ts`):
  - `hostDataDirs(...)`: `{ drafts: string; ignored: string; outbox: string }`(`<base>/SchrodingerBuild/outbox/<projectId>/<cloneId>`)
  - `checkMountPaths(p: { repoPath; draftsPath; ignoredPath; outboxPath })`
  - `runArgs`의 새 필드 `outboxPath: string`과 마운트 `type=bind,source=<outboxPath>,target=/outbox`(`/ignored` 바로 뒤)
  - `class DataDirOverlapError extends Error`
  - `checkDataDirsApart(p: { repoPath: string; dataDirs: readonly string[]; pathStyle?: PathStyle }): void`: 클론과 각 폴더가 서로 안에 있거나 같으면 던진다(대소문자 무시). `checkImportSource`의 겹침 비교를 함수 하나로 빼서 둘이 같이 쓴다.
  - `resolveDataDirsApart(p): Promise<void>`: 같은 확인을 `realpath`로 푼 경로로 한 번 더 한다(`resolveImportSource`와 같은 방법). 풀리지 않으면 던진다.
- Produces(`end-rules.ts`): `END_REPO_APPLY_WAIT_MS = 2_000`, `END_HOST_CLEANUP_TIMEOUT_MS = 5_000`, `END_CLEANUP_BUDGET_MS`에 둘을 더함
- Produces(`container-window.ts`): `applyRepo(raw: unknown): Promise<RepoApplyResult>`. `EndTarget.closeRepoApply(): Promise<void>`

연결(설계 5.1, 5.6, 5.8):
- **시작(`startEditingOnce`):**
  - 3단계(로그인 전)에 `checkMountPaths`(보낼 곳 포함)와 `checkDataDirsApart`를 한다. 겹치면 `dataDirOverlap` 알림을 띄우고 멈춘다.
  - 8단계의 폴더 만들기에 `outbox`를 더하고, 그 바로 뒤 `resolveDataDirsApart`를 한다.
  - `removeCloneContainers` 바로 뒤(기준 검사 `scanClone` 전)에 `cleanupIfGone`을 한다. `skipped`이면 로그 한 줄만 쓴다.
  - `runArgs`에 `outboxPath`를 넘긴다.
- **비정상 종료 뒤:** `checkLeftoverContainers`의 "돌지 않음" 갈래와 `cleanupContainer`에서, `cleanupIfGone`을 한다(`warnForeignAfterCrash` 전). 보낼 곳 경로는 `hostDataDirs`로 다시 구한다.
- **컨테이너 창:** `run()`에서 `WS.start`를 부르기 전에 `RepoApplier`를 만든다(`record.clonePath`, `record.projectId`, `hostDataDirs(...).outbox`). `applyRepo`는 `ending`을 보지 않는다. 반영기가 없으면 `noSessionResult(raw)`다.
- **`extension.ts`:** `UI_REPO.apply`를 등록한다. 컨테이너 창이 없으면 `noSessionResult(raw)`다. `package.json`에 명령과 `commandPalette`의 `"when": "false"`를 `sbuild.ui.git.*`처럼 더한다.
- **끝내기(`endSession`):** 4단계(`WS.stop`, 또는 `container_gone`으로 건너뜀) 바로 뒤 `await target.closeRepoApply()`(`END_REPO_APPLY_WAIT_MS`). 6단계에서 컨테이너가 지워진 것을 확인했으면(`removed`) 클론 검사 전에 `withTimeout(cleanupIfGone(...), END_HOST_CLEANUP_TIMEOUT_MS)`. 결과는 개수만 로그에 쓴다.
- **순서의 시험:** `end-session.ts`와 `container-window.ts`는 `vscode`를 가져와 시험에서 불러오지 못한다(AGENTS.md "시험"). 각 부품의 동작은 Task 6 시험이 고정한다(닫은 뒤 `no-session`, 처리 중인 호출은 끝남, 정리는 컨테이너 0개일 때만). 끝내기 안의 순서(4단계 동안 반영됨, 닫은 뒤 `no-session`, `removed` 뒤 `scanClone` 전 정리)는 Task 10 R2·R4가 확장 로그의 단계 줄 순서로 잰다.

- [ ] **Step 1: 실패하는 시험을 쓴다** (`test/container.test.ts`, `test/end-rules.test.ts`)

- `hostDataDirs returns an outbox folder beside drafts and ignored`
- `runArgs mounts the outbox at /outbox and checks its path like the others`
- `checkDataDirsApart refuses a data folder inside the clone, the clone inside a data folder, and a case-only difference`
- `resolveDataDirsApart refuses an overlap through a junction`(`runIf(win32)`), `… through a symlink`(`skipIf(win32)`)
- `the cleanup budget includes the repo apply wait and the host cleanup`(기존 합계 시험을 고친다)
- `dataDirOverlap is a known message id`

- [ ] **Step 2: 시험이 실패하는지 본다**

Run: `pnpm --filter sbuild-ui test test/container.test.ts test/end-rules.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현하고 연결한다**

위 연결대로다. `checkImportSource`는 동작이 바뀌지 않게 겹침 비교만 뺀다(기존 시험이 그대로 통과해야 한다).

- [ ] **Step 4: 시험이 통과하는지 본다**

Run: `pnpm --filter sbuild-ui test`
Expected: PASS

- [ ] **Step 5: 문서를 고치고 커밋한다**

`docs/extension.md`: "컨테이너 실행 조건과 이유" 표에 `/outbox` 줄, 사용자 데이터 폴더에 `outbox`, "끝날 때의 처리 순서"에 반영 닫기와 정리, 비정상 종료 뒤의 정리. `AGENTS.md` "지켜야 할 규칙"의 UI 명령 항목에 `sbuild.ui.repo.apply`가 받는 것(암호화된 경로, 항목 ID, nonce)과 돌려주는 것(결과별 값, 지운 단계 수). 커밋: `feat(ext-ui): M7 Task 7 보낼 곳과 반영 명령 연결`.

---

### Task 8: 작업 공간 확장의 호스트 반영 구현 (`sbuild-workspace`)

**Files:**
- Create: `packages/ext-workspace/src/host-repo-writer.ts`, `packages/ext-workspace/test/host-repo-writer.test.ts`
- Modify: `packages/ext-workspace/src/session.ts`, `src/extension.ts`, `package.json`(패치 판), `packages/ext-workspace/test/session.test.ts`

**Interfaces:**
- Consumes: Task 2의 `UI_REPO`, `OUTBOX_ROOT`, `RepoApplyArgs`, `parseRepoApplyResult`, `MAX_REPO_OPS`. Task 3·4의 `RepoWriter`, `RepoWrite`, `RepoWriteResult`. `@sbuild/crypto`의 `parseHeader`, `@sbuild/sync`의 `readCipherNonce`
- Produces(`host-repo-writer.ts`의 상수는 값 표의 값이고, Task 1이 고친 값을 쓴다):
  - `REPO_APPLY_TIMEOUT_MS = 30_000`, `VISIBLE_WAIT_MS = 250`, `VISIBLE_POLL_MS = 25`, `REPO_BATCH_OPS = 64`, `REPO_BATCH_BYTES = 32 * 1024 * 1024`
  - `type HostAnswer = { kind: 'answer'; value: unknown } | { kind: 'timeout' } | { kind: 'error' }`
  - `callHost(run: () => PromiseLike<unknown>, timeoutMs: number): Promise<HostAnswer>`
  - `class HostRepoWriter implements RepoWriter { constructor(deps: { outboxRoot: string; repoRoot: string; call(args: RepoApplyArgs): Promise<HostAnswer>; visibleWaitMs?: number; visiblePollMs?: number }) }`
  - `ControllerDeps.createRepoWriter?(): RepoWriter`, `ControllerDeps.outboxRoot?: string`
  - `NO_OUTBOX_MESSAGE`(값 표의 문구)

동작(설계 5.2, 5.5):
- `apply(writes)`:
  - `put`마다 항목 ID를 만들고 `/outbox/<id>`에 쓴다(값 표의 방식). 쓰다 실패하면 이미 쓴 항목을 지우고 오류를 던진다.
  - 연산을 만들어 부른다. 한 번에 `MAX_REPO_OPS`를 넘으면 나눠 부른다.
  - 답에 따른 결과:

| 답 | 결과 |
|---|---|
| `timeout` | 모두 `unanswered` |
| `error`, 모양이 틀린 답(`parseRepoApplyResult`가 `undefined`) | 모두 `failed` |
| `{ invalid: true }` | 모두 `rejected` |
| `changed`, `rejected`, `failed`, `no-session` | 그대로 |
| `ok` | 보일 때까지 기다린다(아래) |

  - **보일 때까지:** `put`은 `/repo`의 그 경로를 `readCipherNonce`로 읽어 쓴 버퍼의 nonce가 될 때까지, `remove`는 경로가 없어질 때까지, `mkdir`은 폴더가 보일 때까지, `prune`은 지운 폴더(시작 폴더부터 위로 `levels`개)가 모두 없어질 때까지다(`levels`가 0이면 기다리지 않는다). 한 호출의 `ok`들은 같은 기한(`visibleWaitMs`)을 나눠 쓴다. 기한 안에 보이면 `ok`, 아니면 `unconfirmed`다. `levels`는 그대로 넘긴다.
- `removeTemps()`는 `0`이다(호스트가 한다, 설계 5.8).
- `abort()`: 처리 중인 호출의 답을 기다리지 않고 그 호출의 쓰기를 모두 `no-session`으로 돌려준다. 그 뒤의 `apply`는 호스트를 부르지 않고 모두 `no-session`이다. 이미 쓴 보낼 곳 항목은 지우지 않는다(호스트가 반영 중일 수 있고, 끝의 정리가 지운다).
- **`session.ts`:** `deps.createRepoWriter`가 있을 때만, 엔진을 만들기 전에 `rootExists(outboxRoot)`를 본다. 없으면 `NO_OUTBOX_MESSAGE`를 띄우고 시작을 실패시킨다. 있으면 `createEngine`에 `repoWriter: deps.createRepoWriter()`를 넘긴다. 엔진의 `batch`(Task 5를 했을 때)도 여기서 넘긴다.
- **`extension.ts`:** `createRepoWriter: () => new HostRepoWriter({ outboxRoot: OUTBOX_ROOT, repoRoot: REPO_ROOT, call: (args) => callHost(() => vscode.commands.executeCommand(UI_REPO.apply, args), REPO_APPLY_TIMEOUT_MS) })`.

- [ ] **Step 1: 실패하는 시험을 쓴다** (`test/host-repo-writer.test.ts`, `test/session.test.ts`)

`call`은 가짜다. `directRepoWriter`로 임시 `/repo`에 실제로 쓰고 답을 만든다. 늦게 보임은 가짜가 답한 뒤 쓰기를 미루는 것이다.
- `put writes the ciphertext to the outbox and sends only the path, the entry id and the expect`
- `ok is returned only once the new nonce shows in the repo`
- `a write that does not show within the wait is unconfirmed`
- `remove, mkdir and prune wait for their own visible state`
- `a call that does not answer in time maps every write to unanswered`(Review Focus 4)
- `an invalid answer maps every write to rejected and a malformed answer to failed`
- `more writes than MAX_REPO_OPS are sent in several calls`
- `a failed outbox write removes the entries already written and throws`
- `removeTemps does nothing`
- `abort answers no-session to a call in flight and to later calls without calling the host`
- `a session with a repo writer does not start without the outbox folder`(`session.test.ts`)
- `a session without a repo writer starts as before`(`session.test.ts`)

- [ ] **Step 2: 시험이 실패하는지 본다**

Run: `pnpm --filter sbuild-workspace test test/host-repo-writer.test.ts test/session.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현하고 연결한다**

- [ ] **Step 4: 시험이 통과하는지 본다**

Run: `pnpm --filter sbuild-workspace test` 뒤 `node scripts/test-linux.mjs`
Expected: PASS, 건너뛴 시험 0

- [ ] **Step 5: 문서를 고치고, 판을 올리고 커밋한다**

`docs/extension.md`에 작업 공간 확장의 저장소 쓰기 문단(보낼 곳에 쓰고 반영을 부탁하며, 보인 뒤에만 끝난 것으로 본다). 커밋: `feat(ext-workspace): M7 Task 8 호스트 반영으로 저장소 쓰기`.

---

### Task 9: `/repo` 읽기 전용과 띄운 뒤 확인, 문서 (`sbuild-ui`)

**Files:**
- Modify: `packages/ext-ui/src/container.ts`(`runArgs`, `mountVerdict`), `docker.ts`(`containerMounts`), `local-window.ts`, `end-session.ts`·`session-scan.ts`(알림 문구), `prompt-ids.ts`, `clone-check.ts`(머리 주석), `AGENTS.md`, `docs/extension.md`, `docs/superpowers/specs/2026-11-28-m3b-dev-loop-design.md`(5.12, 9장 L7), `docs/superpowers/specs/2026-11-29-m4-git-diff-merge-design.md`(12장), `docs/superpowers/specs/2026-12-14-m7-clone-write-boundary-design.md`(상태, `[M7 구현]` 문단), `README.md`와 `README.ko.md`(위협 표에 클론 쓰기가 있으면)
- Test: `packages/ext-ui/test/container.test.ts`

**Interfaces:**
- Produces:
  - `runArgs`의 `/repo` 마운트: `type=bind,source=<repoPath>,target=/repo,readonly`
  - `mountVerdict(json: string): 'ok' | 'repo-writable' | 'no-outbox' | 'unreadable'`: `docker inspect --format '{{json .Mounts}}'`의 출력에서 `Destination`이 `/repo`인 항목의 `RW`가 `false`이고 `/outbox` 항목이 있으면 `ok`
  - `containerMounts(name: string): Promise<string | undefined>`(`docker.ts`, 실패면 `undefined`)

연결: `runContainer` 성공 뒤, Machine 설정을 쓰기 전에 `mountVerdict`가 `ok`가 아니면 컨테이너를 지우고 `repoMountUnsafe` 알림을 띄운 뒤 멈춘다. 로그에는 판정 값만 쓴다.

- [ ] **Step 1: 실패하는 시험을 쓴다**

- `runArgs mounts /repo read-only and keeps .git and its aliases read-only`
- `mountVerdict is ok only for a read-only /repo with /outbox present`
- `mountVerdict reads a writable /repo, a missing /outbox and unparsable output as not ok`
- `repoMountUnsafe is a known message id`

- [ ] **Step 2: 시험이 실패하는지 본다**

Run: `pnpm --filter sbuild-ui test test/container.test.ts`
Expected: FAIL

- [ ] **Step 3: 구현하고 연결한다**

- [ ] **Step 4: 시험이 통과하는지 본다**

Run: `pnpm --filter sbuild-ui test`
Expected: PASS

- [ ] **Step 5: 문서를 고친다** (설계 5.11)

- `AGENTS.md`: 편집 흐름 2(`/repo`는 읽기 전용이고 `/outbox`가 붙는다)·4(저장소 쓰기는 호스트의 `sbuild-ui`가 한다). "지켜야 할 규칙"의 "엔진이 저장소에 쓰는 항목은…"을 "클론에 쓰는 곳은 `repo-apply.ts`뿐이다. 받는 형식(`isEncryptedName`)을 바꾸면 클론 검사(`clone-check.ts`)도 바꾼다"로 바꾼다.
- `docs/extension.md`: "컨테이너 실행 조건과 이유"의 `/repo` 줄, "호스트 클론 검사"의 첫 문단과 L7 문단, "알려진 한계"(재암호화의 틈이 호스트 한 프로세스 안으로 줄어듦, `sbuild-ui`가 죽으면 저장했지만 반영되지 않은 내용을 잃음, 다른 확장도 반영 명령을 부를 수 있음, 확인되지 않은 쓰기 동안 같은 경로의 판단이 미뤄짐).
- M3-B 설계 5.12·9장 L7, M4 설계 12장에 `**[M7 구현]**` 문단. M7 설계에 "계획에서 정한 값"을 `**[M7 구현]**` 문단으로 옮기고 상태를 "구현(실측 전)"으로 바꾼다.
- `clone-check.ts` 머리 주석: 쓰기 가능한 마운트 설명을 "호스트 반영만 클론에 쓴다, 이 검사는 뒷받침이다"로 고친다. 검사 규칙은 바꾸지 않는다(설계 5.9).
- 알림 문구(설계 5.9 "컨테이너가 썼다는 뜻이 있으면 고친다"). 알림 ID는 그대로다. 문구를 고정한 시험(`session-scan.test.ts` 등)도 같이 고친다.
  - `cloneForeignEntries`(`end-session.ts`), `cloneForeignEntriesDuringSession`(`session-scan.ts`), `cloneForeignEntriesAfterCrash`(`local-window.ts`)의 "컨테이너 안에서 돈 코드가 만든 것일 수 있습니다(…으니 확인하세요)" → "편집 세션 중에 생긴 것입니다. 직접 만든 것이 아니면 확인하세요."
  - `cloneForeignEntriesAtStart`의 "지난 세션의 컨테이너 안에서 돈 코드가 만든 것일 수 있으니 확인하세요" → "직접 만든 것이 아니면 확인하세요". M7 이전 세션이 남긴 항목일 수도 있으므로 원인을 말하지 않는다.
  - 나머지 문장(편집기로 열지 말 것, 파일 탐색기 주의, `git add` 금지)은 그대로 둔다.
- README와 `README.ko.md`의 위협 표에 클론 쓰기 항목이 있으면 같이 고친다.

- [ ] **Step 6: 커밋한다**

커밋: `feat(ext-ui): M7 Task 9 저장소 마운트 읽기 전용`.

---

### Task 10: 실측 R1–R7과 보고서

**Files:**
- Modify: `packages/ext-ui/src/dev-queue.ts`, `dev-harness.ts`, `scripts/e2e/m3b.mjs`, `scripts/e2e/m3b/queue-w8-scan.json`, `scripts/e2e/README.md`, `docs/operations/plaintext-locations.md`(보낼 곳: 암호문만, 위치와 정리 시점)
- Create: `scripts/e2e/m3b/queue-m7-*.json`, `docs/superpowers/reports/<측정일>-m7-e2e.md`
- Test: `packages/ext-ui/test/dev-queue.test.ts`, `scripts/e2e/m3b.test.mjs`

**Interfaces:**
- Produces: 큐 단계 `repoApply`(`window: 'container'`, `label`, `ops`, `expect: Array<'ok' | 'changed' | 'rejected' | 'failed' | 'no-session'> | 'invalid'`). 하네스가 `sbuild.ui.repo.apply`를 그 인자로 부르고 결과의 종류만 비교한다. `ops`의 경로는 형식만 맞는 이름(예: `'a'.repeat(28)`), 항목 ID는 고정 16진수다. `m3b.mjs`의 호스트 쪽 준비 `plantJunction`(세션 전에 클론 안에 형식이 맞는 이름의 정션을 만들어 클론 밖 폴더를 가리키게 하고, 측정 뒤 그 폴더의 해시가 그대로인지 본다)

- [ ] **Step 1: 하네스를 넓힌다 (TDD)**

`dev-queue.test.ts`에 `repoApply` 구문 분석 시험(받는 모양, 틀린 `expect`·`ops` 거부)과 `m3b.test.mjs`에 `plantJunction` 시험을 먼저 쓰고 구현한다. `queue-w8-scan.json`의 심기 단계는 컨테이너에서의 쓰기가 실패하는 것(`expectExit` 1)으로 바꾸고, 경고 확인은 호스트 쪽 심기(`m3b.mjs`의 기존 `plantHost`처럼)로 옮긴다.

- [ ] **Step 2: 실측한다** (Cursor와 VS Code 1.144 이상, `onprem.mjs`)

| 실측 | 무엇을 보면 통과인가 |
|---|---|
| R1 | `containerCheck`로 `/repo`에 파일·`.vscode`·`.gitattributes`·하위 `.git` 만들기, 기존 암호문 바꾸기·지우기·이름 바꾸기, `/repo/.GIT/config`·`/repo/GIT~1/config` 쓰기가 모두 0이 아닌 종료 코드. 다른 이름 마운트를 뺀 일회용 컨테이너의 결과는 기록만 한다 |
| R2 | Go 큐를 두 편집기로: 편집·저장·다시 열기, 호스트 `git pull` 반영, M4 병합 충돌 해결, 임시본, 충돌 사본, 재암호화, 가져오기. 끝내기 바로 앞의 저장이 클론에 있다(설계 5.6). 확장 로그에서 끝내기 단계 줄이 `WS.stop` → 반영 닫기 → 컨테이너 삭제 → 정리 → 클론 검사 순서다(Task 7). 명령 상한(30초)에 걸린 횟수를 로그로 센다 |
| R3 | `repoApply`로 보낼 곳의 링크(컨테이너가 만든 심볼릭 링크), 틀린 머리말, 다른 프로젝트 ID는 `failed`, 형식이 아닌 이름은 `rejected`(같은 호출의 다른 연산은 `ok`), 모양이 틀린 인자는 `invalid`. `plantJunction` 아래 경로의 `put`·`remove`·`mkdir`·`prune`은 `changed`이고 정션 밖 폴더의 해시가 그대로. 시작·끝 정리 뒤에도 그대로 |
| R4 | 반영 도중 편집기를 강제 종료한다. 클론에 반쯤 쓴 최종 파일이 없고, 다음 로컬 창이 보낼 곳과 `.sbtmp-`를 지우고, 클론 검사가 깨끗하다 |
| R5 | 파일 5,000개·50 MiB 안팎의 같은 기준 트리로 가져오기와 재암호화 시간을 `master` 빌드와 새 빌드에서 잰다. 2배 이내. 넘으면 Task 5(안 했으면)를 하거나 설계 5.12대로 멈춘다 |
| R6 | 호스트 경로가 260자를 넘는 깊은 폴더의 파일을 편집·저장하고, 호스트 `git status`가 그 변경을 본다. Git for Windows의 기본 설정(`core.longpaths` 없음)에서는 그 폴더를 열지 못해 변경을 보지 못한다(보고서 S3, 지금의 직접 쓰기도 같다). 기본 설정과 `core.longpaths=true` 둘 다 적고, 알려진 한계로 `docs/extension.md`에 적는다 |
| R7 | 표준 canary 검색과 충돌 덤프 검사(`wsl-crashes` 새 파일 0개). 보낼 곳 폴더에도 canary 0건 |

- [ ] **Step 3: 보고서를 쓰고 정리한다**

보고서는 기존 실측 보고서의 모양(요약, 조건, 결과 표, 편차)을 따른다. 측정한 날 push한다. 컨테이너·이미지·프로필을 지우고 메모리를 회수한다. 설계 상태를 "구현과 실측 완료"로 바꾸고, 로드맵 W10 표의 순서 1에 끝났음을 적는다.

- [ ] **Step 4: 커밋한다**

커밋: `docs(report): M7 Task 10 실측 R1–R7`. 하네스 코드는 `feat(e2e): M7 Task 10 반영 명령 실측 하네스`로 따로 커밋해도 된다.
