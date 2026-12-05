# M4 암호화된 파일의 Git 비교·병합 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 편집기 컨테이너 창에서, HEAD에 견준 커밋하지 않은 변경을 평문으로 비교하고 호스트가 시작한 병합의 충돌을 평문으로 푼다. 호스트에는 지금처럼 암호문만 놓인다.

**Architecture:**
- **`@sbuild/ext-protocol`:** 새 명령 넷의 이름, 형식, 검증. 컨테이너가 UI를 부르는 방향이 처음 생긴다.
  - UI → 컨테이너: `WS.gitState`, `WS.gitSummary`
  - 컨테이너 → UI: `sbuild.ui.git.readObjects`, `sbuild.ui.git.markResolved`
- **`sbuild-ui`(호스트):** 막음을 건 호스트 git으로 상태와 blob(암호문)을 읽는다. git 디렉터리를 따로 감시해 상태를 다시 읽고 컨테이너에 보낸다. 해결 표시는 `git add`다.
- **`@sbuild/sync`:** 3방향 텍스트 병합(`merge3`)과 엔진의 새 길 셋이다.
  - git 객체 복호화
  - 엔진 큐 안에서 확인하고 쓰는 충돌 표시
  - 해결 표시 전에 경로를 저장소까지 반영하는 정착
- **`sbuild-workspace`(컨테이너):** 이름을 풀어 소스 제어 공급자 "SchrodingerBuild"와 `sbuild-git:` 가상 문서로 보인다.
- **실측:** M3-B 하네스를 넓혀 설계 8장 E1–E8을 잰다.

판단 로직은 `vscode`를 쓰지 않는 모듈(`git-status.ts`, `host-git.ts`, `git-loop.ts`, `merge3.ts`, `engine.ts`, `git-model.ts`)에 두고 시험한다. 에디터 연결(`git-scm.ts`, `container-window.ts`의 배선)은 실측(Task 9)으로 잰다.

**Tech Stack:**
- 기존: Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, pnpm 작업 공간, esbuild, vsce, Docker Desktop
- 호스트 git 2.41.0 이상. 동작은 2.56.0에서 쟀다(설계 7.1).
- 새 npm 런타임 의존성: `node-diff3` 4.0.0(MIT, ESM, 의존성 없음, `dist/js/diff3.mjs` 14 KB). `@sbuild/sync`에만 두고, 작업 공간 확장 번들에 들어간다.

**Spec:** `docs/superpowers/specs/2026-11-29-m4-git-diff-merge-design.md`(요청자 승인 2026-11-29, 결정 D1–D5, 스파이크 S1–S6 2026-12-05). 이 계획은 그 문서의 절 번호로 근거를 단다.

## 요청자 결정과 스파이크 결과

| 결정 | 계획에 미친 것 |
|---|---|
| D1 평문 비교와 병합은 컨테이너 창에서만 보인다 | Task 6·7(평문은 `sbuild-workspace`에만), Task 5(`sbuild-ui`는 암호화된 경로·객체 ID·개수만) |
| D2 `/repo/.git` 읽기 전용 유지. 커밋과 병합 마무리는 호스트에서 | Task 4·5(호스트 git), Task 9 E6 |
| D3 범위: 커밋하지 않은 변경, 호스트가 시작한 병합의 3방향 충돌 | Task 4(상태 모양), Task 6(묶음 셋), Task 2(병합) |
| D4 충돌의 양쪽은 컨테이너 메모리와 tmpfs에만 | Task 3(엔진 큐 안 쓰기), Task 6(캐시), Task 9 E4 |
| D5 편집 세션 안에서만 | Task 5(컨테이너 창 세션이 루프를 가짐), Task 6(세션 없으면 거부) |

| 스파이크 | 결과 | 계획에 미친 것 |
|---|---|---|
| S1 | UI 명령이 돌려준 `Uint8Array`는 5 MiB에 약 10초, base64 문자열은 0.2–0.6초 | Task 1 `ReadObjectsResult`, Task 5 |
| S2 | 소스 제어 공급자, quick diff, `sbuild-git:` 가상 문서, `vscode.diff`가 두 편집기에서 동작 | Task 7 |
| S3 | 내장 merge-conflict가 2방향·diff3 표시에 CodeLens를 붙임. Cursor에만 "Resolve with AI" | Task 2(표시 형식), Task 9(문서) |
| S4 | 충돌 종류마다 porcelain v2 모양과 작업 트리 쪽 단계. `index.lock`이면 `add`만 실패. worktree의 gitdir | Task 1(검증), Task 4(구문 분석 시험), Task 6(작업 트리 쪽 단계) |
| S5 | 막음 `-c core.fsmonitor=false -c core.hooksPath=<빈 폴더> --attr-source=<빈 트리>`. git 2.41 미만이면 끔 | Task 4 |
| S6 | 감춘 입력 칸에 코드가 넣은 값은 상태 DB에 남음 | Task 7(`inputBox.value`를 쓰지 않음), Task 9 E4 |

## 범위

- **이 계획:** Task 1–9.
- **범위 밖:** 설계 3.2의 비목표와 12장의 후속.
  - 기록 보기(`git log -p`, blame), 브랜치 사이 비교
  - 내용으로 이름 바꿈 짝짓기
  - 컨테이너 창의 스테이징과 커밋
  - 편집 세션 중 호스트 커밋과 심은 `.gitattributes`(S5에서 찾음)
  - M5 언어

## 계획에서 정한 값

설계가 **[구현자 재량]**으로 두었거나 비워 둔 것이다. Task 9에서 설계의 해당 절에 `**[M4 구현]**` 문단으로 적는다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 3방향 병합(6.5, 11장) | `node-diff3` 4.0.0의 `diff3Merge`로 구역을 나누고, 표시는 직접 쓴다 | 충돌 구역 계산은 검증된 구현(MIT)을 쓴다. 표시 형식(base 구역, 줄 끝, 이름)은 우리가 시험으로 고정한다. LGPL인 git xdiff는 옮기지 않는다(6.5) |
| 병합 상한 | 쪽마다 1 MiB, 5만 줄 | 병합은 확장 호스트에서 동기로 돈다. 4.0.0의 LCS는 공통 앞부분을 먼저 떼고 같은 줄이 많은 경우를 구간 트리로 건너뛰므로, 줄 수로 센 비용 추정은 맞지 않는다. 그래서 줄 수로 막고 최악의 모양을 실측한다(Task 2 Step 4). 넘으면 "양쪽 비교"로 직접 고치게 한다 |
| 비교 상한(6.4) | 평문 5 MiB. `readObjects`의 암호문 8 MiB | 설계 예시값 |
| 텍스트 판정(6.4) | UTF-8로 읽히고(`TextDecoder` `fatal`), 앞 8000바이트에 NUL이 없음 | git의 바이너리 판정과 같은 창 |
| 표시 뒤의 이름(6.5) | `<<<<<<< HEAD`, `||||||| base`, `>>>>>>> incoming` | 파일 인코딩과 상관없는 ASCII. rebase 중에도 단계 2는 HEAD다 |
| 상태를 다시 읽는 간격(6.2) | 300 ms 조용하면 읽는다. 계속 몰려도 2초마다 한 번 | |
| 가상 문서 캐시(6.4) | 열쇠는 (객체 ID, 평문 경로)다. 32개, 32 MiB. 오래된 것부터 버린다. 새 상태에 없는 객체와, `WS.stop` 때 모두 버린다 | 같은 blob이 경로가 바뀌어(`git mv`) 두 항목에 나오면 AAD의 경로로만 풀린다(L7). 객체 ID만으로 찾으면 다른 경로의 평문을 돌려준다 |
| 상태 크기 | 항목 1만 개. 넘으면 `truncated` | `WS.gitState` 인자 크기 상한 |
| 이름 바꿈 | `git status`에 `--no-renames` | L2와 같게 지운 파일과 새 파일로 보인다. 설정으로 `2` 레코드가 와도 깨지지 않게 구문 분석은 남긴다(6.2) |
| 진행 중 작업 | `revert`(`REVERT_HEAD`)와 `rebase-apply/`도 센다 | 충돌 모양이 같다 |
| 파기와 키 없음 구별(6.6) | `AddKeysMeta.destroyed`를 더한다 | 지금은 `unavailable`이 둘을 섞는다 |
| 빈 훅 폴더(6.2) | `<globalStorageUri>/git-empty-hooks`. 비어 있지 않으면 M4를 켜지 않는다 | 호스트 위치라 컨테이너가 쓸 수 없다 |
| AAD 인증 실패(6.4) | "읽을 수 없음(경로가 다르거나 손상됨)" | AEAD는 경로 불일치와 변조를 가리지 못한다 |
| 호스트 git 환경 | `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_COMMON_DIR`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`와 `GIT_CONFIG_KEY_*`·`GIT_CONFIG_VALUE_*`를 지우고 `GIT_TERMINAL_PROMPT=0`, `GIT_NO_LAZY_FETCH=1`을 둔다. 경로 인자 앞에 `--literal-pathspecs` | 편집기 환경 변수가 다른 저장소를 가리키거나 막음 설정을 바꾸지 않게 한다. 부분 클론에서 `cat-file`이 원격을 부르지 않게 한다(`GIT_NO_LAZY_FETCH`는 git 2.44부터, 그 전에는 무시됨) |
| 클론 경로 비교 | `rev-parse --show-toplevel`과 `record.clonePath`를 `path.resolve`로 같은 꼴로 바꾼 뒤 비교한다. Windows에서만 대소문자를 무시한다 | Git for Windows는 `C:/…`처럼 `/`로 답한다(2.56으로 확인). `clonePath`는 `\`다 |
| 이름 바꿈 충돌(rename/rename) | `DD`는 base만, `AU`는 ours만, `UA`는 theirs만 단계가 있다. `AU`·`UA` 파일은 작업 트리에 있다 | 2.56으로 확인(한쪽이 `a→b`, 다른 쪽이 `a→c`). S4는 재지 않았다 |
| 막음의 `-c` 값 | 훅 폴더 경로를 받은 그대로 넘긴다 | `-c core.hooksPath=C:\…\tbad\bhooks`가 `\t`·`\b`를 풀지 않고 그대로 쓰인다(2.56으로 확인). 없는 폴더를 주어도 `status`는 된다 |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). 보안 판단이 드는 Task 3, 4, 5, 6은 Claude가 한다.
- **Grok:**
  - PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`). PR 머리로 따로 만든 worktree에서 한다(CLAUDE.md).
  - Task 2의 `git merge-file` 시험 자료와 Task 4의 구문 분석 시험 자료는 Grok에 맡길 수 있다(`grok_build_delegate`, `worktree: true`). 맡긴 결과는 Claude가 검토해 커밋한다.
- **요청자는 결과만 받는다.** 요청자가 정했을 판단은 Grok의 의견을 받은 뒤 Claude가 정하고 PR과 보고서에 적는다.
- **브랜치와 PR:**
  - 브랜치: `feat/m4-t<N>-<slug>`
  - 첫 커밋을 바로 push하고 draft PR을 연다.
  - PR 제목 예: `feat(ext-protocol): M4 Task 1 git 명령 형식`
- **병합:** CI 통과, Grok 교차 검토 반영, Cursor 승인 뒤에 한다. Approval Agent가 `Risk: high`로 본 PR(키를 다루는 Task 3, 호스트 명령을 부르는 Task 4·5가 그럴 수 있다)은 요청자의 허락을 PR 댓글로 남긴 뒤에만 병합한다.
- **순서:**
  - 1 → 2, 3, 4(서로 독립이라 함께 진행할 수 있다)
  - 5는 1·4 뒤, 6은 1·2·3 뒤, 7은 6 뒤
  - 8은 5·7 뒤, 9는 마지막
  - 같은 파일(`packages/ext-workspace/package.json`의 버전, `pnpm-lock.yaml`, `docs/extension.md`)을 만지는 PR은 하나씩 병합하고 다음 PR은 `master`를 받는다.
- **Docker와 편집기를 쓰는 단계**(Task 8·9)는 전역 규칙을 지킨다.
  - 자원에 라벨을 붙이고 내 것만 지운다.
  - 편집기는 한 번에 하나만 띄운다.
  - 끝나면 프로필을 지우고 메모리를 회수한다.
  - 위임한 에이전트에게는 회수 스크립트나 Docker 정지를 돌리지 말라고 적는다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **평문이 가는 곳(D1, 3.3):**
  - 평문 경로와 내용은 `sbuild-workspace`(컨테이너) 안에만 있다.
  - `sbuild-ui`가 받는 것은 암호화된 경로, 객체 ID, 암호문(base64), 개수, 결과 코드뿐이다. 로그·알림·`globalState`에는 개수와 작업 이름(`merge` 등), 이유 코드만 쓴다.
  - 평문 경로가 든 알림은 `sbuild-workspace`가 자기 창에만 띄운다.
- **호스트 git 명령(6.2, S5):**
  - 모두 `git -C <record.clonePath> -c core.fsmonitor=false -c core.hooksPath=<빈 폴더> --attr-source=<빈 트리> --literal-pathspecs …`다.
  - 빈 트리 ID는 그 저장소 안에서 `git hash-object -t tree --stdin`(빈 입력)으로 구한다. SHA-1은 `4b825dc642cb6eb9a060e54bf8d69288fbee4904`, SHA-256은 `6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321`이다(2.56으로 확인).
  - 상태: `--no-optional-locks status --porcelain=v2 -z --untracked-files=all --no-renames`
  - git이 2.41.0보다 낮으면 M4 기능을 켜지 않는다. 편집은 계속한다.
- **객체 읽기(6.2, 6.3):**
  - `git cat-file --batch-check`로 종류와 크기를 본 뒤 `git cat-file --batch`로 읽는다.
  - 받는 것은 마지막 상태에 나온 blob 객체 ID뿐이다. `HEAD:경로` 같은 이름, 커밋, 트리는 받지 않는다.
  - 결과는 객체마다 base64 문자열이다(S1). 컨테이너에서 UI로는 바이트를 보내지 않는다.
