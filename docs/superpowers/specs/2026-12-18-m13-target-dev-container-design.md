# M13 대상의 빌드 Dockerfile로 띄우는 편집기 컨테이너 설계

- 작성: 2026-12-18
- 상태: **승인됨(2026-12-18).** 요청자가 권장안대로 승인했다(10장). Grok의 읽기 전용 의견(접근, 덧층이 채울 것, musl, 설정 모양과 실패, 파서·태그 공유, 캐시, 보안, 멈춤 조건과 실측)을 받아 Claude가 정했다. 근거로 든 줄은 코드로 확인했다. Grok과 다르게 정한 곳은 하나다: 환경 이미지 빌드에 `sbuild.containerProxy`의 프록시 빌드 인자를 준다(5.4). Grok이 걱정한 Maven 공식 이미지의 `VOLUME /root/.m2`는 `examples/java`의 다이제스트에 없었다(`Config.Volumes`가 비었다, 2026-12-18 확인). 구현자 점검(설계와 코드만 읽고 계획을 세울 사람의 질문 여섯)을 반영했다: 실패로 멈추면 Dockerfile을 고칠 편집기도 열 수 없다(사용자가 고르는 "이번만 대상 없이 열기", 5.3), 쓸 수 있는 폴더가 `PATH`에 있는 이미지에서 `sbuild`의 고정 스크립트가 심은 도구를 부르는 것(고정 `PATH`, 5.6), tmpfs가 이미지 내용과 덧층 파일을 가리는 것(5.6, 5.7), `targets`의 다른 대상과 판 차이(고른 대상만 검사, 5.2), 파일 단위 오류(5.2). 나머지 하나는 승인 여부라 10장으로 묻는다. 프록시 빌드 인자의 효과를 직접 재어 5.4에 적었다(캐시·기록은 그대로, 이미지 ID와 BuildKit 기록은 다르다). Grok 설계 검토(MUST 3·SHOULD 5·NIT 1)를 반영했다: 프록시 인자와 A3·문구의 모순(5.4, 5.9), `/root` 아래 겹침 검사의 순서(5.7), 언어도 이미지 참조도 아닌 `devImage`의 "대상 없이 열기"(5.2), 고정 환경에 `execArgs`와 로더 변수·`timeout`·`head`(5.6), 조상 링크(5.6), 도우미 번들의 규칙 모듈(5.1), `/usr` 아래 캐시(L17), 빌드 취소·정리·검색 범위의 실측(E9, E12, E13), 2장의 줄 번호. 재검토(MUST 0·SHOULD 7·NIT 1, 모두 문서 안의 어긋남)를 반영했다: 6장의 인자·겹침 문장, L16과 A3, 5.4와 S4, `FROM`의 다이제스트(5.5, S1), E13의 생존 갱신, 겹침 문구의 키 위치, D4·A7·E9의 낱말. 두 번째 재검토는 E9의 출처 표기 NIT 하나였고 반영했다. 남은 것 없음. 승인 뒤 Cursor Bugbot 지적 여섯 가운데 새로 맞는 둘과 남아 있던 하나를 반영했다: 덧층 `FROM`이 부르는 `ONBUILD`(5.5), 감시의 셸이 로더 변수를 먼저 읽는 것(5.6, 이미지의 로더 변수를 거부), 깨진 설정 파일의 기본 설정 열기(5.2, L12). 나머지 넷(도구 목록, tmpfs 가림, 파일 단위 오류, 링크)은 이미 반영돼 있었다. 셋 모두 D1–D4를 바꾸지 않고 멈춤을 더하는 쪽이다. 그 반영분의 Grok 재검토(MUST 0·SHOULD 3·NIT 1)를 반영했다: `LD_LIBRARY_PATH`의 `..` 접기, `GCONV_PATH`, 뿌리를 못 읽은 파일의 단추 문장, 거부될 이미지로 하던 시험(6장, E11).
- 끝: **[M13 끝]** 2026-12-18. 구현은 #279–#290, 실측은 `docs/superpowers/reports/2026-12-18-m13-e2e.md`(E1–E13, Cursor·VS Code 모두 통과, 멈춤 조건 없음. Cursor의 E12 30분 상한은 #290 뒤 다시 재지 않았다). 구현이 이 문서와 다른 곳은 `[M13 스파이크]`, `[M13 Task 11 구현]`, `[M13 E12 실측 뒤 고침]` 문단이다.
- 상위 문서: 로드맵(`2026-12-11-phase1-completion-roadmap-design.md`) 7장 W10 순서 7. M3-B 설계(`2026-11-28-m3b-dev-loop-design.md`) 4장 접근 C와 11장 후속. M3-A 설계(`2026-11-27-m3a-sealed-build-run-design.md`)의 `targets`, 환경 이미지, 수용된 Docker 쪽 위치(L4). M7 설계(`2026-12-14-m7-clone-write-boundary-design.md`)의 마운트 조건. 이 범위에서 이 문서와 다르면 이 문서가 우선한다.
- 범위: `schrodinger.yml`의 `dev.target`으로 고른 대상의 빌드 Dockerfile로 편집기 컨테이너를 띄운다. CLI와 편집기가 같은 환경 이미지를 쓰고, 그 위에 `sbuild`가 감시·라벨 같은 계약을 고정된 덧층으로 얹는다. 서버는 바꾸지 않는다.

## 1. 목적

지금 편집기 컨테이너는 기본 개발 이미지(`sbuild-dev-<언어>`)나, 그것을 `FROM`으로 삼아 팀이 따로 만든 이미지(`devImage`에 이미지 참조)로 뜬다. 한편 `sbuild build`·`sbuild test`는 대상의 빌드 Dockerfile(`targets.<이름>.build.dockerfile`)로 만든 환경 이미지에서 돈다. 그래서 같은 프로젝트에서 두 환경이 따로 논다. 편집기 창에서 되던 빌드가 `sbuild build`에서 깨지거나(도구 판, 시스템 라이브러리), 그 반대가 생긴다. 맞추려면 팀이 개발 이미지를 따로 만들어 올리고 빌드 Dockerfile과 함께 고쳐야 한다.

M13은 편집기가 그 빌드 Dockerfile을 그대로 쓰게 한다. 개발자는 빌드·시험이 도는 바로 그 환경 이미지에서 편집하고, 디버그하고, 시험한다. 환경을 바꾸는 곳은 빌드 Dockerfile 한 곳이다.

## 2. 지금 (2026-12-18, `069f80f`)

- **개발 이미지 고르기:** `schrodinger.yml`의 `devImage`가 내장 언어(`go`, `python`, `rust`, `node`, `cpp`, `java`, `csharp`)면 `sbuild-dev-<언어>:<sbuild-ui 판>`을, 이미지 참조면 그 이미지를 쓴다. 파일에 없으면 git 설정의 고른 값, 그것도 없으면 고르기 창을 띄운다(`packages/ext-ui/src/container.ts:701` `chooseDevImage`, `local-window.ts:733`).
- **바꾼 이미지:** 받아서(`docker pull`) 라벨 `io.sbuild.dev-image=1`·`io.sbuild.lang`, `VOLUME` 없음, `SBUILD_` 환경 변수 없음을 확인한 뒤 이미지 ID로 띄운다(`customImageVerdict`, `container.ts:749`; `local-window.ts:780–806`). 진입점(`tini -- sbuild-watch`), 사용자(`0:0`), 감시 시한은 `runArgs`가 고정한다.
- **편집기 설정 파서:** `ext-protocol`의 `parseProjectConfig`는 `targets`를 통째로 건너뛴다(`packages/ext-protocol/src/project-config.ts:151`). `dev` 절의 키는 `memory`, `caches`뿐이고 모르는 키는 `dev`만 버린다(`:97`, M3-B 5.6). `sbuild-ui`는 클론의 `schrodinger.yml`을 세션 키로 메모리에서 푼다(`readHostProjectConfig`, `local-window.ts:446`).
- **CLI 환경 이미지:** 대상의 `<dir>/<build.dockerfile>`(경로 결합 `packages/cli/src/build-command.ts:153–154`)을 메모리에서 풀어(`:155`) 표준입력으로, 빈 컨텍스트로 만든다. 태그는 `sbuild-env-<프로젝트 8자>:<Dockerfile 해시 12자>`이고 있으면 다시 만들지 않는다(`images.ts:50–76`). 인자는 `build -t <태그> --label io.sbuild=1 --label io.sbuild.project=<ID> -`이다(`docker-args.ts:317–320`). 빌드 출력은 터미널에만 나온다. 환경 이미지의 기록과 BuildKit 빌드 기록에 Dockerfile이 남는 것은 수용된 위치다(`docs/operations/plaintext-locations.md` "M3-A", L4).
- **기본 이미지가 주는 것:** 모두 glibc(Debian·Ubuntu)이고 `tini`, `procps`, `sbuild-watch`, 폴더 `/run/sbuild`·`/repo`·`/workspace`, `HOME=/root`, 라벨, `WORKDIR /workspace`를 넣는다(`images/dev-*/Dockerfile`). Rust와 Java 이미지는 로그인 셸이 `PATH`를 되돌리는 것을 `/etc/profile.d`로 막는다(M3-B 5.3, `images/dev-java/Dockerfile:10`).
- **언어 설정:** 모든 컨테이너에 모든 언어의 편집기 설정을 쓴다(`container.ts:766`). 그 가운데 `clangd.path`(`/usr/bin/clangd`)와 `lldb-dap.executable-path`(`/usr/local/bin/lldb-dap`)는 절대 경로다(`languages.ts:132`, `:136`). 디버그 어댑터가 없다는 알림은 Rust에만 있다(`container-window.ts:750`). Go 도구 자동 설치는 꺼져 있다(`languages.ts:52–53`).
- **예제:** `examples/`의 빌드 Dockerfile 일곱 가운데 여섯이 Alpine(musl)이다. `cpp`만 Debian trixie다.
- **Cursor의 컨테이너 확장:** Alpine을 지원한다고 적었지만 이미지에 `bash`, `libstdc++`, `wget`을 요구한다(`anysphere.remote-containers` 1.0.42 README). Cursor에 고정해 넣는 rust-analyzer VSIX와 VS Code의 C# VSIX는 `linux-x64`(glibc)다(`languages.ts:29–41`). 편집기 서버 바이너리와 확장은 언어와 상관없이 볼륨 `sbuild-<편집기>-bin`·`-ext`로 모든 컨테이너가 나눠 쓴다(`runArgs`).

## 3. 목표, 비목표, 반목표

### 3.1 목표

- **G1 같은 환경:** `dev.target`을 적으면 편집기 컨테이너가 그 대상의 환경 이미지(CLI가 만드는 것과 같은 태그·같은 이미지) 위에서 뜬다. 같은 Dockerfile이면 편집기와 CLI가 이미지를 한 번만 만든다.
- **G2 계약 유지:** 감시, 진입점, 읽기 전용 루트, tmpfs, `/repo` 읽기 전용과 마운트 확인(M7), seccomp, `--ulimit core=1`, 이미지 검사(`customImageVerdict`)가 기본 이미지와 똑같이 걸린다. `runArgs` 밖에서 컨테이너 인자를 만들지 않는다. `sbuild`의 고정 스크립트(감시, 생존 확인, 전달 경로 정리, 편집기 설정 쓰기)는 이미지의 `PATH`가 아니라 고정 `PATH`로 돈다(5.6). 대상 이미지는 쓸 수 있는 폴더를 `PATH`에 두는 일이 흔하기 때문이다.
- **G3 실패는 멈춤:** `dev.target`이 있는데 그 환경으로 띄울 수 없으면(설정 오류, 파일 없음, 빌드 실패, 검사 실패, musl, 마운트 겹침) 편집을 시작하지 않고 까닭을 알린다. 기본 이미지나 다른 이미지로 조용히 넘어가지 않는다. 사용자가 그 알림에서 "이번만 대상 환경 없이 열기"를 고르면 그 시작만 `dev.target`이 없는 것처럼 연다(5.3). 빌드 Dockerfile과 `schrodinger.yml`은 암호문이라 편집기 창에서만 고칠 수 있기 때문이다.
- **G4 평문 위치 불변:** 새 평문 위치가 없다. 환경 이미지와 BuildKit 기록은 M3-A L4의 그 위치이고, 편집기도 그것을 만들 뿐이다(10장 D4). 빌드 출력은 편집기 어디에도 남기지 않는다.
- **G5 실측:** Cursor와 VS Code에서 glibc 픽스처로 편집, 언어 서버, 디버그, 시험, 거부 경로를 잰다(7.2).

