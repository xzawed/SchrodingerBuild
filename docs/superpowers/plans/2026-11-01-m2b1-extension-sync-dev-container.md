# M2-B1 확장·동기화·개발 컨테이너 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 개발자가 보호된 저장소에서 "편집 시작"을 실행하면 다음이 이어진다.
- 비밀번호 + OTP로 편집 세션을 받는다.
- 개발 컨테이너에 연결된 창에서 평문으로 편집한다.
- 저장, 새 파일, 이름 변경, 삭제가 즉시 저장소에 암호문으로 반영되고, `git pull` 같은 저장소 쪽 변경도 작업 공간에 반영된다. 양쪽이 같은 파일을 동시에 바꾸면 어느 쪽도 버리지 않는다.
- 편집 세션이 끝나면(종료, 만료, 폐기, 연락 두절, 에디터 강제 종료) 컨테이너가 사라지고 창이 암호문 보기로 돌아간다.

**Architecture:**
- **확장 두 개** (보고서 결정):
  - `sbuild-ui`(`extensionKind: ["ui"]`): 호스트에서 돈다. 로그인, 편집 세션 토큰(`SecretStorage`), 서버 상태 확인, Docker 컨테이너 기동·정리, 창 전환, 호스트 저장소 변경 감시를 맡는다.
  - `sbuild-workspace`(`extensionKind: ["workspace"]`): 컨테이너 안에서 돈다. 키를 메모리로만 받아 `/repo`(암호문, 바인드 마운트)와 `/workspace`(평문, tmpfs) 사이를 동기화한다.
  - 두 확장이 함께 쓰는 명령 이름과 인자 타입은 작은 패키지 `@sbuild/ext-protocol`에 둔다.
- **동기화 엔진 `@sbuild/sync`:** 에디터 API에 의존하지 않는 Node 라이브러리다.
  - 경로 하나 또는 하위 트리를 "현재 상태에 맞추는(reconcile)" 방식이라 이벤트 종류(이름 변경, 생성, 삭제)를 구분하지 않아도 된다.
  - 모든 작업은 한 줄로 직렬화한다.
  - 양쪽 변경 판단의 근거는 "마지막으로 양쪽이 같았던 상태"(평문 해시와 암호문 헤더의 nonce)다. 암호화할 때마다 nonce가 새로 정해지므로, 저장소 파일이 바뀌었는지 크기나 시각 없이 판단할 수 있다.
- **서버 클라이언트 `@sbuild/edit-client`:** 인증 서버 HTTP 호출과 상태 확인 루프를 담는다. 상태 확인은 30초 간격이다. 만료와 연락 두절은 단조 시계 기반 시한 타이머로 판단한다.
- **개발 이미지 `images/dev-go`, `images/dev-python`:** 공식 언어 이미지 + 언어 서버 + 감시 프로세스로 구성한다.
  - 감시 프로세스는 `tini` 아래의 셸 스크립트다. 작업 공간 확장이 갱신하는 생존 파일이 290초 동안 갱신되지 않으면 끝나고, 그러면 컨테이너도 멈춘다.
  - 생존 파일은 UI 확장의 30초 핑이 있을 때만 갱신된다. 그래서 에디터가 죽고 컨테이너 쪽 확장 호스트만 남은 경우에도 5분 안에 끝난다.

**Tech Stack:**
- 기존: Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, pnpm 작업 공간, `@sbuild/crypto`
- 새 런타임 의존성: `ignore`(`.gitignore` 규칙 해석, `@sbuild/sync`). 다른 런타임 의존성은 추가하지 않는다.
- 새 개발 의존성: `esbuild`(확장 번들), `@vscode/vsce`(VSIX), `@types/vscode`.
  - `@types/vscode`는 `engines.vscode`의 최소 버전과 같은 버전으로 고정한다: `pnpm add -D @types/vscode@1.90.0`. vsce는 `@types/vscode`가 `engines`보다 새로우면 패키징을 거부한다.
  - 나머지는 설치 시점 최신 안정판을 `pnpm add -D`로 넣고 lockfile을 커밋한다.
- 이미지: `golang:1.24-bookworm` + gopls v0.18.1, `python:3.12-slim-bookworm`. 둘 다 `tini`, `procps`를 apt로 설치하고, Python 이미지는 `git`도 설치한다(Go 기반 이미지에는 이미 있다).
- 에디터 쪽 언어 확장(컨테이너에 설치): Go는 `golang.go`, Python은 basedpyright 확장(`detachhead.basedpyright`). 스파이크에서 이 둘로 자동완성, 정의로 이동, 오류 표시를 확인했다.
  - 스파이크 기록에 남은 것은 `golang.go` 로그 폴더와 진단 출처 `basedpyright`다. basedpyright 확장 ID는 Task 5 Step 6에서 설치 성공으로 확인한다.
- **작업 공간 패키지 참조:** 빌드하지 않은 소스를 바로 쓰도록, 다른 작업 공간 패키지를 import하는 패키지는 `tsconfig.json`의 `paths`와 `vitest.config.ts`의 `resolve.alias`를 둔다. 형태는 `packages/server`의 `@sbuild/crypto` 설정과 같다.
  - `sync` → `crypto`
  - `server` → `edit-client`
  - `ext-workspace` → `sync`, `crypto`, `ext-protocol`
  - `ext-ui` → `crypto`, `edit-client`, `ext-protocol`

**Spec:**
- 설계: `docs/superpowers/specs/2026-10-28-m2-editor-core-design.md`(이하 "설계")
- 스파이크 보고서: `docs/superpowers/spikes/2026-10-28-m2-editor-spike.md`(이하 "보고서")
- 서버 API: `docs/server.md`의 "편집 세션"

**범위 밖 (M2-B2에서 다룸, 끝의 예고 참고):**
- 임시본(설계 7장). B1에서는 세션이 끝날 때 저장할 수 있는 편집기를 먼저 저장하고, 나머지(제목 없는 편집기)는 되돌린다.
- 무시 파일 보관(7.1), `schrodinger.yml`(이미지 변경, 제외 목록)
- 기존 코드 가져오기(3.7), 저장소 재암호화(3.8). B1은 `rekeyRequired`를 상태 표시줄에 보여 주기만 한다.
- VSIX 릴리스 CI, 수용 예외 위치 운영 문서, 누출 검사 도구의 저장소 이전, 오프라인 미러 운영 문서
- 설계 11장 6·7(임시본 복원 거부)·9·11번, 5번의 복원 부분, 8번의 나머지. 13번은 B1의 Task 6이 온프레미스 compose 위에서 실측하고, B2는 B2가 더하는 흐름만 다시 잰다.

## Global Constraints

- 비밀값(편집 세션 토큰, DEK, 이름용 키)은 다음 어디에도 넣지 않는다:
  - Docker 명령줄 인자, 환경변수, 라벨, 파일
  - 로그, 출력 채널, 알림, `globalState`·`workspaceState`
- 로그에는 고정 문구, 종료 코드, 오류 이름만 남긴다. 오류 메시지와 경로는 비밀값이나 평문 이름을 담을 수 있다. 명령 실패는 `failureSummary`(오류 이름 + 스택의 함수 이름)로 남긴다.
- UI → 작업 공간 확장 전달은 `vscode.commands.executeCommand` 인자로만 한다. 키는 `Uint8Array`로 보낸다. 받는 쪽에는 `ArrayBuffer`로 도착한다(보고서 2번).
  - 키는 하나씩 최상위 인자로만 보내고 객체나 배열 안에 넣지 않는다. Task 5 Step 6 실측(Cursor `extensionHostProcess.js`): 편집기는 최상위 인자와 (중첩) 배열 원소만 바이트로 넘기고 일반 객체는 그대로 JSON으로 보내므로, 객체 안 `Uint8Array`는 `{"0":..,"1":..}`로 도착해 `WS.start`가 `nameKey must be 32 bytes`로 실패했다. Task 6 실측(VS Code 1.144): 배열 원소의 바이트도 바이트로 오지 않아 `WS.start`가 `keys must be a list of key bytes`로 실패했다. 그래서 키 목록을 배열 하나 대신 나머지 인자(`...keys`)로 보낸다. 명령 형식을 바꿀 때는 `sbuild-workspace` 버전을 올린다. UI 확장은 버전이 다를 때만 컨테이너의 작업 공간 확장을 다시 설치한다.
- 편집 세션 토큰은 `SecretStorage`에만 둔다. 로그인 응답의 액세스·리프레시 토큰은 편집 세션 발급에만 쓴다.
  - 발급 직후 `POST /auth/logout`으로 리프레시 토큰 가족을 폐기한다. 실패하면 무시한다.
  - 두 토큰은 어디에도 저장하지 않는다.
- 키 버퍼는 쓴 뒤 `zeroize`한다. 서버 응답으로 받은 키는 쓰지 않는 것(예: 키 갱신 때의 `nameKey`)도 바로 지운다. 작업 공간 확장은 세션이 끝날 때 가진 키를 모두 지운다.
- 평문 파일 이름과 내용은 다음에 넣지 않는다:
  - 호스트 디스크(저장소 폴더 포함)
  - UI 확장의 로그·알림·상태
  - 작업 공간 확장이 UI 확장으로 돌려주는 값

  작업 공간 확장은 평문 경로가 든 경고를 자기 쪽 `showWarningMessage`로만 보여 준다. 화면에는 어차피 평문이 있다. 이 알림이 호스트 쪽 로그에 남는지는 M2-B2의 누출 재실측(11장 9번)에서 확인한다.
- 저장소 쪽에는 `encryptFile` 결과만 쓴다. 쓰기는 원자적으로 한다: 같은 폴더의 `.sbtmp-<16 hex>`에 쓴 뒤 이름을 바꾼다.
- `.git`은 어느 쪽에서도 동기화하지 않는다. 작업 공간의 `.git`(사용자가 `git init`한 경우 포함)은 저장소로 절대 쓰지 않는다.
- **개발 컨테이너 실행 조건.** 출처가 둘이다.
  - 보고서 결정: `--read-only`, `/workspace`·`/root`·`/tmp` tmpfs에 `exec`, 호스트 포트 없음, 에디터 서버 실행 파일과 확장의 이름 있는 볼륨(`sbuild-<cursor|code>-bin`, `sbuild-<cursor|code>-ext`) 캐시
  - 설계 4장 그림과 4.2: `--rm`, 저장소를 `/repo`에 바인드 마운트(암호문)
  - 보고서는 "소스는 표준입력 tar로만 넣는다"고 정했다. 스파이크가 평문 소스를 tar로 넣었기 때문이다. B1에서는 평문이 컨테이너 경계를 넘지 않는다. 컨테이너 안 확장이 `/repo`의 암호문을 읽어 tmpfs에 복호화한다.
  - 암호문 바인드 마운트는 스파이크에서 실측하지 않았다. Task 3의 `bind mount` 항목과 Task 6의 M9·M10·M11·M12에서 실측한다.
  - 실패하면 요청자에게 돌아간다. 대안은 둘이다. (a) 클론을 WSL2 파일 시스템에 두게 안내한다. (b) 암호문도 표준입력 tar로 넣고, 정방향 쓰기는 UI 확장이 `docker exec`로 받아 호스트에 쓴다. (b)는 정방향 경로가 길어지고 UI 확장 코드가 늘어난다.
  - 정확한 인자는 Task 5의 `runArgs`가 유일한 기준이다. 고정 부분은 `packages/ext-ui/src/run-flags.json`에 두고 Task 3의 실측도 같은 파일을 읽는다.
- 상태 확인 30초. 시간 한도는 설계 11장의 "5분 이내"를 정리까지 포함해 지키도록 다음과 같이 잡는다.
  - 오프라인 유예는 270초다. 연락 두절 판정 + 정리(목표 30초)가 5분 안에 끝나게 한다. 구현의 정리 상한은 `WS.stop` 15초 + `docker rm -f` 30초라서 M2-B2에서 줄인다(실측 보고서 참고).
  - 감시 프로세스 생존 시한은 290초다. 감시 주기 5초 + 컨테이너 정지까지 5분 안에 끝난다.
  - 만료는 서버가 준 남은 초를 기준으로 단조 시계(`performance.now()`)로 판단한다(설계 8.3).
  - 설계 8.3의 "5분 넘게 이어지면"과 다른 값이다. 요청자 결정 D2를 따르고, Task 6에서 설계 8.3, 4.3, 13장을 갱신한다.
- 서버 주소는 `https://`여야 한다. `127.0.0.1`, `localhost`, `[::1]`만 `http://`를 허용한다.
- 서버 요청은 모두 `x-schrodinger-client: extension` 헤더를 붙인다. 감사 기록의 `client`가 이 값이 된다.
- 서버 요청 수 제한: `/edit-sessions/current/...`는 라우트별·세션마다 분당 10회다.
  - 키는 필요한 버전만 요청한다.
  - 404·410을 받은 버전은 그 세션에서 다시 요청하지 않는다. **[2026-12-27 구현]** 서버 자신의 오류 코드가 든 400·404·410만 그렇다. 코드가 다른 답(프록시 등)은 다음 핑 때 다시 묻는다.
  - 429를 받으면 `retry-after`(없으면 60초)까지 키 요청을 멈춘다.
- 테스트에는 에디터 API를 쓰지 않는다. `vscode`를 import하는 모듈은 연결 코드로만 두고, 판단 로직은 순수 모듈로 빼서 Vitest로 검사한다. 에디터 연결 부분은 Task 5 Step 6과 Task 6에서 실측한다.
- 확장 패키지 이름은 vsce 규칙에 따라 범위 없이 `sbuild-ui`, `sbuild-workspace`로 한다. publisher는 `sbuild`다. pnpm 필터는 `--filter sbuild-ui`처럼 쓴다.
- vsce 패키징은 `vsce package --no-dependencies --allow-missing-repository --skip-license -o <파일>`로 한다. 저장소 URL과 라이선스 파일이 없어서 생기는 대화형 질문을 막는다.
- VSIX 안의 파일 목록은 `tar -tf <파일>.vsix`로 확인한다. Windows의 `tar`(bsdtar)는 zip을 읽는다. PowerShell 5.1의 `Expand-Archive`는 확장자가 `.zip`이 아니면 거부한다.
- PowerShell 5.1의 파이프는 바이너리를 망가뜨린다. 바이너리를 넘길 때는 `-o` 파일이나 `cmd /c`를 쓴다.

## Review Focus

1. **평문이 저장소나 호스트에 쓰이지 않는다.** 확인할 경로:
   - 정방향 쓰기, 무시 대상, 작업 공간 `.git`, 심볼릭 링크, 너무 긴 이름, 역슬래시나 NFC가 아닌 이름
   - UI로 돌아가는 오류 값

   → Task 1, 4, 5
2. **편집 중 호스트에서 `git pull`이나 브랜치 전환이 일어난다.** 다음을 확인한다.
   - 저장소 변경이 작업 공간에 반영된다.
   - 사용자가 방금 고친 파일은 지워지거나 덮이지 않는다. 같은 파일을 양쪽이 바꾸면 충돌 사본이 남는다.
   - 자기가 쓴 파일이 되돌아와 다시 쓰이는 반복이 없다.
   - 크기가 같은 교체도 놓치지 않는다.

   → Task 1, 6
3. **키를 지운 뒤에는 아무것도 쓰지 않는다.** `stop`이나 키 교체 중에 진행 중이던 작업이 0으로 채운 키로 암호화하지 않는다. → Task 1, 4
4. **폐기, 만료, 연락 두절, 사용자 종료.** 각각 컨테이너가 사라지고 로컬 창으로 돌아간다. 폐기는 1분 안, 연락 두절은 5분 안이다. → Task 2, 5, 6
5. **에디터를 강제 종료했는데 컨테이너 쪽 확장 호스트가 남아 있다.** 생존 신호는 UI 핑에 묶여 있으므로 5분 안에 컨테이너가 멈춘다. → Task 3, 4, 6
6. **비밀값이 `docker inspect`, 컨테이너 환경변수·로그, 서버 로그, 감사 detail, 프로필 저장소, 볼륨에 없다.** → Task 5, 6
7. **키 버전이 섞인 저장소를 연다.** 필요한 버전만 받아 요청 수 제한을 넘지 않고, 저장은 항상 활성 버전으로 한다. → Task 1, 4, 5

## PR 단위 진행 규칙 (사용자 요구)

- 작업 하나가 PR 하나다. 각 작업은 최신 `origin/master`에서 `feat/m2b1-tN-<slug>` 브랜치로 시작한다. 보호된 `master`에 직접 푸시하지 않는다.
- **병합 조건:** 리뷰어가 해당 작업의 테스트를 직접 실행하고 APPROVED를 내야 한다. 컨트롤러는 병합 직전에 다음을 실행하고 숫자를 PR 본문에 적는다.
  - `pnpm test`
  - `pnpm typecheck`
  - `pnpm build`
  - 기본 병렬 실행에서 scrypt 테스트가 5초 타임아웃으로 실패하면 `--maxWorkers=4`와 실패 파일 재실행으로 확인한다(M2-A 관행).
  - 작업 공간 패키지를 추가하거나 의존성을 바꾸는 작업(1, 2, 4, 5)은 `docker build -f docker/server.Dockerfile -t sbuild-server:check .`도 실행한다.
    - `docker/server.Dockerfile`은 루트 매니페스트와 `crypto`·`server`의 `package.json`만 복사한 뒤 `pnpm install --frozen-lockfile`을 실행한다. lockfile에 새 패키지가 생기면 이 단계가 깨질 수 있다.
    - 실패하면 그 작업에서 Dockerfile을 고친다(필요한 `package.json` COPY 추가 등).
