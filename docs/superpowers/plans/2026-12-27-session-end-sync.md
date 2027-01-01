# 세션 끝 동기화 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 세션이 어떻게 끝나든 저장한 파일은 클론에 있거나, 임시본으로 다음 시작 때 되살아나거나, 남지 못했다고 수로 알린다.

**Architecture:**
- **`sync`:** 못 쓴 것을 찾는 세기(`unwritten()`)를 더하고, 마지막 동기화(`flushWorkspace()`)는 세기가 찾은 것만 쓴다. 엔진을 멈춘 뒤 무시 파일을 보관소에 맞추는 `sealIgnored()`를 더한다. 밀린 작업은 묶어 보낸다. `DraftStore`는 저장된 파일을 바이트로 봉인하고 되살린다.
- **`sbuild-workspace`:** `WS.stop`이 13초짜리 끝 단계(편집기 → 마지막 동기화 → 보관소와 못 쓴 파일 → 키 삭제)를 한다. 보낼 곳의 신호로도 같은 단계가 한 번 돈다. 호스트가 답할 수 없는 길(핑 잠금, `deactivate`)은 동기화를 건너뛴다. `WS.flush`는 세션을 살려 둔 채 마저 쓴다.
- **`sbuild-ui`:** 사용자가 누른 끝내기는 30초 시간표 앞에서 `WS.flush`를 되풀이한다(`write-out.ts`). 수는 다음 로컬 창의 안내가 알린다.

**Tech Stack:** Node 22, TypeScript ESM, VS Code 확장 API, Vitest, pnpm. 새 npm 의존성은 없다.

**Spec:** `docs/superpowers/specs/2026-12-27-session-end-sync-design.md`(요청자 승인 2026-12-27, 10장 셋 모두 권장안). 아래의 절 번호는 이 설계의 것이다. 설계와 이 계획이 `master`에 병합된 뒤 Task 1을 시작한다. 코드 이름은 `fix/draft-restore`, `fix/start-cancel`, `fix/host-git-waits`, `fix/cli-guards`가 병합된 `master`를 기준으로 썼으므로, Task 2부터는 이 넷도 병합된 뒤다.

| Task | 무엇 | 설계 | 작업 공간 확장 |
|---|---|---|---|
| 1 | 스파이크 S1–S4, 창 최소화 명령 | 8 | – |
| 2 | `sync`: 못 쓴 것 세기 | 5.1 | 0.3.52 |
| 3 | `sync`: `flushWorkspace`와 양보 | 5.1 | 0.3.53 |
| 4 | `sync`: 클론 쪽 규칙, 긴 작업, 끝의 동기화와 보관소 | 5.1, 5.2 | 0.3.54 |
| 5 | `sync`: 밀린 저장과 삭제 묶기 | 5.4 | 0.3.55 |
| 6 | `sync`: 저장된 파일의 임시본 | 5.3 | 0.3.56 |
| 7 | 13초 끝 단계 | 5.3 | 0.3.57 |
| 8 | 끝 안내의 수 | 5.5 | – |
| 9 | 끝내기 신호 | 5.4 | 0.3.58 |
| 10 | `WS.flush`와 마저 쓰기 단계 | 5.2 | 0.3.59 |
| 11 | 실측 하네스 | 8 | – |
| 12 | 실측 E1–E4, 보고서, 마무리 | 8 | – |

**순서:** 1 → 2 → 3 → 4 → 5는 차례로 한다(2–5는 같은 `engine.ts`). 6은 2 뒤에 3–5와 나란히 할 수 있다. 7은 4와 6 뒤, 8·9·10은 7 뒤에 나란히 할 수 있다(같은 파일을 고치므로 먼저 병합된 것을 받아 맞춘다). 11은 8·9·10 뒤다. S1이 거짓이면 8과 10 뒤이고, `signal` 수와 E3의 신호 부분을 뺀다. 12는 모두의 뒤다. 판 번호는 이 순서일 때의 값이다. 병합할 때 비어 있는 다음 번호를 쓴다(`check-ws-bump`가 겹친 번호를 막는다).

## 계획에서 정한 값

설계가 비워 둔 것과, 코드를 읽고 달리 정한 것이다. 달라지는 것은 **굵게** 적었고, 그 작업의 PR이 해당 설계의 절에 `**[구현]**` 문단으로 옮긴다. 모두 **[설계자 판단]**이다. **(요청자 확인)** 여섯은 요청자 결정이 붙은 절(5.2–5.4)의 글과 달라 따로 물었고, 2026-12-27에 요청자가 모두 이 계획대로 하기로 했다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| **세션이 이어지는 동안의 시한** | `WS.flush`가 부른 동기화는 5초가 되면 답만 하고, 나가 있는 호스트 쓰기를 끊지 않는다. 5.1의 "그 시각에 쓰기를 끊는다"는 끝 단계(`last`)에만 쓴다 | `HostRepoWriter.abort()`는 되돌릴 수 없다. 끊으면 `편집 계속` 뒤에 아무것도 쓰지 못한다 |
| 양보하는 작업 | `!rescan`, `!gitignore`, `r:*`, `w:*`. `!exclusive:*`(합치기, 정착, 재암호화, 가져오기)는 아니다 | 감시가 놓친 것을 알릴 때는 `r:` 작업 하나가 클론 전체를 걷는다 |
| **세기가 쓰기를 이끈다** | `flushWorkspace`는 앞방향으로 작업 공간 전체를 걷지 않는다. 세기가 찾은 경로에만 `forwardSafe`를 부른다 | 앞방향 걷기는 파일마다 읽어 해시한다. 쓰고 나서 다시 세면 두 번이라, 파일이 많으면 바꾼 것이 없어도 12초 안에 다 세지 못한다 |
| **바뀌지 않은 파일은 읽지 않는다** | 앞방향이 기록과 같다고 읽어 확인한 파일은 읽기 전의 `lstat`(크기, mtime, ctime, inode)을 기록 옆에 둔다. ctime이 `STAMP_SETTLE_MS = 50`보다 오래된 때만 둔다. 세기는 이것이 같으면 읽지 않는다. 120초 재검사는 지금처럼 모두 읽는다 | 같은 이유. 같은 눈금 안의 쓰기는 50 ms가 거른다. 메모리 매핑으로 쓰는 프로그램은 ctime을 바꾸지 않을 수 있어, 마지막 재검사 뒤의 그런 쓰기는 놓친다(한계로 적는다) |
| **긴 작업을 끊는 방법 (요청자 확인)** | `WS.flush`는 되돌릴 수 없는 `interruptLong()` 대신 세대 번호를 올린다. 요청할 때 받은 번호와 다른 긴 작업만 끝난다. 뒤에 요청한 것은 돈다 | `편집 계속`에 푸는 명령이 따로 필요 없고, 그 명령의 답이 없어 막힌 채 남는 일도 없다 |
| **끊긴 가져오기 (요청자 확인)** | 5.2는 `편집 계속`에서 풀 수 있게 한다고 했지만, 가져오기는 막힘만 풀리고 이어 하지는 못한다. `편집 계속` 뒤에 그렇게 알린다(`importCut`) | 가져오기는 빈 작업 공간에서만 되고 한 번만 부른다(`importPending`) |
| **끝에 버리는 작업** | 5.1은 기다리던 단건 작업을 버리지 않는다. `last`만 양보하는 작업을 버리고 새로 받지 않는다 | `w:`의 경로는 세기가 먼저 본다. `r:`는 곧 사라질 작업 공간만 바꾼다. 클론의 `.gitignore`는 먼저 받는다(Task 4) |
| **답하지 않는 호스트** | `last`는 호스트 쓰기 하나가 `HOST_SILENT_MS = 2_000` 동안 답이 없으면 9초를 기다리지 않고 끝낸다. 9초는 그대로 바깥 한계다 | 최소화한 창의 답은 30–60초 뒤에 온다. 아낀 7초를 임시본에 쓴다. 3초로는 300개가 들지 모른다. 임시본이 쓰는 시간은 12초에서 편집기와 동기화가 쓴 시간을 뺀 것이다. 호스트가 조용하면 편집기가 없을 때 10초, 편집기가 5초를 다 썼을 때 5초다. 호스트가 답을 이어 주면 3초까지 줄지만, 그동안은 동기화가 클론에 쓴다. 들지 못한 것은 `lost`로 센다 |
| **무시 파일은 엔진을 멈춘 뒤에 보관한다** | `last`는 보관소를 갱신하지 않는다. `dispose()` 뒤 큐와 호스트 없이 세기가 찾은 무시 파일을 보관소에 맞추고 정리(`prune`)한다. 보관소가 받아야 하는데 담지 못한 것은 `lost`, 다 보지 못했으면 모름이다 | 답을 기다리는 쓰기 하나가 큐를 막으면 그 뒤의 `.env` 저장이 보관소에도, 임시본에도, 수에도 들지 않는다 |
| **호스트 없이 끝나는 길** | 핑 잠금과 `deactivate`(창 닫기, 다시 읽기)는 바로 `dispose()`하고 4초 안에 보관소와 못 쓴 파일을 쓴다. 잠금은 편집기를 먼저 쓴다(1.5초). `deactivate`는 편집기를 쓰지 않는다 | 창이 닫히면 답할 UI도 없고 편집기는 5초만 기다린다. 닫을 때 저장하지 않은 편집기는 hot exit가 되살리므로 임시본까지 쓰면 겹친다 |
| **보낸 글의 해시** | 답을 받지 못한 쓰기의 평문 해시를 `sent`로 임시본에 함께 둔다. 되살릴 때 기준처럼 본다 | 앞 판이 늦게 클론에 들어가면 클론이 기준과도 새 내용과도 달라, 호스트가 바꾸지 않은 파일이 사본이 된다 |
| **같은 작업 공간에서 다시 시작** | 첫 복호화 전에 임시본의 기준으로 엔진 기록을 채운다(`adoptBases`). 못 쓴 파일은 보통의 편집으로 나간다 | 새 엔진에는 기록이 없어 못 쓴 파일마다 충돌 사본이 생기고, 임시본이 같은 내용을 제자리에 또 쓴다 |
| **묶음에 삭제도 넣음 (요청자 확인)** | 밀린 `w:` 작업의 쓰기와 삭제, 빈 폴더 정리를 한 묶음으로 보낸다. 5.4는 "저장"만 적었다 | 지금은 삭제 하나가 명령 하나라, 최소화한 동안 수백 개를 지우거나 폴더 이름을 바꾸면 몇 시간치가 밀린다 |
| 묶음의 시간 한도 | 첫 쓰기가 `BATCH_RUN_WAIT_MS = 100`을 기다렸으면 64개가 차지 않아도 보낸다 | 무시 대상 이벤트 수만 개가 뒤에 있으면 저장 하나가 그 뒤까지 붙잡힌다 |
| **신호는 빈 폴더 (요청자 확인)** | 5.4의 `wx` 빈 파일 대신 빈 폴더를 `mkdir` 한 번으로 만든다. 이름은 `end-` + 32자 16진(128비트)이다. 앞말이 없으면 보낼 곳 항목 ID와 형식이 같다 | Windows에서 `open(…, 'wx')`는 그 자리의 끊긴 정션을 따라가 보낼 곳 밖에 파일을 만들었다(재서 확인). `mkdir`은 `EEXIST`였다 |
| **신호를 두는 때 (요청자 확인)** | 5.4의 "시간표를 시작할 때"가 아니라 `WS.stop`을 부르는 때 | 앞의 저장(2초)보다 먼저 두면 저장하는 중에 키가 지워진다 |
| **작업 공간 창의 알림 (요청자 확인)** | 두 번 이어 남은 파일의 이름을 작업 공간 확장이 자기 창에 10개까지 띄운다. 5.2는 "지금처럼"이다 | 지금의 알림은 문제가 생긴 때 한 번뿐이라, "작업 공간 알림을 확인하세요"를 볼 때는 이미 닫혔을 수 있다 |
| **`workspace_lost`의 끝** | 이제 작업 공간에 끝 단계를 부탁한다(M2 설계 3.5의 3단계와 다르다). 부탁하지 않는 이유는 `container_gone` 하나다 | 컨테이너가 살아 있으면 신호가 닿을 수 있다(G3) |
| **되살린 임시본을 바꾸는 때** | 되살렸지만 아직 클론에 쓰지 못한 레코드는, 끝에 새 레코드를 쓴 뒤 지운다. M2 설계 7장은 다음 시작에서만 지운다 | 그러지 않으면 쓰기를 거절하는 클론에서 세션마다 레코드가 는다 |
| 스파이크 S1–S4로 정한 것(Task 1, 2027-01-01) | Task 9를 한다. `WS.stop`에는 인자가 없고 `WS.saveDrafts`를 없앤다. `writeSaved`의 기본 동시 수는 8이고 1초에 약 170개가 든다. `NO_HOST_STEP.filesMs`는 3,900이다. E4의 50,000개에서는 `lost` 0만 본다 | `docs/superpowers/reports/2027-01-01-session-end-spikes.md` |
| 알릴 세션인지 | 창이 아니라 컨테이너로 정한다. 첫 `WS.start` 직전에 세션 기록에 `syncStarted`를 적는다 | 다시 연결한 창이 `WS.start` 전에 끝나도 작업 공간에는 앞 창이 못 쓴 파일이 있을 수 있다 |
| 못 남긴 수의 경고 | `lost`가 0보다 크거나 모름이면 편집 종료(`stopped`)의 안내도 경고로 띄운다 | G4 |
| 암호화할 수 없는 이름 | 못 쓴 수에 늘 넣는다. 사용자가 누른 끝내기는 `지금 끝내기`를 기다리고, 안내는 못 남긴 수에 넣는다 | G1, G4 |
| 시작이 끝나지 않은 세션 | 저장된 파일의 임시본을 만들지 않고 수는 모름이다 | 기록이 없어 작업 공간 전체가 새 파일로 보인다 |
| 마저 쓰기의 간격 | 다시 부르기 `WRITE_OUT_RETRY_MS = 1_000`. 줄지 않음: 안 수가 지금까지의 가장 작은 수보다 작지 않은 것이 `WRITE_OUT_STUCK_ROUNDS = 3`번 이어짐. 더 작은 수가 오면 풀린다. 상태 표시줄의 글은 같다 | 기다리는 동안 터미널의 빌드가 파일을 만들면 수가 오르내린다 |
| **E4의 기준** | 늘어난 시간이 0.5초 이하면 통과다. 설계는 "늘지 않는지"다 | 지금 판의 정상 종료도 회차마다 그보다 크게 다르다(1.3–3.0초, 2026-12-27 에이전트 호스트 막기 실측) |

