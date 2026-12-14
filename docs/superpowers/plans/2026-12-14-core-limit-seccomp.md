# 코어 덤프 한도 고정(seccomp) 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 컨테이너 안의 프로세스가 코어 덤프 한도(`RLIMIT_CORE`)를 바꾸지 못하게 하는 seccomp 프로필을 모든 컨테이너에 건다. 대상은 개발 컨테이너와 CLI의 도우미·빌드·앱 컨테이너다. 지금은 프로세스가 자기 soft 한도를 0으로 내릴 수 있고, 그 뒤 비정상 종료하면 메모리 전체가 WSL을 거쳐 호스트의 `%TEMP%\wsl-crashes`로 간다. 이 열린 한계(`docs/operations/plaintext-locations.md` "컨테이너 프로세스의 충돌 덤프")를 닫는다.

**Architecture:**
- 프로필은 Docker 기본 프로필의 사본에서 만든다. 사본은 Docker Engine 29.10.1이 vendoring한 `moby/profiles/seccomp` v0.3.0의 `default.json`이고, 고치지 않고 둔다. 바꾸는 것은 `setrlimit`·`prlimit64`의 무조건 허용을 조건부 허용 셋으로 바꾸는 것뿐이다. 나머지 규칙은 기본 프로필과 같다.
- 만드는 함수는 `scripts/lib/seccomp.mjs` 하나다. 이 함수로 파일을 쓰는 곳은 셋이다.
  - 확장의 `copy-resources.mjs`가 `resources/seccomp.json`을 쓴다.
  - CLI의 `esbuild.mjs`가 `dist/seccomp.json`을 쓴다.
  - `images/test-images.mjs`가 임시 파일을 쓴다.
- 확장과 CLI는 그 파일을 `--security-opt seccomp=<경로>`로 넘긴다. Docker CLI는 프로필 파일을 열지 못하면 컨테이너를 띄우지 않는다. 그래서 파일이 빠지면 프로필 없이 도는 것이 아니라 시작이 실패한다.

**Tech Stack:** Docker seccomp 프로필(JSON), Node `node:test`, Vitest, `images/test-images.mjs`, e2e 하네스(`m3a.mjs`, `m3b.mjs`). 새 의존성은 없다.

**Spec:** 설계 문서는 따로 없다. 이 계획이 닫는 한계와 근거는 아래에 있다.
- `docs/operations/plaintext-locations.md` "컨테이너 프로세스의 충돌 덤프 (WSL, M5-B2)"의 "열린 한계". "막으려면 `RLIMIT_CORE`를 바꾸는 `setrlimit`·`prlimit64`를 거부하는 seccomp 프로필이 있어야 한다. 후속 작업이다."
- M5-B2 보고서(`docs/superpowers/reports/2026-12-13-m5b2-e2e.md`) 발견 7과 330행.
- 1단계 판정 보고서(`2026-12-13-phase1-verdict.md`) 조건 3 "남은 것".
- AGENTS.md "모든 컨테이너는 `--ulimit core=1`로 띄운다".
- 요청자 지시(2026-12-14): "1단계 이후 후속 작업은 아직"이고, 그 밖의 남은 작업을 하라는 것이다. 이 일은 1단계 완료 조건(조건 3의 수용된 한계)을 닫는 일로 본다.

| Task | 무엇 |
|---|---|
| 1 | 프로필 원천(기본 프로필 사본)과 만드는 함수, 그 시험, CI |
| 2 | 개발 컨테이너에 건다: `runArgs`, VSIX 자원, `images:test` 11번, 문서 |
| 3 | CLI 컨테이너에 건다: `docker-args.ts`, `dist/seccomp.json`, 패키지 검사, 실제 Docker 시험, 문서 |
| 4 | 실측과 보고서 |

## 스파이크 (2026-12-14, 버림)

Docker Desktop(엔진 29.10.1, WSL2)의 `sbuild-dev-python:0.2.5`에서 `--read-only --ulimit core=1`로 쟀다. 프로필은 셋이었다.
- 기본: Docker 기본 프로필.
- 거부: 아래 "계획에서 정한 값"의 조건부 허용 셋.
- 가장: 거부 프로필에 `errnoRet: 0` 규칙을 더해, 바꾸려는 호출이 성공한 것처럼 보이게 하려던 것.