- 작업 의존: 1, 2, 3은 서로 독립이다. 4는 1이 필요하다. 5는 2·3·4가 필요하고, 6은 5가 필요하다.
- **요청자 결정:** 아래 "요청자 결정 사항"의 D1, D2는 PR #24 병합 전에 요청자가 권장안으로 정했다.

## 요청자 결정 사항

- **D1. 에디터가 죽은 뒤의 폐기 반영.** 설계 4.3은 "확장 부분이 죽었을 때도 위 시간 안에 종료"를 요구한다. "위 시간"에는 폐기 즉시 종료가 들어 있다.
  - 이 계획에서 서버 상태 확인은 UI 확장만 한다. 에디터가 강제 종료되면 상태 확인도 멈춘다. 그 사이에 폐기가 일어나면, 컨테이너는 폐기 1분 안이 아니라 에디터 종료 5분 안에 사라진다.
  - **권장안:** 이대로 둔다. 에디터가 죽은 동안에는 화면이 없고, 평문은 tmpfs에만 있다. 이 범위를 설계 4.3에 적는다.
  - **대안:** 작업 공간 확장도 토큰을 받아 UI 핑이 끊기면 직접 상태 확인을 한다. 토큰이 컨테이너 메모리에 들어가고, 작업 공간 확장에 서버 통신이 생긴다.
  - **결정:** 권장안. 에디터가 죽은 뒤에는 폐기와 상관없이 5분 안에 컨테이너가 사라지는 것으로 충분하다. Task 6에서 설계 4.3에 적는다.
- **D2. 시간 한도 값.** 설계 8.3과 13장의 오프라인 유예 5분, 4.3의 생존 신호 5분은 `[설계자 판단]` 값이다. 설계 11장의 "서버 차단 5분 이내", "강제 종료 후 5분 안"은 화면 전환과 컨테이너 소멸까지를 센다.
  - **권장안:** 정리 시간을 빼서 오프라인 유예 270초, 감시 프로세스 290초로 잡는다. 11장 기준을 정리까지 포함해 지킨다.
  - **대안:** 두 값을 5분으로 두고, 11장 기준을 "판정까지 5분, 정리는 별도"로 해석해 기록한다.
  - **결정:** 권장안. 오프라인 유예 270초, 감시 프로세스 290초.

## 파일 구조

| 경로 | 책임 |
|---|---|
| `packages/sync/` | `@sbuild/sync`. 키 묶음, `.gitignore` 규칙, 원자적 쓰기, 저장소 버전 수집, 동기화 엔진 |
| `packages/edit-client/` | `@sbuild/edit-client`. 서버 HTTP 클라이언트, 상태 확인 루프 |
| `images/common/sbuild-watch` | 감시 프로세스(POSIX sh) |
| `images/dev-go/Dockerfile`, `images/dev-python/Dockerfile` | 개발 이미지. 빌드 컨텍스트는 `images/` |
| `images/test-images.mjs` | 이미지와 바인드 마운트 실측 스크립트(Docker 필요, `pnpm images:test`) |
| `packages/ext-protocol/` | `@sbuild/ext-protocol`. 두 확장이 공유하는 명령 이름, 인자 타입, 경로 상수 |
| `packages/ext-workspace/` | `sbuild-workspace` 확장. 엔진 연결, 명령, 생존 파일 |
| `packages/ext-ui/` | `sbuild-ui` 확장. 저장소 감지, git 설정, 로그인, 컨테이너, 창 전환, 세션 종료 |
| `scripts/e2e/` | Task 6 실측 스크립트(작업 공간 밖, 테스트 대상 아님) |
| `docs/extension.md` | 사용자·운영 문서 |

---

### Task 1: 동기화 엔진 (`@sbuild/sync`)

**Files:**
- Create:
  - `packages/sync/package.json`
    - `"name": "@sbuild/sync"`, `"type": "module"`
    - exports·scripts는 `@sbuild/crypto`와 같은 형태
    - dependencies: `@sbuild/crypto: workspace:*`, `ignore`
  - `packages/sync/tsconfig.json`(`paths`로 `@sbuild/crypto` → `../crypto/src/index.ts`), `tsconfig.build.json`, `vitest.config.ts`(같은 `resolve.alias`)
  - `packages/sync/src/index.ts`, `keyring.ts`, `ignore-rules.ts`, `fs-util.ts`, `scan.ts`, `engine.ts`
- Test:
  - `packages/sync/test/helpers.ts`
  - `packages/sync/test/engine.test.ts`
  - `packages/sync/test/conflict.test.ts`
  - `packages/sync/test/keyring.test.ts`
  - `packages/sync/test/ignore-rules.test.ts`
  - `packages/sync/test/scan.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // keyring.ts — 키 버퍼는 KeyRing이 소유한다. dispose()가 모두 zeroize한다.
  export class KeyRing {
    constructor(nameKey: Buffer, active: { version: number; key: Buffer });
    readonly nameKey: Buffer;
    get active(): { version: number; key: Buffer };
    get(version: number): Buffer | undefined;   // active 포함
    add(version: number, key: Buffer): void;
    // 같은 버전이 이미 있을 때: 같은 Buffer 객체면 아무것도 하지 않는다. 다른 객체면 새 버퍼를 zeroize하고 무시한다.
    setActive(version: number): void;           // 이미 들어 있는 버전만. 없으면 throw
    dispose(): void;
  }
  export function isZeroKey(key: Buffer): boolean;

  // ignore-rules.ts
  export class IgnoreRules {
    constructor(workspaceRoot: string);
    reload(): Promise<void>;           // 작업 공간의 모든 .gitignore를 다시 읽는다
    isIgnored(plainRel: string, isDir: boolean): boolean;
  }
  // 경로 조각 중 하나라도 '.git'이거나, 마지막 조각이 '.sbtmp-'로 시작하면 항상 true

  // fs-util.ts
  export interface SyncFs {  // node:fs/promises의 부분집합. 테스트가 실패를 주입한다
    readFile; writeFile; rename; unlink; mkdir; rmdir; readdir; lstat; open;
  }
  export const nodeFs: SyncFs;
  export async function atomicWrite(fs: SyncFs, absPath: string, data: Buffer): Promise<void>;
  export async function pruneEmptyDirs(fs: SyncFs, root: string, fromDir: string): Promise<void>; // root와 root/.git은 지우지 않음
  export async function readCipherNonce(fs: SyncFs, absPath: string): Promise<string | undefined>;
  // HEADER_LENGTH 바이트만 읽어 parseHeader().nonce를 hex로. 파일이 없거나 SCHR 헤더가 아니면 undefined
  export async function removeStaleTemps(fs: SyncFs, root: string): Promise<number>; // .git 밖의 .sbtmp-* 삭제
  export const sha256hex: (data: Buffer) => string;

  // scan.ts — 헤더(HEADER_LENGTH 바이트)만 읽는다
  export async function scanRepoVersions(repoRoot: string, projectId: string): Promise<number[]>; // 정렬, 중복 제거

  // engine.ts
  export type SyncIssueCode =
    | 'MALFORMED_NAME' | 'NOT_ENCRYPTED' | 'WRONG_PROJECT' | 'TAMPERED'
    | 'NAME_TOO_LONG' | 'INVALID_NAME' | 'UNSUPPORTED_ENTRY'
    | 'CONFLICT' | 'IO_ERROR' | 'KEYS_DISPOSED' | 'KEY_VERSION_UNAVAILABLE';
  export interface SyncIssue {
    code: SyncIssueCode;
    repoRel?: string;   // 저장소 쪽 문제: 암호화된 경로만
    plainRel?: string;  // 작업 공간 쪽 문제와 CONFLICT에만. UI 확장으로 보내지 않는다
  }
  export interface SyncEngineOptions {
    repoRoot: string; workspaceRoot: string; projectId: string; keys: KeyRing;
    onIssue(issue: SyncIssue): void;
    fs?: SyncFs;                  // 기본 nodeFs
    retryDelaysMs?: number[];     // 기본 [100, 400, 1600]
    now?: () => Date;             // 충돌 사본 이름용. 기본 () => new Date()
  }
  export class SyncEngine {
    constructor(opts: SyncEngineOptions);
    initialLoad(): Promise<{ files: number }>;
    enqueueWorkspace(plainRel: string): void;  // 같은 경로는 합쳐진다. '' = 작업 공간 전체
    enqueueRepo(repoRel: string): void;        // '' = 저장소 전체
    fullRescan(): Promise<void>;               // 양쪽 전체를 다시 맞춘다
    addKey(version: number, key: Buffer): Promise<void>;  // 대기 중이던 파일을 다시 처리
    markUnavailable(version: number): Promise<void>;      // 서버가 404·410을 준 버전. 대기 중이던 파일을 다시 처리
    setActive(version: number): void;          // KeyRing.setActive
    pendingVersions(): number[];               // 사용 불가로 표시된 버전은 뺀다
    stopped(): boolean;                        // KEYS_DISPOSED로 멈췄거나 dispose됨
    idle(): Promise<void>;                     // 큐가 빌 때 resolve
    stats(): { repoWrites: number; workspaceWrites: number; repoDeletes: number; workspaceDeletes: number; conflicts: number };
    dispose(): Promise<void>;                  // 새 작업을 받지 않고, 진행 중인 작업이 멈출 때 resolve
  }
  ```
- **상태표:** 엔진은 평문 경로마다 `{ repoRel, plainHash, cipherNonce }`를 메모리에 둔다.
  - 이 표는 "마지막으로 양쪽이 같았던 상태"다. 삭제, 충돌, 반복 방지는 모두 이 표를 근거로 판단한다.
  - `cipherNonce`는 그 시점 저장소 파일 헤더의 nonce(hex)다. 엔진이 쓴 파일이든 읽은 파일이든 같다.
  - 저장소 파일이 "그사이 바뀌었는지"는 `readCipherNonce(repo/E) !== cipherNonce`로 판단한다. 크기와 mtime은 쓰지 않는다.
  - 디스크에 저장하지 않는다.
    - **[2026-12-27 구현]** 디스크에는 여전히 쓰지 않지만, 같은 컨테이너에서 엔진이 다시 뜰 때(창 새로 고침, 다시 연결) 이어받도록 컨테이너의 tmpfs에 기록을 남긴다(`packages/sync/src/sync-record.ts`, `recordDir`). 경로는 암호화된 것만 적는다. 한 번에 다 쓴 첫 부분 뒤에 바뀐 줄을 덧붙이는 꼴이다. 파일 2만 개에서 모두 다시 쓰면 약 85 ms, 한 파일의 줄은 약 0.05 ms였다(컨테이너 tmpfs에서 잰 값).
    - 엔진이 저장소나 작업 공간의 경로를 바꾸기 바로 전에 그 줄을 먼저 물린다(`changing`). 결과를 확인하거나 저장소를 다시 읽어 같음을 본 뒤에만(`agreed`) 다시 적는다. 새로 쓰는 길을 더하면 이 순서를 지킨다. 뒤처진 줄이 남으면 다음 엔진이 되돌린 편집을 덮거나 되살린 파일을 지울 수 있다.
    - 사용자를 대신해 작업 공간에 쓰거나 지우는 곳(`mergeWrite`, `settle`의 지우기, 임시본, 가져오기)은 일부러 줄을 물리지 않는다. 줄이 남아 있어야 바로 뒤에 죽어도 다음 엔진이 사용자의 편집이나 삭제로 보고 저장소에 보낸다. 물리면 충돌 사본이 생기거나 지운 파일이 돌아온다.
    - 프로젝트, 판, 작업 공간 폴더의 장치·inode가 다르거나 온전하지 않으면 쓰지 않는다. 기록된 파일이 작업 공간에 하나도 없을 때도 쓰지 않는다.
  - **[2026-12-27 구현]** 작업 공간의 파일을 바꾸거나 지우기 바로 전에 그 파일이 판단할 때의 내용인지 해시로 다시 본다(`stillHolds`). `atomicWrite`의 `ready`가 임시 파일을 다 쓴 뒤, 이름을 바꾸기 바로 전에 묻는다. 달라졌으면 지금 상태로 다시 판단한다. 충돌 처리 1–2번은 그래서 저장소 평문의 임시 파일, 충돌 사본, 이름 바꾸기 순서다. 남는 틈은 파일 연산 하나다(`docs/extension.md` "알려진 한계").
