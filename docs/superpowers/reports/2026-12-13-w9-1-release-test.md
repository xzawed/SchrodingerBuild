# W9.1 시험 릴리스 보고서 (Task 2)

W9.1 계획(`docs/superpowers/plans/2026-12-13-w9-1-release-cli.md`) Task 2(로드맵 WBS 9.1)다. 로드맵(`docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`) 3장 조건 16과 10.1 게시 조건 1의 근거가 된다.

## 요약

- **두 릴리스 워크플로가 첫 실행에서 모두 성공했다.** 지울 미리보기 릴리스 하나로 쟀고, `Release VSIX`는 29초, `Release CLI`는 40초 걸렸다.
- **릴리스에는 파일이 정확히 둘 올라갔다.**
  - `sbuild-ui.vsix`(98,870,473바이트)와 `sbuild-cli-0.1.0.tgz`(1,720,355바이트)다.
  - 작업 공간 확장 VSIX는 따로 올라가지 않았다.
- **받은 CLI tarball은 바로 쓸 수 있었다.**
  - 받은 파일로 돌린 `check-cli-pack`이 통과했다. `sbuild.mjs`와 두 감시 바이너리가 모두 0755다.
  - 일회용 Linux 컨테이너에서 `npm install -g`가 종료 0으로 끝났다. 그 뒤 `sbuild --version`은 `0.1.0`이었고, 설치된 두 감시 바이너리의 모드는 `755`였다.
- **받은 VSIX에 작업 공간 확장과 이미지 빌드 컨텍스트가 들어 있다.**
  - 들어 있는 것: `extension/resources/sbuild-workspace.vsix` 1개, `extension/resources/images/` 아래 항목 8개.
  - 개발 훅(`dev-harness`, `dev-layer2`) 이름은 0개다.
- **시험 릴리스와 태그를 지웠다.** 게시부터 삭제까지 2분 45초였다.
- **판정:** 로드맵 조건 16은 **충족**이다. 10.1 게시 조건 1(9.1 병합과 시험 릴리스에서의 성공)도 충족이다.

## 조건

- **날짜:** 2026-12-13(KST). 시각은 모두 UTC다.
- **대상 커밋:** `master` `90affe9`(#190 병합 커밋)다. 판은 `sbuild-ui` 0.2.5, `sbuild-workspace` 0.3.23, `@sbuild/cli` 0.1.0이다.
- **릴리스:**
  - 태그는 `release-test-20261213-1`이고, 미리보기(pre-release)다. 제목은 "release workflow test"다.
  - 본문에는 워크플로 시험용이며 확인 뒤 지운다고 적었다.
  - 게시 13:03:20Z, 삭제 13:06:05Z.
- **시험 저장소를 쓰지 않은 까닭:** 계획의 "계획에서 정한 값"대로다.
  - 별도 저장소에는 소스 사본과 워크플로를 옮겨야 한다.
  - 저장소를 지우려면 `delete_repo` 권한이 더 필요하다.
  - 같은 저장소의 미리보기 릴리스는 태그와 함께 지울 수 있다.

## 워크플로

| 워크플로 | 실행 ID | 시각 | 결과 |
|---|---|---|---|
| `Release VSIX` | 49112948908 | 13:03:21–13:03:50(29초) | success |
| `Release CLI` | 49112949011 | 13:03:21–13:04:01(40초) | success |

- 두 실행 모두 대상 커밋 `90affe9`에서 돌았다(`gh run list --event release`의 `headSha`).
- `Release VSIX`는 번들에 적힌 작업 공간 확장 판이 `sbuild-workspace` 패키지 판과 같은지도 확인한다. 이 확인도 통과했다.
- `Release CLI`가 돈 단계는 감시 빌드, CLI 번들, `pnpm pack`, 그 tarball의 `check-cli-pack`, 업로드다.

## 확인

계획 "계획에서 정한 값"의 "시험 릴리스 확인" ①–⑤다. 받은 파일은 세션의 scratchpad에 두었다가 지웠다.

| # | 확인 | 결과 |
|---|---|---|
| ① | 두 워크플로 실행이 성공 | 참(위 표) |
| ② | 릴리스의 파일이 정확히 `sbuild-ui.vsix`와 `sbuild-cli-<판>.tgz` 둘 | 참. 2개, 둘 다 `uploaded` |
| ③ | 받은 tarball로 `node scripts/check-cli-pack.mjs <파일>` | 종료 0, `ok` 3줄(`sbuild.mjs`, 감시 두 개 모두 0755) |
| ④ | 일회용 컨테이너(`node:22-slim`, `--label project=SchrodingerBuild`, `--ulimit core=1`, `--rm`, 받은 폴더를 `/x`에 읽기 전용)에서 `npm install -g /x/sbuild-cli-0.1.0.tgz`, `sbuild --version`, 감시 모드 | `npm` 종료 0. `sbuild --version`은 `0.1.0`(종료 0)으로 `packages/cli/package.json`의 판과 같다. 감시 `linux-amd64`·`linux-arm64` 모두 `755` |
| ⑤ | 받은 VSIX 안의 `extension/resources/sbuild-workspace.vsix`와 `extension/resources/images/` | 참. `sbuild-workspace.vsix` 1개, `images/` 아래 항목 8개. 개발 훅 이름 0개 |

## 측정 중의 실수

③을 처음 돌렸을 때 감시 두 개가 `missing`으로 나왔다(종료 1). 측정자가 쓴 체크아웃이 #190 병합 전(`63243ec`)이었기 때문이다.

- 그 판의 `check-cli-pack.mjs`는 인자를 받지 않는다. 그래서 받은 파일 대신 로컬 트리를 직접 묶었다.
- 이 PC의 로컬 트리에는 감시가 빌드돼 있지 않았다.
- 체크아웃을 `90affe9`로 받은 뒤 같은 파일로 다시 돌렸고, 통과했다(③).

릴리스나 워크플로와는 상관없다. 지금의 스크립트는 인자를 둘 이상 주면 종료 2로 거부한다. 인자 하나는 그 파일을 검사한다(#190).

## 정리

- `gh release delete release-test-20261213-1 --cleanup-tag --yes`로 지웠다. 그 뒤 `gh release list`에 시험 릴리스 0개, `git ls-remote --tags origin release-test-20261213-1` 0줄이다.
- 받은 두 파일과 그 폴더를 지웠다.
- 일회용 컨테이너는 `--rm`이라 남은 것이 0개다.
- ④에 쓰려고 받은 `node:22-slim` 이미지는 지웠다(`docker rmi`). 측정 전에는 이 PC에 없었다. 받은 뒤 태그 없는 옛 `node` 이미지가 생기지 않았으므로, 그 전에 다른 판이 있던 것도 아니다.
- 게시하면 GitHub가 저장소 구독자에게 릴리스 알림을 보낼 수 있다. 본문에 시험용이라고 적은 것은 그 때문이다.
