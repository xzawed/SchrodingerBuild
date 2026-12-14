# W9.2 언어 기능 실측 (Go·Python·Rust)

W9.2·9.3 계획(`docs/superpowers/plans/2026-12-13-w9-2-3-verdict-release.md`) Task 1을 하면서 찾은 빈틈을 잰 보고서다.

**찾은 빈틈:** 1단계 판정(#195)의 근거를 대조하다 찾았다. 조건 4 (a)는 "정의로 이동과 오류 표시가 두 편집기에서 된다"이다. 그런데 하네스 검사(`languageCheck`)로 잰 적이 없는 칸이 있었다.

- Go·Python의 VS Code: M2에서 VS Code 언어 기능은 범위 밖이었다(`2026-11-02-m2b1-e2e.md`).
- Rust의 Cursor와 VS Code: `queue-rust.json`에 그 단계가 없었다.
- Go·Python의 Cursor: M2(B1 M4)에서 쟀지만, 그 뒤 묶음이 바뀌었다.

**요청자 결정:** 2026-12-13, "지금 재고 판정". 판정 전에 여섯 칸을 모두 잰다(#195 댓글).

## 요약

- **조건 4 (a):** 세 언어, 두 편집기, 여섯 회차 모두 통과다.
  - 정의로 이동은 회차마다 1개다.
  - 오류 표시는 Go·Python 1개, Rust 4개다.
  - 오류를 낸 곳:
    - Go: `compiler`(gopls)
    - Python: `basedpyright`
    - Rust: `rust-analyzer`와 `rustc`
  - 시도는 1–2번이었고, 가장 오래 걸린 것은 5.8초다.
- **나머지 단계:** 다섯 회차는 실패 0이다. Cursor·Python의 실패 1은 받아들인 상태다.
  - 실패한 단계는 `b1-one-python-language-server`다.
  - Cursor에서 `anysphere.cursorpyright`의 서버가 함께 돈다. M3-B B1에서 받아들였다(로드맵 3.1 표 아래).
  - 그 회차의 오류 표시는 `basedpyright` 하나에서만 나왔다.
- **시험 항목 수:** M3-B와 같다(Go 5, Python 7, Rust 6). 형 오류를 넣은 파일은 시험 전에 지워졌고, 시험과 디버그에 섞이지 않았다.
- **충돌 덤프:** 새 충돌 덤프 0개, 커널의 버린 덤프 줄 0이다.
- **정리:** 남은 컨테이너 0개다. 첫 회차의 정리가 GnuPG 때문에 멈춘 일이 있었다(아래 "발견").

## 조건

- **실측일:** 2026-12-13–14(KST). 시각은 모두 UTC다.

  | 회차 | 편집기 | 언어 | 시각 |
  |---|---|---|---|
  | `c-lcgo` | Cursor 3.31.15 | Go | 12-13 14:34:53–14:39:47 |
  | `c-lcpy` | Cursor 3.31.15 | Python | 12-14 00:09:35–00:17:43 |
  | `c-lcrs` | Cursor 3.31.15 | Rust | 00:18:24–00:23:16 |
  | `v-lcgo` | VS Code 1.150.0 | Go | 00:23:44–00:28:23 |
  | `v-lcpy` | VS Code 1.150.0 | Python | 00:28:48–00:36:32 |
  | `v-lcrs` | VS Code 1.150.0 | Rust | 00:36:57–00:41:36 |

- **측정한 코드:**
  - 개발 VSIX(`pnpm --filter sbuild-ui package:dev`)를 이 PR의 첫 커밋 `f50f453`으로 만들었다.
  - 그 커밋은 `master` `3eba056`에 큐 셋, 큐 시험, README만 더한 것이다. 제품 코드와 하네스 코드는 `3eba056`과 같다.
  - 판은 `sbuild-ui` 0.2.5, `sbuild-workspace` 0.3.23이다.
  - 개발 이미지 `sbuild-dev-go`·`-python`·`-rust:0.2.5`는 측정 전부터 있던 것을 그대로 썼다.
- **서버:** 온프레미스 compose `sbuild-e2e`(`http://127.0.0.1:8080`, `onprem.mjs up`).
- **프로필:**
  - 회차마다 새 격리 프로필과 새 클론을 썼다(`m3b.mjs prepare --proxy http://http.docker.internal:3128`, `clone`, `launch --a11y`).
  - VS Code는 설치본(1.120.0)이 제품 하한(1.144) 아래라서, 풀어 둔 1.150.0을 썼다.
  - Cursor 회차에는 게시자 신뢰 대화 상자에 답하는 UI 자동화(`uia-trust.ps1`)를 함께 띄웠다. 세 회차 모두 대화 상자가 없었다. 묶음이 이미 컨테이너 확장 볼륨에 있었다.
- **큐:** `queue-go.json`, `queue-python.json`, `queue-rust.json`. 이 PR이 B9(`b9-bundle-installed`) 바로 뒤에 (a) 세 단계를 더했다.
  1. 형 오류가 든 파일을 쓴다(`writeFile`).
  2. 정의로 이동과 오류 표시를 본다(`languageCheck`). 정의를 묻는 자리는 그 파일에서 함수를 부르는 곳이다. 불리는 함수는 아래 표의 "정의 대상"이다(Go·Python은 예제의 함수, Rust는 같은 파일의 함수).
  3. 시험 전에 그 파일을 지운다(`deleteFile`).

  | 언어 | 파일 | 오류 | 정의 대상 | 시도 상한 |
  |---|---|---|---|---|
  | Go | `langcheck.go` | `int`에 문자열 대입 | 같은 패키지의 `add` | 24번(2분) |
  | Python | `lang_check.py` | `int` 표기에 문자열 대입 | `m3b_fixture.add` | 24번(2분) |
  | Rust | `tests/lang_check.rs` | `i32`에 문자열 대입, 인자 수 틀림 | 같은 파일의 `helper` | 60번(5분) |

  - Rust는 크레이트 대상 안의 파일만 분석하므로 `tests/` 아래에 썼다. 같은 큐의 `canaryFixture`가 세션 중에 만든 `tests/canary.rs`를 rust-analyzer가 찾는 것은 M3-B에서 확인됐다.

## 결과

| 회차 | `languageCheck` | 시도 | 걸린 시간 | 정의 | 오류 | 오류를 낸 곳 | 실패한 단계 |
|---|---|---|---|---|---|---|---|
| `c-lcgo` | 통과 | 1 | 0.27초 | 1 | 1 | `compiler` | 없음 |
| `c-lcpy` | 통과 | 2 | 5.8초 | 1 | 1 | `basedpyright` | `b1-one-python-language-server`(종료 1, 받아들인 상태) |
| `c-lcrs` | 통과 | 2 | 5.6초 | 1 | 4 | `rust-analyzer`, `rustc` | 없음 |
| `v-lcgo` | 통과 | 1 | 0.28초 | 1 | 1 | `compiler` | 없음 |
| `v-lcpy` | 통과 | 2 | 5.4초 | 1 | 1 | `basedpyright` | 없음 |
| `v-lcrs` | 통과 | 2 | 5.6초 | 1 | 4 | `rust-analyzer`, `rustc` | 없음 |

- **단계 수:** 로그의 단계 수는 큐와 같다(Go 38, Python 44, Rust 37). 드라이버가 찍은 "steps"는 이보다 3 적다. 창 전환 뒤 이어서 쓴 기록(`phase: resumed`) 셋을 빼고 세기 때문이다.
- **시험과 디버그:** 여섯 회차 모두 M3-B·M5-A와 같은 값이다.

  | 언어 | 시험(항목, 통과, 실패) | 디버그(멈춘 줄 → 한 단계 뒤 줄) | 변수 값 |
  |---|---|---|---|
  | Go | 5, 0, 1 | 15 → 16 | 맞음 |
  | Python | 7, 1, 1 | 2 → 3 | 맞음 |
  | Rust | 6, 1, 1 | 22 → 23 | 맞음 |

  - 시험의 실패 1은 일부러 실패하게 만든 canary 시험이다.
- **B9:** 여섯 회차 모두 `b9-bundle-installed`가 종료 0이다.

## 판정

| 칸 | 판정 | 근거 |
|---|---|---|
| Go (a), Cursor | 충족 | `c-lcgo` |
| Go (a), VS Code | 충족 | `v-lcgo` |
| Python (a), Cursor | 충족 | `c-lcpy`. 함께 도는 `cursorpyright` 서버는 받아들인 상태다(M3-B B1). 그 서버는 오류를 내지 않았다 |
| Python (a), VS Code | 충족 | `v-lcpy` |
| Rust (a), Cursor | 충족 | `c-lcrs` |
| Rust (a), VS Code | 충족 | `v-lcrs` |

이로써 조건 4 (a)는 3.1의 일곱 언어, 두 편집기에서 모두 `languageCheck`로 쟀다. Node.js, C/C++, Java, C#은 각 M5-B 보고서에 있다.

## 발견: 첫 회차의 정리가 GnuPG 때문에 약 9시간 멈췄다

- **본 것:**
  - `c-lcgo`의 큐는 14:39:47에 끝났다.
  - 그 뒤 `m3b.mjs cleanup`이 다음 날 00:08까지 끝나지 않았다.
  - 그때 측정 전에는 없던 `gpg-agent`와 `keyboxd`가 각각 1개 떠 있었다.
- **처리:**
  - 측정 전에 없던 프로세스라 AGENTS.md "환경"대로 `gpgconf --kill all`로 껐다.
  - 정리는 바로 끝났다. 지우지 못한 파일은 0개다.
  - 다음 회차부터는 정리 전에 GnuPG를 먼저 껐다.
- **원인:** AGENTS.md "환경"에 적힌 알려진 현상이다. 편집기가 컨테이너에 처음 붙을 때 Git for Windows의 GnuPG가 뜨고, 격리 프로필의 확장 호스트 로그를 잡는다. 나머지 다섯 회차에서도 넷은 끝난 뒤 GnuPG가 떠 있었다(`v-lcpy`만 없었다).
- **측정에 준 영향:** 없다. 큐는 정리 전에 끝났고, 결과는 그 전에 로그에 있었다.

## 정리

- **충돌 덤프:** `%TEMP%\wsl-crashes`는 측정 전과 끝난 뒤 모두 0개다. 커널의 "RLIMIT_CORE is set to 1, aborting core" 줄도 측정 전(14:32)과 끝난 뒤(00:42) 모두 0이다(`CAP_SYSLOG`만 준 일회용 컨테이너의 `dmesg`, 개수만).
- **GnuPG:** 측정 전에는 없었다. 회차마다 끈 뒤 끝에 0개다.
- **편집기와 프로필:** 회차마다 `m3b.mjs cleanup --profile <회차> --clone-name <클론>`으로 지웠다. 지우지 못한 파일은 0개다.
- **컨테이너:** 각 정리 뒤 남은 개발 컨테이너는 0개다. 00:42에 `onprem.mjs down`으로 서버 스택, DB 볼륨, 그것이 쓴 `.env`·`secrets/`·계정 파일을 지웠다.
- **WSL:** 배포판은 `docker-desktop` 하나뿐이다.
- **남긴 것:** 개발 이미지와 컨테이너 확장 볼륨은 다음 측정이 쓰는 캐시라 남겼다.
