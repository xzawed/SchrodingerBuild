# 공개 뒤 보완 구현 계획: 에이전트 호스트 막기, C# 확장 받기

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** VS Code 1.149 이상의 에이전트 호스트가 컨테이너에 자격 증명 통로를 열지 못하게 하고, 재배포할 수 없는 C# 확장을 설치 파일에서 빼 처음 쓸 때 받는다.

**Architecture:** 갈래 A는 감시(`sbuild-watch`)가 에이전트 호스트 프로세스를 끝내고 상태 줄을 쓰며, `sbuild-ui`가 그 줄과 폴더를 보고 세션을 끝낸다. 갈래 C는 `vscode`를 쓰지 않는 새 모듈이 고정 파일을 받아 확인하고, 컨테이너 창이 확인한 바이트로 설치한다. 두 갈래는 서로 기대지 않는다.

**Tech Stack:** POSIX sh, TypeScript, Vitest, `node --test`, `pnpm images:test`, e2e 하네스(`scripts/e2e/`).

**Spec:** `docs/superpowers/specs/2026-12-26-vscode-agent-host-block-design.md`(이하 설계 A), `docs/superpowers/specs/2026-12-26-csharp-vsix-download-design.md`(이하 설계 C). 둘 다 2026-12-27 승인.

## Global Constraints

- 실측에서 `git.sock`, `ssh-agent.sock`, GPG 소켓에 요청을 보내지 않는다. 폴더와 프로세스가 있는지만 본다.
- 로그, 알림, 상태 줄에 경로, 소켓 이름, 환경 값, 받기 오류의 원문을 쓰지 않는다. 고정 문구, 개수, 결과 코드, 걸린 시간만 쓴다.
- 프로세스를 찾는 조건은 환경 항목이 `VSCODE_ESM_ENTRYPOINT=vs/platform/agentHost`로 시작하는 것이다. 한 바퀴에 `grep` 하나로 훑는다. 프로세스마다 명령을 띄우지 않는다(설계 A 3장에서 부하 때 실패했다).
- 쉬는 컨테이너의 CPU(`docker stats --no-stream`, 세 번 평균)는 코어 하나 기준 2% 이하다. 넘으면 멈추고 고리를 고친다.
- 받는 주소, 판, 크기, 해시는 `pinned-resources.json`에서만 온다. 설정, 저장소, 컨테이너가 바꾸지 못한다.
- 메시지 ID는 32자 미만이고 `prompt-ids.ts`에 등록한다.
- `sbuild-ui`의 판은 A1에서 0.2.12로 올린다. 뒤의 작업은 그 판에서 이어 간다. 작업 공간 확장 번들은 바뀌지 않는다.
- 새 시험은 고친 동작을 되돌려 실패하는지 본다.
- 요청자의 볼륨(`sbuild-code-*`, `sbuild-cursor-*`)을 비우지 않는다.
- 새 릴리스는 A4와 C4가 끝나고 요청자가 허락한 뒤에만 게시한다.

## Review Focus

1. 찾은 프로세스가 없거나 훑는 사이 사라지면 `grep`이 1이나 2로 끝난다. `set -e`인 감시가 끝나면 세션이 까닭 없이 끝난다. 시험: A1 Step 1.
2. 같은 글자가 다른 환경 항목의 값 안에 든 사용자 프로세스는 끝내지 않는다. 시험: A1 Step 1.
3. 창을 다시 불러오면 로그를 처음부터 다시 읽는다. 옛 "본 적 있음"도 세션을 끝내야 한다. 시험: A2 Step 1.
4. 프록시나 보안 장비가 200으로 오류 HTML을 주는 경우: 크기에서 걸러지고 보관되지 않는다. 시험: C2 Step 1.
5. 받는 동안 사용자가 편집을 끝내면 받기가 바로 멈추고 임시 파일이 남지 않는다. 시험: C2 Step 1.

---

## 갈래 A: 에이전트 호스트 막기

### Task A1: 감시가 프로세스를 끝내고 상태 줄을 쓴다