## 실행과 협업

- **Claude**가 작업마다 구현하고(TDD) 스파이크와 실측을 한다. **Grok**은 PR마다 읽기 전용으로 교차 검토한다.
- **이름:** 가지는 `feat/se-t<N>-<slug>`, 커밋과 PR 제목은 작업 끝에 적은 것이다. 첫 커밋을 바로 올리고 draft PR을 연다. 작업의 마지막 단계는 시험 수를 PR에 적고, Grok 검토를 반영하고, ready로 바꾸는 것까지다.
- **병합:** CI 통과, Grok 검토 반영, Cursor 승인. Approval Agent가 `Risk: high`로 본 PR은 요청자의 허락을 받는다. Task 6(봉인 형식), 7(키를 지우는 순서), 9(시작 인자)가 그럴 만하다.
- **요청자에게 묻는 것:** 병합 허락, 그리고 Task 1의 멈춤 조건(S1, S3). 위 표의 **(요청자 확인)** 여섯은 답을 받았다.

## Global Constraints

- **시간표 30초:** `END_CLEANUP_BUDGET_MS`는 30,000 그대로다. 저장 2초, **끝 단계 13초**, 반영 기다림 2초, 편집기 닫기 3초, 컨테이너 10초, 토큰은 지금의 값.
- **끝 단계의 시각**(시작부터): 편집기 5초, 동기화 9초, 보관소와 못 쓴 파일 12초, 답 13초. 키는 어떤 길로든 12초까지 지운다.
- **마저 쓰기:** `WS.flush` 하나는 5초까지, 3초 안에 끝나면 아무것도 띄우지 않는다. 단추는 `지금 끝내기`와 `편집 계속`, 모달이 아니다.
- **임시본 한도:** 하나 10 MiB, 합계 50 MiB. 편집기와 저장된 파일이 한 합계를 나눠 쓴다. 봉인 형식의 판은 올리지 않는다.
- **묶음 한도:** 연산 64개, 32 MiB. 호스트의 답은 하나에 30초까지 걸린다(`REPO_APPLY_TIMEOUT_MS`).
- **바꾸지 않는 것:** 핑 간격과 한도, 생존 파일 기한, `runArgs`, `sbuild.ui.repo.apply`의 형식과 판단, 파일 형식 v1, 이름 암호화, `/repo`의 읽기 전용. 클론에 쓰는 길은 `RepoApplier` 하나다.
- **세는 도중의 시한은 모름이다.** 답에 수 필드가 없으면 모름이다(`left?`, `lost?`). 옛 판, 깨진 답, 시간 초과가 모두 이 갈래다.
- **UI로 가는 값은 수뿐이다.** `FlushResult`와 `StopResult`의 잎이 수인지 형식으로 고정한다(`HistorySummaryLeavesAreCodes`와 같은 방법). 신호의 이름은 로그, 알림, `globalState`에 쓰지 않는다. 알림의 글은 `noticeText`를 거친다.
- **문서는 이 표대로 그 PR이 고친다.** 작업의 Files에는 다시 적지 않는다.

| 문서 | 작업 |
|---|---|
| `README.md`, `README.ko.md` | 7(임시본이 남지 않는 경우), 10(그림의 끝내기) |
| `docs/extension.md` | 5("저장소 반영 명령", "알려진 한계"), 6("임시본"의 되살리기), 7("끝날 때의 처리 순서", "임시본"의 쓰는 때, "무시 파일 보관소", "기존 코드 가져오기"의 끝 항목, "알려진 한계"), 8("세션이 끝나는 경우와 안내 문구", 개발자 메모의 전역 상태), 9(최소화 항목), 10(편집 종료와 로그아웃 행, 단계, "알려진 한계") |
| M2 설계 | 6(7장의 형식과 되살리기), 7(3.5, 7장의 쓰는 때와 지우는 때, 7.1의 갱신), 10(3.5) |
| M7 설계 | 2(5.6의 세는 것), 5(5.7), 7(5.6의 4단계), 9(5.6) |
| `AGENTS.md` 편집 흐름 6 | 7, 10 |
| `docs/operations/plaintext-locations.md` | 9 |

## Review Focus

1. **`편집 계속` 뒤의 재암호화:** 재암호화가 도는 중에 끝내기를 눌렀다가 마음을 바꿨다. 사람은 다시 재암호화할 수 있기를 기대한다.
   - → Task 4 `a rekey asked for after the cut runs`, Task 10 `keep leaves the window able to rekey`
2. **몇 세션째 클론이 쓰기를 거절함:** 클론이 읽기 전용이거나 디스크가 찼다. 사람은 끝내고 시작할 때마다 임시본과 사본이 불어나지 않기를 기대한다.
   - → Task 7 `three sessions against a refusing clone keep one record and make no copy`
3. **다시 연결한 창이 시작하기 전에 세션이 끝남:** 만료됐거나 컨테이너가 사라졌다. 사람은 "남은 것 없음"이 아니라 확인하지 못했다는 말을 기대한다.
   - → Task 7 `without a completed start the files are unknown and none becomes a draft`, Task 8 `a reconnected window that ends before WS.start says unconfirmed`
4. **두 가지를 고르는 목록을 연 채 세션이 만료됨:** 뒤늦게 `편집 계속`을 눌러도 이미 시작한 끝내기가 되돌아가지 않기를 기대한다.
   - → Task 10 `a choice after supersede is ignored`
5. **최소화한 동안의 대량 삭제와 폴더 이름 바꿈:** 저장만 밀리는 것이 아니다. 사람은 다음 시작 때 옛 파일이 다시 보이지 않기를 기대한다.
   - → Task 5 `300 deletes and a renamed folder of 300 go in at most 20 calls`

## File Structure (새 파일)

| 파일 | 책임 | Task |
|---|---|---|
| `packages/sync/src/unwritten.ts` | 작업 공간과 기록만 읽어 못 쓴 것을 찾는, 멈췄다 이어지는 세기 | 2 |
| `packages/ext-protocol/src/end.ts` | `StopResult`, `FlushResult`, 시각, 신호 이름의 형식 | 7, 9, 10 |
| `packages/ext-workspace/src/end-step.ts` | 끝 단계. `vscode` 없음 | 7 |
| `packages/ext-ui/src/end-signal.ts` | 이름 뽑기, 신호 두기 | 9 |
| `packages/ext-ui/src/write-out.ts` | 마저 쓰기 단계의 상태. `vscode` 없음 | 10 |
| `scripts/e2e/m3b/queue-se-e1.json` … `queue-se-e4.json` | 실측 큐 | 11 |

---

### Task 1: 스파이크 S1–S4와 창 최소화 명령

근거: 설계 8장. S4는 계획이 더했다(호스트 없이 끝나는 길).

