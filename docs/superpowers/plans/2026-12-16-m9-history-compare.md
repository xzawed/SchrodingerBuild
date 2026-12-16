# M9 기록 보기와 브랜치 비교 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 편집 세션의 컨테이너 창에서 커밋된 기록(파일 기록, 커밋 기록, blame)과 두 커밋 사이의 차이를 평문으로 본다. 호스트는 지금처럼 git과 암호문만, 컨테이너는 키와 평문만 맡는다.

**Architecture:**
- **`@sbuild/ext-protocol`:** 컨테이너가 부르는 UI 명령 넷(`sbuild.ui.git.refs`·`log`·`changes`·`compare`)의 형식과 검증.
- **`sbuild-ui`(호스트):** `git log` 대신 하위 명령(`for-each-ref`, `rev-list`, `cat-file`, `diff-tree`, `merge-base`)을 기록 막음을 걸어 부르고 구문 분석한다. 결과로 내준 커밋·blob ID만 다음 인자와 `readObjects`로 받는다.
- **`@sbuild/sync`:** 줄 비교와 첫 부모 blame 걷기(`vscode` 없음). 엔진에 평문 경로를 암호화된 경로로 바꾸는 공개 함수.
- **`sbuild-workspace`(컨테이너):** 기록 모델(이름 풀기, 기록 표, 따로 둔 캐시), blame 실행기, 트리 보기 "SchrodingerBuild 기록", QuickPick, `vscode.diff`, `sbuild-git:` 기록 문서, blame 꾸밈과 호버.
- **실측:** M4 하네스를 넓혀 설계 7.2 H1–H12를 Cursor와 VS Code에서 잰다.

판단 로직은 `vscode`를 쓰지 않는 모듈(`host-history.ts`, `history-loop.ts`, `blame.ts`, `history-model.ts`, `blame-run.ts`, `history-rules.ts`)에 두고 시험한다. 에디터 연결(`history-view.ts`, `container-window.ts`·`extension.ts`의 배선)은 실측(Task 11)으로 잰다.

**Tech Stack:** Node 22, TypeScript ESM, Vitest, pnpm, esbuild, vsce, Docker Desktop. 호스트 git 2.41 이상(부분 클론은 2.44 이상, 설계 5.2). 줄 비교는 `@sbuild/sync`가 이미 쓰는 `node-diff3` 4.0.0(MIT)의 `diffIndices`다. 새 npm 의존성은 없다.

**Spec:** `docs/superpowers/specs/2026-12-16-m9-history-compare-design.md`(요청자 승인 2026-12-16). 상위는 로드맵 `2026-12-11-phase1-completion-roadmap-design.md` 7장 W10 순서 3과 M4 설계(`2026-11-29-m4-git-diff-merge-design.md`). 이 계획은 M9 설계의 절 번호로 근거를 단다.

| Task | 무엇 | 설계 |
|---|---|---|
| 1 | 스파이크 S1–S5와 보고서 | 7.1 |
| 2 | 명령 형식 | 5.3 |
| 3 | 호스트: 기록 막음, ref, 커밋 목록, 커밋 객체 | 5.2 |
| 4 | 호스트: 바뀐 항목, 두 커밋 비교 | 5.2 |
| 5 | 호스트 연결: 내준 ID, 인자 검사, 명령 처리 | 5.3, 5.4, 5.9 |
| 6 | 줄 비교와 blame 걷기(`sync`) | 5.6 |
| 7 | 컨테이너 기록 모델 | 5.4, 5.5, 5.7 |
| 8 | blame 실행기 | 5.6, 5.7, 5.8 |
| 9 | 편집기 연결: 트리 보기, 명령, 비교, 꾸밈 | 5.5, 5.6 |
| 10 | 실측 하네스 | 7.2 |
| 11 | 실측 H1–H12, 보고서, 문서 마무리 | 7.2, 5.12 |

## 계획에서 정한 값