### 3.2 비목표

- musl(Alpine) 이미지. 이번에는 거부한다(10장 D2, 11장).
- 빌드 Dockerfile의 다른 단계(`--target <stage>`)를 고르는 `dev.stage`. 그 단계의 빌드 출력을 CLI로 볼 길이 없다(11장).
- 편집기에서 환경 이미지를 다시 만드는 명령. `sbuild build <대상> --rebuild-env`가 같은 태그를 다시 만들면 다음 시작이 새 이미지를 쓴다(5.5).
- `build.caches`의 디스크 볼륨을 편집기와 나눠 쓰기(5.7, 10장 D3).
- 언어 도구(gopls, dlv, rust-src, lldb, clangd)를 덧층이 넣는 것. 사용자 이미지의 몫이고, 없으면 알린다(5.8).
- 실행용 Dockerfile(`run.dockerfile`)로 편집기를 띄우는 것, 바꾼 이미지(`devImage`에 이미지 참조)와 함께 쓰는 것.
- linux-arm64(로드맵 W10 순서 9).

### 3.3 반목표 (동작해도 실패다)

- **A1** 빌드 Dockerfile의 내용, 빌드 출력, 평문 경로가 `sbuild-ui`의 출력 창·로그·알림·`globalState`나 호스트 파일에 들어간다. Dockerfile을 임시 파일로 쓰는 것도 같다.
- **A2** `dev.target`을 적은 시작이, 사용자가 "이번만 대상 환경 없이 열기"를 고르지 않았는데 기본 이미지나 다른 이미지로 뜬다.
- **A7** 컨테이너 안의 코드가 쓸 수 있는 곳에 둔 실행 파일이나 라이브러리를 `sbuild`의 고정 스크립트가 부르거나 불러온다.
- **A3** 편집기와 CLI가 같은 Dockerfile 바이트에 다른 환경 태그를 쓰거나, 이미지 내용에 들어가는 빌드 인자를 다르게 준다(G1이 깨진다). 편집기만 주는 프록시 빌드 인자(5.4)는 Dockerfile이 같은 이름의 `ARG`를 선언하지 않는 한 캐시 키와 `docker history`에 들어가지 않으므로 여기에 들지 않는다. Dockerfile이 그 `ARG`를 선언해 값이 들어가는 경우(L16)는 사용자가 고른 것이라 이 반목표와 멈춤 조건(5.11)에 들지 않는다.
- **A4** 덧층 이미지의 기록에 사용자 Dockerfile의 문장이 들어간다.
- **A5** `build.caches`나 `build.writable`이 편집기 컨테이너에서 디스크 볼륨이 된다.
- **A6** 키·토큰·클론이 환경 이미지나 덧층 빌드, 검사 컨테이너에 들어간다.

## 4. 접근

| | 방법 | 판단 |
|---|---|---|
| **A** | `sbuild-ui`가 CLI와 같은 환경 이미지를 만들고(같은 태그), 그 위에 `sbuild-ui`에 든 고정 덧층(감시, 정적 `tini`, 라벨, 폴더, `HOME`)을 얹어 띄운다 | **권장.** 설정 한 줄로 G1이 된다. Dockerfile을 바꾸면 다음 시작이 알아서 새로 만든다. 지금의 바꾼 이미지 경로(검사, 이미지 ID로 실행, `runArgs`)를 그대로 쓴다 |
| B | CLI 명령(`sbuild dev-image <대상>`)이 덧층 이미지를 출력을 보이며 만들고 태그를 찍으면, 사용자가 그것을 `devImage`에 적는다 | 빌드 출력을 볼 수 있다는 이점은 있다. 하지만 두 단계이고, Dockerfile을 고친 뒤 다시 돌리지 않으면 옛 이미지로 조용히 편집한다. `devImage`의 로컬 태그는 다른 PC에서 받을 수 없다 |
| C | 편집기는 기본 이미지에서 돌고, 빌드·시험 명령은 환경 이미지의 두 번째 컨테이너에서 돈다 | 평문 사본과 동기화 경로가 둘이 된다. M3-B가 접근 B를 버린 까닭과 같다 |

musl 처리는 따로 정한다(10장 D2):

| | 방법 | 판단 |
|---|---|---|
| 가 | 이번에는 musl 이미지를 거부한다 | **권장.** Cursor용 rust-analyzer, VS Code용 C# VSIX, 디버거 일부, jdt.ls의 JRE가 glibc다. 편집기 서버 바이너리 볼륨을 glibc 컨테이너와 나눠 쓴다. 두 편집기의 언어별 실측 없이 받을 수 없다 |
| 나 | 두 편집기에서 스파이크한 뒤 되는 것만 받는다 | 언어 일곱 × 편집기 둘을 재야 한다. 이번 범위를 넘는다(11장) |
| 다 | 받고 경고만 한다 | 언어 서버나 디버거가 조용히 안 되는 창이 열린다 |

## 5. 설계

### 5.1 바뀌는 곳

| 곳 | 바뀌는 것 |
|---|---|
| 새 작업 공간 패키지(이름 **[구현자 재량]**, 예 `@sbuild/targets`) | CLI의 `targets` 파서와 규칙(`targets.ts`, `rules.ts`, `glob.ts`, `config-error.ts`), 환경 이미지 태그(`envImageTag`)와 빌드 인자(`envImageBuildArgs`)를 옮긴다. `cli`와 `ext-ui`만 가져온다. `ext-protocol`에는 넣지 않는다(작업 공간 확장 번들에 들어가 쓰지 않는 파서 때문에 그 확장을 다시 설치하게 된다) |
| `packages/cli` | 옮긴 모듈을 가져다 쓴다. 동작은 같다. 도우미는 규칙을 다시 적용하던 대로 한다. 도우미 번들은 YAML 파서를 끌어오지 않도록 규칙 모듈만 가져온다(`rules.ts:1–3`이 가져오기 없이 둔 까닭). 꾸러미의 묶음 진입점을 가져오면 도우미 이미지가 바뀐다 |
| `packages/ext-protocol` | `dev.target` 키(5.2). 작업 공간 확장 번들에 들어가므로 `sbuild-workspace` 판을 올린다 |
| `packages/ext-ui` | 흐름(5.3), 환경 이미지(5.4), 덧층(5.5), 검사(5.6), 실행 인자(5.7), 도구 알림(5.8), 문구(5.9). `sbuild-ui` 판을 올린다 |
| `images/dev-target/`(새) | 덧층 Dockerfile과 로그인 셸 `PATH` 스크립트(5.5). `images/`를 바꾸므로 `sbuild-ui` 판을 올린다 |
| `images/common/sbuild-watch`, `packages/ext-ui/src/docker.ts`·`container.ts`의 고정 스크립트 | 고정 `PATH`(5.6). 모든 기본 이미지가 다시 만들어진다(같은 판 올림) |
| `images/test-images.mjs`, `image-checks.mjs` | 덧층 계약 시험(6장) |
| 실측 하네스 `scripts/e2e/` | `dev.target` 시나리오와 픽스처(7.2) |
| 문서 | 5.12 |

### 5.2 설정: `dev.target`

```yaml
devImage: cpp          # 언어. 확장 묶음과 io.sbuild.lang을 정한다. dev.target이 있으면 이미지는 아래 대상에서 온다
dev:
  target: api          # 이 대상의 build.dockerfile로 편집기 컨테이너를 띄운다
  memory: 4g           # 그대로 /workspace tmpfs 크기
  caches: [pip]        # 그대로 정해진 이름의 의존성 캐시(고정 경로)
targets:
  api:
    dir: services/api
    build:
      dockerfile: build.Dockerfile
      caches: [/cache/deps]   # 편집기에서는 tmpfs로 붙는다(5.7)
      …
```

- **값:** 대상 이름 규칙(`TARGET_NAME`, 소문자·숫자·하이픈 1–32자)에 맞는 문자열이다. 규칙은 5.1의 공유 모듈에서 가져온다 **[구현자 재량: `ext-protocol`이 그 정규식만 따로 들지]**.
- **`devImage`가 언어다:** `dev.target`이 있으면 파일의 `devImage`가 내장 언어 이름이어야 한다. 이미지 참조이거나 파일에 `devImage`가 없으면 멈춘다. git 설정의 고른 값과 고르기 창은 쓰지 않는다. 팀이 나눠 쓰는 파일이 대상을 정했으면 언어도 그 파일이 정한다. **[설계자 판단]** `dev.lang`이나 `devImage`의 객체 꼴은 언어를 정하는 두 번째 길이 된다.
- **실패하면 멈춘다(G3):** `dev` 절에 `target` 키가 있으면, `dev`의 어떤 오류(`memory`, `caches`, 모르는 키, `target`의 형식)도 M3-B 5.6의 "`dev`만 버리고 시작"을 따르지 않고 시작을 멈춘다. 파서는 오류와 함께 `target` 키가 있었다는 사실을 돌려준다. `dev`가 매핑이 아니면 `target`을 알 수 없으므로 5.6대로다. `dev.trget` 같은 오타도 모르는 키라 5.6대로다(경고하고 `dev` 없이 시작).
- **파일 단위 오류:** 뿌리 매핑까지 읽혔고 그 안에 `dev.target`이 있으면, 파일 단위의 오류(`devImage`가 언어도 이미지 참조도 아님, `ignoredVault`가 틀림)도 지금처럼 "기본 설정으로 시작"하지 않고 멈춘다. 파서는 그 오류에 `dev.target`이 있었는지를 함께 돌려준다. 풀 수 없거나(키, 변조), YAML이 깨졌거나, 크기를 넘어 뿌리를 읽지 못한 파일은 `dev.target`이 있는지 알 수 없다. 지금은 경고하고 기본 설정으로 연다(`local-window.ts:479–486`). 그러면 `dev.target`을 적은 파일이 깨졌을 때 고르지 않았는데 기본 이미지로 뜬다(A2). 그래서 이런 파일도 멈추고, 같은 알림 꼴로 "이번만 기본 설정으로 열기"를 둔다(`projectConfigUnreadable`·`projectConfigInvalid`의 문구를 바꾼다). `dev.target`을 쓰지 않는 사용자도 파일이 깨졌으면 한 번 누르게 된다. **[설계자 판단, Bugbot 지적]** 팀이 나눠 쓰는 설정이 조용히 버려지지 않게 하는 쪽이 낫다(L12).
- **멈출 때는 고를 수 있다:** 위의 멈춤(뿌리를 못 읽은 파일은 빼고)과 5.3–5.7의 멈춤은 모두 같은 알림 꼴이다. 까닭(5.9)과 함께 "이번만 대상 환경 없이 열기" 단추를 둔다. 누르면 그 시작만 `dev.target`이 없는 것처럼 고른다(`devImage`가 언어면 그 기본 이미지, 이미지 참조면 그 이미지, 없거나 둘 다 아닌 값이면 git 설정이나 고르기 창). 언어도 이미지 참조도 아닌 `devImage`는 쓰지 않는다(그 문자열이 `docker`에 가지 않는다). `dev`의 다른 값(`memory`, `caches`)은 올바를 때만 쓴다. 그 세션 동안 경고를 남기지 않고, 고른 것을 기억하지 않는다(다음 시작은 다시 대상으로 시도한다). 누르지 않으면 편집을 시작하지 않는다. **[설계자 판단]** 구현자 점검이 짚은 대로, 빌드 Dockerfile과 `schrodinger.yml`은 암호문이라 편집기 창에서만 고칠 수 있다. 이 길이 없으면 Dockerfile을 잘못 고친 사용자는 그것을 고칠 창도 열 수 없다. 사용자가 그때마다 고르므로 A2(조용히 넘어가기)와 다르다. 뿌리를 못 읽은 파일의 멈춤은 쓸 `devImage`·`dev` 값이 없으므로 단추가 "이번만 기본 설정으로 열기"(파일이 없을 때와 같음)이고, 그 선택도 기억하지 않는다.
- **옛 `sbuild-ui`:** `target`을 모르는 판은 `dev` 전체를 버리고(`memory`, `caches`도 함께) 경고한 뒤 `devImage`의 기본 이미지로 연다(`local-window.ts:495`). 문서에 적는다(L7).
- **고른 대상만 검사한다:** 편집기는 `targets`에서 `dev.target`이 가리키는 대상 하나를 공유 모듈의 규칙(키, `dir`, `build`, `run`, `test`, `isMountPath` 등)으로 끝까지 검사한다. 필요한 칸만 읽으면 CLI가 거부하는 마운트 경로를 편집기가 받게 된다(`rules.ts`의 `isMountPath`). 다른 대상은 보지 않는다. 관계없는 대상의 실수나, 새 CLI가 다른 대상에 더한 키 때문에 편집이 멈추지 않게 하려는 것이다. CLI는 지금처럼 `targets` 전체를 검사한다. **[구현자 재량]** 공유 모듈에서 대상 하나를 검사하는 함수의 모양. 고른 대상 안에 이 `sbuild-ui`가 모르는 키(더 새 CLI의 기능)가 있으면 멈추고, 위의 단추로 열 수 있다(L13).
- 파서 오류의 키 경로는 대상 이름을 담으므로 알림에 넣지 않는다(5.9).