| 확인 | 기본 | 거부 | 가장 |
|---|---|---|---|
| `ulimit -S -c 0` | 성공 | `Operation not permitted` | 거부와 같음 |
| `prlimit --pid $$ --core=0:1` 뒤 한도 | 0 1 | 1 1 | 거부와 같음 |
| `ulimit -S -n 512`(다른 자원) | 성공 | 성공 | 성공 |
| 한도 읽기(`prlimit --core`) | 성공 | 성공 | 성공 |
| `ulimit -S -c 0` 뒤 SIGABRT | `(core dumped)`, `%TEMP%\wsl-crashes`에 새 파일 1개 | 덤프 없음, 새 파일 0개 | 재지 않음 |

- 열린 한계를 재현했다. 기본 프로필에서는 한도를 내린 뒤의 덤프가 호스트로 갔다.
- 거부 프로필은 그것을 막았다.
- `errnoRet: 0`(가장)은 Docker가 받지 않았다. 결과가 거부와 같았다.
- 시험으로 생긴 덤프(bash의 메모리뿐) 1개는 바로 지웠다.

## 계획에서 정한 값

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 막는 호출 | `RLIMIT_CORE`(4)를 바꾸는 호출만 막는다. `setrlimit`는 `arg0 != 4`일 때만 허용한다. `prlimit64`는 `arg1 != 4`이거나 `arg2 == 0`(새 한도 없음, 곧 읽기)일 때만 허용한다. 규칙 셋은 모두 `SCMP_ACT_ALLOW`이고, 맞는 규칙이 없으면 기본 동작(`SCMP_ACT_ERRNO`, `defaultErrnoRet` 1 = `EPERM`)이다 | 열린 한계 문단이 정한 방법이다. 조건부 허용은 Docker 기본 프로필이 `personality`·`clone`에 쓰는 방식과 같다. 한도 읽기와 다른 자원(예: Go·JVM이 올리는 `RLIMIT_NOFILE`)은 그대로다. `RLIMIT_CORE`는 x86_64와 arm64 모두 4다(asm-generic) |
| 막을 때 돌려주는 값 | `EPERM`. 성공처럼 돌려주지 않는다 | 스파이크에서 `errnoRet: 0`은 효과가 없었다. 한도 1은 이미 "덤프 없음"이라, 덤프를 끄려고 0으로 내리던 프로그램이 바라는 결과는 그대로다. 실패를 치명적으로 보는 프로그램은 Review Focus 1 |
| 원천 | `scripts/lib/seccomp/moby-default.json`은 사본이고 고치지 않는다. 출처는 `moby/moby`의 `docker-v29.10.1` 태그, `vendor/github.com/moby/profiles/seccomp/default.json`(`vendor/modules.txt`: `github.com/moby/profiles/seccomp v0.3.0`)이다. sha256 `6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6`을 시험이 고정한다 | Docker의 기본 프로필은 엔진에 들어 있어 API로 받을 수 없다. 사용자 프로필은 기본 프로필에 더해지지 않고 그것을 대신한다. 그래서 전체 사본이 있어야 한다. 갱신은 파일과 해시를 같은 PR에서 바꾸는 일이다(운영 문서에 절차) |
| 결과 파일 | 저장소에 넣지 않는다. 빌드가 만든다. 이름은 `seccomp.json`이고 확장은 `resources/seccomp.json`, CLI는 `dist/seccomp.json`이다. 둘 다 이미 git이 무시한다 | 원천이 하나이고 결과는 만든 것이라, 둘이 어긋날 수 없다 |
| 인자 자리 | 개발 컨테이너는 `run-flags.json`의 고정 인자 바로 뒤에 `--security-opt`와 `seccomp=<경로>`를 둔다. CLI는 `COMMON`의 `no-new-privileges` 바로 뒤에 둔다. `run-flags.json`에는 넣지 않는다 | 경로는 설치 위치라 고정 파일에 쓸 수 없다. `test-images.mjs`는 `run-flags.json` 뒤에 같은 두 인자를 붙인다 |
| 경로 검사 | 확장의 `runArgs`는 절대 경로이고 NUL이 없을 때만 받는다. CLI는 `checkHostPath`(빈 값, NUL 거부)를 쓴다. 파일이 있는지는 미리 보지 않는다 | Docker CLI가 파일을 열지 못하면 시작하지 않는다(fail closed). 빠지는 길은 묶음뿐이므로 묶음 쪽에서 막는다. VSIX는 `.vscodeignore` 시험(Task 2), CLI는 `check-cli-pack`(Task 3)이 막는다 |
| 판 올림 | 없다. `images/`와 작업 공간 번들을 바꾸지 않는다. 도우미 이미지 태그는 `dist/helper` 내용의 해시라 그대로다 | AGENTS.md "지켜야 할 규칙". 태그 `v0.2.5`가 이미 있으므로 다음 릴리스가 `sbuild-ui`와 `@sbuild/cli`의 판을 올린다(로드맵 10.1 "판과 태그") |
| 로그 | 프로필 경로를 확장과 CLI의 로그에 쓰지 않는다 | 경로에 Windows 사용자 이름이 든다. 비밀값은 아니지만 남길 까닭이 없다 |
| 실측 범위 | `images:test`는 일곱 언어 모두. CLI 실제 Docker 시험은 로컬(WSL)과 CI. `m3a.mjs run`은 기본 대상 모두. `m3b`는 언어마다 기존 큐(`queue-<id>.json`)를 Cursor와 VS Code에서 하나씩, 모두 14회차다 | 이 프로필은 편집기와 상관없이 컨테이너에 걸린다. 다만 컨테이너 안에서 도는 편집기 서버와 언어 확장은 편집기마다 다르다. 회귀를 보는 측정이라 M5와 같은 칸(언어 × 편집기)을 다시 돈다 |
| 브랜치와 제목 | `feat/seccomp-t<N>-<slug>`. 제목 예: `feat(scripts): seccomp Task 1 코어 한도 프로필` | AGENTS.md "작업 방식" |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). Task 4 실측도 Claude가 한다. 판단은 Grok의 의견을 먼저 받는다(CLAUDE.md).
- **Grok:** 이 계획과 PR마다의 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`).
- **요청자에게 묻는 것:** 실측에서 어떤 언어의 도구가 이 프로필 때문에 동작하지 않아 범위를 바꿔야 할 때다. 프로필을 넓히는 쪽(예: 한 언어만 빼기)은 요청자에게 먼저 묻는다.
- **병합:** CI 통과(필수·최신 상태 검사), Grok 검토 반영, Cursor 승인 뒤 `gh pr merge <N> --merge`. 위험 high(서버, 토큰, 키, 마이그레이션) 작업은 없다. Approval Agent가 high로 보면 요청자의 허락을 받는다.
- **순서:** 1 → 2 → 3 → 4. 2와 3은 1의 함수만 쓰므로 1이 병합된 뒤 나란히 할 수 있다. 먼저 병합된 PR이 있으면 다음 PR은 `master`를 받고 CI를 다시 돈다.
- **Docker와 편집기를 쓰는 단계**(Task 2·3의 Docker 검사, Task 4)는 CLAUDE.md "가상화 자원"과 "실측(e2e)"을 따른다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 그 위에 아래를 지킨다.

- **프로필은 Docker 기본 프로필보다 넓히지 않는다.** 바꾸는 이름은 `setrlimit`와 `prlimit64` 둘뿐이다. 권한(capability)이나 seccomp 완화는 더하지 않는다(M3-B 설계 2.3, M5 언어 설계 5장).
- **`--ulimit core=1`은 그대로 둔다.** 프로필은 그 한도를 못 바꾸게 할 뿐이다. 한도 1이 덤프를 버리게 하는 장치다(AGENTS.md).
- **컨테이너 실행 인자는 지금 자리에서만 만든다.** 개발 컨테이너는 `runArgs`(`packages/ext-ui/src/container.ts`), CLI는 `packages/cli/src/docker-args.ts`다.
- **원천 사본(`moby-default.json`)은 손으로 고치지 않는다.** 바꾸는 것은 `scripts/lib/seccomp.mjs`의 함수만이다.
- **판단 로직과 시험의 모양은 기존을 따른다.** 사용자에게 보이는 문구는 한국어, 코드·식별자·주석은 영어다.
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm test --workspace-concurrency=1`, 바꾼 `node --test` 파일. Task 2는 VSIX 패키징 뒤 `node scripts/check-dev-hooks.mjs`와 `pnpm images:test`를 돌린다. Task 3은 `build:guard`·`build` 뒤 `node scripts/check-cli-pack.mjs`와 실제 Docker 시험을 돌린다. 숫자를 PR 본문에 적는다.

