# M2 편집 핵심 기술 검증 (스파이크) 보고서

**실패 항목: 4번 평문 누출 — 설계 7장의 원래 설정(`files.hotExit: "off"` + `workbench.localHistory.enabled: false`)으로는 저장하지 않은 편집 내용과 파일 이름이 에디터 백업 파일로 호스트에 남는다(Cursor, VS Code 모두).** 수용 예외가 아니므로 원래 설계 기준으로는 실패다.

- 요청자에게 돌아가 대안 B(작업 공간 자동 저장)로 결정받았다(2026-10-31). 대안 B를 적용한 실측에서는 남은 발견이 모두 수용 예외 위치에 있다. 설계 7장, 9장, 10장, 11장, 13장을 같은 PR에서 고쳤다.
- 대안과 비용:

| 대안 | 실측 결과 | 비용 |
|---|---|---|
| A. 사용자 설정에 `files.hotExit: "off"` | **효과 없음.** 강제 종료 시 백업이 그대로 생김(두 에디터) | 사용자 전역 설정을 바꿔야 함. 그래도 막지 못함 |
| B. 작업 공간 설정 `files.autoSave: "afterDelay"`, `files.autoSaveDelay: 1000` **(채택)** | **백업 0건**(두 에디터). 마지막 편집 후 5초 이상 지나 강제 종료한 조건이다. 아래 남은 위험 참고 | 1초마다 저장되므로 저장을 감지하는 도구(핫 리로드 등)가 자주 돈다(예상, 미실측). VS Code 문서상 `afterDelay` 자동 저장에서는 `editor.formatOnSave`가 돌지 않는다(미실측). 저장할 때마다 재암호화하므로 호스트 저장소 쓰기가 잦다 |
| C. 백업 폴더를 확장이 주기적으로 지움 | 시도 안 함 | 지우기 전까지 평문이 디스크에 있음. 경쟁 상태. 채택 불가로 판단 |

`files.hotExit`는 작업 공간 범위로 설정할 수 없다(VS Code가 작업 공간 값을 무시하고, `inspect()`의 `workspaceValue`가 비어 있음을 확인).

**대안 B의 남은 위험 (미실측):**

- **설정 적용 전 편집.** VS Code는 연결 후 약 3초 뒤에 작업 공간 설정을 적용했다. 그 전에 한 편집은 자동 저장 대상이 아니므로 백업될 수 있다.
- **제목 없는 새 편집기(Ctrl+N).** 파일 경로가 없어 자동 저장이 돌지 않는다. 따라서 백업 대상으로 남을 가능성이 크다(VS Code 동작에 근거한 추정).
- **마지막 편집 직후의 강제 종료.** 마지막 편집 후 1초 안에 강제 종료하는 경우는 재지 않았다.

이 세 경우는 설계 11장 8번 완료 조건에서 실측한다.

---

## 요약

| 항목 | 결과 | 한 줄 |
|---|---|---|
| 1. 창 전환 | 통과 | 확장의 `vscode.openFolder`로 컨테이너 창과 로컬 창을 오간다. 컨테이너의 `/root`, `/tmp` tmpfs에 `exec`가 필요 |
| 2. 확장 실행 위치 | 통과(조건부) | 작업 공간 확장이 컨테이너 안(linux)에서 돌고, UI 확장과 명령으로 비밀값을 메모리로 주고받는다. 설치 방법은 에디터마다 다름 |
| 3. 언어 서버 | 통과 | gopls, basedpyright 모두 자동완성·정의 이동·오류 표시가 tmpfs에서 동작. `docker diff` 비어 있음 |
| 4. 평문 누출 | **원래 설정 실패 / 자동 저장 적용 시 통과** | 위 첫 줄 참고 |
| 5. 성능 | 통과 | 편집 시작 예상: Cursor 약 38초, VS Code 약 40초(서버 캐시 볼륨 사용) |

## 환경

- Windows 11 (10.0.26300), PowerShell 5.1, Node v22.18.0, Docker 29.9.2 (WSL2 엔진)
- Cursor 3.27.14, VS Code 1.143.1. 둘 다 격리 프로필(`--user-data-dir`, `--extensions-dir`)로 실행했다. 사용자 기본 프로필은 건드리지 않았다.
- 이미지: `sbuild-spike-go:1` (golang:1.24-bookworm + gopls v0.18.1), `sbuild-spike-python:1` (python:3.12-slim-bookworm + basedpyright 1.40.2)
- 재현 명령: `spikes/m2-editor/README.md`

