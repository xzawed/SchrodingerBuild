# 코어 덤프 한도 고정(seccomp) 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 컨테이너 안의 프로세스가 코어 덤프 한도(`RLIMIT_CORE`)를 바꾸지 못하게 하는 seccomp 프로필을 모든 컨테이너에 건다. 대상은 개발 컨테이너와 CLI의 도우미·빌드·앱 컨테이너다. 지금은 프로세스가 자기 soft 한도를 0으로 내릴 수 있고, 그 뒤 비정상 종료하면 메모리 전체가 WSL을 거쳐 호스트의 `%TEMP%\wsl-crashes`로 간다. 이 열린 한계(`docs/operations/plaintext-locations.md` "컨테이너 프로세스의 충돌 덤프")를 닫는다.

**Architecture:**
- 프로필은 Docker 기본 프로필의 사본에서 만든다. 사본은 Docker Engine 29.10.1이 vendoring한 `moby/profiles/seccomp` v0.3.0의 `default.json`이고, 고치지 않고 둔다. 바꾸는 것은 `setrlimit`·`prlimit64`의 무조건 허용을 조건부 허용 규칙으로 바꾸는 것뿐이다. 나머지 규칙은 기본 프로필과 같다.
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
- 거부: 처음 계획의 조건부 허용 셋(`setrlimit`는 `arg0 != 4`, `prlimit64`는 `arg1 != 4`이거나 `arg2 == 0`). 아래 "절단 우회" 뒤에 지금의 규칙으로 바꿨다.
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
- 거부 프로필에 엔진이 모르는 이름 둘을 넣어 봤다. 하나는 허용 항목에, 하나는 따로 둔 `SCMP_ACT_ERRNO` 항목에 넣었다. 컨테이너는 그대로 떴고, 바꾸기 거부도 그대로였다. 엔진 29.10.1은 모르는 이름을 건너뛴다. 더 오래된 엔진은 재지 않았다.
- `ulimit -H -c 0`은 기본 프로필에서도 `Invalid argument`였다. soft 1이 새 hard 0보다 커서 커널이 거부한다. 그래서 프로필의 효과를 보는 검사로 쓰지 않는다.
- **절단 우회(Cursor Security Agent 지적 뒤, 같은 날):** 같은 컨테이너에서 원시 호출로 쟀다.
  - 커널은 `resource`를 `unsigned int`로 받아 하위 32비트만 쓴다. seccomp는 64비트 인자 전체를 비교한다.
  - 그래서 `resource = (1<<32)|4`로 부르면 `!= 4` 규칙을 지난다. `setrlimit`와 `prlimit64` 모두 한도를 0으로 내렸다. 처음 계획의 규칙은 열린 한계를 닫지 못한다.
  - 지금의 규칙(비트마다 `SCMP_CMP_MASKED_EQ`, "계획에서 정한 값")에서는 둘 다 `EPERM`이었다.
  - 상위 비트 넷(0, `1<<32`, `1<<40`, `1<<63`)과 하위 값 0–15를 짝지어 두 호출로 모두 128번 불렀다. 지금 값으로 다시 쓰는 호출이라 아무것도 바꾸지 않는다. 하위 32비트가 4인 호출만 거부됐고, 나머지는 성공했다.
  - 한 항목에 같은 인자의 조건 둘(상위 32비트가 0, 그리고 `!= 4`)을 건 규칙도 재 봤다. 4를 바꾸는 호출까지 모두 허용했다. libseccomp는 한 규칙 안에서 같은 인자의 비교를 하나만 지원한다(`seccomp_rule_add` 설명서, Grok 2차 검토). 그래서 항목마다 인자 조건은 하나만 둔다.
  - 일곱 개발 이미지 모두 `perl`이 있다. `images:test` 11번이 이 원시 호출을 `perl`의 `syscall`로 부른다.

