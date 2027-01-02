# 1단계 완료 조건 조정과 남은 작업 로드맵 (SDD·WBS·TDD)

- 작성: 2026-12-11
- 상태: **요청자 승인(2026-12-11).** 1.1의 요청자 결정을 받아 썼다. 구현자 점검(설계만 보고 계획을 세울 수 있는지)과 Grok 교차 검토를 반영했다(PR #139). `[설계자 판단]` 표시는 그 점검에서 Claude가 정한 것이고, 요청자가 승인 때 함께 확인했다.
- 상위 문서: 1단계 설계(`2026-10-26-schrodinger-build-design.md`) 2.1, 7.3, 10, 10.5, 11장. 이 문서가 그 10장(완료 조건)과 10.5장(내부 마일스톤)의 남은 부분을 대신한다. 각 마일스톤의 범위는 그 마일스톤의 설계가 정한다.
- 범위: M4까지 병합한 뒤 남은 일 전체의 우선순위, 1단계 완료 조건, 작업 분해(WBS), 작업마다 먼저 쓸 실패 시험(TDD). 첫 묶음(M5-A)의 설계는 6장에 있다.

## 1. 목적

M1부터 M4까지 병합했다. 그런데 1단계 완료 조건(상위 설계 10장)은 처음 설계 그대로라 실제로 만든 것과 어긋난다.

- 조건 4·11번은 Java·Go·Node.js 예시를 요구한다. 실제로 잰 것은 Go·Python·Rust이고(`examples/`), Java는 M5로 미뤘으며, Node.js는 어느 마일스톤에도 없다. (이 문서를 쓴 때의 이야기다. M5-B1–B4가 Node.js, C/C++, Java, C#을 더했다. 2장 `[2026-12-13 갱신]`.)
- 상위 설계 8장의 `sbuild encrypt`·`adopt`·`rekey`는 만들지 않았다. 저장할 때의 암호화, 편집기의 가져오기와 재암호화가 그 일을 한다. CLI에는 `build`, `run`, `--version`만 있다(`packages/cli/src/args.ts`). **[2026-12-27 덧붙임]** M12가 `test`를 더했다. 같은 장의 `status`, `decrypt`, pre-commit 훅은 만들지 않는다(요청자 결정 2026-12-27, 상위 설계 8장 머리).
- 조건 8번(Railway + Supabase)은 실측 기록이 없고, README 로드맵에도 빠져 있다.
- GitHub 릴리스는 아직 한 번도 게시하지 않았다. 릴리스 워크플로는 VSIX만 올린다(`.github/workflows/release-vsix.yml`). (이 문서를 쓴 때의 이야기다. 9.1(#190)이 CLI 워크플로를 더했다. 2026-12-13에 지울 시험 미리보기 릴리스를 한 번 게시하고 지웠다. 10.1 게시 조건 1 `[W9.1 실측]`. 사용자용 첫 릴리스는 2026-12-14의 `v0.2.5`(미리보기)다. 10.1 "게시" `[결과]`.)

이 문서는 완료 조건을 실제 구조에 맞춰 다시 쓰고, 남은 일을 우선순위와 작업 단위로 나눈다.

### 1.1 요청자 결정 (2026-12-11)

| | 결정 |
|---|---|
| Q1 | 설계에 언급된 언어는 **모두** 1단계 범위다: Go, Python, Rust, Java, Node.js, C#, C/C++. 언어 추가는 1단계 밖의 덤이 아니라 완료 조건이다 |
| Q2 | 완료 조건은 Grok과 검토해 조정한다. 3장의 조건 16개, 3.2의 언어별 기본 선택, 4장의 작업 순서, "네 언어의 스파이크를 맨 앞에서 한꺼번에"를 승인했다("네 정리한 내용 기준을 토대로 작업을 수행해주세요") |

결정의 근거는 Grok에게 받은 두 차례 의견(남은 일 목록과 우선순위, 완료 조건 조정)과 Claude가 확인한 저장소 사실이다. Grok과 달리 판단한 곳은 하나다. Grok은 C#의 스파이크를 마지막에 두었고, Claude는 맨 앞으로 옮겼다(5장 접근 D).

## 2. 지금 (2026-12-11, `ae6619a`)

- 열린 PR과 이슈가 없다. 병합하지 않은 원격 가지도 없다.
- 판: `sbuild-ui` 0.2.0, `sbuild-workspace` 0.3.17, `@sbuild/cli` 0.1.0. 릴리스는 없다.
- `master` 규칙은 삭제 금지, 강제 push 금지, PR 필수뿐이다. 필수 상태 검사가 없다(`gh api repos/.../rules/branches/master`로 확인). AGENTS.md는 병렬 PR이 작업 공간 확장 판을 같은 값으로 올리는 것을 병합 전에 막으려면 이 검사가 필요하다고 적는다.
- 언어 목록과 언어별 분기가 열 곳 넘게 따로 있다. 언어 하나를 더하려면 모두 고쳐야 하고, 하나라도 빠지면 조용히 Rust로 처리되거나 VSIX에 이미지가 빠진다(6.2).
- 서버의 DB 연결은 `new pg.Pool({ connectionString })` 하나다(`packages/server/src/db/pool.ts`). TLS와 연결 수 설정이 따로 없다. 마이그레이션은 기동할 때 잠금 없이 돈다(`packages/server/src/db/migrate.ts`). 동시성 제어는 트랜잭션 범위 advisory lock(`pg_advisory_xact_lock`)과 행 잠금(`FOR UPDATE`)뿐이고 세션 범위 잠금이 없어, 트랜잭션 모드 풀러를 전제로 짰다. 풀러 뒤에서 잰 적은 없다.
- 세션 중 컨테이너가 호스트 클론에 평문 `.gitattributes`를 심으면, 사용자가 호스트에서 직접 하는 `git add`가 그 속성을 따른다(M4 설계 7.1 S5, 12장). 확장의 git 호출은 막지만(`docs/extension.md` "호스트 git") 사용자의 호출은 막지 못하고, 세션 끝 클론 검사는 커밋 뒤에야 찾는다. 키 유출이 아니라 잘못된 암호문이 커밋되는 무결성 문제다.
  - **[W8 실측]** 이제 세션 중에도 경고한다(8.1, #189·#192).
    - 컨테이너가 `/repo`에 `.gitattributes`를 심으면, 다음 30초 간격의 검사가 개수만 담아 알린다(`cloneForeignEntriesMidSession`).
    - 2026-12-13 실측에서 Cursor와 VS Code 모두 심은 뒤 30초 안에 알림이 떴다(`docs/superpowers/reports/2026-12-13-w8-e2e.md`).
    - 사용자가 호스트에서 직접 하는 `git add`·`git commit`은 여전히 막지 않는다. 알림만 한다.

**[2026-12-13 갱신]** 위는 이 문서를 쓴 때의 현황이다. 그 뒤 바뀐 것:

- 필수·최신 상태 검사를 켰다(7장 W1 `[결과 2026-12-12]`).
- 네 언어 마일스톤(M5-B1–B4)의 실측이 끝나 조건 4·11·12가 충족됐다.
- 판은 `sbuild-ui` 0.2.5, `sbuild-workspace` 0.3.23, `@sbuild/cli` 0.1.0이다. 릴리스는 아직 없다.
- W7은 요청자 결정으로 미뤘다(10장).
- 남은 일은 W8(세션 중 낯선 파일 경고)과 W9(릴리스)다. **[W8 실측]** W8은 끝났다(위 2장 항목과 10.1 게시 조건 3).
- **[W9.2]** 9.1도 끝났다(#190, #193). 9.2는 `docs/superpowers/reports/2026-12-13-phase1-verdict.md`로 판정했다. 충족 15, 미충족 1(조건 8)이고, 1단계는 완료가 아니다. 사용자용 릴리스는 아직 없다. 남은 일은 9.3(첫 릴리스)과 W7이다.
- **[W9.3]** 2026-12-14 첫 릴리스 `v0.2.5`를 미리보기로 게시했다(`f9efa98`, `docs/superpowers/reports/2026-12-14-first-release.md`). 1단계는 조건 8이 남아 완료가 아니다. 남은 일은 W7이다.
- **[2026-12-14 W10]** 요청자가 W7은 계속 미루고, 그 밖의 남은 일(P2, 그다음 P3)은 Claude가 권한 순서대로 하기로 했다. 순서는 7장 W10이다.
- **[2026-12-15 W10-1]** W10의 1(M7, 컨테이너가 호스트 클론에 직접 쓰지 않는 구조)이 끝났다(#212–#223, 실측 `docs/superpowers/reports/2026-12-15-m7-e2e.md`). 다음은 W10의 2다.
- **[2026-12-16 W10-2]** W10의 2(M8, Rust 디버거를 `lldb-dap`으로)가 끝났다(#225–#230, 실측 `docs/superpowers/reports/2026-12-16-m8-e2e.md`). 실측에서 M8 전부터 있던 VS Code 문제(지난 세션의 편집기가 작업 공간이 풀리기 전에 다시 열려 rust-analyzer가 작업 공간 설정 없이 시작한다)를 찾았다. 고치는 일은 요청자에게 다음 후보로 알린다. 다음은 W10의 3이다.
- **[2026-12-16 W10-3]** W10의 3(M9, 기록 보기와 브랜치 비교)이 끝났다(#231–#243, 실측 `docs/superpowers/reports/2026-12-16-m9-e2e.md`). 실측에서 세션에 없는 옛 키 판을 처음 열면 다음 핑(30초 간격)까지 기다리는 것을 봤다(설계 5.7대로). 바로 받게 하는 것은 후속 후보로 요청자에게 알린다. 다음은 W10의 4다.
- **[2026-12-17 W10-4]** W10의 4(M10, 내용으로 이름 바꿈 짝짓기)가 끝났다(#244–#252, 실측 `docs/superpowers/reports/2026-12-17-m10-e2e.md`). 파일 기록과 blame의 따라가기는 요청자 결정대로 후속이다(M10 설계 11장). 실측에서 편집 창이 열리고 첫 git 상태 전(약 0.1초)에 기록을 열면 "편집 세션이 없어" 문구로 끝나는 것을 봤다(M9부터). 고치는 일은 후속 후보로 요청자에게 알린다. 다음은 W10의 5다.
- **[2026-12-17 W10-5]** W10의 5(M11, 컨테이너 창의 스테이징과 커밋)가 끝났다(#253–#263, 실측 `docs/superpowers/reports/2026-12-17-m11-e2e.md`). 줄·덩어리 단위 스테이징, 변경 버리기, amend, rebase 마무리는 M11 설계 11장의 후속이다. 다음은 W10의 6이다.
- **[2026-12-17 W10-6]** W10의 6(M12, 편집기 없이 도는 `sbuild test`와 시험 리포트 꺼내기)이 끝났다(#266–#276, 실측 `docs/superpowers/reports/2026-12-17-m12-e2e.md`). 편집기 컨테이너의 리포트 꺼내기, 시험만 있는 대상, 통합 시험용 `--network`·`-e`는 M12 설계 11장의 후속이다. 다음은 W10의 7이다.
- **[2026-12-18 W10-7]** W10의 7(M13, 대상의 빌드 Dockerfile로 편집기 컨테이너)이 끝났다(#277–#291, 실측 `docs/superpowers/reports/2026-12-18-m13-e2e.md`). 실측에서 Windows의 환경 이미지 빌드 취소와 상한이 `docker.exe`만 끝내고 buildx 플러그인이 빌드를 잇는 것을 찾아 고쳤다(#290). musl 이미지, `dev.stage`, 편집기에서 환경 이미지를 다시 만드는 명령과 옛 태그 정리는 M13 설계 11장의 후속이다. 다음은 W10의 8이다.
- **[2026-12-26 W10-8]** W10의 8(M14, 배포 자격 증명)이 끝났다(#294, #299–#304, #306–#309, 실측 `docs/superpowers/reports/2026-12-26-m14-e2e.md`). 서버가 systemd로 `sbuild run`을 사람의 로그인 없이 돌린다. 구현 중에 Node가 `sbuild run`의 `--env-file`을 함께 읽는 결함(M3-A부터)을 찾아 고쳤다(#310). 봉인 파일 하나로 좁힌 자격 증명, 무중단 교체, Windows 서비스는 M14 설계 11장의 후속이다. 다음은 W10의 9다.
- **[2026-12-27 W10-9]** W10의 9(M15, linux-arm64)는 설계를 승인받았다(2026-12-26, `2026-12-26-m15-linux-arm64-design.md`). 요청자가 시작을 2027년 1월로 미뤘다.
- **[2027-01-02 W10-9]** W10의 9(M15, linux-arm64)가 끝났다(#314, #315, #403–#408, 실측 `docs/superpowers/reports/2027-01-02-m15-e2e.md`). Cursor의 arm64 컨테이너에 rust-analyzer가 설치되고, 편집기 볼륨이 아키텍처마다 갈린다. CLI와 컨테이너의 보안 계약은 GitHub의 arm64 러너에서, 편집기는 에뮬레이션으로 쟀다. 실제 arm64 기계에서의 편집, VS Code용 C# 확장의 arm64판, CI의 상시 arm64 러너는 M15 설계 11장의 후속이다.

## 3. 1단계 완료 조건 (상위 설계 10장을 대신함)

조건의 뜻은 처음 14개와 같다. 실제로 만든 구조에 맞춰 문장을 바꾸고, 잴 수 있게 썼다. 15·16번은 더했다. [결정]에서 온 조건(8번 등)은 빼지 않았다.

| # | 조건 | 상태 | 근거 | 남은 것 |
|---|---|---|---|---|
| 1 | 가져오기나 저장 뒤 보호 대상 파일은 모두 v1 매직으로 시작하고, 클론에서 평문 문자열이 나오지 않는다 | 충족 | M2 완료 판정 1번(B4 F1, B1 M1) | 새 언어도 같은 엔진이다. 언어 마일스톤의 가져오기 단계에서 다시 본다 |
| 2 | 컨테이너 창에서 열기, 편집, 저장, 다시 열기가 되고, 클론에는 암호문만 남는다 | 충족 | M2 완료 판정 2번(B4 F1, B1 M2) | 같음 |
| 3 | 편집과 봉인 빌드·실행 중에 호스트의 프로젝트 폴더와 임시 폴더에 평문 소스가 생기지 않는다 | 충족 | **[W9.2]** 1단계 판정(`docs/superpowers/reports/2026-12-13-phase1-verdict.md` "조건 3"). 일곱 언어가 모두 통과했다. M3-B B3, M3-A R3, M5-B1 실측(Node.js, `docs/superpowers/reports/2026-12-12-m5b1-e2e.md`), M5-B2 실측(C/C++, `docs/superpowers/reports/2026-12-13-m5b2-e2e.md`. 컨테이너 프로세스의 충돌 덤프가 WSL을 거쳐 `%TEMP%\wsl-crashes`에 남던 것을 `--ulimit core=1`로 막은 뒤 다시 쟀다, PR #169), M5-B3 실측(Java, `docs/superpowers/reports/2026-12-13-m5b3-e2e.md`. 측정 뒤 `wsl-crashes` 새 파일 0개), M5-B4 실측(C#, `docs/superpowers/reports/2026-12-13-m5b4-e2e.md`. 측정 뒤 `wsl-crashes` 새 파일 0개) | 새 언어마다 같은 canary 검색과 충돌 덤프 검사(측정 뒤 `wsl-crashes`의 새 파일 0개)를 한다. 안의 프로세스가 soft 한도를 0으로 내리는 길은 seccomp 프로필로 닫았다(#203–#206, 릴리스 `v0.2.6`, `docs/operations/plaintext-locations.md`) |
| 4 | 언어 표(3.1)의 모든 언어가 (a) 편집과 (b) 봉인 빌드·실행을 통과한다 | 충족 | 3.1(C#은 M5-B4 실측, `docs/superpowers/reports/2026-12-13-m5b4-e2e.md`) | 없음 |
| 5 | 빌드·실행 토큰은 한 번만 교환되고, 재사용과 만료 뒤 사용은 거부된다 | 충족 | `packages/server/test/build-token-service.test.ts` "build token redeems once", "redeem after 300s returns EXPIRED" | 없음 |
| 6 | 계정을 비활성화하면 15분 안에 그 사용자의 편집과 봉인 빌드·실행이 막힌다 | 충족 | M3-B B5(세션 폐기 19.5초), M3-A R9(세션 폐기 28.7·29.3초), R7(폐기 뒤 실행 토큰 교환 401), M2 완료 판정 7번 | 없음 |
| 7 | 마스터키를 갱신해도 기존 암호 파일이 재암호화 없이 열린다 | 충족 | `packages/server/test/key-service.test.ts` "getProjectKey returns same bytes before and after rotateMasterKey" | 없음 |
| 8 | 같은 서버 이미지가 Railway + Supabase와 `docker compose`(온프레미스) 양쪽에서 동작한다 **[결정]** | 미충족 | compose만 실측(각 e2e 보고서의 `onprem.mjs`) | M6(4장, 7장 WBS 7) |
| 9 | 암호 라이브러리, 서버 API, 토큰 논리에 단위·통합 시험이 있고, 서버 시험은 실제 PostgreSQL을 쓴다 | 충족 | 패키지별 Vitest, CI | 계속 통과 |
| 10 | 구성원을 비활성화하면 그가 접근하던 프로젝트에 새 DEK 판이 생기고, 이후 저장은 새 판이다. 편집기 재암호화 뒤 클론 전체가 새 판이 되고 서버의 재암호화 필요 상태가 풀린다 | 충족 | M2 완료 판정 11번(B4 F7, B3 R1–R5), M3-B B11 | `sbuild rekey` 대신 편집기 재암호화다 |
| 11 | 언어 표의 모든 언어가 (c) 시험 실행, 앱 실행(전달된 포트로 접속), 디버깅(중단점에서 멈추고 변수 확인)을 통과한다 | 충족 | 3.1(Go·Rust 포트는 M5-A 실측, Node.js는 M5-B1 실측, C/C++는 M5-B2 실측, Java는 M5-B3 실측, C#은 M5-B4 실측) | 없음 |
| 12 | 편집기에서 저장한 변경이 컨테이너에 반영되어 실행 중인 앱이 바뀌고(핫 리로드), 그동안 호스트에 평문이 생기지 않는다 | 충족 | M3-B B3(호스트 평문 0건). 실행 중인 앱이 바뀌는 것은 M5-A 실측(Go·Python·Rust, `docs/superpowers/reports/2026-12-12-m5a-e2e.md`). 이벤트 기반 감시(`node --watch`)는 M5-B1 실측(Node.js, `docs/superpowers/reports/2026-12-12-m5b1-e2e.md`). 셸 반복 감시(`m3b-watch.sh`)는 M5-B2 실측(C/C++, `docs/superpowers/reports/2026-12-13-m5b2-e2e.md`)과 M5-B3 실측(Java, `docs/superpowers/reports/2026-12-13-m5b3-e2e.md`). SDK 내장 감시(`dotnet watch`)는 M5-B4 실측(C#, `docs/superpowers/reports/2026-12-13-m5b4-e2e.md`) | 없음 |
| 13 | 편집기 강제 종료, 서버의 세션 폐기, 서버 연락 두절 뒤 15분 안에 개발 세션 컨테이너와 볼륨이 사라진다. 봉인 빌드·실행도 같다 | 충족 | M3-B B5(19.5초, 259.3초, 279.1초), M3-A R9(세션 폐기 28.7·29.3초, 연락 두절 약 269초), M5-B1 실측 B5(Node.js, 편집기 강제 종료 두 편집기 모두 278초), M5-B2 실측 B5(C/C++, 두 편집기 모두 288.5초), M5-B3 실측 B5(Java, Cursor 263.6초, VS Code 280.2초), M5-B4 실측 B5(C#, Cursor 277.1초, VS Code 277.0초) | 새 언어 이미지도 같은 고정 진입점(`tini` 아래 `sbuild-watch`, `docs/extension.md` "컨테이너 실행 조건")으로 돈다. 언어 마일스톤에서 한 번씩 본다 |
| 14 | 기존 코드 가져오기로 만든 새 저장소의 Git 이력 어디에도 보호 대상 파일의 평문이 없다 | 충족 | M2 완료 판정 11번(B3 R4·R5), M2 설계 3.7 | `sbuild adopt` 대신 편집기 가져오기다 |
| 15 | **(추가)** VS Code 1.144 미만에서는 로그인 전에 편집 시작과 가져오기를 거부한다. Cursor는 판으로 거부하지 않는다. 두 확장의 설치 하한은 `engines.vscode`의 `^1.128.0`(Cursor 엔진 판)이다 | 충족 | `packages/ext-ui/src/editor-support.ts`(`MIN_VSCODE_VERSION`, `editorVerdict`), M4 후속 실측 1절 | 없음. VS Code 1.149 이상을 임시로 거부했던 것(M5-A 실측 발견 1)은 에이전트 호스트 전달 막기 실측을 거쳐 걷었다 |
| 16 | **(추가)** GitHub 릴리스를 게시하면 그 릴리스에 `sbuild-ui.vsix`(작업 공간 확장 VSIX와 이미지 빌드 컨텍스트가 들어 있다)와 묶은 CLI가 함께 올라간다. 작업 공간 확장 VSIX를 따로 올리지 않는다(호스트에 잘못 설치하지 않게). 시험 릴리스로 확인한다 | 충족 | `release-vsix.yml`과 `release-cli.yml`(#190). 2026-12-13 시험 미리보기 릴리스(`90affe9`)에서 두 워크플로가 성공했다. 올라간 파일은 `sbuild-ui.vsix`와 `sbuild-cli-0.1.0.tgz` 둘이다. 받은 tarball의 `check-cli-pack`과 일회용 컨테이너 설치도 통과했다(`docs/superpowers/reports/2026-12-13-w9-1-release-test.md`) | — |

- 조건 3·13은 언어와 거의 무관하지만, 이미지가 언어마다 다르므로 언어 마일스톤의 실측에서 한 번씩 확인한다.
- 조건 12의 "핫 리로드"는 설계 7.4("쓰기가 컨테이너 내부에서 일어나므로 컨테이너 안의 파일 감시가 정상 동작한다")를 재는 것이다. 판정 방법은 3.1 (d)에 있다.

### 3.1 언어 표

열의 뜻:

- **(a) 편집:** 컨테이너 창에서 그 언어의 언어 서버가 돌고, 예제 파일에서 정의로 이동과 오류 표시가 된다(하네스 `languageCheck`). Cursor와 VS Code 둘 다다. Cursor에는 Open VSX에서 받거나 고정 VSIX(`pinned-resources.json`)로 넣을 수 있는 확장만 쓴다. Microsoft 전용 라이선스 확장(Pylance, C# Dev Kit, `ms-dotnettools.csharp`과 그 디버거 `vsdbg`, `ms-vscode.cpptools` 등)에 기대지 않는다(AGENTS.md).
  - **[설계자 판단]** 이 규칙은 VS Code에도 적용한다. 두 편집기에 같은 언어 서버와 디버거를 쓴다. 그래야 언어마다 묶음 하나를 한 번 재면 된다. Python에서 VS Code도 Pylance가 아니라 basedpyright로 도는 지금 방식과 같다(Pylance는 함께 설치될 뿐 쓰지 않는다). 같은 확장이 VS Code 마켓에 없으면 VS Code에도 고정 VSIX로 넣는다. 그래서 고정 VSIX는 편집기별로 둘 수 있어야 한다(6.2).
- **(b) 봉인 빌드·실행:** `examples/`의 그 언어 대상이 `sbuild build`로 봉인되고 `sbuild run`으로 돌아 응답한다(M3-A R1–R5와 같은 측정).
- **(c) 개발 루프:** 편집기의 시험 화면에서 시험이 돌고(`runTests`), 앱이 전달된 포트로 `127.0.0.1`에서만 접속되며(`portCheck`), 중단점에서 멈춰 변수를 읽는다(`debugRun`).
- **(d) 핫 리로드:** 감시 실행 작업으로 앱을 띄운 채 편집기에서 소스를 고쳐 저장하면, 전달된 포트의 응답이 새 값으로 바뀐다. 감시 도구는 그 언어에서 흔히 쓰는 것이다(6.4).
- **(e) Git 비교·병합:** M4의 비교와 충돌 풀기. 복호화한 내용으로 비교하므로 언어와 무관하다. M4 실측(Python 이미지)으로 모든 언어가 충족한다. 언어 마일스톤에서 따로 재지 않는다.

| 언어 | (a) 편집 | (b) 봉인 빌드·실행 | (c) 개발 루프 | (d) 핫 리로드 | (e) Git |
|---|---|---|---|---|---|
| Go | 충족(M2 B1 M4, M3-B B1·B10, 두 편집기의 `languageCheck`는 W9.2 실측) | 충족(M3-A) | 충족(시험·디버그 M3-B B1·B10, 포트 M5-A) | 충족(M5-A) | 충족 |
| Python | 충족(M2 B1 M4, M3-B 후속 B1, 두 편집기의 `languageCheck`는 W9.2 실측) | 충족(M3-A) | 충족(M3-B B1·B2·B10) | 충족(M5-A) | 충족 |
| Rust | 충족(M3-B B1·B10, 후속 #112, 두 편집기의 `languageCheck`는 W9.2 실측) | 충족(M3-A) | 충족(시험·디버그 M3-B B1·B10, 포트 M5-A) | 충족(M5-A) | 충족 |
| Node.js | 충족(M5-B1) | 충족(M5-B1) | 충족(M5-B1) | 충족(M5-B1, `node --watch`) | 충족 |
| C/C++ | 충족(M5-B2) | 충족(M5-B2) | 충족(M5-B2) | 충족(M5-B2, 셸 반복 감시) | 충족 |
| Java | 충족(M5-B3) | 충족(M5-B3) | 충족(M5-B3) | 충족(M5-B3, 셸 반복 감시) | 충족 |
| C# | 충족(M5-B4) | 충족(M5-B4) | 충족(M5-B4) | 충족(M5-B4, `dotnet watch`) | 충족 |

- Python은 Cursor에서 `anysphere.cursorpyright`가 함께 설치된다. 설정으로 언어 기능을 끈 상태를 M3-B에서 받아들였다(M3-B 설계 5.2). 그대로 둔다.
- **[W9.2 실측]** Go·Python·Rust의 (a)는 9.2 판정 중에 하네스 `languageCheck`로 잰 적이 없음을 찾아 다시 쟀다. Go·Python의 VS Code와 Rust의 두 편집기가 그런 칸이었다. Go·Python의 Cursor는 M2에서 쟀지만 그 뒤 묶음이 바뀌어 함께 쟀다. 2026-12-13–14에 Cursor와 VS Code 여섯 회차가 모두 통과했다(`docs/superpowers/reports/2026-12-14-w9-2-lang-check-e2e.md`, #196).
- **[M5-A 실측]** M5-A 표시는 `docs/superpowers/reports/2026-12-12-m5a-e2e.md`(Cursor 3.31.15, VS Code 1.150.0)다. 같은 실측에서 VS Code 1.150.0이 컨테이너에 붙은 창이면 설정과 상관없이 호스트의 git 자격 증명과 SSH 에이전트를 넘기고, 제품의 정리(`HOST_FORWARD_CLEANUP_SCRIPT`)가 git 자격 증명 통로를 지우지 못하는 것을 찾았다(보고서 "발견 1"). 언어와 상관없는 편집기 문제라 이 표의 칸에는 넣지 않았다. 요청자 결정(2026-12-12)대로 그 판의 편집 시작을 먼저 막았다가(PR #147), 컨테이너 안 감시기와 넓힌 정리를 넣고(PR #150, #151) 실측(`docs/superpowers/reports/2026-12-12-agent-host-forwarding-e2e.md`)을 거쳐 걷었다(PR #152). 0.2초 안팎의 틈은 남는다. **[2026-12-27 덧붙임]** 이 틈은 뒤의 설계(`2026-12-26-vscode-agent-host-block-design.md`)가 다룬다.

### 3.2 새 언어의 기본 선택

요청자가 승인한 기본값이다. 언어 마일스톤의 설계가 스파이크 결과로 바꿔야 하면 그 근거를 적고 요청자에게 다시 묻는다.

| 언어 | 선택 | 이유 |
|---|---|---|
| Node.js | TypeScript, npm. Node LTS 하나 | 상위 설계 7.3이 "Node.js(TypeScript)"다. npm은 공식 Node 이미지에 들어 있다 |
| Java | Maven, JDK 21(Eclipse Temurin) | 상위 설계 7.3이 "Java(Maven)"다. LTS 하나로 이미지와 언어 서버의 판을 맞춘다 |
| C# | .NET 10 SDK(현재 LTS) 하나 | 판을 둘로 하면 이미지가 두 배가 된다 |
| C/C++ | CMake, clang. 예제 하나에 `.c`와 `.cpp`를 함께 둔다 | clangd와 lldb 계열 디버거가 같은 도구 체인을 쓴다. Rust의 디버거(CodeLLDB)를 다시 쓸 수 있다 |

**[요청자 결정 2026-12-12]** C/C++ 디버거는 CodeLLDB가 아니라 이미지에 든 `lldb-dap`이다(M5 언어 설계 `2026-12-12-m5-languages-design.md` 5장, 9장 Q2). CMake와 clang은 그대로다. 위 이유 칸의 "CodeLLDB를 다시 쓸 수 있다"는 쓰지 않는다.

## 4. 우선순위

| 순위 | 일 | 크기 | 요청자가 정할 것 |
|---|---|---|---|
| P0 | **W1 완료 기준 기록**: 이 문서, 상위 설계 7.3·10장의 표시, README 로드맵 | 작음 | 이 문서의 승인 |
| P0 | **W1 필수 상태 검사**: `master`에 CI 잡을 필수·최신 상태 검사로 건다 | 설정 | 공유 설정이라 요청자의 허락 |
| P0 | **W2 M5-A**: 네 언어의 스파이크, 언어 목록을 하나로 모으기, 하네스 보강, 기존 세 언어의 보충 실측(포트, 핫 리로드) | 중간 | 없음 |
| P1 | **W3–W6 M5-B1–B4**: Node.js → C/C++ → Java → C# 순서로 언어마다 마일스톤 하나 | 언어마다 중간 | 스파이크가 3.2의 선택을 바꿔야 할 때. C#이 Cursor에서 불가능할 때(9장) |
| P1 | **W7 M6 클라우드 배포 검증**: M5와 나란히 간다(확장을 건드리지 않는다). **[2026-12-13]** 미룬다(오른쪽 칸) | 작음~중간 | Railway·Supabase 계정과 비용. **[2026-12-13]** 요청자가 Railway와 Supabase를 아직 도입하지 않고, 로컬(온프레미스) 서버 구현을 먼저 하기로 했다 |
| P1 | **W8 세션 중 낯선 파일 경고**: 세션이 열린 동안 클론의 낯선 항목(심은 `.gitattributes` 포함)을 주기적으로 찾아 알린다 | 작음 | 없음 |
| P1 | **W9 릴리스**: CLI 릴리스 워크플로(조건 16), 1단계 완료 판정, 첫 릴리스 | 작음 | ~~첫 릴리스의 시점~~ 요청자가 Claude와 Grok에게 맡겼다(10.1) |
| P2 | 배포 자격 증명(M3-A 11장), M4 후속(기록 보기, 이름 바꿈 짝짓기, 컨테이너 창 커밋), M3-B 후속(컨테이너가 클론에 직접 쓰지 않는 구조, `lldb-dap`, `sbuild test`, 대상 Dockerfile로 편집기 컨테이너, linux-arm64) | 각각 중간~큼 | 1단계 완료 뒤 다시 정한다. **[2026-12-14]** 순서는 요청자가 Claude의 권고대로 하기로 했다(7장 W10) |
| P3 | 상위 설계 11장의 남은 후보: 전역 검색, 결과물 난독화, 웹 관리 콘솔, SSO(OIDC), 외부 KMS/HSM, 오프라인 유예, CI/CD 서비스 계정, Remote-WSL/SSH, 증분 캐시 | — | 상위 설계대로 1단계 완료 뒤 다시 논의. **[2026-12-14]** 순서는 7장 W10(P2 다음) |

순서의 근거:

- **필수 상태 검사를 언어 작업보다 먼저 켠다.** 언어마다 `images/`(→ `sbuild-ui` 판)와 `ext-protocol`(→ `sbuild-workspace` 판)을 바꾼다. 클라우드나 경고 작업과 병렬로 돌면 같은 판으로 올린 두 PR이 둘 다 병합될 수 있다. 지금은 master push 뒤에야 알린다. **[2026-12-12]** 켰다(7장 W1 `[결과 2026-12-12]`). 이제 같은 판을 올린 두 번째 PR은 병합 전에 걸린다.
- **스파이크를 한꺼번에 맨 앞에서 한다.** C#은 Microsoft 확장을 Cursor에서 쓸 수 없어 대안이 Cursor에서 디버그까지 되는지가 가장 불확실하다. 안 되면 Q1(모든 언어)을 다시 정해야 하므로, 마지막에 알면 늦다. Java와 C#은 메모리도 크다(M3-B B7의 Rust가 3.01 GiB). 스파이크가 이 값도 잰다.
- **구현은 Node.js부터 한다.** 처음 조건의 이름을 닫고, 디버거(`js-debug`)와 TypeScript 언어 기능이 편집기에 들어 있을 가능성이 높아 공통 기반을 가장 싸게 시험한다. C/C++는 Rust의 디버거 결정을 다시 쓴다. Java는 Open VSX의 짝(`redhat.java`, `vscjava.vscode-java-debug`)이 알려져 있지만 이미지가 무겁다. C#은 라이선스 위험이 남아 마지막이다.
- **언어마다 마일스톤을 나눈다.** 한 마일스톤에 넣으면 C#의 막힘이 Node.js까지 멈춘다.
- **클라우드는 나란히 간다.** 서버와 문서만 건드리고, 확장 판과 부딪히지 않는다. 계정이 생길 때 시작한다. **[2026-12-13]** 요청자 결정으로 미룬다(10장).
- **배포 자격 증명은 1단계 밖이다.** 토큰과 마이그레이션을 바꾸는 위험 high 작업이고, 15분 정리 규칙을 자격 증명 폐기에 다시 묶는다(M3-A 11장). 1단계 완료 조건에 없다.

## 5. 접근

| | 접근 | 판단 |
|---|---|---|
| A | 공통 기반(M5-A) 하나, 그다음 언어마다 마일스톤 하나. 네 언어의 스파이크는 M5-A에서 한꺼번에 | **채택.** 위험을 먼저 알고, 언어끼리 서로 막지 않으며, 같은 수정을 네 번 하지 않는다 |
| B | 네 언어를 한 마일스톤에 | 기각. 한 언어의 막힘이 전체를 멈추고, PR과 실측이 너무 커진다 |
| C | 공통 기반 없이 언어마다 처음부터 끝까지 | 기각. 열 곳 넘는 목록을 언어마다 고치고, 판 충돌이 네 번 난다 |
| D | A와 같되 스파이크는 언어 마일스톤마다(C# 스파이크는 맨 끝) | 기각(Grok 원안). 가장 불확실한 것을 마지막에 안다 |

## 6. M5-A 설계 (공통 기반)

M5-A는 언어를 더하지 않는다. 네 언어를 더할 수 있는지 재고, 더하기 쉽게 만들고, 기존 세 언어의 빈칸(포트, 핫 리로드)을 채운다.

### 6.1 스파이크 S1–S4

버리는 프로토타입이다(`spikes/`나 스크래치 폴더, 시험 없음). 결과는 보고서 하나(`docs/superpowers/reports/<날짜>-m5a-spikes.md`)에 적는다. 평문은 시험용 예제 코드뿐이고, 결과에는 확장 ID, 판, 시간, 메모리, 참·거짓만 남긴다.

| | 언어 | 후보 | 정할 것 |
|---|---|---|---|
| S1 | Node.js | 편집기에 들어 있는 TypeScript 언어 기능과 `js-debug`. `node --watch` | 언어 기능이 컨테이너 쪽 확장 호스트에서 돌아 `/workspace`를 읽는지(UI 쪽이면 암호문을 본다). Cursor에서 `.ts` 중단점과 변수 확인. 따로 설치할 확장이 있는지 |
| S2 | C/C++ | `llvm-vs-code-extensions.vscode-clangd`. 디버거는 CodeLLDB(`vadimcn.vscode-lldb`, Rust에서 씀) 또는 LLVM `lldb-dap` | clangd가 이미지 안의 `compile_commands.json`(CMake)으로 도는지. 어느 디버거가 Cursor와 VS Code에서 멈추고 변수를 보이는지. clangd 서버 바이너리를 이미지에 둘지 확장이 받게 할지 |
| S3 | Java | `redhat.java`, `vscjava.vscode-java-debug`, 시험은 `vscjava.vscode-java-test` | Cursor 게시자 신뢰. 확장이 JDK를 따로 받는지(받으면 이미지의 JDK를 쓰게 하는 설정). Maven 의존성 캐시 경로. 색인과 디버그 중의 최대 메모리 |
| S4 | C# | Open VSX의 C# 언어 서버(`muhammad-sammy.csharp` 등)와 디버거 `netcoredbg`. Microsoft `ms-dotnettools.*`와 `vsdbg`는 쓰지 않는다 | Open VSX에 유지되는 언어 서버가 있고 Cursor에서 쓸 수 있는 라이선스인지. `netcoredbg`가 중단점에서 멈추고 변수를 보이는지. 시험 화면에 `dotnet test`가 보이는지. `dotnet watch`. 최대 메모리 |

공통으로 잴 것(네 언어 모두):

- Cursor와 VS Code(1.144 이상, 실측 하한) 각각에서 (a)·(c)가 되는가. 언어 서버가 컨테이너 쪽에서 도는가.
- Cursor의 엔진 판(1.128)에 맞는 확장 판이 Open VSX에 있는가. 없으면 고정 VSIX로 넣을 판.
- 게시자 신뢰를 몇 번 묻는가(M3-B B9).
- 확장이 설치나 활성화 때 인터넷에서 무엇을 더 받는가(프록시 환경, M3-B B8).
- 컨테이너 최대 메모리.
- 의존성 캐시로 둘 경로(Maven `~/.m2/repository`, npm `~/.npm/_cacache`, NuGet `~/.nuget/packages` 등). 그 안에 평문 소스나 빌드 결과가 들어가지 않는지(M3-B B4처럼 pip의 자기 휠 같은 경우).

판정: 어느 언어든 Cursor에서 (a) 또는 (c)를 Microsoft 전용 확장 없이 할 수 없으면, 그 언어 마일스톤을 시작하기 전에 요청자에게 묻는다(9장).

**[M5-A 스파이크]** (2026-12-12, `docs/superpowers/reports/2026-12-12-m5a-spikes.md`) 네 언어 모두 Cursor 3.31.15와 VS Code 1.150.0에서 (a)와 (c)의 시험·디버그가 Microsoft 전용 확장 없이 됐다. 판정에 걸리는 언어는 없다. 3.2의 선택은 바꾸지 않는다.
- **언어 서버:** 모두 컨테이너 쪽 확장 호스트에서 돌았다(`tsserver`, `clangd`, jdt.ls, Roslyn LS·OmniSharp).
- **고정 VSIX:** Cursor에는 필요 없다. VS Code에는 C#의 `muhammad-sammy.csharp`(linux-x64)만 필요하다(VS Code 마켓에 없음).
- **언어 마일스톤이 정할 것:**
  - C/C++: 디버거 선택(`lldb-dap`이면 기본 seccomp 때문에 실행 설정에 `target.disable-aslr false`가 있어야 함, CodeLLDB도 됨).
    **[M5-B2 실측]** 디버거는 `lldb-dap`이다(요청자 결정 2026-12-12). 이미지의 `lldb-dap` 19는 `target.disable-aslr false`만으로는 시작하지 않았고, 실행 요청의 `disableASLR: false`도 함께 있어야 했다(llvm-project#94338). 두 키를 Machine 설정에 둔다(M5 설계 5장 `[M5-B2 실측]`, `docs/superpowers/reports/2026-12-13-m5b2-e2e.md` 발견 1).
  - Java: 이미지의 Maven 판(3.8.7의 기본 컴파일러 플러그인이 `release`를 무시함), `mvn install`이 캐시에 자기 산출물을 넣는 것.
    **[M5-B3 실측]** Temurin 기반에 Maven 3.9.16만 복사하고, 분할 로컬 저장소(`MAVEN_ARGS=-Daether.enhancedLocalRepository.split=true`)로 캐시 볼륨에는 받은 것만 둔다. 두 편집기에서 `mvn install` 뒤 자기 jar는 `installed/`(tmpfs)에만 있었고, 캐시 볼륨에서 canary는 0건이었다(M5 설계 6장 `[M5-B3 실측]`, `docs/superpowers/reports/2026-12-13-m5b3-e2e.md`).
  - C#: 시험 화면용 확장(언어 확장에 Testing API가 없어 `nifty.nifty-dotnet`으로 잼), OmniSharp(첫 활성화 때 내려받음)와 Roslyn LS(메모리 큼) 중 무엇을 쓸지.
    **[M5-B4 실측]** 언어 서버는 Roslyn LS, 시험 화면은 `nifty.nifty-dotnet`이다(요청자 결정 2026-12-12, M5 설계 9장 Q1). 두 편집기에서 시험 항목 6, 통과 1, 실패 1(canary)이었다. 새 프로필의 첫 세션부터 확장 폴더에 `.omnisharp`가 없었다. 컨테이너 최대 메모리는 Cursor 1.71 GiB, VS Code 2.00 GiB로 Docker 권장 2.5 GiB 안이다(M5 설계 7장 `[M5-B4 실측]`, `docs/superpowers/reports/2026-12-13-m5b4-e2e.md`).
- **최대 메모리:** Java 2.12 GiB(언어·시험까지 돈 회차), C# 2.09 GiB, Node.js 1.75 GiB, C/C++ 1.46 GiB.
- **canary:** 확장 볼륨과 의존성 캐시 후보 폴더(`~/.m2`, `~/.nuget`, `~/.cache` 등)에서 0건이었다. `~/.npm`은 편집기 없이 따로 확인해 0건이었다.

### 6.2 언어 목록을 하나로 모으기

지금 언어 목록이 있는 곳:

| 곳 | 무엇 |
|---|---|
| `packages/ext-protocol/src/project-config.ts` | `BUILTIN_DEV_IMAGES`, `DEV_CACHE_NAMES` |
| `packages/ext-ui/src/container.ts` | `DEV_CACHE_TARGETS`(캐시 이름 → 컨테이너 경로), `machineSettings`의 언어별 키 |
| `packages/ext-ui/src/local-window.ts` | `pickDevImage`의 고르기 목록과 설명 |
| `packages/ext-ui/src/extension-bundles.ts` | `languageBundle`, `pulledAlong` |
| `packages/ext-ui/src/dev-queue.ts` | `FIXTURE_LANGS` |
| `images/test-images.mjs`, `scripts/pack-dev-images.mjs` | `LANGS`와 언어별 이미지 계약 검사 |
| `scripts/e2e/m3a.mjs` | 기본 `--targets rust,go,python` |
| `packages/ext-ui/scripts/copy-resources.mjs` | `IMAGE_DIRS`. 여기 없는 `images/dev-<id>`는 VSIX에 들어가지 않는다 |
| `packages/ext-ui/src/dev-queue.ts` | `fixtureFiles`(Go·Python이 아니면 모두 Rust로 처리하는 `else`), `CANARY_SUFFIXES`(`.go`·`.py`·`.rs`·`.txt`) |
| 시험 | "없는 언어"의 예로 `java`를 쓰는 곳: `packages/ext-ui/test/container.test.ts`(라벨 `io.sbuild.lang=java` 거부), `dev-queue.test.ts`(`startEditing`·`canaryFixture`·`probe`의 `answers.devImage`에서 `java` 거부), `repo.test.ts`(`sbuild.devImage java` 무시) |
| 문서 | `docs/extension.md`의 이미지 표, `docs/operations/offline-mirror.md`의 이미지 이름, `examples/README.md` |

바꿀 것:

- **언어 목록의 원천을 하나로 한다.** 언어 ID와 그 언어의 캐시 이름이 원천에 있고, `DEV_CACHE_NAMES`·`FIXTURE_LANGS`와 스크립트의 `LANGS`가 거기서 나온다. 스크립트(.mjs)도 읽어야 하므로 JSON으로 둔다. `run-flags.json`을 `images/test-images.mjs`가 읽는 것과 같은 방식이다. 파일의 자리와 이름은 구현자 재량이다.
  - **[설계자 판단]** JSON을 import하면 타입이 `string[]`로 넓어져 타입 검사가 빠진 언어를 잡지 못한다. 그래서 타입이 필요한 TS 쪽 목록(`BUILTIN_DEV_IMAGES`의 리터럴 튜플)은 남기고, 그 목록이 JSON과 같은 순서·같은 값이라는 것을 시험으로 고정한다. 코드 생성 단계는 두지 않는다. 목록이 둘이지만 어긋나면 시험이 실패하므로 원천은 JSON 하나다.
- **확장 쪽의 언어별 값은 언어마다 한 항목으로 모은다**: 고르기 설명, 캐시 이름 → 경로, 확장 묶음(편집기·아키텍처별, 고정 VSIX도 편집기별), 함께 설치되는 확장, 그 언어가 더하는 Machine 설정 키. 새 언어는 항목 하나를 더한다. 항목 표는 언어 ID의 리터럴 유니온을 키로 하는 `Record`로 두어, 빠진 언어는 타입 검사가 잡는다.
- **[설계자 판단] Machine 설정은 지금처럼 모든 컨테이너에 한 벌이다.** 언어 항목은 자기 키를 내고, `machineSettings()`는 모든 언어의 키를 합쳐 쓴다. 지금 `machineSettings()`는 언어를 받지 않고, 로컬 창이 컨테이너를 띄운 직후 쓴다(`local-window.ts`). 언어별로 나누는 것은 동작을 바꾸는 일이라 이 정리에서 하지 않는다. 확장이 없는 컨테이너에서 언어 확장의 키는 아무 일도 하지 않는다.
  - 위험은 이름공간이 없는 키다. 언어 항목이 `files.exclude`나 `editor.tabSize` 같은 편집기 전역 키를 내면 모든 컨테이너에 걸린다. 그래서 언어 항목의 키는 그 언어 확장의 설정 접두사(예: `go.`, `basedpyright.`, `python.`, `cursorpyright.`)만 쓸 수 있고, 시험이 언어 항목마다 허용 접두사 밖의 키를 거부한다. 편집기 전역 키는 지금처럼 공통 부분에만 둔다. 언어끼리 키가 겹쳐도 시험이 실패한다.
- **언어별 분기는 빠진 경우를 타입 검사가 잡는 모양으로 바꾼다.** `fixtureFiles`의 `else`처럼 모르는 언어를 다른 언어로 처리하는 분기를 두지 않는다. 실측 예제의 canary 파일(확장자, 일부러 실패하는 시험의 모양)도 언어 항목에 둔다. `CANARY_SUFFIXES`는 그 항목에서 나온다.
- **`copy-resources.mjs`의 `IMAGE_DIRS`도 원천에서 나온다.** 이미지 폴더가 VSIX에 빠지면 그 언어는 설치한 확장에서 이미지를 만들지 못한다.
- **"없는 언어"의 예는 언어 목록에 들어갈 리 없는 이름으로 바꾼다**(예: `cobol`). 지금 `java`를 쓰는 시험 다섯 곳은 Java를 더하는 순간 거꾸로 실패한다. 2.3에서 함께 고친다.
- **동작은 바꾸지 않는다.** 세 언어의 묶음, 합친 설정, 캐시 경로, 고르기 순서와 문구, 실측 예제 파일이 지금과 같아야 한다. 정리 전에 이것을 시험으로 먼저 고정한다.
- **언어 목록에 있는데 이미지 폴더(`images/dev-<id>/Dockerfile`, `LABEL io.sbuild.lang=<id>`), 두 편집기의 확장 묶음, 고르기 항목, 그 언어가 선언한 캐시 이름마다의 경로 중 하나라도 없으면 시험이 실패한다.** 캐시는 없어도 된다(선언한 것에만 경로가 있어야 한다). 언어를 반만 더한 PR이 통과하지 못하게 한다.
- **[설계자 판단] 언어는 "등록 PR" 하나로 목록에 들어간다.** 그 PR에 이미지, 목록 항목, 묶음, 캐시, 설정 키, 고르기 항목, 이미지 계약 검사가 함께 있다(7장 n.2). 예제와 실측 예제는 그 뒤 PR이다. 등록 PR이 병합되면 실측 전이라도 고르기 목록에 그 언어가 보인다. ~~릴리스는 아직 없으므로 사용자에게 나가지 않는다.~~ 고르기 목록에서 언어를 숨기는 상태(언어별 "미리보기" 표시 같은 것)는 두지 않는다. ~~요청자가 첫 릴리스를 1단계 완료 판정(9.2) 전에 내기로 하면(10장), 그때 실측을 마치지 않은 언어는 릴리스 노트에 "실측 전"으로 적는다.~~ **[10.1 결정 2026-12-12]** 첫 릴리스는 네 언어의 실측과 9.2 보고서 뒤에 낸다(10.1 게시 조건 2, 4). 그래서 첫 릴리스에는 실측 전인 언어가 없다. 10.1의 "미리보기 릴리스"는 GitHub의 pre-release 표시이고, 이 언어 숨김 상태와 다르다. **[W9.3]** 2026-12-14에 첫 릴리스가 나갔으므로 "릴리스는 아직 없으므로"는 더 맞지 않는다. ~~새 언어의 등록 PR과 다음 릴리스의 순서는 다음 언어를 더할 때 정한다.~~ **[설계자 판단 2026-12-14]** 이제 등록 PR이 병합된 뒤 그 언어의 실측(n.5)이 끝나기 전에 릴리스를 내면, 실측 전인 언어가 사용자에게 나간다. 그래서 10.1 게시 조건 2의 고르기 목록 부분("고르기 목록에 실측 전인 언어가 없는 커밋에서 낸다")을 그 뒤의 모든 릴리스에 둔다(10.1 "두 번째 릴리스부터"). **릴리스는 고르기 목록의 모든 언어가 n.5 실측을 통과한 커밋에서 낸다.** 통과는 병합된 실측 보고서가 그 언어를 통과로 판정한 것이다. 등록 PR은 그대로 먼저 병합해도 된다. 그 언어의 보고서가 통과로 병합될 때까지 릴리스를 내지 않으면 된다. 실측 전인 언어가 있는데 다른 수정(10.1 게시 조건 5의 보안 수정 포함)을 급히 내야 하면 요청자에게 묻는다. 등록 PR 전의 커밋에서 갈라 내는 것은 급한 수정의 길이 아니다. 그 커밋에는 `master`의 다른 수정이 없다. 언어 숨김 상태는 여전히 두지 않는다. 근거는 둘이다. 실측 전인 언어를 사용자에게 내지 않는 것은 10.1 게시 조건 2의 까닭과 같다. 숨김 상태를 두지 않는 것은 이 항목 앞부분의 판단과 같다. 숨김 상태는 목록·묶음·이미지 셋에 걸친 새 상태라 비용이 크고, 릴리스 시점을 맞추는 비용은 기다림뿐이다.
- `ext-protocol`을 바꾸므로 `sbuild-workspace` 판을 올린다(AGENTS.md).
- 이미지 계약 검사(`test-images.mjs`의 언어별 `run` 줄)는 언어별 함수로 남긴다. 목록에 있는데 검사 함수가 없으면 실패한다.
- **스크립트의 언어 목록과 언어별 검사는 부작용 없이 import할 수 있는 모듈로 뺀다.** 지금 `images/test-images.mjs`는 불러오자마자 이미지를 빌드하고, `scripts/pack-dev-images.mjs`는 `process.exit`을 부르며, 둘 다 `LANGS`를 내보내지 않는다. 그래서 그대로는 `node --test`로 시험할 수 없다. 실행 부분은 그 모듈을 불러 쓰는 얇은 진입점으로 남긴다.

**[M5-A 구현]** (Task 2)
- **원천과 항목:**
  - 원천은 `packages/ext-protocol/src/languages.json`(`[{ id, caches }]`)이다. `packages/ext-protocol/test/languages.test.ts`가 `BUILTIN_DEV_IMAGES`·`DEV_CACHE_NAMES`와 같음을 고정한다.
  - 언어 항목은 `packages/ext-ui/src/languages.ts`의 `LANGUAGES`다. `languageBundle`, `pulledAlong`, `devCacheTarget`, `machineSettings`, 고르기 목록이 이 표를 읽는다.
  - 빠진 것은 `languageProblems`가 이름으로 알린다. 이미지, 라벨, 항목, 고르기 설명, 캐시 경로, 접두사 밖 설정 키를 본다.
- **canary 모양은 언어 항목이 아니라 하네스 쪽 `dev-queue.ts`의 `CANARY_FIXTURES`에 둔다.** 실측 예제의 canary는 개발 빌드에만 들어가는 하네스 코드다. 제품 모듈에 두면 기본 번들에 따라 들어간다.
  - `CANARY_FIXTURES`도 언어 ID를 키로 하는 `Record`라, 빠진 언어는 타입 검사가 잡는다.
  - `CANARY_SUFFIXES`는 큐 구문 분석의 리터럴 유니온 타입으로 남긴다. 시험이 그 값이 `CANARY_FIXTURES`의 접미사 뒤에 `.txt`를 붙인 것과 같음을 고정한다. `.txt`는 언어 접미사가 아니라, 코드가 아닌 `canaryWrite` 파일의 접미사다.
- **확장 묶음이 비어도 등록을 막지 않는다**(위 "두 편집기의 확장 묶음"을 바꿈). Node.js는 편집기에 들어 있는 TypeScript 기능과 디버거만으로 될 수 있다(스파이크 S1). 그때 "묶음이 비면 실패"는 맞는 등록을 막는다. 항목이 있는지는 `Record` 타입과 `languageProblems`가 본다.

**[M5-A 구현]** (Task 3)
- **스크립트의 언어 목록:** `scripts/lib/languages.mjs`가 원천 JSON을 읽어 `LANGUAGES`, `LANGS`, `IMAGE_DIRS`를 내보낸다. 불러올 때 JSON을 읽는 것 말고는 하지 않는다. `images/test-images.mjs`, `scripts/pack-dev-images.mjs`, `packages/ext-ui/scripts/copy-resources.mjs`, `scripts/e2e/m3a.mjs`(`--targets` 기본값)가 이것을 읽는다. `m3a.mjs`의 기본 순서는 `rust,go,python`에서 목록 순서(`go,python,rust`)로 바뀐다.
- **이미지 계약 검사는 언어별 함수 대신 데이터로 둔다**(위 "언어별 함수로 남긴다"를 바꿈). `images/image-checks.mjs`의 `TOOL_CHECKS`가 언어마다 `[명령 인자, 정규식]` 목록이다. `checkTools`는 그 목록을 돌리고, 마지막 `ps -e` 검사와 기록 형식은 그대로다. 함수 대신 데이터라서 `node --test`로 불러 비교할 수 있다.
  - `images/image-checks.test.mjs`가 `TOOL_CHECKS`의 키가 언어 목록과 같은 집합임을 고정한다. 목록에 있는데 검사가 없으면 이 시험이 실패한다. 세 언어의 검사는 옮기기 전과 같은 명령, 같은 정규식(`source`·`flags`)임도 고정한다.
  - `scripts/lib/languages.test.mjs`는 `IMAGE_DIRS`의 폴더가 모두 있고 `dev-*` 폴더마다 `Dockerfile`이 있음을 본다.
  - 두 시험은 CI의 `node --test` 줄로 돈다.

### 6.3 하네스 보강

- **응답 확인:** `portCheck`는 지금 `127.0.0.1`로 접속되는지, 다른 IPv4 주소로는 안 되는지, Docker가 아무것도 게시하지 않았는지를 본다(`packages/ext-ui/src/dev-harness.ts`). 이 검사는 그대로 두고, 응답 본문의 기대값을 받을 수 있게 더한다. 기대값은 예제가 내는 표식이다. 평문 소스나 canary는 넣지 않는다. 응답 본문은 결과에 남기지 않고, 맞음·틀림과 시간만 더한다.
- **핫 리로드 단계:** 감시 실행 작업을 돌린 채 소스 한 줄을 바꿔 저장하고(`writeFile`이나 편집기 편집), `portCheck`의 기대값이 새 값이 될 때까지 기다린다. 걸린 시간을 남긴다. 단계를 새로 둘지, 있는 단계(`runTask`, `writeFile`, `portCheck`)를 이어 붙일지는 구현자 재량이다.
- **Go·Rust 예제에 서버 작업을 더한다.** 지금 포트를 잰 것은 Python의 `m3b-serve`뿐이다.

### 6.4 기존 세 언어의 감시 실행

감시 도구는 그 언어 사용자가 흔히 쓰는 것으로 고른다. 제품 개발 이미지에 측정만을 위한 패키지를 더하지 않는다. 예제 프로젝트의 의존성이나 예제의 작업으로 넣는다.

| 언어 | 후보 |
|---|---|
| Go | 예제의 작업이 셸 반복으로 `go run`을 다시 띄움, 또는 `air` 같은 도구를 예제 의존성으로 |
| Python | 표준 라이브러리 서버를 쓰는 예제라면 셸 반복, 또는 `watchfiles`를 예제 의존성으로 |
| Rust | `cargo watch` 대신 셸 반복(새 도구를 이미지에 넣지 않는다) |
| Node.js | `node --watch`(내장) |
| Java | Maven 플러그인이나 셸 반복(S3에서 정함) |
| C# | `dotnet watch`(SDK 내장) |
| C/C++ | 셸 반복으로 CMake 빌드와 실행(S2에서 정함) |

셸 반복은 파일 감시 이벤트가 아니라 주기적 확인일 수 있다. 그래서 적어도 한 언어는 이벤트 기반 감시로 잰다. M5-A는 언어를 더하지 않으므로, 그 측정은 M5-B1(Node.js의 `node --watch`, inotify)의 실측(7장 W3의 n.5)이 맡는다. 컨테이너 tmpfs에 편집기가 직접 쓰므로 이벤트는 언어와 무관하다(상위 설계 7.4). 조건 12는 그 측정이 끝나야 모든 언어에서 충족으로 본다.

**[M5-B1 실측]** 이벤트 기반 감시(`node --watch`)를 Cursor와 VS Code에서 쟀다. 저장 뒤 0.6–3.8초 안에 실행 중인 앱의 응답이 바뀌었다(`docs/superpowers/reports/2026-12-12-m5b1-e2e.md`). 그래서 이벤트가 컨테이너에 닿는지는 언어마다 다시 재지 않는다. 위 문장은 이 측정이 조건 12의 전제라는 뜻이다. 이것만으로 조건 12가 충족되지는 않는다. 이 측정 때 Java·C#·C/C++의 핫 리로드 방식은 아직 이미지와 예제에 없었다. 그래서 조건 12는 그 세 언어의 3.1 (d)가 통과할 때까지 "부분"이다(C/C++는 M5-B2, Java는 M5-B3에서 통과했다. 아래).

**[M5-B2 실측]** C/C++는 셸 반복 감시(`m3b-watch.sh`, 1초마다 수정 시각을 비교해 다시 빌드하고 재시작)로 쟀다. 두 편집기에서 저장 뒤 1.5–3.6초 안에 실행 중인 앱의 응답이 바뀌었다(`docs/superpowers/reports/2026-12-13-m5b2-e2e.md`). 조건 12는 Java·C#의 3.1 (d)가 남아 "부분"이다.

**[M5-B3 실측]** Java도 셸 반복 감시(`m3b-watch.sh`가 `javac`로 다시 컴파일하고 재시작)로 쟀다. 두 편집기에서 저장 뒤 1.5–1.7초 안에 실행 중인 앱의 응답이 바뀌었다(`docs/superpowers/reports/2026-12-13-m5b3-e2e.md`). Maven 플러그인은 쓰지 않는다. 조건 12는 C#의 3.1 (d)가 남아 "부분"이다.

**[M5-B4 실측]** C#은 SDK 내장 감시(`dotnet watch`, `DOTNET_WATCH_RESTART_ON_RUDE_EDIT=1`)로 쟀다. 두 편집기에서 저장 뒤 1.5–1.7초 안에 실행 중인 앱의 응답이 바뀌었다(`docs/superpowers/reports/2026-12-13-m5b4-e2e.md`). 일곱 언어의 3.1 (d)가 모두 통과해 조건 12는 "충족"이다.

### 6.5 보충 실측

- Go, Python, Rust 각각: (c)의 포트, (d)의 핫 리로드. Cursor와 VS Code 둘 다.
- 기존 큐(`scripts/e2e/m3b/queue-<언어>.json`)에 단계를 더해 잰다. 편집기는 한 번에 하나만 띄운다.
- 보고서: `docs/superpowers/reports/<날짜>-m5a-e2e.md`. 3.1 표의 칸을 채운다.

## 7. 작업 분해 (WBS)

번호는 `<묶음>.<작업>`이다. 3단계 작업 하나가 PR 하나다. "첫 실패 시험"은 그 PR에서 구현보다 먼저 쓰는 시험이다. 문서·설정·스파이크·실측처럼 시험이 없는 작업은 그 근거를 적는다.

### W1 완료 기준 (P0)

| 번호 | 작업 | 첫 실패 시험 또는 근거 | 선행 |
|---|---|---|---|
| 1.1 | 이 문서. 상위 설계 7.3·10·10.5장에 이 문서를 가리키는 표시. README·README.ko 로드맵 | 문서뿐 | — |
| 1.2 | `master` 필수·최신 상태 검사(CI 잡 이름) | 설정. 켠 뒤 같은 판을 올린 두 시험 PR 중 뒤의 것이 막히는지 본다 | 요청자 허락 |

**[결과 2026-12-12]** 요청자의 허락으로 1.2를 켰다. master 규칙(ruleset `PRIMARY`)에 GitHub Actions의 `test`, `server-image`, `cli-docker`, `linux-suite`를 필수·최신 상태 검사로 더했다. 처음 걸린 PR #149에서 검사가 도는 동안 `BLOCKED`, 모두 통과한 뒤 `CLEAN`이었다. 이것은 잡 이름이 맞게 읽혀 검사가 요구된다는 것까지만 보인다. "최신"(`strict_required_status_checks_policy: true`)은 규칙 API(`rules/branches/master`)로 확인했다.

같은 판을 올린 두 시험 PR은 만들지 않았다. 앞의 것을 `master`에 병합해야 하기 때문이다. 그래서 1.2의 판정은 둘로 나뉜다. 하나는 뒤의 PR이 `master`를 받기 전에는 막히는지다. 이것은 M5-B1 Task 1과 Task 2가 나란히 갈 때 본다. 다른 하나는 `master`를 받은 뒤 같은 판이 `check-ws-bump`에 걸리는지다. 이것은 실제 PR로 재지 않았다. 근거는 그 검사의 시험(`scripts/lib/ws-bump.test.mjs`)과 merge-base 판과 비교하는 코드(`scripts/check-ws-bump.mjs`)뿐이다.

**[실측 2026-12-14]** 뒤의 판정(기준을 받은 뒤 `check-ws-bump`에 걸리는지)을 실제 PR로 쟀다. `master`에 병합하지 않으려고 시험 기준 브랜치 `test/ws-bump-base`(`master` `fad2e3f`)를 썼다. CI의 `pull_request`에는 기준 브랜치 거름이 없다. `check-ws-bump`는 `merge-base(origin/<기준 브랜치>, HEAD)`와 비교한다. `pull_request`에서 `actions/checkout`의 HEAD는 PR의 병합 커밋(`refs/pull/N/merge`)이므로, 그 merge-base는 기준 브랜치의 끝이다.

1. 두 PR을 그 기준에 열었다.
   - #199(A)와 #200(B) 모두 `sbuild-workspace`를 0.3.24로 올리고, 묶음 입력의 주석 한 줄을 바꿨다.
   - 처음 CI에서는 둘 다 `check-ws-bump: ok (1 bundle inputs changed, 0.3.23 -> 0.3.24)`였다.
2. A를 기준에 병합했다(03:35:26Z).
3. B에 기준을 받았다. 다시 돈 CI의 `test` 잡이 그 단계에서만 실패했다: `check-ws-bump: bundle inputs changed but the version is unchanged (0.3.24)`.

`master`에서는 필수·최신 상태 검사 때문에 B가 기준을 받고 CI를 다시 돌아야 병합된다. 그래서 같은 판의 두 번째 PR은 병합 전에 걸린다. 앞의 판정(기준을 받기 전에 막히는지)은 규칙 API의 `strict_required_status_checks_policy: true`가 근거다. 시험 기준 브랜치에는 규칙이 없어 이 실측으로는 재지 않았다. 측정 뒤 B와 시험 기준 브랜치는 지웠고, 병합된 A의 브랜치는 남겼다(AGENTS.md "작업 방식").

### W2 M5-A 공통 기반 (P0)

| 번호 | 작업 | 첫 실패 시험 또는 근거 | 선행 |
|---|---|---|---|
| 2.1 | M5-A 구현 계획(`docs/superpowers/plans/`) | 문서뿐 | 1.1 |
| 2.2 | 스파이크 S1–S4와 보고서. 이 문서 6.1과 3.2에 결과 반영 | 스파이크는 시험 없이 버린다(AGENTS.md "spikes/") | 2.1 |
| 2.3 | 언어 목록 원천과 확장 쪽 언어 항목(6.2). `sbuild-workspace` 판 올림 | `packages/ext-ui/test/languages.test.ts`: 목록의 모든 언어에 이미지 폴더·라벨, 캐시 경로, 두 편집기의 묶음, 고르기 항목이 있다. 세 언어의 묶음·설정·캐시 경로·고르기 목록이 지금 값과 같다. 목록에만 있는 가짜 언어는 실패한다. `packages/ext-protocol/test/`의 같은 목록 시험 | 2.1 |
| 2.4 | 스크립트가 같은 원천을 읽음(`test-images.mjs`, `pack-dev-images.mjs`, `m3a.mjs`의 기본 대상, `copy-resources.mjs`의 `IMAGE_DIRS`). 언어 목록과 언어별 검사를 부작용 없는 모듈로 뺌(6.2) | 그 모듈의 `node --test` 시험(`packages/ext-ui/scripts/pinned.test.mjs`와 같은 방식): 원천의 모든 언어에 계약 검사 함수가 있고, 함수가 없는 언어는 실패한다. `IMAGE_DIRS`가 `common`과 원천의 모든 `dev-<id>`다. 새 시험 파일은 같은 PR에서 `ci.yml`의 `node --test` 줄에 더한다 | 2.3 |
| 2.5 | 하네스: `portCheck`의 응답 기대값, 핫 리로드 단계(6.3) | `packages/ext-ui/test/dev-queue.test.ts`: 새 필드와 단계를 받고, 범위 밖 값과 canary 필드를 거부한다. 판정 논리는 `vscode` 없는 모듈에 두고 그 시험을 먼저 쓴다 | 2.1 |
| 2.6 | Go·Rust 예제의 서버 작업, 세 언어의 감시 실행 작업(6.4), 큐 단계 | `dev-queue.test.ts`의 `M3-B queue templates` 묶음(`<파일> parses`): 새 단계가 든 큐를 2.5의 파서가 받기 전에는 실패한다 | 2.5 |
| 2.7 | 보충 실측과 보고서(6.5) | 실측. 3.1 표의 Go·Python·Rust (c)·(d) | 2.4, 2.6 |
| 2.8 | M5 언어 설계(`docs/superpowers/specs/`): 2.2의 결과로 네 언어의 이미지, 묶음, 예제, 캐시, 실측 기준 | 문서뿐 | 2.2 |

### W3–W6 언어 마일스톤 (P1)

M5-B1 Node.js, M5-B2 C/C++, M5-B3 Java, M5-B4 C#. 언어마다 같은 틀이다. 언어마다 계획을 따로 쓴다.

| 번호(n=3–6) | 작업 | 첫 실패 시험 또는 근거 | 선행 |
|---|---|---|---|
| n.1 | 그 언어의 구현 계획 | 문서뿐 | 2.8 |
| n.2 | **등록 PR**(6.2): 개발 이미지 `images/dev-<id>`, 언어 목록 항목, 확장 묶음과 설정 키(필요하면 편집기별 고정 VSIX), 의존성 캐시(있으면), 고르기 항목, 이미지 계약 검사. `sbuild-ui`·`sbuild-workspace` 판 올림 | 먼저 언어 목록 JSON에만 새 ID를 더한다. 2.3의 `languages.test.ts`(이미지·묶음·고르기·캐시 경로 없음)와 2.4의 스크립트 시험(계약 검사 함수 없음)이 실패한다. 이어서 `extension-bundles.test.ts`에 그 언어의 두 편집기 묶음, 아키텍처별 생략, 함께 설치되는 확장의 안내 문구를, `container.test.ts`에 캐시 이름 → 경로를 기대값으로 쓴다. 고정 VSIX면 `packages/ext-ui/scripts/pinned.test.mjs`의 해시·판 검사. 이미지 계약(도구 판, 읽기 전용 루트, tmpfs, 고정 진입점으로 기동)은 `pnpm images:test` | n.1, 2.3, 2.4 |
| n.3 | `examples/<id>`와 `examples/schrodinger.yml` 대상 | `packages/cli/test/`의 `targets` 파서 시험에 그 예제의 `schrodinger.yml` 조각을 넣는다(엄격 검사 통과). 봉인 빌드·실행은 `cli-docker` 잡과 `m3a.mjs`로 잰다 | n.1 |
| n.4 | 실측 예제(`scripts/e2e/fixtures/m3b/<id>`, `.vscode/launch.json`·`tasks.json`, 감시 실행 작업)와 큐 `queue-<id>.json` | `dev-queue.test.ts`: 새 언어의 `canaryFixture`와 `fixtureFiles` 기대값(언어 항목의 canary 모양), `M3-B queue templates`의 `queue-<id>.json parses` | n.2, n.3 |
| n.5 | 실측과 보고서: (a)–(d), 조건 3·13, 평문 위치, 게시자 신뢰, 메모리, 의존성 캐시의 canary. **M5-B1(Node.js)은 (d)를 이벤트 기반 감시(`node --watch`)로 잰다**(6.4) | 실측. 두 편집기 | n.4 |
| n.6 | 실측 뒤 남은 문서: README 로드맵, `docs/operations/plaintext-locations.md`(새 편집기 기록이 있으면). `docs/extension.md`, `docs/operations/offline-mirror.md`, `examples/README.md`는 n.2–n.4의 각 PR에서 고친다 | 문서뿐 | n.5 |

### W7 M6 클라우드 배포 검증 (P1, 요청자: 계정)

| 번호 | 작업 | 첫 실패 시험 또는 근거 | 선행 |
|---|---|---|---|
| 7.1 | 스파이크: 같은 서버 이미지를 Railway에 올리고 Supabase의 트랜잭션 풀러(6543)와 세션 풀러(5432)에 붙임. `sslmode`, `REQUIRE_HTTPS`, `TRUST_PROXY`. 마이그레이션 두 번, 로그인, 빌드·실행 토큰, 편집 세션 | 스파이크. 결과로 7.2가 필요한지 정한다 | 요청자의 계정 |
| 7.2 | (필요하면) 서버 수정: DB 연결의 TLS·연결 수 설정, 마이그레이션 동시 기동 막기 | `packages/server/test/pool.test.ts`(설정 → 풀 옵션), `packages/server/test/migrate.test.ts`(두 서버가 동시에 기동해도 각 마이그레이션이 한 번만 적용된다, 실제 PostgreSQL). 위험 high: 요청자 허락 뒤 병합 | 7.1 |
| 7.3 | 운영 문서 `docs/operations/`의 클라우드 배포 절차, `.env.example` | 문서뿐 | 7.1 |
| 7.4 | 실측 보고서: 조건 8. 그 보고서의 절차로 편집 세션 하나와 봉인 빌드·실행 하나 | 실측 | 7.3, (했다면) 7.2 |

### W8 세션 중 낯선 파일 경고 (P1)

| 번호 | 작업 | 첫 실패 시험 또는 근거 | 선행 |
|---|---|---|---|
| 8.1 | 세션이 열린 동안 일정 간격으로 클론을 검사(`scanClone`, `packages/ext-ui/src/clone-check.ts`)하고, 기준에 없던 항목(심은 `.gitattributes` 포함)이 생기면 개수만 담아 로컬 창에 알린다. 세션 끝 검사와 같은 기준을 쓴다. `docs/extension.md` "호스트 git"의 한계 문단을 고친다 | `packages/ext-ui/test/session-scan.test.ts`: 가짜 시계로, 세션 시작이 검사를 예약하고, 심은 항목이 끝내기 전에 경고 코드를 내고, 같은 항목으로 두 번 알리지 않고, 세션 끝이 타이머를 지운다. 알림에 경로가 없다 | — |
| 8.2 | 실측: 컨테이너 안에서 `/repo/.gitattributes`를 심어(`containerCheck`) 세션 중 경고가 뜨는지. ~~M4 E6의 심기(`plantHost`)~~는 호스트 쪽 하네스가 클론에 직접 써서 위협의 길(컨테이너 → 쓰기 가능한 `/repo`)을 지나지 않으므로 바꿨다(W8 계획) | 실측 | 8.1 |

### W9 릴리스 (P1)

| 번호 | 작업 | 첫 실패 시험 또는 근거 | 선행 |
|---|---|---|---|
| 9.1 | CLI 릴리스 워크플로: 릴리스를 게시하면 감시를 빌드하고 CLI를 묶어 `check-cli-pack` 뒤 그 릴리스에 올린다. 시험 릴리스(시험 저장소나 미리보기 릴리스)로 `sbuild-ui.vsix`와 CLI 묶음이 함께 올라가는지 확인한다(조건 16) | `scripts/release-workflows.test.mjs`(`node --test`): 두 워크플로의 트리거가 `release: published`이고, CLI 잡이 `build:guard`, `check-cli-pack`, CLI 묶음 업로드를 하며, 올리는 VSIX는 `sbuild-ui.vsix` 하나다(작업 공간 VSIX는 올리지 않는다). 워크플로 파일이 없으면 실패한다. 같은 PR에서 `ci.yml`의 `node --test` 줄에 더한다 | — |
| 9.2 | 1단계 완료 판정 보고서: 3장의 조건 16개를 근거와 함께 판정. 조건 16은 9.1의 시험 릴리스로 판정한다 | 문서 | 1.1, W2–W6, W8, 9.1. W7(7.4)은 끝났으면 쓰고, 끝나지 않았으면 조건 8을 미충족으로 판정한다(10.1). 1.2(필수 상태 검사)는 완료 조건이 아니라 병렬 작업의 안전장치다 |
| 9.3 | 첫 릴리스 게시 | 10.1 전체(요청자 위임 2026-12-12): 게시 조건 1–5, 릴리스 종류, 태그와 세 판, 노트, 알린 뒤 게시. W7은 기다리지 않는다 | 9.1, 9.2, W3–W6, W8 |

### W10 1단계 이후 (P2·P3)

4장의 P2·P3 항목. ~~1단계 완료 판정(9.2) 뒤 요청자와 다시 순서를 정한다. 지금은 분해하지 않는다.~~ 아래 `[2026-12-14 순서]`가 대신한다.

**[2026-12-14 순서]** 요청자가 W7(미룸)을 뺀 남은 일을 Claude가 권한 순서대로 하라고 했다. 아래 순서는 Grok의 의견을 받아 Claude가 정했다. 항목마다 설계 → 계획 → 작업마다 PR → 실측 보고서 순서이고, 설계는 요청자의 승인을 받는다. 마일스톤 이름(M7부터)은 설계를 쓸 때 붙인다.

| 순서 | 일 | 출처 | 앞에 두는 까닭과 의존 |
|---|---|---|---|
| 1 | 컨테이너가 호스트 클론에 직접 쓰지 않는 구조(M7) | M3-B 11장 | 한계 L7과 심은 `.gitattributes`의 근본 원인을 없앤다. 뒤의 컨테이너 작업(7)이 읽기 전용 `/repo`를 물려받는다. 설계: `2026-12-14-m7-clone-write-boundary-design.md`. **끝(2026-12-15)**, 실측 `2026-12-15-m7-e2e.md` |
| 2 | Rust 디버거를 CodeLLDB 대신 `lldb-dap`으로 | M3-B 11장 | 작다(C/C++는 이미 `lldb-dap`을 쓴다). 검증되지 않은 CodeLLDB 게시자(M3-B L3)를 뺀다. linux-arm64(9)보다 먼저 한다. 설계: `2026-12-15-m8-rust-lldb-dap-design.md`(M8). **[M8 구현]** `sbuild-ui` 0.2.7에서 Rust 이미지(trixie, `lldb`, 진입점)와 묶음·설정을 바꿨다(M8 Task 2). 알림은 Task 3(#228), 실측 하네스는 Task 4(#229)다. **끝(2026-12-16)**, 실측 `2026-12-16-m8-e2e.md` |
| 3 | 기록 보기(`git log -p`, blame)와 브랜치 사이 비교 | M4 12장 | M4의 객체 읽기(접근 C, `cat-file`)를 늘리면 된다. 한 마일스톤으로 묶는다. 같은 암호문이 경로만 옮겨 다닌 기록은 이것으로도 풀리지 않는다(M4 L7). 설계: `2026-12-16-m9-history-compare-design.md`(M9). **[M9 설계]** 호스트는 `git log` 대신 하위 명령(`rev-list`, `diff-tree`, `cat-file`)을 쓰고, blame은 컨테이너가 첫 부모 기준으로 푼다. **끝(2026-12-16)**, 실측 `2026-12-16-m9-e2e.md` |
| 4 | 내용으로 이름 바꿈 짝짓기 | M4 12장 | 지금 상태 읽기는 `--no-renames`다(`host-git.ts`). 지운 파일과 새 파일의 내용을 3의 객체 읽기로 견주어 짝짓는다. `git mv`로 옮긴 암호문(M4 L7)은 이것으로도 풀리지 않는다. 설계: `2026-12-16-m10-rename-pairing-design.md`(M10). **[M10 설계]** 짝짓기는 컨테이너가 평문으로 하고, 변경 목록과 커밋 변경·두 커밋 비교에 보인다. 파일 기록과 blame이 이름 바꿈을 따라가는 것은 그 뒤의 후속이다. **끝(2026-12-17)**, 실측 `2026-12-17-m10-e2e.md` |
| 5 | 컨테이너 창의 스테이징과 커밋 | M4 12장 | `markResolved` 옆에 호스트 git 쓰기를 더한다. 1이 끝난 뒤에 해야 마운트가 바뀐 뒤 다시 재지 않는다. 설계: `2026-12-17-m11-staging-commit-design.md`(M11, 요청자 승인 2026-12-17). **[M11 설계]** 편집기 git의 두 묶음(HEAD ↔ 인덱스, 인덱스 ↔ 작업 공간)과 파일 단위 스테이징, 메시지 칸의 커밋, 병합 커밋. git 쓰기는 호스트 `sbuild-ui`가 M4 막음으로 하고, M4 D2의 두 곳을 바꿨다. **끝(2026-12-17)**, 실측 `2026-12-17-m11-e2e.md` |
| 6 | 편집기 없이 도는 `sbuild test`와 시험 리포트 꺼내기 | M3-B 11장 | CLI와 도우미만 바꾼다. 도우미는 이미 암호문을 읽기 전용으로 붙인다. 설계: `2026-12-17-m12-sbuild-test-design.md`(M12, 요청자 승인 2026-12-17). **[M12 설계]** 대상의 `test` 절을 빌드 환경에서 돌리고, 시험이 스스로 끝나면 고른 리포트만 출력 폴더에 평문으로 꺼낸다(새 수용 위치). 확정은 CLI의 호스트 이름 바꾸기다. **끝(2026-12-17)**, 실측 `2026-12-17-m12-e2e.md` |
| 7 | 대상의 빌드 Dockerfile로 편집기 컨테이너 | M3-B 11장 | 임의 이미지에서도 편집기 서버, 감시, 라벨이 돌아야 한다. 1의 마운트 조건을 따른다. 설계: `2026-12-18-m13-target-dev-container-design.md`(M13, 요청자 승인 2026-12-18). **[M13 설계]** `dev.target`으로 고른 대상의 환경 이미지(CLI와 같은 태그) 위에 `sbuild`의 고정 덧층을 얹는다. 실패하면 멈추고, 사용자가 고를 때만 그 시작을 대상 없이 연다. musl은 이번에 거부하고, `build.caches`는 편집기에서 tmpfs다. `sbuild`의 고정 스크립트는 고정 `PATH`로 돈다. **끝(2026-12-18)**, 실측 `2026-12-18-m13-e2e.md` |
| 8 | 배포 자격 증명(실행 토큰만) | M3-A 11장 | 토큰과 마이그레이션을 바꾸는 위험 high다. 병합마다 요청자의 허락이 필요하다. 빌드 권한이 있는 계정(12)과 표를 같이 쓰지 않는다. 설계: `2026-12-26-m14-deploy-credentials-design.md`(M14, 요청자 승인 2026-12-26). **끝(2026-12-26)**, 실측 `2026-12-26-m14-e2e.md` |
| 9 | linux-arm64 실측과 그용 rust-analyzer VSIX | M3-B 11장 | 이 PC에서는 잴 수 없다(arm64 장치가 없고, Docker의 qemu 흉내는 그 실측이 아니다). 차례가 오면 요청자에게 장치를 묻고, 없으면 건너뛴다. **[2026-12-27 덧붙임]** 요청자는 건너뛰지 않고 이 PC의 Docker 흉내로 재기로 했다. 설계: `2026-12-26-m15-linux-arm64-design.md`(M15, 요청자 승인 2026-12-26). **2027년 1월로 미뤘다.** **[2027-01-02]** 끝났다(2장의 W10-9) |
| 10 | 대형 저장소용 증분 복호화·빌드 캐시 | 상위 설계 11장 | 로컬에서 가장 큰 이득이라 상위 설계의 목록 순서(전역 검색이 먼저)와 바꿨다. 캐시는 암호문이나 컨테이너 tmpfs에만 둔다(호스트 평문 캐시는 상위 설계 2.3에 어긋난다) |
| 11 | 전역 텍스트 검색 | 상위 설계 11장 | 편집기의 가장 큰 빈자리. 검색 API가 제안(proposed) 단계라(상위 설계 2.2) 두 편집기에서 스파이크부터 한다. **[2026-12-26]** 새로 만들 것이 없다. M2의 컨테이너 창에서는 파일이 tmpfs의 보통 파일이라 그 API가 필요 없고, Cursor와 VS Code에서 결과 개수까지 맞았다. **끝(2026-12-26)**, 실측 `2026-12-26-w10-11-search-e2e.md` |
| 12 | CI/CD 서비스 계정(비대화형 인증) | 상위 설계 11장 | 빌드 권한이라 소스를 풀 수 있다. 실행 자격 증명(8)과 권한을 나누려고 그 뒤에 둔다 |
| 13 | 결과물 난독화(언어별) | 상위 설계 11장 | 빌드·시험·캐시가 갖춰진 파이프라인 위에 얹는다 |
| 14 | 웹 관리 콘솔 | 상위 설계 11장 | 서비스 계정이 생긴 뒤라야 폐기와 감사 화면이 쓸모 있다 |
| 15 | SSO(OIDC) | 상위 설계 11장 | 로컬 IdP 컨테이너로 잰다. 지금의 OTP와 일회용 토큰 규칙은 그대로 둔다 |
| 16 | 오프라인 유예 모드 | 상위 설계 11장 | "서버 연결 필수"(상위 설계 2.2)와 부딪힌다. 차례가 오면 설계 전에 요청자에게 묻는다 |
| 17 | 외부 KMS / HSM | 상위 설계 11장 | 마스터 키 감싸기와 마이그레이션. 실제 HSM과 클라우드 KMS는 이 PC에서 잴 수 없다. 로컬 PKCS#11은 대역일 뿐이다 |
| 18 | Remote-WSL / Remote-SSH / Dev Containers 지원 | 상위 설계 11장 | `sbuild-ui`와 바인드 마운트가 있는 기계가 바뀐다. Remote-SSH는 두 번째 컴퓨터가 필요하다. 지금도 Dev Containers 확장 위에서 돌지만, 사용자가 이미 쓰는 Remote 환경 안에서 여는 경우가 이 항목이다 |

- W7(조건 8)은 이 표에 없다. 요청자가 다시 시작하자고 하면 그때 끼운다.
- 9, 16, 17, 18은 이 PC에서 할 수 없는 부분이 있거나 요청자의 결정이 필요하다. 그 차례에 묻고, 답을 기다리는 동안 다음 항목으로 넘어간다.

### 7.1 의존 관계

```mermaid
flowchart LR
  W11["1.1 완료 기준"] --> W21["2.1 M5-A 계획"]
  W12["1.2 필수 검사"] -.-> W3
  W24 --> W3
  W21 --> W22["2.2 스파이크"]
  W21 --> W23["2.3 언어 목록"]
  W23 --> W24["2.4 스크립트"]
  W21 --> W25["2.5 하네스"]
  W25 --> W26["2.6 예제 작업"]
  W24 --> W27["2.7 보충 실측"]
  W26 --> W27
  W22 --> W28["2.8 M5 언어 설계"]
  W28 --> W3["W3 Node.js"]
  W3 --> W4["W4 C/C++"]
  W4 --> W5["W5 Java"]
  W5 --> W6["W6 C#"]
  W71["7.1 클라우드 스파이크"] -.->|필요하면| W72["7.2 서버 수정"]
  W71 --> W73["7.3 운영 문서"]
  W72 --> W74["7.4 실측"]
  W73 --> W74
  W81["8.1 경고"] --> W82["8.2 실측"]
  W91["9.1 CLI 릴리스"] --> W92["9.2 완료 판정"]
  W6 --> W92
  W74 -.->|끝났으면| W92
  W82 --> W92
  W27 --> W92
  W91 --> W93["9.3 첫 릴리스"]
  W92 --> W93
```

- 언어 마일스톤은 차례로 간다. 앞 언어의 실측에서 찾은 공통 결함을 다음 언어 전에 고치기 위해서다. 스파이크(2.2)로 막힘이 없다고 나온 언어끼리는, 앞 언어의 실측 전에 다음 언어의 등록과 예제 작업(n.2–n.3)을 시작해도 된다. 그때도 판 올림은 필수 상태 검사(1.2)가 걸러야 한다.
- W7, W8, 9.1은 언어 작업과 상관없이 언제든 시작한다.
- **[2026-12-13]** W7은 요청자 결정으로 미룬다(10장). 9.2는 W7(7.4) 없이 조건 8을 미충족으로 판정한다.

## 8. 시험 전략 (TDD)

- **작업마다 실패하는 시험부터 쓴다.** 7장의 "첫 실패 시험"이 그 시험이다. 그 시험이 실패하는 것을 본 뒤 구현하고, 통과한 뒤 PR을 연다(AGENTS.md "작업 방식").
- **층마다 시험하는 곳이 정해져 있다:**

| 층 | 어디서 | 무엇으로 |
|---|---|---|
| 판단 논리(언어 항목, 묶음, 큐 파서, 경고 예약) | `vscode`를 import하지 않는 모듈 | 패키지의 Vitest(`packages/*/test/**/*.test.ts`) |
| 서버(풀, 마이그레이션) | `packages/server` | 실제 PostgreSQL(흉내 내지 않음), 거부 경로 포함 |
| 스크립트(이미지 검사, 고정 VSIX, 릴리스 워크플로) | `scripts/`, `images/`, `packages/ext-ui/scripts/` | `node --test` |
| 개발 이미지 계약 | `images/test-images.mjs` | `pnpm images:test` |
| 봉인 빌드·실행 | `examples/`, CLI | `cli-docker` 잡(`SBUILD_DOCKER_TESTS=1`), `scripts/e2e/m3a.mjs` |
| 편집기 연결과 사용자 흐름 | 확장 | e2e 하네스(`scripts/e2e/m3b.mjs`), Cursor와 VS Code, 편집기 하나씩 |
| Linux 전용(심볼릭 링크, 파일 모드, 감시) | `sync`, `ext-workspace`, `cli` | `node scripts/test-linux.mjs`, 감시는 `golang` 컨테이너의 `go test` |

- **거부 경로를 함께 시험한다.** 언어 항목이 빠진 언어, 범위 밖 큐 값, canary가 든 큐 필드, 동시 기동한 마이그레이션처럼 실패해야 하는 경우를 성공 경로와 같은 PR에서 시험한다.
- **동작을 바꾸지 않는 정리(2.3, 2.4)는 지금 값을 시험으로 먼저 고정한다.** 고정 시험이 정리 전에 통과하고, 정리 뒤에도 그대로 통과해야 한다. 이 경우의 "첫 실패 시험"은 새 불변식(빠진 항목이면 실패)이다.
- **`node --test` 시험은 CI가 스스로 찾는다.** `pnpm test`는 패키지의 Vitest만 돌린다. **[2026-12-27 구현]** 처음에는 `ci.yml`에 파일을 하나씩 적었다. 이제 `scripts/run-node-tests.mjs`가 `*.test.mjs`를 모두 찾아 돌리고, `scripts/ci-workflow.test.mjs`가 CI가 그것을 부르는지와 `node:test`를 쓰는 파일이 모두 그 이름인지 본다.
- **PR 전에 돌리는 것:** `pnpm typecheck`, `pnpm build`, `pnpm test`(Windows에서는 `--workspace-concurrency=1`), 해당하면 `node scripts/test-linux.mjs`, `pnpm images:test`, VSIX 패키징과 `node scripts/check-dev-hooks.mjs`. 숫자를 PR 본문에 적는다.

## 9. 위험

| 위험 | 영향 | 대응 |
|---|---|---|
| C#의 언어 서버나 디버거를 Cursor에서 쓸 수 없음 | Q1을 지키지 못함 | S4를 맨 앞에서 한다. 안 되면 요청자에게 선택지를 낸다: Cursor에서는 일부 기능만(예: 언어 서버만, 디버그 없음), VS Code만, 또는 C# 보류. **[M5-B4 실측]** 일어나지 않았다. Cursor에서도 언어 서버(Roslyn LS), 시험, 디버그가 모두 통과했다(`docs/superpowers/reports/2026-12-13-m5b4-e2e.md`) |
| Java·C#의 메모리 | 측정 PC에서 편집기·컨테이너·서버를 함께 못 띄움(M2-B4에서 겪음) | 스파이크에서 최대 메모리를 재고, 기본 `dev.memory`와 문서의 권장 메모리를 정한다 |
| Cursor 엔진 판(1.128)에 맞는 확장 판이 없음 | 설치 실패 | rust-analyzer처럼 고정 VSIX(`pinned-resources.json`)로 넣는다. 고정판은 해시를 검사한다 |
| 확장이 실행 중에 추가 도구(JDK, 언어 서버 바이너리)를 인터넷에서 받음 | 프록시 환경 실패, 공급망 범위 확대 | 이미지에 넣고 확장이 그것을 쓰게 설정한다. 스파이크에서 확인한다 |
| 의존성 캐시에 평문이 들어감 | 반목표 위반 | 캐시 경로마다 M3-B B4처럼 canary 검색을 한다 |
| 판 올림 충돌 | 같은 판의 두 확장이 배포됨 | 1.2의 필수 상태 검사 |
| Supabase 풀러가 서버의 질의 방식을 받지 않음 | 조건 8 미충족 | 세션 풀러로 우회할 수 있으면 문서로, 아니면 7.2에서 고친다 |

## 10. 요청자에게 남은 결정

- ~~1.2 필수 상태 검사를 켜는 것(공유 설정).~~ 2026-12-12에 허락받아 켰다(7장 W1 `[결과 2026-12-12]`).
- W7 Railway·Supabase 계정과 비용. 계정이 생기기 전에는 7.1을 시작하지 않는다. **[2026-12-13]** 요청자가 Railway와 Supabase를 아직 도입하지 않고, 로컬(온프레미스) 서버 구현을 먼저 하기로 했다. 그래서 9.2는 조건 8을 미충족으로 판정하고, 첫 릴리스는 미리보기다(10.1).
- ~~9.3 첫 릴리스의 시점. 1단계 완료(9.2) 뒤에 낼지, 조건 8을 미충족으로 적은 채 직접 운영하는 사용자용으로 먼저 낼지.~~ 요청자가 Claude와 Grok에게 맡겼다(2026-12-12). 아래 10.1.
- 스파이크 결과로 3.2의 선택을 바꿔야 하거나, 어느 언어가 Cursor에서 불가능할 때.

### 10.1 첫 릴리스 (9.3)

**[요청자 위임 2026-12-12]** 요청자가 "릴리즈 판단은 Claude와 Grok이 협의하여 결정해주세요"라고 맡겼다. Grok의 읽기 전용 의견을 받았다. 그 의견은 아래와 같은 쪽이었고, Claude가 그대로 정했다.

- **기다리지 않는 것:** W7(조건 8)은 기다리지 않는다. 요청자의 계정이 언제 생길지 모르고, 조건 8은 같은 서버 이미지가 다른 호스팅에서 도는지에 대한 것이다. 온프레미스(`docker compose`) 사용자에게 나가는 파일은 그것과 상관없이 같다.
- **기다리는 것(게시 조건, 모두 충족해야 한다):**
  1. 9.1이 병합됐다. 그 워크플로가 시험 릴리스(시험 저장소나 지울 미리보기 릴리스)에서 한 번 이상 성공했다. 첫 릴리스가 워크플로의 첫 실행이 되지 않게 하기 위해서다.
     **[W9.1 실측]** 충족. #190이 병합됐다. 2026-12-13 지울 미리보기 릴리스 `release-test-20261213-1`(`90affe9`)에서 `Release VSIX`와 `Release CLI`가 모두 성공했다. 확인을 마친 뒤 태그와 함께 지웠다(`docs/superpowers/reports/2026-12-13-w9-1-release-test.md`).
  2. 네 언어 마일스톤(M5-B1–B4)의 실측이 끝났다(조건 4·11·12). 고르기 목록에 실측 전인 언어가 없는 커밋에서 낸다.
  3. W8(8.1, 8.2)이 끝났다. 세션 중 낯선 파일 경고가 없으면, 심은 `.gitattributes`를 세션이 끝나야 찾는다.
     **[W8 실측]** 충족. 8.1은 #189에서 구현했고, 알림 ID는 #192에서 고쳤다. 8.2는 2026-12-13 Cursor와 VS Code 실측이다. 두 편집기 모두 심은 뒤 23.5–27.5초에 알림이 떴고, 세션 끝에 클론이 다시 열렸다(`docs/superpowers/reports/2026-12-13-w8-e2e.md`).
  4. 9.2 보고서가 조건 16개를 모두 판정했다. W7이 끝나지 않았으면 조건 8을 "미충족"으로 판정하고, 1단계를 완료라고 쓰지 않는다.
     **[W9.2]** 충족. 조건 16개를 판정했다. 충족 15, 미충족 1(조건 8)이고, 1단계는 완료가 아니다(`docs/superpowers/reports/2026-12-13-phase1-verdict.md`).
  5. 그 커밋의 `SECURITY.md`와 `SECURITY.ko.md`가 지원 범위를 적는다. 가장 최근 릴리스와 `master`를 지원한다. 보안 수정은 `master`에 넣고 다음 릴리스로 낸다. 지난 릴리스에는 따로 고쳐 내지 않는다. 지금 두 파일은 "릴리스가 없고 `master`만 지원한다"이다.
     **[W9.3 Task 2]** 충족. 두 파일이 위 지원 범위를 적는다. 최신 `master`와, 릴리스가 있으면 가장 최근 릴리스(미리보기 포함)를 지원한다. 문장은 게시 전과 뒤에 모두 맞게 썼다. README 두 벌의 미리보기 문단에는 릴리스를 조건 8이 충족될 때까지 미리보기로 낸다는 문장을 더했다.
- **종류:** 조건 8이 미충족이면 GitHub **미리보기 릴리스(pre-release)**로 낸다. 일반 릴리스는 GitHub의 "Latest"가 되어 완성품으로 읽힌다. 조건 8이 충족되면 그다음 릴리스를 일반 릴리스로 낸다. 3장의 조건 16개가 게시 전에 모두 충족되면 처음부터 일반 릴리스다(9.2 뒤의 기본과 같다).
- **판과 태그:** 태그는 `v<sbuild-ui 판>`이다. 언어 등록마다 `sbuild-ui`와 `sbuild-workspace`의 판이 오르므로, 판은 게시하는 커밋의 것이다. 태그와 판을 맞추는 검사는 없다(`check-ws-version`은 VSIX 안의 작업 공간 확장 판만 본다). 그래서 릴리스 노트에 세 판을 적는다: `sbuild-ui`(태그), `sbuild-workspace`, `@sbuild/cli`.
  **[2026-12-27 바뀜]** 태그를 보는 검사가 생겼다. 두 릴리스 워크플로가 만들기 전에 `scripts/check-release-tag.mjs`를 돌린다.
  - 태그는 `v<sbuild-ui 판>`이나 시험 릴리스의 `release-test-*`여야 하고, 그 커밋은 `master`에 있어야 한다. 아니면 두 파일 모두 올라가지 않는다.
  - `v*` 태그는 저장소 규칙(`RELEASE_TAGS`)이 지우거나 옮기지 못하게 막는다. 잘못 게시하면 그 태그가 그대로 남으므로, 게시하기 전에 릴리스할 커밋에서 `RELEASE_TAG=v<판> node scripts/check-release-tag.mjs`를 먼저 돌린다.
  - `sbuild-workspace`와 `@sbuild/cli`는 판이 따로 오르므로 태그와 비교하지 않는다. 릴리스 노트에는 그대로 세 판을 적는다.
  - 워크플로는 읽기만 하는 `build` 잡과, 파일을 받아 출처 증명을 남기고 올리는 `publish` 잡으로 나뉘었다. 이 워크플로는 2027-01-02 시험 릴리스와 `v0.2.14`에서 처음 돌았고 모두 성공했다(아래 `[결과 2027-01-02]`). 워크플로를 다시 크게 바꾸면 그다음 릴리스 전에 시험 릴리스로 돌려 볼지 요청자가 정한다(저장소가 공개라 시험 릴리스도 보인다).
- **릴리스 노트에 적을 것:**
  - 조건 8이 미충족이면: 서버는 온프레미스 `docker compose`에서만 실측했고, Railway와 Supabase는 확인하지 않았다. 그래서 1단계는 완료가 아니다. 9.2 보고서에 잇는다.
  - 실측한 언어의 이름. 올린 파일: `sbuild-ui.vsix`(작업 공간 확장 VSIX와 이미지 빌드 컨텍스트가 들어 있다)와 묶은 CLI.
  - 알려진 한계: `docs/operations/plaintext-locations.md`의 수용된 평문 위치, 운영자에 대한 영지식이 아니라는 것(상위 설계 위협 모델), W8 경고의 범위(개수만 알리고, 사용자가 호스트에서 직접 하는 `git add`·`commit`은 막지 못한다).
  - 지원 범위(게시 조건 5).
- **게시:** 게시 조건 1–5가 모두 충족되면 Claude가 요청자에게 알리고, 요청자의 답을 받은 뒤 게시한다. 게시한 릴리스는 사람들이 받아 갈 수 있어 되돌리기 어렵기 때문이다.
  **[결과]** 2026-12-14 요청자의 "예"를 받고 게시했다.
  - 태그: `v0.2.5`(미리보기), 커밋 `f9efa98`.
  - 게시 시각: 02:34:17Z.
  - 두 릴리스 워크플로가 성공했고, 올라간 파일을 확인했다.
  - 보고서: `docs/superpowers/reports/2026-12-14-first-release.md`.
- **두 번째 릴리스부터 [설계자 판단 2026-12-14]:** 게시 조건 가운데 둘은 그대로 지킨다.
  - 조건 2의 고르기 목록 부분이다. 고르기 목록의 모든 언어가 n.5 실측을 통과한 커밋에서 낸다(6.2).
  - 조건 5다. 그 커밋의 `SECURITY.md`·`SECURITY.ko.md`가 지원 범위를 적는다.
  - 조건 1·3·4와 조건 2의 "네 언어 마일스톤"은 첫 릴리스를 위한 것이라 다시 보지 않는다.
  - **[2026-12-27 더함]** 게시하기 전에, 그때의 최신 VS Code로 에이전트 호스트 막기의 V1을 다시 잰다(`docs/superpowers/specs/2026-12-26-vscode-agent-host-block-design.md` 6·7장, 절차는 `scripts/e2e/README.md` "에이전트 호스트 막기 실측"). 통로가 한 번이라도 생기면 게시하지 않고 요청자에게 묻는다.
  - **[2026-12-27 더함]** 게시하기 전에 고정한 판을 점검한다. 베이스 이미지, 도구, seccomp 기본 프로필(최신 안정 엔진 태그와 견준다)이고, `images/`가 바뀌면 `sbuild-ui`의 판도 올린다. 목록과 명령은 `docs/operations/image-updates.md` "릴리스 전 판 점검"이다.
  - 종류, 판과 태그, 노트, 알린 뒤 게시는 위와 같다. 태그 `v<sbuild-ui 판>`이 이미 있으면 먼저 판을 올린다.
  - **[결과 2026-12-14]** `v0.2.6`(미리보기)을 커밋 `6cf266d`에서 08:48:37Z에 게시했다. seccomp 코어 한도 고정(#203–#206)을 배포 파일에 싣기 위해서다. 판은 #207에서 올렸다. 요청자의 답을 받은 뒤 게시했고, 두 워크플로가 성공했다. 보고서: `docs/superpowers/reports/2026-12-14-release-v0.2.6.md`.
  - **[결과 2026-12-26]** `v0.2.10`(미리보기)을 커밋 `4fdc641`에서 00:10:19Z에 게시했다. M7–M13과 동기화 결함 수정(#296)을 배포 파일에 싣기 위해서다. 요청자의 답을 받은 뒤 게시했고, 두 워크플로가 성공했다. 보고서: `docs/superpowers/reports/2026-12-26-release-v0.2.10.md`.
  - **[결과 2026-12-26]** `v0.2.11`(미리보기)을 커밋 `dd6ed8e`에서 10:14:26Z에 게시했다. M14(배포 자격 증명)와 `--env-file` 결함 수정(#310)을 배포 파일에 싣기 위해서다. 판은 #312에서 올렸다. 요청자의 답을 받은 뒤 게시했고, 두 워크플로가 성공했다. 보고서: `docs/superpowers/reports/2026-12-26-release-v0.2.11.md`.
  - **[2026-12-27 배포 상태]** `v0.2.5`부터 `v0.2.11`까지의 릴리스는 지금 내려받을 수 없다. 그다음 릴리스는 `v0.2.14`다(판 0.2.12와 0.2.13은 게시하지 않고 0.2.14로 올렸다).
  - **[결과 2027-01-02]** `v0.2.14`(미리보기)를 커밋 `5be3a09`에서 05:33:25Z에 게시했다. 공개한 뒤의 첫 릴리스이고, 에이전트 호스트 막기와 2026-12-27 점검의 후속을 배포 파일에 싣기 위해서다. CLI의 판은 #400에서 0.3.0으로 올렸다. 요청자의 답을 받은 뒤 시험 릴리스로 워크플로를 먼저 돌려 보고 게시했다. 보고서: `docs/superpowers/reports/2027-01-02-release-v0.2.14.md`.
  - **[결과 2027-01-02]** `v0.2.16`(미리보기)을 커밋 `b5da2b1`에서 14:59:07Z에 게시했다. 감시의 짧은 틈을 막은 수정(#408)과 arm64 지원(M15)을 배포 파일에 싣기 위해서다. 0.2.15는 게시하지 않았다. 워크플로가 `v0.2.14`와 같아 시험 릴리스는 하지 않았다. 요청자의 답을 받은 뒤 게시했고, 두 워크플로가 성공했다. 보고서: `docs/superpowers/reports/2027-01-02-release-v0.2.16.md`.
- **주된 위험:** 미리보기 릴리스를 완성품으로 여기는 것이다. 미리보기 표시와 9.2 보고서 링크로 줄인다. 기다리는 비용은 작다. 지금 사용자는 요청자뿐이고, 그 사용자는 `master`에서 같은 것을 이미 쓸 수 있다.
- **9.1이 고칠 것(Grok 의견, `d89b4d7`에서 확인. #190에서 고쳤다. 아래는 그때의 빈틈이다):** `release-vsix.yml`은 미리보기를 포함한 모든 `published`에서 돌고 `sbuild-ui.vsix`만 올린다. CLI를 묶지 않으므로 감시 빌드(`build:guard`)와 `check-cli-pack`도 없다. 감시의 실행 비트가 빠진 CLI 묶음으로는 Linux 호스트의 빌드·실행 컨테이너가 모두 126으로 끝난다(`scripts/check-cli-pack.mjs` 머리 주석). README와 `docs/extension.md`의 릴리스 설명에는 CLI 파일이 없다.

## 11. 구현자 재량

- 언어 목록 원천 파일의 자리와 이름(6.2).
- 핫 리로드를 새 단계로 할지 있는 단계를 이어 붙일지(6.3).
- 예제의 감시 실행 방법(6.4). 제품 이미지에 측정용 패키지를 더하지 않는다는 조건 안에서.
- 각 언어 예제의 내용(서버가 내는 표식, 시험 두 개 중 하나는 일부러 실패하는 canary 등 M3-B 예제와 같은 모양).
- 세션 중 검사의 간격(8.1). 세션 끝 검사의 시간 상한(`end-rules.ts`)과 겹치지 않게 한다.
