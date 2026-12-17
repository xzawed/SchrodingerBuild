# M12 편집기 없이 도는 `sbuild test`와 시험 리포트 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `sbuild test [<대상>]`이 보호된 클론을 일회용 컨테이너에서 풀어 대상의 시험 명령을 돌린다. 시험이 스스로 끝나면 설정에서 고른 리포트 파일만 거른 뒤 출력 폴더의 `<UTC>-<8 hex>.reports/`로 꺼낸다.

**Architecture:**
- **CLI(`packages/cli/src`):**
  - 설정의 `test` 절(`targets.ts`)과 명령줄(`args.ts`).
  - 출력 폴더의 실제 경로 검사, 시작할 때 `.partial` 정리, 확정 이름 바꾸기(`report-dir.ts`).
  - 흐름(`test-command.ts`). 빌드와 같은 토큰(용도 `build`), tmpfs 볼륨, 감시 아래 컨테이너를 쓴다.
- **도우미(`packages/cli/src/helper`):** `test` 모드를 더한다.
  - 풀면서 소스의 경로와 해시를 적고, 키를 지운 뒤 `ready`를 보낸다.
  - `export`를 받으면 리포트를 고르고 거른 뒤(`reports.ts`) `<이름>.reports.partial`에 쓰고 `exported`를 보낸다.
  - 이름은 바꾸지 않는다. 확정은 CLI가 호스트에서 한다.

판단 로직은 Docker 없이 시험한다(`reports.ts`, `report-dir.ts`, `test-command.ts`는 `test/fake-docker.ts`로). 실제 Docker는 CI `cli-docker`(Linux)와 실측(Task 9, Windows Docker Desktop)으로 잰다.

**Tech Stack:** Node 22, TypeScript ESM, Vitest, pnpm, esbuild, Docker Desktop(WSL2), 실제 Docker 시험(`SBUILD_DOCKER_TESTS=1`). 해시는 Node 내장 `crypto`(SHA-256). 새 npm 의존성은 없다. 감시(Go)는 바꾸지 않는다.

**Spec:** `docs/superpowers/specs/2026-12-17-m12-sbuild-test-design.md`(요청자 승인 2026-12-17). 상위는 로드맵 7장 W10 순서 6, M3-A 설계. 이 계획은 M12 설계의 절 번호로 근거를 단다. Grok 계획 검토(MUST 7·SHOULD 9·NIT 5)와 재검토의 NIT 3(열기 플래그 표기, Task 3 시험 명령, 두 번째 Ctrl+C 시험이 경주 없이도 통과함)을 반영했다: 작업마다 타입 검사가 통과하도록 `Frame` 분기를 Task 3으로, Windows의 열기 플래그, 시한·예산·확정 실패 시험의 이음매, 통합 시험의 호스트 소유자, 리포트 오류의 `reports[N]` 문구, 버퍼된 `exported` 시험의 방법, `parseArgs` 연결 시험, 두 번째 Ctrl+C, Go 예제의 폴더, CI 목록과 잡 시간.

| Task | 무엇 | 설계 |
|---|---|---|
| 1 | 스파이크 S1·S2와 보고서 | 7.1, 5.9 |
| 2 | 설정의 `test` 절과 명령줄 해석 | 5.2, 5.7 |
| 3 | 도우미 키 틀과 풀기 기록 | 5.4 |
| 4 | 리포트 고르기와 거름 | 5.4 |
| 5 | 리포트 쓰기와 도우미 `test` 모드 | 5.4 |
| 6 | 출력 폴더, 시작 정리, 확정 이름 바꾸기, 도우미 인자 | 5.3의 1·2·6·11·12 |
| 7 | `sbuild test` 흐름, 문서, 실제 Docker 시험 | 5.3, 5.6, 5.8, 5.10, 6 |
| 8 | 예제 시험과 실측 하네스 | 7.2 |
| 9 | 실측 T1–T8, 보고서, 문서 마무리 | 7.2, 5.9 |

## 계획에서 정한 값