### 5.3 흐름

`local-window.ts`의 편집 시작에서 다른 곳만 적는다. 번호는 지금 코드의 단계다.

1. **6단계(`schrodinger.yml`):** 지금처럼 메모리에서 푼다. `dev.target`이 있으면 푼 원문으로 공유 파서를 돌려 대상을 고른다. 5.2의 실패는 여기서 멈춘다. 원문 문자열은 이 단계 뒤에 버린다.
2. **Dockerfile 읽기:** `<dir>/<build.dockerfile>`(`dir`이 비면 그 이름만, `build-command.ts:153`과 같은 결합)을 같은 세션 키로 메모리에서 푼다. 파일이 없거나 풀리지 않으면(변조, 모르는 키 판) 멈춘다. 받은 키 사본은 지금처럼 쓴 뒤 `zeroize`한다. 평문 Dockerfile은 문자열로 메모리에만 있고 docker의 표준입력으로만 나간다.
3. **7단계(개발 이미지):** `dev.target`이 있으면 언어는 파일의 `devImage`이고 이미지 종류는 "대상"이다. 로그에는 `dev image: target image`만 쓴다(대상 이름, 경로, 언어 밖의 값 없음).
4. **8단계(Docker) 안, 이미지 준비:** 환경 이미지(5.4) → 덧층(5.5) → 검사 컨테이너(5.6) → 덧층 이미지의 `imageFacts`와 `customImageVerdict` → 실행 인자(5.7). 각 단계의 진행은 고정 문구로만 보인다("대상 환경 이미지 만드는 중" 등).
5. 그 뒤(데이터 폴더, 캐시 볼륨, `runArgs`, 마운트 확인, 편집기 설정, 확장 설치, 끝내기)는 바꾼 이미지와 같다. 덧층 이미지는 그 ID로 띄운다.
6. **컨테이너 창:** 언어별 도구 확인(5.8)을 Rust 어댑터 확인 자리에서 모든 언어로 넓힌다.
7. **멈출 때:** 1–4 어디서 멈추든 5.2의 알림 꼴이다(뿌리를 못 읽은 파일은 "이번만 기본 설정으로 열기"로 파일이 없을 때처럼 이어 간다). "이번만 대상 환경 없이 열기"를 누르면 7단계로 돌아가 `dev.target`이 없는 것처럼 이미지를 고르고 이어 간다(로그인을 다시 하지 않는다). 이미 만든 환경·덧층 이미지는 그대로 둔다.
8. **명령으로도 고른다:** 검사를 통과했지만 컨테이너를 띄운 뒤에 대상 이미지 때문에 되지 않는 경우(편집기 서버가 그 이미지에서 돌지 못함 등)에는 알림이 없다. 그래서 같은 동작을 명령 "SchrodingerBuild: 대상 환경 없이 편집 시작"으로도 둔다. 편집 시작과 같은 흐름이고, 그 시작만 `dev.target`을 건너뛴다. **[구현자 재량]** 명령 ID와 묶는 곳(명령 팔레트만).

- **시간 상한 [구현자 재량]:** 환경 이미지 빌드는 길 수 있다(베이스를 처음 받을 때). 상한과 취소(진행 알림의 취소 단추로 `docker build`를 끝냄)를 둔다. 상한을 넘거나 취소하면 멈춘다. 컨테이너는 아직 없으므로 감시 시한과는 상관없다.

  **[M13 E12 실측 뒤 고침]** 처음 구현은 Node의 `spawn`에 시간 상한과 신호를 넘겼다. Windows에서 그것은 `docker.exe`만 끝내고, `docker build`가 띄운 buildx 플러그인(`docker-buildx.exe`)은 남았다. 플러그인이 있는 동안 BuildKit이 빌드를 이었다(2026-12-18 Cursor 실측: 취소와 30분 상한 뒤에도 느린 `RUN`이 돌았고, 플러그인을 끝내자 기록이 Error로 끝나고 그 `RUN`이 사라졌다). 이제 `dockerQuiet`(`runQuiet`)가 상한과 취소를 스스로 재고 프로세스 나무를 끝낸다. Windows는 `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F`, 그 밖은 자식을 자기 프로세스 그룹으로 띄우고 그룹에 SIGTERM을 보낸다(buildx는 SIGTERM에 빌드를 취소한다). 덧층 빌드도 같은 함수를 쓴다.
- 같은 태그를 두 창이나 CLI가 동시에 만드는 경우는 CLI 두 개가 겹칠 때와 같다. 잠금을 더하지 않는다(L9).

### 5.4 환경 이미지 (CLI와 같은 태그·인자)

- 태그는 공유 모듈의 `envImageTag(projectId, dockerfile)`이다. 해시의 입력은 푼 Dockerfile 바이트를 UTF-8 문자열로 바꾼 것 그대로이고, CLI와 같은 함수를 부른다(A3).
- 태그가 있으면 다시 만들지 않는다(CLI의 `--rebuild-env`가 없으면 같다). 없으면 공유 `envImageBuildArgs(tag, projectId)`로, Dockerfile을 표준입력에 주어 빈 컨텍스트로 만든다.
- **출력은 버린다(A1).** `docker build`의 표준 출력과 표준 오류를 출력 창, 로그, 알림, 파일 어디에도 보내지 않는다. 종료 코드만 본다. 실패하면 "터미널에서 sbuild build를 실행하면 같은 Dockerfile의 빌드 출력을 볼 수 있다"고 알린다(5.9). CLI는 같은 태그와 같은 Dockerfile로 만들지만 프록시 빌드 인자는 주지 않는다. 그래서 `sbuild.containerProxy`가 있어야 받을 수 있는 네트워크에서는 CLI가 이름 풀기에서 먼저, 다른 까닭으로 실패할 수 있다. 그 경우를 문구에 덧붙인다(5.9).
- **프록시 [설계자 판단, Grok과 다름]:** `sbuild.containerProxy`가 있으면 기본 이미지 빌드처럼 `HTTP_PROXY`·`HTTPS_PROXY`(대·소문자) `--build-arg`를 더한다. 태그는 Dockerfile 해시라 그대로이고, CLI는 태그로 다시 쓴다. Docker의 미리 정의된 프록시 인자는 Dockerfile에 같은 이름의 `ARG`가 없으면 빌드 캐시 키와 `docker history`에 들어가지 않는다. 이 PC처럼 컨테이너가 이름을 풀지 못하는 네트워크에서는 프록시 없이 `RUN apt-get`이 실패한다. Grok은 CLI에 프록시 인자가 없으니 편집기에도 주지 말자고 했다. 같은 태그를 쓰는 데 지장이 없고 실측 PC에서 필요해 준다. 사용자 Dockerfile에 `ARG HTTP_PROXY`가 있으면 편집기가 준 프록시 값이 그 이미지의 캐시 키와 `docker history`에 들어가고, CLI의 `--rebuild-env`는 같은 태그를 프록시 없는 다른 이미지로 옮긴다. 그 `ARG`는 사용자가 프록시를 이미지에 넣겠다고 고른 것이다(값은 비밀이 아니다). 태그 재사용은 그대로다(L16).
  - **[2026-12-18 확인]** Docker Desktop(containerd 이미지 저장소)에서 같은 Dockerfile을 프록시 인자 없이, 그다음 있게 만들었다. `RUN`은 캐시를 썼고(`CACHED`), 이미지 설정·층·`docker history`가 같았으며 `Config.Env`에 프록시가 없었다. 다만 이미지 ID(출처 첨부를 담은 인덱스 다이제스트)는 달랐고, BuildKit 빌드 기록(`docker buildx history inspect`)의 "BUILD ARG"에 프록시 이름과 값이 남았다. 프록시 값은 비밀이 아니다(`sbuild.containerProxy`는 사용자 정보를 받지 않는다). 이미지 ID가 다를 수 있으므로 덧층 태그(5.5)는 태그가 아니라 그때 확인한 환경 이미지 ID로 정한다. 스파이크 S4는 CLI가 편집기가 만든 태그를 다시 쓰는지와, `ARG HTTP_PROXY`를 선언한 Dockerfile에서 그 값이 들어가는 곳을 본다(7.1).
- 빌드에는 클론, 키, 토큰, 세션 값을 주지 않는다(A6). 네트워크는 CLI처럼 기본이다.

### 5.5 덧층 이미지

`sbuild-ui`의 자원(`images/`)에 든 공개 Dockerfile(`images/dev-target/Dockerfile`)로, 빌드 컨텍스트는 기본 이미지와 같은 `images/`다. 사용자 이미지 안에서 도는 `RUN`이 없다. 그래서 셸이 없는 이미지도 덧층까지는 만들어지고, 검사(5.6)가 그 까닭을 고정 코드로 알린다.

- **`ONBUILD`:** `FROM`은 부모 이미지의 `ONBUILD` 명령을 자식 빌드에서 실행한다. 그러면 사용자 명령이 덧층 빌드에서 돌고 `images/` 컨텍스트를 읽을 수 있다. 그래서 덧층을 만들기 전에 환경 이미지의 `Config.OnBuild`를 보고(`docker image inspect`), 하나라도 있으면 멈춘다(코드 `onbuild`, 5.9 `devTargetRejected`). 빌드 Dockerfile이 `FROM`한 베이스의 `ONBUILD`는 환경 이미지 빌드에서 이미 돌았고 손자에게 넘어가지 않으므로, 걸리는 것은 빌드 Dockerfile이 직접 선언한 `ONBUILD`뿐이다. **[설계자 판단, Bugbot 지적]** Docker에는 `ONBUILD`를 건너뛰는 빌드 선택지가 없다.

