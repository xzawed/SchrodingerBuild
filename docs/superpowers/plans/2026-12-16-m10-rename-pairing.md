# M10 내용으로 이름 바꿈 짝짓기 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 편집 세션의 컨테이너 창에서, 편집기로 이름을 바꾼 파일을 지움과 새 파일 두 항목이 아니라 "이름 바꿈" 한 항목으로 보인다. 대상은 변경 목록(M4)과 커밋 변경·두 커밋 비교(M9)이고, 짝은 컨테이너가 평문으로 짓는다.

**Architecture:**
- **`@sbuild/sync`:** 짝짓기 규칙(`vscode` 없음): 평문의 특징(SHA-256, 크기, 텍스트 여부, 줄 조각 표), 점수, 세 단계와 고르기, 온전한 화면.
- **`sbuild-workspace`(컨테이너):** 짝짓기 읽기(한 번에 한 호출, 다시 읽기 상한, `readGitObject`는 그 항목의 경로로만)와 특징 캐시. 변경 목록 모델의 짝 항목과 옛 경로의 관문. 열기, quick diff, 툴팁, 문서 표. 기록 모델과 화면의 R 항목, 목록 판 번호, 커밋 전체 보기.
- **`@sbuild/ext-protocol`:** 요약 둘에 짝 수(`renamed`).
- **`sbuild-ui`(호스트):** 제품 코드는 바꾸지 않는다. 실측 하네스만 넓힌다.

판단 로직은 `vscode`를 쓰지 않는 모듈(`rename-pairs.ts`, `pair-reads.ts`, `change-pairs.ts`, `git-model.ts`, `git-scm-rules.ts`, `history-model.ts`, `history-rules.ts`, `session.ts`)에 두고 시험한다. 두 모델은 `session.ts`의 `startSession`이 만들고 `stopSession`이 비운다(특징 캐시도 거기서). 에디터 연결(`git-scm.ts`, `history-view.ts`, `extension.ts`)은 실측(Task 7)으로 잰다.

**Tech Stack:** Node 22, TypeScript ESM, Vitest, pnpm, esbuild, vsce, Docker Desktop. 해시는 Node 내장 `crypto`(SHA-256)와 줄 조각용 32비트 FNV-1a(직접 쓴다). 새 npm 의존성은 없다.

**Spec:** `docs/superpowers/specs/2026-12-16-m10-rename-pairing-design.md`(요청자 승인 2026-12-16). 상위는 로드맵 7장 W10 순서 4, M4 설계, M9 설계. 이 계획은 M10 설계의 절 번호로 근거를 단다.

| Task | 무엇 | 설계 |
|---|---|---|
| 1 | 스파이크 S1–S3와 보고서 | 7.1 |
| 2 | 짝짓기 규칙(`sync`) | 5.2 |
| 3 | 짝짓기 읽기와 특징 캐시(`sbuild-workspace`) | 5.3 읽기, 5.4 읽기, 5.7 |
| 4 | 변경 목록의 짝(모델, 화면, "이 파일의 기록") | 5.3, 5.5, 5.6, 5.8 |
| 5 | 기록의 짝(커밋 변경, 두 커밋 비교, 커밋 전체 보기) | 5.4, 5.5 |
| 6 | 실측 하네스 | 7.2, 6장 "이미 있는 실측 큐" |
| 7 | 실측 R1–R12, 보고서, 문서 마무리 | 7.2, 5.10 |

## 계획에서 정한 값