## Review Focus

1. **바꾸기가 거부되면 멈추는 프로그램:** 사용자는 컨테이너 안의 도구가 그대로 돌기를 기대한다.
   - GnuPG의 `disable_core_dumps`는 `EPERM`을 받으면 `log_fatal`로 끝난다. 제품은 컨테이너 안에서 gpg를 쓰지 않고, 호스트 GPG 전달은 지운다(`HOST_FORWARD_CLEANUP_SCRIPT`).
   - 그 밖에 이런 프로그램이 일곱 언어의 언어 서버, 디버거, 시험 도구에 있는지는 Task 4의 14회차로 본다.
   - 확인된 것은 Task 2가 `docs/extension.md`에, 덤프를 끄려는 프로그램이 실패를 볼 수 있다는 것은 `docs/cli.md`에(Task 3) 적는다.
2. **Docker 엔진이 사본보다 새것:** 새 엔진의 기본 프로필이 시스템 호출을 더해도, 이 프로필로 띄운 컨테이너에서는 그 호출이 `EPERM`이다.
   - Task 1의 시험이 사본의 해시를 고정해, 사본이 바뀌면 사람이 본다.
   - Task 2가 `docs/operations/plaintext-locations.md`에 갱신 절차를 적는다. 새 엔진의 `default.json`으로 사본과 해시를 바꾸고, `images:test`와 실측을 다시 한다.
   - Task 4는 잰 엔진 판을 보고서에 적는다.