설계 9장(구현자 재량)과 설계가 비워 둔 값이다. 스파이크가 정하는 칸은 Task 1이 채우고 그 커밋에서 이 표를 고친다. Task 11이 설계의 해당 절에 `**[M9 구현]**`으로 옮긴다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 명령 이름 | `sbuild.ui.git.refs`, `sbuild.ui.git.log`, `sbuild.ui.git.changes`, `sbuild.ui.git.compare`. `ext-protocol`의 `UI_GIT_HISTORY` | AGENTS.md의 `sbuild.ui.git.*` 규칙 안에 둔다 |
| HEAD 읽기 | `refs` 명령에서 `symbolic-ref --quiet HEAD`(분리된 HEAD면 끝 코드 1)와 `rev-parse --verify --quiet HEAD^{commit}`(커밋이 없으면 끝 코드 1). 인자는 고정이다 | 설계 5.6·9장 "HEAD의 커밋 ID를 받는 길". `for-each-ref`는 2.46 전에는 HEAD를 내지 않는다. 2026-12-16 git 2.56 확인 |
| 기록 막음(전역) | `--no-pager`, `--no-replace-objects`, `-c gc.auto=0`, `-c diff.submodule=short`. Task 1 S1에서 git 2.41·2.43·2.56 모두 심은 설정의 프로그램이 하나도 돌지 않았고 출력이 심기 전과 같아 이대로 정했다 | 설계 5.2, `docs/superpowers/reports/2026-12-16-m9-spikes.md` |
| 환경에서 더 빼는 것 | `GIT_PAGER`, `PAGER`, `GIT_EXTERNAL_DIFF`, `GIT_DIFF_OPTS`, `GIT_REPLACE_REF_BASE`, `GIT_GRAFT_FILE`(`spawnGit`이 다시 둔다, 아래 "이식 파일")과 `GIT_TRACE`로 시작하는 모든 변수. 어느 철자든 뺀다(`withoutGitPointers`의 `alsoRemove`). M4 호출에도 똑같이 뺀다(`scrubbedGitEnv`) | 설계 5.2. 지금 M4 명령은 이것들을 쓰지 않으니 빼도 바뀌는 것이 없다. Windows의 변수 이름은 대소문자를 가리지 않아, 두 철자가 남으면 git이 어느 것을 볼지 알 수 없다(`host-git.ts`의 `withoutGitPointers` 주석) |
| 이식 파일 | `spawnGit`이 자기를 거치는 모든 git 호출(M4와 기록)의 환경에 `GIT_GRAFT_FILE=<빈 훅 폴더>/no-grafts`를 얹는다(`scrubbedGitEnv`가 사용자 환경의 것을 어느 철자든 뺀 뒤다). 훅 폴더가 비었는지는 첫 호출 전에 이미 확인하므로 그 경로에는 파일이 없고, git은 없는 이식 파일을 이식 없음으로 읽는다. `--no-replace-objects`는 이식 파일을 끄지 못했다. 얕은 클론의 경계는 그대로다(모두 Task 1 S1, git 2.41·2.43·2.56). 기록을 끄는 까닭 `grafts`는 두지 않는다. M4 명령(상태, 객체 읽기, 해결 표시)은 부모를 걷지 않으므로 바뀌는 것이 없다. `spawnGit`을 거치지 않는 `commitsBehindUpstream`(`repo.ts`, `rev-list --count HEAD..@{upstream}`)에는 두지 않는다. 그 호출은 `scrubbedGitEnv`만 받으므로 사용자 환경의 `GIT_GRAFT_FILE`은 빠지고 저장소의 `.git/info/grafts`를 따른다. 상태 표시줄의 개수일 뿐이고, `.git`은 컨테이너가 쓸 수 없어(M7) 그 파일은 호스트 사용자만 둘 수 있으므로 막지 않는다 | 설계 5.2의 첫 길. 새 파일을 만들지 않고 기존 확인을 쓴다 |
| 커밋 목록 | `rev-list --skip=<n> --max-count=<쪽 크기 + 1> [--first-parent] --end-of-options <커밋> [-- <경로>]`. 경로는 파일 기록과 blame에만, `--first-parent`는 blame에만 준다. 하나 더 받아 `more`를 안다 | 설계 5.2 "걷기" |
| 바뀐 항목 | 커밋 여럿은 `diff-tree --stdin -r --raw -z --no-abbrev --no-renames --no-ext-diff --no-textconv --root --always [--] [<경로>]` 한 번. 줄은 `<커밋> <첫 부모>`, 뿌리 커밋은 `<커밋>`만. `-z` 출력에서 커밋 ID는 NUL로 끝나고, `--always`가 바뀐 것이 없는 커밋의 머리도 내므로 입력한 커밋마다 레코드가 차례로 하나씩 온다(`--always`가 없으면 빈 커밋의 레코드가 빠진다). 얕은 경계 커밋은 넣지 않는다: 혼자 넣으면 `--root` 때문에 빈 트리와 견주어 모든 파일이 `A`로 나오고, 없는 부모와 짝지으면 끝 코드 128로 묶음 전체가 끝난다. 이 칸의 동작은 모두 2026-12-16 git 2.56에서 쟀다. 응답 하나의 항목 합계는 `MAX_GIT_ENTRIES`이고, 넘으면 남은 커밋의 항목을 자르고 `truncated`. 두 커밋 비교는 명령줄 꼴 `diff-tree -r --raw -z … --end-of-options <옛> <새>` | 설계 5.2. `<뿌리> <빈 트리>` 줄은 fatal 128 |
| 짧은 ID | 앞 8자 | |
| ref 목록 형식 | `for-each-ref --format=%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(refname)`. 필드는 NUL, 레코드는 줄바꿈으로 나눈다(ref 이름에는 제어 문자가 들어갈 수 없다). `%(*objecttype)`이 `commit`이면 `%(*objectname)`을, 가벼운 태그와 브랜치는 `%(objectname)`을 쓴다. `tag`면(겹친 태그: git 2.41·2.43은 한 겹만 벗긴다. 2.56은 끝까지 벗긴다) 그런 ref 모두의 `<objectname>^{commit}` 줄을 `cat-file --batch-check=%(objectname) %(objecttype)`(형식은 한 인자) 한 번에 주어 벗긴다. 답의 종류가 `commit`이면 그 ID를 쓰고, `<줄> missing`이면(트리나 blob을 가리킨다) 뺀다. 그때도 끝 코드는 0이고 묶음은 이어진다(2.41·2.56에서 쟀다. 2.43은 재지 않았다). 그 밖의 형식은 뺀다 | 설계 5.2, Task 1 S1 |
| 공통 조상 | `merge-base --all --end-of-options <A> <B>`. 끝 코드 0은 줄마다 ID, 1은 없음(`[]`), 그 밖은 실패다(없는 객체는 128, 2026-12-16 git 2.56 확인). 없으면 `since-base` 결과는 `bases: 'none'`, `base` 없음, 항목 0개다. 화면 문구는 "공통 조상 없음 — 두 끝 비교를 쓰세요" | 설계 5.2는 "공통 조상 없음"만 정했다 |
| git 출력 상한 | 기록 명령은 `runGit`에 `maxBuffer: HISTORY_MAX_BUFFER`(64 MiB)를 준다(기본은 1 MiB). 넘으면(`overflow`) 온전한 레코드만 쓰고 `truncated` | 설계 5.8 |
| 이름과 ref 이름의 상한 | 설계 5.8에 없는 값이다. 호스트가 이름·이메일을 `MAX_PERSON_CHARS` 바이트에서 UTF-8 경계로 자르고, `MAX_REF_CHARS` 바이트를 넘는 ref는 빼고 `truncated`로 표시한다. 컨테이너의 검증은 호스트가 보내지 않는 값만 거부한다 | Task 11이 설계 5.8에 `[M9 구현]`으로 적는다 |
| 실패 이유의 대응 | 호스트의 `bad-args`는 컨테이너에서 `failed`다(컨테이너가 이미 검사한 인자이므로 판이 어긋났거나 결함이다). 나머지는 같은 이름이다. `busy`는 `withGit`의 기다리는 줄이 찬 때뿐이고, M4 `readObjects`가 그때 돌려주는 `failed`는 그대로 둔다 | 설계 5.3 |
| `WS.historySummary`가 돌려주는 것 | 숫자(개수, 순위), 참·거짓, `ext-protocol`이 정한 코드(`view`, `bases`, 경계 까닭)뿐이다. 순위는 blame 묶음의 커밋을 새것부터 센 번호다. AGENTS.md의 "돌려주는 값은 개수와 버전 번호뿐이다"를 Task 2가 "숫자(개수, 버전 번호, 순위)와 `ext-protocol`이 정한 코드뿐이다"로 고친다. 가져오기 결과(`reason`)가 이미 코드를 돌려준다 | AGENTS.md. 평문이 들어갈 자리가 없다 |
| 날짜 | 작성자 시각을 그 커밋의 시간대로 `YYYY-MM-DD HH:mm (+0900)` | 커밋에 적힌 시간대를 쓰면 PC 시간대와 상관없다 |
| 줄 비교 | `node-diff3`의 `diffIndices`. 줄은 끝의 `\n`까지 든 UTF-8 문자열 | 설계 9장. 이미 `@sbuild/sync`의 의존성(MIT)이라 번들 크기가 늘지 않는다 |
| blame 다시 맞춤 간격 | 버퍼가 바뀐 뒤 300 ms 조용하면 | 설계 5.6 "수백 ms" |
| blame 결과 캐시 | (커밋, 평문 경로) 8개 | 설계 5.6 |
| 꾸밈 | 같은 소유가 이어지는 줄 묶음마다 둘: 첫 줄 끝의 `after` 글(색 `editorCodeLens.foreground`)과, 묶음 전체의 호버. Task 1 S4에서 2000묶음이 0.14–0.15초에 걸렸고 스크롤 시간이 꾸밈이 없을 때와 같아 이대로 정했다 | 설계 5.6 "표시" |
| 트리 보기 | `contributes.views.scm`의 `sbuild.history`("SchrodingerBuild 기록"). Task 1 S2에서 Cursor와 VS Code 1.150의 컨테이너 창에 보였고, 펼친 항목의 라벨과 `id`는 프로필에 남지 않았다 | 설계 5.5 |
| 커밋 전체 보기 | 커밋 항목의 메뉴 "이 커밋의 모든 변경 열기"와 내부 명령 `sbuild.history.openCommit`이 그 커밋의 바뀐 파일 전부를 `vscode.changes` 한 탭에 연다. 트리에 읽어 둔 파일을 쓰지 않고 경로 없이 새로 읽으므로, 파일 기록의 커밋에서도 그 파일 하나가 아니라 커밋의 모든 변경이다. 셋은 (작업 공간 URI, 옛 기록 문서, 새 기록 문서)이고 빈 쪽은 `openChange`와 같다. 탭 제목은 `<짧은 ID> 커밋의 변경`(제목·경로 없음). 파일이 `MAX_COMMIT_VIEW_FILES = 100`개를 넘으면 열지 않고 "파일이 많아(<수>개) 한 화면에 열지 않습니다. 파일마다 여세요"를 알린다. 비교 보기에는 두지 않는다. 편집기는 문서를 한꺼번에 청할 수 있다(S3에서 비교 2개에 공급자 호출 4번이 바로 왔다). 호스트의 `readObjects`는 한 번에 하나, 기다리는 줄 8개이고 그 뒤는 바로 `failed`라(`git-loop.ts`의 `MAX_QUEUED_READS`), 기록 모델이 blob 읽기를 `MAX_READ_OBJECTS`개씩 묶어 한 번에 한 호출만 보낸다(Task 7) | 설계 5.5, Task 1 S3(두 편집기에서 `TabInputTextMultiDiff` 하나로 열렸다). 상한은 재지 않은 값이다: 옛·새 200개를 8개씩 25번에 읽으면 S5 왕복(약 50 ms)으로 몇 초다. Task 11 H2가 잰다 |
| 트리 항목 `id` | `<세대>/<종류>/<커밋 ID 또는 cmp>/<순번>`. 종류는 `h`(머리), `c`(커밋), `f`(파일), `m`(더 보기), `e`(문구). 세대는 트리를 새로 채울 때마다 1씩 는다 | 설계 5.5. 평문이 없고, 커밋 ID가 범위라 트리 안에서 겹치지 않는다 |
| 기록 문서 `query` | `h.<커밋 ID>.<blob ID>`. 빈 쪽은 M4와 같은 `empty` | M4 문서의 `query`(hex ID나 `empty`)와 섞이지 않는다 |
| 문서의 커밋 | 새 쪽은 그 커밋, 옛 쪽은 견준 부모. 두 끝 비교는 A와 B, 갈라진 뒤 비교는 공통 조상과 B | 설계 5.5·5.6. blame이 그 문서의 판에서 시작한다 |
| 명령(컨테이너) | 팔레트: `sbuild.history.show` "SchrodingerBuild: 기록 보기", `sbuild.history.file` "SchrodingerBuild: 이 파일의 기록", `sbuild.history.compare` "SchrodingerBuild: 브랜치·커밋 비교", `sbuild.history.blame` "SchrodingerBuild: blame 보기/숨기기". 내부(`when: false`): `sbuild.history.openChange`, `sbuild.history.openCommit`, `sbuild.history.compareWorkspace`, `sbuild.history.openVersion`, `sbuild.history.more`, `sbuild.history.blameMore`, `sbuild.history.blameShowCommit` | 설계 5.5 |
| 호버의 명령 링크 | `command:sbuild.history.blameShowCommit?<[결과 키, 커밋 순번]>`. 둘 다 정수다. 결과 키는 blame 결과 표의 키(`BlameResult.key`), 커밋 순번은 그 결과의 `walkOrder`(걷기의 커밋, 새것부터)에서의 자리다. `MarkdownString.isTrusted = { enabledCommands: ['sbuild.history.blameShowCommit'] }` | 명령 URI에 평문 경로를 넣지 않는다 |
| 상한 | 설계 5.8 그대로(Task 1 S4·S5: 1만 줄 200판 걷기 0.37–0.47초, 상한 끝 5만 줄 약 2초, 판마다 최대 20 ms. 본문 100 KiB 커밋 50개와 항목 1만 개가 온전히 왔다). `ext-protocol`: `HISTORY_PAGE = 50`, `MAX_CHANGE_COMMITS = 50`, `MAX_REFS = 5000`, `MAX_SUBJECT_CHARS = 1024`, `MAX_BODY_CHARS = 16_384`, `MAX_PERSON_CHARS = 1024`, `MAX_REF_CHARS = 1024`, `MAX_PARENTS = 256`, `MAX_SKIP = 1_000_000`, 항목은 M4의 `MAX_GIT_ENTRIES`. 호스트: `ISSUED_BLOBS_MAX = 65_536`, `ISSUED_COMMITS_MAX = 32_768`, 출력 64 MiB. 컨테이너: 기록 표 65,536짝, 이름 캐시 65,536개, 캐시 32개·32 MiB, blame 판마다 `MAX_MERGE_BYTES`·`MAX_MERGE_LINES`, 걷기마다 200판·32 MiB | 메시지는 호스트가 UTF-8 바이트로 자르고, 컨테이너는 문자 수로 검사한다(UTF-16 길이 ≤ UTF-8 바이트) |
| 판 올림 | 작업 공간 번들을 바꾸는 PR(Task 2, 6, 7, 8, 9)은 `packages/ext-workspace/package.json`의 패치 판을 **그때 `origin/master`의 판에서** 하나 올린다. `images/`는 바꾸지 않으므로 `sbuild-ui` 판은 올리지 않는다 | AGENTS.md |
| 브랜치 | `feat/m9-t<N>-<slug>`. 제목 예: `feat(ext-ui): M9 Task 3 기록 막음과 커밋 읽기` | AGENTS.md "작업 방식" |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). 스파이크와 실측도 Claude가 한다. 호스트 명령과 경계를 다루는 Task 3, 4, 5, 7은 Claude가 직접 한다.
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`). Task 3·4의 구문 분석 시험 자료와 Task 6의 성질 시험 자료는 Grok에 맡길 수 있다(`grok_build_delegate`, `worktree: true`). 맡긴 결과는 Claude가 검토해 커밋한다.
- **요청자에게 묻는 것:** 설계 5.11의 멈춤 조건에 걸릴 때만이다. 그때는 다른 방법으로 바꾸지 않고 결과와 선택지를 낸다.
- **병합:** CI 통과, Grok 검토 반영, Cursor 승인 뒤 `gh pr merge <N> --merge`. 요청자가 M9 PR의 병합을 허락했다(2026-12-16, 설계 10장). Approval Agent가 `Risk: high`로 보면 그 허락을 병합 전에 PR 댓글로 남긴다.
- **순서:** 1 → 2 → {3 → 4 → 5}와 {6 → 7}은 함께 진행할 수 있다(두 줄은 파일이 겹치지 않는다. 7은 6의 `encryptRepoPath`를 쓴다. 판 올림은 먼저 병합된 PR 뒤에 `master`를 받아 다시 올린다) → 8은 7 뒤 → 9는 8 뒤 → 10은 5·9 뒤 → 11.
- **Docker와 편집기를 쓰는 단계**(Task 1, 10, 11)는 CLAUDE.md "가상화 자원"과 "실측(e2e)"을 따른다. 자원에는 `project=SchrodingerBuild` 라벨이나 `sbuild-` 접두사를 붙이고 그것으로 골라 지운다. 편집기는 한 번에 하나, 격리 프로필로만 띄운다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **M4 결정 그대로:** 평문 기록은 컨테이너 창에서만 보인다(D1). 컨테이너는 `.git`에 쓰지 않는다(D2). 편집 세션 안에서만(D5). 기록을 바꾸는 명령(커밋, 체크아웃 등)은 없다.
- **호스트 git(5.2, G7):** 모든 호출은 `host-git.ts`의 `runGit`을 거친다(M4 막음 `-c core.fsmonitor=false -c core.hooksPath=<빈 폴더> --attr-source=<빈 트리> --literal-pathspecs`). 기록 명령은 그 뒤에 기록 막음을 더한다. `git log`, `git show`, `git blame`과 비교 선택지 `-p`, `--stat`, `-U`, `--word-diff`, `-L`, `--follow`, `-m`, `-c`(합친 차이), `--cc`, `--format`의 `%N`을 쓰지 않는다. 셸 없이 `execFile`, 시간 상한 30초.
- **인자(5.3, 3.3):** 컨테이너의 문자열은 검사한 커밋 ID(이 세션에 내준 것과 정확히 같은 문자열, 저장소 형식 길이, 0만으로 된 것 아님)와 암호화된 경로(`isEncryptedRepoPath`) 자리에만 들어간다. 커밋 ID 앞에 `--end-of-options`, 경로 앞에 `--`. 숫자는 `--skip=<n>`처럼 인자 하나로 넘긴다. 이름(`main`, `HEAD`), 리비전 식, 줄인 ID, 평문 경로는 받지 않는다.
- **내준 ID(5.4):** 호스트가 결과로 돌려준 커밋(ref 끝, 커밋과 부모, 공통 조상)과 blob(바뀐 항목의 옛·새)만 집합에 더한다. 컨테이너가 보낸 ID로는 더하지 않는다. `readObjects`는 M4 허용 집합과 내준 blob 집합의 합만 받는다. 커밋·트리·태그 객체는 `readObjects`로 주지 않는다. 세션이 끝나면 비운다.
- **푸는 경로(3.3, 5.4):** 컨테이너는 기록 결과에서 받은 (blob ID, 그 트리에서의 평문 경로) 짝만 푼다. 다른 경로로 풀어 보지 않는다.
- **`sbuild-ui`가 들고 있는 것(3.3, 5.2):** 커밋 메시지, 이름, 이메일, ref 이름은 명령을 처리하는 동안 메모리에만 있다. 로그에는 개수와 결과 종류만 쓴다. 알림·`globalState`·파일에 넣지 않는다.
- **평문 위치(G8, 5.10):** 파일 내용과 평문 경로가 놓이는 새 곳이 없다. 트리 항목 `id`, 명령 URI, `sbuild-git:` URI의 `query`에 평문이 없다(URI의 `path`는 M4처럼 평문 경로다). 커밋 메시지를 URI에 넣지 않는다.
- **확장 호스트를 막지 않는다(5.6, 3.3):** blame은 판 하나의 비교마다 다른 일에 차례를 넘긴다. 판마다 `MAX_MERGE_BYTES`(1 MiB)·`MAX_MERGE_LINES`(5만 줄).
- **증명하지 못한 줄을 칠하지 않는다(5.6):** 경계 줄은 마지막으로 읽은 커밋으로 칠하지 않고 까닭을 단다.
- **키(5.7):** M4 6.6 그대로. 판 번호만 핑으로 알린다. `410`은 파기, 400·404는 "서버가 이 키 판을 주지 않음", `429`는 경계가 아니다.
- **화면(4장 C2):** 공개 API만. Timeline, Source Control Graph, `_` 내부 명령, Microsoft 전용 확장에 기대지 않는다. 사용자 문구는 한국어, 코드·주석은 영어다.
- **바꾸지 않는 것(5.11):** 파일 형식 v1, `normalizeRelPath`, 이름 암호화, 내용의 AAD, `crypto` 패키지, `images/`.
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm -r --workspace-concurrency=1 test`, 바꾼 패키지의 VSIX 패키징 뒤 `node scripts/check-dev-hooks.mjs`, 바꾼 스크립트의 `node --test`. 심볼릭 링크·모드 시험이 있는 패키지를 바꾸면 `node scripts/test-linux.mjs`. 숫자를 PR 본문에 적는다.

## Review Focus

1. **커밋이 없거나 이상한 모양의 저장소:** 커밋이 하나도 없는 클론(태어나지 않은 HEAD), 분리된 HEAD, 얕은 클론, 부분 클론(git 2.44 미만과 이상), SHA-256 저장소, git worktree 클론. 사람은 기록이 비어 있거나 경계에서 멈췄다는 말을 기대하지, 오류나 빈 화면을 기대하지 않는다.
   - → Task 3 `refs of a repository without commits has no head`, `detached HEAD has a commit and no ref`, `a partial clone below git 2.44 is unavailable`, `sha256 repository ids are 64 chars`
   - → Task 4 `a commit whose parent is missing is a shallow boundary`
   - → Task 11 H12(git worktree 클론)
2. **아주 큰 기록:** 바뀐 파일 1만 개를 넘는 커밋, 100 KiB 메시지, 5000개를 넘는 ref, 64 MiB를 넘는 출력. 사람은 잘렸다는 표시와 함께 빠르게 보기를 기대한다.
   - → Task 3 `refs past MAX_REFS are cut and marked`, `subject and body are cut at their caps on a UTF-8 boundary`
   - → Task 4 `entries past MAX_GIT_ENTRIES are cut and marked`, `output over the cap keeps complete records`
   - → Task 5 `the largest single result keeps every issued blob`
