# M13 대상의 빌드 Dockerfile로 띄우는 편집기 컨테이너 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `schrodinger.yml`에 `dev.target: <대상>`을 적으면 편집기가 그 대상의 빌드 Dockerfile로 CLI와 같은 환경 이미지를 만들고, 그 위에 `sbuild`의 고정 덧층을 얹어 편집기 컨테이너를 띄운다.

**Architecture:**
- **공유 꾸러미 `@sbuild/targets`(새):** CLI의 `targets` 파서와 규칙, 환경 이미지 태그·빌드 인자를 옮긴다. `cli`와 `ext-ui`만 가져온다. 도우미는 가져오기 없는 규칙 모듈만 가져온다.
- **`ext-protocol`:** `dev.target` 키와 "`target`이 있었는지"를 돌려준다.
- **`ext-ui`의 판단 모듈(`vscode` 없음):**
  - 시작 계획(`dev-target.ts`): 멈춤과 "대상 없이 열기"의 대체.
  - 이미지(`target-image.ts`): 환경 이미지 인자, 덧층 태그·인자, 검사 컨테이너 인자와 출력 해석, tmpfs 계획, 로더 변수 판정.
  - 고정 환경: `container.ts`의 `FIXED_EXEC_ENV`.
- **연결:** `local-window.ts`(흐름)와 `docker.ts`(조용한 빌드, 취소)가 판단 모듈을 잇는다. 이미지 쪽은 `images/dev-target/`(덧층)과 `images/common/sbuild-watch`(고정 환경)다.

**Tech Stack:** Node 22, TypeScript ESM, Vitest, pnpm 작업 공간, esbuild, Docker Desktop(WSL2), `images/test-images.mjs`(실제 Docker), 실측 하네스(`scripts/e2e/`). 새 npm 의존성은 없다. 해시는 Node 내장 `crypto`다.

**Spec:** `docs/superpowers/specs/2026-12-18-m13-target-dev-container-design.md`(요청자 승인 2026-12-18, D1–D4). 상위는 로드맵 7장 W10 순서 7, M3-B 설계, M3-A 설계(`targets`, 환경 이미지, L4). 이 계획은 설계의 절 번호로 근거를 단다. Grok 계획 검토(MUST 5·SHOULD 6·NIT 2)와 재검토(SHOULD 2: 작업 공간 번들 검사의 경로 조각, Rust 도구 목록의 `rustc`), Cursor Bugbot 지적(대상 없이 열기의 읽기, `exclude` 오류의 선언, 환경으로 찾는 소켓, 정적 `tini` 체크섬, 덧층에 없는 `python3`)와 그 재검토(덧층 실패의 문구, `images:test`는 로컬)를 반영했다: 새 꾸러미의 `paths`·별칭, 옮긴 시험과 같은 모르는 키 항목, 새 칸이 바꾸는 지금 시험, 하네스 기본 답(`BUILTIN_DEFAULTS`), VSIX에 덧층이 들어가게 하는 `IMAGE_DIRS`, `GCONV_PATH` 문구, `dev.target`만 틀릴 때 남는 `dev`, 조상 겹침 시험, 취소의 문구와 검사 경로, Rust 값 표시 스크립트, 작업 공간 번들 검사, `gconv` 형, glibc 경계.

| Task | 무엇 | 설계 |
|---|---|---|
| 1 | 스파이크 S1–S4와 보고서 | 7.1, 5.11 |
| 2 | 공유 꾸러미 `@sbuild/targets` | 5.1, 5.2, 5.4 |
| 3 | `ext-protocol`의 `dev.target` | 5.2 |
| 4 | 고정 실행 환경 | 5.6 고정 `PATH` |
| 5 | 이미지 판정: `ONBUILD`, 로더 변수 | 5.5, 5.6 |
| 6 | 설정과 Dockerfile 읽기 | 5.2, 5.3의 1·2, L12 |
| 7 | 시작 계획, tmpfs 계획, 문구 | 5.2, 5.3, 5.7, 5.9 |
| 8 | 환경 이미지, 덧층, 검사 컨테이너 | 5.4, 5.5, 5.6 |
| 9 | 편집 시작 흐름과 명령, 문서 | 5.3, 5.12 |
| 10 | 언어 도구 알림 | 5.8 |
| 11 | 실측 하네스와 픽스처 | 7.2 |
| 12 | 실측 E1–E13, 보고서, 마무리 | 7.2, 5.12 |

## 계획에서 정한 값

