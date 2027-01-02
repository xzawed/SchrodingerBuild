# AGENTS.md

이 저장소에서 일하는 코딩 에이전트(Claude Code, Cursor 등) 공통 지침이다. Claude Code는 `CLAUDE.md`가 이 파일을 가져온다.

## 개요

소스를 저장소·Git·백업에는 암호문으로만 두고, 편집은 개발 컨테이너의 메모리(tmpfs)에서만 평문으로 하는 시스템이다. 인증·키 서버, 암호 라이브러리, Cursor/VS Code 확장 두 개로 이뤄진 pnpm 모노레포다.

사실은 아래 원천에 있다. 여기에 옮겨 적지 않는다.

| 무엇 | 원천 |
|---|---|
| 목표, 위협 모델, 키 계층 | `docs/superpowers/specs/2026-10-26-schrodinger-build-design.md` |
| 편집 구조(위 문서와 다르면 이쪽이 우선) | `docs/superpowers/specs/2026-10-28-m2-editor-core-design.md` |
| 서버 HTTP 계약, 오류 코드, 요청 한도 | `docs/server.md` |
| 파일 형식, 경로 정규화, 이름 암호화 | `docs/crypto.md` |
| 확장 동작, 컨테이너 실행 조건 | `docs/extension.md` |
| 환경 변수와 기본값 | `.env.example` |
| 운영 절차, 수용된 평문 위치 | `docs/operations/` (평문 위치는 `plaintext-locations.md`) |
| 작업 계획과 계획마다의 Global Constraints | `docs/superpowers/plans/` |
| 실측(e2e) 보고서와 하네스 | `docs/superpowers/reports/`, `scripts/e2e/README.md` |
| CLI 사용법, `targets`, 세션·정리, 종료 코드 | `docs/cli.md` |

## 명령

```sh
corepack enable && pnpm install
pnpm dev:db        # 서버 시험용 PostgreSQL(docker-compose.dev.yml, 127.0.0.1에만 연다)
pnpm typecheck
pnpm build
pnpm test
```

