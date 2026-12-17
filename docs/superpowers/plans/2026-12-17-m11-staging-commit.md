# M11 컨테이너 창의 스테이징과 커밋 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 편집 세션의 컨테이너 창에서, 바뀐 파일을 평문 경로로 보며 파일 단위로 스테이징하고 풀고, 메시지를 써서 커밋(병합 커밋 포함)한다. git 쓰기는 호스트 `sbuild-ui`가 M4 막음을 건 호스트 git으로 한다.

**Architecture:**
- **`@sbuild/ext-protocol`:** 상태 항목의 인덱스 쪽(`index`, `staged`, `unstaged`), 스테이징 요약값(`stagedDigest`), 새 UI 명령 셋(`stage`, `unstage`, `commit`)의 형식과 검사, 요약의 스테이징 수.
- **`sbuild-ui`(호스트):** 상태 구문 분석이 `XY`와 `hI`를 남김. 호스트 git 쓰기(`host-git.ts`)와 그 판단(`git-loop.ts`: 받는 경로의 거름, 진행 중인 작업, 커밋 확인 순서, 쓰기 하나만, 알림).
- **`sbuild-workspace`(컨테이너):** 묶음 넷과 (묶음, 경로) 항목, 열기·quick diff·문서의 기준, 묶음마다의 짝, 스테이징·풀기·커밋의 흐름(`git-write.ts`), 메뉴와 메시지 칸.

판단 로직은 `vscode`를 쓰지 않는 모듈(`git.ts`, `git-status.ts`, `host-git.ts`, `git-loop.ts`, `git-model.ts`, `change-pairs.ts`, `git-write.ts`, `git-scm-rules.ts`)에 두고 시험한다. 에디터 연결(`git-scm.ts`, 두 확장의 `extension.ts`, `container-window.ts`)은 실측(Task 8)으로 잰다.

**Tech Stack:** Node 22, TypeScript ESM, Vitest, pnpm, esbuild, vsce, Docker Desktop, git 2.56(하한 2.41). 해시는 Node 내장 `crypto`(SHA-256). 새 npm 의존성은 없다.

**Spec:** `docs/superpowers/specs/2026-12-17-m11-staging-commit-design.md`(요청자 승인 2026-12-17). 상위는 로드맵 7장 W10 순서 5, M4·M7·M10 설계. 이 계획은 M11 설계의 절 번호로 근거를 단다.

| Task | 무엇 | 설계 |
|---|---|---|
| 1 | 스파이크 S1–S3와 보고서 | 7.1, 5.12 |
| 2 | 명령 형식과 호스트 상태의 인덱스 | 5.2, 5.4 |
| 3 | 호스트 git 쓰기 셋 | 5.3, 5.9 |
| 4 | 컨테이너 목록: 묶음 넷, 열기, quick diff | 5.5, 5.6("변경") |
| 5 | 스테이징된 묶음의 짝 | 5.6 |
| 6 | 컨테이너의 스테이징·풀기·커밋과 메시지 칸 | 5.7, 5.8, 5.9 |
| 7 | 실측 하네스 | 7.2 |
| 8 | 실측 C1–C12, 보고서, 문서 마무리 | 7.2, 5.11, 5.13 |

## 계획에서 정한 값

설계 9장(구현자 재량)과 설계가 비워 둔 값이다. 스파이크가 정하는 칸은 Task 1이 채우고 그 커밋에서 이 표를 고친다. Task 8이 설계의 해당 절에 `**[M11 구현]**`으로 옮긴다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 모듈 | 호스트 쓰기는 `host-git.ts`(git 호출)와 `git-loop.ts`(판단)에 둔다. 받는 경로의 거름은 `git-loop.ts`의 순수 함수 `acceptGroups`. 컨테이너의 스테이징·커밋 흐름은 새 `packages/ext-workspace/src/git-write.ts`(`GitWriter`). `git-model.ts`(969줄)에는 목록과 그 보기만 더한다 | 설계 9장 |
| 묶음 ID와 이름 | `conflicts` "병합 충돌", `staged` "스테이징된 변경", `changes` "변경", `untracked` "추적하지 않음"(이 순서) | 설계 5.5 |
| 메뉴 값(`contextValue`) | `sbuild.staged`, `sbuild.change`, `sbuild.untracked`, 충돌은 지금 값 셋. 컨텍스트 키 `sbuild.git.operation`(`none`·`merge`·`other`, `other`는 rebase·cherry-pick·revert와 쓸 수 없음)를 `setContext`로 둔다 | 설계 5.7, 5.8 |
| 기본 묶음(`file:` URI, `{ group }` 없음) | 스테이징: `changes` → `untracked`. 풀기: `staged`. 열기·quick diff: `changes` → `staged` → `untracked` → `conflicts` | 설계 5.5 |
| 명령 이름(컨테이너) | `sbuild.git.stage`, `sbuild.git.unstage`, `sbuild.git.stageAll`, `sbuild.git.unstageAll`, `sbuild.git.commit`. 모두 명령 팔레트에 보이지 않는다(`when: false`) | 설계 5.7, 5.8 |
| 명령 이름(호스트) | `UI_GIT.stage = 'sbuild.ui.git.stage'`, `UI_GIT.unstage = 'sbuild.ui.git.unstage'`, `UI_GIT.commit = 'sbuild.ui.git.commit'` | 설계 5.4 |
| 경로 상한 | `MAX_WRITE_PATHS = 10_000`(한 호출의 모든 경로 합). 컨테이너는 한 호출로 보낸다. S2: 1만 경로(각 120자)를 넘기는 컨테이너 → UI 명령의 왕복이 75–85 ms, 각 400자도 178–248 ms였다 | 설계 5.4, S2 |
| 메시지 상한 | `MAX_COMMIT_MESSAGE_BYTES = 65_536`(`Buffer.byteLength(message, 'utf8')`) | 설계 5.10 |
| 시간 상한 | 호스트 쓰기의 git: `WRITE_TIMEOUT_MS = 120_000`. 컨테이너의 세 명령 대기: `GIT_WRITE_TIMEOUT_MS = 150_000` | 설계 5.4, 5.10 |
| 쓰기 막음 | `writeGuardArgs()`: `['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.editor=true']`를 `guardArgs` 뒤, 하위 명령 앞에 붙인다. `git commit`에는 `-c commit.gpgSign=false`도 붙인다. 환경은 `scrubbedGitEnv`에서 `GIT_EDITOR`·`GIT_SEQUENCE_EDITOR`·`EDITOR`·`VISUAL`을 빼고 `GIT_EDITOR=true`를 둔다 | 설계 5.3 |
| 커밋 명령 | 메시지가 있으면 `commit --no-verify -F -`, 병합이고 메시지가 공백뿐이면 `commit --no-verify --no-edit --cleanup=strip`. 그 밖의 정리는 git 기본값 | 설계 5.3 |
| 인덱스 읽기 | `ls-files -u -z`와 `diff-index --cached --raw -z --no-abbrev --no-renames --no-ext-diff --no-textconv --ignore-submodules=none --ita-invisible-in-index <HEAD 또는 빈 트리> --`. `--ita-invisible-in-index`가 없으면 추가 예정(`git add -N`) 항목이 빈 blob(`e69de29`)의 `A`로 나와, 상태의 `.A`(스테이징 없음)와 요약값이 늘 어긋난다(2026-12-17 사전 측정, git 2.56). `git commit`은 추가 예정 항목을 커밋하지 않는다(같은 측정) | 설계 5.3 |
| 요약값 행 | `StagedRow = { path; staged: 'added' \| 'modified' \| 'deleted'; head?: string; headMode?: FileMode; index?: string; indexMode?: FileMode }`, `FileMode = '100644' \| '100755'`. 행마다 여섯 칸을 `path`, `staged`, `head ?? ''`, `headMode ?? ''`, `index ?? ''`, `indexMode ?? ''` 순으로 각각 뒤에 `\0`을 붙여 쓰고(칸에 NUL이 없으므로 행 경계가 모호하지 않다), 행을 경로의 UTF-8 바이트 순으로 이어 SHA-256 hex. 설계 5.4의 "이어"를 이 PR에서 이렇게 고친다(Grok 계획 검토) | 설계 5.4 |
| 알림 ID | 호스트: `gitCommitted`(info), `gitCommitFailed`(warn), `gitStageIncomplete`(warn). 컨테이너는 지금처럼 `warn` 문구 | 설계 5.3 |
| `change` 필드 | Task 2는 `GitEntry.changed`에 새 필드를 더하고 `change`(HEAD ↔ 작업 공간)를 그대로 둔다(컨테이너가 Task 4까지 그대로 돈다). Task 4가 `change`를 없앤다 | 설계 5.2 |
| 짝의 기준 blob | `RenamedFrom.head`를 `RenamedFrom.base`로 바꾼다. "변경"의 짝은 옛 경로의 인덱스 blob, "스테이징된 변경"의 짝은 옛 경로의 HEAD blob. 스테이징된 짝 항목의 `index`는 새 경로의 인덱스 blob | 설계 5.6 |
| 스테이징된 짝의 읽기 상한 | 지운 쪽 256, 새 쪽 1024(M10과 같다). S3: blob 1280개를 8개씩 읽고 특징을 만드는 46–53초 동안 핑 왕복 최대 159 ms였다 | 설계 5.6, S3 |
| 메시지 칸 | `inputBox`와 `acceptInputCommand`(설계 4장 가) 그대로. S2: 칸의 글은 작업 공간 상태 DB(`state.vscdb`, Cursor는 그 `-wal`)에만 남고, 비워도·닫아도 남는다. Cursor에서 명령으로 부른 `scm.acceptInput`은 칸을 받지 않았으므로 제목줄의 커밋 단추(`scm/title`)를 반드시 둔다 | 설계 4장, 5.8, S2 |