### 증거 보관에 대해

- 확장 로그(`ext-log.jsonl`)와 검색 결과(`scan-*.json`)는 저장소 밖 작업 폴더에 있다. 이 보고서에 필요한 값은 모두 옮겨 적었다.
- 스크린샷은 커밋하지 않았다. 4번 항목의 일부 스크린샷에 표식이 화면에 찍혀 있기 때문이다.

---

## 1. 창 전환 — 통과

**방법.** 스파이크 UI 확장(`ext/ui`)이 단계 큐를 읽어 실행하고 결과를 JSON 로그로 남긴다. 클릭 자동화는 쓰지 않았다.

**컨테이너 실행 조건.**

```
docker run -d --rm --name sbuild-spike-go --label sbuild.spike=1 --read-only \
  --tmpfs /workspace:exec,size=1g --tmpfs /root:exec,size=1g --tmpfs /tmp:exec,size=512m \
  sbuild-spike-go:1
tar -cf - -C <src> . | docker exec -i sbuild-spike-go tar -x -C /workspace
```

- 계획서의 `--tmpfs /root --tmpfs /tmp`(옵션 없음)는 `noexec`로 마운트된다(`/proc/mounts`로 확인). 에디터 서버를 `/root/.cursor-server/bin/<commit>/bin/cursor-server`에서 실행하다 `Permission denied`로 연결이 실패한다. **`exec`가 필수다.**
- `/root/.cursor-server`는 458MB였다. `/root` tmpfs는 1GB 이상으로 잡는다.

**URI 형식.** `vscode-remote://attached-container+<hex>/workspace`. `<hex>`는 JSON `{"containerName":"/<컨테이너 이름>"}`의 UTF-8 바이트를 소문자 16진수로 쓴 것이다. 이름 앞에 `/`가 붙는다. `Uri.toString()`은 `+`를 `%2B`로 바꿔 쓴다.

**결과.**

| 경로 | Cursor | VS Code |
|---|---|---|
| (a) CLI `--folder-uri` | 됨. 단, 로그인한 Cursor 3.27은 "Cursor Agents" 창을 열고 `--folder-uri`를 무시한다. `--classic`을 붙여야 폴더가 열린다. 실행 후 8.05초에 UI 확장 활성화(당시 진행 기록 값. 실행 시각 파일은 이후 회차에서 덮어써져 다시 확인할 수 없음) | 됨 |
| (b) 로컬 창 → 컨테이너 창, `vscode.openFolder(uri)` | 4.9초 | 12.1초 |
| (c) 컨테이너 창 → 로컬 창, `vscode.openFolder(Uri.file(...))` | 4.3초, 7.2초 | 6.7초, 2.4초 |

시간은 명령 실행부터 새 창에서 UI 확장이 활성화될 때까지다. 모두 같은 창을 재사용했다(`forceNewWindow: false`). `docker diff`는 모든 경우 비어 있었다.

**관찰.** Cursor는 연결할 때 호스트의 `~/.gitconfig` 내용과 SSH `known_hosts`를 컨테이너 설치 스크립트로 넘긴다. 소스 평문은 아니지만 비밀값 정책에서 알아 둘 사항이다.

## 2. 확장 실행 위치 — 통과(조건부)

**방법.** 확장 두 개를 만들었다.

- `ext/ui`: `extensionKind: ["ui"]`
- `ext/ws`: `extensionKind: ["workspace"]`. 실행 위치(`process.platform`, `os.hostname()`, `execPath`)를 돌려주고, 비밀값을 받아 길이와 SHA-256만 돌려준다.

**결과.**