3. **세션이 도중에 끝난다:** blame 걷기, 키 기다림, 호스트 git 읽기 중에 `WS.stop`이나 창 닫기. 사람은 평문이 남지 않고 늦게 온 답이 쓰이지 않기를 기대한다.
   - → Task 5 `a result that arrives after dispose is no-session and issues nothing`
   - → Task 7 `clear drops the table, caches and names, and a read in flight does not cache`
   - → Task 8 `a walk stops when the model is cleared, also while waiting for keys`
4. **이름을 풀 수 없는 기록 항목:** 실수로 커밋된 평문 이름, `.sbtmp-` 임시 파일, 다른 프로젝트의 암호화된 이름, 하위 모듈·링크. 사람은 그 항목만 빠지고 개수가 보이기를 기대한다.
   - → Task 4 `submodule and symlink rows are counted, not passed`
   - → Task 7 `undecryptable and forbidden history names are counted, not listed`
5. **열어 둔 파일을 빠르게 고치는 동안의 blame:** 큰 파일에 줄을 넣고 지우기를 빠르게 되풀이, 저장하지 않은 버퍼, CRLF 파일. 사람은 편집이 느려지지 않고 바뀐 줄만 "커밋하지 않음"이 되기를 기대한다.
   - → Task 6 `mapBuffer keeps owners below an inserted line`, `CRLF lines compare byte for byte`
   - → Task 9 `remap waits for 300 ms of quiet`(`history-rules.ts`의 몰아치기 판단)
   - → Task 1 S4, Task 11 H5

## File Structure

| 경로 | 책임 | 작업 |
|---|---|---|
| `docs/superpowers/reports/<측정일>-m9-spikes.md`(새) | 스파이크 결과 | 1 |
| `packages/ext-protocol/src/history.ts`(새), `src/index.ts`(`WS.historySummary`), `src/git.ts`(머리 주석) | 명령 이름, 형식, 검증 | 2 |
| `packages/ext-ui/src/host-history.ts`(새), `src/host-git.ts` | 기록 막음과 호스트 git 읽기, 구문 분석 | 3, 4 |
| `packages/ext-ui/src/history-loop.ts`(새), `src/git-loop.ts`, `src/container-window.ts`, `src/extension.ts`, `package.json` | 내준 ID, 인자 검사, 명령 처리와 배선 | 5 |
| `packages/sync/src/blame.ts`(새), `src/engine.ts`(`encryptRepoPath`), `src/index.ts` | 줄 비교, blame 걷기, 경로 암호화 | 6 |
| `packages/ext-workspace/src/history-model.ts`(새), `src/session.ts`(`EngineLike`), `src/extension.ts`(호스트 호출) | 이름 풀기, 기록 표, 캐시, 객체 보기 | 7 |
| `packages/ext-workspace/src/blame-run.ts`(새) | 걷기 실행, 키 기다림, 이어 걷기, 작업 공간 맞춤 | 8 |
| `packages/ext-workspace/src/history-rules.ts`(새), `src/history-view.ts`(새), `src/git-scm.ts`, `src/git-scm-rules.ts`, `src/extension.ts`, `package.json` | 트리 보기, 명령, 비교, 기록 문서, 꾸밈과 호버 | 9 |
| `packages/ext-ui/src/dev-queue.ts`, `src/dev-harness.ts`, `scripts/e2e/m3b.mjs`, `scripts/e2e/m9/`(새), `scripts/e2e/fixtures/m9/`(새), `scripts/e2e/README.md` | 실측 하네스 | 10 |
| `docs/superpowers/reports/<측정일>-m9-e2e.md`(새), `docs/extension.md`, `docs/operations/plaintext-locations.md`, `AGENTS.md`, README 둘, 로드맵, 설계 | 실측과 문서 | 5, 9, 11 |

---

### Task 1: 스파이크 S1–S5와 보고서