- **이름 사전 검사 (정방향):** `encryptPath` 전에 P의 각 조각을 본다.
  - `\`가 들어 있거나 `segment.normalize('NFC') !== segment`이면 `INVALID_NAME`(`plainRel`)으로 알리고 쓰지 않는다.
  - Linux에서는 둘 다 정상 파일 이름이지만, 역방향 복호화가 거부하거나(NFC) Windows 클론에서 다른 경로가 된다(역슬래시).
- **충돌 처리 `conflict(P, E)`:** 저장소 내용과 작업 공간 내용이 둘 다 마지막 동기화 뒤에 바뀐 경우다.
  1. 작업 공간 쪽 P를 충돌 사본 이름 C로 옮긴다. 같은 종류의 파일 충돌이면 복사이고, 종류 충돌이면 5번대로 이름 바꾸기다.
     - C는 마지막 조각에 `.sbuild-conflict-<UTC YYYYMMDDTHHMMSSZ>`를 붙인 것이다. 같은 이름이 있으면 `-2`, `-3`…을 붙인다.
     - 붙인 결과가 `MAX_NAME_BYTES`를 넘으면 원래 이름의 앞부분을 UTF-8 문자 경계에서 잘라 맞춘다.
  2. 저장소 평문을 `workspace/P`에 쓰고 상태표를 `{ E, hash(저장소 평문), 저장소 nonce }`로 갱신한다.
  3. `CONFLICT`(`plainRel: P`)를 알리고 C를 정방향 큐에 넣는다. C는 무시 규칙과 상관없이 추적 대상으로 취급한다(엔진의 강제 추적 집합). 그래서 저장소에도 암호문으로 남고 세션이 끝나도 사라지지 않는다.
  4. 1–3 전에 저장소 파일의 키 버전을 본다. 먼저 `markUnavailable`로 표시된 버전인지 확인하고, 그다음 키가 있는지 확인한다.
     - 사용 불가 버전이면 저장소 내용은 누구도 복호화할 수 없다. 작업 공간 내용을 활성 버전으로 저장소에 쓰고 `KEY_VERSION_UNAVAILABLE`(`repoRel: E`)을 알린다. 작업 공간 편집이 영영 저장되지 않는 상태를 막는다. 덮어쓴 옛 암호문은 git 이력에만 남는다(`docs/extension.md`에 적는다).
     - 키가 아직 없으면 충돌 판정을 미루고 P를 그 버전의 대기 목록에 넣는다. 어느 쪽도 쓰지 않는다.
  5. **종류 충돌:** 정방향 2·3단계와 역방향 2·3단계는 반대쪽 같은 경로에 다른 종류(파일과 폴더)가 있으면 `conflict(P, E)`로 넘긴다. 이 경우 작업 공간 쪽은 종류와 상관없이 항상 이름 바꾸기로 C에 옮긴다. 그래야 그 자리에 저장소 쪽 종류를 펼칠 수 있다. 강제 추적 집합은 C와 그 아래 경로 전체에 적용한다.
     - **[2026-12-27 구현]** 작업 공간의 P가 파일이고 저장소의 E가 폴더일 때, E 아래의 모든 항목이 상태표와 같은 nonce의 파일(과 그런 파일만 든 폴더)이면 종류 충돌이 아니라 작업 공간이 폴더를 파일로 바꾼 것이다. 정방향 4처럼 아래 항목을 지운 뒤 정방향 2로 P를 쓴다. 역방향 3에서 먼저 만나도 같다.
     - **[2026-12-27 구현]** 거꾸로 작업 공간의 P가 폴더이고 저장소의 E가 파일일 때, P 아래의 모든 항목이 상태표와 같은 해시의 파일(과 그런 파일만 든 폴더)이면 저장소가 폴더를 파일로 바꾼 것이다. 아래 파일을 하나씩 `stillHolds`로 다시 보고 지운 뒤 역방향 2로 P를 쓴다(`removeSyncedFolder`). 고쳤거나 새로 만든 파일, 무시 파일, 링크가 있거나, 지우는 사이에 저장한 것이 있거나, 그 아래에 확인되지 않은 쓰기가 있으면 종류 충돌이다. 정방향 3에서 먼저 만나도 같다.
     - **[2026-12-27 구현]** 옮긴 것이 폴더면 C 자신과, 그 폴더에서 추적하던 것(과 그 안의 충돌 사본)만 강제로 추적한다. 나머지는 새 경로와 옛 경로의 무시 규칙으로 가리고, 무시 대상이면 저장소 대신 보관소에 넣는다. 위 규칙의 까닭은 충돌 사본을 남기는 것이고, 원래 저장소에 가지 않던 무시 파일까지 저장소에 쓰려는 것이 아니었다(`docs/extension.md` "충돌 사본").
- **정방향(작업 공간 → 저장소), 평문 경로 P:**
  1. 무시 대상 확인:
     - `.git` 조각과 `.sbtmp-` 이름은 항상 건너뛴다.
     - `IgnoreRules.isIgnored(P)`가 거짓이거나 P가 강제 추적 집합에 있으면 계속한다.
     - 참이면 "추적 중"인지 본다(git과 같다). 추적 중이면 계속하고, 아니면 아무것도 하지 않는다.
       - "추적 중"은 상태표에 P(폴더면 P 아래 항목)가 있거나, 이름 사전 검사를 통과한 P의 `repo/encryptPath(P)`가 있는 경우다.
       - 이름 사전 검사나 `encryptPath`가 실패하면 추적 중이 아닌 것으로 보고 조용히 건너뛴다. 무시 대상의 이름 문제는 알리지 않는다.
     - **무시 폴더 캐시:** 무시 대상이면서 추적 중이 아닌 폴더는 기억해 두고, 그 아래 경로는 개별 검사 없이 건너뛴다. 조상 폴더 캐시 확인은 P의 `lstat`보다 먼저 한다. `npm install` 같은 대량 생성이 바인드 마운트 너머의 `lstat`으로 큐를 막지 않게 하려는 것이다.
       - 캐시는 `.gitignore` 재적재 때, 그리고 그 폴더 아래로 역방향 처리가 들어올 때 비운다.
  2. P가 파일이면:
     - 내용의 해시 h가 상태표의 `plainHash`와 같으면 끝낸다.
     - 이름 사전 검사를 한 뒤 `encryptPath(nameKey, P)`로 E를 구한다.
       - `NameTooLongError`이면 `NAME_TOO_LONG`, 그 밖의 `Error`이면 `INVALID_NAME`이다. 둘 다 `plainRel`을 담아 알리고 쓰지 않는다.
     - `n = readCipherNonce(repo/E)`로 저장소 쪽을 확인한다:
       - 상태표가 있고 `n`이 `cipherNonce`와 다르며 `n`이 있으면, 저장소가 그사이 바뀐 것이다. 저장소 평문 해시가 h와 같으면 상태표만 갱신하고, 다르면 `conflict(P, E)`다.
       - 상태표가 없고 `n`이 있으면 같은 판단을 한다(동기화한 적 없는 저장소 파일과 새 작업 공간 파일이 부딪힌 경우).
       - 그 밖(`n`이 없거나 상태표와 같음)이면 계속한다.
     - 활성 키가 0으로 채워져 있으면(`isZeroKey`) 쓰지 않고 `KEYS_DISPOSED`를 알린 뒤 엔진을 멈춘다.
     - `encryptFile({ key: active.key, projectId, dekVersion: active.version, relPath: P, plaintext })`로 암호화한다.
     - 부모 폴더를 만들고 `atomicWrite(repo/E)`로 쓴 뒤 상태표를 `{ E, h, 새 nonce }`로 갱신한다.
  3. P가 폴더이면:
     - `repo/encryptPath(P)` 폴더를 만든다.
     - 자식마다 정방향을 수행한다.
     - 상태표에서 P 아래에 있는데 작업 공간에 없는 항목은 4로 처리한다.
     - **[2026-12-27 구현]** `repo/encryptPath(P)`도 폴더면 P 자신의 상태표 항목(양쪽이 파일이던 때의 것)을 지운다. 남기면 나중에 옛 내용 그대로 만든 파일 P를 이미 동기화한 것으로 보고, 폴더를 지운 뒤의 정리(4)도 건너뛴다.
  4. P가 없으면, 상태표의 P와 P 아래 항목마다:
     - `n === cipherNonce`이면 `repo/E`를 지우고, `pruneEmptyDirs`로 빈 부모 폴더를 정리한다.
     - `n`이 없으면 상태표 항목만 지운다.
     - 그 밖이면 저장소가 그사이 바뀐 것이다(예: `git pull`). 저장소 파일은 두고, 상태표 항목을 지운 뒤 E를 역방향 큐에 넣는다. 작업 공간에 저장소 내용이 다시 생긴다.
     - **[2026-12-27 구현]** P가 폴더였으면 저장소의 그 폴더 아래에 남은 빈 하위 폴더도 정리한다. 남기면 다음 전체 맞춤의 역방향이 빈 폴더를 다시 만든다. 역방향은 작업 공간에 없는 폴더 아래에 상태표 항목이 있으면(아직 정방향이 보지 못한 삭제다) 그 폴더와 하위 폴더를 만들지 않고 내용만 본다. 새 파일은 자기 부모 폴더를 만들며 온다.
  5. P가 심볼릭 링크나 특수 파일이면 `UNSUPPORTED_ENTRY`(`plainRel`)로 알리고 건너뛴다(설계 2.2).
  6. 바뀐 파일이 `.gitignore`이면 2초 동안 더 오는 `.gitignore` 변경을 모은 뒤 규칙을 다시 읽고 작업 공간 전체에 정방향을 수행한다. 자동 저장(1초)으로 편집 중에 여러 번 바뀌어도 전체 정방향은 한 번이다. 새로 무시 대상이 된 파일은 추적 중이므로 계속 동기화된다.
- **역방향(저장소 → 작업 공간), 암호화 경로 E:**
  1. E의 조각 중 하나가 `.git`이거나 마지막 조각이 `.sbtmp-`로 시작하면 무시한다.
  2. E가 파일이면:
     - `decryptPath(nameKey, E)`로 P를 구한다. `DecryptionError`이면 `MALFORMED_NAME`(`repoRel`)이다.
     - `n = readCipherNonce(repo/E)`. 상태표의 P가 `repoRel === E`이고 `cipherNonce === n`이면 끝낸다. 자기가 쓴 파일이 되돌아온 경우이거나 바뀌지 않은 경우다.
     - `isEncrypted`가 거짓이면 `NOT_ENCRYPTED`, 헤더의 projectId가 다르면 `WRONG_PROJECT`다.
     - 키 버전이 `markUnavailable`로 표시돼 있으면 `KEY_VERSION_UNAVAILABLE`(`repoRel`)로 알리고 그 파일을 대기 목록에서 뺀다. 작업 공간은 건드리지 않는다.
     - 그 밖에 키 버전이 `KeyRing`에 없으면 대기 목록에 넣는다(`pendingVersions`).
     - `decryptFile`이 `TAMPERED` 등으로 실패하면 `TAMPERED`다.
     - 저장소 평문 해시를 r, `workspace/P`의 해시를 w(없으면 없음)라 할 때:
       - `w === r`: 상태표만 `{ E, r, n }`으로 갱신한다.
       - `workspace/P`가 없거나, 상태표가 있고 `w === plainHash`(작업 공간은 마지막 동기화 뒤 그대로): `atomicWrite(workspace/P)` 후 상태표 갱신
       - 그 밖(작업 공간도 바뀌었거나, 상태표 없이 다른 내용이 있음): `conflict(P, E)`
  3. E가 폴더이면 `workspace/P` 폴더를 만들고 자식마다 역방향을 수행한다.
  4. E가 없으면, 상태표에서 `repoRel`이 E이거나 E 아래인 항목마다:
     - `workspace/P`의 해시가 상태표와 같으면 지우고 빈 폴더를 정리한다.
     - 다르면 사용자가 그사이 고친 것이므로 지우지 않고 정방향을 수행해 저장소에 다시 쓴다.
- **직렬화:** 모든 처리는 promise 큐 하나로 직렬화한다. 큐에 아직 남아 있는 같은 경로는 하나로 합친다.
- **I/O 오류:** 한 경로의 파일 시스템 오류(`EBUSY`, `EACCES`, `EIO`, `ENOSPC` 등)는 `retryDelaysMs` 간격으로 3번 다시 시도한다.
  - 그래도 실패하면 `IO_ERROR`(정방향은 `plainRel`, 역방향은 `repoRel`)를 알리고 다음 경로로 넘어간다. 큐는 멈추지 않는다.
  - 남은 `.sbtmp-*`는 `initialLoad`와 `fullRescan` 시작 때 양쪽 모두에서 지운다.
- **키 수명:**
  - 작업 하나는 여러 `await`를 거친다. 각 `await` 뒤와 모든 쓰기 직전에 `disposed`를 확인하고, 참이면 쓰지 않고 그만둔다.
  - 이름 암호화·복호화와 내용 암호화·복호화 직전에 쓸 키(이름용 키 또는 DEK)가 0으로 채워져 있으면 `KEYS_DISPOSED`를 알리고 엔진을 멈춘다(`stopped()`가 참). 호출자가 키를 먼저 지우는 실수를 막는 마지막 장치다.
  - `dispose()`는 진행 중인 작업이 멈춘 뒤 resolve한다. 호출자는 그다음에만 `KeyRing.dispose()`를 부른다.
- **오류 값 규칙:** `SyncIssue`의 `repoRel`에는 암호화된 경로만 넣는다. `DecryptionError`와 파일 시스템 오류의 메시지는 넣지 않는다.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `helpers.ts`:
    - `makeKeys()`: 무작위 이름용 키와 DEK v1으로 `KeyRing`을 만든다.
    - `tmpPair()`: 임시 폴더에 `repo/`(`.git/HEAD` 포함)와 `ws/`를 만든다.
    - `putCipher(repo, keys, plainRel, content, version?)`: 저장소에 암호문을 직접 쓴다. `git pull`을 흉내 낼 때도 쓴다.
    - `listTree(dir)`: `.git`을 뺀 상대 경로 목록
    - `faultyFs(failures)`: `nodeFs`를 감싸 지정한 경로·메서드에서 지정 횟수만큼 `EBUSY`를 던지거나, 지정한 쓰기를 테스트가 풀어 줄 때까지 멈춘다.
  - `engine.test.ts`:
    - `'initialLoad decrypts names and contents into the workspace'`
      - 파일 3개(`main.go`, `a/__init__.py`, `b/__init__.py`)
      - 작업 공간 평문이 원본과 같다.
      - `a/__init__.py`와 `b/__init__.py`의 암호화된 이름이 서로 다르다.
    - `'initialLoad skips .git and reports foreign files without plaintext'`
      - 저장소에 다음을 둔다:
        - `.git/config`
        - 평문 이름 파일 `README.md` → `MALFORMED_NAME`
        - base32 이름인데 내용이 평문 → `NOT_ENCRYPTED`
        - 다른 projectId로 암호화한 파일 → `WRONG_PROJECT`
      - 작업 공간에는 하나도 생기지 않는다.
      - 모든 issue에 `plainRel`이 없다.
    - `'initialLoad defers files whose key version is missing and addKey completes them'`: v2 파일, 키는 v1뿐 → `pendingVersions()`가 `[2]` → `addKey(2)` 뒤 파일이 생기고 `[]`
    - `'initialLoad removes stale .sbtmp- files on both sides'`
    - `'a workspace save writes ciphertext with the active version and the plaintext path as AAD'`
      - 저장소 파일 바이트에 평문 내용이 없다.
      - `decryptFile(relPath: 'src/main.go')`가 성공하고 `dekVersion`이 활성 버전이다.
      - `listTree(repo)`의 어떤 조각도 평문 이름과 같지 않다.
    - `'two engines with the same keys write the same repo path (two clones)'`
    - `'unchanged content is not rewritten and its own writes do not bounce back'`
      - 같은 경로를 정방향 처리한 뒤 역방향 처리(E)한다.
      - `stats()`의 쓰기 수가 처음 한 번에서 늘지 않는다.
    - `'renaming a folder moves every file to new encrypted paths and re-encrypts with the new path'`
      - `a/x.go`, `a/y.go`를 동기화하고, 작업 공간에서 `a` → `b`로 이름을 바꾼다.
      - `enqueueWorkspace('a')`, `enqueueWorkspace('b')` 뒤 다음을 확인한다:
        - 옛 암호화 폴더가 없다.
        - 새 경로를 `relPath: 'b/x.go'`로 복호화할 수 있다.
    - `'a workspace delete removes the repo file and empty encrypted folders but never .git'`
    - `'a workspace delete keeps a repo file that changed since the last sync and restores it'`
      - 동기화 뒤 `putCipher`로 같은 경로에 다른 내용을 써 `git pull`을 흉내 낸다.
      - 작업 공간 삭제 후 정방향 → 저장소 파일이 남고, `idle()` 뒤 작업 공간에 새 내용이 생긴다.
    - `'a repo change updates the workspace and a repo delete removes an unmodified workspace file'`
    - `'a repo delete keeps a workspace file edited after the last sync and writes it back'`
    - `'ignored files and any .git in the workspace never reach the repo'`
      - 작업 공간 내용:
        - 루트 `.gitignore`: `build/`, `*.log`
        - `sub/.gitignore`: `local.txt`
        - `build/out.bin`, `x.log`, `sub/local.txt`, `.git/config`, `sub/.git/HEAD`
      - 전체 정방향 뒤 저장소에는 `.gitignore` 두 개의 암호문만 있다.
      - 루트 `.gitignore`에서 `*.log`를 빼고 정방향 처리하면 `x.log`가 생긴다.
    - `'a tracked file that matches .gitignore keeps syncing; a new matching file does not'`
      - 저장소에 `config.local`(암호문)과 `.gitignore`(`*.local`)가 있다.
      - `initialLoad` 뒤 작업 공간에서 `config.local`을 고치면 저장소 파일이 바뀐다.
      - 새 파일 `other.local`은 저장소에 생기지 않는다.
    - `'.gitignore changes within 2 s trigger one full forward pass'`: `.gitignore`를 5번 고쳐 큐에 넣는다 → 전체 정방향 1회(가짜 타이머)
    - `'symlinks are skipped with UNSUPPORTED_ENTRY'` — `test.skipIf(process.platform === 'win32')`
    - `'too long or invalid workspace names are reported with plainRel and nothing is written'`
      - 144바이트 이름 → `NAME_TOO_LONG`
      - `a\\b.txt`(역슬래시가 든 이름) → `INVALID_NAME`. `test.skipIf(process.platform === 'win32')`
      - NFD 이름(`'e\u0301.txt'`) → `INVALID_NAME`
    - `'atomic writes leave no temp files and .sbtmp- names are ignored'`: 저장소에 `.sbtmp-abc`를 두고 역방향 → issue 없음
    - `'after setActive the next save uses the new version and old files still decrypt'`
    - `'enqueueing the same path many times writes once'`: 같은 경로 50회 → `idle()` 뒤 `repoWrites` 1
    - `'a failing path is retried three times, reported as IO_ERROR and the queue continues'`
      - `faultyFs`가 경로 A의 `rename`을 4번 실패시킨다 → `IO_ERROR`(A), 경로 B는 쓰인다.
      - 2번만 실패시키면 issue 없이 A가 쓰인다.
    - `'dispose waits for the in-flight write and nothing is written after it resolves'`
      - `faultyFs`로 A의 임시 파일 쓰기를 멈춘다 → `dispose()` 호출 → 쓰기를 풀어 준다.
      - `dispose()`는 풀어 준 뒤에 resolve한다. `repo/E`(최종 경로)가 없다.
    - `'a zeroed key is never used to encrypt'`: `keys.active.key.fill(0)` 뒤 저장 → 저장소 쓰기 0, `KEYS_DISPOSED`, `stopped()` 참. `nameKey.fill(0)`도 따로 같은 결과
    - `'a large untracked ignored folder is skipped without per-file checks'`: `node_modules/`가 무시 대상일 때 그 아래 파일을 10개 만든 경우와 1,000개 만든 경우, 각 파일을 큐에 넣은 뒤 `faultyFs`가 센 `lstat` 호출 수가 같다
  - `conflict.test.ts`:
    - `'a repo change to a file edited in the workspace keeps both'`
      - 동기화 뒤 작업 공간 `x.txt`를 고치고(큐에 넣지 않음), `putCipher`로 저장소 `x.txt`를 다른 내용으로 바꾼 뒤 `enqueueRepo(E)`
      - `ws/x.txt`는 저장소 내용, `ws/x.txt.sbuild-conflict-<stamp>`는 작업 공간에서 고친 내용이다. `CONFLICT` 1건
      - `idle()` 뒤 사본도 저장소에 암호문으로 있다.
    - `'a workspace save over a repo file that changed since the last sync does not overwrite it'`: 위와 같은데 `enqueueWorkspace('x.txt')`를 먼저 처리한다 → 결과가 같다.
    - `'a same-size repo replacement with the old mtime is detected by the nonce'`
      - 같은 길이의 다른 내용으로 `putCipher` 후 `utimes`로 옛 mtime을 되돌린다 → 역방향이 작업 공간을 갱신한다.
    - `'a new workspace file colliding with an unsynced repo file becomes a conflict'`: 상태표에 없는 P가 양쪽에 다른 내용으로 있다
    - `'identical content on both sides is adopted without a conflict'`
    - `'a conflict on a file whose key version is missing is deferred until addKey'`
    - `'after markUnavailable the workspace edit is written with the active version and KEY_VERSION_UNAVAILABLE is reported'`
    - `'a conflict copy under an ignored folder is still synced'`: 무시 폴더 아래 추적 파일에서 충돌 → 사본도 저장소에 있다
    - `'a conflict copy name that would exceed MAX_NAME_BYTES is shortened'`
    - `'a file-versus-folder conflict moves the workspace folder to the conflict name'`: 작업 공간은 폴더, 저장소는 파일
    - `'a folder-versus-file conflict moves the workspace file away so the repo folder can be expanded'`: 작업 공간은 파일, 저장소는 폴더
    - `'a reverse pass on a file of an unavailable version reports KEY_VERSION_UNAVAILABLE and leaves the workspace alone'`
  - `keyring.test.ts`:
    - `'add with the same buffer as an existing version keeps the key usable'`
    - `'add with a different buffer for an existing version zeroes the new buffer'`
    - `'setActive requires a version already in the ring'`
    - `'dispose zeroes every key and the name key'`
  - `ignore-rules.test.ts`:
    - `'nested .gitignore files apply relative to their folder'`: 루트 `*.log`, `!keep.log`, `sub/.gitignore`의 `tmp/`
    - `'.git anywhere and .sbtmp- files are always ignored'`
  - `scan.test.ts`:
    - `'scanRepoVersions returns sorted distinct versions of this project only'`: v1, v2, 다른 프로젝트 v9, 평문 파일, `.git` → `[1, 2]`
- [ ] **Step 2: 실패 확인.** `pnpm --filter @sbuild/sync test` → FAIL(모듈 없음)
- [ ] **Step 3: 구현.** 다음 순서로 만든다.
  1. `keyring`
  2. `fs-util`
  3. `ignore-rules`(`ignore` 패키지. 폴더마다 matcher를 만들고, 경로를 그 폴더 기준 상대 경로로 검사)
  4. `scan`
  5. `engine`
  6. `index.ts`에서 공개 이름 내보내기
- [ ] **Step 4: 통과 확인.** `pnpm --filter @sbuild/sync test`, `pnpm --filter @sbuild/sync typecheck`, `pnpm --filter @sbuild/sync build` → 모두 통과
- [ ] **Step 5: 커밋.** `git commit -m "feat(sync): 저장소-작업 공간 동기화 엔진"`
- [ ] **Step 6: Linux 실측.** 엔진은 컨테이너(Linux)에서 돈다. 커밋 뒤 아래를 실행해 Linux에서도 통과하는지 확인하고, 결과를 PR 본문에 적는다.
  - 호스트 `node_modules`를 건드리지 않도록 저장소 폴더를 마운트하지 않는다. `git archive`의 결과 파일만 읽기 전용으로 넣는다.
  - PowerShell 파이프는 바이너리를 망가뜨리므로 `-o` 파일을 쓴다.
  ```powershell
  $tar = Join-Path $env:TEMP 'sbuild-src.tar'
  git archive -o $tar HEAD
  docker run --rm -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 --mount "type=bind,source=$tar,target=/src.tar,readonly" node:22-bookworm sh -c "mkdir /src && tar -xf /src.tar -C /src && cd /src && corepack enable && pnpm install --frozen-lockfile && pnpm --filter @sbuild/sync test"
  Remove-Item -LiteralPath $tar
  ```
  Linux에서는 심볼릭 링크와 역슬래시 이름 테스트도 실행된다.

---

### Task 2: 서버 클라이언트와 상태 확인 루프 (`@sbuild/edit-client`)

**Files:**
- Create:
  - `packages/edit-client/package.json`: `"name": "@sbuild/edit-client"`, 의존성 없음. 전역 `fetch`를 쓴다.
  - `packages/edit-client/tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`
  - `packages/edit-client/src/index.ts`, `server-client.ts`, `session-monitor.ts`
- Modify:
  - `packages/server/package.json`: devDependencies에 `"@sbuild/edit-client": "workspace:*"`
  - `packages/server/tsconfig.json`: `paths`에 `"@sbuild/edit-client": ["../edit-client/src/index.ts"]`
  - `packages/server/vitest.config.ts`: `resolve.alias`에 같은 항목
  - `docker/server.Dockerfile`: `COPY packages/edit-client/package.json packages/edit-client/`를 base 단계에 추가한다. server의 개발 의존성이 build 단계의 `pnpm install`에서 해석되어야 하기 때문이다. runtime 단계(`--prod`)는 개발 의존성을 설치하지 않는다.
- Test:
  - `packages/edit-client/test/server-client.test.ts`: `node:http`로 띄운 가짜 서버
  - `packages/edit-client/test/session-monitor.test.ts`: 시계와 타이머 주입
  - `packages/server/test/edit-client-contract.test.ts`: 실제 서버, `createTestApp` + `app.listen({ port: 0 })`

**Interfaces:**
- Produces:
  ```ts
  export class InvalidServerUrlError extends Error {}
  export class ApiError extends Error {
    readonly status: number;
    readonly code: string;            // 본문 {"error":CODE}, 없으면 `HTTP_<status>`
    readonly retryAfterSec?: number;  // 429의 retry-after 헤더(초)
  }
  export class NetworkError extends Error {}  // fetch 실패, 시간 초과(기본 10초)
  export interface IssuedSession {
    token: string; expiresAt: string; expiresInSec: number;
    dek: { version: number; key: Buffer }; nameKey: Buffer;
  }
  export interface HeartbeatStatus {
    expiresAt: string; expiresInSec: number; activeVersion: number; rekeyRequired: boolean;
  }
  export class ServerClient {
    constructor(baseUrl: string, opts?: { timeoutMs?: number; fetch?: typeof fetch });
    static normalizeBaseUrl(input: string): string; // 끝의 '/' 제거. 규칙 위반은 InvalidServerUrlError
    login(email: string, password: string, totp: string): Promise<{ accessToken: string; refreshToken: string }>;
    logout(refreshToken: string): Promise<void>;
    issueEditSession(accessToken: string, projectId: string, cloneId: string): Promise<IssuedSession>;
    heartbeat(token: string): Promise<HeartbeatStatus>;
    currentKeys(token: string): Promise<{ dek: { version: number; key: Buffer }; nameKey: Buffer }>;
    keyVersion(token: string, version: number): Promise<{ version: number; key: Buffer; status: string }>;
    endEditSession(token: string): Promise<void>;
  }
  // 모든 요청에 `x-schrodinger-client: extension`

  export type EndReason = 'expired' | 'revoked' | 'unreachable';
  export interface MonitorClock { now(): number; setTimeout(fn: () => void, ms: number): () => void } // 기본: performance.now, setTimeout
  export class SessionMonitor {
    constructor(p: {
      heartbeat: () => Promise<HeartbeatStatus>;
      clock?: MonitorClock; intervalMs?: number /* 30_000 */; unreachableMs?: number /* 270_000 */;
    });
    start(first: HeartbeatStatus): void;
    onStatus(cb: (s: HeartbeatStatus) => void): void;
    onConnection(cb: (c: { ok: boolean; failingForMs: number }) => void): void;
    onEnd(cb: (reason: EndReason, code?: string) => void): void;  // 한 번만 호출
    remainingSec(): number;
    tick(): Promise<void>;  // 상태 확인 한 번(테스트용으로 공개). 진행 중이면 새로 시작하지 않는다
    stop(): void;
  }
  ```
- **판정 규칙:**
  - `EDIT_SESSION_REVOKED`, `EDIT_SESSION_USER_DISABLED`, `EDIT_SESSION_NOT_MEMBER`, `EDIT_SESSION_INVALID` → `revoked`
  - `EDIT_SESSION_EXPIRED` → `expired`
  - `NetworkError`, 5xx, 429, 그 밖의 `ApiError`는 실패로 센다.
  - **시한 타이머 두 개:**
    - 만료 시한: 성공할 때마다 `now() + expiresInSec*1000`으로 다시 잡는다. 닿으면 상태 확인 없이 `expired`다.
    - 연락 두절 시한: 성공할 때마다 `now() + unreachableMs`로 다시 잡는다. 닿으면(`>=`) `unreachable`이다.
    - 판정을 상태 확인 결과에 묶지 않는다. 응답 없는 요청(시간 초과 10초)이 쌓여도 판정이 늦어지지 않는다.
- 키는 base64를 `Buffer`로 바꿔 돌려준다. 받은 쪽이 zeroize한다.
- `ApiError`와 `NetworkError`의 메시지에 토큰, 키, 비밀번호, OTP를 넣지 않는다. 메시지는 메서드 이름과 상태 코드만이다.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `server-client.test.ts`:
    - `'normalizeBaseUrl accepts https and loopback http only'`
      - 통과: `https://a.example/`, `http://127.0.0.1:8080`, `http://localhost:8080`, `http://[::1]:8080`
      - 거부: `http://10.0.0.5`, `ftp://x`, `not a url`
    - `'login, issue and keys send the documented bodies, the client header and decode base64 keys'`
      - 가짜 서버가 요청 경로, 메서드, `Authorization`, `x-schrodinger-client`, JSON 바디를 기록한다.
      - 경로·바디: `/auth/login` `{email,password,totp}`, `/projects/:id/edit-sessions` `{cloneId}`
      - 모든 요청의 `x-schrodinger-client`가 `extension`이다.
      - 돌려받은 `dek.key`, `nameKey`는 32바이트 `Buffer`다.
    - `'API errors carry status, code and retry-after but no secrets'`
      - 401 `{"error":"EDIT_SESSION_REVOKED"}` → `ApiError(401, 'EDIT_SESSION_REVOKED')`
      - 429 `retry-after: 17` → `retryAfterSec` 17
      - 메시지에 토큰 문자열이 없다.
    - `'a hung server becomes NetworkError after timeoutMs'`: `timeoutMs: 200`
  - `session-monitor.test.ts` (가짜 시계):
    - `'heartbeats every 30 s and reports status'`
    - `'a revoked code ends with revoked once'`: 코드 4종 각각
    - `'EDIT_SESSION_EXPIRED ends with expired'`
    - `'the local deadline ends with expired even when the server is unreachable'`: `expiresInSec: 90`, 이후 실패만 → 90초에 `expired`
    - `'failures end with unreachable exactly at 270 s after the last success; a success in between resets it'`
    - `'a heartbeat that never settles still ends with unreachable at 270 s'`
    - `'429 and 5xx count as failures, not revocation'`
    - `'a wall-clock jump does not matter'`: 시계는 주입된 `now()`만 쓴다는 것을 `Date.now`를 바꿔 확인
  - `edit-client-contract.test.ts` (실제 서버, `TEST_DATABASE_URL` 필요):
    - `'login → issue → heartbeat → keys → keyVersion → end over real HTTP'`
      - `createUser('developer')`, 프로젝트 생성, 멤버 추가
      - `totpCode(user.totpSecret)`로 `login`
      - `issueEditSession` → `logout(refreshToken)`
      - `heartbeat`의 `activeVersion`이 1이다.
      - `keyVersion(1)`의 키가 `currentKeys`의 DEK와 같다.
      - `endEditSession` 뒤 `heartbeat`가 `ApiError(401, 'EDIT_SESSION_REVOKED')`다.
      - 감사 기록의 `login` 행 `client`가 `extension`이다.
    - `'logout after issue leaves the refresh token unusable'`: `/auth/refresh` → 401
    - `'SessionMonitor over real HTTP ends with revoked after member removal'`: `projectService.removeMember` 뒤 `tick()` → `revoked`
    - `'keyVersion of an unknown version is ApiError 404'`