| | Cursor | VS Code |
|---|---|---|
| 처음 연결 시 작업 공간 확장 | 없음(15초 동안 명령 미등록) | 없음 |
| 설치 방법 | UI 확장에서 `workbench.extensions.installExtension`에 VSIX `Uri.file`을 넘김. 118ms에 성공했고 창을 다시 열지 않아도 바로 활성화됨 | 같은 명령이 끝나지 않았다(성공 로그 없음, 큐 정지). 컨테이너 안의 VS Code 서버 CLI로 VSIX를 설치하고 창을 다시 연 뒤 동작함 |
| 작업 공간 확장 위치 | `linux`, 컨테이너 호스트 이름, `/root/.cursor-server/bin/<commit>/node` | `linux`, 컨테이너 호스트 이름, `/root/.vscode-server/bin/<commit>/node` |
| UI 쪽 위치 | `win32`, PC 이름 | `win32`, PC 이름 |
| UI → 작업 공간 비밀값 전달(32바이트, `executeCommand`) | base64 문자열 4.6ms, `Uint8Array` 4.1ms | base64 문자열 122.8ms, `Uint8Array` 88.7ms |

- `Uint8Array`는 받는 쪽에 `ArrayBuffer`로 도착한다. 양쪽 SHA-256이 일치했다.
- VS Code의 Dev Containers 확장은 이미지별 연결 구성(`imageConfigs/<image>.json`)의 `extensions` 목록을 쓴다. 이 경로만으로 작업 공간 확장이 자동 설치되는지는 따로 떼어 검증하지 않았다(**NOT MEASURED**). M2-B에서 확인해야 한다.
- 서버 캐시 볼륨(5번)을 쓰면 확장도 `<server>/extensions` 볼륨에 남는다. 한 번 설치하면 다음 컨테이너에서도 바로 쓸 수 있다.

## 3. 언어 서버 — 통과

**방법.** 연결 창에서 UI 확장이 파일을 열고 `vscode.executeCompletionItemProvider`, `vscode.executeDefinitionProvider`를 호출했다. 오류가 나는 줄을 추가한 뒤 첫 오류 진단을 기다렸다.

| | Cursor | VS Code |
|---|---|---|
| Go (gopls) 자동완성 | 됨. 첫 호출 110,555ms(서버 초기화 포함) | 됨. 30ms (`Message`, `Shout`) |
| Go 정의로 이동 | 됨. 1,959ms | 됨. `greet/greet.go` 11행 |
| Go 오류 표시 | 됨(`compiler`) | 됨(`compiler`) |
| Python (basedpyright) | 첫 시도는 빈 결과(서버 준비 전). 두 번째에 자동완성 1,100ms(26개), 정의 이동, 오류 표시 모두 됨 | 첫 시도는 빈 결과. 두 번째에 자동완성 1,639ms(26개), 정의 `pkg/util.py`, 오류 표시 모두 됨 |
| `docker diff` | 비어 있음 | 비어 있음 |

언어 서버 캐시는 모두 tmpfs(`/root`, `/tmp`) 안에 쓰였다. M2-B 확장은 언어 서버가 준비될 때까지 기다리는 시간을 고려해야 한다.

## 4. 평문 누출 — 원래 설정 실패 / 자동 저장 적용 시 통과

### 방법

- **표식.** 실행할 때마다 무작위 값으로 만들었다. CONTENT-CANARY는 파일 내용에, NAME-CANARY는 Go 파일 이름(`<NAME-CANARY>.go`)에 넣었다.
  - 계획서의 고정 문자열은 쓰지 않았다. 그 문자열은 이미 계획서와 대화 기록에 있어서 검색 결과가 오염된다.
  - 표식 값은 이 보고서와 저장소 어디에도 적지 않았다.
- **절차** (편집 단계는 확장 명령으로 수행):
  1. 열기
  2. 편집
  3. 저장
  4. 전역 검색(`workbench.action.findInFiles`)
  5. 빠른 열기에서 이름 검색
  6. 저장하지 않은 편집 추가
  7. 에디터 프로세스 강제 종료(격리 프로필로 띄운 스파이크 인스턴스만). 모든 회차가 같은 단계 큐를 썼고, 마지막 편집 후 약 5초 뒤에 종료했다.
  8. 컨테이너 중지
