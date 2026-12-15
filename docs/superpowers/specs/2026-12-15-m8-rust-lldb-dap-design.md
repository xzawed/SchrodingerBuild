# M8 Rust 디버거 설계: CodeLLDB 대신 `lldb-dap`

- 작성: 2026-12-15
- 상태: **승인됨(2026-12-15).** 요청자가 승인했다(10장). 계획은 `docs/superpowers/plans/`에 따로 쓴다. Grok의 읽기 전용 의견(접근, 설정 자리, 스파이크 순서, 바뀌는 파일)을 받아 Claude가 정했다. 구현자 점검(설계만 읽고 계획을 세울 사람의 질문 하나: 옛 바탕의 바꾼 Rust 이미지 → 5.10)과 Grok 설계 검토 세 번(첫 검토 MUST 1·SHOULD 3·NIT 3, 재검토 SHOULD 2·NIT 1. 재검토는 5.10의 판단에도 동의했다. 셋째는 남은 지적 없음)을 반영했다.
- 상위 문서: 로드맵(`2026-12-11-phase1-completion-roadmap-design.md`) 7장 W10 순서 2. M3-B 설계(`2026-11-28-m3b-dev-loop-design.md`) 5.2(확장 묶음), 5.3(Rust 이미지), 5.4(디버그), 9장 L3, 11장 "LLVM `lldb-dap`을 CodeLLDB 대신 쓸 수 있는지". M5 언어 설계(`2026-12-12-m5-languages-design.md`) 5장의 C/C++ 디버거 판단(`lldb-dap`, ASLR 설정). 이 범위 안에서 이 문서와 다르면 이 문서가 우선한다.
- 범위: Rust 개발 이미지, Rust 확장 묶음과 Machine 설정, 남은 CodeLLDB 안내, 예제와 실측 하네스, 문서. C/C++ 이미지와 CLI(`sbuild build`·`run`)는 바꾸지 않는다. **[M8 스파이크]** C/C++ Dockerfile은 틀린 주석만 고치고, 공유 설정 `lldb-dap.executable-path`는 바뀐다(5.5 P2, 7.1).

## 1. 목적

Rust의 디버거는 CodeLLDB(`vadimcn.vscode-lldb`)다. 이 확장에는 세 가지 문제가 있다.

- **검증되지 않은 게시자다(L3).** 평문 코드를 읽는 확장을 검증되지 않은 게시자에게서 받는다. Cursor는 새 프로필에서 그 게시자를 신뢰할지 묻는다.
- **처음 쓸 때 인터넷에서 실행 파일을 받는다.** 마켓의 CodeLLDB는 첫 디버그에서 자기 플랫폼 패키지(lldb)를 받는다. Cursor 첫 디버그가 그 때문에 멈춘 기록이 둘이다: M3-B 실측(`2026-11-28-m3b-e2e.md` 편차 1), M5-A 실측 `c-rs1`(30분 시간 초과, `2026-12-12-m5a-e2e.md` 발견 2). 이미지 밖에서 받는 실행 파일이라 공급망 범위가 넓고(로드맵 9장 위험 "확장이 실행 중에 추가 도구를 받음"), 인터넷이 없는 PC에서는 Rust 디버그가 되지 않는다. `docs/operations/offline-mirror.md`는 이것을 적지 않았다.
- **아키텍처에 따라 다르다.** 위 플랫폼 패키지는 확장이 고른다. linux-arm64 실측(W10 순서 9) 전에 디버거를 이미지가 주는 것으로 바꿔 두면, 그 실측은 언어 서버만 보면 된다.

C/C++는 이미 LLVM의 `lldb-dap`(`llvm-vs-code-extensions.lldb-dap`, 디버그 어댑터는 이미지의 `lldb-dap-19`)을 쓴다. M8은 Rust도 같은 어댑터를 쓰게 한다.

## 2. 지금 (2026-12-15, `8c782ed`)

