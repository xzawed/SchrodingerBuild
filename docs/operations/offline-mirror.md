# 오프라인에서 개발 이미지 받기

설계 4.1. 인터넷이 있는 PC에서는 확장이 Dockerfile로 `sbuild-dev-go:<sbuild-ui 버전>`, `sbuild-dev-python:<sbuild-ui 버전>`, `sbuild-dev-rust:<sbuild-ui 버전>`, `sbuild-dev-node:<sbuild-ui 버전>`, `sbuild-dev-cpp:<sbuild-ui 버전>`, `sbuild-dev-java:<sbuild-ui 버전>`, `sbuild-dev-csharp:<sbuild-ui 버전>`을 만든다. 인터넷이 없는 PC에는 그 빌드가 끝난 이미지를 옮긴다. 태그가 이미 있으면 확장은 다시 빌드하지 않는다.

## 이미지를 만드는 쪽

연결된 PC의 저장소에서, 저장소 밖 폴더를 지정한다.

```bash
node scripts/pack-dev-images.mjs /path/outside/the/repo
```

스크립트는 확장이 쓰는 것과 같은 명령으로 일곱 이미지를 만든다. 빌드할 PC의 컨테이너가 이름을 풀지 못하면(예: Docker Desktop과 VPN DNS) 환경 변수 `SBUILD_BUILD_PROXY`에 프록시 주소를 준다. 스크립트가 그 값을 `HTTP_PROXY` 등 네 `--build-arg`로 넘긴다. Docker는 이 미리 정의된 인자를 이미지에 남기지 않는다.

```text
docker build -t sbuild-dev-<lang>:<sbuild-ui 버전> -f images/dev-<lang>/Dockerfile images
```

`<lang>`은 `go`, `python`, `rust`, `node`, `cpp`, `java`, `csharp`다. 만든 뒤 라벨 `io.sbuild.dev-image=1`과 `io.sbuild.lang`이 그 언어인지 확인하고, 이미지를 다음 파일로 저장한다.

- `sbuild-dev-go-<버전>.tar`
- `sbuild-dev-python-<버전>.tar`
- `sbuild-dev-rust-<버전>.tar`
- `sbuild-dev-node-<버전>.tar`
- `sbuild-dev-cpp-<버전>.tar`
- `sbuild-dev-java-<버전>.tar`
- `sbuild-dev-csharp-<버전>.tar`

Dockerfile은 `FROM` 다음에도 패키지를 설치한다. 그래서 옮기는 파일은 빌드가 끝난 이미지다.

- Go: `apt-get`으로 `tini`, `procps`. `go install`로 `gopls` v0.25.0과 `dlv` v1.28.0
- Python: `apt-get`으로 `tini`, `procps`, `git`
- Rust: `apt-get`으로 `tini`, `procps`, `lldb`(trixie의 LLVM 19). `rustup component add rust-src`. 툴체인의 값 표시 스크립트 폴더(`<sysroot>/lib/rustlib/etc`)를 `/usr/local/share/sbuild-rust-lldb`로 링크하고, `/usr/local/bin/lldb-dap` 진입점(`images/dev-rust/lldb-dap`)을 복사
- Node.js: `apt-get`으로 `tini`, `procps`
- C/C++: `apt-get`으로 `clang`, `clangd`, `lldb`, `cmake`, `ninja-build`, `libgtest-dev`, `git`, `ca-certificates`, `tini`, `procps`(trixie의 LLVM 19). `/usr/local/bin/lldb-dap` 링크
- Java: `apt-get`으로 `tini`, `procps`. Maven 이미지에서 `/usr/share/maven`을 복사(`COPY --from`)하고 `/usr/bin/mvn` 링크
- C#: `apt-get`으로 `tini`, `procps`

대상의 빌드 환경으로 편집기를 띄우는 덧층(`images/dev-target/Dockerfile`, `docs/extension.md` "대상의 빌드 환경으로 편집기 컨테이너")은 이 스크립트가 만들지 않는다. 쓰는 PC가 대상마다 만들며, 그때 Debian 베이스와 `tini` 꾸러미를 받는다. `tini`는 Debian의 보통 저장소가 아니라 `http://snapshot.debian.org/archive/debian/20261121T093758Z`에서 정해진 판(`0.19.0-3+b8`)만 받는다. 사내 미러나 프록시가 호스트를 골라 연다면 `snapshot.debian.org`도 연다. 이미지 안의 `apt`가 그 저장소의 서명을 확인하고, 빌드가 바이너리의 SHA-256을 확인한다. 인터넷도 미러도 없는 PC에서는 덧층을 만들지 못한다.