- **해결 표시(6.3):** `git add -- <암호화된 경로>`만 한다. 바로 앞에 `git ls-files -u -z -- <경로>`로 다시 확인해, 아직 충돌 항목인 경로만 더한다. `index.lock` 때문에 실패하면 실패 개수로 알린다(S4). 호출마다 컨테이너 창에 알린다(L5). 모두 건너뛴 호출도 알린다.
- **새 UI 명령:** 명령 팔레트에 보이지 않는다(`when: false`).
- **소스 제어(6.4, S6):** 공급자 id `sbuild`, 이름 "SchrodingerBuild". `inputBox.visible = false`이고 `inputBox.value`에는 아무것도 넣지 않는다.
- **가상 문서(6.4):**
  - scheme은 `sbuild-git`이고 URI는 `Uri.from`으로 만든다.
  - 내용은 만든 때 적어 둔 표에서 URI로 찾는다. 경로 문자열을 다시 구문 분석하지 않는다.
  - 표에 없는 URI(창을 다시 연 뒤 되살아난 탭)는 "다시 여세요" 문구만 보인다.
- **복호화(6.4, 6.6):**
  - `decryptFile`의 AAD는 머리말과 그 평문 경로다.
  - 다른 프로젝트의 객체는 "읽을 수 없음"이다.
  - `410 KEY_DESTROYED`는 "파기된 키 판", 400·404는 "키 없음"으로 구별해 보인다.
- **키(6.6):** 판 번호만 핑으로 알린다. 키는 지금처럼 `WS.addKeys`의 최상위 인자로만 오간다. 서버 한도(세션마다 분당 10회)는 기존 `KeyRequestGate`가 지킨다.
- **충돌 표시 쓰기(6.5):** 동기화 엔진의 직렬 작업 큐 안에서, 저장소 파일이 작업 트리 쪽 단계의 암호문과 같고 엔진의 동기화 기록이 맞을 때만 쓴다.
- **표시 형식(6.5):** 호스트 `merge.conflictStyle`이 `diff3`나 `zdiff3`이면 base 구역(`|||||||`)을 넣고, 아니면 두 구역만 쓴다.
- **rebase 이름(6.5):** 화면의 이름은 "현재(HEAD)"와 "들어오는 변경"이다.
- **에디터 API(4장):** 공개 API만 쓴다. `_open.mergeEditor` 같은 내부 명령과 Microsoft 전용 확장에 기대지 않는다.
- **버전:** 작업 공간 확장 번들에 드는 코드(ext-workspace, sync, crypto, ext-protocol의 `src`와 의존성)를 바꾸는 PR은 `packages/ext-workspace/package.json`의 패치 버전을 올린다(Task 1, 2, 3, 6, 7). `images/`는 바꾸지 않는다.
- **문서:** 동작을 바꾸면 같은 PR에서 `docs/`를 고친다. 설계·운영 문서와 사용자 문구는 한국어, 코드와 주석은 영어다.
- **알림:** `sbuild-ui`의 새 알림은 `prompt-ids.ts`의 `MESSAGE_IDS`에 id를 둔다.

## Review Focus

1. **호스트 git이 없거나, 2.41보다 낮거나, 클론이 git 저장소가 아니다.**
   - 기대: M4만 꺼지고 그 이유가 컨테이너 창에 한 번 보인다. 편집과 동기화는 계속된다.
   - → Task 4 `gitSupport rejects versions below 2.41 and unparsable output`, `a folder that is not a repository is not-a-repo`
   - → Task 5 `a final unavailable reason is sent once and not retried`
2. **"충돌 표시로 합치기" 직전에 작업 공간 파일이 바뀌었거나, git이 새 암호문을 썼다.**
   - 기대: 덮지 않고 다시 하라고 알린다. 원래 경로에 해결 전 평문이 들어가지 않는다.
   - → Task 3 `writeMergeResult refuses when the workspace changed since the last sync`, `writeMergeResult refuses when the repo file is not the worktree-side stage`, `writeMergeResult refuses when both sides changed and makes no conflict copy`
   - → Task 7 열린 편집기에 저장하지 않은 내용이 있으면 합치지 않는다(`unsaved`)
3. **합치거나 비교하기 어려운 내용.** 1 MiB나 5만 줄을 넘는 파일, 같은 줄 수만 개, NUL, 잘못된 UTF-8, CRLF, 끝 줄바꿈 없음이다.
   - 기대: 거절 이유를 알리고 확장 호스트가 멈추지 않는다. CRLF와 끝 줄바꿈은 지킨다.
   - → Task 2 `binary or invalid UTF-8 is not merged`, `over 1 MiB is too-large`, `more than 50,000 lines is too-complex`, `CRLF input gets CRLF marker lines`, `a side without a final newline still puts the marker on its own line`, 그리고 Step 4의 최악 모양 실측
4. **이름을 풀 수 없는 항목과 다루기 어려운 평문 경로.** 공백·`#`·`?`·`%`가 든 이름, 풀면 `.git`이나 `.sbtmp-`가 되는 이름이다.
   - 기대: 풀리지 않거나 금지된 이름은 목록에서 빼고 개수만 알린다. 다른 이름은 그대로 열린다.
   - → Task 6 `undecryptable and forbidden names are counted, not listed`
   - → Task 9 E1(특수 문자 이름의 `gitOpen`)
5. **git worktree 클론**(gitdir이 클론 밖).
   - 기대: 상태와 객체를 읽고, 커밋이나 병합 시작(메타데이터만 바뀜)에도 목록이 다시 읽힌다.
   - → Task 4 `a worktree clone reports its own gitdir and the common dir`
   - → Task 5 `gitWatchTargets watches the worktree gitdir and the common refs`
   - → Task 9 E8

## File Structure

| 경로 | 책임 | 작업 |
|---|---|---|
| `packages/ext-protocol/src/git.ts`(새), `src/index.ts` | 명령 이름, 형식, 검증, `AddKeysMeta.destroyed` | 1 |
| `packages/sync/src/merge3.ts`(새), `src/index.ts`, `package.json`, `test/fixtures/merge3/`(새) | 3방향 텍스트 병합 | 2 |
| `packages/ext-workspace/THIRD_PARTY_NOTICES.md`(새), `.vscodeignore` | 묶인 의존성의 라이선스 | 2 |
| `packages/sync/src/engine.ts` | git 객체 복호화, 확인된 충돌 표시 쓰기, 경로 정착 | 3 |
| `packages/ext-ui/src/git-status.ts`(새), `src/host-git.ts`(새) | 상태 구문 분석, 막음을 건 호스트 git | 4 |
| `packages/ext-ui/src/git-loop.ts`(새), `src/git-watcher.ts`(새), `container-window.ts`, `extension.ts`, `prompt-ids.ts`, `package.json` | 상태 루프, UI 명령, 파기 판 전달 | 5 |
| `packages/ext-workspace/src/git-model.ts`(새), `session.ts`, `extension.ts`, `package.json` | 이름 풀기, 묶음, 객체 보기, 병합·해결 흐름 | 6 |
| `packages/ext-workspace/src/git-scm.ts`(새), `extension.ts`, `package.json` | 소스 제어 공급자, 가상 문서, 명령 | 7 |
| `packages/ext-ui/src/dev-queue.ts`, `dev-harness.ts`, `dev-scan.ts`, `scripts/e2e/m3b.mjs`, `scripts/e2e/m4/`(새), `scripts/e2e/fixtures/m4/`(새), `scripts/e2e/README.md` | 실측 하네스 | 8 |
| `docs/superpowers/reports/<측정일>-m4-e2e.md`, `docs/operations/plaintext-locations.md`, README, 설계 | 실측과 문서 | 9 |

---

### Task 1: 명령 형식 (`@sbuild/ext-protocol`)

근거: 설계 6.3, 6.6, S1, S4.

**Files:**
- Create: `packages/ext-protocol/src/git.ts`
- Modify: `packages/ext-protocol/src/index.ts`(`WS`에 둘, `AddKeysMeta.destroyed`, `encodeAddKeysArgs`, 다시 내보내기)
- Test: `packages/ext-protocol/test/git.test.ts`(새), `packages/ext-workspace/test/wire.test.ts`(`destroyed`)
- Modify: `packages/ext-workspace/src/session.ts`(`takeAddKeysArgs`가 `destroyed`를 읽는다), `packages/ext-workspace/package.json`(패치 하나 올림)

**Interfaces:**
- Produces (`@sbuild/ext-protocol`):
  - `WS.gitState = 'sbuild.ws.gitState'`: `(GitStateArgs) => void`
  - `WS.gitSummary = 'sbuild.ws.gitSummary'`: `() => GitSummary`
  - `export const UI_GIT = { readObjects: 'sbuild.ui.git.readObjects', markResolved: 'sbuild.ui.git.markResolved' } as const`
  - `export const MIN_GIT_VERSION = [2, 41, 0] as const`
  - `export type GitOperation = 'none' | 'merge' | 'rebase' | 'cherry-pick' | 'revert'`
  - `export type ConflictStyle = 'merge' | 'diff3' | 'zdiff3'`
  - `export type UnmergedCode = 'DD' | 'AU' | 'UD' | 'UA' | 'DU' | 'AA' | 'UU'`
  - `export type GitUnavailableReason = 'no-git' | 'git-too-old' | 'not-a-repo' | 'hooks-folder' | 'failed'`
  - `GitEntry`:

    ```ts
    export type GitEntry =
      | { kind: 'changed'; path: string; change: 'modified' | 'added' | 'deleted'; head?: string }
      | { kind: 'untracked'; path: string }
      | { kind: 'unmerged'; path: string; code: UnmergedCode; base?: string; ours?: string; theirs?: string };
    ```

  - `GitStateArgs`:

    ```ts
    export type GitStateArgs =
      | { seq: number; available: true; operation: GitOperation; conflictStyle: ConflictStyle; entries: GitEntry[]; truncated: boolean }
      | { seq: number; available: false; reason: GitUnavailableReason };
    ```

  - `export const MAX_GIT_ENTRIES = 10_000`
  - `export interface GitSummary { seq: number; available: boolean; conflicts: number; changes: number; untracked: number; unreadable: number; quickDiffServed: number }`
  - `export interface ReadObjectsArgs { ids: string[] }`, `export const MAX_READ_OBJECTS = 8`, `export const MAX_OBJECT_BYTES = 8 * 1024 * 1024`
  - `ReadObjectsResult`:

    ```ts
    export type ReadObjectsResult =
      | { ok: true; objects: Array<{ id: string; data: string } | { id: string; error: 'unknown' | 'too-large' | 'missing' }> }
      | { ok: false; reason: 'no-session' | 'bad-args' | 'failed' };
    ```

  - `export interface MarkResolvedArgs { paths: string[] }`, `export const MAX_MARK_RESOLVED = 100`
  - `MarkResolvedResult`:

    ```ts
    export type MarkResolvedResult =
      | { ok: true; resolved: number; failed: number; refused: number }
      | { ok: false; reason: 'no-session' | 'bad-args' | 'busy' | 'failed' };
    ```

  - `export function isObjectId(value: unknown): value is string`: 40자 또는 64자 소문자 hex이고 0만으로 되지 않음
  - `export function isRepoPath(value: unknown): value is string`: 1–4096자, `\0`·`\`가 없고 `/`로 시작하지 않으며, `/`로 나눈 조각이 비어 있지 않고 `.`·`..`이 아님
  - `export function parseGitState(raw: unknown): GitStateArgs | undefined`
  - `export function parseReadObjectsArgs(raw: unknown): ReadObjectsArgs | undefined`: 1–`MAX_READ_OBJECTS`개, 모두 `isObjectId`, 겹치면 하나로
  - `export function parseMarkResolvedArgs(raw: unknown): MarkResolvedArgs | undefined`: 1–`MAX_MARK_RESOLVED`개, 모두 `isRepoPath`, 겹치면 하나로
  - `AddKeysMeta.destroyed?: number[]`: `unavailable` 가운데 서버가 `410 KEY_DESTROYED`로 답한 판. `encodeAddKeysArgs`가 `destroyed?: readonly number[]`를 받는다.
- Consumes: 없음.

- [ ] **Step 1: 실패하는 시험** (`test/git.test.ts`)
  - `parseGitState accepts every S4 conflict shape`: 아래 표의 단계만 있는 `unmerged` 항목을 받는다. 없는 단계를 채운 항목은 거부한다.

    | `code` | 있는 단계 |
    |---|---|
    | `UU` | `base`, `ours`, `theirs` |
    | `AA` | `ours`, `theirs` |
    | `DU` | `base`, `theirs` |
    | `UD` | `base`, `ours` |
    | `DD` | `base` |
    | `AU` | `ours` |
    | `UA` | `theirs` |

    `DD`·`AU`·`UA`는 이름 바꿈 충돌에서 2.56으로 쟀다("계획에서 정한 값").

  - `changed entries carry head unless added`: `modified`·`deleted`는 `head`가 있어야 하고 `added`는 없어야 한다.
  - `one state uses one object id length`: 40자와 64자가 섞이면 거부한다.
  - `paths must be repo paths`: `''`, `/a`, `a//b`, `a/../b`, `a\\b`, `a\0b`가 든 상태를 거부한다.
  - `entries past MAX_GIT_ENTRIES are rejected` 그리고 `the same path twice in one kind is rejected`(다른 종류끼리는 받는다. `git rm --cached`는 지움과 추적 안 함을 함께 낸다).
  - `an unavailable state carries only its reason`
  - `isObjectId rejects the zero id, upper case and other lengths`
  - `parseReadObjectsArgs and parseMarkResolvedArgs enforce their limits`: 0개, 9개(객체)·101개(경로), 잘못된 값 하나라도 있으면 `undefined`
  - `wire.test.ts`: `encodeAddKeysArgs carries destroyed versions` → `takeAddKeysArgs`가 두 편집기 모형 모두에서 `destroyed`를 그대로 읽는다. `destroyed`가 `unavailable`에 없는 판이면 거부한다.
