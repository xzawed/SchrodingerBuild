# M8 Rust 디버거 `lldb-dap` 전환 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rust 디버그를 CodeLLDB(`vadimcn.vscode-lldb`) 대신 이미지의 `lldb-dap-19`로 한다. `sbuild-ui`는 CodeLLDB를 더는 설치하지 않고, 볼륨에 남은 것과 어댑터가 없는 이미지를 알린다.

**Architecture:**
- **이미지:** Rust 개발 이미지의 바탕을 `rust:1.88-trixie`로 옮기고 Debian의 `lldb`(LLVM 19)를 넣는다. 어댑터는 C/C++ 이미지와 같은 `/usr/bin/lldb-dap-19`다. 공유 Machine 설정(`lldb-dap.*`)은 `lldb-dap.executable-path`만 두 이미지에 모두 있는 `/usr/local/bin/lldb-dap`으로 바꾼다(Task 1 S2: P2).
- **값 표시:** 툴체인의 표시 스크립트(`lldb_lookup.py`, `lldb_commands`)를 Rust 이미지에서만 불러온다. Task 1의 스파이크 S2가 P2(진입점)로 정했다(`docs/superpowers/reports/2026-12-15-m8-spikes.md`).
- **확장:** Rust 묶음의 디버거를 `llvm-vs-code-extensions.lldb-dap`으로 바꾸고, rust-analyzer의 디버그 엔진을 Machine 설정으로 고정한다.
- **알림 둘:** 판단은 `extension-bundles.ts`(`vscode` 없음)에, 띄우기는 `container-window.ts`의 `ensureLanguageExtension`에 둔다.
- **실측:** 실측 예제의 실행 설정을 `lldb-dap` 형식으로 바꾸고, 하네스에 값 표시(`debugValues`)와 코드 렌즈 디버그(`lensDebug`) 단계와 어댑터 종류 확인(`debugType`)을 더한다.

**Tech Stack:** Debian trixie LLVM 19(`lldb`, `lldb-dap-19`, `python3-lldb-19`), Rust 1.88, 마켓 확장 `llvm-vs-code-extensions.lldb-dap`, rust-analyzer(Cursor 고정 0.3.3113, VS Code 마켓), Vitest, `node --test`, Docker Desktop. 새 npm 의존성은 없다.

**Spec:** `docs/superpowers/specs/2026-12-15-m8-rust-lldb-dap-design.md`(요청자 승인 2026-12-15). 상위는 로드맵 `2026-12-11-phase1-completion-roadmap-design.md` 7장 W10 순서 2.

| Task | 무엇 | 설계 |
|---|---|---|
| 1 | 스파이크 S1–S3와 보고서 | 7.1 |
| 2 | 이미지, 묶음, Machine 설정, 문서, 판 | 5.1–5.3, 5.5–5.7, 5.9 |
| 3 | 남은 CodeLLDB 알림과 어댑터 없음 알림 | 5.4, 5.10 |
| 4 | 실측 예제, 큐, 하네스 단계 | 5.6, 7.2 |
| 5 | 실측 R1–R7, 보고서 | 7.2 |

## 계획에서 정한 값