- **회차.** 원래 설정, 자동 저장, 사용자 설정 hotExit off를 에디터별로 각각 돌렸다.
- **AI 채팅.** 별도 회차로, 자동 저장 구성에서만 Cursor로 수행했다. 원래 설정에서는 AI 단계를 수행하지 않았다. 스파이크 창의 채팅 입력란에 "Explain in one sentence what the currently open Go file does."를 넣었다. 전송은 요청자 승인을 받아 UI Automation으로 했으며, 스파이크 프로세스의 창인지 확인한 뒤 Enter를 보냈다. 응답이 온 것을 스크린샷으로 확인했다.
- **검색 위치.**
  - 호스트: `%APPDATA%\Cursor`, `%APPDATA%\Code`, `%LOCALAPPDATA%`(`%TEMP%` 포함), `~\.cursor`, `~\.vscode`, `~\.vscode-shared`, 스파이크 프로필 폴더, 스파이크 worktree
    - 마지막 회차(after-cursor-ai)에서는 `%APPDATA%` 전체로 넓혔다. 최근 항목과 점프 목록이 여기에 포함된다.
    - 빠른 모드의 기준 시각은 모든 회차에서 같다(표식 생성 2분 전). 그래서 마지막 회차가 앞선 회차의 변경도 함께 덮는다.
  - Docker 이름 있는 볼륨 4개(`sbuild-spike-{cursor,code}-{bin,ext}`)
  - 컨테이너 `docker diff`
- **검색 방식.**
  - 호스트는 `rg -uuu -a -l -F`로 UTF-8과 UTF-16LE 표식을 검색했다. 파일 이름에 NAME-CANARY가 들어간 파일도 따로 찾았다.
  - 볼륨은 `docker run --rm -v <vol>:/v alpine`에서 `grep -rl`과 `find -name`으로 검색했다.
  - 빠른 모드는 표식 생성 2분 전 이후에 바뀐 파일만 읽는다. 전체 모드는 모든 파일을 읽는다. 둘의 결과는 같았다(아래 부록의 final-full).
  - 자체 시험: 알려진 위치(UTF-16LE 파일, 원본 파일, 이름, 시험용 볼륨)에 표식을 둔 상태에서 5건을 모두 찾았다.
- **Cursor 스냅샷 저장소.** 프로필의 `snapshots\...\objects\pack\*.pack`은 zlib으로 압축된 Git 팩이라 문자열 검색으로는 찾을 수 없다. 임시 bare 저장소에서 `git cat-file --batch-all-objects`로 풀어서 검색했다.
  - 대상: 팩 65개, 객체 19,906개
  - 결과: 0건
  - 양성 대조: 표식을 담은 객체를 팩으로 만든 경우에는 찾았다.

### 결과

| 발견 위치 (프로필 기준) | 표식 | 만든 주체 | 설계 9장 분류 | 원래 설정 | 자동 저장 |
|---|---|---|---|---|---|
| `<프로필>\Backups\<hash>\vscode-remote\-<id>` | 내용 + 이름 | 에디터 hot exit 백업 (Cursor, VS Code) | **예외 아님** | **발견** | **0건** |
| `<프로필>\User\workspaceStorage\<hash>\state.vscdb-wal` | 이름, 내용 일부 | Cursor 자체 | 에디터 자체 기록 | 발견 | 발견 |
| `<프로필>\logs\<세션>\window<N>\exthost\anysphere.cursor-always-local\Filesync.log` | 이름 | Cursor 파일 동기화(색인) | 코드베이스 색인 | 발견 | 발견 |
| `<프로필>\User\globalStorage\state.vscdb`, `state.vscdb-wal` | 내용 + 이름 | Cursor AI 채팅 | AI 채팅 | 미실측(AI 단계 없음) | 발견 |
| Docker 볼륨 4개 | — | — | — | 0건 | 0건 |
| `docker diff` | — | — | — | 비어 있음 | 비어 있음 |
| `~\.cursor`, `%APPDATA%`의 최근 항목·점프 목록, 스냅샷 팩 | — | — | — | 0건 | 0건 |

`<프로필>`은 기본 설치에서 `%APPDATA%\Cursor` 또는 `%APPDATA%\Code`다. 이번 실측에서는 `--user-data-dir`로 지정한 폴더였다.

작업 공간 DB에서 표식이 발견된 파일은 모든 회차에서 `-wal`뿐이었다. SQLite가 체크포인트하면 내용이 본 파일(`state.vscdb`)로 옮겨진다(추정). 그래서 예외 목록에는 두 파일을 모두 적는다.

