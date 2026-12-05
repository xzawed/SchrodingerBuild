<p align="center"><a href="README.md">English</a> · <b>한국어</b></p>

<p align="center">
  <img src="docs/assets/readme/hero-ko.svg" width="100%" alt="SchrodingerBuild: 소스 코드는 Git, 백업, 모든 클론에서 암호문으로 남고, 편집과 빌드는 잠깐 쓰고 버리는 컨테이너 안에서 복호화해 합니다.">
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

SchrodingerBuild는 언어에 관계없이 저장소의 모든 파일을 암호화하고, 파일과 폴더 이름까지 암호화합니다. 저장소와 그 이력, 모든 클론에서 파일 내용과 이름은 암호문입니다. 커밋 메시지 같은 Git 자체의 메타데이터는 그대로 읽힙니다. 개발자는 잠깐 쓰고 버리는 개발 컨테이너 안에서 복호화된 코드를 편집하고, 빌드는 짧게 사는 컨테이너 안에서 복호화합니다. 직접 운영하는 키 서버의 키가 없으면 저장소 사본의 파일은 읽을 수 없습니다.

> [!NOTE]
> **정식 출시 전입니다.** 지금 동작하는 것은 암호 라이브러리, 직접 운영하는 키 서버, Cursor·VS Code 에디터 확장(컨테이너 안에서 편집, 실행, 시험, 디버그), `sbuild` 명령(봉인 빌드와 보호된 실행)입니다. 확장과 명령은 이 저장소에서 빌드합니다. GitHub 릴리스를 게시하면 VSIX가 올라갑니다. 암호화된 파일의 Git 비교·병합은 구현 계획 단계입니다. [로드맵](#로드맵)을 보세요.

## 왜 필요한가

소스 코드는 흔한 방식으로 새어 나갑니다. SchrodingerBuild는 새어 나간 사본을 키 없이는 쓸모없게 만들면서, 평소 개발 방식은 최대한 그대로 둡니다.

| 새어 나가는 경로 | SchrodingerBuild가 없으면 사본에 든 것 | SchrodingerBuild가 있으면 |
|---|---|---|
| 저장소가 복사되거나 엉뚱한 원격 저장소로 push됨 | 소스 전체 | 파일 이름까지 암호화된 암호문 |
| 백업이나 파일 공유가 노출됨 | 소스 전체 | 암호문 |
| 노트북을 잃어버리거나 도난당함 | 바로 쓸 수 있는 클론 | 암호문. 복호화하려면 키 서버와, 만료(기본 24시간)되지 않았고 관리자가 폐기하지 않은 편집 세션이 필요함. 새 세션에는 비밀번호와 1회용 코드가 필요함 |
| 팀원이 떠남 | 계속 남는 클론 | 접근이 회수되고, 새로 저장하는 파일은 떠난 사람이 받은 적 없는 새 데이터 키 판으로 암호화됨 |

## 같은 저장소의 두 모습

<p align="center">
  <img src="docs/assets/readme/two-views-ko.svg" width="100%" alt="왼쪽: 호스트 클론에는 base32로 암호화된 이름과 SCHR 매직으로 시작하는 바이너리 내용이 있고, git diff --stat은 바이너리 변경만 보여 줍니다. 오른쪽: 컨테이너 창에는 같은 파일이 읽을 수 있는 이름과 Go 소스로 보입니다.">
</p>

Git, 원격 저장소, 백업이 보는 것은 언제나 왼쪽입니다. 오른쪽은 편집 세션이 열려 있는 동안 컨테이너의 메모리 파일 시스템(tmpfs) 안에만 있습니다. 그림의 이름과 16진수 바이트는 `@sbuild/crypto`가 실제로 만든 값입니다.

## 동작 방식

### 구성

<p align="center">
  <img src="docs/assets/readme/architecture-ko.svg" width="100%" alt="구성. 위: 감싼 키를 가진 PostgreSQL과 함께 직접 운영하는 키 서버, 암호화된 파일을 가진 Git 원격 저장소. 개발자 PC: sbuild-ui와 sbuild CLI가 키 서버에서 키를 받고, 호스트 클론은 암호화된 파일과 평문 Git 메타데이터를 가지며 Git 원격 저장소와 오갑니다. Docker: 개발 컨테이너의 sbuild-workspace는 키를 메모리에, 평문을 tmpfs에 두고 암호문 /repo 바인드 마운트로 클론과 이어집니다. 빌드·실행 컨테이너는 네트워크 없는 도우미와 tmpfs 볼륨을 쓰고 클론을 읽기 전용으로 읽습니다.">
</p>

- **동기화 엔진은 호스트 클론에 암호문만 씁니다.** 편집은 암호화되어 원자적으로 다시 쓰입니다. 클론은 `.git`이 읽기 전용인 바인드 마운트로 컨테이너에 들어갑니다. 컨테이너 안의 코드가 클론에 그 밖의 것을 쓰면 세션 끝 검사가 찾아내고, 클론을 다시 열지 않습니다.
- **키는 메모리로만 오갑니다.** 호스트 확장은 키를 VS Code 명령 인자로 컨테이너에 넘깁니다. Docker 실행 인자, 환경 변수, 라벨, 파일로는 넘기지 않고, 세션이 끝나면 컨테이너가 키를 0으로 지웁니다.
- **서버는 코드가 아니라 키를 맡습니다.** 인증한 멤버에게만 키를 내주고, 보안과 관련된 동작을 감사 로그에 남기며, 마스터 키는 어떤 응답으로도 돌려주지 않습니다.

| 구성 요소 | 도는 곳 | 가지는 것 |
|---|---|---|
| `sbuild-ui` | 호스트, 편집기 안 | OS 보안 저장소의 편집 세션 토큰. `schrodinger.yml`을 복호화해 개발 이미지를 고르고 키를 컨테이너에 넘기는 동안 메모리의 키. 로그·알림·저장 상태에는 개수만 남기고 평문 이름이나 내용은 남기지 않음 |
| `sbuild-workspace` | 개발 컨테이너 | 메모리의 데이터 키와 이름 키. 평문은 tmpfs에만 |
| 키 서버 | 직접 운영하는 서버 | PostgreSQL에 감싸 둔 키. 루트 키는 환경 변수나 Docker secret으로 받음 |
| `sbuild` CLI | 호스트 | 도우미에 넘길 때까지만 키. `schrodinger.yml`과 대상의 Dockerfile만 메모리에서 복호화. 봉인 파일(`.sbx`)을 쓰고, Docker에는 환경 이미지(Dockerfile 내용 포함)와 내려받은 의존성의 캐시 볼륨이 남음 |
| 도우미와 감시 | 빌드·실행 컨테이너 | 도우미는 네트워크 없이 풀고 봉인함. 감시는 CLI가 사라지면 작업을 멈춤 |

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
  UI->>Srv: 비밀번호와 OTP로 로그인, 유효한 세션 토큰이 있으면 생략
  Srv-->>UI: 편집 세션 토큰(기본 24시간), 데이터 키, 이름 키
  UI->>UI: schrodinger.yml을 메모리에서 복호화해 개발 이미지 고르기
  UI->>WS: 개발 컨테이너를 띄우고 창을 바꿈
  UI->>Srv: 컨테이너 창이 키를 다시 받음
  Srv-->>UI: 현재 데이터 키와 이름 키
  UI->>WS: WS.start로 키 전달
  WS->>Clone: /repo의 암호문 읽기
  WS->>WS: /workspace(tmpfs)에 복호화
  par 편집하는 동안
    Dev->>WS: 편집하고 저장
    WS->>Clone: 암호화해서 원자적으로 쓰기
  and 30초마다
    UI->>Srv: 상태 확인
    UI->>WS: 핑
  end
  Dev->>UI: 편집 종료
  UI->>WS: 저장, 임시본 쓰기, WS.stop으로 키 삭제
  UI->>UI: 컨테이너 삭제와 클론 검사
  UI->>UI: 검사가 깨끗할 때만 클론 다시 열기
```

로그인 토큰은 편집 세션을 발급받는 데만 쓰고 버립니다. 세션은 만료, 폐기, 서버 연락 두절, 컨테이너 사라짐으로도 끝납니다. 저장하지 않은 편집기는 암호화된 임시본으로 남았다가 다음 시작 때 되살아납니다. 컨테이너가 사라졌거나 동기화가 멈춰 끝날 때는 임시본을 쓰지 않습니다. 편집기 강제 종료나 전원 차단에도 임시본은 생기지 않고, 1초 자동 저장에 기댑니다. 편집기가 비정상 종료하면 컨테이너 안 감시 프로세스가 약 290초 뒤 컨테이너를 끝냅니다. 자세한 규칙과 시간은 [docs/extension.md](docs/extension.md#세션이-끝나는-경우와-안내-문구)에 있습니다.

커밋과 push는 평소처럼 로컬 창이나 호스트 터미널에서 합니다. Git에는 파일 내용과 이름이 암호문으로 들어가고, 커밋 메시지는 쓴 그대로 남습니다.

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
  CLI->>Srv: 로그인, 1회용 빌드 토큰
  Srv-->>CLI: 데이터 키들과 이름 키
  CLI->>H: 표준 입력으로 키 전달
  H->>H: 클론을 tmpfs 볼륨에 복호화
  CLI->>B: 빌드 명령 실행, 안에는 키 없음
  H-->>CLI: 결과물을 .sbx 파일로 봉인
  CLI->>CLI: 볼륨 삭제, 로그아웃

  Note over CLI,A: sbuild run app.sbx
  CLI->>Srv: 로그인, 1회용 실행 토큰
  Srv-->>CLI: 결과물 키만
  CLI->>H: 표준 입력으로 결과물 키 전달
  H->>H: tmpfs 볼륨에 봉인 풀기
  CLI->>A: 앱 시작, 포트는 -p로 바꾸지 않으면 127.0.0.1에만
  CLI->>CLI: 앱이 끝나면 볼륨 삭제, 로그아웃
```

실행 토큰은 **결과물 키만** 돌려줍니다. 결과물 키로는 봉인 파일(`.sbx`)만 열 수 있으므로, 소프트웨어를 실행할 권한이 그 소스를 읽을 권한이 되지 않습니다. 대상은 `schrodinger.yml`에 적습니다. [examples/](examples/README.md)에 Rust, Go, Python 대상을 가진 프로젝트 하나가 있습니다.

### 키

```mermaid
flowchart TD
  RK["루트 키<br/>환경 변수나 Docker secret, DB 밖"]
  MK["마스터 키<br/>DB에 감싸 둠, 서버 밖으로 나가지 않음"]
  DEK["프로젝트 데이터 키(DEK)<br/>판: active, readonly, destroyed"]
  NK["프로젝트 이름 키<br/>프로젝트마다 하나"]
  AK["결과물 키<br/>DEK에서 HKDF로 파생, 저장하지 않음"]
  OTP["OTP 비밀"]
  F["파일 내용"]
  N["파일·폴더 이름"]
  S["봉인한 빌드 결과물(.sbx)"]

  RK -->|감쌈| MK
  RK -->|봉인| OTP
  MK -->|감쌈| DEK
  MK -->|감쌈| NK
  DEK -.->|파생| AK
  DEK -->|암호화| F
  NK -->|암호화| N
  AK -->|"파일마다 봉인 키 파생"| S
```

| 일 | 일어나는 것 | 파일을 다시 쓰나 |
|---|---|---|
| 마스터 키 교체(기본 7일마다) | 서버가 모든 데이터 키와 이름 키를 새 마스터 키로 다시 감쌈 | 아니요 |
| 멤버 제외나 계정 비활성화 | 새 데이터 키 판이 활성이 되고, 프로젝트에 "재암호화 필요"가 표시됨 | 새 저장은 바로 새 판을 씀. `SchrodingerBuild: 저장소 재암호화` 명령이 체크아웃을 다시 씀 |
| 관리자가 옛 데이터 키 판을 파기 | 그 판으로 암호화된 모든 파일을 영구히 읽을 수 없음: 이력, 다른 브랜치, 아직 재암호화하지 않은 체크아웃 | 아니요 |
| 루트 키 교체 | 관리자가 마스터 키를 다시 감싸고 OTP 비밀을 새 루트 키로 다시 봉인함 | 아니요 |

| 요청하는 쪽 | 서버가 돌려주는 것 |
|---|---|
| 편집기(편집 세션) | 현재 데이터 키, 이름 키, 요청하면 파기되지 않은 옛 판 |
| `sbuild build`(빌드 토큰) | 데이터 키 판들과 이름 키 |
| `sbuild run`(실행 토큰) | 결과물 키만 |

### 파일 형식

<p align="center">
  <img src="docs/assets/readme/file-format-ko.svg" width="100%" alt="암호화된 파일의 배치: 37바이트 머리말(SCHR 매직 4바이트, 형식 판 1바이트, 프로젝트 ID 16바이트, DEK 판 4바이트, nonce 12바이트), 암호문, 16바이트 GCM 태그. 머리말과 정규화한 상대 경로가 추가 인증 데이터(AAD)입니다.">
</p>

파일 이름은 프로젝트 이름 키로 경로 조각마다 암호화합니다(HMAC으로 만든 IV와 AES-256-CTR, 소문자 base32로 표기). 같은 부모 아래 같은 이름은 늘 같은 문자열이 되므로 Git이 파일을 그대로 추적합니다. 자세한 내용은 [docs/crypto.md](docs/crypto.md)에 있습니다.

**키 없이 저장소 사본에서 알 수 있는 것:**

| 보이는 것 | 보이지 않는 것 |
|---|---|
| 폴더가 몇 겹인지, 어느 이름들이 같은 폴더에 있는지(`/`는 암호화하지 않음) | 파일과 폴더 이름 |
| 이름마다의 길이(UTF-8 바이트 수) | 파일 내용 |
| 파일마다의 크기(평문 + 53바이트) | 봉인 파일(`.sbx`)의 속(파일 이름, 개수, 언어) |
| 암호화하지 않은 머리말: 형식, 프로젝트 ID, 데이터 키 판, nonce | |
| Git 메타데이터: 커밋 메시지, 작성자, 브랜치 이름 | |
| 클론의 `.git/config`에 든 서버 주소, 프로젝트 ID, 클론 ID, 개발 이미지 이름 | |

## 위협 모델

| 🛡️ 막는 것 | ⚠️ 막지 못하는 것 |
|---|---|
| 키 없는 사람의 손에 들어간 저장소, 백업, 클론 | 개발자 PC의 관리자 권한으로 편집기나 컨테이너의 메모리, Docker 가상 머신의 스왑을 읽는 것 |
| 고치거나 바꿔치기하거나 옮긴 암호화 파일(경로에 묶인 인증 암호화) | 권한 있는 개발자가 화면의 평문을 복사하는 것 |
| 떠난 멤버의 옛 키로, 접근을 잃은 뒤 저장된 코드를 푸는 것 | 멤버가 접근 권한이 있을 때 가져간 키: 관리자가 그 키 판을 파기하기 전까지, 그 키가 덮는 이력 |
| 새어 나간 실행 자격 증명으로 소스를 푸는 것(실행 토큰은 결과물 키만 받음) | 빌드 결과물의 리버스 엔지니어링. Python처럼 해석되는 언어는 봉인한 결과물에 담은 소스가 들어 있음 |
| 잃어버린 노트북: 복호화하려면 키 서버와 유효한 편집 세션이 필요하고, 관리자가 그 세션을 폐기할 수 있음 | 빌드 명령, 의존성, 개발 컨테이너 안의 코드: 평문을 봄. 믿을 수 있는 이미지와 의존성만 씀 |
| | Cursor AI 채팅과 색인, 파일 이름·검색 기록 같은 편집기 자체 기록(수용한 예외, [plaintext-locations.md](docs/operations/plaintext-locations.md)에 목록) |
| | 도입 전에 평문으로 커밋한 이력. 보호할 프로젝트는 새 저장소로 시작 |
| | 위 표의 메타데이터: 이름 길이, 폴더 모양, 크기, 머리말, Git 메타데이터 |
| | 브라우저에서 돌거나 고객 PC에 배포하는 코드 |

> [!IMPORTANT]
> SchrodingerBuild는 운영자에 대해 **제로 지식(zero-knowledge)이 아닙니다.** 루트 키와 데이터베이스를 함께 가진 사람은 모든 키를 풀 수 있습니다. 키 서버는 믿을 수 있는 기반에서 운영하세요.

위협 모델 전체는 [전체 설계](docs/superpowers/specs/2026-10-26-schrodinger-build-design.md) 1.1절에 있습니다. 편집기가 호스트에 평문을 남길 수 있는 실측 위치는 [docs/operations/plaintext-locations.md](docs/operations/plaintext-locations.md)에 있습니다.

## 로드맵

```mermaid
flowchart LR
  M1["✅ M1 · M1.1<br/>암호 라이브러리<br/>키 서버"] --> M2["✅ M2<br/>컨테이너에서<br/>편집"]
  M2 --> M3A["✅ M3-A<br/>봉인 빌드와<br/>실행"]
  M3A --> M3B["✅ M3-B<br/>편집기에서 실행,<br/>시험, 디버그"]
  M3B --> M4["📐 M4<br/>Git 비교와<br/>병합"]
  M4 --> M5["🗓️ M5<br/>C#, Java,<br/>C/C++"]
  M3A -.-> DC["🗓️ 배포 자격 증명<br/>무인 실행"]
```

| 영역 | 마일스톤 | 상태 |
|---|---|---|
| 암호 라이브러리: 파일 형식, 키 감싸기, 경로 묶기, 이름 암호화 | M1 | ✅ 완료 |
| 키 서버: TOTP 로그인, 프로젝트와 멤버, 키 교체, 계정 복구, 잠금, 감사 로그 | M1, M1.1 | ✅ 완료 |
| Docker Compose로 직접 운영하는 배포 | M1 | ✅ 완료 |
| 에디터 연동(Cursor 우선, VS Code 호환): 컨테이너에서 편집, 저장 시 암호화, 이름 암호화, 임시본, 재암호화, 기존 코드 가져오기 | M2 | ✅ 완료 |
| 봉인 빌드와 보호된 실행(`sbuild build`, `sbuild run`) | M3-A | ✅ 완료 |
| 에디터 컨테이너 안에서 실행·시험·디버그: Go, Python, Rust. 전달한 포트는 이 PC에서만 | M3-B | ✅ 완료 |
| 암호화된 파일의 Git 비교·병합을 컨테이너 창에서만 읽을 수 있게 표시 | M4 | 📐 계획 단계: [설계 승인](docs/superpowers/specs/2026-11-29-m4-git-diff-merge-design.md), 스파이크 완료, [구현 계획](docs/superpowers/plans/2026-12-05-m4-git-diff-merge.md) |
| 지원 언어 추가: C#, Java, C/C++ | M5 | 🗓️ 시작 전 |
| 결과물만 풀고 소스는 풀 수 없는, 무인 실행용 배포 자격 증명 | — | 🗓️ 시작 전 |

## 시작하기

| 하려는 일 | 여기서 시작 |
|---|---|
| Cursor나 VS Code에서 보호된 저장소 편집 | [에디터 확장 사용법](docs/extension.md) |
| 봉인 결과물 빌드와 실행 | [CLI 사용법](docs/cli.md), [examples/](examples/README.md) |
| 팀이 쓸 키 서버 운영 | [직접 운영하는 배포](#직접-운영하는-배포), [`.env.example`](.env.example), [운영 안내](docs/operations/) |
| SchrodingerBuild 자체 개발 | [빌드와 시험](#빌드와-시험), [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md), [AGENTS.md](AGENTS.md) |

### 요구 사항

| | 버전 | 필요한 때 |
|---|---|---|
| Node.js | 22.12 이상 | 모든 경우 |
| pnpm | 10.32.1 (`corepack enable`이 고정된 버전을 씀) | 소스에서 빌드할 때 |
| Docker | Windows와 macOS에서는 Docker Desktop | 개발 컨테이너, 빌드, 서버 시험 |
| 컨테이너 확장 | Cursor: `anysphere.remote-containers`, VS Code: `ms-vscode-remote.remote-containers` | 편집할 때 |
| Go | 1.24 이상 | CLI의 감시 바이너리를 만들 때만 |

### 에디터 확장과 CLI 설치

```sh
corepack enable && pnpm install

# 에디터 확장: VSIX 하나. 컨테이너 쪽 확장이 그 안에 들어 있습니다
pnpm --filter sbuild-ui package
cursor --install-extension packages/ext-ui/dist/sbuild-ui.vsix    # VS Code는 code --install-extension …

# sbuild CLI: 번들, 감시 바이너리(Go 필요), tarball
pnpm --filter @sbuild/cli run pack:cli
npm install -g packages/cli/dist/sbuild-cli-<버전>.tgz
```

그다음 보호된 저장소의 클론에서:

1. 명령 팔레트에서 **`SchrodingerBuild: 편집 시작`** 명령을 실행합니다. 처음에는 서버 주소를 묻습니다. 비어 있는 새 저장소라면 먼저 **`SchrodingerBuild: 보호된 프로젝트에 연결`** 명령으로 서버 주소와 프로젝트 ID를 적습니다.
2. 비밀번호와 1회용 코드로 로그인합니다. 창이 개발 컨테이너 안에서 다시 열립니다.
3. 평소처럼 편집, 실행, 시험, 디버그를 합니다. 커밋과 push는 로컬 창이나 호스트 터미널에서 합니다.
4. `sbuild build <대상>`으로 빌드하고, `sbuild run <파일>.sbx`로 결과물을 실행합니다.

기존 평문 코드를 새 보호 저장소로 들이려면 **`SchrodingerBuild: 기존 코드 가져오기`** 명령을 씁니다.

### 빌드와 시험

```sh
corepack enable && pnpm install
pnpm dev:db       # 개발·시험용 PostgreSQL 17
pnpm typecheck
pnpm build
pnpm test
```

- 서버 시험은 실제 PostgreSQL로 돌립니다. 시험마다 임시 데이터베이스를 만들고 지웁니다.
- 패키지 하나만 시험하려면 `pnpm --filter <name> test`를 씁니다. `<name>`은 그 패키지 `package.json`의 `name`입니다(예: `@sbuild/sync`, `sbuild-ui`).
- `node scripts/test-linux.mjs`는 `@sbuild/sync`, `sbuild-workspace`, `@sbuild/cli` 시험을 Linux 컨테이너에서 돌립니다. Windows에서 건너뛰는 심볼릭 링크와 파일 모드 시험도 함께 돕니다.

### 로컬에서 서버 실행

서버는 `.env`를 스스로 읽지 않습니다. Node.js의 `--env-file`로 넘깁니다.

1. `.env.example`을 `.env`로 복사합니다. `.env`는 커밋하지 않습니다.
2. `.env`에 새로 만든 `ROOT_KEY`를 넣고, `ROOT_KEY_ID`(필수)는 그대로 두고, 개발용으로 `MAIL_TRANSPORT=log`를 설정합니다. 모든 변수의 설명은 `.env.example`에 있습니다.
3. 빌드하고 실행합니다.

   ```sh
   pnpm dev:db
   pnpm build
   node --env-file=.env packages/server/dist/main.js
   ```

4. 다른 터미널에서 첫 관리자를 만듭니다.

   ```sh
   node --env-file=.env packages/server/dist/bootstrap.js create-admin --email admin@example.com --password "<12자 이상>"
   ```

5. `curl http://localhost:8080/healthz`가 `{"ok":true}`를 돌려주면 서버가 떠 있는 것입니다.

`MAIL_TRANSPORT=log`는 계정 링크와 1회용 코드를 서버 로그에 씁니다. 자기 PC에서만 쓰세요.

### 직접 운영하는 배포

```mermaid
flowchart LR
  Clients["편집기와 sbuild CLI"] -->|HTTPS| Proxy["TLS 리버스 프록시"]
  Proxy -->|"127.0.0.1:8080"| Srv["sbuild 서버 컨테이너"]
  Secret[("Docker secret<br/>root_key")] -.-> Srv
  Srv --> PG[("PostgreSQL 17<br/>볼륨 pgdata")]
```

`docker-compose.yml`은 PostgreSQL과 서버를 띄우고, 서버는 루프백 주소에만 열고, 루트 키는 Docker secret으로 넣습니다. 앞에는 TLS 리버스 프록시를 두고 `.env.example`의 HTTPS 전용 설정을 켭니다.

> [!WARNING]
> 루트 키와 데이터베이스를 **따로**, 안전하게 백업하세요. 데이터베이스에는 키가 감싼 형태로만 있고, 그것을 푸는 것은 루트 키뿐입니다. 둘 중 하나라도 백업 없이 잃으면 암호화된 코드를 복구할 수 없습니다.

운영 절차(계정 복구, 퇴사 처리, 오프라인 미러)는 [docs/operations/](docs/operations/)에 있습니다.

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
  proto --> cli["@sbuild/cli<br/>Go 감시 포함"]
  ec --> cli
  ws -. "VSIX 안에 들어감" .-> ui
```

<sub>화살표는 패키지에서 그 패키지를 쓰는 패키지로 향합니다. `sbuild-ui`, `sbuild-workspace`, `@sbuild/cli`도 `@sbuild/crypto`를 직접 쓰지만, 읽기 쉽도록 그 세 화살표는 뺐습니다.</sub>

```
packages/
  crypto/         @sbuild/crypto         파일 형식, 키 감싸기, 이름 암호화, 봉인
  server/         @sbuild/server         인증·키 서버(Fastify, PostgreSQL)
  sync/           @sbuild/sync           동기화: 암호문 저장소 ↔ 평문 작업 공간
  edit-client/    @sbuild/edit-client    편집 세션 HTTP 클라이언트와 세션 감시
  ext-protocol/   @sbuild/ext-protocol   두 확장이 함께 쓰는 명령
  ext-ui/         sbuild-ui              호스트 확장: 로그인, 컨테이너, 창
  ext-workspace/  sbuild-workspace       컨테이너 확장: 동기화. sbuild-ui 안에 들어 있음
  cli/            @sbuild/cli            sbuild: 봉인 빌드와 실행. guard/는 Go 감시
images/                                  개발 이미지(Go, Python, Rust)와 감시 프로세스
examples/                                Rust, Go, Python 빌드 대상을 가진 프로젝트 하나
docker/                                  서버 컨테이너 이미지
docs/                                    안내 문서, 설계, 계획, 실측 보고서
scripts/                                 CI 검사, Linux 시험 실행기, e2e 하네스
docker-compose.yml                       직접 운영용 배포(PostgreSQL + 서버)
docker-compose.dev.yml                   개발·시험용 PostgreSQL
.env.example                             모든 서버 설정과 기본값, 설명
spikes/                                  버린 프로토타입. 빌드와 시험에 들지 않음
```

## 문서

| 궁금한 것 | 볼 곳 |
|---|---|
| 에디터 확장은 어떻게 설치하고 쓰나요? | [docs/extension.md](docs/extension.md) |
| `sbuild`로 어떻게 빌드하고 실행하나요? | [docs/cli.md](docs/cli.md), [examples/README.md](examples/README.md) |
| 서버는 무엇을 노출하나요? 오류 코드와 한도는? | [docs/server.md](docs/server.md) |
| 파일 형식과 이름 암호화는 정확히 어떻게 되나요? | [docs/crypto.md](docs/crypto.md) |
| 서버는 어떻게 운영하나요? PC에 평문이 남을 수 있는 곳은? | [docs/operations/](docs/operations/), [plaintext-locations.md](docs/operations/plaintext-locations.md) |
| 왜 이렇게 설계했나요? | [전체 설계](docs/superpowers/specs/2026-10-26-schrodinger-build-design.md), [에디터 설계(M2)](docs/superpowers/specs/2026-10-28-m2-editor-core-design.md), [봉인 빌드와 실행(M3-A)](docs/superpowers/specs/2026-11-27-m3a-sealed-build-run-design.md), [개발 루프(M3-B)](docs/superpowers/specs/2026-11-28-m3b-dev-loop-design.md), [Git 비교·병합(M4)](docs/superpowers/specs/2026-11-29-m4-git-diff-merge-design.md) |
| 어떻게 검증했나요? | [docs/superpowers/reports/](docs/superpowers/reports/)의 실측 보고서 |
| 어떤 설정이 있나요? | [`.env.example`](.env.example) |

## 기여하기

설계를 먼저 쓰고, 작은 PR로 나눠, 실측으로 검증하는 방식으로 기여를 받습니다. [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md)를 보세요. 코딩 에이전트는 [AGENTS.md](AGENTS.md)도 읽습니다.

## 보안

취약점은 공개 이슈로 알리지 마세요. 비공개로 알리는 방법은 [SECURITY.ko.md](SECURITY.ko.md)에 있습니다.

## 라이선스

[Apache License 2.0](LICENSE)을 따릅니다. 라이선스 원문은 영어이며, 법적 효력은 원문에 있습니다.