- [ ] **Step 2: 실패 확인.**
  - `pnpm --filter @sbuild/edit-client test` → FAIL
  - `$env:TEST_DATABASE_URL='postgres://sbuild:sbuild@localhost:54341/sbuild'; pnpm --filter @sbuild/server exec vitest run test/edit-client-contract.test.ts` → FAIL
- [ ] **Step 3: 구현.** `server-client.ts`(`AbortSignal.timeout`) → `session-monitor.ts` → `index.ts`
- [ ] **Step 4: 통과 확인.** 위 두 명령과 `pnpm -r typecheck`, `pnpm -r build`, `docker build -f docker/server.Dockerfile -t sbuild-server:check .` → 통과
- [ ] **Step 5: 커밋.** `git commit -m "feat(edit-client): 편집 세션 서버 클라이언트와 상태 확인 루프"`

---

### Task 3: 개발 이미지, 감시 프로세스, 바인드 마운트 실측

**Files:**
- Create:
  - `images/common/sbuild-watch` (아래 내용 그대로, LF 줄 끝)
  - `images/dev-go/Dockerfile`, `images/dev-python/Dockerfile`
  - `images/.gitattributes`: `* text eol=lf`
  - `images/test-images.mjs`
- Modify:
  - 루트 `package.json`: `"images:test": "node images/test-images.mjs"`

**Interfaces:**
- Produces:
  - 이미지 라벨 `io.sbuild.dev-image=1`, `io.sbuild.lang=<go|python>`
    - 확장은 이 라벨이 없는 이미지를 거부한다(설계 4.1).
  - 감시 프로세스 계약:
    - 생존 파일 `/run/sbuild/alive`의 mtime이 `SBUILD_ALIVE_TIMEOUT_SEC`(기본 290) 이상 지나면 종료 코드 0으로 끝난다.
    - 파일이 아직 없으면 컨테이너 시작 시각부터 센다.
    - 감시 프로세스가 끝나면 `tini`가 끝나고 컨테이너가 멈춘다. `--rm`이므로 사라진다.
    - 최악의 경우 마지막 핑 → 컨테이너 소멸은 290 + 5(감시 주기) + 정지 시간이다. 5분 안에 들어야 하며 Task 6의 M6로 잰다.
  - `sbuild-watch`:
    ```sh
    #!/bin/sh
    # Stops the dev container when the editor stops sending liveness (design 4.3).
    set -eu
    timeout="${SBUILD_ALIVE_TIMEOUT_SEC:-290}"
    alive=/run/sbuild/alive
    start=$(date +%s)
    while :; do
      now=$(date +%s)
      if [ -f "$alive" ]; then last=$(stat -c %Y "$alive"); else last=$start; fi
      if [ $((now - last)) -ge "$timeout" ]; then
        echo "sbuild-watch: no liveness for ${timeout}s, stopping" >&2
        exit 0
      fi
      sleep 5
    done
    ```
  - `dev-go/Dockerfile`(빌드 컨텍스트 `images/`):
    ```dockerfile
    FROM golang:1.24-bookworm
    RUN apt-get update \
     && apt-get install -y --no-install-recommends tini procps \
     && rm -rf /var/lib/apt/lists/*
    RUN GOFLAGS= go install golang.org/x/tools/gopls@v0.18.1 \
     && rm -rf /root/.cache /go/pkg/mod
    COPY common/sbuild-watch /usr/local/bin/sbuild-watch
    RUN chmod 0755 /usr/local/bin/sbuild-watch && mkdir -p /run/sbuild /repo /workspace
    # Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild).
    ENV HOME=/root GOTOOLCHAIN=local GOCACHE=/root/.cache/go-build GOMODCACHE=/root/go/pkg/mod GOFLAGS=-mod=mod
    LABEL io.sbuild.dev-image=1 io.sbuild.lang=go
    WORKDIR /workspace
    ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
    ```
  - `dev-python/Dockerfile`:
    - 기반은 `python:3.12-slim-bookworm`이다. apt로 `tini procps git`을 설치한다. 감시 프로세스와 `mkdir -p /run/sbuild /repo /workspace`는 Go와 같다.
    - `ENV HOME=/root PYTHONDONTWRITEBYTECODE=1 XDG_CACHE_HOME=/root/.cache PIP_CACHE_DIR=/root/.cache/pip`
    - `LABEL io.sbuild.dev-image=1 io.sbuild.lang=python`
    - 언어 서버는 에디터 확장(basedpyright)에 들어 있으므로 이미지에 pip로 넣지 않는다.
  - `test-images.mjs`:
    - 두 이미지를 `sbuild-dev-<lang>:test` 태그로 빌드한다.
    - 아래 항목을 차례로 실행하고 `PASS`/`FAIL`과 측정값을 출력한다.
    - 실패가 하나라도 있으면 종료 코드 1이다.
    - 띄운 컨테이너는 `--label io.sbuild.test=1`로 표시하고, 끝에 모두 지운다. 임시 폴더는 절대 경로로 지운다.
    - 컨테이너 인자는 Task 5 `runArgs`와 같은 tmpfs·`--read-only`·`--rm`을 쓴다. 이 단계에서는 `/repo`와 볼륨을 뺀다. Task 5에서 이 고정 부분을 `packages/ext-ui/src/run-flags.json`으로 옮기고 양쪽이 같은 파일을 읽게 한다.

