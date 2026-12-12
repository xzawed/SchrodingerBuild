# VS Code 에이전트 호스트 전달 막기 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** VS Code 1.149.0 이상의 에이전트 호스트가 개발 컨테이너에 여는 호스트 전달 경로(`/tmp/vscode-ah-*`, `/root/.gnupg/S.*`)를 생기는 즉시 지우고, 남으면 세션을 끝낸 뒤, PR #147의 임시 막음(VS Code 1.149 이상 편집 거부)을 푼다.

**Architecture:** 컨테이너의 `sbuild-watch`(PID 1 `tini`의 자식, 연결 전부터 돈다)가 0.2초마다 두 묶음을 지운다(감시기). UI 확장의 10초 정리(`HOST_FORWARD_CLEANUP_SCRIPT`)도 같은 묶음을 지우고, 남으면 세션을 끝낸다(넓힌 정리, fail closed). e2e B6 검사가 그 묶음을 본다. 실측이 통과하면 막음을 걷는다.

**Tech Stack:** POSIX sh(`images/common/sbuild-watch`), TypeScript(`packages/ext-ui`), Vitest, 이미지 실측(`images/test-images.mjs`, `pnpm images:test`), e2e 하네스(`scripts/e2e/m3b.mjs`).

**Spec:** `docs/superpowers/reports/2026-12-12-m5a-e2e.md` "발견 1"(본 것, 코드에서 확인한 것, 고치는 길, **[요청자 결정 2026-12-12]**). 1단계 설계(`docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`) 3.1 표 아래의 **[M5-A 실측]** 문단. M3-B 설계 5.9의 **[M5-A 실측]** 문단과 임시 막음은 PR #147이 더한다.

## Global Constraints