- CI(`.github/workflows/ci.yml`)는 master push와 PR마다 감시(`packages/cli/guard`)의 Go 시험과 빌드, `typecheck`, `build`, `test`(PostgreSQL 서비스), VSIX 패키징 뒤 `check-ws-version`·`check-dev-hooks`·`check-vsix-resources`와 저장소의 모든 `node --test` 시험(`scripts/run-node-tests.mjs`), `scripts/test-linux.mjs`, 서버 이미지 빌드, `cli-docker` 잡(감시를 만들고 `scripts/check-cli-pack.mjs`로 묶은 CLI의 실행 비트를 본 뒤 실제 Docker로 CLI 통합 시험), `windows-suite` 잡(`windows-latest`에서 타입 검사와 `@sbuild/server`를 뺀 패키지 시험)을 돌린다. PR에서는 두 확장의 버전 올림을 보는 `scripts/check-ws-bump.mjs`도 돌린다. master push에서는 직전 master(`HEAD^1`)와 다시 비교해, 병렬 PR이 같은 버전으로 올린 경우를 병합 뒤에 알린다. 2026-12-12부터 master 규칙(ruleset `PRIMARY`)에 `test`, `server-image`, `cli-docker`, `linux-suite`가 필수·최신 상태 검사로 걸려 있다. `windows-suite`는 필수가 아니다. 다른 PR이 먼저 병합되면 `master`를 받고 CI가 다시 통과해야 병합된다. 그래서 같은 버전으로 올린 두 번째 PR은 병합 전에 `check-ws-bump`에 걸린다. `images/`, 컨테이너 실행 인자, seccomp 프로필, 대상 이미지 코드를 바꾼 PR과 master push에서는 `image-contract.yml`이 `node images/test-images.mjs --target`으로 컨테이너 계약을 잰다(필수 검사 아님, 손으로도 돌린다. 언어 이미지 일곱은 돌리지 않으므로 `pnpm images:test`로 잰다). GitHub 릴리스를 게시하면 `release-vsix.yml`이 VSIX를 만들어 올리고, `release-cli.yml`이 감시를 빌드하고 CLI를 묶어 그 tarball의 `check-cli-pack` 뒤 올린다. 둘 다 만들기 전에 태그가 `v<sbuild-ui 버전>`이나 시험용 `release-test-*`인지, 커밋이 `master`에 있는지 본다(`scripts/check-release-tag.mjs`). 저장소 코드를 돌리는 `build` 잡은 읽기 권한만 갖고, `publish` 잡이 그 파일을 받아 출처 증명(attestation)을 남기고 올린다. 모든 워크플로의 액션은 커밋 SHA 전체로 고정하고 버전을 주석으로 적으며, 올릴 때는 `gh api repos/<액션>/commits/<버전 태그> --jq .sha`로 얻은 SHA와 버전을 모든 워크플로에서 함께 바꾼다. 액션 고정과 두 워크플로의 모양은 `scripts/release-workflows.test.mjs`가, CI의 필수 잡 이름과 `windows-suite`, 버전 검사, 스크립트 시험 단계, `image-contract.yml`의 경로 목록과 단계는 `scripts/ci-workflow.test.mjs`가 고정한다.
- 스크립트 시험(`node:test`)은 이름을 `*.test.mjs`로 하면 `node scripts/run-node-tests.mjs`가 찾아 돌린다. CI에 따로 적지 않는다. CI(Linux)에서 돌 수 없는 시험은 이유를 적고 스스로 건너뛴다.
- `--filter`에는 `package.json`의 `name`을 쓴다. 확장 둘은 범위 없이 `sbuild-ui`(`packages/ext-ui`), `sbuild-workspace`(`packages/ext-workspace`)라서 `--filter @sbuild/ext-ui`는 아무것도 고르지 않는다.
- 시험 파일 하나, 이름 하나: `pnpm --filter @sbuild/crypto test test/names.test.ts -t "<시험 이름>"`.
- 패키지를 뺄 때는 `pnpm --filter "./packages/*" --filter "!@sbuild/server" test`처럼 쓴다. `--filter "!X"`만 쓰면 루트 패키지도 골라지고, 루트의 `test`(`pnpm -r test`)가 모든 패키지를 다시 돌린다.
- 서버 시험은 실제 PostgreSQL에 시험마다 임시 DB를 만들고 지운다. 접속 기본값은 `packages/server/test/helpers/db.ts`, 다른 인스턴스는 `TEST_DATABASE_URL`로 가리킨다. scrypt 시험이 시간 초과로 흔들리면 `pnpm --filter @sbuild/server exec vitest run --maxWorkers=4 --exclude test/lockout.test.ts`를 돌리고 `test/lockout.test.ts`는 따로 돌린다.
- 심볼릭 링크와 파일 모드 시험은 Windows에서 건너뛴다. `node scripts/test-linux.mjs`가 `@sbuild/sync`·`sbuild-workspace`·`@sbuild/cli` 시험을 Linux 컨테이너에서 돌리고, 건너뛴 시험이 있으면 실패로 친다. 반대로 정션, UNC 경로, 프로그램 찾기처럼 Windows에서만 도는 시험은 CI의 `windows-suite`가 돌린다. Windows에서 같은 명령은 `pnpm --workspace-concurrency=1 --no-bail --filter "./packages/*" --filter "!@sbuild/server" test`다(패키지를 나란히 돌리면 Vitest 캐시 폴더에서 부딪힐 수 있다). 파일 심볼릭 링크를 만들 권한이 없는 Windows에서는 그 부분을 건너뛴다.
- 감시(`packages/cli/guard`, Go 정적 바이너리)의 시험은 Linux에서만 돈다. CI가 돌리고, 로컬에서는 `golang` 컨테이너에서 `go test ./...`를 돌린다. 바이너리는 `pnpm --filter @sbuild/cli build:guard`(`scripts/build-guard.mjs`)가 `packages/cli/dist/guard/`에 만든다. CLI를 패키징하거나 감시를 고치려면 Go가 있어야 한다. 루트 `pnpm build`에는 들어 있지 않다.
- CLI: `pnpm --filter @sbuild/cli build`가 `packages/cli/dist/sbuild.mjs` 하나로 묶는다(esbuild, ESM). 묶인 CommonJS 의존성(yaml)이 `require`를 부르므로 머리말에 `createRequire`가 있다(`packages/cli/esbuild.mjs`). 빼면 `Dynamic require of "process"`로 시작하자마자 죽는다.
- 린터와 포매터는 없다. 검사는 타입 검사와 시험이다.
- 한 패키지만 빌드할 때는 `pnpm --filter "@sbuild/server..." build`로 의존 패키지까지 빌드한다. `tsconfig.build.json` 빌드만 의존 패키지의 `dist`를 읽는다. 타입 검사, 시험, 확장 번들(esbuild가 `tsconfig.json`의 `paths`를 따른다)은 의존 패키지의 `src`를 직접 읽는다.
- VSIX: `pnpm --filter sbuild-ui package` → `packages/ext-ui/dist/sbuild-ui.vsix`. `sbuild-workspace` VSIX와 `images/`의 빌드 컨텍스트가 그 안에 들어간다. `package:dev`는 e2e 하네스(`dev-harness.ts`)를 넣는다. 작업 공간 확장의 2층 시험 명령(`dev-layer2.ts`)은 `pnpm --filter sbuild-workspace run build:dev`에만 들어간다. 기본 번들에 개발 훅이 없는지는 `package` 뒤 `node scripts/check-dev-hooks.mjs`로 검사한다(CI와 릴리스 워크플로도 돌린다). `node scripts/check-vsix-resources.mjs`는 묶은 VSIX 안의 `sbuild-workspace` 버전, seccomp 프로필, 고정한 VSIX, 이미지 폴더의 파일, 두 확장의 `LICENSE`(`scripts/copy-license.mjs`가 묶기 전에 복사한다)를 본다.
- 서버를 로컬에서 띄우고 첫 관리자를 만드는 절차는 README "Run the server locally"에 있다. 서버는 `.env`를 스스로 읽지 않는다(`node --env-file=.env …`).
- 개발 이미지를 만들고 컨테이너 계약을 실측: `pnpm images:test`.
- 의존성이나 작업 공간 패키지를 바꾸면 `docker build -f docker/server.Dockerfile -t sbuild-server:check .`도 돌린다. Dockerfile은 서버가 쓰는 패키지의 `package.json`만 골라 복사한 뒤 `--frozen-lockfile`로 설치한다.