- [ ] **Step 2: 실패 확인**
  - 실행: `pnpm --filter @sbuild/ext-protocol test`, `pnpm --filter sbuild-workspace test test/wire.test.ts`
  - 기대: 새 시험이 FAIL이다.
- [ ] **Step 3: 구현**
  - 검증 함수는 던지지 않고 `undefined`를 돌려준다. 받은 객체는 복사해 돌려준다. 모르는 필드는 버린다.
  - `takeAddKeysArgs`의 결과에 `destroyed: number[]`를 더한다. 기본값은 `[]`이다.
- [ ] **Step 4: 통과 확인**
  - 실행: Step 2와 같은 명령, `pnpm typecheck`
  - 기대: PASS
- [ ] **Step 5: 커밋**

```bash
git add packages/ext-protocol packages/ext-workspace/src/session.ts packages/ext-workspace/test/wire.test.ts packages/ext-workspace/package.json
git commit -m "feat(ext-protocol): M4 Task 1 git 비교·병합 명령 형식"
```

### Task 2: 3방향 텍스트 병합 (`@sbuild/sync`)

근거: 설계 6.5 "병합 결과의 기준", "충돌 표시 형식", 11장.

**Files:**
- Create: `packages/sync/src/merge3.ts`
- Modify: `packages/sync/src/index.ts`, `packages/sync/package.json`(`"node-diff3": "4.0.0"`, 정확한 판), `pnpm-lock.yaml`
- Test: `packages/sync/test/merge3.test.ts`
- Create: `packages/sync/test/fixtures/merge3/<경우>/{base,ours,theirs,git}.txt`와 `packages/sync/test/fixtures/merge3/.gitattributes`(`* -text`)
  - 이 PC의 git은 `core.autocrlf=true`다. 속성이 없으면 CRLF 자료가 커밋에서 바뀐다.
- Create: `packages/ext-workspace/THIRD_PARTY_NOTICES.md`
  - `node-diff3`(MIT)의 저작권과 라이선스 원문을 넣는다.
  - 이미 번들에 든 `ignore`(MIT)와 `yaml`(ISC)도 같이 적는다. 지금은 아무 데도 적혀 있지 않다.
- Modify: `packages/ext-workspace/.vscodeignore`(`!THIRD_PARTY_NOTICES.md`), `packages/ext-workspace/package.json`(패치 하나 올림)

**Interfaces:**
- Produces (`@sbuild/sync`):
  - `export type MergeStyle = 'merge' | 'diff3'`
  - `export const MAX_MERGE_BYTES = 1024 * 1024`
  - `export const MAX_MERGE_LINES = 50_000`
  - `export const MERGE_LABELS = { ours: 'HEAD', base: 'base', theirs: 'incoming' } as const`
  - `Merge3Result`:

    ```ts
    export type Merge3Result =
      | { kind: 'merged'; text: Buffer; conflicts: number }
      | { kind: 'binary' }
      | { kind: 'too-large' }
      | { kind: 'too-complex' };
    ```

  - `export function isMergeableText(data: Buffer): boolean`
  - `export function merge3(p: { base?: Buffer; ours: Buffer; theirs: Buffer; style: MergeStyle }): Merge3Result`
    - `base`가 없으면(`AA`) 빈 base로 합친다.
    - 검사 순서: 크기(`too-large`) → 텍스트(`binary`) → 줄 수(`too-complex`) → 병합
- Consumes: 없음.

- [ ] **Step 1: 시험 자료**
  - 경우는 일곱이다: `disjoint-edits`, `same-line-edit`, `adjacent-lines`, `one-side-delete`, `both-add-different`, `no-final-newline`, `crlf`.
  - `git.txt`는 이 PC의 git 2.56으로 만든다: `git merge-file -p --diff3 -L HEAD -L base -L incoming ours.txt base.txt theirs.txt`. 종료 코드가 충돌 수라 0이 아니어도 된다.
- [ ] **Step 2: 실패하는 시험** (`test/merge3.test.ts`)
  - `a change on one side only is taken`: ours가 base와 같으면 결과는 theirs, theirs가 base와 같으면 ours다. `conflicts`는 0이다.
  - `identical sides give that side`: ours와 theirs가 같으면 결과는 그것이다. 0개다.
  - `no change is lost`: 자료마다, base에 없는 ours와 theirs의 모든 줄이 결과에 있다.
  - `the same input gives the same bytes`
  - `diff3 style includes the base section` / `merge style has two sections`
    - `same-line-edit`의 결과 줄이 `<<<<<<< HEAD`, ours 줄, (`diff3`면 `||||||| base`, base 줄), `=======`, theirs 줄, `>>>>>>> incoming` 순서다.
  - `CRLF input gets CRLF marker lines`: ours의 첫 줄 끝이 `\r\n`이면 표시 줄도 `\r\n`이다. 내용 줄의 끝은 바꾸지 않는다.
  - `a side without a final newline still puts the marker on its own line`: 충돌 구역 안의 마지막 줄에 줄바꿈이 없으면 다음 표시 앞에 표시 줄 끝을 넣는다.
  - `binary or invalid UTF-8 is not merged`: 어느 쪽이든 NUL이 앞 8000바이트에 있거나 `0xff`가 있으면 `binary`다. 8001번째 바이트의 NUL은 binary로 보지 않는다(같은 창).
  - `over 1 MiB is too-large`: 한쪽이 `MAX_MERGE_BYTES + 1`바이트
  - `more than 50,000 lines is too-complex`: 한쪽이 1 MiB 안이면서 `MAX_MERGE_LINES + 1`줄이면 `too-complex`다.
  - `fixtures match git merge-file except the listed cases`: `diff3` 형식 결과를 `git.txt`와 비교한다.
    - git과 다른 경우는 시험 안의 `KNOWN_DIFFERENCES`(경우 이름과 한 줄 이유)에 적는다. git과 같지 않은 것 자체는 실패가 아니다(6.5).
    - 목록에 없는데 다르거나, 목록에 있는데 같아진 경우는 실패다. 새로 생긴 차이가 조용히 지나가지 않게 한다.
    - 목록에 있는 경우에도 위의 다른 성질(한쪽만 바뀜, 잃지 않음, 같은 입력 같은 결과)은 그대로 본다.
  - `the worst shapes under the limits finish in time`: Step 4의 최악 모양 넷이 각각 5초 안에 끝난다. CI에서 흔들리지 않게 여유를 둔 값이다. 이 PC의 기준은 Step 4의 1초다.
- [ ] **Step 3: 실패 확인**
  - 실행: `pnpm --filter @sbuild/sync test test/merge3.test.ts`
  - 기대: FAIL(`merge3` 없음)
- [ ] **Step 4: 구현**
  - 줄 나누기: 줄 끝 문자를 줄에 남긴다(`\n`으로 끝나는 조각). 마지막 줄은 줄바꿈 없이 남을 수 있다.
  - 줄 수: 어느 쪽이든 `MAX_MERGE_LINES`를 넘으면 `diff3Merge`를 부르지 않는다.
  - 구역: `diff3Merge(ours, base, theirs, { excludeFalseConflicts: true })`의 `ok`는 그대로 잇고, `conflict`는 위 형식으로 쓴다. `conflicts`는 충돌 구역 수다.
  - 상한 안의 최악 모양을 잰다. 이 PC에서 하나라도 1초를 넘으면 같은 PR에서 상한을 낮추고 PR에 적는다.
    - 1 MiB, 양쪽이 200곳씩 고친 보통의 코드
    - 5만 줄이 모두 같은 줄이고 양쪽이 서로 다른 곳에 줄을 끼움
    - 두 줄이 번갈아 5만 줄
    - 5만 줄이 모두 다른 줄이고 양쪽이 뒤섞음
- [ ] **Step 5: 통과 확인**
  - 실행: Step 3, `pnpm --filter sbuild-workspace build`, `node scripts/test-linux.mjs`
  - 기대: PASS. 번들(`packages/ext-workspace/dist/extension.cjs`)에 `diff3Merge`가 들어 있다.
  - 실행: `docker build -f docker/server.Dockerfile -t sbuild-server:check .`(잠금 파일이 바뀌었다). 기대: 성공. 끝나면 `sbuild-server:check` 이미지를 지운다.
- [ ] **Step 6: 커밋**

```bash
git add packages/sync packages/ext-workspace/THIRD_PARTY_NOTICES.md packages/ext-workspace/.vscodeignore packages/ext-workspace/package.json pnpm-lock.yaml
git commit -m "feat(sync): M4 Task 2 3방향 텍스트 병합"
```

### Task 3: 엔진 — git 객체 복호화, 확인된 충돌 표시 쓰기, 경로 정착 (`@sbuild/sync`)

근거: 설계 6.4 "HEAD 쪽 원본", 6.5 "충돌 표시 쓰기는 동기화 엔진의 직렬 작업 큐를 거친다", "해결됨으로 표시", 6.6.

**Files:**
- Modify: `packages/sync/src/engine.ts`, `packages/sync/src/index.ts`
- Test: `packages/sync/test/git-engine.test.ts`(새, `test/helpers.ts`의 `tmpPair`, `putCipher`, `startEngine`, `makeKeys`를 쓴다)
- Modify: `packages/ext-workspace/src/session.ts`(`EngineLike`에 새 메서드 넷), `packages/ext-workspace/package.json`(패치 하나 올림)
- Modify: `AGENTS.md` "지켜야 할 규칙": "충돌 표시 쓰기는 엔진 큐를 거친다(`writeMergeResult`)", "git 객체 복호화의 AAD도 머리말과 평문 경로다(`readGitObject`)"

**Interfaces:**
- Produces (`@sbuild/sync`):
  - `GitObjectRead`:

    ```ts
    export type GitObjectRead =
      | { kind: 'ok'; plaintext: Buffer; version: number }
      | { kind: 'missing-key'; version: number }
      | { kind: 'unavailable'; version: number }
      | { kind: 'rejected'; code: 'NOT_ENCRYPTED' | 'UNSUPPORTED_VERSION' | 'WRONG_PROJECT' | 'TAMPERED' }
      | { kind: 'stopped' };
    ```

  - `SyncEngine.readGitObject(data: Buffer, plainRel: string): GitObjectRead`
    - 동기다. 파일을 읽지 않고 큐를 거치지 않는다.
    - `missing-key`이면 그 판을 "찾는 판"에 더한다.
  - `SyncEngine.decryptRepoPath(repoRel: string): string | undefined`
    - 풀 수 없거나 풀린 경로가 `.git` 조각을 갖거나 마지막 조각이 `.sbtmp-`로 시작하면 `undefined`
    - 엔진이 멈춰 이름 키가 지워졌어도 `undefined`다(던지지 않는다).
  - `export type MergeWriteOutcome = 'written' | 'stale' | 'edited' | 'unsupported'`
  - `SyncEngine.writeMergeResult(p: { plainRel: string; repoRel: string; baseCipher: Buffer; text: Buffer }): Promise<MergeWriteOutcome>`
  - `export type SettleOutcome = 'file' | 'absent' | 'unsettled'`
  - `SyncEngine.settlePath(p: { plainRel: string; repoRel: string; deleteWorkspace?: boolean }): Promise<SettleOutcome>`
    - `deleteWorkspace`: 같은 작업 안에서 작업 공간 파일을 먼저 지운다("지우기" 동작). 큐 밖에서 지우면, 그 사이의 역방향 반영이 저장소 파일을 작업 공간에 되살릴 수 있다(`reverseFile`이 작업 공간에 없는 파일을 다시 쓴다).
  - `pendingVersions()`는 지금 규칙(항목이 남은 판, `unavailable` 제외)의 판에 "찾는 판"(`unavailable` 제외)을 합쳐 오름차순으로 돌려준다. 그 판의 키가 들어오거나(`addKey`) 그 판이 `markUnavailable`되면 "찾는 판"에서 뺀다.
- Consumes: Task 2 없음. 기존 `KeyRing`, `decryptFile`, `encryptPath`, `decryptPath`, `runExclusive`.