3. **묶음에 프로필이 빠짐:** 사용자는 설치한 확장과 CLI가 바로 돌기를 기대한다. 빠지면 모든 시작이 Docker 오류로 끝난다.
   - Task 2의 `pinned.test.mjs`에 `.vscodeignore`가 `!resources/seccomp.json`을 허용하는지 보는 시험을 더한다.
   - Task 3의 `check-cli-pack`이 묶음에 `dist/seccomp.json`이 있고 원천에서 만든 내용과 같은지 본다.
4. **`docker exec`로 뜬 프로세스:** 편집기 서버와 언어 서버는 `docker exec`로 뜬다. 사용자는 그 프로세스에도 같은 보호를 기대한다. Task 2의 `images:test` 11번이 PID 1과 `docker exec` 셸 양쪽에서 바꾸기가 거부되고 한도가 1 1로 남는지 본다.
5. **경로에 공백이나 한글:** 확장 설치 경로(`%USERPROFILE%\.cursor\extensions\…`)에 공백이나 한글 사용자 이름이 들 수 있다. 인자는 셸을 거치지 않으므로 그대로 한 인자다. Task 2의 시험이 공백과 한글이 든 경로가 `seccomp=<경로>` 한 인자로 나가는지 본다.

---

### Task 1: 프로필 원천과 만드는 함수

**Files:**
- Create: `scripts/lib/seccomp/moby-default.json`(위 출처의 바이트 그대로)
- Create: `scripts/lib/seccomp.mjs`
- Test: `scripts/lib/seccomp.test.mjs`
- Modify: `.github/workflows/ci.yml` 58행 `node --test` 줄에 `scripts/lib/seccomp.test.mjs`

**Interfaces:**
- Produces (`scripts/lib/seccomp.mjs`):
  - `RLIMIT_CORE = 4`, `SECCOMP_FILE = 'seccomp.json'`.
  - `UPSTREAM = { tag: 'docker-v29.10.1', path: 'vendor/github.com/moby/profiles/seccomp/default.json', module: 'github.com/moby/profiles/seccomp v0.3.0', sha256: '6416b477…53f6' }`(전체 값은 "계획에서 정한 값").
  - `coreLockedProfile(upstream: object): object`. 새 객체를 돌려준다. 입력은 바꾸지 않는다. 아래 셋 가운데 하나라도 맞으면 `Error('seccomp upstream changed: <무엇>')`을 던진다.
    - `defaultAction`이 `SCMP_ACT_ERRNO`가 아니다.
    - `setrlimit`나 `prlimit64`가 어디에도 없다.
    - 둘 중 하나가 `args`·`includes`·`excludes`가 없는 `SCMP_ACT_ALLOW` 항목 하나 밖에도 있다.
  - 만드는 방법: 그 항목의 `names`에서 두 이름을 빼고, 그 항목 바로 뒤에 규칙 셋을 넣는다("계획에서 정한 값"의 "막는 호출"). 인자 조건은 `{ index, value, op }`이다.
  - `sbuildSeccompJson(): string`. 사본을 읽고 sha256이 `UPSTREAM.sha256`과 다르면 던진다. `JSON.stringify(coreLockedProfile(upstream), null, 2) + '\n'`을 돌려준다.
  - Task 2·3이 `SECCOMP_FILE`과 `sbuildSeccompJson`을 쓴다.