이 계획의 PR이 설계도 함께 고친다(Grok 계획 검토와 2026-12-17 사전 측정): 5.3 확인 5의 `diff-index`에 `--ita-invisible-in-index`, 5.4 요약값의 행 경계(칸마다 NUL), 5.5 열기의 기본 차례에 "추적하지 않음"·"병합 충돌", 5.2의 "실행 비트 바뀜" 툴팁은 blob이 같고 모드가 다른 스테이징 항목만(상태에 작업 트리 모드 `mW`가 없다), 5.2 `2` 레코드의 `Y` 표에 `A`.

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). 스파이크와 실측도 Claude가 한다.
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`). 지적은 코드와 실측으로 확인한 뒤 반영한다.
- **요청자에게 묻는 것:** 설계 5.12의 멈춤 조건에 걸릴 때만이다. 그때는 다른 방법으로 바꾸지 않고 결과와 선택지를 낸다. (S2에서 메시지 칸이 상태 DB 밖에 남고 `showInputBox`는 남지 않으면, 멈추지 않고 `showInputBox`로 바꾼다. 설계 4장 나.)
- **병합:** CI 통과, Grok 검토 반영, Cursor 승인 뒤 `gh pr merge <N> --merge`. 요청자가 M11 PR의 병합을 허락했다(2026-12-17, 설계 10장). Approval Agent가 `Risk: high`로 보면 그 허락을 병합 전에 PR 댓글로 남긴다.
- **순서:** 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8. 3(호스트)과 4(컨테이너)는 2 뒤에 서로 기대지 않지만, `ext-protocol`과 작업 공간 판을 함께 고치므로 차례로 한다.
- **Docker와 편집기를 쓰는 단계**(Task 1 S2·S3, Task 8)는 CLAUDE.md "가상화 자원"과 "실측(e2e)"을 따른다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **결정:** 평문은 컨테이너 창에서만 보인다(M4 D1). 컨테이너는 `.git`에 쓰지 않는다(M4 D2, M3-B D6). git 쓰기는 호스트 git이 하고 컨테이너 창이 `sbuild-ui`를 거쳐 부른다(M4 D2, M11-2). 편집 세션 안에서만(M4 D5).
- **호스트가 받는 것(5.4, 5.11):** 암호화된 경로, 객체 ID, 요약값, 커밋 메시지. 메시지는 git의 표준 입력으로만 넘기고 로그, 알림, `globalState`, 오류 응답, 명령 인자(`-m`)에 넣지 않는다. 호스트 로그는 개수, 결과 코드, 오류 이름만.
- **받는 경로(5.3):** 모든 조각이 암호화된 이름(`isEncryptedRepoPath`), 마지막으로 보낸 상태의 알맞은 항목, 묶음(경로 1–2개) 단위로 받거나 거절. 스테이징은 일반 파일이거나 추적 중인 없는 경로.
- **진행 중인 작업(5.3):** rebase·cherry-pick·revert면 세 명령 모두 `operation`. 병합 중에는 풀기만 `operation`.
- **커밋은 보여 준 그대로(3.3, 5.3, 5.8):** 컨테이너는 이름을 풀지 못한 스테이징 항목이 있으면 부르지 않는다. 호스트는 커밋 바로 앞의 `diff-index`로 `hidden`·`conflicts`·`changed`를 가린다.
- **막음(5.3):** 모든 호스트 git은 `guardArgs`·`scrubbedGitEnv`·클론 밖 작업 폴더. 쓰기는 `writeGuardArgs()`와 `GIT_EDITOR=true`도. 훅, 편집기, 서명 프로그램, fsmonitor, 작업 트리 속성이 돌지 않는다. 서명을 켠 사용자는 `signing`.
- **쓰기 하나만(5.9):** `markResolved`, `stage`, `unstage`, `commit`은 호스트에서 한 번에 하나(`busy`).
- **엔진 큐(5.7, AGENTS.md):** 스테이징 전 확인은 엔진 큐의 `settlePath`로만 한다. 작업 공간이나 저장소에 큐 밖에서 쓰지 않는다. 풀기와 커밋은 작업 공간을 건드리지 않는다.
- **푸는 경로(5.5, 5.6):** 모든 blob은 그 트리(HEAD나 인덱스)에서의 자기 평문 경로로만 `readGitObject`에 넘긴다.
- **바꾸지 않는 것:** 파일 형식 v1, `normalizeRelPath`, 이름 암호화, 내용의 AAD, `crypto` 패키지, `runArgs`의 `/repo` 읽기 전용.
- **판 올림:** 작업 공간 확장 번들(`ext-workspace`, `ext-protocol`, `sync`의 `src`)을 바꾸는 PR은 `packages/ext-workspace/package.json`의 버전을 올린다(지금 0.3.39).
- **문구:** 사용자 문구는 한국어, 코드·주석은 영어다.
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm -r --workspace-concurrency=1 test`, 바꾼 패키지의 VSIX 패키징 뒤 `node scripts/check-dev-hooks.mjs`. `sbuild-workspace`를 바꾸면 `node scripts/test-linux.mjs`. 숫자를 PR 본문에 적는다.

## Review Focus

1. **스테이징 뒤 자동 저장이 이어짐:** 사용자가 + 를 누른 직후에도 입력이 이어져 1초 자동 저장이 반영된다. 사람은 옛 암호문이 아니라 디스크의 최신 암호문이 스테이징되고, 반쯤 쓴 파일이 스테이징되지 않기를 기대한다.
   - → Task 6 `stage settles every path before one host call and never sends an unsettled one`
2. **호스트에서 동시에 스테이징:** 사용자가 호스트 터미널에서 다른 파일을 `git add`한 직후 컨테이너 창에서 커밋한다. 사람은 보지 못한 파일이 커밋되지 않기를 기대한다.
   - → Task 3 `commit refuses with changed when the index gained a path the container did not show`
3. **이름 바꿈 짝을 스테이징하는데 한쪽이 거절됨:** 짝의 새 파일이 그사이 지워졌다. 사람은 옛 경로의 지움만 스테이징되는 반쪽 상태가 아니기를 기대한다.
   - → Task 3 `a group with one refused path is refused whole`
4. **세션이 커밋 도중에 끝남:** 편집 종료가 커밋 대기 중에 온다. 사람은 새 세션에 옛 결과가 보이지 않고, 이미 돈 커밋은 호스트가 알리기를 기대한다.
   - → Task 6 `clear during a commit drops the answer and shows nothing for the old session`
5. **같은 파일이 두 묶음에 있을 때의 메뉴:** `MM` 파일의 "스테이징된 변경" 항목에서 "스테이징 풀기"를, "변경" 항목에서 "스테이징"을 누른다. 사람은 누른 항목의 묶음대로 되기를 기대한다(파일 URI로 부른 명령은 `{ group }`).
   - → Task 6 `commandTargets keeps each selected resource's group`

## File Structure

| 경로 | 책임 | 작업 |
|---|---|---|
| `docs/superpowers/reports/<측정일>-m11-spikes.md`(새) | 스파이크 결과 | 1 |
| `packages/ext-protocol/src/git.ts`, `test/git.test.ts` | 항목 모양, 요약값, 세 명령의 형식과 검사, 요약의 `staged` | 2 |
| `packages/ext-ui/src/git-status.ts`, `src/host-git.ts`(`allowedObjectIds`), `test/git-status.test.ts`, `test/host-git.test.ts` | `XY`와 `hI`, 읽을 수 있는 인덱스 blob | 2 |
| `packages/ext-ui/src/host-git.ts`, `src/git-loop.ts`, `src/container-window.ts`, `src/extension.ts`, `src/prompt-ids.ts`, `package.json`(명령 셋 `when: false`), `test/host-git-write.test.ts`(새), `test/git-loop.test.ts` | 호스트 쓰기, 판단, 등록, 알림 | 3 |
| `packages/ext-protocol/src/git.ts`·`test/git.test.ts`(`change` 없앰), `packages/ext-ui/src/git-status.ts`, `packages/ext-workspace/src/git-model.ts`, `src/change-pairs.ts`, `src/git-scm-rules.ts`, `src/git-scm.ts`, `test/git-model.test.ts`, `test/git-scm-rules.test.ts`, `test/change-pairs.test.ts` | 묶음 넷, 열기, quick diff, "변경"의 짝 | 4 |
| `packages/ext-workspace/src/change-pairs.ts`, `src/pair-reads.ts`, `src/git-model.ts`, 그 시험 | 스테이징된 묶음의 짝 | 5 |
| `packages/ext-workspace/src/git-write.ts`(새), `src/git-model.ts`(`commitView`), `src/git-scm.ts`, `src/git-scm-rules.ts`, `src/extension.ts`, `src/session.ts`, `package.json`(명령, 메뉴), `test/git-write.test.ts`(새) | 스테이징·풀기·커밋 흐름, 메뉴, 메시지 칸 | 6 |
| `packages/ext-ui/src/dev-queue.ts`, `src/dev-harness.ts`, `test/dev-queue.test.ts`, `scripts/e2e/m11/`(새), `scripts/e2e/README.md` | 실측 하네스 | 7 |
| `docs/superpowers/reports/<측정일>-m11-e2e.md`(새), `docs/extension.md`, `docs/operations/plaintext-locations.md`, `AGENTS.md`, README 둘, 로드맵, 설계 | 실측과 문서 | 3, 4, 6, 8 |