기반 이미지는 멀티 아키텍처 인덱스 다이제스트로 고정한다. 오프라인 미러에 옮길 때도 이 다이제스트를 쓴다.

| Dockerfile | `FROM` |
|---|---|
| `images/dev-go/Dockerfile` | `golang:1.27-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e` |
| `images/dev-python/Dockerfile` | `python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2` |
| `images/dev-rust/Dockerfile` | `rust:1.88-trixie@sha256:f2a17efbe58b00470be6e73dbea79705a789ee20ee8de2dcdaf73c0c6091f1db` |
| `images/dev-node/Dockerfile` | `node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be` |
| `images/dev-cpp/Dockerfile` | `debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979` |
| `images/dev-java/Dockerfile` | `eclipse-temurin:21-jdk-noble@sha256:94b1944cddd1829ecf6adec6f7b0dd9eb8727320d91309cf053ee9429baf5630`. `COPY --from`은 `maven:3.9.16-eclipse-temurin-21-noble@sha256:99e61abcff91a9b1333463bd8451fb18495d6eba9250ac66a338b518f8278320` |
| `images/dev-csharp/Dockerfile` | `mcr.microsoft.com/dotnet/sdk:10.0@sha256:20ea3ff66cb468380b277c332b64cf816a385e44179a11f43fbd9385de4b0f60` |
| `images/dev-target/Dockerfile` | `images/dev-cpp/Dockerfile`과 같은 `debian:trixie-slim`(그 위에 대상의 환경 이미지) |

## 이미지를 받는 쪽

```bash
docker load -i sbuild-dev-go-<버전>.tar
docker load -i sbuild-dev-python-<버전>.tar
docker load -i sbuild-dev-rust-<버전>.tar
docker load -i sbuild-dev-node-<버전>.tar
docker load -i sbuild-dev-cpp-<버전>.tar
docker load -i sbuild-dev-java-<버전>.tar
docker load -i sbuild-dev-csharp-<버전>.tar
```

`docker image inspect sbuild-dev-go:<버전>`의 라벨 `io.sbuild.dev-image`가 `1`이면 확장이 그 태그를 쓴다.

## `sbuild build`·`test`·`run`의 이미지

CLI는 이미지 두 가지를 스스로 만든다. 태그가 있으면 다시 만들지 않는다.

| 이미지 | 태그 | 만들 때 받는 것 | 태그가 바뀌는 때 |
|---|---|---|---|
| 도우미 | `sbuild-helper:<CLI 버전>-<해시 12자>` | 베이스 `node` 이미지(`packages/cli/helper/Dockerfile`, 다이제스트 고정) | CLI를 올렸을 때. 해시는 도우미 코드와 그 Dockerfile의 것이라, 같은 버전이라도 따로 묶은 CLI끼리는 다를 수 있다(체크아웃의 줄 끝이 다를 때 등) |
| 환경 | `sbuild-env-<프로젝트 ID 앞 8자>:<해시 12자>` | Dockerfile의 `FROM`과 `RUN`이 받는 것 | Dockerfile의 글자가 하나라도 바뀌었을 때(주석과 줄 끝도). 해시는 Dockerfile 전체의 것이다 |

`sbuild build`와 `sbuild test`는 대상의 빌드 Dockerfile로, `sbuild run`은 봉인 파일에 든 실행 Dockerfile로 환경 이미지를 고른다.

두 이미지가 있으면 CLI는 레지스트리에 아무것도 묻지 않는다. 이 PC의 Docker에 태그가 있는지와 환경 이미지가 선언한 볼륨만 묻고(`docker image inspect`), 도우미는 태그로, 환경 이미지는 ID로 띄운다. `docker run`은 이미지가 있으면 받지 않는다. 그래서 인터넷이 있는 PC에서 만든 것을 옮기면 된다.

1. 연결된 PC에서 대상마다 `sbuild build`, `sbuild test`, `sbuild run`을 한 번씩 돌린다. 받는 쪽과 아키텍처(amd64, arm64)와 클론의 커밋이 같아야 한다. CLI는 두 기계 모두 같은 tarball로 설치한다(릴리스의 파일, 또는 한 번 묶어 두 기계에 복사한 파일). 버전이 같아도 따로 묶은 것이면 도우미 이미지의 태그가 달라, 옮긴 이미지를 쓰지 못할 수 있다.
2. 이미지를 저장한다. 첫 명령이 보여 주는 태그 가운데 방금 쓴 것을 모두 적는다.

   ```bash
   docker image ls --filter "reference=sbuild-helper" --filter "reference=sbuild-env-<프로젝트 ID 앞 8자>"
   docker save -o sbuild-cli-images.tar sbuild-helper:<태그> sbuild-env-<프로젝트 ID 앞 8자>:<태그> …
   ```