- [ ] **Step 1: 실패하는 시험을 쓴다.** `scripts/lib/seccomp.test.mjs`(`node:test`, `node:assert/strict`).
  - 시험 안에 작은 판정기 `allows(profile, name, args)`를 둔다. `includes`·`excludes`가 없는 `SCMP_ACT_ALLOW` 항목 가운데, `names`에 그 이름이 있고 모든 인자 조건(`SCMP_CMP_EQ`, `SCMP_CMP_NE`)이 맞는 것이 있으면 참이다.
  - `the upstream copy is the pinned file`: 사본의 sha256이 `UPSTREAM.sha256`.
  - `RLIMIT_CORE cannot be changed`:
    - `allows(p, 'setrlimit', [4])` 거짓, `allows(p, 'setrlimit', [7])` 참.
    - `allows(p, 'prlimit64', [0, 4, 1])` 거짓, `allows(p, 'prlimit64', [0, 4, 0])` 참(읽기).
    - `allows(p, 'prlimit64', [123, 4, 1])` 거짓(다른 프로세스), `allows(p, 'prlimit64', [0, 7, 1])` 참.
    - `allows(p, 'getrlimit', [4])` 참.
  - `nothing else differs from the upstream profile`:
    - 결과에서 새 규칙 셋을 뺀 `syscalls`가 사본의 `syscalls`(첫 허용 항목에서 두 이름만 뺀 것)와 깊게 같다.
    - `defaultAction`, `defaultErrnoRet`, `archMap`이 같다.
    - 사본에서 허용되던 다른 이름 하나(예: `read`)가 여전히 허용된다.
  - `an upstream that changed shape is refused`: 다음 각각에서 `coreLockedProfile`이 `/seccomp upstream changed/`로 던진다.
    - `setrlimit`가 다른 항목에도 있다.
    - `prlimit64`가 없다.
    - `defaultAction: 'SCMP_ACT_ALLOW'`다.
  - `the input is not modified`: 부른 뒤에도 입력의 `JSON.stringify`가 같다.
  - `the output is stable`: `sbuildSeccompJson()` 두 번이 같고, `\n`으로 끝나고, `JSON.parse`된다.

- [ ] **Step 2: 돌려 실패를 본다.** Run: `node --test scripts/lib/seccomp.test.mjs`. Expected: FAIL(`seccomp.mjs`가 없다).

- [ ] **Step 3: 사본과 함수를 만든다.**
  - 사본: `gh api "repos/moby/moby/contents/vendor/github.com/moby/profiles/seccomp/default.json?ref=docker-v29.10.1" -H "Accept: application/vnd.github.raw" > scripts/lib/seccomp/moby-default.json`. 받은 뒤 sha256을 확인한다.
  - 함수: Interfaces대로. 머리 주석에 다음을 적는다.
    - 왜 필요한가: 열린 한계 문단을 잇는다.
    - 출처와 라이선스: moby/profiles, Apache-2.0. 저장소와 같다.
    - 갱신 절차.

- [ ] **Step 4: 돌려 통과를 본다.** Step 2의 명령 → PASS.

- [ ] **Step 5: CI 줄을 더하고 커밋한다.** `ci.yml` 58행. 커밋하고 PR을 연다: `feat(scripts): seccomp Task 1 코어 한도 프로필`.

---

### Task 2: 개발 컨테이너

**Files:**
- Modify: `packages/ext-ui/src/container.ts`
  - `SECCOMP_RESOURCE = 'seccomp.json'`을 더한다.
  - `runArgs`의 인자에 `seccompProfile: string`을 더한다.
- Modify: `packages/ext-ui/src/local-window.ts` 773행 `runArgs({…})`에 `seccompProfile: join(ctx.resourcesDir, SECCOMP_RESOURCE)`
- Modify: `packages/ext-ui/scripts/copy-resources.mjs`(`resources/seccomp.json`을 `sbuildSeccompJson()`으로 쓴다)
- Modify: `packages/ext-ui/.vscodeignore`(`!resources/seccomp.json`)
- Test: `packages/ext-ui/scripts/pinned.test.mjs`(새 시험), `packages/ext-ui/test/container.test.ts`
- Modify: `images/test-images.mjs`
  - 모든 `docker run`에 같은 두 인자를 붙인다.
  - 11번 `checkNoCoreDumps`를 넓힌다.
- Modify: `docs/extension.md`
  - 481행 표에 `--security-opt seccomp=…` 줄을 더한다.
  - "Docker Desktop 요구 사항"에 한 줄을 더한다.
- Modify: `docs/operations/plaintext-locations.md` 47행 "열린 한계"(개발 컨테이너는 막음. 갱신 절차)
- Modify: `AGENTS.md` 82행(프로필도 빼지 않는다)

**Interfaces:**
- Consumes: Task 1의 `SECCOMP_FILE`, `sbuildSeccompJson()`.
- Produces: `runArgs({ …, seccompProfile })`. 결과의 `run-flags.json` 고정 인자 바로 뒤가 `'--security-opt', 'seccomp=<seccompProfile>'`이다. `seccompProfile`이 절대 경로가 아니거나 NUL을 담으면 `TypeError('invalid seccomp profile')`.