- [ ] **Step 1: 실패하는 시험** (`test/git-engine.test.ts`)
  - `readGitObject decrypts with the plain path`: 그 경로로 `encryptFile`한 바이트를 주면 `ok`이고 평문이 같다. 다른 경로를 주면 `rejected TAMPERED`다.
  - `readGitObject reports a missing key and asks for its version`
    - 키에 없는 판 7로 암호화한 바이트를 준다.
    - 기대: `missing-key 7`이고 `pendingVersions()`에 7이 있다.
    - `addKey(7, …)` 뒤에는 7이 없고, 같은 바이트가 `ok`다.
  - `readGitObject marks unavailable versions` → `markUnavailable(7)` 뒤에는 `unavailable 7`이고 `pendingVersions()`에 7이 없다.
  - `readGitObject rejects another project and plaintext`: `WRONG_PROJECT`, `NOT_ENCRYPTED`
  - `readGitObject after dispose is stopped`
  - `decryptRepoPath hides .git and engine temp names`: `encryptPath`로 만든 `a/.git/x`와 `a/.sbtmp-1`은 `undefined`다. `a b/c#?%.txt`는 그대로 풀린다.
  - `writeMergeResult writes through the queue and reaches the repo`
    - 엔진이 `a.txt`를 동기화한 뒤의 저장소 바이트를 `baseCipher`로 준다.
    - 기대: `written`. 작업 공간 파일이 `text`이고, 저장소 파일을 풀면 `text`이며, 엔진 기록이 새 암호문을 가리킨다.
    - 그 뒤 `fullRescan`이 아무것도 바꾸지 않고, 충돌 사본(`.sbuild-conflict-`)이 없다.
  - `writeMergeResult refuses when the repo file is not the worktree-side stage`
    - `baseCipher`가 저장소 파일과 한 바이트 다르다.
    - 기대: `stale`. 작업 공간과 저장소는 그대로다.
  - `writeMergeResult catches up with a repo change when the workspace is clean`
    - 저장소 파일을 새 암호문으로 바꾸고(git이 쓴 것처럼) 그 바이트를 `baseCipher`로 준다. 작업 공간은 그대로이고 엔진에는 알리지 않는다.
    - 기대: `written`. 충돌 사본이 없다.
  - `writeMergeResult refuses when the workspace changed since the last sync`
    - 작업 공간 파일만 바꾸고 엔진에는 알리지 않는다.
    - 기대: `edited`. 작업 공간 파일은 바꾼 그대로다.
  - `writeMergeResult refuses when both sides changed and makes no conflict copy`
    - 작업 공간 파일을 바꾸고, 저장소 파일도 새 암호문으로 바꿔 그 바이트를 `baseCipher`로 준다. 엔진에는 알리지 않는다.
    - 기대: `edited`. 작업 공간 파일은 바꾼 그대로이고 `.sbuild-conflict-` 사본이 없다. `stats().conflicts`가 그대로다.
  - `writeMergeResult refuses a repoRel that is not the plain path's name` → `unsupported`
  - `writeMergeResult throws on an I/O failure and leaves the repo as it was`: `faultyFs`로 저장소 쓰기가 실패한다. 기대: 던진다. 저장소 파일은 `baseCipher` 그대로다.
  - `settlePath reports file once the workspace text is in the repo`
    - 작업 공간 파일을 바꾸고 엔진에 알리지 않은 채 부른다.
    - 기대: `file`. 저장소 파일을 풀면 새 내용이다.
  - `settlePath reports absent after a workspace delete`
    - 동기화된 파일을 작업 공간에서 지운다.
    - 기대: `absent`. 저장소 파일도 없다.
  - `settlePath with deleteWorkspace deletes in the same job`: 동기화된 파일에 `deleteWorkspace: true` → `absent`. 작업 공간과 저장소 모두 없다.
  - `settlePath refuses before it deletes`: 저장소 파일을 새 암호문으로 바꾸고 `deleteWorkspace: true`로 부른다. 기대: `unsettled`. 작업 공간 파일이 그대로 있다.
  - `settlePath refuses a folder`: 저장소 쪽이 폴더면 `unsettled`이고 충돌 사본이 없다.
  - `settlePath reports unsettled when the repo changed since the last sync and makes no conflict copy`
    - 작업 공간 파일을 바꾸고, 저장소 파일도 새 암호문으로 바꾼다.
    - 기대: `unsettled`. 작업 공간은 바꾼 그대로이고 충돌 사본이 없다. 저장소 파일도 그대로다.
  - `pendingVersions keeps file items and wanted versions sorted`: 파일 항목이 기다리는 판 9와 `readGitObject`가 찾는 판 7 → `[7, 9]`
- [ ] **Step 2: 실패 확인**
  - 실행: `pnpm --filter @sbuild/sync test test/git-engine.test.ts`
  - 기대: FAIL
- [ ] **Step 3: 구현** (`engine.ts`)
  - `private readonly wanted = new Set<number>()`
    - `pendingVersions()`: 위 Interfaces의 규칙대로 합치고 정렬한다.
    - `addKey`와 `markUnavailable`은 그 판을 `wanted`에서 뺀다.
  - `readGitObject`: `readRepo`(793–814)의 판정을 메모리 바이트에 그대로 옮긴다.
    - 판정 순서: 암호문인지 → 프로젝트 → `unavailable` → 키 링 → `decryptFile`
    - `unavailable`의 판은 머리말의 `dekVersion`이다.
    - `requireKey`가 던지는 `Stopped`는 `{ kind: 'stopped' }`로 바꾼다. `decryptFile`만 부르면 키가 없을 때 `DecryptionError`가 되어 `TAMPERED`와 섞인다.
  - 두 쓰기 메서드는 `reverseSafe`·`forwardSafe`를 쓰지 않는다.
    - 둘 다 양쪽이 바뀐 파일을 `fileConflict`로 처리한다. 작업 공간 내용을 `.sbuild-conflict-` 사본으로 옮기고 원래 경로에 저장소 평문을 쓴다(`reverseFile` 1152–1155, `forwardFile` 965–984).
    - 둘 다 I/O 실패를 알림으로만 남기고 던지지 않는다(`attempt`).
    - 그래서 확인을 먼저 하고, 양쪽이 바뀐 경우에는 아무것도 하지 않고 돌아온다.
  - `writeMergeResult`: `runExclusive` 한 작업 안에서 차례로 한다. I/O 오류는 그대로 던진다.
    1. `encryptRel(plainRel, false) !== repoRel`이거나 `insideWorkspace(plainRel)`가 거짓이면 `unsupported`
    2. 저장소 파일 바이트가 `baseCipher`와 같지 않으면 `stale`
    3. 기록(`state.get(plainRel)`)이 없거나 `repoRel`이 다르면 `stale`(엔진이 아직 이 파일을 모른다)
    4. 작업 공간 파일이 없거나 그 SHA-256이 기록의 `plainHash`와 다르면 `edited`
    5. 기록의 `cipherNonce`가 `baseCipher`의 nonce와 다르면, 작업 공간이 깨끗하므로 `this.reverse(repoRel)`로 따라잡는다.
       - 그 뒤 기록의 nonce가 `baseCipher`의 nonce이고 작업 공간 해시가 기록의 `plainHash`일 때만 계속한다. 아니면 `stale`이다.
    6. 작업 공간에 `text`를 `atomicWrite`한다.
       - 저장소 파일의 nonce를 다시 읽어 `baseCipher`의 nonce와 다르면 `stale`이다. 작업 공간에 쓴 `text`는 보통 편집처럼 다음 정방향 반영이 다룬다.
       - 같으면 `writeRepo(plainRel, repoRel, text, sha256(text))`로 암호화해 쓰고 기록을 바꾼다. 결과는 `written`이다.
       - 작업 공간을 먼저 쓰므로 저장소 쓰기가 실패해도 잃는 것이 없다. 작업 공간의 `text`가 보통 편집으로 남는다.
    - 다시 읽기와 원자적 이름 바꾸기 사이에 git이 쓰는 틈은 남는다. 밀리초 단위라 받아들이고, 보고서에 적는다.
  - `settlePath`: `runExclusive` 한 작업 안에서 차례로 한다. I/O 오류는 그대로 던진다.
    1. 작업 공간 쪽이나 저장소 쪽이 일반 파일도 아니고 없지도 않으면(폴더, 링크) `unsettled`다. 폴더면 `forward`가 폴더를 걷거나 `kindConflict`로 사본을 만든다.
    2. 저장소 파일이 있고, 기록이 없거나 기록의 `repoRel`·`cipherNonce`가 그 파일과 다르면 `unsettled`다. 엔진이 아직 따라잡지 못했으므로 여기서 반영하지 않는다. 보통 큐가 다루게 둔다. 이 확인은 지우기보다 먼저 한다. 거절할 때 작업 공간 파일은 그대로다.
    3. `deleteWorkspace`면 이제 작업 공간 파일을 지운다.
    4. 작업 공간 바이트(없으면 없음)를 읽어 둔 뒤 `this.forward(plainRel)`를 부른다. 이 경우 `forward`는 아무것도 안 하거나, 저장소에 쓰거나, 저장소 파일을 지운다(`forwardMissing`). 충돌은 생기지 않는다.
    5. 판정한다.
       - 작업 공간과 저장소 모두 없으면 `absent`
       - 작업 공간 바이트가 읽어 둔 것과 같고, 기록의 `repoRel`·`plainHash`·`cipherNonce`가 그 바이트와 저장소 파일과 모두 맞으면 `file`
       - 그 밖은 `unsettled`
  - 엔진이 멈췄으면 두 쓰기 메서드는 `runExclusive`처럼 던진다. 호출하는 쪽(Task 6)이 `failed`로 바꾼다.
  - `EngineLike`(`session.ts`)에 `readGitObject`, `decryptRepoPath`, `writeMergeResult`, `settlePath`를 더한다. `session.test.ts`의 가짜 엔진도 같이 넓힌다.
- [ ] **Step 4: 통과 확인**
  - 실행: `pnpm --filter @sbuild/sync test`, `pnpm --filter sbuild-workspace test`, `pnpm typecheck`, `node scripts/test-linux.mjs`
  - 기대: PASS. 건너뛴 시험이 없다.
- [ ] **Step 5: 커밋**

```bash
git add packages/sync packages/ext-workspace/src/session.ts packages/ext-workspace/test/session.test.ts packages/ext-workspace/package.json AGENTS.md
git commit -m "feat(sync): M4 Task 3 git 객체 복호화와 엔진 큐 안의 충돌 표시 쓰기"
```

### Task 4: 막음을 건 호스트 git (`sbuild-ui`)

근거: 설계 6.2, 6.3 `readObjects`·`markResolved`, S4, S5.

**Files:**
- Create: `packages/ext-ui/src/git-status.ts`(`vscode` 없음, 순수 함수)
- Create: `packages/ext-ui/src/host-git.ts`(`vscode` 없음, `node:child_process`)
- Test: `packages/ext-ui/test/git-status.test.ts`, `packages/ext-ui/test/host-git.test.ts`
  - `host-git.test.ts`는 실제 git을 쓰고 2.41 이상이 필요하다. 낮으면 건너뛰지 않고 이유를 적고 실패한다.
  - 내용은 `@sbuild/crypto`의 `encryptFile`·`encryptPath`로 만든 진짜 암호문이다(S4와 같다).
- Modify: `AGENTS.md` "지켜야 할 규칙": "M4의 호스트 git(상태, 객체, 해결 표시)은 `host-git.ts`로만 부른다. 막음과 `--no-optional-locks`(상태)를 빼지 않는다"
  - 기존 `repo.ts`의 `git()`(로컬 창의 `status`, `rev-list`)은 막음이 없다. 이 계획에서는 바꾸지 않는다. 심은 `.gitattributes`와 함께 12장 후속으로 둔다.
- Modify: `docs/extension.md` "변경 비교와 병합 충돌"(새 절)의 호스트 git 문단: 2.41 하한, 막음, 사용자의 `.git/info/attributes`와 전역 `core.attributesFile`은 막지 못함(설계 7.1)

**Interfaces:**
- Produces (`git-status.ts`):
  - `export interface ParsedStatus { entries: GitEntry[]; skipped: number; truncated: boolean }`
  - `export function parsePorcelainV2(out: Buffer, maxEntries = MAX_GIT_ENTRIES): ParsedStatus`
  - `export function gitSupport(versionOutput: string): 'ok' | 'too-old' | 'unknown'`
  - `export function sameFolder(a: string, b: string, platform: NodeJS.Platform): boolean`: `path.resolve`(플랫폼에 맞는 `path.win32`·`path.posix`)로 같은 꼴로 바꾼 뒤 비교한다. `win32`에서만 대소문자를 무시한다.
  - `export function operationFrom(names: ReadonlySet<string>): GitOperation`
  - `export function conflictStyleFrom(value: string | undefined): ConflictStyle`
- Produces (`host-git.ts`):
  - `export interface GitContext { cwd: string; gitDir: string; commonDir: string; objectFormat: 'sha1' | 'sha256'; emptyTree: string; hooksDir: string }`
  - `export function guardArgs(ctx: Pick<GitContext, 'hooksDir' | 'emptyTree'>): string[]`
    → `['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=<hooksDir>', '--attr-source=<emptyTree>', '--literal-pathspecs']`
  - `export async function openGitContext(clonePath: string, hooksDir: string): Promise<GitContext | { unavailable: GitUnavailableReason }>`
  - `export async function readGitState(ctx: GitContext, seq: number): Promise<GitStateArgs>`
  - `export async function readBlobs(ctx: GitContext, ids: readonly string[], maxBytes = MAX_OBJECT_BYTES): Promise<Map<string, Buffer | 'too-large' | 'missing'>>`
  - `export async function addPaths(ctx: GitContext, paths: readonly string[]): Promise<{ ok: boolean }>`
  - `export async function stillUnmerged(ctx: GitContext, paths: readonly string[]): Promise<Set<string>>`: `ls-files -u -z -- ...paths`에 나온 경로
  - `export function allowedObjectIds(state: GitStateArgs): Set<string>`
- Consumes: Task 1의 형식과 상한.

