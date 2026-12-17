# sbuild 예제

`examples/`는 대상이 일곱인 프로젝트 하나다. `sbuild build <대상>`은 보호된 클론을 tmpfs(`/work/src`)에 풀고, 그 대상의 `build.Dockerfile`로 만든 이미지에서 빌드 명령을 돌린다. 이 이미지는 빈 컨텍스트로 만들어지므로 Dockerfile에는 도구 설치와 `ENV`만 둔다. `artifacts`에 맞는 파일만 봉인된다. `sbuild run`은 그 파일을 `<dir>` 기준의 같은 배치로 `/app`에 풀고, `run.Dockerfile` 이미지에서 `run.command`를 작업 폴더 `/app`으로 실행한다. `rust`, `go`, `python`에는 `test` 절도 있다(아래 "시험").

일곱 대상이 보여주는 것:

- `rust` — crates.io 의존성 하나(`itoa`)를 받는 바이너리다. `cargo build --release --locked`로 잠금 파일을 확인하고, 받은 크레이트는 캐시 볼륨 `/cache/cargo`(`CARGO_HOME`)에 남는다. `GET /`는 8081.
- `go` — 네트워크 없이 빌드하는 정적 바이너리다. 모듈 캐시는 `/cache/gomod`다. `GET /`는 8082.
- `python` — `pip install --target`으로 `six==1.17.0`을 받고 앱을 `out/`에 복사한다. 실행 이미지의 `PYTHONPATH`가 `/app/out/deps`와 `/app/out`이라 `python -m app`이 봉인된 패키지를 찾는다. `GET /`는 8083.
- `node` — TypeScript 서버다. `npm ci`로 잠금 파일대로 개발 의존성(`typescript`, `@types/node`)을 받고 `tsc`로 `dist/`에 컴파일한다. 봉인되는 것은 `dist/`뿐이라 실행 이미지에는 `node_modules`가 없다(서버는 `node:` 내장 모듈만 쓴다). 받은 묶음은 캐시 볼륨 `/cache/npm`(`npm_config_cache`)에 남는다. `.gitignore`에 `node_modules/`와 `dist/`를 둔다. `GET /`는 8084.
- `cpp` — C와 C++를 한 실행 파일로 묶는 CMake(Ninja) 프로젝트다. 네트워크 없이 빌드하고, 봉인되는 것은 `out/sbuild-example-cpp` 하나다. 응답의 표식은 CMake가 구성할 때 `canary.txt`를 읽어 컴파일 정의로 넣는다. 서버는 POSIX 소켓만 쓰고, 실행 이미지는 기반 이미지 그대로다(C++ 런타임이 들어 있다). `.gitignore`에 `out/`, `build/`, `.cache/`(clangd 색인)를 둔다. `GET /`는 8085.
- `java` — Maven(`package`)으로 jar 하나를 만드는 Java 21 서버다. 서버는 JDK의 `com.sun.net.httpserver`만 쓰므로 의존성이 없고, Maven이 받는 것은 빌드 플러그인뿐이다. 받은 것은 캐시 볼륨 `/cache/m2`(`-Dmaven.repo.local`)에 남는다. `package`는 설치하지 않으므로 그 캐시에 이 프로젝트의 jar가 들어가지 않는다. 봉인되는 것은 `target/sbuild-example-java.jar` 하나이고, 실행 이미지는 JRE다(`java -jar`). 응답의 표식은 jar에 든 `canary.txt`(`src/main/resources`)를 읽는다. `.gitignore`에 `target/`을 둔다. `GET /`는 8086.
- `csharp` — `dotnet publish`(Release)로 `out/`에 내보내는 .NET 10 서버다. 서버는 런타임의 `HttpListener`만 쓰고 패키지 참조가 없어, 복원이 아무것도 받지 않으므로 네트워크 없이 빌드한다. 봉인되는 것은 `out/` 폴더이고, 실행 이미지는 ASP.NET Core 런타임 이미지다(`dotnet out/SbuildExample.dll`). 응답의 표식은 빌드가 프로그램 옆에 내보내는 `canary.txt`를 읽는다. 요청 하나가 실패해도 서버는 멈추지 않는다(본문 길이 없는 `POST`는 `HttpListener`가 411로 답한다). `.gitignore`에 `bin/`, `obj/`, `out/`을 둔다. `GET /`는 8087.

응답 본문은 `<언어>:<표식>`인 `text/plain`이다.

베이스 이미지는 `<태그>@sha256:<다이제스트>`로 고정했다(`docs/cli.md`의 권고). 환경 이미지의 태그가 Dockerfile 내용의 해시라서, 다이제스트를 바꾸면 다음 빌드가 새 베이스로 다시 만든다.

## 해 보기

이 폴더를 편집기의 "기존 코드 가져오기"(`docs/extension.md`)로 보호된 저장소에 넣은 다음, 그 클론에서 한다. 로그인과 출력 폴더는 `docs/cli.md`에 있다.

```sh
sbuild build rust
sbuild build go
sbuild build python
sbuild build node
sbuild build cpp
sbuild build java
sbuild build csharp
sbuild run <출력 폴더>/<시각>-<8 hex>.sbx
```

대상이 일곱이라 `sbuild build`에 이름을 붙여야 한다. 포트는 `127.0.0.1`에만 열린다.

## 시험

`rust`, `go`, `python`은 `sbuild test <대상>`으로 시험을 돌리고 리포트를 꺼낸다(`docs/cli.md` "sbuild test"). 시험은 빌드와 같은 환경 이미지에서 빌드 명령 없이 돈다.

| 대상 | 시험 | 리포트 |
|---|---|---|
| `rust` | `cargo test --locked`. 결과를 파일로 돌리고 화면에도 보인다 | `target/reports/cargo-test.txt` |
| `go` | `go test -json ./...`. 리디렉션은 폴더를 만들지 않으므로 `mkdir -p`가 먼저다 | `out/reports/go-test.json` |
| `python` | `pytest --junitxml`. 환경 이미지에 `pytest`와 그 의존성을 버전으로 고정해 설치한다. 시험은 표준 라이브러리만 쓴다(`six`는 빌드가 `out/deps`에 받는 것이라 시험 때는 없다) | `out/reports/junit.xml` |

```sh
sbuild test rust
sbuild test go
sbuild test python
```

리포트는 출력 폴더의 `<시각>-<8 hex>.reports`에 평문으로 남는다. 다 보면 지운다.

각 대상에는 실패를 재는 시험이 하나 있다. 대상 폴더에 `fail-canary.txt`가 있으면 그 내용을 실패 메시지에 넣고 실패한다. 없으면 통과한다. 그때 종료 코드는 `cargo test` 101, `go test` 1, `pytest` 1이고, `sbuild test`가 그대로 돌려준다. 실측 하네스가 이 파일을 넣고 빼며 잰다.

## 표식

소스의 `__SBUILD_CANARY__`는 자리표시자다. 실측 하네스(e2e)가 빌드 전에 그 자리를 바꾼다. 실제 표식 값은 커밋하지 않는다.