**DB 안의 위치** (표식이 든 행. 키 이름과 종류만 기록):

- Cursor 작업 공간 `state.vscdb`, 테이블 `ItemTable`:
  - 이름: `history.entries`, `workbench.explorer.treeViewState`, `memento/workbench.parts.editor`, `memento/workbench.editors.files.textFileEditor`
  - 내용(검색어): `memento/workbench.view.search`, `workbench.search.history`
- Cursor 전역 `state.vscdb`:
  - 테이블 `cursorDiskKV`:
    - `agentKv:blob:*`: 내용 + 이름. AI가 읽은 파일 내용이 평문으로 들어 있다.
    - `composerData:*`, `composerConvHeaders:*`, `bubbleId:*`: 이름
  - 테이블 `composerHeaders`: 이름
  - `composerData`에 `blobEncryptionKey` 필드가 있지만, 표식이 든 `agentKv:blob` 값은 평문이었다.

### 에디터 차이

- **VS Code:**
  - 원래 설정에서 발견된 것은 `Backups`뿐이다.
  - 작업 공간 `state.vscdb`(4개)에는 표식이 없었다. 다만 이번 절차는 강제 종료라서 정상 종료 때 상태를 쓰는 경로는 실측하지 않았다(**NOT MEASURED**). 같은 키 구조이므로 정상 종료 시 이름이 들어갈 수 있다고 보고 예외 목록에 넣는다.
- **Cursor:** `Backups`, 작업 공간 상태 DB, `Filesync.log`, AI 채팅 DB.

### 백업의 수명

- 강제 종료로 생긴 백업은 같은 작업 공간을 다시 열 때까지 남는다.
- 다시 열면 저장하지 않은 내용이 새 세션에 복원되고, 그 뒤 백업 파일은 사라졌다. 두 에디터 모두 관찰했다.
  - Cursor: after-cursor의 백업이 VAR-autosave-cursor 회차에서 사라졌다.
  - VS Code: after-code의 백업이 VAR-autosave-code 회차에서 사라졌다.
- 마지막 검색까지 남은 VS Code 백업은 VAR-userhotexit-code 회차에서 생긴 것이다. 그 뒤 VS Code로 같은 작업 공간을 다시 열지 않았다.

### 자동 저장의 적용 시점

VS Code는 연결 후 약 3초 뒤에 작업 공간 설정을 적용했다(`getConfig` 로그). 그 전에 입력한 내용은 자동 저장 대상이 아닐 수 있다. 위 "남은 위험"에 넣었다.

## 5. 성능 — 통과

**방법.**

- `gen-files.mjs`로 Go 파일 3,000개(합계 31.8MB)를 만들었다.
- 매 회 새 컨테이너를 띄웠다. 서버 실행 파일(`<server>/bin`)과 확장(`<server>/extensions`)은 이름 있는 볼륨에서 가져오고, 나머지는 tmpfs에 두었다.
- 측정한 시간:
  - **tar 시간:** 표준입력 tar 복사가 끝날 때까지
  - **연결 → 확장 활성화:** 창을 여는 명령부터 UI 확장이 활성화될 때까지
  - **연결 → 첫 진단:** 창을 여는 명령부터, 확장이 오류 줄을 넣은 뒤 첫 gopls 진단을 받을 때까지

| (5회 중앙값) | tar 시간 | 연결 → 확장 활성화 | 연결 → 첫 진단 |
|---|---|---|---|
| Cursor | 3,470ms | 24,869ms | 34,371ms |
| VS Code | 2,717ms | 26,642ms | 37,052ms |

원값(ms):

- Cursor
  - tar: 5136, 5201, 3470, 3061, 3152
  - 활성화: 24983, 30437, 24869, 20104, 18323
  - 진단: 45056, 50644, 34371, 29257, 29034
- VS Code
  - tar: 4780, 2623, 2857, 2717, 2630
  - 활성화: 35200, 27164, 26642, 26295, 25345
  - 진단: 47265, 38484, 35858, 37052, 35442

**복호화.** `bench-decrypt.mjs`로 M1 `encryptFile`로 암호화한 3,001개 파일을 `decryptFile`로 풀었다.