근거: 설계 7.1, 5.11. 버리는 코드다. 스파이크 코드는 세션의 scratchpad에 두고 커밋하지 않는다. 커밋하는 것은 보고서, 이 계획의 "계획에서 정한 값", 설계 7.1 끝의 `**[M9 스파이크]**` 문단뿐이다.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m9-spikes.md`
- Modify: 이 계획의 "계획에서 정한 값"(기록 막음, 이식 파일, 트리 보기, 꾸밈, 상한), 설계 7.1

**Interfaces:**
- Produces: 기록 막음의 최종 목록과 이식 파일 처리, 보기 자리와 `id` 규칙 확인, `vscode.changes`를 쓸지, blame 비용과 꾸밈 방식, 메시지·항목 상한

- [ ] **Step 1: 조건을 맞춘다.** 이 PC의 Git for Windows(2.56)와, 소스에서 빌드한 git 2.41.0(버리는 이미지 `sbuild-spike-git241:m9`, 라벨 `project=SchrodingerBuild`, `io.sbuild.spike=m9`, `debian:bookworm-slim`에 빌드 도구를 넣고 `make prefix=/usr/local NO_TCLTK=YesPlease install`), 같은 방법으로 빌드한 git 2.43.0(부분 클론 시험용, `sbuild-spike-git243:m9`). 시험 저장소는 scratchpad에 만든다. 편집기 스파이크는 M7 스파이크(`docs/superpowers/reports/2026-12-14-m7-spikes.md` "조건")처럼 버리는 확장 한 쌍(호스트 `ui`, 작업 공간 `workspace`)을 격리 프로필에 넣는다.
- [ ] **Step 2: S1 호스트 git.** 표지 스크립트(실행되면 `<표지 폴더>/<이름>`을 만든다)를 가리키게 심는다: `.git/config`와 `GIT_CONFIG_GLOBAL` 파일의 `gpg.program`과 `log.showSignature=true`(서명 머리줄이 든 커밋을 `hash-object -t commit -w`로 만든다), `log.follow`, `log.mailmap`·`mailmap.file`, `diff.external`, `.git/info/attributes`의 `* diff=mk`와 `diff.mk.textconv`·`diff.mk.command`, `pager.<명령>`·`core.pager`, `include.path`로 들여온 `alias.rev-list`·`alias.diff-tree` 등 내장 이름의 별칭, 환경의 `GIT_EXTERNAL_DIFF`·`GIT_PAGER`·`PAGER`, `git replace`의 대체 커밋, `info/grafts`. 그다음 "계획에서 정한 값"의 모든 기록 명령(`for-each-ref`, `symbolic-ref`, `rev-parse`, `rev-list`, `cat-file --batch`·`--batch-check`, `diff-tree` 두 꼴, `merge-base --all`)을 M4 막음 + 기록 막음으로 부른다. 2.56과 2.41에서 표지 수, 대체·이식이 결과에 든 것, 겹친 태그의 벗김(`%(*objectname)`), 부분 클론(필터 `blob:none`)의 없는 blob을 2.56과 2.43에서 읽을 때 원격을 부르는지(표지를 단 `credential.helper`와 `core.sshCommand`)를 적는다.
  - 멈춤(설계 5.11 첫 항목): 표지가 하나라도 생기고 인자와 환경으로 막지 못한다.
- [ ] **Step 3: S2 트리 보기 자리와 상태.** 작업 공간 쪽 확장이 `contributes.views.scm`에 보기를 두고 `createTreeView`로 채운다. Cursor(엔진 1.128)와 VS Code(1.144 이상)의 컨테이너 창에서 보이는지(`treeView.visible`과 화면), 안 보이면 확장 자기 보기 묶음(`viewsContainers.activitybar`)에서 보이는지 본다. 항목에 평문 라벨과 평문이 아닌 `id`를 주고 펼친 뒤 창을 닫았다 다시 열어, 그 작업 공간의 `state.vscdb`(호스트 프로필의 `workspaceStorage`)에서 라벨 문자열과 `id`가 나오는지 찾는다. `id`를 비운 변형도 잰다.
  - 멈춤(5.11 둘째 항목): 한 편집기의 컨테이너 창에 어느 자리에도 띄우지 못한다.
- [ ] **Step 4: S3 `vscode.changes`.** 작업 공간 쪽 확장이 `sbuild-git:` 가상 문서 공급자를 두고 `vscode.changes`에 (원본, 옛, 새) URI 셋 둘을 준다. 두 편집기에서 여러 파일 비교 편집기가 열리고 내용이 보이는지, 오류가 없는지 본다.
- [ ] **Step 5: S4 blame 비용.** Node에서 1만 줄 파일의 판 200개(판마다 줄 몇 개를 넣고 바꾸고 지운 것, 같은 줄이 많은 판 포함)를 `diffIndices`로 이어 비교하는 시간(중앙값·최대, 판마다)을 잰다. 편집기에서는 작업 공간 쪽 확장이 같은 걷기를 판마다 `setImmediate`로 넘기며 돌리는 동안, 호스트 쪽 확장이 1초마다 작업 공간 쪽 명령을 불러 왕복 시간을 적는다(최대가 `WS.ping` 시간 상한보다 한참 짧아야 한다). 1만 줄을 소유 묶음 2000개로 나눈 꾸밈(위 "꾸밈")을 거는 시간과 스크롤 체감을 적는다.
  - 멈춤(5.11 셋째 항목): 상한 안의 파일에서 왕복이 핑 시간 상한(`packages/ext-ui/src/ping.ts`의 `PING_TIMEOUT_MS`, 20초)에 닿는다.
- [ ] **Step 6: S5 결과 크기.** 호스트 쪽 확장의 명령이 본문 100 KiB 커밋 50개, 바뀐 항목 1000개와 1만 개를 돌려줄 때 두 편집기에서 왕복 시간과 온전히 오는지(항목 수, 마지막 항목의 값)를 잰다.
- [ ] **Step 7: 보고서와 값.** 보고서(조건, 결과, 멈춤 조건 판단, 정리)를 쓰고 "계획에서 정한 값"과 설계 7.1을 고친다. 스파이크 이미지·컨테이너·프로필을 지운다.
- [ ] **Step 8: 커밋과 PR.** `docs(report): M9 Task 1 스파이크 S1–S5`.

### Task 2: 명령 형식 (`@sbuild/ext-protocol`)

근거: 설계 5.3, 5.8.

**Files:**
- Create: `packages/ext-protocol/src/history.ts`, `packages/ext-protocol/test/history.test.ts`
- Modify: `packages/ext-protocol/src/index.ts`(다시 내보내기), `packages/ext-protocol/src/git.ts`(머리 주석: 기록 명령의 방향과 내용), `packages/ext-workspace/package.json`(판), `AGENTS.md`("계획에서 정한 값"의 `WS.historySummary` 줄)

**Interfaces:**
- Produces (`@sbuild/ext-protocol`):

  ```ts
  export const UI_GIT_HISTORY = {
    refs: 'sbuild.ui.git.refs',       // () => RefsResult
    log: 'sbuild.ui.git.log',         // (LogArgs) => LogResult
    changes: 'sbuild.ui.git.changes', // (ChangesArgs) => ChangesResult
    compare: 'sbuild.ui.git.compare', // (CompareArgs) => CompareResult
  } as const;
  export const HISTORY_PAGE = 50, MAX_CHANGE_COMMITS = 50, MAX_REFS = 5000, MAX_SKIP = 1_000_000;
  export const MAX_SUBJECT_CHARS = 1024, MAX_BODY_CHARS = 16_384, MAX_PERSON_CHARS = 1024, MAX_REF_CHARS = 1024;
  // [M9 Task 2] Parents of one commit in a result; the host keeps the first MAX_PARENTS (Task 3). Without a bound one
  // log page could push the host's issued commits (ISSUED_COMMITS_MAX) past design 5.4's assumption.
  export const MAX_PARENTS = 256;
  // [M9 Task 2] HISTORY_SUMMARY_HAS_CODES_ONLY: true, typed by the compile-time check HistorySummaryLeavesAreCodes.

  export type HistoryUnavailableReason = GitUnavailableReason | 'partial-clone-old-git';
  export type HistoryFailure =
    | { ok: false; reason: 'no-session' | 'bad-args' | 'unknown-commit' | 'busy' | 'failed' }
    | { ok: false; reason: 'unavailable'; why: HistoryUnavailableReason };

  export type RefKind = 'branch' | 'remote' | 'tag';
  export interface GitRef { name: string; kind: RefKind; commit: string } // name: full ref name (refs/heads/…)
  export type RefsResult = { ok: true; head?: { commit: string; ref?: string }; refs: GitRef[]; truncated: boolean } | HistoryFailure;

  export interface GitPerson { name: string; email: string; time: number; tz: string } // time: epoch seconds; tz: /^[+-]\d{4}$/
  export interface CommitInfo { id: string; parents: string[]; author: GitPerson; committer: GitPerson; subject: string; body: string; messageTruncated: boolean }
  export interface LogArgs { start: string; path?: string; skip: number; count: number; firstParent: boolean }
  export type LogResult = { ok: true; commits: CommitInfo[]; more: boolean } | HistoryFailure;

  export type ChangeStatus = 'A' | 'M' | 'D' | 'T';
  // A: newId only. D: oldId only. M: both. T: exactly one, the regular-file side.
  export interface ChangeEntry { path: string; status: ChangeStatus; oldId?: string; newId?: string }
  export interface ChangesArgs { commits: string[]; path?: string }
  // parent: the first parent compared. No parent and shallow false: a root commit, compared with the empty tree.
  // shallow true: the parent is not in the repository; entries is empty.
  export interface CommitChanges { commit: string; parent?: string; shallow: boolean; entries: ChangeEntry[]; skipped: number; truncated: boolean }
  export type ChangesResult = { ok: true; changes: CommitChanges[] } | HistoryFailure;

  export type CompareMode = 'tips' | 'since-base';
  export interface CompareArgs { a: string; b: string; mode: CompareMode }
  // since-base only: bases and, unless 'none', base (one of the merge bases).
  export type CompareResult =
    | { ok: true; base?: string; bases?: 'none' | 'one' | 'many'; entries: ChangeEntry[]; skipped: number; truncated: boolean }
    | HistoryFailure;

  export function parseLogArgs(raw: unknown): LogArgs | undefined;
  export function parseChangesArgs(raw: unknown): ChangesArgs | undefined;
  export function parseCompareArgs(raw: unknown): CompareArgs | undefined;
  export function parseRefsResult(raw: unknown): RefsResult | undefined;
  export function parseLogResult(raw: unknown): LogResult | undefined;
  export function parseChangesResult(raw: unknown): ChangesResult | undefined;
  export function parseCompareResult(raw: unknown): CompareResult | undefined;

  // The same members as @sbuild/sync's BlameBoundaryReason. sync does not depend on ext-protocol; Task 8 pins the
  // equality with a type test.
  export const HISTORY_BOUNDARY_REASONS = ['destroyed', 'no-key', 'missing', 'not-text', 'too-large', 'path-or-damaged',
    'walk-limit', 'shallow', 'not-regular', 'gap', 'failed'] as const;
  export type HistoryBoundaryReason = (typeof HISTORY_BOUNDARY_REASONS)[number];

  // WS.historySummary = 'sbuild.ws.historySummary': () => HistorySummary. Numbers (counts, ranks), booleans and protocol codes only (AGENTS.md: what
  // sbuild-workspace returns to the UI). For the e2e harness, like WS.gitSummary.
  export interface HistorySummary {
    view: 'none' | 'branch' | 'file' | 'compare';
    commits: number; files: number; unreadable: number; more: boolean; truncated: boolean;
    bases?: 'none' | 'one' | 'many';
    // The active editor's blame. runs: [line count, owner rank] per run of equal owners, top to bottom. The rank is
    // the owning commit's place among the commits that own a line, newest first (0); -1 uncommitted, -2 a boundary.
    // A commit that owns no line (re-encryption) has no rank, so a plain git blame of the same versions compares.
    blame?: { lines: number; uncommitted: number; boundary: number; boundaryReason?: HistoryBoundaryReason; waitingKeys: boolean;
              runs: Array<[number, number]> };
  }
  ```

- Consumes: `isObjectId`, `MAX_GIT_ENTRIES`, `GitUnavailableReason`(`git.ts`), `isEncryptedRepoPath`(`repo.ts`).

- [ ] **Step 1: 실패하는 시험** (`test/history.test.ts`). 검증 함수는 M4의 것처럼 던지지 않고, 자기 필드만 읽고, 복사하고, 모르는 필드를 버린다.
  - `parseLogArgs accepts only encrypted paths and bounded numbers`: `path`가 `isEncryptedRepoPath`가 아니면(평문 `src/a.ts`, `-x`, `a/../b`) 거부. `skip`은 0–`MAX_SKIP`, `count`는 1–`HISTORY_PAGE`의 정수만. `firstParent`는 불리언.
  - `commit arguments are full ids only`: `start`·`commits`·`a`·`b`에 `main`, `HEAD`, `abc1234`, `a..b`, `a^`, `HEAD~1`, `:x`, `@{1}`, 대문자 hex, 0만으로 된 ID, `-`로 시작하는 값을 거부. 한 인자 안의 ID 길이가 섞이면 거부.
  - `parseChangesArgs takes 1 to MAX_CHANGE_COMMITS commits and drops duplicates`
  - `parseCompareArgs takes tips or since-base`
  - `results are checked against caps`: ref 5001개, `subject` 1025자, `body` 16,385자, 이름·이메일 1025자, ref 이름 1025자, 커밋 51개, 항목 `MAX_GIT_ENTRIES + 1`개면 거부. `tz`가 `+0900`꼴이 아니거나 `time`이 안전한 정수가 아니면 거부.
  - `change entries carry the ids their status implies`: `A`는 `newId`만, `D`는 `oldId`만, `M`은 둘, `T`는 하나만. 결과의 경로는 M4 항목처럼 `isRepoPath`다. 실수로 커밋된 평문 이름의 항목도 지나가고, 컨테이너가 풀지 못해 `unreadable`로 센다(결과 전체를 거부하지 않는다). 컨테이너가 보내는 인자의 경로는 `isEncryptedRepoPath`다.
  - `a plaintext name in a result is one entry, not a rejected result`: 평문 `README.md` 항목이 든 `changes` 결과가 검증을 지난다.
  - `a shallow commit change has no entries and no parent`
  - `failures carry a known reason, and unavailable carries why`
  - `ids in one result share one length`
  - `WS.historySummary is listed and the summary type has counts only`: `WS`에 `historySummary`가 있고, 시험이 `HistorySummary`의 모든 필드가 숫자·불리언·정한 코드(`view`, `bases`, `HISTORY_BOUNDARY_REASONS`)인지 본다.
- [ ] **Step 2: 실패 확인.** `pnpm --filter @sbuild/ext-protocol test test/history.test.ts` → FAIL.
- [ ] **Step 3: 구현.** `history.ts`에 위 형식과 검증. `index.ts`에서 다시 내보내고 `WS`에 `historySummary`를 더한다. `git.ts` 머리 주석에 "기록 명령은 컨테이너 → 호스트로 내준 커밋 ID와 암호화된 경로를, 호스트 → 컨테이너로 커밋 메타데이터, 커밋·blob ID, 암호화된 경로, 개수를 나른다"를 더한다. `sbuild-workspace` 판을 올린다. AGENTS.md의 "돌려주는 값은 개수와 버전 번호뿐이다"를 "계획에서 정한 값"대로 고친다.
- [ ] **Step 4: 통과 확인.** Step 2 명령, `pnpm typecheck` → PASS.
- [ ] **Step 5: 커밋.** `feat(ext-protocol): M9 Task 2 기록 명령 형식`.

### Task 3: 호스트 — 기록 막음, ref, 커밋 목록, 커밋 객체 (`sbuild-ui`)

근거: 설계 5.2(기록 막음, 부분 클론, `for-each-ref`, `rev-list`, `cat-file`, 커밋 객체 구문 분석), Task 1 S1.

**Files:**
- Create: `packages/ext-ui/src/host-history.ts`, `packages/ext-ui/test/host-history.test.ts`
- Modify: `packages/ext-ui/src/host-git.ts`(`GitContext.version`, `scrubbedGitEnv`가 더 빼는 변수, `spawnGit`의 `GIT_GRAFT_FILE`, `readBlobs`의 `--no-replace-objects`), `packages/ext-ui/test/host-git.test.ts`, `docs/extension.md`("컨테이너 창: 소스 제어와 비교"의 git 환경 줄: 더 빼는 변수, `GIT_GRAFT_FILE`, 그리고 git 2.44 미만에서는 `GIT_NO_LAZY_FETCH`가 듣지 않아 부분 클론의 없는 blob을 읽을 때 원격을 부를 수 있다는 것. Task 1 S1이 2.41·2.43에서 확인했다. 지금 문서에는 없다)

**Interfaces:**
- Consumes: `runGit`, `GitContext`, `openGitContext`(`host-git.ts`), Task 2의 형식과 상한.
- Produces (`host-history.ts`):

  ```ts
  export const HISTORY_MAX_BUFFER = 64 * 1024 * 1024;
  export function historyArgs(): string[]; // the history guard, placed after runGit's M4 guard
  export function historySupport(ctx: GitContext): Promise<'ok' | Exclude<HistoryUnavailableReason, GitUnavailableReason>>;
  export function readRefs(ctx: GitContext): Promise<{ head?: { commit: string; ref?: string }; refs: GitRef[]; truncated: boolean }>;
  export function revList(ctx: GitContext, p: { start: string; path?: string; skip: number; count: number; firstParent: boolean }): Promise<{ ids: string[]; more: boolean }>;
  export function readCommits(ctx: GitContext, ids: readonly string[]): Promise<Map<string, CommitInfo | 'missing'>>;
  export function parseCommitObject(id: string, raw: Buffer): CommitInfo | undefined; // pure
  export function existing(ctx: GitContext, ids: readonly string[]): Promise<Set<string>>; // cat-file --batch-check
  ```
  - `GitContext`에 `version: readonly [number, number, number]`를 더한다(`openGitContext`가 `git --version`에서 채운다).
  - 모두 실패하면 던진다(오류 이름만 `GitOutputError`). 메시지에 경로·ID를 넣지 않는다.

- [ ] **Step 1: 실패하는 시험.** 실제 git으로 scratch 저장소를 만들어 시험한다(M4 `host-git.test.ts`의 도우미를 쓴다).
  - `every history call carries the M4 guard and the history guard`: `runGit`을 감싼 기록기로 모든 호출의 인자에 `--no-pager`, `--no-replace-objects`, `-c gc.auto=0`, M4 막음이 하위 명령 이름보다 앞에 있고, 컨테이너가 준 커밋 앞에 `--end-of-options`, 경로 앞에 `--`가 있는지. 숫자가 `--skip=<n>`·`--max-count=<n>` 꼴로만 가는지. `maxBuffer`가 `HISTORY_MAX_BUFFER`인지.
  - `planted programs do not run`: Task 1 S1의 심은 설정(최종 목록)을 시험 저장소와 `GIT_CONFIG_GLOBAL`에 두고 `readRefs`·`revList`·`readCommits`를 부른 뒤 표지 폴더가 비어 있다.
  - `scrubbedGitEnv drops pager, external diff, trace, replace and graft variables`: `GIT_PAGER`, `PAGER`, `GIT_EXTERNAL_DIFF`, `GIT_DIFF_OPTS`, `GIT_REPLACE_REF_BASE`, `Git_Graft_File`, `GIT_TRACE`, `GIT_TRACE2_EVENT`, `git_trace_packet`(대소문자)를 뺀다.
  - `readRefs lists HEAD, branches, remotes and tags`: 겹친 태그(태그를 가리키는 태그)는 커밋까지 벗기고, 가벼운 태그는 그대로, 트리를 가리키는 태그는 뺀다. `refs/notes/`, `refs/stash`, `refs/replace/`는 나오지 않는다.
  - `readRefs peels what for-each-ref left as a tag`: 기록기가 `for-each-ref` 출력을 git 2.41 꼴(겹친 태그의 `%(*objecttype)`이 `tag`)로 바꾸면, `cat-file --batch-check=%(objectname) %(objecttype)` 한 번에 그 ref들의 `<ID>^{commit}` 줄이 가고, 커밋으로 답한 것은 그 커밋으로, `missing`으로 답한 것(태그→태그→트리)은 빠진다. 이 PC의 git(2.56)은 끝까지 벗기므로 실제 git만으로는 이 길을 시험하지 못한다.
  - `a user GIT_GRAFT_FILE does not reach git`: 시험 중 `process.env`의 `GIT_GRAFT_FILE`(Windows에서는 `Git_Graft_File`도)이 머리를 뿌리로 만드는 이식 파일을 가리켜도 `revList`의 결과가 이식 없을 때와 같다. 환경 자체는 `scrubbedGitEnv` 시험이 본다.
  - `refs of a repository without commits has no head`, `detached HEAD has a commit and no ref`
  - `refs past MAX_REFS are cut and marked`, `a ref name over MAX_REF_CHARS is left out and marked`, `names and emails are cut at MAX_PERSON_CHARS on a UTF-8 boundary`
  - `revList pages with skip and count and reports more`: 커밋 7개 저장소에서 `count: 3`이면 3, 3, 1개와 `more` true, true, false.
  - `file history selects like git log -- <path>`: 병합이 한쪽을 그대로 고른 저장소(이 계획을 쓸 때 잰 모양: `-X theirs` 병합)에서 `firstParent: false`면 `git log --format=%H -- <경로>`와 같고, `firstParent: true`면 `git log --first-parent --format=%H -- <경로>`와 같다.
  - `parseCommitObject reads headers until the first blank line`: 이어지는 `gpgsig` 줄은 버리고, `mergetag`도 버리고, `encoding ISO-8859-1`이어도 UTF-8로 읽고(읽히지 않는 바이트는 U+FFFD), 메시지 안의 NUL을 그대로 둔다. 머리줄이 깨졌으면 `undefined`.
  - `parents past MAX_PARENTS are cut`: 부모가 `MAX_PARENTS + 1`개인 커밋 객체(`parseCommitObject`에 준 바이트)의 `parents`가 앞의 `MAX_PARENTS`개다.
  - `subject and body are cut at their caps on a UTF-8 boundary`: 제목 1 KiB, 본문 16 KiB를 넘으면 자르고 `messageTruncated: true`. 잘린 끝이 문자 가운데가 아니다.
  - `a partial clone below git 2.44 is unavailable`: `extensions.partialClone`이나 `remote.<이름>.promisor=true`가 있고 `ctx.version`이 2.44 미만이면 `partial-clone-old-git`. 2.44 이상이거나 부분 클론이 아니면 `ok`.
  - `a planted info/grafts changes no history`: 머리를 뿌리로 만드는 `.git/info/grafts`를 둔 저장소에서 `revList`와 `readCommits`의 부모가 이식 파일이 없을 때와 같다. 얕은 클론(깊이 2)의 `revList`는 2개 그대로다.
  - `sha256 repository ids are 64 chars`(`git init --object-format=sha256`).
  - `readBlobs ignores replace refs`(`host-git.test.ts`): `git replace`로 바꾼 blob을 읽으면 원래 바이트다.
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-ui test test/host-history.test.ts test/host-git.test.ts` → FAIL.
- [ ] **Step 3: 구현.**
  - `readRefs`: `for-each-ref`("계획에서 정한 값"의 형식과 겹친 태그 벗기기) `refs/heads refs/remotes refs/tags`. `refs/remotes/<원격>/HEAD` 같은 심볼릭 ref도 끝이 커밋이면 넣는다. HEAD는 "계획에서 정한 값"의 두 명령.
  - `spawnGit`: `env`를 `{ ...scrubbedGitEnv(), GIT_GRAFT_FILE: join(hooksDir, 'no-grafts') }`로 한다. `scrubbedGitEnv`는 `GIT_GRAFT_FILE`을 `alsoRemove`에 넣어 어느 철자든 뺀다(그래서 `commitsBehindUpstream`은 사용자 환경의 이식 파일이 아니라 저장소의 `.git/info/grafts`를 읽는다. "계획에서 정한 값"의 "이식 파일").
  - `revList`: "계획에서 정한 값"의 인자. 출력은 줄마다 ID 하나다.
  - `readCommits`: `cat-file --batch`(M4 `readBatch`처럼 크기로 틀을 맞춘다). 커밋이 아닌 객체와 없는 ID는 `missing`. 부모는 앞의 `MAX_PARENTS`개만 둔다(비교는 첫 부모만 쓰고, 둘 이상이면 병합이다).