설계 9장(구현자 재량)과 설계가 비워 둔 값이다. 스파이크가 정하는 칸은 Task 1이 채우고 그 커밋에서 이 표를 고친다. Task 7이 설계의 해당 절에 `**[M10 구현]**`으로 옮긴다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 모듈 | `packages/sync/src/rename-pairs.ts`(규칙), `packages/ext-workspace/src/pair-reads.ts`(읽기, 캐시), `packages/ext-workspace/src/change-pairs.ts`(변경 목록의 후보와 짝 적용) | 설계 9장 "모듈의 이름과 자리". `git-model.ts`(781줄)를 더 키우지 않는다 |
| 줄 조각 | 조각은 `\n`을 포함해 끊고, `\n` 없이 64바이트가 차면 거기서 끊는다. 텍스트 파일에서 `\n` 바로 앞의 `\r`은 해시에도 바이트 수에도 넣지 않는다(git `diffcore-delta.c`의 `hash_chars`와 같은 꼴). 조각 해시는 32비트 FNV-1a. 표는 해시 오름차순의 `Uint32Array` 둘(해시, 그 해시의 바이트 합)이다. 만드는 동안 조각을 담는 배열은 파일 크기만큼 미리 잡지 않고 늘려 간다. 텍스트 판정(`isMergeableText`)과 조각 표는 `MAX_CHUNKED_BYTES` 이하에서만 한다 | 설계 5.2. **S1:** git 2.56과 공유한 짝의 점수가 모두 같았다(CRLF ↔ LF 94%, 64바이트 넘는 줄 64%, 50% 경계). **S2:** 크기만큼 미리 잡으면 5 MiB 특징마다 40 MB를 잡아 핑이 길어졌다 |
| 이름이 같은 단계 | 마지막 경로 조각이 남은 지운 쪽에서도, 남은 새 쪽에서도 하나뿐인 짝만 견주고, `PAIR_BASENAME_MIN_PERCENT`(75%) 이상이면 짓는다(`100 × 공통 ≥ 75 × 큰 쪽 크기`). 못 미치면 짓지 않고 3단계에 남긴다(3단계에서 다른 후보와 점수로 겨룬다) | 설계 5.2 2단계. **S1:** git의 문턱 `minimum_score + (MAX_SCORE − minimum_score) / 2`(기본 75%)와 같다. 50%로 두면 이름이 같은 74%·60% 쌍이 이름이 다른 90% 후보를 이겨 git과 달랐다 |
| 점수 | 공통 바이트 = 같은 해시마다 양쪽 바이트 합 가운데 작은 것의 합. 짝이 될 수 있음 = `2 × 공통 ≥ 큰 쪽 크기`(정수 비교). 견주기 전에 `2 × 작은 쪽 크기 < 큰 쪽 크기`면 셈하지 않는다. 보이는 값 `percent = floor(100 × 공통 / 큰 쪽 크기)`. 점수끼리의 순서는 `공통ᵃ × 크기ᵇ`과 `공통ᵇ × 크기ᵃ`의 곱 비교(5 MiB까지 2⁵³ 안) | 설계 5.2 "점수" |
| 텍스트 판정 | `@sbuild/sync`의 `isMergeableText` | M4 비교와 같은 판정(설계 5.2) |
| 건너뜀 까닭 | `PairSkip = 'cap' \| 'unreadable' \| 'waiting-keys'`. 여럿이면 `cap` > `unreadable` > `waiting-keys`(알림용). `cap`: 읽기 상한이나 3단계 상한. `unreadable`: 키 기다림이 아닌 읽지 못함이나 보지 못한 후보. `waiting-keys`는 알리지 않는다. 다시 짝지을지는 까닭과 따로 `PairResult.waitingKeys`(키를 기다린 후보가 하나라도 있음)로 정한다 | 설계 5.2 "건너뜀 알림", 5.5 |
| 알림 문구 | `cap`: "SchrodingerBuild: 바뀐 파일이 많아 이름 바꿈을 일부만 찾았습니다." `unreadable`: "SchrodingerBuild: 읽지 못한 파일이 있어 이름 바꿈을 일부만 찾았습니다." 변경 목록은 까닭마다 세션에 한 번, 기록은 그 화면을 열 때 한 번 | 설계 5.3·5.4 "알림", 9장 문구 재량 |
| 엔진의 읽기 결과 | `readGitObject`의 `ok`는 특징, `missing-key`는 파기된 판이면 `unreadable` 아니면 `waiting-keys`, `unavailable`·`rejected`는 `unreadable`, `stopped`는 `cancelled` | `engine.ts`의 `GitObjectRead` |
| 다시 읽기 | 호출 전체의 실패와 응답 안의 `failed` 항목을 차례를 넘긴(`setImmediate`) 뒤 100, 400, 1600 ms를 두고 세 번까지 다시 읽는다. 세 번은 설계가 정한 상한이고 간격만 재량이다. 그래도 실패면 그 항목은 `unreadable` 읽지 못함이고 캐시에 넣지 않는다(변경 목록은 다음 상태, 기록은 그 화면을 다시 열 때 다시 읽는다) | 설계 5.3 "읽기". **S2:** `failed` 0이라 간격을 바꾸지 않았다 |
| 특징 캐시 | 한 세션에 하나(`FeatureCache`), 변경 목록과 기록이 함께 쓴다. 8192개(지운 쪽 4096 + 새 쪽 4096에 해당), 추정 메모리 32 MiB. 열쇠: blob은 `b\0<blob>\0<평문 경로>`, 작업 공간 파일은 `w\0<평문 경로>\0<크기>\0<수정 시각 ms>`. 추정 메모리 = 128 + 8 × 조각 표 길이 | 설계 5.3 "특징 캐시", 5.7. 같은 HEAD blob을 두 화면이 한 번만 읽는다 |
| 새 쪽 파일 상한 | 작업 공간 파일이 `MAX_OBJECT_BYTES - 53`바이트를 넘으면 읽지 않고 후보에서 뺀다(`excluded`). 읽을 수 있는 지운 쪽 blob의 평문은 그보다 클 수 없으므로 같은 평문 짝도 비슷함 짝도 될 수 없다. 화면을 온전하지 않게 만들지 않는다 | 설계 5.2 "후보에서 빼는 것"과 같은 까닭. 큰 로그 파일을 메모리에 읽지 않는다 |
| 대기 상한 | 변경 목록 1000 ms, 기록 화면 1000 ms(`CHANGE_PAIR_WAIT_MS`, `HISTORY_PAIR_WAIT_MS`) | 설계 5.3·5.4 예시 값(변경 목록 300 ms). **S2:** 작은 blob 8개의 첫 `readObjects` 호출이 284–336 ms이고, 기록 보기와 겹치면 743 ms까지 걸렸다. 그 뒤에 작업 공간 읽기와 계산이 더해지므로 300 ms이면 새 이름 바꿈에 두 항목이 먼저 보이기 쉽다 |
| 계산 중 차례 넘기기 | 특징 하나를 만드는 동안 입력 1 MiB(`FEATURE_YIELD_BYTES`)마다, 특징 하나를 만든 뒤, 비슷함 셈 64번마다 `setImmediate`. 그래서 `pairFeatures`는 비동기다 | 설계 5.7 "계산". **S2:** 5 MiB 특징을 통째로 만들면 핑 왕복 최대 954–2396 ms, 1 MiB마다 넘기면 200–657 ms |
| 상한 | 설계 5.7 그대로: 변경 목록 지운 쪽 256, 새 쪽 1024, 기록 지운 쪽 128·새 쪽 128, 3단계 4096, 조각 표 5 MiB | 설계 5.7. **S2:** 작은 blob 256개 읽기 8.3–10.0초, 그동안 비교 열기는 늘지 않았고 `failed` 0. **S3:** 4096번 셈 44–56 ms |
| 짝 항목 | `GitItem.change = 'renamed'`, `GitItem.renamedFrom = { plainRel, repoRel, head, percent }`. `head`·`base`·`ours`·`theirs`는 없다 | 설계 5.3 "짝 항목", "옛 경로의 관문" |
| 변경 목록 툴팁·탭 제목 | 툴팁 "이름 바꿈: <옛 경로> → <새 경로> (비슷함 N%)", 탭 제목 "<새 경로> (HEAD <옛 경로> ↔ 작업 공간)" | 설계 3.1 G1, 5.3 "열기" |
| 기록 항목 | `HistoryFile.status = 'R'`, `oldPlainRel`, `percent`. 설명 "R ← <옛 경로>", 툴팁 "이름 바꿈: <옛 경로> → <새 경로> (비슷함 N%)", 비교 탭 제목 "<새 경로> (<짧은 ID 옛> <옛 경로> ↔ <짧은 ID 새>)" | 설계 5.4 "화면" |
| 기록 목록 판 번호 | 결과(커밋 하나의 변경이나 두 커밋 비교)마다 `rev`, 처음 0. 목록이 바뀔 때마다 1 올린다. 파일 트리 노드 `{ kind: 'f', commit, file, rev }`(맥락 메뉴가 받는 값), 클릭 명령 인자 `{ commit, file, rev }`, 트리 `id`의 순번 자리 `<rev>.<file>`. 지난 `rev`의 명령은 "SchrodingerBuild: 목록이 바뀌었습니다. 다시 고르세요."를 보이고 아무것도 열지 않는다. `rev`가 없는 `{ commit, file }`은 실측 하네스의 경로 찾기만 쓰고 지금 목록에서 찾는다 | 설계 5.4 "목록을 바꿀 때" |
| 파일 기록 머리줄 | 짝의 새 경로에서 열면 "파일 기록: <옛 경로> (지금 <새 경로>)" | 설계 5.3 "이 파일의 기록" |
| 요약 | `GitSummary.renamed`, `HistorySummary.renamed`(둘 다 개수, 필수). `GitSummary`의 `seq`와 개수는 보이는 목록의 상태다(계산 중인 새 상태가 아니다) | 설계 5.3·5.4 "요약" |
| 판 올림 | 작업 공간 번들을 바꾸는 PR(Task 2, 3, 4, 5)은 `packages/ext-workspace/package.json`의 패치 판을 **그때 `origin/master`의 판에서** 하나 올린다. `images/`는 바꾸지 않으므로 `sbuild-ui` 판은 올리지 않는다 | AGENTS.md |
| 브랜치 | `feat/m10-t<N>-<slug>`. 제목 예: `feat(sync): M10 Task 2 이름 바꿈 짝짓기 규칙` | AGENTS.md "작업 방식" |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). 스파이크와 실측도 Claude가 한다. 관문과 읽기를 다루는 Task 3, 4, 5는 Claude가 직접 한다.
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`). Task 2의 성질 시험 자료(섞은 입력, 경계 점수)는 Grok에 맡길 수 있다(`grok_build_delegate`, `worktree: true`). 맡긴 결과는 Claude가 검토해 커밋한다.
- **요청자에게 묻는 것:** 설계 5.9의 멈춤 조건에 걸릴 때만이다. 그때는 다른 방법으로 바꾸지 않고 결과와 선택지를 낸다.
- **병합:** CI 통과, Grok 검토 반영, Cursor 승인 뒤 `gh pr merge <N> --merge`. 요청자가 M10 PR의 병합을 허락했다(2026-12-16, 설계 10장). Approval Agent가 `Risk: high`로 보면 그 허락을 병합 전에 PR 댓글로 남긴다.
- **순서:** 1 → 2 → 3 → 4 → 5 → 6 → 7. 4와 5는 `history-view.ts`, `history-rules.ts`, `session.ts`, 판을 함께 고치므로 차례로 한다.
- **Docker와 편집기를 쓰는 단계**(Task 1 S2, Task 7)는 CLAUDE.md "가상화 자원"과 "실측(e2e)"을 따른다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **M4 결정 그대로:** 평문은 컨테이너 창에서만 보인다(D1). 컨테이너는 `.git`에 쓰지 않는다(D2). 편집 세션 안에서만(D5). 짝은 보기일 뿐이고 스테이징하지 않는다(L3).
- **호스트(5.1, 5.9):** 호스트 git 명령, 그 인자, `sbuild-ui` 제품 코드, `images/`를 바꾸지 않는다. 호스트에 평문 경로, 짝, 점수를 보내지 않는다.
- **푸는 경로(3.3, 5.3, 5.4):** 모든 blob은 그 트리(HEAD나 그 커밋)에서의 자기 평문 경로로만 `readGitObject`에 넘긴다. 짝의 다른 경로로 풀어 보지 않는다. `names(HEAD blob, 새 경로)`는 거짓이다.
- **읽기(5.3, 5.4):** 짝짓기 읽기는 한 번에 한 호출, 호출마다 `MAX_READ_OBJECTS`개까지. 순서는 상태나 결과에 나온 순서이고 평문 이름으로 바꾸지 않는다.
- **증명하지 못한 짝을 짓지 않는다(3.3, 5.2):** 온전하지 않은 화면은 1단계만이고, 같은 평문이 읽은 후보에서 지운 쪽 하나·새 쪽 하나뿐인 짝만 짓는다. 앞 상태의 짝을 새 상태로 옮겨 칠하지 않는다. 늦게 끝난 계산(지난 `seq`)은 버린다.
- **깜박이지 않는다(3.3):** 새 상태는 짝 계산을 마친 뒤(또는 대기 상한에서 그때까지 읽은 후보의 한 쌍뿐인 같은 평문 짝만으로) 목록을 한 번에 바꾼다.
- **평문 위치(5.8):** 평문과 그 파생값(평문 해시, 조각 해시)은 컨테이너 메모리에만 있다. 트리 항목 `id`, 명령 URI, 요약에 평문과 점수가 없다(요약은 개수뿐).
- **확장 호스트를 막지 않는다(5.7):** 특징 하나를 만드는 동안 입력 1 MiB마다, 특징 하나마다, 셈 64번마다 차례를 넘긴다. 짝짓기 동안 `WS.ping` 왕복 목표 1초 안.
- **키(5.5):** 짝짓기는 키를 기다리지 않는다. 키가 오면(`keysChanged`) 다시 짝짓는다.
- **바꾸지 않는 것(5.9):** 파일 형식 v1, `normalizeRelPath`, 이름 암호화, 내용의 AAD, `crypto` 패키지.
- **문구:** 사용자 문구는 한국어, 코드·주석은 영어다.
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm -r --workspace-concurrency=1 test`, 바꾼 패키지의 VSIX 패키징 뒤 `node scripts/check-dev-hooks.mjs`, 바꾼 스크립트의 `node --test`. `@sbuild/sync`·`sbuild-workspace`를 바꾸면 `node scripts/test-linux.mjs`. 숫자를 PR 본문에 적는다.

## Review Focus

1. **저장을 빠르게 되풀이하는 동안:** 짝지은 파일을 고쳐 대기 상한(1초) 안에 여러 번 저장하면 상태가 몰려 온다. 사람은 목록이 짝 ↔ 두 항목으로 깜박이지 않기를 기대한다.
   - → Task 4 `rapid states keep the pair on every shown frame`
2. **아주 큰 작업 공간 파일:** 추적하지 않는 수 GB 로그 파일이 있다. 사람은 짝짓기가 그것을 메모리에 읽지 않고 편집이 느려지지 않기를 기대한다.
   - → Task 3 `workspace files larger than any readable blob are not read`
3. **세션이 짝짓기 도중에 끝남:** `WS.stop`이나 새 세션 시작이 읽기·계산 중에 온다. 사람은 늦게 온 결과가 쓰이지 않고 캐시가 비기를 기대한다.
   - → Task 3 `clear cancels a read in flight and caches nothing from it`
   - → Task 4 `clear during pairing shows nothing from the old session`