설계 9장(구현자 재량)과 설계가 비워 둔 값이다. 스파이크가 정하는 칸은 Task 1이 값을 채우고 그 커밋에서 이 표를 고친다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 바탕 이미지 | `rust:1.88-trixie@sha256:f2a17efbe58b00470be6e73dbea79705a789ee20ee8de2dcdaf73c0c6091f1db`. 멀티 아키텍처 인덱스의 다이제스트다(지금 bookworm 줄과 같은 종류). Debian 13.0 | 설계 5.1, S1 |
| apt 줄 | `tini procps lldb`. S1: `--no-install-recommends lldb`가 `python3-lldb-19`(1:19.1.7-3+b1)를 함께 설치한다. 따로 적지 않는다 | 값 표시 스크립트를 `command script import`하려면 lldb의 Python이 있어야 한다 |
| 어댑터 경로 상수 | `packages/ext-ui/src/languages.ts`의 `export const LLDB_DAP_PATH = '/usr/local/bin/lldb-dap'`. C/C++ 설정의 `lldb-dap.executable-path`와 Task 3의 어댑터 확인이 이 상수를 쓴다. 이 경로는 C/C++ 이미지에서 `/usr/bin/lldb-dap-19`로의 링크, 새 Rust 이미지에서 진입점이고, 옛 Rust 이미지(bookworm)에는 없다 | 설계 5.10 "같은 상수를 쓴다". S2: `lldb-dap` 0.4.1은 실행 설정의 `debugAdapterExecutable` → 설정 `lldb-dap.executable-path` → PATH 순으로 어댑터를 찾는다 |
| 표시 스크립트 폴더 | 이미지 빌드 때 `ln -s "$(rustc --print sysroot)/lib/rustlib/etc" /usr/local/share/sbuild-rust-lldb`. 불러오는 것은 `/usr/local/share/sbuild-rust-lldb/lldb_lookup.py`와 `/usr/local/share/sbuild-rust-lldb/lldb_commands`다 | 설계 5.1. 폴더 이름에 아키텍처가 들지 않는다 |
| 값 표시 방법 | **P2**(S2). 진입점 `images/dev-rust/lldb-dap`(새 파일, LF는 `images/.gitattributes`가 지킨다): `#!/bin/sh` 한 줄 뒤 `exec /usr/bin/lldb-dap-19 --pre-init-command 'command script import /usr/local/share/sbuild-rust-lldb/lldb_lookup.py' --pre-init-command 'command source -s 1 /usr/local/share/sbuild-rust-lldb/lldb_commands' "$@"`. 이미지에는 `COPY dev-rust/lldb-dap /usr/local/bin/lldb-dap`과 `RUN chmod 0755 /usr/local/bin/lldb-dap`으로 넣는다(`sbuild-watch`와 같은 방법). `-s 1`은 불러온 명령을 디버그 콘솔에 되풀이하지 않는다. 공유 `lldb-dap.executable-path`가 `LLDB_DAP_PATH`로 바뀌므로 Task 5가 C/C++를 다시 잰다(R6) | 설계 5.5. S2: `lldb-dap-19`가 여는 init 파일은 `/root/.lldbinit`과 `/root/.lldbinit-lldb-dap`뿐이고 실행 중 `/root`는 tmpfs다(P1 불가). `sourceMap` 대응은 두지 않는다. rust-analyzer는 `lldb-dap` 엔진에 `sourceMap`을 넘기지 않고(S3), 표준 라이브러리 단계 실행은 G3 밖이다 |
| 값 표시 기대값 | 실측 예제 `show()`의 `text` = `"m3b-text"`, `slice` = `"m3b"`, `numbers`의 자식 `[1]` = `7`(큰따옴표 포함, DAP `variables`의 `value` 그대로). S2가 두 편집기에서 이 값을 읽었다(CodeLLDB와 같다). 스크립트 없이 읽은 `text`는 `alloc::string::String @ 0x…`다. `Option`(`maybe`)은 값에 주소가 들어 있어 비교하지 않는다. CodeLLDB보다 한 단계 더 펼쳐야 42가 보이는 것은 알려진 차이로 Task 2가 문서에 적는다 | 설계 G3, R3 |
| 알림 ID | `rustCodelldbLeftover`(5.4, `info`), `rustDebugAdapterMissing`(5.10, `warn`). `prompt-ids.ts`의 `MESSAGE_IDS`에 더한다 | 32자 미만(하네스 로그 가림, `dev-log.ts`) |
| 알림 기록 | `state-keys.ts`의 `noticeShownKey(id: RustDebugNotice) => \`sbuild.noticeShown/${id}\``. 값은 `true` | 설계 5.4 "기록은 알림마다 따로다" |
| 어댑터 확인 | 스크립트 `if [ -x <LLDB_DAP_PATH> ]; then echo present; else echo absent; fi`를 `execScript(name, script, undefined, LIST_TIMEOUT_MS)`로 한 번. 종료 0이고 출력이 `present`면 있음, `absent`면 없음, 그 밖(종료 코드가 0이 아님, 시간 초과의 -1, 다른 출력)은 확인 실패다. 확장 목록 읽기와 묶지 않는다 | `docker exec`의 종료 1은 데몬 오류에도 나오므로 종료 코드만으로 없음을 판단하지 않는다. `listExtensionsScript`는 모든 언어가 쓰므로 바꾸지 않는다 |
| 실측 예제 | `src/main.rs`의 `compute()` 뒤에 `show()`를 둔다(Task 4 Step 3의 줄 표). 실행 설정 `m3b-rust`: `type: lldb-dap`, `request: launch`, `program: ${workspaceFolder}/target/debug/m3b-rust-fixture`, `cwd: ${workspaceFolder}`, `preLaunchTask: m3b-build`. `initCommands`·`disableASLR`·`sourceMap`은 두지 않는다. 작업 `m3b-build`: 셸 작업 `cargo build --bin m3b-rust-fixture` | 설계 5.6. 실행 설정에 키가 있으면 Machine 설정을 덮는다(M5-B2 계획) |
| R2 어댑터 기록 | `debugRun`과 새 두 단계에 `debugType`(선택, 문자열). 있으면 멈춘 세션의 `session.type`이 같아야 통과다. 결과에는 `sessionTypeMatches`(참·거짓)만 남긴다 | 설계 9장. 종류 문자열을 로그에 쓰지 않아도 판단된다 |
| R3 단계 | 새 큐 단계 `debugValues` | 설계 9장 |
| R4 단계 | 새 큐 단계 `lensDebug`. 편집기의 렌즈 목록으로 고른다: 커서를 `lensLine`에 두고 `codelens.showLensesInCurrentLine`, `workbench.action.quickOpenSelectNext`를 `pick`번, `workbench.action.acceptSelectedQuickOpenItem`. rust-analyzer의 렌즈는 Run, Debug 순이라 `pick`은 `1`이다 | 설계 9장 "하네스에 코드 렌즈 디버그 단계를 더할지": 더한다. S3: UI 쪽 확장의 `vscode.executeCodeLensProvider`가 준 rust-analyzer 렌즈에는 두 편집기 모두 명령이 없었다(해석 100개는 60초 안에 답이 없음). 렌즈 목록으로 고르면 두 편집기에서 멈췄다 |
| R5 측정 | 하네스 로그의 `{"type":"prompt","kind":"message","id":…}` 줄을 세션별로 센다. 큐 단계는 더하지 않는다 | 하네스가 모든 알림 ID를 이미 적는다(`dev-harness.ts`) |
| R5b 이미지 | `sbuild-e2e-oldrust:m8`: `FROM sbuild-dev-rust:0.2.6`(bookworm, M8 전 판), 라벨 `project=SchrodingerBuild` | 설계 R5b. `sbuild-e2e-` 접두사와 라벨로 골라 지운다(CLAUDE.md) |
| 판 올림 | Task 2가 `packages/ext-ui/package.json`을 **그때 `origin/master`의 판에서** 하나 올린다(계획을 쓴 때 0.2.6). `sbuild-workspace`와 CLI는 올리지 않는다 | 설계 5.7 |
| 브랜치 | `feat/m8-t<N>-<slug>`. 제목 예: `feat(images): M8 Task 2 Rust 이미지와 lldb-dap 묶음` | AGENTS.md "작업 방식" |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). 스파이크와 실측도 Claude가 한다. 판단은 Grok의 의견을 먼저 받는다(CLAUDE.md).
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`).
- **요청자에게 묻는 것:** 설계 5.8의 멈춤 조건에 걸릴 때만이다. 그때는 다른 방법으로 바꾸지 않고 결과와 선택지를 낸다.
- **병합:** CI 통과, Grok 검토 반영, Cursor 승인 뒤 `gh pr merge <N> --merge`. 위험 high(암호, 서버, 토큰, 키, 마이그레이션) 작업은 없다.
- **순서:** 1 → 2 → 3·4(파일이 겹치지 않아 나란히) → 5. 먼저 병합된 PR이 있으면 다음 PR은 `master`를 받고 CI를 다시 돈다.
- **Docker와 편집기를 쓰는 단계**(Task 1, Task 2 Step 6, Task 4 Step 6, Task 5)는 CLAUDE.md "가상화 자원"과 "실측(e2e)"을 따른다. 자원에는 `project=SchrodingerBuild` 라벨이나 `sbuild-` 접두사를 붙이고 그것으로 골라 지운다. 편집기는 한 번에 하나, 격리 프로필로만 띄운다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **CodeLLDB를 설치하지 않는다(G1).** 어느 편집기·아키텍처의 Rust 묶음에도 `vadimcn.vscode-lldb`가 없다. 볼륨의 CodeLLDB를 지우지 않는다(반목표).
- **디버그 때문에 확장이 실행 파일을 받지 않는다(G2, 반목표).** 컨테이너 권한과 seccomp 프로필, `--ulimit core=1`은 그대로다. ASLR은 C/C++의 Machine 설정 두 키(`lldb-dap.initCommands: ["settings set target.disable-aslr false"]`, `lldb-dap.disableASLR: false`)로만 연다.
- **Rust 전용 명령은 C/C++ 세션에서 돌지 않는다(반목표).** 공유 `lldb-dap.initCommands`에 Rust 명령을 넣지 않는다. `sbuild-watch`에 언어 일을 넣지 않는다.
- **Rust 항목은 `lldb-dap.` 키를 갖지 않는다(5.3).** Rust 항목의 설정은 `rust-analyzer.debug.engine: "llvm-vs-code-extensions.lldb-dap"` 하나, 접두사는 `rust-analyzer.` 하나다.
- **C/C++의 이미지·설정 값·묶음은 바꾸지 않는다(G5).** P2로 공유 `lldb-dap.executable-path`를 바꾸는 것만 예외이고(Task 1 S2), 그래서 Task 5가 C/C++ 디버그를 다시 잰다(R6). C/C++ Dockerfile에서는 틀린 주석만 고친다(Task 2).
- **사용자의 `launch.json`을 만들거나 고치지 않는다.** 문서로 옮기는 법만 안내한다.
- **알림 문구에 경로나 평문 이름이 없다.** 알림은 기다리지 않는다(`void`). 기록은 띄운 뒤에 쓴다.
- **이미지 검사(`TOOL_CHECKS.rust`)에 더한다:** `bash -lc 'command -v lldb-dap'` → `/^\/usr\/local\/bin\/lldb-dap$/m`, `lldb --version` → `/^lldb version 19\./m`, `test -f /usr/local/share/sbuild-rust-lldb/lldb_lookup.py && test -f /usr/local/share/sbuild-rust-lldb/lldb_commands && echo ok` → `/^ok$/m`, `test -x /usr/local/bin/lldb-dap && awk 'NR == 1 { if ($0 == "#!/bin/sh") print "lf"; exit }' /usr/local/bin/lldb-dap` → `/^lf$/m`(진입점의 실행 비트와 LF 줄 끝, Task 1 뒤 더함). 셋째와 넷째는 `['sh', '-c', <스크립트>]`로 부른다. 넷째를 `head`와 `/^#!\/bin\/sh$/m`로 하지 않는 것은, `images/test-images.mjs`가 출력을 `trim()`하고 JS 정규식의 `$`가 `\r` 앞에서도 맞아 CRLF를 놓치기 때문이다(Grok 검토).
- **하네스 결과에는 참·거짓, 개수, 시간, 종료 코드, 줄 번호만 남긴다.** 변수 값과 세션 종류 문자열은 메모리에서 비교만 한다.
- **판단 로직은 `vscode`를 import하지 않는 모듈에 둔다.** 사용자에게 보이는 문구는 한국어, 코드·식별자·주석은 영어다.
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm -r --workspace-concurrency=1 test`, VSIX 패키징 뒤 `node scripts/check-dev-hooks.mjs`, 바꾼 스크립트의 `node --test`, `images/`를 바꾸면 `pnpm images:test`. 숫자를 PR 본문에 적는다.

## Review Focus

1. **볼륨에 CodeLLDB가 남은 사용자의 `"type": "lldb"` 실행 설정:** 사용자는 지금처럼 디버그된다고 기대하지만, CodeLLDB를 지우면 시작하지 않는다. Task 3의 알림이 그것을 말하고, Task 2의 문서가 옮기는 법을 보인다. Task 3의 시험이 알림 문구에 `"type": "lldb"`와 "제거"가 있는지 본다.
2. **C/C++를 먼저 써서 설치할 것이 없는 볼륨:** `ensureLanguageExtension`이 빠진 확장이 없으면 바로 돌아가므로 알림이 빠지기 쉽다. Task 3의 시험이 "설치할 것이 없는 목록"에서도 같은 판단을 하는지 보고, Task 3 Step 4가 판단을 돌아가기 전에 둔다.
3. **옛 바탕의 바꾼 Rust 이미지:** 사용자는 편집이 되니 디버그도 된다고 기대한다. Task 3이 어댑터를 확인하고 알린다. 확인 실패(Docker 오류, 시간 초과)를 없음으로 읽으면 좋은 이미지에서 잘못 안내하므로, Task 3의 시험이 종료 코드 1·-1·이상한 출력을 모두 확인 실패로 보는지 본다.
4. **자기 `initCommands`를 둔 실행 설정:** 값 표시가 남아야 한다(설계 5.5 끝). S2가 두 편집기에서 쟀다(남는다). 진입점의 `--pre-init-command`는 실행 설정의 `initCommands`보다 먼저, 따로 돈다.
5. **실측이 CodeLLDB로 통과하는 것:** 예제가 옛 형식이면 남은 CodeLLDB로 디버그가 된다. Task 4의 시험이 실행 설정의 `type`이 `lldb-dap`이고 Rust 큐의 디버그 단계가 모두 `debugType: "lldb-dap"`을 갖는지 본다.

---

### Task 1: 스파이크 S1–S3와 보고서

버리는 코드다. 스파이크 코드는 세션의 scratchpad에 두고 커밋하지 않는다. 커밋하는 것은 보고서와 이 계획의 값뿐이다.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m8-spikes.md`
- Modify: 이 계획의 "계획에서 정한 값"(바탕 이미지, apt 줄, 값 표시 방법, 값 표시 기대값, 렌즈 줄이 다르면 Task 4의 줄 표), 설계 7.1 끝에 `**[M8 스파이크]**` 문단