## 계획에서 정한 값

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 막는 호출 | `RLIMIT_CORE`(4)를 바꾸는 호출만 막는다. `setrlimit`는 `arg0`의 하위 32비트가 4가 아닐 때만 허용한다. `prlimit64`는 `arg1`의 하위 32비트가 4가 아니거나 `arg2 == 0`(새 한도 없음, 곧 읽기)일 때만 허용한다. <br>"하위 32비트가 4가 아니다"는 "비트 0–31 가운데 하나가 4의 그 비트와 다르다"와 같다. 그래서 비트마다 `SCMP_CMP_MASKED_EQ` 허용 항목을 하나씩 둔다. 비트 `b`(값 `2^b`)의 조건은 `value` = `2^b`이고, `valueTwo`는 `b`가 2면 0, 아니면 `2^b`다. 이름마다 32개, 읽기 1개로 모두 65개 항목이다. 항목마다 인자 조건은 하나다. <br>모두 `SCMP_ACT_ALLOW`이고, 맞는 항목이 없으면 기본 동작(`SCMP_ACT_ERRNO`, `defaultErrnoRet` 1 = `EPERM`)이다 | 열린 한계 문단이 정한 방법이다. 조건부 허용은 Docker 기본 프로필이 `personality`·`clone`에 쓰는 방식과 같다(`clone`도 `MASKED_EQ`다). 한도 읽기와 다른 자원(예: Go·JVM이 올리는 `RLIMIT_NOFILE`)은 그대로다. `RLIMIT_CORE`는 x86_64와 arm64 모두 4다(asm-generic) <br>`!= 4`(`SCMP_CMP_NE`)는 64비트 전체를 비교하므로 상위 32비트를 채운 값이 지나간다(스파이크 "절단 우회"). 막는 항목(`SCMP_ACT_ERRNO`)을 따로 두는 길은 쓰지 않는다. 같은 호출에 허용 항목과 거부 항목이 함께 맞으면 어느 쪽이 이기는지를 libseccomp의 규칙 병합에 기대게 된다. 허용 항목만으로 닫히고, 그 꼴을 실측했다. `arg2 == 0`은 64비트 전체 비교가 맞다. 커널도 포인터 전체를 본다 |
| 막을 때 돌려주는 값 | `EPERM`. 성공처럼 돌려주지 않는다 | 스파이크에서 `errnoRet: 0`은 효과가 없었다. 한도 1은 이미 "덤프 없음"이라, 덤프를 끄려고 0으로 내리던 프로그램이 바라는 결과는 그대로다. 실패를 치명적으로 보는 프로그램은 Review Focus 1 |
| 원천 | `scripts/lib/seccomp/moby-default.json`은 사본이고 고치지 않는다. 출처는 `moby/moby`의 `docker-v29.10.1` 태그, `vendor/github.com/moby/profiles/seccomp/default.json`(`vendor/modules.txt`: `github.com/moby/profiles/seccomp v0.3.0`)이다. sha256 `6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6`을 시험이 고정한다 | Docker의 기본 프로필은 엔진에 들어 있어 API로 받을 수 없다. 사용자 프로필은 기본 프로필에 더해지지 않고 그것을 대신한다. 그래서 전체 사본이 있어야 한다. PID 1(`sbuild-watch`)이 필터를 더 거는 방법도 쓸 수 없다. `docker exec`로 뜬 프로세스는 PID 1의 필터를 받지 않는다(Grok 검토). 갱신은 파일과 해시를 같은 PR에서 바꾸는 일이다(운영 문서에 절차) |
| 엔진 판과 어긋남 | 엔진 판으로 막지 않는다. 판을 확인하지 않고, 어긋남의 두 방향을 운영 문서에 적는다(Review Focus 2) | Grok은 고정한 판이 아니면 시작을 거부하자고 했다. 받아들이지 않는다. Docker Desktop은 스스로 갱신되므로, 갱신할 때마다 모든 세션이 시작하지 못하게 된다. 엔진이 모르는 이름은 건너뛴다(스파이크). 그래서 오래된 엔진에서 시작이 실패할 것으로 보지 않는다 |
| 결과 파일 | 저장소에 넣지 않는다. 빌드가 만든다. 이름은 `seccomp.json`이고 확장은 `resources/seccomp.json`, CLI는 `dist/seccomp.json`이다. 둘 다 이미 git이 무시한다 | 원천이 하나이고 결과는 만든 것이라, 둘이 어긋날 수 없다 |
| 인자 자리 | 개발 컨테이너는 `run-flags.json`의 고정 인자 바로 뒤에 `--security-opt`와 `seccomp=<경로>`를 둔다. CLI는 `COMMON`의 `no-new-privileges` 바로 뒤에 둔다. `run-flags.json`에는 넣지 않는다 | 경로는 설치 위치라 고정 파일에 쓸 수 없다. `test-images.mjs`는 `run-flags.json` 뒤에 같은 두 인자를 붙인다 |
| 경로 검사 | 확장의 `runArgs`와 CLI 셋 모두, 절대 경로이고 NUL이 없을 때만 받는다. 그래서 `unconfined`(Docker가 "필터 없음"으로 읽는 값)는 들어갈 수 없다. 파일이 있는지는 미리 보지 않는다 | Docker CLI가 파일을 열지 못하면 시작하지 않는다(fail closed). 빠지는 길은 묶음뿐이므로 묶음 쪽에서 막는다. VSIX는 `check-vsix-resources`(Task 2), CLI는 `check-cli-pack`(Task 3)이 막는다 |
| VSIX 검사 | 새 스크립트 `scripts/check-vsix-resources.mjs [vsix]`. VSIX(zip)의 중앙 디렉터리를 읽어 다음을 본다. CI와 `release-vsix.yml`이 패키징 바로 뒤에 돌린다 <br>- `extension/resources/seccomp.json`이 있다. <br>- 풀어낸 내용이 `sbuildSeccompJson()`과 같다. | `.vscodeignore` 줄만 보는 시험은 파일이 실제로 묶음에 들어갔는지 보지 못한다(Grok 검토). 사용자가 받는 파일은 릴리스 워크플로가 만든 VSIX다 |
| 판 올림 | 없다. `images/`와 작업 공간 번들을 바꾸지 않는다. 도우미 이미지 태그는 `dist/helper` 내용의 해시라 그대로다 | AGENTS.md "지켜야 할 규칙". 태그 `v0.2.5`가 이미 있으므로 다음 릴리스가 `sbuild-ui`와 `@sbuild/cli`의 판을 올린다(로드맵 10.1 "판과 태그") |
| 로그 | 프로필 경로를 확장과 CLI의 로그에 쓰지 않는다. 기본 이미지의 `docker run`이 실패하면 확장은 Docker의 stderr를 로그에 붙인다(`dockerRunFailureLog`). 그 stderr에서 프로필 경로를 `<seccomp profile>`로 바꾼다 | 경로에 Windows 사용자 이름이 든다. 비밀값은 아니지만 남길 까닭이 없다. 프로필을 열지 못한 Docker 오류는 경로를 담는다(Grok 검토). stderr 전체를 빼지 않는 까닭은 기본 이미지의 실패 원인을 남기려는 지금의 판단을 지키기 위해서다. **[2026-12-27 구현]** 이제 stderr를 붙이지 않는다. 아는 실패는 고정된 말로, 나머지는 종료 코드로만 남긴다(`docs/extension.md` "Docker가 실패할 때 출력 창에 남는 것") |
| 실측 범위 | `images:test`는 일곱 언어 모두. CLI 실제 Docker 시험은 로컬(WSL)과 CI. `m3a.mjs run`은 기본 대상 모두. `m3b`는 기존 큐(`queue-<id>.json`)로 모두 11회차다 <br>- Cursor: 일곱 언어 <br>- VS Code: C/C++, Java, C#, Python | 이 프로필은 편집기와 상관없이 컨테이너에 걸린다. 위험은 언어 서버나 디버거가 `EPERM`을 치명적으로 보는 것이다. 각 언어는 한 편집기에서 전체 큐(언어 기능, 시험, 디버그)를 돈다. 컨테이너 안 도구가 편집기마다 다른 언어는 VS Code에서도 돈다 <br>- C/C++: 묶음 <br>- Java: 디버그 짝 <br>- C#: 포크 VSIX <br>- Python: Cursor는 `cursorpyright`를 함께 돌린다 <br>Grok은 14회차가 많다고 봤다. Go·Rust·Node.js는 두 편집기의 컨테이너 안 도구가 같다. i386·x32 호출과 arm64 컨테이너는 재지 않는다(한계) |
| 브랜치와 제목 | `feat/seccomp-t<N>-<slug>`. 제목 예: `feat(scripts): seccomp Task 1 코어 한도 프로필` | AGENTS.md "작업 방식" |