---

### Task 1: 스파이크 S1–S3와 보고서

근거: 설계 7.1, 5.12. 버리는 코드다. 스파이크 코드는 세션의 scratchpad에 두고 커밋하지 않는다. 커밋하는 것은 보고서, 이 계획의 "계획에서 정한 값", 설계 7.1 끝의 `**[M11 스파이크]**` 문단뿐이다.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m11-spikes.md`
- Modify: 이 계획의 "계획에서 정한 값"(경로 상한, 짝 상한, 바뀐 명령 인자), 설계 7.1

**Interfaces:**
- Produces: 상태 `XY`·`hI`의 실제 모양(Task 2), 쓰기 명령의 인자와 원자성(Task 3), 경로 상한과 메뉴 인자 모양(Task 3·6), 메시지 칸 유지 여부(Task 6), 스테이징된 짝 상한(Task 5)

- [ ] **Step 1: S1 호스트 git(Node, 편집기 없음).** scratchpad의 평문 저장소에서, `host-git.ts`의 `guardArgs`·`scrubbedGitEnv`와 같은 막음으로 `execFile('git', …)`을 부르는 Node 스크립트를 쓴다. 설계 7.1 S1의 항목을 git 2.56에서 모두 재고 표로 적는다: `XY` 모양과 `hI`, `status.renames=copies`에서 `2` 레코드, `add`·`restore --staged`·`rm --cached -f`의 `--pathspec-from-file=- --pathspec-file-nul` 원자성(없는 경로 하나를 섞어 인덱스 파일 SHA-256이 그대로인지), 풀기 뒤 작업 트리 파일의 바이트·`mtimeMs`, `core.autocrlf=true`에서 NUL이 든 파일의 스테이징 blob과 파일 바이트, `commit --no-verify -F -`의 메시지(UTF-8, CRLF, `#` 줄, 끝 공백)와 `wmic`나 `Get-CimInstance Win32_Process`로 본 git 명령줄에 메시지가 없음, 병합 중 `--no-edit --cleanup=strip`의 부모 둘과 `# Conflicts:` 없음, 충돌이 남은 병합의 `commit` 실패와 그대로인 인덱스, 표식 훅(`.git/hooks/pre-commit`·`commit-msg`·`post-commit`), `core.editor`·`gpg.program`·`diff.external`·textconv 표식이 돌지 않음, `diff-index --cached --ignore-submodules=none`이 하위 모듈 안의 git을 돌리지 않음(하위 모듈의 `.git/hooks`·fsmonitor 표식), `git var GIT_AUTHOR_IDENT`의 종료 코드(빈 `user.name`, `user.useConfigOnly=true`에 이메일 없음, 둘 다 있음. 이메일만 없을 때는 호스트 이름 짐작이라 기계마다 다르므로 참고로만 적는다), 잡힌 `index.lock`에서 30초 안의 0이 아닌 종료.
  - 같은 스크립트를 git 2.41 컨테이너(M9 Task 1 S1처럼 `--label project=SchrodingerBuild`)에서 `--pathspec-from-file`이 붙은 세 명령과 `diff-index` 줄만 다시 돌린다.
  - 멈춤(설계 5.12 첫·둘째·셋째·넷째 항목): 스테이징 blob ≠ 파일 바이트(사용자 속성 파일 때문이 아닌 것), 표식이 돎, 인덱스가 일부만 바뀜, 풀기가 작업 트리를 바꿈, 병합 커밋의 부모가 둘이 아님, `diff-index`가 표식을 부름.
- [ ] **Step 2: S2 편집기.** M10 Task 1 S2처럼 `onprem.mjs up`, `m3b.mjs bare`·`clone-from`으로 클론을 만들고, `sbuild-workspace`를 `build:dev`로 만들되 커밋하지 않는 `dev-layer2.ts` 명령과 스파이크용 소스 제어 공급자 하나를 더한다(메시지 칸 보임, `acceptInputCommand`, 같은 `resourceUri`를 두 묶음에, 인라인 단추와 오른쪽 클릭 메뉴). Cursor 3.31.15와 VS Code 1.150.0 각각에서:
  - 메시지 칸에 canary(여러 줄)를 쓰고 Ctrl+Enter가 명령을 부르는지, 칸을 비운 뒤와 편집기를 닫은 뒤 `secretScan`(작업 공간·전역 `state.vscdb`와 `.backup`·`-wal`, 로그, `Backups`, `%TEMP%`)으로 canary가 남는 곳.
  - 두 묶음의 같은 파일이 둘 다 보이는지, quick diff 원본에 인덱스 판 `sbuild-git:` 문서를 줄 때 여백이 그려지는지.
  - 여러 항목을 고르고 메뉴를 부를 때 명령이 받는 인자(개수, 각 인자가 우리 자원 상태 객체인지와 그 `contextValue`).
  - 컨테이너 → UI 명령에 경로 1만 개(각 120자)의 묶음 인자를 넘겨 걸린 시간과 성공 여부. 실패하면 지나는 크기를 반으로 줄여 찾는다.
  - 멈춤(설계 5.12 다섯째): 메시지 칸의 canary가 상태 DB와 그 `.backup`·`-wal` 밖에 남고, `showInputBox`에 쓴 canary도 어딘가에 남는다. `showInputBox`만 남지 않으면 그쪽으로 바꾸고 설계 4장에 적는다.
- [ ] **Step 3: S3 스테이징된 짝의 읽기 시간.** 같은 창에서 커밋하지 않는 `dev-layer2.ts` 명령으로, 지운 HEAD blob 256개와 스테이징한 새 파일의 인덱스 blob 1024개(각 10 KiB)를 `MAX_READ_OBJECTS`개씩 한 번에 한 호출로 읽고 `pair-reads.ts`의 `readBlobFeatures`로 특징을 만든다. 끝까지의 시간과, 그동안 하네스가 잰 `WS.ping` 왕복의 가장 긴 값을 적는다.
  - 멈춤(설계 5.12 여섯째): 왕복이 `PING_TIMEOUT_MS`(20초)를 넘는다.
- [ ] **Step 4: 보고서와 값.** 보고서(조건, 결과, 멈춤 조건 판단, 정리)를 쓰고 "계획에서 정한 값"과 설계 7.1을 고친다. 편집기는 한 번에 하나, 격리 프로필로만 띄웠다가 `gpgconf --kill all`(측정 전에 없던 경우), `m3b.mjs cleanup`, `onprem.mjs down`으로 지운다. 띄운 컨테이너와 2.41 이미지는 `project=SchrodingerBuild` 라벨로 골라 지운다.
- [ ] **Step 5: 커밋과 PR.** `docs(report): M11 Task 1 스파이크 S1–S3`.

---

### Task 2: 명령 형식과 호스트 상태의 인덱스

근거: 설계 5.2, 5.4. 컨테이너 모델은 이 작업에서 바꾸지 않는다(`change`가 남아 있어 그대로 돈다).

**Files:**
- Modify: `packages/ext-protocol/src/git.ts`, `src/index.ts`(내보내기)
- Modify: `packages/ext-ui/src/git-status.ts`(`parsePorcelainV2`), `src/host-git.ts`(`allowedObjectIds`)
- Modify: `packages/ext-workspace/package.json`(판 0.3.40)
- Test: `packages/ext-protocol/test/git.test.ts`, `packages/ext-ui/test/git-status.test.ts`, `packages/ext-ui/test/host-git.test.ts`

**Interfaces:**
- Produces (`@sbuild/ext-protocol`):
  - `type StagedChange = 'added' | 'modified' | 'deleted'`, `type UnstagedChange = 'added' | 'modified' | 'deleted'`
  - `type FileMode = '100644' | '100755'`
  - `GitEntry`의 `changed`: `{ kind: 'changed'; path: string; change: 'modified' | 'added' | 'deleted'; head?: string; headMode?: FileMode; index?: string; indexMode?: FileMode; staged?: StagedChange; unstaged?: UnstagedChange }`(`change`는 Task 4가 없앤다)
  - `interface StagedRow { path: string; staged: StagedChange; head?: string; headMode?: FileMode; index?: string; indexMode?: FileMode }`
  - `stagedRowsOf(entries: readonly GitEntry[]): StagedRow[]`(`staged`가 있는 `changed`만), `stagedDigest(rows: readonly StagedRow[]): string`(64자 hex)
  - `UI_GIT.stage`, `UI_GIT.unstage`, `UI_GIT.commit`(이름은 "계획에서 정한 값")
  - `interface PathGroupsArgs { groups: string[][] }`, `MAX_WRITE_PATHS = 10_000`, `parsePathGroupsArgs(raw: unknown): PathGroupsArgs | undefined`
  - `type StageResult = { ok: true; staged: number; failed: number; refused: number } | { ok: false; reason: 'no-session' | 'bad-args' | 'busy' | 'operation' | 'failed' }`, `UnstageResult`(같은 꼴, `staged` 대신 `unstaged`)
  - `interface CommitArgs { message: string; digest: string }`, `MAX_COMMIT_MESSAGE_BYTES = 65_536`, `parseCommitArgs(raw: unknown): CommitArgs | undefined`
  - `type CommitRefusal = 'no-session' | 'bad-args' | 'busy' | 'too-many' | 'operation' | 'conflicts' | 'hidden' | 'nothing-staged' | 'changed' | 'no-identity' | 'signing' | 'failed'`, `type CommitResult = { ok: true; commit: string; detached: boolean } | { ok: false; reason: CommitRefusal }`
  - `GitSummary.staged: number`(스테이징된 묶음의 항목 수. Task 4가 채우고, 그때까지 0)