- [ ] **Step 1: 실패하는 실측 스크립트 작성.** `test-images.mjs`에 넣을 항목:
  1. `labels`: `docker image inspect`로 라벨 두 개를 확인한다.
  2. `read-only root`: 그 안에서 `touch /etc/x`가 실패한다.
  3. `tmpfs writable`: `/workspace`, `/root`, `/tmp`, `/run/sbuild`에 쓸 수 있다. `docker diff`가 비어 있다.
  4. `tools`:
     - Go: `gopls version`이 v0.18.1이고, `go version`이 동작한다.
     - Python: `python3 --version`과 `git --version`이 동작한다.
     - 둘 다 `ps`가 동작한다.
  5. `watch stops without liveness`: `SBUILD_ALIVE_TIMEOUT_SEC=8`로 띄우고 생존 파일을 만들지 않는다. 8–20초 사이에 컨테이너가 사라지는지 `docker ps -a --filter`로 1초마다 확인하고, 걸린 시간을 기록한다.
  6. `watch keeps running with liveness`:
     - 같은 설정으로 띄우고 2초마다 `docker exec <c> touch /run/sbuild/alive`를 실행한다. 20초 뒤에도 살아 있어야 한다.
     - 그다음 갱신을 멈추면 8–20초 안에 사라져야 한다.
  7. `exec children die with the container`: `docker exec -d <c> sleep 1000`을 띄운 뒤 감시 프로세스가 끝나면 컨테이너와 함께 사라진다.
  8. `bind mount` (이미지마다가 아니라 한 번, `node:22-bookworm` 컨테이너에 Windows 폴더를 `/repo`로 바인드 마운트). 기록하는 값과 기준:
     - **측정 위치 두 곳:** `%TEMP%` 아래 폴더와, 저장소 클론과 같은 드라이브의 폴더(환경변수 `SBUILD_BIND_TEST_DIR`, 기본값은 이 저장소의 상위 폴더 아래 `sbuild-bind-test`). 두 곳 모두 아래 항목을 잰다. 끝나면 절대 경로로 지운다.
     - **이름 바꾸기 실패:** 교체 도중 `EACCES`, `EBUSY`, `EPERM`으로 실패한 횟수를 경우별로 기록한다. 엔진의 I/O 재시도 간격의 근거가 된다. 요청자 결정(2026-10-31)에 따라 판정하는 경우는 셋이다.
       - 컨테이너 → 호스트: 호스트 Node가 같은 파일을 쉬지 않고 읽는 동안 컨테이너가 500번 교체한다. Node는 파일을 `FILE_SHARE_DELETE`로 열어 이름 바꾸기와 충돌하지 않는다. 기준: 50ms 간격 3회 재시도로 모두 성공한다.
       - 호스트 → 컨테이너: 컨테이너가 같은 파일을 200ms마다 한 번 읽는 동안 호스트가 500번 교체한다. 호스트는 교체 사이에 20ms 쉬어 교체 구간 동안 읽기가 실제로 겹치게 한다. 엔진은 변경 알림마다 파일을 한 번 짧게 읽으므로 200ms는 보수적인 대역이다. 기준은 위와 같다.
       - 호스트 `git checkout`: 바인드 폴더 안 git 저장소(64KB 파일 100개, 내용이 다른 브랜치 둘)에서 컨테이너가 모든 파일을 돌아가며 쉬지 않고 읽는 동안 호스트가 브랜치를 10번 오간다. 기준: 종료 코드가 모두 0이고, 표준 오류 출력이 없고, 매번 `git status --porcelain`이 비어 있다.
       - 컨테이너가 같은 파일을 쉬지 않고 읽는 경우는 최악 조건으로 기록만 한다. Docker 파일 공유가 파일을 열고 있는 동안 Windows는 그 파일로의 이름 바꾸기를 거부하므로, 읽기와 정확히 겹친 교체만 실패한다. 이 한계는 Task 6 문서에 적는다.
     - **컨테이너 교체 중 호스트 git 읽기 (기록만):** 컨테이너가 64KB 파일을 200ms마다 교체하는 동안(50ms 간격 3회 재시도), 호스트가 약 15초 동안 `git -C <dir> hash-object --no-filters <file>`을 매번 새 프로세스로 실행한다. 호스트 git 실패(종료 코드 ≠ 0 또는 표준 오류 출력)와 컨테이너 이름 바꾸기 실패를 따로 센다.
       - git은 파일을 `FILE_SHARE_DELETE` 없이 연다. 그래서 컨테이너가 파일을 교체하는 바로 그 순간에 열면 드물게 `Permission denied`로 실패한다.
       - 바인드 마운트에서만 생긴다. 호스트 안에서 이름을 바꿀 때는 0건이었다. 다시 실행하면 된다.
       - 요청자 결정(2026-10-31)으로 이 한계를 받아들인다. Task 6 문서에 적는다.
     - **원자적 교체, 컨테이너 → 호스트:** 컨테이너가 64KB 파일을 `.sbtmp-` 쓰기 + 이름 바꾸기로 500번 교체한다. 각 내용의 끝에는 앞부분의 SHA-256을 붙인다. 그동안 호스트 Node가 계속 읽고 검사한다. 기준: 깨진 읽기와 읽기 오류가 0건.
     - **원자적 교체, 호스트 → 컨테이너:** 방향을 바꿔 같은 검사를 한다. 기준: 깨진 읽기와 읽기 오류가 0건.
     - **반영 지연:** 호스트가 파일을 쓴 뒤 컨테이너가 새 내용을 읽을 때까지 걸린 시간을 20회 잰다. 기준: 최대 1초 이하. 반대 방향도 잰다.
     - **mtime 해상도:** 양쪽에서 본 `mtimeMs`의 소수부를 기록한다. 엔진은 mtime을 쓰지 않으므로 기록만 한다.
     - **컨테이너 안 변경 알림:** 호스트가 쓴 파일에 대해 컨테이너의 `fs.watch('/repo', { recursive: true })`가 이벤트를 받는지 기록한다. 설계는 이것에 의존하지 않는다(UI 확장이 호스트에서 감시한다). 기록만 한다.
- [ ] **Step 2: 실패 확인.** `pnpm images:test` → Dockerfile이 없어 FAIL
- [ ] **Step 3: 구현.** `sbuild-watch`, Dockerfile 두 개, `.gitattributes`
- [ ] **Step 4: 통과 확인.** `pnpm images:test` → 1–7번 × 2이미지와 8번이 PASS. 5·6·8번의 측정값을 PR 본문에 적는다.
  - 8번이 실패하면 PR을 멈추고 Global Constraints의 대안 (a)/(b)를 비용과 함께 요청자에게 가져간다.
- [ ] **Step 5: 커밋.** `git commit -m "feat(images): Go·Python 개발 이미지와 감시 프로세스"`

---

### Task 4: 공유 프로토콜과 작업 공간 확장 (`@sbuild/ext-protocol`, `sbuild-workspace`)

**Files:**
- Create:
  - `packages/ext-protocol/package.json`(`"name": "@sbuild/ext-protocol"`, 의존성 없음), `tsconfig.json`, `tsconfig.build.json`, `src/index.ts`
  - `packages/ext-workspace/package.json`:
    - `"name": "sbuild-workspace"`, `"publisher": "sbuild"`, `"version": "0.1.0"`, `"private": true`
    - `"engines": { "vscode": "^1.90.0" }`, `"extensionKind": ["workspace"]`
    - `"main": "./dist/extension.cjs"`
    - `"activationEvents": ["onStartupFinished"]`. `contributes.commands`에 넣은 명령은 에디터가 `onCommand` 활성화를 자동으로 만든다. 활성화 전에 UI가 호출해도 확장이 깨어난다.
    - `contributes.commands`: `WS`의 명령 7개. 제목은 "SchrodingerBuild (internal): …"
    - `contributes.menus.commandPalette`: 7개 모두 `"when": "false"`. 명령 팔레트에 보이지 않는다.
    - `"capabilities": { "untrustedWorkspaces": { "supported": true }, "virtualWorkspaces": false }`. 컨테이너 창의 작업 공간은 이 확장이 만든 것이고, 작업 공간의 코드를 실행하지 않는다.
    - scripts:
      - `build`: `tsc --noEmit && node esbuild.mjs`
      - `test`: `vitest run`
      - `typecheck`: `tsc --noEmit`
      - `package`: `vsce package --no-dependencies --allow-missing-repository --skip-license -o dist/sbuild-workspace.vsix`
    - devDependencies: `@sbuild/sync`, `@sbuild/crypto`, `@sbuild/ext-protocol`(`workspace:*`), `esbuild`, `@vscode/vsce`, `@types/vscode@1.90.0`, `@types/node`, `typescript`, `vitest`
  - `packages/ext-workspace/esbuild.mjs`
    - `entryPoints: ['src/extension.ts']`, `bundle: true`, `platform: 'node'`, `format: 'cjs'`, `target: 'node20'`
    - `external: ['vscode']`, `outfile: 'dist/extension.cjs'`, `sourcemap: false`
  - `packages/ext-workspace/.vscodeignore`: `dist/extension.cjs`와 `package.json`만 남긴다.
  - `packages/ext-workspace/tsconfig.json`(`paths`: `@sbuild/sync`, `@sbuild/crypto`, `@sbuild/ext-protocol`), `vitest.config.ts`(같은 alias)
  - `packages/ext-workspace/src/extension.ts`: `vscode` 연결
  - `packages/ext-workspace/src/session.ts`: 순수 로직. 키 변환, 생존 파일, 핑 시한, issue 정리, 감시 경로 정리
- Test:
  - `packages/ext-workspace/test/session.test.ts`

**Interfaces:**
- Produces (`@sbuild/ext-protocol`):
  ```ts
  export const WS = {
    version: 'sbuild.ws.version',            // () => string (package.json version)
    scanVersions: 'sbuild.ws.scanVersions',  // ({ projectId }) => number[]
    start: 'sbuild.ws.start',                // (...StartArgs) => StartResult
    ping: 'sbuild.ws.ping',                  // () => PingResult
    addKeys: 'sbuild.ws.addKeys',            // (...AddKeysArgs) => void
    repoChanged: 'sbuild.ws.repoChanged',    // ({ repoRels: string[] }) => void   ('' = 저장소 전체)
    stop: 'sbuild.ws.stop',                  // () => void
  } as const;
  export const WS_EXTENSION_ID = 'sbuild.sbuild-workspace';
  export type KeyBytes = Uint8Array | ArrayBuffer;
  // 키는 하나씩 최상위 인자로만 보낸다(Global Constraints). versions[i] ↔ keys[i], 반복 없음.
  export interface StartMeta { projectId: string; activeVersion: number; versions: number[] }  // activeVersion 포함
  export type StartArgs = [meta: StartMeta, nameKey: KeyBytes, ...keys: KeyBytes[]];
  export interface StartResult { files: number; pendingVersions: number[]; issues: number }
  export interface PingResult { pendingVersions: number[]; issues: number; engineStopped: boolean }
  export interface AddKeysMeta {
    versions: number[]; activeVersion?: number;
    unavailable?: number[];  // 서버가 404·410을 준 버전
  }
  export type AddKeysArgs = [meta: AddKeysMeta, ...keys: KeyBytes[]];
  // 보내는 쪽(UI)은 encodeStartArgs({ projectId, activeVersion, nameKey, keys: [{ version, key }] })·encodeAddKeysArgs(...)로 만든다.
  export const REPO_ROOT = '/repo';
  export const WORKSPACE_ROOT = '/workspace';
  export const ALIVE_FILE = '/run/sbuild/alive';
  export const PING_DEADLINE_MS = 290_000;
  ```
  - `issues`는 개수만이다. 평문 경로가 든 issue는 작업 공간 확장이 `showWarningMessage`로 직접 보여 준다.
  - 같은 issue는 세션마다 한 번만 보여 준다.
    - **[2026-12-27 구현]** `CONFLICT`는 같은 경로라도 매번 새 issue로 세고 보여 준다. 충돌마다 사본이 새로 생기기 때문이다. 코드마다 저장소 쪽(`repoRel`이 있는 것)과 작업 공간 쪽(`plainRel`만 있는 것)을 따로 세어, 저장소 쪽은 처음 세 건(`TAMPERED`는 열 건), 작업 공간 쪽은 처음 열 건만 하나씩 보여 주고, 나머지는 새 issue가 2초 동안 없을 때 개수만 한 줄로 보여 준다. 작업 공간 쪽의 파일은 컨테이너에만 있어 다음 세션이 다시 알려 주지 못하므로 더 많이 보여 준다. `issues`에는 묶은 것도 모두 든다.
- **활성화 조건:**
  - `vscode.env.remoteName === 'attached-container'`이고, 작업 공간 폴더가 `/workspace` 하나이고, `/run/sbuild`가 있을 때만 명령을 실제로 처리한다.
  - 조건이 맞지 않으면 명령은 `Error('not an sbuild container')`로 실패한다.
- **동작:**
  - `start`:
    - 받은 키로 `KeyRing`을 만든다.
    - `SyncEngine.initialLoad()` 뒤 감시를 시작하고, `fullRescan()`을 한 번 더 실행한다. 초기 적재 중에 생긴 변경을 잡는다.
      - 작업 공간 쪽: `vscode.workspace.createFileSystemWatcher(new RelativePattern(workspaceFolder, '**/*'))`의 생성·변경·삭제 → `enqueueWorkspace`. 터미널이나 에이전트처럼 에디터 밖에서 생긴 변경도 이 감시로 잡히는지는 Task 5 Step 6과 Task 6 M11에서 실측한다.
      - 저장소 쪽: UI 확장이 보내는 `repoChanged` + 120초마다 `fullRescan()`
    - `start`가 두 번 오면 첫 세션을 `stop`한 뒤 다시 시작한다.
  - `ping`: `ALIVE_FILE`에 현재 시각을 쓰고(mtime 갱신) 핑 시한을 연장한다.
    - 마지막 핑부터 `PING_DEADLINE_MS`가 지나면 `stop`과 같은 처리를 하고 "편집을 잠갔습니다"를 띄운다.
    - 이후 생존 파일은 갱신하지 않는다. 그러면 감시 프로세스가 컨테이너를 끝낸다.
  - `addKeys`: 키마다 `engine.addKey`, `unavailable`마다 `engine.markUnavailable`, `activeVersion`이 있으면 `engine.setActive(activeVersion)`
  - `ping`의 `engineStopped`는 `engine.stopped()`다.
  - `repoChanged`: 경로마다 `enqueueRepo`
  - `stop`:
    1. `engine.fullRescan()` 뒤 `engine.idle()`을 기다린다. 둘을 합쳐 최대 10초다. 엔진이 이미 멈췄으면(`engine.stopped()`) 재검사는 건너뛴다.
       - 마지막 저장의 감시 이벤트가 `stop`보다 늦게 오거나 `.gitignore` 반영 대기(2초) 중이어도 저장소 반영이 빠지지 않게 한다.
       - 재검사가 실패하거나 시간을 넘겨도 2·3단계는 실행한다.
    2. `await engine.dispose()`
    3. `KeyRing.dispose()`, 감시 해제
  - 받은 키 인자(`ArrayBuffer`/`Uint8Array`)는 `Buffer`로 복사한 뒤 원본 뷰를 0으로 채운다. 검사(길이 일치, 반복 없음, uint32 버전, 32바이트 키) 전에 모든 바이너리 인자를 먼저 복사·0으로 채우고, 실패하면 복사본도 지운다.
- **자동 저장 확인:**
  - `start` 뒤 `getConfiguration('files')`의 실효값을 확인한다. 기준은 `autoSave === 'afterDelay'`, `autoSaveDelay <= 1000`, `workbench.localHistory.enabled === false`다.
  - 다르면 경고를 띄운다(설계 7장). 설정이 바뀔 때(`onDidChangeConfiguration`)도 다시 확인한다.