## 구조

패키지 배치와 한 줄 역할은 README "Repository layout"에 있다. 판단 로직은 에디터 API를 쓰지 않는 패키지에 둔다. `/repo`(암호문)와 `/workspace`(평문) 사이의 동기화와 임시본, 무시 파일 보관소, 가져오기, 재암호화는 `sync`(`SyncEngine`)에, 서버 호출과 상태 확인 루프는 `edit-client`(`SessionMonitor`)에, 두 확장 사이의 명령 형식은 `ext-protocol`에 있다. `schrodinger.yml`의 `targets` 파서와 규칙, glob, 환경 이미지 태그는 `targets`(`@sbuild/targets`, M13)에 있고 CLI와 `sbuild-ui`가 함께 쓴다. 도우미는 YAML 파서가 들어오지 않게 `@sbuild/targets/rules`·`@sbuild/targets/glob`만 가져온다(`packages/cli/test/helper-bundle.test.ts`). 호스트에서 띄우는 `git`과 `docker`의 절대 경로를 찾는 일(`programPath`)과 docker 클라이언트를 그것이 띄운 프로세스까지 끝내는 일(`process-tree.ts`)은 `host-tools`(`@sbuild/host-tools`)에 있고 CLI와 `sbuild-ui`가 함께 쓴다. 두 프로그램은 이름만으로 띄우지 않는다. 작업 공간 확장 번들에는 `targets`와 `host-tools`가 들어가지 않고(`packages/ext-workspace/test/bundle-inputs.test.ts`), 도우미 번들에는 `host-tools`가 들어가지 않는다. 확장 둘은 이것들을 에디터에 잇는다. `spikes/`는 버린 프로토타입이라 작업 공간과 시험 대상이 아니다.

**서버**(`packages/server`): `src/main.ts` → `createDeps`(`src/deps.ts`: 마이그레이션 → 마스터 키·봉인된 비밀이 루트 키로 풀리는지 확인 → 서비스 생성) → `buildApp`(`src/http/app.ts`) → `src/http/routes/*`. 하나라도 실패하면 기동하지 않는다. 서비스는 생성자 주입을 받고, 도메인 오류는 `src/http/errors.ts`가 HTTP 상태와 `{"error":"CODE"}`로 바꾼다. `edit-client`와의 계약은 `packages/server/test/edit-client-contract.test.ts`가 실제 서버로 시험한다.

**CLI**(`packages/cli`, M3-A): `src/main.ts` → `args.ts` → `build-command.ts`·`run-command.ts` → `job.ts`(컨테이너, 신호, 중단, 정리). 컨테이너 인자는 `docker-args.ts`에서만 만든다. 도우미는 `src/helper/`(컨테이너 안에서 돈다, 진입점 `entry.ts`)이고 감시는 `guard/`(Go)다. 명령 시험은 Docker 없이 돈다. `test/fake-docker.ts`가 도우미를 프로세스 안에서 진짜로 돌린다. 실제 Docker 시험은 `SBUILD_DOCKER_TESTS=1`일 때만 돈다(CI `cli-docker` 잡).

**편집 흐름**(상세는 M2 설계 3·4장과 `docs/extension.md`):