- Produces (`sbuild-ui`): `allowedObjectIds(state)`가 `changed`의 `index`도 담는다.

- [ ] **Step 1: 실패하는 시험(`ext-protocol`).** `test/git.test.ts`에 더한다. 이 작업에서 `change`는 그대로 필수이고, 새 필드(`index`, `staged`, `unstaged`, 두 모드) 가운데 하나라도 있으면 아래 표로 검사한다(컨테이너 시험의 `{ change, head }` 항목이 그대로 통과해야 한다. Task 4가 `change`를 없애며 엄격하게 한다).
  - `an entry with only change and head still parses`
  - `changed entries accept only the documented head/index/staged/unstaged combinations`: 표 하나로 받는 조합(`staged: added`+`index`만, `modified`+둘, `deleted`+`head`만, `staged` 없음+`head === index`, 추가 예정 `unstaged: added`+둘 다 없음, `unstaged: modified·deleted`+`index`)과 거부 조합(`index`가 있는데 `staged`·`unstaged` 둘 다 없음, `staged: added`+`head`, `staged` 없음+`head !== index`, `staged` 없음+두 모드가 다름, `head` 없이 `headMode`, `index` 있는데 `indexMode` 없음, 모드 `120000`, `unstaged: deleted`+`index` 없음, 0으로 된 ID)을 `parseGitState`로 견준다.
  - `stagedDigest ignores row order and changes when one field changes`: 같은 행 셋을 섞어도 같은 값, `path`·`staged`·`head`·`headMode`·`index`·`indexMode` 하나만 바꿔도 다른 값(실행 비트만 바뀐 행 포함), 빈 목록도 64자 hex.
  - `parsePathGroupsArgs takes groups of one or two encrypted paths up to MAX_WRITE_PATHS`: 평문 이름(`src/a.txt`), 빈 묶음, 세 경로 묶음, 같은 경로 두 번(다른 묶음에도), 합 10,001은 `undefined`. 받은 값은 복사본이다.
  - `parseCommitArgs caps the message in UTF-8 bytes and refuses NUL`: 한글 21,846자(65,538바이트)는 거부, 21,845자(65,535바이트)는 받음, `\0`은 거부, `digest`는 64자 소문자 hex만.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter @sbuild/ext-protocol test test/git.test.ts` → FAIL(없는 내보내기).
- [ ] **Step 3: 구현.** 위 Interfaces를 `git.ts`에 둔다. 검사는 지금 검사와 같이 자기 필드만 읽고 던지지 않는다. `GitSummary.staged`가 생기므로 `packages/ext-workspace/src/git-model.ts`의 `summary()`와 `emptyGitSummary()`는 `staged: 0`을 낸다. `stagedDigest`는 `node:crypto`의 `createHash('sha256')`이고 행 문자열과 순서는 "계획에서 정한 값". `ext-protocol`은 Node 내장만 쓴다(작업 공간 번들에 들어간다).
- [ ] **Step 4: 실패하는 시험(`sbuild-ui`).** `test/git-status.test.ts`에 `porcelain XY keeps the index side and the index id`: `M.`, `.M`, `MM`, `MD`, `A.`, `AM`, `AD`, `D.`, `.D`, `.A`(추가 예정, `mI`·`hI`가 0), `T.`, `.T`, 실행 비트만 바뀐 `M.`(`mH` 100644, `mI` 100755, 같은 blob), Linux 호스트에서 인덱스만 실행 비트를 바꾼 `MM`(`mI` 100755, `mW` 100644, 같은 blob. S1의 git 2.41에서 잰 모양) 레코드마다 기대하는 `head`·`headMode`·`index`·`indexMode`·`staged`·`unstaged`(그리고 지금의 `change`)를 견준다. `2` 레코드(`R.`, `RM`, `RD`, `C.`)는 설계 5.2대로 나뉜다(`R.`의 새 경로에 `unstaged`가 없다). `test/host-git.test.ts`에 `allowedObjectIds serves index blobs of changed entries`.
- [ ] **Step 5: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/git-status.test.ts test/host-git.test.ts` → FAIL.
- [ ] **Step 6: 구현.** `parsePorcelainV2`가 `xy[0]`·`xy[1]`, `mH`·`mI`, `hI`로 새 필드를 채운다(`T`는 `modified`, `Y`의 `A`는 추가 예정, 0으로 된 `hI`는 `index` 없음). 모드는 그 쪽 ID가 있고 값이 `100644`·`100755`일 때만 둔다(없는 쪽은 `000000`이다. 그대로 넣으면 검사가 상태 전체를 거부한다. 링크·하위 모듈을 빼는 지금 규칙은 그대로). `2` 레코드의 `mH`는 옛 경로, `mI`는 새 경로의 것이다. 지금의 `change` 계산은 그대로 둔다. `git-status.test.ts`의 지금 `toEqual` 기대값(새 필드가 더해지는 경우)도 같은 단계에서 고친다. `allowedObjectIds`에 `entry.index`를 더한다.
- [ ] **Step 7: 실행해 통과를 본다.** 같은 두 명령 → PASS. `pnpm typecheck`.
- [ ] **Step 8: 판 올림과 커밋.** `packages/ext-workspace/package.json` 0.3.40. `feat(ext-protocol): M11 Task 2 인덱스 쪽 상태와 쓰기 명령 형식`. PR 전 검사(Global Constraints)를 돌려 본문에 적는다.

---

### Task 3: 호스트 git 쓰기 셋

근거: 설계 5.3, 5.9, 5.13(`docs/extension.md` "호스트 git", `AGENTS.md`).

**Files:**
- Modify: `packages/ext-ui/src/host-git.ts`, `src/git-loop.ts`, `src/container-window.ts`, `src/extension.ts`, `src/prompt-ids.ts`, `package.json`(세 명령 `when: false`가 필요하면)
- Create: `packages/ext-ui/test/host-git-write.test.ts`
- Modify: `packages/ext-ui/test/git-loop.test.ts`
- Modify: `docs/extension.md`("호스트 git", "명령과 흐름"의 커밋 문장), `AGENTS.md`("지켜야 할 규칙"에 M11 한 줄)

**Interfaces:**
- Consumes: Task 2의 형식(`parsePathGroupsArgs`, `parseCommitArgs`, `stagedDigest`, `StagedRow`, 결과 타입).
- Produces (`host-git.ts`):
  - `RunOptions.timeoutMs?: number`(기본 `TIMEOUT_MS`), `writeGuardArgs(): string[]`
  - `fileKinds(ctx: GitContext, paths: readonly string[]): Promise<Map<string, 'file' | 'absent' | 'other'>>`(지금의 `regularFileOrAbsent`를 셋으로)
  - `stagePaths(ctx, paths): Promise<{ ok: boolean }>`(한 번의 `add --pathspec-from-file=- --pathspec-file-nul`, 쓰기 막음, 120초)
  - `hasHead(ctx): Promise<boolean>`(`rev-parse --verify -q HEAD^{commit}`)
  - `readOperation(ctx): Promise<GitOperation | undefined>`(`readdir(ctx.gitDir)` → `operationFrom`, 상태 읽기와 같은 판정. 읽지 못하면 `undefined`이고 쓰기는 `failed`)
  - `unstagePaths(ctx, paths, head: boolean): Promise<{ ok: boolean }>`(`restore --staged` 또는 `rm --cached -f -q`, 둘 다 `--pathspec-from-file`)
  - `readIndexChanges(ctx, head: boolean): Promise<{ conflicts: boolean; hidden: number; rows: StagedRow[] }>`(인덱스 읽기는 "계획에서 정한 값". 링크·하위 모듈·평문 이름·`.sbtmp-`는 `hidden`으로 세고 `rows`에 넣지 않는다. 행의 모드는 `diff-index`의 두 모드, `000000`은 없음)
  - `commitIdentity(ctx): Promise<boolean>`, `signingOn(ctx): Promise<boolean>`
  - `commitIndex(ctx, message: string, noEdit: boolean): Promise<{ ok: true; commit: string; detached: boolean } | { ok: false }>`