**Files:**
- Modify: `images/common/sbuild-watch`, `images/test-images.mjs`, `packages/ext-ui/src/target-image.ts`(도구 검사에 `grep -z`), `packages/ext-ui/package.json`(0.2.12), `docs/extension.md`
- Test: `packages/ext-ui/test/target-image.test.ts`

**Interfaces:**
- Produces: 표준 오류의 고정 줄 둘. `sbuild-watch: agent host channel not seen`, `sbuild-watch: agent host channel seen`. 첫 바퀴와 그 뒤 25바퀴(5초)마다 하나. 한 번 본 뒤에는 늘 `seen`.

- [ ] **Step 1: 실패하는 이미지 검사 13을 쓴다**(`checkWatchEndsAgentHost`, 언어마다). `testImage`는 검사를 자리 번호로 부르므로 목록의 맨 끝에 더한다. 컨테이너 안에서 세 프로세스를 띄운다.
  - `VSCODE_ESM_ENTRYPOINT=vs/platform/agentHost/node/agentHostMain`을 준 셸로, `TERM`·`INT`·`HUP`을 무시하고(`trap '' …`) 돈다: 2초 안에 끝난다. `SIGTERM`으로 끝내는 구현은 여기서 실패한다.
  - `OTHER=VSCODE_ESM_ENTRYPOINT=vs/platform/agentHost sleep 1001`: 남는다.
  - `VSCODE_ESM_ENTRYPOINT=vs/workbench/api/node/extensionHostProcess sleep 1002`: 남는다.
  - 처음 6초 동안 줄은 `not seen`뿐이고 둘이나 셋이다(5초 바퀴에 맞춰 쓴다. 0.2초마다 쓰면 실패). `/tmp/vscode-ah-fwd-t`를 만들면 6초 안에 `seen`이 나오고, 그 뒤로 `not seen`이 나오지 않는다.
  - 컨테이너는 끝까지 돈다. 프로세스가 하나도 걸리지 않은 6초 동안에도 돈다.
  - `grep`이 2로 끝나도 감시가 돈다: `/usr/local/bin/grep`에 `exit 2`만 하는 파일을 넣은 시험용 컨테이너(그 파일을 읽기 전용으로 붙인다. 고정 PATH에서 먼저 찾힌다)가 6초 뒤에도 돈다.
  - 도구 검사 스크립트가 `grep -z`를 확인하고, 없으면 `missing grep`을 낸다(단위 시험). 감시가 그 기능을 쓰기 시작하는 이 PR에 함께 넣어야 `master`가 안전하다.
- [ ] **Step 2: 검사 9의 `logClean` 조건을 확인한다.** 새 줄에 `vscode-ah`, `gnupg`, `S.`가 없어야 한다.
- [ ] **Step 3: `pnpm images:test`로 13의 실패를 본다.**
- [ ] **Step 4: 감시를 고친다.** 바퀴의 맨 앞에서 끝내기를 하고, `/tmp/vscode-ah-fwd-*`가 하나라도 있으면(링크 포함) `seen`으로 바꾼 뒤 지금처럼 지운다. PID 1과 자기 자신은 뺀다. `grep`의 종료 코드가 1이나 2여도, 찾은 프로세스가 `kill -9` 전에 끝나 `kill`이 실패해도 고리가 이어지게 한다(`|| true`). 상태 줄은 지금의 `round`를 함께 쓴다.
- [ ] **Step 5: `pnpm images:test`로 전부 통과하는지 본다.** 쉬는 컨테이너의 CPU를 잰다.
- [ ] **Step 6: 커밋, PR.** `feat(images): 감시가 VS Code 에이전트 호스트를 끝낸다`

### Task A2: `sbuild-ui`가 상태 줄과 폴더를 보고 세션을 끝낸다