4. **같은 내용 파일이 많은 폴더 이름 바꿈과 상한:** 빈 `__init__.py` 300개가 든 폴더의 이름을 바꾼다(지운 쪽 상한 256을 넘는다). 사람은 엉뚱한 짝이 아니라 짝 없음이나 맞는 짝을 기대한다.
   - → Task 2 `duplicated content on an incomplete screen makes no pair`
   - → Task 4 `a folder rename past the read cap pairs only one-to-one content`
5. **짝 항목에서 부르는 지금 명령:** 짝 항목에는 `head`가 없다. 열기, quick diff, "이 파일의 기록", 문서 표가 오류 없이 옛 경로를 쓰기를 기대한다.
   - → Task 4 `open plan, quick diff original and history target of a renamed item use the old path`

## File Structure

| 경로 | 책임 | 작업 |
|---|---|---|
| `docs/superpowers/reports/<측정일>-m10-spikes.md`(새) | 스파이크 결과 | 1 |
| `packages/sync/src/rename-pairs.ts`(새), `src/index.ts` | 특징, 점수, 단계, 고르기 | 2 |
| `packages/ext-workspace/src/pair-reads.ts`(새) | 특징 캐시, blob 읽기 줄과 다시 읽기, 작업 공간 파일 특징 | 3 |
| `packages/ext-workspace/src/change-pairs.ts`(새), `src/git-model.ts`, `src/git-scm-rules.ts`, `src/git-scm.ts`, `src/history-view.ts`(`showFile`), `src/history-rules.ts`(머리줄), `src/session.ts`(특징 캐시), `src/extension.ts`(`statWorkspaceFile`), `packages/ext-protocol/src/git.ts`(`GitSummary.renamed`) | 변경 목록의 짝과 관문, 화면 | 4 |
| `packages/ext-workspace/src/history-model.ts`, `src/history-view.ts`, `src/history-rules.ts`, `src/session.ts`, `packages/ext-protocol/src/history.ts`(`HistorySummary.renamed`), `packages/ext-ui/src/dev-queue.ts`(`readHistorySummary`) | 기록의 짝, 판 번호, 커밋 전체 보기 | 5 |
| `packages/ext-ui/src/dev-queue.ts`, `src/dev-harness.ts`, `test/dev-queue.test.ts`, `scripts/e2e/m10/`(새), `scripts/e2e/fixtures/m10/`(새), `scripts/e2e/m9/queue-03-a-h6-destroyed-h7.json`, `scripts/e2e/README.md` | 실측 하네스 | 6 |
| `docs/superpowers/reports/<측정일>-m10-e2e.md`(새), `docs/extension.md`, `docs/operations/plaintext-locations.md`, `AGENTS.md`, README 둘, 로드맵, 설계 | 실측과 문서 | 4, 5, 7 |

---

### Task 1: 스파이크 S1–S3와 보고서