- [ ] **Step 1: 실패하는 시험** (`test/git-status.test.ts`, 리터럴 레코드)
  - `parsePorcelainV2 reads ordinary, untracked and unmerged records`
  - `added, deleted and modified come from the HEAD object and XY`

    | 레코드 | 결과 |
    |---|---|
    | `1 A.`, HEAD 객체가 0 | `added`, `head` 없음 |
    | `1 .D`, `1 D.` | `deleted`, `head`는 HEAD 객체 |
    | `1 M.`, `1 .M`, `1 .T` | `modified` |

  - `a rename record becomes a delete and an add`: `2 R. … R100 <새>\0<옛>\0` → 옛 경로 `deleted`(HEAD 객체), 새 경로 `added`
  - `submodule and symlink entries are skipped and counted`: `1` 레코드의 `mH`·`mW`, `u` 레코드의 `m1`·`m2`·`m3`·`mW` 가운데 하나라도 `160000`·`120000`이면 넣지 않고 `skipped`에 센다.
  - `engine temp names are skipped`: 마지막 조각이 `.sbtmp-`로 시작하면 센다.
  - `a malformed record is skipped and counted`: 모르는 머리글자, 잘못된 객체 ID
  - `entries past the limit set truncated and keep conflicts first`: 상한을 넘으면 충돌 항목을 먼저 모두 넣고 남은 자리를 다른 항목으로 채운다.
  - `header records are ignored`: `#`으로 시작하는 레코드는 넣지도 세지도 않는다.
  - `gitSupport rejects versions below 2.41 and unparsable output`

    | 출력 | 결과 |
    |---|---|
    | `git version 2.41.0` | `ok` |
    | `git version 2.56.0.windows.2` | `ok` |
    | `git version 2.40.9` | `too-old` |
    | `git version 3.0.0` | `ok` |
    | `hello` | `unknown` |

  - `sameFolder compares Windows paths by form and case`: `win32`에서 `C:/Repo`와 `c:\repo\`는 같고, `C:/repo`와 `C:/repo2`는 다르다. `linux`에서 `/a/B`와 `/a/b`는 다르다.

  - `operationFrom`

    | 있는 이름 | 결과 |
    |---|---|
    | `REBASE_HEAD`, `rebase-merge`, `rebase-apply` 가운데 하나 | `rebase` |
    | `CHERRY_PICK_HEAD` | `cherry-pick` |
    | `REVERT_HEAD` | `revert` |
    | `MERGE_HEAD` | `merge` |
    | 없음 | `none` |

    둘 이상이면 표의 위쪽이 이긴다.
  - `conflictStyleFrom`: `diff3`→`diff3`, `zdiff3`→`zdiff3`, `ZDIFF3`→`zdiff3`, `undefined`·`merge`·그 밖→`merge`
- [ ] **Step 2: 실패하는 시험** (`test/host-git.test.ts`, 실제 git)
  - `the S4 conflict shapes`: 설계 7.1 S4의 여섯 경우와 이름 바꿈 충돌을 만든다.
    - 경우: 양쪽 고침, 우리가 지움, 저쪽이 지움, 양쪽 새로 만듦, `rebase`, `cherry-pick`, 한쪽이 `a→b`·다른 쪽이 `a→c`(`DD`·`AU`·`UA`)
    - 기대: `readGitState`의 항목 `code`, 있는 단계, `operation`이 S4 표와 같다.
    - 기대: 단계마다 `readBlobs`의 바이트가 `git cat-file blob <id>`와 같다.
  - `status does not take index.lock and add fails while it is held`
    - `.git/index.lock`을 만든다.
    - 기대: `readGitState`는 된다. `addPaths`는 `ok: false`다. 잠금 파일은 그대로다.
  - `guarded git runs nothing the repository asks for`
    - 클론의 `.git/config`에 다음을 둔다. 각각 표식 파일을 쓰는 `node` 스크립트다.
      - `core.fsmonitor`
      - `filter.mark.clean`
    - `.git/hooks/post-index-change`를 둔다.
    - 작업 트리에 `.gitattributes`(`* filter=mark` 다음 줄 `* text eol=lf`)를 심는다.
    - 기대: `readGitState`, `readBlobs`, `addPaths`를 부른 뒤 표식 파일이 하나도 없다. 스테이징한 바이트(`git cat-file blob :<경로>`)가 디스크 바이트와 같다.
    - 양성 대조: 같은 저장소에서 막음 없이 `git add <경로>`를 하면 표식이 생긴다.
  - `a worktree clone reports its own gitdir and the common dir`
    - `git worktree add`로 만든 폴더를 연다.
    - 기대: `gitDir`가 `<주 저장소>/.git/worktrees/<이름>`이고 `commonDir`가 `<주 저장소>/.git`이다. 상태와 blob이 읽힌다.
  - `each object format gets its own empty tree`: SHA-1 저장소는 `4b825dc6…`, `git init --object-format=sha256` 저장소는 `6ef19b41…`이다. 둘 다 `readGitState`와 `addPaths`가 된다.
  - `readBlobs serves only blobs within the size limit`
    - 트리 ID와 없는 ID는 `missing`이다.
    - `maxBytes`를 넘는 blob은 `too-large`다.
  - `a non-empty hooks folder makes the context unavailable` → `hooks-folder`
  - `a folder that is not a repository is not-a-repo`
  - `the clone must be the top of its work tree`: 저장소의 하위 폴더를 주면 `not-a-repo`다.
  - `stillUnmerged lists only paths that are still conflicted`: 충돌 둘 가운데 하나를 `git add`한 뒤 부르면 남은 하나만 나온다.
  - `adding a deleted conflicted file records the deletion`: `UD` 충돌에서 작업 트리 파일을 지우고 `addPaths` → 충돌 항목이 없어지고 `1 D.`가 된다(2.56으로 확인).
  - `conflictStyle comes from the repository config`: `git config merge.conflictStyle zdiff3` → 상태의 `conflictStyle`이 `zdiff3`
- [ ] **Step 3: 실패 확인**
  - 실행: `pnpm --filter sbuild-ui test test/git-status.test.ts test/host-git.test.ts`
  - 기대: FAIL
- [ ] **Step 4: 구현**
  - 모든 git 호출은 하나의 내부 함수 `runGit(ctx, args, opts)`를 거친다.
    - `execFile('git', ['-C', cwd, ...guardArgs(ctx), ...args])`
    - 옵션: `encoding: 'buffer'`, `windowsHide: true`, `timeout: 30_000`, `maxBuffer`(상태 64 MiB, blob은 `MAX_READ_OBJECTS * (maxBytes + 1024)`)
    - 환경: 위 "호스트 git 환경"
  - `openGitContext`
    1. `hooksDir`를 만든다(`mkdir -p`). 안에 항목이 있으면 `hooks-folder`다. 막음을 건 첫 git 호출보다 먼저 한다.
    2. `git --version`. 실행 파일이 없으면(ENOENT) `no-git`, `gitSupport`가 `too-old`면 `git-too-old`, `unknown`이면 `failed`다.
    3. `rev-parse --show-toplevel`이 `sameFolder(…, clonePath, process.platform)`가 아니면 `not-a-repo`다.
    4. `rev-parse --absolute-git-dir`, `rev-parse --path-format=absolute --git-common-dir`, `rev-parse --show-object-format`. 받은 경로는 `path.resolve`해서 둔다(`fs.watch`에 쓴다).
    5. 빈 트리: `hash-object -t tree --stdin`(빈 입력)
    - 막음이 없는 `--version`을 뺀 모든 호출에 막음을 건다. 빈 트리를 구하기 전에는 `--attr-source` 없이 `-c` 둘만 건다.
  - `readGitState`
    - `--no-optional-locks status …`를 부른다. 실패하면 1초 뒤 한 번 더 한다. 그래도 실패하면 `{ available: false, reason: 'failed' }`다.
    - `operation`은 `gitDir`의 항목 이름으로 정한다.
    - `conflictStyle`은 `config --get merge.conflictStyle`로 읽는다. 종료 코드 1은 없음이다.
  - `readBlobs`
    - `--batch-check` 출력의 종류가 `blob`이고 크기가 `maxBytes` 이하인 ID만 `--batch`로 읽는다.
    - `--batch` 출력은 객체마다 `<id> SP blob SP <크기> LF`, 본문 `<크기>`바이트, `LF` 하나다. 머리말의 ID·종류·크기와 끝의 `LF`를 확인한다. `missing` 줄에는 본문이 없다. 틀이 어긋나면 그 호출 전체를 실패로 본다.
  - `addPaths`: `add -- ...paths`. 종료 코드 0이면 `ok: true`다.
- [ ] **Step 5: 통과 확인**
  - 실행: Step 3과 `pnpm --filter sbuild-ui test`, `pnpm typecheck`
  - 기대: PASS
  - CI(`ubuntu-latest`)에서도 `host-git.test.ts`가 돈다. 시험이 처음에 `git --version`을 찍게 하고, CI 로그의 판을 PR에 적는다. 2.41보다 낮으면 같은 PR에서 CI에 새 git 설치 단계를 더한다. `scripts/test-linux.mjs`(`node:22-bookworm`, git 2.39)는 `sbuild-ui` 시험을 돌리지 않는다.
- [ ] **Step 6: 커밋**

```bash
git add packages/ext-ui/src/git-status.ts packages/ext-ui/src/host-git.ts packages/ext-ui/test/git-status.test.ts packages/ext-ui/test/host-git.test.ts AGENTS.md docs/extension.md
git commit -m "feat(ext-ui): M4 Task 4 막음을 건 호스트 git 상태·객체·해결 표시"
```

### Task 5: 호스트 연결 — 상태 루프와 UI 명령 (`sbuild-ui`)

근거: 설계 6.2 "상태를 다시 읽는 때", "감시할 곳", 6.3, 6.6, L5.

**Files:**
- Create: `packages/ext-ui/src/git-loop.ts`(`vscode` 없음), `packages/ext-ui/src/git-watcher.ts`(`node:fs`만)
- Modify: `packages/ext-ui/src/container-window.ts`
  - 작업 공간이 준비된 뒤 `GitLoop`를 만든다.
  - `watchRepo`의 묶음마다 `gitLoop.trigger()`를 부르고, `stopLoops`에서 버린다.
  - `fetchVersions`가 모은 파기 판을 `WS.addKeys`를 보내는 두 곳 모두에서 `destroyed`로 넘긴다: `sendKeys`, 그리고 `sendInitialKeys` 끝에서 `unavailable`만 보내는 호출(지금 788행). 뒤의 것은 `sendKeys`를 거치지 않는다.
- Modify: `packages/ext-ui/src/extension.ts`
  - `UI_GIT.readObjects`와 `UI_GIT.markResolved`를 모든 창에 등록한다.
  - 편집 중인 컨테이너 창이 아니면 `{ ok: false, reason: 'no-session' }`이다.
- Modify: `packages/ext-ui/package.json`(두 명령, 명령 팔레트 `when: false`), `packages/ext-ui/src/prompt-ids.ts`(`gitMarkResolved`, `gitMarkResolveFailed`)
- Test: `packages/ext-ui/test/git-loop.test.ts`, `packages/ext-ui/test/git-watcher.test.ts`
- Modify: `AGENTS.md` "지켜야 할 규칙": "컨테이너가 UI 명령(`sbuild.ui.git.*`)을 부르는 방향이 있다. 받는 것은 객체 ID와 암호화된 경로뿐이고, 돌려주는 것은 암호문(base64)과 개수다"
- Modify: `docs/extension.md` "명령과 흐름": 상태를 보내는 때와 해결 표시 알림

**Interfaces:**
- Produces (`git-loop.ts`):
  - `export const GIT_QUIET_MS = 300`, `export const GIT_MAX_WAIT_MS = 2_000`, `export const GIT_RETRY_MS = 1_000`
  - `GitLoopDeps`:

    ```ts
    export interface GitLoopDeps {
      open(): Promise<GitContext | { unavailable: GitUnavailableReason }>;
      readState(ctx: GitContext, seq: number): Promise<GitStateArgs>;
      readBlobs(ctx: GitContext, ids: readonly string[]): Promise<Map<string, Buffer | 'too-large' | 'missing'>>;
      stillUnmerged(ctx: GitContext, paths: readonly string[]): Promise<Set<string>>;
      addPaths(ctx: GitContext, paths: readonly string[]): Promise<{ ok: boolean }>;
      send(state: GitStateArgs): Promise<void>;
      notifyResolved(counts: { resolved: number; failed: number; refused: number }): void;
      log(line: string): void;
      setTimeout?: typeof setTimeout;
      clearTimeout?: typeof clearTimeout;
      now?: () => number;
    }
    ```

  - `export class GitLoop`: `constructor(deps)`, `start(): void`, `trigger(): void`, `readObjects(raw: unknown): Promise<ReadObjectsResult>`, `markResolved(raw: unknown): Promise<MarkResolvedResult>`, `dispose(): void`
- Produces (`git-watcher.ts`):
  - `export function gitWatchTargets(gitDir: string, commonDir: string): Array<{ path: string; recursive: boolean }>`
  - `export function watchGitDirs(gitDir: string, commonDir: string, onChange: () => void): { dispose(): void }`
- Consumes: Task 1(`UI_GIT`, 검증, `WS.gitState`, `encodeAddKeysArgs({ destroyed })`), Task 4(`openGitContext`, `readGitState`, `readBlobs`, `stillUnmerged`, `addPaths`, `allowedObjectIds`).

- [ ] **Step 1: 실패하는 시험** (`test/git-loop.test.ts`, 가짜 시계와 가짜 deps)
  - `the first state is read and sent when the loop starts`: `seq`는 1이다.
  - `triggers within the quiet time are read once`: 100 ms 사이에 다섯 번 → 300 ms 뒤 한 번 읽는다.
  - `a steady stream of triggers still reads every 2 s`
  - `a trigger during a read reads again after it`, `reads never overlap`
  - `a final unavailable reason is sent once and not retried`
    - `no-git`, `git-too-old`, `not-a-repo`, `hooks-folder`는 한 번 보내고, 뒤의 `trigger`는 아무것도 하지 않는다.
    - `failed`는 다음 `trigger`에서 다시 연다.
  - `a send that fails is retried on the next trigger`
  - `readObjects serves only object ids of the last state`
    - 상태에 없는 ID는 `unknown`이다.
    - 9개는 `bad-args`다.
    - `data`를 base64로 풀면 `readBlobs`의 바이트다.
  - `readObjects before the first state or after dispose answers no-session`
  - `markResolved adds only paths git still lists as unmerged`
    - `stillUnmerged`가 A·B를 돌려준다. `[A, C]`로 부른다.
    - 기대: `addPaths([A])`, 결과 `{ resolved: 1, failed: 0, refused: 1 }`, `notifyResolved({ resolved: 1, failed: 0, refused: 1 })`. 그 뒤 상태를 한 번 더 읽어 보낸다.
  - `markResolved reports a failed add`: `ok: false` → `failed`가 경로 수다.
  - `every markResolved call notifies, even when all paths were refused`: `stillUnmerged`가 빈 집합이면 `addPaths`를 부르지 않고 `notifyResolved({ resolved: 0, failed: 0, refused: n })`이다.
  - `a second markResolved while one runs is busy`
  - `log lines carry counts only`: 로그 줄 어디에도 상태의 경로 문자열과 객체 ID가 없다.
- [ ] **Step 2: 실패하는 시험** (`test/git-watcher.test.ts`)
  - `gitWatchTargets watches the gitdir flat, the common refs recursively and the common dir flat`
  - `gitWatchTargets watches the worktree gitdir and the common refs`: `gitDir`와 `commonDir`가 다르면 셋, 같으면 둘(`gitDir` 평면, `refs` 재귀)이다.
  - `watchGitDirs calls back on a HEAD change and stops after dispose`(실제 임시 폴더)
- [ ] **Step 3: 실패 확인**
  - 실행: `pnpm --filter sbuild-ui test test/git-loop.test.ts test/git-watcher.test.ts`
  - 기대: FAIL
- [ ] **Step 4: 구현**
  - `GitLoop`는 컨텍스트를 처음 한 번 열고, 상태를 읽을 때마다 `seq`를 1 올린다. 마지막으로 보낸 상태를 둔다.
    - `readObjects`의 허용 ID는 `allowedObjectIds`다.
    - `markResolved`는 `stillUnmerged`로 거른 경로만 `addPaths`한다. 다른 것은 `refused`다. 끝나면 `trigger()`로 상태를 다시 읽는다.
  - `GitLoop`가 쓰는 로그 줄은 다음 셋뿐이다.
    - `git state #<seq>: entries=<n> conflicts=<n> op=<operation> truncated=<bool>`
    - `git unavailable: <reason>`
    - `git readObjects: requested=<n> served=<n>`, `git markResolved: resolved=<n> failed=<n> refused=<n>`
  - `container-window.ts`
    - `sendInitialKeys`가 성공해 `workspaceReady`가 된 뒤 만든다.
    - `send`는 `executeCommand(WS.gitState, state)`이고 `PING_TIMEOUT_MS` 안에 끝나야 한다.
    - `open`은 `openGitContext(record.clonePath, join(ctx.ext.globalStorageUri.fsPath, 'git-empty-hooks'))`다.
    - 컨텍스트를 연 뒤 `watchGitDirs(ctx.gitDir, ctx.commonDir, () => loop.trigger())`를 건다.
    - `notifyResolved`는 아래 알림이다.
  - 알림 문구. 호출마다 하나를 띄운다(L5).
    - `gitMarkResolved`(info, `failed`가 0): "SchrodingerBuild: 컨테이너 창의 요청으로 충돌 파일 {resolved}개를 해결됨으로 표시했습니다(호스트 git add). 더 이상 충돌이 아니어서 건너뛴 것 {refused}개. 병합 커밋은 호스트에서 하세요."
    - `gitMarkResolveFailed`(warn, `failed`가 1 이상): "SchrodingerBuild: 충돌 파일 {failed}개를 해결됨으로 표시하지 못했습니다(표시함 {resolved}개, 건너뜀 {refused}개). 호스트 git이 저장소를 쓰는 중이면 잠시 뒤 다시 하세요."
  - 파기 판: `fetchVersions`가 이미 `this.destroyed`에 모은다. 위의 두 `WS.addKeys` 호출이 `unavailable` 가운데 `this.destroyed`에 있는 판을 `destroyed`로 넘긴다. 시작할 때 찾은 파기 판은 `WS.start`의 `destroyedVersions`에도 이미 실린다(`fetchVersions`가 `WS.start`보다 먼저 돈다).