**Files:**
- Modify: `packages/ext-ui/src/container.ts`, `docker.ts`, `container-window.ts`, `notices.ts`, `prompt-ids.ts`, `editor-support.ts`(주석), `images/exec-env.mjs`(정리 스크립트의 사본), `images/test-images.mjs`(그 출력 `0 0`을 기대하는 곳)
- Test: `packages/ext-ui/test/container.test.ts`, `docker-exec.test.ts`, `notices.test.ts`
- Modify: `docs/extension.md`, `docs/operations/plaintext-locations.md`

**Interfaces:**
- Consumes: A1의 고정 줄 둘.
- Produces:
  - `watchStatus(read: { code: number; stdout: string; stderr: string }, after?: string): { state: 'seen' | 'notSeen' | 'none' | 'failed'; last?: string }`. 입력은 `docker logs -t`의 답이다. 상태 줄은 `stderr`에서만 찾는다(감시가 표준 오류로 쓴다). `last`는 마지막 줄의 시각이고, `after`와 같거나 앞선 줄은 세지 않는다.
  - `containerLogs(name: string, since?: string): Promise<DockerResult>`(제한 시간 30초).
  - `HOST_FORWARD_CLEANUP_SCRIPT`의 출력은 `<지운 개수> <남은 개수> <fwd 폴더가 있었으면 1, 아니면 0>`.

- [ ] **Step 1: 실패하는 단위 시험을 쓴다.**
  - `watchStatus`: `stderr`의 `not seen`만 → `notSeen`; 하나라도 `seen` → `seen`; 상태 줄 없음 → `none`; `not seen`이 있어도 종료 코드가 0이 아님 → `failed`(64 MiB를 넘으면 `docker()`가 -1과 잘린 본문을 준다); 같은 줄이 `stdout`에만 있음 → `none`; 시각이 `after`와 같은 줄뿐이면 `none`; 줄 가운데에 문구가 든 다른 출력은 세지 않음.
  - 정리 판정(`cleanHostForwarding`이 쓰는 순수 함수): 폴더가 있었거나 로그가 `seen`이면 남은 것이 0이어도 `left`(첫 번에 끝난다). `none`과 `failed`는 `failed`(연결 직후면 끝나고, 세션 중이면 연속 3번). Cursor에서는 로그 읽기만 건너뛰고 정리는 그대로 한다.
  - 창을 다시 불러온 뒤에는 처음부터 읽는다. `after`를 `globalState`에 두지 않는다. 옛 `seen` 뒤에 다른 줄이 있어도 `seen`이다.
  - `runArgs`에 `--log-driver json-file --log-opt max-size=1g --log-opt max-file=1`이 있다.
  - A1의 감시 파일에 든 문구 둘과 `container.ts`의 상수가 같다.
- [ ] **Step 2: 실패를 본다.** `pnpm --filter sbuild-ui exec vitest run test/container.test.ts test/docker-exec.test.ts test/notices.test.ts`
- [ ] **Step 3: 구현한다.** 상태 줄이 없어 끝나는 경우의 문구는 "편집을 다시 시작하세요. 직접 만든 이미지를 쓴다면 이미지를 다시 만든 뒤 시작하세요."를 담는다. 통로가 생겨 끝나는 경우에는 "VS Code를 새 판으로 올린 뒤라면 SchrodingerBuild도 새 판이 필요할 수 있습니다."를 더한다.
- [ ] **Step 4: 전체 시험, 타입 검사, 빌드, `pnpm images:test`.**
- [ ] **Step 5: 커밋, PR.** `feat(ext-ui): 자격 증명 통로가 보이면 편집 세션을 끝낸다`

### Task A3: 하네스

**Files:**
- Modify: `scripts/e2e/m3b.mjs`, `scripts/e2e/README.md`

**Interfaces:**
- Produces: 컨테이너 밖에서 0.1초 간격으로 프로세스, 폴더, 확장 호스트의 개수를 적는 기록기(`agent-host-watch`). 확장 호스트가 1 이상인 기록만 유효하다. `m3b.mjs`의 새 하위 명령이고 큐의 단계가 아니다(큐 파서는 바뀌지 않는다).

