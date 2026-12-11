# M5-A 언어 확장의 공통 기반 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 언어를 더하지 않고, 네 언어(Node.js, C/C++, Java, C#)를 더할 수 있는지 재고, 더하기 쉽게 만들고, 기존 세 언어(Go, Python, Rust)의 포트·핫 리로드 빈칸을 채운다.

**Architecture:**
- **언어 목록 원천:** `packages/ext-protocol/src/languages.json` 하나. TS의 리터럴 튜플(`BUILTIN_DEV_IMAGES`, `DEV_CACHE_NAMES`)은 남기고 시험이 JSON과 같음을 고정한다. 스크립트(.mjs)는 `scripts/lib/languages.mjs`로 같은 JSON을 읽는다.
- **확장 쪽 언어 항목:** `packages/ext-ui/src/languages.ts`(`vscode` 없음)의 `LANGUAGES: Record<BuiltinDevImage, LanguageEntry>`. 묶음, 함께 설치되는 확장, 캐시 경로, Machine 설정 키, 고르기 설명이 언어마다 한 항목이다. `languageBundle`, `pulledAlong`, `devCacheTarget`, `machineSettings`, `pickDevImage`는 이 표를 읽는다.
- **하네스:** `portCheck`에 응답 기대값(`expectBody`)을 더하고, 판단은 `vscode` 없는 `packages/ext-ui/src/dev-port.ts`에 둔다. 핫 리로드는 있는 단계를 이어 붙인다(`runTask` → `portCheck` → `writeFile` → `portCheck`).
- **실측:** 세 언어의 실측 예제에 서버와 감시 실행 작업을 더하고 두 편집기에서 잰다.

**Tech Stack:** Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, `node --test`, pnpm 작업 공간, esbuild, Docker Desktop. 새 npm 의존성 없음.