- [ ] **Step 5: 통과 확인**
  - 실행: `pnpm --filter sbuild-ui test`, `pnpm typecheck`, `pnpm --filter sbuild-ui package`, `node scripts/check-dev-hooks.mjs`
  - 기대: PASS. 개발 훅이 없다.
- [ ] **Step 6: 커밋**

```bash
git add packages/ext-ui AGENTS.md docs/extension.md
git commit -m "feat(ext-ui): M4 Task 5 git 상태 루프와 컨테이너가 부르는 UI 명령"
```

### Task 6: 컨테이너 모델 — 이름, 묶음, 객체 보기, 병합·해결 흐름 (`sbuild-workspace`)

근거: 설계 6.4, 6.5, 6.6, 6.7, S4.

**Files:**
- Create: `packages/ext-workspace/src/git-model.ts`(`vscode` 없음)
- Modify: `packages/ext-workspace/src/session.ts`
  - `WorkspaceController`에 `gitState(raw)`, `gitSummary()`, `git: GitModel | undefined`를 더한다.
  - 세션마다 모델을 만들고, `stopSession`에서 `clear()`한다. 만든 뒤 `WS.start`의 `destroyedVersions`로 `keysChanged`를 한 번 불러 파기 판을 채운다.
  - `addKeys`는 엔진에 키를 넘긴 뒤 `model.keysChanged(destroyed)`를 부른다.
  - `ControllerDeps.git?: GitHost`를 더한다.
- Modify: `packages/ext-workspace/src/extension.ts`(`WS.gitState`, `WS.gitSummary` 등록. `GitHost`는 `executeCommand(UI_GIT.*)`와 `vscode.workspace.fs`로 만든다)
- Modify: `packages/ext-workspace/package.json`(두 명령을 `when: false`로, 패치 하나 올림)
- Test: `packages/ext-workspace/test/git-model.test.ts`(새), `test/session.test.ts`

**Interfaces:**
- Produces (`git-model.ts`):
  - `GitHost`:

    ```ts
    export interface GitHost {
      readObjects(ids: string[]): Promise<ReadObjectsResult>;
      markResolved(paths: string[]): Promise<MarkResolvedResult>;
      readWorkspaceFile(plainRel: string): Promise<Buffer | undefined>;
    }
    ```

  - `export type GitModelEngine = Pick<EngineLike, 'readGitObject' | 'decryptRepoPath' | 'writeMergeResult' | 'settlePath'>`
  - `export type ItemGroup = 'conflicts' | 'changes' | 'untracked'`
  - `export type ConflictActions = 'merge' | 'one-side' | 'resolve-only'`
  - `GitItem`:

    ```ts
    export interface GitItem {
      group: ItemGroup;
      plainRel: string;
      repoRel: string;
      change?: 'modified' | 'added' | 'deleted';
      code?: UnmergedCode;
      head?: string;
      base?: string;
      ours?: string;
      theirs?: string;
      /** The stage git left in the work tree (S4, rename/rename): ours for UU, AA, UD and AU; theirs for DU and UA. */
      worktreeSide?: 'ours' | 'theirs';
      actions?: ConflictActions;
    }
    ```

  - `ObjectView`:

    ```ts
    export type ObjectView =
      | { kind: 'text'; text: string }
      | { kind: 'waiting-keys'; version: number }
      | { kind: 'unreadable'; reason: 'destroyed' | 'no-key' | 'path-or-damaged' | 'other-project' | 'not-encrypted' | 'unsupported' }
      | { kind: 'not-compared'; reason: 'binary' | 'too-large' }
      | { kind: 'gone' }
      | { kind: 'failed' };
    ```

  - `export type MergeAction = 'written' | 'stale' | 'edited' | 'unsaved' | 'binary' | 'too-large' | 'too-complex' | 'waiting-keys' | 'unreadable' | 'not-applicable' | 'failed'`
    - `unsaved`는 Task 7이 낸다(열린 편집기에 저장하지 않은 내용이 있음). 모델은 내지 않는다.
  - `export type ResolveOutcome = { resolved: number; failed: number; refused: number; unsettled: number } | { error: 'no-session' | 'busy' | 'failed' }`
  - 아래 단계의 결과를 모델의 형식으로 옮기는 규칙이다.

    | 받은 것 | 모델의 값 |
    |---|---|
    | `ReadObjectsResult`의 `ok: false`(이유와 상관없음) | `ObjectView` `failed` |
    | 객체의 `error: 'unknown'`·`'missing'` | `gone` |
    | 객체의 `error: 'too-large'` | `not-compared too-large` |
    | `GitObjectRead` `stopped` | `failed` |
    | `rejected` `TAMPERED`·`WRONG_PROJECT`·`NOT_ENCRYPTED`·`UNSUPPORTED_VERSION` | `unreadable` `path-or-damaged`·`other-project`·`not-encrypted`·`unsupported` |
    | `MergeWriteOutcome` `unsupported` | `MergeAction` `failed` |
    | `MarkResolvedResult`의 `ok: false` `no-session`·`busy` | 같은 이름의 `error` |
    | `MarkResolvedResult`의 `ok: false` `bad-args`·`failed` | `error: 'failed'` |
  - `export const MAX_COMPARE_BYTES = 5 * 1024 * 1024`, `CACHE_MAX_ENTRIES = 32`, `CACHE_MAX_BYTES = 32 * 1024 * 1024`
  - `export class GitModel`
    - `constructor(engine: GitModelEngine, host: GitHost, onChange: () => void)`
    - `apply(raw: unknown): boolean`: `WS.gitState`. 형식이 틀렸거나 `seq`가 마지막 값 이하면 `false`
    - `items(): readonly GitItem[]`, `itemFor(plainRel: string): GitItem | undefined`
    - `status(): { available: boolean; reason?: GitUnavailableReason; operation: GitOperation; conflictStyle: ConflictStyle; truncated: boolean; unreadable: number; seq: number }`
      - 쓸 수 없는 상태와 첫 상태 전에는 `operation: 'none'`, `conflictStyle: 'merge'`, `truncated: false`, `unreadable: 0`이다.
    - `object(oid: string, plainRel: string): Promise<ObjectView>`
    - `keysChanged(destroyed: readonly number[]): void`
    - `mergeWithMarkers(plainRel: string): Promise<MergeAction>`
    - `hasMarkers(plainRel: string): Promise<boolean>`: `<<<<<<<`로 시작하는 줄과 그 뒤에 `>>>>>>>`로 시작하는 줄이 있음(표시 뒤는 공백이나 줄 끝). `=======`만 있는 보통 파일은 거짓이다.
    - `resolve(plainRels: readonly string[]): Promise<ResolveOutcome>`
    - `deleteAndResolve(plainRel: string): Promise<ResolveOutcome>`
    - `summary(): GitSummary`, `noteQuickDiff(): void`, `clear(): void`
- Consumes: Task 1(형식, `parseGitState`), Task 2(`merge3`, `MergeStyle`), Task 3(엔진 메서드).

- [ ] **Step 1: 실패하는 시험** (`test/git-model.test.ts`, 가짜 엔진과 가짜 `GitHost`)
  - `names are decrypted and grouped into conflicts, changes and untracked`
  - `undecryptable and forbidden names are counted, not listed`: `decryptRepoPath`가 `undefined`를 주는 항목은 `status().unreadable`에만 센다.
  - `an older or malformed state is ignored`
  - `actions follow the conflict code`: `UU`·`AA` → `merge`, `DU`·`UD`·`AU`·`UA` → `one-side`, `DD` → `resolve-only`
  - `the worktree-side stage is ours for UU, AA, UD and AU and theirs for DU and UA`
  - `object decrypts with the item's plain path and caches it`: 같은 (ID, 경로)를 두 번 열면 `readObjects`는 한 번이다.
  - `the same object under another path is decrypted for that path`: 같은 ID를 다른 경로로 열면 엔진의 `readGitObject`가 그 경로로 다시 불리고, 앞 경로의 평문을 돌려주지 않는다(L7).
  - `object waits for a missing key and keysChanged retries it`
    - 엔진이 `missing-key 3`을 준다 → `waiting-keys 3`
    - `keysChanged([])` 뒤에 엔진이 `ok`를 주면 `onChange`가 불리고, 다시 열면 `text`다.
  - `destroyed versions read as destroyed, other unavailable versions as no-key`: `keysChanged([3])` 뒤 `unavailable 3` → `destroyed`, 다른 판 → `no-key`
  - `TAMPERED reads as path-or-damaged and WRONG_PROJECT as other-project`
  - `objects over 5 MiB or not text are not compared`(`isMergeableText`와 같은 판정)
  - `an id the host no longer knows is gone`: `readObjects`가 `unknown`을 준다.
  - `a new state drops cached objects it no longer names, and clear drops all`
  - `the cache keeps at most 32 objects and 32 MiB`
  - `mergeWithMarkers writes the merged text through the engine with the worktree-side cipher`
    - `UU`: `writeMergeResult`의 `baseCipher`가 `ours` 바이트이고, `text`가 `merge3` 결과다.
    - `DU`·`UD`·`AU`·`UA`·`DD`는 `not-applicable`이다.
  - `mergeWithMarkers merges add/add from an empty base`: `AA`이면 `baseCipher`가 `ours` 바이트이고 `merge3`의 `base`가 없다.
  - `mergeWithMarkers uses diff3 markers for diff3 and zdiff3 states`
  - `mergeWithMarkers passes the engine outcome through`: `stale`, `edited`가 그대로 오고, 엔진이 던지면 `failed`다.
  - `mergeWithMarkers stops at the first side that cannot be read`: `waiting-keys`, `unreadable`
  - `resolve settles each path before asking the host and skips unsettled ones`
    - A는 `file`, B는 `unsettled`다.
    - 기대: `markResolved`에 A의 `repoRel`만 간다. 결과의 `unsettled`가 1이다.
  - `resolve sends encrypted paths only`: `markResolved`가 받은 문자열 가운데 평문 경로는 없다.
  - `resolve refuses items that are not conflicts`
  - `deleteAndResolve deletes inside the engine job and resolves`: `settlePath`가 `deleteWorkspace: true`로 불리고 `absent`면 `markResolved`가 불린다.
  - `hasMarkers needs an opening and a closing marker`: `=======` 줄만 있는 파일은 거짓이다.
  - `summary has numbers only`
- [ ] **Step 2: 실패하는 시험** (`test/session.test.ts`)
  - `WS.gitState without a session is ignored`
  - `stop clears the git model`
  - `addKeys passes destroyed versions to the git model`
  - `the git model starts with the destroyed versions of WS.start`: `destroyedVersions: [3]`으로 시작한 세션에서 판 3의 `unavailable`은 `destroyed`로 보인다.
- [ ] **Step 3: 실패 확인**
  - 실행: `pnpm --filter sbuild-workspace test`
  - 기대: 새 시험이 FAIL이다.