설계 9장(구현자 재량)과 설계가 비워 둔 값이다. 스파이크가 정하는 칸은 Task 1이 채우고, 그 커밋에서 이 표를 고친다. 마지막 작업이 설계의 해당 절에 `**[M13 구현]**`으로 옮긴다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 꾸러미 | `packages/targets`, 이름 `@sbuild/targets`, `private`. 옮기는 것: `rules.ts`, `glob.ts`, `config-error.ts`(가져오기 없음), `targets.ts`(`@sbuild/crypto`·`@sbuild/ext-protocol`을 가져옴), 새 `env-image.ts`, `index.ts`(전부 다시 내보냄). `exports`는 `"."`, `"./rules"`, `"./glob"`. CLI의 시험 `targets.test.ts`, `glob.test.ts`와 태그·인자 시험은 이 꾸러미의 `test/`로 옮긴다 | 설계 5.1 |
| 경로 잇기 | 새 꾸러미의 `tsconfig.json` `paths`와 `vitest.config.ts` 별칭에 `@sbuild/crypto`·`@sbuild/ext-protocol`의 `src`를 둔다(`packages/cli/tsconfig.json:7–9`, `vitest.config.ts:10–14`와 같은 꼴. CI는 `typecheck`를 `build`보다 먼저 돌린다). `cli`·`ext-ui`의 `tsconfig.json` `paths`에 세 이름(`@sbuild/targets`, `@sbuild/targets/rules`, `@sbuild/targets/glob`)을 각 파일로 둔다. `vitest.config.ts`의 별칭은 배열 꼴에 정확히 맞는 정규식(`/^@sbuild\/targets$/`)으로 둔다. 문자열 별칭은 앞부분이 맞는 하위 경로까지 바꾼다 | 이 저장소의 별칭 |
| 도우미 | `src/helper/*`는 `@sbuild/targets/rules`·`@sbuild/targets/glob`만 가져온다. `@sbuild/targets`(묶음 진입점)를 가져오면 YAML 파서가 도우미 번들에 들어간다 | 설계 5.1, `rules.ts:1–3` |
| 대상 하나 | `parseTarget(text: string, name: string): Target`. `parseTargets`와 같은 대상 검사(`parseTargetEntry`)를 나눠 쓴다. `targets`가 없거나 매핑이 아니면 `TargetsConfigError`, 그 이름이 없으면 `TargetSelectError('unknown', [])`(이름을 싣지 않는다). 다른 대상은 읽지 않는다 | 설계 5.2 |
| 경로 결합 | `targetFilePath(target: Target, rel: string): string`(`dir`이 비면 `rel`). CLI의 `build-command.ts:154`, `test-command.ts:146`도 이것을 쓴다 | 설계 5.3의 2, A3 |
| 태그·인자 | `envImageTag(projectId, dockerfile)`, `envImageBuildArgs(tag, projectId)`를 `env-image.ts`로 옮긴다. 값과 검사(`UUID`, 태그 꼴 `^sbuild-env-[0-9a-f]{8}:[0-9a-f]{12}$`)는 그대로다 | 설계 5.4 |
| 대상 이름 | `ext-protocol`의 `DEV_TARGET_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/`. `@sbuild/targets`의 시험이 `DEV_TARGET_NAME.source === TARGET_NAME.source`를 본다 | 설계 5.2 |
| 설정 형 | `DevConfig.target?: string`, `DevConfigField`에 `'dev.target'`, `ProjectConfig.devTargetDeclared: boolean`(뿌리의 `dev`가 매핑이고 `target` 키가 있으면 참, 값이 틀려도), `ProjectConfigError.devTargetDeclared: boolean`(뿌리를 읽은 뒤의 오류만 참일 수 있다) | 설계 5.2 |
| 호스트 읽기 | `HostConfigRead`: `ok`에 `target?: TargetRead`, `invalid`에 `devTargetDeclared: boolean`. `TargetRead = { kind: 'ok'; target: Target; dockerfile: string } \| { kind: 'configInvalid' } \| { kind: 'dockerfileUnreadable' }`. `target`은 `config.dev?.target`이 있고 `withTarget`이 참일 때만 있다. 원문은 함수 밖으로 나가지 않는다. Dockerfile 상한 `MAX_TARGET_DOCKERFILE_BYTES = 1 MiB`, 넘으면 `dockerfileUnreadable` | 설계 5.3의 1·2 |
| 시작 계획 | `planStart(read: HostConfigRead, opts: { skipTarget: boolean }): StartPlan`. 형은 Task 7의 Interfaces | 설계 5.2, 5.3 |
| 멈춤 ID | `devTargetConfigInvalid`, `devTargetNeedsLanguage`, `devTargetDockerfileUnreadable`, `devTargetBuildFailed`, `devTargetOverlayFailed`, `devTargetUnsupported`, `devTargetHiddenContent`, `devTargetRejected`, `devTargetMountClash`. 단추는 `BUTTONS.<ID> = { open: '이번만 대상 환경 없이 열기' }`. `projectConfigUnreadable`·`projectConfigInvalid`(뿌리를 못 읽음)는 `{ open: '이번만 기본 설정으로 열기' }` | 설계 5.9, L12 |
| 명령 | `sbuild.startEditingWithoutTarget`, 제목 `SchrodingerBuild: 대상 환경 없이 편집 시작`, 명령 팔레트만(로컬 창일 때). `startEditingOnce(ctx, { importPath?, skipTarget? })` | 설계 5.3의 8 |
| 고정 환경 | `FIXED_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'`, `FIXED_EXEC_ENV = ['-e', 'PATH=<FIXED_PATH>', '-e', 'LD_PRELOAD=', '-e', 'LD_LIBRARY_PATH=', '-e', 'LD_AUDIT=', '-e', 'GCONV_PATH=']`(`container.ts`). `docker.ts`의 `execScriptArgs(name, script)`, `execArgsArgs(name, args)`, `livenessExecArgs(name)`가 `['exec', (-i), ...FIXED_EXEC_ENV, name, …]`를 만들고, 셸은 `/bin/sh`다. 실측 하네스(`dev-harness.ts`)의 `docker exec`는 제품이 아니라 바꾸지 않는다 | 설계 5.6 |
| 쓸 수 있는 곳 | `editorWritablePaths(p: { devCaches: readonly DevCacheName[]; targetTmpfs: readonly string[] }): string[]` = `/workspace`, `/root`, `/tmp`, `/run/sbuild`, `/drafts`, `/ignored`, `/outbox`, `/import`, `devCacheTarget(각)`, `targetTmpfs` | 설계 5.6 |
| 이미지 사실 | `ImageFacts`에 `onBuild: number`(`Config.OnBuild` 길이), `loader: { preload?: string; audit?: string; gconv?: string; libraryPath?: string }`(`Config.Env`의 마지막 값). `loaderEnvVerdict(loader, writable): 'ok' \| 'rejected'`: `preload`·`audit`·`gconv`가 비지 않으면 거부, `libraryPath`는 조각마다 `posix.normalize`로 `.`·`..`를 접은 뒤 쓸 수 있는 곳의 같거나 아래인지 본다. `customImageVerdict(f, writable)`는 로더 판정까지 한다 | 설계 5.5, 5.6 |
| tmpfs | `planTargetTmpfs(p: { caches: readonly string[]; writable: readonly string[]; devCaches: readonly DevCacheName[] }): { kind: 'ok'; tmpfs: string[] } \| { kind: 'clash'; at: string }`(`at`은 `build.caches[2]` 꼴). 크기 `TARGET_TMPFS_FLAG = 'exec,size=2g'`. `runArgs`의 새 칸 `targetTmpfs?: readonly string[]`는 고정 인자 뒤에 `--tmpfs <경로>:exec,size=2g`로 붙고, 각 경로가 `isMountPath`와 겹침 검사를 다시 통과해야 한다(아니면 `TypeError`) | 설계 5.7 |
| 환경 이미지 빌드 | `targetEnvBuildArgs(tag, projectId, proxy?)` = `envImageBuildArgs`의 마지막 `-` 바로 앞에 프록시 `--build-arg` 넷. 상한 `TARGET_ENV_BUILD_TIMEOUT_MS = 30 * 60_000`. 출력은 받지 않는다: `docker.ts`의 새 `dockerQuiet(args, { input?, timeoutMs, signal? }): Promise<number>`(표준 출력·오류를 `ignore`로 둔 `spawn`, 종료 코드, 띄우지 못하거나 죽이면 `-1`) | 설계 5.3, 5.4 |
| 덧층 | `images/dev-target/Dockerfile`(빌드 인자 `BASE_IMAGE`, `DEV_LANG`), `images/dev-target/sbuild-path.sh`. `overlayRecipeHash(imagesDir): Promise<string>`(세 파일 `dev-target/Dockerfile`, `dev-target/sbuild-path.sh`, `common/sbuild-watch`의 이름과 내용, 정해진 순서). `overlayTag(projectId, baseRef, lang, recipeHash)` = `sbuild-devenv-<p8>:<sha12(baseRef \0 lang \0 recipeHash)>`이고, `baseRef`는 확인한 환경 이미지의 `Id`(`docker image inspect`)다. `overlayBuildArgs({ tag, projectId, pin, lang, imagesDir, proxy? })`, 라벨 `io.sbuild=1`, `io.sbuild.project`, `io.sbuild.kind=devenv`, 빌드 인자 `BASE_IMAGE=<pin>`. **핀:** `overlayPinTag(projectId)` = `sbuild-envpin-<p8>:<무작위 16 hex>`. 덧층을 만들 때마다 `docker tag <환경 Id> <핀>` → 빌드 → (성공하면) 층 확인 → 성공·실패·취소 모두 `docker image rm <핀>`(`-f` 없이, 결과는 보지 않는다). **층 확인:** `overlayOnEnv({ envId, overlay })`는 덧층의 `RootFS.Layers`가 환경 이미지(`envId`)의 `RootFS.Layers`로 시작할 때만 `true`다. 핀을 지우기 전에 본다(핀이 옛 이미지의 마지막 이름이면 지울 때 그 이미지가 사라진다). 덧층 태그가 이미 있어 빌드하지 않을 때도 본다. `false`면 덧층 태그를 지우고(`docker image rm <덧층 태그>`) `failed`다. 그래서 거부한 덧층이 다음 시작에 쓰이지 않는다. 까닭: `<태그>@<Id>`는 containerd 이미지 저장소에서만 풀리고, 기존 저장소(`overlay2`, `Id`가 설정 다이제스트)에서는 모든 `@<Id>` 꼴과 맨 `sha256:<Id>`가 레지스트리로 가서 실패한다. 핀은 두 저장소에서 확인한 이미지를 가리키고, 그사이 환경 태그가 옮겨 가도 옛 이미지다(Task 1 S1, Bugbot 지적 뒤 측정). 이름이 무작위라 두 창의 빌드가 서로의 핀을 지우지 않는다. 환경 태그가 이미 옮겨 갔으면 핀이 옛 이미지의 마지막 이름이라 지울 때 그 이미지도 지워진다(만든 덧층은 그대로 돌았다. containerd 저장소에서 쟀고 `overlay2`에서는 재지 않았다). 덧층 Dockerfile의 `ARG BASE_IMAGE`는 첫 `FROM` 앞(전역)에 둔다. 단계 뒤의 `ARG`는 `FROM`에서 빈다(Task 1 S1). 정적 `tini`: Debian `tini` `0.19.0-3+b8`의 `/usr/bin/tini-static`, SHA-256 amd64 `80362ed0bcdac1fcfbf6614a205a3e399e0f1ae908cbc326d554771f16a513d4`, arm64 `cfb556e16d88ffa2d1c6d41e2a661e1a52597b279eec234ff5f2002c562c35aa`(Task 1 S2b). `sbuild-path.sh`: `/proc/1/environ`을 읽을 수 있으면 `tr '\0' '\n'`의 출력을 here-document로 받아 셸 내장 명령으로 첫 `PATH=` 줄을 찾고, 비지 않았으면 `PATH`로 내보낸 뒤 쓴 변수를 지운다(Task 1 S2. 이미지의 값을 파일에 쓰지 않는다). 상한 `OVERLAY_BUILD_TIMEOUT_MS = 10 * 60_000` | 설계 5.5 |
| 검사 | `PROBE_SCRIPT`(고정), `probeRunArgs({ name, image, projectId, seccompProfile })`, `parseProbe(code, stdout, pathCount): ProbeResult`. 출력 줄: `musl`, `glibc <주>.<부>`, `libc-unknown`, `missing <이름>`, `hidden <순번>`, `link <순번>`, 끝 줄 `done`. `docker run`의 126·127은 `no-shell`, 125와 그 밖은 `failed`. `GLIBC_MIN = [2, 28]`. 상한 `PROBE_TIMEOUT_MS = 60_000`, 이름 `sbuild-probe-<clone 8>-<6 hex>`(넘으면 `rm -f`). `missing <이름>`의 이름은 아래뿐이고, 이 순서가 `missing` 줄의 순서다(Task 1 S1의 검사 스크립트): `libstdc++`(`libstdc++.so.6`을 `/lib`, `/lib64`, `/usr/lib`, `/usr/lib64`, `/lib/*-linux-gnu*`, `/usr/lib/*-linux-gnu*`, `/usr/local/lib`, `/usr/local/lib64`에서 찾는다), 고정 `PATH`의 `command -v`로 찾는 `sbuild` 스크립트의 `ls`·`cat`·`date`·`tr`·`cut`·`rm`·`mkdir`·`touch`와 편집기 서버 설치 스크립트의 `bash`·`base64`·`flock`·`uname`·`nohup`·`chmod`·`dirname`·`sed`·`mktemp`·`cp`·`mv`·`tar`·`gzip`, 쓰는 꼴(`stat -c %Y /`, `echo ab | grep -oE b`, `sleep 0.2`, `timeout 1 true`, `head -n 1`)로 보는 `stat`·`grep`·`sleep`·`timeout`·`head` | 설계 5.6 |
| 도구 알림 | `LANGUAGE_TOOLS: Record<BuiltinDevImage, readonly ToolCheck[]>`(`languages.ts`), `ToolCheck = { name: string; path?: string }`. 처음 목록: go `go`·`gopls`·`dlv`, python `python3`, rust `cargo`·`sbuild-rust-lldb`(`/usr/local/share/sbuild-rust-lldb`, 값 표시 스크립트), node `node`·`npm`, cpp `clangd`(`/usr/bin/clangd`)·`lldb-dap`(`/usr/local/bin/lldb-dap`), java `java`, csharp `dotnet`. Rust의 `lldb-dap`은 지금 알림(`rustDebugAdapterMissing`)이 맡는다. ID `languageToolsMissing`, 기억은 프로필·언어·빠진 이름 묶음마다 한 번 | 설계 5.8 |
| 판 올림 | Task 3: `sbuild-workspace` 0.3.43 → 0.3.44. `images/`를 바꾸는 Task 4와 Task 8이 각각 `sbuild-ui` 판을 올린다(0.2.8, 0.2.9) | AGENTS.md |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). 스파이크와 실측도 Claude가 한다.
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`). 지적은 코드와 실측으로 확인한 뒤 반영한다.
- **요청자에게 묻는 것:** 설계 5.11의 멈춤 조건에 걸릴 때만이다. 그때는 다른 방법으로 바꾸지 않고 결과와 선택지를 낸다.
- **병합:**
  - 조건은 CI 통과, Grok 검토 반영, Cursor 승인이다. 그다음 AGENTS.md "작업 방식"의 병합 순서를 따른다: `gh pr merge <N> --merge` → 이 브랜치를 기준으로 한 PR의 기준 바꾸기 → `git push origin --delete` → worktree와 브랜치 지우기.
  - 요청자가 후속 작업 PR의 병합을 허락했다(2026-12-18).
  - Approval Agent가 `Risk: high`로 보면 그 PR의 병합 허락을 요청자에게 묻고, 받은 허락을 병합 전에 PR 댓글로 남긴다.
- **순서:** 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10 → 11 → 12. 4와 5는 2·3에 기대지 않지만, 판 올림이 겹치지 않게 차례로 한다.
- **Docker를 쓰는 단계**(Task 1, 4·8의 이미지 계약 시험, 11, 12)는 CLAUDE.md "가상화 자원"을 따른다. 만든 것은 `project=SchrodingerBuild` 라벨이나 `sbuild-` 접두사로 골라 지운다. 환경·덧층 이미지는 `io.sbuild.project=<시험 프로젝트 ID>`로 고르고, 그 BuildKit 기록도 지운다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **결정(설계 10장, 승인):**
  - D1: `dev.target`과 언어인 `devImage`로 고른다. 어떤 실패도 멈추고, 사용자가 "이번만 대상 환경 없이 열기"(알림 단추나 명령)를 고를 때만 그 시작을 대상 없이 연다. 그 선택은 기억하지 않는다.
  - D2: musl을 거부한다.
  - D3: `build.caches`·`writable`은 편집기에서 tmpfs이고, CLI 캐시 볼륨을 붙이지 않는다.
  - D4: 편집기도 환경 이미지와 BuildKit 기록을 만든다.
- **평문(A1, A6):**
  - 빌드 Dockerfile 원문, 빌드 출력, 대상 이름, `dir`·캐시 경로, 파서의 키 경로, 이미지의 `ENV` 값은 출력 창, 로그, 알림, `globalState`, 호스트 파일, 컨테이너 인자·라벨에 넣지 않는다.
  - Dockerfile은 `docker build`의 표준입력으로만 나가고, 검사 경로는 검사 컨테이너의 표준입력으로만 들어간다.
  - 로그에 쓰는 것은 고정 문구, 개수, 코드, 참·거짓뿐이다.
  - 키 사본은 쓴 뒤 `zeroize`한다.
- **컨테이너(G2):**
  - 편집기 컨테이너의 인자는 `runArgs` 하나로만 만든다. 덧층 이미지는 확인한 ID로 띄운다.
  - 검사 컨테이너는 `probeRunArgs` 하나로만 만들고 `--ulimit core=1`과 seccomp 프로필을 붙인다.
  - `sbuild`가 컨테이너에서 부르는 모든 `docker exec`는 `FIXED_EXEC_ENV`와 `/bin/sh`로 돈다.
- **A3:** 편집기와 CLI는 같은 `envImageTag`·`envImageBuildArgs`·`targetFilePath`를 쓴다. 편집기만 그 인자의 `-` 앞에 프록시 빌드 인자를 더한다.
- **판:** 작업 공간 확장 번들 입력(`ext-protocol` 등)을 바꾸면 `sbuild-workspace`를, `images/`를 바꾸면 `sbuild-ui`를 올린다. CI의 `check-ws-bump`가 앞의 것을 검사한다.
- **문서:** 동작을 바꾸는 PR이 `docs/extension.md`, `docs/cli.md`, `docs/operations/plaintext-locations.md`, README 둘(영어 원문과 `README.ko.md`)을 함께 고친다. 문구는 한국어이고 코드·주석은 영어다.
- **작업마다:** Step 4에서 바꾼 꾸러미의 `typecheck`도 돌린다. 각 작업은 혼자 병합돼도 CI(타입 검사, Windows·Linux 시험, 이미지 빌드)가 통과해야 한다.
- **PR 전에:** `pnpm typecheck`, `pnpm build`, 바꾼 꾸러미의 시험, 이미지를 바꾸면 `pnpm images:test`, CLI를 바꾸면 `node scripts/test-linux.mjs`를 돌리고 숫자를 PR 본문에 적는다.

## Review Focus

1. **같은 경로가 `build.caches`와 `build.writable`에 함께 있음:** 사람은 tmpfs 하나만 붙고 컨테이너가 뜨기를 기대한다. Docker는 같은 대상에 두 번 붙이면 시작하지 않는다.
   - → Task 7 `a path in both caches and writable mounts once`
2. **`dev.target`에 대문자나 하이픈으로 시작하는 이름(`API`, `-api`):** 사람은 `dev`가 조용히 버려지는 것이 아니라 대상 설정 오류로 멈추기를 기대한다.
   - → Task 3 `an invalid dev.target name is a dev error with the target declared`
3. **`/bin/sh`가 busybox인 glibc 이미지:** `stat -c`, `timeout`, `sleep 0.2`가 다르게 동작할 수 있다. 사람은 검사가 고정 이름(`missing <이름>`)으로 알리고, 해석이 깨지지 않기를 기대한다.
   - → Task 8 `probe lines from a busybox image map to fixed missing names`(S3의 실제 출력으로)
4. **`sbuild build`가 프록시 없이 이미 만든 환경 태그:** 사람은 편집기가 다시 빌드하지 않고 그 이미지를 쓰기를 기대한다.
   - → Task 8 `an existing env tag is used without docker build`
5. **`LD_LIBRARY_PATH` 끝의 `:` (`/usr/local/lib:`):** 빈 조각은 작업 폴더(`/workspace`, 쓸 수 있음)다. 사람은 이 흔한 실수가 거부되기를 기대한다.
   - → Task 5 `a trailing colon in LD_LIBRARY_PATH is rejected`

## File Structure

| 경로 | 책임 | 작업 |
|---|---|---|
| `docs/superpowers/reports/<측정일>-m13-spikes.md`(새) | 스파이크 결과 | 1 |
| `packages/targets/`(새: `package.json`, `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `src/{rules,glob,config-error,targets,env-image,index}.ts`, `test/`) | 공유 파서·규칙·태그 | 2 |
| `packages/cli/src/*`(가져오는 곳), `packages/cli/tsconfig.json`, `vitest.config.ts`, `package.json`, `test/helper-bundle.test.ts`(새) | CLI가 공유 꾸러미를 씀 | 2 |
| `packages/ext-protocol/src/project-config.ts`, `test/project-config.test.ts`, `packages/ext-workspace/package.json`(판) | `dev.target` | 3 |
| `packages/ext-ui/src/container.ts`·`docker.ts`, `images/common/sbuild-watch`, `images/test-images.mjs`, `test/container.test.ts`, `test/docker-exec.test.ts`(새), `packages/ext-ui/package.json`(판) | 고정 실행 환경 | 4 |
| `packages/ext-ui/src/container.ts`(`ImageFacts`, `loaderEnvVerdict`, `editorWritablePaths`), `local-window.ts`(바꾼 이미지 호출), `test/container.test.ts` | 이미지 판정 | 5 |
| `packages/ext-ui/src/project-config-host.ts`, `test/project-config-host.test.ts` | 설정과 Dockerfile 읽기 | 6 |
| `packages/ext-ui/src/dev-target.ts`(새), `target-image.ts`(새, tmpfs), `dev-target-notices.ts`(새), `prompt-ids.ts`, `container.ts`(`runArgs`), `test/dev-target.test.ts`(새), `test/target-image.test.ts`(새) | 시작 계획, tmpfs, 문구 | 7 |
| `images/dev-target/Dockerfile`·`sbuild-path.sh`(새), `packages/ext-ui/src/target-image.ts`, `docker.ts`(`dockerQuiet`, 빌드·검사), `images/test-images.mjs`, `test/target-image.test.ts` | 환경 이미지, 덧층, 검사 | 8 |
| `packages/ext-ui/src/local-window.ts`, `extension.ts`, `package.json`(명령), `docs/extension.md`, `docs/cli.md`, `docs/operations/plaintext-locations.md`, `README.md`, `README.ko.md`, `AGENTS.md` | 흐름과 문서 | 9 |
| `packages/ext-ui/src/languages.ts`, `extension-bundles.ts`, `container-window.ts`, `prompt-ids.ts`, `test/extension-bundles.test.ts` | 도구 알림 | 10 |
| `scripts/e2e/m13.mjs`·`m13.test.mjs`(새), `scripts/e2e/fixtures/m13/`(새), `scripts/e2e/README.md` | 실측 하네스 | 11 |
| `docs/superpowers/reports/<측정일>-m13-e2e.md`(새), 설계, 로드맵, M3-B 설계 | 실측과 마무리 | 12 |