- 요청자 결정: 감시기(B)와 넓힌 정리(A)로 고친다. 이미지의 `LD_PRELOAD`(C)는 쓰지 않는다. 막음(D, PR #147)은 Task 3의 실측이 통과한 뒤에만 푼다.
- 지우는 경로는 두 묶음뿐이다: `/tmp/vscode-ah-*`(폴더째), `/root/.gnupg/S.*`(GnuPG 소켓). 근거(VS Code 1.150.0 서버 코드와 2026-12-12 이미지 측정):
  - 자격 증명 통로: 에이전트 호스트는 `mkdtemp('/tmp/vscode-ah-fwd-')`(Linux에서 `TMPDIR`을 쓰지 않는다)에 `git.sock`, `ssh-agent.sock`, `git-credential-helper.js`를 만든다. 서버는 `mkdtemp('/tmp/vscode-ah-')`에 에이전트 호스트 실행 환경으로 넘기는 소켓의 링크를 둔다.
  - GPG: 에이전트 호스트는 컨테이너 `gpgconf --list-dirs`의 `agent-socket`, `keyboxd-socket`에 연다. GnuPG가 없으면 열지 않는다(`noGnuPG`). Go·Rust 이미지(Debian 12 기반 이미지에 든 GnuPG 2.2.40)의 `agent-socket`은 `/root/.gnupg/S.gpg-agent`이고 `keyboxd-socket`은 없다. Python 이미지에는 `gpgconf`가 없다. 개발 컨테이너는 root로 돌고 `/run`은 `/run/sbuild` 말고 읽기 전용이라 `/run/user/0`을 만들 수 없다.
  - 에이전트 호스트 자기 접속점(`<os.tmpdir()>/vscode-ah-<16진 12자>`, `vscode-ah-ext-*`)은 자격 증명 통로가 아니다. 컨테이너의 `TMPDIR`이 없어 `/tmp`에 생기고 같은 글롭에 든다.
  - 다른 VS Code 소켓(`/tmp/vscode-ipc-*`, `/tmp/vscode-git-*`, `/tmp/vscode-remote-containers-*`)은 감시기가 건드리지 않는다. 10초 정리의 기존 목록은 그대로 둔다.
- "있다"는 `[ -e "$p" ] || [ -L "$p" ]`를 글롭 `for`로 돌려 본다. 여러 경로를 `ls`의 종료 코드 하나로 보지 않는다. GNU `ls`는 인자 하나라도 없으면 2라서, 한 묶음만 있을 때를 놓친다.
- 로그와 출력에는 개수만 쓴다. 경로, 소켓 이름, 파일 내용을 쓰지 않는다(AGENTS.md "지켜야 할 규칙"). `rm`의 오류 출력(경로를 담는다)도 버린다.
- `images/`를 바꾸면 `packages/ext-ui/package.json`의 버전을 올린다(0.2.0 → 0.2.1). 기본 이미지 태그가 `sbuild-dev-<언어>:<sbuild-ui 버전>`이다.
- 감시기는 `sbuild-watch` 한 프로세스의 고리 안에 둔다. 따로 띄운 프로세스는 컨테이너 안 코드가 조용히 죽일 수 있다. `sbuild-watch`가 끝나면 `tini`가 끝나 컨테이너가 끝난다. 멈추면(`SIGSTOP`) 10초 정리가 남은 것을 세어 세션을 끝낸다.
- 생존 확인(`SBUILD_ALIVE_TIMEOUT_SEC`, 5초 간격, 파일 `/run/sbuild/alive`)의 동작은 그대로다.
- 쉬는 컨테이너의 CPU(`docker stats --no-stream`, 세 번 평균)는 코어 하나 기준 2% 이하다. 넘으면 고리를 고친다.
- 실측에서 `git.sock`, `ssh-agent.sock`, GPG 소켓에 요청을 보내지 않는다. 호스트 쪽에 요청자의 실제 자격 증명이 있다.

## Review Focus

1. `/tmp/vscode-ah-x`가 `/workspace`를 가리키는 심볼릭 링크이거나, 폴더 안에 그런 링크가 있을 때: 링크만 지우고 대상은 남아야 한다. 시험: Task 1 Step 1.
2. 이름에 공백이나 줄바꿈이 든 `/tmp/vscode-ah-*`: 한 항목으로 지워져야 한다. 시험: Task 1 Step 1, Task 2 Step 4.
3. 감시기가 폴더를 지우는 사이에 그 안에 파일이 생기면 `rm -rf`가 실패할 수 있다(`Directory not empty`). 감시기는 끝나지 않고(`set -e`로 끝나면 세션이 까닭 없이 끝난다) 다음 고리에서 다시 지운다. 큰 폴더가 자격 증명 통로의 삭제를 늦추지 않도록 `vscode-ah-fwd-*`와 GPG 소켓을 먼저 지운다. 시험: Task 1 Step 1의 "계속 채워지는 폴더".
4. 지우기 전(0.2초 안팎)에 맺은 연결은 경로를 지워도 끊기지 않는다(유닉스 소켓). 이 틈은 막지 못한다. 컨테이너 안 코드가 큰 폴더를 계속 만들면 10초 정리가 시간 초과(60초)로 실패할 수 있고, 연속 3번이면 세션이 끝난다. `docs/extension.md`, `plaintext-locations.md`, 실측 보고서에 적는다. 시험 없음.
5. 에이전트 호스트 자기 접속점도 지워져 컨테이너 안 VS Code 에이전트 기능(채팅 에이전트 세션)이 멈출 수 있다. 사용자가 둔 같은 이름의 파일과 컨테이너 안 `gpg-agent`의 소켓도 지워진다. Task 3 실측은 개발 루프(편집, 시험, 디버그, 포트, 핫 리로드)를 판정에 넣고, 에이전트 기능의 오류는 기록만 한다. 문서에 적는다.

---

### Task 1: `sbuild-watch`가 전달 경로를 바로 지운다

**Files:**
- Modify: `images/common/sbuild-watch`
- Modify: `images/test-images.mjs`(언어마다 검사 9를 더함)
- Modify: `packages/ext-ui/package.json`(버전 0.2.0 → 0.2.1)
- Modify: `docs/extension.md`("컨테이너 실행 조건"의 감시 프로세스 설명, Review Focus 4·5)

**Interfaces:**
- Produces: `sbuild-watch`가 도는 동안 `/tmp/vscode-ah-*`와 `/root/.gnupg/S.*`가 생긴 뒤 0.2초 안팎에 사라진다. 지운 고리에서만 표준 오류에 `sbuild-watch: removed <개수> forwarding path(s)`를 쓴다. Task 2가 같은 두 묶음을 쓴다.

- [ ] **Step 1: 실패하는 이미지 검사를 쓴다.** `images/test-images.mjs`에 `checkWatchRemovesForwarding(lang)`을 더하고 `testImage`에서 부른다(기록 이름 `9 watch removes forwarding paths`, `testImage`의 `items` 목록에도 더한다).
  - 컨테이너는 `runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: '120' })`로 띄우고, 끝나면 `docker rm -f`로 지운다.
  - 항목은 컨테이너 안의 한 `sh -c`에서 만든다(이름이 셸을 두 번 거치지 않게): `/tmp/vscode-ah-fwd-t/git.sock`(파일), `/tmp/vscode-ah-a b/`, `printf`로 만든 줄바꿈 이름 `/tmp/vscode-ah-n<LF>x/`, `/tmp/vscode-ah-link`(→ `/workspace`), `/tmp/vscode-ah-in/l`(→ `/workspace/keep`), `/root/.gnupg/S.keyboxd`, `/root/.gnupg/S.gpg-agent`. 남아야 할 것: `/workspace/keep`, `/tmp/vscode-ipc-t.sock`, `/tmp/vscode-git-t.sock`, `/tmp/other`, `/root/.gnupg/pubring.kbx`.
  - 계속 채워지는 폴더: `docker exec -d`로 2초 동안 `/tmp/vscode-ah-busy/d<i>/f`를 쉬지 않고 만든다.
  - 3초 뒤 판정. 컨테이너 안에서 `n=0; for p in /tmp/vscode-ah-* /root/.gnupg/S.*; do if [ -e "$p" ] || [ -L "$p" ]; then n=$((n+1)); fi; done; echo $n`이 `0`이다. 남아야 할 다섯은 하나씩 `test -e`로 모두 있다. 컨테이너는 아직 돈다. `docker logs`에 `vscode-ah`, `gnupg`, `S.`가 없고 `sbuild-watch: removed <숫자>` 줄이 있다.
  - GnuPG 경로: 컨테이너에 `gpgconf`가 있으면 `gpgconf --list-dirs agent-socket`과 `keyboxd-socket`(있을 때)이 `/root/.gnupg/S.`로 시작해야 한다. 없으면 기록에 `no gpgconf`를 적는다.
- [ ] **Step 2: 돌려 실패를 본다.** `pnpm images:test` → 세 언어 모두 검사 9가 남은 개수(0이 아님)로 실패한다. 나머지는 통과한다.
- [ ] **Step 3: `sbuild-watch`를 고친다.** 0.2초 고리(`sleep 0.2`, 세 이미지의 GNU coreutils에서 확인함)로 돈다.
  - 고리마다 두 번 지운다. 먼저 `/tmp/vscode-ah-fwd-* /root/.gnupg/S.*`, 그다음 `/tmp/vscode-ah-*`. 각 항목은 `[ -e "$p" ] || [ -L "$p" ] || continue` 뒤 `if rm -rf -- "$p" 2>/dev/null; then n=$((n+1)); fi`. 실패는 세지 않고 넘어간다(다음 고리가 다시 지우고, 남은 것은 10초 정리가 세어 세션을 끝낸다).
  - 생존 확인은 25번째 고리마다(5초) 지금과 같게 한다.
- [ ] **Step 4: 돌려 통과를 본다.** `pnpm images:test` → 검사 1–9 모두 통과(5–7의 시간 창 8–20초 그대로). 쉬는 컨테이너의 CPU를 Global Constraints대로 재 PR 본문에 적는다.
- [ ] **Step 5: 버전과 문서를 고치고 커밋한다.** `fix(images): sbuild-watch가 VS Code 에이전트 호스트 전달 경로를 바로 지움`.

### Task 2: 10초 정리와 B6 검사가 같은 경로를 본다

**Files:**
- Modify: `packages/ext-ui/src/container.ts`(`HOST_FORWARD_CLEANUP_SCRIPT`)
- Test: `packages/ext-ui/test/container.test.ts`
- Modify: `scripts/e2e/m3b/queue-go.json`, `queue-python.json`, `queue-rust.json`(`b6-no-host-forwarding-first-session`, `b6-no-host-forwarding`)
- Test: `packages/ext-ui/test/dev-queue.test.ts`
- Modify: `docs/extension.md`("컨테이너 안 편집기 설정"의 지우는 것), `scripts/e2e/README.md`(B6 설명)

**Interfaces:**
- Consumes: Task 1의 두 묶음(`/tmp/vscode-ah-*`, `/root/.gnupg/S.*`).
- Produces: `HOST_FORWARD_CLEANUP_SCRIPT`가 두 묶음을 지운 개수를 `n`에, 지운 뒤에도 남은 개수를 `left`에 더한다. 출력(`"$n $left"`)과 `hostForwardCleanupCount`·`hostForwardCheck`는 그대로다. B6 검사의 종료 코드: 1 환경 변수의 소켓(그대로), 2 GPG 에이전트 소켓이나 Docker 설정, 3 git 자격 증명 설정(그대로), 4 `/tmp/vscode-ah-*`.

- [ ] **Step 1: 실패하는 시험을 쓴다.**
  - `container.test.ts`: 스크립트에 `/tmp/vscode-ah-*`와 `/root/.gnupg/S.*`가 있고, `rm -rf -- "$p"`로 지우며, 같은 글롭으로 남은 것을 `left`에 센다. 기존 `files` 목록 시험과 끝 줄(`echo "$n $left"`) 시험은 그대로 통과해야 한다.
  - `dev-queue.test.ts`: 세 큐의 두 B6 호스트 전달 검사 `argv[2]`에 `/tmp/vscode-ah-*`, `exit 4`가 있고, `ls`로 여러 경로를 한 번에 보는 `&& exit`가 없다.
- [ ] **Step 2: 돌려 실패를 본다.** `pnpm --filter sbuild-ui exec vitest run test/container.test.ts test/dev-queue.test.ts` → 새 시험만 실패.
- [ ] **Step 3: 스크립트와 큐를 고친다.**
  - 정리: 기존 `files` 고리 뒤에 두 묶음 고리를 더하고(`vscode-ah-fwd-*`와 GPG 먼저), 남은 수를 세는 곳에도 같은 글롭 고리를 더한다.
  - B6: 기존 `ls /root/.gnupg/S.gpg-agent* /root/.docker/config.json … && exit 2`는 둘 다 있어야만 2가 되므로(위 Global Constraints), `for p in /root/.gnupg/S.* /root/.docker/config.json; do …; done`으로 바꾼다. `exit 3` 검사 뒤에 `for p in /tmp/vscode-ah-*; do if [ -e "$p" ] || [ -L "$p" ]; then exit 4; fi; done;`를 넣는다.
- [ ] **Step 4: 실제 셸로 돌린다.** 감시기가 없는 컨테이너: `docker run -d --rm` + `run-flags.json`의 인자 + `--entrypoint sleep sbuild-dev-go:test infinity`(Task 1 Step 4의 `pnpm images:test`가 남긴 이미지). 그 안에서 경우마다 항목을 새로 만들고 지운다:
  - `/tmp/vscode-ah-fwd-t/git.sock`만 있을 때: B6 명령 4.
  - `/root/.gnupg/S.gpg-agent`만 있을 때: B6 명령 2.
  - 줄바꿈 이름 폴더만 있을 때: B6 명령 4, 정리 출력 `1 0`.
  - Task 1 Step 1의 항목 전부: 정리 출력 `<지운 수> 0`, 남아야 할 다섯은 남고, 정리 뒤 B6 명령 0.
  - 실패하는 `rm`(`/tmp/fakebin/rm`이 `exit 1`, `PATH=/tmp/fakebin:$PATH`)으로 정리를 돌리면 출력의 두 번째 수가 0보다 크다.
  - 끝나면 `docker rm -f`.
- [ ] **Step 5: 돌려 통과를 보고 커밋한다.** `pnpm --filter sbuild-ui test` 전체 → 통과. `fix(ext-ui): 호스트 전달 정리와 B6 검사가 VS Code 에이전트 호스트 경로를 봄`.

### Task 3: 막음을 풀고 실측한다

PR #147과 Task 1·2가 병합된 뒤에 한다. 실측이 통과할 때까지 병합하지 않는다.

**Files:**
- Modify: `packages/ext-ui/src/editor-support.ts`, `local-window.ts`, `container-window.ts`, `prompt-ids.ts`, `notices.ts`
- Test: `packages/ext-ui/test/editor-support.test.ts`, `notices.test.ts`, `end-rules.test.ts`
- Modify: PR #147이 고친 문서(`docs/extension.md`, `docs/operations/plaintext-locations.md`, M3-B 설계 5.9, 1단계 설계 조건 15, `AGENTS.md`, `README.md`·`README.ko.md`, `scripts/e2e/README.md`)
- Create: `docs/superpowers/reports/<측정일>-agent-host-forwarding-e2e.md`
- Modify: `docs/superpowers/reports/2026-12-12-m5a-e2e.md`("발견 1" 끝에 결과 한 줄)

**Interfaces:**
- Consumes: Task 1·2의 감시기와 정리. PR #147의 `HOST_FORWARDING_VSCODE_VERSION`, `forwardsHostCredentials`, 거부 이유 `hostForwarding`, 끝 이유 `editor_forwarding`, 메시지 ID `editorHostForwarding`·`endNotice.editor_forwarding`(모두 걷는다).

- [ ] **Step 1: 시험을 바꾼다.** `editorVerdict('vscode', '1.149.0')`와 `'1.150.0'`이 `{ ok: true }`. `END_REASONS`에 `editor_forwarding`이 없다. `MESSAGE_IDS`에 `editorHostForwarding`, `endNotice.editor_forwarding`이 없다.
- [ ] **Step 2: 돌려 실패를 본다.** `pnpm --filter sbuild-ui exec vitest run test/editor-support.test.ts test/notices.test.ts test/end-rules.test.ts` → 바꾼 시험만 실패.
- [ ] **Step 3: 막음을 걷는다.** 문서의 임시 한계를 "막는 방법"(감시기, 정리, 남는 틈: Review Focus 4·5)으로 바꾼다. VS Code 실측 판 범위를 1.144 이상으로 되돌린다.
- [ ] **Step 4: 돌려 통과를 본다.** `pnpm typecheck`, `pnpm build`, `pnpm -r --workspace-concurrency=1 test`. 커밋하고 draft PR을 연다. `fix(ext-ui): VS Code 1.149 이상의 편집 막음을 풂`.
- [ ] **Step 5: 잰다.** 이 머리의 개발 VSIX(`pnpm --filter sbuild-ui package:dev`, 이미지는 `sbuild-dev-*:0.2.1`로 새로 빌드된다), 온프레미스 서버(`onprem.mjs up`).
  - 회차: VS Code 최신(지금 1.150.0) × `queue-go`·`queue-python`·`queue-rust`, Cursor × `queue-go`(대조). 회차마다 새 프로필과 새 클론, 편집기는 하나씩.
  - 존재 기록기: 컨테이너가 뜨면 호스트에서 `docker exec <컨테이너> sh -c '<고리>'`를 배경으로 붙여, 0.05초마다 두 묶음의 개수를 세고 개수가 바뀔 때만 `<시각> <개수>`를 쓴다(경로 없음, 소켓에 요청하지 않음). 출력은 스크래치 폴더의 파일로 받는다. 컨테이너가 지워지면 함께 끝난다.
  - 통과 조건(모두):
    - 두 B6 호스트 전달 검사가 모든 세션에서 기록된 단계 결과로 통과(`continueOnFail`이라 큐 완료로는 보이지 않는다. `.jsonl`의 단계 `ok`를 본다).
    - 존재 기록에서 개수가 0이 아닌 구간마다 길이가 1초 이하.
    - 개발 루프 단계(편집, 시험, 디버그, 포트, 핫 리로드)가 M5-A 실측과 같게 통과한다. 알려진 실패(Cursor Python B1의 cursorpyright, VS Code `runTests`의 간헐 0항목)는 M5-A와 비교해 적는다.
    - 쉬는 컨테이너 CPU가 Global Constraints의 상한 이하.
  - 기록만 하는 것: 0이 아닌 구간의 수(창을 다시 불러오면 다시 생길 수 있다), 편집기에 뜬 오류 알림(하네스 `prompt` 기록), 에이전트 기능 오류.
  - 통과 조건을 못 넘으면 Step 4의 커밋을 되돌리고(막음 유지), 결과를 보고서에 적고 요청자에게 묻는다.
- [ ] **Step 6: 보고서를 쓰고 정리한다.** 보고서, M5-A 보고서 "발견 1"의 결과 한 줄, M3-B 설계 5.9 문단. 정리는 M5-A 실측과 같다(`m3b.mjs cleanup`, `onprem.mjs down`, 의존성 캐시 볼륨, GnuPG, WSL).
- [ ] **Step 7: 커밋하고 검토를 거쳐 병합한다.** `docs(report): VS Code 에이전트 호스트 전달 막기 실측`. PR 본문에 검사 숫자와 실측 판정을 적는다.