- Produces (`git-loop.ts`):
  - `acceptGroups(last: GitStateArgs, groups: string[][], kind: 'stage' | 'unstage', files?: Map<string, 'file' | 'absent' | 'other'>): { accepted: string[]; refused: number }`(순수)
  - `GitLoopDeps`에 위 git 함수들과 `notifyWrite(notice: { id: MessageId; severity: 'info' | 'warn'; text: string }): void`
  - `GitLoop.stage(raw: unknown): Promise<StageResult>`, `GitLoop.unstage(raw: unknown): Promise<UnstageResult>`, `GitLoop.commit(raw: unknown): Promise<CommitResult>`
  - `stageNotice(kind: 'stage' | 'unstage', counts): notice | undefined`, `commitNotice(result: CommitResult, files: number): notice`
- Produces (`container-window.ts`): `stageGit(raw)`, `unstageGit(raw)`, `commitGit(raw)`(세션이 없으면 `no-session`). `extension.ts`가 `UI_GIT.stage`·`unstage`·`commit`을 등록한다(던지면 `failed`).

- [ ] **Step 1: 실패하는 시험(실제 git).** `test/host-git-write.test.ts`(지금 `host-git.test.ts`의 임시 저장소 도우미를 쓴다). 각 시험은 클론 밖 빈 훅 폴더로 `openGitContext`를 연다.
  - `stagePaths is atomic: one missing untracked path stages nothing`(인덱스 파일 SHA-256 전후 같음)
  - `staged blob equals the file bytes with core.autocrlf=true`(머리말처럼 NUL이 든 바이트, 저장소 설정에 `core.autocrlf=true`)
  - `unstagePaths restores the index without touching the work tree`(파일 바이트와 `mtimeMs` 그대로), `unstagePaths before the first commit uses rm --cached`(`AM` 파일 포함)
  - `readIndexChanges lists every staged change and counts symlinks, gitlinks and plaintext names as hidden`(평문 이름 `plain.txt`를 스테이징하면 `hidden: 1`)
  - `an intent-to-add path is not a staged row and keeps the digest equal to the status state`(`git add -N` 뒤 `rows`에 없고, `parsePorcelainV2` → `stagedRowsOf` → `stagedDigest`와 `readIndexChanges` → `stagedDigest`가 같다)
  - `commitIndex takes the message from stdin and runs no hook, editor or signing program`(`pre-commit`·`commit-msg`·`post-commit` 훅, `core.editor`, `gpg.program`을 표식 스크립트로 두고, 저장소 설정 `commit.gpgSign=true`에서도 표식 0. 커밋 메시지는 `git cat-file commit HEAD`의 본문이 입력을 기본 정리한 것)
  - `commitIndex with noEdit concludes a merge with two parents and no Conflicts lines`
  - `commitIndex reports detached HEAD`, `commitIdentity is false with an empty user.name or with user.useConfigOnly and no user.email`(저장소 설정 `user.name ""`, 그리고 지금의 `host-git.test.ts`처럼 `GIT_CONFIG_GLOBAL`을 빈 파일로, `GIT_CONFIG_NOSYSTEM=1`로 두고 `user.useConfigOnly=true`. 이메일만 빼면 git이 호스트 이름으로 짐작해 성공할 수 있어 CI마다 다르다(Bugbot). 사전 측정: 두 설정 모두 2.56·2.41에서 128, 다 있으면 0), `signingOn reads commit.gpgSign as a bool`
  - `a held index.lock fails stage, unstage and commit and leaves the index`
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/host-git-write.test.ts` → FAIL.
- [ ] **Step 3: 구현(`host-git.ts`).** Interfaces대로. `runGit`에 쓰기 막음을 붙이는 쓰기 전용 도우미(`runWriteGit`)를 두고, 메시지와 경로는 `input`으로만 넘긴다. `scrubbedGitEnv`가 편집기 변수 넷을 빼고 `spawnGit`이 `GIT_EDITOR=true`를 둔다("계획에서 정한 값"). 실패는 종료 코드만 보고 오류 문장을 읽지 않는다.
- [ ] **Step 4: 실행해 통과를 본다.** 같은 명령 → PASS.
- [ ] **Step 5: 실패하는 시험(판단, 가짜 git).** `test/git-loop.test.ts`에 더한다.
  - `acceptGroups refuses plaintext names, paths not in the last state and wrong kinds`(풀기에 `staged` 없는 항목, 스테이징에 `unstaged` 없는 `changed`, 충돌 항목)
  - `a group with one refused path is refused whole`(짝의 새 경로가 `other`이면 옛 경로도 git에 가지 않는다), `an absent untracked path is refused, an absent tracked one is staged`
  - `stage, unstage and commit answer operation during rebase, cherry-pick and revert; unstage also during a merge`
  - `an operation started after the last state is refused before git writes`(마지막 상태는 `none`, 쓰기 앞의 `readOperation`은 `rebase` → git 쓰기 0번)
  - `writes are one at a time across markResolved, stage, unstage and commit`(둘째는 `busy`)
  - `commit checks in order and calls git commit only when all pass`: `too-many` → `operation` → `no-identity` → `signing` → `conflicts` → `hidden` → `nothing-staged`(작업 없음) → `changed` → 커밋. 병합이면 스테이징 없음도 커밋하고, 메시지가 공백뿐이면 `noEdit`. 작업 없음에서 공백 메시지는 `bad-args`.
  - `commit refuses with changed when the index gained a path the container did not show`
  - `notices carry counts and the short id, never the message, a path or an email`(커밋 성공·분리된 HEAD·각 실패, 스테이징의 `failed`·`refused`만), `log lines carry counts and codes only`
  - `the state is read again after every write`(`trigger`)
- [ ] **Step 6: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/git-loop.test.ts` → FAIL.
- [ ] **Step 7: 구현(`git-loop.ts`).** `#resolving`을 네 쓰기가 함께 쓰는 `#writing`으로 바꾼다. 스테이징: 인자 검사 → 작업 확인(마지막 상태) → `acceptGroups`(상태) → `fileKinds` → `acceptGroups`(파일) → `readOperation` → `stagePaths`. 풀기도 git 앞에 `readOperation`. 커밋: 설계 5.3 순서(확인 5의 `readOperation`과 인덱스 읽기가 `commitIndex` 바로 앞). `resolvedNotice`의 "병합 커밋은 호스트에서 하세요"를 "병합 커밋은 컨테이너 창이나 호스트에서 하세요"로 바꾼다. 알림 문구는 설계 5.3·5.9(`index.lock`이면 "호스트 git이 저장소를 쓰는 중이면 잠시 뒤 다시 하세요").
- [ ] **Step 8: 연결.** `container-window.ts`가 `GitLoop` 의존성에 Task 3의 git 함수와 `notifyWrite`(`ctx.prompts.message`)를 넘기고, `extension.ts`가 세 명령을 등록한다(지금 `readObjects`·`markResolved`와 같은 꼴). `prompt-ids.ts`에 알림 ID 셋.
- [ ] **Step 9: 문서.** `docs/extension.md` "호스트 git"에 쓰기 셋(막음, 받는 경로, 커밋의 확인 순서, 서명, 훅)과 "명령과 흐름"의 커밋 문장. `AGENTS.md` "지켜야 할 규칙"에 한 줄: M11 세 명령이 받는 것(암호화된 경로의 묶음, 요약값, 커밋 메시지)과 돌려주는 것(개수, 결과 코드, 커밋 ID), 메시지는 git 표준 입력으로만, 판단은 `git-loop.ts`, git은 `host-git.ts`로만.
- [ ] **Step 10: 검사와 커밋.** `pnpm typecheck`, `pnpm --filter sbuild-ui test`. `feat(ext-ui): M11 Task 3 호스트 git 쓰기 셋`. 작업 공간 번들은 바꾸지 않으므로 판을 올리지 않는다.

---

### Task 4: 컨테이너 목록 — 묶음 넷, 열기, quick diff

근거: 설계 5.5, 5.6("변경"의 짝). 스테이징된 묶음의 짝은 Task 5다(이 작업에서 스테이징된 지움과 새 파일은 따로 보인다).

**Files:**
- Modify: `packages/ext-protocol/src/git.ts`(`change` 없앰), `packages/ext-ui/src/git-status.ts`(`change` 계산 없앰)
- Modify: `packages/ext-workspace/src/git-model.ts`, `src/change-pairs.ts`, `src/git-scm-rules.ts`, `src/git-scm.ts`, `src/history-view.ts`(`renamedFrom` 쓰는 곳), `package.json`(판 0.3.41)
- Test: `packages/ext-workspace/test/git-model.test.ts`, `test/git-scm-rules.test.ts`, `test/change-pairs.test.ts`, `packages/ext-protocol/test/git.test.ts`(`change`만 있는 항목의 시험을 엄격한 표로 고치고, Task 2의 `an entry with only change and head still parses`를 지운다), 그리고 `change`를 쓰던 시험
- Modify: `docs/extension.md` "컨테이너 창: 소스 제어와 비교"