**Spec:** `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(요청자 승인 2026-12-11) 6장과 7장 W2. 이 계획의 Task와 설계 WBS 번호:

| Task | WBS | 무엇 |
|---|---|---|
| 1 | 2.2 | 스파이크 S1–S4와 보고서 |
| 2 | 2.3 | 언어 목록 원천과 확장 쪽 언어 항목 |
| 3 | 2.4 | 스크립트가 같은 원천을 읽음 |
| 4 | 2.5 | 하네스: `portCheck` 응답 기대값 |
| 5 | 2.6 | 세 언어의 서버·감시 실행 작업과 큐 |
| 6 | 2.7 | 보충 실측과 보고서 |
| 7 | 2.8 | M5 언어 설계 |

## 계획에서 정한 값

설계가 구현자 재량으로 두었거나 비워 둔 것이다. Task 6의 보고서와 Task 7의 설계에 옮긴다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 언어 목록 원천의 자리(설계 6.2, 11장) | `packages/ext-protocol/src/languages.json`. 모양: `[{ "id": "go", "caches": ["go-modules"] }, { "id": "python", "caches": ["pip"] }, { "id": "rust", "caches": ["cargo-registry", "cargo-git"] }]` | `src/` 아래라 작업 공간 판 검사(`scripts/lib/ws-bump.mjs`의 `BUNDLE_INPUTS`)가 바뀜을 본다. 배열 순서가 지금 `BUILTIN_DEV_IMAGES`와 `DEV_CACHE_NAMES`(펼친 순서)와 같다 |
| 언어 ID 형식 | `^[a-z][a-z0-9]*$`, 16자 이하 | 이미지 태그(`sbuild-dev-<id>`), 폴더(`images/dev-<id>`), 라벨 값에 그대로 쓴다. `c++`·`c#`처럼 기호가 든 이름은 쓰지 않는다(Task 7에서 `cpp`, `csharp`) |
| "없는 언어"의 예 | `cobol` | 언어 목록에 들어갈 리 없는 이름. 지금 `java`를 쓰는 시험 다섯 곳을 바꾼다 |
| 언어 설정 키의 접두사 | Go: `go.`. Python: `basedpyright.`, `python.`, `cursorpyright.`. Rust: 없음(지금 키 없음) | 지금 `machineSettings()`의 언어 키가 이 접두사 안에 있다 |
| `expectBody` 형식 | `^m3b-[a-z0-9]{1,16}$` | 실측 예제의 표식만 받는다. 하네스 canary(`c<채널>_<32자리 hex>`)와 M3-A식 canary(`sbuild-canary-…`)는 이 모양이 아니라 들어갈 수 없다 |
| 응답 비교 | 본문을 4096바이트까지 읽어 UTF-8로 풀고, 앞뒤 공백을 뺀 값이 `expectBody`와 같으면 맞음. 요청마다 2초 상한, 1초 간격으로 다시 묻는다 | 본문은 결과에 남기지 않는다(`bodyMatched`, `bodyWaitMs`만) |
| 감시 실행 포트 | Python 8766, Go 8767, Rust 8768(모두 컨테이너 안 `127.0.0.1`) | 기존 `m3b-serve`의 8765와 겹치지 않는다. `m3b.mjs`가 큐의 포트가 이 PC에서 비었는지 먼저 본다 |
| 표식 | 처음 `m3b-v1`, 저장 뒤 `m3b-v2` | 표식은 소스 상수다. 파일을 요청마다 읽는 서버면 감시 없이도 바뀌므로, 다시 빌드·실행해야 바뀌게 한다 |
| 감시 방식(세 언어) | 실측 예제의 셸 스크립트 `.vscode/m3b-watch.sh`가 1초마다 소스의 수정 시각을 보고, 바뀌면 앞 프로세스 그룹을 끝낸 뒤 다시 빌드·실행한다. 자식은 `setsid`로 자기 프로세스 그룹에서 띄운다(`go run`·`cargo run`이 띄운 손자까지 끝내기 위해). 작업은 `sh .vscode/m3b-watch.sh …`로 부른다(Windows 클론에서 실행 비트가 없어도 되게) | 제품 이미지에 측정용 패키지를 더하지 않는다(설계 6.4). 이벤트 기반 감시는 M5-B1(`node --watch`)이 잰다 |
| Rust 서버의 자리 | `src/bin/m3b-serve/main.rs`와 `src/bin/m3b-serve/marker.rs`(바이너리 이름 `m3b-serve`) | `src/bin/<이름>.rs`는 그 자체가 크레이트 루트라 `src/marker.rs`를 모듈로 찾지 못한다. 폴더형 바이너리는 `mod marker;`로 옆 파일을 쓴다 |
| canary 모양의 자리(설계 6.2와 다름) | 하네스 쪽 `dev-queue.ts`의 `CANARY_FIXTURES: Record<FixtureLang, …>`. `CANARY_SUFFIXES`는 리터럴 튜플로 남기고, 언어 접미사 뒤의 `'.txt'`(코드가 아닌 `canaryWrite`용)까지 시험으로 고정한다 | 실측 예제의 canary는 하네스 코드라 제품 모듈(`languages.ts`)에 두지 않는다. Task 2 PR에서 설계 6.2에 `**[M5-A 구현]**` 문단을 단다 |
| 이미지 계약 검사의 모양(설계 6.2와 다름) | 언어별 함수 대신 데이터 `TOOL_CHECKS: Record<언어, [명령, 정규식][]>` | 키가 원천의 언어와 같은지 시험하므로, 빠진 언어는 함수가 없을 때와 같이 실패한다. Task 3 PR에서 설계 6.2에 `**[M5-A 구현]**` 문단을 단다 |
| 빈 확장 묶음 | 허용한다. 언어 항목이 있는지는 `Record` 타입과 `languageProblems`가 본다 | Node.js는 편집기에 들어 있는 TypeScript 기능과 `js-debug`만 쓸 수 있다(스파이크 S1). 그때 "묶음이 비면 실패"는 맞는 등록을 막는다 |
| `m3a.mjs`의 기본 대상 순서 | 원천 순서(`go,python,rust`). 지금은 `rust,go,python` | 순서는 측정 결과에 영향이 없다. `--targets`로 바꿀 수 있다 |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). Task 1(스파이크)과 Task 6(실측)도 Claude가 한다. 판단은 Grok의 의견을 먼저 받는다(CLAUDE.md).
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`).
- **요청자에게 묻는 것:** Task 1에서 어느 언어든 Cursor에서 Microsoft 전용 확장 없이 편집(a)이나 개발 루프(c)를 할 수 없을 때(설계 6.1 판정), Task 7 설계의 승인.
- **브랜치와 PR:** `feat/m5a-t<N>-<slug>`. 첫 커밋을 바로 push하고 draft PR을 연다. 제목 예: `refactor(ext-ui): M5-A Task 2 언어 목록을 하나로`.
- **병합:** CI 통과, Grok 교차 검토 반영, Cursor 승인 뒤 `gh pr merge <N> --merge`. 이 계획에는 위험 high(서버, 토큰, 키, 마이그레이션) 작업이 없다.
- **순서:**
  - 1, 2, 4는 서로 독립이다.
  - 3은 2 뒤, 5는 4 뒤, 6은 3·5 뒤, 7은 1 뒤.
  - 같은 파일(`packages/ext-workspace/package.json`의 판, `packages/ext-ui/src/dev-queue.ts`, `.github/workflows/ci.yml`)을 만지는 PR은 하나씩 병합하고, 다음 PR은 `master`를 받는다.
- **Docker와 편집기를 쓰는 단계**(Task 1·5·6)는 CLAUDE.md "가상화 자원"과 "실측(e2e)"을 따른다. 자원에 `project=SchrodingerBuild` 라벨이나 `sbuild-` 접두사를 붙이고 그것으로만 지운다. 편집기는 한 번에 하나만, 격리 프로필로만 띄운다. 턴을 끝내기 전에 띄운 것을 지운다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **동작을 바꾸지 않는다(Task 2·3).** 세 언어의 묶음, 합친 Machine 설정, 캐시 경로, 고르기 순서와 문구, 실측 예제 파일이 지금과 같다. 지금 값을 시험으로 먼저 고정하고, 정리 뒤에도 그 시험이 그대로 통과해야 한다.
- **판 올림:** Task 2는 `ext-protocol`의 `src`를 바꾸므로 `packages/ext-workspace/package.json`의 판을 올린다(0.3.17 → 0.3.18, 그때 `master`의 판에서 하나 올림). 이 계획은 이미지 내용(`images/dev-*`, `images/common`)을 바꾸지 않으므로 `sbuild-ui` 판은 올리지 않는다. AGENTS.md는 "`images/`를 바꾸면" 올린다고 하지만, 그 이유는 같은 태그(`sbuild-dev-<언어>:<sbuild-ui 판>`)의 이미지를 다시 빌드하지 않기 때문이다. Task 3이 바꾸는 `images/test-images.mjs`와 새 `images/image-checks.mjs`는 이미지에 들어가지 않는다(Dockerfile은 `common/sbuild-watch`만 복사한다). 이 예외를 Task 3 PR 본문에 적는다.
- **Microsoft 전용 확장에 기대지 않는다**(설계 3.1 (a), 두 편집기 모두). Cursor에는 Open VSX 또는 고정 VSIX만.
- **하네스 결과에는 참·거짓, 개수, 시간, 종료 코드, 판 번호만 남긴다.** 응답 본문, 평문 경로, canary 값은 남기지 않는다. `expectBody`는 표식만 받는다.
- **`node --test` 시험 파일을 더하면 같은 PR에서 `.github/workflows/ci.yml`에 그 줄을 더한다.** `pnpm test`는 패키지의 Vitest만 돌린다.
- **판단 로직은 `vscode`를 import하지 않는 모듈에 둔다.** `dev-harness.ts`, `local-window.ts`, `container-window.ts`에는 연결만 둔다.
- **사용자에게 보이는 문구는 한국어, 코드·식별자·주석은 영어다.**
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm test`(Windows에서는 `--workspace-concurrency=1`), VSIX 패키징 뒤 `node scripts/check-dev-hooks.mjs`, 해당 Task의 `node --test`. 숫자를 PR 본문에 적는다.