설계 9장(구현자 재량)과 설계가 비워 둔 값이다. 스파이크가 정하는 칸은 Task 1이 채우고, 그 커밋에서 이 표를 고친다. Task 9가 설계의 해당 절에 `**[M12 구현]**`으로 옮긴다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 모듈 | 도우미: `helper/reports.ts`(`collectReports`, `writeReports`), `helper/remove.ts`(`removeTreeNoFollow`, CLI도 쓴다). CLI: `report-dir.ts`, `test-command.ts`. 빌드와 나눠 쓰는 것은 `build-command.ts`가 이미 내보내는 `loginForJob`, `failure`, `assertBinds`, `redeemedKeys`와 새로 내보내는 `utcStamp(nowMs)`(`bundleFileName`이 쓴다), `HELPER_SETTLE_MS` | 설계 9장 |
| 키 틀 | `TestFrame { mode: 'test'; projectId; pingDeadlineSec; deks; nameKey; test: { dir: string; reports: string[] }; owner?: { uid: number; gid: number } }`. JSON 키는 `mode, projectId, pingDeadlineSec, deks, test`이고, `owner`는 있을 때만 넣는다. 키는 `deks` 다음 이름 키 순서다(빌드와 같다). `reports`는 0–`LIMITS.artifacts`개이고 `isArtifact`로 검사한다. `uid`·`gid`는 0–2147483647 정수 | 설계 5.4 |
| 명령과 이름 | `export strict <이름>`, `export partial <이름>`. 이름은 `REPORTS_NAME = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/`(`helper/frame.ts`)에 맞아야 한다. `ready` 전의 `export`와 두 번째 `export`는 `BAD_COMMAND`다. CLI의 `reportsDirName(nowMs)`는 `${utcStamp(nowMs)}-${8 hex}`다 | 설계 5.3의 10, 5.4 |
| 사건 | `ready {files, bytes, skipped}`(빌드와 같다), `exported {files, bytes, missing: number[]}`, `error {code, pattern?}` | 설계 5.4 |
| 오류 코드 | 새 코드: `FROM_SOURCE`, `LINKED`, `SOURCE_COPY`, `TOO_MANY`, `TOO_BIG`. 이미 있는 것을 그대로 쓰는 경우: `NOT_REGULAR`, `NO_MATCH`, `BAD_NAME`, `WRITE_FAILED`(`/reports`에 쓰기·`fchown` 실패, 이미 있는 `.partial`) | 설계 5.4 |
| 리포트 상한 | `REPORT_LIMITS = { files: 1000, fileBytes: 8 MiB, totalBytes: 64 MiB }`(`helper/reports.ts`). 경계값(정확히 8 MiB, 1000개)은 받는다. S1에서 확정했다: 상한의 쓰기는 최대 12.7초, 지우기는 1초 미만(`2026-12-17-m12-spikes.md`) | 설계 5.4, S1 |
| 도우미 경로 | `HELPER_PATHS.reports = '/reports'`, `HelperIO.paths.reports` | 설계 5.3의 6 |
| 대소문자 겹침 | 전체 경로와 그 폴더 접두사마다 접어 견준다. 접기는 코드 포인트마다 `toUpperCase()`(로캘 없음)가 한 코드 포인트일 때만 그것으로 바꾸고, 아니면 그대로 둔다(S2: NTFS는 `ß`를 `SS`로 접지 않는다. `ς`는 `σ`와 겹친 것으로 보아 NTFS보다 더 거절한다). 바인드는 폴더의 겹침을 조용히 합치므로(`Dir/x`+`dir/y`) 폴더 접두사 검사가 있어야 한다. 시험에 `ß.xml`+`SS.xml`은 받음, `σ.xml`+`ς.xml`은 `BAD_NAME`을 더한다 | 설계 9장, S2 |
| 확정 재시도 | `COMMIT_RETRY_DELAY_MS = 250`, `COMMIT_BUDGET_MS = 60_000`(재시도 전체를 시각으로 잰다). S1에서 확정했다: Docker의 파일 공유는 이름 바꾸기를 거부하지 않았고(컨테이너가 살아 있을 때도), 거부는 탐색기가 `.partial` 안의 하위 폴더를 열고 있을 때의 `EPERM`뿐이었다 | 설계 5.3의 11, S1 |
| 시작 정리 | `PARTIAL_SWEEP_AGE_MS = 600_000`. 이름은 `/^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}\.reports\.partial$/`에 맞아야 한다 | 설계 5.3의 2 |
| 도우미가 끝나기를 기다림 | `exported` 뒤 `job.settle('helper', HELPER_SETTLE_MS)`(5초, 빌드와 같은 값). 그 시간이 지나도 이름 바꾸기를 시작한다. 공유가 놓기를 기다리는 것은 재시도다 | 설계 5.3의 11 |
| 호스트 소유자 | `CommandDeps.hostOwner(): { uid: number; gid: number } \| undefined`. 실제 구현은 `win32`이거나 `process.getuid`가 없으면 `undefined`다 | 설계 5.4 |
| `test` 없는 대상 | `UsageError('대상 <이름>에 test 절이 없습니다')` → 종료 코드 2 | 설계 5.2 |
| 문구 | 새 함수: `reportsSaved(dir, files, bytes)`는 `리포트: <경로> (파일 N개, N바이트)`, `reportsMissing(patterns)`는 `리포트 패턴에 맞는 파일이 없어 건너뜀: reports[0], reports[2]`, `reportsNotSaved()`는 `리포트를 꺼내지 못했습니다`. `helperFailed(code, detail, list: 'artifacts' \| 'reports' = 'artifacts')`: 새 코드 다섯의 한국어 문구를 더하고, `pattern`이 있으면 `NO_MATCH`만이 아니라 모든 코드에 `<list>[N]`을 붙인다. 빌드는 그대로 `artifacts[N]`, 시험은 `reports[N]`이다. 시험(`'reports'`)에서는 다시 쓰는 코드의 빌드 문구("결과물", "봉인 파일", `artifacts`)를 쓰지 않는다: `NO_MATCH` `리포트 패턴에 맞는 파일이 없습니다`, `NOT_REGULAR` `리포트가 심볼릭 링크나 특수 파일이거나 시험 폴더가 링크입니다`, `BAD_NAME` `리포트 이름을 쓸 수 없습니다(Windows 장치 이름, 끝의 점이나 공백, 예약 문자, 제어 문자, NFC가 아님, 대소문자만 다른 이름)`, `WRITE_FAILED` `리포트 폴더에 쓰지 못했습니다`. 시험: `helperFailed uses report wording for reused codes in test mode` | 설계 5.6, 5.8 |
| 시험 이음매 | `HelperIO.beforeReportWrite?: () => Promise<void>`(도우미가 리포트 파일마다 쓰기 전에 기다린다, `writeReports`의 `beforeFile`로 넘긴다), `commitReports`의 `rename`·`now`·`sleep`, `testCommand`의 `p.commit?: { rename?; now?; sleep? }`(그대로 `commitReports`에 넘긴다), `sweepPartials`의 `lstat` | Grok 계획 검토 |
| 열기 플래그 | `readNoFollow`처럼 `constants.O_NOFOLLOW ?? 0`, `O_NONBLOCK ?? 0`, `O_DIRECTORY ?? 0`로 쓴다. Windows에는 이 값들이 없어, 그대로 OR하면 `NaN`이라 `open`이 던진다(Windows에서 도는 시험과 가짜 Docker의 도우미) | `helper/tree.ts:37` |
| 판 올림 | 없다. 도우미 이미지 태그는 내용 해시를 담고, 작업 공간 번들은 바꾸지 않는다 | AGENTS.md |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). 스파이크와 실측도 Claude가 한다.
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`). 지적은 코드와 실측으로 확인한 뒤 반영한다.
- **요청자에게 묻는 것:** 설계 5.9의 멈춤 조건에 걸릴 때만이다. 그때는 다른 방법으로 바꾸지 않고 결과와 선택지를 낸다.
- **병합:**
  - 조건은 CI 통과, Grok 검토 반영, Cursor 승인이다. 그다음 AGENTS.md "작업 방식"의 병합 순서를 따른다: `gh pr merge <N> --merge` → 이 브랜치를 기준으로 한 PR의 기준 바꾸기 → `git push origin --delete` → worktree와 브랜치 지우기.
  - 요청자가 후속 작업 PR의 병합을 허락했다(2026-12-17).
  - Approval Agent가 `Risk: high`로 보면 그 PR의 병합 허락을 요청자에게 묻고, 받은 허락을 병합 전에 PR 댓글로 남긴다.
- **순서:** 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9. 2와 3–5는 서로 기대지 않지만 같은 패키지라 차례로 한다.
- **Docker를 쓰는 단계**(Task 1, 7의 통합 시험, 9)는 CLAUDE.md "가상화 자원"을 따른다. 만든 것은 `project=SchrodingerBuild` 라벨이나 `sbuild-` 접두사로 골라 지운다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **결정(설계 10장, 승인):** 평문 리포트는 출력 폴더의 `<UTC>-<8 hex>.reports/`에만 둔다. POSIX 호스트에서는 그 사용자 소유의 `0700`(폴더)·`0600`(파일)이다. `CHOWN` 권한은 `test` 모드 도우미에만 준다. `run`은 그대로 필수다. `--network`, `-e`, `--env-file`, `-v`, `--`는 넣지 않는다.
- **바꾸지 않는 것:** 서버, 마이그레이션, 토큰 용도(`build`를 쓴다), 편집기 확장, `images/`, 감시(Go), `cleanup.ts`의 볼륨 규칙, `timing.ts`, `sbuild build`·`sbuild run`의 동작. 빌드 출력 폴더를 실제 경로로 보는 것은 후속이다(11장).
- **시험 컨테이너:** `buildRunArgs` 그대로 만든다. 호스트 바인드는 감시 바이너리 하나뿐이다. 클론과 출력 폴더는 붙이지 않는다(A4).
- **비밀(A2):** 키는 키 틀로만 넘긴다. 쓴 뒤 CLI의 사본을 0으로 채운다. 도우미는 `ready` 전에 DEK와 이름 키를 지운다. 키와 토큰은 컨테이너 인자, 환경 변수, 라벨, 파일, 로그에 넣지 않는다.
- **링크:** 도우미와 CLI의 모든 지우기는 링크를 따르지 않는다(`removeTreeNoFollow`). 경로로 `chown`하지 않고, `O_NOFOLLOW`로 연 설명자에 `fchown`한다. 걷기는 `/work`부터 `src`와 `dir`의 조각마다 `lstat`으로 본다.
- **메시지(설계 5.8):** 넣는 것은 고정 문구, 개수, 코드, 패턴 번호, 사용자가 준 경로, 대상 이름, 리포트 폴더 경로뿐이다. 리포트 파일 이름과 패턴 값은 넣지 않고, 오류 객체를 통째로 찍지 않는다. 도우미 사건에 경로를 넣지 않는다.
- **A5:** 취소(Ctrl+C, 출력을 받는 쪽이 닫힘, 세션 끝)에서는 `export`를 보내지 않는다. 확정은 끝난 호스트 이름 바꾸기이고, 시도마다 그 직전에 `signal.aborted`를 본다.
- **문서:** 동작을 바꾸는 PR이 `docs/cli.md`, `docs/operations/plaintext-locations.md`, README 둘(영어 원문과 `README.ko.md`)을 함께 고친다. 문구는 한국어이고 코드·주석은 영어다.
- **작업마다:** Step 4에서 `pnpm --filter @sbuild/cli typecheck`도 돌린다. 각 작업은 혼자 병합돼도 CI(타입 검사, Windows·Linux 시험)가 통과해야 한다.
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm --filter @sbuild/cli test`, `node scripts/test-linux.mjs`(CLI 시험에 건너뜀이 없어야 한다)를 돌리고 숫자를 PR 본문에 적는다. 실제 Docker 시험은 CI `cli-docker`가 돌린다.

