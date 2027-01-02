<p align="center"><a href="README.md">English</a> · <b>한국어</b></p>

<p align="center">
  <img src="docs/assets/readme/hero-ko.svg" width="100%" alt="SchrodingerBuild: 소스 코드는 Git, 백업, 모든 클론에 암호문으로만 남고, 코드는 일회용 컨테이너 안에서 복호화해 편집하고 빌드합니다.">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="#로드맵"><img src="https://img.shields.io/badge/status-pre--release-orange" alt="Status: pre-release"></a>
  <a href="#파일-형식"><img src="https://img.shields.io/badge/encryption-AES--256--GCM-6f42c1" alt="Encryption: AES-256-GCM"></a>
  <a href="CONTRIBUTING.ko.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen" alt="PRs welcome"></a>
  <br>
  <a href="docs/extension.md"><img src="https://img.shields.io/badge/editor-Cursor_%7C_VS_Code-007ACC" alt="Editor: Cursor | VS Code"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%E2%89%A522.12-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22.12 이상"></a>
  <a href="https://pnpm.io/"><img src="https://img.shields.io/badge/pnpm-10.32.1-F69220?logo=pnpm&logoColor=white" alt="pnpm 10.32.1"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white" alt="TypeScript: strict"></a>
  <a href="https://www.postgresql.org/"><img src="https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL 17"></a>
  <a href="docker-compose.yml"><img src="https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white" alt="Docker Compose"></a>
</p>

<p align="center">
  <a href="#왜-필요한가">왜 필요한가</a> ·
  <a href="#동작-방식">동작 방식</a> ·
  <a href="#위협-모델">위협 모델</a> ·
  <a href="#로드맵">로드맵</a> ·
  <a href="#시작하기">시작하기</a> ·
  <a href="#문서">문서</a>
</p>

SchrodingerBuild는 프로그래밍 언어와 상관없이 저장소의 모든 파일을 암호화합니다. 파일 내용은 물론 파일과 폴더 이름까지 암호화하므로, 저장소와 그 이력, 모든 클론에서 파일 내용과 이름은 암호문으로만 남습니다. 다만 커밋 메시지 같은 Git 메타데이터는 암호화하지 않습니다. 개발자는 일회용 개발 컨테이너 안에서 복호화된 코드를 편집하고, 빌드도 잠깐 띄웠다 지우는 컨테이너 안에서 복호화해 진행합니다. 직접 운영하는 키 서버에서 키를 받지 못하면, 저장소를 통째로 복사해 가도 파일을 읽을 수 없습니다.