근거: 설계 7.1, 5.9. 버리는 코드다. 스파이크 코드는 세션의 scratchpad에 두고 커밋하지 않는다. 커밋하는 것은 보고서, 이 계획의 "계획에서 정한 값", 설계 7.1 끝의 `**[M10 스파이크]**` 문단뿐이다.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m10-spikes.md`
- Modify: 이 계획의 "계획에서 정한 값"(줄 조각, 이름이 같은 단계, 상한, 다시 읽기), 설계 7.1

**Interfaces:**
- Produces: 줄 조각 규칙과 이름이 같은 단계의 조건(Task 2), 읽기 상한과 다시 읽기 간격(Task 3), 3단계·특징 상한(Task 2·3), quick diff 원본 문서를 하네스가 볼 수 있는지(Task 6)

- [x] **Step 1: S1 척도와 단계.** scratchpad의 평문 git 저장소(git 2.56)에서 설계 7.1 S1의 경우마다 커밋 두 개를 만들고 `git diff -M --name-status -z <옛> <새>`를 적는다: 같은 내용, 50%·49% 편집(줄 단위로 맞춘 자료), 같은 이름 여럿, 이름이 유일한 75%·60% 편집과 이름이 다른 더 나은 후보, 폴더 이름 바꿈(빈 `__init__.py` 여럿 포함), 바이너리 1바이트 바뀜, CRLF ↔ LF, 빈 파일, 한 줄 파일, 64바이트를 넘는 줄. 같은 자료로 "계획에서 정한 값"의 규칙을 Node 스크립트로 돌려 짝과 `percent`를 견준다. 다른 곳은 규칙을 고칠지, 시험에 "git과 다름"으로 적을지 정한다. 편집기에서 이름을 바꾼 뒤 호스트 `git status`가 지움과 추적 안 함으로 보이는 것은 M9 실측 H7(`docs/superpowers/reports/2026-12-16-m9-e2e.md`)의 결과로 갈음한다.
- [x] **Step 2: S3 계산 비용(Node).** 상한 끝의 일을 잰다: 3단계 4096짝(텍스트 1000줄 파일 64 × 64), 5 MiB 파일 하나의 특징, 지운 쪽 256개·새 쪽 1024개(각 10 KiB)의 특징. 차례 넘기기 사이의 가장 긴 막힘(ms)과 전체 시간을 적는다. 막힘이 100 ms를 넘으면 컨테이너 창에서 `WS.ping` 왕복을 다시 잰다.
  - 멈춤(설계 5.9 둘째 항목): 왕복이 `PING_TIMEOUT_MS`(20초)에 닿는다.
- [x] **Step 3: S2 읽기 예산(편집기).** M4 실측 준비(`onprem.mjs up`, `m3b.mjs bare`·`clone-from`)로 작은 blob 300개와 1 MiB blob 4개가 든 HEAD를 만들고 모두 지운다. `sbuild-workspace`를 `build:dev`로 만들되 커밋하지 않는 `dev-layer2.ts` 명령 하나를 더해, 상태의 지운 blob을 `MAX_READ_OBJECTS`개씩 한 번에 한 호출로 8·64·256개 읽는다. 그동안 하네스 `gitOpen`으로 고친 파일 비교 하나를 열어 걸린 시간을 적고(짝짓기 읽기 없이 잰 값과 견준다), `failed` 응답을 센다. M9 기록 명령(`history`의 `sbuild.history.show`)이 같은 git 차례를 잡고 있을 때도 한 번 잰다. 같은 창에서, 이름을 바꾼 파일을 열었을 때 quick diff 원본 `sbuild-git:` 문서가 UI 쪽 `vscode.workspace.textDocuments`에 보이는지 본다(커밋하지 않는 하네스 명령으로).
  - 멈춤(설계 5.9 첫 항목): 비교 열기가 2초 넘게 더 걸림, `failed`, 또는 50개 폴더(작은 blob) 짝짓기 읽기가 10초를 넘음.
- [x] **Step 4: 보고서와 값.** 보고서(조건, 결과, 멈춤 조건 판단, 정리)를 쓰고 "계획에서 정한 값"과 설계 7.1을 고친다. 편집기는 한 번에 하나, 격리 프로필로만 띄웠다가 `m3b.mjs cleanup`, `onprem.mjs down`으로 지운다.
- [x] **Step 5: 커밋과 PR.** `docs(report): M10 Task 1 스파이크 S1–S3`.

### Task 2: 짝짓기 규칙 (`@sbuild/sync`)

근거: 설계 5.2, 6장 "짝짓기".

**Files:**
- Create: `packages/sync/src/rename-pairs.ts`, `packages/sync/test/rename-pairs.test.ts`
- Modify: `packages/sync/src/index.ts`(내보내기), `packages/ext-workspace/package.json`(판)

**Interfaces:**
- Consumes: `isMergeableText`(`merge3.ts`).
- Produces:

  ```ts
  export const PAIR_MIN_PERCENT = 50;
  export const PAIR_BASENAME_MIN_PERCENT = 75; // stage 2 (git's min_basename_score)
  export const FEATURE_YIELD_BYTES = 1024 * 1024;
  export const MAX_CHUNK_BYTES = 64;
  export const MAX_CHUNKED_BYTES = 5 * 1024 * 1024; // text above it: stage 1 only
  export const MAX_ALL_PAIRS = 4096;
  export interface PairFeatures {
    readonly sha256: string; // hex
    readonly size: number;
    readonly text: boolean;
    readonly chunks?: { readonly hashes: Uint32Array; readonly bytes: Uint32Array }; // ascending hashes; text ≤ MAX_CHUNKED_BYTES only
    readonly memory: number; // estimated bytes, for FeatureCache
  }
  export function pairFeatures(plaintext: Buffer, options?: { yieldNow?: () => Promise<void> }): Promise<PairFeatures>; // yields every FEATURE_YIELD_BYTES of input
  export function commonBytes(a: PairFeatures, b: PairFeatures): number | undefined; // undefined: no chunks or size ratio below half
  export interface PairSide { readonly plainRel: string; readonly features?: PairFeatures; readonly unread?: 'waiting-keys' | 'unreadable' } // exactly one of the two
  export interface PairInput {
    readonly deleted: readonly PairSide[];
    readonly added: readonly PairSide[];
    readonly unseen: number;   // candidate-kind entries left out (name did not decrypt or repeated a path)
    readonly capped: boolean;  // candidates were left unread by a read cap
  }
  export interface RenamePair { readonly oldRel: string; readonly newRel: string; readonly percent: number; readonly stage: 1 | 2 | 3 }
  export type PairSkip = 'cap' | 'unreadable' | 'waiting-keys';
  export interface PairResult { readonly pairs: readonly RenamePair[]; readonly skipped?: PairSkip; readonly waitingKeys: boolean }
  export interface PairOptions { readonly yieldNow?: () => Promise<void>; readonly cancelled?: () => boolean; readonly maxAllPairs?: number }
  export function pairRenames(input: PairInput, options?: PairOptions): Promise<PairResult | undefined>; // undefined: cancelled
  ```

- [x] **Step 1: 실패하는 시험.** 자료는 시험 안에서 만든다. 경로는 평문 그대로 쓴다.
  - `identical plaintext pairs at 100%`: 텍스트, 바이너리(NUL 포함), 빈 파일, `MAX_CHUNKED_BYTES + 1`바이트 텍스트가 각각 한 쌍이면 짝이고 `percent === 100`, `stage === 1`.
  - `binary and oversized text pair only when identical`: 1바이트 다른 바이너리 한 쌍, 1바이트 다른 `MAX_CHUNKED_BYTES + 1` 텍스트 한 쌍은 짝이 없다.
  - `the threshold is 50%`: 공통 바이트가 큰 쪽 크기의 정확히 절반이면 짝(`percent === 50`), 1바이트 모자라면 짝 없음. 조각이 줄 단위로 맞게 만든 자료.
  - `a size below half of the other is not compared`: `commonBytes`가 `undefined`.
  - `chunks split at newline and at 64 bytes`: 줄바꿈 없는 200바이트 한 줄 파일과 그 앞 128바이트가 같은 파일의 `commonBytes`가 128. 64바이트를 넘는 줄이 든 파일도 같은 규칙.
  - `CR before LF is not counted`: 같은 줄들의 CRLF 판과 LF 판의 `commonBytes`가 LF 판의 크기이고, 줄 50개(16바이트)이면 `percent === 94`(S1의 git 값).
  - `same score prefers same basename, then longer path suffix, then byte order`: 같은 내용 지운 쪽 `a/x/util.ts`, `b/y/util.ts`와 새 쪽 `c/y/util.ts` 하나 → `b/y/util.ts`와 짝. 이름이 다른 같은 점수 후보보다 이름이 같은 쪽.
  - `a folder rename pairs every file by suffix`: 빈 `__init__.py` 5개(`old/p1/__init__.py`…)와 `new/p1/__init__.py`…가 모두 같은 `p<k>`끼리 짝.
  - `input order does not change the result`: 같은 입력을 섞은 20가지 순서의 결과가 같다(시드 고정). 한 경로는 한 짝에만.
  - `no pair is below 50%`: 무작위 자료 100개(시드 고정)에서 모든 짝의 `2 × 공통 ≥ 큰 쪽`.
  - `an incomplete screen makes only one-to-one identical pairs`: 비슷함으로만 짝이 될 쌍이 있고 다른 지운 후보 하나가 `unread: 'waiting-keys'`이면 그 쌍은 짝이 없고 `skipped === 'waiting-keys'`, `waitingKeys === true`. 같은 평문 한 쌍은 짝. 키 기다림과 `capped`가 함께면 `skipped === 'cap'`이고 `waitingKeys === true`.
  - `duplicated content on an incomplete screen makes no pair`: 같은 내용 지운 쪽 둘·새 쪽 하나와 `unread` 하나 → 짝 없음. 온전하면 짝 하나.
  - `unseen candidates make the screen incomplete`: `unseen: 1`이면 비슷함 짝 없음, `skipped === 'unreadable'`.
  - `the all-pairs cap keeps stage 1 and 2 pairs`: `maxAllPairs: 3`에서 남은 2 × 2 = 4 > 3이면 3단계를 건너뛰고 `skipped === 'cap'`, 1·2단계 짝은 그대로.
  - `capped input is skipped as cap`: `capped: true`면 1단계만, `skipped === 'cap'`.
  - `the basename stage needs a unique name at 75%`: S1 자료 그대로. 양쪽에서 하나뿐인 이름의 75% 쌍은 이름이 다른 90% 후보가 있어도 짝(`stage === 2`). 74%·60%면 2단계에서 짓지 않고 3단계에서 90% 후보가 이긴다. 이름이 같은 60% 쌍뿐이면 3단계에서 짝(`stage === 3`). 그 이름이 지운 쪽이나 새 쪽에 둘이면 2단계를 하지 않는다.
  - `pairing yields and can be cancelled`: `pairRenames`의 `yieldNow`를 센 수가 셈 수(64번마다)에 맞고, `cancelled`가 참이 되면 `undefined`. `pairFeatures`는 3 MiB + 1바이트 텍스트에서 `yieldNow`를 네 번 부르고, 그 결과는 차례를 넘기지 않은 결과와 같다.
  - `S1 data matches git`: Task 1 보고서(`docs/superpowers/reports/2026-12-17-m10-spikes.md`) S1 표의 경우(경로, 내용 생성 규칙, git의 짝과 점수)를 시험 표로 옮겨 같은 짝과 `percent`인지 본다. git과 다른 두 경우(같은 내용 여럿의 경로 끝 고르기, 1바이트 다른 바이너리)는 표에 `differsFromGit`로 적고 이쪽 기대값을 단다.
- [x] **Step 2: 실패 확인.** `pnpm --filter @sbuild/sync test test/rename-pairs.test.ts` → FAIL(모듈 없음).
- [x] **Step 3: 구현.** "계획에서 정한 값"의 줄 조각, 점수, 단계, 고르기, 차례 넘기기. 1단계는 해시가 같은 무리마다 후보 짝을 고르기 순서로 늘어놓고 탐욕으로 고른다. 온전하지 않으면 무리의 읽은 지운 쪽과 새 쪽이 각각 하나일 때만 짓는다. 2단계는 양쪽에서 하나뿐인 이름의 쌍을 `PAIR_BASENAME_MIN_PERCENT`로 거른다. 3단계는 `commonBytes`가 짝이 될 수 있는 것만 모아 (점수, 고르기 순서)로 정렬해 탐욕으로 고른다.
- [x] **Step 4: 통과 확인.** Step 2 명령, `pnpm --filter @sbuild/sync test`, `pnpm typecheck` → PASS.
- [x] **Step 5: 커밋.** `feat(sync): M10 Task 2 이름 바꿈 짝짓기 규칙`.

### Task 3: 짝짓기 읽기와 특징 캐시 (`sbuild-workspace`)

근거: 설계 5.3 "읽기"·"읽는 순서"·"특징 캐시", 5.4 "읽기", 5.5, 5.7.

**Files:**
- Create: `packages/ext-workspace/src/pair-reads.ts`, `packages/ext-workspace/test/pair-reads.test.ts`
- Modify: `packages/ext-workspace/package.json`(판)

**Interfaces:**
- Consumes: Task 2 `pairFeatures`(비동기, `yieldNow`로 `setImmediate`를 준다), `PairFeatures`. `fetchObjects`, `Fetched`(`git-model.ts`), `MAX_READ_OBJECTS`, `MAX_OBJECT_BYTES`(`ext-protocol`), `EngineLike.readGitObject`.
- Produces:

  ```ts
  export const FEATURE_CACHE_MAX_ENTRIES = 8192;
  export const FEATURE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
  export const PAIR_RETRY_DELAYS_MS: readonly number[] = [100, 400, 1600];
  export const MAX_WORKSPACE_CANDIDATE_BYTES = MAX_OBJECT_BYTES - 53;
  export const blobKey: (oid: string, plainRel: string) => string;
  export const fileKey: (plainRel: string, size: number, mtimeMs: number) => string;
  export class FeatureCache {
    get(key: string): PairFeatures | undefined; // refreshes its age
    set(key: string, features: PairFeatures): void; // drops the oldest past either cap
    clear(): void;
    stats(): { entries: number; bytes: number };
  }
  /** One host call: the answer per id, undefined when the call failed as a whole. */
  export type FetchBatch = (ids: readonly string[]) => Promise<Map<string, Fetched> | undefined>;
  /** `MAX_READ_OBJECTS` ids per call, one call at a time, for callers with no read line of their own. */
  export function serialFetcher(host: { readObjects(ids: string[]): PromiseLike<unknown> }): FetchBatch;
  export type FeatureRead =
    | { kind: 'features'; features: PairFeatures }
    | { kind: 'unread'; why: 'waiting-keys' | 'unreadable' }
    | { kind: 'excluded' }   // host too-large, or a workspace file past MAX_WORKSPACE_CANDIDATE_BYTES or not a regular file
    | { kind: 'cancelled' };
  export interface PairReadOptions { readonly sleep?: (ms: number) => Promise<void>; readonly isDestroyed?: (version: number) => boolean }
  export function readBlobFeatures(
    engine: Pick<EngineLike, 'readGitObject'>, fetch: FetchBatch, cache: FeatureCache,
    blobs: ReadonlyArray<{ oid: string; plainRel: string }>, cancelled: () => boolean, options?: PairReadOptions,
  ): Promise<FeatureRead[]>; // same order as blobs
  export interface WorkspaceFiles {
    stat(plainRel: string): Promise<{ size: number; mtimeMs: number } | undefined>; // regular files only
    read(plainRel: string): Promise<Buffer | undefined>;
  }
  export function readFileFeatures(files: WorkspaceFiles, cache: FeatureCache, plainRels: readonly string[], cancelled: () => boolean): Promise<FeatureRead[]>;
  ```

- [x] **Step 1: 실패하는 시험.** 가짜 엔진(인자를 적고, 정해 둔 평문이나 `missing-key`를 돌려준다)과 가짜 호스트(호출을 적고 지연을 준다).
  - `blobs are read in the given order, MAX_READ_OBJECTS per call, one call at a time`: 20개를 주면 호출이 8·8·4개이고, 동시에 도는 호출은 하나, 호출에 든 ID 순서가 준 순서.
  - `readGitObject gets each blob with its own path`: 엔진이 받은 (데이터, 경로)가 준 짝과 같다.
  - `a failed call is retried after yielding and then succeeds`: 첫 두 호출이 실패(`{ ok: false, reason: 'failed' }`)하고 셋째가 성공하면 모두 `features`, `sleep`이 100·400으로 불림.
  - `three failed retries leave the blobs unreadable`: 네 번 모두 실패면 `unread` `unreadable`, 호출 수 4, 그 뒤로 더 부르지 않는다. 응답 안의 `failed` 항목도 같다.
  - `too-large is excluded, missing and unknown are unreadable`
  - `engine read kinds map to features, waiting, unreadable or cancelled`: `missing-key`는 `waiting-keys`, `isDestroyed`가 참인 판은 `unreadable`, `unavailable`·`rejected`는 `unreadable`, `stopped`는 `cancelled`.
  - `cached features are not read again`: 같은 (blob, 경로)를 두 번 읽으면 둘째는 호출 없음. 같은 blob의 다른 경로는 따로 읽는다.
  - `workspace files are keyed by size and mtime`: 크기나 수정 시각이 바뀐 파일만 다시 읽는다.
  - `workspace files larger than any readable blob are not read`: `stat` 크기가 `MAX_WORKSPACE_CANDIDATE_BYTES + 1`이면 `read`를 부르지 않고 `excluded`. 일반 파일이 아니면(`stat`이 `undefined`) `excluded`. `read`가 실패하면 `unreadable`.
  - `the cache drops the oldest past its caps`: 항목 수와 추정 메모리 각각의 상한.
  - `clear cancels a read in flight and caches nothing from it`: 호출 중에 `cancelled`가 참이 되면 남은 결과가 `cancelled`이고 캐시에 들지 않는다.
- [x] **Step 2: 실패 확인.** `pnpm --filter sbuild-workspace test test/pair-reads.test.ts` → FAIL.
- [x] **Step 3: 구현.** `readBlobFeatures`는 캐시에 없는 것만 `MAX_READ_OBJECTS`개씩 차례로 `fetch`하고, 한 호출을 마친 뒤 다음을 보낸다. 실패한 항목은 그 묶음 뒤에 "계획에서 정한 값"의 간격으로 다시 읽는다. `pairFeatures`에 `yieldNow`(`setImmediate`)를 넘겨 입력 1 MiB마다 차례를 넘기고, 특징 하나를 만든 뒤에도 넘긴다. 엔진의 평문 버퍼는 특징을 만든 뒤 들고 있지 않는다.
- [x] **Step 4: 통과 확인.** Step 2 명령, `pnpm --filter sbuild-workspace test`, `pnpm typecheck` → PASS.
- [x] **Step 5: 커밋.** `feat(ext-workspace): M10 Task 3 짝짓기 읽기와 특징 캐시`.

### Task 4: 변경 목록의 짝 (`sbuild-workspace`)

근거: 설계 5.3, 5.5, 5.6, 5.8, 5.10(해당 줄).

**Files:**
- Create: `packages/ext-workspace/src/change-pairs.ts`, `packages/ext-workspace/test/change-pairs.test.ts`
- Modify: `packages/ext-workspace/src/git-model.ts`, `test/git-model.test.ts`(`EMPTY_SUMMARY`에 `renamed: 0`), `src/git-scm-rules.ts`, `test/git-scm-rules.test.ts`, `src/git-scm.ts`, `src/history-view.ts`(`showFile`), `src/history-rules.ts`(`HistoryHeader`, `headerLabel`), `test/history-rules.test.ts`, `src/session.ts`(특징 캐시, `NO_GIT_HOST`), `test/session.test.ts`(`NO_GIT_SUMMARY`, `fakeGitHost`), `src/extension.ts`(`gitHost()`의 `statWorkspaceFile`), `packages/ext-protocol/src/git.ts`(`GitSummary.renamed`), `docs/extension.md`, `AGENTS.md`, `packages/ext-workspace/package.json`(판)

**Interfaces:**
- Consumes: Task 2 `pairRenames`, `RenamePair`, `PairSkip`, `PairResult`. Task 3 `FeatureCache`, `readBlobFeatures`, `readFileFeatures`, `serialFetcher`, `WorkspaceFiles`.
- Produces:

  ```ts
  // git-model.ts
  export interface RenamedFrom { readonly plainRel: string; readonly repoRel: string; readonly head: string; readonly percent: number }
  // GitItem: change?: 'modified' | 'added' | 'deleted' | 'renamed'; renamedFrom?: RenamedFrom
  export interface GitHost { /* + */ statWorkspaceFile(plainRel: string): Promise<{ size: number; mtimeMs: number } | undefined> }
  export const CHANGE_PAIR_WAIT_MS = 1000;
  // GitModel
  constructor(engine: GitModelEngine, host: GitHost, onChange: () => void, features: FeatureCache, options?: { waitMs?: number; pairLimits?: { deleted: number; added: number } });
  names(oid: string, plainRel: string): boolean; // now public: an item's own objects, or a renamed item's head at its old path
  status(): { /* + */ pairSkipped?: 'cap' | 'unreadable' };
  summary(): GitSummary; // + renamed
  settled(): Promise<void>; // resolves once the latest state's pairing has been shown (tests)

  // change-pairs.ts
  export interface ChangeCandidates { readonly deleted: readonly GitItem[]; readonly added: readonly GitItem[]; readonly unseen: number }
  export const MAX_PAIR_DELETED = 256;
  export const MAX_PAIR_ADDED = 1024;
  export function changeCandidates(items: readonly GitItem[], unseen: number): ChangeCandidates | undefined; // undefined: no deleted or no added
  export function withPairs(items: readonly GitItem[], pairs: readonly RenamePair[]): GitItem[]; // pure: paired items out, renamed items in, today's order
  export interface PairRun { readonly done: Promise<PairResult | undefined>; partial(): Promise<PairResult> }
  export function startChangePairing(
    c: ChangeCandidates,
    reads: { engine: Pick<EngineLike, 'readGitObject'>; fetch: FetchBatch; files: WorkspaceFiles; cache: FeatureCache; isDestroyed(version: number): boolean },
    cancelled: () => boolean,
    limits?: { deleted: number; added: number }, // default MAX_PAIR_DELETED, MAX_PAIR_ADDED
  ): PairRun;

  // git-scm-rules.ts
  export type OpenPlan = { kind: 'diff'; left: string | undefined; leftPath: string; right: 'workspace' | 'empty'; title: string } | { kind: 'file' };
  export function originalOf(item: GitItem | undefined): { oid: string; plainRel: string } | undefined;
  // StatusView: + pairSkipped?: 'cap' | 'unreadable'; StatusNotices shows each reason once per session
  export const PAIR_NOTICE: Record<'cap' | 'unreadable', string>;

  // git-scm.ts: GitScm + renamedFrom(plainRel: string): string | undefined  (the old path of the renamed item at plainRel)
  // history-rules.ts: HistoryHeader file variant + renamedTo?: string
  // ext-protocol git.ts: GitSummary + renamed: number
  ```
  - `changeCandidates`는 **호스트 상태 순서**의 항목을 받는다. `decryptEntries`가 지금 묶음과 평문 경로로 정렬하기 전의 순서(`ordered`)로 항목을 따로 돌려주고, 그것을 넘긴다. 평문 순으로 정렬한 `items()`로 후보를 만들면 읽는 순서가 평문을 따른다(설계 5.3). `deleted`는 `changed` `deleted`(HEAD blob이 있는 것), `added`는 `untracked`와 `changed` `added`다. `unseen`은 이름을 풀지 못했거나 평문 경로가 겹친 항목 가운데 `changed`의 `deleted`·`added`와 `untracked`의 수다(`decryptEntries`가 종류별로 센다). 상태가 `truncated`이면 부르지 않는다. `withPairs`는 보이는 목록을 지금의 정렬(`decryptEntries`의 비교 함수)로 다시 정렬한다.
  - `startChangePairing`은 지운 쪽을 앞에서 `limits.deleted`개, 새 쪽을 앞에서 `limits.added`개만 읽고, 넘으면 `capped: true`다. 읽기 결과가 `excluded`인 후보는 입력에서 뺀다(화면을 온전하지 않게 만들지 않는다). `partial()`은 그때까지 특징이 나온 후보로(나머지는 `unread`) 짓는다.

- [x] **Step 1: 실패하는 시험.** 가짜 엔진과 가짜 호스트는 M4 `git-model.test.ts`의 것을 넓힌다(작업 공간 파일은 메모리 표, `statWorkspaceFile`은 그 크기와 정해 둔 수정 시각).
  - `change-pairs.test.ts`:
    - `candidates are deleted with a head and untracked or added files, in state order`
    - `undecryptable deleted or untracked entries are unseen, modified ones are not`
    - `withPairs replaces both items with one renamed change sorted like today`
    - `reads past the caps are capped`(상한을 3·3으로 낮춘 옵션)
  - `git-model.test.ts`:
    - `an editor rename shows one renamed change`: HEAD의 `a.txt`를 지우고 같은 내용의 `b.txt`가 추적 안 함이면 목록에 `changes` 묶음 한 항목(`plainRel: 'b.txt'`, `change: 'renamed'`, `renamedFrom.plainRel: 'a.txt'`), `summary()`가 `changes: 1, untracked: 0, renamed: 1`.
    - `the old blob decrypts only at the old path`: `object(head, 'a.txt')`는 글, `object(head, 'b.txt')`는 `gone`이고 엔진을 부르지 않는다. `names(head, 'a.txt')` 참, `names(head, 'b.txt')` 거짓.
    - `prune keeps the old-path text`: 다음 상태에도 짝이면 (head, `a.txt`) 캐시가 남고, 짝이 풀리면 지운 항목의 (head, `a.txt`)로 남는다.
    - `pairing reads call readGitObject with each entry's own path`
    - `pairing reads go in state order, not name order`: 암호화된 경로 순서가 평문 이름 순서와 다른 상태에서, 호스트가 받은 ID 순서가 상태 순서.
    - `a similarity pair waits while another candidate is unread`: 엔진이 다른 지운 항목에 `missing-key`를 주는 동안 비슷함 쌍은 두 항목이고 한 쌍뿐인 같은 평문 쌍은 짝. 열린 보기가 없어도(`waiting`이 빔) 키가 온 뒤 `keysChanged([])`가 다시 짝지어 비슷함 쌍도 짝.
    - `a key that arrives during the pairing read still pairs again`: 짝짓기 읽기가 진행 중일 때 `keysChanged([])`가 오고 그 결과가 `waitingKeys`이면, 다른 `keysChanged` 없이 다시 짝지어 비슷함 쌍도 짝.
    - `a folder rename past the read cap pairs only one-to-one content`: 지운 쪽 상한을 2로 낮추고 같은 내용 지운 파일 셋·새 파일 셋이면 짝 없음, 내용이 모두 다른 셋이면 읽은 둘만 짝. `status().pairSkipped === 'cap'`.
    - `editing a pair below 50% unpairs it on the next state, and above 50% keeps it`
    - `rapid states keep the pair on every shown frame`: 짝이 된 뒤 같은 파일을 고친(50% 이상) 상태 셋을 연달아 주면, `onChange`마다 본 목록이 모두 짝 한 항목이다. 바뀐 파일만 다시 읽는다(작업 공간 읽기 수 3).
    - `a late result for an old seq is dropped`: 상태 1의 계산이 끝나기 전에 상태 2가 오면 상태 1의 짝은 보이지 않는다.
    - `past the wait cap the state shows one-to-one identical pairs first`: 비슷함 쌍의 작업 공간 읽기를 대기 상한보다 늦게 끝내면, 먼저 같은 평문 짝만 있는 목록이 보이고 끝나면 비슷함 짝이 더해진다. 그 사이 `summary()`는 보이는 목록의 수다.
    - `a truncated state has no pairs`
    - `the pair notice reason is reported, not for waiting keys`
    - `clear during pairing shows nothing from the old session`: 읽기 중 `clear()` 뒤 늦게 온 답으로 목록과 캐시가 바뀌지 않는다.
  - `session.test.ts`: `stop clears the feature cache after both models`(짝짓기 중 `stop` 뒤 캐시가 비고 늦은 답이 넣지 않음), `NO_GIT_SUMMARY`에 `renamed: 0`.
  - `git-scm-rules.test.ts`:
    - `open plan, quick diff original and history target of a renamed item use the old path`: `openPlan`이 `{ left: head, leftPath: 'a.txt', right: 'workspace', title: 'b.txt (HEAD a.txt ↔ 작업 공간)' }`, `originalOf`가 `{ oid: head, plainRel: 'a.txt' }`, `tooltipOf`가 `이름 바꿈: a.txt → b.txt (비슷함 87%)`, `contextValueOf`가 `sbuild.change`. 고친 파일의 `openPlan.leftPath`와 `originalOf.plainRel`은 그 파일 경로(지금과 같음).
    - `the pair notice shows once per reason per session`
  - `history-rules.test.ts`: `a file history opened from a renamed path names both paths`(`headerLabel({ kind: 'file', plainRel: 'a.txt', renamedTo: 'b.txt' })`가 `파일 기록: a.txt (지금 b.txt)`).