## Review Focus

1. **패턴이 폴더 이름 그대로일 때:** `reports: [target/surefire-reports]`처럼 `*` 없는 패턴이다. 사람은 그 폴더 아래 파일이 모두 나오기를 기대한다(`compileGlob`의 "그 경로와 그 아래").
   - → Task 4 `a literal pattern exports every file under that folder`
2. **두 패턴이 같은 파일에 맞을 때:** `reports: ['out/*.xml', 'out/junit.xml']`. 사람은 파일이 한 번만 나오고, 걸리면 첫 패턴 번호가 보이기를 기대한다.
   - → Task 4 `a file two patterns match is exported once and blamed on the first`
3. **클론의 하위 폴더에서 실행:** `services/api`에서 `sbuild test`를 부른다. 사람은 기본 출력 폴더가 클론 루트 옆(`<클론>-sbuild-out`)이고 클론 안이 아니기를 기대한다.
   - → Task 6 `the default reports folder is next to the clone root when run from a subfolder`
4. **시험 명령이 이미지에 없음:** `docker run`의 127이다. 사람은 127로 끝나고, 리포트 폴더가 생기지 않고, 빠진 패턴이 번호로 보이기를 기대한다.
   - → Task 7 `a test that fails before writing reports exits with its code and makes no folder`
5. **상한의 경계:** 정확히 8 MiB인 리포트, 정확히 1000개다. 사람은 경계값이 받아지고 하나 넘으면 거절되기를 기대한다.
   - → Task 4 `limits accept the boundary and refuse one more`

## File Structure

| 경로 | 책임 | 작업 |
|---|---|---|
| `docs/superpowers/reports/<측정일>-m12-spikes.md`(새) | 스파이크 결과 | 1 |
| `packages/cli/src/targets.ts`, `src/args.ts`(`parseTestArgs`), `test/targets.test.ts`, `test/args.test.ts` | `test` 절, 명령줄 해석 | 2 |
| `packages/cli/src/helper/frame.ts`, `src/helper/tree.ts`, `test/helper-frame.test.ts`, `test/helper-tree.test.ts` | `TestFrame`, `REPORTS_NAME`, 풀기 기록 | 3 |
| `packages/cli/src/helper/reports.ts`(새, 고르기), `src/helper/errors.ts`, `src/messages.ts`(새 코드 문구), `test/helper-reports.test.ts`(새) | 고르기와 거름 | 4 |
| `packages/cli/src/helper/remove.ts`(새), `src/helper/reports.ts`(쓰기), `src/helper/main.ts`, `src/helper/paths.ts`, `test/fake-docker.ts`(`paths.reports`), `test/helper-reports-write.test.ts`(새), `test/helper-main.test.ts` | 쓰기, 지우기, `test` 모드 | 5 |
| `packages/cli/src/report-dir.ts`(새), `src/docker-args.ts`, `test/report-dir.test.ts`(새), `test/docker-args.test.ts` | 출력 폴더, 정리, 확정, 도우미 인자 | 6 |
| `packages/cli/src/test-command.ts`(새), `src/args.ts`, `src/main.ts`, `src/job.ts`(`CommandDeps.hostOwner`), `src/messages.ts`, `src/build-command.ts`(`utcStamp`), `test/command-fixtures.ts`, `test/test-command.test.ts`(새), `test/docker.integration.test.ts`, `docs/cli.md`, `docs/operations/plaintext-locations.md`, `README.md`, `README.ko.md` | 흐름, 문서, 통합 시험 | 7 |
| `examples/rust`, `examples/go`, `examples/python`, `examples/schrodinger.yml`, `scripts/e2e/m12.mjs`(새), `scripts/e2e/m12.test.mjs`(새), `scripts/e2e/m3a.mjs`(함수 내보내기), `scripts/e2e/fixtures/m12-filters/`(새), `scripts/e2e/README.md` | 예제 시험과 하네스 | 8 |
| `docs/superpowers/reports/<측정일>-m12-e2e.md`(새), 설계, 로드맵 | 실측과 마무리 | 9 |

---

### Task 1: 스파이크 S1·S2와 보고서

근거: 설계 7.1, 5.9. 버리는 코드다. 스파이크 코드는 세션의 scratchpad에 두고 커밋하지 않는다. 커밋하는 것은 보고서, 이 계획의 "계획에서 정한 값", 설계 7.1 끝의 `**[M12 스파이크]**` 문단뿐이다.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m12-spikes.md`
- Modify: 이 계획의 "계획에서 정한 값"(상한, 확정 재시도, 대소문자 접기), 설계 7.1

**Interfaces:**
- Produces: `REPORT_LIMITS`의 확정값(Task 4), `COMMIT_RETRY_DELAY_MS`·`COMMIT_BUDGET_MS`(Task 6), 대소문자 접기 규칙과 바인드가 거부하는 이름의 목록(Task 4)

- [ ] **Step 1: S1 쓰기, 이름 바꾸기, 지우기(Docker Desktop, Windows 바인드).** `packages/cli/helper/Dockerfile`의 기반 이미지로 컨테이너를 띄운다. 조건은 다음과 같다.
  - `--label project=SchrodingerBuild`, `--cap-add DAC_OVERRIDE --cap-add CHOWN`, `--ulimit core=1`.
  - scratchpad 폴더를 `/reports`에 바인드한다.
  - 스크립트는 설계 5.4의 쓰기를 흉내 낸다: `0700` 폴더, `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW`로 연 `0600` 파일, 파일 사이마다 신호 보기, 멈추면 지우고 5초 유예 뒤 끝내기.

  잴 것:
  - `<이름>.reports.partial`에 파일 1000개(각 64 KiB)와 8개(각 8 MiB)를 쓰는 시간.
  - **호스트의 Node**가 그 폴더를 `.reports`로 바꾸는 시간과 거부 횟수, 오류 코드. 세 경우를 잰다: (가) 컨테이너가 살아 있을 때, (나) 끝난 직후, (다) 탐색기로 그 폴더를 열어 둔 채.
  - 링크를 따르지 않는 지우기(`lstat` 뒤 `rm({ recursive: true })`)의 시간.
  - 1000개를 쓰는 도중 `abort`를 보냈을 때, 5초 안에 멈추고 `.partial`이 지워지는지.

  멈춤(설계 5.9): 다시 시도해도 이름을 믿을 만하게 바꾸지 못하거나, 상한의 쓰기·지우기가 60초를 넘는다.
- [ ] **Step 2: S2 이름(같은 바인드).** 컨테이너 안에서 다음을 하고, 각 결과(성공 여부, `errno`)와 호스트의 `readdir`로 보이는 이름을 적는다.
  - `A.xml`을 만든 뒤 `a.xml`을 `O_EXCL`로 만든다.
  - `NUL`, `CON.txt`, `foo.`, `foo `(끝 공백), `a:b`, `a<b`를 만든다.
  - `é`/`É`, `σ`/`ς`/`Σ`, `ß`/`ẞ`/`SS` 쌍을 만든다.

  거부 목록이 이 바인드에서 생기는 문제를 다 덮는지 본다. 대소문자 접기가 `toUpperCase()`와 다르게 겹치는 쌍이 있으면 그 규칙을 표에 적는다.
- [ ] **Step 3: 보고서와 값.** 보고서(조건, 결과, 멈춤 조건 판단, 정리)를 쓰고 "계획에서 정한 값"과 설계 7.1을 고친다. 띄운 컨테이너와 이미지는 `project=SchrodingerBuild` 라벨로 골라 지우고, scratchpad의 쓴 폴더도 지운다.
- [ ] **Step 4: 커밋과 PR.** `docs(report): M12 Task 1 스파이크 S1·S2`.

---

### Task 2: 설정의 `test` 절과 명령줄 해석

근거: 설계 5.2, 5.7. 이 작업은 해석만 더한다. `parseArgs`와 `main.ts`에 `test`를 잇는 것은 Task 7이다. 흐름이 없는 명령을 master에 두지 않기 위해서다.

**Files:**
- Modify: `packages/cli/src/targets.ts`(`TARGET_KEYS`, 새 `TEST_KEYS`, `Target.test`), `packages/cli/src/args.ts`(`parseTestArgs`)
- Test: `packages/cli/test/targets.test.ts`, `packages/cli/test/args.test.ts`

**Interfaces:**
- Produces:
  - `interface TestSection { command: string[]; reports: string[] }`(`reports`를 생략하면 `[]`)
  - `Target.test?: TestSection`
  - `parseTestArgs(rest: string[]): { kind: 'test'; target: string | undefined; outDir: string; rebuildEnv: boolean }`

- [ ] **Step 1: 실패하는 시험.**
  - `targets.test.ts`:
    - `a test section takes command and reports`: `test: { command: [cargo, test], reports: ['target/reports/*.xml'] }` → `{ command: ['cargo', 'test'], reports: ['target/reports/*.xml'] }`. `reports`를 빼면 `[]`다. `test`를 빼면 `test` 키 자체가 없다(`'test' in target`이 거짓. 지금 시험의 `toEqual<Target>`이 그대로 통과해야 한다).
    - `a test section refuses what build would refuse, with the key path`: 각 경우가 `TargetsConfigError`이고 `item`은 다음과 같다.
      - 모르는 키 `test.network` → `build`의 모르는 키와 같은 꼴의 경로.
      - `command: []` → `targets.api.test.command`.
      - `command`가 없음 → `targets.api.test.command`(missing).
      - `reports: ['/abs']` → `targets.api.test.reports[0]`.
      - `reports` 65개 → `targets.api.test.reports`.
      - `test: []` → `targets.api.test`.
    - `run stays required when a target has test`: `run`이 없으면 `targets.api.run`(missing).
  - `args.test.ts`:
    - `parseTestArgs reads what sbuild build reads`: `[]` → `{ kind: 'test', target: undefined, outDir: '', rebuildEnv: false }`. `['api', '--out', 'o', '--rebuild-env']` → 대상 `api`, `outDir: 'o'`, `rebuildEnv: true`.
    - `parseTestArgs refuses run's options and arguments after --`: `--network x`, `-e A=1`, `--env-file f`, `-v a:b`, `-p 1:2`, `--server u`, `-- x`가 각각 `UsageError`다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter @sbuild/cli test test/targets.test.ts test/args.test.ts` → FAIL.
