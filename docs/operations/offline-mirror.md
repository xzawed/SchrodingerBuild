# 오프라인에서 개발 이미지 받기

설계 4.1. 개발 이미지는 확장에 든 Dockerfile로 개발자 PC에서 만든다. 인터넷이 없는 PC는 그 빌드가 받는 공식 이미지를 미리 가져와야 한다.

## 기반 이미지

| 파일 | `FROM` |
|---|---|
| `images/dev-go/Dockerfile` | `golang:1.24-bookworm` |
| `images/dev-python/Dockerfile` | `python:3.12-slim-bookworm` |

서버 이미지(`docker/server.Dockerfile`의 `node:22-slim`)와 compose의 `postgres:17`은 개발 컨테이너 이미지가 아니다.

## 받는 방법

연결된 PC에서 공식 이미지를 받아 사내 레지스트리로 올린다. 레지스트리 주소는 운영자가 정한다.

```bash
docker pull golang:1.24-bookworm
docker tag golang:1.24-bookworm <사내 레지스트리>/golang:1.24-bookworm
docker push <사내 레지스트리>/golang:1.24-bookworm
```

Python 기반도 같은 방식이다. 오프라인 PC에서는 사내 레지스트리에서 받은 뒤, Dockerfile의 `FROM`과 같은 이름으로 다시 태깅한다.

```bash
docker pull <사내 레지스트리>/golang:1.24-bookworm
docker tag <사내 레지스트리>/golang:1.24-bookworm golang:1.24-bookworm
```

기반 이미지만으로는 빌드가 끝나지 않는다. Dockerfile은 `apt-get`으로 `tini`를 설치하고, Go 이미지는 `go install golang.org/x/tools/gopls@v0.18.1`을 실행한다. 그 단계에도 인터넷이 필요하다.

오프라인 PC에서 그 단계까지 피하려면, 연결된 PC에서 확장이 만들 태그와 같은 이미지를 만든 뒤 옮긴다. 태그는 `sbuild-dev-go:<sbuild-ui 버전>`, `sbuild-dev-python:<sbuild-ui 버전>`이다.

```bash
docker save sbuild-dev-go:<버전> | gzip > sbuild-dev-go.tar.gz
# 오프라인 PC
gunzip -c sbuild-dev-go.tar.gz | docker load
```

## 언어 확장

`golang.go`와 `detachhead.basedpyright`는 컨테이너가 확장 마켓에 닿을 때 설치된다. 닿지 못하면 확장은 경고만 하고 편집과 동기화는 계속된다.

미리 넣으려면 같은 `sbuild-<cursor|code>-ext` 볼륨을 붙인 임시 컨테이너에서 에디터 서버 CLI로 그 ID를 설치한다. 이것은 제품이 컨테이너 안에서 설치하는 경로가 아니다. 측정에서 그렇게 넣었다면 제품 경로는 측정되지 않은 것으로 적는다(`scripts/e2e/README.md`).

## imageConfigs

Dev Containers의 `imageConfigs/<이미지>.json`에 적는 `extensions`는 마켓플레이스 ID다. `sbuild-workspace`는 마켓에 없고, UI 확장이 가진 VSIX로 설치한다. 개발 이미지에는 이 설정을 넣지 않는다. 그 자동 설치가 되는지는 실측하지 않았다.