- [x] **Step 2: 실패 확인.** `pnpm --filter sbuild-workspace test test/change-pairs.test.ts test/git-model.test.ts test/git-scm-rules.test.ts test/history-rules.test.ts test/session.test.ts` → FAIL.
- [x] **Step 3: 구현.**
  - `GitModel.apply`: 상태를 풀고 후보가 없으면 지금처럼 바로 보인다. 후보가 있으면 `startChangePairing`을 시작하고, `done`과 대기 상한 가운데 먼저 오는 것으로 목록을 한 번에 바꾼다(상한이 먼저면 `partial()`로 보이고 `done`에서 다시 바꾼다). 그동안은 앞 상태의 목록이 보인다. 결과를 쓸 때 그 상태의 `seq`가 마지막이 아니거나 세대가 바뀌었으면 버린다. 키 판의 변화는 세대 번호(`keysChanged`마다 1씩 오른다)로 센다. 짝짓기를 시작하기 **전에** 그 번호를 적는다. 결과의 `waitingKeys`가 참이면, 그동안 번호가 올랐으면 바로, 아니면 다음 `keysChanged`에서 그 상태로 다시 짝짓는다. 지금의 `waiting`·`destroyed`와는 상관없다(짝짓기는 `object()`를 거치지 않아 `waiting`에 들지 않는다). 다시 짝지은 결과도 `waitingKeys`이면 같은 규칙을 되풀이한다. 그 상태의 후보(상태 순서)를 들고 있다가 쓴다. 짝짓기 읽기가 빠진 키를 엔진에 알리고, 다음 핑이 그 키를 가져오는 것이 짝짓기가 끝나기 전일 수 있기 때문이다.
  - 관문: `names`는 짝이 아닌 항목에 지금 판정 그대로, 짝 항목에는 옛 경로 색인(`byOldPlain`)으로 `renamedFrom.head`만. `prune`은 (head, 옛 경로)를 남긴다.
  - `git-scm.ts`: quick diff는 `docUri(original.plainRel, original.oid)`, 열기는 `docUri(plan.leftPath, plan.left)`, `refreshDocuments`의 상태 쪽 판정은 `docSource(target) === 'history' || (target.oid !== undefined && m?.names(target.oid, target.plainRel) === true)`. `stopSession`이 모델을 먼저 떼므로 모델 없이 불려도 던지지 않아야, 열린 문서가 "다시 열어야 합니다"로 바뀐다. 쓰이지 않게 된 `itemNames`는 시험과 함께 지운다. `StatusNotices`에 `pairSkipped`를 넘긴다.
  - `showFile`: 대상 경로에 `scm.renamedFrom`이 있으면 옛 경로의 기록을 `{ kind: 'file', plainRel: 옛, renamedTo: 새 }` 머리줄로 연다.
  - `session.ts`: `startSession`이 `FeatureCache` 하나를 만들어 `GitModel`에 넘긴다(Task 5가 `HistoryModel`에도 넘긴다). `stopSession`은 두 모델을 `clear()`해 진행 중인 짝짓기를 끊은 뒤 캐시를 비운다. `NO_GIT_HOST`에 `statWorkspaceFile: async () => undefined`.
  - `extension.ts`: `gitHost()`의 `statWorkspaceFile`은 `vscode.workspace.fs.stat`으로 `type`에 `File`이 있고 `SymbolicLink`가 없을 때만 `{ size, mtimeMs: mtime }`.
  - 문서: `docs/extension.md`의 "컨테이너 창: 소스 제어와 비교"(이름 바꿈 항목, 열기, quick diff, 메뉴, "이 파일의 기록", 상한과 알림)와 "호스트 git"의 `--no-renames` 줄(설계 5.10). `AGENTS.md` "지켜야 할 규칙"에 설계 5.10의 줄.