**Interfaces:**
- Produces: 바탕 이미지 다이제스트, apt 줄, P1(init 파일 경로) 또는 P2(진입점과 공유 설정 변경 여부), 값 표시 기대값, 렌즈 줄, 스파이크 이미지 크기

- [ ] **Step 1: 조건을 맞춘다**

M5-A 스파이크(`docs/superpowers/reports/2026-12-12-m5a-spikes.md` "조건")처럼 한다. 버리는 이미지 `sbuild-spike-rust:m8`(라벨 `project=SchrodingerBuild`, `io.sbuild.spike=m8`)는 지금 `images/dev-rust/Dockerfile`의 바탕만 `rust:1.88-trixie`로 바꾸고 apt 줄에 `lldb`를 더한 것이다. 컨테이너 인자는 `run-flags.json`과 같고(seccomp 프로필 포함), 실측 예제(`scripts/e2e/fixtures/m3b/rust`)에 Task 4 Step 3의 `show()`를 더해 `/workspace`에 넣는다.

- [ ] **Step 2: S1 이미지와 ASLR**

컨테이너 안에서 `lldb-dap-19 --version`이 19, `bash -lc 'command -v cargo'`가 `/usr/local/cargo/bin/cargo`, `cargo build --bin m3b-rust-fixture`가 종료 0인지 본다. `dpkg -s python3-lldb-19`로 Python 모듈이 함께 왔는지 적는다. 편집기 한 곳(Cursor)에서 Task 4의 `m3b-rust` 실행 설정과 Machine 설정(지금 `machineSettings()` 그대로)으로 22행에 멈추고 `answer`가 `42`인지 본다. 이미지 크기(`docker image inspect -f '{{.Size}}'`)를 지금 `sbuild-dev-rust:0.2.6`과 함께 적는다.

멈춤: ASLR 설정 둘로도 `personality set failed`면 설계 5.8의 첫 항목이다.

- [ ] **Step 3: S2 값 표시**

1. `lldb-19 -b`로 예제를 띄워 `show()` 마지막 줄에 멈추고, 두 스크립트를 불러 `frame variable text slice numbers maybe`의 출력이 내용(`"m3b-text"`, `"m3b"`, `[0] = 6`, `[1] = 7`, `Some`의 42)으로 보이는지 본다. 불러오기 전 출력(구조체 모양)도 적는다.
2. 새 tmpfs `/root`에서 `strace -f -e trace=openat lldb-dap-19 < /dev/null`(또는 짧은 초기화 요청)로 여는 init 파일 경로를 모두 적는다. 실행 중 tmpfs가 가리지 않는 경로가 있으면 P1이다.
3. P1 경로가 없으면 `lldb-dap-19 --help`에서 시작 전 명령 옵션을 찾고 P2 진입점을 시험한다. Open VSX·마켓의 `lldb-dap`이 PATH의 `lldb-dap`과 `lldb-dap.executable-path` 가운데 무엇을 쓰는지(확장의 `out/extension.js`)를 적는다. 설정이 먼저면 공유 설정을 `/usr/local/bin/lldb-dap`으로 바꿔야 한다고 적는다.
4. 두 편집기의 변수 화면에서(버리는 확장의 DAP `variables`) 네 형식을 확인한다. 실행 설정에 자기 `initCommands: ["settings set target.disable-aslr false"]`를 둔 변형에서도 표시가 남는지 본다.

멈춤: P1·P2가 모두 안 되면 설계 5.8의 둘째 항목이다.

- [ ] **Step 4: S3 rust-analyzer 코드 렌즈**

**[M8 스파이크]** 아래 `vscode.executeCodeLensProvider`로는 렌즈 명령을 받지 못해 편집기의 렌즈 목록으로 쟀다(보고서 S3, "계획에서 정한 값"의 R4 단계).