---

### Task 1: 스파이크 S1–S4와 보고서

근거: 설계 7.1, 5.11. 버리는 코드다. 스파이크 코드와 Dockerfile은 세션의 scratchpad에 두고 커밋하지 않는다. 커밋하는 것은 보고서, 이 계획의 "계획에서 정한 값", 설계 7.1 끝의 `**[M13 스파이크]**` 문단뿐이다.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m13-spikes.md`
- Modify: 이 계획의 "계획에서 정한 값"(덧층의 `baseRef`, 검사 도구 목록, `sbuild-path.sh`, 정적 `tini`의 꾸러미 판과 체크섬), 설계 7.1

**Interfaces:**
- Produces: `baseRef`의 꼴(Task 8), `PROBE_SCRIPT`가 볼 도구와 편집기 서버 요구(Task 8), `sbuild-path.sh`의 꼴(Task 8), S3의 실제 출력(Task 8 시험), S4 결과(설계 5.11)

- [ ] **Step 1: S1 편집기 붙기.** scratchpad에 설계 5.5의 덧층 Dockerfile을 손으로 쓴다. glibc 베이스 넷(`debian:trixie-slim`, `ubuntu:24.04`, `golang:1.24-bookworm`, `rust:1.88-bookworm`에 `ENV CARGO_HOME=/cache/cargo`) 위에 얹고, 지금 `runArgs`와 같은 인자로 띄운다(라벨 `project=SchrodingerBuild`).
  - Cursor 3.31.15와 VS Code 1.150.0을 격리 프로필로 붙인다(`scripts/e2e/m3b.mjs prepare`의 프로필). 편집기 서버 설치, `sbuild-workspace` 활성화, 언어 묶음 설치를 본다.
  - 붙지 못하면 무엇이 없어서인지(`tar`, `bash`, `libstdc++`, `ca-certificates` 등) 찾는다.
  - `docker image inspect`의 `Id`를 덧층 `FROM`(빌드 인자)에 쓸 수 있는지 본다. 안 되면 설정 다이제스트(`docker image inspect --format '{{.Config.Image}}'`나 `docker save`의 설정 이름)로 태그를 정하고 만든 뒤 부모를 확인하는 방법을 정한다.
  - 멈춤(설계 5.11): 검사를 통과할 glibc 덧층에 한 편집기라도 붙지 못하고 그 까닭을 검사 항목으로 옮길 수 없다. 또는 사용자 이미지 안의 `RUN` 없이는 감시·`tini`·폴더를 얹을 수 없다.
- [ ] **Step 2: S2 로그인 셸 `PATH`.** Debian·Ubuntu 덧층에서 `sbuild-path.sh` 후보(PID 1의 `/proc/1/environ`에서 `PATH`를 읽어 되살림)로 `bash -lc 'command -v cargo'`가 찾아지는지, 편집기 확장 호스트의 `PATH`에 그 폴더가 있는지 본다. 멈춤: 호스트에 이미지 값을 쓰지 않고는 되살릴 수 없다.
- [ ] **Step 2b: 정적 `tini`의 값.** 덧층 첫 단계의 다이제스트(`debian:trixie-slim@sha256:8aa5…`)에서 `tini` 꾸러미의 판과 `/usr/bin/tini-static`의 SHA-256을 amd64와 arm64(`--platform linux/arm64`)에서 잰다. Task 8이 이 값을 덧층 Dockerfile에 넣는다.
- [ ] **Step 3: S3 libc 판별.** 검사 스크립트 초안을 Alpine 예제 다섯, glibc 베이스 넷, `busybox:glibc`, `gcr.io/distroless/static`에서 돌리고 출력과 종료 코드를 그대로 적는다. Task 8의 해석 시험이 이 출력을 쓴다.
- [ ] **Step 4: S4 프록시와 태그.** `sbuild.containerProxy`와 같은 프록시 빌드 인자로 만든 환경 태그를 CLI `sbuild build`가 다시 쓰는지("환경 이미지를 만듭니다"가 나오지 않음) 본다. `ARG HTTP_PROXY`를 선언한 Dockerfile에서 그 값이 `docker history`, 설정, 캐시 중 어디에 들어가는지, 태그 재사용이 되는지 본다. 멈춤: CLI가 그 태그를 다시 쓰지 않는다.
- [ ] **Step 5: 보고서와 값.** 보고서(조건, 결과, 멈춤 조건 판단, 정리)를 쓰고 "계획에서 정한 값"과 설계 7.1을 고친다. 만든 컨테이너, 이미지, BuildKit 기록, 격리 프로필을 지운다(`m3b.mjs cleanup`).
- [ ] **Step 6: 커밋과 PR.** `docs(report): M13 Task 1 스파이크 S1–S4`.

---

### Task 2: 공유 꾸러미 `@sbuild/targets`

근거: 설계 5.1, 5.2 "고른 대상만 검사한다", 5.4. CLI의 동작은 바뀌지 않는다.

**Files:**
- Create: `packages/targets/{package.json,tsconfig.json,tsconfig.build.json,vitest.config.ts}`, `packages/targets/src/{env-image,index}.ts`, `packages/targets/test/{env-image,target-one,name-rule}.test.ts`
- Move (`git mv`): `packages/cli/src/{rules,glob,config-error,targets}.ts` → `packages/targets/src/`, `packages/cli/test/{targets,glob}.test.ts` → `packages/targets/test/`
- Modify: `packages/cli/src/{args,build-command,docker-args,images,main,messages,run-command,test-command}.ts`, `packages/cli/src/helper/{frame,payload,reports,seal}.ts`, `packages/cli/{package.json,tsconfig.json,vitest.config.ts}`, `packages/cli/test/{images,docker-args}.test.ts`(옮긴 시험 빼기), `packages/ext-ui/{package.json,tsconfig.json,vitest.config.ts}`, `pnpm-lock.yaml`
- Create: `packages/cli/test/helper-bundle.test.ts`, `packages/ext-workspace/test/bundle-inputs.test.ts`

**Interfaces:**
- Produces(`@sbuild/targets`): 옮긴 것 그대로(`parseTargets`, `selectTarget`, `Target`, `BuildSection`, `TargetsConfigError`, `TargetSelectError`, `TARGET_NAME`, `LIMITS`, `isMountPath`, `compileGlob`, `validateGlob` 등), 그리고
  - `parseTarget(text: string, name: string): Target`
  - `targetFilePath(target: Pick<Target, 'dir'>, rel: string): string`
  - `envImageTag(projectId: string, dockerfile: string): string`, `envImageBuildArgs(tag: string, projectId: string): string[]`
- Produces(`@sbuild/targets/rules`, `@sbuild/targets/glob`): 각 모듈 그대로.

- [ ] **Step 1: 실패하는 시험.**
  - `target-one.test.ts`:
    - `parseTarget checks only the chosen target`: 대상 `api`(올바름)와 `web`(`build.network: maybe`, 모르는 키 `build.future`)이 있는 파일 → `parseTarget(text, 'api')`가 `parseTargets`의 `api`와 같다(`toEqual`).
    - `parseTarget refuses an unknown key inside the chosen target`: `api.build.future` → `TargetsConfigError`, `item`이 `targets.api.build.future`, 문제가 `unknown key`(옮긴 `targets.test.ts`의 모르는 키 시험과 같은 꼴).
    - `parseTarget names no target when the name is missing`: `parseTarget(text, 'nope')` → `TargetSelectError`, `kind === 'unknown'`, `names`가 `[]`.
    - `parseTarget without targets`: `targets`가 없음 → `TargetsConfigError('targets', 'missing')`. `targets: []` → `item === 'targets'`.
    - `targetFilePath joins dir`: `('', 'build.Dockerfile') → 'build.Dockerfile'`, `('services/api', 'build.Dockerfile') → 'services/api/build.Dockerfile'`.
  - `env-image.test.ts`: CLI의 `envImageTag`·`envImageBuildArgs` 시험을 옮기고 하나를 더한다. `the tag hashes the decoded text`: BOM과 CRLF가 든 같은 바이트를 `Buffer.toString('utf8')`로 푼 문자열 둘이 같은 태그다.
  - `name-rule.test.ts`: `the editor's dev.target rule is the target name rule`. `DEV_TARGET_NAME.source === TARGET_NAME.source`(Task 3 전에는 이 시험만 실패한다. Task 3이 통과시킨다. 이 작업에서는 `it.todo`로 두고 Task 3이 바꾼다).
  - `packages/ext-workspace/test/bundle-inputs.test.ts`(새): `the workspace bundle never carries the targets package`. esbuild를 `src/extension.ts`에 `metafile: true, write: false`로 돌려(`vscode`는 외부) `metafile.inputs`의 어떤 경로도 `targets`를 경로 조각으로 갖지 않는다(`/(^|[\\/])targets[\\/]/`로 본다. esbuild는 입력을 꾸러미 폴더에서의 상대 경로(`../targets/src/…`, `node_modules/@sbuild/targets/…`)로 적는다). `ext-protocol`이 나중에 파서를 가져오면 실패한다(설계 5.1).
  - `packages/cli/test/helper-bundle.test.ts`: `the helper bundle carries no YAML parser`. esbuild를 `src/helper/entry.ts`에 `bundle: true, write: false, metafile: true`로 돌린다(`tsconfig`는 CLI의 것). `metafile.inputs`의 어떤 경로에도 `/yaml/`, `ext-protocol`, `targets/src/targets.ts`가 없다.