**Interfaces:**
- Consumes: Task 2의 항목 모양.
- Produces (`git-model.ts`):
  - `type ItemGroup = 'conflicts' | 'staged' | 'changes' | 'untracked'`
  - `GitItem`에 `index?: string`, `headMode?`, `indexMode?`. `change`는 그 묶음의 기준에 견준 것(`staged`: `X`, `changes`: `Y`, `renamed`)
  - `change-pairs.ts`: `GROUP_ORDER`가 `conflicts` 0, `staged` 1, `changes` 2, `untracked` 3. `withPairs`의 열쇠는 (묶음, 경로)
  - `git-scm-rules.ts`의 `commandTarget(args)`가 `group?: ItemGroup`도 돌려준다(자원 상태면 그 `contextValue`의 묶음, 아니면 둘째 인자의 `{ group }`. `confirmed`와 같은 객체에 있을 수 있다). `OPEN_ORDER = ['changes', 'staged', 'untracked', 'conflicts']`
  - `RenamedFrom = { plainRel; repoRel; base: string; percent: number }`(`head`에서 이름 바꿈)
  - `itemFor(plainRel: string, groups?: readonly ItemGroup[]): GitItem | undefined`(주어진 묶음 차례로 찾는다. 없으면 열기의 기본 차례, "계획에서 정한 값")
  - `names(oid, plainRel)`: 그 경로의 어느 항목이든(`head`·`index`·단계) 그 blob을 가리키거나, 그 경로가 옛 경로인 짝 항목의 `renamedFrom.base`이면 참(`byOldPlain`을 (묶음, 옛 경로)로)
  - `summary().staged`
- Produces (`git-scm-rules.ts`): `GIT_GROUPS`(넷), `contextValueOf`(`sbuild.staged` 등), `openPlan(item)`(설계 5.5 표. 왼쪽·오른쪽이 모두 문서일 수 있다: `{ kind: 'diff'; left?: string; leftPath: string; right: { oid?: string; path: string } | 'workspace'; title }`), `originalOf(items for a path)`(인덱스 판, 충돌은 ours, "변경"의 짝은 옛 경로 인덱스), 툴팁에 "스테이징됨"

- [ ] **Step 1: 실패하는 시험(모델).** `test/git-model.test.ts`에 더한다.
  - `an entry yields a staged item, a changes item or both`(`MM`은 두 항목, `A.`은 스테이징된 새 파일, `.A`는 변경의 새 파일, `D.`·`.D`)
  - `nothing staged shows the same list as before`(지금 시험의 상태들을 새 모양으로 옮겨 같은 묶음·항목·열기)
  - `names serves the index blob at its own path and not at another`(`object(index, 경로)`가 텍스트, 다른 경로는 `gone`)
  - `a changes-group pair keeps its old path's index blob named`(짝을 지은 뒤 옛 경로의 인덱스 blob이 `gone`이 아니다)
  - `a mode-only staged change shows as modified with the exec-bit tooltip`
  - `prune keeps head and index texts of both items of a path`
  - `itemFor with groups picks the first listed group that has the path`
  - `open from the staged row of an MM file compares HEAD with the index`(규칙 시험: `commandTarget`이 `sbuild.staged` 자원 상태에서 `staged`를 돌려줌)
  - `renamedSource returns the old path of a staged rename that was edited again`(`git-scm-rules.ts`의 순수 함수 `renamedSource(model: Pick<GitModel, 'itemFor'>, plainRel): string | undefined`: `staged`, `changes` 차례로 `change === 'renamed'`인 항목의 옛 경로. `git-scm.ts:475`의 `renamedFrom`이 이것을 부른다)
  - `summary counts staged items`
- [ ] **Step 2: 실패하는 시험(규칙).** `test/git-scm-rules.test.ts`에 `open plans follow the design table`(설계 5.5 표의 여섯 칸과 제목), `quick diff original is the index blob, none for a fully staged file`, `context values per group`.
- [ ] **Step 3: 실패하는 시험("변경"의 짝).** `test/change-pairs.test.ts`에 `changes-group candidates are index-deleted items and untracked files`와 `a pair's base is the old path's index blob`. 스테이징된 묶음의 항목은 후보가 아니다.
- [ ] **Step 4: 실행해 실패를 본다.** `pnpm --filter sbuild-workspace test test/git-model.test.ts test/git-scm-rules.test.ts test/change-pairs.test.ts` → FAIL.
- [ ] **Step 5: 구현.** `parseGitState`에서 `change`를 없애고, `changed`에 `staged`나 `unstaged`가 없으면 거부한다(Task 2의 표 그대로, 시험 `an entry without staged or unstaged is refused`). `toItem`이 한 상태 항목에서 항목을 0–2개 낸다. `byPlain`을 (묶음, 경로) 열쇠로 바꾸고 `itemFor`·`names`·`prune`·`withPairs`가 묶음을 받는다. `decryptEntries`는 스테이징된 항목 가운데 이름을 풀지 못했거나 경로가 겹친 수를 따로 센다(`stagedHidden`, Task 6이 쓴다). `GitEntry.change`와 `git-status.ts`의 그 계산을 없앤다.
- [ ] **Step 6: 화면(`git-scm.ts`).** 묶음 넷을 만들고, `toState`가 묶음별 `contextValue`와 툴팁을 쓰고, 항목의 `command.arguments`에 `{ group }`을 더한다. `open`은 `commandTarget`의 `group`이 있으면 그 묶음, 없으면 `OPEN_ORDER`로 `itemFor`한다(지금 `git-scm.ts:348`은 묶음 없이 찾아 `MM` 파일의 스테이징 항목에서 변경 비교를 연다). 기록의 `renamedFrom`(`git-scm.ts:475`)은 `renamedSource`를 부른다(스테이징한 이름 바꿈 뒤에 고친 파일). quick diff는 `originalOf`. 열기는 새 `openPlan`(두 문서 비교 포함). 지운 항목의 줄 긋기는 두 묶음 모두.
- [ ] **Step 7: 실행해 통과를 본다.** `pnpm --filter @sbuild/ext-protocol test`, `pnpm --filter sbuild-workspace test`, `pnpm --filter sbuild-ui test`, `pnpm typecheck`.
- [ ] **Step 8: 문서, 판, 커밋.** `docs/extension.md` "컨테이너 창: 소스 제어와 비교"의 묶음, 열기, quick diff, 이름 바꿈(변경 묶음의 기준이 인덱스). 판 0.3.41. `feat(ext-workspace): M11 Task 4 스테이징된 변경과 변경 두 묶음`.

---

### Task 5: 스테이징된 묶음의 짝

근거: 설계 5.6.

**Files:**
- Modify: `packages/ext-workspace/src/change-pairs.ts`, `src/pair-reads.ts`(필요하면), `src/git-model.ts`, `src/git-scm-rules.ts`, `package.json`(판 0.3.42)
- Test: `packages/ext-workspace/test/change-pairs.test.ts`, `test/git-model.test.ts`, `test/git-scm-rules.test.ts`
- Modify: `docs/extension.md`(이름 바꿈 문단)

**Interfaces:**
- Consumes: Task 4의 `ItemGroup`, `RenamedFrom.base`, `withPairs`.
- Produces: `stagedCandidates(items, unseen): ChangeCandidates | undefined`(지운 쪽 `staged: deleted`의 HEAD blob, 새 쪽 `staged: added`의 인덱스 blob), `startChangePairing`이 새 쪽을 blob으로 읽는 길(`readBlobFeatures`, 그 새 경로), 스테이징된 짝 항목(`group: 'staged'`, `change: 'renamed'`, `index`, `renamedFrom.base` = HEAD blob)