## Grok 검토 (2026-12-14, 계획 PR #201)

High 1, Medium 6, Low 1이었다. 코드와 실측으로 확인한 뒤 아래처럼 처리했다.

- **반영한 것:**
  - CLI Docker 시험의 표식을 stdout으로 낸다.
  - 11번은 `EPERM`을 요구한다. `ulimit -H` 검사는 뺀다. `prlimit`이 없으면 실패로 친다.
  - 빠진 연결 지점을 더한다: `CommandDeps`(`job.ts`), `command-fixtures.ts`, `agent-layer1.test.ts`.
  - VSIX 안을 보는 `check-vsix-resources`를 더한다. `copy-resources.mjs`에서 프로필을 쓰는 순서를 정한다.
  - 실패 로그의 stderr에서 프로필 경로를 가린다.
  - CLI도 절대 경로를 요구해 `unconfined`를 막는다.
  - 실측을 11회차로 줄인다.
- **받아들이지 않은 것:**
  - 엔진 판을 고정하자는 제안: "계획에서 정한 값"의 "엔진 판과 어긋남" 줄.
  - 오래된 엔진에서 모르는 이름 때문에 시작이 실패한다는 주장: 29.10.1에서 재 보니 건너뛰었다(스파이크).
- **한계로 적는 것:**
  - i386·x32 호출과 arm64 컨테이너는 실측하지 않는다. 규칙의 `RLIMIT_CORE` 값 4는 `archMap`의 모든 아키텍처에서 같다.
  - 하네스가 직접 띄우는 측정용 컨테이너(`m3a.mjs`, `m3b.mjs`)는 제품 컨테이너가 아니라 이 계획 밖이다.