1. 로컬 창(호스트 클론, 암호문)에서 편집 시작 → 비밀번호 + OTP 로그인 → 편집 세션 발급. 로그인 토큰은 발급에만 쓰고 버린다.
2. `sbuild-ui`가 `runArgs`(`packages/ext-ui/src/container.ts`, 고정 인자는 `run-flags.json`)로 컨테이너를 띄운다. 루트는 읽기 전용이고 평문은 tmpfs에만 있다. 호스트와는 암호문 바인드 마운트(`/repo`, `/drafts`, `/ignored`, `/outbox`)로만 오간다. `/repo`는 `.git`까지 읽기 전용이다(M7, M3-B D6). 띄운 뒤 `docker container inspect`로 그 마운트를 확인하고, 아니면 지우고 멈춘다(`mountVerdict`).
3. 창이 컨테이너 연결 창으로 바뀐다. `sbuild-ui`는 `extensionKind`가 `ui`라 그 창에서도 호스트에서 돌고, `sbuild-workspace`(`workspace`)는 컨테이너에서 돈다. UI가 `WS.*` 명령을 `vscode.commands.executeCommand`로 부르고, 키도 그 인자로 메모리에서 넘어간다.
4. `WS.start`를 받은 엔진이 `/repo`를 `/workspace`에 복호화해 풀고, 이후 양쪽 변경을 엔진의 직렬 작업 큐에서 반영한다. 저장소 쓰기는 호스트가 한다. 엔진이 암호문을 `/outbox`에 두고 `sbuild.ui.repo.apply`로 부탁하면, `sbuild-ui`(`packages/ext-ui/src/repo-apply.ts`)가 확인한 뒤 원자적으로 쓴다(`.sbtmp-` 임시 파일 → 이름 바꾸기). 엔진은 `/repo`에 보인 뒤에만 쓰기가 끝난 것으로 본다(M7). 컨테이너 안 `fs.watch`는 호스트 변경을 받지 못하므로 `sbuild-ui`가 호스트 저장소를 감시해 `WS.repoChanged`로 알린다.
5. `SessionMonitor`가 서버 상태 확인으로 만료·폐기·연락 두절을 판정한다. `WS.ping`이 생존 파일을 갱신한다. 핑이 끊기면 `sbuild-workspace`는 키를 지우고 동기화를 멈추고(`PING_DEADLINE_MS`), PID 1의 `images/common/sbuild-watch`는 컨테이너를 끝낸다(`SBUILD_ALIVE_TIMEOUT_SEC`, `runArgs`가 고정).
6. 세션이 끝나면 `end-session.ts`가 저장 → `WS.stop` → 편집기 닫기 → 컨테이너 삭제·토큰 처리 순서로 정리한다. `WS.stop`은 편집기의 임시본, 마지막 동기화, 못 쓴 파일의 임시본, 키 삭제를 13초 안에 한다(`packages/ext-workspace/src/end-step.ts`). 기다리는 단계마다 시간 상한이 있다(`end-rules.ts`, 합계를 시험으로 고정). 그다음 컨테이너가 지워진 것을 확인하면 호스트 클론을 검사하고(`clone-check.ts`), 깨끗할 때만 클론을 다시 연다(M3-B 설계 5.12).

## 지켜야 할 규칙

근거는 CONTRIBUTING "Security-sensitive changes"와 각 계획의 Global Constraints다.