두 편집기(Cursor의 고정 rust-analyzer 0.3.3113, VS Code 마켓 판)에서 Machine 설정에 `rust-analyzer.debug.engine: "llvm-vs-code-extensions.lldb-dap"`를 더한다. 볼륨에 CodeLLDB가 함께 있는 상태로, 버리는 확장이 `vscode.executeCodeLensProvider`로 `src/main.rs`의 렌즈를 받아 `rust-analyzer.debugSingle` 렌즈(`main`과 시험 `adds`)를 그 인자로 부른다. 세션 종류가 `lldb-dap`이고 중단점(22행, 53행)에 멈추는지, 렌즈가 놓인 줄(1부터)을 적는다. `sourceMap`(두 원소 배열의 배열)을 두 편집기의 `lldb-dap` 판이 받는지 적는다.

멈춤: 어느 편집기에서든 코드 렌즈 디버그가 `lldb-dap`으로 멈추지 않으면 설계 5.8의 셋째 항목, Cursor가 마켓의 `lldb-dap`을 설치하지 못하면 넷째 항목이다.

- [ ] **Step 5: 보고서와 값을 커밋한다**

보고서에는 판, 시간, 참·거짓, 경로(이미지 안의 것만), 크기를 적는다. 변수 값은 예제의 고정 문자열만 적는다. 자원을 지운다(`docker ps -a --filter label=io.sbuild.spike=m8`, 이미지 `sbuild-spike-rust:m8`, 격리 프로필). 브랜치 `feat/m8-t1-spikes`, 제목 `docs(report): M8 Task 1 스파이크 S1–S3`.

---

### Task 2: 이미지, 묶음, Machine 설정, 문서

**Files:**
- Create: `images/dev-rust/lldb-dap`(진입점)
- Modify: `images/dev-rust/Dockerfile`, `images/dev-cpp/Dockerfile`(주석만), `images/image-checks.mjs`(`TOOL_CHECKS.rust`)
- Modify: `packages/ext-ui/src/languages.ts`(`LLDB_DAP_PATH`, Rust 항목, `skipNotice` 문구, C/C++ 설정이 상수를 씀)
- Modify: `packages/ext-ui/package.json`(판)
- Test: `packages/ext-ui/test/languages.test.ts`, `extension-bundles.test.ts`, `container.test.ts`, `images/image-checks.test.mjs`
- Modify: `docs/extension.md`(설계 5.9의 첫 항목 가운데 알림 문단과 메모리 실측값을 뺀 것), `docs/operations/offline-mirror.md`, `docs/operations/plaintext-locations.md`
- Modify: `docs/superpowers/specs/2026-11-28-m3b-dev-loop-design.md`(5.2, 5.3, 5.4, 9장 L3, 11장), `docs/superpowers/specs/2026-12-12-m5-languages-design.md`("Rust의 디버거는 바꾸지 않는다" 문장), 로드맵 W10 순서 2: 각각 `**[M8 구현]**` 문단

**Interfaces:**
- Consumes: Task 1의 값(바탕 이미지, apt 줄, P1/P2)
- Produces: `export const LLDB_DAP_PATH: string`(`languages.ts`), 이미지 `sbuild-dev-rust:<새 sbuild-ui 판>`(어댑터 `/usr/local/bin/lldb-dap`, 표시 스크립트 폴더 `/usr/local/share/sbuild-rust-lldb`)

- [ ] **Step 1: 실패하는 시험을 쓴다**

`languages.test.ts`:
- 새 시험 `Rust bundles carry lldb-dap and never CodeLLDB`: `LANGUAGES.rust.bundle`의 세 경우가 다음과 같다.
  - `('code', 'amd64')` → `{ items: [{ id: 'rust-lang.rust-analyzer', from: 'gallery' }, { id: 'llvm-vs-code-extensions.lldb-dap', from: 'gallery' }], skipped: [] }`
  - `('cursor', 'amd64')` → `{ items: [{ id: 'rust-lang.rust-analyzer', from: 'vsix', resource: RUST_ANALYZER_VSIX }, { id: 'llvm-vs-code-extensions.lldb-dap', from: 'gallery' }], skipped: [] }`
  - `('cursor', 'arm64')`와 `('cursor', undefined)` → `{ items: [{ id: 'llvm-vs-code-extensions.lldb-dap', from: 'gallery' }], skipped: ['rust-lang.rust-analyzer'] }`
  - 어느 경우에도 `items`에 `vadimcn.vscode-lldb`가 없다.
- 새 시험 `Rust settings pick lldb-dap for rust-analyzer and own no lldb-dap key`: `LANGUAGES.rust.settings`가 `{ 'rust-analyzer.debug.engine': 'llvm-vs-code-extensions.lldb-dap' }`, `settingPrefixes`가 `['rust-analyzer.']`다. `Object.keys(LANGUAGES.rust.settings).some((k) => k.startsWith('lldb-dap.'))`은 거짓이다.
- 새 시험 `the C/C++ adapter path is LLDB_DAP_PATH`: `LANGUAGES.cpp.settings['lldb-dap.executable-path'] === LLDB_DAP_PATH`이고 `LLDB_DAP_PATH === '/usr/local/bin/lldb-dap'`다(Task 1: P2).
- `skipNotice` 시험: `LANGUAGES.rust.skipNotice?.text`가 `'SchrodingerBuild: 이 컨테이너의 아키텍처에는 Cursor용 rust-analyzer가 없어 설치하지 않습니다. 디버거(lldb-dap)만 설치합니다.'`이고 `CodeLLDB`를 담지 않는다.
- 있는 시험 가운데 Rust의 CodeLLDB를 기대하는 것(`extension-bundles.test.ts`의 `languageBundle lists each editor's extensions`, 생략 알림 시험)을 위 값으로 바꾼다.