- [ ] **Step 4: 구현**
  - 객체를 여는 차례
    1. 캐시(열쇠는 `(oid, plainRel)`)
    2. `host.readObjects([oid])`
    3. base64를 풀고 길이가 `MAX_OBJECT_BYTES` 이하인지 본다.
    4. `engine.readGitObject(data, plainRel)`
    5. 크기와 텍스트를 판정한다. 판정한 평문만 캐시에 둔다.
  - 기다리는 객체는 `(oid, plainRel)`로 모아 두고, `keysChanged`에서 지운 뒤 `onChange`를 부른다.
  - 병합 형식: `conflictStyle`이 `diff3`·`zdiff3`면 `diff3`, 아니면 `merge`
  - `resolve`는 한 번에 하나만 돈다. 돌고 있으면 `busy`다.
  - `GitHost`(`extension.ts`)
    - UI 명령을 부르고 30초를 넘기면 `{ ok: false, reason: 'failed' }`로 본다.
    - `readWorkspaceFile`은 `WORKSPACE_ROOT` 아래 경로만 읽는다. 지우기는 엔진의 `settlePath({ deleteWorkspace: true })`가 한다.
- [ ] **Step 5: 통과 확인**
  - 실행: `pnpm --filter sbuild-workspace test`, `pnpm typecheck`, `node scripts/test-linux.mjs`
  - 기대: PASS
- [ ] **Step 6: 커밋**

```bash
git add packages/ext-workspace
git commit -m "feat(ext-workspace): M4 Task 6 git 상태 모델과 병합·해결 흐름"
```

### Task 7: 편집기 연결 — 소스 제어, 가상 문서, 명령 (`sbuild-workspace`)

근거: 설계 6.4, 6.5 2–3번, S2, S3, S6, 3.1 G1–G4.

**Files:**
- Create: `packages/ext-workspace/src/git-scm.ts`(`vscode` 연결만. 판단은 `GitModel`에 있다)
- Modify: `packages/ext-workspace/src/extension.ts`(`registerGitScm(() => ctl.git)`)
- Modify: `packages/ext-workspace/package.json`
  - 명령 여섯: `sbuild.git.open`, `sbuild.git.merge`, `sbuild.git.compareSides`, `sbuild.git.markResolved`, `sbuild.git.keepRemaining`, `sbuild.git.deleteFile`
  - `menus.scm/resourceState/context`와 모든 명령의 `commandPalette` `when: false`
  - 패치 하나 올림
- Modify: `docs/extension.md` "변경 비교와 병합 충돌"의 컨테이너 문단: 묶음, 동작, 알림, 상한, rebase 이름, 가상 문서를 고칠 수 없음

**Interfaces:**
- Produces:
  - `export function registerGitScm(model: () => GitModel | undefined): vscode.Disposable`
  - 명령의 반환값: `sbuild.git.merge`는 `MergeAction`, `sbuild.git.markResolved`·`keepRemaining`·`deleteFile`은 `ResolveOutcome`, `sbuild.git.open`·`compareSides`는 `boolean`(열었는지). 첫 인자는 `SourceControlResourceState` 또는 `/workspace` 아래 `file:` `Uri`다(Task 8 하네스가 `Uri`로 부른다). 둘째 인자 `{ confirmed: true }`는 모달을 묻지 않고 "예"로 본다. 하네스가 쓰고, 문서에 적는다. 같은 창의 다른 확장은 이 인자 없이도 같은 일을 직접 할 수 있으므로 새 권한이 아니다.
  - 자원의 `contextValue`: `sbuild.conflict.merge`(`UU`·`AA`), `sbuild.conflict.oneSide`(`DU`·`UD`·`AU`·`UA`), `sbuild.conflict.other`(`DD`), `sbuild.change`, `sbuild.untracked`
- Consumes: Task 6 `GitModel`.

- [ ] **Step 1: 구현**
  - 공급자: `vscode.scm.createSourceControl('sbuild', 'SchrodingerBuild', Uri.file(WORKSPACE_ROOT))`. `inputBox.visible = false`이고 `inputBox.value`는 건드리지 않는다(S6).
  - 묶음: `conflicts` "병합 충돌", `changes` "변경", `untracked` "추적하지 않음". 셋 다 `hideWhenEmpty`다.
  - 자원
    - `resourceUri`는 `/workspace/<평문 경로>`다. 지운 파일은 `strikeThrough`다.
    - `tooltip`: "고침", "새 파일", "지움", "추적하지 않음", "충돌(<code>)"
    - 누르면 `sbuild.git.open`이다.
  - 가상 문서: `registerTextDocumentContentProvider('sbuild-git', …)`
    - URI는 `Uri.from({ scheme: 'sbuild-git', path: '/' + plainRel, query: oid })`이다. 빈 문서는 `query: 'empty'`다.
    - 만들 때 `Map<string, { oid?: string; plainRel: string }>`에 `uri.toString()`으로 적는다.
    - `ObjectView`가 `text`가 아니면 아래 표의 한 줄 문구를 내용으로 준다. 바뀌면 `onDidChange`를 쏜다.

    | `ObjectView` | 문구 |
    |---|---|
    | `waiting-keys` | `(SchrodingerBuild: 옛 키 판을 받는 중입니다)` |
    | `unreadable destroyed` | `(SchrodingerBuild: 읽을 수 없음 — 파기된 키 판)` |
    | `unreadable no-key` | `(SchrodingerBuild: 읽을 수 없음 — 서버가 이 키 판을 주지 않음)` |
    | `unreadable path-or-damaged` | `(SchrodingerBuild: 읽을 수 없음 — 경로가 다르거나 손상됨)` |
    | `unreadable other-project` | `(SchrodingerBuild: 읽을 수 없음 — 다른 프로젝트)` |
    | `unreadable not-encrypted`, `unsupported` | `(SchrodingerBuild: 읽을 수 없음 — 암호화된 파일이 아니거나 모르는 형식)` |
    | `not-compared` | `(SchrodingerBuild: 비교하지 않음 — 텍스트가 아니거나 5 MiB를 넘음)` |
    | `gone` | `(SchrodingerBuild: git 상태가 바뀌었습니다. 목록에서 다시 여세요)` |
    | 표에 없는 URI | `(SchrodingerBuild: 이 비교는 다시 열어야 합니다)` |

  - quick diff(G2): `quickDiffProvider.provideOriginalResource(uri)`는 `changes`의 `modified` 항목이면 HEAD 가상 문서, `ours`가 있는 충돌 항목이면 ours 가상 문서를 돌려주고 `noteQuickDiff()`를 부른다.
  - 명령(G2–G4)
    - `open`: `modified`는 `vscode.diff(HEAD 문서, 작업 공간 파일, '<경로> (HEAD ↔ 작업 공간)')`, `deleted`는 `vscode.diff(HEAD 문서, 빈 문서)`, `added`·`untracked`는 작업 공간 파일을 연다.
    - 충돌 항목의 `open`은 작업 공간 파일을 연다.
    - `compareSides`: `vscode.diff(ours 문서, theirs 문서, '<경로> (현재(HEAD) ↔ 들어오는 변경)')`
    - `merge`: 그 파일의 열린 `TextDocument`가 `isDirty`면 합치지 않고 `unsaved`다. 아니면 `GitModel.mergeWithMarkers` 뒤 `written`이면 그 파일을 연다.
    - `markResolved`
      - `hasMarkers`가 참이면 모달로 묻는다: "SchrodingerBuild: {경로}에 충돌 표시가 남아 있습니다. 그래도 해결됨으로 표시할까요?" 단추 "표시".
      - 묻기 전에 열린 편집기의 그 파일이 dirty면 저장한다(`TextDocument.save`).
    - `keepRemaining`은 `resolve([경로])`, `deleteFile`은 모달("SchrodingerBuild: {경로}를 지우고 해결됨으로 표시할까요?") 뒤 `deleteAndResolve`다.
  - 알림(컨테이너 창에서만. 평문 경로를 넣어도 된다)

    | 경우 | 문구 |
    |---|---|
    | `stale` | "SchrodingerBuild: {경로}의 저장소 파일이 병합 기준과 달라 충돌 표시를 쓰지 않았습니다. 목록이 다시 읽힌 뒤 다시 하세요." |
    | `edited` | "SchrodingerBuild: {경로}는 작업 공간에서 바뀐 내용이 아직 저장소에 반영되지 않아 충돌 표시로 덮지 않았습니다. 잠시 뒤 다시 하세요." |
    | `unsaved` | "SchrodingerBuild: {경로}에 저장하지 않은 내용이 있습니다. 저장한 뒤 다시 하세요." |
    | `binary`, `too-large`, `too-complex` | "SchrodingerBuild: {경로}는 텍스트가 아니거나 너무 크거나 복잡해 자동으로 합치지 않습니다. '양쪽 비교'를 보고 직접 고치세요." |
    | `waiting-keys` | "SchrodingerBuild: {경로}의 옛 키 판을 받는 중입니다. 잠시 뒤 다시 하세요." |
    | `unreadable` | "SchrodingerBuild: {경로}의 한쪽을 읽을 수 없어 합치지 않습니다." |
    | `unsettled` > 0 | "SchrodingerBuild: {n}개는 저장소에 아직 반영되지 않아 해결됨으로 표시하지 않았습니다." |
    | `refused` > 0 | "SchrodingerBuild: {n}개는 더 이상 충돌 항목이 아니어서 건너뛰었습니다." |
    | 이름을 풀지 못함(상태마다 한 번) | "SchrodingerBuild: 이름을 풀지 못한 git 항목 {n}개는 목록에 넣지 않았습니다." |
    | `truncated` | "SchrodingerBuild: 바뀐 파일이 1만 개를 넘어 일부만 보입니다." |

  - 쓸 수 없는 이유는 이유마다 세션에 한 번 보인다.

    | 이유 | 문구 |
    |---|---|
    | `git-too-old` | "SchrodingerBuild: 호스트 git이 2.41보다 낮아 평문 비교·병합을 쓰지 않습니다." |
    | `no-git` | "SchrodingerBuild: 호스트에서 git을 찾지 못해 평문 비교·병합을 쓰지 않습니다." |
    | `not-a-repo` | "SchrodingerBuild: 클론이 git 저장소의 맨 위가 아니라 평문 비교·병합을 쓰지 않습니다." |
    | `hooks-folder` | "SchrodingerBuild: 호스트의 빈 훅 폴더가 비어 있지 않아 평문 비교·병합을 쓰지 않습니다." |
    | `failed` | "SchrodingerBuild: 호스트 git 상태를 읽지 못했습니다. 저장소가 바뀌면 다시 읽습니다." |

  - 메뉴(`scmProvider == sbuild`)

    | `scmResourceState` | 동작 |
    |---|---|
    | `sbuild.conflict.merge` | `merge`, `compareSides`, `markResolved` |
    | `sbuild.conflict.oneSide` | `keepRemaining`, `deleteFile` |
    | `sbuild.conflict.other` | `markResolved` |

  - 명령 제목: "충돌 표시로 합치기", "양쪽 비교", "해결됨으로 표시", "남은 쪽 그대로 두기", "지우기", "변경 열기"
- [ ] **Step 2: 확인**
  - 실행: `pnpm --filter sbuild-workspace build`, `pnpm typecheck`, `pnpm --filter sbuild-ui package`, `node scripts/check-dev-hooks.mjs`
  - 기대: 성공하고 개발 훅이 없다.
  - 실행: `pnpm test`
  - 기대: PASS. 편집기 동작은 Task 9가 잰다.
- [ ] **Step 3: 커밋**

```bash
git add packages/ext-workspace docs/extension.md
git commit -m "feat(ext-workspace): M4 Task 7 소스 제어 공급자와 sbuild-git 가상 문서"
```

### Task 8: 실측 하네스

근거: 설계 8장.

**Files:**
- Modify: `packages/ext-ui/src/dev-queue.ts`(단계 아홉, 검사 값 `m4Canary`·`m4CanaryName`, 큐 필드 `m4Seed`), `packages/ext-ui/src/dev-harness.ts`, `packages/ext-ui/src/dev-scan.ts`
- Test: `packages/ext-ui/test/dev-queue.test.ts`(새 단계의 구문 분석과 새 템플릿이 파서를 통과하는지)
- Modify: `scripts/e2e/m3b.mjs`
  - 기존 `clone --name`(빈 보호 클론의 `git init`)은 그대로 둔다. 이름은 모두 `NAME`(`[a-z0-9-]`)을 따른다.
  - 새 명령
    - `bare --name <n>`: `<WORK>/bare/<n>.git`에 `git init --bare`
    - `clone-from --name <n> --from <bare 이름>`: `<WORK>/clones/<n>`에 `git clone`
    - `worktree --clone-name <n> --name <w>`: `<WORK>/clones/<n>`에서 `git worktree add <WORK>/clones/<w>`
  - `parseArgs`(`strict: true`)에 `from`을 더한다(`clone-name`은 있다).
  - 자리표시자 `{{m4Seed}}`를 더한다. `launch`마다 같은 값이어야 하므로 `bare`가 처음 만들 때 32바이트 무작위 값을 `<WORK>/m4-seed`에 두고 읽는다. canary는 이 값이 아니라 하네스가 이 값에서 파생한 값이라, 렌더한 큐 파일(`%TEMP%` 아래)에서 검사에 걸리지 않는다.
  - `{{clone}}`은 지금처럼 `launch --clone`의 클론이다. 클론 A·B 모두 `clone-from`으로 만든다. `origin`이 bare라 `hostGit push`·`pull`에 경로가 필요 없다.
  - `cleanup`을 넓힌다: 연결된 worktree는 `git worktree remove --force`로 먼저 걷고, `<WORK>/bare/`, `<WORK>/m4-marker/`, `<WORK>/m4-seed`, M4 클론을 모두 지운다. 지금 `cleanup`은 프로필과 클론 하나만 지운다.
