# W8 세션 중 낯선 파일 경고 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 편집 세션이 열린 동안 호스트 클론을 일정 간격으로 검사해서, 기준에 없던 낯선 항목(컨테이너가 심은 평문 `.gitattributes` 등)이 생기면 개수만 담아 알린다. 사용자가 세션 중에 호스트에서 `git add`·`git commit`을 하기 전에 알 수 있게 하려는 것이다.

**Architecture:**
- 판단은 `vscode` 없는 새 모듈 `packages/ext-ui/src/session-scan.ts`에 둔다. 검사는 세션 끝 검사와 같은 `scanClone`과 `newForeignCount`(`clone-check.ts`)를 쓰고, 기준도 같은 `record.cloneBaseline`이다.
- `container-window.ts`는 컨테이너 창이 뜨자마자(`startContainerCheck()` 옆) 검사를 시작하고, `stopLoops()`에서 멈춘다. 알림은 `ctx.prompts.message`로 띄운다.
- 세션 끝 검사, 클론 다시 열기, 신뢰 기록(`cloneTrustKey`)은 바꾸지 않는다.

**Tech Stack:** TypeScript, Vitest(가짜 타이머), e2e 하네스(`m3b.mjs`, `containerCheck`, `messageShown`). 새 의존성은 없다.