- [x] **Step 4: 통과 확인.** Step 2 명령, `pnpm --filter sbuild-workspace test`, `pnpm typecheck`, `pnpm --filter sbuild-workspace build` → PASS.
- [x] **Step 5: 커밋.** `feat(ext-workspace): M10 Task 4 변경 목록의 이름 바꿈 짝`.

### Task 5: 기록의 짝 (`sbuild-workspace`)

근거: 설계 5.4, 5.5, 5.10(해당 줄).

**Files:**
- Modify: `packages/ext-workspace/src/history-model.ts`, `test/history-model.test.ts`, `src/history-view.ts`, `src/history-rules.ts`(`treeItemId`의 순번 자리를 `number | string`으로 넓히되 `<숫자>.<숫자>`만 받음), `test/history-rules.test.ts`, `src/session.ts`(캐시를 `HistoryModel`에), `packages/ext-protocol/src/history.ts`(`HistorySummary.renamed`), `packages/ext-protocol/test/history.test.ts`(본보기에 `renamed: 0`), `packages/ext-ui/src/dev-queue.ts`(`readHistorySummary`가 `renamed`를 개수로 읽음, 아니면 거부), `packages/ext-ui/test/dev-queue.test.ts`(요약 본보기), `docs/extension.md`, `packages/ext-workspace/package.json`(판)