- [ ] **Step 2: 실행해 실패를 본다.** 꾸러미를 만들기 전이므로 `pnpm --filter @sbuild/cli test test/helper-bundle.test.ts`만 돌린다. 지금 도우미는 `../rules.js`를 가져오므로 통과한다. 이것을 기준선으로 적어 두고, 옮긴 뒤에도 통과해야 한다.
- [ ] **Step 3: 구현.**
  - `git mv`로 네 파일과 두 시험을 옮긴다. `targets.ts`의 대상 하나 검사를 `parseTargetEntry(name, value)`로 뽑아 `parseTargets`와 `parseTarget`이 나눠 쓴다.
  - `env-image.ts`에 태그와 인자를 옮기고(`sha12`, UUID·태그 검사), CLI의 `images.ts`·`docker-args.ts`는 거기서 가져온다.
  - CLI의 가져오기를 바꾼다. 도우미 파일은 `@sbuild/targets/rules`·`@sbuild/targets/glob`만 쓴다. `build-command.ts`·`test-command.ts`의 `inDir`는 `targetFilePath`로 바꾼다.
  - 꾸러미 설정은 `ext-protocol`을 본뜬다. 의존성은 `@sbuild/crypto`, `@sbuild/ext-protocol`(`workspace:*`). `cli`(devDependencies)와 `ext-ui`(dependencies)에 `@sbuild/targets: workspace:*`를 더하고, `tsconfig`·`vitest` 별칭은 "계획에서 정한 값"대로다. `pnpm install`로 잠금 파일을 고친다.
- [ ] **Step 4: 통과를 본다.** `pnpm --filter @sbuild/targets test`, `pnpm --filter @sbuild/cli test`, `pnpm --filter sbuild-workspace test test/bundle-inputs.test.ts`, `pnpm --filter @sbuild/targets typecheck`, `pnpm --filter @sbuild/cli typecheck`, `pnpm --filter sbuild-ui typecheck`, `pnpm --filter @sbuild/cli build`(도우미 번들), `docker build -f docker/server.Dockerfile -t sbuild-server:check .`(잠금 파일을 바꿨다), `node scripts/test-linux.mjs`. 옮긴 시험의 개수가 옮기기 전과 같다.
- [ ] **Step 5: 커밋과 PR.** `refactor(targets): M13 Task 2 targets 파서와 환경 이미지 태그를 공유 꾸러미로`. AGENTS.md 구조 문단과 README "Repository layout"(영어·한국어)에 새 꾸러미 한 줄을 더한다.

---

### Task 3: `ext-protocol`의 `dev.target`

근거: 설계 5.2.

**Files:**
- Modify: `packages/ext-protocol/src/project-config.ts`, `packages/ext-workspace/package.json`(0.3.44), `packages/targets/test/name-rule.test.ts`(`todo` → 시험)
- Test: `packages/ext-protocol/test/project-config.test.ts`, `packages/ext-ui/test/project-config-host.test.ts`(기대값에 새 칸)

**Interfaces:**
- Produces: `DEV_TARGET_NAME`, `DevConfig.target?: string`, `DevConfigField`의 `'dev.target'`, `ProjectConfig.devTargetDeclared: boolean`, `ProjectConfigError.devTargetDeclared: boolean`(생성자 두 번째 인자, 기본 `false`). `ProjectConfig.dev`의 주석을 "올바르거나, 틀린 것이 `dev.target`뿐일 때 있다"로 고친다.