**Spec:** `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(요청자 승인 2026-12-11) 7장 W8(8.1, 8.2), 2장 마지막 항목, 10.1 게시 조건 3. 위협과 한계는 M4 설계(`2026-11-29-m4-git-diff-merge-design.md`) 12장 "편집 세션 중 호스트 커밋과 심은 `.gitattributes`"와 M3-B 설계 5.12(클론 검사)다. Task와 로드맵 WBS:

| Task | WBS | 무엇 |
|---|---|---|
| 1 | 8.1 | `session-scan.ts`와 시험, 컨테이너 창 연결, 알림 ID, `docs/extension.md` |
| 2 | 8.2 | 실측 큐 `queue-w8-scan.json`, 두 편집기 실측, 보고서, 로드맵 갱신 |

## 계획에서 정한 값

로드맵이 정하지 않은 것이다. Grok의 기획 의견(2026-12-13, 읽기 전용)을 받고 Claude가 정했다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 간격 | `SESSION_SCAN_INTERVAL_MS = 30_000`. 첫 검사는 시작 30초 뒤 | Grok 기획 의견. 심은 뒤 알림까지 길어야 간격 + 검사 시간이다. 컨테이너 확인(`CONTAINER_CHECK_MS`)과 같은 자리의 타이머다 |
| 검사 한 번의 상한 | `SESSION_SCAN_TIMEOUT_MS = 10_000`(세션 끝 검사 `END_CLONE_SCAN_TIMEOUT_MS`와 같은 값) | 큰 클론에서 30초마다 오래 걷지 않게 한다. 넘으면 `timeout`이고 다음 간격에 다시 한다. **한계:** `timeout`은 그때까지 찾은 해시를 버린다(`scanClone`). 그래서 10초 안에 다 걷지 못하는 클론에서는 세션 중 경고가 뜨지 않는다. 이미 지나간 루트의 `.gitattributes`도 같다. 로그 한 줄로 남기고, 세션 끝 검사는 그대로 돈다. `scanClone`의 결과 모양은 바꾸지 않는다(세션 끝 검사와 같은 검사). `docs/extension.md`에 적는다 |
| 기준 | `record.cloneBaseline ?? 'unknown'`. 세션 끝 검사와 같다(`end-session.ts`) | 로드맵 8.1 "세션 끝 검사와 같은 기준". 기준이 `'unknown'`이면 낯선 항목 모두를 센다(`newForeignCount`). 그래서 시작 때 이미 알린 항목(`cloneForeignEntriesAtStart`, `cloneForeignEntriesAfterCrash`)을 세션 중 첫 검사가 한 번 더 알릴 수 있다. 시작 검사의 결과를 기록에 더 싣지 않고 받아들인다(아래 Review Focus 3) |
| 두 번 알리지 않음 | 이미 알린 해시 집합을 둔다. 기준에 없는 해시 가운데 그 집합에 없는 것이 하나라도 있을 때만 알리고, 알린 뒤 기준에 없는 해시를 모두 집합에 넣는다. 알림의 개수는 그때 기준에 없는 항목 전체(`newForeignCount`)다 | 로드맵 8.1 "같은 항목으로 두 번 알리지 않고". 해시가 종류·경로·내용을 담으므로(`scanClone`) 같은 파일의 내용이 바뀌면 새 항목이다. 지웠다가 같은 내용으로 다시 만든 것은 다시 알리지 않는다 |
| `incomplete` | 세션에 한 번, 개수 없이("몇 개") 알린다 | 세션 끝 검사도 `incomplete`를 개수를 모르는 낯선 항목으로 묻는다(`reopenDecision`). 읽을 수 없는 폴더는 컨테이너가 만든 것일 수 있다 |
| `timeout`, 루트를 읽지 못함 | 알리지 않고 로그만 남긴다. 연속된 동안 한 번만 쓴다 | 세션 끝 검사는 `ok`가 아니면 모두 개수 없이 묻지만(`reopenDecision`), 세션 중 검사는 30초마다 되풀이되므로 큰 클론에서 경고나 로그가 쌓이지 않게 한다. 마지막 관문은 세션 끝 검사다 |
| 겹침 | 검사가 돌고 있으면 그 간격은 건너뛴다 | 느린 디스크에서 검사가 쌓이지 않게 한다 |
| 멈춘 뒤 | `stop()` 뒤에 끝난 검사는 알리지 않는다. 세션 끝 흐름의 첫 단계(`stopLoops`)가 `stop()`을 부른다 | 세션 끝 흐름의 모달 알림과 겹치지 않게 한다. 로드맵 11장 "세션 끝 검사의 시간 상한과 겹치지 않게": `scanClone`은 중간에 멈출 수 없지만 돌던 검사도 대개 10초 상한 안에 끝나고(파일 하나의 `readdir`·`stat`은 상한으로 끊기지 않는다), 세션 끝 검사는 컨테이너를 지운 뒤에 돈다. 그래도 겹칠 수 있는데, 둘 다 읽기만 하고 세션 중 검사의 결과는 버린다. 세션 끝의 시간 예산(`END_CLEANUP_BUDGET_MS`)에는 들어가지 않는다 |
| 알림 ID와 문구 | `cloneForeignEntriesDuringSession`, `warn`, 모달 아님. "SchrodingerBuild: 편집 중에 저장소 폴더에 암호문이 아닌 항목이 {N개\|몇 개} 새로 생기거나 바뀌었습니다. 컨테이너 안에서 돈 코드가 만든 것일 수 있습니다. 세션이 끝날 때까지 호스트에서 이 저장소로 git add나 git commit을 하지 마세요. 세션이 끝날 때 다시 묻습니다." | 로드맵 8.1 "개수만". 경로, 파일 이름, 해시는 넣지 않는다. 명령 이름은 알림이 마크다운을 그리지 않으므로 백틱 없이 쓴다 |
| 알리는 창 | 세션 동안 사용자가 보는 창, 곧 컨테이너 연결 창이다. `sbuild-ui`는 `extensionKind`가 `ui`라 그 창에서도 호스트에서 돌고 알림을 띄운다 | 로드맵 8.1의 "로컬 창"은 `sbuild-ui`(호스트 쪽)를 뜻한다. 세션 동안 클론을 연 로컬 창은 컨테이너 창으로 바뀌어 따로 없다 |
| 로그 | 첫 검사의 결과 종류, 걸린 시간(ms), 낯선 항목 수. 알릴 때 개수. 이름과 해시는 쓰지 않는다 | AGENTS.md "지켜야 할 규칙". 실측(8.2)이 검사 시간을 이 로그로 잰다 |
| 다시 불러온 창 | 컨테이너 창을 다시 불러오면 이미 알린 집합이 비어 같은 항목을 한 번 더 알린다. 기록에 싣지 않는다 | 드문 경로다. 상태(`globalState`)에 쓰는 값을 늘리지 않는다 |
| 판 올림 | 없다. `sbuild-ui`의 `src`만 바꾸고 `images/`와 작업 공간 번들은 그대로다 | AGENTS.md "지켜야 할 규칙" |
| 실측의 심기 | 컨테이너 안에서 `containerCheck`로 `/repo/.gitattributes`(`* filter=mark`)를 쓴다. 로드맵 8.2의 `plantHost`(M4 E6)는 호스트 쪽 하네스가 클론에 직접 쓰므로, 실제 위협의 길(컨테이너 → 쓰기 가능한 `/repo` 바인드 마운트)을 지나지 않는다 | 검사가 보는 결과는 같지만 위협의 길로 재는 쪽을 고른다. `plantHost`가 함께 심는 git 설정과 훅은 `.git` 안이라 검사 대상이 아니다(`scanClone`이 루트 `.git`을 건너뜀) |
| 실측 편집기 | Cursor와 VS Code 각 한 회차 | 판단 코드는 편집기와 상관없지만 알림을 띄우는 API가 편집기 쪽이다. M5와 같은 관행이다 |
| 브랜치 | `feat/w8-t<N>-<slug>`. 제목 예: `feat(ext-ui): W8 Task 1 세션 중 낯선 파일 경고` | AGENTS.md "작업 방식" |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). Task 2(실측)도 Claude가 한다. 판단은 Grok의 의견을 먼저 받는다(CLAUDE.md).
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`).
- **요청자에게 묻는 것:** 로드맵의 [결정]을 바꿔야 할 때, 실측에서 알림이 뜨지 않아 설계를 바꿔야 할 때.
- **병합:** CI 통과(필수·최신 상태 검사), Grok 검토 반영, Cursor 승인 뒤 `gh pr merge <N> --merge`. 위험 high(서버, 토큰, 키, 마이그레이션) 작업은 없다. Approval Agent가 high로 보면 요청자의 허락을 받는다.
- **순서:** 1 → 2. 먼저 병합된 PR이 있으면 다음 PR은 `master`를 받고 CI를 다시 돈다.
- **Docker와 편집기를 쓰는 단계**(Task 2)는 CLAUDE.md "가상화 자원"과 "실측(e2e)"을 따른다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 로드맵과 위 설계에서 옮긴 제약:

- **알림과 로그에는 개수만 담는다.** 평문 경로, 파일 이름, 해시를 `sbuild-ui`의 알림, 로그, 상태에 넣지 않는다.
- **세션 끝 검사와 같은 검사·기준을 쓴다.** `scanClone`의 규칙(낯선 항목의 정의)과 `record.cloneBaseline`을 바꾸지 않는다. 세션 중 검사는 기준과 신뢰 기록에 쓰지 않는다.
- **세션 끝 흐름을 바꾸지 않는다.** 세션 중에 알렸어도 세션 끝 검사와 다시 열기 판단(`reopenDecision`)은 그대로 돈다.
- **사용자의 호스트 `git add`·`git commit`을 막지 않는다.** 알림만 한다(로드맵 10.1 "알려진 한계").
- **판단 로직은 `vscode`를 import하지 않는 모듈에 둔다. 사용자에게 보이는 문구는 한국어, 코드·식별자·주석은 영어다.**
- **하네스 결과에는 참·거짓, 개수, 시간, 종료 코드, 판 번호만 남긴다.**
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm test --workspace-concurrency=1`, VSIX 패키징 뒤 `node scripts/check-dev-hooks.mjs`. 숫자를 PR 본문에 적는다.

## Review Focus

1. **큰 클론:** 사용자는 30초마다 편집기가 느려지지 않기를 기대한다. 검사는 비동기이고 10초 상한이 있으며 겹치지 않는다. Task 1의 시험이 상한 초과(`timeout`)에서 알리지 않고, 돌고 있는 검사가 있으면 다음 간격을 건너뛰는 것을 본다. Task 2가 실측 예제 클론에서 검사 시간을 잰다. 10초 안에 다 걷지 못하는 클론에서는 세션 중 경고가 없다는 한계를 Task 1이 `docs/extension.md`에 적는다.
2. **세션이 끝나는 중에 끝난 검사:** 사용자는 세션 끝의 모달 알림과 세션 중 알림이 겹치지 않기를 기대한다. Task 1의 시험이 `stop()` 뒤에 끝난 검사가 알리지 않는 것을 본다.
3. **시작 때 이미 알린 항목:** 지난 세션이 비정상으로 끝난 클론이면 시작 알림과 세션 중 첫 알림이 같은 항목을 센다. 사용자는 두 번 보지만, 두 번째 알림은 "세션 중에는 커밋하지 말라"는 다른 행동을 알린다. Task 1의 `docs/extension.md` 문단에 적는다.
4. **호스트가 만든 낯선 항목:** 사용자가 세션 중에 호스트에서 클론에 평문 파일을 만들어도 같은 알림이 뜬다. 문구가 "컨테이너 안에서 돈 코드가 만든 것일 수 있습니다"로 단정하지 않는다. Task 1의 문구 시험이 고정한다.
5. **같은 파일의 내용이 다시 바뀜:** 사용자는 심은 파일이 다시 바뀌면 다시 듣기를 기대한다. 해시가 내용을 담으므로 새 항목이다. Task 1의 시험이 내용을 바꾼 뒤 두 번째 알림을 본다.

---

### Task 1: 세션 중 검사와 알림 (WBS 8.1)

**Files:**
- Create: `packages/ext-ui/src/session-scan.ts`
- Test: `packages/ext-ui/test/session-scan.test.ts`
- Modify: `packages/ext-ui/src/prompt-ids.ts`(`MESSAGE_IDS`에 `'cloneForeignEntriesDuringSession'`, `cloneForeignEntriesAtStart` 바로 뒤)
- Modify: `packages/ext-ui/src/container-window.ts`(필드 `sessionScan`, `startContainerCheck()` 바로 뒤에서 시작, `stopLoops()`에서 멈춤)
- Modify: `docs/extension.md` "호스트 git"의 사용자 `git add`·`git commit` 한계 문단(지금 448행)과 클론 검사(M3-B 5.12)를 설명하는 절에 세션 중 검사 한 문단

**Interfaces:**
- Consumes: `scanClone(root, { deadlineMs, now? }): Promise<CloneScan>`, `newForeignCount(baseline, current): number`, `type CloneScan`(모두 `clone-check.ts`).
- Produces:
  - `SESSION_SCAN_INTERVAL_MS = 30_000`, `SESSION_SCAN_TIMEOUT_MS = 10_000`.
  - `sessionScanNotice(count: number | undefined): { id: 'cloneForeignEntriesDuringSession'; severity: 'warn'; text: string }`.
  - `interface SessionScanDeps { scan(): Promise<CloneScan>; baseline: readonly string[] | 'unknown'; notify(count: number | undefined): void; log(line: string): void; now?: () => number }`.
  - `class SessionScan { constructor(deps: SessionScanDeps); start(): void; stop(): void; }`. `start()`은 `setInterval`을 한 번만 건다(두 번 불러도 하나). `stop()`은 타이머를 지우고, 그 뒤에 끝나는 검사의 결과를 버린다.
  - Task 2가 알림 ID `cloneForeignEntriesDuringSession`과 로그 줄 `session clone scan: first ok in <ms> ms, <n> foreign`을 쓴다.

- [ ] **Step 1: 실패하는 시험을 쓴다.** `packages/ext-ui/test/session-scan.test.ts`.
  - **시계:** `vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })`. `Date`는 가짜로 두지 않는다. `scanClone`의 마감이 `Date.now`를 쓰므로, `Date`까지 가짜면 시간을 보내는 동안 돌던 진짜 검사가 `timeout`으로 끝난다(Grok 검토). 간격은 `vi.advanceTimersByTime`으로 보낸다.
  - **진짜 검사:** 임시 폴더(`mkdtemp`)에 암호화된 이름 모양의 파일 하나(`'a'.repeat(28)`)를 둔 클론을 쓴다. 시험 쪽 감싸개 `scan: () => (inflight = scanClone(dir, { deadlineMs: SESSION_SCAN_TIMEOUT_MS }))`로 돌고 있는 검사를 잡는다. 간격을 보낸 뒤 `await inflight`와 `await new Promise((r) => setImmediate(r))`로 검사와 그 뒤의 `notify`가 끝나기를 기다린다. 파일 읽기는 libuv에서 끝나므로 타이머를 보내는 것만으로는 `notify`가 아직 불리지 않는다.
  - **가짜 검사:** 예약, 겹침, 멈춤, 연속 로그 시험은 직접 푸는 프라미스를 돌려주는 가짜 `scan`을 쓴다.
  - `start schedules a scan every SESSION_SCAN_INTERVAL_MS`: 29,999 ms 뒤 `scan` 0번, 30,000 ms 뒤 1번, 60,000 ms 뒤 2번. `start()`을 두 번 불러도 같다.
  - `a planted .gitattributes is reported before the session ends`: 기준은 시작 전의 `scanClone` 결과(`foreign: []`). `.gitattributes`에 `* filter=mark\n`을 쓴 뒤 30초 → `notify`가 `1`로 한 번.
  - `the same entries are not reported twice`: 위에 이어 30초 더 → `notify` 그대로 한 번. 내용을 `* filter=other\n`로 바꾸고 30초 → `notify`가 두 번째로 `1`(바뀐 내용은 새 항목, 옛 해시는 사라짐). 두 번째 파일을 심고 30초 → 세 번째로 `2`.
  - `an unknown baseline counts every foreign entry`: 가짜 `scan`이 `{ kind: 'ok', foreign: ['h1', 'h2'] }`, 기준 `'unknown'` → `notify(2)`. 기준 `['h1']`이면 `notify(1)`.
  - `incomplete is reported once without a count`: `{ kind: 'incomplete' }`를 세 번 → `notify(undefined)` 한 번.
  - `timeout and a failing scan only log, once per streak`: `{ kind: 'timeout' }` 두 번 → `notify` 0번, 로그의 `timeout` 줄 한 번. 그다음 `ok` 한 번, 다시 `timeout` → 로그의 `timeout` 줄이 두 번째. `scan`이 던지면(`Object.assign(new Error('x'), { code: 'EACCES' })`) `notify` 0번, 로그에 `failed: Error`만(메시지 없음).
  - `a running scan is not overlapped`: 끝나지 않는 `scan`(직접 푸는 프라미스) → 90초 동안 `scan` 1번. 풀고 30초 → 2번.
  - `stop clears the timer and drops a scan still running`: 돌고 있는 `scan`이 있을 때 `stop()` → 그 `scan`을 `ok`(새 해시 하나)로 풀어도 `notify` 0번. 그 뒤 120초 → `scan` 더 부르지 않음.
  - `the notice carries only the count`: `sessionScanNotice(3)`이 `{ id: 'cloneForeignEntriesDuringSession', severity: 'warn' }`이고 문구가 "계획에서 정한 값"과 같다(`3개`). `sessionScanNotice(undefined)`는 `몇 개`. 심기 시험에서 `notify`와 `log`로 나간 모든 문자열과 그 문구에 `.gitattributes`, `filter`, 임시 폴더 경로, 해시 모양(`/[0-9a-f]{64}/`)이 없다.
  - `the first scan is logged with its duration and count`: 첫 `ok` 뒤 로그에 `/^session clone scan: first ok in \d+ ms, \d+ foreign$/` 한 줄. 두 번째 `ok`는 로그를 쓰지 않는다(알릴 때만 `session clone scan: <n> new foreign entries`).

- [ ] **Step 2: 돌려 실패를 본다.** Run: `pnpm --filter sbuild-ui test test/session-scan.test.ts`. Expected: FAIL(`session-scan.js`가 없다).

- [ ] **Step 3: `session-scan.ts`를 만든다.** Interfaces의 이름과 "계획에서 정한 값"대로. 머리 주석에 위협(M4 설계 12장)과 세션 끝 검사와의 관계를 두세 줄로 적는다. 로그 줄은 고정 문구, 숫자, `safeErrorName`(`notices.ts`)뿐이다. 문구는 `sessionScanNotice`에만 둔다.

- [ ] **Step 4: 돌려 통과를 본다.** Step 2의 명령 → PASS.

- [ ] **Step 5: 알림 ID와 컨테이너 창을 잇는다.**
  - `prompt-ids.ts`에 ID를 더한다. `MESSAGE_IDS`를 세는 시험이 있으면 기대값을 고친다.
  - `container-window.ts`: `startContainerCheck()` 바로 뒤에서 `this.startSessionScan()`. 그 함수는 `this.sessionScan !== undefined || this.ending !== undefined`면 아무것도 하지 않고, 아니면 `new SessionScan({ scan: () => scanClone(record.clonePath, { deadlineMs: SESSION_SCAN_TIMEOUT_MS }), baseline: record.cloneBaseline ?? 'unknown', notify: (count) => { const { id, severity, text } = sessionScanNotice(count); void ctx.prompts.message(id, severity, text, undefined); }, log: (line) => ctx.log(line) })`를 만들어 `start()`한다. `stopLoops()`에서 `this.sessionScan?.stop(); this.sessionScan = undefined;`(git 루프를 멈춘 다음, 타이머를 지우기 전).

- [ ] **Step 6: 문서를 고치고 전체 검사를 돌린다.**
  - `docs/extension.md`: 세션 동안 30초마다 같은 검사·기준으로 클론을 보고, 기준에 없던 낯선 항목이 생기면 개수만 담아 컨테이너 창에 알린다는 것. 같은 항목은 다시 알리지 않고, 창을 다시 불러오면 한 번 더 알린다는 것. 심은 뒤 알림까지 길어야 30초와 검사 시간이라 그 사이의 호스트 커밋은 막지 못한다는 것. 10초 안에 다 걷지 못하는 클론에서는 세션 중 경고가 뜨지 않는다는 것(세션 끝 검사는 그대로). 사용자의 `git add`·`git commit`은 여전히 막지 않는다는 것. 지난 세션이 비정상으로 끝난 클론이면 시작 알림과 같은 항목을 다시 셀 수 있다는 것(Review Focus 3).
  - Run: `pnpm typecheck && pnpm build && pnpm test --workspace-concurrency=1`, `pnpm --filter sbuild-ui package && node scripts/check-dev-hooks.mjs`. Expected: 모두 통과.

- [ ] **Step 7: 커밋하고 PR을 연다.** `feat(ext-ui): W8 Task 1 세션 중 낯선 파일 경고`.

---

### Task 2: 실측과 보고서 (WBS 8.2)

**Files:**
- Create: `scripts/e2e/m3b/queue-w8-scan.json`(`dev-queue.test.ts`의 `M3-B queue templates`가 폴더의 큐를 모두 파싱하므로 시험을 따로 더하지 않는다)
- Modify: `scripts/e2e/README.md`(큐 표에 한 줄)
- Create: `docs/superpowers/reports/<측정일>-w8-e2e.md`
- Modify: `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(2장 마지막 항목 뒤 `[W8 실측]` 문단, 7장 W8 8.2 줄의 심기를 `plantHost`에서 컨테이너 안의 `containerCheck`로, 10.1 게시 조건 3)
- Modify: `docs/superpowers/specs/2026-11-29-m4-git-diff-merge-design.md` 12장의 해당 항목 뒤 `[W8 실측]` 한 줄