**Files:** (이 계획에서 앞말 없는 `src/…`, `test/…`, 파일 이름은 바로 앞에 적은 패키지의 것이다)
- Modify: `scripts/e2e/m3b/window-watch.ps1`, `scripts/e2e/m3b-window.mjs`, `scripts/e2e/m3b.mjs`, `scripts/e2e/README.md`, 이 계획의 "계획에서 정한 값"
- Create: `docs/superpowers/reports/<측정일>-session-end-spikes.md`
- Test: `scripts/e2e/m3b-window.test.mjs`

**Interfaces:**
- Produces: `node scripts/e2e/m3b.mjs minimize-window --profile <이름> [--after-mark <라벨>]`, `restore-window`(같은 인자). `window-watch.ps1`의 요청 `minimize <h>`(`ShowWindowAsync(h, 7)`).

- [ ] **Step 1: 실패하는 시험.**
  - `minimize sends the handle and parses the answer`, `an unknown handle is an error`
  - `minimize refuses a profile launched with --keep-behind`: 창 감시가 곧 되돌리므로 오류로 끝낸다.
  - `--after-mark waits for the label and fails at its limit`: `<프로필>.jsonl`에 그 `mark`가 생긴 뒤에만 최소화하고, 시한을 넘기면 0이 아닌 코드다.
- [ ] **Step 2: 실패를 본다.** `node --test scripts/e2e/m3b-window.test.mjs` → FAIL.
- [ ] **Step 3: 구현하고 통과를 본다.** 같은 명령 → PASS.
- [ ] **Step 4: S1, S2, S4를 두 편집기에서 잰다.** 제품 번들 밖의 버리는 작업 공간 확장(scratchpad, 따로 둔 `--ext-volume`)을 쓴다.
  - S1: 1초 타이머마다 시각과, 보낼 곳의 정한 이름이 `lstat`으로 보이는지를 tmpfs의 파일에 적는다. 최소화하고 10분을 두고, 6분째에 호스트에서 그 이름의 빈 폴더를 만든다.
  - S2: 제목 없는 문서의 수와 글자 수만 적는다.
  - S4: `deactivate()`가 10초 동안 100 ms마다 시각을 적는다. 창을 닫을 때와 다시 읽을 때 언제 끊기는지 `docker exec`로 읽는다.
- [ ] **Step 5: S3를 잰다.** 개발 컨테이너에서 편집기 없이 Node 스크립트로 `/drafts`에 4 KiB 파일 1,000개를 봉인해 쓴다(동시 1·8·32). 작업 공간의 파일 50,000개를 걸으며 `lstat`만 하는 시간과 읽어 해시까지 하는 시간도 잰다.
- [ ] **Step 6: 아래대로 정해 표에 적고, 보고서와 함께 커밋한다.** `docs(report): 세션 끝 Task 1 스파이크 S1–S4`.

| 결과 | 정하는 것 |
|---|---|
| S1 참: 6분째부터 타이머 사이가 3초를 넘지 않고 폴더가 3초 안에 보인다(두 편집기) | Task 9를 한다 |
| S1 거짓(한 편집기라도) | **멈춤 조건.** Task 9를 하지 않고 결과를 요청자에게 알린다. 나머지 작업은 그대로 한다. E3은 30초와 안내(`unconfirmed`)를 그대로 보고, 되살아난 수는 적기만 한다 |
| S2 참: 글자 수가 두 편집기에서 같다 | `WS.stop`에 인자가 없다. 제목 없는 편집기는 작업 공간 확장이 자기 문서 목록에서 읽고, `WS.saveDrafts`와 그 형식을 없앤다 |
| S2 거짓 | `WS.stop({ untitled })`가 글을 받고, `StopResult.untitled`(다룬 수)를 더한다. UI는 `보낸 수 − untitled`를 못 남긴 수에 더한다. 신호가 먼저 왔으면 단계는 할 일이 끝나도 그 명령이 오거나 12초가 될 때까지 키를 남기고, 온 글을 이어 쓴다(UI는 어차피 답이나 13초를 기다린다). 그보다 늦게 온 글은 못 남긴 수에 든다 |
| S3 쓰기: 300개가 5초 안에 든다(편집기가 5초를 다 쓰고 호스트가 조용할 때 남는 시간) | 가장 빠른 동시 수를 `writeSaved`의 기본값으로 한다. 1초에 드는 수를 "알려진 한계"에 적는다(Task 7) |
| S3 쓰기: 5초를 넘는다 | **멈춤 조건.** 답하지 않는 호스트를 2초 만에 놓아도, 저장하지 않은 편집기가 많은 끝내기에서는 E3의 300개가 들지 않는다. Task 7을 시작하기 전에 결과와 선택지를 요청자에게 알린다 |
| S3 세기: 50,000개의 `lstat`이 2초를 넘는다 | 잰 값을 한계로 적고, E4의 50,000개에서는 알림을 보지 않고 `lost` 0만 본다 |
| S4: 짧은 쪽의 시간 L | `NO_HOST_STEP.filesMs`는 4,000과 `L − 1_000` 가운데 작은 값이다. 1,000보다 작으면 `deactivate`에서는 단계를 돌리지 않고 한계로 적으며, 잠금은 4,000 그대로 쓴다 |

---

### Task 2: `sync` — 못 쓴 것 세기

근거: 설계 5.1 "못 쓴 수".

**Files:**
- Create: `packages/sync/src/unwritten.ts`, `test/unwritten.test.ts`
- Modify: `packages/sync/src/engine.ts`, `src/index.ts`, `test/repo-writer.test.ts`, `test/conflict.test.ts`, `packages/ext-workspace/package.json`

**Interfaces:**
- Consumes: `IgnoreRules.add(dirRel, text)`, 엔진의 기록(`state`)
- Produces:
```ts
export interface UnwrittenFile {
  plainRel: string;
  /** The record's plaintext hash; absent for a file the clone never had. */
  baseHash?: string;
  /** Hashes of texts sent for this path that the host may still apply. */
  sent?: string[];
  mtimeMs: number;
}
/**
 * Everything found since the count last started over, looked at again before each answer. `complete: false`: the walk
 * has not reached its end, so the sizes mean nothing and are never shown.
 */
export interface Unwritten { files: UnwrittenFile[]; /** Recorded files that are no regular file any more. */ deleted: string[]; complete: boolean }
class SyncEngine {
  /** Goes on where the last call stopped; starts over with `fresh` or after a complete count. */
  unwritten(opts: { timeoutMs: number; fresh?: true }): Promise<Unwritten>;
}
```
`stats()`에서 `repoUnapplied`가 없어진다.

- [ ] **Step 1: 실패하는 시험.** `unwritten.test.ts`:
  - `a changed, a new and a deleted file and nothing else`: 바꾼 파일은 기록의 해시가 `baseHash`, 새 파일은 `baseHash`가 없고, 지운 파일은 `deleted`에만 있다.
  - `ignored files are left out, tracked ignored files and conflict copies are not`: 무시 대상 원본의 임시본 사본, `.git` 아래, `.sbtmp-`, 링크도 없다. 기록이 있던 자리가 링크가 됐으면 `deleted`다. 키를 기다리는 편집(`pending`의 `w:`)은 무시 규칙과 상관없이 센다.
  - `a name that cannot be encrypted is counted`
  - `works after dispose with zeroed keys and changes no counter, record or queue`
  - `a write in flight at the stop is in sent`: 판 2의 쓰기를 잡아 두고 판 3을 저장한 뒤 `dispose()` → `baseHash`는 판 1, `sent`는 `[판 2]`.
  - `does not send a waiting batch`: 재검사가 3개를 쥔 동안 불러도 `ScriptedWriter.calls`는 그대로다.
  - `running out of time is unknown and the next call goes on`: 파일 500개, 짧은 `timeoutMs` → `complete` 거짓. 되풀이하면 참이 되고, 바뀐 것이 없으면 같은 파일을 두 번 보지 않는다.
  - `an unchanged file is read once and then only looked at`: 재검사 뒤의 세기는 `readFile` 0번(`.gitignore` 제외). 크기가 같은 새 내용, mtime만 되돌린 새 내용, 확인하고 50 ms 안에 다시 쓴 것은 읽는다.
  - `a save during the count is seen`: 센 뒤의 파일을 고치고 `enqueueWorkspace` → 다음 부름의 `files`에 있다. 멈춘 엔진에서도 같다. `.gitignore`가 바뀌면 처음부터 다시 센다.
  - `equals the difference between the workspace and the decrypted clone`: 씨앗을 고정한 25회, 아무 때나 `dispose()`. 25회 모두 같다.
- [ ] **Step 2: 있던 시험을 바꾼다.** `no-session counts repoUnapplied and does not retry` → `no-session is not retried and not reported`. 재암호화와 `dispose` 시험은 계수기 대신 `repoWrites` 0과 빈 클론을 본다. `conflict.test.ts`의 기대값에서 필드를 뺀다.
- [ ] **Step 3: 실패를 본다.** `pnpm --filter @sbuild/sync test test/unwritten.test.ts test/repo-writer.test.ts test/conflict.test.ts` → FAIL.
- [ ] **Step 4: 구현.** `UnwrittenScan`은 큐에서 기다리는 `w:` 경로와 `touch`된 경로를 먼저 보고(`halt()`는 큐를 비우기 전에 넘긴다), 작업 공간을 한 번 걸으며 폴더마다 `.gitignore`를 자기 규칙(`IgnoreRules`)에 넣는다. 그다음 걷지 못한 기록, 강제로 남긴 사본(`forced`), 찾은 것과 그사이 `touch`된 것을 다시 본다. 파일은 여럿을 함께 본다(S3의 동시 수). 무시해서 뺀 경로는 안에 모아 둔다(Task 4). 엔진의 큐 밖에서 돌고, 겹친 부름은 같은 걸음을 기다린다. `check()`, `isTracked()`, `unconfirmedAt()`, `encryptRel()`은 부르지 않는다. 묶음을 보내거나 기록을 바꾸거나, 멈춘 뒤에는 던지기 때문이다. `enqueueWorkspace`는 멈춘 뒤에도 `touch(rel)`를 부른다. `flushBatch`와 `writeRepoOne`은 받은 답을 먼저 기록하고 그다음에 멈춤을 본다. `sent`는 답이 없던 쓰기(`unconfirmed`의 기억)와, 멈춘 뒤 `no-session`을 받은 쓰기에서 얻는다.
- [ ] **Step 5: 통과를 본다.** 같은 명령과 `pnpm --filter @sbuild/sync test` 전체 → PASS. 커밋: `feat(sync): 세션 끝 Task 2 클론에 쓰지 못한 파일을 센다`.

---

### Task 3: `sync` — `flushWorkspace`와 양보

근거: 설계 5.1의 1·2·6번째 항목.

**Files:**
- Create: `packages/sync/test/flush.test.ts`
- Modify: `packages/sync/src/engine.ts`, `src/vault.ts`(걷기와 `prune`의 항목 사이 확인), `packages/ext-workspace/package.json`