- [ ] **Step 1: 실패하는 테스트 작성** (`session.test.ts`, `vscode` 없이)
  - `'toBuffer copies ArrayBuffer and Uint8Array keys and zeroes the source view'`
  - `'ping deadline: no ping for 290 s marks the session locked; a ping before that extends it'`: 가짜 시계
  - `'touchAlive writes the alive file and changes its mtime'`: 임시 폴더를 `ALIVE_FILE` 대신 주입
  - `'issue reporter shows each issue once and counts them; repo issues never include plainRel'`
  - `'autoSaveProblems lists the settings that do not match'`: 입력은 실효값 객체
  - `'stop waits for the engine before zeroing keys'`: 가짜 엔진의 `dispose()`가 풀리기 전에는 `KeyRing.dispose()`가 불리지 않는다
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-workspace test` → FAIL
- [ ] **Step 3: 구현.** `ext-protocol` → `session.ts` → `extension.ts` → `esbuild.mjs` → `.vscodeignore`
- [ ] **Step 4: 통과 확인.**
  - `pnpm --filter sbuild-workspace test`, `typecheck`, `build`가 통과한다.
  - `pnpm --filter sbuild-workspace package`로 VSIX가 생긴다.
  - `tar -tf packages/ext-workspace/dist/sbuild-workspace.vsix`: 파일이 `extension/package.json`, `extension/dist/extension.cjs`, `[Content_Types].xml`, `extension.vsixmanifest`뿐이다.
- [ ] **Step 5: 커밋.** `git commit -m "feat(ext-workspace): 컨테이너 쪽 확장과 동기화 연결"`

---

### Task 5: UI 확장 (`sbuild-ui`)

**Files:**
- Create:
  - `packages/ext-ui/package.json`:
    - `"name": "sbuild-ui"`, `"publisher": "sbuild"`, `"displayName": "SchrodingerBuild"`, `"version": "0.1.0"`, `"private": true`
    - `"engines": { "vscode": "^1.90.0" }`, `"extensionKind": ["ui"]`, `"main": "./dist/extension.cjs"`
    - `"activationEvents": ["onStartupFinished"]`
    - `"capabilities": { "untrustedWorkspaces": { "supported": true }, "virtualWorkspaces": false }`. 저장소의 코드를 실행하지 않는다. `git config --local` 읽기·쓰기와 파일 헤더 읽기만 한다. **[2026-12-27 덧붙임]** 뒤의 까닭은 호스트 git을 부르기 시작한 M4부터 맞지 않는다. `true`인 까닭은 보호된 클론을 신뢰하지 않은 채 편집할 수 있게 하기 위해서다. 신뢰하지 않은 폴더에서는 사용자가 시작하기 전까지 git을 돌리지 않고, 그 뒤의 호스트 git에는 막음을 건다(`docs/extension.md` "호스트 git").
    - `contributes.commands`:
      - `sbuild.connect` "SchrodingerBuild: 보호된 프로젝트에 연결"
      - `sbuild.startEditing` "SchrodingerBuild: 편집 시작"
      - `sbuild.stopEditing` "SchrodingerBuild: 편집 종료"
      - `sbuild.logout` "SchrodingerBuild: 로그아웃"
    - scripts는 Task 4와 같다.
      - `package`: `pnpm --filter sbuild-workspace build && pnpm --filter sbuild-workspace package && pnpm run build && node scripts/copy-resources.mjs && vsce package --no-dependencies --allow-missing-repository --skip-license -o dist/sbuild-ui.vsix`
      - `copy-resources.mjs`는 `../ext-workspace/dist/sbuild-workspace.vsix`와 `../../images/{common,dev-go,dev-python}`을 `resources/`로 복사한다. 작업 공간 확장 패키지에 의존성을 걸지 않는다.
    - devDependencies: `@sbuild/crypto`, `@sbuild/edit-client`, `@sbuild/ext-protocol`(`workspace:*`), 번들·타입 도구(`@types/vscode@1.90.0`)
  - `packages/ext-ui/esbuild.mjs`, `scripts/copy-resources.mjs`, `.vscodeignore`, `tsconfig.json`(`paths`), `vitest.config.ts`(alias)
  - 순수 모듈 (`vscode` import 금지):
    - `src/repo.ts`: 보호 저장소 감지, `git config --local` 읽기·쓰기
    - `src/container.ts`: 이름, URI, `docker run` 인자, Machine 설정 내용
    - `src/docker.ts`: `docker` CLI 호출(`execFile`, 인자 배열만)
    - `src/status.ts`: 상태 표시줄 문구
    - `src/notices.ts`: 종료 이유별 안내 문구, 로그인 오류 문구
    - `src/keys.ts`: 필요한 키 버전 계산과 요청 제한
    - `src/state-keys.ts`: `globalState` 키 이름
    - `src/repo-events.ts`: 호스트 감시 이벤트 경로 정리
  - 연결 모듈:
    - `src/extension.ts`
    - `src/local-window.ts`: 감지 안내, 연결, 편집 시작, 남은 컨테이너 처리
    - `src/container-window.ts`: 작업 공간 확장 설치·시작, 핑, 감시, 상태 확인
    - `src/end-session.ts`
    - `src/secrets.ts`: `SecretStorage` 래퍼
    - `src/repo-watcher.ts`: 호스트 저장소 `fs.watch(recursive)` → `repoChanged`
  - `packages/ext-ui/src/run-flags.json`: `runArgs`의 고정 부분을 담은 문자열 배열. `["--rm", "--read-only", "--tmpfs", "/workspace:exec,size=2g", "--tmpfs", "/root:exec,size=2g", "--tmpfs", "/tmp:exec,size=1g", "--tmpfs", "/run/sbuild:size=1m"]`
    - `container.ts`가 import한다. ext-ui `tsconfig.json`에 `"resolveJsonModule": true`를 둔다. 파일이 `src` 안에 있으므로 `rootDir`은 바꾸지 않는다. esbuild는 JSON을 번들에 넣는다.
    - `images/test-images.mjs`는 `fs.readFileSync`로 읽는다.
- Modify:
  - `images/test-images.mjs`: 하드코딩한 tmpfs·`--read-only`·`--rm` 인자를 `packages/ext-ui/src/run-flags.json`에서 읽도록 바꾼다.
  - `copy-resources.mjs`는 `images/`에서 `common`, `dev-go`, `dev-python`만 복사한다(`test-images.mjs`는 넣지 않는다).
- Test:
  - `packages/ext-ui/test/repo.test.ts`: 임시 git 저장소
  - `packages/ext-ui/test/container.test.ts`
  - `packages/ext-ui/test/status.test.ts`
  - `packages/ext-ui/test/keys.test.ts`
  - `packages/ext-ui/test/notices.test.ts`
  - `packages/ext-ui/test/repo-events.test.ts`

**Interfaces:**
- Consumes:
  - Task 2: `ServerClient`, `SessionMonitor`, `ApiError`, `NetworkError`
  - Task 4: `WS`, `WS_EXTENSION_ID`, `StartArgs`, `AddKeysArgs`, `PingResult`, `REPO_ROOT`
  - Task 3: 라벨 `io.sbuild.dev-image`
- Produces:
  ```ts
  // repo.ts
  export interface SbuildConfig { server?: string; projectId?: string; cloneId?: string; devImage?: 'go' | 'python' }
  export async function readSbuildConfig(root: string): Promise<SbuildConfig>;  // git config --local --get sbuild.<key>
  export async function writeSbuildConfig(root: string, c: SbuildConfig): Promise<void>; // 바뀐 값만 git config --local, core.longpaths true. 쓰기 실패는 4번까지 다시 시도
  // Step 6 실측(Windows): 창이 막 열린 직후 쓰기가 .git/config 교체에서 Permission denied(종료 코드 4)로 실패했다. 같은 값을 다시 쓰지 않으면 재시작 때 쓰기가 없다.
  export async function detectProtectedRepo(root: string): Promise<{ projectId: string } | undefined>;
  // 1) sbuild.projectId가 있으면 그것  2) 없으면 .git을 뺀 파일을 너비 우선으로 최대 200개 읽어 첫 isEncrypted 헤더의 projectId

  // container.ts
  export type EditorKind = 'cursor' | 'code';
  export function editorKind(uriScheme: string): EditorKind;          // 'cursor' → 'cursor', 그 밖 'code'
  export function serverDir(k: EditorKind): string;                   // '/root/.cursor-server' | '/root/.vscode-server'
  export function containerName(cloneId: string): string;             // `sbuild-${cloneId 하이픈 제거 앞 12자}`
  export function attachedContainerUri(name: string): string;
  // `vscode-remote://attached-container+${hex(utf8(JSON.stringify({ containerName: '/' + name })))}/workspace` (보고서 1번)
  export function containerNameFromAuthority(authority: string): string | undefined;
  export function imageTag(lang: 'go' | 'python', extVersion: string): string;  // `sbuild-dev-${lang}:${extVersion}`
  export function runArgs(p: {
    name: string; image: string; projectId: string; cloneId: string; repoPath: string; kind: EditorKind;
  }): string[];  // repoPath에 ',' 또는 '"'가 있으면 throw (--mount 값의 구분자)
  export function machineSettings(): Record<string, unknown>;

  // keys.ts
  export function versionsToFetch(repoVersions: number[], activeVersion: number): number[]; // active 제외, 정렬
  export class KeyRequestGate {
    constructor(clock: { now(): number });
    filter(versions: number[]): number[];          // 사용 불가 버전과, 제한 중이면 전부를 뺀다
    markUnavailable(version: number): void;        // 404·410
    markRateLimited(retryAfterSec?: number): void; // now + (retryAfterSec ?? 60)초까지 filter가 []
  }

  // state-keys.ts — 값에 비밀값을 넣지 않는다
  export const activeKey = (containerName: string) => `sbuild.active/${containerName}`;
  export const noticeKey = (clonePath: string) => `sbuild.notice/${normalizeClonePath(clonePath)}`; // 소문자, '/' 구분
  export const installAttemptsKey = (containerName: string) => `sbuild.installAttempts/${containerName}`;
  export const detectNoticeKey = (clonePath: string) => `sbuild.detected/${normalizeClonePath(clonePath)}`;

  // repo-events.ts
  export function normalizeRepoEvent(filename: string | null): string | undefined;
  // null → '' (전체), '\\' → '/', 조각 중 '.git'이 있으면 undefined

  // status.ts
  export type UiState =
    | { kind: 'local'; protectedRepo: boolean }
    | { kind: 'editing'; remainingSec: number; connected: boolean; failingForSec: number; rekeyRequired: boolean };
  export function statusText(s: UiState): string;
  ```
- **`runArgs` 결과** (순서까지 고정. 비밀값이 들어갈 자리가 없다. 이 배열이 컨테이너 실행 조건의 유일한 기준이다):
  ```
  run -d
  --rm --read-only --tmpfs /workspace:exec,size=2g --tmpfs /root:exec,size=2g --tmpfs /tmp:exec,size=1g --tmpfs /run/sbuild:size=1m
  --name <name>
  --label io.sbuild=1 --label io.sbuild.project=<projectId> --label io.sbuild.clone=<cloneId>
  --mount type=bind,source=<repoPath>,target=/repo
  --mount type=volume,source=sbuild-<kind>-bin,target=<serverDir>/bin
  --mount type=volume,source=sbuild-<kind>-ext,target=<serverDir>/extensions
  <image>
  ```
- **`machineSettings()`:**
  ```json
  { "files.autoSave": "afterDelay", "files.autoSaveDelay": 1000, "workbench.localHistory.enabled": false,
    "go.toolsManagement.checkForUpdates": "off", "go.toolsManagement.autoUpdate": false,
    "basedpyright.importStrategy": "useBundled" }
  ```
  - 창을 연결하기 전에 `docker exec -i <c> sh -c 'mkdir -p <serverDir>/data/Machine && cat > <serverDir>/data/Machine/settings.json'`의 표준입력으로 쓴다.
  - 이 위치는 tmpfs이고 `/workspace` 밖이라 프로젝트 파일과 섞이지 않는다(설계 7장의 구현자 재량).
  - 이 값이 실제로 적용되는지는 Step 6에서 실측한다. 적용되지 않으면 그 사실을 PR에 적고, `/root/.sbuild/sbuild.code-workspace` 작업 공간 파일로 연다.
    - 이 경우 `attachedContainerUri`의 경로 부분이 이 파일이 되고, 파일의 `folders`는 `[{ "path": "/workspace" }]`, `settings`는 위 값이다.
- **로컬 창 흐름:**
  - **감지 안내 (설계 3.1의 2):** 활성화 때 작업 공간 폴더가 하나이고 `detectProtectedRepo`가 결과를 주며, 그 저장소에 `sbuild.projectId`가 아직 없으면 "보호된 프로젝트입니다. 편집을 시작할까요?" 알림을 띄운다. 버튼은 "편집 시작"과 "나중에"이다. 같은 클론에는 `detectNoticeKey`로 한 번만 띄운다.
  - **남은 컨테이너 처리:** 활성화 때 이 클론의 `activeKey`가 있으면 `docker ps`로 그 컨테이너를 확인한다.
    - 살아 있으면 "편집 중이던 컨테이너가 남아 있습니다"를 띄운다. 버튼은 "다시 연결"과 "정리"이다. 사용자가 컨테이너 창을 그냥 닫은 경우다.
    - 없으면 `activeKey`를 지운다.
  - **`sbuild.startEditing`:**
    1. `detectProtectedRepo`로 저장소를 찾는다. 없으면 `sbuild.connect`를 권한다.
       - `sbuild.connect`는 서버 주소와 프로젝트 ID를 입력받아 `git config`에 쓴다. 빈 새 저장소용이다.
       - 프로젝트 ID는 소문자로 바꾼 뒤 소문자 UUID인지 검사한다. 파일 헤더(`@sbuild/crypto`)와 `WS.start`·`WS.scanVersions`가 소문자 UUID만 받는다.
       - 이어서 컨테이너 연결 확장(Cursor `anysphere.remote-containers`, VS Code `ms-vscode-remote.remote-containers`, `containersExtensionId`)을 `getExtension`으로 확인한다. 없으면 오류 안내 후 멈춘다(입력·git config·로그인 전). Step 6 실측: 둘 다 내장이 아니고, 없으면 창이 `No remote extension installed to resolve attached-container.`로 열리지 않는다.
    2. 설정을 채운다:
       - 서버 주소가 없으면 입력받고 `normalizeBaseUrl`로 검사한다.
       - `cloneId`가 없으면 `randomUUID()`를 만든다.
       - `devImage`가 없으면 빠른 선택(go/python)으로 고른다. M2-B2에서 `schrodinger.yml`이 이 값을 대신한다.
       - 다 채우면 `writeSbuildConfig`를 실행한다.
    3. `SecretStorage`의 `sbuild.editSession/<projectId>/<cloneId>`에 토큰이 있는지 본다.
       - 있으면 `heartbeat`로 확인한다. 401이면 토큰을 지우고 로그인으로 간다.
       - 없으면 로그인한다:
         1. 이메일, 비밀번호(`password: true`), OTP를 입력받는다.
         2. `login` → `issueEditSession` → `logout(refreshToken)` 순서로 호출한다.
         3. 토큰을 저장하고, 받은 키를 바로 zeroize한다. 키는 컨테이너 창에서 다시 받는다.
       - 오류 안내 문구(`notices.ts`):
         - `INVALID_CREDENTIALS`: "이메일, 비밀번호 또는 OTP가 맞지 않습니다."
         - `ACCOUNT_LOCKED`: "계정이 잠겼습니다. 메일로 받은 해제 링크를 확인하세요."
         - `RATE_LIMITED`: "시도가 너무 많습니다. 잠시 뒤 다시 시도하세요."
         - `REAUTH_REQUIRED`: "다시 로그인해야 합니다. 비밀번호와 OTP를 새로 입력하세요."
         - 발급 `FORBIDDEN`: "이 프로젝트의 멤버가 아닙니다."
         - `NetworkError`: "인증 서버에 연결할 수 없습니다. 서버 주소와 네트워크를 확인하세요."
         - 그 밖: "편집을 시작하지 못했습니다(<code>)."
    4. Docker를 준비한다:
       1. `docker version`이 실패하면 "Docker Desktop이 실행 중인지 확인하세요."를 띄운다.
       2. `docker image inspect <imageTag>`가 실패하면 `resources/images`로 `docker build -t <tag> -f <res>/images/dev-<lang>/Dockerfile <res>/images`를 실행한다. 빌드 출력은 출력 채널로 보낸다.
       3. 라벨 `io.sbuild.dev-image=1`을 확인한다.
       4. `docker ps -aq --filter label=io.sbuild.clone=<cloneId>`로 남은 컨테이너를 찾아 `docker rm -f`로 지운다.
       5. `docker run <runArgs>`로 컨테이너를 띄운다. 클론 경로에 `,`나 `"`가 있으면 `runArgs`가 거부하고, "클론 경로에 쉼표나 따옴표가 있으면 편집할 수 없습니다"를 띄운다.
       6. Machine 설정을 쓴다.
    5. `globalState`의 `activeKey(name)`에 `{ projectId, cloneId, clonePath, kind, server }`를 넣는다. 비밀값은 넣지 않는다.
    6. `vscode.openFolder(Uri.parse(attachedContainerUri(name)), { forceNewWindow: false })`를 실행한다.