3. 받는 쪽에서 `docker load -i sbuild-cli-images.tar`를 돌린다.

봉인 파일을 실행만 하는 서버에는 도우미와 실행 환경 이미지만 있으면 된다.

- **다시 옮겨야 하는 때:** CLI를 올렸거나 다른 tarball로 다시 설치했으면 도우미 이미지를, 빌드나 실행 Dockerfile을 바꿨으면 그 환경 이미지를 다시 만들어 옮긴다. 태그가 맞지 않으면 CLI가 새로 만들려 하고, 레지스트리에 닿지 못하면 1로 끝난다.
- `--rebuild-env`는 늘 레지스트리에 묻는다(`docs/cli.md` "sbuild build"). 받는 쪽에서는 쓰지 않는다.
- 빌드와 시험 명령이 받는 의존성은 이미지에 없다. 캐시 볼륨(`sbuild-cache-*`)은 함께 옮겨지지 않는다. 사내 저장소를 가리키게 하거나 빌드 Dockerfile에서 미리 받아 둔다.
  - 미리 받은 것은 `/work`, `/tmp`, `/root`, `build.writable`, `build.caches` 밖의 폴더에 두고, 도구가 그 폴더를 보게 `ENV`로 정한다. 빌드와 시험 중에는 tmpfs나 전에 쓴 캐시 볼륨이 이미지의 그 경로를 가린다. npm과 Maven의 기본 폴더(`/root/.npm`, `/root/.m2`)도 여기에 든다.
  - 루트가 읽기 전용이라, 빌드와 시험 중에는 그 폴더에 쓸 수 없다(`docs/cli.md` "빌드·실행 컨테이너의 규칙").
- 세 명령 모두 인증 서버에는 닿아야 한다.
- 잰 것(2026-12-27, Docker 29.10.2, containerd 이미지 저장소): 같은 베이스로 만든 다른 이름의 이미지를 저장하고, 지우고, 다시 읽어 들였다. 이미지 ID가 같았고 `docker run --pull never`가 태그로도 ID로도 띄웠다. 레지스트리가 끊긴 PC에서 `sbuild` 명령을 처음부터 끝까지 돌려 보지는 않았다.

**편집기의 `dev.target`**은 같은 빌드 환경 이미지를 쓰지만, 그 위에 얹는 덧층(`sbuild-devenv-*`, `docs/extension.md` "대상의 빌드 환경으로 편집기 컨테이너")을 처음 만들 때 Debian 이미지와 apt 꾸러미를 받는다. 그래서 첫 시작에는 레지스트리와 Debian 저장소가 필요하다. 덧층의 태그에는 환경 이미지의 ID가 들어가고, 그 ID는 Docker의 이미지 저장소 종류에 따라 다를 수 있다. 덧층을 옮겨 쓸 수 있는지는 재지 않았다.

## 언어 확장

언어별 확장 묶음(`docs/extension.md` "언어 확장과 게시자 신뢰")은 컨테이너가 확장 마켓에 닿을 때 설치된다. 닿지 못하면 확장은 경고만 하고 편집과 동기화는 계속된다.

Java 이미지는 Maven과 JDK만 담는다. 프로젝트의 의존성과 Maven 플러그인은 편집 중에 Maven Central에서 받는다. jdt.ls가 프로젝트를 가져올 때 받는 것은 로컬 저장소 뿌리(`/root/.m2/repository`, tmpfs)에 남아 세션마다 다시 받는다. `mvn` 명령이 받는 것은 `dev.caches: [maven]`이면 캐시 볼륨(`cached/`)에 남는다(`docs/extension.md` "컨테이너 실행 조건과 이유"). 인터넷이 없는 PC에서는 프로젝트의 `pom.xml`(`<repositories>`, `<pluginRepositories>`)이 사내 Maven 저장소를 가리켜야 받는다. 사용자 설정 파일 `/root/.m2/settings.xml`은 tmpfs라 세션마다 사라지므로 거기에 둔 미러 설정은 남지 않는다. 오프라인 받기는 재지 않았다.

