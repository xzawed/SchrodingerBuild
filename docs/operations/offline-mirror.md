# 오프라인에서 개발 이미지 받기

설계 4.1. 인터넷이 있는 PC에서는 확장이 Dockerfile로 `sbuild-dev-go:<sbuild-ui 버전>`과 `sbuild-dev-python:<sbuild-ui 버전>`을 만든다. 인터넷이 없는 PC에는 그 빌드가 끝난 이미지를 옮긴다. 태그가 이미 있으면 확장은 다시 빌드하지 않는다.

## 이미지를 만드는 쪽

연결된 PC의 저장소에서, 저장소 밖 폴더를 지정한다.

```bash
node scripts/pack-dev-images.mjs /path/outside/the/repo
```

스크립트는 확장이 쓰는 것과 같은 명령으로 두 이미지를 만든다.

```text
docker build -t sbuild-dev-<lang>:<sbuild-ui 버전> -f images/dev-<lang>/Dockerfile images
```

`<lang>`은 `go`와 `python`이다. 만든 뒤 라벨 `io.sbuild.dev-image=1`과 `io.sbuild.lang`이 그 언어인지 확인하고, 이미지를 다음 파일로 저장한다.

- `sbuild-dev-go-<버전>.tar`
- `sbuild-dev-python-<버전>.tar`

Dockerfile은 `FROM` 다음에도 패키지를 설치한다. Go 이미지는 `apt-get`으로 `tini`, `procps`를 설치하고 `go install golang.org/x/tools/gopls@v0.18.1`을 실행한다. Python 이미지는 `apt-get`으로 `tini`, `procps`, `git`을 설치한다. 그래서 옮기는 파일은 빌드가 끝난 이미지다. 기반 이미지의 이름:

| Dockerfile | `FROM` |
|---|---|
| `images/dev-go/Dockerfile` | `golang:1.24-bookworm` |
| `images/dev-python/Dockerfile` | `python:3.12-slim-bookworm` |

## 이미지를 받는 쪽

```bash
docker load -i sbuild-dev-go-<버전>.tar
docker load -i sbuild-dev-python-<버전>.tar
```

`docker image inspect sbuild-dev-go:<버전>`의 라벨 `io.sbuild.dev-image`가 `1`이면 확장이 그 태그를 쓴다.

## 언어 확장

`golang.go`와 `detachhead.basedpyright`는 컨테이너가 확장 마켓에 닿을 때 설치된다. 닿지 못하면 확장은 경고만 하고 편집과 동기화는 계속된다.

미리 넣으려면 같은 `sbuild-<cursor|code>-ext` 볼륨을 붙인 임시 컨테이너에서 에디터 서버 CLI로 그 ID를 설치한다. 이것은 제품이 컨테이너 안에서 설치하는 경로가 아니다. 측정에서 그렇게 넣었다면 제품 경로는 측정되지 않은 것으로 적는다(`scripts/e2e/README.md`).

## imageConfigs

Dev Containers의 `imageConfigs/<이미지>.json`에 적는 `extensions`는 마켓플레이스 ID다. `sbuild-workspace`는 마켓에 없고, UI 확장이 가진 VSIX로 설치한다. 개발 이미지에는 이 설정을 넣지 않는다. 그 자동 설치가 되는지는 실측하지 않았다.