- [ ] **Step 3: 구현.**
  - `TEST_KEYS = new Set(['command', 'reports'])`. 검사는 `build`의 `command`와 `artifacts` 함수를 그대로 쓴다. 다만 `reports`는 생략하면 `[]`이고 0개도 받는다(`list`의 최소 0).
  - `parseTestArgs`는 `parseBuild`와 같은 선택지 해석을 쓰고 `kind`와 `--` 오류 문구만 다르다.
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS. `pnpm --filter @sbuild/cli typecheck` 통과.
- [ ] **Step 5: 커밋과 PR.** `feat(cli): M12 Task 2 test 절과 sbuild test 명령줄 해석`.

---

### Task 3: 도우미 키 틀과 풀기 기록

근거: 설계 5.4 "키 틀", "풀기".

**Files:**
- Modify: `packages/cli/src/helper/frame.ts`, `packages/cli/src/helper/tree.ts`, `packages/cli/src/helper/main.ts`(분기만)
- Test: `packages/cli/test/helper-frame.test.ts`, `packages/cli/test/helper-tree.test.ts`, `packages/cli/test/helper-main.test.ts`

**Interfaces:**
- Produces:
  - `interface TestFrame`(이름과 필드는 "계획에서 정한 값"), `type Frame = BuildFrame | UnsealFrame | TestFrame`
  - `REPORTS_NAME: RegExp`. `encodeFrame`·`decodeFrame`·`zeroFrameKeys`가 `test`를 다룬다.
  - `interface SourceRecord { paths: Set<string>; hashes: Set<string> }`(`tree.ts`)
  - `decryptTree({ …, record?: SourceRecord })`. 경로는 `/work/src` 기준 평문 상대 경로이고, 해시는 길이가 0이 아닌 평문의 SHA-256 hex다.

- [ ] **Step 1: 실패하는 시험.**
  - `helper-frame.test.ts`:
    - `a test frame round-trips with its keys after the JSON`: `owner`가 있을 때와 없을 때 모두. 해석한 틀의 `deks`·`nameKey` 바이트가 같아야 한다.
    - `a test frame refuses a bad reports glob, a bad dir, a seal section, a wrong key count and a bad owner`: 각 경우가 `BAD_FRAME`이다.
      - `reports: ['../x']`, `dir: '/a'`.
      - 키 `seal`이 더 있음, 키 개수가 `deks`와 같음(이름 키 없음).
      - `owner`의 `uid: -1`, `uid: 1.5`, `gid: 2147483648`.
    - `zeroFrameKeys zeroes a test frame's deks and name key`.
    - `REPORTS_NAME takes <UTC>-<8 hex> only`: `20261217T143000Z-0123abcd`만 받는다. `…-0123ABCD`, `…Z-0123abc`, `../x`, `20261217T143000Z-0123abcd.reports`는 거부한다.
  - `helper-tree.test.ts`: `decryptTree records paths and the hashes of non-empty plaintexts when asked`. 소스는 `{'a.txt': 'hello', 'sub/b.txt': 'x', 'empty.py': ''}`이다.
    - `paths`는 세 경로 모두다.
    - `hashes`는 `{sha256('hello'), sha256('x')}`(2개)다.
    - `record`를 주지 않으면 기록이 없다. 해시를 구해도 쓴 파일의 내용은 그대로다.
  - `helper-main.test.ts`: `a test frame is refused until the test mode exists`: `test` 틀 → `error` `BAD_FRAME`, 종료 1. Task 5가 이 시험을 `test` 모드 시험으로 바꾼다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter @sbuild/cli test test/helper-frame.test.ts test/helper-tree.test.ts test/helper-main.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 해시는 `plaintext.fill(0)` 앞에서 `createHash('sha256')`로 계산한다. `checkJson`에 `mode === 'test'` 분기를 더한다(`keyCount === deks.length + 1`). `unseal`을 `else`로 받는 곳을 모두 `mode`로 가른다: `frame.ts`의 `toWire`, `decodeFrame`, `zeroFrameKeys`, `helper/main.ts`의 `runHelper`(`else if (f.mode === 'unseal')`, `test`는 Task 5까지 `HelperError('BAD_FRAME')`).
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS. `pnpm --filter @sbuild/cli typecheck` 통과.
- [ ] **Step 5: 커밋과 PR.** `feat(cli): M12 Task 3 도우미 test 키 틀과 풀기 기록`.

---

### Task 4: 리포트 고르기와 거름

근거: 설계 5.4 "고르기", "거름", 상한. 링크·FIFO·하드 링크·거부 이름을 만드는 시험은 `win32`에서 건너뛴다(지금 시험처럼). `scripts/test-linux.mjs`가 돌린다.

**Files:**
- Create: `packages/cli/src/helper/reports.ts`, `packages/cli/test/helper-reports.test.ts`
- Modify: `packages/cli/src/helper/errors.ts`(새 코드 다섯), `packages/cli/src/messages.ts`(그 문구)

**Interfaces:**
- Consumes: `SourceRecord`(Task 3), `compileGlob`, `normalizeRelPath`, `HelperError(code, { pattern })`
- Produces:
  - `interface ReportFile { rel: string; data: Buffer }`(`rel`은 `dir` 기준)
  - `REPORT_LIMITS`
  - `collectReports(p: { work: string; dir: string; patterns: string[]; mode: 'strict' | 'partial'; source: SourceRecord; signal?: AbortSignal }): Promise<{ files: ReportFile[]; missing: number[] }>`(`rel`의 바이트 순서)

