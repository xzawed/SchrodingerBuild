# 이미지와 도구의 판 갱신

이미지와 도구는 저절로 새 판이 되지 않는다. 서버의 이미지는 서버를 운영하는 사람이, 개발 이미지와 도구는 릴리스를 내는 사람이 갱신한다.

## 서버와 데이터베이스 이미지 (운영자)

`docker-compose.yml`의 `postgres:17`과 `docker/server.Dockerfile`의 `node:22-slim`은 다이제스트 없이 태그로 둔다. 그래서 다시 받을 때마다 그 태그의 지금 이미지(보안 수정 포함)를 받는다. 다시 받기 전에는 이 PC에 있는 이미지를 계속 쓴다. 서버를 새 판으로 올릴 때마다, 올릴 것이 없어도 정기적으로 아래를 돌린다.

```sh
docker compose build --pull   # 서버를 새 베이스로 다시 만든다
docker compose pull           # PostgreSQL
docker compose up -d          # 바뀐 것만 다시 띄운다
```

- 먼저 데이터베이스를 백업한다([`deploy-server.md`](deploy-server.md) 5장). 루트 키의 백업도 있는지 본다. 릴리스를 올리고 되돌리는 순서는 그 문서의 7장에 있다.
- 다시 띄우는 동안 서버가 잠깐 멈춘다.
- `postgres:17`은 17 안에서만 움직인다. 주 판을 올리는 것은 이 절차가 아니다(데이터 옮기기가 필요하다).

## 릴리스 전 판 점검 (개발 이미지와 도구)

개발 이미지, 예제, CLI 도우미의 베이스는 다이제스트로 고정한다. 다이제스트는 고치지 않으면 옛 이미지 그대로이므로, 릴리스를 게시하기 전에(순서와 조건은 로드맵 설계 10.1) 아래를 본다. 바꿀 것이 있으면 게시하기 전에 PR로 바꾼다.

| 무엇 | 어디 | 보는 것 |
|---|---|---|
| 베이스 이미지 | `images/dev-*/Dockerfile`(`FROM`, `COPY --from`), `examples/*/*.Dockerfile`, `packages/cli/helper/Dockerfile` | 태그의 지금 다이제스트: `docker buildx imagetools inspect <태그> --format '{{.Manifest.Digest}}'`. 판을 끝까지 적은 태그(도우미의 `node:22.24.0-slim`, Maven)는 새 판이 나와도 다이제스트가 그대로이므로, 그 줄의 최신 판을 따로 본다(Node.js는 `node:22-slim`의 다이제스트와 견준다). 그 줄이 아직 보안 수정을 받는지(Go, Node.js, Rust, Alpine 등) |
| Go 도구 | `images/dev-go/Dockerfile`의 `gopls`, `dlv` | 베이스의 Go에서 빌드되는 최신 판. Go 줄을 옮기면 감시(`packages/cli/guard/go.mod`), 예제, README도 함께 옮긴다(`images/image-checks.test.mjs`가 견준다) |
| 그 밖의 도구 | `images/dev-java/Dockerfile`의 Maven, `packages/ext-ui/pinned-resources.json`의 확장 파일 | 새 판과 보안 권고 |
| 덧층의 `tini` | `images/dev-target/Dockerfile` | 스냅숏이 같은 판을 계속 주므로 급하지 않다. 옮길 때는 스냅숏 날짜, 판, 아키텍처마다의 체크섬을 함께 바꾼다 |
| seccomp 기본 프로필 | `scripts/lib/seccomp.mjs`의 `UPSTREAM` | 최신 안정 Docker Engine 태그의 `default.json`이 사본과 같은지. 다르면 [plaintext-locations.md](plaintext-locations.md) "프로필과 Docker 엔진 판"의 갱신 절차대로 한다 |

- `images/common/`이나 `images/dev-<언어>/`를 바꾸면 `sbuild-ui`의 판도 올린다. 올리지 않으면 이미 만든 이미지를 계속 쓴다.
- 바꾼 뒤 `pnpm images:test`를 돌리고 [offline-mirror.md](offline-mirror.md)의 표를 맞춘다. 디버거나 언어 서버가 바뀐 언어는 편집기에서도 확인한다. 하지 못했으면 PR과 릴리스 보고서에 적는다.
- 2026-12-28에 보았다. 도우미는 Node.js 22.24.0(보안 릴리스)으로, Go와 Rust 예제의 실행 이미지는 지원이 끝난 Alpine 3.20에서 3.24로 옮겼다. Rust 이미지는 1.88 그대로다(M8에서 정했다). Rust는 최신 안정판만 고치므로 1.88에는 수정이 더 나오지 않는다. 옮기려면 디버그 값 표시를 편집기에서 다시 확인해야 한다. seccomp 사본은 그때의 최신 안정 태그 `docker-v29.10.2`의 것과 같다.
- 2027-01-02에 `v0.2.14`를 내며 다시 보았다. 베이스 이미지 18개의 다이제스트, seccomp 기본 프로필(최신 안정 태그 `docker-v29.10.2`), C# 확장(11.10.5)에 바꿀 것이 없었다. rust-analyzer는 더 새 정식판이 Cursor에 설치되지 않아 0.3.3113에 둔다([extension.md](../extension.md)).
- 2027-01-02에 `v0.2.16`을 내며 다시 보았다. 바꿀 것이 없었다. 베이스 이미지 18개의 다이제스트, Node.js 22.24.0, gopls v0.25.0, dlv v1.28.0, Maven 3.9.16, C# 확장 11.10.5는 지금의 최신 판이다. seccomp 사본은 최신 안정 태그 `docker-v29.10.2`의 것과 같다. rust-analyzer는 두 아키텍처 모두 0.3.3113에 둔다(까닭은 위와 같다).