- [ ] **Step 4: 통과 확인.** Step 2 명령, `pnpm --filter sbuild-ui typecheck` → PASS.
- [ ] **Step 5: 커밋.** `feat(ext-ui): M9 Task 3 기록 막음과 커밋 읽기`.

### Task 4: 호스트 — 바뀐 항목과 두 커밋 비교 (`sbuild-ui`)

근거: 설계 5.2(`diff-tree`, `merge-base`, 바뀐 항목, 병합, 뿌리와 얕은 경계).

**Files:**
- Modify: `packages/ext-ui/src/host-history.ts`, `packages/ext-ui/test/host-history.test.ts`

**Interfaces:**
- Consumes: Task 3의 `historyArgs`, `existing`.
- Produces:

  ```ts
  export function parseRawDiff(out: Buffer, idLength: number): { records: Array<{ commit?: string; entries: ChangeEntry[]; skipped: number }>; truncated: boolean }; // pure
  export function diffCommits(ctx: GitContext, pairs: ReadonlyArray<{ commit: string; parent?: string }>, path?: string): Promise<Map<string, { entries: ChangeEntry[]; skipped: number; truncated: boolean }>>;
  export function diffTwo(ctx: GitContext, oldCommit: string, newCommit: string): Promise<{ entries: ChangeEntry[]; skipped: number; truncated: boolean }>;
  export function mergeBases(ctx: GitContext, a: string, b: string): Promise<string[]>; // [] when none (exit 1)
  ```

- [ ] **Step 1: 실패하는 시험.**
  - `planted programs do not run for diff-tree and merge-base`: Task 3과 같은 심은 설정(`diff.external`, textconv, `diff.<드라이버>.command`, 내장 이름의 별칭 포함)에서 `diffCommits`·`diffTwo`·`mergeBases`를 부른 뒤 표지 폴더가 비어 있다.
  - `diffCommits compares a commit with its first parent and a root with the empty tree in one batch`: 뿌리, 보통 커밋, 병합을 한 `--stdin`에 넣는다. 병합은 첫 부모와의 차이다. 뿌리는 `A`만이다(`<뿌리> <빈 트리>` 줄을 쓰지 않는다).
  - `files under folders are listed`(`-r`)
  - `one changes response holds at most MAX_GIT_ENTRIES entries in total`: 커밋 셋이 각 6000개를 바꾸면 첫째는 온전하고, 둘째는 4000개에서 잘리고, 셋째는 항목 없이 `truncated: true`다(작은 상한을 주입해도 된다).
  - `a missing parent fails the batch`: 얕은 클론의 경계 커밋을 `<커밋> <없는 부모>`로 넣으면 `diffCommits`가 던진다(빈 트리와 견준 결과를 돌려주지 않는다). 경계 커밋을 묶음 밖에 두는 것은 Task 5 시험이다.
  - `a commit without changes still has its record`(`--always`): 빈 커밋을 사이에 넣어도 레코드가 입력 차례와 맞는다.
  - `submodule and symlink rows are counted, not passed`: `160000`·`120000` 끼리의 바뀜은 `skipped`. 링크 → 일반 파일은 `T`와 `newId`만, 일반 파일 → 링크는 `T`와 `oldId`만.
  - `a path filter returns only that path and counts a non-regular change`: blame용으로 경로를 주면 그 경로의 항목 하나나 없음이고, 양쪽 모두 일반 파일이 아니면 `skipped: 1`.
  - `paths that are not repo paths are counted`: 평문 `.sbtmp-x`가 아닌, `isRepoPath`를 지나지 못하는 경로(시험 저장소에서는 만들 수 없으면 `parseRawDiff`로)는 `skipped`.
  - `entries past MAX_GIT_ENTRIES are cut and marked`, `output over the cap keeps complete records`(작은 상한을 주입한다)
  - `mode-only changes are M with the same id`, `executable files are regular`(`100755`), `an all-zero id reads as absent`
  - `diffTwo lists the difference of two tips`, `mergeBases has none, one or many`: 공통 조상이 없는 두 뿌리, 하나, 둘(엇갈린 병합). 없는 객체(끝 코드 128)는 "없음"이 아니라 던진다
  - `a commit whose parent is missing is a shallow boundary`: `git clone --depth 2`한 저장소에서 경계 커밋의 부모가 `existing`에 없다.
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-ui test test/host-history.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 인자는 "계획에서 정한 값"의 바뀐 항목 줄 그대로다. `-z` 출력은 NUL로 끝나는 커밋 ID 뒤에 그 커밋의 항목이 오고, 입력한 커밋마다 레코드가 차례로 하나씩이다. 0으로 된 ID는 "없음"이다. `mergeBases`는 끝 코드 1만 "없음"이다.
- [ ] **Step 4: 통과 확인.** Step 2 명령 → PASS.
- [ ] **Step 5: 커밋.** `feat(ext-ui): M9 Task 4 바뀐 항목과 두 커밋 비교`.

### Task 5: 호스트 연결 — 내준 ID, 인자 검사, 명령 처리 (`sbuild-ui`)

근거: 설계 5.3, 5.4, 5.9, 5.12(AGENTS.md, `docs/extension.md`).

**Files:**
- Create: `packages/ext-ui/src/history-loop.ts`, `packages/ext-ui/test/history-loop.test.ts`
- Modify: `packages/ext-ui/src/git-loop.ts`(git 차례를 나눠 쓰는 공개 함수, `readObjects`의 허용 집합), `packages/ext-ui/test/git-loop.test.ts`, `packages/ext-ui/src/container-window.ts`(배선, 세션 끝), `packages/ext-ui/src/extension.ts`(명령 등록), `packages/ext-ui/package.json`(명령 넷, `when: false`), `AGENTS.md`("지켜야 할 규칙"의 `sbuild.ui.git.*` 줄), `docs/extension.md`("변경 비교와 병합 충돌" > "호스트 git"에 기록 명령과 기록 막음)

**Interfaces:**
- Consumes: Task 2 검증 함수, Task 3·4의 호스트 함수.
- Produces:

  ```ts
  // history-loop.ts
  export const ISSUED_BLOBS_MAX = 65_536;
  export const ISSUED_COMMITS_MAX = 32_768;
  export class IssuedIds { constructor(max: number); add(id: string): void; has(id: string): boolean; clear(): void; readonly size: number }
  export interface HistoryDeps {
    support(ctx: GitContext): Promise<'ok' | 'partial-clone-old-git'>;
    readRefs: typeof readRefs; revList: typeof revList; readCommits: typeof readCommits; existing: typeof existing;
    diffCommits: typeof diffCommits; diffTwo: typeof diffTwo; mergeBases: typeof mergeBases;
    log(line: string): void;
  }
  export class HistoryLoop {
    constructor(git: GitLoop, deps: HistoryDeps);
    refs(raw: unknown): Promise<RefsResult>;
    log(raw: unknown): Promise<LogResult>;
    changes(raw: unknown): Promise<ChangesResult>;
    compare(raw: unknown): Promise<CompareResult>;
    hasIssuedBlob(id: string): boolean;
    dispose(): void;
  }
  // git-loop.ts
  //   GitLoopDeps.extraAllowed?: (id: string) => boolean   — readObjects serves allowedObjectIds(last) ∪ extraAllowed
  //   GitLoop.withGit<T>(run: (ctx: GitContext) => Promise<T>): Promise<T | 'no-session' | 'busy' | { unavailable: GitUnavailableReason }>
  //     — the one git slot readObjects uses (up to MAX_QUEUED_READS waiting, then 'busy')
  ```