- 비밀값(편집 세션 토큰, DEK, 이름 키, 비밀번호, OTP 비밀, 링크 토큰, 이메일 주소)을 로그, 출력 채널, 알림, `globalState`, 감사 `detail`, 오류 응답에 넣지 않는다. 컨테이너의 인자, 환경 변수, 라벨, 파일로도 넘기지 않는다.
- 평문 파일 이름과 내용을 호스트 디스크, `sbuild-ui`의 로그·알림·상태, `sbuild-workspace`가 UI로 돌려주는 값에 넣지 않는다. 돌려주는 값은 숫자(개수, 버전 번호, 순위)와 `ext-protocol`이 정한 코드뿐이다(`WS.historySummary`는 `HistorySummaryLeavesAreCodes`가 형식으로 고정한다). 평문 경로가 든 경고는 `sbuild-workspace`가 자기 창에만 띄운다.
- 컨테이너가 UI 명령(`sbuild.ui.git.*`)을 부르는 방향이 있다. M4의 두 명령(`readObjects`, `markResolved`)이 받는 것은 객체 ID와 암호화된 경로뿐이고, 돌려주는 것은 암호문(base64)과 개수다. 객체 ID는 마지막으로 보낸 git 상태에 있는 blob과 이 세션의 기록 명령 결과로 내준 blob만, 경로는 그 상태의 충돌 항목이면서 호스트 git이 아직 충돌로 보는 것만 받는다. 판단은 `packages/ext-ui/src/git-loop.ts`에 있고, 로그에는 개수만 쓴다.
- M9의 기록 명령(`sbuild.ui.git.refs`·`log`·`changes`·`compare`)이 받는 것은 이 세션에서 호스트가 내준 커밋 ID(ref·HEAD의 커밋, 돌려준 커밋과 부모, 공통 조상)와 암호화된 경로뿐이고, 돌려주는 것은 커밋 메타데이터(제목, 본문, 이름, 이메일, 시각), ref 이름, 커밋·blob ID, 저장소 경로, 개수다. 내준 blob은 돌려준 바뀐 항목의 것뿐이고 인자로 더하지 않는다. 판단은 `packages/ext-ui/src/history-loop.ts`에 있고, 로그에는 개수와 이유 코드만 쓴다. 기록 명령의 git은 `host-history.ts`로만 부르고, M4 막음 뒤에 붙이는 기록 막음(`historyArgs`: `--no-pager --no-replace-objects -c gc.auto=0 -c diff.submodule=short`)과 `diff-tree`의 `--no-ext-diff --no-textconv`를 빼지 않는다.
- M11의 쓰기 명령(`sbuild.ui.git.stage`·`unstage`·`commit`)이 받는 것은 암호화된 경로의 묶음(경로 1–2개), 스테이징 요약값(`stagedDigest`), 커밋 메시지뿐이고, 돌려주는 것은 개수, 결과 코드, 커밋 ID, 분리된 HEAD인지뿐이다. 메시지는 git의 표준 입력으로만 넘기고 로그, 알림, `globalState`, 결과, 명령 인자에 넣지 않는다. 판단은 `packages/ext-ui/src/git-loop.ts`에 있고, git은 `host-git.ts`로만 부른다. 쓰기 막음(`writeGuardArgs`, 설정 훅과 필터의 이름별 끄기, `GIT_EDITOR=true`), 풀기와 HEAD 확인(`hasHead`)의 `--no-replace-objects`, 커밋의 `--no-verify`·`-c commit.gpgSign=false`·`--no-replace-objects`를 빼지 않는다.
- 인덱스를 쓰는 호스트 git(해결 표시와 M11의 쓰기)은 시간 상한이나 출력 크기로 끝내지 않는다(`runWriteGit`). 기한이 지나면 `still-running`으로 답하고, 그 git이 끝날 때까지 다음 쓰기는 `busy`다. 컨테이너가 부르는 명령마다 호스트의 기한(`READ_DEADLINE_MS`·`WRITE_DEADLINE_MS`)은 차례를 기다린 시간까지 넣어 컨테이너가 기다리는 시간(`GIT_HOST_TIMEOUT_MS`·`GIT_WRITE_TIMEOUT_MS`)보다 짧게 둔다. 세션 끝내기는 git을 기다리지 않는다.
- `sbuild.ui.repo.apply`(M7)가 받는 것은 암호화된 경로, 보낼 곳 항목 ID(32자 16진), 기대하는 nonce뿐이고, 돌려주는 것은 연산마다의 결과 종류와 `prune`이 지운 단계 수뿐이다. 클론에 넣는 것은 머리말(마법수, 판, 세션의 프로젝트 ID)과 대상 상태를 확인한 암호문뿐이고, 링크를 따르지 않는다. 판단은 `packages/ext-ui/src/repo-apply.ts`에 있고, 로그에는 결과별 개수와, 오래 걸린 호출의 연산 수와 걸린 시간만 쓴다.
- 두 확장이 띄우는 알림의 글은 모두 `noticeText`(`ext-protocol`)를 거친다. 편집기가 알림에서 링크 꼴을 읽으므로, 이름과 경로를 글자로만 보이게 한다. 두 패키지의 `test/notice-text.test.ts`가 `show…Message` 호출을 모두 본다.
- 오류 객체를 통째로 찍지 않는다. pg 오류 객체는 `DATABASE_URL`을 담은 클라이언트 설정을 가리킨다. 기동 실패는 `이름: 메시지`다(`packages/server/src/main.ts`의 `errorSummary`). 요청 처리 중 5xx는 오류 이름, 코드, 스택을 남긴다(`packages/server/src/http/errors.ts`의 `logServerError`). 확장 로그는 고정 문구, 종료 코드, 오류 이름과 스택의 함수 이름까지다(`safeErrorName`, `failureSummary`). 메시지와 경로에 평문 이름이 들어갈 수 있기 때문이다.
- 키는 명령 인자에 하나씩 최상위로 보낸다(`encodeStartArgs`, `encodeAddKeysArgs`). VS Code는 배열 안 바이트를 바이트로 넘기지 않고, 객체는 JSON으로 바뀐다(`packages/ext-protocol/src/index.ts` 주석).
- 작업 공간 확장 번들에 들어가는 코드(ext-workspace·sync·crypto·ext-protocol의 `src`와 의존성)나 `packages/ext-workspace/package.json`의 내용(`version`, `scripts`, `devDependencies` 밖)을 바꾸면 `packages/ext-workspace/package.json`의 버전을 올린다. `sbuild-ui`는 컨테이너에 설치된 버전이 번들한 버전과 다를 때만 다시 설치한다. CI가 PR마다 검사한다(`scripts/check-ws-bump.mjs`). 잠금 파일만 바꾸는 의존성 갱신은 검사가 잡지 못하므로 직접 올린다.
- 도우미 이미지 태그는 `sbuild-helper:<CLI 버전>-<dist/helper 내용 해시 12자>`라서, 도우미 코드를 바꿔도 CLI 버전을 올리지 않아도 된다. 감시는 CLI 패키지의 `dist/guard`를 그대로 붙이므로 태그가 없고, 패키지에서 실행 비트를 지켜야 한다(`publishConfig.executableFiles`, `scripts/check-cli-pack.mjs`). 설계 5.11.
- 도우미는 평문을 쓰기 전에 `/work`나 `/app`이 tmpfs인지 스스로 확인하고, 아니면 `NOT_TMPFS`로 멈춘다(`packages/cli/src/helper/tmpfs.ts`). 시험은 `runHelper`의 인자로만 바꾼다. `helper/entry.ts`가 그 인자를 넘기게 하거나, 환경 변수·명령 인자·키 틀로 끄는 길을 만들지 않는다.
- `images/common/`이나 `images/dev-<언어>/`를 바꾸면 `packages/ext-ui/package.json`의 버전을 올린다. 기본 이미지 태그가 `sbuild-dev-<언어>:<sbuild-ui 버전>`이고, 같은 태그가 있으면 다시 빌드하지 않는다(`local-window.ts`). CI가 PR마다 기준과 비교한다(`scripts/check-ws-bump.mjs`). `master`의 버전이 아직 릴리스되지 않았어도 올린다. 두 폴더에는 Dockerfile과 그것이 복사하는 파일만 둔다. `images/dev-target/`의 덧층은 태그에 내용 해시가 있고(`OVERLAY_RECIPE`), `images/` 바로 아래의 검사 파일은 이미지에 들어가지 않으므로 올리지 않아도 된다. `packages/ext-ui/src`에서 이미지를 만드는 인자만 바꾸거나, 판을 고정하지 않은 내려받기의 내용이 바뀐 것은 검사가 잡지 못하므로 직접 올린다.
- 키 버퍼는 쓴 뒤 `zeroize`한다. 0으로 채운 키로는 암호화하지 않는다.
- 클론에 쓰는 곳은 `packages/ext-ui/src/repo-apply.ts`뿐이다(M7). 쓰는 항목은 암호화된 이름의 일반 파일과 폴더, `.sbtmp-` 임시 파일이다. 받는 형식(`isEncryptedName`)을 바꾸면 세션 끝 클론 검사(`packages/ext-ui/src/clone-check.ts`)도 바꾼다. 그 검사가 그 밖의 항목을 세션 중에 생긴 낯선 항목으로 본다. `runArgs`의 `/repo` 마운트에서 `readonly`를 빼지 않는다.
- 충돌 표시 쓰기는 엔진 큐를 거친다(`writeMergeResult`). 큐 밖에서 작업 공간이나 저장소에 쓰면 동기화와 엇갈려, 사용자 편집을 덮거나 충돌 사본을 만든다. 경로 정착과 "지우기"도 같은 큐의 `settlePath`로 한다.
- 개발 컨테이너의 실행 인자는 `runArgs` 하나로만 만든다. 환경 이미지를 검사하는 컨테이너(M13)의 인자는 `probeRunArgs`(`packages/ext-ui/src/target-image.ts`) 하나로만 만든다. `run-flags.json`은 `images/test-images.mjs`도 읽는다. 거기의 `--cap-drop ALL`, `no-new-privileges`, `--pids-limit`(`probeRunArgs`에도 있다)를 빼지 않는다. `--cap-add`를 바꾸면 `docs/extension.md` "컨테이너의 권한과 작업 수"의 표도 바꾼다.
- M13의 대상 환경(`dev.target`): 빌드 Dockerfile 원문, 빌드 출력, 대상 이름, `dir`·캐시 경로, 파서의 키 경로, 이미지의 `ENV` 값은 출력 창, 로그, 알림, `globalState`, 호스트 파일, 컨테이너 인자·라벨에 넣지 않는다. Dockerfile은 `docker build`의 표준입력으로만, 검사 경로는 검사 컨테이너의 표준입력으로만 넘긴다. 덧층은 확인한 환경 이미지 ID에 붙인 핀으로만 빌드하고(`buildOverlayImage`), 층 확인을 빼지 않으며, 덧층 이미지는 ID로 띄운다. 대상 경로의 tmpfs는 `runArgs`가 `planTargetTmpfs`로 다시 확인한다. 판단은 `packages/ext-ui/src/dev-target.ts`·`target-start.ts`·`target-image.ts`에 있다.
- 모든 컨테이너는 `--ulimit core=1`로 띄운다(개발 컨테이너는 `run-flags.json`, 환경 이미지 검사는 `probeRunArgs`, CLI는 `docker-args.ts`의 `common`). WSL은 VM 안의 코어 덤프를 호스트의 `%TEMP%\wsl-crashes`로 보내고, 커널은 이 파이프 덤프에 한도 0을 적용하지 않는다. 빼거나 0으로 바꾸지 않는다(M5-B2 실측, `docs/operations/plaintext-locations.md`). 컨테이너 안에서 그 한도를 바꾸지 못하게 하는 seccomp 프로필(`scripts/lib/seccomp.mjs`)도 빼지 않는다. 개발 컨테이너는 `runArgs`가, 환경 이미지 검사는 `probeRunArgs`가, CLI는 `common`이 붙인다.
- 대소문자를 가리지 않는 호스트에서는 `.git`의 다른 이름(`.GIT`, 8.3 이름 `GIT~1`)이 `/repo`를 거쳐 호스트 `.git`에 닿는다. M7부터 `/repo`가 읽기 전용이라 그 이름으로도 쓸 수 없지만, 다른 이름의 읽기 전용 마운트는 둘째 층으로 남긴다(M7 설계 5.9). 빼지 않는다. `.git` 마운트를 바꾸면 `dotGitAliases`의 마운트도 같이 바꾼다(`packages/ext-ui/src/container.ts`, M3-B 최종 검토에서 실측).
- M4의 호스트 git(상태, 객체, 해결 표시)은 `host-git.ts`로만 부른다. 막음과 `--no-optional-locks`(상태), 상태와 쓰기 앞에서 필터를 이름별로 끄는 것(`filtersOff`, CLI의 `cloneHead`도 같다)을 빼지 않는다. 작업 트리 파일의 내용을 읽는 호출을 더하면 거기에도 붙인다.
- 편집기가 신뢰하지 않은 폴더에서는 사용자가 시작하기 전에 그 폴더에서 git을 돌리지 않는다(`.git/config` 파일 하나만 바깥에서 `git config --file`로 읽는다). 로컬 창이 열릴 때의 판단은 `packages/ext-ui/src/open-detect.ts`에 있다.
- 컨테이너 확장은 Machine 설정과 상관없이 호스트의 git 설정을 복사하고 SSH·GPG 에이전트를 넘길 수 있다(Cursor는 프로필의 첫 세션). 막는 것은 연결 직후와 10초마다의 `HOST_FORWARD_CLEANUP_SCRIPT`이고, 남으면 세션을 끝낸다. 설정만 믿고 이 정리를 빼지 않는다.
- 파일 형식 v1, `normalizeRelPath`, 이름 암호화 규칙은 바꾸지 않는다. 바꾸면 기존 저장소를 열 수 없다. 새 형식 버전을 더하고 기존 골든 벡터 시험이 그대로 통과해야 한다. 암호는 Node 내장 `crypto`만 쓴다.
- git 객체 복호화의 AAD도 머리말과 평문 경로다(`readGitObject`). 같은 바이트도 다른 경로로는 풀리지 않는다(`TAMPERED`). 경로 없이 푸는 길을 만들지 않는다.
- 이름 바꿈 짝(M10)도 blob마다 그 트리의 자기 경로로만 푼다. 짝의 다른 경로로 풀어 보지 않는다. 짝짓기가 호스트에 보내는 읽기의 순서는 평문에 기대지 않는다(호스트 상태의 순서, `packages/ext-workspace/src/change-pairs.ts`).
- 마이그레이션(`packages/server/src/db/migrations/`)은 고치지 않고 더 큰 번호의 파일을 더한다. 기동할 때 파일 이름 순서로 적용된다.
- 동시성 제어는 트랜잭션 범위 advisory lock(`pg_advisory_xact_lock`)과 행 잠금만 쓴다. 트랜잭션 모드 풀러 뒤에서도 동작해야 하기 때문이다. 잠금 순서는 각 서비스의 `Lock order` 주석과 M1.1·M2-A 계획에 있고, 지금까지의 계획은 새 advisory lock 키를 금했다.
- 라우트는 zod로 검증한 뒤에만 쿼리한다. 키를 담은 응답에는 `cache-control: no-store`를 붙인다. 거부된 요청도 감사 기록에 남기고 그 경로를 시험한다. 일부러 남기지 않는 거부는 `docs/server.md` "관리자 API"의 목록뿐이다.
- 특정 호스팅의 고유 기능(Supabase Auth 등)과 Microsoft 전용 확장(Pylance 등, Cursor에서 쓸 수 없다)에 기대지 않는다.