- [ ] **Step 1: 실패하는 시험.**
  - `dev.target is read with dev`: `dev: { target: api, memory: 4g }` → `config.dev`가 `{ target: 'api', memoryBytes: 4 GiB, caches: [] }`, `devTargetDeclared === true`.
  - `an invalid dev.target name is a dev error with the target declared`: `dev: { target: <값>, memory: 4g, caches: [pip] }`에서 `target`이 `API`, `-api`, `a`×33, `1`(수), `[api]`일 때 `devError === 'dev.target'`, `devTargetDeclared === true`. `dev`는 `target` 없이 남는다(`{ memoryBytes: 4 GiB, caches: ['pip'] }`): 설계 5.2의 "`dev`의 다른 값은 올바를 때만 쓴다". `dev.target` 밖의 `dev` 오류는 지금처럼 `dev`를 통째로 버린다.
  - `other dev errors keep the target declared`: `dev: { target: api, memory: lots }` → `devError === 'dev.memory'`, `devTargetDeclared === true`. `dev: { target: api, trget: x }` → `devError === 'dev'`, `devTargetDeclared === true`.
  - `no target, no declaration`: `dev: { trget: api }` → `devError === 'dev'`, `devTargetDeclared === false`. `dev: [target]` → `devError === 'dev'`, `false`. `dev`가 없음 → `false`.
  - `file-level errors carry the declaration only after the root was read`: `devImage: 'Bad Ref'`와 `dev: { target: api }` → `ProjectConfigError`, `field === 'devImage'`, `devTargetDeclared === true`. `ignoredVault: { exclude: 3 }`와 `dev: { target: api }` → `field === 'ignoredVault.exclude'`, `true`. `ignoredVault: []`와 같은 `dev` → `field === 'ignoredVault'`, `true`. `dev`가 없으면 셋 다 `false`. 깨진 YAML(`dev: { target: api` 닫히지 않음), 뿌리가 목록, 64 KiB 초과는 `devTargetDeclared === false`.
  - `name-rule.test.ts`의 `todo`를 시험으로 바꾼다.
  - 객체 전체를 견주는 지금 시험(`packages/ext-protocol/test/project-config.test.ts:22`, `:88`, `:128`, `packages/ext-ui/test/project-config-host.test.ts:54–67`)에 `devTargetDeclared: false`를 더한다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter @sbuild/ext-protocol test test/project-config.test.ts` → FAIL.
- [ ] **Step 3: 구현.** `DEV_KEYS`에 `target`을 더한다. `parseProjectConfig`는 뿌리를 읽은 뒤 `dev`가 매핑이고 `target` 키를 가졌는지를 먼저 보고, 그 뒤 뿌리를 읽은 다음에 나는 모든 `ProjectConfigError`(`devImage`, `ignoredVault`, `ignoredVault.exclude`)에 그 값을 실어 다시 던진다. 뿌리 처리 전체를 한 `try`로 감싸서, 나중에 더한 필드도 빠지지 않게 한다.
- [ ] **Step 4: 통과를 본다.** `pnpm --filter @sbuild/ext-protocol test`, `pnpm --filter @sbuild/targets test test/name-rule.test.ts`, `pnpm --filter sbuild-ui test test/project-config-host.test.ts` → PASS. `pnpm --filter @sbuild/ext-protocol typecheck`, `pnpm --filter sbuild-workspace test`, `pnpm --filter sbuild-ui typecheck`. `node scripts/check-ws-bump.mjs origin/master` → ok.
- [ ] **Step 5: 커밋과 PR.** `feat(ext-protocol): M13 Task 3 dev.target 설정`.

---

### Task 4: 고정 실행 환경

근거: 설계 5.6 "고정 `PATH`", G2, A7. 기본 이미지와 바꾼 이미지에도 걸린다.

**Files:**
- Modify: `packages/ext-ui/src/container.ts`(`FIXED_PATH`, `FIXED_EXEC_ENV`), `packages/ext-ui/src/docker.ts`(`execScript`, `execArgs`, `containerLiveness`), `images/common/sbuild-watch`, `images/test-images.mjs`, `packages/ext-ui/package.json`(0.2.8), `docs/extension.md`(컨테이너 실행 조건 표)
- Test: `packages/ext-ui/test/docker-exec.test.ts`(새), `packages/ext-ui/test/container.test.ts`

**Interfaces:**
- Produces: `FIXED_PATH`, `FIXED_EXEC_ENV`(`container.ts`), `execScriptArgs(name: string, script: string): string[]`, `execArgsArgs(name: string, args: readonly string[]): string[]`, `livenessExecArgs(name: string): string[]`(`docker.ts`, 내보냄)

- [ ] **Step 1: 실패하는 시험.**
  - `docker-exec.test.ts`:
    - `exec scripts run /bin/sh with the fixed environment`: `execScriptArgs('c1', 'echo')`가 `['exec', '-i', ...FIXED_EXEC_ENV, 'c1', '/bin/sh', '-c', 'echo']`다.
    - `exec args get the fixed environment`: `execArgsArgs('c1', ['timeout', '5', 'x'])`가 `['exec', ...FIXED_EXEC_ENV, 'c1', 'timeout', '5', 'x']`다. `livenessExecArgs('c1')`의 셸은 `/bin/sh`다.
    - `the fixed environment clears the loader`: `FIXED_EXEC_ENV`에 `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, `LD_PRELOAD=`, `LD_LIBRARY_PATH=`, `LD_AUDIT=`, `GCONV_PATH=`가 각각 `-e` 뒤에 있다.
  - `container.test.ts`: `sbuild-watch sets the fixed environment first`. `images/common/sbuild-watch`의 첫 줄은 `#!/bin/sh`다. `set -eu` 다음의 첫 명령이 `PATH=<FIXED_PATH>`와 `export PATH`이고, 그다음이 `unset LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT GCONV_PATH`다. 같은 `FIXED_PATH` 문자열을 시험이 파일에서 찾는다.
  - `images/test-images.mjs`: `checkFixedEnvironment(lang)`. 기본 이미지 하나(`python`)에서 `-e PATH=/tmp/evil:/usr/local/sbin:…`과 `-e LD_LIBRARY_PATH=/usr/local/lib`로 컨테이너를 띄운다. 그 안에 `/tmp/evil/grep`(항상 아무것도 출력하지 않음)과 `/tmp/evil/stat`(항상 `0`)를 심는다. 정리 스크립트는 전달 소켓을 이름이 아니라 프로세스의 환경(`SSH_AUTH_SOCK`)으로 찾으므로, `/tmp/sbuild-agent.sock`에 링크를 두고(`ln -s /nonexistent /tmp/sbuild-agent.sock`. 스크립트는 그 값이 가리키는 소켓과 링크를 모두 지운다(`[ -S "$v" ] || [ -L "$v" ]`). 덧층 픽스처에는 `python3`가 없으므로 소켓을 만들지 않는다) `docker exec -d -e SSH_AUTH_SOCK=/tmp/sbuild-agent.sock <컨테이너> sleep 300`으로 그 값을 가진 프로세스를 둔다. 심는 데 쓰는 `ln`과 `sleep`은 coreutils라 Task 8의 덧층 픽스처(Debian 바탕)에도 있다. 그다음 확인한다.
    - `HOST_FORWARD_CLEANUP_SCRIPT`를 고정 환경으로 돌리면 `removed ≥ 1`, `left = 0`이고 `/tmp/sbuild-agent.sock`이 없다. 심은 `grep`이 쓰이면 `socks()`가 아무것도 찾지 못해 소켓이 남으므로, 이것이 고정 `PATH`를 본다.
    - `LIVENESS_SCRIPT`의 두 번째 줄이 `0`이 아니다.
    - 고정 환경의 `/bin/sh -c 'echo "[$LD_LIBRARY_PATH][$GCONV_PATH]"'`가 `[][]`다.
    - 감시가 시한에 컨테이너를 끝낸다(`checkWatchStops`와 같은 기준).
    - 쓸 수 있는 곳을 가리키는 `LD_LIBRARY_PATH`로 라이브러리를 심는 경우는 이미지 판정(Task 5)이 띄우기 전에 거부하므로 여기서 재지 않는다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/docker-exec.test.ts test/container.test.ts` → FAIL.
- [ ] **Step 3: 구현.** `docker.ts`의 세 곳이 인자 함수를 쓰게 한다. `sbuild-watch` 머리에 두 줄을 더한다. `test-images.mjs`에 검사를 더하고, 정리 스크립트는 `container.ts`에서 읽는다(지금 `run-flags.json`을 읽는 방식처럼 `packages/ext-ui/src/`의 값을 재사용하거나, 같은 문자열을 시험에 둔다. 후자면 `container.test.ts`가 두 값이 같은지 본다).
- [ ] **Step 4: 통과를 본다.** 같은 시험 → PASS. `pnpm --filter sbuild-ui typecheck`, `pnpm images:test`(모든 언어, 새 검사 포함) → 실패 0.
- [ ] **Step 5: 커밋과 PR.** `feat(ext-ui): M13 Task 4 sbuild의 컨테이너 명령을 고정 PATH와 빈 로더 변수로`.

---

### Task 5: 이미지 판정: `ONBUILD`, 로더 변수

근거: 설계 5.5 "`ONBUILD`", 5.6 "감시 자신의 로더", L18. 바꾼 이미지의 판정도 이 작업에서 바뀐다.

**Files:**
- Modify: `packages/ext-ui/src/container.ts`(`ImageFacts`, `parseImageFacts`, `customImageVerdict`, 새 `loaderEnvVerdict`, `editorWritablePaths`), `packages/ext-ui/src/local-window.ts`(바꾼 이미지의 `customImageVerdict` 호출에 쓸 수 있는 곳 목록), `docs/extension.md`(바꾼 이미지 절)
- Test: `packages/ext-ui/test/container.test.ts`

**Interfaces:**
- Produces:
  - `ImageFacts.onBuild: number`, `ImageFacts.loader: { preload?: string; audit?: string; gconv?: string; libraryPath?: string }`
  - `editorWritablePaths(p: { devCaches: readonly DevCacheName[]; targetTmpfs: readonly string[] }): string[]`
  - `loaderEnvVerdict(loader: ImageFacts['loader'], writable: readonly string[]): 'ok' | 'rejected'`
  - `customImageVerdict(f: ImageFacts | undefined, writable: readonly string[]): 'ok' | 'rejected'`

- [ ] **Step 1: 실패하는 시험.**
  - `image facts read OnBuild and the loader variables`: `Config.OnBuild: ['RUN x']`이면 `onBuild === 1`, 없거나 `null`이면 `0`. `Config.Env`에 `LD_PRELOAD=/x`가 두 번 있으면 마지막 값이다. 목록이 아닌 `OnBuild`는 `undefined`(형식 오류)다.
  - `loader verdict`. 쓸 수 있는 곳은 `editorWritablePaths({ devCaches: ['pip'], targetTmpfs: ['/cache/deps'] })`로 만든다.
    - 거부: `preload: '/usr/lib/x.so'`(값이 있음), `audit: 'a'`, `gconv: '/usr/lib/gconv'`, `libraryPath`가 `/root/lib`, `/usr/../root/lib`, `/usr/lib/./../../workspace`, `/workspace`, `/cache/deps/lib`, `devCacheTarget('pip')` 아래, `lib`(상대), `/usr/local/lib::/usr/lib`, `:/usr/lib`.
    - `a trailing colon in LD_LIBRARY_PATH is rejected`: `/usr/local/lib:`은 거부한다.
    - 통과: 모두 없음, `preload: ''`, `gconv: ''`, `libraryPath: '/usr/local/lib:/opt/x/lib'`, `libraryPath: '/rootfs/lib'`(`/root`의 아래가 아니다), `/usr/lib/../local/lib`(접으면 `/usr/local/lib`).
  - `custom image verdict needs a clean loader`: 지금의 통과 사실에 `loader: { libraryPath: '/root/lib' }` → `rejected`. `onBuild`는 바꾼 이미지에서 보지 않는다(부모의 `ONBUILD`는 그 이미지를 만들 때 이미 돌았다).
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/container.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 경로 비교는 조각 단위다(`/root`는 `/rootfs`의 위가 아니다). `local-window.ts`의 바꾼 이미지 판정은 `editorWritablePaths({ devCaches: caches, targetTmpfs: [] })`를 넘긴다. 거부 문구 `customImageRejected`에 "편집기 컨테이너에서 쓸 수 있는 곳을 가리키는 로더 변수(LD_PRELOAD, LD_AUDIT, GCONV_PATH, LD_LIBRARY_PATH)"를 더한다. 로그는 지금처럼 `custom image rejected`뿐이다.
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS. `pnpm --filter sbuild-ui typecheck`.
- [ ] **Step 5: 커밋과 PR.** `feat(ext-ui): M13 Task 5 이미지의 ONBUILD와 로더 변수 판정`.

---

### Task 6: 설정과 Dockerfile 읽기

근거: 설계 5.2 "파일 단위 오류", 5.3의 1·2, L12, A1.

**Files:**
- Modify: `packages/ext-ui/src/project-config-host.ts`
- Test: `packages/ext-ui/test/project-config-host.test.ts`

**Interfaces:**
- Consumes: `parseTarget`, `targetFilePath`(Task 2), `ProjectConfig.devTargetDeclared`, `ProjectConfigError.devTargetDeclared`(Task 3)
- Produces: `HostConfigRead`, `TargetRead`("계획에서 정한 값"), `readProjectConfigFile(p: { …지금의 칸; withTarget?: boolean })`(기본 `true`), `MAX_TARGET_DOCKERFILE_BYTES`

- [ ] **Step 1: 실패하는 시험.** 지금 시험의 암호화 픽스처(실제 `@sbuild/crypto`)로 다음을 본다.
  - `a target is read with its Dockerfile`: `dev.target: api`, `targets.api.dir: services/api`, 그 아래 `build.Dockerfile` → `target.kind === 'ok'`, `target.dockerfile`이 원문, `target.target.name === 'api'`.
  - `the Dockerfile path follows dir`: `dir`이 빈 대상은 루트의 파일을 읽는다.
  - `a bad target is configInvalid`: 고른 대상의 키 오류, 없는 대상, `targets`가 없음 → `configInvalid`.
  - `a missing or broken Dockerfile is dockerfileUnreadable`: 없음, 다른 프로젝트 ID, 변조, 1 MiB 초과, 링크(Windows가 아니면) → `dockerfileUnreadable`.
  - `withTarget false reads no Dockerfile`: `withTarget: false` → `target`이 없다. `fs.open`이 설정 파일에만 불린다.
  - `invalid carries the declaration`: `devImage: 'Bad Ref'`와 `dev.target` → `{ kind: 'invalid', field: 'devImage', devTargetDeclared: true }`. 깨진 YAML → `devTargetDeclared: false`.
  - `no dev.target, no target read`: 지금의 성공 시험에 `target`이 없다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/project-config-host.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 지금의 읽기(`lstat` → `O_NOFOLLOW` 열기 → 크기 → 머리말 → 키 → 풀기)를 `readSealed(relPath, maxBytes)`로 뽑아 두 파일이 나눠 쓴다. 설정 원문으로 `parseTarget`을 돌리고, 풀어 낸 평문 버퍼는 `fill(0)`한다. 오류는 종류만 돌려주고 메시지·키 경로를 싣지 않는다.
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS. `pnpm --filter sbuild-ui typecheck`.
- [ ] **Step 5: 커밋과 PR.** `feat(ext-ui): M13 Task 6 dev.target 대상과 빌드 Dockerfile 읽기`.

---

### Task 7: 시작 계획, tmpfs 계획, 문구

근거: 설계 5.2, 5.3의 7·8, 5.7, 5.9, L12.

**Files:**
- Create: `packages/ext-ui/src/dev-target.ts`, `packages/ext-ui/src/target-image.ts`(tmpfs 부분), `packages/ext-ui/src/dev-target-notices.ts`
- Modify: `packages/ext-ui/src/prompt-ids.ts`(ID, 단추), `packages/ext-ui/src/dev-queue.ts`(`BUILTIN_DEFAULTS`: 새 단추 ID마다 `dismiss`. 하네스가 "대상 없이 열기"를 저절로 누르지 않게 한다. 형이 `Record<ButtonPromptId, string>`이라 빠지면 타입 검사가 실패한다), `packages/ext-ui/src/container.ts`(`runArgs`의 `targetTmpfs`)
- Test: `packages/ext-ui/test/dev-target.test.ts`, `packages/ext-ui/test/target-image.test.ts`, `packages/ext-ui/test/container.test.ts`

**Interfaces:**
- Consumes: `HostConfigRead`(Task 6), `chooseDevImage`, `isMountPath`(`@sbuild/targets/rules`)
- Produces:
  ```ts
  type StartConfig = { config: ProjectConfig | undefined; target?: { lang: BuiltinDevImage; target: Target; dockerfile: string } };
  type DevTargetStopId = 'devTargetConfigInvalid' | 'devTargetNeedsLanguage' | 'devTargetDockerfileUnreadable';
  type StartPlan =
    | { kind: 'go'; start: StartConfig; notices: Array<'projectConfigUnknownKeys' | 'projectConfigDevInvalid' | 'projectConfigInvalid'> }
    | { kind: 'stop'; id: DevTargetStopId | 'projectConfigUnreadable' | 'projectConfigInvalid'; fallback: StartConfig };
  function planStart(read: HostConfigRead, opts: { skipTarget: boolean }): StartPlan;
  function planTargetTmpfs(p: { caches: readonly string[]; writable: readonly string[]; devCaches: readonly DevCacheName[] }):
    { kind: 'ok'; tmpfs: string[] } | { kind: 'clash'; at: string };
  function devTargetStopText(id: MessageId, p?: { at?: string; codes?: readonly string[]; proxy?: boolean; field?: string }): string;
  ```
  `read.kind === 'none'`이면 파일이 없는 것이다(키 요청 실패는 흐름이 먼저 멈춘다). `fallback`은 "`dev.target`이 없는 것처럼"의 시작 설정이다: `config`에서 `dev.target`을 뺀 것(그 밖의 `dev` 값이 올바를 때만 남김). 파일을 쓸 수 없으면 `config: undefined`다. `skipTarget`이 참이면 `read.target`을 보지 않는다(명령은 `withTarget: false`로 읽어 `target`이 없다). `dev.target`이 선언된 모든 경우가, 올바른 대상까지, `go`이고 `start`는 `fallback`이다. `skipTarget`이 거짓인데 `config.dev.target`이 있고 `read.target`이 없으면 `devTargetDockerfileUnreadable`로 멈춘다(닫힌 쪽).

- [ ] **Step 1: 실패하는 시험.**
  - `dev-target.test.ts`:
    - `no dev.target goes as today`: `none` → `go`, `config: undefined`. `devError`만(`devTargetDeclared: false`) → `go`, `notices`에 `projectConfigDevInvalid`, `config.dev`가 없음. 필드 단위 `invalid`(`devImage`, `devTargetDeclared: false`) → `go`, `config: undefined`, `notices`에 `projectConfigInvalid`.
    - `an unreadable file stops with defaults as the way out`: `unreadable` → `stop`, `id: 'projectConfigUnreadable'`, `fallback.config === undefined`. `invalid`의 `yaml`·`root`·`size` → `stop`, `projectConfigInvalid`.
    - `a declared target stops on any config error`: `devError: 'dev.memory'` + `devTargetDeclared` → `stop`, `devTargetConfigInvalid`, `fallback.config.dev`가 없음. `devError: 'dev.target'`(그래서 `dev`가 `target` 없이 남음) → 같은 멈춤, `fallback.config.dev`가 `memory`·`caches`를 지킨다. `invalid`(`devImage`) + `devTargetDeclared` → `stop`, `devTargetConfigInvalid`, `fallback.config === undefined`.
    - `the target needs a language`: `devImage`가 이미지 참조 → `stop`, `devTargetNeedsLanguage`, `fallback.config.devImage`가 그 참조. `devImage`가 없음 → 같은 ID, `fallback.config.devImage`가 없음(그래서 흐름이 git 설정이나 고르기 창으로 간다).
    - `target read results map to stops`: `configInvalid` → `devTargetConfigInvalid`, `dockerfileUnreadable` → `devTargetDockerfileUnreadable`.
    - `a good target goes with its language`: `devImage: cpp`, `target.kind: 'ok'` → `go`, `start.target.lang === 'cpp'`, `start.config.dev.target`이 없음, `memory`·`caches`는 남음.
    - `skipTarget uses the fallback without stopping`: 위의 대상 멈춤 넷이 `skipTarget: true`면 `go`이고 `start`가 그 `fallback`이다. 올바른 대상을 `withTarget: false`로 읽은 것(`ok`, `config.dev.target: 'api'`, `devImage: cpp`, `target` 없음)도 `go`이고 `start.target`과 `start.config.dev.target`이 없다. `projectConfigUnreadable`·`projectConfigInvalid`(뿌리)는 `skipTarget`이어도 `stop`이다.
    - `a declared target without its read fails closed`: `skipTarget: false`, `ok`, `config.dev.target: 'api'`, `devImage: cpp`, `target` 없음 → `stop`, `devTargetDockerfileUnreadable`.
    - `the fallback is not remembered`: `planStart`는 순수 함수다. 같은 `read`로 `skipTarget: false`를 다시 부르면 다시 `stop`이다.
  - `target-image.test.ts`(tmpfs):
    - `editor mounts and system folders clash, above or below`: 각 편집기 경로(`/workspace`, `/repo`, `/drafts`, `/ignored`, `/outbox`, `/import`, `/run/sbuild`, `/root/.cursor-server`, `/root/.vscode-server`)와 시스템 폴더(`/bin`, `/sbin`, `/lib`, `/lib32`, `/lib64`, `/libx32`, `/usr`, `/etc`, `/proc`, `/sys`, `/dev`, `/run`, `/boot`)에 대해: 같은 경로, 그 아래(`/usr/local/cargo`), `/root/.vscode-server`의 위인 `/root/.cache`는 아님, `/root`의 아래인 `/root/.vscode-server/x`는 겹침. 결과는 `{ kind: 'clash', at: 'build.caches[0]' }`, `writable`이면 `build.writable[0]`이다.
    - `a dev.caches path clashes before the /root skip`: `devCaches: ['go-modules']`와 `caches: [devCacheTarget('go-modules')]` → `clash`. 그 조상(`/root/go`)과 자손(`<경로>/x`)도 `clash`다. `isMountPath`가 받는 경로만 오지만(`/`, `/root`, `/tmp`는 파서가 거부), 함수는 그런 입력에도 `clash`를 돌려준다.
    - `paths under /root or /tmp that do not clash are skipped`: `/root/.cache/x`, `/tmp/build` → `tmpfs: []`.
    - `a path in both caches and writable mounts once`: `caches: ['/cache/a']`, `writable: ['/cache/a']` → `tmpfs: ['/cache/a']`.
    - `order is kept`: `['/cache/b', '/cache/a']` → 같은 순서.
  - `container.test.ts`: `runArgs adds the target tmpfs after the fixed flags`: `targetTmpfs: ['/cache/a']` → `--tmpfs`, `/cache/a:exec,size=2g`가 `run-flags.json` 인자 뒤, `--security-opt` 앞에 있다. `targetTmpfs: ['/usr/x']`와 `['relative']`는 `TypeError`. seccomp·`core=1`·진입점은 그대로다.
  - `dev-target.test.ts`(문구): `stop texts carry no dynamic value`: 대상 이름 `secretname`과 경로 `/cache/secretpath`로 만든 계획의 모든 멈춤 문구에 두 문자열이 없다. `devTargetHiddenContent`·`devTargetMountClash`에는 `build.caches[1]` 꼴이 있다. `devTargetBuildFailed`는 `proxy: true`일 때만 `sbuild.containerProxy`를 말한다. 모든 대상 멈춤 문구 끝이 `Dockerfile이나 schrodinger.yml을 고치려면 이 단추로 여세요.`다.
  - `prompt-ids`: 새 ID(멈춤 아홉과 `projectConfigUnreadable`·`projectConfigInvalid`의 단추)가 `MESSAGE_IDS`에 있고, 멈춤 ID마다 `BUTTONS[id].open`이 설계의 단추 글자와 같다. Task 8·9가 띄울 ID의 단추도 여기서 다 더한다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/dev-target.test.ts test/target-image.test.ts test/container.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 문구는 설계 5.9의 표를 그대로 옮긴다(`devTargetUnsupported`의 코드 설명은 Task 8이 채운다. 여기서는 `codes`를 고정 이름 그대로 잇는다). 경로 비교는 Task 5의 조각 비교를 쓴다.
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS. `pnpm --filter sbuild-ui typecheck`.
- [ ] **Step 5: 커밋과 PR.** `feat(ext-ui): M13 Task 7 대상 시작 계획, tmpfs, 멈춤 문구`.

---

### Task 8: 환경 이미지, 덧층, 검사 컨테이너

근거: 설계 5.4, 5.5, 5.6 "검사 컨테이너", A1, A3, A4. Task 1의 값을 쓴다.

**Files:**
- Create: `images/dev-target/Dockerfile`, `images/dev-target/sbuild-path.sh`
- Modify: `packages/ext-ui/src/target-image.ts`, `packages/ext-ui/src/docker.ts`(`dockerQuiet`, `buildTargetEnvImage`, `buildOverlayImage`, `runProbe`), `scripts/lib/languages.mjs`(`IMAGE_DIRS`에 `dev-target`. `copy-resources.mjs:23`은 이 목록만 VSIX에 복사한다), `scripts/lib/languages.test.mjs`(`:20`의 목록, `:24`의 폴더 고리), `images/test-images.mjs`, `packages/ext-ui/package.json`(0.2.9)
- Test: `packages/ext-ui/test/target-image.test.ts`

**Interfaces:**
- Consumes: `envImageTag`, `envImageBuildArgs`(Task 2), `imageFacts`(Task 5), `FIXED_PATH`(Task 4), `planTargetTmpfs`의 경로(Task 7)
- Produces:
  - `targetEnvBuildArgs(tag: string, projectId: string, proxy?: string): string[]`
  - `overlayPinTag(projectId: string): string`(소문자 UUID가 아니면 `TypeError`)
  - `overlayRecipeHash(imagesDir: string): Promise<string>`, `overlayTag(projectId: string, baseRef: string, lang: BuiltinDevImage, recipeHash: string): string`, `overlayBuildArgs(p: { tag: string; projectId: string; pin: string; lang: BuiltinDevImage; imagesDir: string; proxy?: string }): string[]`
  - `PROBE_SCRIPT`, `probeRunArgs(p: { name: string; image: string; projectId: string; seccompProfile: string }): string[]`, `type ProbeCode = 'no-shell' | 'musl' | 'glibc-old' | 'libc-unknown' | \`missing:${string}\` | \`hidden:${number}\` | \`link:${number}\``, `type ProbeResult = { kind: 'ok' } | { kind: 'stop'; codes: ProbeCode[] } | { kind: 'failed' }`, `parseProbe(code: number, stdout: string, pathCount: number): ProbeResult`, `probeCodeText(code: ProbeCode): string`(`devTargetUnsupported`의 고정 설명)
  - `docker.ts`: `dockerQuiet(args: string[], opts: { input?: string; timeoutMs: number; signal?: AbortSignal }): Promise<number>`, `buildTargetEnvImage(p: { projectId: string; dockerfile: string; proxy?: string; signal: AbortSignal }): Promise<{ kind: 'ok'; id: string; built: boolean } | { kind: 'failed' } | { kind: 'canceled' }>`, `buildOverlayImage(p: { tag: string; projectId: string; envId: string; lang: BuiltinDevImage; imagesDir: string; proxy?: string; signal: AbortSignal }): Promise<{ kind: 'ok'; id: string } | { kind: 'failed' } | { kind: 'canceled' }>`, `overlayOnEnv(p: { envId: string; overlay: string }): Promise<boolean>`, `runProbe(p: { name; image; projectId; seccompProfile; paths: readonly string[] }): Promise<ProbeResult>`