**Interfaces:**
- Consumes: Task 1의 알림 ID `cloneForeignEntriesDuringSession`, 로그 줄 `session clone scan: first ok in <ms> ms, <n> foreign`. 하네스의 `startEditing`, `waitFor`(`wsEngineRunning`, `messageShown`), `containerCheck`, `mark`, `stopEditing`(`scripts/e2e/README.md`).
- Produces: 보고서. 10.1 게시 조건 3의 근거.

- [ ] **Step 1: 큐를 쓴다.** `queue-w8-scan.json`, `runId` `m3b-w8-{{startMs}}`. 단계:
  1. `startEditing`(`window: "local"`, `account: "dev1"`, `switchTimeoutMs: 1800000`)
  2. `waitFor` `wsEngineRunning`(`window: "container"`, `timeoutMs: 900000`)
  3. `mark` `w8-before-plant`
  4. `containerCheck` `w8-plant`(`window: "container"`): `["sh", "-c", "printf '* filter=mark\\n' > /repo/.gitattributes"]`, 종료 0
  5. `mark` `w8-planted`
  6. `waitFor` `messageShown` `cloneForeignEntriesDuringSession`(`window: "container"`, `timeoutMs: 120000`)
  7. `mark` `w8-warned`
  8. `containerCheck` `w8-unplant`(`window: "container"`): `["rm", "-f", "/repo/.gitattributes"]`, 종료 0
  9. `stopEditing`(`window: "container"`, `switchTimeoutMs: 300000`)
  10. `mark` `w8-after-end`
  - Run: `pnpm --filter sbuild-ui test test/dev-queue.test.ts`. Expected: PASS(`queue-w8-scan.json parses` 포함).