- **이미지:** `images/dev-rust/Dockerfile`은 `rust:1.88-bookworm@sha256:…`이다. bookworm의 `lldb`는 LLVM 14(`lldb-vscode`)라 `lldb-dap`이 없다. Docker Hub에 `rust:1.88-trixie`가 있다(2026-12-15 확인). trixie의 `lldb`는 LLVM 19이고 `lldb-dap-19`와 `python3-lldb-19`가 딸려 온다. C/C++ 이미지(`debian:trixie-slim`)와 같은 판이다.
- **확장 묶음:** `packages/ext-ui/src/languages.ts`의 Rust 항목이 VS Code에는 rust-analyzer(마켓)와 CodeLLDB, Cursor amd64에는 고정 rust-analyzer VSIX와 CodeLLDB, Cursor의 다른 아키텍처에는 CodeLLDB만 준다(`rustAnalyzerUnsupportedArch` 알림).
- **확장 볼륨:** `sbuild-<편집기>-ext` 하나를 모든 클론과 언어가 함께 쓴다(`container.ts`의 `runArgs`). 묶음은 없는 ID만 설치하고, 지우지 않는다(`container-window.ts`의 `ensureLanguageExtension`, `extension-bundles.ts`의 `bundleToInstall`). 실측 정리도 이 볼륨을 지우지 않는다(`scripts/e2e/README.md`). 그래서 지금까지 Rust를 연 편집기의 볼륨에는 CodeLLDB가 있다.
- **Machine 설정:** 모든 컨테이너가 모든 언어의 설정을 받는다(`container.ts`의 `machineSettings`). C/C++ 항목이 `lldb-dap.` 접두사를 갖고 세 키를 준다: `lldb-dap.executable-path: /usr/bin/lldb-dap-19`, `lldb-dap.initCommands: ["settings set target.disable-aslr false"]`, `lldb-dap.disableASLR: false`. 뒤의 둘은 컨테이너의 seccomp 프로필 아래에서 lldb가 ASLR을 끄려다 실패하는 것을 막는다(llvm-project#94338, `docs/extension.md` "C/C++ 디버그와 ASLR"). 두 언어의 접두사는 겹칠 수 없고(`languages.test.ts`), 키는 자기 언어의 접두사로 시작해야 하므로(`languageProblems`) 두 언어가 같은 키를 둘 수 없다.
- **바꾼 개발 이미지:** 팀은 `FROM sbuild-dev-<언어>:<sbuild-ui 판>`으로 자기 이미지를 만들 수 있다(`docs/extension.md` "바꾼 개발 이미지"). 언어 확장과 설정은 이미지의 `io.sbuild.lang` 라벨로만 고르고, 이미지 안의 도구는 보지 않는다(`containerLang` → `languageBundle`). 지금 바꾼 Rust 이미지는 CodeLLDB가 자기 lldb를 받아 디버그된다.
- **rust-analyzer의 디버그:** `rust-analyzer.debug.engine`의 기본값 `auto`는 `lldb-dap`, CodeLLDB, cpptools, Native Debug 가운데 먼저 있는 것을 쓴다. `lldb-dap`용으로 만드는 실행 설정에는 `type: lldb-dap`, `program`, `args`, `env`, `sourceMap`(두 원소 배열의 배열)이 있고 `initCommands`는 없다(rust-analyzer `editors/code/src/debug.ts`, 2026-12-15 `master` 확인). 그래서 Machine 설정의 ASLR 키가 그 설정에도 들어간다. **[M8 스파이크]** 실제로 설치되는 판(Cursor 0.3.3113, VS Code 0.3.3154)의 `lldb-dap` 항목에는 `sourceMap`이 없다(7.1).
- **Rust 값 표시:** CodeLLDB는 Rust 표준 형식(`String`, `Vec`, `Option` 등)을 읽기 좋게 보여 준다. `lldb-dap`에는 그런 것이 없다. Rust 툴체인에는 `rust-lldb`가 쓰는 표시 스크립트가 있다(`<sysroot>/lib/rustlib/etc/lldb_lookup.py`, `lldb_commands`). `lldb-dap` 19는 디버거를 만들 때 init 파일을 읽는다(`release/19.x`의 `lldb-dap.cpp`, `SBDebugger::Create(source_init_file=true)`). 그러나 `HOME=/root`는 실행 중 빈 tmpfs라 이미지의 `/root` 아래 파일은 가려진다. Debian 빌드가 전역 init 폴더를 읽는지는 모른다.
- **실행 설정:** 예제(`scripts/e2e/fixtures/m3b/rust/.vscode/launch.json`)는 CodeLLDB의 `"type": "lldb"`와 `cargo` 필드로 빌드하고 띄운다. `lldb-dap`에는 cargo 연동이 없다. 빌드는 `preLaunchTask`, 실행 파일은 `program`으로 준다.
- **실측 큐:** `scripts/e2e/m3b/queue-rust.json`이 둘째 세션에서 `debugRun`(`src/main.rs` 22행, `answer` = `42`, 30분 상한)을 한다. 그 상한을 Node.js·C/C++·Java 큐 시험이 따라 쓴다(`packages/ext-ui/test/dev-queue.test.ts`).

## 3. 목표, 비목표, 반목표

**목표**

- **G1 CodeLLDB를 설치하지 않는다:** 어느 편집기·아키텍처에서도 `sbuild-ui`가 `vadimcn.vscode-lldb`를 설치하지 않는다. 새 확장 볼륨에는 CodeLLDB가 없다.
- **G2 이미지의 어댑터로 디버그한다:** Rust 디버그는 이미지의 `lldb-dap-19`를 쓴다. 디버그 때문에 확장이 실행 파일을 받지 않는다. 컨테이너 권한과 seccomp는 그대로다.
- **G3 값이 지금처럼 읽힌다:** `String`, `&str`, `Vec`, `Option`의 값이 변수 화면에서 내용으로 보인다(CodeLLDB와 같은 Rust 툴체인 스크립트).
- **G4 rust-analyzer의 디버그도 `lldb-dap`이다:** 코드 렌즈의 Debug(실행 파일, 시험)가 `lldb-dap`으로 돈다. 볼륨에 CodeLLDB가 남아 있어도 그렇다.
- **G5 C/C++는 그대로다:** C/C++ 이미지, 설정 값, 디버그 동작이 바뀌지 않는다(5.5에서 공유 설정을 바꿔야 하면 C/C++를 다시 잰다).
- **G6 아키텍처로 디버거를 빼지 않는다:** 디버거 확장은 마켓의 범용 확장이고 어댑터는 이미지의 것이라, 아키텍처 때문에 빠지는 것은 rust-analyzer(Cursor 고정 VSIX)뿐이다.
- **G7 조용히 깨지지 않는다:** 옛 바탕으로 만든 바꾼 Rust 이미지처럼 어댑터가 없는 Rust 컨테이너에서는 그렇다고 알리고, 다시 만드는 법을 안내한다(5.10).

**비목표**

- Rust 툴체인 판 올리기(1.88 그대로), C/C++ 이미지와 LLVM 판 바꾸기.
- 사용자 볼륨의 CodeLLDB 지우기(5.4). 사용자의 `launch.json` 바꾸기(`sbuild`는 디버그 구성을 만들거나 고치지 않는다, `docs/extension.md` "실행·시험·디버그").
- `lldb-dap` 확장의 판 고정. C/C++와 같이 설치할 때의 마켓 최신 판이다.
- linux-arm64 실측(W10 순서 9).

**반목표** (이렇게 되면 동작해도 실패다)

- 디버그를 위해 확장이 실행 파일을 인터넷에서 받는다.
- Rust 전용 명령(표시 스크립트 불러오기)이 C/C++ 세션에서 돈다. 또는 C/C++ 디버그가 달라진다.
- ASLR 문제를 컨테이너 권한이나 seccomp 완화로 푼다.
- `sbuild`가 사용자의 확장을 지우거나 사용자의 실행 설정을 고친다.
- 평문(디버그 중 변수 값 포함)이 호스트 디스크에 닿는 새 길이 생긴다.

## 4. 접근

**이미지**

| | 방식 | 장점 | 단점 |
|---|---|---|---|
| **A (고름)** | 베이스를 `rust:1.88-trixie@sha256:…`로 바꾸고 Debian의 `lldb`(LLVM 19)를 넣는다 | C/C++와 같은 어댑터, 같은 경로(`/usr/bin/lldb-dap-19`). 공유 Machine 설정이 그대로 맞는다. 새 apt 원천이 없다 | glibc가 2.36 → 2.41. C/C++ 이미지가 이미 trixie에서 편집기 서버와 언어 서버를 돌린다. 이미지가 LLVM 19와 Python만큼 커진다 |
| B | bookworm을 두고 apt.llvm.org에서 `lldb-19`를 받는다 | 베이스가 그대로다 | 제3자 apt 원천과 서명 키가 이미지 빌드와 오프라인 미러에 는다 |
| C | C/C++ 이미지의 `lldb-dap`을 복사한다 | — | trixie에서 만든 바이너리는 bookworm glibc에서 돌지 않는다 |

**남은 CodeLLDB**

| | 방식 | 판단 |
|---|---|---|
| (i) | 설치만 멈추고 문서로 알린다 | 사용자는 볼륨에 남은 것을 모른다 |
| (ii) | 자동으로 지운다 | 기각. 볼륨은 모든 언어가 함께 쓴다. 사용자가 C/C++에서 일부러 쓰는 것일 수 있다. 반목표 "사용자의 확장을 지운다" |
| **(iii) (고름)** | 설치를 멈추고, Rust 컨테이너에서 남은 것을 찾으면 한 번 알린다(5.4). rust-analyzer는 `lldb-dap`을 쓰게 설정한다(5.3) | 지우는 결정은 사용자에게 두고, 남아 있다는 것과 그 영향을 알린다 |

**Rust 값 표시**

| | 방식 | 판단 |
|---|---|---|
| **P1 (먼저)** | Rust 이미지에만 있는 init 파일을 `lldb-dap`이 시작할 때 읽는다 | C/C++ 이미지와 공유 설정을 건드리지 않는다. 읽는 경로가 있는지는 스파이크 S2가 정한다 |
| **P2 (다음)** | Rust 이미지의 `lldb-dap` 진입점을 감싸 시작 전 명령으로 스크립트를 불러온다 | P1의 경로가 없을 때. 공유 `lldb-dap.executable-path`를 바꿔야 하면 C/C++를 다시 잰다(G5) |
| P3 | 사용자가 `launch.json`의 `initCommands`에 넣는다 | 기각. 그 목록은 Machine 설정의 ASLR 줄을 덮어, 사용자가 그 줄도 함께 써야 한다. rust-analyzer 코드 렌즈에는 넣을 곳이 없다 |
| P4 | 표시 없이 낸다 | P1·P2가 모두 안 될 때만. G3를 포기하는 것이라 요청자에게 묻는다(5.8) |
| — | 공유 `lldb-dap.initCommands`에 Rust 명령을 넣는다 | 기각. 모든 컨테이너가 받으므로 C/C++ 세션에서 없는 파일을 부른다(반목표) |
| — | `sbuild-watch`가 시작할 때 `/root/.lldbinit`을 쓴다 | 기각. 모든 이미지가 쓰는 생존 감시이자 자격 증명 정리 프로세스(`images/common/sbuild-watch`)에 언어 일을 넣는다 |

**결정:** 이미지 A, 남은 CodeLLDB (iii), 값 표시 P1 → P2 순서. 요청자는 방법을 맡겼고(2026-12-14 "권장안 순서대로"), Grok도 같은 쪽을 골랐다.

## 5. 설계

### 5.1 Rust 개발 이미지

- 베이스: `rust:1.88-trixie@sha256:…`(다이제스트 고정. 값은 구현 때 정한다). 툴체인 1.88과 `rust-src`, `/etc/profile.d`의 cargo 경로(M3-B 5.3), `tini`, `procps`, 라벨은 그대로다. Debian의 로그인 셸이 root의 PATH를 덮는 것은 trixie도 같다.
- `apt-get install --no-install-recommends lldb`(LLVM 19). C/C++ 이미지처럼 `/usr/local/bin/lldb-dap` → `/usr/bin/lldb-dap-19` 링크를 둔다. 확장이 PATH에서 이 이름을 찾고, Cursor는 프로필의 첫 세션에서 Machine 설정을 늦게 읽을 수 있다(`images/dev-cpp/Dockerfile` 주석, `queue-cpp.json` 첫 세션 디버그). **[M8 스파이크]** 링크가 아니라 진입점 스크립트다(5.5 P2). 확장은 설정 `lldb-dap.executable-path`를 PATH보다 먼저 읽고, PATH는 설정이 없을 때(Cursor가 Machine 설정을 늦게 읽는 첫 세션 등)만 쓴다. 두 경우 모두 이 경로에 닿는다.
- 값 표시(5.5)에 쓰는 파일은 이미지에 둔다. 툴체인의 스크립트 폴더는 이름에 아키텍처가 든다(`<sysroot>`는 `rustc --print sysroot`). 그래서 빌드할 때 아키텍처가 없는 고정 경로로 링크한다. 이 파일들은 `RUSTUP_HOME`(읽기 전용 이미지)에 있고 `rust-src`가 없어도 있다.
- 이미지 검사(`images/image-checks.mjs`의 `rust` 목록)에 더한다: 로그인 셸의 `command -v lldb-dap`이 `/usr/local/bin/lldb-dap`, `lldb --version`이 19, 값 표시 파일이 있음. **[M8 스파이크]** 진입점의 실행 비트와 LF 줄 끝도 본다(계획 Global Constraints, 넷).

### 5.2 확장 묶음

| 편집기, 아키텍처 | 지금 | M8 |
|---|---|---|
| VS Code | rust-analyzer(마켓), CodeLLDB | rust-analyzer(마켓), `llvm-vs-code-extensions.lldb-dap` |
| Cursor amd64 | rust-analyzer 고정 VSIX, CodeLLDB | rust-analyzer 고정 VSIX, `lldb-dap` |
| Cursor 그 밖 | CodeLLDB (rust-analyzer 뺌) | `lldb-dap` (rust-analyzer 뺌) |

- `lldb-dap`은 C/C++ 묶음에도 있다. 볼륨에 이미 있으면 설치를 건너뛰어 Cursor가 신뢰를 다시 묻지 않는다. Rust만 쓴 프로필은 LLVM 게시자를 한 번 묻는다. 지금의 배경 설치 흐름 그대로다(M3-B 5.5).
- `rustAnalyzerUnsupportedArch`의 문구는 "디버거(lldb-dap)만 설치합니다"로 바꾼다.

### 5.3 Machine 설정

- `lldb-dap.*` 세 키는 C/C++ 항목에 그대로 둔다. 키의 주인은 확장(`llvm-vs-code-extensions.lldb-dap`)이고, 모든 컨테이너가 받으므로 Rust 컨테이너에도 들어간다. 이 이미지의 어댑터도 `/usr/bin/lldb-dap-19`라 값이 맞는다(5.1). 주석에 Rust도 쓴다고 적는다. **[M8 스파이크]** P2로 `lldb-dap.executable-path`는 `/usr/local/bin/lldb-dap`이 된다(C/C++ 이미지에서는 `lldb-dap-19`로의 링크). 나머지 두 키는 그대로다.
- Rust 항목에 접두사 `rust-analyzer.`와 설정 하나를 더한다: `rust-analyzer.debug.engine: "llvm-vs-code-extensions.lldb-dap"`. `auto`의 순서는 rust-analyzer가 바꿀 수 있고, 볼륨에 남은 CodeLLDB가 코드 렌즈를 가져가면 안 된다(G4). 사용자가 CodeLLDB를 원하면 작업 공간 설정으로 덮는다(작업 공간 설정이 Machine 설정보다 앞선다).
- Rust 항목에는 `lldb-dap.` 키를 두지 않는다. 같은 키를 두 항목이 가지면 `machineSettings`의 병합 순서(언어 목록 순서)로 하나가 조용히 버려진다.

### 5.4 남은 CodeLLDB 알림

- Rust 컨테이너에서 묶음을 확인할 때 읽는 확장 목록(`listExtensionsScript`, `.obsolete` 포함)으로 판단한다. `vadimcn.vscode-lldb`가 설치되어 있으면 알림을 띄운다. 지운 뒤 아직 치우지 않은 확장(`.obsolete`)은 없는 것으로 본다(`extensionInListing`과 같은 해석). 목록을 읽지 못하면 띄우지 않는다.
- **설치할 것이 없어도 판단한다.** 지금 `ensureLanguageExtension`은 빠진 확장이 없으면 목록을 읽은 직후 돌아간다. C/C++가 이미 `lldb-dap`을 설치한 볼륨이 그 경우다. 판단은 그 돌아가기 전에 한다.
- 이미지에 어댑터가 없으면(5.10) 이 알림 대신 5.10의 알림을 띄운다. 그때 CodeLLDB를 지우라고 하면 남은 디버그 수단까지 없앤다.
- 문구(예): "SchrodingerBuild: 컨테이너 확장 볼륨에 CodeLLDB(vadimcn.vscode-lldb)가 남아 있습니다. 이제 Rust 디버그는 lldb-dap을 씁니다. `"type": "lldb"` 실행 설정은 CodeLLDB가 있는 동안만 동작하고, CodeLLDB는 처음 쓸 때 인터넷에서 실행 파일을 받습니다. 쓰지 않으면 확장 보기에서 제거하세요." 경로나 평문 이름은 없다.
- **한 번:** 프로필마다 한 번이다. `globalState`는 편집기 프로필의 것이라, 같은 프로필의 다음 세션에는 띄우지 않고 새 프로필(격리된 실측 프로필 포함)에서는 다시 띄운다. 기록은 알림을 띄운 뒤에 쓰고, 알림은 기다리지 않는다(지금의 생략 알림처럼 `void`). 다른 언어의 컨테이너에서는 띄우지 않는다(볼륨을 함께 쓰므로 C/C++에서 일부러 쓰는 것일 수 있다).
- **기록은 알림마다 따로다.** 이 알림과 5.10 알림은 서로 다른 `globalState` 기록을 쓴다. 하나를 쓰면 좋은 이미지에서 이 알림을 본 프로필이 나중에 옛 이미지를 열어도 5.10 알림을 못 보고, 그 반대도 같다.
- 판단은 `vscode` 없는 모듈(`extension-bundles.ts`)에 두고 시험한다. 입력은 언어, 확장 목록(또는 읽기 실패), 어댑터 확인 결과(있음·없음·확인 실패, 5.10), 알림마다 이미 알렸는지다. 띄우는 것은 `container-window.ts`다.

### 5.5 Rust 값 표시

- 불러오는 것: 툴체인의 `lldb_lookup.py`(`command script import`)와 `lldb_commands`(`command source`). `rust-lldb`가 하는 것과 같다.
- 방법은 스파이크 S2로 정한다.
  1. **P1:** `lldb-dap-19`가 시작할 때 읽는 init 파일 가운데 실행 중 tmpfs에 가려지지 않는 경로(전역 init 폴더 등)가 있으면, Rust 이미지에만 그 파일을 둔다. C/C++ 이미지와 공유 설정은 그대로다.
  2. **P2:** 그런 경로가 없으면, Rust 이미지의 `/usr/local/bin/lldb-dap`을 `lldb-dap-19`를 시작 전 명령과 함께 부르는 짧은 진입점으로 바꾼다. 확장이 PATH의 그 이름보다 `lldb-dap.executable-path`를 먼저 쓰면 공유 설정을 `/usr/local/bin/lldb-dap`으로 바꿔야 한다. 그때는 C/C++의 링크도 그 경로로 같이 동작하는지 C/C++ 디버그를 다시 잰다(G5, 7.2 R6).
- 표준 라이브러리 소스로 들어가는 단계 실행(`sourceMap`)은 G3 밖이다. rust-analyzer 코드 렌즈는 스스로 `sourceMap`을 준다. 직접 쓴 실행 설정을 위해 init 파일에 같은 대응을 둘지는 S2의 결과로 구현자가 정한다(9장). **[M8 스파이크]** 설치되는 rust-analyzer 판은 `lldb-dap`에 `sourceMap`을 주지 않는다. 진입점에도 두지 않는다(G3 밖, 7.1).
- init 파일은 실행 설정의 `initCommands`와 따로 돈다. 그래서 사용자가 `launch.json`에 자기 `initCommands`를 두어도 값 표시는 남는다(ASLR 줄은 지금처럼 함께 써야 한다).

### 5.6 사용자의 실행 설정

- 문서(`docs/extension.md` "실행·시험·디버그")의 Rust 예를 바꾼다: `"type": "lldb-dap"`, `"program": "${workspaceFolder}/target/debug/<이름>"`, `"preLaunchTask"`로 `cargo build --bin <이름>`. 빌드 작업은 셸 작업으로 쓴다. rust-analyzer의 `cargo` 작업 형식은 rust-analyzer가 있어야 하는데, Cursor의 amd64가 아닌 컨테이너에는 rust-analyzer가 없다.
- 실행 설정 없이 rust-analyzer 코드 렌즈의 Run·Debug로도 디버그할 수 있다고 적는다.
- 지금의 `"type": "lldb"` 설정은 CodeLLDB가 볼륨에 있는 동안만 동작한다고 적고, 바꾸는 법을 보인다.
- **실측 예제도 바꾼다.** `scripts/e2e/fixtures/m3b/rust/.vscode/launch.json`의 `m3b-rust`를 위 모양(`"type": "lldb-dap"`, `program`, 셸 `preLaunchTask`)으로 바꾸고 `tasks.json`에 그 빌드 작업을 더한다. 구성 이름 `m3b-rust`는 그대로 둔다(큐가 이름으로 부른다). 예제를 그대로 두면 볼륨에 남은 CodeLLDB로 디버그가 통과해, 실측이 `lldb-dap`을 재지 못한다.

### 5.7 판과 호환

- `sbuild-ui`만 올린다. `images/`와 `languages.ts`가 그 패키지에 있고, 기본 이미지 태그가 `sbuild-dev-rust:<sbuild-ui 판>`이라 새 판에서 이미지를 다시 만든다(AGENTS.md).
- `sbuild-workspace`는 올리지 않는다. 작업 공간 확장 번들(ext-workspace·sync·crypto·ext-protocol)을 바꾸지 않는다. 알림 ID는 `sbuild-ui`의 `prompt-ids.ts`에 있다.
- CLI는 바꾸지 않는다. 봉인 빌드·실행은 사용자의 Dockerfile과 도우미 이미지를 쓴다.
- 새 판을 받은 사용자의 첫 Rust 세션은 이미지를 다시 만들고 `lldb-dap`을 설치한다(이미 C/C++를 썼으면 건너뛴다). 다음 릴리스는 판을 올린 뒤 낸다(로드맵 10.1).

### 5.8 멈춤 조건

스파이크나 실측에서 아래 가운데 하나가 나오면 다른 방법으로 바꾸지 않고 멈춰 요청자에게 결과와 선택지를 낸다.

- trixie 이미지에서 Rust 디버그가 ASLR 설정 둘로도 시작하지 않는다(`personality set failed`). 선택지: 다른 LLVM 판(B), 중단.
- P1과 P2가 모두 안 되어 값 표시를 줄 수 없다. 선택지: 표시 없이 낸다(P4), CodeLLDB를 둔다(중단).
- 고정 rust-analyzer(Cursor 0.3.3113)나 VS Code 마켓 판이 `lldb-dap`으로 코드 렌즈 디버그를 하지 못한다. 선택지: 코드 렌즈 디버그를 알려진 한계로 두고 낸다, 중단.
- Cursor가 마켓의 `lldb-dap`을 설치하지 못한다(예: 새 판의 `engines.vscode`가 Cursor 엔진보다 높다). 선택지: 이 마일스톤에서 rust-analyzer처럼 VSIX로 고정한다(C/C++ 묶음도 바뀌므로 C/C++도 다시 잰다), 중단.
- P2로 공유 `lldb-dap.executable-path`를 바꾼 뒤 C/C++ 재실측(R6)이 실패한다. 그 변경은 두지 않는다. 선택지: P4, 중단.

### 5.9 문서

각 문서는 그 동작을 바꾸는 PR에서 고친다(AGENTS.md "작업 방식"). 문서만 따로 고치는 나중 PR로 미루지 않는다.

- `docs/extension.md`: 실행·시험·디버그의 Rust 예와 옮기는 법, 기본 개발 이미지 표(`rust`), 언어 확장 표, rust-analyzer 문단의 "CodeLLDB만 설치한다", 컨테이너 안 편집기 설정(`lldb-dap.*`이 Rust에도 쓰인다, `rust-analyzer.debug.engine`), 남은 CodeLLDB 알림, Rust 메모리 권장(실측값). "바꾼 개발 이미지"에 0.2.1 문단과 같은 모양으로: 새 판 전의 Rust 이미지를 바탕으로 만든 이미지에는 `lldb-dap`이 없어 다시 만들어야 하고, 바탕이 bookworm에서 trixie로 바뀌어 더한 패키지의 판이 다를 수 있다(5.10).
- 다음 릴리스 노트에도 위 바꾼 Rust 이미지 안내를 적는다.
- `docs/operations/offline-mirror.md`: Rust 이미지의 apt 줄(`lldb`)과 `FROM` 다이제스트. 디버그가 더는 실행 중에 받지 않는다는 것.
- `docs/operations/plaintext-locations.md`: `lldb-dap` 19가 디버그 끝에 비정상 종료하는 것이 Rust에도 해당한다는 한 줄(덤프는 지금의 코어 한도가 막는다).
- M3-B 설계 5.2·5.3·5.4·L3·11장, M5 언어 설계의 "Rust의 디버거는 바꾸지 않는다" 문장, 로드맵 W10 순서 2: `**[M8 구현]**` 문단.
- `scripts/e2e/README.md`의 `queue-rust.json` 줄.

### 5.10 어댑터가 없는 Rust 이미지

옛 판의 `sbuild-dev-rust`(bookworm)를 바탕으로 만든 바꾼 이미지에는 `lldb-dap`이 없다. 라벨은 `rust`라서 M8 뒤에는 `lldb-dap` 확장과 설정(없는 `/usr/bin/lldb-dap-19`, `rust-analyzer.debug.engine`)을 받는다. 새 볼륨이면 Rust 디버그가 되지 않고, CodeLLDB가 남은 볼륨이면 `"type": "lldb"` 설정만 된다. 그 상태에서 5.4 알림을 따라 CodeLLDB를 지우면 디버그 수단이 모두 없어진다.

- **감지하고 알린다 [설계자 판단].** Rust 컨테이너를 시작할 때 이미지에 어댑터가 있는지 한 번 본다(고정 스크립트, `execScript`). 보는 파일은 공유 설정 `lldb-dap.executable-path`가 가리키는 경로다(지금 `/usr/bin/lldb-dap-19`, 실행 가능). 확장은 PATH의 `lldb-dap`을 먼저 찾지만, Machine 설정이 읽힌 뒤에는 그 설정이 쓰이므로 설정의 경로가 기준이다. 5.5 P2로 설정이 바뀌면 확인 경로도 같이 바뀐다(같은 상수를 쓴다). **[M8 스파이크]** 확장은 설정을 PATH보다 먼저 읽는다. P2로 정해 확인 경로는 `/usr/local/bin/lldb-dap`이다. 없으면 알림을 띄운다: "SchrodingerBuild: 이 Rust 컨테이너 이미지에는 디버그 어댑터(lldb-dap)가 없어 Rust 디버그가 되지 않습니다. 바꾼 개발 이미지를 쓰면 지금 판의 sbuild-dev-rust를 바탕으로 다시 만드세요." 그 컨테이너에서는 5.4 알림을 띄우지 않는다. 기본 이미지에는 늘 있다(이미지 검사).
  - 확인하지 못하면(명령 실패, 시간 초과) 어느 알림도 띄우지 않는다. 잘못된 안내보다 안내 없음이 낫다. 확장 목록을 읽지 못한 것은 5.4 알림만 막는다. 어댑터가 없다고 확인됐으면 5.10 알림은 띄운다.
  - **시간 상한은 짧게 둔다.** `execScript`의 기본 상한은 60초다. 이 확인은 Rust 세션마다 돌고 같은 함수의 설치와 알림이 그것을 기다리므로, 확장 목록 읽기와 같은 짧은 상한(지금 15초)을 준다. 세션 시작은 이 함수를 기다리지 않는다(`container-window.ts`의 `void this.ensureLanguageExtension()`). 확인은 설치 여부를 바꾸지 않는다. 확장 목록 읽기와 한 번의 `docker exec`로 묶을지는 구현자 재량이다.
  - 한 번: 5.4와 같은 규칙(프로필마다, 기록은 띄운 뒤)이고, 기록은 5.4와 따로다. 다시 만든 이미지로 바꾸면 띄울 일이 없다.
- 그 컨테이너만 Machine 설정을 달리하지는 않는다. 모든 컨테이너가 같은 병합 설정을 받는 구조(`machineSettings`)를 바꾸지 않고, 알림이 다시 만들라고 안내한다.
- 거부(`customImageRejected`)하지 않는다. 편집, 언어 서버, 시험은 되기 때문이다. CodeLLDB를 대신 설치하지도 않는다(G1).
- 대안과 판단: 문서만 고치기(0.2.1의 감시 프로세스 문단과 같다)는 그때와 달리 되던 디버그가 조용히 깨지고 5.4 알림이 잘못 안내하므로 모자란다. 거부는 디버그 하나 때문에 편집을 막는다.

## 6. 시험 (TDD)

계획의 작업마다 먼저 실패하는 시험을 쓴다.

- **언어 항목** (`packages/ext-ui/test/languages.test.ts`): Rust 묶음이 세 경우(VS Code, Cursor amd64, Cursor arm64) 모두 `llvm-vs-code-extensions.lldb-dap`을 갖고 `vadimcn.vscode-lldb`를 갖지 않는다. Rust 설정이 `rust-analyzer.debug.engine` 하나이고 `lldb-dap.` 키가 없다. `machineSettings()`에 C/C++의 `lldb-dap.*`과 Rust의 키가 함께 있다. 생략 알림 문구에 CodeLLDB가 없다.
- **묶음** (`extension-bundles.test.ts`): 기대값을 바꾼다(Cursor arm64는 `lldb-dap` 하나, rust-analyzer 뺌). 알림 판단(5.4, 5.10): Rust이고 어댑터가 있고 목록에 CodeLLDB가 있으면 CodeLLDB 알림, `.obsolete`에만 있으면 없음, 설치할 것이 없는 목록(이미 `lldb-dap`이 있음)에서도 같은 판단, 다른 언어면 없음, 목록 실패면 CodeLLDB 알림 없음, 이미 알렸으면 없음. 어댑터가 없으면 어댑터 알림만 있고 CodeLLDB 알림은 없음, 목록을 읽지 못해도 어댑터가 없으면 어댑터 알림, 어댑터 확인 실패면 둘 다 없음. 두 알림의 기록이 따로임: CodeLLDB 알림을 이미 띄운 프로필도 어댑터 알림을 띄우고, 그 반대도 같다. 알림 문구에 경로가 없음.
- **이미지 검사** (`images/image-checks.test.mjs`): Rust 목록에 5.1의 검사가 있다. 실제 검사는 `pnpm images:test`(이미지가 바뀌므로 이 마일스톤의 검사에 넣는다).
- **큐** (`dev-queue.test.ts`): Rust 큐의 설치 기다림이 `lldb-dap`을 기다리고 CodeLLDB를 기다리지 않는다. 첫 `debugRun`의 상한은 그대로다(다른 언어 큐 시험이 따라 쓴다). 값 표시 단계의 모양.
- **시험이 덮지 못하는 것:** 편집기 안의 디버그, 값 표시, 코드 렌즈, 신뢰 대화 상자는 스파이크와 실측으로 본다.

## 7. 스파이크와 실측

### 7.1 스파이크 (계획의 첫 작업, 버리는 코드)

- **S1 이미지와 ASLR:** trixie 베이스로 이미지를 만들고 `lldb-dap-19`(LLVM 19), 로그인 셸의 `cargo` 경로, 예제의 `cargo build`를 확인한다. 제품의 실행 인자(seccomp 프로필, `--ulimit core=1`)로 띄운 컨테이너에서, `initCommands`가 없는 `lldb-dap` 실행 설정과 Machine 설정의 ASLR 키 둘로 예제가 22행에서 멈추고 `answer`가 `42`인지 본다. 이미지 크기(지금과 새것)를 적는다.
- **S2 값 표시:** `lldb-19 -b`에서 두 스크립트를 불러 `String`·`&str`·`Vec`·`Option`이 내용으로 보이는지 본다. `Vec`은 요약(`size=N`)만이 아니라 펼친 원소의 값까지 본다. 그다음 `lldb-dap-19`가 시작할 때 여는 init 파일 경로를 찾는다(`strace -e openat`, 새 tmpfs `/root`). P1이 안 되면 P2의 진입점을 시험한다(시작 전 명령 옵션이 `lldb-dap-19`에 있는지, 확장이 PATH와 설정 가운데 무엇을 먼저 쓰는지). 편집기(Cursor, VS Code)의 변수 화면에서 같은 네 형식을 확인하고, 실행 설정에 자기 `initCommands`(ASLR 줄 포함)를 둔 경우에도 표시가 남는지 본다(5.5).
- **S3 rust-analyzer 코드 렌즈:** Cursor의 고정 rust-analyzer 0.3.3113과 VS Code 마켓 판에서 `rust-analyzer.debug.engine: "llvm-vs-code-extensions.lldb-dap"`을 받는지, 볼륨에 CodeLLDB가 함께 있을 때도 코드 렌즈의 Debug(`main`과 시험 하나)가 `lldb-dap`으로 멈추는지 본다. `sourceMap`(두 원소 배열의 배열)을 Open VSX의 `lldb-dap` 0.4.1과 VS Code 마켓 판이 받는지 본다.

**[M8 스파이크]** 결과는 `docs/superpowers/reports/2026-12-15-m8-spikes.md`에 있다. 5.8의 멈춤 조건에는 걸리지 않았다.

- S1: 바탕은 `rust:1.88-trixie@sha256:f2a17efbe58b00470be6e73dbea79705a789ee20ee8de2dcdaf73c0c6091f1db`(Debian 13.0, LLVM 19.1.7)다. `lldb`가 `python3-lldb-19`를 함께 설치한다. ASLR 설정 둘로 시작한다. 이미지는 약 0.55 GB 커진다.
- S2: `lldb-dap-19`의 init 파일은 `/root` 아래 둘뿐이라 P1은 할 수 없다. P2로 정했다. 확장이 `lldb-dap.executable-path`를 PATH보다 먼저 읽으므로(5.5 P2의 조건) 공유 설정을 `/usr/local/bin/lldb-dap`으로 바꾸고 R6를 한다. `String`, `&str`, `Vec`은 CodeLLDB와 같았다. `Option`은 지금 변형(`Some`)과 그 안의 42가 보이지만, CodeLLDB가 `value` 줄에 보이는 요약(`{0:42}`)이 없어 한 단계 더 펼쳐야 42가 보인다(알려진 차이, 문서에 적는다). 설계 5.8의 멈춤 조건(P1·P2 모두 안 됨)은 아니다.
- S3: 두 편집기에서 코드 렌즈 Debug가 `lldb-dap`으로 멈췄다. 5.5의 "rust-analyzer 코드 렌즈는 스스로 `sourceMap`을 준다"는 CodeLLDB에만 맞다. rust-analyzer(0.3.3113, 0.3.3154)는 `lldb-dap` 엔진에 `sourceMap`을 넘기지 않는다. G3 밖이므로 진입점에도 두지 않는다.
- 실측의 렌즈 단계(R4)는 `vscode.executeCodeLensProvider`로 렌즈 명령을 받지 못해, 편집기의 렌즈 목록(`codelens.showLensesInCurrentLine`)으로 고른다.

### 7.2 실측 (마지막 작업, 보고서)

두 편집기(Cursor, VS Code 1.144 이상)와 온프레미스 서버(`onprem.mjs`), 새 프로필과 새 클론으로 잰다. 기준은 `queue-rust.json`을 고친 큐다.

- **R1 설치:** Rust 세션이 rust-analyzer와 `lldb-dap`을 설치한다. `sbuild-ui`가 CodeLLDB를 설치하지 않는다(설치 로그와 안내 문구). 확장 볼륨은 실제 사용과 함께 쓰므로 CodeLLDB가 없다는 것은 기준으로 삼지 않고, 측정 전에 있었는지만 적는다. Cursor가 LLVM 게시자를 물었는지 적는다(이미 믿었으면 묻지 않는 것이 맞다).
- **R2 디버그:** 둘째 세션의 `debugRun`(5.6의 바뀐 `m3b-rust`)이 22행에서 멈추고 `answer`가 `42`다. 그 뒤 `debugInputs`. 그 디버그가 `lldb-dap`으로 돈 것을 기록한다(디버그 세션의 종류 `lldb-dap`, 또는 디버그 중 컨테이너의 `lldb-dap-19` 프로세스). 볼륨에 CodeLLDB가 있어도 이 기록으로 가린다. 첫 세션 디버그는 `continueOnFail`로 두고 결과를 적는다(Cursor가 Machine 설정을 늦게 읽는 경우). 확장 폴더 아래에 받은 `lldb*` 실행 파일이 없다(`queue-cpp.json`의 `c-no-download`와 같은 검사).
- **R3 값 표시:** 디버그 중 `String` 변수 하나의 값이 내용 그대로이고, `Vec` 변수 하나의 펼친 원소가 값으로 보인다(하네스가 자식 변수를 읽게 한다). P4로 결정됐으면 이 항목은 빼고 보고서에 적는다.
- **R4 코드 렌즈:** rust-analyzer의 Debug가 `lldb-dap`으로 멈춘다. 하네스로 부를 수 없으면 S3의 손 측정으로 대신하고 그렇다고 적는다.
- **R5 남은 CodeLLDB 알림:** 볼륨에 CodeLLDB가 있는 편집기에서 Rust 세션이 알림을 띄우고, 같은 프로필의 다음 세션에는 띄우지 않는다. 볼륨에 이미 `lldb-dap`이 있어 설치할 것이 없는 경우에도 띄운다(C/C++ 큐를 먼저 돌린 편집기). 다른 언어 세션에서는 띄우지 않는다.
- **R5b 어댑터가 없는 이미지:** 지금 판의 `sbuild-dev-rust`(bookworm)를 바탕으로 만든 바꾼 이미지로 Rust 세션을 열면 5.10 알림이 뜨고 5.4 알림은 뜨지 않는다. 한 편집기면 된다(판단은 편집기와 상관없다).
- **R6 C/C++:** 5.5 P2로 공유 설정을 바꿨을 때만 `queue-cpp.json`의 디버그를 두 편집기에서 다시 잰다.
- **R7 평문 위치와 메모리:** 표준 canary 검색, 캐시 볼륨 검색, 충돌 덤프 검사(`wsl-crashes` 새 파일 0개. `lldb-dap` 19는 디버그 끝에 비정상 종료할 수 있다). 컨테이너 최대 메모리와 이미지 크기를 적는다.

**[M8 실측]** 결과는 `docs/superpowers/reports/2026-12-16-m8-e2e.md`에 있다. R1–R7이 두 편집기에서 통과했고(R5b는 VS Code), 5.8의 멈춤 조건에는 걸리지 않았다. 다른 점은 셋이다.

- 실측 하네스에 `closeEditors` 단계를 더하고 Rust 큐의 첫 세션 끝에 두었다. 첫 세션 디버그(이 설계로 더한 것)가 연 편집기가 다음 세션에서 작업 공간이 풀리기 전에 다시 열리면, VS Code에서 rust-analyzer가 작업 공간 설정의 `rust-analyzer.testExplorer` 없이 시작해 시험을 찾지 못했다. M8 전 판(0.2.6)도 같아서 이 설계의 회귀가 아니다. 제품은 바꾸지 않고 `docs/extension.md`의 알려진 한계에 적었다.
- `lldb-dap`(C/C++)과 `lldb-dap-19`(Rust)가 디버그 단계 중에 한 번씩 비정상 종료했고, 커널이 덤프를 버렸다(R7의 예상대로). 디버그 결과에는 영향이 없었다.
- 최대 메모리는 Cursor 2.39 GiB, VS Code 2.82 GiB였다(첫 세션의 `cargo build` 무렵). `docs/extension.md`의 Rust 권장을 3.5 GiB 이상으로 적었다.

## 8. 위험

| 위험 | 영향 | 대응 |
|---|---|---|
| trixie에서 seccomp 아래 lldb가 ASLR 때문에 시작하지 않음 | Rust 디버그 불가 | C/C++와 같은 설정 둘. S1. 안 되면 5.8 |
| 툴체인 스크립트가 LLDB 19와 맞지 않음 | 값이 원시 구조로 보임 | S2. 안 되면 5.8(P4는 요청자 결정) |
| 사용자의 `"type": "lldb"` 설정이 CodeLLDB를 지우면 멈춤 | 디버그 시작 실패 | 5.4 알림, 5.6 문서. 지우는 것은 사용자 |
| 남은 CodeLLDB가 rust-analyzer의 디버그를 가져감 | 다운로드와 L3가 그대로 | 5.3의 `rust-analyzer.debug.engine` |
| 고정 rust-analyzer(Cursor)가 `lldb-dap` 엔진을 모름 | 코드 렌즈 디버그 불가 | S3. 안 되면 5.8 |
| 마켓의 `lldb-dap` 새 판이 Cursor 엔진(1.128)보다 높은 `engines.vscode`를 요구 | Cursor 설치 실패(G2) | C/C++와 같은 위험이다. 이 마일스톤 중에 나오면 5.8대로 멈추고 묻는다 |
| 옛 바탕으로 만든 바꾼 Rust 이미지 | 디버그가 조용히 깨지고, CodeLLDB를 지우면 수단이 없음 | 5.10 감지·알림과 문서. R5b |
| 실측 예제가 CodeLLDB 형식으로 남음 | 남은 CodeLLDB로 통과해 `lldb-dap`을 재지 못함 | 5.6에서 예제를 바꾸고, R2가 어댑터를 기록 |
| `lldb-dap` 19가 디버그 끝에 비정상 종료 | 코어 덤프에 평문 | 지금의 `--ulimit core=1`과 seccomp(`plaintext-locations.md`). R7 |
| 이미지가 커짐 | 첫 빌드 시간, 디스크 | S1에서 크기를 재고 문서에 적는다 |
| 큐의 첫 디버그 상한을 바꿈 | 다른 언어 큐 시험의 기준이 조용히 바뀜 | 상한은 그대로 둔다(6장) |

## 9. 구현자 재량

- init 파일의 경로와 방법(S2), 스크립트 폴더 링크의 이름, `sourceMap` 대응을 init 파일에 둘지.
- 알림 ID(32자 미만. 하네스 로그는 32자 이상인 ID를 가린다, `prompt-ids.ts`·`dev-log.ts`)와 문구의 세부, `globalState` 키 이름(알림마다 하나), 어댑터 확인 스크립트와 그것을 확장 목록 읽기와 묶을지.
- 예제(`scripts/e2e/fixtures/m3b/rust/`)의 빌드 작업 이름, 값 표시용 변수(5.6의 실행 설정 모양과 구성 이름 `m3b-rust`는 정해져 있다).
- R2에서 어댑터를 기록하는 방법(세션 종류 또는 프로세스).
- 하네스에 코드 렌즈 디버그 단계를 더할지(R4).
- **[M8 스파이크]** 값 표시는 P2, `sourceMap` 대응은 두지 않는다, 렌즈 단계는 더한다(편집기의 렌즈 목록으로 고른다, 계획).
- 작업 나누기와 순서(계획).

## 10. 요청자 결정

- 이 설계의 승인. 그 밖에는 5.8의 멈춤 조건에 걸릴 때만 묻는다.
- **[2026-12-15]** 요청자가 승인했다("네 후속작업을 승인합니다. Grok과 함께 작업을 수행해주세요").
