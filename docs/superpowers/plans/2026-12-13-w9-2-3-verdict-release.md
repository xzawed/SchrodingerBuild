# W9.2·9.3 1단계 판정과 첫 릴리스 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 로드맵 3장의 조건 16개를 근거와 함께 판정한 보고서를 쓰고(9.2), 지원 범위를 적은 커밋에서 첫 GitHub 릴리스를 미리보기로 낸다(9.3). 게시는 요청자에게 알리고 답을 받은 뒤에 한다.

**Architecture:**
- 코드는 바꾸지 않는다. 문서 PR 둘(판정 보고서, 지원 범위)과 릴리스 게시, 게시 보고서 PR 하나다.
- 릴리스 파일은 9.1의 두 워크플로(`release-vsix.yml`, `release-cli.yml`)가 만든다.
- 게시 뒤 확인은 W9.1 시험 릴리스의 확인 ②–⑤와 같다.

**Tech Stack:** 문서(Markdown), `gh release`, `gh run`, 일회용 `node:22-slim` 컨테이너. 새 의존성은 없다.

**Spec:** `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(요청자 승인 2026-12-11)의 다음 부분이다.
- 3장(조건 16개), 7장 W9(9.2, 9.3).
- 10장: W7을 미룬 요청자 결정 2026-12-13.
- 10.1(첫 릴리스): 요청자가 Claude와 Grok에게 맡겼다(2026-12-12). 게시 조건 1–5, 종류, 판과 태그, 노트, 알린 뒤 게시.

| Task | WBS | 무엇 |
|---|---|---|
| 1 | 9.2 | 1단계 완료 판정 보고서, 로드맵 2장 현황·3장 상태·10.1 게시 조건 4 |
| 2 | 9.3 준비 | `SECURITY.md`·`SECURITY.ko.md` 지원 범위(10.1 게시 조건 5), README 두 벌의 미리보기 문단 |
| 3 | 9.3 | 노트, 요청자에게 알림, 답을 받은 뒤 미리보기 게시, 확인, 게시 보고서 |

## 계획에서 정한 값

로드맵이 정하지 않은 것이다. Grok의 기획 의견(2026-12-13, 읽기 전용)을 받고 Claude가 정했다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 시작 조건 | Task 1 전에 `git fetch`와 `gh pr list`로 확인한다. 다섯 PR이 `master`에 있어야 한다: #189·#192(8.1), #191(8.2 보고서), #190(9.1), #193(9.1 보고서). 판을 올리는 PR도 열려 있지 않아야 한다. 하나라도 어긋나면 시작하지 않는다 | 판정과 게시가 그 보고서들을 근거로 쓴다 |
| 총평 | 한 문장으로 고정한다. **조건 8만 미충족이므로 1단계는 완료가 아니다.** 보고서, 로드맵, 노트, 알림 어디에도 "1단계 완료"라고 쓰지 않는다 | 로드맵 9.2와 10.1 게시 조건 4 |
| 조건 3(`언어별`) | **충족**으로 바꾸고 다시 재지 않는다. `언어별`은 언어를 더하는 동안의 상태였고, 3.1의 일곱 언어가 모두 통과했다. 충돌 덤프의 개수까지 본 것은 M5-B2부터다(M5-B2·B3·B4 `wsl-crashes` 새 파일 0, `--ulimit core=1`은 그 뒤 모든 컨테이너). 그 전 측정(M3-B B3, M3-A R3, M5-B1)은 canary 검색이었다. "남은 것"에는 둘만 적는다. 새 언어는 canary와 `wsl-crashes`를 다시 잰다. 컨테이너 안 프로세스가 soft 한도를 0으로 내리는 길은 열린 한계다(`docs/operations/plaintext-locations.md`). 이 한계는 조건 실패가 아니다 | Grok 기획 의견. M5-B2 보고서가 같은 판단이다 |
| 근거로 인정하는 것 | 아래 셋뿐이다. 로드맵 칸의 요약 문장만 옮기는 것은 근거가 아니다 | Grok 기획 의견 |
| | ① 실측 보고서의 절 제목과 그 절의 판정 한 줄 | |
| | ② 시험 파일과 시험 제목이 판정하는 커밋에 그대로 있는 것, 그 커밋의 CI 통과 | |
| | ③ 병합된 PR 번호. 보고서가 가리키는 변경을 찾을 때만 쓴다 | |
| 조건별 인용 | 1·2와 10·14는 `docs/superpowers/reports/2026-11-10-m2-completion.md`의 조건별 판정이다. "M2 완료 판정"이라는 말만 쓰지 않는다. 그 문서의 11번(B4 F7, B3 R1–R5)은 둘로 나눠 인용한다. 10은 재암호화로, B3 R1–R3과 M3-B B11이다. 14는 가져오기로, 주 3의 B3 R4·R5다 | 같은 엔진이라 언어마다 다시 재지 않는다 |
| | 5·7: 시험 제목을 그 커밋에서 확인한다 | |
| | 6·13: 로드맵에 적힌 초가 각 e2e 보고서의 B5·R9와 같은지 대조한다 | |
| | 9: 패키지별 Vitest, `ci.yml`의 PostgreSQL 서비스 | |
| | 11·12: 3.1의 언어별 보고서 | |
| | 15: `packages/ext-ui/src/editor-support.ts`(`MIN_VSCODE_VERSION`, `editorVerdict`)와 `docs/superpowers/reports/2026-12-06-m4-followup-e2e.md` 1절 | |
| | 16: `docs/superpowers/reports/2026-12-13-w9-1-release-test.md`(#193이 더한다) | |
| | 8: 미충족. 근거는 두 가지다. 각 e2e 보고서의 "조건" 절은 서버가 온프레미스 compose(`onprem.mjs`)라고 적는다(예: `2026-12-13-m5b4-e2e.md` "조건"). 로드맵 10장은 W7을 2026-12-13에 미뤘다고 적는다 | |
| 릴리스 종류 | GitHub 미리보기(`--prerelease`). 조건 8이 미충족이라서다 | 10.1 "종류" |
| 대상 커밋 | 게시하는 순간 `master`의 전체 SHA. Task 1·2가 들어 있어야 한다. 브랜치 이름으로 주지 않는다 | 게시 조건 5는 태그가 가리키는 커밋의 SECURITY 문장이다 |
| 태그와 제목 | 태그 `v<sbuild-ui 판>`, 제목 `v<sbuild-ui 판> (pre-release)`. 판은 대상 커밋의 `packages/ext-ui/package.json`에서 게시 직전에 읽는다. 오늘 값(0.2.5)을 계획에 고정하지 않는다 | 10.1 "판과 태그". 언어 등록마다 판이 오른다 |
| 판 확인 | 노트에 세 판을 적는다. `sbuild-ui`는 태그, `sbuild-workspace`는 `packages/ext-workspace/package.json`, `@sbuild/cli`는 `packages/cli/package.json`에서 읽는다. 올라간 tarball 이름이 `sbuild-cli-<cli 판>.tgz`인지, 설치 뒤 `sbuild --version`이 그 판인지 본다. 태그와 판을 맞추는 CI는 새로 만들지 않는다 | 10.1이 그 검사가 없다고 적었다 |
| 노트(한국어) | 10.1 "릴리스 노트에 적을 것" 그대로. 넣는 것: | 10.1 |
| | ① 서버는 온프레미스 `docker compose`에서만 실측했고 Railway·Supabase는 확인하지 않아 1단계는 완료가 아니라는 문장과 9.2 보고서 링크 | |
| | ② 실측한 일곱 언어의 이름(Go, Python, Rust, Node.js, C/C++, Java, C#) | |
| | ③ 올린 두 파일(`sbuild-ui.vsix`: 작업 공간 확장 VSIX와 이미지 빌드 컨텍스트가 들어 있다. `sbuild-cli-<판>.tgz`)과 세 판 | |
| | ④ 알려진 한계: 수용된 평문 위치(`docs/operations/plaintext-locations.md` 링크만), 운영자에 대한 영지식이 아니라는 것, W8 경고의 범위(개수만 알리고 호스트에서 직접 하는 `git add`·`commit`은 막지 못한다) | |
| | ⑤ 지원 범위 | |
| 노트에 넣지 않는 것 | 평문 파일 이름, canary, 비밀값, 토큰, 이 PC의 절대 경로, 덤프 파일 이름, 평문 위치 표 자체, "1단계 완료", 저장소 전체가 암호문뿐이라는 문장 | AGENTS.md "지켜야 할 규칙". 커밋 메시지 같은 Git 메타데이터는 평문이다(README) |
| 알림과 답 | Task 3 Step 2의 문장을 한국어로 보내고 예·아니요만 묻는다. 예를 받은 뒤에만 게시한다. | 10.1 "게시". CLAUDE.md "요청자와 나누는 일" |
| | 답을 받은 뒤 `master`의 SHA가 바뀌면 Task 3 Step 1로 돌아간다. 세 판을 다시 읽고, 노트를 다시 쓰고, 다시 묻는다. 앞서 받은 답은 그 SHA와 그 태그에만 쓴다 | |
| | "아니요"이면 태그를 만들지 않고 게시하지 않는다. 받은 답을 보고하고 Task 3을 멈춘다. 요청자가 이유나 조건을 주면 그에 맞춰 다시 계획한다 | |
| 게시 뒤 실패 | ① 릴리스 주소를 결과로 보내지 않는다 | Grok 기획 의견. `release: published`는 태그가 가리키는 커밋을 빌드하므로, 나중의 `master` 커밋이 이미 올린 릴리스를 고치지 못한다 |
| | ② 러너나 네트워크만 실패했고 태그의 커밋이 그대로이면 `gh run rerun <id> --failed`로 다시 돌리고 확인 ②–⑤를 다시 본다(`--clobber`가 같은 이름을 덮는다) | |
| | ③ 태그의 커밋이나 산출물이 잘못이면 `gh release delete <태그> --cleanup-tag --yes`로 지우고, 목록과 원격 태그가 비었는지 확인한다. 그다음 요청자에게 한 줄로 알린다. 고친 커밋으로 다시 묻고, 답을 받은 뒤에만 다시 게시한다. 수정이 `sbuild-ui` 판을 올리면 태그도 새 판이다 | |
| 성공한 릴리스 | 지우지 않는다. 보고서에는 참·거짓, 개수, 크기, 판, 종료 코드, 워크플로 이름과 걸린 시간, SHA만 남긴다 | W9.1 보고서와 같은 틀 |
| 브랜치와 제목 | `feat/w9-2-t1-verdict`, `feat/w9-3-t2-support-scope`, `feat/w9-3-t3-release-report`. 제목 예: `docs(report): W9.2 Task 1 1단계 판정` | AGENTS.md "작업 방식"(계획의 작업은 `feat/<마일스톤>-t<N>-<slug>`) |
| 워크플로 기다리기 | 각 워크플로의 `timeout-minutes`까지 기다린다(`Release VSIX` 30분, `Release CLI` 15분). 그 시간이 지나면 워크플로가 스스로 실패로 끝난다. 그 결과는 "게시 뒤 실패"의 ②(러너·네트워크)와 ③(커밋·산출물) 가운데 하나로, 로그의 단계 이름과 종료 코드로 가린다. 큐에서 아직 시작하지 않은 실행(`queued`)은 더 기다린다 | `.github/workflows/release-*.yml` |

## 실행과 협업

- **Claude:** 문서를 쓰고, 알리고, 게시하고, 확인한다. 판단은 Grok의 의견을 먼저 받는다(CLAUDE.md).
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`). 노트 초안도 게시 전에 검토한다.
- **요청자에게 묻는 것:**
  - 게시 여부(Task 3 Step 2, 10.1). 이 계획의 유일한 필수 질문이다.
  - 로드맵의 [결정]을 바꿔야 할 때.
  - 판정이 "조건 8만 미충족"과 다르게 나올 때. 예: 근거를 대조하다 다른 조건이 깨진 것을 찾은 경우.