## 시험

- Vitest, 패키지마다 `test/**/*.test.ts`. DB는 흉내 내지 않고 실제 PostgreSQL을 쓴다. 성공 경로와 함께 권한 없음, 만료, 재사용, 변조, 동시 요청 같은 거부 경로를 시험한다.
- `vscode`를 import하는 모듈(`from 'vscode'`로 찾는다)은 시험에서 불러올 수 없으므로 연결 코드만 둔다. 판단 로직은 `vscode` 없는 모듈로 빼서 시험하고, 에디터 연결은 e2e 하네스로 실측한다.

## 작업 방식

- 설계(`docs/superpowers/specs/`) → 계획(`docs/superpowers/plans/`, 작업마다 실패하는 시험부터) → 작업 하나에 PR 하나 → 실측 보고서 순서다.
- 설계 문서의 **[결정]**과 "요청자 결정 Dn"은 요청자가 정한 것이다. 바꿔야 하면 먼저 묻는다. **[설계자 판단]**과 **[구현자 재량]**은 근거를 적고 바꿀 수 있다. 구현이 설계와 달라지면 해당 절에 `**[M2-Bn 구현]**` 같은 문단으로 적는다.
- 브랜치는 최신 `origin/master`에서 `<type>/<짧은 설명>`으로 만들고, 계획의 작업은 `feat/<마일스톤>-t<N>-<slug>`로 한다. `master`는 보호돼 있다. 원격 브랜치는 PR을 병합할 때 지운다(2026-12-17 요청자 결정). 병합하지 않고 닫은 PR의 브랜치도 지운다. 순서는 아래 병합 명령이다.
- 커밋과 PR 제목은 Conventional Commits에 범위를 붙인다(`feat(server): …`). 범위는 패키지 폴더 이름이나 `plan`, `report`, `e2e`, `scripts`, `images`이고, 요약은 이력처럼 한국어로 쓴다.
- 리뷰를 요청하기 전(draft를 풀기 전)에 타입 검사, 빌드, 시험을 실제로 돌리고 그 숫자를 PR 본문에 적는다. 돌리지 못한 검사는 그렇다고 적는다.
- PowerShell에서는 `gh`의 PR 본문과 댓글을 `--body-file`로 넘긴다(따옴표 문제). 병합은 `gh pr merge <N> --merge`. 그다음 그 브랜치를 기준(base)으로 한 열린 PR을 모두 병합한 PR의 기준으로 바꾸고(`gh pr edit <M> --base <N의 baseRefName>`), `git push origin --delete <브랜치>`로 원격 브랜치를 지운 뒤 로컬 worktree와 브랜치를 지운다. 기준 브랜치가 지워진 열린 PR은 GitHub가 닫는다(병합된 PR의 머리 브랜치일 때만 기준을 대신 바꿔 준다). 닫은 PR의 브랜치를 지울 때도 그 브랜치를 기준으로 한 열린 PR의 기준을 먼저 닫은 PR의 기준으로 바꾼다. `--delete-branch`는 쓰지 않는다. gh가 로컬 브랜치를 먼저 지우다 worktree 때문에 실패하면 원격 브랜치가 남는다.
- 동작을 바꾸면 같은 PR에서 `docs/`와 `.env.example`을 고친다. 루트 문서(README, CONTRIBUTING, SECURITY)는 영어 원문과 `*.ko.md`를 함께 고친다. 설계·운영 문서와 사용자에게 보이는 문구는 한국어이고, 코드·식별자·주석은 영어다.
- 릴리스를 게시하기 전에 고정한 판(베이스 이미지, 도구, seccomp 기본 프로필)을 점검한다(`docs/operations/image-updates.md`). 게시의 조건과 순서는 `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md` 10.1이다.
- 임시 스크립트와 측정 산출물은 커밋하지 않는다(`.env`, `secrets/`, `dist/`, `*.vsix`는 이미 무시된다).