- [ ] **Step 1: 실패하는 시험(`helper-reports.test.ts`).** `work` 아래에 `src/…`를 직접 만들어 시험한다. 오류의 `pattern`은 그 파일에 맞은 첫 패턴의 번호다. `TOO_MANY`와 합계의 `TOO_BIG`에는 번호가 없다.
  - `collects the files the patterns match, relative to dir, sorted`: `dir: 'svc'`, 파일 `svc/out/b.xml`, `svc/out/a.xml` → `rel` `['out/a.xml', 'out/b.xml']`, 바이트가 같다.
  - `a literal pattern exports every file under that folder`(Review Focus 1).
  - `a file two patterns match is exported once and blamed on the first`(Review Focus 2): `['out/*.xml', 'out/r.xml']`에 `r.xml`이 소스 경로면 `FROM_SOURCE`, `pattern: 0`.
  - `FROM_SOURCE compares the path with dir in front`: `source.paths`에 `svc/out/r.xml`이 있으면 `dir: 'svc'`의 `out/*.xml`이 `FROM_SOURCE`다. 소스 경로가 `out/r.xml`(루트 기준)뿐이면 받는다. `dir: ''`이면 앞에 붙는 것이 없다: `source.paths`의 `out/a.xml`이 `out/*.xml`의 `out/a.xml`을 `FROM_SOURCE`로 막는다(`/out/a.xml`로 견주지 않는다).
  - `SOURCE_COPY refuses bytes equal to a source file, and an empty report passes`: `hashes`에 `sha256('src')`가 있으면 내용 `src`인 리포트는 `SOURCE_COPY`다. 빈 파일은 소스에 빈 파일이 있어도 받는다.
  - `LINKED refuses a report with a hard link`(posix).
  - `NOT_REGULAR for a matched symlink, a FIFO without blocking, and a src or dir that is a symlink`(posix): 세 경우를 본다.
    - 맞은 링크.
    - 맞은 FIFO. 시험은 `collectReports`를 5초 타이머와 경주시켜, 막히면 그 까닭으로 실패하게 한다.
    - `work/src`나 `dir` 조각을 다른 폴더(맞는 파일이 있음)로의 링크로 바꿈.
  - `BAD_NAME for device names, a trailing dot or space, reserved and control characters, non-NFC names and case collisions`(posix): 이름 표 하나로 본다.
    - `CON`, `con.xml`, `NUL.txt`, `COM1.log`, `LPT9`.
    - `a.`, `a `.
    - `a<b`, `a:b`, `a"b`, `a|b`, `a?b`, `a*b`, `a\x01b`.
    - `'e\u0301.xml'`(`e` 뒤에 결합 부호 U+0301, NFC가 아님. 문자열을 이스케이프로 만든다).
    - 겹침 `A.xml`+`a.xml`, `Dir/x.xml`+`dir/y.xml`.
  - `strict misses are NO_MATCH; partial lists them and keeps the rest`: 패턴은 `['a/*.xml', 'b/*.xml']`이고 `a`만 있다.
    - `strict` → `NO_MATCH`, `pattern: 1`.
    - `partial` → `a`의 파일, `missing: [1]`.
    - 둘 다 없으면 `partial` → `files: []`, `missing: [0, 1]`.
  - `a dir the test never made matches nothing`: `dir: 'svc'`가 없으면 `strict` → `NO_MATCH`, `pattern: 0`.
  - `limits accept the boundary and refuse one more`(Review Focus 5): 1000개는 받고 1001개는 `TOO_MANY`다. 8 MiB는 받고 8 MiB+1은 `TOO_BIG`(그 패턴 번호)이다. 합계 64 MiB+1은 `TOO_BIG`이다.
  - `an aborted signal stops the collection with its reason`.
  - `messages.test.ts`(없으면 새로 만든다): `helperFailed uses report wording for reused codes in test mode`. `'reports'`이면 네 코드가 위 문구이고 `reports[N]`이 붙는다. 기본(`'artifacts'`)은 지금 문구 그대로다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter @sbuild/cli test test/helper-reports.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 순서는 다음과 같다. 오류가 나면 읽은 버퍼를 모두 0으로 채운다.
  1. `lstat`으로 내려가기: `work`에서 `src`, 그다음 `dir`의 조각마다.
  2. 디렉터리 항목으로 걷기(링크를 따르지 않음).
  3. 패턴마다 맞추기(맞은 항목이 일반 파일이 아니면 `NOT_REGULAR`).
  4. `NO_MATCH` 또는 `missing`.
  5. `TOO_MANY`.
  6. 이름(`BAD_NAME`).
  7. `FROM_SOURCE`.
  8. 파일마다 `O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0)`로 열고 `fstat`: 일반 파일이 아니면 `NOT_REGULAR`, `nlink !== 1`이면 `LINKED`, 크기를 넘으면 `TOO_BIG`. 그다음 읽기와 `SOURCE_COPY`. 파일 사이마다 신호를 본다.
  9. 합계 `TOO_BIG`.
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS(Windows에서는 posix 시험이 건너뛰어진다). `node scripts/test-linux.mjs` → `@sbuild/cli`에 실패·건너뜀 없음.
- [ ] **Step 5: 커밋과 PR.** `feat(cli): M12 Task 4 리포트 고르기와 거름`.

---

### Task 5: 리포트 쓰기와 도우미 `test` 모드

근거: 설계 5.4 "쓰기", "소유자와 권한", "명령". uid를 바꾸는 시험은 root에서만 돈다(`scripts/test-linux.mjs`의 컨테이너가 root다). 자기 uid로의 `fchown`은 POSIX 어디서나 돈다.

**Files:**
- Create: `packages/cli/src/helper/remove.ts`, `packages/cli/test/helper-reports-write.test.ts`
- Modify: `packages/cli/src/helper/reports.ts`(`writeReports`), `src/helper/main.ts`, `src/helper/paths.ts`, `packages/cli/test/fake-docker.ts`(`paths.reports`)
- Test: `packages/cli/test/helper-main.test.ts`(새 `describe('runHelper test mode')`)

**Interfaces:**
- Consumes: `collectReports`, `ReportFile`(Task 4), `TestFrame`, `REPORTS_NAME`, `SourceRecord`(Task 3)
- Produces:
  - `removeTreeNoFollow(path: string): Promise<void>`: 없으면 그냥 돌아온다. 링크·junction·파일이면 그것만 지운다. 진짜 폴더면 안의 링크를 따르지 않고 지운다.
  - `writeReports(p: { outDir: string; name: string; files: ReportFile[]; owner?: { uid: number; gid: number }; signal?: AbortSignal; chown?: (fh: FileHandle, uid: number, gid: number) => Promise<void> }): Promise<{ files: number; bytes: number }>`
  - `HelperIO.paths.reports`