- [ ] **Step 1: 실패하는 시험을 쓴다.**
  - `container.test.ts`:
    - `runArgs puts the seccomp profile right after the fixed flags`: 고정 인자의 개수를 `n`이라 하면, 결과의 `[1 + n + 1]`과 `[1 + n + 2]`가 `'--security-opt'`와 `'seccomp=C:\\ext\\resources\\seccomp.json'`이다. 앞의 1은 `'run'`, 그다음 1은 `'-d'`다.
    - `runArgs keeps a profile path with spaces and Hangul as one argument`: `C:\\Users\\홍 길동\\.cursor\\extensions\\x\\resources\\seccomp.json` → 그 값으로 끝나는 인자가 정확히 하나다.
    - `runArgs refuses a relative or NUL seccomp path`: `'seccomp.json'`과 `'C:\\a\0b'` → `TypeError`.
    - 기존 `runArgs` 시험의 인자에 `seccompProfile`을 더한다. 인자 전체를 비교하는 기대값에는 두 인자를 넣는다.
  - `pinned.test.mjs`의 `the seccomp profile is allowed into the VSIX by .vscodeignore`: `.vscodeignore`의 줄에 `!resources/seccomp.json`이 있다.

- [ ] **Step 2: 돌려 실패를 본다.** Run: `pnpm --filter sbuild-ui test test/container.test.ts`, `node --test packages/ext-ui/scripts/pinned.test.mjs`. Expected: FAIL.

- [ ] **Step 3: 구현한다.** Files 목록대로 한다. `runArgs`는 경로를 `path.win32.isAbsolute` 또는 `path.posix.isAbsolute`로 검사한다. 확장은 Windows·macOS·Linux 호스트에서 돈다. `local-window.ts`는 경로를 로그에 쓰지 않는다.

- [ ] **Step 4: 돌려 통과를 본다.** Step 2의 명령 → PASS.

- [ ] **Step 5: `images:test`를 넓힌다.**
  - 프로필을 붙이는 곳: 처음에 `sbuildSeccompJson()`을 `os.tmpdir()`의 `sbuild-seccomp-<pid>.json`에 쓴다. `RUN_FLAGS`를 쓰는 모든 `docker run`에 `--security-opt`와 `seccomp=<그 파일>`을 붙인다. 끝에 파일을 지운다(실패해도).
  - 11번 스크립트에 아래를 더한다. 결과 줄에는 참·거짓과 개수만 쓴다.
    - `ulimit -S -c 0`의 종료 코드가 0이 아니다(`refuse soft`).
    - `ulimit -H -c 0`도 같다(`refuse hard`).
    - `command -v prlimit`가 있으면 `prlimit --pid 1 --core=0:1`이 0이 아니다. 없으면 `prlimit n/a`로 적고 통과로 친다.
    - `ulimit -S -n 256`의 종료 코드가 0이다(다른 자원).
    - 위를 한 뒤에도 PID 1과 셸의 한도가 1 1이다.
    - `bash -c "ulimit -S -c 0 2>/dev/null; kill -ABRT \$\$"`가 134로 끝나고, `core dumped`가 없고, WSL이면 `%TEMP%\wsl-crashes`에 새 파일이 없다.

- [ ] **Step 6: 문서를 고친다.**
  - `docs/extension.md` 표에 줄을 더한다: `--security-opt seccomp=<확장의 resources/seccomp.json>`.
    - 무엇: Docker 기본 프로필에서 `RLIMIT_CORE`를 바꾸는 호출만 거부한다. 그래서 컨테이너 안 프로세스가 위의 한도 1을 0으로 내려 덤프를 호스트로 보낼 수 없다.
    - 파일이 없으면 컨테이너가 시작하지 않는다.
    - 덤프를 끄려고 한도를 바꾸는 프로그램은 `Operation not permitted`를 본다(Review Focus 1).
  - "Docker Desktop 요구 사항": 사용자 seccomp 프로필을 받는 Docker여야 한다는 것과, 프로필이 Docker Engine 29.10.1의 기본 프로필에서 만든 것이라는 것.
  - `plaintext-locations.md` 47행:
    - "열린 한계"를 "막음(개발 컨테이너, seccomp Task 2)"으로 바꾼다. CLI는 Task 3에서 더한다.
    - 갱신 절차를 적는다(Review Focus 2).
    - 실측 근거는 Task 4가 채운다.
  - `AGENTS.md` 82행에 한 문장을 더한다: "seccomp 프로필(`scripts/lib/seccomp.mjs`)도 빼지 않는다. 개발 컨테이너는 `runArgs`가 붙인다."