```dockerfile
# 확인한 환경 이미지의 ID에 덧층 빌드 동안만 붙이는 태그(핀). 첫 FROM 앞(전역)이라야 FROM에서 보인다
ARG BASE_IMAGE
# 정적 tini와 빈 폴더를 만드는 단계: 고정 다이제스트의 Debian(C/C++ 기본 이미지와 같은 베이스)
FROM debian:trixie-slim@sha256:… AS sbuild-tini
RUN apt-get update && apt-get install -y --no-install-recommends tini && mkdir -p /out/run/sbuild /out/repo
# 검사한 환경 이미지 위에
FROM ${BASE_IMAGE}
COPY --from=sbuild-tini /usr/bin/tini-static /usr/bin/tini
COPY --from=sbuild-tini /out/ /
COPY --chmod=0755 common/sbuild-watch /usr/local/bin/sbuild-watch
COPY dev-target/sbuild-path.sh /etc/profile.d/sbuild-path.sh
ENV HOME=/root
LABEL io.sbuild.dev-image=1 io.sbuild.lang=<devImage>
WORKDIR /workspace
```

- **`tini`:** 기본 이미지의 `/usr/bin/tini`는 동적 링크다. 덧층은 Debian `tini` 꾸러미의 `/usr/bin/tini-static`을 `/usr/bin/tini`로 둔다. 진입점은 지금처럼 `runArgs`가 고정한다. **[구현자 재량]** 정적 `tini`의 출처(위의 단계, 체크섬을 건 tini 릴리스 등). 출처는 고정돼야 하고 덧층 태그에 들어가야 한다. **[M13 스파이크]** 위의 단계로 한다. Debian `tini` `0.19.0-3+b8`을 설치하고 `/usr/bin/tini-static`의 SHA-256을 아키텍처별 고정값과 맞춘다(값은 계획의 "덧층" 줄, 7.1). **[2026-12-27 구현]** `apt`는 `snapshot.debian.org`의 날짜가 정해진 저장소만 읽고 그 판을 이름으로 설치한다. 보통 저장소는 꾸러미를 다시 빌드하면 옛 판을 치워, 체크섬이 맞는 파일을 더는 받을 수 없게 되기 때문이다. 바이너리와 체크섬은 그대로다.
- **`FROM`:** 5.4에서 확인한 환경 이미지의 ID(`docker image inspect`가 돌려주는 다이제스트)를 가리킨다. 그사이 CLI가 `--rebuild-env`로 태그를 옮겨도 확인한 이미지 위에 얹는다. containerd 이미지 저장소에서 그 ID는 출처 첨부를 담은 인덱스 다이제스트라, 층이 같아도 빌드마다 달라질 수 있다(5.4). 스파이크 S1은 그 다이제스트를 `FROM`에 쓸 수 있는지 보고, 쓸 수 없으면 설정 다이제스트로 덧층 태그를 정하고 만든 뒤 부모를 확인하는 방법을 정한다. **[M13 스파이크]** `<환경 태그>@<Id>`는 containerd 이미지 저장소에서만 풀리고, 기존 저장소(`overlay2`)에서는 어떤 `@<Id>` 꼴도 레지스트리로 가서 실패한다(Bugbot 지적 뒤 측정). 그래서 빌드마다 그 ID에 무작위 이름의 태그(핀, `sbuild-envpin-<p8>:<16 hex>`)를 붙여 전역 `ARG BASE_IMAGE`로 넘기고, 빌드가 끝나면 핀만 지운다. 핀은 두 저장소 모두에서 확인한 이미지를 가리키고, 그사이 환경 태그가 옮겨 가도 옛 이미지다. 덧층의 층이 확인한 이미지의 층으로 시작하는지 빌드 뒤와, 덧층 태그가 이미 있을 때 본다. 아니면 그 덧층 태그를 지우고 멈춘다. 설정 다이제스트로 하는 방법은 쓰지 않는다(7.1, 값은 계획의 "덧층" 줄).
- **로그인 셸의 `PATH`:** Debian의 `/etc/profile`은 root의 `PATH`를 기본값으로 되돌린다(M3-B 5.3, `images/image-checks.mjs:17–18`). 편집기 서버는 로그인 셸로 사용자 환경을 읽으므로, 이미지의 `ENV PATH`(`/usr/local/cargo/bin` 등)가 확장 호스트에서 빠진다. `sbuild-path.sh`는 정적인 공개 스크립트로, 컨테이너가 시작될 때의 `PATH`(PID 1의 환경)를 되살린다. 이미지의 `PATH` 값을 호스트 파일에 쓰지 않으려는 것이다(그 값은 사용자 Dockerfile의 내용이다). **[구현자 재량]** 스크립트의 꼴. 스파이크 S2가 Debian·Ubuntu 베이스에서 `bash -lc`로 확인한다.
- **`HOME=/root`:** 정리 스크립트, Maven 설정(`maven-settings.ts`), 편집기 서버 폴더(`/root/.cursor-server`, `/root/.vscode-server`)가 `/root`를 쓴다. 빌드 이미지가 `HOME`을 다른 곳으로 두었어도 덧층이 되돌린다.
- **태그:** `sbuild-devenv-<프로젝트 8자>:<해시 12자>`. 해시의 입력은 환경 이미지 ID, 언어, 덧층 레시피(덧층 Dockerfile, `sbuild-path.sh`, `common/sbuild-watch`, 정적 `tini`의 출처)다. `sbuild-watch`나 덧층 파일이 바뀌면 태그가 바뀐다. 환경 이미지가 다시 만들어지면(Dockerfile 변경, CLI의 `--rebuild-env`) ID가 바뀌어 덧층도 다시 만든다. 라벨은 `io.sbuild=1`, `io.sbuild.project=<ID>`, `io.sbuild.kind=devenv`다(`docker build --label`).
- 덧층 빌드에는 `sbuild.containerProxy` 빌드 인자를 준다(공개 레시피의 `apt-get`). 출력은 공개 레시피와 이미지 ID뿐이지만, 바탕 이미지의 정보가 섞일 수 있어 환경 이미지처럼 버리고 종료 코드만 본다.
- **기록(A4):** 덧층 이미지의 `docker history`에는 덧층의 문장만 새로 생긴다. 그 아래 층은 환경 이미지의 기록이다(M3-A L4).
- 옛 덧층 태그는 지우지 않는다. CLI도 옛 환경 태그를 지우지 않는다(L6). 문서에 라벨로 골라 지우는 법을 적는다.

### 5.6 고정 `PATH`와 검사 컨테이너

**고정 `PATH`(A7):** 지금 `sbuild`의 고정 스크립트는 이미지의 `PATH`로 도구를 찾는다. `sbuild-watch`는 PID 1(`tini`)이 받은 환경에서 돌고, `docker exec … sh -c`(`LIVENESS_SCRIPT`, `HOST_FORWARD_CLEANUP_SCRIPT`, `listExtensionsScript`, `machineSettingsScript`, Maven 설정, 도구 확인)는 컨테이너의 환경으로 돈다(`docker.ts:213`, `:230`). 기본 이미지의 `PATH`에는 쓸 수 있는 폴더가 없지만, 대상 이미지는 `ENV PATH=/root/.local/bin:$PATH`나 `build.caches` 아래의 `$CARGO_HOME/bin`처럼 tmpfs 폴더를 `PATH`에 두는 일이 흔하다. 그러면 컨테이너 안의 코드가 그곳에 가짜 `grep`·`tr`·`stat`을 심어 전달 경로 정리가 소켓을 못 보게 하거나 생존 확인을 속일 수 있다.

- 그래서 `sbuild`가 컨테이너에서 부르는 모든 것(`execScript`의 `sh -c`, `execArgs`의 `timeout`·`rm`·편집기 서버 CLI, 생존 확인)은 고정 환경으로 돈다: `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, 그리고 빈 `LD_PRELOAD`·`LD_LIBRARY_PATH`·`LD_AUDIT`·`GCONV_PATH`(`docker exec -e …`). 셸은 `/bin/sh` 절대 경로로 부른다. 이미지 `ENV`가 로더 변수에 쓸 수 있는 폴더를 넣었으면, 컨테이너 안의 코드가 그곳에 라이브러리를 심어 같은 일을 할 수 있기 때문이다.
- `sbuild-watch`는 `#!/bin/sh`와 고정 진입점(`container.ts:369–370`)을 그대로 두고, 첫 명령으로 `PATH`를 같은 값으로 덮고 네 로더 변수를 지운다. 그 뒤에 띄우는 `date`·`stat`·`rm`·`sleep`이 고정 환경으로 돈다.
- **감시 자신의 로더(Bugbot 지적):** 감시의 `/bin/sh`는 컨테이너 환경으로 시작하므로, 스크립트가 지우기 전에 로더가 그 변수를 읽는다. `docker run`은 PID 1에만 환경을 따로 줄 수 없다. 그래서 이미지 쪽을 막는다. 덧층과 바꾼 이미지의 `Config.Env`에서(`imageFacts`가 값을 호스트 밖으로 내지 않고 판정만 한다):
  - `LD_PRELOAD`·`LD_AUDIT`·`GCONV_PATH`가 비지 않았으면 거부한다. `GCONV_PATH`는 로더가 아니라 glibc의 `iconv`가 읽지만, 감시가 띄우는 도구가 물려받는다(Grok 재검토).
  - `LD_LIBRARY_PATH`의 조각마다 절대 경로이고, 편집기 컨테이너에서 쓸 수 있는 곳(`/workspace`, `/root`, `/tmp`, `/run/sbuild`, `/drafts`, `/ignored`, `/outbox`, `/import`, 고른 대상의 `build.caches`·`writable`, `dev.caches`의 경로)과 같거나 그 아래가 아니어야 한다. 견주기 전에 `.`과 `..`를 글자로 접는다(`/usr/../root/x`는 `/root/x`다. 커널이 열 때 접기 때문이다). 빈 조각(`a::b`, 앞뒤의 `:`)은 작업 폴더라 거부한다. 허용된 경로에서 쓸 수 있는 곳으로 가는 이미지 안의 링크는 이미지 내용이다(L5).
  - 나머지 경로는 읽기 전용 루트, 곧 이미지 내용이다(L5).
  - 걸리면 `devTargetRejected`(대상), `customImageRejected`(바꾼 이미지)다. 기본 이미지에는 이 변수가 없다.
- 기본 이미지, 바꾼 이미지, 대상 이미지 모두 같다. 이 폴더들은 읽기 전용 루트에 있고, 그 위에 tmpfs를 붙이는 것은 5.7이 막는다. 이미지 자체가 `/bin/date`를 바꾸거나 `/etc/ld.so.preload`를 두는 것은 막지 않는다(이미지는 신뢰할 입력, L5).
- 편집기 서버와 언어 도구는 지금처럼 이미지의 `PATH`(로그인 셸)를 쓴다. 그것들은 원래 컨테이너 안 코드와 같은 신뢰에 있다.
- 컨테이너 안의 root가 생존 파일(`/run/sbuild/alive`)을 직접 갱신해 감시를 붙드는 것은 지금도 막지 않는다. 그 경우는 호스트의 정리(`sbuild-ui`의 세션 끝, 남은 컨테이너 지우기)가 맡는다. 고정 `PATH`는 정리 스크립트와 생존 확인이 심은 도구를 부르지 않게 하는 것까지다.

**검사 컨테이너:** 덧층 이미지가 편집기 컨테이너가 될 수 있는지 띄우기 전에 본다. 검사의 입력은 덧층 ID와 고른 대상의 `build.caches`·`writable` 경로다. **[구현자 재량]** 같은 입력의 결과를 기억할지(수 초라 매번 돌려도 된다).