- [ ] **Step 1: 실패하는 시험.** 호스트 함수는 가짜로 주입한다.
  - `commit arguments must have been issued in this session`: ref 목록과 커밋 목록, 그 부모, 공통 조상으로 돌려준 ID는 받고, 형식이 맞아도 내주지 않은 ID는 git을 부르지 않고 `unknown-commit`.
  - `blobs are issued only from returned entries`: `changes`·`compare`가 돌려준 `oldId`·`newId`만 `hasIssuedBlob`이다. 인자로 온 ID는 더하지 않는다.
  - `readObjects serves state blobs and issued blobs only`(`git-loop.test.ts`): 내준 blob은 주고, 내주지 않은 blob과 커밋 ID는 `unknown`이다.
  - `the largest single result keeps every issued blob`: 항목 1만 개(옛·새 2만 ID)의 `changes` 뒤 그 2만 ID가 모두 `hasIssuedBlob`이다. 65,537번째 ID가 들어오면 가장 오래된 것 하나만 빠진다. 다시 내준 ID는 새것이 된다.
  - `history calls share the git slot with readObjects`: 기록 명령이 도는 동안의 `readObjects`는 기다렸다가 돈다. 기다리는 호출이 `MAX_QUEUED_READS`를 넘으면 `busy`.
  - `history is unavailable when git is, and when support says so`: M4가 꺼진 이유(`git-too-old` 등)와 `partial-clone-old-git`을 `unavailable`의 `why`로 돌려준다.
  - `a result that arrives after dispose is no-session and issues nothing`, `a command after dispose is no-session without git`: 세션 끝 정리는 `stopLoops`를 맨 먼저 부른다(`end-session.ts` 1단계). 그 뒤의 명령은 git을 부르지 않는다.
  - `log lines carry counts only`: 로그 줄에 시험 자료의 경로, 커밋 ID, 제목, 이메일, ref 이름이 없다(`git history log: commits=3 more=true` 꼴).
  - `bad shapes are bad-args without git`
  - `one unissued commit fails the whole request`: `changes`의 커밋 가운데 하나라도 내주지 않은 것이면 git을 부르지 않고 `unknown-commit`이다.
  - `shallow boundary commits are answered shallow and never sent to diffCommits`: `existing`이 첫 부모를 모른다고 하면 그 커밋은 `shallow: true`, 항목 0개이고, `diffCommits`가 받은 쌍에 없다. `parent` 없이 가는 것은 부모가 하나도 없는 뿌리 커밋뿐이다.
  - `since-base with no merge base has no entries`: `bases: 'none'`, `base` 없음, 항목 0개, `diffTwo`를 부르지 않는다.
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-ui test test/history-loop.test.ts test/git-loop.test.ts` → FAIL.
- [ ] **Step 3: 구현.**
  - `HistoryLoop`의 각 명령: 인자 검증 → 커밋이 내준 것인지 → `withGit`에서 `support`(세션마다 한 번 기억) → 호스트 함수 → 결과의 커밋과 blob을 내준 집합에 더함 → 개수 로그.
  - `log`: `revList` 뒤 `readCommits`. 돌려준 커밋과 그 부모를 내준다.
  - `changes`: `readCommits`로 첫 부모를 알고, `existing`으로 얕은 경계를 가린 뒤, 나머지를 `diffCommits` 한 번에.
  - `compare`: `since-base`면 `mergeBases` 뒤 첫 공통 조상과 B를, `tips`면 A와 B를 `diffTwo`. 공통 조상이 없으면 `diffTwo`를 부르지 않고 `bases: 'none'`, 항목 0개다("계획에서 정한 값").
  - `container-window.ts`: `startGitLoop`에서 `HistoryLoop`을 함께 만들고 `GitLoopDeps.extraAllowed`에 `hasIssuedBlob`을 넣는다. 세션 끝(`stopLoops`)에서 함께 버린다. `extension.ts`: 명령 넷을 M4 두 명령처럼 등록한다(`no-session`·`failed`로 감싼다).
  - AGENTS.md와 `docs/extension.md`를 설계 5.12대로 고친다.
- [ ] **Step 4: 통과 확인.** Step 2 명령, `pnpm --filter sbuild-ui test`, `pnpm --filter sbuild-ui package`, `node scripts/check-dev-hooks.mjs` → PASS.
- [ ] **Step 5: 커밋.** `feat(ext-ui): M9 Task 5 기록 명령 처리와 내준 ID`.

### Task 6: 줄 비교와 blame 걷기 (`@sbuild/sync`)

근거: 설계 5.6("걷기" 3·4번, "줄", "맞음의 기준", "작업 공간 파일"), 5.8.

**Files:**
- Create: `packages/sync/src/blame.ts`, `packages/sync/test/blame.test.ts`
- Modify: `packages/sync/src/engine.ts`(`encryptRepoPath`), `packages/sync/test/git-engine.test.ts`, `packages/sync/src/index.ts`, `packages/ext-workspace/package.json`(판)

**Interfaces:**
- Consumes: `MAX_MERGE_BYTES`, `MAX_MERGE_LINES`, `isMergeableText`(`merge3.ts`), `node-diff3`의 `diffIndices`.
- Produces (`@sbuild/sync`):

  ```ts
  export type BlameBoundaryReason =
    | 'destroyed' | 'no-key' | 'missing' | 'not-text' | 'too-large' | 'path-or-damaged'
    | 'walk-limit' | 'shallow' | 'not-regular' | 'gap' | 'failed';
  export type BlameOwner =
    | { kind: 'commit'; commit: string }
    | { kind: 'boundary'; reason: BlameBoundaryReason }
    | { kind: 'pending' };
  export function blameLines(plaintext: Buffer): string[] | 'not-text' | 'too-large';
  export function unchangedMap(oldLines: readonly string[], newLines: readonly string[]): Int32Array; // new index -> old index, or -1
  export class BlameWalk {
    constructor(target: readonly string[]);
    readonly pending: number;
    step(commit: string, parent: readonly string[] | undefined): void; // undefined: the file was created by `commit`
    stop(reason: BlameBoundaryReason): void;                 // final: pending lines become this boundary
    owners(pendingAs?: BlameBoundaryReason): BlameOwner[];   // a view: pending lines read as `pendingAs` (or pending); the walk can go on
  }
  export function mapBuffer(headLines: readonly string[], headOwners: readonly BlameOwner[], bufferLines: readonly string[]): Array<BlameOwner | { kind: 'uncommitted' }>;
  // Engine:
  //   encryptRepoPath(plainRel: string): string | undefined — undefined for a path it would not sync or rewrite (NFC, `\`), or once stopped
  ```

- [ ] **Step 1: 실패하는 시험.**
  - `blameLines keeps line ends`: `"a\r\nb"` → `["a\r\n", "b"]`. NUL이 든 것이나 잘못된 UTF-8은 `not-text`, `MAX_MERGE_BYTES` 초과나 `MAX_MERGE_LINES` 초과는 `too-large`.
  - `a linear history attributes each line to the commit that last changed it`
  - `a re-encryption commit attributes no line`: 같은 줄로 `step`하면 아무 줄도 그 커밋 것이 아니다.
  - `a delete-only commit owns no line`: 부모 판이 지금 판에 줄을 더한 것이면 아무 줄도 그 커밋 것이 아니다.
  - `lines a merge brought from its second parent belong to the merge`: 첫 부모 판에 없는 줄은 병합 커밋의 것이다.
  - `a created file ends the walk`: `step(c, undefined)` 뒤 남은 줄이 모두 `c`이고 `pending`이 0.
  - `stop marks remaining lines with the reason and never the last commit`
  - `owners with pendingAs shows a boundary but the walk goes on`: `owners('walk-limit')` 뒤에도 `step`이 남은 줄을 옮긴다.
  - `CRLF lines compare byte for byte` 그리고 `a final newline added or removed changes that line`
  - `mapBuffer keeps owners below an inserted line`: HEAD 10줄 가운데에 한 줄을 넣으면 그 줄만 `uncommitted`이고 아래 줄의 소유가 그대로다. 버퍼에서 바꾼 줄도 `uncommitted`.
  - `properties`(설계 5.6 "맞음의 기준"): 무작위 판 사슬 200개에서 (1) 커밋 C의 것으로 칠한 줄은 C의 판에 있고 `unchangedMap`으로 C의 첫 부모 판에서 온 줄이 아니다, (2) 같은 입력은 같은 결과, (3) 줄을 한 꼴로만 나눌 수 있는 시험 자료 셋에서 `git blame --first-parent --porcelain`의 평문 결과와 같다(시험이 scratch 저장소를 만들어 git으로 잰다).
  - `encryptRepoPath is the inverse of decryptRepoPath`(`git-engine.test.ts`): 특수 문자 이름 포함. NFC가 아닌 이름, `\`가 든 이름, `.git` 아래, 멈춘 엔진은 `undefined`.
- [ ] **Step 2: 실패 확인.** `pnpm --filter @sbuild/sync test test/blame.test.ts test/git-engine.test.ts` → FAIL.
- [ ] **Step 3: 구현.** `unchangedMap`은 `diffIndices(old, new)`의 바뀐 구간 밖의 줄을 차례로 짝짓는다. 구간은 `buffer1: [시작, 길이]`, `buffer2: [시작, 길이]`이고 시작은 0부터 센 줄 번호다(4.0.0에서 잼: `[a,b,c,d]` → `[a,x,c,d,e]`는 `[1,1]/[1,1]`과 `[4,0]/[4,1]`). `BlameWalk`는 대상 줄마다 (소유, 지금 판의 줄 번호)를 들고, `step`마다 `unchangedMap(parent, 지금 판)`으로 옮긴다. `encryptRepoPath`는 `encryptRel(plainRel, false)` 뒤 `neverSynced`를 거른다. 던지지 않는다: 멈춘 엔진(`requireKey`의 `Stopped`)도 `undefined`다(`decryptRepoPath`와 같다).
- [ ] **Step 4: 통과 확인.** Step 2 명령, 판마다 1만 줄 200판의 시간을 시험 출력으로 적고(실패 조건 아님), `pnpm typecheck` → PASS.
- [ ] **Step 5: 커밋.** `feat(sync): M9 Task 6 줄 비교와 blame 걷기`.

### Task 7: 컨테이너 기록 모델 (`sbuild-workspace`)

근거: 설계 5.4(컨테이너 쪽 관문), 5.5(가상 문서, 캐시, 문구, 이름 풀이), 5.7, 5.9.

**Files:**
- Create: `packages/ext-workspace/src/history-model.ts`, `packages/ext-workspace/test/history-model.test.ts`
- Modify: `packages/ext-workspace/src/session.ts`(`EngineLike`에 `encryptRepoPath`), `packages/ext-workspace/src/extension.ts`(`historyHost()`: 명령 넷과 `readObjects`를 `hostCall`로), `packages/ext-workspace/package.json`(판)

**Interfaces:**
- Consumes: Task 2 결과 검증 함수, Task 6 `encryptRepoPath`, M4 `ObjectView`·`hostCall`·`fetchObjects`의 규칙(`git-model.ts`).
- Produces:

  ```ts
  export interface HistoryHost {
    refs(): Promise<unknown>; log(args: LogArgs): Promise<unknown>; changes(args: ChangesArgs): Promise<unknown>;
    compare(args: CompareArgs): Promise<unknown>; readObjects(ids: string[]): Promise<unknown>;
  }
  export type HistoryError =
    | { error: 'no-session' | 'unknown-commit' | 'busy' | 'failed' | 'bad-path' }
    | { error: 'unavailable'; why: HistoryUnavailableReason };
  export interface HistoryFile { plainRel: string; status: ChangeStatus; oldId?: string; newId?: string; oldCommit?: string; newCommit?: string }
  export interface HistoryChanges { commit: string; parent?: string; shallow: boolean; files: HistoryFile[]; unreadable: number; skipped: number; truncated: boolean }
  export type VersionRead = { kind: 'text'; plaintext: Buffer } | Exclude<ObjectView, { kind: 'text' }>;
  export class HistoryModel {
    constructor(engine: Pick<EngineLike, 'readGitObject' | 'decryptRepoPath' | 'encryptRepoPath'>, host: HistoryHost, onChange: () => void);
    refs(): Promise<{ head?: { commit: string; ref?: string }; refs: GitRef[]; truncated: boolean } | HistoryError>;
    log(p: { start: string; plainRel?: string; skip: number; firstParent?: boolean }): Promise<{ commits: CommitInfo[]; more: boolean } | HistoryError>; // firstParent: false when omitted
    changes(commits: readonly string[], plainRel?: string): Promise<HistoryChanges[] | HistoryError>;
    compare(a: string, b: string, mode: CompareMode): Promise<{ base?: string; bases?: 'none' | 'one' | 'many'; files: HistoryFile[]; unreadable: number; skipped: number; truncated: boolean } | HistoryError>;
    object(oid: string, plainRel: string): Promise<ObjectView>;
    versions(oids: readonly string[], plainRel: string): Promise<Map<string, VersionRead>>;
    setOpen(open: ReadonlyArray<{ oid: string; plainRel: string }>): void;
    keysChanged(destroyed: readonly number[]): void;
    keysGeneration(): number;                    // +1 at every keysChanged
    whenKeysChange(since: number): Promise<void>; // resolves at once when keysGeneration() > since
    clear(): void;
  }
  ```
  - `HistoryFile`의 `oldCommit`·`newCommit`은 "계획에서 정한 값"의 "문서의 커밋"이다.

- [ ] **Step 1: 실패하는 시험.** 가짜 엔진(이름은 시험용 가역 변환, 내용은 실제 `decryptFile`)과 가짜 호스트.
  - `only (blob, path) pairs from history results decrypt`: 결과에 나온 짝은 풀고, 같은 blob을 다른 평문 경로로 부르면 `gone`이고 엔진을 부르지 않는다. 결과에 없는 blob도 `gone`.
  - `the same pair from two results is one table entry`: 같은 (blob, 경로)가 두 커밋의 결과에 나와도 표의 짝은 하나다. 두 커밋의 문서가 따로인 것은 Task 9의 URI가 가린다.
  - `undecryptable and forbidden history names are counted, not listed`: 풀리지 않는 이름, `.git` 아래, `.sbtmp-` 이름은 `unreadable`에 센다.
  - `file history encrypts the plaintext path, and an unencryptable path is bad-path without a host call`
  - `the history cache is separate from the state cache`: M4 `GitModel.apply`가 새 상태를 받아도 기록 캐시는 그대로다. 열린 짝(`setOpen`)은 32개를 넘어도 버리지 않는다.
  - `unknown from readObjects reads as gone with the history text`: 호스트가 내준 집합에서 밀려난 ID.
  - `versions reports waiting keys and destroyed versions`: 없는 판은 `waiting-keys`(엔진의 없는 판 목록에 들어간다), 파기 통보 뒤에는 `unreadable destroyed`. `whenKeysChange(since)`는 세대가 `since`보다 커지면 풀린다.
  - `a key change between the read and the wait is not missed`: 읽기 전에 세대를 적고, 읽은 뒤 기다리기 전에 `keysChanged`가 오면 `whenKeysChange`가 바로 풀린다.
  - `results with a different id length or a malformed shape are failed`
  - `host failures map to container errors`: 호스트의 `bad-args`는 `failed`, 나머지는 같은 이름("계획에서 정한 값")이다.
  - `clear drops the table, caches and names, and a read in flight does not cache`
  - `concurrent reads go out in batches, one host call at a time`: 서로 다른 (blob, 경로) 200개의 `object()`를 한꺼번에 부르면 `host.readObjects`가 `MAX_READ_OBJECTS`개 이하씩 25번 불리고, 동시에 도는 호출은 하나뿐이며, 200개 모두 글로 풀린다. 한 묶음이 `busy`나 `failed`면 그 묶음의 읽기만 `failed`다. `versions()`도 같은 줄을 쓴다.
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-workspace test test/history-model.test.ts` → FAIL.
- [ ] **Step 3: 구현.** M4 `GitModel`의 `fetchObjects`, `decrypt`, `REJECTED` 대응과 같은 규칙을 쓴다(공유할 함수는 `git-model.ts`에서 내보낸다). 기록 표와 이름 캐시는 각 65,536개, 오래된 것부터 버린다. 호스트 blob 읽기는 모델 안의 줄 하나로 몬다: 기다리는 ID를 `MAX_READ_OBJECTS`개씩 묶어 한 번에 한 `readObjects`만 보낸다. 호스트의 기다리는 줄(`MAX_QUEUED_READS`)은 M4 문서 읽기와 나눠 쓰기 때문이다("계획에서 정한 값"의 커밋 전체 보기).
- [ ] **Step 4: 통과 확인.** Step 2 명령, `pnpm --filter sbuild-workspace test`, `pnpm typecheck` → PASS.
- [ ] **Step 5: 커밋.** `feat(ext-workspace): M9 Task 7 기록 모델`.

### Task 8: blame 실행기 (`sbuild-workspace`)

근거: 설계 5.6("대상", "걷기" 1–5번, "작업 공간 파일", "확장 호스트를 막지 않는다", "결과 캐시"), 5.7, 5.8.

**Files:**
- Create: `packages/ext-workspace/src/blame-run.ts`, `packages/ext-workspace/test/blame-run.test.ts`
- Modify: `packages/ext-workspace/package.json`(판)