- [ ] **Step 7: 전체 검사를 돌린다.**
  - Run: `pnpm typecheck && pnpm build && pnpm test --workspace-concurrency=1`. 이어서 `node --test scripts/lib/seccomp.test.mjs packages/ext-ui/scripts/pinned.test.mjs`.
  - Run: `pnpm --filter sbuild-ui package && node scripts/check-dev-hooks.mjs`. 이어서 `tar -tf`나 zip 목록으로 VSIX에 `extension/resources/seccomp.json`이 있는지 본다.
  - Run: `pnpm images:test`. Expected: 일곱 언어 모두 11번을 포함해 통과.
  - 숫자를 PR 본문에 적는다.

- [ ] **Step 8: 커밋하고 PR을 연다.** `feat(ext-ui): seccomp Task 2 개발 컨테이너의 코어 한도 고정`.

---

### Task 3: CLI 컨테이너

**Files:**
- Modify: `packages/cli/src/docker-args.ts`
  - `COMMON`을 `function common(seccompProfile: string): string[]`로 바꾼다.
  - `helperRunArgs`·`buildRunArgs`·`appRunArgs`의 인자에 `seccompProfile: string`을 더한다.
- Modify: `packages/cli/src/build-command.ts`, `packages/cli/src/run-command.ts`
  - 의존성(`deps`)에 `seccompProfile(): string`을 더한다.
  - 맥락(`ctx`)에 `seccompProfile: string`을 더한다.
- Modify: `packages/cli/src/main.ts`(`seccompProfile: () => join(distDir, SECCOMP_FILE)`. CLI 쪽 상수 `SECCOMP_FILE = 'seccomp.json'`은 `docker-args.ts`에 둔다)
- Modify: `packages/cli/esbuild.mjs`(`dist/seccomp.json`을 `sbuildSeccompJson()`으로 쓴다)
- Modify: `packages/cli/package.json` `files`(`dist/seccomp.json`)
- Modify: `scripts/check-cli-pack.mjs`, `scripts/check-cli-pack.test.mjs`
- Test: `packages/cli/test/docker-args.test.ts`, 명령 시험(`test/fake-docker.ts`를 쓰는 것), `packages/cli/test/docker.integration.test.ts`
- Modify: `docs/cli.md`, `docs/operations/plaintext-locations.md`(CLI 컨테이너도 막음), `AGENTS.md` 82행(CLI는 `docker-args.ts`의 `common`)

**Interfaces:**
- Consumes: Task 1의 `SECCOMP_FILE`, `sbuildSeccompJson()`. 단 `src/`는 `scripts/`를 import하지 않는다. 이름은 CLI 쪽 상수로 따로 두고, 시험이 두 값이 같은지 본다.
- Produces:
  - `helperRunArgs({ …, seccompProfile })`, `buildRunArgs({ …, seccompProfile })`, `appRunArgs({ …, seccompProfile })`. 셋 모두 `--security-opt` 값이 `['no-new-privileges', 'seccomp=<seccompProfile>']` 순서다.
  - 빈 경로나 NUL이 든 경로는 `TypeError('invalid seccompProfile')`.

- [ ] **Step 1: 실패하는 시험을 쓴다.**
  - `docker-args.test.ts`:
    - 69행의 기대값을 `['no-new-privileges', 'seccomp=/opt/sbuild/dist/seccomp.json']`로 바꾼다(세 함수 모두).
    - 89행의 허용 옵션 집합은 그대로 둔다. `--security-opt`가 이미 들어 있다.
    - `every container gets the seccomp profile`과 `an empty or NUL seccomp path is refused`를 더한다.
    - `SECCOMP_FILE`이 `scripts/lib/seccomp.mjs`의 값과 같다.
  - 명령 시험: 가짜 Docker로 `sbuild build`와 `sbuild run`을 돌린다. 그때 받은 모든 `run` 인자에 `seccomp=<deps가 준 경로>`가 있다.
  - `check-cli-pack.test.mjs`:
    - `dist/seccomp.json`이 없는 묶음은 실패한다.
    - 내용이 `sbuildSeccompJson()`과 다른 묶음도 실패한다.
  - `docker.integration.test.ts`(`SBUILD_DOCKER_TESTS=1`):
    - 31행 빌드 명령의 셸에 `(ulimit -c 0) 2>/dev/null && echo core:lowered > out/core.txt || echo core:refused > out/core.txt`를 더한다.
    - 앱 쪽 `run.sh`에도 같은 줄을 더한다.
    - 기대값은 둘 다 `core:refused`이고, 기존 `1 1` 검사는 그대로 둔다.
    - 시험은 `sbuildSeccompJson()`을 임시 파일에 쓰고 그 경로를 의존성으로 준다.

