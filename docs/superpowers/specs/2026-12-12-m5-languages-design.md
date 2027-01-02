# M5 언어 설계: Node.js, C/C++, Java, C# (M5-B1–B4)

- 작성: 2026-12-12
- 상태: **승인됨(2026-12-12).** 구현자 점검과 Grok 교차 검토를 반영했고, 요청자가 9장 Q1–Q4를 모두 기본값으로 답하고 승인했다(M5-A 계획 Task 7 Step 3). 언어마다 계획(M5-B1–B4)은 이 문서를 근거로 쓴다.
- 상위 문서: 1단계 완료 설계(`2026-12-11-phase1-completion-roadmap-design.md`) 3장, 6장, 7장 W3–W6. 이미지, 묶음, 게시자 신뢰, `dev` 절, 캐시, Machine 설정, 실측 B1–B11의 틀은 M3-B 설계(`2026-11-28-m3b-dev-loop-design.md`) 5장·7장을 그대로 쓴다. 네 언어의 범위 안에서 이 문서와 다르면 이 문서가 우선한다.
- 범위: 언어마다 개발 이미지, 확장 묶음, Machine 설정, 의존성 캐시, `examples/<id>`, 실측 예제, 권장 메모리, 실측 기준. 언어마다 계획(7장 n.1)은 이 문서를 근거로 따로 쓴다.

## 1. 목적

