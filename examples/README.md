# sbuild 예제

`examples/`는 대상이 셋인 프로젝트 하나다. `sbuild build <대상>`은 보호된 클론을 tmpfs(`/work/src`)에 풀고, 그 대상의 `build.Dockerfile`로 만든 이미지에서 빌드 명령을 돌린다. 이 이미지는 빈 컨텍스트로 만들어지므로 Dockerfile에는 도구 설치와 `ENV`만 둔다. `artifacts`에 맞는 파일만 봉인된다. `sbuild run`은 그 파일을 `<dir>` 기준의 같은 배치로 `/app`에 풀고, `run.Dockerfile` 이미지에서 `run.command`를 작업 폴더 `/app`으로 실행한다.

세 대상이 보여주는 것:

- `rust` — crates.io 의존성 하나(`itoa`)를 받는 바이너리다. `cargo build --release --locked`로 잠금 파일을 확인하고, 받은 크레이트는 캐시 볼륨 `/cache/cargo`(`CARGO_HOME`)에 남는다. `GET /`는 8081.
- `go` — 네트워크 없이 빌드하는 정적 바이너리다. 모듈 캐시는 `/cache/gomod`다. `GET /`는 8082.
- `python` — `pip install --target`으로 `six==1.17.0`을 받고 앱을 `out/`에 복사한다. 실행 이미지의 `PYTHONPATH`가 `/app/out/deps`와 `/app/out`이라 `python -m app`이 봉인된 패키지를 찾는다. `GET /`는 8083.

응답 본문은 `<언어>:<표식>`인 `text/plain`이다.

베이스 이미지는 `<태그>@sha256:<다이제스트>`로 고정했다(`docs/cli.md`의 권고). 환경 이미지의 태그가 Dockerfile 내용의 해시라서, 다이제스트를 바꾸면 다음 빌드가 새 베이스로 다시 만든다.

## 해 보기

이 폴더를 편집기의 "기존 코드 가져오기"(`docs/extension.md`)로 보호된 저장소에 넣은 다음, 그 클론에서 한다. 로그인과 출력 폴더는 `docs/cli.md`에 있다.

```sh
sbuild build rust
sbuild build go
sbuild build python
sbuild run <출력 폴더>/<시각>-<8 hex>.sbx
```

대상이 셋이라 `sbuild build`에 이름을 붙여야 한다. 포트는 `127.0.0.1`에만 열린다.

## 표식

소스의 `__SBUILD_CANARY__`는 자리표시자다. 실측 하네스(e2e)가 빌드 전에 그 자리를 바꾼다. 실제 표식 값은 커밋하지 않는다.