- **병합:** CI 통과(필수·최신 상태 검사), Grok 검토 반영, Cursor 승인 뒤 `gh pr merge <N> --merge`. 위험 high 작업(서버, 토큰, 키, 마이그레이션)은 없다. 그래도 Approval Agent가 `Risk: high`로 보면 요청자의 허락을 받아 PR 댓글로 남긴 뒤 병합한다(CLAUDE.md).
- **순서:** 1 → 2 → 3. Task 3은 1·2가 `master`에 병합된 커밋에서만 한다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 로드맵에서 옮긴 제약:

- **조건 8은 미충족이고, 1단계는 완료가 아니다.** 첫 릴리스는 미리보기다.
- **게시는 요청자의 답을 받은 뒤에만 한다.** 게시한 릴리스는 사람들이 받아 갈 수 있어 되돌리기 어렵다.
- **문서·노트·알림에 평문 이름, 비밀값, 로컬 경로를 넣지 않는다.** 평문 위치는 운영 문서 링크로만 가리킨다.
- **루트 문서는 영어 원문과 `*.ko.md`를 함께 고친다.**
- **판은 바꾸지 않는다.** 이 계획은 코드를 바꾸지 않으므로 `sbuild-ui`, `sbuild-workspace`, `@sbuild/cli`의 판을 올리지 않는다.