- **컨테이너 창 흐름 (활성화 시 `remoteName === 'attached-container'`):**
  1. 권한 경계에서 시작 상태를 확인한다:
     - `containerNameFromAuthority`의 이름으로 `activeKey(name)`를 찾는다. 없으면 아무것도 하지 않는다(다른 도구로 연 컨테이너).
     - 컨테이너가 없으면 `end-session`을 `container_gone`으로 실행한다.
     - 이 확인 뒤 창이 끝날 때까지 10초마다 `docker ps`로 컨테이너를 본다(`timers`에 들어가 `stopLoops`가 멈춘다). 확실히 없으면 `container_gone`, docker CLI 실패는 무시한다. 설정 단계(설치·`WS.start`)가 멈춰 있어도 돈다(Step 6 실측: 설치 대기 중 컨테이너가 사라져도 로컬로 돌아오지 않았다).
     - 같은 때부터 제목 없는 편집기가 열리면 창마다 한 번 경고한다("저장하기 전까지 이 PC에 암호화되지 않은 백업으로 남습니다"). Step 6 실측: 내용이 1초 안에 호스트 `Backups`에 평문으로 남고 비정상 종료 뒤에도 남는다. `files.hotExit`는 application 범위라 컨테이너 Machine 설정으로 끌 수 없다. 정상 종료는 4번 단계에서 백업까지 지운다(컨테이너가 사라진 경우 포함).
  2. 토큰으로 `heartbeat`를 호출한다. 401이면 코드에 따라 `revoked`/`expired`로 끝낸다.
  3. 작업 공간 확장을 확인한다.
     - `vscode.extensions.getExtension(WS_EXTENSION_ID)`가 원격 쪽 확장도 돌려주는지는 Step 6에서 실측한다.
     - 설치 여부 판단: 위 결과가 있으면, `vscode.commands.getCommands(true)`에 `WS.version`이 나타날 때까지 최대 30초 기다린 뒤 `executeCommand(WS.version)`으로 버전을 비교한다. 결과가 없거나, 30초 뒤에도 명령이 없거나, 버전이 다르면 설치한다. 원격 확장 호스트가 늦게 뜨는 경우를 "설치 안 됨"으로 오판하지 않기 위해서다.
     - Cursor:
       - `workbench.extensions.installExtension`에 `Uri.file(<resources>/sbuild-workspace.vsix)`를 넘긴다. 최대 60초 기다리고, 넘으면 실패로 보고 재로드(시도 1회)한다. Step 6 실측: 원격 서버에 0.4초 만에 설치됐다.
     - VS Code:
       1. VSIX를 `docker exec -i <c> sh -c 'cat > /tmp/sbuild-workspace.vsix'`로 넣는다.
       2. 실행 중인 서버 CLI 경로를 `/proc/*/cmdline`에서 `/root/.vscode-server/bin/<commit>`로 찾는다.
       3. `<cli> --install-extension /tmp/sbuild-workspace.vsix --force`를 실행한다.
       4. `workbench.action.reloadWindow`를 실행한다.
     - 다시 시도는 `installAttemptsKey(name)`의 횟수로 최대 2회다. 넘으면 오류를 띄우고 로컬 창으로 돌아간다.
     - 언어 확장(`devImage`가 go면 `golang.go`, python이면 `detachhead.basedpyright`)은 작업 공간 확장이 준비된 뒤 따로, 매 시작마다 본다. `docker exec`로 `<서버>/extensions` 목록과 `.obsolete`를 읽어, `.obsolete`에 없는 `<id>-<버전>` 폴더가 없으면 설치하고, 설정 단계는 기다리지 않는다.
       - Cursor: 같은 설치 명령에 ID 문자열(최대 120초). VS Code: 서버 CLI `--install-extension <id>`를 컨테이너 안 `timeout 85`로 감싸 실행한다(`docker exec` 시간 초과는 클라이언트만 끝내므로, 최대 90초).
       - 실패·시간 초과는 경고만 띄우고 편집은 계속한다. 세션이 끝난 뒤 결과는 무시한다.
       - Step 6 실측: 원격 서버가 갤러리에 못 닿으면 ID 설치 명령이 거부되지 않고 끝나지 않아 `WS.start`까지 막혔다. 또 확장 볼륨은 클론끼리 공유되므로, 작업 공간 확장을 설치할 때만 언어 확장을 시도하면 다른 이미지의 클론이 먼저 볼륨을 채운 경우 영영 설치되지 않았다(run17).
  4. 키를 보낸다:
     1. `WS.scanVersions`로 저장소의 키 버전을 받는다.
     2. `currentKeys`를 호출한다. 활성 버전은 이 응답의 `dek.version`이다.
     3. `KeyRequestGate.filter(versionsToFetch(...))`의 버전마다 `keyVersion`을 호출한다.
        - 404·410은 `KeyRequestGate.markUnavailable`. 그 버전은 `WS.start` 뒤 `WS.addKeys(...encodeAddKeysArgs({ keys: [], unavailable }))`로 알린다. 엔진은 그 파일을 읽지 못한다고 알리고, 같은 경로의 작업 공간 편집은 활성 버전으로 저장한다.
        - 429는 `markRateLimited(retryAfterSec)` 뒤 나머지를 다음 핑으로 미룬다.
     4. 30초 핑 타이머를 건 뒤 `WS.start`를 실행한다. 초기 적재가 감시 프로세스 시한(290초)보다 오래 걸려도 생존 파일이 갱신되게 하기 위해서다. 작업 공간 확장은 적재 전에 세션을 만들므로 적재 중 핑에 답한다. `WS.start`가 끝나기 전의 핑 실패나 `engineStopped`로는 끝내지 않는다. 그 판단은 `WS.start`의 결과로 한다.
     5. UI 쪽 키 버퍼를 zeroize한다.
  5. 루프를 시작한다(핑 타이머는 4번에서 이미 돌고 있다):
     - `repo-watcher`: 호스트 `clonePath`에 `fs.watch(recursive)`를 건다. 이벤트 경로는 `normalizeRepoEvent`로 정리한다. 200ms씩 모아 `WS.repoChanged`로 보낸다.
     - 30초 핑:
       - `WS.ping`의 `pendingVersions`가 있으면 `KeyRequestGate`를 거쳐 `keyVersion` 뒤 `WS.addKeys`를 호출한다. 404·410은 `unavailable`로 함께 보낸다.
       - 핑 호출이 실패하거나 `engineStopped`가 참이면 작업 공간 확장이 동기화를 할 수 없는 상태이므로 `end-session`을 `workspace_lost`로 실행한다.
     - `SessionMonitor`:
       - `activeVersion`이 올라가면 `currentKeys`를 호출한다. `WS.addKeys(...encodeAddKeysArgs({ keys: [dek], activeVersion: dek.version }))`를 보내고, 응답의 `nameKey`와 UI 쪽 `dek.key`를 zeroize한다.
       - `rekeyRequired`는 상태 표시줄에 보여 준다.
       - `onEnd`는 `end-session`을 실행한다.
- **`end-session(reason)`** (`reason`: `stopped` | `expired` | `revoked` | `unreachable` | `container_gone` | `workspace_lost`):
  1. 상태 확인, 핑, 저장소 감시를 멈춘다.
  2. `stopped`이면 먼저 `workbench.action.files.saveAll`을 실행한다. 아직 키가 있으므로 저장 내용이 저장소에 반영된다.
     - 제목 없는 편집기가 있으면 "제목 없는 편집기 n개는 저장되지 않습니다" 모달을 띄운다. 버튼은 "계속"과 "취소"이고, 취소하면 루프를 다시 켜고 멈춘다.
  3. `WS.stop`을 최대 15초 기다린다. 실패해도 계속한다. `container_gone`이면 건너뛴다(죽은 원격은 답하지 않는다. Step 6 실측: 기다리면 로컬 복귀가 19.6초, 건너뛰면 5.9초).
  4. 남은 dirty 편집기는 저장하지 않고 닫는다. `tabGroups`의 dirty 탭마다 그 탭으로 이동해 `workbench.action.revertAndCloseActiveEditor`를 실행한다. 제목 없는 편집기도 포함한다.
     - 이유: dirty 편집기가 남은 채 창이 바뀌면 hot exit 백업이 생긴다(보고서 4번). M2-B2에서 이 단계 앞에 임시본 저장이 들어간다.
  5. `docker rm -f <name>`
  6. 토큰을 정리한다:
     - `stopped`: `endEditSession(token)`을 호출한 뒤 지운다.
     - `expired`, `revoked`: 지운다.
     - `unreachable`, `container_gone`, `workspace_lost`: 남긴다. 서버가 다음 편집 시작 때 판단한다.
  7. `noticeKey(clonePath)`에 reason을 넣고, `activeKey(name)`와 `installAttemptsKey(name)`를 지운다.
  8. `vscode.openFolder(Uri.file(clonePath), { forceNewWindow: false })`를 실행한다.
  9. 로컬 창이 활성화되면 `notices.ts` 문구를 띄우고 `noticeKey`를 지운다. 문구는 설계 3.5 표를 따르고, 나머지 이유도 문구를 정한다.
- **`sbuild.logout`:** 편집 중이면 `end-session('stopped')`이다. 아니면 토큰이 있을 때 `endEditSession` 뒤 지운다.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `repo.test.ts` (임시 폴더에 `git init`):
    - `'write then read sbuild config through git config --local and set core.longpaths'`
    - `'detect uses sbuild.projectId first'`
    - `'detect finds the projectId from the first encrypted file and ignores .git and plaintext files'`
      - `encryptFile`로 만든 파일을 둔다.
      - `.git` 안에 SCHR 헤더 파일을 둬도 무시한다.
    - `'detect returns undefined for an ordinary repository'`
    - Step 6 뒤: `'unchanged values are not written again; a write that keeps failing rejects after the retries'`(`.git/config.lock`으로 쓰기 실패 유도), `'a write that cannot succeed by waiting fails without the retries'`(다중 값 키, 종료 코드 5)
  - `notices.test.ts`(Step 6 뒤): `failureSummary`는 오류 이름과 스택 함수 이름만 남기고, 메시지(여러 줄 포함)·경로·식별자가 아닌 `name`은 버린다.
  - `wire.test.ts`(ext-ui·ext-workspace, Step 6 뒤): 편집기 규칙을 흉내 낸 `marshalLikeEditor`로 새 형식은 키 바이트가 그대로 오고 옛 객체 형식은 거부된다.
  - `container.test.ts`:
    - Step 6 뒤: `extensionInListing`은 `<id>-<버전>` 폴더만 설치로 보고, `.obsolete`에 적힌 폴더와 이름이 ID로 시작하기만 하는 다른 확장은 제외한다.
    - `'attachedContainerUri hex-encodes {"containerName":"/name"} and round-trips through containerNameFromAuthority'`
      - 기대값: 이름 `sbuild-0123456789ab`의 JSON을 직접 16진수로 만든 문자열
    - `'runArgs matches the fixed layout and has no env, no ports and no secret-shaped values'`
      - 전체 배열을 기대값과 비교한다.
      - `-e`, `--env`, `-p`, `--publish`가 없다.
      - 43자 base64url이나 44자 base64 값이 없다.
    - `'runArgs rejects a repoPath with a comma or a double quote'`
    - `'containerName is stable per clone'`, `'editorKind and serverDir'`
    - `containersExtensionId`(에디터별 컨테이너 연결 확장 ID), `containerCheckVerdict`(`false`만 `gone`, `undefined`는 `unknown`)
    - `'machineSettings has the three autosave values from design 7'`
  - `keys.test.ts`:
    - `versionsToFetch([1,2,3], 3)` → `[1,2]`
    - `versionsToFetch([], 1)` → `[]`
    - `versionsToFetch([4], 2)` → `[4]`: 저장소에 더 새 버전이 있어도 요청한다.
    - `'KeyRequestGate never returns a version marked unavailable'`
    - `'KeyRequestGate returns nothing until retry-after has passed, then everything again'`: 가짜 시계, `retryAfterSec` 17과 없음(60)
  - `notices.test.ts`: 로그인 오류 7종과 종료 이유 6종의 문구가 있고, 문구에 `<code>` 외의 입력값이 들어가지 않는다.
  - `repo-events.test.ts`: `null` → `''`, `a\\b` → `a/b`, `.git\\index` → `undefined`, `x/.git/HEAD` → `undefined`
  - `status.test.ts`: 로컬·편집 중·연결 끊김·재암호화 필요 문구
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-ui test` → FAIL
- [ ] **Step 3: 구현.** 다음 순서로 만든다.
  1. 순수 모듈
  2. `secrets.ts`
  3. `local-window.ts`
  4. `container-window.ts`
  5. `end-session.ts`
  6. `repo-watcher.ts`
  7. `extension.ts`
  8. `copy-resources.mjs`
  9. `esbuild.mjs`
  10. `run-flags.json`을 만들고 `container.ts`와 `images/test-images.mjs`가 읽게 한 뒤 `pnpm images:test`를 다시 통과시킨다.
- [ ] **Step 4: 통과 확인.** `pnpm --filter sbuild-ui test`, `typecheck`, `build`, `package` → 통과
  - `tar -tf packages/ext-ui/dist/sbuild-ui.vsix`로 확인한다:
    - `extension/resources/`에 작업 공간 VSIX와 이미지 폴더 세 개가 있다.
    - 소스맵(`.map`)과 `test/`가 없다.
- [ ] **Step 5: 커밋.** `git commit -m "feat(ext-ui): 로그인·컨테이너·창 전환·세션 종료"`
- [ ] **Step 6: 연결 실측 (Cursor, 격리 프로필).** 끝까지 도는 측정은 Task 6이다. 여기서는 Task 6의 전제를 확인하고 결과를 PR 본문에 적는다.
  - 서버: 개발 DB로 로컬 서버를 띄우고, 개발자 한 명과 프로젝트 하나를 만든다. 포트는 8080을 쓰지 않는다(Task 6의 온프레미스 구성이 8080을 쓴다). 예: `PORT=18080`.
  - 격리 프로필(`--user-data-dir`, `--extensions-dir`)에 `sbuild-ui` VSIX를 설치한다. 실행 방법은 `spikes/m2-editor/README.md` 3절을 따른다.
  - 사용자가 직접 실행한다. 이 단계에서는 클릭 자동화를 쓰지 않는다.
    1. 빈 저장소를 열 때 신뢰 확인 창이 뜨는지, 제한 모드에서도 명령이 보이는지 본다.
    2. 암호문 파일이 든 저장소를 열 때 감지 안내가 뜨는지 본다.
    3. 빈 저장소에서 `sbuild.connect` → `sbuild.startEditing`. 로그인은 사람이 입력한다.
    4. 컨테이너 창이 열리고, `vscode.env.remoteName`이 `attached-container`이며, 작업 공간 확장이 설치·활성화되는지 본다. `getExtension(WS_EXTENSION_ID)`가 UI 쪽에서 원격 확장을 돌려주는지 기록한다.
    5. 언어 확장(`golang.go`, `detachhead.basedpyright`)이 설치되는지 본다. basedpyright ID는 여기서 확정한다.
    6. Machine 설정의 자동 저장이 적용되는지 확인한다. 작업 공간 확장의 경고 유무와 `files.autoSave`의 `inspect()` 결과로 본다.
    7. 파일 하나를 만들고 저장한 뒤, 호스트 저장소에 암호화된 이름의 파일이 생기는지 본다.
    8. `docker exec <c> sh -c 'echo x > /workspace/ext.txt'`처럼 에디터 밖에서 파일을 만들고, 저장소에 반영되는지와 걸린 시간을 본다. 반영되지 않으면 대안을 PR에 적는다. 대안은 작업 공간 확장이 Node `fs.watch(WORKSPACE_ROOT, { recursive: true })`를 함께 거는 것이다.
    9. `sbuild.stopEditing` 뒤 로컬 창으로 돌아오고 `docker ps`에 컨테이너가 없는지 본다.
    10. 다시 편집을 시작한 뒤 컨테이너 창을 그냥 닫는다. 로컬 창에서 "남은 컨테이너" 안내가 뜨는지 본다.
  - 각 항목을 통과/실패/미실측으로 적는다. 미실측은 이유를 적는다.

---

### Task 6: 끝까지 도는 실측과 문서

**Files:**
- Create:
  - `scripts/e2e/onprem.mjs`:
    - 온프레미스 compose(저장소 루트 `docker-compose.yml`)를 임시 `.env`와 `secrets/`로 띄운다. 프로젝트 이름은 `sbuild-e2e`, 서버 포트는 8080이다.
      - compose가 저장소 루트를 기준으로 읽으므로 두 파일은 저장소 루트에 생긴다. 둘 다 `.gitignore`에 있다.
      - 실행 전에 루트에 `.env`나 `secrets/`가 이미 있으면 덮어쓰지 않고 중단한다. Step 7에서 지운다.
    - 다음을 만든다:
      - 첫 관리자: `docker compose exec -T server node packages/server/dist/bootstrap.js create-admin --email … --password …` 출력의 `otpauth://` URI에서 OTP 비밀을 읽는다
      - 초대 흐름으로 개발자 두 명. `MAIL_TRANSPORT=log`의 서버 로그(`docker compose logs server`)에서 초대 링크를 읽고, 링크 페이지의 비밀번호·OTP 등록 폼을 HTTP로 제출한다. OTP 코드는 `node:crypto` HMAC-SHA1로 계산한다(RFC 6238).
      - 프로젝트 하나와 멤버
    - 비밀번호와 OTP 비밀은 `%TEMP%\sbuild-e2e\accounts.json`에만 쓰고, 출력에는 상태 코드만 찍는다.
  - `scripts/e2e/README.md`: 실행 순서와 정리 명령
  - `packages/ext-ui/src/dev-harness.ts`:
    - 개발 빌드에서만 들어간다(`esbuild` `define: { __SBUILD_DEV__: 'true' }`, 기본 빌드는 `false`이고 코드가 제거된다).
    - 환경변수 `SBUILD_DEV_SCRIPT`(단계 큐 JSON 경로)와 `SBUILD_DEV_LOG`(결과 JSONL 경로)가 있을 때만 동작한다.
    - 단계:
      - `login`: 큐에는 계정 이름만 있다. 하네스가 `accounts.json`을 읽어 이메일, 비밀번호를 넣고 OTP를 직접 계산한다. 서버는 이미 쓴 OTP 단계를 거부하므로(`totp_replay`), 마지막으로 쓴 단계 이후의 구간이 올 때까지 기다린다.
      - `connect`, `startEditing`, `stopEditing`, `wait`, `mark`(시각 기록)
      - `writeFile`·`renameFile`·`deleteFile`·`mkdir`(`vscode.workspace.fs`)
      - `hashWorkspace`: 큐가 준 평문 경로 목록(예시 이름이며 비밀이 아니다)만 해시해 정렬된 해시 목록을 남긴다. 경로는 로그에 남기지 않는다.
      - `languageCheck`: 보고서 3번의 자동완성·정의·진단 호출. 언어 서버 준비를 기다리며 5초 간격으로 최대 12번 다시 시도한다.
      - `canaryWrite`: 무작위 이름과 무작위 내용(각 24바이트 hex)을 만들어 작업 공간에 쓴다.
      - `cleanup`: `SecretStorage`의 `sbuild.dev/canary`와 `globalState`의 `sbuild.dev/*`(`sbuild.dev/done` 제외)를 지운다.
      - `secretScan`: 아래 M8 대상들을 읽어 비밀값과 canary를 검색하고, 대상마다 건수만 남긴다. 검색 방법:
        - 일반 파일과 명령 출력은 원시 바이트로 검색한다.
        - git 저장소(bare 원격, 각 클론의 `.git`)는 객체가 zlib로 압축돼 있으므로 `git cat-file --batch-all-objects --batch`의 출력을 검색한다. 작업 트리는 원시 바이트로 검색한다.
        - 압축 파일(zip, gz 등) 안은 검색하지 않는다. 이 한계를 보고서에 적는다.
    - **창 전환을 넘는 상태:** 같은 창에서 `openFolder`로 창을 바꾸면 UI 확장 호스트가 다시 시작돼 메모리가 사라진다. 그래서 하네스는 다음을 보존한다.
      - 진행 위치(다음에 실행할 단계 번호)와 계정별 마지막 OTP 단계: `globalState`의 `sbuild.dev/progress`, `sbuild.dev/totpStep/<계정 이름>`. 비밀이 아니다. 하네스는 활성화될 때마다 기록된 단계부터 이어 간다.
        - 창을 바꾸는 단계(`startEditing`, `stopEditing`)는 `openFolder`를 부르기 전에 진행 위치를 다음 단계로 기록하고, 그 기록이 끝나기를 기다린다. 같은 단계가 반복 실행되지 않게 하기 위해서다.
        - 큐의 마지막 단계 뒤에는 `sbuild.dev/done`을 남긴다. 이 표시가 있으면 하네스는 아무것도 하지 않는다. `cleanup`은 `done`을 남기고 나머지만 지운다.
      - canary: `SecretStorage`의 `sbuild.dev/canary`. 편집 세션 토큰과 같은 보관소다. Step 7 정리 때 지운다.
      - 키: 보존하지 않는다. `secretScan`이 실행될 때 `SecretStorage`의 편집 세션 토큰으로 `currentKeys`와 `keyVersion`을 다시 받아 검색값을 만들고, 끝나면 지운다. 요청은 분당 10회 한도 안에서 한다. 그래서 M8은 편집 중(토큰이 있을 때)에 실행한다.
    - 로그에는 단계 이름, 시각, 통과 여부, 개수, 해시만 남긴다. 평문 경로, 내용, 토큰, 키, canary는 남기지 않는다.
    - 비밀값을 파일로 내보내는 단계는 없다. `SecretStorage`의 canary는 개발 빌드에만 있는 예외이며 보고서에 적는다.
  - `docs/superpowers/reports/2026-11-xx-m2b1-e2e.md`: 실측 보고서. 파일 이름의 날짜는 실측일이다.
  - `docs/extension.md`