- [ ] **Step 2: 첫 커밋을 push하고 draft PR을 연다.** `docs(report): W8 Task 2 세션 중 경고 실측 시작`. 큐와 README 줄이 든다.

- [ ] **Step 3: 잰다.** `scripts/e2e/README.md`의 순서(`onprem.mjs up` → `m3b.mjs prepare` → 클론 → `launch --queue queue-w8-scan.json`)로 Cursor 한 회차, VS Code 한 회차. 편집기는 한 번에 하나다. 판정:
  - `w8-plant`가 종료 0이고, `messageShown`이 상한 안에 참이다.
  - `w8-planted`에서 `w8-warned`까지의 시간이 간격(30초)과 검사 시간의 합을 넘지 않는다(하네스의 조건 확인 주기만큼의 오차는 적는다).
  - 확장 로그의 `session clone scan: first ok in <ms> ms, <n> foreign`에서 검사 시간과 개수. 첫 검사는 보통 심기 전에 돈다(타이머가 `wsEngineRunning`보다 먼저 시작된다). 그래서 이 줄은 심기 전 클론의 검사 시간이고, 심은 것의 증거는 알림(`messageShown`)이다. `messageShown`은 확장 호스트가 뜬 뒤 쌓인 집합이지만 이 ID는 이 기능만 쓰므로 심기 전에 참이 되지 않는다.
  - 심은 것을 걷은 뒤 세션 끝에 클론이 다시 열린다(`window --clone`). 걷지 못했으면 세션 끝 검사가 `cloneForeignEntries`를 묻는 것도 판정에 쓴다.
  - 덤프 0(`%TEMP%\wsl-crashes`의 새 파일), 남은 `sbuild-` 컨테이너 0.
  - 측정이 끝나면 `m3b.mjs cleanup`, `onprem.mjs down`, GnuPG(측정 전에 없던 것만 `gpgconf --kill all`), 띄운 것 정리(CLAUDE.md "가상화 자원").

- [ ] **Step 4: 보고서와 문서를 쓴다.** 보고서는 지난 보고서(`2026-12-13-m5b4-e2e.md`)의 틀(요약, 조건, 판정, 회차별, 정리)이다. 로드맵 2장의 마지막 항목 뒤에 `[W8 실측]`, 10.1 게시 조건 3에 근거(보고서 링크), M4 설계 12장의 항목에 `[W8 실측]` 한 줄.

- [ ] **Step 5: 검사를 돌리고 PR을 ready로 바꾼다.** Run: `pnpm --filter sbuild-ui test test/dev-queue.test.ts`. Expected: PASS. 문서만 바뀌는 커밋이므로 나머지 검사는 CI 숫자를 적는다.