## Review Focus

시험이 없는 문서·게시 계획이라, 각 Task의 검토와 Step이 아래를 직접 확인한다.

1. 총평이 "조건 8만 미충족이므로 1단계는 완료가 아니다"이고, 조건 8이 `미충족`이며, 게시 명령에 `--prerelease`가 있다.
2. 조건 3을 `충족`으로 바꾸면서 앞 언어의 덤프 실측을 다시 열지 않는다. soft 한도 0의 길은 "남은 것"과 노트의 한계 링크로 남는다.
3. 노트, SECURITY, README에 평문 이름, 비밀값, 로컬 경로가 없다. 평문 위치는 문서 링크뿐이다. `*.ko.md`도 같이 고쳤다.
4. 태그가 대상 커밋의 `sbuild-ui` 판이고, 노트에 세 판이 있다. 열린 판 올림 PR이 없다. 답을 받은 뒤 SHA가 바뀌면 다시 묻는다.
5. 실패하면 인프라만 다시 돌린다. 커밋이 잘못이면 알리기 전에 릴리스와 태그를 지우고 새 답을 받는다. 확인 결과는 개수, 크기, 판, 종료 코드뿐이다.

---

### Task 1: 1단계 완료 판정 보고서 (WBS 9.2)

**Files:**
- Create: `docs/superpowers/reports/<작성일>-phase1-verdict.md`
- Modify: `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`. 2장 `[2026-12-13 갱신]` 목록: W8과 9.1이 끝났고, 9.2를 이 보고서로 판정했고, 사용자용 릴리스는 아직 없다. 3장 조건 3의 상태와 근거. 10.1 게시 조건 4 뒤 `[W9.2]` 한 줄.