- [ ] **Step 1: 실패하는 시험.**
  - `env build args add the proxy before the dash`: `targetEnvBuildArgs(tag, id)`가 `envImageBuildArgs(tag, id)`와 같다. `proxy` 있음 → 같은 배열에서 마지막 `-` 바로 앞에 `--build-arg HTTP_PROXY=…` 등 넷이 들어갈 뿐, 태그와 라벨이 같다.
  - `an existing env tag is used without docker build`: 가짜 `docker`(인자 기록)로 `buildTargetEnvImage`를 부른다. `image inspect`가 ID를 돌려주면 `build`가 불리지 않고 `{ kind: 'ok', built: false }`다.
  - `the build output is never kept`: `buildTargetEnvImage`가 `dockerQuiet`으로만 빌드한다. 가짜가 받은 옵션에 출력 콜백이 없고, 표준입력이 Dockerfile 원문이다.
  - `cancel and time limit end the build`: `signal`을 끊으면 `canceled`, `dockerQuiet`이 `-1`이고 끊기지 않았으면 `failed`다.
  - `overlay pin tag is a fresh name`: `overlayPinTag('5b0d1d6e-…')`가 `^sbuild-envpin-5b0d1d6e:[0-9a-f]{16}$`이고, 두 번 부르면 다르다. UUID가 아니면 `TypeError`.
  - `the overlay build pins the checked image and always unpins`: 가짜 `docker`(인자 기록)로 `buildOverlayImage`를 부른다. 순서는 `tag <envId> <핀>`, `build …`(`--build-arg BASE_IMAGE=<같은 핀>`), 층 확인의 `image inspect`, `image rm <같은 핀>`(`-f` 없음)이다. 빌드가 실패해도(`failed`), `signal`을 끊어도(`canceled`) `image rm`이 불린다. `tag`가 실패하면 빌드하지 않고 `failed`다.
  - `an overlay not on the checked layers fails`: `overlayOnEnv`는 가짜 `image inspect`가 돌려준 덧층 `RootFS.Layers`가 환경 이미지의 층으로 시작할 때만 `true`다(덧층이 더 짧음, 같은 길이의 다른 층, 다른 첫 층, `inspect` 실패는 `false`). `buildOverlayImage`에서 `false`면 덧층 태그도 `image rm`하고 `failed`다.
  - `the overlay Dockerfile declares BASE_IMAGE before its first FROM`: `images/dev-target/Dockerfile`의 주석 밖 첫 명령이 `ARG BASE_IMAGE`이고, `FROM ${BASE_IMAGE}`가 둘째 `FROM`이다. 정적 `tini`의 두 체크섬이 "계획에서 정한 값"과 같다.
  - `overlay tag changes with each input`: `baseRef`, `lang`, 레시피 세 파일(임시 폴더에 복사해 한 바이트씩 바꿈) 하나하나가 태그를 바꾼다. 꼴은 `^sbuild-devenv-[0-9a-f]{8}:[0-9a-f]{12}$`.
  - `overlay build args carry no Dockerfile text`: `overlayBuildArgs`의 어떤 인자에도 사용자 Dockerfile 원문(시험의 canary)이 없다. 라벨 셋과 `--build-arg BASE_IMAGE=<pin>`, `-f <imagesDir>/dev-target/Dockerfile`, 컨텍스트 `imagesDir`이 있다.
  - `probe args`: `probeRunArgs`에 `--rm`, `-i`, `--network none`, `--read-only`, `--tmpfs /tmp`, `--ulimit core=1`, `--security-opt seccomp=<프로필>`, `--user 0:0`, `--entrypoint /bin/sh`, `FIXED_EXEC_ENV`, 라벨 둘, 이미지, `-c`, `PROBE_SCRIPT`가 있다. `-v`·`--mount`가 없다. 경로는 인자에 없다.
  - `probe output`:
    - `ok`: `glibc 2.36` + `done`, 경계 `glibc 2.28` + `done`.
    - `stop`이 되는 출력: `musl`, `glibc 2.27`, `libc-unknown`, `missing timeout`, `hidden 1`, `link 0`(셋 함께도).
    - `failed`: `done`이 없음, 알 수 없는 줄(`hidden 7`, `pathCount: 2`), 종료 코드 125.
    - `no-shell`: 종료 코드 126·127.
    - 그 밖의 줄(`warning: …`)은 무시한다.
  - `probe lines from a busybox image map to fixed missing names`: Task 1 S3의 `busybox:glibc` 실제 출력이 고정 이름의 `missing:*` 목록이 된다.
  - `each probe code has a fixed description`: `probeCodeText`가 코드마다 한국어 고정 설명을 돌려주고(`musl` → `musl(Alpine 등) 이미지는 지원하지 않습니다` 꼴), `missing:<이름>`은 PROBE 목록의 이름만 받는다(모르는 이름은 `failed`). `hidden`·`link`는 `devTargetHiddenContent`·`devTargetMountClash`로 가고 `build.caches[N]`·`build.writable[N]` 위치로 바뀐다(순번은 `caches` 다음 `writable` 차례).
  - `images/test-images.mjs`(실제 Docker, `--target` 갈래): `debian:trixie-slim`과 `examples/cpp/build.Dockerfile` 위 덧층이 지금 기본 이미지의 계약(`checkLabels`, `checkReadOnly`, `checkTmpfs`, `checkWatchStops`, `checkWatchKeepsRunning`, `checkWatchRemovesForwarding`, `checkFixedEnvironment`)을 통과한다. 검사 컨테이너는 Alpine 예제(`examples/go/build.Dockerfile`)에서 `musl`, 셸 없는 이미지에서 `no-shell`이다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/target-image.test.ts` → FAIL.
- [ ] **Step 3: 구현.**
  - 덧층 Dockerfile은 설계 5.5(그 절의 **[M13 스파이크]**)와 위 "덧층" 줄이다. 첫 단계 `FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0`(`images/dev-cpp`와 같은 다이제스트). 그 단계는 Debian `tini` 꾸러미를 설치한 뒤 `/usr/bin/tini-static`의 SHA-256을 아키텍처(`dpkg --print-architecture`)별 고정값과 `sha256sum -c -`로 맞춰 본다. 값은 Task 1이 amd64·arm64에서 잰 것이고, 다른 아키텍처나 다른 값이면 빌드가 실패한다(`devTargetOverlayFailed`). 체크섬이 Dockerfile 글에 있으므로 `overlayRecipeHash`가 출처를 덮는다(설계 5.5 "출처는 고정돼야 하고 덧층 태그에 들어가야 한다"). 데비안이 꾸러미를 다시 빌드해 값이 바뀌면 `pnpm images:test`(`--target` 갈래)가 실패한다. CI는 이 명령을 돌리지 않으므로, 이미지를 바꾸는 PR과 릴리스 전에 로컬에서 돌린다(Step 4). `ARG BASE_IMAGE`는 파일 맨 앞, 첫 `FROM` 앞에 둔다(Task 1 S1: 단계 뒤에 두면 `FROM`에서 빈다). 둘째 단계는 `FROM ${BASE_IMAGE}`이고, 그 뒤 `ARG DEV_LANG`, `LABEL io.sbuild.dev-image=1 io.sbuild.lang=${DEV_LANG}`. `BASE_IMAGE`의 값은 `overlayPinTag`로 만든 핀이다(위 "덧층" 줄).
  - `PROBE_SCRIPT`는 경로를 표준입력에서 한 줄씩 읽는다. 순번은 0부터이고 출력 줄만 쓴다. 빠진 것은 "계획에서 정한 값"의 "검사" 줄의 이름과 순서로 본다. `command -v`로 찾는 이름은 고정 `PATH`로 찾고, `stat`·`grep`·`sleep`·`timeout`·`head` 다섯만 있는지가 아니라 쓰는 꼴로 본다.
  - `dockerQuiet`은 `spawn`의 `stdio: ['pipe', 'ignore', 'ignore']`이고, `signal`이 끊기면 자식을 죽인다.
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS. `pnpm --filter sbuild-ui typecheck`, `node --test scripts/lib/languages.test.mjs`, `pnpm --filter sbuild-ui package` 뒤 VSIX의 `resources/images/dev-target/`에 두 파일이 있다. `pnpm images:test`(새 갈래 포함) → 실패 0. 만든 환경·덧층 이미지와 BuildKit 기록을 지운다.
- [ ] **Step 5: 커밋과 PR.** `feat(ext-ui): M13 Task 8 대상 환경 이미지, 덧층, 검사 컨테이너`.

---

### Task 9: 편집 시작 흐름과 명령, 문서

근거: 설계 5.3, 5.12, L12. 이 작업으로 기능이 켜진다.

**Files:**
- Modify: `packages/ext-ui/src/local-window.ts`, `packages/ext-ui/src/extension.ts`, `packages/ext-ui/package.json`(명령, `menus.commandPalette`의 `when`), `docs/extension.md`, `docs/cli.md`, `docs/operations/plaintext-locations.md`, `README.md`, `README.ko.md`, `AGENTS.md`(규칙이 바뀌는 줄만)
- Test: `packages/ext-ui/test/dev-target.test.ts`(흐름이 부르는 순서는 판단 함수로 이미 시험됨), 실측은 Task 12

**Interfaces:**
- Consumes: Task 6–8의 모든 것.
- Produces: `startEditingWithoutTarget(ctx: UiContext): Promise<void>`(`local-window.ts`), 명령 `sbuild.startEditingWithoutTarget`

- [ ] **Step 1: 실패하는 시험.** `prompt-ids`의 시험 하나를 더한다. `every stop the start flow can show has its button`: `planStart`가 낼 수 있는 모든 `stop.id`와 Task 8의 멈춤 ID(`devTargetBuildFailed`, `devTargetOverlayFailed`, `devTargetUnsupported`, `devTargetHiddenContent`, `devTargetRejected`, `devTargetMountClash`)가 `BUTTONS`에 있다. 흐름 연결은 `vscode`를 가져오므로 실측(Task 12의 E1·E5·E10·E12)으로 잰다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/dev-target.test.ts` → 새 시험 FAIL(Task 8 ID의 단추가 아직 없으면).
- [ ] **Step 3: 구현.**
  - `readHostProjectConfig`가 `HostConfigRead`를 그대로 돌려준다(경고는 `planStart`의 `notices`로 띄운다). `planStart`가 `stop`이면 그 문구와 단추를 띄운다. 단추를 누르면 `fallback`으로 7단계부터 이어 간다(로그인하지 않음). 누르지 않으면 끝낸다.
  - 7단계: `start.target`이 있으면 이미지 종류는 대상이다. 로그는 `dev image: target image`뿐이다. 없으면 지금처럼 `chooseDevImage(start.config?.devImage, …)`다.
  - 8단계의 대상 갈래(진행 알림은 `cancellable: true`). 순서는 다음과 같고, 어느 단계에서 멈추든 같은 알림 꼴과 `fallback`이다.
    1. `planTargetTmpfs`.
    2. `buildTargetEnvImage`. `failed`와 `canceled` 모두 `devTargetBuildFailed`다(설계 5.3 시간 상한).
    3. 환경 이미지 `imageFacts`의 `onBuild`(→ `devTargetRejected`).
    4. 덧층 태그(`overlayTag(projectId, env.id, lang, recipeHash)`)가 없으면 `buildOverlayImage`(`envId: env.id`). 있으면 `overlayOnEnv({ envId: env.id, overlay: 덧층 태그 })`로 보고, `false`면 덧층 태그를 지운다. `failed`(정적 `tini` 체크섬이 맞지 않는 것, 확인한 층 위가 아닌 것 포함), `false`, `canceled` 모두 `devTargetOverlayFailed`다.
    5. `runProbe`. 경로는 고른 대상의 `build.caches` 다음 `build.writable` 전부다(`/root`·`/tmp` 아래라 tmpfs를 붙이지 않는 것도 포함. 링크와 가림은 그 경로에도 걸린다). `hidden`·`link` → 그 문구, 나머지 → `devTargetUnsupported`.
    6. 덧층 `imageFacts`와 `customImageVerdict(f, editorWritablePaths(…))`.
    7. `runArgs`의 `image: facts.id`와 `targetTmpfs`.
  - 로그에는 단계 이름, 코드, tmpfs 개수만 쓴다.
  - `startEditingWithoutTarget`은 `startEditingOnce(ctx, { skipTarget: true })`이고, `withTarget: false`로 읽는다.
  - 문서: 설계 5.12대로 쓴다. `docs/extension.md`에 "대상의 빌드 환경으로 편집기 컨테이너" 절(설정, 흐름, 검사, tmpfs, 문구, 대상 없이 열기, 한계 L1–L18과 설계 7.1 `[M13 스파이크]`의 한계: 고정 `PATH` 밖에만 있는 도구, 덧층 빌드 중 호스트가 죽으면 남는 `sbuild-envpin-*` 태그(손으로 `docker image rm`)), `schrodinger.yml` 표의 `dev.target`, 읽지 못한 설정의 멈춤, 고정 환경을 쓴다. `docs/cli.md`의 편집기 관계, `plaintext-locations.md`(설계 5.10), README 둘의 기능 목록과 마일스톤 표도 고친다.