## Review Focus

1. **라벨이 언어 ID인 사용자 이미지:** `devImage: <ref>` 이미지의 `io.sbuild.lang` 라벨로 묶음을 고른다(`container.ts`의 이미지 판정). 라벨 `rust`는 받고 `cobol`은 받지 않아야 한다. Task 2 Step 1에 시험이 있다.
2. **이름공간이 없는 설정 키:** 언어 항목이 `files.exclude` 같은 편집기 전역 키를 내면 모든 컨테이너에 걸린다. Task 2 Step 1의 접두사 시험이 막는다.
3. **응답이 크거나, 비었거나, 바이너리이거나, 연결이 끊김:** `httpGetBody`는 4096바이트에서 자르고, 오류는 `undefined`로 보고 다시 묻는다. 결과에 본문이 없다. Task 4 Step 1에 시험이 있다.
4. **감시 스크립트가 앞 프로세스를 끝내지 못해 포트가 이미 쓰임:** `go run`·`cargo run`은 서버를 손자 프로세스로 띄운다. 그것이 남으면 새 프로세스가 `EADDRINUSE`로 죽고 옛 표식이 남는다. 프로세스 그룹(`setsid`)으로 끝내고, Task 5 Step 4가 실제 개발 이미지에서 두 번 바꿔 본다.
5. **VSIX에서 빠진 이미지 폴더:** 원천에 있는데 `images/dev-<id>`가 없으면 `copy-resources.mjs`가 조용히 넘어가지 않아야 한다. Task 3 Step 1의 시험이 모든 폴더가 있는지 본다.

---

### Task 1: 스파이크 S1–S4와 보고서 (WBS 2.2)

버리는 프로토타입이다(설계 6.1). 시험을 쓰지 않는다. 코드는 저장소 밖(scratchpad)에 두고, 보고서만 커밋한다.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m5a-spikes.md`
- Modify: `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(6.1 끝에 `**[M5-A 스파이크]**` 문단, 3.2를 바꿔야 하면 그 근거)

**방법:** M3-B 스파이크와 같다(M3-B 설계 6장 "조건"). 언어마다 버리는 이미지를 만든다. 공식 언어 이미지에 `tini`, `procps`, `images/common/sbuild-watch`를 넣는다. 그 이미지를 제품과 같은 인자(`packages/ext-ui/src/run-flags.json`, 고정 진입점, root, 권한 추가 없음)로 띄우고, 감시 시한은 3600초로 늘린다. 이미지 이름은 `sbuild-spike-<id>`이고, 컨테이너와 이미지에 `project=SchrodingerBuild` 라벨을 붙인다. 격리 프로필의 Cursor와 VS Code(1.144 이상)를 하나씩 붙인다. 샘플은 표준 입력 tar로 tmpfs(`/workspace`)에 넣는다. 서버 로그인과 동기화는 쓰지 않는다.

- [ ] **Step 1: 언어마다 샘플을 만든다(scratchpad).** 설계 3.2의 선택대로 한다. 각 샘플은 시험 하나, 디버그할 함수 하나(변수 값 `42`), `127.0.0.1`의 HTTP 서버 하나를 갖는다. Node.js는 TypeScript + npm, C/C++는 CMake + clang(`.c`와 `.cpp` 하나씩, `compile_commands.json` 생성), Java는 Maven + Temurin 21, C#은 .NET 10 SDK다.

- [ ] **Step 2: 언어마다 두 편집기에서 잰다.** 잴 것은 설계 6.1의 표(S1–S4의 "정할 것")와 "공통으로 잴 것"이다.
  - 언어 서버가 컨테이너 쪽 확장 호스트에서 도는지, 정의로 이동과 오류 표시가 되는지
  - 시험 화면에서 시험이 도는지, 중단점에서 멈추고 `42`를 읽는지
  - Cursor 엔진(1.128)에 맞는 확장 판이 Open VSX에 있는지, 없으면 고정할 판
  - 게시자 신뢰를 몇 번 묻는지, 설치·활성화 때 무엇을 더 받는지
  - 최대 메모리
  - 의존성 캐시 경로와 그 안에 평문 소스·빌드 결과가 들어가는지

  결과에는 확장 ID, 판, 시간, 메모리, 참·거짓만 적는다.

- [ ] **Step 3: 막힘을 판정한다.** 어느 언어든 Cursor에서 (a)나 (c)를 Microsoft 전용 확장 없이 할 수 없으면 멈추고 요청자에게 묻는다. 그 전에 Grok의 의견을 받아 선택지(일부 기능만, VS Code만, 보류)를 정리한다(설계 9장).

- [ ] **Step 4: 보고서와 설계의 `[M5-A 스파이크]` 문단을 쓴다.** 언어마다 정한 확장 ID와 판, 고정 VSIX 여부, 캐시 경로, Machine 설정 키와 그 접두사, 감시 도구, 권장 `dev.memory`를 적는다. Task 7이 이것을 읽는다.

- [ ] **Step 5: 정리한다.** `sbuild-spike-*` 컨테이너와 이미지, 격리 프로필을 지운다(라벨로 골라서). GnuPG가 측정 중에 떴으면 AGENTS.md "환경"대로 처리한다.

- [ ] **Step 6: 커밋하고 PR을 연다.** `docs(report): M5-A Task 1 언어 스파이크 S1–S4`.

---

### Task 2: 언어 목록 원천과 확장 쪽 언어 항목 (WBS 2.3)