> [!NOTE]
> **아직 정식 출시 전입니다.** 지금 쓸 수 있는 것은 암호화 라이브러리, 직접 운영하는 키 서버, Cursor·VS Code 에디터 확장(컨테이너 안에서 편집·실행·테스트·디버그, 컨테이너 창에서 평문으로 보는 Git 비교·병합·기록·blame·브랜치 비교), `sbuild` 명령(봉인 빌드와 보호된 실행)입니다. 확장과 명령은 이 저장소에서 직접 빌드합니다. GitHub 릴리스를 게시하면 VSIX 파일과 묶은 CLI가 릴리스에 함께 올라갑니다. GitHub 릴리스는 호스팅 배포(Railway + Supabase)에서 서버를 확인할 때까지 미리보기(pre-release)로 냅니다. 서버는 지금까지 `docker compose`에서만 실측했습니다([1단계 판정](docs/superpowers/reports/2026-12-13-phase1-verdict.md)). 자세한 내용은 [로드맵](#로드맵)을 참고하세요.

## 왜 필요한가

소스 코드는 의외로 평범한 경로로 유출됩니다. SchrodingerBuild는 평소 개발 방식을 크게 바꾸지 않으면서, 유출된 사본을 키 없이는 쓸모없게 만듭니다.

| 유출 경로 | SchrodingerBuild가 없을 때 사본에 담긴 것 | SchrodingerBuild를 쓸 때 |
|---|---|---|
| 저장소가 복사되거나 엉뚱한 원격 저장소에 push됨 | 소스 전체 | 파일 이름까지 암호화된 암호문 |
| 백업이나 공유 폴더가 노출됨 | 소스 전체 | 암호문 |
| 노트북을 잃어버리거나 도난당함 | 바로 쓸 수 있는 클론 | 암호문. 복호화하려면 키 서버와 유효한 편집 세션이 필요함(세션은 기본 24시간 뒤 만료되고, 관리자가 폐기할 수도 있음). 새 세션을 열려면 비밀번호와 일회용 코드가 필요함 |
| 팀원이 팀을 떠남 | 계속 갖고 있는 클론 | 접근 권한이 회수됨. 이후 저장하는 파일은 떠난 팀원이 받은 적 없는 새 버전의 데이터 키로 암호화됨 |

## 같은 저장소의 두 모습

<p align="center">
  <img src="docs/assets/readme/two-views-ko.svg" width="100%" alt="왼쪽: 호스트 클론에는 base32로 암호화된 이름과 SCHR 매직 바이트로 시작하는 바이너리 내용이 있고, git diff --stat은 바이너리가 바뀌었다는 것만 보여 줍니다. 오른쪽: 컨테이너 창에서는 같은 파일이 읽을 수 있는 이름과 Go 소스로 보입니다.">
</p>

Git, 원격 저장소, 백업에는 언제나 왼쪽처럼 보입니다. 오른쪽 모습은 편집 세션이 열려 있는 동안에만, 컨테이너의 메모리 파일 시스템(tmpfs) 안에 존재합니다. 그림 속 파일 이름과 16진수 바이트는 `@sbuild/crypto`로 실제로 만든 값입니다.

## 동작 방식

### 구성

<p align="center">
  <img src="docs/assets/readme/architecture-ko.svg" width="100%" alt="구성도. 위: 래핑한 키를 보관하는 PostgreSQL과 직접 운영하는 키 서버, 암호화된 파일을 보관하는 Git 원격 저장소. 개발자 PC: sbuild-ui와 sbuild CLI가 키 서버에서 키를 받고, 호스트 클론은 암호화된 파일과 평문 Git 메타데이터를 담아 Git 원격 저장소와 주고받습니다. Docker: 개발 컨테이너의 sbuild-workspace는 키를 메모리에, 평문을 tmpfs에 두고, 암호문이 든 /repo 바인드 마운트로 클론과 연결됩니다. 빌드·실행 컨테이너는 네트워크가 없는 도우미와 tmpfs 볼륨을 쓰고, 클론은 읽기 전용으로 읽습니다.">
</p>

- **호스트 클론에는 암호문만 닿습니다.** 클론은 읽기 전용 바인드 마운트로 컨테이너에 연결됩니다. 동기화 엔진이 편집한 내용을 암호화해 호스트의 sbuild-ui에 넘기면, sbuild-ui가 파일 형식과 암호화된 이름을 확인한 뒤 원자적으로(중간 상태 없이 한 번에) 기록합니다. 컨테이너 안의 코드는 클론에 쓸 수 없습니다. 그래도 클론에 다른 것이 생기면 세션을 마칠 때 검사에서 드러나고, 그런 클론은 다시 열지 않습니다.
- **키는 메모리로만 전달됩니다.** 호스트 확장은 VS Code 명령 인자에 키를 담아 컨테이너로 넘깁니다. Docker 실행 인자, 환경 변수, 라벨, 파일로는 넘기지 않습니다. 세션이 끝나면 컨테이너가 메모리의 키를 0으로 덮어써 지웁니다.
- **서버는 코드가 아니라 키를 보관합니다.** 인증된 멤버에게만 키를 내주고, 보안 관련 동작은 감사 로그에 기록하며, 마스터 키는 어떤 응답에도 담지 않습니다.

| 구성 요소 | 실행 위치 | 갖고 있는 것 |
|---|---|---|
| `sbuild-ui` | 호스트(편집기 안) | OS 보안 저장소에 둔 편집 세션 토큰. `schrodinger.yml`을 복호화해 개발 이미지를 고르고(`dev.target`이 있으면 그 대상의 빌드 Dockerfile도 풀어 `docker build`의 표준입력으로만 넘긴다) 키를 컨테이너로 넘기는 동안 메모리에 두는 키. 로그·알림·저장 상태에는 개수만 남기고, 평문 파일 이름이나 내용은 남기지 않음 |
| `sbuild-workspace` | 개발 컨테이너 | 메모리에 둔 데이터 키와 이름 키. 평문은 tmpfs에만 둠 |
| 키 서버 | 직접 운영하는 서버 | PostgreSQL에 래핑해(다른 키로 암호화해) 저장한 키. 루트 키는 환경 변수나 Docker secret으로 받음 |
| `sbuild` CLI | 호스트 | 도우미에 넘기기 전까지만 메모리에 두는 키. 메모리에서 복호화하는 것은 `schrodinger.yml`과 빌드 대상의 Dockerfile뿐. 봉인 파일(`.sbx`)을 만들고, Docker에는 환경 이미지(Dockerfile 내용 포함)와 내려받은 의존성의 캐시 볼륨이 남음 |
| 도우미와 감시 프로세스 | 빌드·실행 컨테이너 | 도우미는 네트워크 없이 파일을 풀고 봉인함. 감시 프로세스는 CLI가 사라지면 작업을 멈춤 |

### 보호된 저장소 편집하기

```mermaid
sequenceDiagram
  autonumber
  actor Dev as 개발자
  participant UI as sbuild-ui (호스트)
  participant Srv as 키 서버
  participant WS as sbuild-workspace (컨테이너)
  participant Clone as 호스트 클론

  Dev->>UI: 로컬 창에서 편집 시작
  UI->>Srv: 비밀번호와 OTP로 로그인(유효한 세션 토큰이 있으면 생략)
  Srv-->>UI: 편집 세션 토큰(기본 24시간), 데이터 키, 이름 키
  UI->>UI: 메모리에서 schrodinger.yml을 복호화해 개발 이미지 선택
  UI->>WS: 개발 컨테이너를 띄우고 창 전환
  UI->>Srv: 컨테이너 창에서 키를 다시 요청
  Srv-->>UI: 현재 데이터 키와 이름 키
  UI->>WS: WS.start로 키 전달
  WS->>Clone: /repo의 암호문 읽기
  WS->>WS: /workspace(tmpfs)에 복호화
  par 편집하는 동안
    Dev->>WS: 편집하고 저장
    WS->>UI: 암호화해 호스트에 반영 요청
    UI->>Clone: 확인하고 원자적으로 저장
  and 30초마다
    UI->>Srv: 상태 확인
    UI->>WS: 핑
  end
  Dev->>UI: 편집 종료
  UI->>WS: 남은 변경을 마저 쓰기(세션은 열린 채)
  UI->>WS: 저장, WS.stop(마지막 동기화, 임시본, 키 삭제)
  UI->>UI: 컨테이너 삭제와 클론 검사
  UI->>UI: 검사에 문제가 없을 때만 클론 다시 열기
```

로그인 토큰은 편집 세션을 발급받는 데만 쓰고 바로 버립니다. 세션은 사용자가 직접 끝내지 않아도 만료되거나, 폐기되거나, 서버와 연결이 끊기거나, 컨테이너가 사라지면 끝납니다. 저장하지 않은 편집 내용과, 저장했지만 제때 클론에 쓰지 못한 파일은 암호화된 임시본으로 보관했다가 다음에 편집을 시작할 때 되살립니다. 다만 컨테이너가 사라졌거나 작업 공간 확장이 응답하지 않으면 임시본을 만들지 못합니다. 편집기를 강제로 종료한 뒤에는 임시본을 기대하지 마세요. 전원이 꺼질 때는 생기지 않습니다. 이때는 자동 저장(편집 후 1초)으로 저장된 내용만 남습니다. 편집기가 비정상 종료되면 컨테이너 안의 감시 프로세스가 약 290초 뒤 컨테이너를 종료합니다. 자세한 규칙과 시간 기준은 [docs/extension.md](docs/extension.md#세션이-끝나는-경우와-안내-문구)에 있습니다.

커밋은 컨테이너 창의 소스 제어 보기, 로컬 창, 호스트 터미널 어디서나 할 수 있고, push는 로컬 창이나 호스트 터미널에서 합니다. 컨테이너 창의 커밋은 호스트의 Git이 대신 합니다. 이때 저장소 훅은 돌지 않고, 커밋 서명을 켜 두었으면 커밋을 거부합니다. 훅이나 서명이 필요한 커밋은 호스트에서 하세요. Git에는 파일 내용과 이름이 암호문으로 저장되고, 커밋 메시지는 작성한 그대로 남습니다.

### 봉인 빌드와 실행

```mermaid
sequenceDiagram
  autonumber
  participant CLI as sbuild CLI
  participant Srv as 키 서버
  participant H as 도우미 (네트워크 없음)
  participant B as 빌드 컨테이너
  participant A as 앱 컨테이너

  Note over CLI,B: sbuild build
  CLI->>Srv: 로그인, 일회용 빌드 토큰 발급
  Srv-->>CLI: 데이터 키와 이름 키
  CLI->>H: 표준 입력으로 키 전달
  H->>H: 클론을 tmpfs 볼륨에 복호화
  CLI->>B: 빌드 명령 실행(컨테이너 안에 키 없음)
  H-->>CLI: 결과물을 .sbx 파일로 봉인
  CLI->>CLI: 볼륨 삭제, 로그아웃

  Note over CLI,B: sbuild test
  CLI->>Srv: 로그인, 일회용 빌드 토큰 발급
  CLI->>H: 표준 입력으로 키 전달(소스를 푼 뒤 도우미가 키를 지움)
  CLI->>B: 시험 명령 실행(컨테이너 안에 키 없음)
  H-->>CLI: 고른 리포트만 쓰고, CLI가 폴더 이름을 바꿔 확정

  Note over CLI,A: sbuild run app.sbx
  CLI->>Srv: 로그인, 일회용 실행 토큰 발급
  Srv-->>CLI: 결과물 키만
  CLI->>H: 표준 입력으로 결과물 키 전달
  H->>H: tmpfs 볼륨에 봉인 해제
  CLI->>A: 앱 시작(-p로 바꾸지 않으면 포트는 127.0.0.1에만 열림)
  CLI->>CLI: 앱이 끝나면 볼륨 삭제, 로그아웃
```

실행 토큰으로는 **결과물 키만** 받습니다. 결과물 키로는 봉인 파일(`.sbx`)만 열고 만들 수 있으므로, 소프트웨어를 실행할 권한이 있다고 해서 그 소스까지 읽을 수 있는 것은 아닙니다. 만들 수도 있으므로 `.sbx`를 두는 곳에는 빌드하는 사람만 쓸 수 있게 하세요([deploy-run.md](docs/operations/deploy-run.md)). 빌드 대상은 `schrodinger.yml`에 정의합니다. [examples/](examples/README.md)에 Rust, Go, Python, Node.js, C/C++, Java, C# 빌드 대상을 갖춘 예제 프로젝트가 있습니다.

### 키

```mermaid
flowchart TD
  RK["루트 키<br/>환경 변수나 Docker secret으로 받음, DB에는 없음"]
  MK["마스터 키<br/>래핑해 DB에 저장, 서버 밖으로 나가지 않음"]
  DEK["프로젝트 데이터 키(DEK)<br/>버전별 상태: active, readonly, destroyed"]
  NK["프로젝트 이름 키<br/>프로젝트마다 하나"]
  AK["결과물 키<br/>DEK에서 HKDF로 파생, 저장하지 않음"]
  OTP["OTP 시크릿"]
  F["파일 내용"]
  N["파일·폴더 이름"]
  S["봉인된 빌드 결과물(.sbx)"]

  RK -->|래핑| MK
  RK -->|봉인| OTP
  MK -->|래핑| DEK
  MK -->|래핑| NK
  DEK -.->|파생| AK
  DEK -->|암호화| F
  NK -->|암호화| N
  AK -->|"파일마다 봉인 키 파생"| S
```

| 상황 | 일어나는 일 | 파일을 다시 쓰나 |
|---|---|---|
| 마스터 키 교체(기본 7일마다) | 서버가 모든 데이터 키와 이름 키를 새 마스터 키로 다시 래핑함 | 아니요 |
| 멤버 제거나 계정 비활성화 | 새 버전의 데이터 키가 활성화되고, 프로젝트에 "재암호화 필요"가 표시됨 | 새로 저장하는 파일은 바로 새 버전으로 암호화됨. `SchrodingerBuild: 저장소 재암호화` 명령이 체크아웃의 파일을 새 버전으로 다시 씀 |
| 관리자가 이전 버전의 데이터 키를 파기 | 그 버전으로 암호화된 파일은 이력, 다른 브랜치, 아직 재암호화하지 않은 체크아웃에 있는 것까지 모두 영구히 읽을 수 없게 됨 | 아니요 |
| 루트 키 교체 | 관리자가 새 루트 키로 마스터 키를 다시 래핑하고 OTP 시크릿을 다시 봉인함 | 아니요 |

| 요청하는 쪽 | 서버가 돌려주는 것 |
|---|---|
| 편집기(편집 세션) | 현재 데이터 키와 이름 키. 요청하면 아직 파기되지 않은 이전 버전도 |
| `sbuild build`, `sbuild test`(빌드 토큰) | 파기되지 않은 모든 버전의 데이터 키와 이름 키 |
| `sbuild run`(실행 토큰) | 결과물 키만 |
| 서버의 `sbuild run`(배포 자격 증명) | 결과물 키만 |

### 파일 형식

<p align="center">
  <img src="docs/assets/readme/file-format-ko.svg" width="100%" alt="암호화된 파일의 구조: 37바이트 헤더(SCHR 매직 바이트 4바이트, 형식 버전 1바이트, 프로젝트 ID 16바이트, DEK 버전 4바이트, nonce 12바이트), 암호문, 16바이트 GCM 태그. 헤더와 정규화한 상대 경로를 추가 인증 데이터(AAD)로 씁니다.">
</p>

파일 이름은 프로젝트 이름 키로 경로의 각 부분(폴더·파일 이름)을 하나씩 암호화합니다(HMAC으로 만든 IV와 AES-256-CTR, 소문자 base32로 표기). 같은 폴더 안의 같은 이름은 항상 같은 문자열로 암호화되므로, Git은 파일을 평소처럼 추적할 수 있습니다. 자세한 내용은 [docs/crypto.md](docs/crypto.md)에 있습니다.

**키가 없어도 저장소 사본에서 알 수 있는 것:**

| 보이는 것 | 보이지 않는 것 |
|---|---|
| 폴더 깊이와, 어떤 이름들이 같은 폴더에 있는지(`/`는 암호화하지 않음) | 파일과 폴더 이름 |
| 각 이름의 길이(UTF-8 바이트 수) | 파일 내용 |
| 각 파일의 크기(평문 + 53바이트) | 봉인 파일(`.sbx`)의 내용(안에 든 파일 이름, 개수, 언어) |
| 암호화하지 않은 헤더: 형식, 프로젝트 ID, 데이터 키 버전, nonce | |
| Git 메타데이터: 커밋 메시지, 작성자, 브랜치 이름 | |
| 클론의 `.git/config`에 기록된 서버 주소, 프로젝트 ID, 클론 ID, 개발 이미지 이름 | |

## 위협 모델

| 🛡️ 막는 것 | ⚠️ 막지 못하는 것 |
|---|---|
| 키가 없는 사람에게 넘어간 저장소, 백업, 클론 | 개발자 PC에 코드가 복호화돼 있는 동안, 그 개발자로 프로그램을 실행할 수 있거나 Docker를 쓸 수 있거나 관리자 권한을 가진 사람이 평문을 읽는 것. Docker 가상 머신의 스왑을 읽는 것 |
| 암호화된 파일의 변조, 바꿔치기, 위치 이동(경로에 묶인 인증 암호화로 탐지) | 권한이 있는 개발자가 화면에 보이는 평문을 복사하는 것 |
| 떠난 멤버가 예전 키로, 접근 권한을 잃은 뒤에 저장된 코드를 푸는 것 | 멤버가 권한이 있을 때 가져간 키로 그 키가 쓰인 이력을 푸는 것(관리자가 서버에서 그 버전의 키를 파기해도 막지 못함). 이름은 예외입니다. 이름 키는 바뀌지 않으므로, 떠난 멤버가 새 커밋을 계속 받을 수 있으면 새로 생기거나 이름이 바뀐 파일과 폴더의 이름을 읽을 수 있습니다. 내용은 읽지 못합니다([offboarding.md](docs/operations/offboarding.md)) |
| 유출된 실행 자격 증명으로 소스를 푸는 것(실행 토큰으로는 결과물 키만 받음) | 빌드 결과물의 리버스 엔지니어링. Python 같은 인터프리터 언어는 봉인된 결과물 안에 소스가 들어 있음 |
| 분실한 노트북(복호화하려면 키 서버와 유효한 편집 세션이 필요하고, 관리자가 세션을 폐기할 수 있음) | 빌드 명령, 의존성, 개발 컨테이너 안에서 실행되는 코드. 이들은 평문을 볼 수 있고, 개발 컨테이너의 코드는 그 PC의 이후 세션이 불러올 에디터 서버와 확장을 바꿀 수 있습니다([SECURITY.ko.md](SECURITY.ko.md#알려진-한계)). 신뢰할 수 있는 이미지와 의존성만 쓰세요 |
| | 파일을 예전 판으로 되돌린 것, 지운 것, 누군가 갖고 있던 옛 키로 봉인한 것. 감지하지 못하므로 저장소에 쓸 수 있는 사람을 관리하세요([SECURITY.ko.md](SECURITY.ko.md#알려진-한계)) |
| | Cursor AI 채팅과 인덱싱, 파일 이름·검색 기록 같은 편집기 자체의 기록(감수하기로 한 예외이며, 목록은 [plaintext-locations.md](docs/operations/plaintext-locations.md)에 있음) |
| | 도입 전에 평문으로 커밋된 이력. 보호할 프로젝트는 새 저장소에서 시작하세요 |
| | 앞의 표에 나온 메타데이터: 이름 길이, 폴더 구조, 파일 크기, 헤더, Git 메타데이터 |
| | 브라우저에서 실행되거나 고객 PC에 배포되는 코드 |

> [!IMPORTANT]
> SchrodingerBuild는 운영자로부터도 데이터를 숨기는 **제로 지식(zero-knowledge) 구조가 아닙니다.** 루트 키와 데이터베이스를 모두 가진 사람은 모든 키를 풀 수 있습니다. 키 서버는 신뢰할 수 있는 인프라에서 운영하세요.

전체 위협 모델은 [전체 설계](docs/superpowers/specs/2026-10-26-schrodinger-build-design.md) 1.1절에 있습니다. 편집기가 호스트에 평문을 남길 수 있는 위치를 실제로 확인한 목록은 [docs/operations/plaintext-locations.md](docs/operations/plaintext-locations.md)에 있습니다.

## 로드맵

```mermaid
flowchart LR
  M1["✅ M1 · M1.1<br/>암호화 라이브러리<br/>키 서버"] --> M2["✅ M2<br/>컨테이너에서<br/>편집"]
  M2 --> M3A["✅ M3-A<br/>봉인 빌드와<br/>실행"]
  M3A --> M3B["✅ M3-B<br/>편집기에서 실행,<br/>테스트, 디버그"]
  M3B --> M4["✅ M4<br/>Git 비교와<br/>병합"]
  M4 --> M5["✅ M5<br/>Node.js, C/C++,<br/>Java, C#"]
  M4 --> M9["✅ M9<br/>Git 기록과<br/>blame"]
  M9 --> M10["✅ M10<br/>내용으로<br/>이름 바꿈 짝짓기"]
  M10 --> M11["✅ M11<br/>컨테이너 창의<br/>스테이징과 커밋"]
  M3A --> M12["✅ M12<br/>sbuild test와<br/>시험 리포트"]
  M12 --> M13["✅ M13<br/>대상의 빌드 환경에서<br/>편집"]
  M3A --> M14["✅ M14<br/>배포 자격 증명,<br/>무인 실행"]
  M1 -.-> M6["🗓️ M6<br/>클라우드 배포<br/>검증"]
```

| 영역 | 마일스톤 | 상태 |
|---|---|---|
| 암호화 라이브러리: 파일 형식, 키 래핑, 경로 바인딩, 이름 암호화 | M1 | ✅ 완료 |
| 키 서버: TOTP 로그인, 프로젝트·멤버 관리, 키 교체, 계정 복구, 계정 잠금, 감사 로그 | M1, M1.1 | ✅ 완료 |
| Docker Compose로 직접 운영하는 배포 | M1 | ✅ 완료 |
| 에디터 연동(Cursor 우선, VS Code 호환): 컨테이너에서 편집, 저장 시 암호화, 이름 암호화, 임시본, 재암호화, 기존 코드 가져오기 | M2 | ✅ 완료 |
| 봉인 빌드와 보호된 실행(`sbuild build`, `sbuild run`) | M3-A | ✅ 완료 |
| 에디터 컨테이너 안에서 실행·테스트·디버그(Go, Python, Rust). 포워딩한 포트는 이 PC에서만 접속 가능 | M3-B | ✅ 완료 |
| 암호화된 파일의 Git 비교·병합 내용을 컨테이너 창에서만 평문으로 표시 | M4 | ✅ 완료 |
| 지원 언어 추가: Node.js(TypeScript), C/C++, Java, C# | M5 | ✅ 완료 |
| 암호화된 파일의 Git 기록(파일·커밋 기록, blame, 브랜치 비교)을 컨테이너 창에서만 평문으로 표시 | M9 | ✅ 완료 |
| 컨테이너 창의 변경 목록과 기록에서 내용으로 이름 바꿈 짝짓기 | M10 | ✅ 완료 |
| 컨테이너 창에서 평문 경로로 파일 스테이징·풀기·커밋(병합 커밋 포함). git 쓰기는 호스트가 한다 | M11 | ✅ 완료 |
| 편집기 없이 시험 돌리기(`sbuild test`). 고른 시험 리포트만 호스트에 쓴다 | M12 | ✅ 완료 |
| 대상의 빌드 환경에서 편집하기(`dev.target`). 편집기 컨테이너를 대상의 빌드 Dockerfile로 만든다. `sbuild build`와 같은 이미지다 | M13 | ✅ 완료 |
| 서버의 무인 실행용 배포 자격 증명. 결과물만 열 수 있고 소스는 열 수 없다 | M14 | ✅ 완료 |
| 같은 서버 이미지를 Railway + Supabase에서 처음부터 끝까지 확인 | M6 | 🗓️ 예정 |

## 시작하기

| 하려는 일 | 시작할 곳 |
|---|---|
| Cursor나 VS Code에서 보호된 저장소 편집 | [에디터 확장 사용법](docs/extension.md) |
| 봉인된 결과물 빌드와 실행 | [CLI 사용법](docs/cli.md), [examples/](examples/README.md) |
| 팀에서 쓸 키 서버 운영 | [직접 운영하는 배포](#직접-운영하는-배포), [서버 배포·백업·복원](docs/operations/deploy-server.md), [`.env.example`](.env.example), [운영 안내](docs/operations/) |
| SchrodingerBuild 개발에 참여 | [빌드와 테스트](#빌드와-테스트), [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md), [AGENTS.md](AGENTS.md) |

### 요구 사항

| | 버전 | 필요한 경우 |
|---|---|---|
| Node.js | 22.12 이상 | 항상 |
| pnpm | 10.32.1 (`corepack enable`이 고정된 버전을 씀) | 소스에서 빌드할 때 |
| Docker | Windows: Docker Desktop(WSL2 백엔드). Linux: Docker Engine(rootful). `sbuild` CLI만 실측했고 편집은 재지 않았습니다. arm64 Linux: CLI와 컨테이너 보안 검사는 실제 arm64 기계에서 실측했고, 편집은 에뮬레이션으로만 쟀습니다. macOS: 실측하지 않았습니다 | 개발 컨테이너, 빌드, 서버 테스트 |
| 편집기 | Cursor(3.27–3.31에서 동작 확인) 또는 VS Code 1.144 이상. 확장은 VS Code 1.128 이상이면 설치되지만, 1.144 미만에서는 편집을 시작할 수 없음 | 편집할 때 |
| 컨테이너 확장 | Cursor: `anysphere.remote-containers`, VS Code: `ms-vscode-remote.remote-containers` | 편집할 때 |
| Go | 1.27 이상 | CLI의 감시 바이너리를 빌드할 때만 |

### 에디터 확장과 CLI 설치

```sh
corepack enable && pnpm install

# 에디터 확장: VSIX 파일 하나에 컨테이너 쪽 확장까지 들어 있습니다
pnpm --filter sbuild-ui package
cursor --install-extension packages/ext-ui/dist/sbuild-ui.vsix    # VS Code는 code --install-extension …

# sbuild CLI: 번들, 감시 바이너리(Go 필요), tarball을 만듭니다
pnpm --filter @sbuild/cli run pack:cli
npm install -g packages/cli/dist/sbuild-cli-<버전>.tgz
```

GitHub 릴리스를 게시하면 같은 두 파일 `sbuild-ui.vsix`와 `sbuild-cli-<버전>.tgz`가 그 릴리스에 올라갑니다. [Releases](https://github.com/xzawed/SchrodingerBuild/releases)에서 두 파일을 받아(v0.2.14부터), 받은 파일로 위의 두 설치 명령을 실행해도 됩니다.

받은 파일은 [GitHub CLI](https://cli.github.com/)(2.68 이상, 로그인한 상태)로 확인합니다. `<태그>`는 그 릴리스의 태그입니다.

```sh
gh attestation verify sbuild-ui.vsix --repo xzawed/SchrodingerBuild --signer-workflow xzawed/SchrodingerBuild/.github/workflows/release-vsix.yml --source-ref refs/tags/<태그>
gh attestation verify sbuild-cli-<버전>.tgz --repo xzawed/SchrodingerBuild --signer-workflow xzawed/SchrodingerBuild/.github/workflows/release-cli.yml --source-ref refs/tags/<태그>
```

성공하면 이 저장소의 릴리스 워크플로가 그 태그의 커밋으로 바로 그 파일을 만든 것입니다. 소스나 의존성에 결함이 없다는 뜻은 아니며, 저장소 자체에 해로운 변경이 들어가지 않았다는 뜻도 아닙니다. v0.2.11까지의 릴리스에는 이 출처 증명(attestation)이 없어 명령이 실패합니다.

설치가 끝나면 보호된 저장소의 클론을 열고 다음 순서로 진행합니다.

1. 명령 팔레트에서 **`SchrodingerBuild: 편집 시작`** 명령을 실행합니다. 처음 실행하면 서버 주소를 묻습니다. 비어 있는 새 저장소라면 먼저 **`SchrodingerBuild: 보호된 프로젝트에 연결`** 명령으로 서버 주소와 프로젝트 ID를 입력합니다. Cursor는 작업 공간 신뢰가 기본으로 꺼져 있어, 폴더에 든 작업과 설정이 폴더를 열 때 묻지 않고 적용될 수 있습니다. 확장이 신뢰를 켤지 물어보며, 보호된 클론은 신뢰하지 않아도 편집할 수 있습니다. 다만 신뢰하지 않은 클론에서는 로컬 창의 소스 제어가 꺼집니다([에디터 확장 사용법](docs/extension.md)).
2. 비밀번호와 일회용 코드로 로그인하면 창이 개발 컨테이너 안에서 다시 열립니다.
3. 평소처럼 편집, 실행, 테스트, 디버그를 합니다. 커밋은 컨테이너 창이나 호스트에서, push는 호스트 터미널에서 합니다. 클론을 신뢰하면 로컬 창의 소스 제어로도 push할 수 있습니다.
4. `sbuild build <대상>`으로 빌드하고, `sbuild run <파일>.sbx`로 결과물을 실행합니다. 대상의 시험은 `sbuild test <대상>`으로 돌립니다. 고른 리포트는 출력 폴더의 `<UTC>-<8 hex>.reports`에 쓰입니다([docs/cli.md](docs/cli.md)).
5. 사람의 로그인 없이 서버에서 봉인 파일을 계속 돌리려면, 관리자가 프로젝트의 배포 자격 증명을 만들고 서버가 systemd로 `sbuild run`을 실행합니다([docs/operations/deploy-run.md](docs/operations/deploy-run.md)). 무인 실행은 Linux에서만 지원합니다.

기존 평문 코드를 새 보호 저장소로 옮겨 오려면 **`SchrodingerBuild: 기존 코드 가져오기`** 명령을 사용합니다.

### 빌드와 테스트

```sh
corepack enable && pnpm install
pnpm dev:db       # 개발·테스트용 PostgreSQL 17
pnpm typecheck
pnpm build
pnpm test
```

- 서버 테스트는 실제 PostgreSQL에서 실행하며, 테스트마다 임시 데이터베이스를 만들었다가 지웁니다.
- 패키지 하나만 테스트하려면 `pnpm --filter <name> test`를 실행합니다. `<name>`에는 해당 패키지 `package.json`의 `name` 값을 넣습니다(예: `@sbuild/sync`, `sbuild-ui`).
- `node scripts/test-linux.mjs`는 `@sbuild/sync`, `sbuild-workspace`, `@sbuild/cli` 테스트를 Linux 컨테이너에서 실행합니다. Windows에서는 건너뛰는 심볼릭 링크·파일 모드 테스트도 이때 함께 실행됩니다.

### 로컬에서 서버 실행

서버는 `.env` 파일을 자동으로 읽지 않으므로, Node.js의 `--env-file` 옵션으로 넘겨 줍니다.

1. `.env.example`을 `.env`로 복사합니다. `.env`는 절대 커밋하지 마세요.
2. `.env`에 새로 생성한 `ROOT_KEY`를 넣고, `ROOT_KEY_ID`(필수)는 그대로 둔 채, 개발용으로 `MAIL_TRANSPORT=log`를 설정합니다. 각 변수의 설명은 `.env.example`에 있습니다.
3. 빌드하고 실행합니다.

   ```sh
   pnpm dev:db
   pnpm build
   node --env-file=.env packages/server/dist/main.js
   ```

4. 다른 터미널에서 첫 관리자 계정을 만듭니다.

   ```sh
   node --env-file=.env packages/server/dist/bootstrap.js create-admin --email=admin@example.com
   ```

   비밀번호(12자 이상)를 두 번 묻고, 입력하는 글자는 화면에 보이지 않습니다. 스크립트에서는 비밀번호를 파이프로 넘기고 `--password-stdin`을 붙이세요. 명령 인자로는 받지 않습니다. 그다음 `otpauth://` 주소를 한 번만 출력하므로, 그 자리에서 OTP 앱에 등록하세요.

5. `curl http://localhost:8080/healthz`가 `{"ok":true}`를 반환하면 서버가 정상적으로 실행 중입니다.

`MAIL_TRANSPORT=log`를 쓰면 계정 링크와 일회용 코드가 서버 로그에 그대로 기록됩니다. 본인 PC에서만 사용하세요.

### 직접 운영하는 배포

```mermaid
flowchart LR
  Clients["편집기와 sbuild CLI"] -->|HTTPS| Proxy["TLS 리버스 프록시"]
  Proxy -->|"127.0.0.1:8080"| Srv["sbuild 서버 컨테이너"]
  Secret[("Docker secret<br/>root_key")] -.-> Srv
  Srv --> PG[("PostgreSQL 17<br/>pgdata 볼륨")]
```

`docker-compose.yml`은 PostgreSQL과 서버를 실행합니다. 서버 포트는 루프백 주소에만 열고, 루트 키는 Docker secret으로 전달합니다. 서버 앞에 TLS 리버스 프록시를 두고, `.env.example`에 있는 HTTPS 전용 설정을 켜세요. 설정이 틀린 서버가 끝없이 다시 뜨지 않도록 처음에는 재시작 정책이 없습니다. 서버가 제대로 뜬 것을 확인했으면 `docker-compose.yml`의 `restart: unless-stopped` 줄을 켜고 `docker compose up -d`를 다시 실행하세요. 이미 뜬 컨테이너는 옛 정책을 그대로 씁니다. 켜지 않으면 서버가 죽거나 호스트가 다시 시작한 뒤에 멈춘 채로 있습니다.

> [!WARNING]
> 루트 키와 데이터베이스는 **각각 따로**, 안전하게 백업하세요. 데이터베이스에는 키가 래핑된 상태로만 저장되며, 이를 풀 수 있는 것은 루트 키뿐입니다. 둘 중 하나라도 백업 없이 잃으면 암호화된 코드는 복구할 수 없습니다. 키를 교체할 때마다 새 키가 생기므로 처음 한 번의 백업으로는 모자랍니다. 매일 백업하고, 프로젝트를 만들거나 키를 교체한 뒤에는 바로 한 번 더 하세요.

관리자는 두 명을 두세요. 한 명이 비밀번호나 OTP 기기를 잃어도 다른 관리자가 관리자 API로 되살릴 수 있습니다. 한 명뿐이면 서버 셸에서 명령을 실행해야 다시 들어갈 수 있습니다([account-recovery.md](docs/operations/account-recovery.md)).

처음 띄우기부터 리버스 프록시, 백업, 복원, 올리기와 되돌리기까지의 순서는 [docs/operations/deploy-server.md](docs/operations/deploy-server.md)에 있습니다. 복원하면 백업 뒤에 끊은 접근도 되살아납니다. 다시 끊는 방법도 그 문서에 있습니다.

그 밖의 운영 절차(계정 복구, 퇴사자 처리, 서버에서 봉인 파일 실행, 서버 이미지 갱신, 오프라인 미러)는 [docs/operations/](docs/operations/)에 있습니다.

## 저장소 구조

```mermaid
flowchart TB
  crypto["@sbuild/crypto"]
  ec["@sbuild/edit-client"]
  proto["@sbuild/ext-protocol"]
  crypto --> sync["@sbuild/sync"]
  crypto --> server["@sbuild/server<br/>키 서버"]
  sync --> ws["sbuild-workspace<br/>컨테이너 확장"]
  proto --> ws
  proto --> ui["sbuild-ui<br/>호스트 확장"]
  ec --> ui
  proto --> targets["@sbuild/targets"]
  targets --> ui
  tools["@sbuild/host-tools"] --> ui
  tools --> cli
  targets --> cli["@sbuild/cli<br/>Go 감시 프로세스 포함"]
  ec --> cli
  ws -. "VSIX에 포함" .-> ui
```

<sub>화살표는 어떤 패키지에서 그 패키지를 사용하는 패키지 쪽을 가리킵니다. `sbuild-ui`, `sbuild-workspace`, `@sbuild/targets`, `@sbuild/cli`도 `@sbuild/crypto`를 직접 사용하지만, 그림을 단순하게 하려고 이 네 화살표는 생략했습니다.</sub>

```
packages/
  crypto/         @sbuild/crypto         파일 형식, 키 래핑, 이름 암호화, 봉인
  server/         @sbuild/server         인증·키 서버(Fastify, PostgreSQL)
  sync/           @sbuild/sync           동기화: 암호문 저장소 ↔ 평문 작업 공간
  edit-client/    @sbuild/edit-client    편집 세션 HTTP 클라이언트와 세션 감시
  ext-protocol/   @sbuild/ext-protocol   두 확장이 함께 쓰는 명령 정의
  ext-ui/         sbuild-ui              호스트 확장: 로그인, 컨테이너·창 관리
  ext-workspace/  sbuild-workspace       컨테이너 확장: 동기화. sbuild-ui에 포함
  targets/        @sbuild/targets        schrodinger.yml의 targets: 파서, 규칙, glob, 환경 이미지 태그(CLI, sbuild-ui)
  host-tools/     @sbuild/host-tools     사용자 PC의 git과 docker 찾기, git 필터 끄기, docker 클라이언트를 그것이 띄운 것까지 끝내기(CLI, sbuild-ui)
  cli/            @sbuild/cli            sbuild: 봉인 빌드와 실행. guard/는 Go로 만든 감시 프로세스
images/                                  개발 이미지(Go, Python, Rust, Node.js, C/C++, Java, C#)와 감시 프로세스
examples/                                Rust, Go, Python, Node.js, C/C++, Java, C# 빌드 대상을 갖춘 예제 프로젝트
docker/                                  서버 컨테이너 이미지
docs/                                    사용 안내, 설계, 계획, 실제 환경 검증 보고서
scripts/                                 CI 검사, Linux 테스트 실행기, e2e 하네스
docker-compose.yml                       직접 운영용 배포(PostgreSQL + 서버)
docker-compose.dev.yml                   개발·테스트용 PostgreSQL
.env.example                             모든 서버 설정과 기본값, 설명
spikes/                                  폐기한 프로토타입. 빌드·테스트 대상 아님
```

## 문서

| 궁금한 것 | 참고 문서 |
|---|---|
| 에디터 확장은 어떻게 설치하고 쓰나요? | [docs/extension.md](docs/extension.md) |
| `sbuild`로 어떻게 빌드하고 실행하나요? | [docs/cli.md](docs/cli.md), [examples/README.md](examples/README.md) |
| 서버 API는 어떻게 되나요? 오류 코드와 요청 한도는? | [docs/server.md](docs/server.md) |
| 파일 형식과 이름 암호화는 정확히 어떻게 동작하나요? | [docs/crypto.md](docs/crypto.md) |
| 서버는 어떻게 운영하나요? PC에 평문이 남을 수 있는 곳은? | [deploy-server.md](docs/operations/deploy-server.md), [docs/operations/](docs/operations/), [plaintext-locations.md](docs/operations/plaintext-locations.md) |
| 왜 이렇게 설계했나요? | [전체 설계](docs/superpowers/specs/2026-10-26-schrodinger-build-design.md), [에디터 설계(M2)](docs/superpowers/specs/2026-10-28-m2-editor-core-design.md), [봉인 빌드와 실행(M3-A)](docs/superpowers/specs/2026-11-27-m3a-sealed-build-run-design.md), [개발 루프(M3-B)](docs/superpowers/specs/2026-11-28-m3b-dev-loop-design.md), [Git 비교·병합(M4)](docs/superpowers/specs/2026-11-29-m4-git-diff-merge-design.md), [Git 기록(M9)](docs/superpowers/specs/2026-12-16-m9-history-compare-design.md) |
| 어떻게 검증했나요? | [docs/superpowers/reports/](docs/superpowers/reports/)의 실제 환경 검증 보고서 |
| 어떤 설정이 있나요? | [`.env.example`](.env.example) |

## 기여하기

기여는 설계 문서를 먼저 쓰고, 작은 PR로 나누어 올리고, 실제 환경에서 검증하는 방식으로 진행합니다. 자세한 내용은 [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md)를 참고하세요. 코딩 에이전트는 [AGENTS.md](AGENTS.md)도 함께 읽습니다.

## 보안

취약점은 공개 이슈로 올리지 말아 주세요. 비공개로 제보하는 방법은 [SECURITY.ko.md](SECURITY.ko.md)에 있습니다.

## 라이선스

[Apache License 2.0](LICENSE)에 따라 배포됩니다. 라이선스 원문은 영어이며, 법적 효력은 원문을 기준으로 합니다.