- [ ] **Step 1: 실패하는 시험.**
  - `helper-reports-write.test.ts`:
    - `writes <name>.reports.partial with the files and their folders`: 바이트와 상대 경로가 같아야 한다. 결과 `{ files, bytes }`. 쓴 뒤 각 `data`가 0이다.
    - `with an owner, folders are 0700, files 0600 and both belong to it`(posix, `owner`는 자기 uid·gid).
    - `as root, the owner is another uid`(posix, `skipIf(process.getuid?.() !== 0)`, `uid: 4321`).
    - `an existing partial folder is WRITE_FAILED and stays`: 남의 폴더일 수 있으므로 지우지 않는다.
    - `a failed fchown removes the partial folder and fails WRITE_FAILED`(posix, `chown` 이음매가 `EPERM`을 던진다).
    - `an abort between files removes the partial folder and throws its reason`: `beforeFile` 이음매가 두 번째 파일 앞에서 신호를 끊는다.
    - `removeTreeNoFollow removes a tree without following links in it, and only the link when given one`(posix, 링크가 가리키는 바깥 폴더는 남는다).
  - `helper-main.test.ts`의 `runHelper test mode`:
    - `test: ready after the keys are zeroed, and seal is refused`: 키를 0으로 보는 방법은 `build: ready, seal, sealed and the keys are zeroed`와 같다. `seal <id>` → `BAD_COMMAND`, 종료 1.
    - `export strict writes the partial folder and sends exported with counts and no path`: 사건의 키는 `event, files, bytes, missing`뿐이다.
    - `export partial with every pattern missing makes no folder`: `{ files: 0, bytes: 0, missing: [0, 1] }`이고 `/reports`가 비어 있다.
    - `export with a bad name, before ready, or a second time is BAD_COMMAND`.
    - `an abort after exported deletes nothing`.
    - `a filter error sends error with the pattern and leaves no partial folder`.
    - `runHelper deadlines`의 `a missing ping for the deadline ends the helper with exit 1 in every phase`에 `test` 모드의 두 단계를 더한다. `ready` 뒤는 `seal`을 기다리는 단계처럼 잰다. `export` 중은 `HelperIO.beforeReportWrite`가 끝나지 않는 약속을 돌려 쓰기를 붙든다. 그 상태에서 시한이 지나면 종료 1이고 `.partial`이 남지 않아야 한다.
    - Task 3의 `a test frame is refused until the test mode exists`를 지운다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter @sbuild/cli test test/helper-reports-write.test.ts test/helper-main.test.ts` → FAIL.
- [ ] **Step 3: 구현.**
  - `writeReports`:
    - 열기 플래그는 "계획에서 정한 값"대로 `?? 0`이다.
    - `mkdir`(재귀 없음). `EEXIST`를 포함해 실패하면 지우지 않고 `WRITE_FAILED`다.
    - `owner`가 있으면 폴더를 `O_RDONLY | (O_DIRECTORY ?? 0) | (O_NOFOLLOW ?? 0)`로 열어 `chmod(0o700)`과 `chown`을 설명자로 한다. 없으면 `mkdir`의 모드 뒤 경로로 `chmod(0o700)`한다(Windows의 Docker Desktop은 uid가 없다).
    - 파일은 `O_WRONLY | O_CREAT | O_EXCL | (O_NOFOLLOW ?? 0)`, `0o600`으로 연다. 설명자로 `chown`한 뒤 쓴다.
    - 만든 뒤의 실패와 멈춤은 `removeTreeNoFollow` 뒤에 던진다.
  - `main.ts`의 `test` 모드:
    - `decryptTree({ record })` 뒤 키를 지우고 `ready`를 보낸다.
    - `export`를 기다린다. 받으면 `untilCleanedUp(collect → write, CLEANUP_GRACE_MS)`를 하고 `exported`를 보낸다.
    - 모두 빠진 `partial`이면 쓰지 않는다.
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS. `node scripts/test-linux.mjs` → `@sbuild/cli`에 실패·건너뜀 없음.
- [ ] **Step 5: 커밋과 PR.** `feat(cli): M12 Task 5 리포트 쓰기와 도우미 test 모드`.

---

### Task 6: 출력 폴더, 시작 정리, 확정 이름 바꾸기, 도우미 인자

근거: 설계 5.3의 1·2·6·11·12, 5.4 "도우미에만 CHOWN". 링크 시험은 Windows에서 junction(`symlink(target, path, 'junction')`)으로, POSIX에서 심볼릭 링크로 둘 다 돈다.

**Files:**
- Create: `packages/cli/src/report-dir.ts`, `packages/cli/test/report-dir.test.ts`
- Modify: `packages/cli/src/docker-args.ts`(`helperRunArgs`의 `mode: 'test'`와 `reportsDir`), `packages/cli/test/docker-args.test.ts`

**Interfaces:**
- Consumes: `removeTreeNoFollow`(Task 5), `UsageError`
- Produces (`report-dir.ts`):
  - `PARTIAL_SWEEP_AGE_MS`, `COMMIT_BUDGET_MS`, `COMMIT_RETRY_DELAY_MS`
  - `resolveReportsDir(p: { cwd: string; cloneRoot: string; out: string }): Promise<string>`: `out === ''`이면 `<클론 루트>-sbuild-out`이다. 실제 경로를 돌려주고 폴더는 만들지 않는다. 클론 안이면 `UsageError('출력 폴더는 클론 밖이어야 합니다')`다.
  - `recheckReportsDir(dir: string, cloneRoot: string): Promise<string>`: 만든 뒤 다시 실제 경로를 구해 본다.
  - `sweepPartials(dir: string, nowMs: number): Promise<number>`
  - `commitReports(p: { dir: string; name: string; signal: AbortSignal; now: () => number; sleep?: (ms: number) => Promise<void>; rename?: (from: string, to: string) => Promise<void> }): Promise<'committed' | 'cancelled' | 'failed'>`. `.partial`은 지우지 않는다(호출한 쪽이 도우미가 끝난 뒤 지운다). 결과를 잃은 이름 바꾸기 뒤 취소면 `<이름>.reports`만 지운다.
- Produces (`docker-args.ts`): `helperRunArgs({ mode: 'test', …, cipherDir, reportsDir })`

- [ ] **Step 1: 실패하는 시험.**
  - `report-dir.test.ts`:
    - `resolveReportsDir refuses a folder inside the clone through a link or junction`.
    - `resolveReportsDir resolves a folder that does not exist yet without making it`.
    - `the default reports folder is next to the clone root when run from a subfolder`(Review Focus 3).
    - `recheckReportsDir refuses a folder replaced by a link into the clone after the first check`.
    - `sweepPartials removes only exact-name real folders older than ten minutes`: 수정 시각은 `utimes`로 `nowMs` 기준으로 둔다. 보는 경우와 결과는 다음과 같다.
      - 지움: 11분 된 정확한 이름.
      - 남음: 9분 된 정확한 이름, 11분 된 `x.reports.partial`, 11분 된 정확한 이름의 링크(가리키는 폴더도 남는다), 11분 된 `….reports`.
      - 폴더가 없으면 0이다.
    - `sweepPartials looks at the age again right before it deletes`: `lstat` 이음매가 두 번째 읽기에서 새 수정 시각을 돌려주면 그 폴더는 남는다.
    - `commitReports renames once the share lets go`: `rename` 이음매가 `EPERM` 두 번 뒤 성공 → `committed`, 시도 3번.
    - `commitReports looks at the signal before every attempt`: 첫 실패 뒤 신호를 끊음 → `cancelled`, 다음 시도 없음, `.partial`은 그대로.
    - `commitReports gives up when the budget is spent`: 늘 `EPERM`이다. `sleep`은 바로 돌아오고, `now`가 부를 때마다 `COMMIT_RETRY_DELAY_MS`씩 늘어난다(진짜로 60초를 기다리면 `testTimeout` 30초에 걸린다) → `failed`. 마지막 시도가 `COMMIT_BUDGET_MS` 안이다.
    - `a rename that failed after it landed is committed unless cancelled`: 이음매가 진짜로 바꾼 뒤 던짐 → `committed`. 그 사이 신호를 끊으면 → `cancelled`이고 `.reports`가 지워진다.
  - `docker-args.test.ts`:
    - `the test helper mounts the work volume, the clone read-only and the reports folder, and adds CHOWN`: `--cap-add CHOWN`이 한 번이다. 붙이는 것은 `/work` 볼륨, `/cipher` 읽기 전용 바인드, `/reports` 바인드(읽기 전용 아님)다. 라벨 종류는 `build`다.
    - `build and unseal helpers do not get CHOWN`.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter @sbuild/cli test test/report-dir.test.ts test/docker-args.test.ts` → FAIL.