- [ ] **Step 1:** 기록 판정(통로 0번, 확장 호스트가 보임, 기록 구간의 길이)의 시험을 쓰고 실패를 본다.
- [ ] **Step 2:** 구현하고 통과를 본다. 커밋, PR.

### Task A4: 실측과 보고서

- [ ] 설계 A 7장의 V1–V6을 VS Code 1.150.0과 Cursor에서 잰다. V1–V3에서 통로가 한 번이라도 생기면 멈추고 요청자에게 묻는다.
- [ ] 보고서 `docs/superpowers/reports/2026-12-27-vscode-agent-host-block-e2e.md`. `docs/extension.md`의 "남는 틈"을 잰 것에 맞춘다.
- [ ] 로드맵 10.1(릴리스 절차)에 "그때의 최신 VS Code로 V1을 다시 잰다"를 더한다(설계 A 6장).

---

## 갈래 C: C# 확장을 처음 쓸 때 받기

### Task C1: 스파이크 S1

- [ ] VS Code의 확장 호스트 안에서 전역 `fetch`로 고정 파일을 받는 버리는 확장을 만든다(저장소에 커밋하지 않는다). 엔진 하한(`^1.128.0`)과 1.150.0에서 재면 좋고, 제품이 받는 하한은 1.144다.
- [ ] 세 경우의 시간, 해시, 프록시를 거쳤는지를 적는다: 프록시 설정 없음, `http.proxy`에 이 PC의 로컬 프록시, `http.proxy`에 닫힌 포트(이때 실패해야 프록시를 따르는 것이다).
- [ ] `redirect: 'manual'`에서 `Location`을 읽을 수 있는지 본다.
- [ ] 결과를 설계 C에 `[C1 실측]` 문단으로 적는다. 프록시를 따르지 않거나 `Location`을 읽을 수 없으면 멈추고 요청자에게 묻는다.

### Task C2: 받기 모듈

**Files:**
- Create: `packages/ext-ui/src/pinned-download.ts`
- Test: `packages/ext-ui/test/pinned-download.test.ts`

**Interfaces:**
- Produces:
  - `type Pin = { version: string; size: number; sha256: string; url: string }`
  - `type PinnedResult = { ok: true; bytes: Buffer; from: 'cache' | 'download' } | { ok: false; why: 'network' | 'timeout' | 'mismatch' | 'ended' }`
  - `pinnedFile(p: { name: string; pin: Pin; dir: string; signal: AbortSignal; fetch: typeof fetch; onDownload(): void; limits?: { totalMs: number; idleMs: number } }): Promise<PinnedResult>`. 던지지 않는다. 기본 한도는 10분과 60초다.

- [ ] **Step 1: 실패하는 시험을 쓴다**(로컬 HTTP 서버와 실제 폴더). 설계 C 6장의 단위 시험 전부와, 200으로 온 HTML, `Content-Length` 다름, `https` 리디렉션 5번 뒤의 정상 본문은 `ok`이고 6번째는 거부, 받은 뒤 다른 판과 한 시간이 지난 임시 파일은 지우고 방금 만든 남의 임시 파일은 남김, 보관 폴더에 쓸 수 없음(그래도 `ok`), 두 호출이 동시에 받기(둘 다 `ok`, 최종 파일 하나). 실패한 경우마다 폴더에 최종 이름과 임시 파일이 없는지 본다. `https` 규칙은 가짜 `fetch`로 본다. 로컬 서버의 `http`는 시험에서만 첫 주소로 허용한다.
- [ ] **Step 2: 실패를 본다.**
- [ ] **Step 3: 구현하고 통과를 본다.** 커밋, PR. `feat(ext-ui): 고정한 확장 파일을 받아 확인하는 모듈`

### Task C3: 설치 파일에서 빼고 연결한다