## Cursor Security Agent 검토 (2026-12-14, 계획 PR #201)

Severity HIGH 1건이었다. 계획의 `!= 4` 규칙은 상위 32비트를 채운 `resource`로 지나갈 수 있다는 지적이다. 커널은 하위 32비트만 쓴다. 지적대로 재현했고(스파이크 "절단 우회"), 아래처럼 반영했다.
- "막는 호출"을 비트마다의 `MASKED_EQ` 규칙으로 바꿨다.
- Task 1의 판정기는 64비트(`BigInt`)로 `MASKED_EQ`를 계산한다. 시험에 상위 비트를 채운 값을 더했다.
- Task 2의 `images:test` 11번이 상위 비트를 채운 원시 호출(`setrlimit`, `prlimit64`)도 거부되는지 본다.

바꾼 규칙은 Grok이 다시 읽었다(2차 검토, 같은 날). 우회는 없다고 봤다.
- 비트마다의 `MASKED_EQ`는 x86_64와 arm64에서 "하위 32비트가 4가 아니다"와 같다. 높은 비트는 어느 마스크에도 없다.
- `prlimit64`의 `arg2 == 0`은 안전하다. 커널도 포인터 전체로 NULL을 가린다. 호환(i386, arm32) 진입은 레지스터를 0으로 넓힌 뒤 seccomp를 거친다.
- 고정한 기본 프로필에서 `RLIMIT_CORE`를 바꿀 수 있는 이름은 `setrlimit`·`prlimit64`뿐이다. `/proc/<pid>/limits`에는 쓰기가 없다. `ptrace`로 다른 프로세스에 심은 호출도 x86_64에서는 같은 필터를 거친다.
- Low 둘을 반영했다.
  - 11번의 원시 호출은 `perl` 자식 프로세스에서 돈다. 뒤의 "PID 1과 셸의 한도 1 1" 검사는 그 자식의 한도를 보지 못한다. 그래서 같은 `perl`이 호출 뒤 자기 `/proc/self/limits`를 읽는다.
  - 판정기 시험에 `prlimit64`의 `[0, 4, 1n << 32n]`(하위 32비트가 0인, 0이 아닌 포인터)을 거짓으로 더했다. 읽기 규칙을 잘못 하위 32비트로 비교하면 이 시험이 잡는다.