`container.test.ts`: 있는 시험 `machineSettings has the three autosave values from design 7`의 전체 객체 비교(`toEqual`)에 `'rust-analyzer.debug.engine': 'llvm-vs-code-extensions.lldb-dap'`을 더한다. C/C++의 `lldb-dap.*` 세 키 가운데 `lldb-dap.executable-path`는 `'/usr/local/bin/lldb-dap'`으로 바꾸고 나머지 둘은 지금 값 그대로다(Grok 검토: 이 비교를 고치지 않으면 Step 4가 통과하지 못한다). 같은 파일의 `machineSettings carries the C/C++ keys`(`lldb-dap.executable-path` 기대값)와 `languages.test.ts`의 C/C++ 설정 표(지금 68행)도 `'/usr/local/bin/lldb-dap'`으로 바꾼다(PR #226 Grok 검토).

`images/image-checks.test.mjs`: `rust checks are the ones checkTools ran`의 기대 목록 끝에 Global Constraints의 네 검사를 `plain()` 모양으로 더한다.

- [ ] **Step 2: 시험이 실패하는지 본다**

Run: `pnpm --filter sbuild-ui test test/languages.test.ts test/extension-bundles.test.ts test/container.test.ts` 그리고 `node --test images/image-checks.test.mjs`
Expected: 새 시험과 바꾼 시험이 FAIL(CodeLLDB가 있음, 설정이 비어 있음, 검사 수가 다름)

- [ ] **Step 3: 구현한다**

- `languages.ts`: `LLDB_DAP_PATH`를 내보내고 C/C++ 설정이 그것을 쓴다. `CODELLDB` 상수를 지우고 `LLDB_DAP = 'llvm-vs-code-extensions.lldb-dap'`을 둔다(C/C++ 묶음도 이 상수를 쓴다). Rust 항목의 `bundle`·`settingPrefixes`·`settings`·`skipNotice`를 Step 1대로 바꾼다. C/C++ 설정의 주석에 "Rust uses these too (M8): both images have LLDB_DAP_PATH, a link to lldb-dap-19 in the C/C++ image and an entry script that loads the Rust value display in the Rust image"를 더한다. Rust `bundle`의 주석에서 CodeLLDB를 지운다.
- `images/dev-rust/lldb-dap`: "값 표시 방법"의 진입점 스크립트. 첫 줄 뒤에 영어 주석 한 줄(Rust 값 표시, 설계 5.5 P2)을 둔다.
- `images/dev-rust/Dockerfile`: 바탕과 apt 줄은 "계획에서 정한 값"대로. 진입점의 `COPY`와 `chmod` 줄과 그 주석(확장이 `lldb-dap.executable-path`를 PATH보다 먼저 읽고, 그 설정이 이 경로를 가리킨다), 표시 스크립트 폴더 링크(`RUN ln -s "$(rustc --print sysroot)/lib/rustlib/etc" /usr/local/share/sbuild-rust-lldb`). 나머지 줄은 그대로다.
- `images/dev-cpp/Dockerfile`: 링크 줄의 주석만 고친다("The lldb-dap extension finds this name on PATH before it reads lldb-dap.executable-path"는 틀렸다. 확장은 설정을 먼저 읽고, 그 설정이 이 경로를 가리키며, Rust 이미지의 같은 경로는 진입점이다). 동작은 그대로다.
- `images/image-checks.mjs`: `TOOL_CHECKS.rust` 끝에 네 검사.
- `packages/ext-ui/package.json`: 판을 하나 올린다.

- [ ] **Step 4: 시험이 통과하는지 본다**

Run: Step 2의 명령
Expected: PASS

- [ ] **Step 5: 문서를 고친다**

- `docs/extension.md`:
  - "실행·시험·디버그"의 Rust 예: 계획의 실행 설정 모양(`"type": "lldb-dap"`, `program`, 셸 `preLaunchTask`)과 `tasks.json`의 셸 빌드 작업. 실행 설정 없이 rust-analyzer 코드 렌즈의 Run·Debug로도 된다는 것. `"type": "lldb"` 설정은 CodeLLDB가 볼륨에 있는 동안만 동작한다는 것과 바꾸는 법. 자기 `initCommands`를 쓰면 ASLR 줄을 함께 넣으라는 C/C++ 안내가 Rust에도 해당한다는 것.
  - 기본 개발 이미지 표의 `rust` 행(trixie, `lldb-dap`), 언어 확장 표(Rust: rust-analyzer와 `lldb-dap`, 신뢰는 LLVM 게시자), rust-analyzer 문단의 "CodeLLDB만 설치한다" → "`lldb-dap`만 설치한다".
  - "컨테이너 안 편집기 설정": `lldb-dap.*`이 Rust에도 쓰인다는 것, `lldb-dap.executable-path` 줄(지금 527행)의 값을 `/usr/local/bin/lldb-dap`으로(C/C++ 이미지에서는 `lldb-dap-19`로의 링크, Rust 이미지에서는 값 표시를 불러오는 진입점), `rust-analyzer.debug.engine`과 작업 공간 설정으로 덮는 법.
  - 기본 개발 이미지 표의 `cpp` 행과 언어 확장 표의 C/C++ 행은 그대로 맞다(링크와 `lldb-dap-19`).
  - Rust 값 표시의 알려진 차이: `Option`은 지금 변형과 값이 보이지만 CodeLLDB보다 한 단계 더 펼쳐야 한다(Task 1 S2).
  - "바꾼 개발 이미지": 0.2.1 문단과 같은 모양으로 "새 판(이 PR의 판) 전의 `sbuild-dev-rust`를 바탕으로 만든 이미지에는 `lldb-dap`이 없어 Rust 디버그가 되지 않으므로 다시 만든다. 바탕이 bookworm에서 trixie로 바뀌어 더한 패키지의 판이 다를 수 있다."
- `docs/operations/offline-mirror.md`: Rust의 apt 줄(`lldb`, 진입점, 스크립트 폴더), `FROM` 다이제스트 표, "Rust 디버그는 실행 중에 받지 않는다".
- `docs/operations/plaintext-locations.md`: `lldb-dap` 19의 비정상 종료 줄에 Rust를 더한다.
- 설계 문서 셋에 `**[M8 구현]**` 문단(이 PR의 판, CodeLLDB 대신 `lldb-dap`, 상위 문서의 판단이 바뀐 곳).

- [ ] **Step 6: 이미지를 실제로 잰다**

Run: `pnpm images:test`
Expected: Rust를 포함한 모든 이미지가 1–11번 통과(11번은 코어 덤프 검사). 새 `TOOL_CHECKS.rust` 네 검사 통과. 만든 이미지 크기를 PR 본문에 적는다. 이 단계에서 만든 이미지는 `sbuild-` 태그이므로 PR 뒤에 지운다.

- [ ] **Step 7: 검사하고 커밋한다**

Global Constraints "PR 전에"를 모두 돌린다. 브랜치 `feat/m8-t2-image-bundle`, 제목 `feat(images): M8 Task 2 Rust 이미지와 lldb-dap 묶음`.

---

### Task 3: 남은 CodeLLDB 알림과 어댑터 없음 알림

**Files:**
- Modify: `packages/ext-ui/src/extension-bundles.ts`(판단, 문구, 확인 스크립트)
- Modify: `packages/ext-ui/src/container-window.ts`(`ensureLanguageExtension`)
- Modify: `packages/ext-ui/src/prompt-ids.ts`(`MESSAGE_IDS`), `packages/ext-ui/src/state-keys.ts`(`noticeShownKey`)
- Test: `packages/ext-ui/test/extension-bundles.test.ts`, `packages/ext-ui/test/state-keys.test.ts`
- Modify: `docs/extension.md`(남은 CodeLLDB 알림과 어댑터 없음 알림 문단, 알림 표가 있으면 그 행)

**Interfaces:**
- Consumes: `LLDB_DAP_PATH`(Task 2), `extensionInListing`(`container.ts`), `LIST_TIMEOUT_MS`(`container-window.ts`)
- Produces:
  - `export type RustDebugNotice = 'rustCodelldbLeftover' | 'rustDebugAdapterMissing'`
  - `export type AdapterState = 'present' | 'absent' | 'unknown'`
  - `export function rustAdapterScript(): string`
  - `export function adapterState(result: { code: number; stdout: string }): AdapterState`
  - `export function rustDebugNotice(input: { lang: DevImage; listing: { code: number; stdout: string }; adapter: AdapterState; shown: Record<RustDebugNotice, boolean> }): RustDebugNotice | undefined`
  - `export const RUST_DEBUG_NOTICE_TEXT: Record<RustDebugNotice, string>`
  - `noticeShownKey(id: RustDebugNotice): string`(`state-keys.ts`)

- [ ] **Step 1: 실패하는 시험을 쓴다** (`extension-bundles.test.ts`)

목록 상수: `WITH = 'vadimcn.vscode-lldb-1.11.4\nllvm-vs-code-extensions.lldb-dap-0.4.1\n<구분자>\n'`(구분자는 `container.ts`의 `OBSOLETE_SEPARATOR` 값 `--sbuild-obsolete--`. 내보내지 않는 상수라 시험은 글자로 쓴다), `OBSOLETE_ONLY` = 같은 목록에 `.obsolete`가 `{"vadimcn.vscode-lldb-1.11.4":true}`, `WITHOUT` = `lldb-dap` 폴더만. `none = { rustCodelldbLeftover: false, rustDebugAdapterMissing: false }`.

- `rust with the adapter and CodeLLDB in the listing gets the CodeLLDB notice`: `rustDebugNotice({ lang: 'rust', listing: { code: 0, stdout: WITH }, adapter: 'present', shown: none })` → `'rustCodelldbLeftover'`.
- `a CodeLLDB marked obsolete does not count`: `OBSOLETE_ONLY` → `undefined`.
- `nothing to install still gets the notice`: `WITH`(lldb-dap 이미 있음, `bundleToInstall(..., rust items)`에 lldb-dap 없음을 함께 확인)에서 `'rustCodelldbLeftover'`.
- `other languages never get either notice`: `lang: 'cpp'`, `adapter: 'absent'`, `WITH` → `undefined`.
- `a failed listing blocks only the CodeLLDB notice`: `{ code: 1, stdout: '' }`와 `present` → `undefined`. 같은 목록과 `absent` → `'rustDebugAdapterMissing'`.
- `no adapter: the adapter notice and never the CodeLLDB one`: `WITH`와 `absent` → `'rustDebugAdapterMissing'`.
- `an unknown adapter check shows nothing`: `WITH`와 `unknown` → `undefined`. `absent`가 아닌 한 어댑터 알림이 없다.
- `each notice keeps its own record`: `shown: { rustCodelldbLeftover: true, rustDebugAdapterMissing: false }`와 `absent` → `'rustDebugAdapterMissing'`. `shown: { rustCodelldbLeftover: false, rustDebugAdapterMissing: true }`와 `present`, `WITH` → `'rustCodelldbLeftover'`. 같은 알림이 이미 띄워졌으면 → `undefined`.
- `adapterState reads only a clean answer`: `{ code: 0, stdout: 'present\n' }` → `'present'`, `{ code: 0, stdout: 'absent\n' }` → `'absent'`, `{ code: 1, stdout: '' }`·`{ code: -1, stdout: '' }`·`{ code: 0, stdout: 'x' }` → `'unknown'`(Review Focus 3).
- `rustAdapterScript checks LLDB_DAP_PATH`: 반환이 `` `if [ -x ${LLDB_DAP_PATH} ]; then echo present; else echo absent; fi` ``.
- `the notice texts name no path`: 두 문구에 `/`가 없다. CodeLLDB 문구는 `vadimcn.vscode-lldb`, `"type": "lldb"`, `제거`를 담는다(Review Focus 1). 어댑터 문구는 `sbuild-dev-rust`와 `다시 만드세요`를 담는다.
- `state-keys.test.ts`의 새 시험 `noticeShownKey keeps one record per notice`: `noticeShownKey('rustCodelldbLeftover') === 'sbuild.noticeShown/rustCodelldbLeftover'`이고 두 ID의 키가 다르다. `extension-bundles.test.ts`에서 두 ID가 `MESSAGE_IDS`에 있고 32자 미만이다.

- [ ] **Step 2: 시험이 실패하는지 본다**

Run: `pnpm --filter sbuild-ui test test/extension-bundles.test.ts test/state-keys.test.ts`
Expected: FAIL(`rustDebugNotice`, `noticeShownKey`가 없음)

- [ ] **Step 3: 판단을 구현한다** (`extension-bundles.ts`, `prompt-ids.ts`, `state-keys.ts`)

`rustDebugNotice`의 순서: Rust가 아니면 없음 → `adapter === 'unknown'`이면 없음 → `absent`면 어댑터 알림(이미 띄웠으면 없음) → 목록 실패면 없음 → 목록에 CodeLLDB(`extensionInListing`)가 있고 아직 띄우지 않았으면 CodeLLDB 알림. 문구는 설계 5.4와 5.10의 예문 그대로다(경로는 넣지 않는다).

- [ ] **Step 4: `ensureLanguageExtension`에 잇는다** (`container-window.ts`)

확장 목록을 읽은 직후, `this.ending` 확인 뒤, `listingFailed` 분기와 `missing.length === 0` 반환보다 **앞에**(Review Focus 2) `await this.rustDebugNotices(devImage, listing)`를 둔다. 이 메서드는 Rust일 때만 `execScript(this.name, rustAdapterScript(), undefined, LIST_TIMEOUT_MS)`를 한 번 부르고(던지면 `unknown`), 두 기록을 `globalState`에서 읽어 판단한다. 알림이 있으면 `void this.ctx.prompts.message(id, id === 'rustDebugAdapterMissing' ? 'warn' : 'info', RUST_DEBUG_NOTICE_TEXT[id], undefined)` 뒤 `await globalState.update(noticeShownKey(id), true)`. 로그에는 고정 문구(`rust debug notice: <id>`, `rust debug adapter check: present|absent|unknown`)만 쓴다. 설치 여부와 순서는 바꾸지 않는다.

- [ ] **Step 5: 시험이 통과하는지 본다**

Run: `pnpm --filter sbuild-ui test`
Expected: PASS

- [ ] **Step 6: 문서를 고치고 커밋한다**

`docs/extension.md`에 두 알림(언제 뜨는지, 프로필마다 한 번, 따로 기록, 지우는 것은 사용자). Global Constraints "PR 전에"를 돌린다. 브랜치 `feat/m8-t3-notices`, 제목 `feat(ext-ui): M8 Task 3 남은 CodeLLDB와 어댑터 없음 알림`.

---

### Task 4: 실측 예제, 큐, 하네스 단계

**Files:**
- Modify: `scripts/e2e/fixtures/m3b/rust/src/main.rs`, `scripts/e2e/fixtures/m3b/rust/.vscode/launch.json`, `.vscode/tasks.json`
- Create: `scripts/e2e/fixtures/m3b/rust-old-image/`(`schrodinger.yml`, `Cargo.toml`, `src/main.rs`), `scripts/e2e/m3b/queue-m8-old-image-import.json`, `scripts/e2e/m3b/queue-m8-old-image.json`
- Modify: `scripts/e2e/m3b/queue-rust.json`, `scripts/e2e/README.md`
- Modify: `packages/ext-ui/src/dev-debug.ts`, `packages/ext-ui/src/dev-queue.ts`, `packages/ext-ui/src/dev-harness.ts`
- Test: `packages/ext-ui/test/dev-debug.test.ts`, `packages/ext-ui/test/dev-queue.test.ts`

**Interfaces:**
- Consumes: Task 1의 값 표시 기대값과 렌즈 줄
- Produces:
  - `dev-debug.ts`: `export async function valueEquals(session: DapSession, frameId: number, variable: string, child: string | undefined, expect: string): Promise<{ found: boolean; matches: boolean }>`. `variableEquals`는 `valueEquals(…, undefined, …)`가 된다.
  - 큐 단계: `debugRun`에 `debugType?: string`. `{ step: 'debugValues'; config: string; file: string; line: number; values: Array<{ variable: string; child?: string; expect: string }>; debugType?: string; timeoutMs: number }`. `{ step: 'lensDebug'; file: string; lensLine: number; pick: number; line: number; debugType?: string; timeoutMs: number }`. `pick`은 그 줄 렌즈 목록에서 0부터 센 자리다.

- [ ] **Step 1: 실패하는 시험을 쓴다**

`dev-debug.test.ts`(가짜 `DapSession`, `scopes`·`variables` 응답 표):
- `valueEquals reads a child by name`: `numbers`(`variablesReference: 9`)의 자식 `[1]` 값이 `7`이면 `{ found: true, matches: true }`, `8`을 기대하면 `{ found: true, matches: false }`.
- `a missing child is not found`: 자식 `[5]` → `{ found: false, matches: false }`. 자식이 없는 변수(`variablesReference: 0`)의 자식 → `{ found: false, matches: false }`(요청을 보내지 않는다).
- `variableEquals is unchanged`: 있는 시험이 그대로 통과한다.

`dev-queue.test.ts`:
- `debugValues parses`: 위 모양을 받는다. `values`가 비었거나 9개 이상, `variable`·`child`가 `IDENTIFIER`·`/^\[\d{1,4}\]$|^[A-Za-z_][A-Za-z0-9_]{0,63}$/`가 아니거나, `expect`가 비었거나 200자를 넘으면 `QueueError`.
- `lensDebug parses`: 위 모양을 받는다. `pick`은 0–9의 정수, `lensLine`·`line`은 1 이상. `command` 키는 받지 않는다(`QueueError`). `debugType`은 `/^[a-z][a-z0-9-]{0,63}$/`(세 단계 공통).
- `the Rust queue measures lldb-dap`: `queue-rust.json`을 읽어
  - `wait-extensions.sh`를 부르는 모든 단계의 인자에 `llvm-vs-code-extensions.lldb-dap`이 있고 `vadimcn.vscode-lldb`가 없다.
  - `debugRun`·`debugValues`·`lensDebug` 단계가 모두 `debugType: 'lldb-dap'`이다(Review Focus 5). 둘째 세션 첫 `debugRun`의 `timeoutMs`는 `1800000` 그대로다.
  - 첫 세션(`stopEditing` 전)에 `containerCheck` `b9-first-session-lldb-dap`, `runTask m3b-build`, `continueOnFail: true`인 `debugRun`이 이 순서로 있다.
  - `debugValues` 하나(`file: 'src/main.rs'`, `line: 33`, 값 셋은 "계획에서 정한 값"), `lensDebug` 둘(`lensLine` 37→`line` 22, `lensLine` 52→`line` 53, `pick: 1`)이 둘째 세션 `debugRun` 뒤, `debugInputs` 앞에 있다.
  - `secretScan` 바로 앞에 `r-no-download`가 있고 `argv`가 `queue-cpp.json`의 `c-no-download`와 같다.
- `the Rust fixture launches through lldb-dap`: `fixtures/m3b/rust/.vscode/launch.json`의 `m3b-rust`가 "계획에서 정한 값"의 키만 갖는다(`initCommands`, `disableASLR`, `cargo`, `sourceMap` 없음). `tasks.json`에 `m3b-build`(`type: shell`, `command: 'cargo build --bin m3b-rust-fixture'`)가 있다.
- `the old-image queues`: 두 큐가 구문 분석된다. `queue-m8-old-image-import.json`의 최상위 `importSource`는 `{{fixture:rust-old-image}}`다. `queue-m8-old-image.json`에는 `importSource`와 `sbuild.importCode`가 없고(가져오기 없이 `startEditing`), `writeFile` `schrodinger.yml`(내용 `devImage: rust\n`)이 첫 `stopEditing` 앞에 있다. 이 시험이 쓰는 자리표시자 채우기(`dev-queue.test.ts`의 `fill`)는 지금 `fixture:[a-z]+`만 받으므로 `fixture:[a-z0-9-]+`로 넓힌다(Grok 검토).

- [ ] **Step 2: 시험이 실패하는지 본다**

Run: `pnpm --filter sbuild-ui test test/dev-debug.test.ts test/dev-queue.test.ts`
Expected: FAIL

- [ ] **Step 3: 예제를 바꾼다**

`src/main.rs`의 26행(빈 줄) 뒤에 다음 아홉 줄(마지막은 빈 줄)을 넣고, `main`의 출력 줄을 `println!("{} {}", add(compute(), i32::from(found)), show());`로 바꾼다.

```rust
/// The value display measurement (M8 R3) stops on the last line of this function.
fn show() -> usize {
    let text = String::from("m3b-text");
    let slice: &str = &text[..3];
    let numbers = vec![6, 7];
    let maybe = Some(42);
    text.len() + slice.len() + numbers.len() + maybe.unwrap_or(0) as usize
}

```

그 뒤 줄: 22 `let answer = 42;`(그대로), 33 `show()`의 마지막 줄, 37 `async fn main() {`, 52 `fn adds() {`, 53 `assert_eq!(add(2, 3), 5);`. Task 1이 렌즈 줄을 다르게 적었으면 그 값을 쓴다. `launch.json`과 `tasks.json`은 "계획에서 정한 값"대로다.

R5b 예제 `rust-old-image/`: `schrodinger.yml`은 `devImage: sbuild-e2e-oldrust:m8\n`, `Cargo.toml`은 이름 `m8-old-image`·판 `0.1.0`·`edition = "2021"`, `src/main.rs`는 `fn main() {}\n`이다.

- [ ] **Step 4: 하네스와 큐를 구현한다**

- `dev-queue.ts`: 두 단계와 `debugType`의 구문 분석.
- `dev-harness.ts`:
  - `startAndWaitStop`에서 멈춤을 기다리는 부분을 `waitStop(deadline, started)`로 뗀다.
  - `debugRun`: `debugType`이 있으면 `sessionTypeMatches = stop.session.type === step.debugType`를 `ok`에 더하고 결과에 남긴다.
  - `debugValues`: 중단점을 두고 `startAndWaitStop` → 첫 프레임이 `file:line`인지 → 값마다 `valueEquals`. 결과는 `stopped`, `atBreakpoint`, `found`·`matches` 배열(참·거짓), `sessionTypeMatches`, `elapsedMs`. 끝나면 중단점을 지우고 디버그를 멈춘다.
  - `lensDebug`: 문서를 열어 보이고, `file`:`line`(렌즈 줄이 아니라 멈출 줄, 22와 53)에 중단점을 두고, `debugRun`처럼 `onDidStartDebugSession` 구독(`started`)을 **렌즈를 고르기 전에** 건다(`waitStop`은 그 구독이 모은 세션의 프레임만 받는다).
    - 시도 하나: 커서를 `lensLine`의 첫 칸에 두고 보이게 한 뒤 `workbench.action.focusActiveEditorGroup`. 1초 뒤 `codelens.showLensesInCurrentLine`을 부르되 기다리지 않는다(빠른 선택이 닫힐 때 끝나는 명령이다. 거부는 잡아서 버린다). 1.5초 뒤 `workbench.action.quickOpenSelectNext`를 `pick`번(사이 0.3초), 그다음 `workbench.action.acceptSelectedQuickOpenItem`. 이 두 명령에는 각각 5초 상한을 둔다. 목록의 첫 항목이 처음에 골라져 있으므로 `pick: 1`은 Debug다. 그 뒤 `waitStop(Math.min(deadline, Date.now() + 45_000), started)`.
    - 멈추지 않았고 `started`가 비어 있으면(디버그 세션이 하나도 시작하지 않음) `workbench.action.closeQuickOpen` 뒤 마감까지 다시 시도한다(Task 1: Cursor의 시험 렌즈는 두 번째 시도에서 멈췄다). 세션이 시작했으면 다시 고르지 않고 `waitStop(deadline, started)`만 한다. Run을 잘못 고르면 디버그 세션 없이 프로그램이나 시험이 돌고 끝나므로 다음 시도가 다시 고른다.
    - `finally`에서 구독을 풀고, 중단점을 지우고, 디버그를 멈추고, 빠른 선택을 닫는다(`debugValues`처럼 다음 단계가 살아 있는 세션을 만나지 않게).
    - 결과는 `stopped`, `attempts`, `atBreakpoint`, `sessionTypeMatches`, `elapsedMs`. 렌즈 이름과 실행 정보는 로그에 쓰지 않는다.
- `queue-rust.json`: Step 1의 "the Rust queue measures lldb-dap"대로. 첫 세션 셋은 B6 검사 뒤, 첫 `stopEditing` 앞이다: `b9-first-session-lldb-dap`(`wait-extensions.sh` `llvm-vs-code-extensions.lldb-dap`, `timeoutMs: 1000000`), `runTask m3b-build`(`timeoutMs: 1800000`), `debugRun m3b-rust` 22행 `answer`=`42`(`timeoutMs: 1800000`, `continueOnFail: true`). 둘째 세션 B9의 두 ID는 `rust-lang.rust-analyzer`, `llvm-vs-code-extensions.lldb-dap`이다. 새 단계의 `timeoutMs`는 `debugValues` 900000, `lensDebug` 둘 다 900000이다.
- `queue-m8-old-image-import.json`: `queue-rust.json`과 같은 모양이다. 최상위 `importSource: "{{fixture:rust-old-image}}"`. `connect` → `command sbuild.importCode`(`account: "dev1"`, `answers: { "devImage": "rust" }`. 가져오는 첫 세션은 고르기로 기본 이미지를 쓰고, `schrodinger.yml`은 다음 시작부터 읽힌다(`scripts/e2e/README.md`, `container.ts`의 `chooseDevImage`)) → `waitFor wsEngineRunning` → `stopEditing`.
- `queue-m8-old-image.json`: `connect` → `startEditing`(`switchTimeoutMs: 1800000`) → `waitFor wsEngineRunning` → `wait 60000` → `writeFile schrodinger.yml`(`devImage: rust\n`) → `stopEditing` → `startEditing` → `waitFor wsEngineRunning` → `wait 60000` → `stopEditing`.
- `scripts/e2e/README.md`: `queue-rust.json` 행의 디버그 설명(`lldb-dap`, 첫 세션 디버그, `debugValues`, `lensDebug`, `r-no-download`)과 R5b 두 큐 행, `sbuild-e2e-oldrust:m8`을 만들고 지우는 명령.

- [ ] **Step 5: 시험이 통과하는지 본다**

Run: `pnpm --filter sbuild-ui test` 그리고 `node --test scripts/e2e/m3b-render.test.mjs scripts/e2e/m3b.test.mjs`
Expected: PASS

- [ ] **Step 6: 예제를 실제로 빌드한다**

Task 2의 이미지에서 `docker run --rm --label project=SchrodingerBuild -v <예제>:/src:ro sbuild-dev-rust:<판> bash -lc 'cp -r /src /tmp/w && cd /tmp/w && cargo build --bin m3b-rust-fixture && cargo test'`가 종료 0이다(네트워크 필요). `show()` 때문에 경고가 늘지 않았는지 본다.

- [ ] **Step 7: 검사하고 커밋한다**

Global Constraints "PR 전에"를 돌린다(`dev-harness.ts`가 바뀌므로 `pnpm --filter sbuild-ui package:dev`가 되는지와 `check-dev-hooks.mjs`). 브랜치 `feat/m8-t4-e2e-fixture`, 제목 `feat(e2e): M8 Task 4 lldb-dap 실측 예제와 하네스 단계`.

---

### Task 5: 실측 R1–R7과 보고서

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m8-e2e.md`
- Modify: `docs/extension.md`(Rust 메모리 권장 실측값), 로드맵 W10 순서 2(**끝**과 보고서 링크), 설계 7.2 끝에 `**[M8 실측]**` 문단(편차가 있으면)

**Interfaces:**
- Consumes: Task 2–4가 모두 병합된 `master`

- [ ] **Step 1: 조건을 맞춘다**

`master`에서 `pnpm --filter sbuild-ui package:dev`. `onprem.mjs up`. 측정 전 각 편집기 확장 볼륨(`sbuild-cursor-ext`, `sbuild-code-ext`)의 `rust-lang.rust-analyzer`, `llvm-vs-code-extensions.lldb-dap`, `vadimcn.vscode-lldb` 폴더와 `.obsolete`를 적는다(R1, R5). 계획을 쓴 2026-12-15에는 두 볼륨 모두 셋이 있었다. R5가 재는 "설치할 것이 없음"과 남은 CodeLLDB 알림은 VS Code 볼륨에 셋이 모두 있어야 성립한다. rust-analyzer나 `lldb-dap`이 없으면 버리는 프로필로 Rust 큐를 한 번 먼저 돌려 채운다. CodeLLDB가 없으면 `sbuild`가 설치하지 않으므로 그 편집기에서는 알림 항목을 잴 수 없다고 적고, CodeLLDB가 있는 편집기로 R5를 잰다. `%TEMP%\wsl-crashes`의 파일 목록을 적는다(R7). `sbuild-dev-rust:0.2.6`이 없으면 `v0.2.6` 태그의 `images/`로 만들고, `sbuild-e2e-oldrust:m8`을 만든다(README 명령).

- [ ] **Step 2: 실측한다**

| 실측 | 어떻게 | 무엇을 보면 통과인가 |
|---|---|---|
| R1 | Cursor 새 프로필로 `queue-rust.json` | 설치 로그·알림 문구에 CodeLLDB 설치가 없다. Cursor가 LLVM 게시자를 물었는지 적는다 |
| R2 | 같은 회차 | 둘째 세션 `debugRun`이 22행에 멈추고 `answer`가 `42`, `sessionTypeMatches` 참. 첫 세션 디버그 결과를 적는다. `r-no-download` 종료 0 |
| R3 | 같은 회차 | `debugValues`의 `matches`가 모두 참 |
| R4 | 같은 회차 | `lensDebug` 둘이 통과 |
| R5 | VS Code 새 프로필로 `queue-cpp.json` 뒤 같은 프로필로 `queue-rust.json`(Step 1의 볼륨 조건) | 확장 로그에 Rust 세션의 `language bundle: installing` 줄이 없고(설치할 것이 없음), 하네스 로그의 `rustCodelldbLeftover`가 Rust 첫 세션에 한 번, Rust 둘째 세션과 모든 C/C++ 세션에 0번. R2–R4도 이 회차에서 통과 |
| R5b | 한 편집기, 새 프로필 X로 `queue-m8-old-image-import.json`, 새 프로필 Y로 `queue-m8-old-image.json` | Y의 첫 세션: `rustDebugAdapterMissing` 한 번, `rustCodelldbLeftover` 없음. Y의 둘째 세션(기본 이미지): `rustCodelldbLeftover` 한 번(볼륨에 CodeLLDB가 있을 때), `rustDebugAdapterMissing` 없음 |
| R6 | 공유 설정을 바꿨으므로(Task 1: P2) Cursor로 `queue-cpp.json` | 두 편집기에서 C/C++ 디버그가 통과(VS Code는 R5 회차) |
| R7 | 모든 회차 | `secretScan`·`b4-cache-scan*` 통과, `wsl-crashes` 새 파일 0개. 컨테이너 최대 메모리와 이미지 크기 |

멈춤: 설계 5.8의 항목이 나오면 요청자에게 묻는다.

- [ ] **Step 3: 보고서를 쓰고 정리한다**

보고서는 M7 실측 보고서와 같은 틀이다(조건, 결과 표, 편차, 발견). 다음 릴리스 노트에 넣을 바꾼 Rust 이미지 안내(Task 2의 "바꾼 개발 이미지" 문단)를 "다음 릴리스" 절에 적는다. 편집기, 격리 프로필(`m3b.mjs cleanup`), 컨테이너, `sbuild-e2e-oldrust:m8`, `onprem.mjs down`을 정리하고 GnuPG와 WSL 배포판을 CLAUDE.md대로 확인한다. 브랜치 `feat/m8-t5-e2e`, 제목 `docs(report): M8 Task 5 실측`.