**Interfaces:**
- Consumes: Task 6 `BlameWalk`·`blameLines`·`mapBuffer`, Task 7 `HistoryModel`.
- Produces:

  ```ts
  export const BLAME_MAX_VERSIONS = 200;
  export const BLAME_MAX_BYTES = 32 * 1024 * 1024;
  export interface BlameTarget { plainRel: string; commit: string; blob?: string } // blob: the document's version; undefined for the workspace file (HEAD)
  export interface BlameResult {
    readonly key: number;                    // token for hover links and "더 이전 기록 읽기"
    readonly noFile: boolean;                // the path is not in the target commit
    readonly owners: readonly BlameOwner[];  // per line of the target version
    readonly lines: readonly string[];       // the target version, for mapBuffer
    readonly commits: ReadonlyMap<string, CommitInfo>;
    readonly walkOrder: readonly string[];   // the walk's commits, newest first. Hover links index it; summary ranks
                                             // count only the commits in it that own a line (a rekey commit has none)
    readonly canContinue: boolean;           // stopped at walk-limit
    readonly whole?: BlameBoundaryReason;    // the target version (HEAD's, for the workspace file) is unreadable: every line is this boundary, no walk
  }
  export class BlameRunner {
    constructor(model: HistoryModel, opts?: { yieldNow?: () => Promise<void> });
    run(target: BlameTarget, onWaiting?: () => void): Promise<BlameResult | HistoryError>;
    continue(key: number, onWaiting?: () => void): Promise<BlameResult | HistoryError>;
    result(key: number): BlameResult | undefined;
    clear(): void;
  }
  ```

- [ ] **Step 1: 실패하는 시험.** 가짜 `HistoryModel`로 기록을 꾸민다.
  - `the walk pages through first-parent changes of the path`: `log`를 `{ start, plainRel, firstParent: true, skip }`로 50개씩, `changes`를 그 쪽의 커밋으로 부른다.
  - `keys are gathered before waiting`: 판 셋이 서로 다른 없는 키 판이면 셋을 모두 읽은 뒤 한 번만 기다리고(`onWaiting` 한 번), `whenKeysChange` 뒤 이어 걷는다. 기다리는 세대는 판을 읽기 전에 적은 값이다.
  - `recreated files stop at the recreating commit`, `a symlink or a submodule that became a file stops at that commit`
  - `a skipped non-regular change is a not-regular boundary, checked before continuity`: 그 경로의 변경이 `skipped`면 새 쪽 blob이 달라도 `gap`이 아니라 `not-regular`다.
  - `an unreadable target version is a whole boundary`: 대상 판(작업 공간이면 HEAD 판)이 없거나, 텍스트가 아니거나, 상한을 넘으면 `whole`이 그 까닭이고 걷지 않는다.
  - `the boundary reasons equal the protocol's`: `expectTypeOf<BlameBoundaryReason>().toEqualTypeOf<HistoryBoundaryReason>()`.
  - `boundaries carry their reason`: 파기된 판(`destroyed`), 서버가 주지 않는 판(`no-key`), 없는 blob(`missing`), 텍스트 아님, 판 상한, 경로가 다름, 얕은 경계, 다음 판의 새 쪽 blob이 지금 판과 다름(`gap`).
  - `the walk limit stops at 200 versions or 32 MiB and continue resumes`: 이어 걷기 뒤의 결과가 한 번에 걸은 결과와 같다.
  - `a workspace target whose path is not in HEAD is noFile`: 쪽의 첫 커밋이 지운 커밋이거나 커밋이 없다.
  - `each version yields once`: `yieldNow`가 판마다 불린다.
  - `a walk stops when the model is cleared, also while waiting for keys`: 결과는 `no-session`이고 표에 남지 않는다.
  - `results are kept for 8 targets`
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-workspace test test/blame-run.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 걷기는 설계 5.6 1–5번 그대로다. 판마다 보는 차례: (1) 그 경로의 변경이 `skipped`면 `not-regular`, (2) 새 쪽 blob이 지금 판과 다르면 `gap`, (3) 옛 쪽에 일반 파일이 없으면(설계 5.6 4번) 남은 줄은 그 커밋의 것이고 끝, (4) 옛 판 읽기의 경계, (5) `step`. 판의 평문은 `model.versions`로 쪽마다 한꺼번에 읽는다(키 판이 한 번에 모인다). `yieldNow` 기본값은 `setImmediate`의 Promise다.
- [ ] **Step 4: 통과 확인.** Step 2 명령 → PASS.
- [ ] **Step 5: 커밋.** `feat(ext-workspace): M9 Task 8 blame 실행기`.

### Task 9: 편집기 연결 — 트리 보기, 명령, 비교, 꾸밈 (`sbuild-workspace`)

근거: 설계 5.5, 5.6("표시"), 5.9, 5.12(`docs/extension.md`).

**Files:**
- Create: `packages/ext-workspace/src/history-rules.ts`(`vscode` 없음), `packages/ext-workspace/test/history-rules.test.ts`, `packages/ext-workspace/src/history-view.ts`(`vscode` 연결)
- Modify: `packages/ext-workspace/src/git-scm-rules.ts`(`DocTarget.commit?`, 기록 문서 문구), `packages/ext-workspace/src/git-scm.ts`(기록 문서를 기록 모델로 푼다, 열린 짝을 `setOpen`으로 알린다), `packages/ext-workspace/src/extension.ts`(만들기, `WS.stop`·새 세션·`WS.addKeys`에서 `clear`·`keysChanged`), `packages/ext-workspace/package.json`(보기, 명령, 메뉴, 판), `docs/extension.md`("변경 비교와 병합 충돌" 다음의 새 절 "기록 보기와 비교")

**Interfaces:**
- Consumes: Task 7 `HistoryModel`, Task 8 `BlameRunner`, M4 `GitDocTable`·`docParts`·`viewText`.
- Produces (`history-rules.ts`):

  ```ts
  export const HISTORY_VIEW_ID = 'sbuild.history';
  export const HISTORY_COMMANDS = { show: 'sbuild.history.show', file: 'sbuild.history.file', compare: 'sbuild.history.compare', blame: 'sbuild.history.blame',
    openChange: 'sbuild.history.openChange', openCommit: 'sbuild.history.openCommit', compareWorkspace: 'sbuild.history.compareWorkspace', openVersion: 'sbuild.history.openVersion',
    more: 'sbuild.history.more', blameMore: 'sbuild.history.blameMore', blameShowCommit: 'sbuild.history.blameShowCommit' } as const;
  export const HISTORY_GONE_TEXT = '(SchrodingerBuild: 목록에서 다시 엽니다)';
  export function historyQuery(commit: string, blob: string): string;       // 'h.<commit>.<blob>'
  export function treeItemId(generation: number, kind: 'h' | 'c' | 'f' | 'm' | 'e', scope: string, index: number): string;
  export function shortId(id: string): string;                              // 8 chars
  export function formatWhen(p: GitPerson): string;                         // 'YYYY-MM-DD HH:mm (+0900)'
  export function commitLabel(c: CommitInfo): { label: string; description: string; tooltip: string };
  export function diffTitle(plainRel: string, oldCommit?: string, newCommit?: string): string; // '<path> (<old> ↔ <new>)', a missing side reads '없음'
  export const MAX_COMMIT_VIEW_FILES = 100;
  export function commitViewTitle(commit: string): string;                // '<short id> 커밋의 변경'
  export function commitViewRefusal(files: number): string | undefined;   // the notice past MAX_COMMIT_VIEW_FILES
  export function blameRuns(owners: ReadonlyArray<BlameOwner | { kind: 'uncommitted' }>): Array<{ start: number; end: number; owner: BlameOwner | { kind: 'uncommitted' } }>;
  export function blameLabel(owner: BlameOwner | { kind: 'uncommitted' }, commits: ReadonlyMap<string, CommitInfo>): string;
  export function historyErrorText(e: HistoryError): string;
  export type HistoryHeader =
    | { kind: 'branch'; ref?: string; commit: string }
    | { kind: 'file'; plainRel: string }
    | { kind: 'compare'; a: string; b: string; mode: CompareMode; bases?: 'none' | 'one' | 'many' };
  export function headerLabel(h: HistoryHeader): string;
  // '이전 기록 없음(얕은 클론)', counts of left-out entries, truncation; undefined when there is nothing to say
  export function changesNote(c: Pick<HistoryChanges, 'shallow' | 'unreadable' | 'skipped' | 'truncated'>): string | undefined;
  export const REMAP_QUIET_MS = 300;
  export function remapDelay(lastEditAt: number, now: number): number;      // 0 once quiet for REMAP_QUIET_MS
  export function historySummary(
    view: { kind: 'branch' | 'file' | 'compare'; commits: number; files: number; unreadable: number; more: boolean; truncated: boolean; bases?: 'none' | 'one' | 'many' } | undefined,
    blame: { owners: ReadonlyArray<BlameOwner | { kind: 'uncommitted' }>; walkOrder: readonly string[]; waitingKeys: boolean } | undefined, // walkOrder: the walk's commits, newest first
  ): HistorySummary;
  // noFile: every buffer line uncommitted. whole: every buffer line that boundary. Otherwise mapBuffer.
  export function bufferOwners(result: Pick<BlameResult, 'noFile' | 'whole' | 'owners' | 'lines'>, bufferLines: readonly string[]): Array<BlameOwner | { kind: 'uncommitted' }>;
  ```

- Produces (명령의 인자. 메뉴와 트리가 주는 것에 더해, 하네스가 평문 없이 부를 수 있게):
  - `sbuild.history.show(ref?: string)`: 전체 ref 이름(`refs/heads/main`). 없으면 QuickPick, 기본 HEAD. 컨테이너가 최근 `refs()` 결과에서 그 이름의 커밋 ID를 찾아 쓴다(호스트에 이름을 보내지 않는다). 없으면 "그 브랜치를 찾을 수 없습니다".
  - `sbuild.history.file(uri?: Uri)`: `/workspace` 아래 파일. 없으면 활성 편집기.
  - `sbuild.history.compare(args?: { a: string; b: string; mode: CompareMode })`: 전체 ref 이름 둘. 없으면 QuickPick. 이름은 `show`처럼 컨테이너에서 커밋 ID로 바꾼다.
  - `sbuild.history.openChange(item | { commit: number; file: number })`, `sbuild.history.compareWorkspace(…같음)`, `sbuild.history.openVersion(…같음, side?: 'old' | 'new')`: 색인은 지금 트리의 커밋 순번(비교 보기는 0)과 그 안의 파일 순번.
  - `sbuild.history.openCommit(item | { commit: number })`: 지금 트리의 커밋 순번. 트리에 읽어 둔 파일을 쓰지 않고 `HistoryModel.changes([그 커밋])`을 경로 없이 부른다. 파일 기록의 커밋에서도 커밋의 모든 변경이다(그 커밋을 펼치면 그 파일만 보이는 것과 다르다).
  - `sbuild.history.blame(uri?: Uri)`: 작업 공간 파일이나 `sbuild-git:` 기록 문서. 켜져 있으면 끈다.
  - `WS.historySummary`(Task 2): 지금 트리와 활성 편집기의 blame을 센다.

