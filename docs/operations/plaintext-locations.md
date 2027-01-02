# 호스트에 평문이 남을 수 있는 위치

설계 9장이 수용한 예외의 실측 위치다. 원 측정은 [스파이크 보고서](../superpowers/spikes/2026-10-28-m2-editor-spike.md)의 "수용 예외 위치 목록"이다. 검색 도구는 개발 빌드 하네스의 `secretScan`(`packages/ext-ui/src/dev-scan.ts`)이다. 표식 문자열은 도구에 들어 있지 않고, 측정할 때 값을 넘긴다.

11장 9번의 재실측은 M2-B4 최종 실측([보고서](../superpowers/reports/2026-11-10-m2b4-e2e.md)의 F5·F8)이다. 새로 수용할 위치는 나오지 않았다. 판정 전이던 후보는 아래 "M2-B4 판정"에 있다.

이 문서의 위치는 Windows에서 쟀다(서버와 배포의 Linux 항목은 그 행에 적었다). macOS와 Linux에서 편집할 때 남는 위치는 재지 않았다.

## 수용된 위치

| 위치 (Windows 기본 설치) | 들어가는 평문 | 만든 주체 | 근거 (설계 9장) |
|---|---|---|---|
| `%APPDATA%\Cursor\User\globalStorage\state.vscdb`, `state.vscdb-wal` — `cursorDiskKV`의 `agentKv:blob:*`, `composerData:*`, `composerConvHeaders:*`, `bubbleId:*`, 테이블 `composerHeaders` | AI가 읽은 파일 내용, 파일 이름 | Cursor AI 채팅 | AI 채팅 |
| `%APPDATA%\Cursor\User\workspaceStorage\<hash>\state.vscdb`, `-wal` — `history.entries`, `workbench.explorer.treeViewState`, `memento/workbench.parts.editor`, `memento/workbench.editors.files.textFileEditor`, `memento/workbench.view.search`, `workbench.search.history` | 파일 이름, 검색어 | Cursor 자체 | 에디터 자체 기록 |
| `%APPDATA%\Cursor\logs\<세션>\window<N>\exthost\anysphere.cursor-always-local\Filesync.log` | 파일 이름 | Cursor 파일 동기화(색인) | 코드베이스 색인 |
| `%APPDATA%\Code\User\workspaceStorage\<hash>\state.vscdb` | 파일 이름, 검색어. 스파이크 절차에서는 0건 | VS Code 자체 | 에디터 자체 기록 |
| Cursor 서버로의 전송(AI, 색인) | 내용, 이름 | Cursor | AI, 색인 업로드. 네트워크 내용은 실측하지 않음 |
| Cursor 충돌 CodeLens "Resolve with AI"를 눌렀을 때의 전송(M4) | 충돌 구역의 내용 | Cursor AI | Cursor의 AI 기능이다. 누르면 충돌 구역의 평문이 Cursor 서버로 갈 수 있다. AI 활용 허용 결정(1단계 설계 1.1) 범위로 받아들인다. M4 실측(2026-12-06)에서 Cursor 3.31.15 컨테이너 창의 충돌 파일에 붙는 것을 봤고, 누르지 않았다. 네트워크 내용은 실측하지 않음. VS Code 1.149.0의 충돌 CodeLens에는 AI 항목이 없었다 |
| `%APPDATA%\Cursor\User\workspaceStorage\<hash>\state.vscdb` — `debug.breakpoint`, `debug.functionbreakpoint`, `debug.watchexpressions` | 중단점의 조건식과 로그포인트 문구, 함수 중단점 이름, 조사식 | Cursor 자체(디버그) | 에디터 자체 기록(M3-B D5). 실측 B3: 디버그 canary가 이 세 키에서만 나왔다(세 언어). 디버그 콘솔 입력은 0건(하네스가 어댑터로 넣는다) |
| `%APPDATA%\Cursor\User\workspaceStorage\<hash>\testResults\<id>.json` | 시험 이름, 실패 문구 | Cursor 자체(시험 화면의 실행 기록) | 에디터 자체 기록(M3-B D5). 실측 B3: 시험 canary가 여기서만 나왔다 |
| `%APPDATA%\Code\User\workspaceStorage\<hash>\state.vscdb`, `state.vscdb.backup` — `debug.breakpoint`, `debug.functionbreakpoint`, `debug.watchexpressions` | 중단점의 조건식과 로그포인트 문구, 함수 중단점 이름, 조사식 | VS Code 자체(디버그) | 에디터 자체 기록(M3-B D5). M5-B1 실측 B3(VS Code 1.150.0, 최종 회차): 디버그 canary가 상태 DB와 그 백업에서만 나왔다(각 4건). 값이 든 키는 Cursor와 같은 셋이다 |
| `%APPDATA%\Code\User\workspaceStorage\<hash>\testResults\<id>.json` | 시험 이름, 실패 문구 | VS Code 자체(시험 화면의 실행 기록) | 에디터 자체 기록(M3-B D5). M5-B1 실측 B3(VS Code 1.150.0): 시험 canary가 여기서만 나왔다 |
| `%APPDATA%\Cursor\User\workspaceStorage\<hash>\state.vscdb-wal`(VS Code는 같은 자리의 `Code\…\state.vscdb`) — 소스 제어 메시지 칸(M11) | 컨테이너 창의 커밋 메시지 칸에 쓴 글(쓰다 버린 초안 포함) | 편집기 자체(소스 제어 입력 칸) | M11 설계 4장 가. 스파이크 S2(Cursor 3.31.15, VS Code 1.150.0): 칸의 canary는 작업 공간 상태 DB에만 남았다. 칸을 비운 뒤에도, 편집을 끝낸 뒤에도 남았다(Cursor `-wal` 8건, VS Code `state.vscdb` 2건). 전역 상태, 로그, `Backups`, AppData, LocalAppData, `%TEMP%`, 클론에는 없었다. 커밋한 메시지는 git 기록, `.git/COMMIT_EDITMSG`, reflog에 남는다(사용자가 git에 쓴 것, M4 L1). M11 실측 C10(2026-12-17, Cursor 3.31.15·VS Code 1.150.0): 컨테이너 창에서 커밋한 메시지의 canary는 git 밖(프로필의 로그·전역 상태·작업 공간 상태·`Backups`, AppData, LocalAppData, `%TEMP%`, 확장 볼륨)에서 0건이고, 클론의 git에 있었다. 호스트는 메시지를 표준 입력으로 넘기고(`commit -F -`) 로그와 알림에 넣지 않는다 |
| `sbuild test`의 출력 폴더(기본 `<클론 폴더>-sbuild-out`)의 `<UTC>-<8 hex>.reports\` (M12) | `test.reports`로 고른 시험 리포트의 바이트(실패 문구, 스택 추적, 커버리지에 든 소스 일부 포함)와 그 상대 경로 이름. POSIX 호스트에서는 CLI를 돌린 사용자 소유의 `0700`·`0600` | `sbuild test`(사용자가 고른 리포트) | 요청자 승인(2026-12-17, M12 설계 5.8·10장). 사용자가 지울 때까지 쌓인다. 거름과 한계는 아래 "M12 시험 리포트" |
| 같은 출력 폴더의 `<UTC>-<8 hex>.reports.partial\` (M12) | 위의 일부 | `sbuild test`가 두 번째 Ctrl+C나 CLI의 죽음으로 정리하지 못한 꺼내기 | 위와 같다. 다음 `sbuild test`가 10분 지난 것을 지운다 |
| 봉인 파일을 systemd로 돌리는 서버의 저널(`/var/log/journal`, M14) | 앱이 화면에 쓴 출력. 스택 추적에 섞인 소스 일부가 들어갈 수 있다 | 앱과 systemd | 요청자 승인(2026-12-26, M14 설계 D5). 끄는 법은 [`deploy-run.md`](deploy-run.md) "앱의 출력은 저널에 남는다". CLI는 저널에 비밀, 자격 증명 파일의 경로, 키를 쓰지 않는다. CLI가 쓰는 것은 고정 문구, 개수, 그리고 봉인 파일을 만든 때와 소스의 커밋 ID(앞 12자), 변경 여부, 키 판이다. 선택지로 준 환경 변수 파일이나 볼륨 경로가 틀리면 그 경로도 쓴다. 대상 이름은 쓰지 않는다 |
| 내용이 있는 제목 없는 편집기를 연 채 강제 종료한 `Backups` | 그 편집기의 내용 | 에디터 hot exit | 요청자가 남은 위험으로 수용(2026-11-04). M2-B2 실측 N7c에서 Cursor 1건. `files.hotExit`는 애플리케이션 범위라 컨테이너 설정으로 끌 수 없다 |

M2-B4 F5(Cursor)에서 위 작업 공간 `state.vscdb`는 정상 종료 뒤에만 나왔다. 강제 종료 직후에는 에디터가 상태를 아직 쓰지 않아 0건이었다. VS Code는 M2-B4에서 다시 재지 못했다(메모리 부족, 보고서 "VS Code").

## 예외가 아니어서 막아야 하는 위치

`%APPDATA%\{Cursor,Code}\Backups\<hash>\vscode-remote\-<id>`의 hot exit 백업. 저장한 파일의 편집은 자동 저장으로 막는다. 확장은 사용자가 자동 저장을 끄거나 지연을 늘리면 경고한다. 제목 없는 편집기는 위 표의 수용된 남은 위험이다.

### 터미널 출력과 명령 기록 (M3-B)

편집기의 기본 설정에서는 컨테이너 창의 터미널이 두 곳에 남는다(M3-B 스파이크 S6). `%APPDATA%\{Cursor,Code}\User\workspaceStorage\<hash>\state.vscdb`의 `terminal.integrated.bufferState`에는 화면에 나온 출력(소스 줄, 컴파일 오류, 시험 실패가 들 수 있다)이, `%APPDATA%\{Cursor,Code}\User\globalStorage\state.vscdb`의 `terminal.history.entries.commands`에는 친 명령이 남는다. 같은 파일의 `terminal.history.entries.dirs`에는 터미널이 있던 폴더의 경로가 남는다(두 편집기의 코드로 확인했고 실측하지 않았다. 아래의 명령 기록 설정이 함께 끈다).

- 컨테이너 Machine 설정 `terminal.integrated.enablePersistentSessions: false`, `terminal.integrated.persistentSessionReviveProcess: "never"`, `terminal.integrated.shellIntegration.history: 0`으로 끈다. S6에서 셋을 넣자 0건이었다.
- 프로젝트의 `.vscode/settings.json`이 같은 키를 켜면 그 값이 앞선다. 확장이 알리지만 막지 않으므로, 고치지 않으면 그 프로젝트를 편집하는 PC마다 남는다. 세션이 끝나도 지워지지 않는다. 팀은 그 파일에 이 키를 두지 않는다(`docs/extension.md` "컨테이너 안 편집기 설정").
- `enablePersistentSessions`만 켜도 편집기 영역에 연 터미널의 제목이 작업 공간 `state.vscdb`에 남을 수 있다(편집기 번들을 읽은 것이고 실측하지 않았다).

### 편집기 컨테이너에 복사되던 호스트 git 설정 (M3-B)

Cursor의 컨테이너 확장은 연결할 때마다 호스트의 git 설정(이메일 주소 포함)을 컨테이너의 `/root/.gitconfig`에, SSH known_hosts를 `/root/.ssh/known_hosts`에 복사했다(M3-B 스파이크 S5). 호스트 설정이 `~/.config/git/config`이면 `/root/.config/git/config`로 복사된다. 이메일 주소는 컨테이너 파일로 넘기지 않는 값이다(AGENTS.md).

- 컨테이너 Machine 설정 `dev.containers.copyGitConfig: false`로 복사를 끈다. 호스트 SSH·GPG 에이전트 전달도 `dev.containers.enableSSHAgentForwarding: false`, `dev.containers.enableGPGAgentForwarding: false`로 끈다.
- 이 설정만으로는 막지 못한다(M3-B 최종 검토에서 실측). Cursor는 프로필의 첫 세션에서 설정을 늦게 읽어 git 설정을 복사하고 Windows OpenSSH 에이전트를 넘겼다. VS Code의 Dev Containers는 GPG 에이전트를 넘기고 git 자격 증명 도우미와 호스트 통로(`REMOTE_CONTAINERS_IPC`)를 남겼다.
- 그래서 컨테이너 창이 연결 직후, 다른 준비보다 먼저, 그리고 세션 내내 10초마다 지운다(`packages/ext-ui/src/container.ts`의 `HOST_FORWARD_CLEANUP_SCRIPT`). 복사된 설정, 넘겨진 에이전트 소켓, 도우미, Docker 자격 증명 설정이 대상이다. 남은 것이 있으면 세션을 끝낸다(`host_forwarding`). 정리가 돌지 못하거나 VS Code에서 감시 프로세스의 상태 줄을 읽지 못하면 연결 직후에는 바로, 10초 검사에서는 연속 3번이면 끝낸다(`forwarding_unchecked`).
- 남지 않는지는 실측 B6(`b6-no-gitconfig`, `b6-no-git-email`, `b6-no-host-forwarding`, 첫 세션 포함)에서 잰다.
- **VS Code 1.149.0 이상(M5-A 실측 "발견 1").** 에이전트 호스트가 설정과 상관없이 `/tmp/vscode-ah-fwd-*`에 인증 없는 git 자격 증명 통로(`git.sock`)와 SSH 에이전트 소켓을 연다. M5-A 실측 때의 정리는 `git.sock`을 지우지 못했다. 이제 컨테이너의 감시 프로세스(`images/common/sbuild-watch`)가 0.2초마다 에이전트 호스트를 끝내고 `/tmp/vscode-ah-*`와 `/root/.gnupg/S.*`를 지운다(작업 수 한도에 닿은 동안은 지우지 못하고 통로를 상태 줄에만 적는다. `docs/extension.md` "컨테이너의 권한과 작업 수"). 위 정리도 10초마다 같은 것을 지운다. 그래도 통로 폴더가 한 번이라도 보이면 세션을 끝낸다. 생긴 뒤 세션이 끝나기 전에 맺은 연결은 막지 못한다(`docs/extension.md` "컨테이너 안 편집기 설정"). 에이전트 호스트 전달 막기 실측(`docs/superpowers/reports/2026-12-12-agent-host-forwarding-e2e.md`)을 거쳐 그 판의 편집 거부를 걷었다(`docs/extension.md` "편집기 버전").

### 컨테이너 프로세스의 충돌 덤프 (WSL, M5-B2)

WSL은 VM의 `kernel.core_pattern`을 `|/wsl-capture-crash %t %E %p %s`로 둔다. 이 VM은 Docker Desktop의 컨테이너도 돌린다. 그래서 컨테이너 안 프로세스(언어 서버, 디버거, 사용자의 앱, 편집기 서버, 봉인 빌드의 컴파일러, CLI 도우미)가 비정상 종료하면 그 메모리 전체가 `%TEMP%\wsl-crashes\wsl-crash-<시각>-<PID>-<실행 파일 경로>-<신호>.dmp`로 남는다. 메모리에는 평문 소스, 디버그 값, 도우미의 키가 있을 수 있다. 파일 이름에도 실행 파일의 컨테이너 안 경로가 든다. 수용된 위치가 아니라 막아야 하는 결함이다.

- M5-B2 실측에서 `lldb-dap` 19(C/C++의 디버그 어댑터. `sbuild-ui` 0.2.7부터 Rust도 쓴다)가 디버그가 끝날 때 자주 비정상 종료해 덤프 9개(M5-A 스파이크 포함, 각 112–116 MB)가 생겼다. 그 가운데 하나에서 디버그 canary가 42건 나왔다([M5-B2 보고서](../superpowers/reports/2026-12-13-m5b2-e2e.md) 발견 7).
- 컨테이너의 기본 한도(`ulimit -c` 0)로는 막지 못한다. 커널은 파이프로 보내는 덤프에 한도 0을 쓰지 않는다. 한도가 정확히 1이면 덤프를 버린다(재귀 충돌을 막는 장치). 파일로 쓰는 `core_pattern`(일반 Linux)에서도 1은 최소 크기보다 작아 덤프가 생기지 않는다.
- 그래서 모든 컨테이너를 `--ulimit core=1`(soft와 hard 모두 1)로 띄운다. 개발 컨테이너는 `run-flags.json`, 환경 이미지를 검사하는 컨테이너는 `packages/ext-ui/src/target-image.ts`의 `probeRunArgs`, 봉인 빌드·실행의 도우미·빌드·앱 컨테이너는 `packages/cli/src/docker-args.ts`의 `common`이다. `docker exec`로 뜬 편집기 서버와 언어 서버도 이 한도를 받는다. 컨테이너에 `CAP_SYS_RESOURCE`가 없어 안의 프로세스가 한도를 1보다 올릴 수 없다. 개발 컨테이너가 갖는 권한은 `docs/extension.md` "컨테이너의 권한과 작업 수"에 있다.
- 검사: `images/test-images.mjs` 11번(한도 바꾸기 거부: soft 한도 내리기, PID 1의 `prlimit`, 상위 비트를 채운 원시 호출. 다른 자원 바꾸기는 성공. 그 뒤 PID 1과 `docker exec` 셸의 한도, 한도를 내리려다 SIGABRT로 끝난 셸의 덤프 없음, WSL이면 `%TEMP%\wsl-crashes`에 새 파일 없음), CLI의 실제 Docker 시험(빌드·앱 컨테이너의 한도와 한도 내리기 거부), 실측 B3의 `wsl-crashes` 대상(측정 시작 뒤 새 파일이 하나라도 있으면 실패. 읽지 못한 파일도 센다).
- **한도 바꾸기 막음(seccomp):** 한도 1만으로는 안의 프로세스가 권한 없이 자기 soft 한도를 0으로 내릴 수 있었다. 그러면 그 프로세스와 자식의 덤프가 다시 호스트로 갔다. `setrlimit(RLIMIT_CORE, 0)`은 흔히 "덤프를 끄는" 호출이라 일부러가 아니어도 생길 수 있다.
  - 그래서 모든 컨테이너를 seccomp 프로필로 띄운다. `scripts/lib/seccomp.mjs`가 만들고, 확장은 `resources/seccomp.json`, CLI는 `dist/seccomp.json`으로 묶는다. Docker 기본 프로필에서 `RLIMIT_CORE`를 바꾸는 `setrlimit`·`prlimit64`만 `EPERM`으로 거부한다. 한도 읽기와 다른 자원은 그대로다.
  - 커널은 `resource`의 하위 32비트만 쓴다. 그래서 규칙도 하위 32비트로 비교한다. 상위 비트를 채운 값으로는 지나가지 못한다(seccomp 계획 PR #201의 Cursor Security Agent 검토, 실측).
  - 실측(2026-12-14, [seccomp 실측 보고서](../superpowers/reports/2026-12-14-seccomp-e2e.md)):
    - 실제 편집 세션의 컨테이너에서 호스트가 `docker exec`로 부른 `ulimit -S -c 0`과 `-H -c 0`이 모두 `Operation not permitted`였다.
    - 봉인 빌드·실행 일곱 대상은 모두 통과했다. 편집기는 첫 시도의 열 회차가 이전 보고서와 같은 결과를 냈다. Cursor·C# 한 회차는 컨테이너 안 확장 호스트가 멈춰 세션을 잃었고, 다시 돌린 회차는 M5-B4와 같았다(보고서 발견 1. 프로필 때문이 아니라고 판단).
    - 측정 중 `lldb-dap` 19가 디버그 끝에 실제로 비정상 종료했다. 커널은 그 덤프를 버렸고(한도 1), `%TEMP%\wsl-crashes`의 새 파일은 0개였다.
- **프로필과 Docker 엔진 판:** 사용자 프로필은 Docker 기본 프로필에 더해지지 않고 그것을 대신한다. 그래서 기본 프로필의 사본(`scripts/lib/seccomp/moby-default.json`, Docker Engine 29.10.1)에서 만든다. 엔진과 판이 어긋나는 방향은 둘이다.
  - 엔진이 더 새것: 새 기본 프로필이 새로 허용한 호출은 이 프로필에서 `EPERM`이다. 새로 막은 호출은 이 프로필에서 그대로 허용된다. 그래도 29.10.1의 기본 프로필보다 넓어지지는 않는다.
  - 엔진이 더 오래된 것: 엔진은 모르는 호출 이름을 건너뛴다(29.10.1에서 잼).
  - 언제: 릴리스를 게시하기 전마다 최신 안정 엔진 태그의 기본 프로필과 견준다([image-updates.md](image-updates.md) "릴리스 전 판 점검").
  - 갱신 절차: 새 엔진 태그의 `vendor/github.com/moby/profiles/seccomp/default.json`으로 사본을 바꾸고, 같은 PR에서 `scripts/lib/seccomp.mjs`의 `UPSTREAM`(태그, 모듈 판, sha256)을 바꾼다. 사본의 모양이 생성기가 기대한 것과 다르면 생성기가 멈춘다. 그 뒤 `pnpm images:test`와 편집기 실측을 다시 한다.
- **사용자가 고를 수 있는 것:** `%USERPROFILE%\.wslconfig`의 `[wsl2]`에 `maxCrashDumpCount=-1`을 두고 `wsl --shutdown`하면 WSL이 덤프를 모으지 않는다(WSL 이슈 #12147. 0은 끄지 않는다). WSL VM 전체(Docker Desktop과 다른 배포판)에 걸리는 사용자 설정이라 제품이 바꾸지 않는다.
- **릴리스:** `--ulimit core=1`은 첫 릴리스 `v0.2.5`부터, 한도 바꾸기 막음(seccomp)은 `v0.2.6`부터 들어 있다. `v0.2.6` 전의 판으로 컨테이너를 쓴 PC에는 덤프가 남아 있을 수 있다. 소스와 키가 들었을 수 있으므로, 업그레이드한 뒤 `%TEMP%\wsl-crashes`에서 그 전에 생긴 `wsl-crash-*.dmp`를 지운다.

## M2-B4 판정

M2-B1 실측 M8에서 평문 경로가 보였던 후보와, M2-B2에서 본 컨테이너 안 연결이다. M2-B4 F5의 절차로 다시 봤다. 절차는 열기, 편집, 저장, 전역 검색, 빠른 열기, 강제 종료와 정상 종료다.

| 후보 | M2-B4 결과 | 판정 |
|---|---|---|
| Cursor 프로필의 `renderer.log` | 프로필 전체 검색에서 canary 0건 | 이 절차에서는 평문이 남지 않았다. 에디터 로그에 평문 경로가 남는 경우가 다시 보이면 9장의 "에디터 자체가 호스트에 남기는 기록"(수용된 예외)으로 본다. **[설계자 판단]** |
| Cursor 프로필의 `cursor-sentry-events.log` | 같은 검색에서 0건 | 이 절차에서는 평문이 남지 않았다. 이 기록은 오류 보고로 서버에 보내질 수 있다(전송은 측정하지 않음). 그래서 평문 경로가 다시 보이면 수용 여부를 요청자에게 묻는다 |
| 창 제목의 평문 파일 이름 | 화면에 보인다. `%APPDATA%` 검색(최근 항목·점프 목록 포함)에서 0건 | 화면 표시다(9장의 "에디터 화면"). 호스트에 남는 위치가 아니다 |
| Cursor 컨테이너 안의 git 바깥 연결(M2-B2 관찰) | 편집 중 컨테이너의 `git` 프로세스 0 | M2-B2에서는 사용자 홈 `~\.cursor`의 플러그인 설정에서 온 것으로 보이는 `git fetch`가 있었다. 사용자 플러그인과 MCP는 격리 프로필도 읽고 컨테이너 안에서 돌 수 있다. 9장의 "다른 확장"(수용된 예외)에 든다. 운영자는 팀의 Cursor 플러그인 설정을 관리한다 |

## M3-A 봉인 빌드와 실행: Docker 쪽에 남는 것

`sbuild build`와 `sbuild run`(`docs/cli.md`)은 소스와 결과물의 평문을 tmpfs 볼륨에만 둔다. 마지막 컨테이너가 떼면 내용이 사라진다(설계 S1). 호스트 디스크에는 암호문 클론과 봉인 파일만 남는다. Docker 쪽에 남는 것은 아래와 같다. 실측은 [M3-A 보고서](../superpowers/reports/2026-11-28-m3a-e2e.md)다. 근거 열의 L은 M3-A 설계(`docs/superpowers/specs/2026-11-27-m3a-sealed-build-run-design.md`) 9장의 한계 번호다.

| 위치 | 들어가는 것 | 근거 |
|---|---|---|
| 환경 이미지 `sbuild-env-<프로젝트 8자>:<Dockerfile 해시 12자>`의 설정과 기록(`docker image history`) | 빌드·실행 Dockerfile의 명령(`ENV` 등) | L4. Dockerfile에는 환경만 둔다 |
| BuildKit 빌드 기록(`docker buildx history`, Docker Desktop의 Builds) | 출처(provenance) 첨부의 `runDetails.metadata.buildkit_metadata.source.infos[].data`에 Dockerfile 전문(base64). 라벨에 프로젝트 ID | L4. 지우려면 라벨로 골라 `docker buildx history rm <ref>`. `--all`은 다른 프로젝트의 기록도 지운다. `docker buildx history ls`는 최근 50개만 보인다. 지운 뒤 다시 보면 그 앞의 기록이 나오지만, 지우지 않는 기록이 50개를 채우면 그보다 오래된 것은 보이지 않는다 |
| 캐시 볼륨 `sbuild-cache-<프로젝트 8자>-<경로 해시 12자>` | 빌드가 내려받은 의존성 | L5. 컴파일 캐시를 두면 파생물이 남는다. 그 프로젝트의 모든 빌드와 시험이 함께 쓴다. 지우는 법은 [`docs/cli.md`](../cli.md) "빌드·실행 컨테이너의 규칙" |
| 도는 동안의 빌드·앱 컨테이너 설정(`docker inspect`). Docker를 쓸 수 있는 계정이 본다 | 대상의 명령과 작업 폴더(`/work/src/<dir>`), `caches`·`writable` 경로, 봉인 파일의 `run.env`, `-e`·`--env-file`로 준 값 | 설계 5.6, L13. 컨테이너는 `--rm`이라 끝나면 함께 지워진다 |
| 도는 동안의 프로세스 목록(`ps`, Linux의 `/proc/<PID>/cmdline`). Linux(`hidepid` 없이)와 macOS에서는 그 기계의 모든 계정이 본다 | `sbuild`의 인자: 대상 이름, 봉인 파일과 출력 폴더의 경로, `-e` 값. docker 명령의 인자: 빌드·시험의 작업 폴더(`/work/src/<dir>`)와 명령, `caches`·`writable` 경로, 앱의 명령과 `--` 뒤의 인자, `-e` 값. Docker Engine이 그 기계에서 바로 도는 Linux에서는 컨테이너 안 프로세스의 인자(컴파일러에 준 파일 이름 등)도 | 설계 5.6, 5.8. `run.env`와 `--env-file`의 값은 여기에 없다. docker의 파일 형식이 담지 못하는 값과 Windows만 예외다(`docs/cli.md` "앱에 비밀 넘기기") |
| `/dev/shm`(만들지 못하면 임시 폴더)의 이름 없는 파일(Linux, macOS) | 봉인 파일의 `run.env`, `--env-file`로 준 값 | 앱을 띄운 docker 명령이 열고 있는 동안만 있다. 이름을 지운 뒤에 쓰므로 CLI가 강제로 죽어도 남는 것은 빈 폴더 `sbuild-env-*`뿐이다. 같은 계정과 root는 `/proc/<PID>/fd`로 읽을 수 있다. 임시 폴더가 디스크에 있으면(macOS) 그 디스크를 거친다 |
| CLI가 죽은 뒤 남은 볼륨 객체 | 이름과 라벨뿐이다. 내용은 마지막 컨테이너와 함께 사라졌다 | 다음 실행이 10분 지난 것을 지운다(`docs/cli.md` "정리") |

- 빌드·시험·앱 컨테이너가 쓸 수 있는 디스크 볼륨은 대상의 `build.caches`와 `sbuild run -v`로 붙인 것뿐이다. 이미지가 선언한 볼륨(`VOLUME`)은 Docker가 디스크에 만들므로, 컨테이너가 그 경로를 붙이지 않으면 CLI가 띄우지 않는다. 이미지의 `HEALTHCHECK` 출력은 Docker가 컨테이너 상태에 적어 두므로 돌리지 않는다(`docs/cli.md` "빌드·실행 컨테이너의 규칙").
  - 이 확인이 없던 판에서 `VOLUME`을 선언한 이미지를 썼으면 그 경로는 이름 없는 Docker 볼륨이었다. 볼륨은 컨테이너와 함께 지워지지만(`--rm`), Docker 엔진이 먼저 죽었으면 남아 있을 수 있다. `io.sbuild` 라벨이 없어 CLI의 정리는 그것을 고르지 않는다. `docker volume ls --filter dangling=true`로 이름이 64자 16진수인 볼륨을 찾고, `docker volume inspect`의 만든 시각으로 그 실행의 것인지 확인한 뒤 `docker volume rm <이름>`으로 하나씩 지운다.
- Docker 가상 머신의 스왑과 실행 중 메모리는 위협 모델 밖이다(L2).
- 대상 이름, 소스 파일 이름, 표식은 컨테이너 이름·라벨·마운트와 봉인 파일 바이트에 없다(실측 R1·R4).

## M13 대상의 빌드 환경으로 편집기 컨테이너

`schrodinger.yml`의 `dev.target`이 있으면 편집기도 그 대상의 빌드 환경 이미지를 만든다(`docs/extension.md` "대상의 빌드 환경으로 편집기 컨테이너"). 빌드 Dockerfile의 평문은 편집기 메모리와 `docker build`의 표준입력에만 있다. 설계는 `docs/superpowers/specs/2026-12-18-m13-target-dev-container-design.md`이고(5.10), 근거 열의 L은 그 8장의 한계 번호다.

| 위치 | 들어가는 것 | 근거 |
|---|---|---|
| 환경 이미지 `sbuild-env-*`의 설정과 기록, BuildKit 빌드 기록 | 위 "M3-A 봉인 빌드와 실행"과 같다(빌드 Dockerfile의 명령, BuildKit 기록의 전문 base64). 편집기가 만들었으면 기록에 프록시 빌드 인자(`sbuild.containerProxy`의 값, 비밀 아님)가 더 있다 | M3-A L4 그대로. 이제 편집기도 만든다. L16 |
| 덧층 이미지 `sbuild-devenv-<프로젝트 8자>:<해시 12자>` | 공개 덧층 문장(`images/dev-target/Dockerfile`), 라벨(프로젝트 ID, 언어). 아래 층은 환경 이미지다 | 새 평문 없음 |
| 도는 동안의 편집기 컨테이너 설정(`docker inspect`) | 환경 이미지의 `ENV`·`WORKDIR` 등, `build.caches`·`writable` 경로(tmpfs) | L11. 바꾼 개발 이미지의 `ENV`와 같은 종류다. `--rm`이라 끝나면 지워진다 |
| 검사 컨테이너 | 고정 스크립트, 라벨. 경로는 표준입력으로만 받는다 | `--rm`, 수 초 |
| 편집기 출력 창, UI 확장 로그, 알림 | 고정 문구, 개수, 이유 코드, 고정 도구 이름, `build.caches[N]` 꼴의 키 위치 | 대상 이름, 경로, Dockerfile 줄, 빌드 출력은 넣지 않는다 |

- 서버에는 새로 가는 것이 없다. 편집 세션 토큰과 키 요청은 지금과 같다.
- 덧층 빌드 중 에디터가 죽으면 임시 이름 `sbuild-envpin-*`가 남는다. 이름과 라벨뿐이고 새 평문은 없다.

## M12 시험 리포트

`sbuild test`(`docs/cli.md`)는 `sbuild build`처럼 소스를 tmpfs 볼륨에 풀고 시험을 돌린 뒤, `test.reports`로 고른 파일만 출력 폴더에 평문으로 꺼낸다. 위 "수용된 위치"의 두 줄이 그것이다. Docker 쪽에 남는 것은 위 "M3-A 봉인 빌드와 실행"과 같다(환경 이미지, 빌드 기록, 캐시 볼륨, 도는 동안의 컨테이너 설정). 설계는 `docs/superpowers/specs/2026-12-17-m12-sbuild-test-design.md`이고, 근거 열의 L은 그 8장의 한계 번호다.

| 위치 | 들어가는 것 | 근거 |
|---|---|---|
| 출력 폴더의 `<UTC>-<8 hex>.reports/` | 고른 리포트의 바이트와 상대 경로 이름 | 설계 5.8, L1·L2·L3. 소스와 같은 경로, 바이트가 같은 사본, 하드 링크, 링크는 거른다. 소스를 바꿔 담은 것은 막지 못한다 |
| 출력 폴더의 `<UTC>-<8 hex>.reports.partial/` | 위의 일부 | 설계 5.3의 2·12. 확정 전에 끝나면 CLI가 지우고, 지우지 못한 것은 다음 `sbuild test`가 10분 뒤에 지운다 |
| 도는 동안의 시험 컨테이너 설정(`docker inspect`)과 프로세스 목록 | `test.command`, 작업 폴더 | 위 "M3-A 봉인 빌드와 실행"의 두 줄과 같다. `--rm`이라 끝나면 지워진다 |
| 캐시 볼륨 | 시험이 받은 의존성 | L10(M3-A L5와 같다). 캐시는 `/work` 아래에 붙일 수 없어 리포트로 고를 수 없다 |

- 출력 폴더가 클론 안이면(링크·junction으로 가리켜도) 거부한다. 클론에 평문이 생기면 호스트 감시가 보고, 커밋될 수 있다.
- CLI, 도우미, 감시의 메시지에는 리포트 파일 이름과 패턴 값이 없다. 패턴 번호만 말한다.
- 서버와 감사에는 새로 가는 것이 없다(용도 `build`, L4).

## M3-B 편집기 컨테이너: Docker 쪽에 남는 것

컨테이너 안에서 실행·시험·디버그할 때 평문은 `/workspace`(tmpfs)와 컨테이너 메모리에만 있다. 컨테이너가 끝나면 사라진다. 동기화 기록(`/root/.sbuild-sync`, tmpfs)에는 암호화된 경로, 평문의 SHA-256, nonce와 머리줄(형식 판, 프로젝트 ID, 작업 공간 폴더의 장치·inode 번호, 줄 수)만 있고 평문 이름, 내용, 키는 없다. 볼륨과 호스트 폴더에는 쓰지 않으며 `/root`가 tmpfs가 아니면 만들지 않는다(`docs/extension.md` "창을 다시 불러오거나 남은 컨테이너에 다시 연결했을 때"). 이름 있는 볼륨과 컨테이너 로그에 남는 것은 아래와 같다. 실측은 [M3-B 보고서](../superpowers/reports/2026-11-28-m3b-e2e.md)의 B3·B4다.

| 위치 | 들어가는 것 | 근거 |
|---|---|---|
| 의존성 캐시 볼륨 `sbuild-devcache-<프로젝트 ID 앞 8자>-<이름>`(`schrodinger.yml`의 `dev.caches`로 고른 것만) | 받은 의존성의 이름·판·내용(cargo 레지스트리·git, Go 모듈, pip의 HTTP 캐시, Maven의 받은 아티팩트, NuGet의 HTTP 캐시). 비공개 의존성도 평문으로 남는다. Maven과 NuGet 캐시가 받은 것만 담는 이유와 한계는 `docs/extension.md` "컨테이너 실행 조건과 이유"의 의존성 캐시 볼륨 행에 있다 | 요청자 결정 D7, 설계 L2. 실측 B4: 프로젝트 코드의 canary 0건. `pip`은 HTTP 캐시(`/root/.cache/pip/http-v2`)만 볼륨에 둔다. 버전이 붙은 소스 묶음을 설치하면 pip이 자기 휠을 만들어 캐시하는데, 그 `wheels/`는 tmpfs에 있다(M3-B 최종 검토에서 실측) |
| 에디터 서버·확장 볼륨 `sbuild-<kind>-bin`, `sbuild-<kind>-ext`(amd64가 아니면 뒤에 `-<아키텍처>`) | 에디터 서버와 확장 배포판. 컨테이너 안 코드가 일부러 쓴 것도 남는다(`docs/extension.md` "믿을 수 없는 코드를 돌린 뒤") | 실측 B3: canary 0건(Python 언어 서버 둘이 돈 뒤에도) |
| 개발 컨테이너의 로그(Docker 엔진의 디스크. Docker Desktop이면 그 가상 머신). 최대 1 GB | 감시 프로세스의 고정 문구와 개수. 편집기 서버, 터미널, 사용자 프로그램의 출력은 들어가지 않는다. 컨테이너 안 코드가 첫 프로세스의 출력에 일부러 쓴 것은 들어간다 | 컨테이너와 함께 지워진다. 까닭은 `docs/extension.md` "컨테이너 실행 조건과 이유"의 `--log-driver` 행 |

## M7 보낼 곳: 암호문만

M7부터 엔진은 클론에 직접 쓰지 않는다. 암호문을 보낼 곳에 두고 호스트의 `sbuild-ui`가 확인한 뒤 클론에 넣는다(`docs/extension.md` "저장소 반영 명령").

| 위치 | 들어가는 것 | 지우는 때 |
|---|---|---|
| `%LOCALAPPDATA%\SchrodingerBuild\outbox\<프로젝트 ID>\<클론 ID>`(`LOCALAPPDATA`가 없으면 `~/.local/share/SchrodingerBuild/outbox/…`) | 엔진이 쓴 파일 암호문(형식 v1, 머리말과 태그 포함). 이름은 무작위 16진수 32자라 평문 이름도 암호화된 이름도 아니다 | 호스트가 반영하면 그 항목을 바로 지운다. 편집을 시작할 때, 세션이 끝나 컨테이너가 지워진 뒤, 비정상 종료 뒤 로컬 창이 켜질 때 그 클론의 컨테이너가 하나도 없으면 폴더를 비운다(각 5초 상한) |
| 같은 폴더의 `end-<16진수 32자>` | 세션 끝내기를 알리는 빈 폴더. 이름은 편집을 시작할 때마다 새로 뽑은 무작위 값이다 | 위와 같은 때에 보낼 곳을 비우며 지운다 |
| 클론의 `.sbtmp-` 파일 | 호스트가 반영하며 쓴 암호문 임시 파일 | 이름 바꾸기가 끝나면 없어진다. 남은 것은 위와 같은 때에 지운다 |

평문은 보낼 곳에 들어가지 않는다. 컨테이너 안 코드도 이 폴더에 쓸 수 있지만, 호스트는 머리말 형식과 프로젝트를 확인한 것만 클론에 넣고 나머지는 지운다. 실측은 M7 보고서의 R7(보낼 곳의 canary 0건)이다.

## M4 비교·병합: 디스크에 새로 생긴 평문 위치 없음

변경 비교와 충돌 풀기의 평문은 컨테이너 메모리(가상 문서 캐시)와 `/workspace`(tmpfs)에 있다. 사용자가 연 비교 화면의 글은 편집기가 그리므로 호스트의 편집기 렌더러 메모리에도 있다. 둘 다 디스크가 아니고 M4 설계 6.8이 받아들인 곳이다. M4의 git 명령 셋(`WS.gitState`, `sbuild.ui.git.readObjects`, `sbuild.ui.git.markResolved`)의 인자와 돌려주는 값에는 평문 이름이나 내용이 없다. 경로는 암호화된 것만, 파일 내용은 암호문(base64)만 오간다. 실측은 [M4 보고서](../superpowers/reports/2026-12-06-m4-e2e.md)의 E4·E7이고, 디스크에 새로 생긴 평문 위치는 없었다.

- canary는 둘이다. 내용 canary는 HEAD와 충돌 양쪽(`notes.txt`)에 넣고, 비교와 양쪽 비교로 가상 문서에 띄웠다. 이름 canary는 빈 파일의 이름에 넣고 그 파일을 편집기로 열었다(양성 대조).
- 찾은 곳: 격리 프로필(로그, 전역 상태, 작업 공간 상태, `Backups`) 전체, `%APPDATA%`·`%LOCALAPPDATA%`·`%TEMP%`(측정 시작 뒤 바뀐 파일), 클론 둘(작업 트리와 `.git`)과 bare 저장소, 에디터 서버·확장 볼륨, 컨테이너 `docker inspect`.
- 결과(Cursor 3.31.15, VS Code 1.149.0):
  - 내용 canary는 모든 곳에서 0건이다. 가상 문서의 내용은 호스트에 남지 않았다. `Backups`에는 파일이 없었다. 검색이 열지 못한 파일은 `%APPDATA%` 2개, `%LOCALAPPDATA%` 18개, `%TEMP%` 2개다(두 편집기 같음). 그 안은 보지 못했다.
  - 이름 canary는 위 표의 "에디터 자체 기록"인 작업 공간 상태 DB(`workspaceStorage/<hash>/state.vscdb`)에서만 나왔다(Cursor 6, VS Code 7. 지난 값의 페이지도 센다). 확장 로그와 전역 상태(E7)를 포함해 그 밖은 0건이다.
- 이 측정이 가리지 못하는 것: 이름 canary 파일은 비교로 열지 않았다. 그래서 비교 탭의 `sbuild-git:` URI에 든 평문 경로가 상태 DB의 열린 편집기 목록에 남는지는 이 canary로 보지 못했다. 남더라도 위 표의 "열린 편집기 목록"과 같은 범주다(M4 설계 6.8). 스파이크 S6에서 Cursor는 이 가상 문서 탭을 기록하지 않았다.

## M9 기록 보기: 디스크에 새로 생긴 평문 위치 없음

기록 보기, 커밋의 변경, 두 커밋 비교, blame의 평문은 컨테이너 메모리(기록 표, 기록용 캐시, blame 결과)에 있다. 사용자가 연 트리 보기와 비교, 꾸밈, 호버는 편집기가 그리므로 호스트의 편집기 렌더러 메모리에도 있다. 둘 다 디스크가 아니고 M9 설계 5.10이 받아들인 곳이다. 기록 명령(`sbuild.ui.git.refs`·`log`·`changes`·`compare`)이 호스트에서 받는 것은 내준 커밋 ID와 암호화된 경로뿐이고, 파일 내용은 M4의 `readObjects`로 암호문만 오간다. 커밋 메타데이터(제목, 본문, 작성자 이름과 이메일)와 ref 이름은 개발자가 git에 쓴 평문이라 호스트가 컨테이너로 돌려준다. `sbuild-ui`는 그것을 로그·알림·상태·파일에 두지 않는다. 실측은 [M9 보고서](../superpowers/reports/2026-12-16-m9-e2e.md)의 H9·H10이고, 디스크에 새로 생긴 평문 위치는 없었다.

- canary는 다섯이다. 내용 canary(`notes.txt`)와 이름 canary(빈 파일의 이름, 편집기로 열었다)는 M4와 같다. 두 파일을 넣은 커밋을 커밋 전체 보기(`vscode.changes`)로 열었으므로, 두 canary 모두 기록 비교의 `sbuild-git:` 문서에도 떴다. 커밋 제목 canary는 빈 커밋의 제목, 이메일 canary는 다른 빈 커밋의 작성자 이메일, ref canary는 가지 이름이다(하네스 `historyCanary`). 그 뒤 브랜치 기록(제목과 작성자가 트리에 보인다)과 파일 기록을 열었다.
- 찾은 곳: 격리 프로필의 로그, 전역 상태, 작업 공간 상태, `Backups`. `%APPDATA%`·`%LOCALAPPDATA%`(그 안의 `Docker`와 `Temp`는 빼고)·`%TEMP%`(격리 프로필은 위에서 따로)는 4시간 안에 바뀐 256 MiB 이하 파일이다(`%APPDATA%`의 `.vhdx`, `%LOCALAPPDATA%`의 `.vhdx`·`.vmdk`는 뺐다). 클론 A(파일과 풀어서 읽은 모든 객체)와 bare 저장소, 편집기 서버·확장 볼륨. M4와 달리 컨테이너 `docker inspect`와 둘째 클론은 대상에 없다.
- 결과(Cursor 3.31.15, VS Code 1.150.0):
  - 내용 canary는 모든 곳에서 0건이다. 기록 비교로 띄운 내용은 호스트에 남지 않았다. 검색이 열지 못한 파일은 `%APPDATA%` 2개, `%LOCALAPPDATA%` 29개, `%TEMP%` 2개다(두 편집기 같음).
  - 이름 canary는 위 표의 "에디터 자체 기록"인 작업 공간 상태 DB(`workspaceStorage/<hash>/state.vscdb`)에서만 나왔다(Cursor 10, VS Code 12. 지난 값의 페이지도 센다). 그 파일을 편집기로도 열고 기록 비교로도 열었으므로, 어느 쪽이 남긴 것인지는 가르지 않았다. 둘 다 받아들인 "열린 편집기 목록"과 같은 범주다(M9 설계 5.10).
  - 커밋 제목·이메일·ref canary는 클론 A의 `.git`에서만 나왔다: `logs/HEAD`와 `logs/refs/heads/main`에 제목 1·이메일 1씩, 경로를 가린 이름 일치 둘(가지를 만들면 생기는 `refs/heads/`와 `logs/refs/heads/` 아래의 파일. 측정 뒤 클론에서 하나씩인 것을 이름을 찍지 않고 셌다), 그리고 풀어서 읽은 커밋 객체(제목 1, 작성자와 커미터의 이메일 2). 사용자가 git에 쓴 것이라 그 자리에 있는 것이 정상이다. 프로필(로그와 전역 상태 포함), `%APPDATA%`, `%LOCALAPPDATA%`, bare 저장소(push하지 않았다), 볼륨에서는 0건이다. 트리 보기 항목의 `id`에는 평문이 없고(M9 설계 5.5), 작업 공간 상태 DB에도 제목이 남지 않았다.
- 이 측정이 가리지 못하는 것: 하네스는 ref와 커밋을 명령 인자로 넘겨 QuickPick을 거치지 않는다. 편집기가 QuickPick 고르기를 기록하는지는 보지 못했다. 작성자 이메일은 트리의 툴팁에 보이는데(설계 5.5), 하네스는 툴팁을 띄우지 않았다. 툴팁은 디스크가 아니라 렌더러에 그리는 것이다.

## M10 이름 바꿈 짝짓기: 디스크에 새로 생긴 평문 위치 없음

짝짓기에 쓰는 특징(평문의 SHA-256, 크기, 줄 조각 표)과 짝(옛·새 평문 경로, 비슷함)은 컨테이너 메모리(특징 캐시, 변경 목록, 기록 표)에 있다. 짝 비교와 quick diff는 M4·M9처럼 편집기가 그리므로 호스트의 편집기 렌더러 메모리에도 있다. 짝짓기 읽기로 호스트가 받는 것은 M4·M9와 같은 blob ID이고 돌려주는 것은 암호문이다. 호스트는 읽는 횟수와 요약의 짝 수(개수)로 짝이 있다는 것을 짐작할 수 있다(M10 설계 5.8, L10). 읽는 순서는 상태의 순서(암호화된 경로 순)라 평문에 기대지 않는다. 실측은 [M10 보고서](../superpowers/reports/2026-12-17-m10-e2e.md)의 R6·R11이고, 디스크에 새로 생긴 평문 위치는 없었다.

- canary는 둘이다. 내용 canary를 담은 `r11a/content.txt`와 이름에 이름 canary가 든 `r11a/m4-<canary>.txt`를 커밋한 뒤 `r11a` → `r11b`로 폴더 이름을 바꿨다(짝 2). 짝 비교를 열고, 커밋하고, 그 커밋의 전체 보기(`vscode.changes`)를 열었다. 그래서 내용과 옛 경로·새 경로가 모두 짝 비교의 `sbuild-git:` 문서와 편집기 탭에 떴다.
- 찾은 곳: M9와 같다(격리 프로필의 로그·전역 상태·작업 공간 상태·`Backups`, 4시간 안에 바뀐 `%APPDATA%`·`%LOCALAPPDATA%`·`%TEMP%`의 256 MiB 이하 파일, 클론 A의 파일과 풀어서 읽은 모든 객체, bare 저장소, 편집기 서버·확장 볼륨).
- 결과(Cursor 3.31.15, VS Code 1.150.0):
  - 내용 canary는 모든 곳에서 0건이다. 검색이 열지 못한 파일은 `%APPDATA%` 2개, `%LOCALAPPDATA%` 42개·33개, `%TEMP%` 2개·3개다(Cursor·VS Code).
  - 이름 canary는 위 표의 "에디터 자체 기록"인 작업 공간 상태 DB(`workspaceStorage/<hash>/state.vscdb`)에서만 나왔다(두 편집기 4건씩). M4·M9와 같은 자리이고 받아들인 "열린 편집기 목록"과 같은 범주다.
  - `sbuild-ui` 로그에는 경로가 없다. 검색의 프로필 로그 0건에 더해, 회차마다 저장한 `SchrodingerBuild` 출력 로그에서 큐가 쓴 경로 조각을 찾아 0건이었다(보고서 R6).
- 이 측정이 가리지 못하는 것: 이름 바꿈 알림은 경로를 넣지 않는 고정 문구라 검색 대상이 아니다. 하네스는 알림을 보지 못하고 그 수만 센다(`pairNotices`).

## 검색이 빠뜨리는 곳

스파이크와 하네스가 같이 적용한다. 첫 항목은 하네스에만 해당한다.

- 요청자의 홈 폴더 바로 아래에 있는 편집기 폴더(`~\.cursor`, `~\.vscode`, `~\.vscode-shared`, `~\.copilot`)는 하네스가 검색하지 않는다. 요청자가 평소에 쓰는 편집기의 데이터가 함께 있어서 하네스가 읽지 않기로 했다. 격리 프로필(`--user-data-dir`)로 띄운 Cursor도 요청자의 `~\.cursor`를 함께 쓴다(위 M2-B2 관찰). 이 폴더에 평문이 남지 않는다는 근거는 하네스의 큐가 아니라 따로 한 검색이다. M2 스파이크와 M2-B4가 앞의 셋을 찾았고, M4 스파이크 S6이 `~\.cursor`와 `~\.vscode`에서 측정 중에 바뀐 파일을 찾았다(모두 0건). 그 뒤로는 찾지 않았고, `~\.copilot`은 찾은 적이 없다.
- 읽지 못한 파일(다른 프로세스가 잡고 있는 것 등)은 검색하지 못한 것이다. 하네스의 `secretScan`은 그 수를 대상마다 `unreadable`로 남기고, `m3b.mjs launch`가 요약에 찍는다. 편집기 안에서 도는 검색이라 그 편집기가 연 파일은 늘 있을 수 있어, 파일 수 상한(`maxFiles`)을 둔 대상이 아니면 이것으로 실패하지 않는다. 보고서에는 0건과 함께 이 수를 적는다.
- 압축 파일(zip, gz 등) 안은 검색하지 않는다.
- LevelDB `.ldb`(snappy)와 Chromium 디스크 캐시의 압축된 항목은 풀지 않는다.
- Docker 가상 머신 디스크(`*.vhdx`)는 검색하지 않는다. 이름 있는 볼륨은 따로 검색한다.
- BuildKit 빌드 기록 안의 Dockerfile은 base64라서 바이트 검색에 걸리지 않는다. M3-A 실측은 환경 이미지(`docker save`)와 캐시 볼륨을 검색했다.
- 빠른 모드(수정 시각 기준)는 측정 시작 2분 전 뒤에 바뀐 파일만 읽는다. M2-B4에서 `%APPDATA%`와 `%LOCALAPPDATA%`는 빠른 모드로 읽었다. 격리 프로필, `Backups` 사본, `~\.cursor`는 전체를 읽었다.
- M3-A 하네스(`scripts/e2e/m3a.mjs`)는 `%TEMP%`와 `%LOCALAPPDATA%`를 표식을 만들기 직전 시각부터 바뀐 파일만 읽는다. 표식은 그 뒤에 생기므로, 수정 시각을 옛날로 되돌리며 쓰는 프로그램이 아니면 빠뜨리지 않는다. 다른 프로세스가 잠가 세 번 다시 읽어도 못 읽은 파일은 따로 세어 보고서에 적는다.
- 에디터가 상태 DB를 쓰기 전에 강제 종료하면 그 상태는 디스크에 없다. 상태 DB 위치는 정상 종료 뒤에 따로 본다(M2-B4 F5).
- canary가 0건이어도 평문이 없다는 뜻은 아니다. 충돌 덤프는 그때 프로세스가 canary를 들고 있지 않았으면 걸리지 않는다(M5-B2 `c-cpp4`). `maxFileBytes`보다 큰 파일은 읽지 않는다(B3의 `%TEMP%`는 256 MiB). 그래서 B3는 `%TEMP%\wsl-crashes`를 따로 보고, 새 파일이 있으면 내용과 상관없이 실패로 친다. M3-B B3, M3-A R3, M5-B1의 조건 3 판정은 canary 검색만 했으므로 덤프가 없었다는 것까지 보이지는 않는다.
- M3-B의 의존성 캐시 검색(`scripts/e2e/m3b/cache-scan.py`)은 압축을 이름이 아니라 앞머리 바이트로 알아본다. pip의 HTTP 캐시는 휠을 확장자 없이 둔다. 처음 실측 때는 이름으로만 풀어서, 앞머리로 알아보는 교차 검사를 따로 했다(M3-B 보고서 B4). 폴더가 없거나 파일이 하나도 없으면 깨끗하다고 하지 않는다.
- SQLite 파일 바이트 검색은 지난 값을 남긴 페이지의 canary도 센다. 그래서 개수가 지금 값의 개수보다 클 수 있다(M3-B 보고서 B3).