**Interfaces:**
- Consumes: `unwritten()`(Task 2)
- Produces:
```ts
const FLUSH_COUNT_MS = 1_000; // the caller goes on with the count itself this long before the deadline
class SyncEngine {
  /** Never rejects. Workspace -> clone only. `timeoutMs` bounds the answer, not the write in flight. */
  flushWorkspace(opts: { timeoutMs: number }): Promise<Unwritten>;
}
// not exported
interface Job { key: string; run(): Promise<void>; yields?: true; alone?: true }
class Yielded extends Error {}
private schedule(key: string, run: () => Promise<void>, opts?: { front?: true; yields?: true; alone?: true }): void;
private checkYield(): void; // check(), then throws Yielded when a flush asked, the running job yields and nothing is pinned
```

- [ ] **Step 1: 실패하는 시험.** `flush.test.ts`(느린 쓰기는 `ScriptedWriter.hold()`, 늦은 이벤트는 `enqueueWorkspace`를 부르지 않는 것):
  - `a save without an event is in the clone while a rescan runs`: 1,500개 클론의 재검사가 도는 중에 파일 하나를 고친다 → 클론을 푼 내용이 새 글, `files`가 비고 `complete` 참, 문제 보고 0. 재검사가 남은 클론을 다 걷기 전이다.
  - `400 changed files go in 7 calls`: `calls`의 크기가 `[64,64,64,64,64,64,16]`.
  - `a repo job that gave way runs again`: 끊긴 `r:` 작업이 뒤에서 다시 돌아 호스트의 파일을 가져온다.
  - `a rescan asked to give way inside a file-versus-folder conflict finishes it`: `CONFLICT` 보고 1번, 폴더의 파일이 모두 있다.
  - `a path waiting for a retry gives way at once`, `the rescan inside an import does not give way`
  - `a file the host changed becomes a conflict copy and the copy is in the clone`: 호스트의 내용은 덮이지 않는다.
  - `a file that became a folder and a folder that became a file`: 클론이 작업 공간과 같다(지운 것을 먼저 쓴다).
  - `a workspace .gitignore changed just before is applied`: 새로 무시되는 새 파일은 클론에 없다.
  - `a merge and a settle in the queue keep their conditions`: 큐에서 기다리던 `writeMergeResult`는 `written`, `settlePath`는 `file`. 사용자가 그 파일을 고쳤으면 합치기는 `stale`이고 고친 글이 양쪽에 있다.
  - `a writer that does not answer`: `timeoutMs` 500이면 1초 안에 답하고, `aborts`는 0이며, 못 쓴 수가 맞다. `release()` 뒤의 다음 부름은 같은 작업에 붙어 0으로 끝나고, 같은 파일을 두 번 보내지 않는다.
  - `a moved and a deleted file are gone from the clone`, `on a stopped engine it only counts`
- [ ] **Step 2: 실패를 본다.** `pnpm --filter @sbuild/sync test test/flush.test.ts` → FAIL.
- [ ] **Step 3: 양보를 구현한다.** `checkYield()`는 걷는 고리의 항목 사이(`reverseDir`, `forwardChildren`, 보관소의 걷기와 `prune`)와 `retry()`의 기다림 뒤에만 둔다. 요청은 기다리는 것을 깨운다. `forward()`나 `reverse()` 자체에는 두지 않는다. 합치기와 정착이 작업 공간과 클론 사이에서 이 둘을 바로 부른다. `retry()`는 `Yielded`를 `Stopped`처럼 다시 던진다. `kindConflict`는 이름을 바꾼 뒤 `reverseDir`를 부르므로 그동안 양보를 막는다(`pinned`). 양보한 `r:`는 큐의 끝에 다시 넣고, 나머지는 넣지 않는다. 그 일은 이 동기화와 다음 120초 재검사가 한다.
- [ ] **Step 4: `flushWorkspace`를 구현한다.** `!flush` 작업 하나를 맨 앞에 넣는다. 이미 있거나 돌고 있으면 거기에 붙는다. 작업은 규칙을 다시 읽고, 세기를 나아가게 하며 찾는 대로 묶음 안에서 `forwardSafe(경로)`를 부른다. 한 번에 얻은 것 안에서는 `.gitignore`, 지운 것, 나머지 순서다. 한 부름에서 같은 경로는 새로 `touch`되지 않는 한 한 번만 보낸다. `.gitignore`를 썼거나 충돌이 생겼으면 세기를 다시 시작한다. 부른 쪽은 작업이 끝나거나 `timeoutMs − FLUSH_COUNT_MS`가 되면 `unwritten()`으로 답한다. `idle()`은 뒤에 선 클론 걷기까지 기다리므로 쓰지 않는다.
- [ ] **Step 5: 통과를 본다.** 같은 명령과 `@sbuild/sync` 전체 → PASS. 커밋: `feat(sync): 세션 끝 Task 3 작업 공간 쪽만 도는 동기화를 더한다`.

---

### Task 4: `sync` — 클론 쪽 규칙, 긴 작업, 끝의 동기화와 보관소

근거: 설계 5.1의 4번째 항목과 끝 두 항목, 5.2 "재암호화나 가져오기".

**Files:**
- Modify: `packages/sync/src/engine.ts`, `src/vault.ts`, `test/flush.test.ts`, `test/vault.test.ts`, `test/rekey.test.ts`, `test/import.test.ts`, `packages/ext-workspace/package.json`

**Interfaces:**
- Consumes: Task 3의 `!flush` 작업, 세기가 모은 무시 경로(Task 2)
- Produces:
```ts
const HOST_SILENT_MS = 2_000;
flushWorkspace(opts: { timeoutMs: number; /** The session is ending. */ last?: true }): Promise<Unwritten>;
/**
 * After `dispose()` only (rejects before). Brings the vault up to date with the ignored files the count has found, then
 * prunes it, without the queue and the host. `missed`: files the vault takes but does not hold now. `complete: false`:
 * the count or this pass is not done; the next call goes on.
 */
sealIgnored(opts: { timeoutMs: number }): Promise<{ missed: number; complete: boolean }>;
```
`interruptLong()`은 지금의 뜻(되돌릴 수 없음) 그대로다.

- [ ] **Step 1: 실패하는 시험, 규칙과 긴 작업.**
  - `a .gitignore the host just changed keeps the new file out of the clone`: 셋으로 나눠 본다. 기록이 있고 nonce가 다른 것, 기록이 없고 이벤트도 없는 것, `r:`로 큐에 있는 것.
  - `a .gitignore in a folder that will be ignored is not taken`: 위 폴더의 새 규칙이 그 폴더를 무시하면 안쪽 것은 묻지 않는다.
  - `a rule the host lifted sends the vault file to the clone`: 보관소에만 있던 파일이 클론에 있다.
  - `the clone is not walked`: 파일 1,500개(`.gitignore` 하나 포함), 바뀐 것 1개 → 클론 쪽 `readdir` 0번, `.gitignore`가 아닌 바뀌지 않은 파일의 `lstat` 0번.
  - `folders of files the vault refuses are not asked`
  - `a running rekey ends at the next file and a queued one never starts`, `a rekey asked for after the cut runs`
  - `an import cut by a flush leaves the copied files, and the flush writes them`
- [ ] **Step 2: 실패하는 시험, 끝.**
  - `last drops every waiting job that gives way and takes no new one`: `!rescan`, `!gitignore`, `r:*`, `w:*` 하나씩을 세워 둔다. `w:`의 파일은 그래도 클론에 있다.
  - `last waits for a merge that was already queued`
  - `last gives up on a host that is silent for 2 s`: `timeoutMs` 9,000이어도 3초 안에 답한다. 1.5초마다 답하는 호스트는 놓지 않는다. 둘 다 `aborts`는 0이다.
  - `last tries again after the retry delays until nothing is left`: 첫 답이 `failed`이고 다음이 `ok` → `files` 0.
  - `sealIgnored takes a changed .env behind a write that never answers`: 답이 오지 않는 쓰기 뒤에 저장한 `.env` → 보관소에 새 내용, `missed` 0.
  - `sealIgnored counts a vault write that fails, not a file the vault refuses`: 크기, 제외 목록, 개수 한도, 남긴 레코드는 세지 않는다.
  - `sealIgnored drops the record of a deleted file`, `sealIgnored cut by its limit is not complete and goes on`, `sealIgnored rejects before dispose and writes nothing with zeroed keys`
- [ ] **Step 3: 실패를 본다.** `pnpm --filter @sbuild/sync test test/flush.test.ts test/vault.test.ts test/rekey.test.ts test/import.test.ts` → FAIL.
- [ ] **Step 4: 클론 쪽 규칙을 구현한다.** 순서가 결과를 바꾸므로 고정한다.
  1. 기록이 있는 `.gitignore` 모두와, 큐의 `r:` 가운데 이름을 푼 것이 `.gitignore`인 것을 `reverseSafe`로 받는다(nonce가 같으면 바로 돌아온다).
  2. 보관소에 든 파일의 폴더와 그 위 폴더를 뿌리부터 보며 클론의 `.gitignore` 자리를 `lstat`한다. 무시되는 폴더 안으로는 가지 않는다. 있고 기록이 없으면 받고 규칙을 다시 읽는다.
  3. 규칙을 다시 읽고 세기가 찾은 것을 쓴다. 기록이 없는 파일을 쓰기 전에, 그 폴더와 위 폴더의 클론 쪽 `.gitignore` 자리를 부름마다 폴더 하나에 한 번만 본다. 찾으면 받고 규칙을 다시 읽어 그 파일을 다시 판정하고 세기를 다시 시작한다.
- [ ] **Step 5: 긴 작업, `last`, `sealIgnored`를 구현한다.** 긴 작업은 요청할 때 `longCut`을 받아 두고 파일마다 비교한다. 다르면 `LongJobInterruptedError`다. `flushWorkspace`가 부를 때마다 `longCut`을 올린다. `last`는 돌고 있는 `!flush`가 있으면 그것이 끝난 뒤 자기 돌이를 하고, 세기를 처음부터 하고(`fresh`), 남은 것이 0이 되거나, 시간이 다하거나, 호스트가 조용할 때까지 `retryDelaysMs` 사이로 되풀이한다. 조용한지는 `last`의 시작과 그 쓰기의 시작 가운데 늦은 쪽부터 잰다. 나가 있는 쓰기를 끊는 것은 바로 뒤의 `dispose()`다(Task 7). `sealIgnored`는 그 한 번 동안만 보관소에 셋을 빌려준다. 막지 않는 `fs`(엔진의 `guard`를 거치지 않은 것이고 `atomicWrite`도 이것을 쓴다), 기록·규칙·클론의 `lstat`만으로 답하는 `belongs`(`isTracked`는 안에서 `check()`를 부르므로 쓰지 않는다), 시한과 0이 된 키만 보는 `check`다. 보관소의 `update`와 `prune`은 쓰기 전에 `host.check()`를 부르고, 엔진의 `check()`는 `dispose()` 뒤에 늘 `Stopped`를 던진다. 그대로 두면 하나도 보관하지 못한다. 시한이나 0이 된 키는 항목 사이에서 멈춘다.
- [ ] **Step 6: 통과를 본다.** 같은 명령과 전체 → PASS. 커밋: `feat(sync): 세션 끝 Task 4 마지막 동기화가 규칙을 먼저 맞추고 보관소를 따로 맞춘다`.