- `docker run --rm`으로, 마운트 없음, `--network none`, `--read-only`, `--tmpfs /tmp`(2026-12-27에 뺐다. 이미지의 내용을 가린다), `--pids-limit 16384`(2027-01-01에 더했다), `--ulimit core=1`, `sbuild`의 seccomp 프로필, `--user 0:0`, `--entrypoint /bin/sh`, 고정 `PATH`, 라벨 `io.sbuild=1`·`io.sbuild.project`, 고정 스크립트 하나(`-c`). 경로 목록은 스크립트가 아니라 표준입력으로 준다(경로는 `schrodinger.yml`의 값이라 컨테이너 인자에 넣지 않는다). 출력은 고정 코드 줄과 경로의 순번뿐이고, 그 밖의 줄은 무시한다. 시간 상한 60초 **[구현자 재량]**.
  - **[2026-12-27 구현]** `--tmpfs /tmp`를 뺐다. 스크립트는 파일을 쓰지 않는데, 이 tmpfs가 이미지의 `/tmp` 아래 내용을 가려 그 아래 경로의 `hidden`을 놓쳤다.
  - **[2026-12-27 구현]** 검사가 끝까지 돌지 못하면(Docker 오류, 상한, 읽을 수 없는 결과) `devTargetUnsupported`에 "확인하지 못함"(`unverified`) 문구를 쓴다. 이미지가 맞지 않는다고 적지 않는다.
- `/bin/sh`가 없어 시작하지 못하면 코드 `no-shell`로 본다.
- 보는 것(목록은 S1로 확정한다):
  - **libc:** musl 로더(`/lib/ld-musl-*.so.1`)면 `musl`. glibc 로더가 있고 판이 편집기 서버의 하한(VS Code 원격 요구 2.28) 이상이면 통과, 아래면 `glibc-old`. 둘 다 알 수 없으면 `libc-unknown`. `/etc/os-release`로 판단하지 않는다. **[2026-12-27 구현]** musl인지는 검사를 돌리는 `/bin/sh` 자신이 매핑한 로더(`/proc/$$/maps`)로 정한다. glibc 이미지에도 `musl` 꾸러미의 로더 파일이 있을 수 있기 때문이다. 정적 셸이라 매핑한 로더가 없을 때만 로더 파일로 정한다.
  - **`libstdc++`:** 편집기 서버의 Node가 요구한다. 없으면 `missing:libstdc++`.
  - **`sbuild` 스크립트가 쓰는 도구:** 고정 환경으로 찾는 `ls`, `cat`, `date`, `stat -c %Y`, `grep -E`·`grep -o`, `tr`, `cut`, `rm`, `mkdir`, `touch`, `head`, `timeout`, 소수 `sleep 0.2`(`images/common/sbuild-watch`, `LIVENESS_SCRIPT`, `HOST_FORWARD_CLEANUP_SCRIPT`, `listExtensionsScript`, `machineSettingsScript`, `FIND_VSCODE_SERVER`, 확장 설치의 `timeout`, `bundle-cli.ts:22–23`)와 덧층의 `sbuild-path.sh`가 쓰는 것. 없으면 `missing:<이름>`. 목록은 고정 스크립트에서 뽑아 시험으로 맞춘다 **[구현자 재량: 뽑는 방법]**.
  - **편집기 서버가 요구하는 것:** S1에서 두 편집기가 덧층에 붙을 때 실제로 쓴 것(`tar`, `bash` 등).
  - **[M13 스파이크]** 확정한 `missing` 이름과 그 줄의 순서: `libstdc++`, 고정 `PATH`의 `command -v`로 찾는 `ls`·`cat`·`date`·`tr`·`cut`·`rm`·`mkdir`·`touch`·`bash`·`base64`·`flock`·`uname`·`nohup`·`chmod`·`dirname`·`sed`·`mktemp`·`cp`·`mv`·`tar`·`gzip`, 쓰는 꼴로 보는 `stat`·`grep`·`sleep`·`timeout`·`head`(7.1, 계획의 "검사" 줄).
  - **tmpfs가 가릴 이미지 내용:** `build.caches`·`writable` 경로마다, 이미지에 그 경로가 없거나 빈 폴더(`.`과 `..` 밖의 항목이 없음)인지. 내용이 있으면 `hidden:<순번>`. CLI의 캐시 볼륨은 처음 쓸 때 이미지 내용으로 채워지지만(`docker-args.ts:234–245`, `volume-nocopy` 없음), 편집기의 tmpfs는 그것을 가려 두 환경이 달라진다(G1). `build.writable`은 CLI도 tmpfs라 같지만, 같은 규칙으로 본다.
  - **링크:** 그 경로의 조각 하나하나(조상 포함)를 `lstat`으로 본다. 어느 하나라도 링크면 `link:<순번>`. Docker는 컨테이너 안의 링크를 따라 붙이므로(예: `/var/run` → `/run`), 글자 그대로의 경로로 본 겹침 검사(5.7)를 지나 금지된 곳에 tmpfs가 놓일 수 있다.
- 코드 가운데 하나라도 있으면 멈춘다. 알림에는 고정 문구와 빠진 것의 이름(위 목록의 고정 이름), 걸린 경로의 순번(`build.caches[2]` 꼴의 키 위치)만 넣는다.
- 그다음 덧층 ID로 `imageFacts`와 `customImageVerdict`(라벨, `VOLUME` 없음, `SBUILD_` 없음, 위의 로더 변수)를 본다. 부모 이미지가 선언한 `VOLUME`과 `SBUILD_`는 자식에서 지울 수 없으므로 여기서 걸린다. 거부 문구는 바꾼 이미지의 문구가 아니라 대상용이다(5.9).

### 5.7 실행 인자

`runArgs` 하나로 만든다. 더하는 것은 `build.caches`와 `build.writable`의 tmpfs뿐이다.

- **tmpfs로 붙인다(A5, 10장 D3):** 빌드 Dockerfile은 흔히 `ENV CARGO_HOME=/cache/cargo`처럼 캐시 경로를 쓴다. 편집기 컨테이너의 루트는 읽기 전용이라 그 경로가 없으면 도구가 실패한다. 그래서 고른 대상의 `build.caches`와 `build.writable` 경로마다 `--tmpfs <경로>:exec,size=2g`를 붙인다. CLI의 캐시 볼륨(`sbuild-cache-*`)은 붙이지 않는다. 편집기 세션의 코드는 몇 시간 동안 그 볼륨에 컴파일 산출물이나 색인을 쓸 수 있고, 그것이 디스크에 남는다(M3-A L5).
  - 크기 2g는 상한이지 예약이 아니다(`/root`와 같다). **[구현자 재량]** 값.
  - 순서: 먼저 아래의 겹침을 보고 멈춘다. 겹치지 않은 경로 가운데 `/root`나 `/tmp` 아래 것만 더 붙이지 않는다(이미 tmpfs라 그 상한을 나눠 쓴다). 겹침을 나중에 보면 `build.caches: [/root/go/pkg/mod]`가 `dev.caches`의 디스크 볼륨에 놓이고(A5), `/root/.cursor-server` 아래 경로가 그대로 지나간다.
  - 같은 경로가 두 번 나오면 한 번만 붙인다.
- **겹치면 멈춘다:** 경로가 아래와 같거나, 그 아래이거나, 그 위면 멈춘다. 경로의 어느 조각이든 이미지에서 링크면 검사(5.6)가 멈추므로, 여기서 보는 글자 그대로의 경로가 Docker가 붙일 실제 경로다.
  - 편집기의 마운트: `/workspace`, `/repo`, `/drafts`, `/ignored`, `/outbox`, `/import`, `/run/sbuild`, `/root/.cursor-server`, `/root/.vscode-server`, `dev.caches`의 고정 경로. CLI의 `isMountPath`는 편집기의 경로를 모른다(`/workspace/x`는 CLI에서 올바른 캐시 경로다). `/repo` 아래의 쓰기 가능한 tmpfs는 M7의 마운트 확인(`mountVerdict`)에도 걸리지만, 그 전에 멈춰 컨테이너를 띄우지 않는다.
  - 시스템 폴더: `/bin`, `/sbin`, `/lib`, `/lib32`, `/lib64`, `/libx32`, `/usr`, `/etc`, `/proc`, `/sys`, `/dev`, `/run`, `/boot`. 고정 `PATH`(5.6)의 폴더와 덧층 파일(`/usr/bin/tini`, `/usr/local/bin/sbuild-watch`, `/etc/profile.d/sbuild-path.sh`)이 모두 이 아래다. tmpfs가 그것을 가리면 감시나 `tini`가 없어 컨테이너가 뜨지 않거나, 쓸 수 있는 폴더가 고정 `PATH`에 들어간다. **[설계자 판단]** 목록은 넓게 잡았다. CLI 문서와 예제는 캐시를 `/cache/…`에 두게 한다. 다만 CLI의 `isMountPath`는 `/usr` 아래도 받으므로, 이미지의 기본 경로를 그대로 쓰는 설정(예: 공식 `rust` 이미지의 `CARGO_HOME=/usr/local/cargo` 아래 `registry`)은 CLI에서는 되고 편집기에서는 멈춘다(L17).
- `dev.caches`의 디스크 볼륨은 지금처럼 고정 경로에 붙는다. 이미지의 `ENV`가 다른 경로를 쓰면(`CARGO_HOME=/cache/cargo`) 그 캐시는 쓰이지 않는다(L10).
- 로그에는 더한 tmpfs의 개수만 쓴다. 경로는 `schrodinger.yml`의 값이라 쓰지 않는다.

### 5.8 언어 도구 알림