- [ ] **Step 3: 구현.**
  - 실제 경로: `fs.promises.realpath`를 쓴다. 없는 폴더는 있는 가장 가까운 조상의 실제 경로에 나머지 조각을 붙인다. 클론 루트도 실제 경로로 견준다.
  - `sweepPartials`: `readdir` → 이름 → `lstat`(진짜 폴더, 나이) → 지우기 바로 앞에서 `lstat`으로 나이를 다시 본다 → `removeTreeNoFollow`.
  - `commitReports`의 고리:
    1. 신호가 끊겼으면 `cancelled`.
    2. `rename`이 되면 `committed`.
    3. 오류가 났는데 `.partial`이 없고 `.reports`가 진짜 폴더면, 신호를 보고 `committed`나(지운 뒤) `cancelled`.
    4. 예산을 넘었으면 `failed`.
    5. 아니면 `sleep(COMMIT_RETRY_DELAY_MS)` 뒤 1부터.
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS(Windows와 `node scripts/test-linux.mjs` 둘 다).
- [ ] **Step 5: 커밋과 PR.** `feat(cli): M12 Task 6 리포트 폴더 검사, 정리, 확정 이름 바꾸기`.

---

### Task 7: `sbuild test` 흐름, 문서, 실제 Docker 시험

근거: 설계 5.3 전체, 5.6, 5.8, 5.10, 6장 "흐름", "실제 Docker". 흐름의 순서는 설계 5.3을 그대로 따른다. 아래에는 설계가 코드에 맡긴 결정만 적는다.

**Files:**
- Create: `packages/cli/src/test-command.ts`, `packages/cli/test/test-command.test.ts`
- Modify:
  - `packages/cli/src/args.ts`(`parseArgs`의 `test`, `USAGE`), `src/main.ts`
  - `src/job.ts`(`CommandDeps.hostOwner`), `src/messages.ts`, `src/build-command.ts`(`utcStamp`, `HELPER_SETTLE_MS` 내보내기)
  - `.github/workflows/ci.yml`(`cli-docker`의 `timeout-minutes` 5 → 10)
  - `packages/cli/test/command-fixtures.ts`(`hostOwner`, `test` 절이 있는 설정), `test/docker.integration.test.ts`
  - `docs/cli.md`, `docs/operations/plaintext-locations.md`, `README.md`, `README.ko.md`

**Interfaces:**
- Consumes: Task 2–6의 모든 Produces
- Produces: `testCommand(p: { cwd: string; target?: string; outDir: string; rebuildEnv: boolean }, deps: CommandDeps): Promise<number>`, `reportsDirName(nowMs: number): string`

- [ ] **Step 1: 실패하는 시험(`test-command.test.ts`, 가짜 Docker).** 시험 컨테이너는 `FakeDocker.onBuild`가 흉내 낸다(리포트를 `ctx.workdir`에 쓰고 코드를 돌려준다).
  - `a passing test with reports exits 0 and commits one <UTC>-<8 hex>.reports with the helper's counts`: 출력에 폴더 경로와 개수가 있고 `.partial`이 없다.
  - `a failing test exports partially and exits with its code, naming missing patterns by number`.
  - `a test that fails before writing reports exits with its code and makes no folder`(Review Focus 4, 코드 127).
  - `a passing test whose pattern misses exits 1 with NO_MATCH and leaves nothing`.
  - `a filtered report fails the export: 1 after a passing test, the test's code after a failing one`.
  - `an outside docker stop (143) still exports partially`.
  - `Ctrl+C during the test exits 130 and sends no export, though the guard's own stop ends with 143`.
  - `a session that ends during the test exits 3 and sends no export`.
  - `an exported event read after the cancel does not commit and the partial folder is removed`: `helperOverride`가 `.partial`을 만들고 `exported`를 쓴 뒤 끝나지 않는다. CLI가 `settle`에서 기다리는 동안 Ctrl+C를 누른다. `holdHelperInput`은 표준입력이 끝날 때만 풀려 이 순서를 만들지 못한다.
  - `a rename that never succeeds fails the export: 1 after a passing test, the test's code after a failing one, and no folder is left`: `p.commit`의 `rename`이 늘 `EPERM`을 던지고 `sleep`·`now`가 예산을 바로 넘긴다.
  - `a second Ctrl+C ends at once`: `build-command.test.ts`의 같은 시험처럼 시험 컨테이너가 끝나지 않고(`onBuild`가 돌아오지 않음) `stopHangs`다. 또는 `p.commit.sleep`이 돌아오지 않는다. 두 번 누르면 130이고, `settle`의 5초나 확정 예산을 기다리지 않는다. 경주가 없으면 이 시험이 시간 초과로 실패한다.
  - `parseArgs sends test to parseTestArgs`: `['test', 'api']` → `kind: 'test'`. `['test', '--network', 'x']` → `UsageError`(`run`으로 새지 않는다).
  - `a committed report stays after a later Ctrl+C`.
  - `a target without test exits 2 before any volume is made`.
  - `no reports: the helper gets abort and the code is the test's`.
  - `a reports folder inside the clone through a link exits 2 before login`(T8. 질문 수는 `countingPrompter`로 0인지 본다).
  - `a reports folder replaced by a link into the clone before the helper exits 2`.
  - `the start-up sweep removes an old partial folder before login`.
  - `the test container binds only the guard and carries no key or token`: `spawnArgs.get('build')`에서 바인드는 감시 바이너리 하나다. 인자에 토큰과 키의 hex가 없다.
  - `the frame carries the host owner only when hostOwner gives one`.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter @sbuild/cli test test/test-command.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 설계 5.3의 차례대로 짠다. 코드가 정할 것은 다음과 같다.
  - **로그인 전:** `findClone` → `resolveReportsDir` → `mkdir` → 감시 → `assertBinds` → 도우미 이미지 → `Job` → 볼륨 정리(`sweep`) → `sweepPartials`.
  - **로그인 뒤:** 토큰(`issueBuildToken(…, 'build')`) → 설정 → 대상 → `test`가 없으면 `UsageError` → 볼륨(`job.createVolume('build', target.build.memoryBytes)`) → `recheckReportsDir`(그 실제 경로를 도우미에 붙인다) → 도우미 → 키 틀 → 환경 이미지 → `ready`.
  - **시험 컨테이너:** `job.spawn('build', buildRunArgs({ …, command: target.test.command }))`.
  - **꺼내기와 확정:** 시험이 끝나면 `reports`가 없을 때 `abort`, 있을 때 `export`를 보낸다. 그다음 `exported`를 받고 → `job.settle('helper', HELPER_SETTLE_MS)` → `commitReports`. `cancelled`면 `job.signal.reason`을 던진다(종료 코드는 `failure`가 정한다). `exported` 대신 `error`(`HelperError`)가 오면 `helperFailed` 문구와 `reportsNotSaved()`를 낸다. 종료 코드는 시험이 0이면 1, 아니면 시험의 코드다. 취소(`Cancelled`)는 그대로 던진다.
  - **두 번째 Ctrl+C:** `buildCommand`처럼 흐름을 `job.forced`와 경주시켜 바로 130으로 끝낸다.
  - **`failed`:** `reportsNotSaved()`를 내고, 종료 코드는 시험이 0이면 1, 아니면 시험의 코드다. `.partial`은 아래 `finally`가 지운다.
  - **문구:** `helperFailed(…, 'reports')`.
  - **`finally`:** 키를 0으로 채우고 → `job.cleanup()` → 확정되지 않았으면 `removeTreeNoFollow(<이름>.reports.partial)`.
  - **종료 코드:** 설계 5.6 표 그대로다.
  - `parseArgs`가 `test`를 `parseTestArgs`로 보내고, `USAGE`에 `sbuild test [<대상>] [--out <폴더>] [--rebuild-env]`를 더한다. `main.ts`가 `testCommand`를 부른다. `realDeps().hostOwner`는 "계획에서 정한 값"대로다.