---

### Task 5: `sync` — 밀린 저장과 삭제 묶기

근거: 설계 5.4 첫 항목.

**Files:**
- Modify: `packages/sync/src/engine.ts`, `test/batch.test.ts`, `packages/ext-workspace/package.json`

**Interfaces:**
- Consumes: Task 3의 `Job.alone`, `Yielded`
- Produces: 밖으로 나가는 것은 없다. `drain()`이 이어진 `w:` 작업을 `forwardRun(first: Job)`으로 한 묶음에 돌린다. 실패한 경로는 `enqueueAlone(plainRel)`로 혼자 다시 돈다.

- [ ] **Step 1: 실패하는 시험.**
  - `normal saves are not batched`를 둘로 바꾼다. `a single save is one call`(저장마다 `idle()` → `[1, 1, 1]`)과 `saves queued behind a running write go in one call in queue order`(첫 쓰기를 `hold()`로 잡고 70개 → `[1, 64, 6]`). 느린 디스크에서 시간 한도가 먼저 와 흔들리지 않게 엔진의 시계를 넣어 준다.
  - `300 deletes and a renamed folder of 300 go in at most 20 calls`: 첫 쓰기를 잡아 두고 한다. 끝에 클론에 빈 폴더가 없다. 묶음 밖의 폴더 삭제는 지금의 시험(200개 삭제, 폴더마다 `prune` 하나) 그대로다. 그 시험의 엔진에는 `batch`가 없으므로, `a full rescan with batching on still sends its deletes one by one`을 더한다.
  - `a file put back while its write waits ends with the put-back text`, `a new file deleted while its write waits is not left in the clone`
  - `a host that answers failed to every write`: 경로마다 혼자 `retryDelaysMs`만큼 다시 하고 `IO_ERROR` 하나씩, 큐는 끝난다.
  - `a delete answered changed brings the host's file back`, `a file made again keeps its folder`
  - `a repo job between two saves splits the batch`, `a .gitignore goes alone in its place`
  - `a save followed by 20,000 ignored paths goes first`: 그 저장의 `apply`가 무시 대상 경로를 다 보기 전에 불린다.
  - `a flush asked during a run loses none of its saves`
- [ ] **Step 2: 실패를 본다.** `pnpm --filter @sbuild/sync test test/batch.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 다음 작업이 `w:`이고 `alone`이 아니고 `.gitignore`가 아닌 동안 `batched()` 안에서 잇는다. 첫 쓰기가 `BATCH_RUN_WAIT_MS`를 기다렸으면 보낸다. 세 가지를 지킨다.
  - 묶음에 든 경로나 그 위 폴더를 다시 보기 전에 묶음을 먼저 보낸다. 기록은 답이 온 뒤에 바뀌므로, 옛 글로 되돌린 파일이 기록과 같아 보인다.
  - 양보할 때는 앞 작업들의 쓰기를 보낸 뒤 다시 던진다. 그 작업들은 이미 큐에 없다.
  - 삭제는 `writeRepoLater`로 넣고, 빈 폴더는 묶음 끝에서 깊은 것부터 `prune`한다. 이어진 `w:` 작업을 돌 때만 그렇게 한다. 전체 맞춤과 재암호화도 `batched()` 안에서 돌므로 `this.batching`으로 가리지 않고 `forwardRun`만 세우는 표시를 따로 둔다. 전체 맞춤의 삭제는 지금처럼 하나씩 간다(요청자가 확인한 범위는 밀린 `w:` 작업이다).
- [ ] **Step 4: 문서.** M7 설계 5.7에 묶는 조건, 삭제, 혼자 다시 하기. `docs/extension.md` "알려진 한계"에는 최소화한 동안 편집기가 강제 종료되면 밀린 저장도 잃는다고 적는다(3장 비목표).
- [ ] **Step 5: 통과를 본다.** 같은 명령과 전체 → PASS. 커밋: `perf(sync): 세션 끝 Task 5 밀린 저장과 삭제를 한 번에 보낸다`.

---

### Task 6: `sync` — 저장된 파일의 임시본

근거: 설계 5.3의 임시본 항목들.

**Files:**
- Modify: `packages/sync/src/sealed.ts`, `src/drafts.ts`, `src/engine.ts`(`adoptBases`), `src/index.ts`, `test/sealed.test.ts`, `test/drafts.test.ts`, `test/conflict.test.ts`, `packages/ext-workspace/src/session.ts`(`restoreNotices`, 되살린 수), `test/session.test.ts`, `packages/ext-workspace/package.json`

**Interfaces:**
- Produces:
```ts
interface SealedMeta { /* path, baseHash, untitled as today */ /** Drafts: the content was a saved file's bytes. */ saved?: true; /** Like baseHash; at most 8, the newest. */ sent?: string[] }
export interface SavedFile { plainRel: string; baseHash?: string; sent?: string[]; /** Content hash of a record of this path that is still in the drafts folder. */ heldHash?: string }
export type SavedOutcome = 'written' | 'held' | 'failed';
class DraftStore {
  /** Reads each file itself. No new file starts once `signal` aborts. `done` is called at most once per file: what it was called for is what is known. Never rejects. */
  writeSaved(files: readonly SavedFile[], opts: { signal: AbortSignal; concurrency?: number; done(plainRel: string, outcome: SavedOutcome): void }): Promise<void>;
  /** The path of each saved-file record that opens, with the texts the clone may have there (`baseHash`, `sent`). */
  savedBases(): Promise<SavedBase[]>;
}
export interface SavedBase { plainRel: string; bases: string[] }
interface DraftRestore { /* as today */ /** Saved files written back to their own path; not in `inPlace`. */ savedInPlace: string[]; /** Saved files whose content was already there. */ present: number }
class SyncEngine {
  /** Before `initialLoad`: where the workspace has a regular file and the clone's text is one of `bases`, sets the record from the clone. */
  adoptBases(files: readonly SavedBase[]): Promise<void>;
}
```
`write()`의 모양은 그대로다(2층 시험 명령이 쓴다). 합계 50 MiB는 저장소 객체가 두 메서드에 걸쳐 센다.

- [ ] **Step 1: 실패하는 시험, 봉인.**
  - `saved and sent survive seal and open`, `saved with untitled is BAD_META`, `a record without saved opens as before`
  - `the previous version opens a saved record as a plain draft`: 시험 안에 지금의 필드 목록을 옮겨 둔 읽기로 연다. `baseHash`가 있으면 같은 자리 판단까지 지금과 같다.
  - `bytes that are not UTF-8 come back unchanged`: `ff 00 80`, BOM, 홀로 선 대리 문자의 UTF-8 꼴.
  - `editors and saved files share 50 MiB`: 넘는 파일만 `failed`이고, 그 뒤의 작은 파일은 `written`이다. 10 MiB를 넘는 파일, 링크, 위 폴더가 링크인 파일, 사라진 파일도 `failed`.
  - `a file equal to its held record is not written again`: `held`, 레코드 수 그대로.
  - `after the signal no new file starts`, `keys zeroed between two files`: 앞의 것은 `written`, 뒤는 `failed`, 새 레코드 없음, 던지지 않는다.
- [ ] **Step 2: 실패하는 시험, 되살리기.**
  - `still at its base: in place`, `at a text that was on its way: in place`, `no base and nothing there: in place`: 끝의 것은 없던 위 폴더도 만든다. 셋 다 `savedInPlace`.
  - `the content is already there: consumed and not announced`: `present` 1, 쓰기 없음.
  - `changed meanwhile: a copy`: 기준이 있는데 파일이 지워진 때, 기준이 없는데 다른 내용이 있는 때, 그 자리가 폴더인 때도 사본이다. 위 폴더가 파일이 됐으면 남긴다(`kept`).
  - `an editor draft on top of a saved file that never reached the clone`: 편집기 것을 먼저 쓰고 파일 것을 나중에 썼어도 편집기의 글이 그 자리에 있고 사본은 0이다.
  - `an editor draft without a base still becomes a copy`(지금의 동작)
  - `adoptBases`: `a file ahead of its base goes out as an edit`(충돌 0, 클론의 nonce를 기대로 한 `put` 하나), `the clone moved on: a conflict copy as today`, `no workspace file: the clone's file comes in`.
  - `restoreNotices` 시험: `savedInPlace`는 따로 한 줄, `present`는 아무 줄도 없다. `StartResult.drafts.restored`는 `inPlace`와 `savedInPlace`의 합이다.
- [ ] **Step 3: 실패를 본다.** `pnpm --filter @sbuild/sync test test/sealed.test.ts test/drafts.test.ts test/conflict.test.ts` → FAIL.
- [ ] **Step 4: 구현.** `sealRecord`와 `openRecord`는 필드를 하나씩 옮기므로 둘 다 고친다. 되살리기는 `saved` 레코드를 먼저, 나머지를 나중에 하고, 각 무리 안은 지금의 순서(시각, 이름)다. 종류는 풀어야 알므로 첫 돌이는 나머지의 이름만 모아 둔다. 네 갈래 모두 지금의 `consumed`를 거쳐, 지우는 때의 규칙이 그대로 적용된다. 알림 줄: "저장소에 쓰지 못했던 파일 n개를 되살렸습니다: …".
- [ ] **Step 5: 통과를 본다.** 같은 명령, 두 패키지 전체, `node scripts/test-linux.mjs` → PASS. 커밋: `feat(sync): 세션 끝 Task 6 저장된 파일을 바이트 그대로 임시본으로 남긴다`.

---

### Task 7: 13초 끝 단계

근거: 설계 5.3, 5.1의 끝 항목.

**Files:**
- Create: `packages/ext-protocol/src/end.ts`, `test/end.test.ts`, `packages/ext-workspace/src/end-step.ts`, `test/end-step.test.ts`
- Modify: `packages/ext-protocol/src/index.ts`, `packages/ext-workspace/src/session.ts`, `extension.ts`, `host-repo-writer.ts`, `package.json`, 두 시험 파일(`session.test.ts`, `host-repo-writer.test.ts`), `packages/ext-ui/src/end-session.ts`, `end-rules.ts`, `test/end-rules.test.ts`