- E6의 심기와 표식 검사는 드라이버 명령이 아니라 큐 단계다. `launch`는 큐 하나를 끝까지 돌리고, 외부 명령을 기다리는 단계가 없어 큐 사이에 끼울 수 없다.
- Create: `scripts/e2e/m4/queue-*.json`, `scripts/e2e/fixtures/m4/`
  - 예제에는 `src/main.txt`, `dir with space/a#b?.txt`, `%41.txt`, 바이너리 `logo.bin`을 둔다.
  - 기대 해시는 템플릿에 적는다.
  - 기대 해시를 적는 파일(`src/main.txt` 등)에는 canary를 넣지 않는다. canary는 따로 `notes.txt`에 `writeCanaryLine`으로 쓴다. 해시가 무작위 값에 따라 바뀌지 않게 하려는 것이다.
- Modify: `scripts/e2e/README.md` "M4 비교·병합 실측"

**Interfaces:**
- 새 큐 단계

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `hostGit {args, expectExit?}` | 호스트에서 `git -C <이 창의 클론> …args`다. 사용자가 평소 하는 git이라 막음을 걸지 않는다. 첫 인자는 `add`, `commit`, `push`, `pull`, `fetch`, `merge`, `rebase`, `cherry-pick`, `checkout`, `switch`, `reset`, `rm`, `config`, `worktree` 가운데 하나다. 출력은 버린다 | `exitCode` |
| `gitSummary {expect, timeoutMs}` | `WS.gitSummary`를 `expect`의 개수(`conflicts`, `changes`, `untracked`, `unreadable`, `quickDiffServed` 하한)와 같아질 때까지 부른다 | 개수, `matched` |
| `gitOpen {path, side, sha256, timeoutMs}` | `side: head`는 `sbuild.git.open`, `ours`·`theirs`는 `sbuild.git.compareSides`를 `/workspace/<path>` URI로 부른다. 열린 비교 탭의 `sbuild-git` 쪽 문서가 `/<path>`인지, 내용 SHA-256이 `sha256`인지 본다 | `opened`, `uriMatches`, `contentMatches` |
| `gitAction {action, path, timeoutMs}` | `merge`, `markResolved`, `keepRemaining`, `deleteFile`을 `{ confirmed: true }`로 부른다. 10초짜리 `commandRan`을 쓰지 않고 `timeoutMs`까지 기다린다 | `outcome` |
| `acceptConflicts {path, which}` | 파일을 열고 `merge-conflict.accept.all-current`·`all-incoming`·`all-both`를 부른 뒤 저장한다. 먼저 `vscode.commands.getCommands(true)`에 그 명령이 있는지 보고, 없으면 그 이유로 실패한다(이 PC에서 명령 이름을 확인하지 못했다) | `markersLeft` |
| `writeCanaryLine {path, channel}` | 작업 공간 파일 끝에 `channel`(`head`, `ours`, `theirs`)의 파생 canary 한 줄을 붙인다. `channel: name`이면 이름에 파생 canary가 든 빈 파일 `<path>/m4-<canary>.txt`를 만든다 | `written` |
| `plantHost {}` / `unplantHost {}` | 이 창의 클론에 E6의 저장소 설정(`core.fsmonitor`, `filter.mark.clean`), 훅(`post-index-change`), 작업 트리 `.gitattributes`를 심고 걷는다. 표식은 `<WORK>/m4-marker/`에 쓰는 명령이다 | `planted` |
| `markerCheck {expect, control?}` | 표식 파일 수를 센 뒤 표식을 지운다. `control: true`면 세기 전에 막음 없이 `git add -- <스테이징한 경로>`를 한다(양성 대조). `expect: 'none'`은 0일 때, `'some'`은 1 이상일 때 통과다. `'none'`이면 스테이징한 blob마다 디스크 파일과 같은지도 본다. 이 단계의 다른 git은 `host-git.ts`와 같은 막음을 건다 | `markers`, `stagedMatches` |

- 파생 canary: 큐의 `m4Seed`에서 `sha256(seed + ':' + channel)`의 hex(64자)를 만든다. 하네스 메모리에만 두고 로그에는 찾은 개수만 남긴다. 64자라 `uniqueNeedles`의 16바이트 하한을 넘는다.
- 새 검사 값
  - `m4Canary`: `head`·`ours`·`theirs` 파생 값의 내용 바늘(`textNeedles`). 받아들인 곳을 포함해 어디에도 새로 생기면 안 된다.
  - `m4CanaryName`: `name` 파생 값의 이름 바늘(`NameNeedle`, 기존 `canary`의 `names`와 같다). 받아들인 곳(편집기 기록)에만 있어야 한다.

- 평문 경로는 큐 템플릿과 예제에만 있다. 로그에는 불리언, 개수, 결과 코드만 남긴다(M3-B와 같다).

- [ ] **Step 1: 실패하는 시험** (`dev-queue.test.ts`)
  - 새 단계 아홉과 `m4Canary`, `m4CanaryName`, `m4Seed`(64자 hex)를 받는다. `writeCanaryLine`의 `channel`과 `markerCheck`의 `expect`는 정한 값만 받는다.
  - `hostGit`의 허용 밖 하위 명령(`gc`, `-c`, `--exec-path`)을 거부한다.
  - `scripts/e2e/m4/`의 모든 템플릿이 파서를 통과한다.
- [ ] **Step 2: 실패 확인**
  - 실행: `pnpm --filter sbuild-ui test test/dev-queue.test.ts`
  - 기대: FAIL
- [ ] **Step 3: 구현**
  - 먼저 잰다: UI 확장 호스트(하네스)가 `vscode.workspace.openTextDocument`로 컨테이너 확장이 만든 `sbuild-git:` 문서의 내용을 읽을 수 있는지. 읽지 못하면 `gitOpen`의 `contentMatches`를 다시 설계하고 PR에 적는다. 이 값은 하네스에서만 메모리로 다룬다.
  - 단계와 드라이버 명령을 만든다.
  - 큐 템플릿은 Task 9의 E1–E8 창 순서대로 만든다. 창마다 큐 하나다.
- [ ] **Step 4: 통과 확인**
  - 실행: `pnpm --filter sbuild-ui test`, `node --test scripts/e2e/m3b.test.mjs`, `pnpm --filter sbuild-ui package:dev`, `pnpm --filter sbuild-ui package`, `node scripts/check-dev-hooks.mjs`
  - 기대: PASS. 기본 번들에 개발 훅이 없다.
- [ ] **Step 5: 커밋**

```bash
git add packages/ext-ui scripts/e2e
git commit -m "feat(e2e): M4 Task 8 비교·병합 실측 하네스"
```

### Task 9: 실측 E1–E8과 보고서, 문서 마무리

근거: 설계 8장, 9장.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m4-e2e.md`
- Modify: `docs/operations/plaintext-locations.md`(E4 결과), `docs/extension.md`("Resolve with AI"), `README.md`·`README.ko.md` 로드맵("Readable Git diff and merge for encrypted files" → Done)
- Modify: 설계 `docs/superpowers/specs/2026-11-29-m4-git-diff-merge-design.md`
  - 상태 줄
  - 구현이 달라지거나 값을 정한 곳에 `**[M4 구현]**` 문단. "계획에서 정한 값" 표와 실측에서 바뀐 것이다.

준비:
- 서버: `onprem.mjs up`
- `m3b.mjs bare --name m4` → `clone-from --name a --from m4`. 클론 B는 E1의 push 뒤에 `clone-from --name b --from m4`로 만든다.
- 계정: dev1(클론 A), dev2(클론 B, 설계 8장 E3 "다른 계정"). 프로필은 하나를 쓰고 창마다 로그인한다.
- 편집기: Cursor와 VS Code를 각각 격리 프로필로, 한 번에 하나만 띄운다.

| | 큐와 드라이버 | 통과 기준 |
|---|---|---|
| E1 | 클론 A에 예제를 가져오고 `writeCanaryLine`(`head`, `name`)을 한 뒤 커밋하고 push한다. `notes.txt`의 `head` 줄을 지우고, 파일 셋을 고치고, 하나를 새로 만들고, 하나를 지우고, 하나를 추적하지 않게 둔다 | `gitSummary`가 개수대로 나온다. 특수 문자 이름을 포함해 `gitOpen head`의 `uriMatches`가 참이다 |
| E2 | E1의 고친 파일 | `gitOpen head`의 `contentMatches`가 참이다(HEAD 평문 해시). 파일을 연 뒤 `quickDiffServed`가 1 이상이다 |
| E3 | 창을 차례로 띄운다(한 번에 하나). ① 클론 B(dev2): `src/main.txt`의 같은 줄을 바꾸고 `notes.txt`에 `writeCanaryLine theirs`를 한 뒤 `hostGit commit`·`push` → 닫기. ② 클론 A(dev1): 같은 줄을 다르게 바꾸고 `writeCanaryLine ours`를 한 뒤 커밋하고 `hostGit pull`로 충돌을 낸다. 두 파일에 `gitAction merge` → `acceptConflicts both` → `gitAction markResolved` → `hostGit commit --no-edit` → `push` → 닫기. ③ 클론 B: `hostGit pull` 뒤 `src/main.txt`의 `fileSha256` | ②에서 차례대로 `conflicts` 2, `written`, `markersLeft` 0, `resolved` 1씩, 커밋 0이고 `gitMarkResolved` 알림이 떴다. ③의 `fileSha256`이 합친 평문 해시다. 같은 흐름을 `merge.conflictStyle diff3`과 `pull --rebase`로 한 번씩 더 한다 |
| E4 | E1–E3 뒤 편집기를 닫고(`close-editor`) 같은 프로필로 다시 띄워 `secretScan`(`m4Canary`, `m4CanaryName`)을 한다. 대상: 프로필, `%APPDATA%`, `%LOCALAPPDATA%`, `%TEMP%`(측정 시작 뒤 바뀐 파일), `Backups`, 클론의 작업 트리와 `.git`, `docker inspect`. 양성 대조: E1에서 이름 canary 파일을 편집기로 연다 | `m4Canary`는 모든 대상에서 0건(받아들인 곳 포함). `m4CanaryName`은 `plaintext-locations.md`가 받아들인 곳 밖에서 0건이고, 양성 대조로 상태 DB에서는 1건 이상이다 |
| E5 | 커밋 뒤 `onprem.mjs admin rotate` → `sbuild.rekey` → 편집 종료 → 다시 시작(작업 트리에는 새 판만 남는다). 그 뒤 HEAD 쪽을 연다. 다음에 `admin destroy <옛 판>` → 다시 시작 → 연다 | 처음에는 `contentMatches`가 참이다(옛 판을 받아 비교). 파기 뒤에는 "파기된 키 판" 문구의 해시다 |
| E6 | E3 ②와 같은 창, 같은 큐 안에서 한다. 충돌을 낸 뒤(그때까지의 git은 사용자의 git이라 막음이 없다) `plantHost`를 한다. `.git/config`가 바뀌어 상태가 다시 읽힌 것을 `gitSummary`로 본 뒤 `markerCheck none`을 한다. 이어서 `gitAction merge` → `acceptConflicts` → `gitAction markResolved` → `markerCheck none` → `markerCheck some, control` → `unplantHost` → `hostGit commit`. 컨테이너에서 `/repo/.git` 쓰기를 시도한다 | 두 `markerCheck none`이 표식 0건이고 `stagedMatches`가 참이다. `control`에서는 표식이 생긴다. `.git` 쓰기는 실패한다(M3-B B11과 같은 검사) |
| E7 | E1–E3 뒤 `secretScan`(`m4Canary`, `m4CanaryName`): 프로필 `logs`, `User/globalStorage` | `sbuild-ui` 로그와 상태에 둘 다 0건이다 |
| E8 | `m3b.mjs worktree --clone-name a --name wt`로 worktree를 만들고 `launch --clone <WORK>/clones/wt`로 그곳을 편집한다. E1·E2를 한 뒤 `hostGit commit`을 하고, 다른 브랜치를 `hostGit merge`로 합쳐 충돌을 낸다 | E1·E2가 통과한다. 커밋 뒤 `changes`가 0, 병합 시작 뒤 `conflicts`가 기대값이 된다(작업 트리 파일이 그대로인 경우 포함) |

- [ ] **Step 1: E1–E8을 Cursor로 잰다.** 기준을 못 넘으면 고친 PR을 먼저 병합하고 다시 잰다.
- [ ] **Step 2: 같은 큐를 VS Code로 잰다.** E4의 양성 대조도 한다. 스파이크에서 VS Code는 재지 않았다(7.1).
- [ ] **Step 3: "Resolve with AI" 확인.** Cursor 컨테이너 창의 충돌 표시에 그 CodeLens가 붙는지 본다. 누르지 않는다.
  - `docs/extension.md`와 `plaintext-locations.md`(Cursor 서버 전송 줄 옆)에 적는다. 이 CodeLens는 Cursor의 AI 기능이고, 누르면 충돌 구역의 평문이 Cursor 서버로 갈 수 있다. AI 허용 결정(1단계 1.1)의 범위로 받아들이고, 네트워크 내용은 재지 않았다고 적는다.
- [ ] **Step 4: 보고서와 문서**
  - 보고서: 환경(편집기, git, Docker 판), 항목마다 결과, 편차, 정리 결과(남은 프로필·컨테이너·볼륨 0)
  - `plaintext-locations.md`, README 둘, 설계 `**[M4 구현]**`, AGENTS.md 남은 함정
  - 측정한 날 보고서를 push한다.
- [ ] **Step 5: 정리**
  - `m3b.mjs cleanup`(넓힌 것: worktree, bare, 표식, 씨앗, M4 클론), `onprem.mjs down`, `%TEMP%\sbuild-e2e`를 지운다.
  - 측정 프로젝트의 볼륨만 지운다.
  - 메모리를 회수하고, 돌고 있는 WSL 배포판이 있으면 요청자에게 알린다.
- [ ] **Step 6: 커밋**

```bash
git add docs README.md README.ko.md AGENTS.md
git commit -m "docs(report): M4 비교·병합 실측 E1–E8"
```