- [ ] **Step 1: 실패하는 시험.**
  - `test/change-pairs.test.ts`: `staged candidates read both sides as blobs at their own paths`(새 쪽 인덱스 blob이 새 경로로만 `readGitObject`에 간다), `reads go in state order, the staged group first`
  - `test/git-model.test.ts`: `a staged rename shows as one staged item and its open plan compares HEAD old path with the index new path`, `pairs are made only within a group`(지움만 스테이징하면 두 묶음에 따로), `staged and changes pairs share the read line and keep separate caps`, `a staged pair's names gate serves HEAD at the old path and the index at the new path only`
  - `test/git-scm-rules.test.ts`: 스테이징된 짝의 제목과 quick diff(없음)
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-workspace test test/change-pairs.test.ts test/git-model.test.ts test/git-scm-rules.test.ts` → FAIL.
- [ ] **Step 3: 구현.** `apply`가 두 묶음의 후보로 짝짓기 하나를 돌리고(읽기 줄 하나, 스테이징된 묶음 먼저), 상한은 묶음마다 "계획에서 정한 값"이다. 기다림(1초), 온전한 화면, 알림, 키가 오면 다시 짝짓기는 M10 그대로 두 묶음에 건다.
- [ ] **Step 4: 실행해 통과를 본다.** `pnpm --filter sbuild-workspace test`, `pnpm typecheck`.
- [ ] **Step 5: 문서, 판, 커밋.** `docs/extension.md` 이름 바꿈 문단(묶음마다, 같은 묶음 안에서만). 판 0.3.42. `feat(ext-workspace): M11 Task 5 스테이징된 묶음의 이름 바꿈 짝`.

---

### Task 6: 컨테이너의 스테이징·풀기·커밋과 메시지 칸

근거: 설계 5.7, 5.8, 5.9.

**Files:**
- Create: `packages/ext-workspace/src/git-write.ts`, `test/git-write.test.ts`
- Modify: `packages/ext-workspace/src/git-model.ts`(`commitView`), `src/git-scm.ts`, `src/git-scm-rules.ts`(명령 대상, 문구), `src/extension.ts`(`GitHost`의 세 호출), `src/session.ts`(`GitWriter`를 만들고 `WS.stop`에서 비움), `package.json`(명령, 메뉴, 판 0.3.43)
- Modify: `docs/extension.md`, `docs/operations/plaintext-locations.md`(메시지 칸 줄, S2 보고서의 값)

**Interfaces:**
- Consumes: Task 2의 형식과 `stagedDigest`, Task 3의 결과 코드, Task 4·5의 항목.
- Produces:
  - `GitHost`에 `stage(groups: string[][]): Promise<StageResult>`, `unstage(groups: string[][]): Promise<UnstageResult>`, `commit(args: CommitArgs): Promise<CommitResult>`(`hostCall`, `GIT_WRITE_TIMEOUT_MS`)
  - `GitModel.commitView(): { available: boolean; seq: number; operation: GitOperation; truncated: boolean; conflicts: number; stagedRows: readonly StagedRow[]; stagedHidden: number }`. 모두 보인 상태(`shownSeq`)의 값이다: `show`가 그 상태 항목의 `stagedRowsOf`와 Task 4의 `stagedHidden`을 함께 둔다. 짝짓기 중인 새 상태의 값을 쓰지 않는다(설계 5.8)
  - `type WriteTarget = { plainRel: string; group: ItemGroup }`
  - `type StageOutcome = { staged: number; failed: number; refused: number; unsettled: number; unsaved: number } | { error: 'no-session' | 'busy' | 'operation' | 'failed' }`, `UnstageOutcome`(`unstaged`, `failed`, `refused`)
  - `type CommitOutcome = { result: 'committed'; commit: string; detached: boolean } | { result: CommitRefusal | 'empty-message' | 'unreadable-staged' | 'no-session' }`
  - `class GitWriter { constructor(model: () => GitModel | undefined, engine: Pick<EngineLike, 'settlePath'>, host: GitHost); stage(targets: readonly WriteTarget[], save: (plainRel: string) => Promise<boolean>): Promise<StageOutcome>; unstage(targets: readonly WriteTarget[]): Promise<UnstageOutcome>; commit(message: string): Promise<CommitOutcome>; clear(): void }`
  - `commandTargets(args: readonly unknown[], fallback: readonly ItemGroup[]): Array<{ plainRel: string; groups: readonly ItemGroup[] }>`(`git-scm-rules.ts`. 인자마다 본다: 자원 상태는 자기 `contextValue`의 묶음 하나, `file:` URI는 마지막 인자 `{ group }`의 묶음 하나, 없으면 `fallback`(명령의 기본 묶음, "계획에서 정한 값"). 배열 인자는 한 겹 편다. 실제 모양은 S2가 잰 것을 시험에 넣는다). `GitWriter`는 `model.itemFor(plainRel, groups)`로 `WriteTarget`을 만든다
  - `commandGroup(args: readonly unknown[]): ItemGroup | undefined`(묶음 머리 메뉴의 인자 `{ id }`)
  - 명령 반환값: 스테이징·풀기는 개수나 `{ error }`, 커밋은 `CommitOutcome`(평문 없음)
- [ ] **Step 1: 실패하는 시험.** `test/git-write.test.ts`(가짜 엔진과 호스트):
  - `stage settles every path before one host call and never sends an unsettled one`(`unsettled`, 저장 실패는 `unsaved`, 짝은 두 경로 한 묶음이고 한쪽이 빠지면 짝을 보내지 않음, 호스트에는 `repoRel`만)
  - `a deleted file is settled when settlePath answers absent, without deleteWorkspace`(고친 파일은 `file`만, 지운 파일은 `absent`만 확인된 것으로 본다. `deleteWorkspace`를 넘기면 작업 공간 파일을 지운다)
  - `a rename pair is settled when its old path is absent and its new path is a file`(짝 항목은 `change: 'renamed'` 하나지만 경로마다 기대가 다르다. Bugbot)
  - `unstage sends groups without saving or settling`
  - `operation other refuses stage and commit without calling the host; merge refuses unstage`
  - `commit refuses locally: empty message (not in a merge), unreadable staged entries, truncated, conflicts`
  - `commit sends the digest of the shown staged rows and the message`, `an empty message in a merge is sent as empty`
  - `clear during a commit drops the answer and shows nothing for the old session`, `one write at a time in the container (busy)`
  - `commandTargets keeps each selected resource's group`, `a file URI without a group unstages the staged item of an MM file`(`git-scm-rules` 시험에)
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-workspace test test/git-write.test.ts test/git-scm-rules.test.ts` → FAIL.
- [ ] **Step 3: 구현(`git-write.ts`, `git-model.ts`의 `commitView`, `extension.ts`의 `GitHost`).** 확인은 `engine.settlePath({ plainRel, repoRel })`(`deleteWorkspace` 없음)이고, 경로마다 기대가 있다: 지움 항목과 짝의 옛 경로(`renamedFrom`)는 `absent`, 그 밖(짝의 새 경로 포함)은 `file`일 때만 보낸다. 결과 읽기는 지금 `readMarkResult`처럼 자기 필드만 보고 모르는 답은 `failed`. 세대 번호로 `clear` 뒤의 답을 버린다.
- [ ] **Step 4: 화면(`git-scm.ts`, `package.json`).** 명령 다섯을 등록한다(던지면 실패 값). 저장은 지금 `markResolved`처럼 열린 편집기의 `document.save()`이고, 거짓이면 그 경로는 `unsaved`. 메시지 칸을 보이고(`available`이고 작업이 `none`·`merge`일 때), 안내 문구(설계 5.8), `acceptInputCommand`와 제목줄 커밋 단추(`$(check)`). 성공하면 `inputBox.value = ''`. 코드가 칸에 글을 넣지 않는다. 메뉴: `scm/resourceState/context`의 인라인 `+`(`sbuild.change`·`sbuild.untracked`)와 `−`(`sbuild.staged`, `sbuild.git.operation != merge`), `scm/resourceGroup/context`의 "모두 스테이징"(`changes`·`untracked`)과 "모두 풀기"(`staged`). `sbuild.git.operation` 컨텍스트 키를 상태가 바뀔 때 둔다. 결과 알림은 설계 5.7·5.8 문구(한 파일이면 평문 경로, 이 창에만). 하네스용: `sbuild.git.commit`의 첫 인자 `{ message }`.
- [ ] **Step 5: 실행해 통과를 본다.** `pnpm --filter sbuild-workspace test`, `pnpm typecheck`, `pnpm --filter sbuild-ui package` 뒤 `node scripts/check-dev-hooks.mjs`, `node scripts/test-linux.mjs`.
- [ ] **Step 6: 문서, 판, 커밋.** `docs/extension.md`(스테이징과 커밋, 메뉴, 알림, 명령 표, 메시지 칸이 상태 DB에 남음), `plaintext-locations.md`(메시지 칸 줄, S2 보고서의 값). 판 0.3.43. `feat(ext-workspace): M11 Task 6 컨테이너 창의 스테이징과 커밋`.

---

### Task 7: 실측 하네스

근거: 설계 7.2.

**Files:**
- Modify: `packages/ext-ui/src/dev-queue.ts`, `src/dev-harness.ts`, `test/dev-queue.test.ts`
- Create: `scripts/e2e/m11/queue-01-a-c1-c5.json`, `queue-02-a-c6-c7.json`, `queue-03-b-c8.json`, `queue-04-c-c4.json`(이름은 클론과 C 번호. 클론 b는 커밋이 없는 새 클론, 클론 c는 01의 push 뒤 만든 클론)
- Modify: `scripts/e2e/README.md`("M11 스테이징·커밋 실측", M4·M10 큐 표의 두 줄), `scripts/e2e/m4/queue-01-a-e1-e2.json`, `scripts/e2e/m10/queue-03-a-r7-r9.json`(C12, 아래 Step 3)

**Interfaces:**
- Consumes: Task 6의 명령과 반환값, Task 2의 `GitSummary.staged`와 `UI_GIT` 셋, Task 3의 결과 코드.
- Produces(큐 단계. 지금 단계의 꼴과 검사 방식을 따른다):
  - `GIT_SUMMARY_FIELDS`에 `staged`. `GIT_OPEN_SIDES`에 `index`(`sbuild.git.open`을 둘째 인자 `{ group: 'staged' }`로 불러 스테이징된 항목을 열고, 오른쪽 인덱스 판 문서의 `sha256`을 본다). `gitQuickDiff`는 그대로(원본이 인덱스 판이 된 것을 `sha256`으로 본다).
  - `gitStage`·`gitUnstage`: `{ paths: string[](평문 상대 경로 1–32개); group?: 'changes' | 'untracked' | 'staged'; expect: { staged | unstaged; failed; refused; unsettled?; unsaved? } | { error } ; timeoutMs }` → 컨테이너 명령을 `file:` URI 여럿과 끝의 `{ group }`으로 부른다(여러 항목 고르기, C3).
  - `gitStageAll`·`gitUnstageAll`: `{ group; expect; timeoutMs }` → 묶음 인자 `{ id: group }`.
  - `gitCommit`: `{ message?: string(4096자 이하); canary?: true; expect: CommitOutcome['result']; detached?: boolean; timeoutMs }`. `canary`면 메시지가 `M11 <m11CanaryMessage>`이고 `message`와 함께 쓸 수 없다. 메시지 원문은 로그에 쓰지 않는다.
  - `uiGitCall`(C7 `changed`, C11): `{ command: 'stage' | 'commit'; pick: 'plain' | 'clean' | 'staged'; expect: { staged?; refused?; reason? } }` → 하네스가 `UI_GIT.stage`·`UI_GIT.commit`을 직접 부른다. `plain`은 평문 이름 `plain.txt`, `clean`은 호스트 `git ls-files -z`의 첫 경로(바뀌지 않아 마지막 상태에 없다), `staged`는 커밋을 0 64자 요약값과 메시지 `M11 stale`로 부른다(`changed`). 경합 자체는 Task 3 시험이 잰다.
  - `hostIndex`: `{ staged: number; sameBytes?: true }` → 호스트 `git diff --cached --name-only -z`의 개수, `sameBytes`면 스테이징된 경로마다 `git cat-file blob :<경로>`와 클론 파일 바이트가 같은지(평문 없이 잰다).
  - `hostHead`: `{ parents: 1 | 2; messageCanary?: true; encryptedTree?: true }` → `git cat-file commit HEAD`의 부모 수, 메시지에 `m11CanaryMessage`가 있는지, `git ls-tree -r --name-only HEAD`의 모든 이름 조각이 `isEncryptedName`인지.
  - `lockIndex`·`unlockIndex`: 클론의 `index.lock`을 배타적으로 만들고, 자기가 만든 것만 지운다(C11).
  - `plantCommit`·`unplantCommit`: 클론 훅 폴더의 `pre-commit`·`prepare-commit-msg`·`commit-msg`·`post-commit`과 저장소 설정 `core.editor`·`gpg.program`에 표식 스크립트를 둔다. `plantHost`처럼 이미 있으면 거절하고, 걷기는 자기 서명이 있는 것만. `markerCheck`가 그 표식을 센다(C9).
  - `SCAN_VALUES`에 `m11CanaryMessage`(`sha256(m4Seed + ':m11-message')` hex, 내용 바늘).
  - `HOST_GIT_COMMANDS`에 필요한 것(`restore`, `diff`가 필요하면). 작성자 없음은 `config --local user.name ""`(S1이 `no-identity`를 확인한 방법), 서명은 `config --local commit.gpgSign true`, 둘 다 같은 큐에서 `--unset`. **[M11 Task 7 구현]** `--unset`은 드라이버의 클론 설정(`user.name sbuild-e2e`, `commit.gpgsign false`, 키는 대소문자를 가리지 않는다)까지 지워 뒤의 커밋이 전역 이름과 서명을 쓰므로, 드라이버 값으로 되돌린다(Grok 검토).
- [ ] **Step 1: 실패하는 시험.** `test/dev-queue.test.ts`에 새 단계마다 검사(모르는 키, 빈 `paths`와 33개, `canary`와 `message`를 함께, `expect` 모양)와 실행(가짜 명령이 받은 인자, 로그에 메시지·평문 경로·canary가 없음, `unlockIndex`가 남의 `index.lock`을 지우지 않음, `unplantCommit`이 서명 없는 훅을 지우지 않음).
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/dev-queue.test.ts` → FAIL.
- [ ] **Step 3: 구현과 큐.** 단계와 `README`의 "M11 스테이징·커밋 실측" 절(준비, 큐, 멈췄을 때 걷기: `unplantCommit`, `unlockIndex`, `config --unset`(심은 `core.editor`·`gpg.program`만. 작성자와 서명은 드라이버 값으로 되돌린다, Task 7 구현), 클론의 평문 이름 파일). 큐 넷, 모두 `{{m4Seed}}`와 `{{m4Fixture}}`:
  - `queue-01-a-c1-c5.json`(클론 a): C1, C2, C3, `plantCommit` → C4 커밋 → `markerCheck` → `unplantCommit`(C9), `hostGit push`, C5.
  - `queue-02-a-c6-c7.json`(클론 a): C6(M4 큐 03의 갈래로 병합 충돌 → `gitAction markResolved` → 빈 메시지 커밋 → `hostHead parents 2`), C7(rebase 중, 스테이징 없음, `uiGitCall staged`, 평문 이름 파일을 호스트에서 만들어 `hostGit add` → `hidden` → 걷기, 작성자 없음, 서명), C11, C10 `secretScan`(커밋 메시지 canary가 클론의 `.git` 밖에 없음). 메시지 칸의 글이 남는 곳은 S2가 같은 편집기·같은 API(`inputBox.value`)로 잰다. 하네스는 제품의 메시지 칸에 글을 넣지 못하므로(UI 쪽에서 닿지 않고, 명령으로 부른 `scm.acceptInput`은 칸을 받지 않는다) C10은 그 줄을 S2로 갈음하고 보고서에 적는다(Bugbot).
  - `queue-03-b-c8.json`(커밋 없는 클론 b): C8, C10.
  - `queue-04-c-c4.json`(push 뒤 `clone-from`으로 만든 클론 c): C4의 다른 클론 확인(`containerCheck`로 작업 공간 파일의 `sha256`).
  - C12는 지난 큐(`scripts/e2e/m4`, `m9`, `m10`)를 다시 돌린다. 호스트가 스테이징한 뒤 커밋 전의 단계는 M11 뒤 "스테이징된 변경"을 보므로 고친다(Bugbot, Grok): M4 `queue-01-a-e1-e2` 단계 22(`add -A` 뒤 `changes 7` → `staged 7, changes 0`, 나머지 필드 그대로), 같은 큐 단계 31·32(`openFile src/main.txt`와 `quickDiffServed 1`. 다 스테이징된 파일은 quick diff 원본이 없으므로 단계 19와 20 사이, `add -A` 앞으로 옮긴다), M10 `queue-03-a-r7-r9` 단계 3(드라이버의 `git mv` 뒤 `changes 2` → `staged 2, changes 0`, 나머지 필드와 `holdMs` 그대로. 옮긴 암호문은 새 경로에서 풀리지 않아 짝이 없다). `scripts/e2e/README.md`의 두 큐 줄(M4 "`changes 7, untracked 1`", M10 R7 "`changes 2`")도 고친다. 그 밖의 단계는 커밋·병합·rebase를 마친 뒤의 0이라 그대로다. `dev-queue.test.ts`에 지난 큐에서 호스트의 `add`·`rm` 뒤 커밋 전 `gitSummary`가 `staged`를 적었는지 보는 시험을 둔다.