**Interfaces:**
- Consumes: `flushWorkspace({ last: true })`, `unwritten()`, `sealIgnored()`, `writeSaved()`, `savedBases()`, `adoptBases()`
- Produces:
```ts
// ext-protocol/src/end.ts
export const END_STEP = { editorsMs: 5_000, flushMs: 9_000, filesMs: 12_000, limitMs: 13_000 } as const;
export const NO_HOST_STEP = { editorsMs: 1_500, filesMs: 3_900 } as const; // filesMs from spike S4: 4,918 ms - 1,000, rounded down
/** `files.lost` absent: not known. */
export interface StopResult { editors: { saved: number; failed: number }; files: { kept: number; lost?: number } }
export function parseStopResult(raw: unknown): StopResult | undefined; // non-negative safe integers only; never throws
// ext-workspace/src/end-step.ts
export interface EndStepDeps {
  engine: Pick<EngineLike, 'interruptLong' | 'flushWorkspace' | 'unwritten' | 'sealIgnored' | 'dispose'>;
  /** False when nothing can answer a host write (the ping lock, `deactivate`): no flush, and `NO_HOST_STEP`. */
  host: boolean;
  editors(): readonly DraftInput[];
  /** Absent while the start has not completed: no saved file becomes a draft and `files.lost` is absent. */
  drafts?: DraftStore;
  held: HeldDrafts;
  disposeKeys(): void;
  /** Time already gone when the step begins (Task 9). */
  elapsedMs?: number;
}
export function endStep(deps: EndStepDeps): Promise<StopResult>;
// ext-ui/src/end-rules.ts
export const END_WRITE_TIMEOUT_MS = 13_000; // replaces END_DRAFTS_TIMEOUT_MS and WS_STOP_TIMEOUT_MS
export function asksWorkspaceToFinish(reason: EndSessionReason): boolean; // replaces writesDrafts
```
`WS.stop`은 S2의 결과대로 인자가 없거나 `{ untitled }`를 받는다.

- [ ] **Step 1: 실패하는 시험, `end.test.ts`와 `end-step.test.ts`**(가짜 타이머, 가짜 엔진):
  - `parsers refuse negatives, fractions, strings, arrays and throwing getters`, `every leaf is a number`(형식 검사)
  - `order: editors, interrupt, flush, dispose, vault and files, keys`: 키를 지운 뒤 시작하는 쓰기가 없다.
  - `editors that use all 5 s leave 4 s for the flush`: 동기화의 `timeoutMs`가 4,000, 키는 12초까지. 동기화가 먼저 끝나면 파일은 그때 시작한다.
  - `without the host the first saved file starts within 1 s`: `flushWorkspace`는 0번, 키는 4초까지.
  - `a flush, a dispose, a count, a vault pass or a draft write that never returns`: 다섯 경우 모두 12초까지 키가 지워지고 `done`으로 센 만큼 답하며, 그때까지 `dispose()`가 한 번 불려 있다. `files.lost`는 `dispose()` 뒤의 세기와 보관소 맞춤이 둘 다 끝났을 때만 있다. 멈춘 동기화는 9초에 놓고 `dispose()`로 가므로 그 뒤의 세기가 끝나면 수가 있다. `dispose`, 세기, 보관소가 멈추면 없다. 임시본 쓰기만 멈추면 수가 있고, 답이 오지 않은 파일은 `lost`에 든다.
  - `newest first until 12 s`: 못 쓴 100개, 쓰기 하나 100 ms, 동시 1 → 최근 것부터 들어가고 나머지는 `lost`.
  - `a newer file found later goes before the older ones that still wait`: 첫 조각에서 옛 파일 50개, 다음 조각에서 새 파일 하나 → 새 파일이 바로 다음 쓰기다. 임시본 합계 한도가 모자랄 때도 같다.
  - `a count that does not finish leaves lost absent`: 찾은 것은 그동안에도 쓴다. `kept`는 센 수다. `a vault pass that does not finish leaves lost absent`, `a changed .env that only a later slice finds is in the vault`(보관소의 첫 답 뒤에 찾은 것), `missed adds to lost`.
  - `a file found in two partial counts is sealed once`, `deleted files are lost`
- [ ] **Step 2: 실패하는 시험, `session.test.ts`**(진짜 엔진):
  - `a writer that never answers`: 고친 파일, 새 파일, UTF-8이 아닌 파일, 지운 파일, 고친 `.env` → `{ kept: 3, lost: 1 }`. 다음 세션에서 셋이 제자리에 있고 `.env`는 새 내용이고 지운 파일은 다시 보인다.
  - `an older version that lands late does not make a copy`: 판 2의 쓰기를 잡고 판 3을 저장하고 끝낸 뒤 판 2를 반영한다 → 다음 시작에 판 3이 제자리, 사본 0.
  - `the lock and deactivate do not wait for the host`: 답하지 않는 쓰기, 못 쓴 파일 20개 → 첫 레코드가 1초 안에 있다. 잠금은 편집기의 임시본이 먼저고, `deactivate`는 편집기를 쓰지 않는다.
  - `started again on the same workspace, unwritten files make no copy`: `deactivate`로 끝낸 못 쓴 파일 20개 → 충돌 사본 0, 임시본 사본 0, 클론에 20개의 새 내용, 임시본 폴더는 빈다.
  - `three sessions against a refusing clone keep one record and make no copy`
  - `a newer record replaces the held one only after it is written`: 쓰기가 실패하면 옛 레코드가 남는다.
  - `without a completed start the files are unknown and none becomes a draft`: 세션이 없으면 편집기는 모두 `failed`, `files`는 `{ kept: 0 }`.
  - `WS.stop twice runs one step and answers the same`: 다음 `start`까지 그 답을 기억한다. `a start over a live session finishes it first and writes no editor draft`.
  - 지금의 시험 가운데 `saveDrafts`와 멈춤의 `fullRescan`을 보는 것은 새 순서로 바꾸고, `the stop drain fits inside the UI 8 s WS.stop limit`은 `END_STEP.limitMs`와 `END_WRITE_TIMEOUT_MS`가 같음을 보는 시험으로 바꾼다.
- [ ] **Step 3: 실패하는 시험, 나머지.** `host-repo-writer.test.ts`: `abort while entries are being written: no host call follows`. `abort during the wait for a write to show answers no-session` → `… answers unconfirmed`. `end-rules.test.ts`: 상한의 합계 30,000, `asksWorkspaceToFinish`는 `container_gone`만 거짓.
- [ ] **Step 4: 실패를 본다.** `pnpm --filter @sbuild/ext-protocol --filter sbuild-workspace --filter sbuild-ui test` → FAIL.
- [ ] **Step 5: 구현, 작업 공간 쪽.**
  - `endStep`의 기다림은 모두 남은 시각과 겨루게 한다. `finally`에서는 아직 부르지 않았으면 `dispose()`를 기다리지 않고 불러 나가 있는 쓰기를 끊고(`repoWriter.abort`), 그다음 `disposeKeys()`를 부른다. `dispose()` 뒤에 보관소(`sealIgnored`)와 못 쓴 파일을 나란히 한다. `sealIgnored`는 그때까지 세기가 찾은 것만 맞추므로, 세기의 조각이 끝날 때마다 다시 부르고 세기가 끝난 뒤에 `complete`가 참인 답을 받아야 보관소가 끝난 것이다. 파일은 1초씩 끊어 세고(`unwritten`), 이미 넘긴 `plainRel`을 기억해 새로 찾은 것만 한 대기열에 더한다. 다음에 쓸 것은 조각과 상관없이 대기열에서 가장 최근 것이다.
  - `HeldDrafts`는 되살렸지만 아직 지우지 못한 레코드를 경로로 찾는다(지금 `startSession` 안에만 있는 `kept`를 컨트롤러로 옮긴다). 내용이 같으면 새로 쓰지 않고 남긴 것으로 센다.
  - `startSession`은 작업 공간이 비어 있지 않으면 `initialLoad()` 앞에서 `adoptBases(await drafts.savedBases())`를 부른다.
  - 지금 `draftInputs`가 말없이 버리는 편집기(100개를 넘는 제목 없는 편집기, 받지 않는 경로)는 `failed`로 센다.
  - `HostRepoWriter.stage()`는 끊긴 뒤 다음 항목에서 멈추고 호스트를 부르지 않는다. 호스트의 답을 받은 뒤 끊기면 그 답을 돌려주고, `ok`는 `unconfirmed`로 한다.
- [ ] **Step 6: 구현, UI 쪽.** `end-session.ts`의 두 단계를 하나로 합친다. 로그: `end: WS.stop done editors=<saved>/<failed> files=<kept>/<lost|?>`, 답이 없으면 지금처럼 `timed out`.
- [ ] **Step 7: 문서.** 한계에 적을 것: 1초에 드는 수(S3), 지운 파일은 다음 세션에 다시 보임, 시작이 끝나기 전에 끝내면 앞의 시작을 기다림, 잠금과 컨테이너의 감시는 같은 290초를 따로 5초마다 보므로 감시가 먼저 보면 하나도 쓰지 못하고 늦게 보아도 5초까지만 쓸 수 있음(핑 한도는 설계 5.4가 바꾸지 않기로 해서 잠금을 앞당기지 않는다. 다음 시작이나 정리가 확인하지 못했다고 알린다), 창을 닫으면 4초까지만 씀, 세는 데 1초를 넘는 큰 작업 공간에서는 먼저 찾은 옛 파일 몇 개가 새 파일보다 먼저 들 수 있음, 메모리 매핑 쓰기.
- [ ] **Step 8: 통과를 본다.** 같은 명령, `pnpm typecheck`, `node scripts/test-linux.mjs` → PASS. 커밋: `feat(ext-workspace): 세션 끝 Task 7 끝낼 때 못 쓴 저장 파일을 임시본으로 남긴다`.

---

### Task 8: 끝 안내의 수

근거: 설계 5.5, G4.

**Files:**
- Modify: `packages/ext-ui/src/end-rules.ts`, `end-session.ts`, `state-keys.ts`, `notices.ts`, `container-window.ts`, `local-window.ts`, `prompt-ids.ts`, `dev-queue.ts`, `test/end-rules.test.ts`, `state-keys.test.ts`, `notices.test.ts`

**Interfaces:**
- Consumes: `StopResult`(Task 7)
- Produces:
```ts
interface ActiveRecord { /* as today */
  /** A window of this container has sent `WS.start`: its workspace may hold what the clone does not. */ syncStarted?: true;
  /** This start removed a container whose last changes are not confirmed; the container window says so. */ leftUnconfirmed?: true }
export interface EndCounts { kept: number; lost: number | 'unknown' }
export function endCounts(p: { syncStarted: boolean; reason: EndSessionReason; result: StopResult | undefined; /** Only if S2 is false. */ untitledSent?: number }): EndCounts | undefined; // undefined: nothing to say
export const noticeCountsKey = (clonePath: string) => `sbuild.noticeCounts/${normalizeClonePath(clonePath)}`;
export function parseEndCounts(value: unknown): EndCounts | undefined;
export function endNotice(reason: EndSessionReason, counts?: EndCounts): string;
/** A container that went without the end flow. `gone`: it had stopped by itself. */
export function leftoverNotice(p: { syncStarted: boolean; how: 'removed' | 'gone' }): { level: 'info' | 'warn'; text: string } | undefined;
```