**Files:**
- Create: `packages/ext-protocol/src/languages.json`
- Create: `packages/ext-protocol/test/languages.test.ts`
- Create: `packages/ext-ui/src/languages.ts`
- Create: `packages/ext-ui/test/languages.test.ts`
- Modify: `packages/ext-protocol/src/project-config.ts`(주석만: 튜플이 JSON과 같아야 함)
- Modify: `packages/ext-ui/src/container.ts`(`DEV_CACHE_TARGETS`, `machineSettings`)
- Modify: `packages/ext-ui/src/extension-bundles.ts`(`languageBundle`, `pulledAlong`, `RUST_ANALYZER_VSIX`)
- Modify: `packages/ext-ui/src/local-window.ts`(`pickDevImage`)
- Modify: `packages/ext-ui/src/dev-queue.ts`(`FIXTURE_LANGS`, `CANARY_SUFFIXES`, `fixtureFiles`)
- Modify: `packages/ext-ui/test/container.test.ts`, `dev-queue.test.ts`, `repo.test.ts`(`java` → `cobol`)
- Modify: `packages/ext-workspace/package.json`(판 하나 올림)
- Modify: `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(6.2의 `[M5-A 구현]` 문단)

**Interfaces:**
- Produces (`packages/ext-ui/src/languages.ts`):
  - `interface LanguageEntry { pickerDescription: string; caches: Partial<Record<DevCacheName, string>>; settingPrefixes: readonly string[]; settings: Record<string, unknown>; bundle(editor: EditorKind, arch: string | undefined): { items: BundleItem[]; skipped: string[] }; pulledAlong: Record<string, Record<EditorKind, string[]>> }`
  - `const LANGUAGES: Record<BuiltinDevImage, LanguageEntry>`
  - `const COMMON_MACHINE_SETTINGS: Record<string, unknown>`(지금 `machineSettings()`의 언어 밖 키)
  - `function devImagePickItems(): Array<{ label: BuiltinDevImage; description: string }>`(원천 순서)
  - `function languageProblems(id: string, entry: LanguageEntry | undefined, repoRoot: string): string[]`(빠진 것의 이름 목록, 이 순서: `'image'`(Dockerfile 없음), `'label'`(`io.sbuild.lang=<id>` 없음), `'entry'`(항목 없음. 이때 아래는 보지 않는다), `'picker'`(설명이 비었음), `'cache:<name>'`(JSON의 그 언어 캐시에 절대 경로 없음), `'setting:<key>'`(접두사 밖 키))
  - `BundleItem`과 `RUST_ANALYZER_VSIX`는 이 파일로 옮기고 `extension-bundles.ts`가 다시 내보낸다(기존 import가 깨지지 않게).
- Produces (`packages/ext-ui/src/dev-queue.ts`, 하네스 전용):
  - `const CANARY_FIXTURES: Record<FixtureLang, { suffix: Exclude<CanarySuffix, '.txt'>; files(dir: string, canaryTest: string): Array<{ path: string; content: string }> }>`. 실측 예제의 canary 모양은 하네스 코드라 제품 모듈(`languages.ts`)에 두지 않는다. `Record`라 빠진 언어는 타입 검사가 잡는다.
  - `CANARY_SUFFIXES`는 지금처럼 리터럴 튜플로 남긴다(큐 구문 분석의 `CanarySuffix` 타입).
- Consumes: `BUILTIN_DEV_IMAGES`, `DEV_CACHE_NAMES`, `type DevCacheName`, `type BuiltinDevImage`(`@sbuild/ext-protocol`), `type EditorKind`(`container.ts`, `import type`로. `container.ts`가 `languages.ts`를 값으로 불러 `machineSettings`를 만드므로 값 import는 순환이 된다).
- 기존 함수의 시그니처는 바꾸지 않는다: `languageBundle(lang, editor, arch)`, `pulledAlong(id, editor)`, `devCacheTarget(name)`, `machineSettings()`, `fixtureFiles(lang, dir, canaryTest, canaryTerminal)`.

- [ ] **Step 1: 실패하는 시험을 쓴다.**

  `packages/ext-protocol/test/languages.test.ts`(JSON은 `fs`로 읽는다):
  ```ts
  test('languages.json ids are BUILTIN_DEV_IMAGES in order', () => {
    expect(languages.map((l) => l.id)).toEqual([...BUILTIN_DEV_IMAGES]);
  });
  test('languages.json caches flatten to DEV_CACHE_NAMES, each owned once', () => {
    expect(languages.flatMap((l) => l.caches)).toEqual([...DEV_CACHE_NAMES]);
  });
  test('language ids are short lowercase words', () => {
    for (const { id } of languages) expect(id).toMatch(/^[a-z][a-z0-9]{0,15}$/);
  });
  ```

  `packages/ext-ui/test/languages.test.ts`:
  - `for (const id of BUILTIN_DEV_IMAGES) expect(languageProblems(id, LANGUAGES[id], REPO_ROOT)).toEqual([])`
  - `expect(languageProblems('cobol', undefined, REPO_ROOT)).toEqual(['image', 'label', 'entry'])`
  - 접두사: 가짜 항목에 `settings: { 'files.exclude': {} }`, `settingPrefixes: ['go.']`이면 `languageProblems`에 `'setting:files.exclude'`가 있다.
  - 키 겹침: 모든 언어의 `settings` 키와 `COMMON_MACHINE_SETTINGS` 키가 서로 겹치지 않는다.
  - 고르기 목록이 지금과 같다: `expect(devImagePickItems()).toEqual([{ label: 'go', description: 'Go 1.24 + gopls' }, { label: 'python', description: 'Python 3.12' }, { label: 'rust', description: 'Rust 1.88 + rust-src' }])`
  - 캐시 경로가 지금과 같다: `go-modules` → `/root/go/pkg/mod`, `pip` → `/root/.cache/pip/http-v2`, `cargo-registry` → `/root/.cargo/registry`, `cargo-git` → `/root/.cargo/git`(`devCacheTarget`으로).
  - canary 모양이 지금과 같다: `CANARY_SUFFIXES`가 `['.go', '.py', '.rs', '.txt']`이고, `[...BUILTIN_DEV_IMAGES.map((id) => CANARY_FIXTURES[id].suffix), '.txt']`와 같다(`dev-queue.test.ts`).

  기존 시험의 `java` 다섯 곳을 `cobol`로 바꾼다: `container.test.ts`(라벨 `io.sbuild.lang`), `dev-queue.test.ts`(`startEditing`의 `devImage`, `canaryFixture`의 `lang`, `probe`의 `answers.devImage`), `repo.test.ts`(`sbuild.devImage`). Review Focus 1: `container.test.ts`에 라벨 `rust`인 사용자 이미지가 `lang: 'rust'`로 판정되는 기대값이 이미 있는지 보고, 없으면 더한다.

- [ ] **Step 2: 시험이 실패하는지 본다.**

  Run: `pnpm --filter @sbuild/ext-protocol test test/languages.test.ts` 그리고 `pnpm --filter sbuild-ui test test/languages.test.ts`
  Expected: FAIL. `languages.json`과 `../src/languages.js`가 없다.

- [ ] **Step 3: `languages.json`과 `languages.ts`를 만들고 기존 함수가 표를 읽게 한다.**
  - `languages.ts`의 값은 지금 코드에서 그대로 옮긴다: 묶음(`extension-bundles.ts`), 함께 설치되는 확장(`pulledAlong`), 캐시 경로(`DEV_CACHE_TARGETS`), 언어 키(`machineSettings`의 `go.*`, `basedpyright.*`, `python.*`, `cursorpyright.*`), 고르기 설명(`local-window.ts`).
  - `dev-queue.ts`의 `CANARY_FIXTURES`는 `fixtureFiles`의 세 갈래를 그대로 옮긴다. `fixtureFiles`는 터미널 canary 파일을 먼저 넣고 `CANARY_FIXTURES[lang].files(dir, canaryTest)`를 붙인다. `else`로 다른 언어를 처리하지 않는다.
  - `FIXTURE_LANGS`는 `BUILTIN_DEV_IMAGES`다.
  - `languageProblems`는 Interfaces의 순서대로 본다. 묶음이 비었는지는 보지 않는다("계획에서 정한 값"의 빈 확장 묶음).
  - 설계 6.2 끝에 `**[M5-A 구현]**` 문단을 단다: canary 모양은 하네스 쪽 `CANARY_FIXTURES`에 두었고 그 이유, 빈 확장 묶음을 허용한 이유.

- [ ] **Step 4: 시험을 모두 돌린다.**

  Run: `pnpm --filter @sbuild/ext-protocol test` 그리고 `pnpm --filter sbuild-ui test`
  Expected: PASS. 기존 `extension-bundles.test.ts`, `container.test.ts`의 `machineSettings` 정확 비교, `dev-queue.test.ts`의 `fixtureFiles` 시험이 바뀌지 않은 채 통과한다.

- [ ] **Step 5: 판을 올리고 전체 검사를 돌린다.**
  - `packages/ext-workspace/package.json`의 `version`을 하나 올린다.
  - Run: `pnpm typecheck && pnpm build && pnpm test --workspace-concurrency=1`, 그다음 `pnpm --filter sbuild-ui package && node scripts/check-dev-hooks.mjs`
  - Expected: 모두 통과. 숫자를 PR 본문에 적는다.

- [ ] **Step 6: 커밋하고 PR을 연다.** `refactor(ext-ui): M5-A Task 2 언어 목록을 하나로`.

---

### Task 3: 스크립트가 같은 원천을 읽음 (WBS 2.4)

**Files:**
- Create: `scripts/lib/languages.mjs`
- Create: `scripts/lib/languages.test.mjs`
- Create: `images/image-checks.mjs`
- Create: `images/image-checks.test.mjs`
- Modify: `images/test-images.mjs`(`LANGS`, `checkTools`)
- Modify: `scripts/pack-dev-images.mjs`(`LANGS`)
- Modify: `packages/ext-ui/scripts/copy-resources.mjs`(`IMAGE_DIRS`)
- Modify: `scripts/e2e/m3a.mjs`(`--targets` 기본값)
- Modify: `.github/workflows/ci.yml`(`node --test` 줄)
- Modify: `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(6.2의 `[M5-A 구현]` 문단)