- [ ] **Step 4: 통과를 본다.** `pnpm --filter sbuild-ui test`, `pnpm typecheck`, `pnpm build`, `pnpm --filter sbuild-ui package`, `node scripts/check-dev-hooks.mjs`.
- [ ] **Step 5: 커밋과 PR.** `feat(ext-ui): M13 Task 9 dev.target 편집 시작 흐름과 대상 없이 열기 명령`.

---

### Task 10: 언어 도구 알림

근거: 설계 5.8, L4.

**Files:**
- Modify: `packages/ext-ui/src/languages.ts`(`LANGUAGE_TOOLS`), `packages/ext-ui/src/extension-bundles.ts`(스크립트, 해석, 문구), `packages/ext-ui/src/container-window.ts`(Rust 어댑터 확인 자리), `packages/ext-ui/src/prompt-ids.ts`(`languageToolsMissing`), `docs/extension.md`
- Test: `packages/ext-ui/test/extension-bundles.test.ts`, `packages/ext-ui/test/languages.test.ts`

**Interfaces:**
- Produces: `LANGUAGE_TOOLS`, `toolCheckScript(lang: BuiltinDevImage): string`, `parseToolCheck(result: { code: number; stdout: string }, lang: BuiltinDevImage): string[] | undefined`, `toolsNoticeText(lang: BuiltinDevImage, missing: readonly string[]): string`