- [ ] **Step 1: 실패하는 시험** (`history-rules.test.ts`).
  - `tree item ids carry no plaintext and do not repeat`: 평문 경로와 제목을 넣은 항목들의 `id`에 그 문자열이 없고, 두 커밋의 같은 순번 파일이 다른 `id`다.
  - `history queries do not collide with M4 queries`: `historyQuery`는 hex ID나 `empty`와 다르다.
  - `two commits with the same blob get two document URIs`: 같은 경로·blob에 커밋이 다르면 `docParts`로 만든 URI 문자열이 다르다.
  - `formatWhen uses the commit's own time zone`(`+0900`, `-0230`)
  - `diffTitle names both sides and a missing side`
  - `a whole-commit view is titled by its short id and refused past MAX_COMMIT_VIEW_FILES`: `commitViewTitle`이 `<짧은 ID> 커밋의 변경`이고, `commitViewRefusal(100)`은 `undefined`, `commitViewRefusal(101)`은 "101"이 든 한국어 문구다.
  - `a merge commit says it is compared with its first parent`: 부모가 둘 이상이면 `commitLabel`의 설명에 "병합 — 첫 부모와 비교".
  - `headerLabel says when one of many merge bases is used and when there is none`("공통 조상 여럿 가운데 하나", "공통 조상 없음")
  - `changesNote reads a shallow boundary, left-out entries and truncation`
  - `blameRuns groups consecutive owners` 그리고 `blameLabel reads uncommitted and each boundary reason in Korean`
  - `remap waits for 300 ms of quiet`
  - `a workspace file whose HEAD version is unreadable is all boundary, and a new file all uncommitted`(`bufferOwners`)
  - `M4 document queries still go to the state model`: `docParts`가 hex ID와 `empty` query는 M4 상태 모델로, `h.` query는 기록 모델로 나눈다.
  - `a gone history document reads HISTORY_GONE_TEXT and an M4 one keeps its text`
  - `a history document after the session ends reads REOPEN_TEXT`: 기록 표를 비운 뒤의 기록 문서는 M4와 같은 `REOPEN_TEXT`다(설계 5.9).
  - `every HistoryError has Korean text without a path`
  - `historySummary counts a view and a blame without text`: `runs`가 같은 소유의 줄 묶음마다 [줄 수, 순위]이고, 순위는 줄을 가진 커밋만 새것부터 센다(줄이 없는 커밋은 건너뛴다). 커밋하지 않은 줄은 -1, 경계는 -2다.
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-workspace test test/history-rules.test.ts` → FAIL.
- [ ] **Step 3: 구현.**
  - `package.json`: 보기 `sbuild.history`(`contributes.views.scm`, Task 1 S2), 팔레트 명령 넷과 내부 명령(`when: false`). "이 파일의 기록"은 `editor/title/context`, `explorer/context`, `scm/resourceState/context`(`scmProvider == sbuild`)에. 기록의 파일 항목에 "작업 공간과 비교", "이 판 열기". 커밋 항목에 "이 커밋의 모든 변경 열기".
  - `history-view.ts`: 트리 데이터 공급자(맨 위 머리, 커밋, 파일, "더 보기", 문구), QuickPick(ref, 두 커밋, 방식), `vscode.diff`, 기록 문서 공급(문서 표에 `commit`을 더한다), blame 켜고 끄기(편집기마다), 꾸밈 두 종류(첫 줄 `after`, 묶음 호버), 호버의 명령 링크, 버퍼 바뀜의 몰아 다시 맞춤, `openCommit`의 `vscode.changes`("계획에서 정한 값"의 커밋 전체 보기). 세션이 없으면 `historyErrorText({ error: 'no-session' })`를 알린다.
  - 세션 끝: 트리를 비우고, 꾸밈을 걷고, `BlameRunner.clear`, `HistoryModel.clear`. 열린 기록 문서는 M4처럼 "다시 열어야 합니다"가 된다.
  - `docs/extension.md`: 화면, 명령, 상한, 문구.
- [ ] **Step 4: 통과 확인.** `pnpm --filter sbuild-workspace test`, `pnpm --filter sbuild-ui package`(작업 공간 VSIX 포함), `node scripts/check-dev-hooks.mjs`, `pnpm typecheck` → PASS.
- [ ] **Step 5: 커밋.** `feat(ext-workspace): M9 Task 9 기록 보기와 blame 화면`.

### Task 10: 실측 하네스

근거: 설계 7.2. M4 Task 8의 하네스(`dev-queue.ts`의 `hostGit`, `gitOpen`, `secretScan`, `m3b.mjs`의 `bare`·`clone-from`·`worktree`)를 넓힌다. 실측의 작업 공간 확장은 기본 번들이라(`package:dev`도 `sbuild-workspace`는 `build`) 컨테이너 쪽 상태는 `WS.historySummary`의 개수로만 본다.

**Files:**
- Modify: `packages/ext-ui/src/dev-queue.ts`, `packages/ext-ui/src/dev-harness.ts`, `packages/ext-ui/test/dev-queue.test.ts`, `scripts/e2e/m3b.mjs`(필요하면 `{{m9Seed}}`), `scripts/e2e/README.md`("M9 기록 실측")
- Create: `scripts/e2e/m9/queue-*.json`, `scripts/e2e/fixtures/m9/`

**Interfaces:**
- 새 큐 단계

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `history {command, args?, expect, timeoutMs}` | 컨테이너의 `sbuild.history.*` 명령(Task 9의 인자)을 부른 뒤 `WS.historySummary`가 `expect`(같은 모양의 일부)와 같아질 때까지 부른다 | 개수, `matched` |
| `historyOpen {command, commit, file, side?, expectSha256: [옛, 새], timeoutMs}` | `openChange`·`compareWorkspace`·`openVersion`을 색인으로 부르고, 열린 탭의 `sbuild-git`(와 작업 공간) 문서를 M4 `gitOpen`처럼 읽어 해시를 견준다 | `opened`, `contentMatches` |
| `historyOpenCommit {commit, expectDiffs, timeoutMs}` | 열린 `TabInputTextMultiDiff` 탭을 먼저 모두 닫는다(앞 단계가 연 같은 커밋의 탭이 남아 결과를 대신하지 않게). 그다음 `openCommit`을 커밋 순번으로 부르고, 그 뒤 새로 생긴 `TabInputTextMultiDiff` 탭이 하나이며 그 비교 수가 `expectDiffs`인지 본다(없으면 `opened: false`). 그다음 모든 비교의 양쪽 문서를 M4 `gitOpen`처럼 읽어, 글이 `(SchrodingerBuild:`로 시작하는 쪽(실패, 다시 열기, 키 기다림 문구)의 수를 센다. 통과는 비교 수가 맞고 그 수가 0일 때다. 모두 읽을 때까지 걸린 시간을 적는다 | `opened`, `diffs`, `stateSides`, `ms` |
| `historyCanary {channel}` | 큐에 canary를 적지 않는다. 하네스가 메모리에서 만든 파생 canary(M4와 같은 `<seed>:<channel>`)로 호스트 클론에 git을 부른다. `subject`: `commit --allow-empty -m <canary>`. `email`: `-c user.email=<canary>@canary.invalid commit --allow-empty -m m9`. `ref`: `branch m9-<canary> HEAD`. 내용과 파일 이름의 canary는 M4 `writeCanaryLine`(`head`, `name`)을 그대로 쓴다 | 채널, `done` |
| `historyEndWatch {reopenSha256, timeoutMs}` | 컨테이너 창에서 `stopEditing` 바로 앞에 둔다. 열린 탭에 든 `sbuild-git` 기록 문서(`h.` query, 비교 탭이면 양쪽을 따로 센다. 같은 URI는 하나) 수를 적고 문서 바뀜을 듣는다. 세션 끝 정리가 `WS.stop`(4단계)을 부른 뒤 편집기를 닫기(5단계) 전에 기록 문서의 글이 `reopenSha256`이 되면 센다. 처음 바뀐 때 `WS.historySummary`를 한 번 불러 `view`와 `blame`이 있는지를 적는다. 결과는 그때마다 로그의 사건 기록으로 남긴다(창이 바뀌면 하네스의 메모리가 사라진다). 단계 자체는 듣기를 걸고 바로 끝난다(하네스는 단계를 하나씩 기다리므로, 붙잡고 있으면 다음 `stopEditing`이 돌지 못한다). 듣기는 뒤에서 이어지고, 편집기가 닫히거나 `timeoutMs`가 지나면 그친다 | 단계: 열린 수. 사건 기록: 바뀐 수, 요약의 `view`와 blame 유무 |

- 예제(`fixtures/m9/`): blame용 `src/main.txt`(세 판, 판마다 줄을 한 꼴로만 나눌 수 있게 바꾼다. 기대 `runs`는 같은 세 판을 평문 git 저장소에 커밋해 `git blame --first-parent --porcelain`으로 구한 줄마다의 커밋을, 줄을 가진 커밋만 새것부터 센 순위로 바꾼 값), H5에서 `editUnsaved`로 넣을 `src/main-inserted.txt`(가운데에 한 줄을 더한 판), 특수 문자 이름 `dir with space/a#b?.txt`, 이름 바꿀 `old-name.txt`, 두 번째 브랜치에서 바꿀 `src/other.txt`, 그리고 가져온 커밋의 파일이 모두 100개가 되게 채우는 `many/f-<번호>.txt`(H2의 커밋 전체 보기 상한). 기대 해시와 `runs`는 템플릿에 적는다. 기대 해시를 적는 파일에는 canary를 넣지 않는다(M4와 같다).

- [ ] **Step 1: 실패하는 시험** (`dev-queue.test.ts`): 새 단계 다섯의 구문 분석, `history`의 `command`는 `sbuild.history.` 명령만, `historyCanary`의 `channel`은 `subject`·`email`·`ref`만, `scripts/e2e/m9/`의 모든 템플릿이 파서를 통과, 템플릿의 `reopenSha256`이 `packages/ext-workspace/src/git-scm-rules.ts`의 `REOPEN_TEXT`(파일을 글로 읽어 꺼낸다)의 SHA-256과 같음.
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-ui test test/dev-queue.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 큐 템플릿은 Task 11의 H1–H12 창 순서대로 만든다.
- [ ] **Step 4: 통과 확인.** `pnpm --filter sbuild-ui test`, `node --test scripts/e2e/m3b.test.mjs`, `pnpm --filter sbuild-ui package:dev`, `pnpm --filter sbuild-ui package`, `node scripts/check-dev-hooks.mjs` → PASS.
- [ ] **Step 5: 커밋.** `feat(e2e): M9 Task 10 기록 실측 하네스`.

### Task 11: 실측 H1–H12, 보고서, 문서 마무리

근거: 설계 7.2, 5.12.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m9-e2e.md`
- Modify: `docs/operations/plaintext-locations.md`(H9), `README.md`·`README.ko.md` 로드맵("Readable Git history (file and commit history, blame, branch comparison), shown only in the container window | M9"), 로드맵 W10 순서 3(끝난 날), 설계(상태 줄, `**[M9 구현]**`)

준비: 서버 `onprem.mjs up`, `m3b.mjs bare --name m9` → `clone-from --name a --from m9`. 편집기는 Cursor와 VS Code(1.144 이상)를 격리 프로필로, 한 번에 하나만.

| | 큐와 드라이버 | 통과 기준(설계 7.2) |
|---|---|---|
| H1 | 예제를 가져와 커밋하고(`src/main.txt`의 첫 판이 든 커밋, H2의 "예제를 가져온 커밋"), `src/main.txt`의 두 판을 하나씩 `hostGit commit`한다. 그 파일을 바꾼 커밋은 셋이다 | `history`(`sbuild.history.file`)의 `commits`가 3이고, `historyOpen`(`openChange`)의 양쪽이 그 커밋과 부모의 평문 해시다 |
| H2 | 두 번째 브랜치에서 바꾸고 병합 커밋을 만든다 | `history`(`sbuild.history.show`)에서 커밋을 펼친 파일의 탭 제목과 내용이 평문이다(해시로). 병합 커밋의 `historyOpen` 옛 쪽이 첫 부모의 판이다. 예제를 가져온 커밋(파일 100개, 순번은 템플릿이 정한다)의 `historyOpenCommit`이 비교 100, `stateSides` 0이고 걸린 시간을 적는다(설계 7.2 H2의 `[M9 스파이크]`). `sbuild.history.file`로 `src/main.txt`의 기록을 연 뒤 가장 오래된 커밋(그 파일의 첫 판이 든, 예제를 가져온 커밋)의 `historyOpenCommit`도 비교 100, `stateSides` 0이다(파일 기록에서 그 커밋을 펼치면 1개만 보이지만 전체 보기는 커밋의 모든 변경이다) |
| H3 | 두 브랜치 | `history`(`sbuild.history.compare`, `tips`와 `since-base`)의 `files`와 `bases`, 파일마다 `historyOpen`의 해시 |
| H4 | `editUnsaved`로 저장하지 않은 편집 | `historyOpen`(`compareWorkspace`)의 양쪽 해시(작업 공간 쪽은 버퍼의 글) |
| H5 | blame 예제 | `history`(`sbuild.history.blame`)의 `runs`가 같은 판의 평문 git 저장소에서 구한 `git blame --first-parent` 결과와 같다. 재암호화 커밋(H6의 `sbuild.rekey`)은 어느 묶음의 순위도 아니다. `editUnsaved`(`src/main-inserted.txt`)로 가운데에 한 줄을 넣으면 그 줄만 -1이고 나머지 묶음은 그대로다 |
| H6 | `onprem.mjs admin rotate` → `sbuild.rekey` → 다시 시작, 그다음 `admin destroy <옛 판>` | 옛 판 비교가 되고, 파기 뒤에는 비교가 "읽을 수 없음", blame은 `destroyed` 경계 |
| H7 | 편집기에서 이름 바꾸기, 호스트 `git mv` | 기록과 blame이 끊기고, `git mv`한 파일은 새 경로에서 "읽을 수 없음" |
| H8 | Task 1 S1의 심은 설정 | 표지 0건. 컨테이너의 `/repo` 쓰기는 실패 |
| H9 | H1–H7 뒤 편집기를 닫았다 다시 띄워 `secretScan`(파일 내용, 평문 경로, 커밋 제목, 작성자 이메일, ref 이름의 canary. 뒤의 셋은 `historyCanary`) | 내용·경로는 받아들인 곳 밖에서 0건. 제목·이메일이 나온 곳을 적는다 |
| H10 | `secretScan`: 프로필 `logs`, `User/globalStorage` | `sbuild-ui` 로그와 상태에 평문 경로, 제목, 이메일, ref 이름이 0건 |
| H11 | 기록 비교 탭 둘(`openChange`, 바뀐 파일이라 문서 넷)과 blame을 연 채 `historyEndWatch` → `stopEditing` | 단계가 적은 열린 문서 수가 4이고, 로그의 사건 기록에서 바뀐 문서 수가 그와 같고, 요약의 `view`가 `none`이고 blame이 없다. 늦게 온 명령과 답이 쓰이지 않는 것은 실측으로 만들 수 없어(세션 끝 정리가 `stopLoops`를 먼저 부르고, 컨테이너가 사라진 뒤에는 부를 쪽이 없다) Task 5·7·8 시험이 맡는다 |
| H12 | `m3b.mjs worktree`의 클론 | H1과 H3이 통과 |

- [ ] **Step 1: H1–H12를 Cursor로 잰다.** 기준을 못 넘으면 고친 PR을 먼저 병합하고 다시 잰다. 설계 5.11에 걸리면 멈추고 요청자에게 선택지를 들고 묻는다.
- [ ] **Step 2: 같은 큐를 VS Code로 잰다.**
- [ ] **Step 3: 보고서와 문서.** 보고서(환경, 항목마다 결과, 편차, 정리 결과), `plaintext-locations.md`, README 둘, 로드맵, 설계의 상태와 `**[M9 구현]**`. 측정한 날 보고서를 push한다.
- [ ] **Step 4: 정리.** `m3b.mjs cleanup`, `onprem.mjs down`, `%TEMP%\sbuild-e2e`, 측정 프로젝트의 볼륨만. gpg 프로세스는 CLAUDE.md대로. 메모리를 회수하고, 돌고 있는 WSL 배포판이 있으면 요청자에게 알린다.
- [ ] **Step 5: 커밋.** `docs(report): M9 기록 보기 실측 H1–H12`.