**Interfaces:**
- Consumes: `packages/ext-protocol/src/languages.json`(Task 2).
- Produces:
  - `scripts/lib/languages.mjs`: `export const LANGUAGES`(JSON 배열 그대로), `export const LANGS`(ID 배열), `export const IMAGE_DIRS`(`['common', ...LANGS.map((id) => `dev-${id}`)]`). 불러올 때 JSON 읽기 말고는 아무것도 하지 않는다.
  - `images/image-checks.mjs`: `export const TOOL_CHECKS`: `Record<string, Array<[string[], RegExp]>>`. 지금 `checkTools`의 언어별 `run(args, expect)` 줄을 그대로 데이터로 옮긴 것이다. 불러올 때 아무것도 하지 않는다.

- [ ] **Step 1: 실패하는 시험을 쓴다.**

  `scripts/lib/languages.test.mjs`(`node:test`, `scripts/lib/ws-bump.test.mjs`와 같은 방식):
  - `LANGS`가 `languages.json`의 ID와 같다.
  - `IMAGE_DIRS`가 `['common', 'dev-go', 'dev-python', 'dev-rust']`다.
  - Review Focus 5: `IMAGE_DIRS`의 모든 폴더가 `images/` 아래에 있고, `dev-*` 폴더마다 `Dockerfile`이 있다.

  `images/image-checks.test.mjs`:
  - `Object.keys(TOOL_CHECKS)`가 `LANGS`와 같은 집합이다.
  - 언어마다 검사가 하나 이상이고, 각 검사는 `[string[], RegExp]`다.
  - 세 언어의 검사가 지금 `checkTools`(`images/test-images.mjs`)와 같다. 명령과 정규식의 `source`·`flags`를 그대로 비교한다. Go: `gopls version`, `go version`, `dlv version`. Python: `python3 --version`, `git --version`. Rust: `bash -lc 'command -v cargo'`, `cargo --version`, `rustup component list --installed`, `tini --version`.

- [ ] **Step 2: 시험이 실패하는지 본다.**

  Run: `node --test scripts/lib/languages.test.mjs images/image-checks.test.mjs`
  Expected: FAIL. 두 모듈이 없다.