**Interfaces:**
- Consumes: 시작 조건의 다섯 PR이 남긴 보고서와 로드맵 상태(조건 16 충족, 10.1 게시 조건 1·3의 `[W9.1 실측]`·`[W8 실측]`).
- Produces: 판정 보고서 경로. Task 3의 노트와 알림이 링크한다.

- [ ] **Step 1: 시작 조건을 확인한다.** Run: `git fetch origin`, `gh pr list --state open`, `git log origin/master --oneline -15`. Expected: 다섯 PR이 병합됐고, 판을 바꾸는 열린 PR이 없다. 첫 커밋을 바로 push하고 draft PR을 연다(`docs(report): W9.2 Task 1 1단계 판정`).

- [ ] **Step 2: 조건마다 근거를 대조한다.** "계획에서 정한 값"의 조건별 인용대로 근거를 확인한다. 실측 보고서는 그 절을 열어 판정 줄을 확인하고, 시험은 판정하는 커밋에서 시험 제목을 찾는다. 로드맵의 초·횟수가 보고서와 다르면 보고서 값을 쓰고 로드맵을 고친다. 판정이 "조건 8만 미충족"과 다르게 나오면 멈추고 요청자에게 묻는다.

- [ ] **Step 3: 보고서를 쓴다.** 틀은 다음과 같다.
  - 요약: 총평 한 문장, 충족 15·미충족 1.
  - 조건: 판정하는 커밋(SHA), 날짜, 세 판.
  - 판정 표: 번호, 조건 한 줄, 판정, 근거 인용.
  - 조건 3과 8의 설명.
  - 남은 것: 조건 8의 W7, 조건 3의 두 줄.
  - 첫 릴리스와의 관계: 10.1, 미리보기.