- [ ] **Step 1: 실패하는 시험.**
  - `end counts`: 모두 0 → `undefined`. 답 없음과 `container_gone` → `{ kept: 0, lost: 'unknown' }`. `files.lost` 없음 → `kept`는 그대로, `lost`는 `'unknown'`. `editors.failed`는 `lost`에 더한다.
  - `a reconnected window that ends before WS.start says unconfirmed`: `syncStarted` 참, `expired`(세션이 없다는 답)와 `container_gone`(답 없음) 둘 다. `the first window that never started the sync says nothing`: `syncStarted` 거짓 → `undefined`.
  - `parse end counts`: 없으면 `undefined`, 깨진 값(음수, 소수, 글자)은 `{ kept: 0, lost: 'unknown' }`. `parseActiveRecord`는 새 필드 둘을 `true`일 때만 옮긴다.
  - `end notice sentences`: 5.5의 세 문장이 글자 그대로, 0인 것은 없다. `'unknown'`이면 "m개는…" 대신 "마지막 변경이 저장소에 쓰였는지 확인하지 못했습니다."만, `kept`가 있으면 그 문장도 함께.
  - `leftover notice`: `removed` → "남은 컨테이너를 정리했습니다."(정보)이고 `syncStarted`면 확인하지 못했다는 문장을 붙여 경고. `gone` → `syncStarted`일 때만 "지난 편집 세션이 정상적으로 끝나지 않았습니다."와 같은 문장, 아니면 `undefined`.
  - `end state writes`: 수의 키가 이유와 같은 목록에 늘 있고, 알릴 것이 없으면 값이 `undefined`다(앞 세션의 수가 남지 않는다). `stay`면 기록을 `syncStarted` 없이 다시 쓴다(수를 이미 알린다).
- [ ] **Step 2: 실패를 본다.** `pnpm --filter sbuild-ui test test/end-rules.test.ts test/state-keys.test.ts test/notices.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 컨테이너 창은 `WS.start` 바로 앞에서 `syncStarted`가 없을 때만 `state.writeLater`로 적고 기다린다. 앞 쓰기의 메아리가 이 기록을 되돌리지 않게 하려는 것이다(0.7초까지). `runImport`가 다시 쓰는 기록에도 남긴다. 로컬 창은 두 키를 한 번의 `updateTogether`로 지운다. `leftoverNotice`는 `정리`, 로컬 창의 편집 종료, 스스로 끝난 컨테이너(새 알림 ID `sessionEndedAlone`)에 쓴다. 편집 시작이 남은 컨테이너를 지우면 `leftUnconfirmed`로 넘긴다(`foreignAdopted`와 같은 길).
- [ ] **Step 4: 통과를 본다.** 같은 명령 → PASS. 커밋: `feat(ext-ui): 세션 끝 Task 8 끝 안내에 임시본과 남기지 못한 수를 알린다`.

---

### Task 9: 끝내기 신호

근거: 설계 5.4. S1이 참일 때만 한다.

**Files:**
- Create: `packages/ext-ui/src/end-signal.ts`, `test/end-signal.test.ts`
- Modify: `packages/ext-protocol/src/end.ts`, `index.ts`(`StartMeta`), `test/end.test.ts`, `packages/ext-workspace/src/session.ts`, `test/session.test.ts`, `test/wire.test.ts`, `package.json`, `packages/ext-ui/src/container-window.ts`, `end-session.ts`(`EndTarget.endSignal?: string`), `test/repo-apply.test.ts`

**Interfaces:**
- Consumes: `endStep`의 `elapsedMs`, 한 번만 도는 끝 단계(Task 7)
- Produces:
```ts
export const END_SIGNAL_CHECK_MS = 1_000;
export const END_SIGNAL_LATE_MAX_MS = 3_000; // S1's limit between two checks
export function isEndSignalName(value: unknown): value is string; // /^end-[0-9a-f]{32}$/
interface StartMeta { /* as today */ endSignal: string }
export function newEndSignalName(): string; // memory only; a new one for every WS.start
/** One mkdir, not recursive. Nothing waits for it: logs `end: signal <made|there|failed>` when it ends. */
export function raiseEndSignal(p: { outboxPath: string; name: string; log(line: string): void; mkdir?(path: string): Promise<unknown> }): void;
```

- [ ] **Step 1: 실패하는 시험, 호스트.**
  - `a name is no outbox entry id and differs each time`, `isEndSignalName refuses .., a separator, upper case and a bare id`
  - `raise makes one empty folder`: `made`, 다시 부르면 `there`.
  - `whatever is already at the name stays`: 파일, 내용 있는 폴더, 끊긴 정션(Windows), 끊긴 링크(Linux) → `there`, 보낼 곳 밖에 생긴 것이 없다.
  - `a mkdir that never returns holds nothing`, `a missing outbox is failed`, `the outbox cleanup removes the signal`(`repo-apply.test.ts`)
- [ ] **Step 2: 실패하는 시험, 작업 공간.**
  - `a file, a folder and a dangling link at the name each start the end step`, `another name starts nothing`
  - `a signal of an earlier session starts nothing`: 이름이 다르다.
  - `signal and WS.stop in either order and in the same tick run one step`: 둘 다 같은 답을 받고, 늦게 온 쪽은 끝날 때까지 기다린다.
  - `a late check leaves the step less time`: 아무것도 없던 마지막 확인을 시작한 지 2.5초 → `elapsedMs` 2,500이고 UI의 13초 안에 답한다. 40초 → 3,000(S1이 참이면 생기지 않는다. 남은 시간을 모두 버리지 않으려는 상한이다).
  - S2가 거짓일 때만: `untitled texts that come after the signal are sealed until 12 s`: 할 일이 없는 단계에 4초 뒤 온 글은 봉인되고, 13초 뒤 온 글은 `untitled`에 들지 않는다.
  - `after a signal without WS.stop the next ping says stopped`
  - `a check never overlaps itself, and the timer is gone after the step`
  - `a check in flight from an ended session does nothing to the next one`
  - `the name appears in no issue, log or result`
- [ ] **Step 3: 실패를 본다.** `pnpm --filter @sbuild/ext-protocol --filter sbuild-workspace --filter sbuild-ui test` → FAIL.
- [ ] **Step 4: 구현.** `endSession`은 이 창이 `WS.start`에 이름을 보냈고 `asksWorkspaceToFinish(reason)`일 때 `WS.stop`과 나란히 신호를 둔다. 컨테이너는 시작이 끝난 뒤부터 확인하고, `lstat`이 `ENOENT`·`ENOTDIR`이 아닌 오류면 없는 것으로 보고 다음에 다시 본다. 신호로 시작한 단계의 `elapsedMs`는 아무것도 없던 마지막 확인을 시작한 때부터 지난 시간이고 `END_SIGNAL_LATE_MAX_MS`를 넘지 않는다. 신호는 그 확인보다 뒤에 놓였으므로, 상한 안에서는 실제로 늦은 것보다 작지 않다(UI의 13초는 확인이 늦은 만큼 먼저 시작했다).
- [ ] **Step 5: 문서.** M7 설계 5.6에 보낼 곳의 신호와 폴더로 둔 까닭. `plaintext-locations.md`에 신호 폴더는 비어 있고 이름은 무작위라는 것.
- [ ] **Step 6: 통과를 본다.** 같은 명령, `node scripts/test-linux.mjs` → PASS. 커밋: `feat(ext-ui): 세션 끝 Task 9 끝내기를 보낼 곳의 신호로도 알린다`.

---

### Task 10: `WS.flush`와 마저 쓰기 단계

근거: 설계 5.2.

**Files:**
- Create: `packages/ext-ui/src/write-out.ts`, `test/write-out.test.ts`
- Modify: `packages/ext-protocol/src/end.ts`, `index.ts`, `test/end.test.ts`, `packages/ext-workspace/src/session.ts`, `extension.ts`, `test/session.test.ts`, `package.json`, `packages/ext-ui/src/container-window.ts`, `status.ts`, `prompt-ids.ts`, `dev-queue.ts`, `test/status.test.ts`, `test/dev-queue.test.ts`

**Interfaces:**
- Consumes: `flushWorkspace({ timeoutMs })`(Task 3, 4), 끝 단계(Task 7)
- Produces:
```ts
WS.flush: 'sbuild.ws.flush' // () => FlushResult; the session stays open
export interface FlushResult { /** Absent: not known. */ left?: number }
export function parseFlushResult(raw: unknown): FlushResult | undefined;
export const FLUSH_MS = 5_000;
// ext-ui/src/write-out.ts
export const WRITE_OUT_QUIET_MS = 3_000, WRITE_OUT_RETRY_MS = 1_000, WRITE_OUT_STUCK_ROUNDS = 3;
export type WriteOutChoice = 'now' | 'keep';
export type WriteOutView = { kind: 'quiet' } | { kind: 'writing'; left?: number } | { kind: 'stuck'; left: number };
export interface WriteOutDeps {
  /** Left after END_SAVE_TIMEOUT_MS by WriteOut itself. */
  save(): Promise<void>;
  flush(): Promise<FlushResult | undefined>;
  show(view: WriteOutView): void;
  notice(view: WriteOutView): PromiseLike<WriteOutChoice | undefined>;
  pick(view: WriteOutView): PromiseLike<WriteOutChoice | undefined>;
  log(line: string): void;
}
export class WriteOut {
  constructor(deps: WriteOutDeps);
  run(): Promise<'done' | 'now' | 'keep' | 'superseded'>;
  askAgain(): Promise<void>;
  supersede(): void;
}
export function stopAction(p: { ending: boolean; writing: boolean; ready: boolean }): 'none' | 'ask' | 'write-out' | 'end';
export function statusCommand(s: UiState): string; // status.ts
```

- [ ] **Step 1: 실패하는 시험, `write-out.test.ts`**(가짜 타이머):
  - `left 0 within 3 s shows nothing`: `done`, `notice` 0번, `show`는 `quiet`뿐. 3초는 누른 때부터고 저장의 2초를 넣는다.
  - `a save that hangs is left after 2 s and the flush begins`
  - `at 3 s one notice and the status`: 답을 기다리는 중이어도 뜬다.
  - `a closed notice keeps the phase, and askAgain offers the two choices`
  - `now and keep settle at once while a flush is in flight`: 늦은 답은 아무것도 바꾸지 않는다.
  - `unknown is not 0 and never ends the phase`: 답 없음, 거절, `left` 없음 셋 다.
  - `5, 5, 5, 5 and 5, 7, 6, 8 are stuck, 5, 5, 4 is not`: 막히면 `stuck` 알림 하나, 그 뒤 4가 오면 `writing`으로 돌아온다. 사이의 모름은 세지 않는다. 앞 알림의 단추도 듣는다.
  - `an instant answer is asked again after 1 s`
  - `supersede during the save, a flush and a pick`, `a choice after supersede is ignored`
  - `the log has rounds, a count and milliseconds only`: `write-out: <끝> rounds=<n> left=<n|?> ms=<n>`.
  - `stop action`: 조합 8개. `ending`이면 `none`, 그다음 `writing`이면 `ask`, `ready`가 아니면 `end`.
- [ ] **Step 2: 실패하는 시험, 나머지.**
  - `session.test.ts`: `flush keeps the session open and answers a count only`, `a second flush joins the first`, `WS.stop during a flush does not wait for it`, `flush after the session ended rejects and touches no key`, `keep leaves the window able to rekey`(재암호화가 도는 중의 `flush()` 뒤 새 재암호화가 끝난다), `files left in two answers in a row are named once in the workspace window`(10개까지, 같은 묶음이면 다시 띄우지 않는다. 결과에는 수만).
  - `status.test.ts`: "남은 변경 n개를 저장소에 쓰는 중", 수가 없으면 "남은 변경을 저장소에 쓰는 중". 이 단계의 `statusCommand`는 `rekeyRequired`여도 `sbuild.stopEditing`.
  - `dev-queue.test.ts`: 새 단추 ID가 모두 기본 답을 가진다. `endWriting`은 `dismiss`(있던 큐는 그대로 끝난다), `endWritingStuck`은 `now`(사람 없는 실행이 만료까지 서 있지 않는다).
- [ ] **Step 3: 실패를 본다.** `pnpm --filter @sbuild/ext-protocol --filter sbuild-workspace --filter sbuild-ui test` → FAIL.
- [ ] **Step 4: 구현, 작업 공간 쪽.** `flush()`는 `start`·`stop`의 직렬 줄 밖에서 돈다. 줄 안이면 만료가 이 5초를 기다린다. `flushWorkspace({ timeoutMs: FLUSH_MS })`의 `complete`가 거짓이면 `left`를 넣지 않는다. 있으면 `files.length + deleted.length`다.
- [ ] **Step 5: 구현, UI 쪽.**
  - `ContainerWindow`에 `writeOut` 필드를 둔다. `ending`은 시간표를 시작할 때만 선다. `end(reason)`은 먼저 `writeOut?.supersede()`를 불러, 만료나 폐기가 자기 이유로 바로 끝낸다.
  - 상태 표시줄은 15초마다 다시 그려지므로 이 단계를 `UiState`에 넣는다(`writing?: { left?: number }`).
  - 이 단계에서 재암호화와 가져오기의 시작과 이어짐은 `ending`일 때처럼 물러난다. 끊겨서 생긴 알림은 `편집 계속`으로 끝났을 때만 띄운다. 가져오기의 것은 `importCut`이다: "기존 코드 가져오기가 편집 종료 때문에 중간에 멈췄습니다. 이어서 할 수 없습니다. 비어 있는 새 저장소에서 다시 가져오세요."
  - 컨테이너 창의 로그아웃도 이 단계를 거친다(같은 `requestStop`). `편집 계속`을 고르면 로그아웃하지 않는다. 문서의 로그아웃 행에 적는다.
  - `WS.flush`의 답에는 상한을 두지 않는다. 최소화한 창에서는 늦게 온다. 바깥 한계는 두 단추와 만료다. 시간표의 저장(2초)은 그대로 둔다. 이 단계 뒤에 고친 편집기가 있을 수 있다.
  - 문구. `endWriting`: "남은 변경 n개를 저장소에 쓰는 중입니다. 다 쓰면 편집을 끝냅니다."(모름이면 "n개" 없이). `endWritingStuck`: "n개를 쓰지 못하고 있습니다. 작업 공간 알림을 확인하세요". 고르는 목록의 ID는 `endWritingChoice`.
- [ ] **Step 6: 문서.** 단계와 두 단추, 시간표 앞이라는 것. 한계: 이름 때문에 쓸 수 없는 파일은 고칠 때까지 남은 수에 든다.
- [ ] **Step 7: 통과를 본다.** 같은 명령, `pnpm typecheck`, `pnpm build` → PASS. 커밋: `feat(ext-ui): 세션 끝 Task 10 편집 종료가 남은 변경을 마저 쓰고 끝낸다`.

---

### Task 11: 실측 하네스

근거: 설계 8장 E1–E4.

**Files:**
- Modify: `packages/ext-ui/src/dev-queue.ts`, `dev-harness.ts`, `test/dev-queue.test.ts`, `scripts/e2e/README.md`
- Create: `scripts/e2e/m3b/queue-se-e1.json`, `queue-se-e2.json`, `queue-se-e3.json`, `queue-se-e4.json`

**Interfaces:**
- Consumes: `minimize-window`(Task 1), `endNotice`(Task 8), `isEndSignalName`(Task 9), 단추 ID와 `WriteOutView`(Task 10)
- Produces: `stopEditing`의 새 필드 `expectKept?: true`(창이 바뀌지 않고 기록이 남아야 성공), `again?: { afterMs: number; choice: 'now' | 'keep' }`(단계 도중에 명령을 다시 불러 고른다). 기록 줄 `{ type: 'writeOut', kind, left, atMs }`. `endNoticeFlags(text): { kept: boolean; lost: boolean; unconfirmed: boolean }`. `hostFiles`의 `outbox` 결과에 `signal` 수.

- [ ] **Step 1: 실패하는 시험.** `expectKept with switchTimeoutMs is an error`, `switchesWindow is false for expectKept`, `end notice flags`(`endNotice`가 만든 글로 시험한다), 네 큐가 해석된다(있는 시험이 모든 큐를 본다).
- [ ] **Step 2: 실패를 본다.** `pnpm --filter sbuild-ui test test/dev-queue.test.ts` → FAIL.
- [ ] **Step 3: 구현.** 상태 표시줄의 글과 안내의 글은 기록하지 않고 위의 값만 남긴다. README의 최소화 금지에 E3의 예외를 적는다. 컨테이너 안의 변경은 창을 거치지 않는 `containerCheck`로 만든다.
- [ ] **Step 4: 통과를 본다.** 같은 명령, `pnpm --filter sbuild-ui package` 뒤 `node scripts/check-dev-hooks.mjs` → PASS. 커밋: `test(e2e): 세션 끝 Task 11 실측 큐`.

---

### Task 12: 실측 E1–E4, 보고서, 마무리

근거: 설계 8장.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-session-end-e2e.md`
- Modify: `docs/extension.md`("알려진 한계"의 수), 설계(상태, `**[구현]**` 문단)