- [ ] **Step 3: 두 모듈을 만들고 스크립트가 읽게 한다.**
  - `test-images.mjs`는 `LANGS`와 `TOOL_CHECKS`를 불러 쓴다. `checkTools`는 `TOOL_CHECKS[lang]`이 없으면 지금처럼 `no tool check for <lang>`으로 던진다. 마지막의 `ps -e` 검사와 기록 형식은 그대로다.
  - `pack-dev-images.mjs`와 `copy-resources.mjs`는 `scripts/lib/languages.mjs`에서 `LANGS`·`IMAGE_DIRS`를 받는다(상대 경로 import).
  - `m3a.mjs`의 `--targets` 기본값은 `LANGS.join(',')`이다.
  - 설계 6.2 끝에 `**[M5-A 구현]**` 문단을 단다: 이미지 계약 검사를 함수 대신 데이터(`TOOL_CHECKS`)로 두었고, 키 시험이 같은 일을 한다.

- [ ] **Step 4: 시험과 스크립트를 돌린다.**

  Run: `node --test scripts/lib/languages.test.mjs images/image-checks.test.mjs`
  Expected: PASS.

  Run: `pnpm --filter sbuild-ui package`
  Expected: `copied sbuild-workspace.vsix, images/{common,dev-go,dev-python,dev-rust} and rust-analyzer-linux-x64.vsix`. 지금과 같은 출력이다.

  Run: `pnpm images:test`
  Expected: 세 이미지의 `4 tools`를 포함해 모든 항목 통과(지금과 같다). 끝나면 `io.sbuild.test=1` 라벨의 컨테이너가 남지 않는다.

- [ ] **Step 5: CI에 시험을 더하고 전체 검사를 돌린다.**
  - `ci.yml`의 `node --test packages/ext-ui/scripts/pinned.test.mjs` 다음 줄에 `- run: node --test scripts/lib/languages.test.mjs images/image-checks.test.mjs`를 더한다.
  - Run: `pnpm typecheck && pnpm build && pnpm test --workspace-concurrency=1`
  - Expected: 통과.

- [ ] **Step 6: 커밋하고 PR을 연다.** `refactor(scripts): M5-A Task 3 스크립트가 언어 목록 원천을 읽음`.

---

### Task 4: 하네스 `portCheck`의 응답 기대값 (WBS 2.5)

**Files:**
- Create: `packages/ext-ui/src/dev-port.ts`
- Create: `packages/ext-ui/test/dev-port.test.ts`
- Modify: `packages/ext-ui/src/dev-queue.ts`(`portCheck` 단계 형식과 구문 분석)
- Modify: `packages/ext-ui/src/dev-harness.ts`(`portCheck`)
- Modify: `packages/ext-ui/test/dev-queue.test.ts`
- Modify: `scripts/e2e/README.md`(`portCheck` 설명)

**Interfaces:**
- Produces:
  - `dev-queue.ts`: 단계 형식 `{ step: 'portCheck'; port: number; timeoutMs: number; expectBody?: string }`. `expectBody`는 `^m3b-[a-z0-9]{1,16}$`.
  - `dev-port.ts`(`vscode` 없음):
    - `httpGetBody(host: string, port: number, timeoutMs: number, maxBytes?: number): Promise<string | undefined>`. `GET /`. 기본 `maxBytes`는 4096이다. 연결 실패, 시간 초과, 2xx가 아닌 응답은 `undefined`다.
    - `waitForBody(fetchBody: () => Promise<string | undefined>, expect: string, deadlineMs: number, deps: { now: () => number; sleep: (ms: number) => Promise<void>; intervalMs?: number }): Promise<{ matched: boolean; waitedMs: number }>`. 앞뒤 공백을 뺀 본문이 `expect`와 같으면 멈춘다. 기본 간격은 1000 ms다.
  - `dev-port.ts`: `portCheckOk(base: boolean, expectBody: string | undefined, bodyMatched: boolean | undefined): boolean`. `expectBody`가 없으면 `base` 그대로, 있으면 `base && bodyMatched === true`.
- `portCheck`의 결과: `expectBody`가 없으면 지금과 똑같다(본문 필드 없음, `ok`도 지금 조건). 있으면 `bodyMatched: boolean`, `bodyWaitMs: number`를 더하고 `ok`는 `portCheckOk`로 정한다. 지금의 바인딩 검사(`localhost`, `lanReachable`, `hostBindings`, `publishedPorts`)는 그대로 둔다. 기존 `queue-python.json`의 8765 검사(`expectBody` 없음)가 지금처럼 판정되어야 한다.

- [ ] **Step 1: 실패하는 시험을 쓴다.**

  `dev-queue.test.ts`:
  - `{ step: 'portCheck', port: 8766, timeoutMs: 60000, expectBody: 'm3b-v1' }`를 그대로 받는다(지금은 모르는 키라 거부되므로 실패한다).
  - `expectBody`가 `''`, `'m3b-'`, `'m3b-' + 'a'.repeat(17)`, `'M3B-V1'`, `'m3b_v1'`, 하네스 canary 모양 `'ct_' + '0'.repeat(32)`, `'sbuild-canary-' + '0'.repeat(24)`, 숫자 `1`이면 `steps.0.expectBody`로 거부한다.
  - 모르는 키(`body`)는 지금처럼 거부한다.

  `dev-port.test.ts`(Vitest, `node:http`로 `127.0.0.1`의 실제 서버를 띄운다):
  - `httpGetBody`가 `'m3b-v1\n'`을 그대로 돌려준다.
  - 10 KiB 본문은 4096바이트로 잘린다(Review Focus 3).
  - 500 응답, 바로 끊는 소켓, 닫힌 포트는 `undefined`다.
  - `portCheckOk`: `(true, undefined, undefined)` → 참, `(false, undefined, undefined)` → 거짓, `(true, 'm3b-v1', true)` → 참, `(true, 'm3b-v1', false)` → 거짓, `(false, 'm3b-v1', true)` → 거짓.
  - `waitForBody`: 가짜 `now`와 `sleep`으로, 본문이 `undefined` → `'m3b-v1'` → `'m3b-v2'`로 바뀔 때 `expect: 'm3b-v2'`는 세 번째에 `matched: true`다. 기한까지 오지 않으면 `matched: false`이고 `waitedMs`가 기한 이상이다.