## 병렬 작업

로컬 세션과 Cursor 클라우드 에이전트가 같은 저장소에서 동시에 PR을 연다. 서로의 작업이 보이지 않으면 같은 작업을 두 번 하게 된다(M2-B3 Task 6, `docs/superpowers/reports/2026-11-09-m2b3-e2e.md` 머리말).

- 시작하기 전에 `git fetch origin`으로 `origin/master`를 받고, 열린 PR(`gh pr list`)과 원격 브랜치에 같은 작업이 있는지 본다. 있으면 시작하지 않고 요청자에게 묻는다.
- 작업을 시작하면 첫 커밋을 바로 push하고 draft PR을 연다. 제목은 위의 커밋 형식을 따르고 마일스톤과 작업 번호를 넣는다(예: `feat(e2e): M2-B3 Task 6 실측 하네스`). draft는 다른 에이전트에게 보이게 하려는 것이고, 검사 숫자는 리뷰를 요청하기 전에 채운다. 실측 보고서도 측정한 날 push한다.
- 계획 문서가 `master`에 없는 마일스톤 작업은 시작하지 않는다. 계획부터 쓰고 병합한다.
- 악용할 수 있는 결함의 수정은 예외다(2026-12-27 요청자 결정). 저장소가 공개라서, 로컬에서 시험과 검토까지 마친 뒤 완성된 PR로 올리고 되도록 같은 날 병합한다. 그 전에는 결함의 내용을 PR, 이슈, 커밋, 보고서에 쓰지 않는다. 그런 작업의 계획도 병합할 때까지 저장소에 두지 않는다.