M5-A 스파이크는 네 언어 모두 Cursor와 VS Code에서 Microsoft 전용 확장 없이 편집(a)과 시험·디버그(c)가 된다고 쟀다. 언어 목록은 원천 하나(`languages.json`)와 언어 항목 표(`LANGUAGES`)로 모였다. 이 문서는 그 위에 네 언어를 더할 값을 정한다. 스파이크가 언어 마일스톤에 넘긴 선택(C/C++ 디버거, Maven 판과 `mvn install`, C# 시험 확장과 언어 서버)도 여기서 정한다.

## 2. 근거

인용은 아래 약칭으로 한다. 행 번호는 그 파일의 것이다.

- **[로드맵]** `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`: 3.1(언어 표), 3.2(요청자가 승인한 기본 선택), 6.1 `[M5-A 스파이크]`, 6.2 `[M5-A 구현]`, 6.4(감시 실행), 7장 W3–W6, 9장(위험).
- **[스파이크]** `docs/superpowers/reports/2026-12-12-m5a-spikes.md`. Cursor 3.31.15, VS Code 1.150.0.
- **[M5-A 실측]** `docs/superpowers/reports/2026-12-12-m5a-e2e.md`. 발견 1(VS Code 에이전트 호스트), 발견 2(CodeLLDB 첫 디버그).
- **[에이전트 호스트 실측]** `docs/superpowers/reports/2026-12-12-agent-host-forwarding-e2e.md`. 발견 1을 고친 뒤(PR #150–#152) VS Code 1.150.0과 Cursor로 잰 것.
- **[M3-B]** M3-B 설계 5.3(Rust 이미지와 로그인 셸 PATH), 5.5(설치와 신뢰), 5.6(`dev` 절, pip `http-v2`), 5.9(Machine 설정을 늦게 읽음), 7장(B1–B11).
- **[계획]** `docs/superpowers/plans/2026-12-11-m5a-language-groundwork.md` "계획에서 정한 값"(언어 ID 형식, 포트, 표식, 감시 스크립트).
- **[이미지 조회]** `docker buildx imagetools inspect <이미지>`, 2026-12-12. 내려받지 않고 목록(index) 다이제스트와 linux/amd64 설정(`Env`, `Labels`, `Volumes`)만 읽었다.
- **[Open VSX 조회]** `https://open-vsx.org/api/<ns>/<name>`, 그 판의 `package.json`과 `.sha256`, 2026-12-12.
- **코드:** `packages/ext-protocol/src/languages.json`, `packages/ext-ui/src/languages.ts`, `container.ts`(확장 볼륨 `sbuild-<kind>-ext`, 캐시 마운트, `machineSettings`), `container-window.ts`(`installBundleWithServerCli`), `packages/ext-ui/pinned-resources.json`, `images/image-checks.mjs`, `packages/ext-ui/src/dev-queue.ts`(`CANARY_FIXTURES`), `packages/sync/src/vault.ts`(`DEFAULT_VAULT_EXCLUDES`), `scripts/e2e/m3a.mjs`(`PORTS`), `scripts/e2e/m3b.mjs`(`SCAN_IMAGE`).

## 3. 공통

### 3.1 언어 목록에 더하는 항목

언어 ID 형식은 [계획]대로 `^[a-z][a-z0-9]*$`, 16자 이하다. 항목은 마일스톤 순서로 배열 끝에 하나씩 더한다. 각 등록 PR은 자기 항목만 더한다.

| 마일스톤 | ID | `languages.json` 항목 | 새 캐시 이름 | 고르기 설명 |
|---|---|---|---|---|
| M5-B1 | `node` | `{ "id": "node", "caches": [] }` | 없음(3.6) | `Node.js 26 + npm` |
| M5-B2 | `cpp` | `{ "id": "cpp", "caches": [] }` | 없음 | `C/C++ (clang 19, CMake)` |
| M5-B3 | `java` | `{ "id": "java", "caches": ["maven"] }` | `maven` | `Java 21 + Maven 3.9` |
| M5-B4 | `csharp` | `{ "id": "csharp", "caches": ["nuget"] }` | `nuget` | `C# (.NET 10 SDK)` |

- 네 언어를 다 더하면 `BUILTIN_DEV_IMAGES`는 `go, python, rust, node, cpp, java, csharp`, `DEV_CACHE_NAMES`는 `go-modules, pip, cargo-registry, cargo-git, maven, nuget`이다. 리터럴 튜플이 JSON과 같은 순서임은 `packages/ext-protocol/test/languages.test.ts`가 고정한다([로드맵] 6.2 `[M5-A 구현]`).
- `schrodinger.yml`에는 `devImage: node`, `cpp`, `java`, `csharp`로 쓴다. 볼륨 이름은 지금처럼 `sbuild-devcache-<프로젝트 8자>-<캐시 이름>`이다([M3-B] 5.6).

### 3.2 등록 PR(7장 n.2)에 함께 들어가는 것

[로드맵] 6.2의 `[설계자 판단]`("등록 PR 하나")대로 다음이 한 PR에 있다.

- `images/dev-<id>/Dockerfile`(라벨 `io.sbuild.lang=<id>`), `images/image-checks.mjs`의 `TOOL_CHECKS[<id>]`.
- `languages.json` 항목, `project-config.ts`의 두 튜플, `languages.ts`의 `LANGUAGES[<id>]`(고르기 설명, 캐시 경로, 접두사, 설정, 묶음, 함께 설치되는 확장).
- **`dev-queue.ts`의 `CANARY_FIXTURES[<id>]`와 `CANARY_SUFFIXES`.** `Record<FixtureLang, …>`이라 목록에 ID를 더하면 타입 검사가 그 항목을 요구한다. 그래서 canary 모양은 7장 n.4(실측 예제)가 아니라 등록 PR에 들어간다. n.4 행의 "언어 항목의 canary 모양"은 [로드맵] 6.2 `[M5-A 구현]`으로 자리가 바뀐 것이다.
- 시험의 기대값: `languages.test.ts`의 고르기 목록(지금 세 항목을 정확히 비교한다), `extension-bundles.test.ts`(두 편집기 묶음, 아키텍처별 생략, 안내 문구), `languages.test.ts`의 `devCacheTarget keeps the cache paths`(캐시 이름 → 경로)와 `container.test.ts`(볼륨 마운트), C#은 `pinned.test.mjs`와 `packages/ext-ui/.vscodeignore`의 `!resources/csharp-linux-x64.vsix`(그 시험이 요구한다. 없으면 vsce가 파일을 뺀다). **[2026-12-27 바뀜]** C# 확장은 이제 넣지 않으므로 그 줄이 없어야 한다(7장).
- 문서: `docs/extension.md`(이미지 표, `dev.caches` 목록, 묶음 표), `docs/operations/offline-mirror.md`(이미지 이름, C#은 고정 VSIX).
- **판 올림(AGENTS.md):** `images/`를 바꾸므로 `packages/ext-ui/package.json`, `ext-protocol`의 `src`를 바꾸므로 `packages/ext-workspace/package.json`을 그때 `master`에서 하나씩 올린다(2026-12-12 `origin/master` `f0f5b71`: `sbuild-ui` 0.2.1, `sbuild-workspace` 0.3.18). M5-B2와 M5-B4는 `sync`(3.7)도 바꾼다. 같은 PR이면 올림은 한 번이다.
- 언어끼리 등록 PR이 겹칠 수 있다([로드맵] 7.1). 같은 판으로 올린 두 PR을 막는 필수 상태 검사(WBS 1.2)가 켜졌는지는 각 언어 계획에서 확인한다.

### 3.3 개발 이미지

틀은 `images/dev-go`·`dev-rust`와 같다. 기반은 `<태그>@sha256:<목록 다이제스트>`로 고정하고, `apt`로 `tini`·`procps`를 넣고, `common/sbuild-watch`를 복사하고, `/run/sbuild /repo /workspace`를 만들고, `HOME=/root`, 라벨 `io.sbuild.dev-image=1`·`io.sbuild.lang=<id>`, `WORKDIR /workspace`, 진입점 `tini -- sbuild-watch`다.

- 네 기반 모두 `Volumes`를 선언하지 않는다([이미지 조회]). `SBUILD_`로 시작하는 환경 변수도 없다.
- `sbuild-watch`는 0.2초마다 에이전트 호스트 전달 경로(`/tmp/vscode-ah-*`, `/root/.gnupg/S.*`)를 지운다(PR #150). 소수 초 `sleep`과 `stat -c`가 필요하다. 네 기반은 Debian·Ubuntu라 GNU coreutils다. 새 이미지도 `pnpm images:test` 1–10번을 모두 통과해야 한다. 9번은 이미지에 `gpgconf`가 있으면 그 소켓이 `/root/.gnupg/S.` 아래인지도 본다.
- 기반 이미지의 진입점(`docker-entrypoint.sh`, `/__cacert_entrypoint.sh` 등)은 고정 진입점이 덮는다.
- `apt` 패키지는 판을 고정하지 않는다. 이미지는 사용자의 PC에서 VSIX의 빌드 컨텍스트로 처음 만든다(`local-window.ts`). 그래서 `TOOL_CHECKS`가 주·부 판을 정규식으로 고정한다(Go·Rust와 같음).
- **로그인 셸 PATH:** 편집기는 로그인 셸로 환경을 읽고, Debian의 `/etc/profile`은 root의 PATH를 기본값으로 덮는다([M3-B] 5.3). 그래서 네 언어 모두 `TOOL_CHECKS`에 `bash -lc 'command -v <도구>'`를 넣는다.
  - Node.js(`/usr/local/bin`)와 C/C++(`/usr/bin`)는 Debian 기본 PATH 안이다.
  - Java와 C#의 기반은 Ubuntu 24.04다(라벨 `org.opencontainers.image.version: 24.04`, [이미지 조회]). Ubuntu의 `/etc/profile`이 PATH를 덮는지는 재지 않았다. C#의 `dotnet`은 `/usr/bin`에 있다고 보지만 검사가 판정한다.
  - **[설계자 판단]** Java는 검사 결과와 상관없이 `/etc/profile.d`에 `/opt/java/openjdk/bin`을 더한다. JDK는 `ENV PATH`에만 있다([이미지 조회]). 덮이지 않는 기반에서는 같은 경로를 한 번 더 넣을 뿐이고, Rust와 같은 방법이다.
- **[설계자 판단] 밖으로 나가는 부가 요청은 스위치가 있으면 끈다:** .NET CLI 원격 분석(`DOTNET_CLI_TELEMETRY_OPTOUT=1`, SDK 이미지에 없음 [이미지 조회]), npm 판 확인(`NPM_CONFIG_UPDATE_NOTIFIER=false`), Red Hat 원격 분석(`redhat.telemetry.enabled: false`), clangd 갱신 확인(`clangd.checkUpdates: false`). 평문이 든 컨테이너에서 나가는 요청을 줄이는 데 비용이 들지 않는다. Go의 `go.toolsManagement.checkForUpdates: off`와 같은 뜻이다.

### 3.4 확장 묶음

- **마켓 확장은 판을 고정하지 않는다.** 설치 명령이 `id@판`을 받지 못한다([M3-B] 5.5 `[M3-B 구현]`). 아래 판은 스파이크가 쓴 판과 [Open VSX 조회]의 판이다. VS Code 마켓에서 설치된 판은 n.5 보고서에 적는다(M5-A 실측 보고서의 "컨테이너의 언어 확장" 줄처럼).
- **Cursor 엔진(1.128):** 고른 확장의 `engines.vscode`는 모두 `^1.106.0` 이하이고, C++ TestMate만 `^1.125.0`이다([Open VSX 조회]). 이후 판이 Cursor 엔진을 넘으면 rust-analyzer처럼 "엔진이 맞는 마지막 정식판"을 Cursor용 고정 VSIX로 넣는다([M3-B] 5.2 `[M3-B 후속]`). B9 검사가 설치 실패를 잡는다.
- **확장 볼륨은 언어끼리 함께 쓴다**(`sbuild-<kind>-ext`, `container.ts` `runArgs`). Java(확장 폴더 192 MB)와 C#(Roslyn 189 MB)이 한 볼륨에 쌓인다([스파이크] 124·145행). `docs/extension.md`의 볼륨 표에 적는다. n.5에서 다른 언어의 컨테이너가 jdt.ls나 Roslyn LS를 띄우지 않는지 본다.
- **VS Code의 고정 VSIX 설치 경로가 아직 없다.** `installBundleWithServerCli`는 마켓 항목만 설치하고 VSIX 항목은 건너뛴다(`container-window.ts`, 주석 "a VSIX item here is a bundle-table mistake"). C#(7장)에서 이 경로를 더한다.

### 3.5 Machine 설정

[로드맵] 6.2의 `[설계자 판단]`대로 모든 언어의 키를 합쳐 모든 컨테이너에 쓴다. 접두사는 기존 것(`go.`, `basedpyright.`, `python.`, `cursorpyright.`)과 겹치지 않는다.

| 언어 | 접두사 | 키 |
|---|---|---|
| `node` | 없음 | 없음(편집기 내장 기능만 씀, [스파이크] 94행) |
| `cpp` | `clangd.`, `lldb-dap.` | `clangd.path: "/usr/bin/clangd"`, `clangd.checkUpdates: false`, `lldb-dap.executable-path: "/usr/bin/lldb-dap-19"`, ASLR 키 둘(5장) |
| `java` | `java.`, `redhat.` | `java.server.launchMode: "Standard"`, `java.configuration.updateBuildConfiguration: "automatic"`, `java.debug.settings.onBuildFailureProceed: true`, `redhat.telemetry.enabled: false` |
| `csharp` | `dotnet.` | `dotnet.server.useOmnisharp: false` |

- **[M8 구현]** `cpp` 행의 `lldb-dap.executable-path`는 `sbuild-ui` 0.2.7부터 `/usr/local/bin/lldb-dap`이다. C/C++ 이미지에서는 같은 `lldb-dap-19`로의 링크다. Rust 이미지의 같은 경로는 값 표시 스크립트를 불러오는 진입점이고, 확장이 이 설정을 PATH보다 먼저 읽어 공유 설정을 바꿨다(M8 설계 5.5 P2, M8 스파이크 S2). Rust 항목에는 접두사 `rust-analyzer.`와 `rust-analyzer.debug.engine: "llvm-vs-code-extensions.lldb-dap"`을 더했다.
- 키의 범위는 모두 `window`나 `machine-overridable`이다(각 확장의 `package.json`, [Open VSX 조회]). Machine 설정이 `window` 키에 닿는 것은 Python의 `python.languageServer`로 쟀다([M3-B] 5.2 `[M3-B 실측]`). Java의 키는 스파이크에서 사용자 설정에만 넣었으므로([스파이크] 134행), Machine 설정으로 같은 효과가 나는지 n.5에서 잰다. 통과 조건: Machine 설정만으로 디버그 시작이 빌드 실패 모달에 붙잡히지 않는다(8장). 안 되면 같은 키를 예제와 실측 예제의 작업 공간 설정(`.vscode/settings.json`)에 두고, 사용자 안내를 `docs/extension.md`에 적는다.
- 스파이크가 쓴 `java.help.firstView`, `java.help.showReleaseNotes`는 `redhat.java` 1.59.0의 `package.json`에 없다. 설치하지 않는 다른 확장의 키라 넣지 않는다. `clangd.checkUpdates`의 기본값은 이미 `false`다. 기본값이 바뀌어도 내려받지 않게 그대로 적는다.
- **Cursor는 프로필의 첫 세션에서 Machine 설정을 늦게 읽는다**([M3-B] 5.9). 그래서 설정 전에도 안전한 기본값이 필요하다. C/C++는 이미지에 `lldb-dap`(판 없는 이름)을 PATH에 둔다. C#은 기본값(OmniSharp)이 첫 활성화 때 내려받으므로, 새 프로필 첫 세션에서 `.omnisharp/`가 생기지 않는지 잰다(8장). 생기면 `dotnet.server.useOmnisharp: false`를 실측 예제의 작업 공간 설정에도 두고 다시 잰다. 그래도 생기면 첫 세션의 내려받기를 보고서에 적고 요청자에게 알린다.

### 3.6 의존성 캐시

**[설계자 판단]** 볼륨은 받은 것만 닿는 하위 경로에만 붙인다. 자기 빌드 결과나 설치본이 같은 캐시 폴더에 들어가는 도구는 그 부분을 tmpfs `/root`에 남긴다. pip을 `http-v2`에만 붙인 것과 같다([M3-B] 5.6 `[M3-B 최종 검토]`, D7).

| 이름 | 붙는 곳 | 이미지 ENV | 평문이 들어가지 않는 근거 | B4에서 할 것 |
|---|---|---|---|---|
| `maven` | `/root/.m2/repository/cached` | 분할 로컬 저장소를 켬(6장) | 분할하면 받은 것은 `cached/`, `mvn install`한 자기 산출물은 `installed/`로 간다. 분할이 꺼진 Maven(jdt.ls 포함)은 저장소 뿌리의 `<groupId 경로>/`에 쓰므로 역시 볼륨에 닿지 않는다(groupId의 첫 마디가 `cached`인 프로젝트만 예외라 문서에 적는다). 볼륨에 쓰는 것은 분할된 받기뿐이다 | `mvn install`. `installed/` 아래 자기 산출물이 있는지(헛통과 방지) |
| `nuget` | `/root/.local/share/NuGet/http-cache` | `NUGET_HTTP_CACHE_PATH`(이 경로), `NUGET_PACKAGES=/root/.nuget/packages` | HTTP 공급원의 응답만 담는다. 전역 패키지 폴더(`~/.nuget/packages`)는 로컬 폴더 공급원의 자기 패키지(`dotnet pack` 결과)도 풀어 두므로 볼륨을 붙이지 않는다 | 로컬 폴더 공급원에 자기 패키지를 두고 다른 프로젝트가 복원 |

- **[설계자 판단] Node.js는 캐시 이름을 두지 않는다.** npm의 `_cacache`는 받은 묶음과 자기 묶음을 같은 내용 주소 트리에 둔다. 2026-12-12에 기반 이미지(4장의 다이제스트, npm 11.21.3, 네트워크 없음)에서 쟀다: `npm pack`이 자기 묶음을 `_cacache/content-v2`에 넣었고, `npm install ./<묶음>` 뒤에도 남았다(canary가 든 파일 1개). 받은 것만 닿는 하위 경로가 없으므로 pip의 규칙([M3-B] 5.6, 자기 코드가 들어가면 그 이름을 내놓지 않는다)대로 뺀다. `~/.npm`은 tmpfs `/root`에 남아 세션마다 다시 받는다. 스파이크의 canary 0([스파이크] 90–92행)은 의존성 `npm install`만 잰 것이다(구현자 점검, Grok 검토).
- C/C++는 패키지 관리자를 쓰지 않으므로([로드맵] 3.2) 캐시가 없다. CMake `FetchContent`는 빌드 폴더(작업 공간)에 받는다.
- **`nuget`은 효과를 재고 내놓는다.** HTTP 캐시에 `.nupkg`가 들어 다음 세션의 복원이 다시 받지 않는지는 재지 않았다. M5-B4 실측에서 효과가 없으면 `nuget` 이름을 목록에서 뺀다. 전역 패키지 폴더로 옮기지 않는다.

  **[M5-B4 실측]** 효과가 있다. 같은 프로필의 다음 세션(새 컨테이너)에서 네트워크를 막고 빈 전역 패키지 폴더로 실측 예제의 `dotnet restore test`를 돌리자 HTTP 캐시만으로 성공했다(두 편집기 모두 캐시 적중 29, 네트워크 요청 0, 패키지 13, 1.7–2.2초). 그래서 `nuget`을 목록에 둔다. 앞 세션이 받은 지 약 10분 뒤에 잰 것이다. NuGet 문서는 HTTP 캐시의 응답을 30분 동안 다시 묻지 않고 쓴다고 하므로(재지 않음), 그보다 오래된 캐시로 네트워크 없이 복원되는지는 재지 않았다(`docs/superpowers/reports/2026-12-13-m5b4-e2e.md` "`nuget` 캐시").
- **`maven`의 분할 설정**(`aether.enhancedLocalRepository.split`, 접두사 `cached`·`installed`)은 Maven 3.9의 저장소 해석기 설정으로 알고 있다. 키 이름과 동작은 이 설계가 재지 않았다. 등록 PR이 이미지에서 확인하고, B4가 `installed/`와 `cached/`를 함께 봐서 판정한다.
- **`/root`(2 GiB, 고정)의 압박:** 볼륨 밖의 것은 모두 `/root` tmpfs에 남는다. C#의 전역 패키지 폴더는 캐시를 켜도 늘 `/root`다. Java도 `maven`을 켜지 않으면 `~/.m2` 전체가 `/root`다. jdt.ls의 작업 공간 데이터도 여기에 생긴다([스파이크] 162행). n.5에서 실측 예제의 `/root` 사용량을 적는다. 대표 프로젝트가 2 GiB에 가까우면 후속 설계로 넘긴다(`/root` 크기는 M3-B가 고정했다).

### 3.7 무시 파일 보관소의 기본 제외

**[설계자 판단, 요청자 확인 9장 Q4]** `DEFAULT_VAULT_EXCLUDES`(`packages/sync/src/vault.ts`)에 `.cache`(M5-B2), `bin`과 `obj`(M5-B4)를 더한다.

- clangd의 배경 색인은 작업 공간의 `.cache/clangd/index`에 생긴다([스파이크] 113행). .NET은 `bin/`, `obj/`에 빌드 결과를 둔다. 둘 다 다시 만들 수 있는 파생물이다.
- 이것들이 `.gitignore`에 있으면 보관소로 가서 한도(파일 1 MiB, 1만 개, 합 200 MB)를 쓰고 건너뜀 알림을 낸다. `target`, `build`, `node_modules`는 이미 제외 목록에 있다.
- 바뀌는 동작: 그 이름의 무시된 폴더는 세션을 넘어 남지 않는다. `docs/extension.md` "무시 파일 보관소"에 적는다. `sync`를 바꾸므로 작업 공간 확장 판을 올린다.
- `.gitignore`에 없으면 색인이 저장소로 동기화된다(암호문). clangd의 권고처럼 예제와 실측 예제의 `.gitignore`에 `.cache/`를 두고, 문서에 안내한다.

### 3.8 예제와 실측 예제

- **`examples/<id>`:** `examples/go|python|rust`와 같은 모양이다. `build.Dockerfile`은 빈 컨텍스트로 만들어 도구 설치와 `ENV`만 둔다. 자리표시자 `__SBUILD_CANARY__`가 든 `canary.txt`를 두고, `GET /`는 `<id>:<표식>`(`text/plain`)이다. 대상 이름은 언어 ID다. 포트는 8081–8083 다음인 8084(`node`), 8085(`cpp`), 8086(`java`), 8087(`csharp`)이다.
  - `m3a.mjs`의 `PORTS`(`{ rust: 8081, go: 8082, python: 8083 }`)와 `ARTIFACT_NAMES`(봉인 묶음에서 찾는 이름)는 세 언어 고정이고, `--targets` 기본값은 언어 목록이다. 그래서 등록 PR(n.2) 뒤 예제 PR(n.3) 전까지는 `m3a.mjs run`을 `--targets`로 돌린다. n.3이 두 표에 항목을 더한다.
  - **[M5-B1 구현]** n.3(`examples/node`, PR #155)이 `PORTS.node = 8084`와 `ARTIFACT_NAMES.node = ['server.js']`를 더했다. 위 두 표는 이제 네 언어다. 다음 언어의 n.3은 자기 항목만 더한다.
  - R1은 4바이트 미만 이름을 찾지 않는다(`m3a.mjs`). 대상 이름 `cpp`는 검사되지 않으므로, 산출물 이름(`sbuild-example-cpp`)을 `ARTIFACT_NAMES`에 넣어 그 검사를 대신한다(Go의 `go`와 같은 한계).
- **실측 예제 `scripts/e2e/fixtures/m3b/<id>`:** M3-B 예제와 같다. `schrodinger.yml`(`devImage`, `dev.caches`), 통과하는 시험 하나와 하네스가 쓰는 canary 시험, `answer`에 42를 넣는 디버그 대상, 작업 `m3b-print`, 표식 서버와 배경 작업 `m3b-watch`가 있다. 표식은 `m3b-v1` → `m3b-v2`다. 감시 포트는 8766–8768([계획]) 다음인 8769–8772다.
- **canary 모양**(`CANARY_FIXTURES`, `<c>`는 하네스의 `canaryTest`):

| 언어 | 접미사 | 파일 | 모양 |
|---|---|---|---|
| `node` | `.ts` | `<dir>/canary.test.ts` | Vitest `test('<c>', () => { throw new Error('<c>'); })` |
| `cpp` | `.cpp` | `<dir>/canary_test.cpp` | GoogleTest `TEST(Canary, <c>) { FAIL() << "<c>"; }` |
| `java` | `.java` | `<dir>/CanaryTest.java`, `dir`은 `src/test/java/m3b`(`package m3b;`, 다른 시험과 같은 패키지) | JUnit 5 `@Test void <c>() { fail("<c>"); }` |
| `csharp` | `.cs` | `<dir>/Canary.cs`, `dir`은 시험 프로젝트 폴더 | xUnit `[Fact] public void <c>() => Assert.Fail("<c>");` |

  네 언어 뒤 `CANARY_SUFFIXES`는 `['.go', '.py', '.rs', '.ts', '.cpp', '.java', '.cs', '.txt']`다(시험이 `CANARY_FIXTURES`의 순서와 같음을 고정한다).
- **큐 `queue-<id>.json`:** `queue-rust.json`(34단계, [M5-A 실측])과 같은 순서다. 다른 점:
  - `languageCheck`(정의로 이동, 오류 표시)를 넣는다. 3.1 (a)가 이 단계로 정의되는데 M3-B 큐에는 없다.
  - 새 단계(`languageCheck`, C/C++의 `m3b-build` 작업 등)는 모두 `"window": "container"`를 단다. `window`가 없으면 하네스가 두 창에서 돌린다(`dev-harness.ts`).
  - 언어별 B8·B4·B9 단계는 8장의 표대로다.
  - 끝의 핫 리로드 네 단계(`runTask m3b-watch` → `portCheck v1` → `writeFile` → `portCheck v2`)는 Task 5와 같다. `dev-queue.test.ts`의 `M5-A hot reload fixtures`는 작업 명령이 `sh .vscode/m3b-watch.sh`로 시작하기를 요구한다. Node.js(`node --watch`)와 C#(`dotnet watch`)을 더할 때 언어별 감시 명령을 받게 그 시험을 넓힌다.

### 3.9 메모리

| 언어 | 컨테이너 최대 메모리 [스파이크] | `dev.memory` | Docker에 남길 메모리(문서 권장) |
|---|---|---|---|
| `node` | Cursor 1.75, VS Code 1.44 GiB | 기본 2g | 2 GiB 이상 |
| `cpp` | Cursor 1.46, VS Code 0.92 GiB | 기본 2g | 2 GiB 이상 |
| `java` | Cursor 1.74–2.12, VS Code 1.71 GiB | 기본 2g | 2.5 GiB 이상 |
| `csharp` | Cursor 2.09(Roslyn), VS Code 1.56 GiB | 기본 2g | 2.5 GiB 이상 |

- **[설계자 판단] `dev.memory`는 네 언어 모두 기본 2g다.** `dev.memory`는 `/workspace` tmpfs 크기라 위의 최대 메모리와 다른 양이다. 스파이크 샘플은 2g 안에 들었고, 작업 공간 크기는 재지 않았다([스파이크] 175행). 크기를 가르는 것(`node_modules`, `target/`, `bin/obj`, `build/`)은 프로젝트에 달렸다. n.5에서 `/workspace`와 `/root` 사용량을 적고, 실측 예제가 넘으면 그 예제의 `schrodinger.yml`에만 적는다(Go 실측 예제의 `memory: 3g`와 같음).
- Docker 권장은 스파이크 제안(Java·C# 2.5 GiB 이상, [스파이크] 175행)을 따른다. Rust는 스파이크 1.94 GiB([M3-B] 6장 S4)에 비해 실측이 3.01 GiB(M3-B 실측 B7)였다. 스파이크 값은 실측보다 낮을 수 있으므로 문서의 숫자는 n.5의 측정으로 정한다.

  **[M5-B1 실측]** Node.js의 컨테이너 최대 메모리는 Cursor 1.50–1.53 GiB, VS Code 1.29–1.44 GiB였다. 스파이크 값보다 높지 않다. `npm ci` 뒤 `/workspace`는 28.1 MiB(그 가운데 `node_modules` 25.7 MiB), `/root`는 14.2 MiB였다(VS Code에서 잼). 그래서 `dev.memory` 기본 2g와 Docker 권장 2 GiB 이상을 그대로 두고, 실측 예제의 `schrodinger.yml`에도 `memory`를 두지 않는다(`docs/superpowers/reports/2026-12-12-m5b1-e2e.md`, `docs/extension.md` "Docker Desktop 요구 사항").

  **[M5-B2 실측]** C/C++의 컨테이너 최대 메모리(언어 서버·시험·디버그까지 돈 두 번째 세션)는 Cursor 1.21–1.37 GiB, VS Code 1.26–1.27 GiB였다. 두 번째 세션의 디버그 전에 큐가 멈춰 정리 전까지 더 떠 있던 Cursor 두 회차는 1.41, 1.54 GiB였다. Cursor는 스파이크 값(1.46 GiB)과 비슷하고, VS Code는 스파이크 값(0.92 GiB)보다 높다. 모두 2 GiB 안이다. 빌드·시험·색인 뒤 `/workspace`는 약 1.6 MB, `/root`는 약 171 MB였다(Cursor, 두 번째 세션 끝). VS Code의 새 세션(빌드 하나 뒤)에서 `/root`는 약 7 MB였다. 그래서 `dev.memory` 기본 2g와 Docker 권장 2 GiB 이상을 그대로 둔다(`docs/superpowers/reports/2026-12-13-m5b2-e2e.md`).

  **[M5-B3 실측]** Java의 컨테이너 최대 메모리(언어 서버·시험·디버그·`mvn install`까지 돈 두 번째 세션)는 Cursor 2.23 GiB, VS Code 2.14 GiB였다. 첫 세션은 1.69, 1.59 GiB, B5(감시 서버와 멈춘 디버그)는 2.15, 1.99 GiB였다. 스파이크의 최고값(Cursor 2.12, VS Code 1.71 GiB)보다 0.11, 0.43 GiB 높고, Docker 권장 2.5 GiB 이상 안이다. `/workspace`는 `mvn install` 뒤에도 100 KiB였고, `/root`는 130–212 MiB였다(편집기 서버, jdt.ls의 작업 공간 저장소와 받은 의존성). 그래서 `dev.memory` 기본 2g와 Docker 권장 2.5 GiB 이상을 그대로 둔다(`docs/superpowers/reports/2026-12-13-m5b3-e2e.md`).

  **[M5-B4 실측]** C#의 컨테이너 최대 메모리는 B5 세션(Roslyn LS, `dotnet watch`, 멈춘 디버그)에서 Cursor 1.71 GiB, VS Code 2.00 GiB였다. 언어 서버·시험·디버그·`dotnet pack`·핫 리로드까지 돈 두 번째 세션은 1.44, 1.88 GiB, 첫 세션은 1.53, 1.37 GiB였다. 스파이크 값(Cursor 2.09, VS Code 1.56 GiB)과 비교해 Cursor는 낮고 VS Code는 0.44 GiB 높으며, Docker 권장 2.5 GiB 이상 안이다. `/workspace`는 복원·시험·`dotnet pack` 뒤 6.4 MiB(VS Code 두 번째 세션. Cursor의 전체 큐는 `df` 표본이 없다), `/root`는 Cursor B5 69.2 MiB, VS Code 214.8 MiB였다(무엇이 차지했는지는 나눠 재지 않음). 그래서 `dev.memory` 기본 2g와 Docker 권장 2.5 GiB 이상을 그대로 둔다(`docs/superpowers/reports/2026-12-13-m5b4-e2e.md`).

## 4. Node.js (`node`, M5-B1)

| 항목 | 정한 값 | 근거 |
|---|---|---|
| 기반 | `node:26-bookworm@sha256:b355f0cc26c413eda7a4e04be3d14a992b5aa37ee2a5d772f626f01f77c47255` | [이미지 조회]. `node:lts-bookworm`과 같은 다이제스트라 26이 LTS다([로드맵] 3.2 "Node LTS 하나") |
| 도구 | Node 26.15.0, npm 11.21.3, `tini`, `procps` | `NODE_VERSION=26.15.0` [이미지 조회], npm은 [스파이크] 33행 |
| `TOOL_CHECKS` | `node --version`(`^v26\.`), `npm --version`(`^11\.`), `bash -lc 'command -v node'`(`/usr/local/bin/node`), `tini --version` | 3.3 |
| 언어 서버·디버거 | 편집기 내장 TypeScript(`tsserver`)와 `js-debug`(`pwa-node`). 설치 없음 | [스파이크] 85·87행 |
| 묶음(두 편집기) | 마켓 `vitest.explorer`(스파이크·Open VSX 1.52.2, `^1.88.0`, MIT) | [스파이크] 85행, [Open VSX 조회] |
| 고정 VSIX, 함께 설치 | 없음 | [스파이크] 170행 |
| 캐시 | 없음 | 3.6 |
| 감시 | `node --watch`(내장, 이벤트 기반) | [로드맵] 6.4. 컨테이너 안에서 0.43–0.44초 [스파이크] 88행 |
| 게시자 신뢰(Cursor) | 1번 | [스파이크] 64행 |

- **[설계자 판단] 기반은 slim이 아닌 bookworm 전체 이미지다.** 네이티브 모듈 빌드(node-gyp)에 필요한 `python3`, `make`, `g++`, git 의존성용 `git`이 들어 있다. 스파이크가 잰 이미지이기도 하다. 캐시가 없어 B4는 돌지 않는다(3.6).
- **[설계자 판단] 시험 도구는 Vitest 3과 `vitest.explorer`다**(스파이크가 쟀음). `vitest.explorer`는 `vitest.config.*`가 있어야 켜진다([스파이크] 86행). 예제와 실측 예제에 `vitest.config.ts`를 둔다.

  **[M5-B1 실측]** `vitest.config.*`만으로는 두 번째 세션부터 켜지지 않았다. 확장 호스트는 `workspaceContains:`를 시작할 때만 보는데, 그때 `/workspace`는 아직 비어 있다(`WS.start`가 그 뒤에 푼다). 확장 볼륨에 처음 설치하는 세션에서만 설치 순간에 조건을 다시 봐서 켜졌다(VS Code v-node2·v-node3의 `runTests` 0건, v-node4에서 원인 확인). `sbuild-workspace` 0.3.20이 `WS.start`와 가져오기 뒤 이 조건을 다시 보고 켠다(PR #159, `docs/extension.md` "실행·시험·디버그"). 새 세션은 `node_modules`가 비어 있으므로 `npm ci` 뒤 시험 화면을 새로 고쳐야 한다. `vitest.explorer`의 새로 고침이 설정과 Vitest를 다시 찾는다.

  **[보안 갱신, 2026-12-13]** 실측 예제의 Vitest를 3.2.7에서 4.1.12로 올렸다.
  - **까닭:** GitHub Dependabot 경고 #4–#8의 권고 넷이 3.2.7과 그 의존성에 걸렸다. `@vitest/mocker`의 GHSA-82fw-gwwq-j7x9와 GHSA-qxg6-89mg-rqv8, `tinypool` 1.1.1의 GHSA-5gmw-xhrv-c9v3와 GHSA-85c8-ppgw-ccpr이다. Vitest 3 계열에는 수정판이 없다.
    - `@vitest/mocker`의 둘은 Vite 개발 서버 소켓의 `interceptorPlugin`이 전제다. 이 예제는 Node 시험만 돌리므로 그 전제가 없다.
    - `tinypool`의 둘은 프로토타입 오염이 이미 있을 때 워커에서 코드를 실행한다. 3.2.7의 잠금에는 오염원이 없었다. 그러나 3.2.7에서는 `tinypool`이 시험을 돌릴 때 로드됐고, 그 컨테이너에는 평문 작업 공간이 있다.
  - **고른 판:** 4.1.12는 네 권고를 모두 닫고 `tinypool`에 기대지 않는다(`npm audit` 0건). `vitest.explorer` 1.52.2의 README는 Vitest 1.4 이상을 요구하고, 4.1 이상과 5의 기능도 적는다. 5.x가 아닌 4.1을 고른 까닭은 두 가지다. 네 권고를 닫는 가장 작은 판 이동이다. 그리고 두 편집기에서 잰 판이 4.1.12다(5.1.2는 편집기 밖 `vitest run`만 재 봤다).
  - **판과 잠금 파일:** node 개발 이미지 안에서 정했다(`npm install --package-lock-only`, 실측 예제 README).
  - **크기 변화:** Vite가 7에서 8로 올라 Rolldown과 Lightning CSS의 네이티브 패키지가 들어왔다. 그래서 `npm ci` 뒤 `node_modules`는 25.7 MiB에서 43.2 MiB가 됐다. 이 폴더는 `/workspace` tmpfs의 무시 파일이라 저장소로 가지 않는다.
  - 두 편집기에서 `queue-node.json`을 다시 잰 결과는 M5-B1 보고서의 "Vitest 4.1.12 재실측"에 있다.
  - 예제(`examples/node`)는 Vitest를 쓰지 않아 바뀌지 않았다.
- `.ts`는 Node 26의 타입 제거로 바로 실행하고 중단점도 `.ts`에 건다([스파이크] 87행). 지울 수 있는 구문만 쓴다(`tsconfig.json`의 `erasableSyntaxOnly`, 가져오기에 `.ts` 확장자).
- `npm install -g`는 읽기 전용 루트라 실패한다. 다른 이미지의 전역 설치와 같은 한계로 문서에 적는다.
- **예제 `examples/node`:**
  ```yaml
  node:
    dir: node
    build:
      dockerfile: build.Dockerfile   # FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e, ENV npm_config_cache=/cache/npm
      command: [sh, -c, "npm ci && npx tsc -p . && cp canary.txt dist/"]
      artifacts: [dist]
      caches: [/cache/npm]
      network: true
    run:
      dockerfile: run.Dockerfile     # 같은 node:26-alpine 다이제스트
      command: [node, dist/server.js]
      ports: [8084]
  ```
  봉인 빌드의 캐시(`/cache/npm`, M3-A `build.caches`)에는 `npm ci`가 받은 것만 남는다. 빌드 명령이 `npm pack`이나 로컬 묶음 설치를 하지 않기 때문이다(3.6의 개발 캐시와 다른 볼륨이다). 개발 의존성은 `typescript` 하나다. `package-lock.json`을 커밋한다(Rust의 `Cargo.lock`과 같음). `node:26-alpine` 다이제스트는 [이미지 조회].

  **[M5-B1 구현]** 예제에는 `vitest.config.ts`를 두지 않는다. 위 판단("예제와 실측 예제에 둔다")과 다르다. 예제는 Go·Python·Rust 예제처럼 봉인 빌드와 실행만 보이고 시험이 없다. 두면 `tsc -p .`가 설치하지 않은 `vitest`를 가져오는 파일을 컴파일한다. `vitest.config.ts`는 시험 화면을 재는 실측 예제에만 있다. 또 개발 의존성은 `typescript` 7.0.2와 `@types/node` 26.6.12 둘이다. 서버가 `node:http`·`node:fs`와 `process`를 쓰므로 `tsc`는 Node 형 정의 없이 형 검사를 통과하지 못한다. TypeScript 6부터 `types`의 기본값이 빈 목록이라 `tsconfig.json`에 `"types": ["node"]`를 둔다. 판은 `node:26-alpine` 빌드 이미지 안의 `npm view`로 정했고(2026-12-12), 잠금 파일도 그 이미지에서 만들었다. TypeScript 7은 플랫폼별 네이티브 패키지(`@typescript/typescript-linux-x64` 등)를 선택 의존성으로 받는다. Alpine(musl)에서도 `linux-x64` 패키지로 빌드가 됐다.
- **실측 예제:** `package.json`(Vitest), `package-lock.json`, `vitest.config.ts`, `tsconfig.json`, `src/main.ts`(디버그 대상), `tests/main.test.ts`, `src/m3b-serve.ts`와 `src/m3b-marker.ts`(`export const MARKER = 'm3b-v1';`). 실행 설정은 `type: node`, `program: ${workspaceFolder}/src/main.ts`다. `m3b-watch`는 `node --watch src/m3b-serve.ts`(8769)다. `dev.caches`는 두지 않는다.

  **[M5-B1 구현]** 실측 예제에 `src/compute.ts`(`compute()`가 `6 * 7`을 돌려줌)를 더했다. `src/main.ts`는 `compute()`를 `answer`에 넣고 다음 줄에서 찍고, 시험(`tests/main.test.ts`)은 `compute()`만 가져온다. 시험이 `main.ts`를 가져오면 그 최상위 출력이 시험 중에 돌기 때문이다. 또 개발 의존성에 Vitest와 함께 `@types/node`(26.6.12)를 두고 `tsconfig.json`에 `"types": ["node"]`를 둔다. `src/m3b-serve.ts`가 `node:http`를 쓰므로, 없으면 편집기가 그 파일에 오류를 띄운다. 예제(`examples/node`)와 같은 이유다. (a)의 오류 표시 검사는 `src/lang-check.ts`의 진단만 세므로 이 선택과 상관없다.
- 이 마일스톤의 (d)가 이벤트 기반 감시의 측정이다. 끝나야 완료 조건 12를 모든 언어에서 충족으로 본다([로드맵] 6.4, W3 n.5).

  **[M5-B1 실측]** 이벤트 기반 감시를 두 편집기에서 쟀다(저장 뒤 0.6–3.8초). 위 문장은 이 측정이 조건 12의 전제라는 뜻이다. 이것만으로 조건 12가 충족되지는 않는다. C/C++·Java(`m3b-watch.sh`)와 C#(`dotnet watch`)의 (d)가 각 마일스톤에서 통과할 때까지 조건 12는 "부분"이다([로드맵] 6.4 `[M5-B1 실측]`, `docs/superpowers/reports/2026-12-12-m5b1-e2e.md`).

  **[M5-B2 실측]** C/C++의 (d)는 두 편집기에서 통과했다(저장 뒤 1.5–3.6초, `docs/superpowers/reports/2026-12-13-m5b2-e2e.md`). 남은 것은 Java와 C#이다.

  **[M5-B3 실측]** Java의 (d)는 두 편집기에서 통과했다(저장 뒤 1.5–1.7초, `docs/superpowers/reports/2026-12-13-m5b3-e2e.md`). 남은 것은 C#이다.

  **[M5-B4 실측]** C#의 (d)(`dotnet watch`)는 두 편집기에서 통과했다(저장 뒤 1.5–1.7초, `docs/superpowers/reports/2026-12-13-m5b4-e2e.md`). 네 언어의 (d)가 모두 통과해 조건 12는 충족이다([로드맵] 6.4 `[M5-B4 실측]`).

## 5. C/C++ (`cpp`, M5-B2)

| 항목 | 정한 값 | 근거 |
|---|---|---|
| 기반 | `debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0` | [이미지 조회], 스파이크와 같은 기반([스파이크] 34행) |
| 도구 | clang 19.1.7, clangd 19.1.7, lldb 19(`lldb-dap-19`), CMake 3.31.6, Ninja, `libgtest-dev`, `tini`, `procps`. `/usr/local/bin/lldb-dap` → `/usr/bin/lldb-dap-19` | [스파이크] 34행. 링크는 3.5 |
| `TOOL_CHECKS` | `clang --version`(`version 19\.`), `clangd --version`(`version 19\.`), `cmake --version`(`3\.31\.`), `ninja --version`, `bash -lc 'command -v clangd'`, `bash -lc 'command -v lldb-dap'` | 3.3 |
| 묶음(두 편집기) | 마켓 `llvm-vs-code-extensions.vscode-clangd`(0.6.0, `^1.75.0`, MIT), `llvm-vs-code-extensions.lldb-dap`(정식판 0.4.1, `^1.75.0`), `matepek.vscode-catch2-test-adapter`(C++ TestMate 4.27.1, `^1.125.0`, MIT) | [스파이크] 99–101행, [Open VSX 조회] |
| 고정 VSIX, 함께 설치 | 없음 | [스파이크] 171행 |
| Machine 설정 | 3.5 표 | [스파이크] 114–117행 |
| 캐시 | 없음 | 3.6 |
| 감시 | `m3b-watch.sh`(1초 수정 시각 비교) + `cmake --build` + 재시작 | [스파이크] 111행, [계획] |
| 게시자 신뢰(Cursor) | 2번 | [스파이크] 66행 |

- **[설계자 판단, 요청자 확인 9장 Q2] 디버거는 LLVM `lldb-dap`이다. CodeLLDB가 아니다.**
  - **실행 중에 내려받지 않는다.** `lldb-dap` 확장은 이미지의 `lldb-dap-19`를 쓴다(`lldb-dap.executable-path`, [스파이크] 112행). CodeLLDB는 Open VSX에 플랫폼 공통(universal) VSIX만 있고([Open VSX 조회]), 처음 쓸 때 플랫폼 패키지를 받는다. [로드맵] 9장은 확장이 실행 중에 받는 도구를 이미지에 넣으라고 한다.
  - **CodeLLDB는 Cursor 첫 디버그가 멈춘 기록이 둘이다.** 스파이크에서 240초([스파이크] 110행), M5-A 실측 `c-rs1`에서 30분([M5-A 실측] 발견 2).
  - **도구 체인이 하나다.** clang, clangd, lldb가 모두 LLVM 19이고 게시자도 clangd와 같다.
  - 비용: 기본 seccomp가 lldb의 ASLR 끄기를 막아 설정이 더 필요하다(아래. M5-B2 실측으로 둘). `lldb-dap`의 정식판은 0.4.1(2025-12-18)이고, 그 뒤 항목은 모두 시험판(최신 0.7.20261211)이다([Open VSX 조회], [스파이크] 100행).
  - [로드맵] 3.2의 선택(CMake, clang)은 그대로다. 그 이유 칸의 "Rust의 디버거(CodeLLDB)를 다시 쓸 수 있다"는 이 판단으로 쓰이지 않는다. Rust의 디버거는 바꾸지 않는다(`lldb-dap`으로의 전환은 [로드맵] 4장 P2 그대로).
    - **[M8 구현]** 그 전환을 M8에서 했다(`docs/superpowers/specs/2026-12-15-m8-rust-lldb-dap-design.md`, `sbuild-ui` 0.2.7). Rust도 이미지의 `lldb-dap-19`를 쓰고, ASLR 키 둘을 C/C++와 함께 쓴다. 공유 설정이 바뀌었으므로 C/C++ 디버그는 M8 실측 R6에서 다시 잰다.
- **ASLR:** 컨테이너 권한이나 seccomp 완화는 더하지 않는다([M3-B] 2.3). 스파이크는 실행 설정의 `initCommands: ["settings set target.disable-aslr false"]`로 됐고, 실행 설정의 `disableASLR: false`로는 되지 않았다([스파이크] 104–107행). 된 회차의 실행 설정에는 둘이 함께 있었다(아래 `[M5-B2 실측]`). 확장 0.4.1에는 실행 설정의 기본값을 주는 설정 `lldb-dap.initCommands`와 `lldb-dap.disableASLR`이 있다([Open VSX 조회], `package.json`). M5-B2는 이 순서로 재서, ASLR 줄이 없는 `launch.json`이 중단점에서 멈추게 하는 첫 방법을 Machine 설정에 넣는다.
  1. `lldb-dap.initCommands: ["settings set target.disable-aslr false"]`
  2. `lldb-dap.disableASLR: false`
  3. 둘 다 안 되면 예제와 실측 예제의 `launch.json`에 `initCommands`를 두고, 사용자가 같은 줄을 넣어야 한다고 `docs/extension.md`에 적는다.

  사용자가 자기 `initCommands`를 쓰면 Machine 설정의 기본값을 덮는다. 이것도 문서에 적는다.

  **[M5-B2 계획]** (`docs/superpowers/plans/2026-12-12-m5b2-cpp.md`)
  - **2번은 건너뛴다.** `lldb-dap` 0.4.1의 `resolveDebugConfiguration`(VSIX의 `out/extension.js`, 2026-12-12에 읽음)은 디버그를 시작할 때 `lldb-dap.*` 설정을 읽는다. 기본값과 다른 값만, 실행 설정에 같은 키가 없을 때 실행 설정으로 복사한다. 그래서 2번은 실행 설정의 `disableASLR: false`와 같다. 스파이크에서 그 모양은 시작하지 않았다. 1번이 안 되면 3번으로 간다.
  - **ASLR 키는 1번 하나만 둔다.** 둘을 함께 두면 통과가 어느 키 덕인지 알 수 없다.
  - **실측 예제의 `launch.json`에는 `initCommands`와 `disableASLR`를 두지 않는다.** 실행 설정의 키(빈 배열 포함)가 Machine 설정을 덮기 때문이다.
  - **첫 세션에서도 잰다.** Cursor는 프로필의 첫 세션에서 Machine 설정을 늦게 읽었다(M3-B 설계 5.9). 그래서 실측 큐의 첫 세션에서도 디버그를 한 번 잰다. 첫 세션에서 실패하고 두 번째 세션에서만 통과하면 3번으로 간다.
  - **확장 셋의 활성화 조건에는 `workspaceContains:`가 없다**(clangd `onLanguage:*`, `lldb-dap` `onDebug`, C++ TestMate `onStartupFinished`. Open VSX `package.json`, 2026-12-12). 그래서 4장 `[M5-B1 실측]`의 늦은 활성화와 상관없다.

  **[M5-B2 실측]** 1번 하나로는 디버그가 시작하지 않았다. 1번과 2번을 함께 둔다(`docs/superpowers/reports/2026-12-13-m5b2-e2e.md`).
  - **큐:** Cursor 회차 둘(`c-cpp1`, `c-cpp2`)의 디버그가 첫 세션과 두 번째 세션 모두 `NotStarted`였다. `c-cpp2`의 확장 기록에는 두 세션 모두 Machine 설정의 `initCommands`가 실행 설정에 들어가 있었다. 첫 세션에서도 설정이 늦지 않았다.
  - **원인:** 같은 컨테이너에서 `lldb-dap-19`(19.1.7)에 확장과 같은 DAP 요청을 직접 보냈다. 실행 요청에 `initCommands`만 있을 때, `disableASLR: false`만 있을 때, 둘 다 없을 때는 모두 `personality set failed: Operation not permitted`로 실패했다. 둘이 함께 있을 때만 중단점에서 멈췄다. lldb 19의 알려진 결함이다(llvm-project#94338). 고침(#129753)은 2025-03-05에 병합되어 19.1.7에는 없다. 같은 컨테이너의 lldb 명령줄(`lldb-19 -b`)은 lldb 설정 하나로 됐다. 명령줄에는 DAP의 `disableASLR`이 없기 때문이다.
  - **스파이크:** 2회차부터 실행 설정에 `disableASLR: false`가 있었고, 5회차에 `initCommands`를 더하자 됐다([스파이크] 104–107행). 그때 된 것도 둘이 함께 있어서였다.
  - **판단:** 위의 "2번은 건너뛴다"와 "ASLR 키는 1번 하나만"은 통과가 어느 키 덕인지 가리려던 것이다. DAP 요청으로 둘 다 필요함을 가렸으므로 함께 둔다. `lldb-dap.disableASLR`의 확장 기본값은 `true`라서 `false`는 실행 설정으로 복사된다(위 2번 판단). 3번(`launch.json`의 `initCommands`)은 1번과 같은 모양이라 되지 않는다. 사용자의 `launch.json`에는 ASLR 줄이 필요 없다. 자기 `initCommands`나 `disableASLR`을 두면 그 키가 Machine 설정을 덮으므로, `docs/extension.md`가 같은 값을 넣으라고 안내한다. 디버거(9장 Q2 `lldb-dap`)와 컨테이너 권한은 그대로다.
- **[설계자 판단] 기반은 trixie다.** 다른 이미지는 bookworm이다. 스파이크가 trixie의 LLVM 19로 `lldb-dap`과 clangd를 쟀고, 도구 판을 이미지 하나에서 맞춘다.
  - **[M8 구현]** Rust 이미지도 `rust:1.88-trixie`로 옮겼다(M8 설계 5.1). 지금 bookworm은 Go, Python, Node.js 이미지이고, Java와 C# 이미지는 Ubuntu 24.04(noble)다.
- **시험:** GoogleTest와 C++ TestMate다. TestMate는 빌드 폴더의 시험 실행 파일을 찾는다([스파이크] 101행). CMake가 `tests/*.cpp`를 `file(GLOB … CONFIGURE_DEPENDS)`로 모아야 하네스의 canary 시험이 빌드에 들어간다. 큐는 `languageCheck` 전(clangd가 `build/compile_commands.json`을 찾게)과 `canaryFixture` 뒤에 빌드 작업 `m3b-build`를 돌린다.
- `.c`와 `.cpp`를 한 예제에 둔다([로드맵] 3.2). `languageCheck`와 `debugRun`을 각각 한 번씩 잰다([스파이크] 66–67행처럼).
- **예제 `examples/cpp`:** 빌드·실행 모두 `debian:trixie-slim`(위 다이제스트)이고, 빌드 이미지는 `clang`, `cmake`, `ninja-build`를 넣는다. `command: [sh, -c, "cmake -S . -B out -G Ninja -DCMAKE_BUILD_TYPE=Release && cmake --build out"]`, `artifacts: [out/sbuild-example-cpp]`, `network: false`, 실행 `[./out/sbuild-example-cpp]`, 포트 8085. 서버는 POSIX 소켓만 쓴다. `network`는 빌드 명령의 컨테이너에만 걸린다(`build-command.ts`의 `buildRunArgs`). 빌드 이미지는 `docker build -`(빈 컨텍스트, 기본 네트워크)로 따로 만들어지므로 `build.Dockerfile`의 `apt-get`은 된다.
- **실측 예제:** `CMakeLists.txt`(`CMAKE_EXPORT_COMPILE_COMMANDS`), `src/answer.c`, `src/main.cpp`, `tests/answer_test.cpp`, `src/m3b_serve.cpp`와 `src/m3b_marker.h`(`#define M3B_MARKER "m3b-v1"`). 실행 설정은 `type: lldb-dap`, `preLaunchTask: m3b-build`다. `m3b-watch`는 `sh .vscode/m3b-watch.sh h sh -c 'cmake --build build --target m3b-serve && exec build/m3b-serve'`(8770)다. 확장자 `h`라 빌드 폴더의 생성 파일(`CMakeCXXCompilerId.cpp` 등)이 재시작을 부르지 않는다. `.gitignore`에 `build/`, `.cache/`.

  **[M5-B2 구현]** 실측 예제에 `src/answer.h`를 더했다. `int compute(void);`를 `extern "C"`로 감싼 헤더다. C 파일(`answer.c`)이 정의하고, C++ 파일(`main.cpp`)과 시험(`tests/answer_test.cpp`)이 같은 함수를 부른다. 그래서 디버그 대상은 실행 파일 하나(`m3b-main`, `main.cpp`와 `answer.c`)이고 실행 설정도 하나(`m3b-cpp`)다. 큐는 같은 설정으로 중단점 파일만 바꿔 `.cpp`(`int answer = compute();`)와 `.c`(`compute()` 안의 `int answer = 6 * 7;`)를 차례로 잰다. (a)의 검사 파일 `src/lang_check.c`와 `src/lang_check.cpp`도 이 헤더를 가져와, 정의로 이동이 다른 파일의 `compute`로 가는지 본다. CMake가 `src/`를 GLOB하지 않으므로 두 파일은 빌드에 들어가지 않는다(계획 "계획에서 정한 값").

## 6. Java (`java`, M5-B3)

| 항목 | 정한 값 | 근거 |
|---|---|---|
| 기반 | `eclipse-temurin:21-jdk-noble@sha256:43151467884a80872f6b3683c08969a8d07188ce3d0c357da52bb7e931c350c1` | [이미지 조회], 스파이크와 같은 태그([스파이크] 35행) |
| Maven | `COPY --from=maven:3.9.16-eclipse-temurin-21-noble@sha256:99e61abcff91a9b1333463bd8451fb18495d6eba9250ac66a338b518f8278320 /usr/share/maven /usr/share/maven`, `/usr/bin/mvn` 링크 | [이미지 조회]. 아래 판단 |
| 도구 | Temurin `jdk-21.0.13.1+2`, Maven 3.9.16, `tini`, `procps` | `JAVA_VERSION` [이미지 조회] |
| `TOOL_CHECKS` | `java --version`(`^openjdk 21\.`), `mvn --version`(`^Apache Maven 3\.9\.16`), `bash -lc 'command -v java'`(`/opt/java/openjdk/bin/java`) | 3.3. `java -version`은 표준 오류로 찍는다 |
| 묶음(두 편집기) | 마켓 `redhat.java`(정식판 1.59.0 linux-x64, `^1.106.0`, EPL-2.0), `vscjava.vscode-java-debug`(0.60.0, `^1.95.0`), `vscjava.vscode-java-test`(0.47.0, `^1.88.0`). 이 순서 | [스파이크] 122–123행, [Open VSX 조회] |
| 고정 VSIX, 함께 설치 | 없음. `vscode-java-test`의 의존 확장 둘은 묶음 항목이다 | [Open VSX 조회] `dependencies` |
| Machine 설정 | 3.5 표 | [스파이크] 133행에서 둘 뺌 |
| 캐시 | `maven` → `/root/.m2/repository/cached` | 3.6 |
| 감시 | `m3b-watch.sh` + `javac` + 재시작 | [스파이크] 129행 |
| 게시자 신뢰(Cursor) | 2번(`redhat`, `vscjava`) | [스파이크] 68·79행 |

- **[설계자 판단] Maven은 3.9.16이고, Temurin 기반에 Maven만 복사한다.**
  - Ubuntu 패키지의 Maven 3.8.7은 기본 컴파일러 플러그인이 `maven.compiler.release`를 무시해 명령줄 `mvn test`부터 실패했다([스파이크] 12·126행). 사용자 프로젝트마다 플러그인 판을 고정하라고 할 수 없다.
  - 공식 `maven:3.9.16-eclipse-temurin-21-noble`(= `3.9` 태그)의 JDK는 `jdk-21.0.12.1+1`로 Temurin 태그(`jdk-21.0.13.1+2`)보다 한 판 낮다([이미지 조회]). Maven만 복사하면 JDK는 Temurin 다이제스트를 따라 올리고 Maven 판은 따로 정한다. Maven 이미지의 진입점과 `MAVEN_CONFIG` 환경도 물려받지 않는다.
  - `maven:3-…`과 `3.10-…` 태그는 3.10.2를 가리킨다([이미지 조회]). 3.10의 바뀐 점은 이 설계에서 보지 않았다. 3.9에 두고, 올림은 따로 판단한다.
- **[설계자 판단] `mvn install`은 분할 로컬 저장소로 막는다.** 스파이크가 넘긴 문제다([스파이크] 131행). 3.6의 표대로 볼륨을 `cached/`에만 붙인다. 분할을 켜는 방법(이미지의 `MAVEN_ARGS`, 전역 `settings.xml` 등)은 구현자 재량이다. 분할이 어디서 꺼져도 볼륨에는 자기 산출물이 들어가지 않는다. 그 경우 받은 것도 tmpfs에 남아 캐시 효과만 준다. jdt.ls가 `cached/`를 쓰게 할지도 구현자 재량이다.
- **[설계자 판단] Maven과 jdt.ls에 컨테이너 프록시를 넘긴다.** `sbuild.containerProxy`는 `HTTP(S)_PROXY`·`NO_PROXY` 환경 변수만 둔다(`docs/extension.md`, `container.ts`). Maven은 이 변수를 읽지 않고 `settings.xml`의 `<proxies>`만 읽는다. jdt.ls의 내장 Maven도 기본 사용자 설정(`~/.m2/settings.xml`)을 읽는다고 본다. 프록시가 있어야 컨테이너가 받는 PC(실측 PC)에서는 B8과 (a)의 프로젝트 가져오기가 실패한다. 그래서 확장이 컨테이너를 띄운 뒤 `sbuild.containerProxy`가 있으면 `/root/.m2/settings.xml`에 `<proxies>`(http·https 하나씩, `nonProxyHosts`는 `localhost|127.0.0.1`)를 쓴다. 프록시 주소는 비밀이 아니다(사용자 정보, 경로, 질의를 거부한다, `container.ts`). 쓰는 길은 Machine 설정을 쓰는 길과 같게 한다(구현자 재량). jdt.ls가 이 파일을 읽는지는 n.5의 B8과 (a)로 잰다(구현자 점검).
- **실행 설정에 `projectName`을 넣지 않는다.** jdt.ls가 붙인 이름과 달라 알림이 디버그 시작을 붙잡았다([스파이크] 13·127행). 예제와 문서에 적는다.
- jdt.ls는 VSIX 안의 JRE 25로 돌고, 프로젝트 컴파일과 실행은 이미지의 JDK 21(`JAVA_HOME`)이다([스파이크] 124행). 확장이 JDK를 받지 않는다. Eclipse 메타데이터는 기본값(`java.import.generatesMetadataFilesAtProjectRoot: false`)대로 작업 공간 저장소(`/root`)에 생긴다.
- **B4는 이 이미지 안에서 돌지 못할 수 있다.** `cache-scan.py`는 컨테이너의 `python3`로 돈다. Temurin과 .NET의 Ubuntu 기반에 `python3`가 있는지는 재지 않았다. 없으면 측정을 위해 넣지 않는다([로드맵] 6.4). 하네스가 캐시 볼륨을 읽기 전용으로 붙인 별도 컨테이너에서 같은 스크립트를 돌린다. `m3b.mjs`가 B3에서 sbuild 볼륨을 읽을 때 쓰는 `SCAN_IMAGE`와 같은 방법이다. C#도 같다.
- **예제 `examples/java`:** 빌드 `maven:3.9.16-eclipse-temurin-21-alpine@sha256:308cba8b638ed7e4658cea3f8399066219466211c805f6d5728c3c9c7614661b`, `command: [mvn, -B, -q, -Dmaven.repo.local=/cache/m2, package]`, `artifacts: [target/sbuild-example-java.jar]`, `caches: [/cache/m2]`, `network: true`. 실행 `eclipse-temurin:21-jre-alpine@sha256:5d7689f47d670aca766b9503a70bccc2d73b4eb9221ae8f714ae958313c4ce70`, `[java, -jar, target/sbuild-example-java.jar]`, 포트 8086. 서버는 JDK의 `com.sun.net.httpserver`만 쓴다. `package`는 설치하지 않으므로 빌드 캐시에는 받은 것만 남는다(M3-A `build.caches` 규칙).
- **실측 예제:** `pom.xml`(JUnit 5, 컴파일러 플러그인 판 고정), `src/main/java/m3b/App.java`(디버그 대상), `src/test/java/m3b/AppTest.java`, `src/main/java/m3b/serve/Serve.java`와 `Marker.java`. `m3b-watch`는 `sh .vscode/m3b-watch.sh java sh -c 'javac -d /tmp/m3b-serve src/main/java/m3b/serve/*.java && exec java -cp /tmp/m3b-serve m3b.serve.Serve'`(8771)다. 출력을 `/tmp`에 두어 jdt.ls의 `target/`과 엇갈리지 않는다. `dev.caches: [maven]`.

  **[M5-B3 계획]** (`docs/superpowers/plans/2026-12-12-m5b3-java.md`. 2026-12-12에 기반 이미지에 Maven만 복사한 임시 이미지로 확인)
  - **분할은 이미지의 `ENV MAVEN_ARGS=-Daether.enhancedLocalRepository.split=true`로 켠다.** `mvn install` 뒤 저장소 뿌리에는 `cached/`와 `installed/`만 생겼고 자기 jar는 `installed/` 아래였다. 변수가 없으면 뿌리에 groupId 폴더들이 생겼다. jdt.ls의 내장 Maven은 이 변수를 읽지 않으므로 분할하지 않는다. jdt.ls가 받는 것은 저장소 뿌리(tmpfs)에 남아 볼륨에 닿지 않는다.
  - **Maven 프록시 파일은 Machine 설정과 같은 길(`execScript`)로 Machine 설정 바로 뒤에 쓴다.** 언어와 상관없이 프록시가 있을 때만 쓴다. 쓰지 못하면 경고만 띄우고 편집을 계속한다. 이 파일이 없어도 받기가 실패할 뿐 평문이 나가지 않기 때문이다. Maven은 `<proxies>`를 따랐고 `HTTP(S)_PROXY`는 읽지 않았다. `<protocol>`은 저장소 스킴을 고를 뿐이라, Maven은 프록시와 평문 HTTP로 말한다. 그래서 `https://` 프록시로는 Maven이 받지 못한다(문서에 적는다).
  - **B4는 하네스가 호스트에서 돌리는 새 단계(`hostCheck`)로 한다.** 이미지에 `python3`가 없었다. 단계는 `docker`만 부르고 종료 코드만 남긴다. 큐는 캐시 볼륨을 `{{devCacheVolume:maven}}`으로 적는다.
  - **B4의 canary는 `src/main/resources/m3b`에 쓴다.** 자원 파일이라 `mvn install`이 만든 jar에 그대로 들어간다. 그래서 자기 산출물이 볼륨에 들어가면 B4가 잡는다. 소스 폴더 밖에 쓰면 산출물에 canary가 없어 B4가 헛통과한다.

  **[M5-B3 구현]** (실측 예제와 큐, `scripts/e2e/m3b/queue-java.json`)
  - **Java 설정 검사의 자리:** (a)가 형 오류가 든 `LangCheck.java`를 쓰고 검사한 뒤, 그 파일이 남은 동안 `App.java`를 한 번 디버그한다(`continueOnFail`). 그다음 파일을 지운다. 빌드 오류가 없으면 빌드 실패 모달이 설정과 상관없이 뜨지 않으므로, 오류가 있을 때 재야 헛통과가 아니다. 첫 세션에도 B6 검사 뒤에 세 확장의 설치를 기다렸다가 한 번 디버그한다. Cursor가 프로필의 첫 세션에서 Machine 설정을 늦게 읽는 경우를 보려는 것이다.
  - **B4의 자리:** 마지막 `debugInputs` 뒤, `secretScan` 앞이다.
    - `mvn -B -q install -DskipTests` 뒤 실측 예제의 jar(`m3b:m3b-java-fixture:0.1.0`)가 `installed/`에 있고 `cached/`에는 없는지 본다.
    - 그다음 `hostCheck` 둘이 캐시 볼륨을 읽기 전용으로 붙인 일회용 컨테이너에서 `cache-scan.py`로 canary(자원 파일)와 시험 canary를 찾는다. 찾지 못해야 통과(종료 0)이고, 빈 볼륨(종료 5)은 실패다.
    - 볼륨은 B8(`mvn -B -q test-compile`)이 받은 의존성으로 찬다.
  - **일회용 컨테이너에도 `--ulimit core=1`을 붙인다.** 계획의 `argv`에는 없던 것이다. 그 컨테이너의 메모리에는 표준 입력으로 받은 canary가 있으므로, 모든 컨테이너를 이 한도로 띄우는 규칙(AGENTS.md)을 따른다.
  - **B5 큐는 표식을 v1로 다시 쓴 뒤 남은 `LangCheck.java`를 `rm -f`로 지운다**(`b5-no-lang-check`). 계획의 B5 큐에는 없던 단계다. 전체 큐가 (a)에서 멈추면 빌드 오류가 든 그 파일이 클론에 남는다. 그러면 Machine 설정이 먹지 않을 때 B5의 디버그 시작이 빌드 실패 모달에 붙잡힌다(Grok 검토). 표식을 다시 쓰는 것과 같은 이유로, 전체 큐가 어디까지 갔는지에 기대지 않는다. `deleteFile`은 파일이 없으면 실패하므로 쓰지 않는다.

  **[M5-B3 실측]** (`docs/superpowers/reports/2026-12-13-m5b3-e2e.md`. Cursor 3.31.15, VS Code 1.150.0, `master` `637f5d0`)
  - **Java 설정은 Machine 설정만으로 된다.** 컴파일 오류가 든 파일이 있는 동안의 디버그가 두 편집기에서 빌드 실패 모달 없이 시작했다. 프로필의 첫 세션 디버그도 두 편집기에서 됐다. 3.5의 대안(작업 공간 `.vscode/settings.json`)은 쓰지 않는다.
  - **분할과 B4:** `mvn -B -q install -DskipTests` 뒤 실측 예제의 jar는 `installed/`(tmpfs)에만 있었고 `cached/`에는 없었다. 캐시 볼륨(B8이 받은 의존성으로 참)에서 canary(자원 파일)와 시험 canary는 두 편집기 모두 0건이었다. 빈 볼륨(종료 5)도 아니었다.
  - **받기:** `mvn -B -q test-compile`(B8)은 확장이 쓴 `/root/.m2/settings.xml`의 프록시로 받았다(종료 0, 3.3–6.7초). 이 PC의 컨테이너는 프록시 없이 이름을 풀지 못한다. 편집기의 시험 화면이 JUnit 시험 7개를 찾아 돌렸으므로, jdt.ls의 내장 Maven도 그 파일의 프록시로 받았다고 본다(내장 Maven의 로그로 직접 재지는 않았다).
  - **묶음:** 두 편집기 모두 `redhat.java` 1.59.0, `vscode-java-debug` 0.60.0, `vscode-java-test` 0.47.0이 설치됐다. Cursor의 게시자 신뢰 대화 상자는 2번이었다.
  - **다른 언어에 미치는 것:** Java 확장이 쌓인 같은 프로필로 Go 큐를 돌렸다. 두 편집기 모두 Go 컨테이너에 jdt.ls가 뜨지 않았다.

## 7. C# (`csharp`, M5-B4)

| 항목 | 정한 값 | 근거 |
|---|---|---|
| 기반 | `mcr.microsoft.com/dotnet/sdk:10.0@sha256:aff8e56307cc2389d1b07d60a2d9512402361d445be6e24630e1edf89ae50bcd` | [이미지 조회]. `10.0-noble`과 같은 다이제스트(Ubuntu 24.04) |
| 도구 | SDK 10.0.405, 런타임 10.0.16, `tini`, `procps`. netcoredbg는 이미지에 넣지 않는다(VSIX에 있음) | `DOTNET_SDK_VERSION`, `DOTNET_VERSION` [이미지 조회], [스파이크] 142행 |
| 이미지 ENV | `DOTNET_CLI_TELEMETRY_OPTOUT=1`, `NUGET_PACKAGES`, `NUGET_HTTP_CACHE_PATH`(3.6) | 3.3, 3.6 |
| `TOOL_CHECKS` | `dotnet --version`(`^10\.0\.`), `bash -lc 'command -v dotnet'`(`/usr/bin/dotnet`), `printenv DOTNET_CLI_TELEMETRY_OPTOUT`(`^1$`) | 3.3 |
| 묶음(Cursor) | 마켓 `muhammad-sammy.csharp`(11.10.5-ga83ff0cc93, `^1.106.0`), `nifty.nifty-dotnet`(0.1.3, `^1.90.0`, MIT) | [스파이크] 138·148행, [Open VSX 조회] |
| 묶음(VS Code) | amd64: 고정 VSIX `csharp-linux-x64.vsix` + 마켓 `nifty.nifty-dotnet`. 그 밖의 아키텍처: `muhammad-sammy.csharp` 생략(알림) | [스파이크] 150행. VS Code 마켓에 없음 |
| 함께 설치 | `muhammad-sammy.csharp` → 두 편집기 `ms-dotnettools.vscode-dotnet-runtime`(3.2.0, MIT) | [Open VSX 조회] `dependencies`, [스파이크] 141행 |
| Machine 설정 | `dotnet.server.useOmnisharp: false` | 아래 판단 |
| 캐시 | `nuget` → HTTP 캐시 | 3.6 |
| 감시 | `dotnet watch`(SDK 내장), `DOTNET_WATCH_RESTART_ON_RUDE_EDIT=1` | [로드맵] 6.4, [스파이크] 151행 |
| 게시자 신뢰(Cursor) | 1–2번 | [스파이크] 70·80행 |

- **[설계자 판단] 언어 서버는 Roslyn LS다(OmniSharp가 아니다).**
  - OmniSharp는 이 포크의 기본값인데, 첫 활성화 때 OmniSharp 2.0.0을 확장 폴더에 받는다. 그 회차의 확장 폴더는 491 MB였다. Roslyn LS는 VSIX에 들어 있어 189 MB였다([스파이크] 144–145행).
  - 실행 중에 받지 않는다는 [로드맵] 9장의 대응과 맞는다. VS Code에서는 고정 VSIX의 해시가 그대로 언어 서버의 고정이 된다.
  - 비용: 최대 메모리가 2.09 GiB로 OmniSharp(1.71 GiB)보다 0.38 GiB 크다(Roslyn LS 415 MB, [스파이크] 145행). 3.9의 Docker 권장(2.5 GiB)에 들어간다.
- **VS Code 고정 VSIX**(`pinned-resources.json`에 더함):
  ```json
  "csharp-linux-x64.vsix": {
    "version": "11.10.5-ga83ff0cc93",
    "size": 82044996,
    "sha256": "18a4d1596add3361f2805f49ec3cf503cbda8c1c32a68cacfa1d26f4ebd637da",
    "url": "https://open-vsx.org/api/muhammad-sammy/csharp/linux-x64/11.10.5-ga83ff0cc93/file/muhammad-sammy.csharp-11.10.5-ga83ff0cc93@linux-x64.vsix",
    "env": "SBUILD_CSHARP_VSIX"
  }
  ```
  SHA-256은 Open VSX의 `.sha256` 파일, 크기는 내려받기 주소의 `Content-Length`(HEAD)다. 둘 다 2026-12-12 조회값이다. 스파이크가 받은 VSIX의 SHA-256도 Open VSX 값과 같았다([스파이크] 150행). 패키징 때 `pinned.mjs`가 크기와 해시를 다시 확인한다.
  - **[2026-12-27 바뀜]** 아래 판단은 Q3의 새 답으로 바뀌었다. 처음 쓸 때 받고, 위 항목의 `env`는 없어지고 `"bundled": false`가 붙었다(`2026-12-26-csharp-vsix-download-design.md`).
  - **[설계자 판단, 요청자 확인 9장 Q3] VSIX를 `sbuild-ui`에 넣는다.** `sbuild-ui.vsix`가 약 82 MB 커진다(rust-analyzer는 16.9 MB, `pinned-resources.json`). 대신 오프라인 빌드(`SBUILD_CSHARP_VSIX`)와 해시 고정이 rust-analyzer와 같은 방법으로 된다. 처음 쓸 때 받는 방법은 프록시 환경과 공급망 검사를 하나 더 만든다.
- **아키텍처 생략 알림:** 지금 생략 알림은 하나(`rustAnalyzerUnsupportedArch`, `container-window.ts`)이고 문구가 rust-analyzer와 CodeLLDB를 말한다. C#을 생략할 때 같은 문구가 뜨지 않도록, M5-B4가 생략된 언어를 말하는 알림으로 나누거나 문구가 생략된 확장을 말하게 바꾼다(메시지 ID와 하네스 목록 포함).
- **VS Code의 VSIX 설치 경로를 더한다**(3.4). 작업 공간 VSIX처럼(`installWithServerCli`) 컨테이너에 복사한 뒤 `code-server --install-extension <파일>`로 설치한다. 의존 확장(`vscode-dotnet-runtime`)을 서버 CLI가 마켓에서 받는지는 재지 않았다([스파이크] 150행은 다른 명령으로 설치했고 `Failed to fetch`로 끝났다). B10처럼 설치된 판이 고정 판인지 검사한다(`m3b.mjs`의 `rustAnalyzerPin`과 같은 틀).
- **[설계자 판단] 시험 화면은 `nifty.nifty-dotnet`으로 한다.** 포크에는 Testing API 등록이 없어 시험 화면이 비었다([스파이크] 147행). 이 확장을 더하자 두 편집기에서 시험이 돌았다. 공급망 위험이 커서 요청자에게 확인을 받는다(9장 Q1). M5-B4 계획은 그 답 뒤에 쓴다.
- `ms-dotnettools.vscode-dotnet-runtime`은 Microsoft가 게시했지만 MIT이고 Open VSX에 있다([Open VSX 조회]). AGENTS.md가 금하는 Microsoft 전용 라이선스 확장이 아니다. 이미지의 `dotnet`을 써서 런타임을 받지 않았다([스파이크] 141행). n.5에서 다시 본다.
- SDK 이미지는 `DOTNET_USE_POLLING_FILE_WATCHER=true`라 `dotnet watch`는 주기 확인으로 감시한다([이미지 조회]). 이벤트 기반 측정은 Node.js가 맡는다(4장). 또 `ASPNETCORE_HTTP_PORTS=8080`이 기본이라, 예제와 실측 예제는 주소를 코드나 인자로 정한다.
- **예제 `examples/csharp`:** 빌드 `mcr.microsoft.com/dotnet/sdk:10.0-alpine@sha256:044eb0d119adb0b9f8a2a9ad039742d61aa70ff17a8e9d67648464250da0193e`(ENV `DOTNET_CLI_TELEMETRY_OPTOUT=1`), `command: [dotnet, publish, -c, Release, -o, out]`, `artifacts: [out]`, `network: false`(패키지 참조 없음, 프레임워크 의존 배포). 실행 `mcr.microsoft.com/dotnet/aspnet:10.0-alpine@sha256:9dd98219c969bce690111b002347724bbcb903c4604ec3bd09b452ed640b816a`, `[dotnet, out/SbuildExample.dll]`, 포트 8087. 받는 것이 없어 Go처럼 네트워크 없이 빌드하는 경우다. 복원이 네트워크를 찾아 실패하면 `network: true`와 `/cache/nuget`으로 바꾼다(n.3에서 잼).
- **실측 예제:** 솔루션 하나에 앱 프로젝트, xUnit 시험 프로젝트, 서버 프로젝트 `serve/`(`Program.cs`, `Marker.cs`)를 둔다. 실행 설정은 `type: coreclr`(VSIX의 netcoredbg)다. `m3b-watch`는 `dotnet watch --project serve run`(8772)이다. 작업 환경에 `DOTNET_WATCH_RESTART_ON_RUDE_EDIT=1`을 둔다. `dev.caches: [nuget]`. `.gitignore`에 `bin/`, `obj/`.

**[M5-B4 계획]** (`docs/superpowers/plans/2026-12-13-m5b4-csharp.md` "계획에서 정한 값"과 "이미지 확인". 기반 이미지와 고정 VSIX로 2026-12-13에 잼)
- **프록시 파일은 쓰지 않는다.** NuGet은 확장이 넘기는 `HTTP(S)_PROXY`로 받았다. Maven의 `settings.xml` 같은 작업이 없다. `https://` 프록시는 재지 않았다.
- **`nuget` 캐시:** 로컬 폴더 공급원의 자기 패키지는 HTTP 캐시에 닿지 않았다. 전역 패키지 폴더를 지운 뒤 네트워크 없이 다시 복원해도 HTTP 캐시로 성공했다. 다음 세션의 효과는 n.5가 잰다(3.6). B4의 canary는 내장 리소스로 넣는다. 문자열 상수는 DLL에 UTF-16으로 들어가 바이트 검색으로 찾지 못한다.
- **VS Code 묶음:** amd64는 의존 확장 `ms-dotnettools.vscode-dotnet-runtime`(마켓)을 먼저, 그다음 고정 VSIX, `nifty.nifty-dotnet` 순서다. 서버 CLI가 VSIX의 의존 확장을 받는지 재지 않았기 때문이다. 그 밖의 아키텍처에서는 포크와 런타임 확장을 빼고 `nifty`만 둔다. VSIX는 `/tmp/sbuild-lang.vsix`로 복사(상한 120초)한 뒤 설치한다(상한 90초).
- **생략 알림은 언어마다 둔다.** 언어 항목의 `skipNotice`(ID와 문구)를 띄운다. C#은 `csharpUnsupportedArch`다.
- **B8과 B4의 프로젝트:** B8은 시험 프로젝트만 복원한다(`dotnet restore test`). 자기 패키지를 쓰는 프로젝트(`use`)는 솔루션에 넣지 않는다. B4가 그 패키지를 만든 뒤에만 복원되기 때문이다.
- **이미지:** `python3`, `gpgconf`, `tini`가 기반에 없고 `git`은 있다. `dotnet`은 로그인 셸에서도 `/usr/bin/dotnet`이다. `TOOL_CHECKS`는 `dotnet --version`(`^10\.0\.\d+$`), 로그인 셸의 경로, 원격 분석 끔, HTTP 캐시 경로, `tini --version`이다.
- **실측 예제:** xUnit 2.9.3(SDK 10.0.405의 템플릿 판). 표식은 메서드 본문(`Marker.Value()`)이다. 네트워크 없는 `dotnet watch`에서 본문을 바꾸자 1.3초 뒤 새 응답이 나왔다. Roslyn LS 검사는 `pgrep -f '[M]icrosoft.CodeAnalysis.LanguageServer'`다.

**[M5-B4 구현]** (실측 예제와 큐, `scripts/e2e/m3b/queue-csharp.json`)
- **B4 시나리오:** 마지막 `debugInputs` 뒤, B10 앞이다. `canaryWrite`가 `lib/m3b`에 canary 파일을 쓴다. `lib`(패키지 ID `M3b.Lib`)는 그 폴더를 내장 리소스로 넣는다. `dotnet pack lib`가 `/tmp/m3b-feed`에 0.1.0을 만들고 `dotnet restore use`가 그것을 복원한다. 자기 패키지가 전역 패키지 폴더(`/root/.nuget/packages`, tmpfs)에만 있고 HTTP 캐시(볼륨)에는 없는지 본 뒤, Java와 같은 `hostCheck` 둘이 `nuget` 볼륨에서 두 canary를 찾는다.
- **`use/nuget.config`에 공급원 대응을 더했다.** 계획의 두 공급원(`/tmp/m3b-feed`, nuget.org)은 그대로 두고 `M3b.*`를 로컬 공급원에만 대응시켰다. 대응이 없으면 복원이 nuget.org에도 같은 ID를 묻는다. 그러면 남이 올린 같은 이름의 패키지를 받을 수 있고, 그 조회가 HTTP 캐시에 자기 패키지 이름을 남길 수 있다.
- **받지 않음 검사의 자리:** `c-no-omnisharp`는 첫 세션의 `debugRun` 뒤와 두 번째 세션의 `secretScan` 바로 앞이다. 두 서버 폴더의 C# 확장(.obsolete 제외) 아래 `.omnisharp`가 없고, 두 서버의 `globalStorage/ms-dotnettools.vscode-dotnet-runtime` 아래에 파일이 없어야 한다.
- **컨테이너 확인(2026-12-13, 기반 이미지로 만든 일회용 개발 이미지):** `dotnet new xunit`의 판은 계획과 같았다(`coverlet.collector`만 뺐다). `dotnet restore test`는 종료 0이었다. `dotnet test test`는 통과 1, canary 시험을 넣으면 실패 1이었다. `LangCheck.cs`는 CS0029를 냈다. B4의 두 명령은 종료 0이었다. canary 바이트는 복원된 `Lib.dll`에 있었고, HTTP 캐시 파일 33개에는 없었다. `dotnet watch`는 5초에 v1을, 표식을 바꾼 지 1.5초에 v2를 답했다.

**[M5-B4 실측]** (`docs/superpowers/reports/2026-12-13-m5b4-e2e.md`. Cursor 3.31.15, VS Code 1.150.0, `master` `930e59b`)
- **설계 8장의 모든 항목을 두 편집기에서 통과했다.** 정의 1·오류 1과 Roslyn LS 프로세스, 시험 항목 6·통과 1·실패 1, `app/Program.cs` 9 → 10과 `answer` 42(첫 세션과 두 번째 세션), 핫 리로드 1.5–1.7초, B5 277.1·277.0초, `m3a` R1–R8 18개다.
- **묶음:** 두 편집기 모두 `muhammad-sammy.csharp` 11.10.5-ga83ff0cc93, `nifty.nifty-dotnet` 0.1.3, `ms-dotnettools.vscode-dotnet-runtime` 3.2.0이 설치됐다. VS Code에서는 고정 VSIX를 서버 CLI로 설치하는 경로가 돌았고, 설치된 판이 고정판이었다(B10). Cursor의 게시자 신뢰 대화 상자는 2번이었다.
- **받지 않음:** 새 프로필의 첫 세션부터 두 서버 폴더의 C# 확장 아래에 `.omnisharp`가 없었고, `vscode-dotnet-runtime`의 전역 저장소가 비어 있었다. `dotnet.server.useOmnisharp: false`가 첫 활성화부터 먹었다.
- **받기와 B4:** `dotnet restore test`(B8)는 확장이 넘긴 프록시로 받았다(종료 0, 1.4–1.6초). `dotnet pack lib`와 `dotnet restore use` 뒤 자기 패키지는 전역 패키지 폴더(tmpfs)에만 있었고, `nuget` 볼륨에서 canary 둘은 0건이었다. 빈 볼륨(종료 5)도 아니었다.
- **`nuget`:** 다음 세션의 복원이 네트워크 없이 HTTP 캐시로 됐다(3.6 `[M5-B4 실측]`). 목록에 둔다.
- **다른 언어에 미치는 것:** C#·Java 확장이 쌓인 같은 프로필로 Go 큐를 돌렸다. 두 편집기 모두 Go 컨테이너에 Roslyn LS가 뜨지 않았다.
- **예제:** `dotnet publish`가 네트워크 없이 끝났다. `network: true`로 바꾸지 않는다.

## 8. 실측 기준 (n.5)

편집기는 Cursor(그때의 최신, 스파이크는 3.31.15)와 VS Code다. VS Code는 제품이 받는 하한(1.144) 이상으로 잰다(AGENTS.md "환경"). 에이전트 호스트 문제([M5-A 실측] 발견 1)는 고쳤고 편집 막음도 풀었다([에이전트 호스트 실측]). 스파이크의 VS Code 값은 1.150.0과 스파이크 하네스의 설치 명령으로 잰 것이다. 제품 경로(서버 CLI 설치)로 다시 잰다. 편집기는 한 번에 하나만 띄운다.

| 항목 | 통과 기준 | 방법 |
|---|---|---|
| (a) 편집 | 정의로 이동과 오류 표시가 된다. 그 언어 서버 프로세스가 컨테이너에 있다(tsserver, clangd, jdt.ls, Roslyn LS). C/C++는 `.c`와 `.cpp` 둘 다 | `languageCheck`, `containerCheck`(종료 코드) |
| (b) 봉인 빌드·실행 | `examples/<id>`가 M3-A R1–R5를 통과한다 | `m3a.mjs run --targets <id>` |
| (c) 시험 | 통과 1, 실패 1(canary). 항목 수를 적는다 | `runTests` |
| (c) 포트 | `localhost` 참, `lanReachable` 0, `hostBindings` 0, `publishedPorts` 0 | `portCheck` |
| (c) 디버그 | 정한 줄에서 멈추고, 한 단계 뒤 줄이 바뀌고, `answer`가 42다. C/C++는 `.c`와 `.cpp` 각각 | `debugRun` |
| (d) 핫 리로드 | 두 번째 `portCheck`의 `bodyMatched`가 참이다. `bodyWaitMs`를 적는다 | 3.8의 네 단계 |
| 조건 3 | 편집기 자체 기록(D5) 밖에서 canary 0건. 터미널·작업 출력의 canary는 어디서도 0건. **[M5-B2 실측]** 측정 시작 뒤 `%TEMP%\wsl-crashes`에 새 파일 0개(canary가 없는 덤프도 컨테이너 메모리다) | `secretScan`, M3-B B3의 검색 대상(`queue-scan.json`의 `wsl-crashes` 대상 포함) |
| 조건 13 | 디버거가 멈춰 있고 감시 서버가 도는 중에 편집기 프로세스 트리를 죽이면 5분 안에 컨테이너가 사라진다. 새 이미지가 `pnpm images:test`의 5–7번(감시 종료, 자식 종료)을 통과한다 | B5 (다)와 같은 방법, 라벨로 거른 `docker ps` |
| B4 캐시 | 3.6의 자기 패키지 시나리오 뒤 캐시 볼륨에서 canary 0. 캐시가 비어 헛통과하지 않는다(`cache-scan.py` 종료 코드 5가 아님). Java는 `installed/`에 자기 산출물이 있다. Node.js와 C/C++는 캐시가 없어 재지 않는다 | `cache-scan.py`. `python3`가 없으면 6장의 별도 컨테이너 |
| B6, B11 | M3-B와 같다. B6는 에이전트 호스트 전달 경로(`/tmp/vscode-ah-*`, 종료 코드 4)도 본다([에이전트 호스트 실측]) | 기존 단계 |
| B8 받기(프록시) | Node.js `npm ci`, Java `mvn -B -q test-compile`, C# `dotnet restore`가 종료 코드 0. C/C++는 받는 것이 없어 재지 않는다 | `containerCheck` |
| B9 묶음 | 묶음과 함께 설치되는 확장이 모두 있다. Cursor의 신뢰 대화 상자 수를 적는다 | `wait-extensions.sh`, UI 자동화 |
| Java 설정 | Machine 설정만으로(작업 공간 설정 없이) 디버그 시작이 빌드 실패 모달에 붙잡히지 않는다. 실패하면 3.5의 대안 | `debugRun` |
| 받지 않음 | C#: 새 프로필 첫 세션에도 확장 폴더에 `.omnisharp/`가 없고 `vscode-dotnet-runtime`의 전역 저장소가 비었다. C/C++: 확장이 clangd·lldb 바이너리를 받지 않았다 | 확장 볼륨 검사 |
| 메모리 | 최대 메모리, `/workspace`·`/root` 사용량을 적는다 | `docker stats`, `df` |
| 다른 언어에 미치는 것 | Java·C# 확장이 쌓인 볼륨으로 Go 컨테이너를 열어도 jdt.ls·Roslyn LS가 돌지 않는다 | `containerCheck` |

- **[설계자 판단] 조건 13은 언어마다 (다) 편집기 강제 종료 하나만 잰다.** (다)와 (나)는 PID 1 감시(`sbuild-watch`)가 컨테이너를 끝내는 경로이고, 이미지가 바뀌어 달라질 수 있는 것은 그 감시가 도는지뿐이다. 그것은 `pnpm images:test`와 (다)가 본다. (가) 세션 폐기는 확장이 호스트에서 컨테이너를 지우는 경로라 이미지와 상관없다(M3-B B5, M3-A R9로 충족).
- 판정: 한 편집기라도 표의 항목이 실패하면 그 언어 마일스톤은 끝나지 않는다. 발견 1처럼 언어와 상관없는 편집기 문제는 보고서에 적고 언어 칸의 판정에 넣지 않는다([로드맵] 3.1 `[M5-A 실측]`).

## 9. 요청자에게 묻는 것

Q1–Q4의 답에 따라 해당 언어 계획(M5-B2: Q2·Q4, M5-B4: Q1·Q3·Q4)을 쓴다. 답이 기본값과 다르면 이 문서를 먼저 고친다.

**[요청자 결정 2026-12-12]** 이 설계를 승인했다. Q1–Q4는 모두 기본값 (가)다. 즉 C# 시험 화면 확장 `nifty.nifty-dotnet`을 넣고, C/C++ 디버거는 `lldb-dap`이며, C# 고정 VSIX를 `sbuild-ui`에 넣고, 보관소 기본 제외에 `.cache`·`bin`·`obj`를 더한다. 그래서 이 문서는 바꾸지 않는다.

**Q1. C# 시험 화면 확장 `nifty.nifty-dotnet`을 받아들일지.** 이 설계의 기본값은 넣는 것이다(7장).

- 위험: 이 확장은 평문이 있는 컨테이너에서 돈다. Open VSX 내려받기는 1,179회다. 공개 저장소는 의견 수렴용 `get-nifty/feedback`뿐이라 소스를 볼 수 없다([Open VSX 조회]). 마켓 확장이라 판도 고정되지 않는다(3.4).
- 대안이 마땅하지 않다. `kide.kide-test-explorer`는 다른 C# 포크를 요구하고 공개 저장소가 없다([스파이크] 149행). 포크 자체에는 Testing API가 없다.
- 선택지:
  - (가) 넣는다(기본값).
  - (나) 넣지 않는다. 그러면 C#의 3.1 (c) 시험 판정을 "시험 화면"에서 "코드 렌즈나 작업(`dotnet test`)으로 돈다"로 바꿔야 한다. 승인된 완료 조건을 바꾸는 일이다.
  - (다) M5-B4 계획까지 정하지 않고 다른 확장을 더 찾는다. Node.js–Java는 영향이 없다.

**Q2. C/C++ 디버거를 `lldb-dap`으로 할지(5장).** 기본값은 `lldb-dap`이다. [로드맵] 3.2가 승인한 선택(CMake, clang)은 그대로지만, 그 이유 칸의 "Rust의 디버거(CodeLLDB)를 다시 쓸 수 있다"가 쓰이지 않으므로 묻는다.

- (가) `lldb-dap`(기본값): 이미지의 바이너리를 쓰고 실행 중에 받지 않는다. 기본 seccomp 때문에 ASLR 설정이 필요하다(M5-B2 실측으로 Machine 설정 둘, 5장).
- (나) CodeLLDB: Rust와 같은 확장이다. 처음 쓸 때 플랫폼 패키지를 받고, Cursor 첫 디버그가 멈춘 기록이 둘이다.

**[요청자 결정 2026-12-27] Q3의 답을 바꿨다.** 처음 쓸 때 받는다(`2026-12-26-csharp-vsix-download-design.md`). 아래는 처음의 질문과 답이다.

**Q3. C# 고정 VSIX를 `sbuild-ui`에 넣을지(7장).** 기본값은 넣는 것이다. `sbuild-ui.vsix`가 약 82 MB 커진다(지금 약 17 MB).

- (가) 넣는다(기본값): 오프라인 빌드와 해시 고정이 rust-analyzer와 같다.
- (나) 처음 쓸 때 받는다: 확장 크기는 그대로지만 받기 경로, 해시 확인, 프록시 처리를 새로 만든다.

**Q4. 무시 파일 보관소의 기본 제외에 `.cache`, `bin`, `obj`를 더할지(3.7).** 기본값은 더하는 것이다. 제외 목록은 모든 언어에 걸리므로, 예를 들어 Go 프로젝트의 무시된 `bin/`도 세션을 넘어 남지 않게 된다.

- (가) 더한다(기본값): 다시 만들 수 있는 색인과 빌드 결과가 보관소 한도를 쓰지 않는다.
- (나) 더하지 않는다: 지금 동작 그대로. 이 폴더들이 `.gitignore`에 있으면 보관소 한도를 쓰고 건너뜀 알림이 뜰 수 있다.

## 10. 구현자 재량

- 고르기 설명 문구, `TOOL_CHECKS`의 정확한 정규식(주·부 판을 고정하는 범위 안에서).
- `apt` 패키지 이름(판 붙은 이름이나 기본 이름). C/C++ 이미지의 `git`, `ca-certificates`(`FetchContent`용).
- Maven 분할 저장소를 켜는 방법과, jdt.ls가 `cached/`를 쓰게 할지(6장).
- `lldb-dap`의 ASLR 처리 방식. 5장의 측정 순서 안에서 고른다. M5-B2 실측에서 1번과 2번을 함께 두기로 정했다(5장 `[M5-B2 실측]`).
- 묶음 안의 설치 순서(의존 확장을 먼저). 비 amd64 VS Code에서 C# 묶음을 어떻게 줄일지(포크만 생략하거나 `nifty`도 생략).
- VS Code VSIX 설치의 컨테이너 안 임시 경로와 시간 상한.
- 예제와 실측 예제의 코드: 서버 구현(표준 라이브러리 또는 ASP.NET 최소 API), canary를 넣는 방법(`#embed`, 내장 리소스 등), 시험 프레임워크의 판, 디버그 줄.
- C# 표식의 모양. 상수는 호출하는 곳에 박혀 핫 리로드로 바뀌지 않을 수 있다. 속성이나 메서드 본문으로 두어 `m3b-v2`가 응답에 나오게 한다.
- `python3`가 없는 이미지에서 B4를 돌리는 하네스 방식(6장).
- `m3a.mjs`의 `PORTS`를 `examples/schrodinger.yml`에서 읽게 바꿀지(3.8).