- [ ] **Step 4: 통과를 본다.** `pnpm --filter @sbuild/cli test` → 모두 PASS(빌드·실행 시험 포함).
- [ ] **Step 5: 실제 Docker 시험(`docker.integration.test.ts`, CI `cli-docker`).**
  - `sbuild test exports a report the runner owns as 0700 and 0600, and the runner can remove it`.
  - `a partial folder left after exported belongs to the runner and the runner can remove it`: 도우미 컨테이너를 `helperRunArgs({ mode: 'test' })`로 직접 띄운다. `exported`까지 받은 뒤 CLI가 죽은 것처럼 이름을 바꾸지 않는다.
  - `sbuild test refuses a symlinked report and a copy of a source file`.

  이 파일의 `deps()`는 `realDeps()`가 아니다. `hostOwner: () => ({ uid: process.getuid!(), gid: process.getgid!() })`를 더하고, 직접 띄우는 도우미의 키 틀에도 같은 `owner`를 넣는다. 없으면 root인 도우미가 쓴 `0700` 폴더를 러너가 읽지도 지우지도 못한다. 환경 이미지는 `alpine` 하나만 빌드한다(잡 시간 상한).

  로컬에서는 돌지 않는다(`SBUILD_DOCKER_TESTS`). PR의 CI 결과로 본다.
- [ ] **Step 6: 문서(설계 5.10).**
  - `docs/cli.md`: `targets.<이름>.test`, `sbuild test` 절, 종료 코드 표, 리포트의 거름·상한·이름 규칙, 시험의 표준입력이 비어 있다는 것, 한계 L1–L11.
  - `docs/operations/plaintext-locations.md`: 수용된 위치에 리포트 폴더와 남을 수 있는 `.partial`을 더하고, "M3-A 봉인 빌드와 실행" 옆에 M12 절을 둔다.
  - `README.md`·`README.ko.md`: 토큰 표와 흐름에 `sbuild test`, 마일스톤 표.
- [ ] **Step 7: 검사와 커밋.** `pnpm typecheck`, `pnpm build`, `pnpm --filter @sbuild/cli test`, `node scripts/test-linux.mjs`. 숫자를 PR 본문에 적는다. `feat(cli): M12 Task 7 sbuild test 흐름과 리포트 꺼내기`.

---

### Task 8: 예제 시험과 실측 하네스

근거: 설계 7.2. 하네스는 따로 둔다(`m12.mjs`). M3-A 하네스의 로그인·저장소·Docker 검사 함수를 `export`로 내어 가져다 쓴다(설계 9장).

**Files:**
- Modify: `examples/rust`, `examples/go`, `examples/python`(시험), `examples/schrodinger.yml`(세 대상의 `test`), `scripts/e2e/m3a.mjs`(함수 내보내기만), `scripts/e2e/README.md`, `.github/workflows/ci.yml`(`node --test` 목록에 `scripts/e2e/m12.test.mjs`)
- Create: `scripts/e2e/m12.mjs`, `scripts/e2e/m12.test.mjs`, `scripts/e2e/fixtures/m12-filters/`(거름용 대상들)

**Interfaces:**
- Consumes: M3-A 하네스의 `login`, `publishAndClone`, `startCli`, `scanTree`, `projectTmpfsVolumes`, `containerEvents`(이번에 `export`한다)
- Produces: `node scripts/e2e/m12.mjs run [--cases T1,…]`, `node scripts/e2e/m12.mjs clean`. 결과는 `%TEMP%\sbuild-e2e\m12.jsonl`에 개수, 참·거짓, 코드, 해시, 시간으로만 남긴다.

- [ ] **Step 1: 예제 시험.**
  - 세 대상에 통과하는 시험 하나씩을 더한다. 그 대상 폴더에 `fail-canary.txt`가 있으면 그 내용을 실패 문구로 내며 실패하는 시험도 하나씩 더한다(T2는 하네스가 이 파일을 넣은 판을 커밋한다).
  - `test` 절은 다음과 같다.
    - Rust: `[sh, -c, "mkdir -p target/reports && cargo test --locked > target/reports/cargo-test.txt 2>&1; s=$?; cat target/reports/cargo-test.txt; exit $s"]`
    - Go: `[sh, -c, "mkdir -p out/reports && go test -json ./... > out/reports/go-test.json; s=$?; cat out/reports/go-test.json; exit $s"]`(리디렉션은 폴더를 만들지 않는다).
    - Python: `python -m pytest --junitxml=out/reports/junit.xml`. pytest는 `build.Dockerfile`에 설치한다.
  - 각 `reports`는 그 파일이다. 예제 README의 표를 고친다.
- [ ] **Step 2: 거름 대상(`fixtures/m12-filters/`).** `alpine` 빌드 이미지 하나와 대상 일곱이다: `from-source`, `copy`, `hardlink`, `symlink`, `badname`, `case`, `toomany`. 각 대상의 `test.command`가 `sh -c`로 그 경우의 파일을 만든다.
- [ ] **Step 3: 하네스.**
  - `m12.mjs`가 M3-A처럼 서버(`onprem.mjs`)를 띄운다. 예제와 거름 대상을 보호된 저장소로 만들고, 클론을 만들어 T1–T8을 순서대로 돈다(Task 9의 표).
  - 평문 검사는 `scanTree`로 한다. 호스트(출력 폴더의 `*.reports/` 밖), 남은 볼륨, 컨테이너 로그, 이미지 층을 본다.
  - 시간은 M3-A R9처럼 `containerEvents`로 잰다.
  - `m12.test.mjs`는 순수한 부분을 시험한다: 리포트 폴더 이름 검사, 결과 줄의 모양, 평문 검사의 제외 규칙.
- [ ] **Step 4: 검사.** `node --test scripts/e2e/m12.test.mjs scripts/e2e/m3a.test.mjs` → PASS. 예제는 `sbuild build`가 그대로 되는지 T7에서 본다.
- [ ] **Step 5: 커밋과 PR.** `feat(e2e): M12 Task 8 예제 시험과 실측 하네스`.

---

### Task 9: 실측 T1–T8, 보고서, 문서 마무리

근거: 설계 7.2, 5.9. 측정하는 날 보고서를 push한다(AGENTS.md "병렬 작업").

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m12-e2e.md`
- Modify: 설계(`**[M12 구현]**` 문단, "계획에서 정한 값"의 결과), 로드맵 W10 순서 6(끝남), `scripts/e2e/README.md`(측정에서 바뀐 절차)

- [ ] **Step 1: 측정.** `node scripts/e2e/m12.mjs run`으로 T1–T8을 잰다. 기준은 설계 7.2 표다.
  - T5와 T6의 Ctrl+C·두 번째 Ctrl+C·출력 닫힘은 하네스가 CLI 프로세스에 보낸다.
  - 실패하면 멈춤 조건(설계 5.9)인지 먼저 본다. 멈춤 조건이면 요청자에게 결과와 선택지를 낸다.
- [ ] **Step 2: 보고서.** 조건(Docker Desktop·엔진 판, 이미지 태그), T1–T8 결과, 평문 검사의 수, 정리 시간, 멈춤 조건 판단, 한계를 적는다.
- [ ] **Step 3: 정리.** `node scripts/e2e/m12.mjs clean`, `onprem.mjs down`을 돌린다. 측정이 만든 컨테이너·볼륨·환경 이미지와 그 BuildKit 기록을 프로젝트 라벨로 골라 지운다. 남은 것이 없는지 `docker ps -a`, `docker volume ls`, `docker image ls`를 그 라벨로 본다.
- [ ] **Step 4: 문서 마무리.** 설계의 해당 절에 `**[M12 구현]**`으로 구현이 설계와 다른 곳과 스파이크 값을 적는다. 로드맵 W10 6을 끝남으로 바꾼다.
- [ ] **Step 5: 커밋과 PR.** `docs(report): M12 실측 T1–T8`.