- [ ] **Step 4: 실행해 통과를 본다.** `pnpm --filter sbuild-ui test`, `node --test scripts/e2e/*.test.mjs`, `pnpm --filter sbuild-ui package:dev`.
- [ ] **Step 5: 커밋.** `feat(e2e): M11 Task 7 실측 하네스`.

---

### Task 8: 실측 C1–C12, 보고서, 문서 마무리

근거: 설계 7.2, 5.11, 5.13.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m11-e2e.md`
- Modify: 설계(`**[M11 구현]**` 문단, 상태 줄), 로드맵 W10 순서 5(끝), README·README.ko 로드맵, `docs/operations/plaintext-locations.md`(C10의 커밋 메시지 결과. 메시지 칸 줄은 Task 6이 S2 값으로 넣었다), `docs/extension.md`(실측에서 고친 곳)

- [ ] **Step 1: 측정 준비.** `onprem.mjs up`, `m3b.mjs bare`·`clone-from`(클론 a: M4 예제, 클론 b: 커밋 없는 저장소), 프록시가 필요하면 `--proxy http://http.docker.internal:3128`. `gpg` 프로세스를 측정 전에 확인한다.
- [ ] **Step 2: Cursor.** `scripts/e2e/README.md`의 순서대로 01, 클론 c와 04, 02, 클론 b와 03을 돌린다(04는 01이 push한 트리를 기대하므로 02가 push하기 전에 돈다, Task 7 구현). 실행마다 m3b 로그와 확장 로그를 scratchpad로 옮긴다(`scripts/e2e/README.md`). C11의 알림과 C4의 호스트 알림은 `sbuild-ui`가 띄우므로 하네스가 `waitFor messageShown`으로 본다(Task 7). 컨테이너 창의 알림만 하네스가 보지 못한다. C12는 `m4`·`m9`·`m10` 큐.
- [ ] **Step 3: VS Code.** 같은 큐(VS Code 1.150.0, 압축 푼 판).
- [ ] **Step 4: 판정과 보고서.** C1–C12 표(편집기마다 통과, 근거 로그 줄), 멈춤 조건 판단, 측정하지 못한 것. 실측이 큐를 바꾸면 두 편집기에서 다시 잰다.
- [ ] **Step 5: 문서.** 설계와 계획의 값을 `**[M11 구현]**`으로 옮기고, 로드맵 W10 순서 5에 "끝(날짜)"과 보고서, README 로드맵.
- [ ] **Step 6: 정리와 커밋.** `m3b.mjs cleanup`, `onprem.mjs down`, 라벨로 고른 컨테이너·볼륨. `docs(report): M11 Task 8 실측 C1–C12`.