- [ ] **Step 2: 돌려 실패를 본다.** Run: `pnpm --filter @sbuild/cli test`, `node --test scripts/check-cli-pack.test.mjs`. Expected: FAIL.

- [ ] **Step 3: 구현한다.** Files 목록대로 한다. `checkHostPath(p.seccompProfile, 'seccompProfile')`를 쓴다.

- [ ] **Step 4: 돌려 통과를 본다.** Step 2의 명령 → PASS.

- [ ] **Step 5: 문서를 고친다.**
  - `docs/cli.md`의 컨테이너 조건에 한 줄: 모든 컨테이너가 `dist/seccomp.json`으로 뜨고, 그 안에서 코어 한도를 바꿀 수 없다.
  - `plaintext-locations.md` 47행에 CLI 컨테이너를 더한다.
  - `AGENTS.md` 82행의 CLI 자리를 `common`으로 고친다.

- [ ] **Step 6: 전체 검사를 돌린다.**
  - Run: `pnpm typecheck && pnpm build && pnpm test --workspace-concurrency=1`.
  - Run: `pnpm --filter @sbuild/cli run build:guard && pnpm --filter @sbuild/cli build && node scripts/check-cli-pack.mjs`.
  - Run: `node scripts/test-linux.mjs`. CLI 시험이 Linux에서도 돈다.
  - Run: `SBUILD_DOCKER_TESTS=1 pnpm --filter @sbuild/cli test test/docker.integration.test.ts`. Windows(WSL)에서 돌린 뒤 `%TEMP%\wsl-crashes` 새 파일 0개를 확인한다.
  - 숫자를 PR 본문에 적는다.

- [ ] **Step 7: 커밋하고 PR을 연다.** `feat(cli): seccomp Task 3 CLI 컨테이너의 코어 한도 고정`.

---

### Task 4: 실측과 보고서

**Files:**
- Create: `docs/superpowers/reports/<측정일>-seccomp-e2e.md`
- Modify: `docs/operations/plaintext-locations.md` 47행(실측 근거와 보고서 링크)

**Interfaces:**
- Consumes: Task 2·3이 병합된 `master`.
  - 개발 VSIX: `pnpm --filter sbuild-ui package:dev`.
  - CLI: `build:guard`와 `build`.
  - 하네스: `m3a.mjs`, `m3b.mjs`(`scripts/e2e/README.md`).
- Produces: 보고서. 열린 한계를 닫는 근거.

- [ ] **Step 1: 측정 전 상태를 적는다.**
  - 판: Docker 엔진, `sbuild-ui`, `sbuild-workspace`, `@sbuild/cli`.
  - `%TEMP%\wsl-crashes`의 파일 이름 목록.
  - 프로젝트 라벨 컨테이너 0개.

- [ ] **Step 2: `pnpm images:test`.** 일곱 언어의 11번 결과 줄을 보고서에 옮긴다.

- [ ] **Step 3: 봉인 빌드·실행.** `node scripts/e2e/m3a.mjs run`(기본 대상 모두)을 돌린다. R1–R7 판정과 `wsl-crashes` 새 파일 수를 적는다.

- [ ] **Step 4: 편집기 14회차.** `m3b.mjs prepare`/`clone`/`launch`로 돌리고, 회차마다 새 격리 프로필과 새 클론을 쓴다.
  - 큐: `queue-<id>.json`을 일곱 언어 × Cursor·VS Code로 돈다.
  - 판정: 각 회차의 단계 결과를 그 언어의 최근 보고서와 견준다(M5-B1–B4, M3-B, W9.2 언어 기능). 새로 실패한 단계가 없어야 한다. 받아들인 상태(예: Cursor·Python의 `b1-one-python-language-server`)는 그대로 적는다.
  - 양성 대조: 회차 하나에서 세션 중에 호스트에서 `docker exec <컨테이너> bash -c 'ulimit -S -c 0'`을 한 번 부른다. 거부되는지 본다. 결과에는 종료 코드만 적는다.
  - 새로 실패한 단계가 이 프로필 때문이면 멈추고 원인을 적는다. 고칠 길이 프로필을 넓히는 것뿐이면 요청자에게 묻는다.
- [ ] **Step 5: 정리하고 보고서를 쓴다.**
  - 측정 뒤 상태를 확인한다: 새 `wsl-crashes` 파일 0개, 남은 컨테이너 0개, 격리 프로필 `m3b.mjs cleanup`.
  - `plaintext-locations.md` 47행에 근거를 채운다.
  - 커밋하고 PR을 연다: `docs(report): seccomp Task 4 코어 한도 고정 실측`.