- [ ] **Step 1: 실패하는 시험.**
  - `every language has its tools, and absolute settings are checked by path`: cpp의 목록에 `{ name: 'clangd', path: '/usr/bin/clangd' }`, `{ name: 'lldb-dap', path: LLDB_DAP_PATH }`가 있고, 그 경로가 `languages.ts`의 `clangd.path`·`lldb-dap.executable-path` 설정값과 같다.
  - `the default images have every tool`: 경로 없는 도구는 `images/image-checks.mjs`의 `TOOL_CHECKS[lang]`이 부르는 명령 이름에, 경로 있는 도구는 그 경로를 담은 `TOOL_CHECKS[lang]` 항목에 있다(기본 이미지에서는 알림이 뜨지 않는다).
  - `tool check output`: `missing gopls` 줄 → `['gopls']`, 빈 출력 + 코드 0 → `[]`, 코드가 0이 아니거나 모르는 이름 → `undefined`(알림 없음).
  - `tool notice has fixed names only`: 문구에 언어 이름과 빠진 도구의 고정 이름, `대상 환경이면 빌드 Dockerfile에 더하세요`가 있다.
  - `the script reads the login shell`: `toolCheckScript('go')`는 `/bin/sh -lc`로 `command -v`를 쓰고, 경로가 있는 도구는 `[ -x <경로> ]`로 본다.
- [ ] **Step 2: 실행해 실패를 본다.** `pnpm --filter sbuild-ui test test/extension-bundles.test.ts test/languages.test.ts` → FAIL.
- [ ] **Step 3: 구현.** `container-window.ts`의 `rustDebugNotices` 자리에서 모든 언어에 대해 `execArgs(name, ['/bin/sh', '-lc', toolCheckScript(lang)])`를 부른다(고정 환경, `LIST_TIMEOUT_MS`). 빠진 것이 있고 이 프로필·언어·빠진 이름 묶음으로 아직 띄우지 않았으면 경고 하나를 띄우고 기록한다(`recordNotice`의 규칙 그대로). `rustDebugAdapterMissing`의 문구 끝에 "대상 환경이면 빌드 Dockerfile에 lldb-dap을 더하세요"를 더한다.
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS. `pnpm --filter sbuild-ui typecheck`.
- [ ] **Step 5: 커밋과 PR.** `feat(ext-ui): M13 Task 10 언어 도구 알림을 모든 언어로`.

---

### Task 11: 실측 하네스와 픽스처

근거: 설계 7.2. 하네스의 모양은 구현자 재량이다. 지금 하네스(`m3b.mjs`, `m12.mjs`)의 단계·정리·로그 규칙을 따른다.

**Files:**
- Create: `scripts/e2e/m13.mjs`, `scripts/e2e/m13.test.mjs`, `scripts/e2e/fixtures/m13/`
- Modify: `scripts/e2e/README.md`

**Interfaces:**
- Consumes: `m3b.mjs`의 프로필 준비·편집기 띄우기·정리, `onprem.mjs`의 서버, `dev-harness.ts`의 단계(`probe`, `wsEngineRunning` 등)
- Produces: `node scripts/e2e/m13.mjs <scenario>`. 시나리오는 7.2의 E1–E13마다 하나다.

- [ ] **Step 1: 실패하는 시험.** `m13.test.mjs`:
  - `fixtures carry a canary and only glibc bases for the good targets`: 좋은 대상의 빌드 Dockerfile은 glibc 베이스이고 canary 주석이 있다.
  - `scenario names match E1–E13`.
  - `the plaintext scan excludes only the accepted stores`: 검색 뿌리 목록에 환경 이미지와 BuildKit 기록이 없고, 설계 E9의 나머지 뿌리는 모두 있다.
  - `the E13 steps never refresh liveness`: E13의 단계 목록에 `probe`, `wsEngineRunning`이 없다.
- [ ] **Step 2: 실행해 실패를 본다.** `node --test scripts/e2e/m13.test.mjs` → FAIL.
- [ ] **Step 3: 구현.**
  - 픽스처는 둘이다. 도구를 다 갖춘 C/C++ 대상(`examples/cpp/build.Dockerfile`에 `clangd`, `lldb`, `/usr/local/bin/lldb-dap` 링크, `ENV CARGO_HOME`이 아닌 `/cache/deps` 캐시)과 도구가 빠진 대상이다.
  - 거부 픽스처: Alpine, `VOLUME`, `ENV SBUILD_X`, `ONBUILD`, `ENV LD_PRELOAD`, `ENV GCONV_PATH`, `/root` 아래 `LD_LIBRARY_PATH`, 셸 없음, 내용 있는 캐시 경로, 깨진 Dockerfile, 깨진 YAML.
  - E11 픽스처: `ENV PATH=/tmp/evil:$PATH`. 가짜 `grep`·`stat`은 컨테이너 안에 심는다.
  - 결과는 개수, 참·거짓, 코드, 해시, 시간으로만 남긴다.
- [ ] **Step 4: 통과를 본다.** `node --test scripts/e2e/m13.test.mjs` → PASS.
- [ ] **Step 5: 커밋과 PR.** `feat(e2e): M13 Task 11 대상 편집기 컨테이너 실측 하네스`.

---

### Task 12: 실측 E1–E13, 보고서, 마무리

근거: 설계 7.2, 5.11, 5.12.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m13-e2e.md`
- Modify: 설계(각 절의 `**[M13 구현]**`, 상태), 로드맵 W10 순서 7, M3-B 설계 2.2·4장 C·11장

- [ ] **Step 1: 측정.** Cursor와 VS Code에서 한 번씩 E1–E13을 잰다(편집기는 한 번에 하나). 실측 전에 `gpgconf`로 GnuPG가 떠 있는지 본다(CLAUDE.md). A1–A6이 하나라도 보이면 멈추고 요청자에게 묻는다(설계 5.11).
- [ ] **Step 2: 정리.** 컨테이너, 환경·덧층 이미지와 그 BuildKit 기록, 격리 프로필(`m3b.mjs cleanup`), 서버(`onprem.mjs down`)를 지운다. 기본 WSL 배포판이 아직 돌면 요청자에게 알린다.
- [ ] **Step 3: 보고서와 마무리.** 보고서(조건, 결과 표, 멈춤 판단, 한계, 정리)를 쓴다. 설계에 구현과 다른 곳과 "계획에서 정한 값"을 `**[M13 구현]**`으로 옮긴다. 로드맵 W10 순서 7을 끝남으로 표시한다.
- [ ] **Step 4: 커밋과 PR.** `docs(report): M13 Task 12 대상 편집기 컨테이너 실측`.