- [ ] **Step 4: 로드맵을 고친다.** 2장 목록, 3장 조건 3(상태 `충족`, 근거, 남은 것), 10.1 게시 조건 4 뒤 `**[W9.2]**` 한 줄(충족, 보고서 경로). 조건 16과 게시 조건 1·3의 기록이 #193·#191에 있는지 대조만 한다.

- [ ] **Step 5: Grok 검토를 받고 PR을 ready로 바꾼다.** 문서만 바뀌므로 검사는 CI 숫자를 적는다.

### Task 2: 지원 범위와 README 미리보기 문단 (10.1 게시 조건 5)

**Files:**
- Modify: `SECURITY.md`, `SECURITY.ko.md`("Supported versions"/"지원 버전" 절과 표)
- Modify: `README.md`, `README.ko.md`(머리의 미리보기 문단)

**Interfaces:**
- Consumes: Task 1의 보고서 경로(README가 링크할 수 있다).
- Produces: 게시 조건 5를 충족하는 커밋.

- [ ] **Step 1: SECURITY 두 벌을 고친다.** 10.1 게시 조건 5 그대로다.
  - 지원하는 것: 가장 최근 GitHub 릴리스(미리보기 포함)와 최신 `master`.
  - 보안 수정: `master`에 넣고 다음 릴리스로 낸다. 지난 릴리스에는 따로 고쳐 내지 않는다.
  - 표: `master`(최신) 예, 가장 최근 릴리스 예, 그 전 릴리스·이전 커밋·포크 아니요.
  - 릴리스가 없다는 문장은 두 벌 모두 지운다(`SECURITY.md` "There are no published releases yet", `SECURITY.ko.md` "아직 배포한 릴리스가 없고"). 이 커밋에 다는 태그가 첫 릴리스다.
  - 지금(릴리스 전)과 게시 뒤에 모두 맞는 문장으로 쓴다. 예: "릴리스가 있으면 가장 최근 릴리스를 지원한다".

- [ ] **Step 2: README 두 벌의 머리 미리보기 문단(`README.md`·`README.ko.md`의 `[!NOTE]` 문단)에 한 문장을 더한다.** 문단을 바꿔 쓰지 않는다.
  - 더하는 문장: GitHub 릴리스는 조건 8(호스팅 배포 확인)이 충족될 때까지 미리보기로 낸다. 서버는 `docker compose`에서만 실측했다(Railway·Supabase 미확인, 9.2 보고서 링크).
  - 게시 전과 뒤에 모두 맞게 쓴다. 아직 없는 릴리스가 있다고 쓰지 않는다. 아직 없는 태그로 링크하지도 않는다. 태그 링크는 Task 3 보고서에만 넣는다.

- [ ] **Step 3: 커밋하고 draft PR을 연다**(`docs: W9.3 Task 2 지원 범위와 미리보기 안내`). Grok 검토를 받고 ready로 바꾼다. 문서만 바뀌므로 검사는 CI 숫자를 적는다.

### Task 3: 첫 릴리스 게시 (WBS 9.3)