- Modify:
  - `packages/ext-ui/esbuild.mjs`: `--dev` 인자
  - `docs/superpowers/specs/2026-10-28-m2-editor-core-design.md`:
    - 4.1: 확장 두 개(`sbuild-ui`, `sbuild-workspace`)와 패키지 위치(`packages/ext-ui`, `packages/ext-workspace`, `packages/ext-protocol`, `packages/sync`, `packages/edit-client`)
    - 4.3: 감시 프로세스는 `tini` 아래에서 생존 신호만 본다는 구현 결정과 그 시한(D2 결과에 따라, 권장안이면 290초). 요청자 결정 D1의 결과
    - 7장: 작업 공간 설정을 Machine 설정에 둔다는 결정(Task 5 Step 6 결과에 따라)
    - 8.3과 13장: 오프라인 유예(D2 결과에 따라, 권장안이면 270초로 정리 포함 5분)
    - 10장: M2-B1 결과 링크
  - `README.md`: 문서 목록에 `docs/extension.md` 추가

**측정 항목.** 모두 Cursor에서 먼저 하고, VS Code는 M1, M2, M5만 한다(설계 11장 12번). 각 항목의 결과는 통과/실패/미실측으로 적는다. 숫자는 로그에서 옮기고 추정하지 않는다.

| ID | 설계 11장 | 방법 | 기준 |
|---|---|---|---|
| M1 | 1 | 편집을 마친 클론 A를 로컬 창으로 연다 | 탐색기에 평문 이름이 없다. `git ls-files` 출력에 예시 평문 이름이 하나도 없다 |
| M2 | 2 | 하네스로 편집 → 저장 → 새 파일 → 이름 변경 → 삭제 → 파일이 든 폴더 생성, 그리고 `canaryWrite`. 마지막 `writeFile` 바로 뒤에 `wait` 없이 `stopEditing`("편집 종료")을 실행한다. 클론 A에서 커밋하고 bare 원격에 푸시한 뒤, 클론 B에서 편집 시작 | A 저장소의 모든 파일이 `isEncrypted`이다. `git log -p`에 예시 평문 문자열이 0건이다. A와 B의 `hashWorkspace`가 같다. 편집 종료 직전의 마지막 저장도 B의 `hashWorkspace`에 들어 있다. `secretScan`이 A·B 클론 폴더와 bare 원격에서 canary 이름·내용 0건 |
| M3 | 3 | A와 B의 `git ls-files` | 같다 |
| M4 | 4 | Go·Python 예시(`spikes/m2-editor/sample-*`)를 하네스 `writeFile`로 넣고 `languageCheck` | 자동완성, 정의로 이동, 오류 표시가 각각 된다 |
| M5a | 5(일부) | 서버 `EDIT_SESSION_TTL_SEC=180`으로 편집 시작 후 대기 | 발급부터 로컬 창의 UI 확장 활성화까지 180 + 30초 이하. 컨테이너가 없다. 만료 안내가 뜬다 |
| M5b | 5(일부) | 관리자가 `POST /admin/users/:id/disable`. 5회 반복. 1–4회차 뒤에는 `POST /admin/users/:id/enable`로 되살리고 다시 편집을 시작한다. 5회차 뒤에는 되살리지 않고 M7로 간다. 비활성화마다 DEK가 교체되므로 키 버전이 회차마다 늘어난다. 이것도 기록한다 | 비활성화 응답부터 로컬 창 활성화까지 5회 모두 60초 이하. 최댓값과 중앙값을 적는다. 컨테이너가 없다. 다음 회차의 편집 시작에서 저장이 새 활성 버전으로 된다 |
| M5c | 5(일부) | `docker compose -p sbuild-e2e stop server` | 차단부터 로컬 창 활성화까지 300초 이하. 컨테이너가 없다. 서버를 다시 켜고 편집 시작하면 OTP 없이 이어진다 |
| M6 | 8(일부) | 격리 프로필 에디터 프로세스 트리를 강제 종료 | 종료부터 컨테이너가 사라질 때까지 300초 이하. 1초마다 `docker ps`로 잰다. 컨테이너 쪽 확장 호스트가 남아 있었는지도 종료 직후 `ps`로 기록한다 |
| M7 | 7(일부) | M5b 5회차 직후(비활성 상태) 같은 사용자로 하네스 `login`. 끝나면 `enable`로 되살린다 | `INVALID_CREDENTIALS`. 편집 세션이 발급되지 않는다 |
| M8 | 10 | `secretScan`으로 토큰과 키를 검색한다. 형식은 원문 바이트, base64, base64url, hex이고, 각각 UTF-8과 UTF-16LE로 찾는다 | 모든 대상에서 0건. 대상: 실행 중 `docker inspect` JSON, `docker exec <c> env`, `docker logs <c>`, `docker compose -p sbuild-e2e logs server`, `audit_log.detail` 전체(`psql`), 컨테이너 `<serverDir>/data/logs`, 격리 프로필의 `logs/`·`User/globalStorage/`(`state.vscdb*` 포함)·`User/workspaceStorage/`, 볼륨 `sbuild-<kind>-bin`·`sbuild-<kind>-ext`(`docker run --rm -v <vol>:/v alpine tar -c -C /v .`의 출력) |
| M9 | — | 3,000개 파일(`spikes/m2-editor/gen-files.mjs`)을 A에서 만들어 푸시하고, B에서 편집 시작. 5회 | 기록만 한다(통과 기준 없음). 중앙값: 시작 명령 → `WS.start` 완료, → 첫 gopls 진단. 비교 대상은 보고서 5번의 38초(평문 tar 방식) |
| M10 | — | B 편집 중 호스트에서 `git pull`(A가 파일 하나를 고쳐 푸시). B에서 같은 파일을 고치고 있던 경우도 따로 한다. 여러 파일의 내용이 다른 브랜치로 `git checkout`하는 경우도 한 번 한다(Task 3에서 이때 컨테이너가 일시적 `ENOENT`를 봤다) | 작업 공간에 반영될 때까지의 시간. 고치지 않던 파일은 바뀌고, 고치던 파일은 충돌 사본이 생기며 어느 내용도 사라지지 않는다. `git checkout` 뒤 작업 공간의 최종 상태가 git 결과와 같다. 그 사이 작업 공간 파일이 잠깐 지워졌다 다시 생기는 것은 허용한다 |
| M11 | — | 컨테이너 터미널과 `docker exec`로 파일 생성·수정·폴더 이름 변경·삭제 | 각각 저장소에 반영된다. 반영 시간을 적는다 |
| M12 | — | 깊이 10, 호스트 전체 경로 400자 이상이 되는 평문 경로를 만든다 | 호스트에서 `git status`, `git add`, 커밋, 푸시가 되고, 클론 B(`git clone -c core.longpaths=true`)에서 같은 평문이 보인다. 실패하면 한계 길이와 안내 방식을 보고서에 적는다 |

- [ ] **Step 1:** `onprem.mjs`, 개발 하네스, `--dev` 빌드를 만들고 `pnpm --filter sbuild-ui test`가 통과하는지 확인한다.
  - 기본 빌드 VSIX에 하네스 코드가 없어야 한다. `dist/extension.cjs`에서 `SBUILD_DEV_SCRIPT` 문자열을 검색해 0건이면 된다.
  - 커밋한다.
- [ ] **Step 2:** M1–M4, M9–M12를 Cursor로 측정한다. 큐와 결과 로그는 저장소 밖 `%TEMP%\sbuild-e2e`에 둔다.
- [ ] **Step 3:** M5a → M5c → M6 → M5b → M7 순서로 측정한다. M5b 5회차 뒤 사용자가 비활성 상태로 남아야 M7을 할 수 있기 때문이다. M6의 강제 종료는 격리 프로필로 띄운 인스턴스의 PID만 대상으로 한다. 사용자의 에디터 창은 건드리지 않는다.
- [ ] **Step 4:** M8을 측정한다.
- [ ] **Step 5:** VS Code로 M1, M2, M5를 측정한다.
- [ ] **Step 6:** 보고서, `docs/extension.md`, 설계 문서 갱신을 쓴다.
  - **보고서 형식:**
    - 첫 줄에 실패 항목(있으면)을 적는다.
    - 측정 항목 표(값, 원값, 로그 위치)
    - Cursor와 VS Code의 차이
    - 미실측 항목과 이유
    - M8의 한계: 검색값은 측정 시점 세션의 토큰과 키다. 앞선 회차(M5b 등)의 토큰은 검색하지 않는다. 그래서 M8은 같은 프로필에서 새 세션 하나만 연 직후에 측정하고, 이 범위를 적는다.
    - 설계 11장 대비 범위: 5번은 복원을 뺀 부분, 7번은 발급 거부만, 8번은 컨테이너 소멸만이다. 13번은 테스트·타입 검사·빌드와, 온프레미스 compose 위에서 돈 M1–M12로 실측했다.
    - M2-B2로 넘길 것
  - **`docs/extension.md` 내용:**
    - 설치(VSIX 두 개 중 사용자는 `sbuild-ui`만 설치)
    - 명령 네 개와 흐름
    - 상태 표시줄
    - 종료 이유와 안내 문구
    - 충돌 사본(`.sbuild-conflict-`)의 의미와 처리 방법
    - Docker Desktop 요구 사항
      - 바인드 마운트 한계(Task 3 실측):
        - Docker 파일 공유가 파일을 열고 있는 동안 Windows는 그 파일로의 이름 바꾸기를 거부한다. 엔진은 다시 시도한다.
        - 컨테이너가 저장하는 순간 호스트 git이 `Permission denied`를 낼 수 있다. 다시 실행하면 된다.
        - 호스트 `git checkout` 중 컨테이너에서 파일이 잠깐 없어 보일 수 있다(`ENOENT`).
        - 컨테이너 안 `fs.watch`는 호스트 변경 이벤트를 받지 못한다. 그래서 UI 확장이 호스트에서 감시한다.
    - 컨테이너 실행 조건과 그 이유
    - 캐시 볼륨에 무엇이 남는지와 그것이 소스에서 파생되지 않는다는 판단 근거(설계 4.2)
    - 이미지 빌드와 오프라인 미러는 M2-B2에서 보강한다는 표시
  - 커밋은 `git commit -m "docs: M2-B1 실측 보고서와 확장 문서"`다.
  - **실패 항목이 있으면** 보고서 첫 줄에 적고, 대안과 비용을 붙여 PR 전에 요청자에게 돌아간다.
- [ ] **Step 7:** 정리한다.
  - `docker compose -p sbuild-e2e down -v`, `%TEMP%\sbuild-e2e` 삭제(절대 경로), 격리 프로필 폴더 삭제(절대 경로)
  - `onprem.mjs`가 만든 저장소 루트의 `.env`와 `secrets/` 삭제(절대 경로). `git status --short --ignored`로 남은 것이 없는지 확인한다.
  - 하네스의 `SecretStorage` canary는 격리 프로필과 함께 지워진다. 프로필을 지우기 전에 하네스 `cleanup` 단계로 먼저 지우고 결과를 적는다.
  - `sbuild-*` 테스트 컨테이너와 `sbuild-<kind>-*` 볼륨: 볼륨은 사용자의 실제 사용과 겹칠 수 있으므로 지우기 전에 요청자에게 묻는다.

---

## 다음 계획 (M2-B2) 예고

M2-B1이 병합되면 `docs/superpowers/plans/YYYY-MM-DD-m2b2-drafts-import-release.md`를 쓴다. 포함할 범위는 다음과 같다.
- **임시본(설계 7장):** `end-session`의 dirty 편집기 단계 앞에서 내용을 암호화해 보관하고, 재인증 때 복원한다.
  - 11장 5번의 복원 부분: 만료·서버 차단 뒤 재인증하면 수정 중이던 내용이 되살아난다. Cursor와 VS Code 모두 실측한다.
  - 11장 6번: 키 교체 뒤에는 이전 버전 키로 복원하고, 이후 저장은 새 버전이다.
  - 11장 7번의 나머지: 비활성화된 사용자는 임시본 복원도 거부된다.
- **무시 파일 보관(7.1)과 `schrodinger.yml`:** 개발 이미지 지정, 제외 목록 추가, 바꾼 이미지의 라벨 검사
  - 11장 8번의 나머지: 1MB 이하 무시 대상(`.env`)은 되살아나고, 제외 목록(`.venv`)은 되살아나지 않는다. 강제 종료 전에 자동 저장된 내용이 다음 시작 때 보인다.
- **자동 저장의 남은 위험 세 경우 실측(11장 8번):** 설정 적용 전 편집, 제목 없는 편집기, 마지막 편집 1초 안의 강제 종료. 호스트 `Backups` 0건을 확인한다.
- **기존 코드 가져오기(3.7), 저장소 재암호화(3.8):** `rekey-complete` 호출(11장 11번)
- **VSIX 릴리스 CI:** GitHub 릴리스에 `sbuild-ui` VSIX를 올린다.
- **누출 검사 도구의 저장소 이전:** 표식 없는 형태로 옮긴다. 이것으로 11장 9번 재실측과 수용 예외 위치 운영 문서를 만든다. 작업 공간 확장의 평문 경로 알림이 호스트 쪽 로그에 남는지도 이때 확인한다.
- **오프라인 미러 운영 문서(설계 4.1 배포):** 연결된 PC에서 빌드가 끝난 `sbuild-dev-<lang>:<확장 버전>`을 저장해 오프라인 PC에서 `docker load`한다. 절차는 `docs/operations/offline-mirror.md`.
- **VS Code `imageConfigs`:** 작업 공간 확장 자동 설치 경로를 확인한다.
- **온프레미스 구성 재실측(11장 13번):** B2가 더하는 흐름(임시본, 가져오기, 재암호화)을 온프레미스 compose 위에서 잰다.
- **서버 정리:** `edit-session-service` ↔ `project-service` import 순환 제거(M2-A Task 3 보류 항목)