**Interfaces:**
- Consumes: Task 2 `pairRenames`, `RenamePair`, `PairSkip`, `PairResult.waitingKeys`. Task 3 `FeatureCache`, `readBlobFeatures`, `FetchBatch`. Task 4의 세션 `FeatureCache`(`session.ts`), `PAIR_NOTICE`.
- Produces:

  ```ts
  // history-model.ts
  export type HistoryFileStatus = ChangeStatus | 'R';
  // HistoryFile: status: HistoryFileStatus; oldPlainRel?: string; percent?: number  (R: plainRel is the new path)
  // HistoryChanges and compare(): + unseen: number  (D and A entries whose name did not decrypt or repeated)
  export const MAX_HISTORY_PAIR_SIDE = 128;
  export const HISTORY_PAIR_WAIT_MS = 1000;
  export interface HistoryPairing { readonly files: readonly HistoryFile[]; readonly renamed: number; readonly skipped?: PairSkip; readonly waitingKeys: boolean }
  // HistoryModel
  constructor(engine: HistoryModelEngine, host: HistoryHost, onChange: () => void, features: FeatureCache);
  pairFiles(files: readonly HistoryFile[], unseen: number, cancelled: () => boolean, limit?: number /* MAX_HISTORY_PAIR_SIDE */): { since: number; done: Promise<HistoryPairing | undefined>; partial(): Promise<HistoryPairing> }; // since: keysGeneration() taken before any read
  // ext-protocol history.ts: HistorySummary + renamed: number
  // history-rules.ts: historySummary(view + renamed, blame); treeItemId(generation, 'f', scope, `${rev}.${file}`)
  export const STALE_LIST_NOTICE = 'SchrodingerBuild: 목록이 바뀌었습니다. 다시 고르세요.';
  ```
  - `pairFiles`의 후보는 `D`(옛 blob, 그 경로)와 `A`(새 blob, 그 경로)이고, 결과 순서로 각 `MAX_HISTORY_PAIR_SIDE`개까지 읽는다. 읽기는 모델의 `#pump`를 `FetchBatch`로 감싸 쓴다(따로 줄을 만들지 않는다). `R`은 `D`의 자리에 넣고 `A`를 뺀다. 기록 표의 짝은 지금처럼 blob마다 자기 경로다. `excluded`(호스트의 `too-large`)인 후보는 입력에서 뺀다.

- [x] **Step 1: 실패하는 시험.**
  - `history-model.test.ts`:
    - `a commit's delete and add with the same plaintext become one R file`: `{ plainRel: 'b.txt', status: 'R', oldPlainRel: 'a.txt', oldId, newId, percent: 100 }`, `renamed: 1`.
    - `R sides decrypt only at their own paths`: `object(oldId, 'a.txt')`와 `object(newId, 'b.txt')`는 글, `object(oldId, 'b.txt')`는 `gone`.
    - `pairing reads call readGitObject with each blob's own path, in result order`
    - `pairing reads share the model's read line`: 사용자 `object()` 읽기와 짝짓기 읽기가 동시에 있어도 호스트 호출은 한 번에 하나.
    - `a truncated or path-filtered result makes no pairs`
    - `unseen D or A entries keep similarity pairs out`
    - `reads past MAX_HISTORY_PAIR_SIDE are capped`(옵션으로 상한을 낮춘다)
    - `an old version waiting for keys pairs identical content only, and all after keysChanged`(`waitingKeys` 참, 키가 온 뒤 같은 파일로 다시 부르면 비슷함 짝까지)
    - `pairFiles reports the key generation from before its reads`: 읽기 도중 `keysChanged`가 오면 `whenKeysChange(run.since)`가 바로 풀린다.
    - `a second expand returns the paired list`(뷰 규칙으로 뺀 캐시 함수: 짝지은 목록만 남는다)
    - `clear during pairing returns undefined and caches nothing`
  - `history-rules.test.ts`:
    - `an R file shows its old path and similarity`: 설명 `R ← a.txt`, 툴팁 `이름 바꿈: a.txt → b.txt (비슷함 100%)`, 비교 탭 제목 `b.txt (1234abcd a.txt ↔ 5678ef01)`.
    - `diff sides of an R file put the old path on the left`(`sides`를 규칙 함수로 빼서 시험한다)
    - `a stale list revision is refused`: 판 번호 판정 함수가 지난 `rev`의 노드와 인자를 거부하고 `rev` 없음은 받는다. 목록이 바뀌는 모든 경우(짝이 들어옴, 빠짐, 다른 짝으로 바뀜)에 `rev`가 오르고, 같은 목록이면 오르지 않는다.
    - `the commit view counts a pair as one file`
    - `the history summary counts renamed files`
  - `ext-protocol` `history.test.ts`: `HistorySummary`의 `renamed`가 개수(`HistorySummaryLeavesAreCodes` 그대로).
  - `dev-queue.test.ts`: `readHistorySummary`가 `renamed`를 읽고, 개수가 아니거나 없으면 거부.
- [x] **Step 2: 실패 확인.** `pnpm --filter sbuild-workspace test test/history-model.test.ts test/history-rules.test.ts`, `pnpm --filter @sbuild/ext-protocol test`, `pnpm --filter sbuild-ui test test/dev-queue.test.ts` → FAIL.
- [x] **Step 3: 구현.**
  - `history-view.ts`: 커밋을 펼치거나(`loadChanges`) 비교를 열면 `pairFiles`를 시작해 `HISTORY_PAIR_WAIT_MS`까지 기다린 뒤, 짝지은 목록(넘으면 `partial()`)을 `v.changes`나 `v.compare`에 넣고 나서 그린다. 짝짓기 전의 목록을 캐시하지 않는다(다시 펼치면 짝 없는 목록이 나온다). `done`이 목록을 바꾸면 그 결과의 `rev`를 올리고 트리를 새로 고친다. 목록이 같으면 `rev`를 올리지 않는다. `waitingKeys`가 참이면 그 짝짓기의 `since`(읽기 전에 적은 `keysGeneration()`)로 `m.whenKeysChange(since)`를 기다린다. 그래야 짝짓기 도중에 온 키도 놓치지 않는다(`blame-run.ts`의 `#read`·`#waitForKeys`와 같은 길). 깨면 `pairFiles`를 다시 부르고(새 `since`), 그 목록을 `v.changes`나 `v.compare`에 넣고, 목록이 바뀌었으면 `rev`를 올려 다시 그린다. 결과가 여전히 `waitingKeys`이면 되풀이한다. 파일 노드(`Node`)와 클릭 명령 인자에 `rev`를 넣고, `fileArg`는 노드든 인자든 지난 `rev`를 `STALE_LIST_NOTICE`로 거부한다. `sides`의 왼쪽은 `oldPlainRel ?? plainRel`. `openCommit`은 짝짓기가 끝난 뒤의 목록으로 열고 100개 상한도 그 수로 센다. 건너뜀 알림은 그 화면을 열 때 한 번. 보기가 바뀌거나 세션이 끝나면 기다리던 다시 짝짓기는 버린다.
  - `session.ts`: Task 4의 세션 `FeatureCache`를 `HistoryModel`에 넘긴다.
  - 문서: `docs/extension.md` "기록 보기와 비교"에 R 항목(설계 5.10).
- [x] **Step 4: 통과 확인.** Step 2 명령, `pnpm --filter sbuild-workspace test`, `pnpm --filter sbuild-ui test`, `pnpm typecheck`, `pnpm --filter sbuild-workspace build` → PASS.
- [x] **Step 5: 커밋.** `feat(ext-workspace): M10 Task 5 기록의 이름 바꿈 짝`.

### Task 6: 실측 하네스

근거: 설계 7.2, 6장 "하네스"·"이미 있는 실측 큐". M4·M9 하네스(`dev-queue.ts`, `dev-harness.ts`, `m3b.mjs`)를 넓힌다. 컨테이너 쪽 상태는 `WS.gitSummary`와 `WS.historySummary`의 개수로만 본다.

**Files:**
- Modify: `packages/ext-ui/src/dev-queue.ts`, `src/dev-harness.ts`, `test/dev-queue.test.ts`, `scripts/e2e/m9/queue-03-a-h6-destroyed-h7.json`, `scripts/e2e/README.md`("M10 이름 바꿈 실측")
- Create: `scripts/e2e/m10/queue-*.json`, `scripts/e2e/fixtures/m10/`

**Interfaces:**

| 단계 | 바뀌는 것 | 로그에 남는 것 |
|---|---|---|
| `gitSummary` | `expect`에 `renamed`(`GIT_SUMMARY_FIELDS`에 더한다) | 개수 |
| `history` | `expect`에 `renamed`(`readHistorySummary`는 Task 5가 이미 읽는다) | 개수 |
| `gitOpen` | 선택 `docPath`: 왼쪽 문서의 경로가 `/<docPath>`여야 한다(없으면 지금처럼 `path`) | `uriMatches`, `contentMatches` |
| `historyOpen` | 선택 `oldPath`(`openChange`만): 왼쪽이 `/<oldPath>`의 `sbuild-git` 문서여야 한다 | `opened`, `contentMatches`, `oldPathMatches` |
| `gitQuickDiff {path, docPath, sha256, timeoutMs}`(새) | 작업 공간 파일 `path`를 편집기에 열고, `vscode.workspace.textDocuments`에 `/<docPath>`의 `sbuild-git` 문서가 생길 때까지 기다려 그 글의 SHA-256을 견준다. Task 1 S2에서 두 편집기 모두 고친 파일의 원본 문서가 0.5–0.8초 안에 보였다 | `opened`, `contentMatches` |
| `writeFileBytes {path, base64}`(새) | 작업 공간에 바이트로 쓴다(바이너리 R4). 크기 상한 1 MiB | `bytes`, `sha256`(쓴 바이트의 해시, 평문 아님) |