Rust 디버그는 실행 중에 받는 것이 없다. 디버그 확장은 C/C++와 같은 마켓 확장 `llvm-vs-code-extensions.lldb-dap`이고, 디버그 어댑터(`lldb-dap-19`)와 값 표시 스크립트는 이미지에 들어 있다(M8). `sbuild-ui` 0.2.6까지 설치하던 CodeLLDB는 첫 디버그에서 자기 플랫폼 패키지를 인터넷에서 받았다.

Cursor용 rust-analyzer는 마켓이 아니라 `sbuild-ui` VSIX 안의 고정 VSIX다(`packages/ext-ui/pinned-resources.json`). `sbuild-ui`를 패키징할 때 `packages/ext-ui/scripts/copy-resources.mjs`가 그 파일을 Open VSX에서 받아 크기와 SHA-256을 확인한다. 인터넷이 없는 PC에서 패키징하려면 같은 파일 둘을 옮겨 두고 환경 변수 `SBUILD_RUST_ANALYZER_VSIX`(linux-x64)와 `SBUILD_RUST_ANALYZER_ARM64_VSIX`(linux-arm64)로 경로를 준다. 해시가 다르면 패키징이 멈춘다.

VS Code용 C# 확장 포크(`muhammad-sammy.csharp`, 약 82 MB)는 `sbuild-ui`에 들어 있지 않다. C# 컨테이너를 처음 쓸 때 쓰는 사람의 PC가 Open VSX에서 받는다(`docs/extension.md` "언어 확장과 게시자 신뢰"). 인터넷이 없는 PC에는 파일을 미리 둔다.

1. 인터넷이 있는 PC에서 `packages/ext-ui/pinned-resources.json`의 `csharp-linux-x64.vsix` 항목에 있는 `url`로 받는다. SHA-256이 같은 항목의 `sha256`과 같은지 확인한다.
2. 이름을 `<판>-csharp-linux-x64.vsix`로 바꾼다. 지금 판은 `11.10.5-ga83ff0cc93-csharp-linux-x64.vsix`다.
3. 쓰는 PC의 `sbuild-ui` 전역 저장소 폴더 아래 `pinned` 폴더에 둔다. Windows의 VS Code 기본 프로필은 `%APPDATA%\Code\User\globalStorage\sbuild.sbuild-ui\pinned`다. 폴더가 없으면 만든다.

크기와 해시가 맞으면 받지 않고 그 파일을 쓴다. 다르면 받으려 하고, 실패하면 알린 뒤 C# 언어 서버 없이 편집한다. 묶음의 다른 두 확장(`ms-dotnettools.vscode-dotnet-runtime`, `nifty.nifty-dotnet`)은 마켓에서 받으므로 이 방법으로는 준비되지 않는다.

C# 이미지는 .NET SDK만 담는다. 프로젝트의 NuGet 패키지는 편집 중에 nuget.org(또는 `nuget.config`의 공급원)에서 받는다. 받은 패키지는 전역 패키지 폴더(`/root/.nuget/packages`, tmpfs)에 풀려 세션마다 사라지고, `dev.caches: [nuget]`이면 HTTP 캐시가 캐시 볼륨에 남는다(`docs/extension.md` "컨테이너 실행 조건과 이유"). 인터넷이 없는 PC에서는 저장소의 `nuget.config`가 사내 NuGet 공급원을 가리켜야 받는다. 사용자 설정 파일(`/root/.nuget/NuGet/NuGet.Config`)은 tmpfs라 세션마다 사라진다. 오프라인 받기는 재지 않았다.

미리 넣으려면 같은 `sbuild-<cursor|code>-ext` 볼륨을 붙인 임시 컨테이너에서 에디터 서버 CLI로 그 ID를 설치한다. 이것은 제품이 컨테이너 안에서 설치하는 경로가 아니다. 측정에서 그렇게 넣었다면 제품 경로는 측정되지 않은 것으로 적는다(`scripts/e2e/README.md`). 이 볼륨을 지웠으면(`docs/extension.md` "믿을 수 없는 코드를 돌린 뒤") 다시 넣어야 한다.

## imageConfigs

Dev Containers의 `imageConfigs/<이미지>.json`에 적는 `extensions`는 마켓플레이스 ID다. `sbuild-workspace`는 마켓에 없고, UI 확장이 가진 VSIX로 설치한다. 개발 이미지에는 이 설정을 넣지 않는다. 그 자동 설치가 되는지는 실측하지 않았다.