- [ ] **Step 2: 시험이 실패하는지 본다.**

  Run: `pnpm --filter sbuild-ui test test/dev-port.test.ts test/dev-queue.test.ts`
  Expected: FAIL. `dev-port.js`가 없고, `expectBody`는 모르는 키로 거부된다.

- [ ] **Step 3: 구문 분석과 `dev-port.ts`를 구현하고 `dev-harness.ts`의 `portCheck`에 잇는다.** 하네스는 접속을 확인한 뒤(지금의 `reach`), `expectBody`가 있으면 남은 기한 안에서 `waitForBody(() => httpGetBody('127.0.0.1', localPort, 2_000), …)`를 부른다. 본문은 어디에도 기록하지 않는다.

- [ ] **Step 4: 시험을 돌린다.**

  Run: `pnpm --filter sbuild-ui test`
  Expected: PASS. 기존 `M3-B queue templates`의 `<파일> parses`도 통과한다(아직 `expectBody`를 쓰는 큐는 없다).

- [ ] **Step 5: 전체 검사.**
  - Run: `pnpm typecheck && pnpm build && pnpm test --workspace-concurrency=1`, `pnpm --filter sbuild-ui package && node scripts/check-dev-hooks.mjs`
  - Expected: 통과. `dev-port.ts`는 `dev-harness.ts`만 부른다. 하네스는 개발 빌드(`package:dev`)에만 들어가고, `check-dev-hooks`는 기본 번들에 하네스 표식(`SBUILD_DEV_SCRIPT` 등)이 없는지 본다.
  - `scripts/e2e/README.md`의 단계 표에 `expectBody`와 결과 필드를 적는다.

- [ ] **Step 6: 커밋하고 PR을 연다.** `feat(e2e): M5-A Task 4 portCheck 응답 기대값`.

---

### Task 5: 세 언어의 서버·감시 실행 작업과 큐 (WBS 2.6)

**Files:**
- Create: `scripts/e2e/fixtures/m3b/{go,python,rust}/.vscode/m3b-watch.sh`(세 언어 같은 내용)
- Create: Go `scripts/e2e/fixtures/m3b/go/cmd/serve/main.go`, `cmd/serve/marker.go`
- Create: Python `scripts/e2e/fixtures/m3b/python/m3b_app.py`, `m3b_marker.py`
- Create: Rust `scripts/e2e/fixtures/m3b/rust/src/bin/m3b-serve/main.rs`, `src/bin/m3b-serve/marker.rs`
- Modify: 세 언어의 `.vscode/tasks.json`(작업 `m3b-watch`)
- Modify: `scripts/e2e/m3b/queue-go.json`, `queue-python.json`, `queue-rust.json`
- Modify: `scripts/e2e/README.md`(큐 표)
- Modify: `packages/ext-ui/test/dev-queue.test.ts`(핫 리로드 단계 시험)

**Interfaces:**
- Consumes: Task 4의 `portCheck.expectBody`.
- Produces: 실측 예제마다 작업 `m3b-watch`(배경 작업, `isBackground: true`). 각 서버는 `127.0.0.1:<포트>`에서 `GET /`에 표식 상수를 한 줄로 답한다(포트와 표식은 "계획에서 정한 값").

- [ ] **Step 1: 실패하는 시험을 쓴다.** `dev-queue.test.ts`에 `describe('M5-A hot reload fixtures')`를 더한다. 언어마다(`go` 8767 `cmd/serve/marker.go`, `python` 8766 `m3b_marker.py`, `rust` 8768 `src/bin/m3b-serve/marker.rs`):
  - `queue-<lang>.json`의 단계에 다음 네 개가 이 순서로 붙어 있고, 넷 다 `window: 'container'`다.
    1. `runTask { label: 'm3b-watch', detach: true }`
    2. `portCheck { port, expectBody: 'm3b-v1' }`
    3. `writeFile { path: <표식 파일> }`, `content`에 `m3b-v2`가 들어 있음
    4. `portCheck { port, expectBody: 'm3b-v2' }`
  - 그 네 단계는 마지막 `secretScan` 뒤, 마지막 `stopEditing` 앞이다(큐마다 `stopEditing`이 앞에도 있다).
  - `scripts/e2e/fixtures/m3b/<lang>/.vscode/tasks.json`에 라벨 `m3b-watch`인 작업이 있고 `isBackground: true`이며, 명령이 `sh .vscode/m3b-watch.sh`로 시작한다.
  - 표식 파일과 `.vscode/m3b-watch.sh`가 있고, 표식 파일에 `m3b-v1`이 들어 있다.

- [ ] **Step 2: 시험이 실패하는지 본다.**

  Run: `pnpm --filter sbuild-ui test test/dev-queue.test.ts -t "M5-A hot reload fixtures"`
  Expected: FAIL. 큐에 네 단계가 없고, 작업과 파일이 없다.

  그다음 세 큐에 네 단계를 넣는다. `runTask`와 두 `portCheck`의 `timeoutMs`는 180000이다. `writeFile`은 `path`와 `content`만 받는다(다른 키를 넣으면 `parses`가 실패한다). 표식 파일의 v2 내용은 그 언어의 상수 정의다: Go `package main` + `const marker = "m3b-v2"`, Python `MARKER = "m3b-v2"`, Rust `pub const MARKER: &str = "m3b-v2";`.