- [ ] **Step 1: 측정.** Cursor와 VS Code에서 한 번씩, 편집기는 하나씩 띄운다. 옛 판은 Task 2 직전 커밋의 worktree에서 만든 VSIX다. 실측 전에 떠 있던 `gpg-agent`를 적어 둔다(AGENTS.md "환경").

| | 하는 일 | 통과 |
|---|---|---|
| E1 | 파일 3,000개 클론, `writeFile` 직후 `stopEditing`, 다시 시작. 옛 판과 새 판 3회씩 | 새 판은 3회 모두 그 내용의 해시가 다음 시작에 있고, 임시본에서 온 것이 아니다: 끝 로그가 `write-out: done … left=0`과 `files=0/0`, 다음 `WS.start done`이 `drafts=0/0/0/0`. 옛 판의 결과는 적기만 한다 |
| E2 | 파일 1,000개를 바꾸고 `stopEditing`. 답 없이, `지금 끝내기`, `편집 계속`(`expectKept`) 한 번씩. 3초 안에 다 써서 알림이 뜨지 않으면 5,000개로 늘린다 | 답 없이: `left`가 줄어 0이 되고 끝나며 E1의 세 줄이 같다. `지금 끝내기`: 다음 시작에 새 내용으로 있는 수와 `files=`의 `lost`를 더하면 바꾼 수이고, `lost`가 `?`가 아니고, 사본 0, 안내의 값(`endNoticeFlags`)이 그 줄과 맞는다. `편집 계속`: 세션이 이어지고 끝에 모두 클론에 있다. 알림은 `endWriting` 하나다 |
| E3 | 최소화 5분 뒤 300개를 바꾸고, 그 가운데 30개는 끝날 때까지 10초마다 새 내용으로 다시 쓴다. `onprem.mjs admin disable`. 끝나면 창을 되돌리고 계정을 살려 다시 시작 | 끝내기를 시작한 로그 줄부터 30초 안에 컨테이너가 없다. 다음 시작에 270개는 마지막 내용이다. 다시 쓰던 30개는 글에 쓴 시각을 넣어 두고, 되살아난 글의 시각에 10초를 더하면 끝내기를 시작한 때보다 뒤다(끝 단계가 이미 봉인한 뒤의 쓰기는 들지 않아도 맞다). 사본 0. 안내는 `unconfirmed` |
| E4 | 바꾼 것이 없는 끝내기 10번씩, 옛 판과 새 판. 새 판은 파일 50,000개 클론에서도 3번 | `write-out`의 `ms`와 `cleanup`의 합의 중앙값이 옛 판의 `cleanup`보다 0.5초 넘게 늘지 않는다. 알림 0. 50,000개: 3번 모두 `files=0/0`, 알림 0(S3에서 `lstat`이 2초를 넘었으면 알림은 보지 않는다), 시간은 적기만 한다 |

- [ ] **Step 2: 통과하지 못한 것을 고친다.** 고침마다 `master`에서 딴 `fix(…)` PR 하나다(실패하는 시험, 비어 있는 다음 판 번호). 병합한 뒤 VSIX를 새로 만들어 그 측정과 E4를 다시 잰다. 보고서 PR에는 문서만 든다. E3이 S1과 다른 까닭으로 틀리면 요청자에게 알린다.
- [ ] **Step 3: 정리.** 격리 프로필(`m3b.mjs cleanup`), 컨테이너와 볼륨, 서버(`onprem.mjs down`). 기본 WSL 배포판이 아직 돌면 요청자에게 알린다.
- [ ] **Step 4: 보고서와 마무리.** 조건, 결과 표, 한계, 정리를 적고, "계획에서 정한 값"의 굵은 것이 설계에 모두 옮겨졌는지 본다. 커밋: `docs(report): 세션 끝 Task 12 실측 E1–E4`.