- 이 스크립트는 파일을 미리 메모리에 읽어 둔 뒤 복호화 시간만 잰다.
- 2026-10-28 측정: 중앙값 132.2ms
- 2026-10-31 재측정: 중앙값 34.2ms(885.5MB/s). 리뷰어 재실행에서는 35.2ms였다.
- 회차 간 차이의 원인은 분석하지 않았다. 예상 시간에는 큰 값을 쓴다.

**편집 시작 1회 예상 시간** (복호화 + tar + 연결부터 첫 진단까지):

- Cursor: 0.13 + 3.47 + 34.37 ≈ **38초**
- VS Code: 0.13 + 2.72 + 37.05 ≈ **40초**
- 빠진 것: 컨테이너 시작, 이름 복호화, 암호문 디스크 읽기. 모두 측정하지 않았다.

**서버 캐시 볼륨이 없을 때** (서버를 컨테이너에 새로 설치):

- VS Code: 같은 3,000개 파일 조건에서 연결까지 62.9초, 첫 진단까지 77.9초
  - 빈 볼륨에서 잰 값이다. `docker volume inspect` 기준으로 볼륨 생성은 02:53:31Z이고, 이 회차의 창 열기 명령은 02:53:42Z였다.
  - 캐시 볼륨을 쓰면 첫 진단까지 37.1초다(중앙값).
- Cursor: 같은 조건 **미실측**
  - 이전에 기록한 66.8초는 작은 예시 프로젝트로 앱 실행부터 잰 값이라 비교할 수 없다.
  - 3,000개 파일로 처음 잰 회차(warmup2)는 연결 60.8초, 첫 진단 169.6초였다. 다만 그 직전에 볼륨이 비어 있었는지 기록이 없다.

캐시 볼륨에서는 4번 검색 결과 표식이 0건이었다.

---

## M2-B 결정 사항

- **창 전환 방법:**
  - UI 확장에서 `vscode.openFolder(Uri.parse('vscode-remote://attached-container+<hex({"containerName":"/<name>"})>/workspace'), { forceNewWindow: false })`를 호출한다.
  - 돌아올 때는 `vscode.openFolder(Uri.file(<클론 경로>))`를 호출한다.
  - Cursor를 CLI로 열어야 하면 `--classic`을 붙인다.
- **컨테이너 조건:**
  - `--read-only`
  - `--tmpfs /workspace:exec`
  - `--tmpfs /root:exec,size=1g` 이상
  - `--tmpfs /tmp:exec`
  - 소스는 표준입력 tar로만 넣는다.
- **확장 구성:** 확장 두 개(UI 확장 `extensionKind: ["ui"]` + 작업 공간 확장 `extensionKind: ["workspace"]`)로 나눈다.
  - 비밀값은 UI → 작업 공간 `executeCommand`로 메모리로만 넘긴다(`Uint8Array` 가능).
  - 작업 공간 확장 설치: Cursor는 UI 확장의 `workbench.extensions.installExtension`(VSIX)을 쓴다. VS Code는 서버 CLI 설치가 확인된 방법이다. `imageConfigs` 자동 설치는 M2-B에서 확인한다.
- **Python 언어 서버:** basedpyright. 두 에디터에서 모두 동작했다.
- **에디터 서버 실행 파일 캐시 볼륨:** 사용한다.
  - `<server>/bin`, `<server>/extensions`를 에디터별 이름 있는 볼륨으로 둔다.
  - VS Code는 첫 진단까지 77.9초에서 37.1초로 준다. Cursor의 캐시 없는 같은 조건 값은 미실측이다.
  - 볼륨에서 표식은 0건이었다.
- **누출 검사 도구:** 이번에 쓴 검색 스크립트는 저장소 밖에 있다. M2-B에서 표식이 들어가지 않은 형태로 저장소에 옮긴다. 설계 11장 9번 재실측에 쓴다.
- **에디터 설정(설계 7장 변경):** 작업 공간 설정으로 다음 세 값을 적용한다. `files.hotExit`는 쓰지 않는다(작업 공간 범위 불가, 사용자 범위로도 효과 없음).
  - `files.autoSave: "afterDelay"`
  - `files.autoSaveDelay: 1000`
  - `workbench.localHistory.enabled: false`
  - 작업 공간 설정을 어디에 둘지는 M2-B에서 정한다. 이번 실측은 `/workspace/.vscode/settings.json`에 두었으며, 이 경우 프로젝트 파일과 섞인다.