- 언어마다 편집기 기능에 쓰는 도구의 목록을 `languages.ts`에 둔다. 절대 경로 설정이 가리키는 파일(`/usr/bin/clangd`, `/usr/local/bin/lldb-dap`)은 반드시 넣는다. 확장은 `PATH`를 찾지 않는다. **[구현자 재량]** 나머지 목록(예: Go `gopls`·`dlv`, Rust `cargo`·`rust-src`, Python `python3`, C# `dotnet`, Java `java`). Rust의 값 표시 스크립트(`/usr/local/share/sbuild-rust-lldb`)는 기본 이미지에만 있다. 없으면 같은 알림에 넣는다.
- 컨테이너 창이 연결된 뒤, 지금 Rust 어댑터를 보는 자리(`container-window.ts:750`)에서 고정 스크립트로 확인한다. 로그인 셸의 `PATH`로 본다(편집기 서버가 보는 것). 기본 이미지, 바꾼 이미지, 대상 이미지 모두에 같다.
- 빠진 것이 있으면 경고 하나를 띄우고 편집을 계속한다. 문구에는 언어와 빠진 도구의 고정 이름만 넣는다. 프로필마다 한 번만 띄우던 Rust 알림의 규칙을 도구 목록으로 넓힌다 **[구현자 재량: 기억의 단위]**. `go.toolsManagement`는 지금처럼 꺼 둔다(도구는 이미지의 몫).
- 기존 `rustDebugAdapterMissing`은 이 알림에 합치거나 그대로 둔다 **[구현자 재량]**. 문구가 가리키는 해법에 "대상 이미지면 빌드 Dockerfile에 더한다"를 넣는다.

### 5.9 문구

알림에는 고정 문구와 고정 이름만 넣는다. 대상 이름, 경로, Dockerfile 줄, 빌드 출력, 파서의 키 경로는 넣지 않는다(A1). **[구현자 재량]** 낱말.

아래 `devTarget*` 멈춤 알림에는 모두 단추 "이번만 대상 환경 없이 열기"가 있다(5.2, 5.3). 뿌리를 못 읽은 파일의 `projectConfigUnreadable`·`projectConfigInvalid`(`yaml`, `root`, `size`)만 단추가 "이번만 기본 설정으로 열기"다. 뿌리를 읽었고 `dev.target`이 있는 파일의 `devImage`·`ignoredVault` 오류는 `devTargetConfigInvalid`다. 문구 끝에 "Dockerfile이나 schrodinger.yml을 고치려면 이 단추로 여세요."를 붙인다.

| ID | 언제 | 문구(안) |
|---|---|---|
| `devTargetConfigInvalid` | `dev.target`이 있는데 파일, `dev`, 고른 대상이 올바르지 않음, 대상이 없음 | schrodinger.yml의 dev.target 설정이 올바르지 않아 대상 환경으로 시작하지 않습니다. 터미널에서 sbuild build로 targets를 확인할 수 있습니다. |
| `devTargetNeedsLanguage` | `devImage`가 이미지 참조이거나 없음 | dev.target을 쓰려면 schrodinger.yml의 devImage에 언어(go, python, rust, node, cpp, java, csharp)를 적어야 합니다. |
| `devTargetDockerfileUnreadable` | Dockerfile이 없거나 풀리지 않음 | 대상의 빌드 Dockerfile을 읽지 못해 대상 환경으로 시작하지 않습니다. |
| `devTargetBuildFailed` | 환경 이미지 빌드 실패·시간 초과 | 대상 환경 이미지를 만들지 못했습니다. 터미널에서 sbuild build를 실행하면 같은 Dockerfile의 빌드 출력을 볼 수 있습니다. `sbuild.containerProxy`가 있으면 덧붙인다: sbuild build는 sbuild.containerProxy를 쓰지 않아, 프록시가 있어야 받을 수 있는 네트워크에서는 다른 까닭으로 실패할 수 있습니다. |
| `devTargetOverlayFailed` | 덧층 빌드 실패 | 대상 환경 위에 개발 컨테이너 층을 얹지 못했습니다. |
| `devTargetUnsupported` | 검사 코드(셸, libc, 도구) | 대상 환경 이미지로는 편집기 컨테이너를 띄울 수 없습니다: <코드의 고정 설명>. |
| `devTargetHiddenContent` | 검사 코드 `hidden` | 대상의 <build.caches[N] 꼴 키 위치> 경로에 이미지 내용이 있습니다. 편집기에서는 그 경로가 메모리로 덮여 내용이 가려지므로 대상 환경으로 시작하지 않습니다. |
| `devTargetRejected` | `customImageVerdict` 거부, 검사 코드 `onbuild` | 대상 환경 이미지가 볼륨(VOLUME), ONBUILD, SBUILD_ 환경 변수나 편집기 컨테이너에서 쓸 수 있는 곳을 가리키는 로더 변수(LD_PRELOAD, LD_AUDIT, GCONV_PATH, LD_LIBRARY_PATH)를 선언해 편집기 컨테이너로 쓸 수 없습니다. |
| `projectConfigUnreadable`·`projectConfigInvalid`(바뀜) | 파일을 풀지 못함, 파일 단위 오류(뿌리를 못 읽음) | schrodinger.yml을 읽지 못해(<필드>) 편집을 시작하지 않습니다. 이 파일을 고치려면 "이번만 기본 설정으로 열기"로 여세요. |
| `devTargetMountClash` | 5.7 겹침, 검사 코드 `link` | 대상의 <build.caches[N] 꼴 키 위치> 경로가 편집기 컨테이너나 시스템 폴더와 겹치거나 이미지 안의 링크를 지나 대상 환경으로 시작하지 않습니다. |
| (도구) | 5.8 | <언어> 편집 기능에 쓰는 도구가 이미지에 없습니다: <이름들>. 대상 환경이면 빌드 Dockerfile에 더하세요. |

- `devTargetBuildFailed`만 `sbuild build`를 가리킨다. 덧층·검사 실패는 `sbuild build`가 하지 않는 일이라 그 안내가 틀리다.

### 5.10 평문이 놓이는 곳과 호스트가 보는 것

| 곳 | 들어가는 것 | 근거 |
|---|---|---|
| 환경 이미지 `sbuild-env-*`의 설정과 기록, BuildKit 빌드 기록 | 빌드 Dockerfile의 명령(`ENV` 등). BuildKit 기록에는 전문(base64)과, 편집기가 만들었으면 프록시 빌드 인자(비밀 아님) | M3-A L4 그대로. 이제 편집기도 만든다(10장 D4) |
| 덧층 이미지 `sbuild-devenv-*` | 공개 덧층 문장, 라벨(프로젝트 ID, 언어). 아래 층은 환경 이미지 | 새 평문 없음(A4) |
| 도는 동안의 편집기 컨테이너 설정(`docker inspect`) | 환경 이미지의 `ENV`·`WORKDIR` 등, `build.caches`·`writable` 경로 | 세션 동안. 바꾼 이미지의 `ENV`가 이미 그렇고, M3-A L13(도는 동안의 빌드 컨테이너 설정)과 같은 종류다. `--rm`이라 끝나면 지워진다 |
| 검사 컨테이너 | 고정 스크립트, 라벨 | `--rm`, 수 초 |
| 편집기 출력 창·로그·알림 | 고정 문구, 개수, 코드, 고정 도구 이름 | A1 |

- 서버에는 새로 가는 것이 없다. 편집 세션 토큰과 키 요청은 지금과 같다.

### 5.11 멈춤 조건

다음이면 멈추고 요청자에게 선택지와 함께 묻는다.

- S1에서 검사(5.6)를 통과하는 glibc 덧층 이미지에 두 편집기 가운데 하나라도 붙지 못하고, 그 까닭을 검사 항목으로 옮길 수 없다.
- S1에서 사용자 이미지 안의 `RUN` 없이는 감시·`tini`·폴더를 얹을 수 없다(덧층이 사용자 이미지의 셸에 기대게 된다).
- S2에서 로그인 셸의 `PATH`를 호스트에 이미지 값을 쓰지 않고는 되살릴 수 없다.
- S4에서 CLI가 편집기가 프록시 인자로 만든 환경 태그를 다시 쓰지 않는다(그러면 Grok의 안대로 빼야 하는지 묻는다. 빼면 이 PC의 실측에 프록시 없는 픽스처가 필요하다).
- 실측에서 A1–A6이 하나라도 보인다.

### 5.12 문서 (구현과 같은 PR에서)

- `docs/extension.md`: "대상의 빌드 환경으로 편집기 컨테이너" 절(설정, 흐름, 검사, tmpfs, 도구 알림, 문구, "대상 환경 없이 열기", 한계), `schrodinger.yml` 표의 `dev.target`, 바꾼 이미지와의 관계(로더 변수 거부), 컨테이너 실행 조건 표의 고정 `PATH`, 읽지 못한 설정 파일에서 멈추고 단추로 여는 것(L12).
- `docs/cli.md`: "편집기는 이 절을 읽지 않는다"를 `dev.target`의 대상만 읽는다로, 환경 이미지를 편집기와 나눠 쓴다는 것, `--rebuild-env`가 편집기 쪽도 새로 만들게 한다는 것.
- `docs/operations/plaintext-locations.md`: 5.10.
- `README.md`·`README.ko.md`: 기능 목록과 마일스톤 표, "Repository layout"의 새 패키지.
- `scripts/e2e/README.md`: 하네스.
- M3-B 설계 2.2·4장 C·11장, 로드맵 W10 순서 7에 이 설계.
- AGENTS.md: 새 패키지의 자리(구조 문단), 규칙이 바뀌는 줄만.

## 6. 시험 (TDD)

- **설정(`ext-protocol`):** `dev.target`의 형식, `target`이 있을 때 다른 `dev` 오류가 "멈춤"으로 표시되는 것, `target`이 없을 때 5.6 그대로, `dev`가 매핑이 아닐 때, 오타 키, 파일 단위 오류에 `dev.target`이 있었는지가 실리는 것(뿌리를 읽은 경우만).
- **공유 모듈:** 옮긴 CLI 시험이 그대로 통과한다. 같은 바이트에 편집기와 CLI가 같은 태그와 같은 `envImageBuildArgs`를 만든다(A3). 프록시 빌드 인자 넷(`HTTP_PROXY`·`HTTPS_PROXY`, 대·소문자)은 편집기 쪽에만 그 뒤에 붙고 태그를 바꾸지 않는다. 대상 하나만 검사하는 함수는 다른 대상의 오류와 모르는 키를 보지 않고, 고른 대상 안의 모르는 키는 거부한다.
- **고르기와 실패(`ext-ui`, `vscode` 없는 모듈):** `dev.target` + 이미지 참조 `devImage` → 멈춤, `devImage` 없음 → 멈춤(고르기 창 없음), 모르는 대상, 고른 대상의 오류, Dockerfile 경로 결합(`dir` 빈 값과 있는 값). "대상 없이 열기"를 고르면 `dev.target`이 없을 때와 같은 이미지가 골라지고(언어, 이미지 참조, git 설정, 고르기 창), 그 선택이 기억되지 않는다.
- **겹침:** 5.7의 편집기 경로와 시스템 폴더 하나하나와 그 위·아래, 중복, `dev.caches` 경로.
- **고정 환경:** `sbuild-watch`와 모든 `execScript`·`execArgs`가 고정 `PATH`와 빈 로더 변수로, 셸은 `/bin/sh`로 돈다(인자 모양). 이미지 계약 시험에서 `PATH` 앞에 쓸 수 있는 폴더를 둔 이미지에 가짜 `grep`·`stat`을 심어도 정리 스크립트와 생존 확인이 진짜 도구를 쓰고, `docker exec` 안의 로더 변수가 비어 있다. 쓸 수 있는 곳을 가리키는 `LD_LIBRARY_PATH` 이미지는 띄우기 전에 거부되므로(5.6) 거부 시험(E5)으로 본다.
- **덧층:** 태그가 환경 ID·언어·레시피 파일(특히 `sbuild-watch`)마다 바뀐다. 덧층 빌드 인자에 Dockerfile 내용이 들어가지 않는다.
- **검사:** 출력 해석(코드 줄과 순번만, 그 밖은 무시), 코드마다 문구, 시작하지 못한 셸, 경로를 표준입력으로만 넘김, `hidden`(내용 있는 폴더, 파일)과 통과(없음, 빈 폴더), `link`(경로 끝과 조상의 링크, 예: `/var/run/x`).
- **겹침 순서:** `/root` 아래의 `dev.caches` 경로와 `/root/.cursor-server` 아래 경로는 "이미 tmpfs라 건너뜀"이 아니라 멈춤이다. 겹치지 않는 `/root`·`/tmp` 아래 경로만 건너뛴다.
- **대상 없이 열기:** 언어도 이미지 참조도 아닌 `devImage`는 쓰지 않고 git 설정이나 고르기 창으로 간다.
- **읽지 못한 설정:** 풀지 못한 파일과 뿌리를 못 읽은 파일은 멈추고, 단추를 누르면 기본 설정(파일이 없을 때와 같음)으로 연다.
- **`ONBUILD`와 로더 변수:** `Config.OnBuild`가 있으면 덧층을 만들지 않는다. `LD_PRELOAD`·`LD_AUDIT`·`GCONV_PATH`가 있음, `/usr/../root/lib`(접으면 `/root/lib`), `LD_LIBRARY_PATH`의 빈 조각·상대 경로·쓸 수 있는 곳(`/root/lib`, `/workspace`, 캐시 경로 아래)은 거부, `/usr/local/lib`·`/opt/x/lib`는 통과. 바꾼 이미지에도 같은 판정.
- **`runArgs`:** 더한 tmpfs의 꼴과 크기, 고정 인자·seccomp·`core=1`이 그대로, 경로 검사.
- **도구 알림:** 언어마다 목록, 확인 스크립트 출력 해석, 문구에 고정 이름만.
- **문구:** 동적 값이 없음(대상 이름을 넣은 설정으로 만든 문구에 그 이름이 없다).
- **이미지 계약(`images/test-images.mjs`):** glibc 픽스처(예: `debian:trixie-slim`과 `examples/cpp`의 빌드 Dockerfile) 위 덧층이 지금 기본 이미지의 계약(감시 시한, 읽기 전용, tmpfs, seccomp, 정리 스크립트)을 통과한다. Alpine 예제 위 덧층은 검사에서 `musl`로 멈춘다. 셸 없는 이미지는 `no-shell`.

## 7. 스파이크와 실측

### 7.1 스파이크 (계획의 첫 작업, 버리는 코드)

- **S1 (편집기 붙기):** glibc 베이스 넷(`debian:trixie-slim` 최소, `ubuntu:24.04`, `golang:1.24-bookworm`, `rust:1.88-bookworm`. Rust는 `CARGO_HOME`을 `/cache/cargo`처럼 시스템 밖으로 옮긴다, L17) 위에 5.5의 덧층을 손으로 얹고, Cursor 3.31.15와 VS Code 1.150.0이 격리 프로필로 붙는지 본다. 편집기 서버 설치, `sbuild-workspace` 활성화, 언어 묶음 설치. 붙지 못하면 무엇이 없어서인지(`tar`, `bash`, `libstdc++`, `ca-certificates` 등) 찾아 검사 목록(5.6)을 정한다. `docker image inspect`가 돌려주는 다이제스트를 덧층의 `FROM`에 쓸 수 있는지, 안 되면 설정 다이제스트로 하는 방법을 본다(5.5).
- **S2 (로그인 셸 `PATH`):** Debian·Ubuntu 베이스에서 `sbuild-path.sh`로 `bash -lc 'command -v cargo'`(이미지 `ENV PATH`의 도구)가 찾아지는지, 편집기 확장 호스트의 `PATH`에 그 폴더가 있는지.
- **S3 (libc 판별):** Alpine 예제 다섯, glibc 베이스 넷, `busybox:glibc`, 셸 없는 이미지(`gcr.io/distroless/static`)에서 검사 스크립트의 코드.
- **S4 (프록시와 태그):** 프록시 빌드 인자로 만든 환경 이미지를 CLI `sbuild build`가 다시 쓰는지("환경 이미지를 만듭니다"가 나오지 않음). `ARG HTTP_PROXY`를 선언한 Dockerfile에서 그 값이 어디에 들어가는지(`docker history`, 설정, 캐시)와 태그 재사용. `ARG`가 없는 Dockerfile의 캐시, `docker history`, 설정, 빌드 기록은 5.4의 2026-12-18 확인으로 갈음한다.

**[M13 스파이크]** 2026-12-18, `docs/superpowers/reports/2026-12-18-m13-spikes.md`. 멈춤 조건(5.11)에 걸린 것은 없다.

- 덧층 `FROM`(5.5): `ARG BASE_IMAGE`는 첫 `FROM` 앞(전역)이어야 한다(단계 뒤의 `ARG`는 `FROM`에서 빈다). containerd 이미지 저장소에서는 `<환경 태그>@<Id>`가 풀리지만, 기존 저장소(`overlay2`, `Id`가 설정 다이제스트)에서는 `<태그>@<Id>`, `<이름>@<Id>`, 맨 `sha256:<Id>`가 모두 레지스트리로 가서 실패한다(Bugbot 지적 뒤 `docker:29-dind`에서 측정). 두 저장소 모두에서 되는 것은 ID에 붙인 태그다. 그래서 빌드마다 무작위 이름의 핀(`docker tag <Id> sbuild-envpin-<p8>:<16 hex>`)을 붙여 넘기고 끝나면 핀만 지운다. 환경 태그가 옮겨 가도 핀은 옛 이미지를 가리키고, 덧층의 층은 확인한 이미지의 층으로 시작했다(두 저장소). 설정 다이제스트로 하는 방법은 쓰지 않는다.
- 편집기 붙기(S1): Debian·Ubuntu·Go·Rust 덧층에 Cursor 3.31.15와 VS Code 1.150.0이 붙었다(편집기 서버, `sbuild-workspace` 시작, 언어 묶음 확장). Cursor는 서버 설치 스크립트를 `bash`로 돌리므로 `bash`가 없으면 붙지 못한다(실측). 나머지 이름은 두 확장의 설치 스크립트를 읽어 정했다. 서버가 공유 볼륨에 없을 때 두 편집기 모두 `tar`(`gzip`)로 푼다. `tar`를 뺀 덧층에도 붙었지만 서버가 볼륨에 이미 있었고, 볼륨은 지우지 않았다. 그래서 5.6의 검사 도구에 편집기 서버 설치 스크립트가 없으면 실패하는 것(`bash`, `base64`, `flock`, `uname`, `nohup`, `chmod`, `dirname`, `sed`, `mktemp`, `cp`, `mv`, `tar`, `gzip`)을 더한다. `ps`, `ca-certificates`, `curl`·`wget`은 없어도 붙었다. 검사는 고정 `PATH`로 찾고 편집기는 이미지의 `PATH`로 찾으므로, 도구를 표준 폴더 밖에만 둔 이미지(Nix 등)는 붙을 수 있어도 검사에서 멈춘다. 이것은 한계로 문서에 적는다.
- 로그인 셸 `PATH`(S2): `sbuild-path.sh`가 PID 1의 `PATH`를 되살려 `bash -lc`·`sh -lc`에 이미지 폴더(`/usr/local/go/bin`, `/usr/local/cargo/bin`)가 보였다(덧층 없이는 Debian 계열의 `/etc/profile`이 기본값으로 되돌렸다). 덧층에 붙은 확장 호스트의 `PATH`에도 두 폴더가 있었다. 덧층 없이 잰 확장 호스트와의 비교는 없다. 호스트에 값을 쓰지 않는다.
- 정적 `tini`(S2b): Debian `tini` `0.19.0-3+b8`의 `/usr/bin/tini-static`, 아키텍처별 SHA-256을 덧층 첫 단계에서 맞춘다(값은 계획).
- libc(S3): glibc 판은 로더를 `--version`으로 돌려 읽는다. Alpine 예제는 `musl`, 셸 없는 이미지는 종료 127(`no-shell`)이었다.
- 프록시(S4): CLI는 편집기가 프록시 빌드 인자로 만든 환경 태그를 다시 쓴다. `ARG`를 선언한 Dockerfile만 `docker history`에 그 값이 남는다(L16).

### 7.2 실측 (마지막 작업, 보고서)

두 편집기(Cursor, VS Code)에서 한 번씩 잰다. 픽스처는 glibc다. 도구를 다 갖춘 대상(예: C/C++, `examples/cpp`의 Debian 빌드 Dockerfile에 `clangd`, `lldb`, `/usr/local/bin/lldb-dap` 링크를 더한 것)과 도구가 빠진 대상 하나를 둔다 **[구현자 재량]**. 빌드 Dockerfile에 canary 주석을 넣는다. 결과는 개수, 참·거짓, 코드, 해시, 시간으로만 남긴다.

| | 잴 것 | 기준 |
|---|---|---|
| E1 | 성공 경로 | 컨테이너의 언어 라벨이 `devImage`, 실행 이미지가 덧층 ID, `/repo` 읽기 전용(마운트 확인), `build.caches` 경로가 tmpfs. 편집·저장·호스트 반영 canary가 오간다. 언어 서버, 디버그(중단점·변수), 시험이 된다. 세션 끝에 컨테이너가 지워진다 |
| E2 | 로그인 셸 | `bash -lc`가 이미지 `ENV PATH`의 도구를 찾는다 |
| E3 | 재사용과 갱신 | 두 번째 시작은 아무것도 만들지 않는다. Dockerfile 한 바이트를 바꾸면 새 환경 태그와 덧층이 생긴다. 그 대상의 `sbuild build`가 편집기가 만든 환경 이미지를 다시 쓴다 |
| E4 | 도구 알림 | 도구가 빠진 대상에서 경고 하나, 편집은 계속된다 |
| E5 | 거부 | musl(Alpine 예제), `VOLUME`, `SBUILD_` `ENV`, `ONBUILD`, `ENV LD_PRELOAD`, `/root` 아래 `LD_LIBRARY_PATH`, 깨진 YAML(단추로 기본 설정), 셸 없음, 모르는 대상, 이미지 참조 `devImage` + `dev.target`, `devImage` 없음 + `dev.target`, 캐시 경로 `/workspace/x`·`/repo/x`·`/root/.vscode-server/x`·`/usr/local/bin`, 이미지 내용이 있는 캐시 경로, 깨진 Dockerfile이 각각 그 문구로 멈춘다. 컨테이너가 남지 않는다. 단추를 누르지 않으면 다른 이미지로 뜨지 않는다(A2) |
| E10 | 대상 없이 열기 | E5의 깨진 Dockerfile에서 단추를 누르면 `devImage`의 기본 이미지로 열리고, 그 창에서 Dockerfile을 고친 뒤 다시 시작하면 대상 환경으로 열린다. 명령 "대상 환경 없이 편집 시작"도 같다 |
| E11 | 고정 환경 | 대상 이미지의 `ENV PATH` 앞에 tmpfs 폴더를 두고 컨테이너 안에서 가짜 `grep`·`stat`을 심어도, 전달 경로 정리와 생존 확인이 진짜 도구로 돈다(정리 횟수, 생존 값) |
| E6 | 출력이 남지 않음 | 깨진 Dockerfile의 시작 전후로 출력 창 로그 파일에 Dockerfile canary가 없다. 같은 대상의 `sbuild build`는 터미널에 빌드 출력을 보인다 |
| E7 | 회귀 | `dev.target` 없는 파일은 기본 이미지로 뜬다. 바꾼 이미지(`devImage` 이미지 참조)도 그대로다 |
| E8 | 캐시 둘 | `dev.caches`와 다른 경로의 `build.caches`를 함께 두면 둘 다 붙고 서로 다른 경로다 |
| E9 | 평문 검사 | 측정 뒤 지금 하네스가 보는 곳(격리 프로필 전체, 확장 로그, `%TEMP%`·`%LOCALAPPDATA%`의 `SchrodingerBuild`·하네스 폴더, 클론과 그 데이터 폴더)과 새 Docker 볼륨에서 소스와 Dockerfile canary 0건. 덧층 이미지의 자기 층(`docker save`로 꺼낸 덧층의 층과 설정)에 Dockerfile canary 없음. 환경 이미지와 BuildKit 기록은 M3-A L4로 받아들인 곳이라 검색에서 뺀다. 검사가 맞는 것은 이 제외 때문이다(BuildKit 기록의 Dockerfile은 base64지만(`plaintext-locations.md:167`) 빌드 인자 줄은 평문이다(5.4의 확인)) |
| E12 | 빌드 취소와 상한 | 환경 이미지를 만드는 동안 진행 알림의 취소, 시간 상한 초과에서 `docker build`가 끝나고, 멈춤 알림이 뜨고, 컨테이너가 없다 |
| E13 | 정리 | 대상 이미지 컨테이너에서 M3-B B5의 세 경우(세션 폐기, 서버 연결 끊김, 편집기 강제 종료)에 컨테이너가 그 시간 규칙 안에 사라진다. 그동안 하네스는 생존을 갱신하는 단계(`probe`, `wsEngineRunning` 등)를 돌리지 않는다. 돌리면 컨테이너가 죽지 않아 잴 수 없다 |

- 보고서: `docs/superpowers/reports/<날짜>-m13-e2e.md`. 측정이 끝나면 만든 컨테이너, 환경·덧층 이미지와 그 BuildKit 기록을 프로젝트 라벨로 골라 지운다.

**[M13 실측]** 2026-12-18, `docs/superpowers/reports/2026-12-18-m13-e2e.md`. Cursor 3.31.15와 VS Code 1.150.0(Docker Desktop 4.102.0, Windows)에서 E1–E13이 모두 통과했고 멈춤 조건(5.11)은 보이지 않았다.
- E12에서 제품 문제를 찾았다. Windows에서 취소와 30분 상한이 `docker.exe`만 끝내고, 남은 buildx 플러그인이 BuildKit 빌드를 이었다. #290에서 프로세스 나무를 끝내게 고쳤고(5.3), 고친 확장으로 취소(누른 뒤 Cursor 3.1초, VS Code 2.9초)와 상한(VS Code, 30분 2.7초)을 다시 쟀다. Cursor의 상한은 고친 뒤 재지 않았다.
- E9: 하네스 검색의 hit는 모두 편집기 자신의 시험 결과 기록(M3-B D5)이었다. 그 밖의 곳, 새 볼륨, 덧층 14개의 자기 층에서 소스·Dockerfile canary는 0건이다.
- E13: 세션 폐기 30초, 서버 정지 271–273초, 편집기 강제 종료 292–294초(감시의 생존 시한 290초).

**[M13 Task 11 구현]** 하네스는 `scripts/e2e/m13.mjs`다(절차는 `scripts/e2e/README.md` "M13"). 표와 다르게 잰 것이 셋이다. E9의 덧층 검사는 `docker save` 대신 덧층으로 만든(띄우지 않은) 컨테이너에서 덧층 Dockerfile(`images/dev-target/Dockerfile`)이 넣는 경로를 `docker cp`로 꺼내 찾고, 설정은 `docker image inspect`와 `docker history`로 찾는다. 덧층의 자기 층에 든 것이 그 경로뿐이라 같은 내용이고, 환경 층을 꺼내지 않는다. E10의 "Dockerfile을 고친 뒤"는 `schrodinger.yml`이 좋은 Dockerfile을 가리키게 다시 쓰는 것으로 잰다. 큐가 Dockerfile 원문(canary)을 담지 않게 하려는 것이다. E11의 가짜 도구는 `grep`·`stat`에 sbuild의 컨테이너 명령이 쓰는 일곱(`sh`, `tr`, `cut`, `rm`, `date`, `touch`, `cat`)을 더했다. 가짜는 부른 쪽이 sbuild의 스크립트인지 적은 뒤 진짜 도구를 돌린다. 편집기 서버가 그 도구를 불러도 동작은 그대로이고, 판정은 sbuild의 스크립트가 가짜를 부르지 않았는지로 한다. E3의 "한 바이트"는 `RUN` 줄의 바이트다. 주석 한 바이트는 containerd 이미지 저장소에서만(빌드 출처 증명 때문에) 이미지 ID를 바꾸므로, 덧층이 새로 생기는지가 저장소에 따라 달라진다. E6은 깨진 Dockerfile로 시작해 멈추는 큐를 같은 측정 안에서 돌린 뒤 로그를 본다. E4의 알림은 프로필마다 한 번(5.8)이라, 드라이버가 큐를 띄우기 전에 격리 프로필의 그 알림 기록을 지우고, 큐는 같은 대상을 한 세션 더 열어 다시 뜨지 않는지 본다(두 세션에 한 번).

## 8. 한계 (받아들임)

- **L1 musl:** Alpine 같은 musl 이미지는 거부한다. `examples/`의 Alpine 빌드 Dockerfile 여섯은 `dev.target`으로 쓸 수 없다. 편집기용으로는 glibc 베이스로 바꿔야 한다(10장 D2).
- **L2 빌드 출력:** 편집기에서는 환경 이미지의 빌드 출력을 볼 수 없다. `sbuild build`로 본다. 덧층과 검사의 실패는 고정 코드로만 안다.
- **L3 tmpfs 캐시:** `build.caches`는 편집기에서 메모리다. 세션마다 의존성을 다시 받고, 받은 만큼 Docker VM 메모리를 쓴다.
- **L4 언어 도구:** 디버거, 언어 서버의 바이너리, Rust 표준 라이브러리 소스, 값 표시 스크립트는 사용자 이미지에 있어야 한다. 빌드 환경에 편집용 도구가 들어간다. 없으면 경고만 하고 그 기능이 되지 않는다.
- **L5 빌드 신뢰:** 환경 이미지를 만들면 사용자 Dockerfile의 `RUN`이 Docker 데몬에서 root로 돈다. CLI와 같고(M3-A L4), 검사 컨테이너는 그 작성자에 맞선 상자가 아니다. 빌드 Dockerfile은 바꾼 이미지처럼 멤버가 고르는 신뢰할 입력이다.
- **L6 쌓임:** 옛 환경·덧층 태그가 남는다. 라벨로 골라 지운다.
- **L7 옛 확장:** `dev.target`을 모르는 `sbuild-ui`는 `dev` 전체(`memory`, `caches` 포함)를 버리고 경고한 뒤 `devImage`의 기본 이미지로 연다.
- **L8 베이스 갱신:** 환경 태그는 Dockerfile 해시라, 태그로 쓴 베이스가 레지스트리에서 바뀌어도 다시 만들지 않는다. `sbuild build --rebuild-env`로 새로 만들면 편집기도 따라간다. 베이스는 다이제스트로 고정하기를 권한다.
- **L9 동시 빌드:** 같은 태그를 두 곳에서 함께 만들면 마지막 것이 태그를 갖는다. 덧층은 확인한 ID 위에 얹는다.
- **L10 캐시 경로:** `dev.caches`는 고정 경로다. 이미지의 `ENV`가 다른 경로를 쓰면 그 캐시는 쓰이지 않는다.
- **L11 실행 중 설정:** 편집기 컨테이너가 도는 동안 `docker inspect`에 환경 이미지의 `ENV`와 `build.caches`·`writable` 경로가 보인다.
- **L12 읽지 못한 설정:** `schrodinger.yml`을 풀지 못하거나 YAML이 깨져 뿌리를 읽지 못하면 `dev.target`이 있는지 알 수 없다. 시작을 멈추고 "이번만 기본 설정으로 열기"로만 연다. `dev.target`을 쓰지 않는 프로젝트도 같다(전에는 경고하고 기본 설정으로 열었다).
- **L18 `ONBUILD`와 로더 변수:** 빌드 Dockerfile이 `ONBUILD`를 선언하거나, `LD_PRELOAD`·`LD_AUDIT`·`GCONV_PATH`를 두거나, `LD_LIBRARY_PATH`에 편집기 컨테이너의 쓸 수 있는 곳을 넣으면 대상 환경으로 열지 않는다. 바꾼 이미지의 로더 변수도 같은 규칙으로 거부한다(이 판부터).
- **L13 판 차이:** 고른 대상 안에 이 `sbuild-ui`가 모르는 키(더 새 CLI의 기능)가 있으면 대상 환경으로 열지 않는다. "이번만 대상 환경 없이 열기"로 연다. `sbuild-ui`와 CLI를 같은 릴리스로 맞춘다.
- **L14 캐시 경로의 이미지 내용:** 빌드 Dockerfile이 `build.caches` 경로에 무언가를 미리 넣었으면(예: `CARGO_HOME` 아래에 `cargo install`) 편집기에서는 쓸 수 없다. CLI에서도 그 내용은 캐시 볼륨이 처음 만들어질 때 한 번만 채워진다.
- **L15 감시를 붙드는 컨테이너 코드:** 컨테이너 안의 root는 생존 파일을 직접 갱신해 감시를 붙들 수 있다(지금도 같다). 그때는 호스트의 정리가 컨테이너를 지운다. 고정 `PATH`는 이것을 막지 않는다.
- **L16 프록시를 선언한 Dockerfile:** 빌드 Dockerfile이 `ARG HTTP_PROXY` 등을 선언하면 편집기가 준 프록시 값이 그 환경 이미지의 기록과 캐시 키에 들어간다. 같은 태그를 CLI의 `--rebuild-env`가 프록시 없이 다시 만들 수 있다. 값은 비밀이 아니다.
- **L17 `/usr` 아래 캐시:** `build.caches`·`writable`이 시스템 폴더(5.7) 아래면 CLI에서는 되지만 편집기에서는 대상 환경으로 열지 않는다. 캐시 경로를 `/cache/…`처럼 시스템 밖으로 옮기고 이미지의 `ENV`를 맞춘다.

## 9. 구현자 재량

- 새 패키지의 이름과 옮기는 경계, `ext-protocol`이 대상 이름 정규식을 어떻게 갖는지.
- 정적 `tini`의 출처, `sbuild-path.sh`의 꼴, 덧층 레시피 해시를 만드는 방법.
- 환경 이미지 빌드의 시간 상한과 취소, 검사의 시간 상한, 검사 결과를 기억할지.
- tmpfs 크기, 언어별 도구 목록, 알림을 기억하는 단위, 문구의 낱말.
- 실측 픽스처와 하네스의 모양.

## 10. 요청자 결정 (승인 대상)

**[2026-12-18 승인]** 요청자가 아래 네 가지를 권장안대로 승인했다("승인 (권장)"). 고른 다른 안은 "승인, Alpine도 이번에", "승인, 캐시는 디스크 공유", "보류(W10의 8로)"였다.

1. **D1 접근과 설정(4장 A, 5.2, 5.3):** `dev.target: <대상>`과 언어인 `devImage`로 고른다. 편집기가 CLI와 같은 환경 이미지를 만들고 그 위에 `sbuild`의 고정 덧층을 얹는다. `dev.target`이 있으면 어떤 실패도 대상 환경으로의 시작을 멈추고 까닭을 알린다. 사용자가 그 알림의 "이번만 대상 환경 없이 열기"나 같은 이름의 명령을 고를 때만 그 시작을 `dev.target` 없이 연다. 조용히 넘어가지 않는다.
2. **D2 musl 거부(4장 가, L1):** 이번에는 Alpine 같은 musl 이미지를 거부한다. 예제 일곱 가운데 여섯이 Alpine이라 그대로는 `dev.target`으로 쓸 수 없다. 두 편집기의 언어별 musl 실측은 후속이다.
3. **D3 캐시는 메모리(5.7, L3):** `build.caches`와 `build.writable`은 편집기에서 tmpfs다. CLI의 캐시 볼륨을 나눠 쓰지 않는다. 대신 세션마다 의존성을 다시 받는다.
4. **D4 환경 이미지와 빌드 기록(5.4, 5.10):** 편집기도 환경 이미지와 BuildKit 빌드 기록(빌드 Dockerfile 전문, 그리고 `sbuild.containerProxy`가 있으면 그 프록시 빌드 인자)을 만든다. 위치는 M3-A가 받아들인 그곳이고, 만드는 주체가 하나 늘어난다. 빌드 출력은 편집기에 보이지 않고 `sbuild build`로 본다(L2).

## 11. 후속

- musl 이미지: 두 편집기에서 언어별(편집기 서버, `sbuild-workspace`, 고정 VSIX, 디버거)로 잰 뒤 받기. 편집기 서버 바이너리 볼륨을 libc마다 나눠야 할 수 있다.
- `dev.stage`: 같은 Dockerfile의 개발 단계를 고르기. 그 단계의 빌드 출력을 보일 길(CLI 명령 등)과 함께.
- 편집기에서 환경 이미지를 다시 만드는 명령, 옛 환경·덧층 태그 정리.
- `build.caches`의 디스크 볼륨을 받은 의존성에 한해 나눠 쓰기.
- linux-arm64(로드맵 W10 순서 9).