**Files:**
- Modify: `packages/ext-ui/pinned-resources.json`(항목마다 `"bundled": true | false`), `scripts/copy-resources.mjs`, `scripts/pinned.test.mjs`, `.vscodeignore`, `src/languages.ts`, `src/bundle-cli.ts`, `src/container-window.ts`, `src/prompt-ids.ts`, `THIRD_PARTY_NOTICES.md`와 그 시험
- Modify: `scripts/check-vsix-resources.mjs`와 시험
- Modify: `docs/extension.md`, `docs/operations/offline-mirror.md`, `scripts/e2e/README.md`, M5 설계 7장, M15 설계 D1의 크기 계산

**Interfaces:**
- Consumes: C2의 `pinnedFile`.
- Produces: 메시지 ID `csharpDownloading`(info), `csharpDownloadFailed`(warn, 이유 셋의 고정 문구).
- 연결: 지금처럼 기다리지 않는 `ensureLanguageExtension` 안의 `copy`가 `pinnedFile`을 부른다. 키 전달은 기다리지 않는다. `fetch`는 확장 호스트의 전역 `fetch`다. `signal`은 세션이 끝나기 시작할 때(`this.ending`) 중단된다. 받은 `bytes`를 그대로 컨테이너로 보내고 파일을 다시 읽지 않는다. 실패하면 던지지 않고 `false`를 돌려준다.

- [ ] **Step 1: 실패하는 시험을 쓴다.** `extension/resources/csharp-linux-x64.vsix`가 든 VSIX는 `check-vsix-resources`에서 실패한다. `bundled: true`인 것만 `.vscodeignore`에 있다. `bundled: false`인 항목은 `env`가 없다. 받기 실패가 하나면 `csharpDownloadFailed`만 뜨고 나머지 확장은 설치된다. 다른 확장도 실패하면 `languageExtensionFailed`도 뜬다. 목록을 읽지 못하면 받지 않는다.
- [ ] **Step 2: 실패를 본다. Step 3: 구현한다.**
- [ ] **Step 4:** 전체 시험, 타입 검사, `pnpm --filter sbuild-ui package`. VSIX의 크기를 PR에 적는다(약 94 MB에서 약 17 MB로 준다).
- [ ] **Step 5: 커밋, PR.** `feat(ext-ui): C# 확장을 설치 파일에서 빼고 처음 쓸 때 받는다`

### Task C4: 실측과 보고서

- [ ] 하네스 빌드(`package:dev`)에서만, 붙일 확장 볼륨으로 다른 이름을 고를 수 있게 한다. 요청자의 `sbuild-code-ext`는 이름을 바꾸지도 비우지도 않는다. 그 갈래의 표시 문자열을 `check-dev-hooks.mjs`의 `CHECKS`에 더해 기본 번들에 들어가면 실패하게 한다.
- [ ] VS Code에서 잰다. 확장이 볼륨에 이미 있으면 받기를 건너뛰므로 회차마다 볼륨을 정한다. 받았는지, 보관 파일을 썼는지, 건너뛰었는지는 `csharpDownloading` 알림과 로그의 결과 코드로 확인한다. 회차가 아래에 적은 길과 다른 길로 갔으면 무효다.
  - 빈 볼륨 1, 빈 보관 폴더: M5-B4 큐. 받아서 설치된다.
  - 볼륨 1 그대로: 두 번째 세션에서 받지 않는다.
  - 빈 볼륨 2, 보관 파일 그대로: 받지 않고 보관 파일로 설치된다.
  - 빈 볼륨 3, 보관 파일을 한 바이트 바꿈: 지우고 다시 받아 설치된다.
  - 빈 볼륨 4, 빈 보관 폴더, 닫힌 프록시: 알림이 뜨고 편집이 된다. 폴더에 파일이 남지 않는다.
- [ ] 보고서 `docs/superpowers/reports/2026-12-27-csharp-vsix-download-e2e.md`.

## 순서

A1 → A2 → A3 → A4. C1 → C2 → C3 → C4. 갈래끼리는 나란히 할 수 있지만 편집기를 띄우는 작업(A4, C1, C4)은 한 번에 하나만 한다. A2와 C3은 같은 파일(`container-window.ts`, `prompt-ids.ts`)을 고치므로 A2를 먼저 병합한다.