- [ ] **Step 3: 서버, 표식 파일, 감시 스크립트, 작업을 만든다.**
  - `m3b-watch.sh <확장자> <명령…>`은 POSIX `sh`다. 1초마다 `/workspace` 아래 그 확장자 파일의 수정 시각을 비교한다. 바뀌면 앞 프로세스 그룹을 끝내고, 끝날 때까지(최대 10초) 기다린 뒤 명령을 다시 띄운다. 처음에도 한 번 띄운다. 명령은 `setsid`로 자기 프로세스 그룹에서 띄운다(`go run`·`cargo run`의 손자 프로세스까지 끝내기 위해).
  - Go는 `go run ./cmd/serve`, Python은 `python3 m3b_app.py`, Rust는 `cargo run --bin m3b-serve`다. 서버는 표준 라이브러리만 쓴다(새 의존성 없음, Rust `Cargo.lock`이 바뀌지 않는다).
  - 기존 예제의 동작은 바꾸지 않는다: 시험 개수, 디버그 대상(Rust `launch.json`의 `--bin=m3b-rust-fixture`, Go의 루트 `main`), 디버그 줄, 기존 `m3b-serve`. Rust의 `cargo test`(시험 화면)는 모든 바이너리를 빌드하므로 `m3b-serve`가 컴파일되어야 한다. Python의 시험 수집은 `tests/`만 본다(`pyproject.toml`).

- [ ] **Step 4: 실제 개발 이미지에서 감시를 확인한다(Review Focus 4).** 언어마다 `sbuild-dev-<id>:test` 이미지(`pnpm images:test`가 만든 것)를 이름 `sbuild-m5a-<id>`, 라벨 `project=SchrodingerBuild`로 띄우고, 예제를 `/workspace`에 넣는다. 컨테이너 안에서 `m3b-watch`를 돌린 채 표식 파일을 v2로, 다시 v1로 두 번 바꾼다. 매번 `curl -s 127.0.0.1:<포트>/`(Python 이미지에는 `python3 -c` 한 줄)가 새 표식을 답해야 하고, `EADDRINUSE`가 없어야 한다. 끝나면 그 컨테이너를 이름(`sbuild-m5a-<id>`)으로 지운다.

- [ ] **Step 5: 시험과 전체 검사.**
  - Run: `pnpm --filter sbuild-ui test`
  - Expected: PASS(`M5-A hot reload fixtures`, `queue-go.json parses`, `queue-python.json parses`, `queue-rust.json parses`).
  - `scripts/e2e/README.md`의 큐 표에 핫 리로드 단계를 적는다.

- [ ] **Step 6: 커밋하고 PR을 연다.** `feat(e2e): M5-A Task 5 세 언어의 서버·감시 실행 작업`.

---

### Task 6: 보충 실측과 보고서 (WBS 2.7)

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m5a-e2e.md`
- Modify: `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(3.1 표의 Go·Python·Rust (c)·(d) 칸, 근거에 이 보고서)

- [ ] **Step 1: 서버와 빌드를 준비한다.** `scripts/e2e/README.md`의 순서대로 `node scripts/e2e/onprem.mjs up`, 개발 VSIX(`pnpm --filter sbuild-ui package:dev`), `m3b.mjs prepare`. 편집기는 Cursor(그때의 최신)와 VS Code 1.144 이상(M4는 1.149.0)이다.

- [ ] **Step 2: 여섯 회차를 잰다.** 두 편집기 × `queue-go.json`, `queue-python.json`, `queue-rust.json`. 회차마다 새 프로필과 새 클론이다(`m3b.mjs clone`, `launch`, `cleanup`). 편집기는 한 번에 하나만 띄운다.

  판정:
  - (c) 포트: `portCheck`가 `ok`이고 `lanReachable` 0, `hostBindings` 0, `publishedPorts` 0.
  - (d) 핫 리로드: 두 번째 `portCheck`(`m3b-v2`)가 `bodyMatched: true`. `bodyWaitMs`를 적는다.
  - 기존 단계(시험, 디버그, B 검사)는 지금처럼 통과한다.

- [ ] **Step 3: 보고서를 쓰고 설계 3.1 표를 고친다.** 결과에는 참·거짓, 개수, 시간, 판 번호만 적는다(M4 후속 보고서와 같은 머리말: 실측일, 측정한 코드, 환경, 측정자, 로그, 정리).

- [ ] **Step 4: 정리한다.** `m3b.mjs cleanup`으로 프로필과 클론, `onprem.mjs down`으로 서버를 지운다. 의존성 캐시 볼륨은 e2e 프로젝트 라벨로 골라 지운다. GnuPG와 WSL 배포판은 CLAUDE.md "실측(e2e)"대로 처리하고 알린다.

- [ ] **Step 5: 커밋하고 PR을 연다.** `docs(report): M5-A Task 6 Go·Python·Rust 포트와 핫 리로드 실측`.

---

### Task 7: M5 언어 설계 (WBS 2.8)

**Files:**
- Create: `docs/superpowers/specs/<날짜>-m5-languages-design.md`

- [ ] **Step 1: 설계를 쓴다.** Task 1의 보고서와 설계 6.1의 `[M5-A 스파이크]` 문단을 근거로, 네 언어(ID `node`, `cpp`, `java`, `csharp`. 형식은 "계획에서 정한 값")마다 정한다.
  - 개발 이미지: 기반 이미지와 다이제스트, 도구와 판, 로그인 셸 PATH(M3-B S1의 Rust 함정)
  - 묶음: 편집기별 확장 ID와 판, 고정 VSIX(편집기별), 함께 설치되는 확장
  - Machine 설정 키와 접두사, 의존성 캐시 이름과 경로(평문이 들어가지 않는 근거)
  - `examples/<id>`(빌드·실행 Dockerfile, `schrodinger.yml` 대상)
  - 실측 예제(시험, 디버그, 서버, 감시 실행. Node.js는 `node --watch`)
  - 권장 `dev.memory`, 실측 기준(설계 3.1 (a)–(d), 조건 3·13)

- [ ] **Step 2: 구현자 점검과 Grok 교차 검토를 받고 반영한다.**

- [ ] **Step 3: 요청자 승인을 받는다.** 승인 전에는 M5-B 계획을 쓰지 않는다.

- [ ] **Step 4: 커밋하고 PR을 연다.** `docs(spec): M5 언어 설계(Node.js, C/C++, Java, C#)`.