- **수용 예외 위치 목록:** 아래 표. 운영 문서로 옮긴다.

### 수용 예외 위치 목록

| 위치 (Windows 기본 설치) | 들어가는 평문 | 만든 주체 | 근거 (설계 9장) |
|---|---|---|---|
| `%APPDATA%\Cursor\User\globalStorage\state.vscdb`, `state.vscdb-wal` — `cursorDiskKV`의 `agentKv:blob:*`, `composerData:*`, `composerConvHeaders:*`, `bubbleId:*`, 테이블 `composerHeaders` | AI가 읽은 파일 내용, 파일 이름 | Cursor AI 채팅 | AI 채팅 |
| `%APPDATA%\Cursor\User\workspaceStorage\<hash>\state.vscdb`, `-wal`(이번 발견은 `-wal`) — `history.entries`, `workbench.explorer.treeViewState`, `memento/workbench.parts.editor`, `memento/workbench.editors.files.textFileEditor`, `memento/workbench.view.search`, `workbench.search.history` | 파일 이름, 검색어 | Cursor 자체 | 에디터 자체 기록 |
| `%APPDATA%\Cursor\logs\<세션>\window<N>\exthost\anysphere.cursor-always-local\Filesync.log` | 파일 이름 | Cursor 파일 동기화(색인) | 코드베이스 색인 |
| `%APPDATA%\Code\User\workspaceStorage\<hash>\state.vscdb` | 파일 이름, 검색어(추정, 이번 절차에서는 0건) | VS Code 자체 | 에디터 자체 기록 |
| Cursor 서버로의 전송(AI, 색인) | 내용, 이름 | Cursor | AI, 색인 업로드. 네트워크 내용은 실측하지 않음 |

**예외가 아니어서 막아야 하는 위치:** `%APPDATA%\{Cursor,Code}\Backups\<hash>\vscode-remote\-<id>`(hot exit 백업). 자동 저장 설정으로 막는다. 확장은 사용자가 자동 저장을 끄거나 지연을 늘리면 경고한다.

---

## 한계

- LevelDB `.ldb`(snappy 압축)와 Chromium 디스크 캐시의 압축된 항목은 풀어서 검색하지 않았다. 압축되지 않은 부분만 검색됐다.
- Docker 가상 머신 디스크(`*.vhdx`)는 검색하지 않았다. 볼륨은 따로 검색했다.
- 작업 폴더 `D:\sbuild-spike-work`는 표식 원본이 있는 곳이라 검색에서 뺐다.
- 호스트 `%APPDATA%` 전체는 마지막 회차에서만 검색했다(위 "검색 위치").
- 읽지 못한 파일은 다른 앱의 쿠키, 토큰 캐시, 잠금 화면 설정 같은 사용 중 파일이었다(부록).
- 네트워크로 나가는 내용(AI, 색인)은 측정하지 않았다.
- VS Code의 정상 종료 경로는 측정하지 않았다.

## 사고 기록

- 4번의 Git 양성 대조 중, Git의 줄 끝 변환 경고가 NAME-CANARY가 든 경로를 에이전트 도구 출력에 한 번 그대로 찍었다. 그 출력은 AI 대화 기록에 들어갔다.
- 표식은 무작위 값이라 실제 비밀은 아니다. 직후 `~\.cursor`를 검색해 0건을 확인했고, 다시 실행할 때는 출력을 모두 가렸다.
- 시사점: 에이전트가 실행한 명령의 출력도 AI 전송 경로다. 이는 설계 9장의 AI 예외에 포함된다.

---

## 부록: 검색 결과 전체

검색 스크립트는 저장소 밖 작업 폴더에 있다. 아래는 결과 파일(`scan-<태그>.json`)의 요약이다.

- 경로의 사용자 폴더는 `~`로 줄였다.
- 표식이 든 경로 부분은 `<NAME-CANARY>`로 가렸다.
- "새 발견"은 그 회차에 처음 나타난 것만 적었다.