- 한계로 적는 것(arm64): arm64의 seccomp는 `setrlimit`의 첫 인자를 `orig_x0`에서 읽는다. 추적자가 진입 정지에서 `x0`만 바꾸면 필터가 본 자원과 커널이 쓰는 자원이 다를 수 있다. 커널 쪽 문제라 프로필로 막을 수 없다. `prlimit64`(자원이 `x1`)는 해당하지 않는다. arm64 컨테이너는 재지 않는다("실측 범위").
  - **[2027-01-02 M15]** 이 우회는 커널의 결함(CVE-2026-90347)이고, 그것을 고치지 않은 arm64 커널에서만 열려 있다. arm64 커널 둘(6.8.0-155-generic, 7.0.0-1020-azure)에서 추적자가 `x0`을 바꿔 쟀더니 우회되지 않았다. 필터와 커널이 바뀐 값을 함께 봤고, 코어 한도로 끝나는 호출은 거부됐다. arm64 컨테이너의 계약 시험도 그때 쟀다(`docs/superpowers/reports/2027-01-02-m15-e2e.md`).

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
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm -r --workspace-concurrency=1 test`(`pnpm test --workspace-concurrency=1`은 플래그를 vitest로 넘겨 실패한다), 바꾼 `node --test` 파일. Task 2는 VSIX 패키징 뒤 `node scripts/check-dev-hooks.mjs`와 `pnpm images:test`를 돌린다. Task 3은 `build:guard`·`build` 뒤 `node scripts/check-cli-pack.mjs`와 실제 Docker 시험을 돌린다. 숫자를 PR 본문에 적는다.

## Review Focus

1. **바꾸기가 거부되면 멈추는 프로그램:** 사용자는 컨테이너 안의 도구가 그대로 돌기를 기대한다.
   - GnuPG의 `disable_core_dumps`는 `EPERM`을 받으면 `log_fatal`로 끝난다. 제품은 컨테이너 안에서 gpg를 쓰지 않고, 호스트 GPG 전달은 지운다(`HOST_FORWARD_CLEANUP_SCRIPT`).
   - 그 밖에 이런 프로그램이 일곱 언어의 언어 서버, 디버거, 시험 도구에 있는지는 Task 4의 11회차로 본다.
   - 확인된 것은 Task 2가 `docs/extension.md`에, 덤프를 끄려는 프로그램이 실패를 볼 수 있다는 것은 `docs/cli.md`에(Task 3) 적는다.
2. **Docker 엔진 판과 사본이 어긋남:** 사용자는 Docker를 올려도 그대로 돌기를 기대한다. 어긋남은 두 방향이다.
   - 엔진이 더 새것: 새 기본 프로필이 허용한 호출은 이 프로필에서 `EPERM`이다. 새 기본 프로필이 새로 막은 호출은 이 프로필에서 그대로 허용된다. 그래도 29.10.1의 기본 프로필보다 넓어지지는 않는다.
   - 엔진이 더 오래된 것: 모르는 이름은 건너뛴다(스파이크, 29.10.1에서 잼).
   - Task 1의 시험이 사본의 해시를 고정해, 사본이 바뀌면 사람이 본다.
   - Task 2가 `docs/operations/plaintext-locations.md`에 두 방향과 갱신 절차를 적는다. 절차는 새 엔진의 `default.json`으로 사본과 해시를 바꾸고, `images:test`와 실측을 다시 하는 것이다.
   - Task 4는 잰 엔진 판을 보고서에 적는다.
3. **묶음에 프로필이 빠짐:** 사용자는 설치한 확장과 CLI가 바로 돌기를 기대한다. 빠지면 모든 시작이 Docker 오류로 끝난다.
   - Task 2:
     - `pinned.test.mjs`에 `.vscodeignore`가 `!resources/seccomp.json`을 허용하는지 보는 시험을 더한다.
     - `check-vsix-resources`가 패키징한 VSIX 안의 파일과 내용을 본다(CI와 릴리스).
   - Task 3: `check-cli-pack`이 묶음에 `dist/seccomp.json`이 있고 원천에서 만든 내용과 같은지 본다.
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
  - 만드는 방법: 그 항목의 `names`에서 두 이름을 빼고, 그 항목 바로 뒤에 규칙 65개를 넣는다("계획에서 정한 값"의 "막는 호출"). 순서는 `setrlimit` 32개(비트 0–31), `prlimit64` 32개, 읽기 1개다.
    - 비트 규칙의 인자 조건: `{ index, value: 2 ** b, valueTwo: b === 2 ? 0 : 2 ** b, op: 'SCMP_CMP_MASKED_EQ' }`. `index`는 `setrlimit`가 0, `prlimit64`가 1이다.
    - 읽기 규칙의 인자 조건: `{ index: 2, value: 0, op: 'SCMP_CMP_EQ' }`.
    - 값은 모두 `2^31` 이하라 JSON 숫자로 정확하다.
  - `sbuildSeccompJson(): string`. 사본을 읽고 sha256이 `UPSTREAM.sha256`과 다르면 던진다. `JSON.stringify(coreLockedProfile(upstream), null, 2) + '\n'`을 돌려준다.
  - Task 2·3이 `SECCOMP_FILE`과 `sbuildSeccompJson`을 쓴다.

- [ ] **Step 1: 실패하는 시험을 쓴다.** `scripts/lib/seccomp.test.mjs`(`node:test`, `node:assert/strict`).
  - 시험 안에 작은 판정기 `allows(profile, name, args)`를 둔다. `includes`·`excludes`가 없는 `SCMP_ACT_ALLOW` 항목 가운데, `names`에 그 이름이 있고 모든 인자 조건이 맞는 것이 있으면 참이다. 인자와 비교는 64비트 `BigInt`로 한다. `SCMP_CMP_EQ`·`SCMP_CMP_NE`는 값 전체를, `SCMP_CMP_MASKED_EQ`는 `(arg & value) === valueTwo`를 본다. 모르는 `op`가 있으면 던진다.
  - `the upstream copy is the pinned file`: 사본의 sha256이 `UPSTREAM.sha256`.
  - `RLIMIT_CORE cannot be changed`:
    - `allows(p, 'setrlimit', [4])` 거짓, `allows(p, 'setrlimit', [7])` 참.
    - 상위 비트를 채운 4도 거짓이다: `(1n << 32n) | 4n`, `(1n << 63n) | 4n`, `0xffffffff00000004n`. `setrlimit`의 `arg0`와 `prlimit64`의 `arg1` 모두 본다(`prlimit64`는 `[0, v, 1]`).
    - 하위 값 0–63 가운데 4가 아닌 것은 모두 참이고, `(1n << 32n) | 7n`도 참이다.
    - `allows(p, 'prlimit64', [0, 4, 1n << 32n])` 거짓(0이 아닌 포인터는 하위 32비트가 0이어도 쓰기다).
    - `allows(p, 'prlimit64', [0, 4, 1])` 거짓, `allows(p, 'prlimit64', [0, 4, 0])` 참(읽기).
    - `allows(p, 'prlimit64', [123, 4, 1])` 거짓(다른 프로세스), `allows(p, 'prlimit64', [0, 7, 1])` 참.
    - `allows(p, 'getrlimit', [4])` 참.
  - `each added rule has one argument condition`: 더한 65개 항목마다 `args`의 길이가 1이다(스파이크: 같은 인자에 조건 둘을 건 항목은 모두 허용했다).
  - `nothing else differs from the upstream profile`:
    - 결과에서 더한 규칙 65개를 뺀 `syscalls`가 사본의 `syscalls`(첫 허용 항목에서 두 이름만 뺀 것)와 깊게 같다.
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
- Modify: `packages/ext-ui/src/container.ts`의 `dockerRunFailureLog`(인자 `seccompProfile?: string`. stderr의 그 경로를 `<seccomp profile>`로 바꾼다)와 `local-window.ts`의 그 호출
- Modify: `packages/ext-ui/scripts/copy-resources.mjs`(`resources/seccomp.json`을 `sbuildSeccompJson()`으로 쓴다. `rmSync`와 `mkdirSync` 뒤에 쓴다)
- Modify: `packages/ext-ui/.vscodeignore`(`!resources/seccomp.json`)
- Create: `scripts/check-vsix-resources.mjs`, Test: `scripts/check-vsix-resources.test.mjs`
- Modify: `.github/workflows/ci.yml`
  - 58행 `node --test` 줄에 위 시험을 더한다.
  - 56행 `check-dev-hooks` 뒤에 `node scripts/check-vsix-resources.mjs`를 더한다.
- Modify: `.github/workflows/release-vsix.yml`(24행 `check-dev-hooks` 뒤에 같은 줄), `scripts/release-workflows.test.mjs`(그 단계가 업로드보다 앞에 있다)
- Test: `packages/ext-ui/scripts/pinned.test.mjs`(새 시험), `packages/ext-ui/test/container.test.ts`
- Modify: `packages/ext-ui/test/agent-layer1.test.ts` 410행 `runArgs`(opt-in 실제 Docker 시험. `sbuildSeccompJson()`을 임시 파일에 써서 그 경로를 준다)
- Modify: `images/test-images.mjs`
  - `RUN_FLAGS`로 띄우는 모든 `docker run`에 같은 두 인자를 붙인다. `bindLocation`(1000행)은 제품 인자가 아닌 파일 시스템 시험이라 그대로다.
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
    - `a docker run failure log hides the seccomp profile path`: 아래 입력에서 결과에 그 경로가 없고 `<seccomp profile>`과 `exited 125`가 있다.
      - `dockerRunFailureLog({ code: 125, stderr: 'docker: opening seccomp profile (C:\\Users\\홍 길동\\x\\seccomp.json) failed', custom: false, importing: false, seccompProfile: 'C:\\Users\\홍 길동\\x\\seccomp.json' })`
  - `pinned.test.mjs`의 `the seccomp profile is allowed into the VSIX by .vscodeignore`: `.vscodeignore`의 줄에 `!resources/seccomp.json`이 있다.
  - `check-vsix-resources.test.mjs`: 시험이 `node:zlib`의 `deflateRawSync`·`crc32`로 작은 zip을 만든다. 중앙 디렉터리가 있는 deflate 항목이다.
    - `a VSIX without the profile fails`: 실패한다.
    - `a VSIX whose profile differs fails`: 실패한다.
    - `a VSIX with the generated profile passes`: 통과한다.
    - `a non-zip file fails`: 실패한다.
    - 스크립트는 함수 `checkVsix(bytes: Buffer): { ok: boolean; reason?: string }`를 내보내고, 시험은 그 함수를 부른다. 명령으로 부르면 인자가 없을 때 `packages/ext-ui/dist/sbuild-ui.vsix`를 본다.

- [ ] **Step 2: 돌려 실패를 본다.** Run: `pnpm --filter sbuild-ui test test/container.test.ts`, `node --test packages/ext-ui/scripts/pinned.test.mjs scripts/check-vsix-resources.test.mjs`. Expected: FAIL.

- [ ] **Step 3: 구현한다.** Files 목록대로 한다.
  - `runArgs`는 경로를 `path.win32.isAbsolute` 또는 `path.posix.isAbsolute`로 검사한다. 확장은 Windows·macOS·Linux 호스트에서 돈다.
  - `local-window.ts`는 경로를 로그에 쓰지 않는다. `dockerRunFailureLog`를 부를 때 같은 경로를 `seccompProfile`로 넘긴다. 그 함수는 stderr의 모든 그 경로를 `split`/`join`으로 바꾼 뒤 지금처럼 붙인다.

- [ ] **Step 4: 돌려 통과를 본다.** Step 2의 명령 → PASS.

- [ ] **Step 5: `images:test`를 넓힌다.**
  - 프로필을 붙이는 곳: 처음에 `sbuildSeccompJson()`을 `os.tmpdir()`의 `sbuild-seccomp-<pid>.json`에 쓴다. `RUN_FLAGS`를 쓰는 모든 `docker run`에 `--security-opt`와 `seccomp=<그 파일>`을 붙인다. 끝에 파일을 지운다(실패해도).
  - 11번 스크립트에 아래를 더한다. 결과 줄에는 참·거짓과 개수만 쓴다.
    - `ulimit -S -c 0`이 0이 아닌 코드로 끝나고, 출력에 `Operation not permitted`가 있다(`refuse soft`). `EPERM`을 요구하는 까닭이 있다. 기본 프로필에서도 실패하는 다른 오류(예: `ulimit -H -c 0`의 `Invalid argument`)로 통과하지 않게 하려는 것이다.
    - `prlimit --pid 1 --core=0:1`도 같다(`refuse prlimit`, 다른 프로세스의 한도, `prlimit64`). `prlimit`이 없는 이미지는 실패로 친다. 일곱 이미지 모두 util-linux가 있는지 이 검사가 확인한다.
    - 상위 32비트를 채운 원시 호출도 거부된다(`refuse high`, Cursor Security Agent 검토). `perl`의 `syscall`로 `setrlimit((1<<32)|4, {0, 1})`과 `prlimit64(0, (1<<32)|4, {0, 1}, NULL)`을 부르고, 둘 다 -1과 `EPERM`이어야 한다. 같은 `perl` 프로세스가 그 뒤 자기 `/proc/self/limits`를 읽어, 코어 한도가 1 1이어야 한다(Grok 2차 검토). 호출 번호는 `uname -m`으로 고른다(x86_64: 160·302, aarch64: 164·261). 다른 아키텍처나 `perl`이 없는 이미지는 실패로 친다.
    - `ulimit -S -n 256`이 0으로 끝난다(다른 자원).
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
  - Run: `pnpm typecheck && pnpm build && pnpm -r --workspace-concurrency=1 test`. 이어서 `node --test scripts/lib/seccomp.test.mjs packages/ext-ui/scripts/pinned.test.mjs`.
  - Run: `pnpm --filter sbuild-ui package && node scripts/check-dev-hooks.mjs && node scripts/check-vsix-resources.mjs`.
  - Run: `pnpm images:test`. Expected: 일곱 언어 모두 11번을 포함해 통과.
  - 숫자를 PR 본문에 적는다.

- [ ] **Step 8: 커밋하고 PR을 연다.** `feat(ext-ui): seccomp Task 2 개발 컨테이너의 코어 한도 고정`.

---

### Task 3: CLI 컨테이너

**Files:**
- Modify: `packages/cli/src/docker-args.ts`
  - `COMMON`을 `function common(seccompProfile: string): string[]`로 바꾼다.
  - `helperRunArgs`·`buildRunArgs`·`appRunArgs`의 인자에 `seccompProfile: string`을 더한다.
- Modify: `packages/cli/src/job.ts` 10행 `CommandDeps`(`seccompProfile(): string`)
- Modify: `packages/cli/src/build-command.ts`, `packages/cli/src/run-command.ts`(맥락 `ctx`에 `seccompProfile: string`을 싣고 세 함수에 넘긴다)
- Modify: `packages/cli/test/command-fixtures.ts` 136행의 `deps`(`seccompProfile: () => <절대 경로>`)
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
  - 빈 경로, NUL이 든 경로, 절대 경로가 아닌 값(`unconfined` 포함)은 `TypeError('invalid seccompProfile')`. 절대 경로 검사는 `node:path`의 `isAbsolute`(CLI가 도는 호스트의 규칙)다.

- [ ] **Step 1: 실패하는 시험을 쓴다.**
  - `docker-args.test.ts`:
    - 69행의 기대값을 `['no-new-privileges', 'seccomp=/opt/sbuild/dist/seccomp.json']`로 바꾼다(세 함수 모두).
    - 89행의 허용 옵션 집합은 그대로 둔다. `--security-opt`가 이미 들어 있다.
    - `every container gets the seccomp profile`을 더한다.
    - `an empty, NUL, relative or unconfined seccomp value is refused`를 더한다(`''`, `'/a\0b'`, `'seccomp.json'`, `'unconfined'`).
    - `SECCOMP_FILE`이 `scripts/lib/seccomp.mjs`의 값과 같다.
  - 명령 시험: 가짜 Docker로 `sbuild build`와 `sbuild run`을 돌린다. 그때 받은 모든 `run` 인자에 `seccomp=<deps가 준 경로>`가 있다.
  - `check-cli-pack.test.mjs`:
    - `dist/seccomp.json`이 없는 묶음은 실패한다.
    - 내용이 `sbuildSeccompJson()`과 다른 묶음도 실패한다.
  - `docker.integration.test.ts`(`SBUILD_DOCKER_TESTS=1`): 결과가 실제로 시험에 보이게 한다. CLI가 옮기는 것은 컨테이너의 stdout뿐이다(`job.ts`). 그래서 파일에만 쓴 표식은 시험에 보이지 않는다(Grok 검토).
    - 빌드: 31행 빌드 명령이 `out/limits.txt`를 만든 뒤에 아래를 붙인다. `run.sh`가 그 파일을 stdout으로 내므로 앱 실행 출력에 나온다.
      - `(ulimit -c 0) 2>/dev/null && echo build:core:lowered >> out/limits.txt || echo build:core:refused >> out/limits.txt`
    - 앱: `run.sh`에 `(ulimit -c 0) 2>/dev/null && echo app:core:lowered || echo app:core:refused`를 더한다. 자리는 마지막 `grep` 앞이다.
    - 기대값: 출력에 `build:core:refused`와 `app:core:refused`가 있고, `core:lowered`는 없다. 기존 `1 1` 검사는 그대로 둔다.
    - 시험은 `sbuildSeccompJson()`을 임시 파일에 쓰고 그 경로를 의존성으로 준다.

- [ ] **Step 2: 돌려 실패를 본다.** Run: `pnpm --filter @sbuild/cli test`, `node --test scripts/check-cli-pack.test.mjs`. Expected: FAIL.

- [ ] **Step 3: 구현한다.** Files 목록대로 한다. `checkHostPath(p.seccompProfile, 'seccompProfile')` 뒤에 `isAbsolute` 검사를 더한 `checkSeccompProfile`을 쓴다.

- [ ] **Step 4: 돌려 통과를 본다.** Step 2의 명령 → PASS.

- [ ] **Step 5: 문서를 고친다.**
  - `docs/cli.md`의 컨테이너 조건에 한 줄: 모든 컨테이너가 `dist/seccomp.json`으로 뜨고, 그 안에서 코어 한도를 바꿀 수 없다.
  - `plaintext-locations.md` 47행에 CLI 컨테이너를 더한다.
  - `AGENTS.md` 82행의 CLI 자리를 `common`으로 고친다.

- [ ] **Step 6: 전체 검사를 돌린다.**
  - Run: `pnpm typecheck && pnpm build && pnpm -r --workspace-concurrency=1 test`.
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

- [ ] **Step 4: 편집기 11회차.** `m3b.mjs prepare`/`clone`/`launch`로 돌리고, 회차마다 새 격리 프로필과 새 클론을 쓴다.
  - 큐(`queue-<id>.json`):
    - Cursor: 일곱 언어.
    - VS Code: C/C++, Java, C#, Python("계획에서 정한 값"의 "실측 범위").
  - 판정: 각 회차의 단계 결과를 그 언어의 최근 보고서와 견준다(M5-B1–B4, M3-B, W9.2 언어 기능). 새로 실패한 단계가 없어야 한다. 받아들인 상태(예: Cursor·Python의 `b1-one-python-language-server`)는 그대로 적는다.
  - 양성 대조: 회차 하나에서 세션 중에 호스트에서 `docker exec <컨테이너> bash -c 'ulimit -S -c 0'`을 한 번 부른다. 거부되는지 본다. 결과에는 종료 코드만 적는다.
  - 새로 실패한 단계가 이 프로필 때문이면 멈추고 원인을 적는다. 고칠 길이 프로필을 넓히는 것뿐이면 요청자에게 묻는다.
- [ ] **Step 5: 정리하고 보고서를 쓴다.**
  - 측정 뒤 상태를 확인한다: 새 `wsl-crashes` 파일 0개, 남은 컨테이너 0개, 격리 프로필 `m3b.mjs cleanup`.
  - `plaintext-locations.md` 47행에 근거를 채운다.
  - 커밋하고 PR을 연다: `docs(report): seccomp Task 4 코어 한도 고정 실측`.