## 환경

- 주 개발 환경은 Windows + Docker Desktop(WSL2) + PowerShell이다.
- 루트의 `.env`와 `secrets/`는 로컬 서버나 e2e(`node scripts/e2e/onprem.mjs up`)가 만든 것이다. 읽어서 출력하거나 지우지 않는다. e2e가 만든 것은 `onprem.mjs down`이 지운다.
- e2e 에디터는 격리 프로필(`--user-data-dir`, `--extensions-dir`)로만 띄운다. 사용자 프로필을 건드리지 않는다.
  - 편집기가 컨테이너에 처음 붙을 때 Git for Windows의 GnuPG(`gpg-agent`, `keyboxd`)가 뜰 수 있다. 이것이 격리 프로필의 확장 호스트 로그를 잡고 있으면 `m3b.mjs cleanup`이 멈춘다. Cursor에서는 EBUSY였고(M4, M5-B1 실측), VS Code에서는 300초를 넘겼다(M5-B1 실측). 측정 전에 없던 프로세스면 `gpgconf --kill all`로 끄고, 전부터 돌던 것이면 끄지 말고 요청자에게 알린다.
  - 설정과 훅을 심은 클론(M4 E6의 `plantHost`)을 로컬 창으로 열면 편집기 자체의 git이 심은 필터를 부른다. 심기부터 걷기까지는 한 컨테이너 세션 안에서 하고, 멈췄으면 `scripts/e2e/README.md` "M4 비교·병합 실측"대로 걷는다.
  - VS Code는 제품이 받는 하한(1.144, `packages/ext-ui/src/editor-support.ts`) 이상으로 잰다(M4는 1.149.0). 1.128–1.143에서는 편집 시작이 `editorTooOld`로 멈추고, 1.128 미만에는 확장이 설치되지 않는다(`engines.vscode`). M4 실측의 1.120에서는 `WS.start`가 `nameKey must be 32 bytes`로 실패했다. Dev Containers 0.486.0의 연결 경고 모달은 `m3b.mjs prepare`가 프로필에 답을 넣어 막는다.
- 호스트 클론의 파일 이름은 암호화돼 있다. 평문 경로로 쓴 git pathspec은 맞지 않는다.