| 태그 | 모드 | 읽은 파일 | 볼륨 | `docker diff` | 발견 | 비고 |
|---|---|---|---|---|---|---|
| selftest-full / selftest-quick | 전체 / 빠른 | 전부 / 4 | 시험용 1 | — | 5 / 5 | 양성 대조. 원본, UTF-16LE, 이름, 볼륨 내용·이름 모두 찾음 |
| baseline | 빠른 | 2,565 | 4 | — | 0 | 표식 생성 후, 에디터 실행 전 |
| after-cursor | 빠른 | 4,684 | 4 | 0 | 3 | 원래 설정, Cursor |
| after-code | 빠른 | 4,750 | 4 | 0 | 4 | 원래 설정, VS Code. 새 발견: `code-ud\Backups` |
| VAR-autosave-cursor | 빠른 | 4,851 | 4 | 0 | 4 | 자동 저장. **Cursor 백업 0건**. 새 발견은 `Filesync.log`(새 세션)뿐 |
| VAR-autosave-code | 빠른 | 4,882 | 4 | 0 | 3 | 자동 저장. **VS Code 백업 0건** |
| VAR-userhotexit-cursor | 빠른 | 4,958 | 4 | 0 | 5 | 사용자 설정 hotExit off. **Cursor 백업 다시 생김** |
| VAR-userhotexit-code | 빠른 | 4,992 | 4 | 0 | 6 | 사용자 설정 hotExit off. **VS Code 백업 다시 생김** |
| final-full | 전체 | 전부 | 4 | — | 6 | 빠른 모드 결과와 같음. 호스트 범위는 앞 회차와 같음(`%APPDATA%`는 Cursor, Code만) |
| after-cursor-ai | 빠른 | 13,910 | 4 | 0 | 10 | 자동 저장 + AI 채팅. 호스트 범위를 `%APPDATA%` 전체로 넓힘. 새 발견: 전역 `state.vscdb`, `-wal`, `Filesync.log` 3개. Cursor 백업은 앞 회차 것이 복원되며 사라짐 |

after-cursor 발견:

```
host | name         | 9684    | <spike>\cursor-ud\logs\20261031T130000\window1\exthost\anysphere.cursor-always-local\Filesync.log
host | content,name | 492     | <spike>\cursor-ud\Backups\d2bd6212d78722c62ad28a96dace9693\vscode-remote\-<id>
host | content,name | 1005312 | <spike>\cursor-ud\User\workspaceStorage\d7b436a0d886b0944124ac5e349022d0\state.vscdb-wal
```

after-cursor-ai 발견:

```
host | content,name | 492     | <spike>\code-ud\Backups\d2bd6212d78722c62ad28a96dace9693\vscode-remote\-<id>   (VAR-userhotexit-code에서 남은 것)
host | name         | 9684    | <spike>\cursor-ud\logs\20261031T130000\...\Filesync.log
host | name         | 4188    | <spike>\cursor-ud\logs\20261031T182947\...\Filesync.log
host | name         | 4083    | <spike>\cursor-ud\logs\20261031T183559\...\Filesync.log
host | name         | 7232    | <spike>\cursor-ud\logs\20261031T215726\...\Filesync.log
host | name         | 3855    | <spike>\cursor-ud\logs\20261031T220757\...\Filesync.log
host | name         | 3773    | <spike>\cursor-ud\logs\20261101T010837\...\Filesync.log
host | content,name | 1376112 | <spike>\cursor-ud\User\workspaceStorage\d7b436a0d886b0944124ac5e349022d0\state.vscdb-wal
host | content,name | 4799832 | <spike>\cursor-ud\User\globalStorage\state.vscdb-wal
host | content,name | 3780608 | <spike>\cursor-ud\User\globalStorage\state.vscdb
```

`<spike>`는 `D:\sbuild-spike-profiles`(격리 프로필 폴더)다.

읽지 못한 파일(after-cursor-ai, 18개)은 모두 다른 앱이 잠근 파일이다. Chrome, Slack, Notion, Grok Bot, Windows WebView의 `Network\Cookies`(`-journal` 포함), `Microsoft\TokenBroker\Cache\*.tbres`, `Microsoft\Windows\WebCache\V01*.log`, 잠금 화면 `settings.dat`, 배경 화면 캐시 등이다. Cursor와 VS Code 파일은 없다.
