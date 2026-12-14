# W9.3 첫 릴리스 보고서 (Task 3)

W9.2·9.3 계획(`docs/superpowers/plans/2026-12-13-w9-2-3-verdict-release.md`)의 Task 3이고, 로드맵 WBS 9.3이다. 로드맵(`docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`) 10.1의 결과를 적는다.

## 요약

- **첫 릴리스 `v0.2.5`를 GitHub 미리보기(pre-release)로 게시했다.**
  - 조건 8만 미충족이므로 1단계는 완료가 아니다. 그래서 미리보기로 냈다.
  - 게시 조건 다섯 가지를 모두 충족한 뒤 요청자에게 알렸고, "예"를 받은 뒤 게시했다.
- **두 릴리스 워크플로가 성공했다.** `Release VSIX`는 54초, `Release CLI`는 45초 걸렸다.
- **릴리스에는 파일이 정확히 둘 올라갔다.** `sbuild-ui.vsix`(98,870,471바이트)와 `sbuild-cli-0.1.0.tgz`(1,720,355바이트)다.
- **받은 파일로 한 확인 ②–⑤가 모두 참이다.** W9.1 시험 릴리스와 같은 확인이고, 개수·판·모드·종료 코드도 같다.
- **릴리스는 지우지 않는다.** 계획 "성공한 릴리스"대로다.

## 조건

- **날짜:** 2026-12-14(KST). 시각은 모두 UTC다.
- **대상 커밋:** `master` `f9efa982e0cd13350a5069b7e41582280f213844`(#197 병합 커밋).
  - Task 1(#195, #196)과 Task 2(#197)가 들어 있다.
  - 이 커밋의 master CI 네 잡(`test`, `server-image`, `cli-docker`, `linux-suite`)이 성공했다.
  - 알릴 때와 게시 직전에 열린 PR은 0개였다.
- **판:** `sbuild-ui` 0.2.5(태그), `sbuild-workspace` 0.3.23, `@sbuild/cli` 0.1.0. 대상 커밋의 세 `package.json`에서 읽었다.
- **알림과 답:**
  - 계획 Task 3 Step 2의 틀대로 한국어 알림을 보내고 예·아니요만 물었다.
  - 이 세션은 02:33:58Z에 "예"를 받았다.
  - 게시 직전에 `git fetch` 뒤 `origin/master`를 다시 읽었고, 알린 SHA와 같았다.
- **게시:**
  - 명령: `gh release create v0.2.5 --target <전체 SHA> --prerelease --title "v0.2.5 (pre-release)" --notes-file <노트>`.
  - 게시 시각: 02:34:17Z. 원격 태그 `v0.2.5`가 대상 커밋을 가리킨다.
- **노트:**
  - 계획 "노트(한국어)" ①–⑤를 담았다. 알려진 한계에는 README 위협 표의 Git 메타데이터 줄을 더했다.
  - 노트는 저장소에 두지 않았다.
  - Grok이 읽기 전용으로 검토했다. MUST 0, SHOULD 1, NIT 1이었고 둘 다 반영했다.
    - SHOULD: 링크 이름에 금지 문구가 있었다.
    - NIT: SECURITY 링크를 SHA에 고정하지 않았다.

## 워크플로

| 워크플로 | 실행 ID | 시각 | 결과 |
|---|---|---|---|
| `Release VSIX` | 49199324779 | 02:34:19–02:35:13(54초) | success |
| `Release CLI` | 49199324755 | 02:34:19–02:35:04(45초) | success |

두 실행 모두 대상 커밋 `f9efa98`에서 돌았다(`gh run list --event release`의 `headSha`).

## 확인

계획 Task 3 Step 4이고, W9.1 계획 "시험 릴리스 확인" ②–⑤와 같다. 받은 파일은 세션의 scratchpad에 두었다가 지웠다.

| # | 확인 | 결과 |
|---|---|---|
| ① | 두 워크플로 실행이 성공 | 참(위 표) |
| ② | 릴리스의 파일이 정확히 `sbuild-ui.vsix`와 `sbuild-cli-<판>.tgz` 둘 | 참. 2개, 둘 다 `uploaded`. tarball 이름의 판 0.1.0은 `@sbuild/cli`의 판과 같다 |
| ③ | 받은 tarball로 `node scripts/check-cli-pack.mjs <파일>`(대상 커밋의 체크아웃) | 종료 0, `ok` 3줄(`sbuild.mjs`, 감시 두 개 모두 0755) |
| ④ | 일회용 컨테이너(`node:22-slim`, `--label project=SchrodingerBuild`, `--ulimit core=1`, `--rm`, 받은 폴더를 `/x`에 읽기 전용)에서 `npm install -g /x/sbuild-cli-0.1.0.tgz`, `sbuild --version`, 감시 모드 | `npm` 종료 0. `sbuild --version`은 `0.1.0`(종료 0)이다. 감시 `linux-amd64`·`linux-arm64` 모두 `755` |
| ⑤ | 받은 VSIX 안의 `extension/resources/sbuild-workspace.vsix`와 `extension/resources/images/` | 참. `sbuild-workspace.vsix` 1개, `images/` 아래 항목 8개. 개발 훅 이름 0개 |

- ⑤에서 다른 `.vsix` 항목 2개를 봤다. 고정한 언어 확장 묶음 둘(Rust, C#)이다.
  - 이 둘은 `packages/ext-ui/.vscodeignore`와 `packages/ext-ui/pinned-resources.json`이 넣는 것이다.
  - 따로 올린 파일이 아니므로 조건 16("작업 공간 VSIX는 따로 올리지 않는다")과 맞는다.
- VSIX 크기는 W9.1 시험 릴리스(98,870,473바이트)와 2바이트 다르다. 크기는 확인 항목이 아니다. 두 릴리스 모두 같은 판(0.2.5)의 코드를 워크플로가 새로 묶었다.

## 정리

- 받은 두 파일과 그 폴더를 지웠다.
- 일회용 컨테이너는 `--rm`이라 남은 것이 0개다. `project=SchrodingerBuild` 라벨의 컨테이너도 0개다.
- ④에 쓰려고 받은 `node:22-slim` 이미지는 지웠다(`docker rmi`). 측정 전에는 이 PC에 그 태그가 없었고, 지운 뒤 태그 없는 이미지는 0개다.
- 릴리스와 태그는 남긴다. 저장소가 비공개라서 릴리스는 저장소에 접근할 수 있는 사람만 본다.