**Files:**
- Create: `docs/superpowers/reports/<게시일>-first-release.md`
- Modify: `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(7장 9.3 줄 또는 10.1 끝에 `[결과]` 한 줄: 태그, SHA, 게시 시각, 보고서)
- 노트는 저장소에 두지 않는다. 세션 scratchpad의 파일로 `--notes-file`에 넘긴다.

**Interfaces:**
- Consumes: Task 1 보고서 경로. Task 2가 병합된 `master` SHA. 9.1의 두 워크플로와 `node scripts/check-cli-pack.mjs <tarball>`.
- Produces: GitHub 미리보기 릴리스와 게시 보고서.

- [ ] **Step 1: 대상과 판을 읽고 노트를 쓴다.** Run: `git fetch origin`. 그다음 `git rev-parse origin/master`로 전체 SHA를 읽는다. 세 판은 `git show origin/master:packages/ext-ui/package.json`, `git show origin/master:packages/ext-workspace/package.json`, `git show origin/master:packages/cli/package.json`의 `version`이다(루트 `package.json`에는 판이 없다). `gh pr list --state open`으로 판을 바꾸는 PR이 없는지 본다. "계획에서 정한 값"의 노트를 scratchpad에 쓰고 Grok에게 읽기 전용으로 검토받는다.

- [ ] **Step 2: 요청자에게 알리고 답을 기다린다.** 한국어로, 아래 틀을 채워 보낸다. 답을 받기 전에는 게시하지 않는다.

  ```text
  W9.3 첫 릴리스 게시 확인입니다. 게시 조건 5개가 모두 충족되었고, 게시 전에 답이 필요합니다.

  - 대상: master <SHA 앞 7자>
  - 종류: GitHub 미리보기 릴리스. 조건 8(Railway·Supabase)이 미충족이라 1단계는 완료가 아닙니다.
  - 태그: v<sbuild-ui 판>
  - 판: sbuild-ui <a>, sbuild-workspace <b>, @sbuild/cli <c>
  - 파일: sbuild-ui.vsix, sbuild-cli-<c>.tgz
  - 게시 조건
    1. 충족: 릴리스 워크플로(#190)가 지운 시험 릴리스에서 성공(9.1 보고서)
    2. 충족: 네 언어(M5-B1–B4) 실측 끝
    3. 충족: 세션 중 낯선 파일 경고(#189, #192). 두 편집기에서 심은 뒤 간격(30초)과 검사 시간 안에 경고(W8 보고서, #191)
    4. 충족: 9.2 판정 보고서. 조건 16개 중 조건 8만 미충족
    5. 충족: 이 커밋의 SECURITY.md·SECURITY.ko.md가 지원 범위를 적음

  이 커밋으로 미리보기 릴리스를 게시해도 될까요? 예 또는 아니요로 답해 주세요. 예를 받은 뒤에만 게시하고, 그 전에 master가 바뀌면 다시 여쭙겠습니다.
  ```

- [ ] **Step 3: 답이 "예"이면 게시한다.** "아니요"이면 태그를 만들지 않고 멈춘다("계획에서 정한 값"의 "알림과 답"). 게시 직전에 `git fetch origin` 뒤 `origin/master` SHA가 Step 2에서 알린 것과 같은지 다시 본다. 다르면 Step 1로 돌아가 판과 노트를 다시 만들고 다시 묻는다. 같으면 아래 명령으로 게시하고 게시 시각을 적는다.

  `gh release create v<판> --target <전체 SHA> --prerelease --title "v<판> (pre-release)" --notes-file <scratchpad 노트>`

- [ ] **Step 4: 워크플로를 기다리고 확인한다.**
  - 기다리기: `gh run list --event release --json workflowName,headSha,status,conclusion,databaseId`로 두 워크플로가 그 SHA에서 끝날 때까지 백그라운드로 기다린다. 상한은 "계획에서 정한 값"의 "워크플로 기다리기"를 따른다.
  - 확인: W9.1 계획 "시험 릴리스 확인" ②–⑤와 같다. 받은 파일은 scratchpad에 두고 확인 뒤 지운다.
  - 더 보는 것: tarball 이름의 판과 `sbuild --version`이 Step 1의 `@sbuild/cli` 판과 같은지.
  - 실패하면 "계획에서 정한 값"의 "게시 뒤 실패"대로 한다.

- [ ] **Step 5: 게시 보고서를 쓰고 PR을 연다.**
  - 보고서: 요약, 조건(SHA, 세 판, 태그, 게시 시각, 요청자의 답을 받은 시각), 워크플로별 결과와 걸린 시간, 확인 ②–⑤, 정리.
  - 로드맵: 9.3에 `[결과]` 한 줄.
  - PR 제목: `docs(report): W9.3 Task 3 첫 릴리스`. 문서만 바뀌므로 검사는 CI 숫자를 적는다.
  - 결과 보고: 그 턴의 보고에 릴리스 주소를 적는다.