- 예제(`fixtures/m10/`): R1용 `docs/guide.md`(여러 줄), R2용 `src/engine.txt`(100줄, 큐가 60줄을 남긴 판과 30줄을 남긴 판을 `writeFile`로 쓴다), R3용 `src/small.txt`, R4용 `assets/logo.bin`(NUL이 든 4 KiB), R5용 `pkg/a/__init__.py`·`pkg/b/__init__.py`(빈 파일)와 `pkg/a/mod.py`·`pkg/b/mod.py`(내용 다름), R8용 커밋에서 바꿀 `lib/util.txt`. R6(b)의 65쌍은 큐가 `writeFile`로 만든다(이름 `r6b/n<k>.txt` → `r6b/m<k>.txt`, 줄 단위로 60–70%를 남김). 이름이 같은 66번째 쌍은 `r6b/a/same.txt` → `r6b/b/same.txt`이고 90%를 남긴다. 2단계가 그 쌍을 빼도 남은 수가 65 × 65라 3단계 상한을 넘는다. 기대 해시는 템플릿에 적는다. 기대 해시를 적는 파일에는 canary를 넣지 않는다(M4와 같다).
- 이미 있는 큐: `scripts/e2e/m9/queue-03-a-h6-destroyed-h7.json`의 `renameFile`(`old-name.txt` → `new-name.txt`, 내용 그대로) 뒤 `gitSummary` 기대를 `changes: 1, untracked: 0, renamed: 1`로 고친다(짝이 된다). M4·M7 큐의 지움과 추가는 짝이 되지 않는 것을 확인했다: `queue-01-a-e1-e2.json`의 `src/old.txt`("old file\n")와 `src/new.txt`("new file\n")는 한 줄이 달라 공통 바이트 0이다. 나머지 큐도 지움과 새 파일이 한 상태에 함께 있는지 Step 1의 시험으로 훑는다.

**[Task 6 구현]** 위 표와 다른 점(PR #251, 근거는 `scripts/e2e/README.md` "M10 이름 바꿈 실측"):
- `WS.gitSummary`에 `pairNotices`(이번 세션에 띄운 이름 바꿈 알림 수)를 더했다(작업 공간 확장 0.3.39). 알림은 컨테이너 쪽 확장이 띄워 하네스가 볼 수 없다. 알림은 까닭마다 세션에 한 번이라, R6 (a)와 (b)는 세션을 나눴다.
- `gitSummary`에 `holdMs`와 `newer`를 더했다. `holdMs`: 맞은 뒤 그만큼 0.25초마다 읽어 모두 맞아야 한다(R2의 "줄지 않음", R7). `newer`: 앞 단계가 읽은 것보다 새 상태를 본 뒤에 끝난다(개수가 바뀌지 않는 R2의 저장).
- `gitOpen`에 `unpairedOk`: R6 (a)의 표본이 읽기 상한 밖이면 작업 공간 파일로 열리고 `paired: false`다. 상한 안의 지운 파일은 암호화된 경로 순이라 큐가 고를 수 없다.
- `historyOpen`은 `expectSha256` 없이도 쓴다(R9의 첫 열기는 커밋의 목록을 읽게 할 뿐이다). `path`로 찾을 때 `oldPath`가 있으면 오른쪽이 `path`인 항목을 찾는다.
- R6 (b)는 새 파일을 `r6c/m<k>.txt`와 `r6c/b/same.txt`에 먼저 쓰고 `r6b`를 한 번에 지운다(위 예제 설명의 `r6b/m<k>` 대신). 중간 상태의 짝이 끼지 않게 하려는 것이다.
- 드라이버가 `historyEndWatch`의 사건 기록이 `expectOpen`에 닿았는지 본다(`scripts/e2e/m3b-log.mjs`, R10과 M9 H11). 닿지 않으면 종료 코드 3이다.

- [x] **Step 1: 실패하는 시험** (`dev-queue.test.ts`): 바뀐 단계와 새 단계의 구문 분석(`docPath`·`oldPath`는 `isSafeRelPath`, `base64`는 1 MiB 이하), `gitSummary`·`history`의 `renamed` 기대와 맞춤 판정, `scripts/e2e/m10/`의 모든 템플릿이 파서를 통과.
- [x] **Step 2: 실패 확인.** `pnpm --filter sbuild-ui test test/dev-queue.test.ts` → FAIL.
- [x] **Step 3: 구현.** 큐 템플릿은 Task 7의 R1–R12 창 순서대로 만든다.
- [x] **Step 4: 통과 확인.** `pnpm --filter sbuild-ui test`, `node --test scripts/e2e/m3b.test.mjs`, `pnpm --filter sbuild-ui package:dev`, `pnpm --filter sbuild-ui package`, `node scripts/check-dev-hooks.mjs` → PASS.
- [x] **Step 5: 커밋.** `feat(e2e): M10 Task 6 이름 바꿈 실측 하네스`.

### Task 7: 실측 R1–R12, 보고서, 문서 마무리

근거: 설계 7.2, 5.10.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m10-e2e.md`
- Modify: `docs/operations/plaintext-locations.md`(R11), `README.md`·`README.ko.md` 로드맵 표와 그림("Rename pairing by content in the container window's change list and history | M10"), 로드맵 W10 순서 4(끝난 날), 설계(상태 줄, `**[M10 구현]**`)

준비: 서버 `onprem.mjs up`, `m3b.mjs bare --name m10` → `clone-from --name a --from m10`. 편집기는 Cursor와 VS Code(1.144 이상)를 격리 프로필로, 한 번에 하나만.

| | 큐와 드라이버 | 통과 기준(설계 7.2) |
|---|---|---|
| R1 | `renameFile`(`docs/guide.md` → `docs/manual.md`) | `gitSummary` `changes: 1, untracked: 0, renamed: 1`. `gitOpen`(`path: docs/manual.md`, `docPath: docs/guide.md`)의 해시가 옛 HEAD 평문. `gitQuickDiff`의 해시가 옛 HEAD 평문. `history`(`sbuild.history.file`, `path: docs/manual.md`)의 `commits`가 옛 파일의 커밋 수 |
| R2 | 이름을 바꾸고 60줄 판을 쓴 뒤 `writeFile`를 몇 번 되풀이, 그다음 30줄 판 | 되풀이하는 동안 `gitSummary`를 여러 번 읽어 `renamed`가 1에서 줄지 않음. 30줄 판 뒤 `renamed: 0`, 지움과 추적 안 함 두 항목 |
| R3 | 처음부터 50% 미만, 또는 크기 절반 미만 | `renamed: 0`, 두 항목 |
| R4 | `writeFileBytes`로 같은 바이트 / 1바이트 다름 | 같으면 짝, 다르면 두 항목 |
| R5 | `renameFile`(`pkg` → `pkg2`, 폴더) | `renamed`가 파일 수(4)와 같고, `gitOpen`(`docPath`)으로 짝마다 옛 경로가 같은 폴더 이름의 파일 |
| R6 | (a) 상한을 넘는 지운 파일(작은 파일 300개를 지우고 새 이름으로 같은 내용을 쓴다). (b) 이름이 모두 다르고 60–70% 고친 이름 바꿈 65쌍(1·2단계 뒤에도 65 × 65 = 4225 > 4096)에, 66번째로 이름이 같고 2단계 문턱(Task 1이 정한 값) 넘게 비슷한 쌍 하나 | (a) `renamed`가 내용이 하나씩인 파일 수 이하이고 엉뚱한 짝이 없다(`gitOpen` 표본). (b) `renamed: 1`(이름이 같은 쌍만). 각각 알림 한 번(`notifications` 로그). `secretScan`으로 `sbuild-ui` 로그에 경로 0건 |
| R7 | `hostGit mv` | 새 경로가 짝으로 보이지 않고 지금처럼 다룬다(`renamed: 0`) |
| R8 | 이름을 바꾸며 고친 커밋(`hostGit commit`) | `history`(`sbuild.history.show`)에서 그 커밋을 펼쳐 `renamed: 1`, `historyOpen`(`path`, `oldPath`)의 양쪽 해시. 그 커밋을 사이에 둔 `sbuild.history.compare`도 `renamed: 1`. `historyOpenCommit`의 비교 수에 짝이 하나로 든다. 50% 미만은 두 항목 |
| R9 | `onprem.mjs admin rotate` → `sbuild.rekey` 뒤, 옛 판 커밋의 이름 바꿈 | 키가 온 뒤(다음 핑) `renamed: 1` |
| R10 | 짝 비교를 연 채 `historyEndWatch` → `stopEditing`, 다시 시작 | 열린 짝 비교가 "다시 열어야 합니다"로 바뀌고, 다음 세션에서 `renamed: 1` |
| R11 | R1–R9 뒤 편집기를 닫았다 다시 띄워 `secretScan`(파일 내용, 옛 경로, 새 경로의 canary) | 받아들인 곳 밖에서 0건 |
| R12 | `m3b.mjs worktree`의 클론 | R1과 R8이 통과 |

- [x] **Step 1: R1–R12를 Cursor로 잰다.** 기준을 못 넘으면 고친 PR을 먼저 병합하고 다시 잰다. 설계 5.9에 걸리면 멈추고 요청자에게 선택지를 들고 묻는다.
- [x] **Step 2: 같은 큐를 VS Code로 잰다.**
- [x] **Step 3: 보고서와 문서.** 보고서(환경, 항목마다 결과, 편차, 정리 결과), `plaintext-locations.md`, README 둘, 로드맵, 설계의 상태와 `**[M10 구현]**`. 측정한 날 보고서를 push한다.
- [x] **Step 4: 정리.** `m3b.mjs cleanup`, `onprem.mjs down`, `%TEMP%\sbuild-e2e`, 측정 프로젝트의 볼륨만. gpg 프로세스는 CLAUDE.md대로. 메모리를 회수하고, 돌고 있는 WSL 배포판이 있으면 요청자에게 알린다.
- [x] **Step 5: 커밋.** `docs(report): M10 이름 바꿈 짝짓기 실측 R1–R12`.

**[Task 7 구현]** 2026-12-17에 쟀다(`docs/superpowers/reports/2026-12-17-m10-e2e.md`). 첫 Cursor 회차가 R10의 다시 연 세션에서 첫 git 상태 전에 기록을 열어 멈췄고, #251에서 큐를 고친 뒤(`cf70338`) 두 편집기를 큐 01부터 쟀다. 서버는 회차마다 새로 띄웠고, R6의 알림은 `pairNotices`로 셌다.
