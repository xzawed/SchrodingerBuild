# 끝까지 도는 실측 하네스

온프레미스 compose 위에서 `sbuild-ui` 개발 빌드를 격리 프로필로 띄우고, 개발 하네스가 단계 큐를 실행해 결과를 JSONL로 남긴다. 계획: `docs/superpowers/plans/2026-11-01-m2b1-extension-sync-dev-container.md` Task 6, `docs/superpowers/plans/2026-11-03-m2b2-drafts-ignored-config.md` Task 6, `docs/superpowers/plans/2026-11-04-m2b3-rekey-import.md` Task 6, `docs/superpowers/plans/2026-11-10-m2b4-leak-final.md` Task 1–4.

## 준비

- Docker Desktop, Node 22, pnpm, git
- 저장소 루트에 `.env`와 `secrets/`가 없어야 한다. `onprem.mjs`는 둘 중 하나라도 있으면 덮어쓰지 않고 멈춘다.
- 이미지 빌드에 프록시가 필요한 PC는 `SBUILD_BUILD_PROXY`를 설정한다(예: `http://http.docker.internal:3128`).
- 기본 개발 이미지(`sbuild-dev-<언어>:<sbuild-ui 버전>`)는 없으면 제품이 편집을 시작하면서 만든다. 그 시간이 큐의 시작 상한에 들어가므로, 재기 전에 만들어 두려면 `node scripts/pack-dev-images.mjs <저장소 밖 폴더>`를 돌린다(일곱 언어, 묶음 파일도 함께 생긴다).
- 편집기 위치: M3-B 드라이버(`m3b.mjs`)의 기본값은 `C:\cursor\Cursor.exe`(CLI `C:\cursor\resources\app\bin\cursor.cmd`)와 `C:\Microsoft VS Code\Code.exe`(CLI `C:\Microsoft VS Code\bin\code.cmd`)다. 다른 곳에 깔았으면 `SBUILD_E2E_CURSOR`, `SBUILD_E2E_CURSOR_CLI`, `SBUILD_E2E_CODE`, `SBUILD_E2E_CODE_CLI`로 준다.
- 공식 배포판(zip)을 `%TEMP%` 아래에 풀어 쓰면 측정 중에 파일이 지워질 수 있다. 풀린 파일의 수정 시각이 빌드한 날이라 오래된 임시 파일로 보이기 때문으로 짐작한다(2026-12-28). 다른 곳에 풀거나, 푼 뒤 수정 시각을 지금으로 바꾼다.
- 컨테이너 안에서 이름 풀이가 막히는 PC는 프록시를 준다. 이미지 빌드에는 `SBUILD_BUILD_PROXY`로, 격리 프로필에는 `m3b.mjs prepare --proxy <URL>`로 준다. 이 저장소를 만든 PC는 VPN의 DNS 때문에 막혔다. 거기서는 Docker Desktop이 컨테이너에 주는 HTTP 프록시 `http://http.docker.internal:3128`로 풀렸다. 다른 PC에서는 그 주소에 프록시가 있는지 먼저 확인한다.

## 실행 순서

1. 서버와 계정을 만든다.

   ```powershell
   node scripts/e2e/onprem.mjs up
   ```

   - compose 프로젝트 `sbuild-e2e`, 서버 `http://127.0.0.1:8080`, `MAIL_TRANSPORT=log`
   - 관리자 `admin`, 개발자 `dev1`·`dev2`(초대 흐름), 프로젝트 하나(개발자 둘이 멤버)
   - 비밀번호와 OTP 비밀은 `%TEMP%\sbuild-e2e\accounts.json`에만 쓴다. 화면에는 상태 코드만 나온다.
   - 스크립트가 쓴 OTP 단계는 `%TEMP%\sbuild-e2e\totp-steps.json`에 남는다. 서버는 이미 쓴 단계를 거부한다.

2. 개발 빌드 VSIX를 만든다.

   ```powershell
   pnpm --filter sbuild-ui package:dev    # packages/ext-ui/dist/sbuild-ui-dev.vsix
   ```

   기본 빌드(`package`)에는 하네스가 없다. `node scripts/check-dev-hooks.mjs`가 두 기본 번들에서 개발 훅을 찾고, 있으면 종료 코드 1이다.

3. 격리 프로필로 에디터를 띄운다. 사용자 프로필과 섞이지 않도록 `--user-data-dir`와 `--extensions-dir`를 `%TEMP%\sbuild-e2e\profiles` 아래로 준다.

   ```powershell
   $p = "$env:TEMP\sbuild-e2e\profiles\cursor"
   $cli = 'C:\cursor\resources\app\bin\cursor.cmd'
   & $cli --user-data-dir "$p-ud" --extensions-dir "$p-ext" --install-extension packages\ext-ui\dist\sbuild-ui-dev.vsix --force
   & $cli --user-data-dir "$p-ud" --extensions-dir "$p-ext" --install-extension anysphere.remote-containers
   $env:SBUILD_DEV_SCRIPT = "$env:TEMP\sbuild-e2e\queue-m2.json"   # 단계 큐
   $env:SBUILD_DEV_LOG = "$env:TEMP\sbuild-e2e\m2.jsonl"          # 결과
   Start-Process 'C:\cursor\Cursor.exe' -ArgumentList "--user-data-dir `"$p-ud`" --extensions-dir `"$p-ext`" `"$clone`""
   ```

   - 첫 실행 전에 격리 프로필의 `User/settings.json`(`"$p-ud\User\settings.json"`)에 `"update.mode": "none"`을 넣는다. M2-B2 Task 5 실측 때 격리 인스턴스가 시작한 Cursor 백그라운드 업데이트로 창이 Agents 창으로 바뀌었고, `User/globalStorage/storage.json`에 `windowsState.lastActiveWindow.uiState.glassMode: true`가 남았다. 그렇게 되었으면 격리 인스턴스를 닫고 그 값을 `false`로 고친다.

     ```json
     { "update.mode": "none" }
     ```

   - 새 프로필에는 Dev Containers 확장이 없다. 없으면 편집 시작이 `containersExtensionMissing`으로 멈춘다. VS Code는 `ms-vscode-remote.remote-containers`를 설치한다.
   - 격리 인스턴스가 이미 떠 있으면 새 실행은 그 인스턴스로 넘어가고 환경변수는 이전 값 그대로다. 측정마다 격리 창을 닫고 다시 띄운다.

   VS Code는 `code.cmd`를 같은 인자로 쓴다. 하네스는 두 환경변수가 모두 있을 때만 동작하고, `SBUILD_DEV_ACCOUNTS`가 없으면 `%TEMP%\sbuild-e2e\accounts.json`을 읽는다.

4. 측정 중 서버 조작:

   ```powershell
   node scripts/e2e/onprem.mjs env EDIT_SESSION_TTL_SEC=180      # M5a: .env를 고치고 서버를 다시 만든다
   node scripts/e2e/onprem.mjs admin disable dev1                # M5b: 응답 시각(at=ms)을 찍는다
   node scripts/e2e/onprem.mjs admin enable dev1
   node scripts/e2e/onprem.mjs admin remove-member dev1          # M2-B2 N2: 멤버 제거(편집 세션 폐기 + 키 교체), newVersion을 찍는다
   node scripts/e2e/onprem.mjs admin add-member dev1             # 다시 멤버로 넣는다
   docker compose -p sbuild-e2e stop server                      # M5c
   docker compose -p sbuild-e2e start server
   ```

   - `admin` 명령은 모두 상태 코드와 응답을 받은 시각(`at=ms`)을 찍는다.
   - `remove-member`는 `DELETE /admin/projects/:id/members/:userId`, `add-member`는 `POST /admin/projects/:id/members`(본문 `{ userId }`)다. 프로젝트 ID와 사용자 ID는 `accounts.json`에서 읽는다.

### M2-B3 서버 조작

`--project`가 없으면 `accounts.json`의 기본 프로젝트다. `up`은 그 프로젝트를 `projects.e2e`에도 적는다. 비밀번호·토큰·키는 화면에 나오지 않는다. 편집 세션 발급 응답의 DEK와 이름용 키는 받자마자 버린다.

```powershell
node scripts/e2e/onprem.mjs admin rotate [--project <name>]
node scripts/e2e/onprem.mjs admin destroy <version> [--project <name>] [--force]
node scripts/e2e/onprem.mjs admin create-project <name>
node scripts/e2e/onprem.mjs admin audit <action> [--project <name>] [--since <ms>]
node scripts/e2e/onprem.mjs lease <account> acquire
node scripts/e2e/onprem.mjs lease <account> release
node scripts/e2e/onprem.mjs heartbeat <account>
```

- `rotate`는 `POST /admin/projects/:id/keys/rotate`. 버전과 `at=ms`를 찍는다.
- `destroy`는 `POST /admin/projects/:id/keys/:version/destroy`. `at=ms`를 찍는다. 재암호화가 끝나지 않은 프로젝트면 서버가 `409 REKEY_REQUIRED`로 거부한다. 교체하고 바로 파기하는 시나리오(M2-B3 R6)에는 `--force`를 붙인다.
- `create-project`는 프로젝트를 만들고 dev1·dev2를 넣은 뒤 `accounts.json`의 `projects.<name>`에 ID를 적는다.
- `audit`는 HTTP가 아니라 `docker compose exec -T postgres psql`로 `audit_log`를 읽는다. 행마다 `at`(ms)·`result`와, detail에 있으면 `version`·`rekeyRequired`만 찍는다.
- `lease acquire`는 그 계정으로 로그인해 새 클론 ID의 편집 세션을 받고 재암호화 점유를 얻는다. 토큰은 `accounts.json`의 `leaseTokens.<account>`에만 둔다. `release`는 점유를 풀고 세션을 끝낸 뒤 토큰을 지운다. `down`도 남은 토큰을 파일에서 지운다.
- `heartbeat`는 그 토큰으로 `rekeyRequired`와 `activeVersion`만 찍는다.

## 단계 큐

형식은 `packages/ext-ui/src/dev-queue.ts`의 `parseQueue`가 정한다. `{ "runId": "...", "defaults": {...}, "steps": [...] }`이고, 단계마다 `window`(`local`·`container`), `continueOnFail`, `answers`를 줄 수 있다.

- 새 프로필이 처음 로그인하는 서버를 묻는 모달(`serverConfirm`)에는 하네스가 `계속`을 누른다(`dev-queue.ts`의 `BUILTIN_DEFAULTS`). 드라이버가 클론과 서버 주소를 만들었기 때문이다. 그만두는 경우를 재려면 단계의 `answers`에 `"serverConfirm": "dismiss"`를 둔다. 제품이 답 바로 뒤에 기록을 쓰므로, 하네스는 전역 상태가 0.7초 동안 바뀌지 않은 뒤에(최대 3초) 누른다.
- 창을 바꾸는 단계(`startEditing`·`stopEditing`·`endNow`)는 명령이 돌아온 뒤 세션 기록을 한 번 읽지 않고, 같은 값이 0.7초 이어질 때까지(최대 3초) 읽는다(`dev-settle.ts`). VS Code는 앞선 전역 상태 쓰기를 늦게 되돌려 알려, 지운 기록이 잠시 다시 보인다(`docs/extension.md` 개발자 메모). 그사이 하네스가 진행 위치를 쓰면 그 옛 값이 저장된다.
  - 창을 바꾸는 중지(`stopEditing`·`endNow`)는 이어 받은 창이 저장된 상태로 다시 판정한다. 그 세션 기록이 0.7초 동안 없으면 통과, 아니면 `NotStopped`다(로그 `phase: resumed`, `m3b.mjs`가 실패로 센다). 끝내기 흐름의 "머묾"(컨테이너가 지워졌는지 확인하지 못함)은 기록을 남긴 채 창을 바꾸므로, 앞 창은 기다리는 중에 확장 호스트가 내려가 판정하지 못할 수 있다(Grok 검토).
  - 창이 열릴 때도 하네스는 전역 상태 전체가 0.7초 동안 바뀌지 않을 때까지(최대 3초) 기다린 뒤 진행 기록을 읽고 쓴다(로그 `stateSettle`). 제품이 창을 열며 쓰는 값(끝 안내 지우기)의 늦은 알림 사이에 하네스가 쓰면 옛 값이 저장된다. VS Code 1.144.0의 후속 실측에서 마지막 `stopEditing`을 이어 받은 로컬 창이 지운 `pending`이 `done`과 함께 다시 저장됐다.
  - M13 VS Code 1.150.0 E5(2026-12-18)에서는 쓴 값이 사라졌다. `stopEditing`을 이어 받은 로컬 창이 0.7초 조용함을 확인한 뒤 진행 위치 83과 `pending`(82 `startEditing`)을 쓰고 시작했는데, 19초 뒤 열린 컨테이너 창은 진행 위치 82와 빈 `pending`을 읽었다. 그래서 오지 않을 로컬 창을 기다렸다(`waitingForWindow`). 그때는 드라이버를 멈추고 `close-editor`로 편집기를 닫은 뒤(컨테이너는 생존 시한에 끝난다), 큐가 `schrodinger.yml`을 바꿔 둔 채이므로 새 클론에서 그 시나리오부터 다시 잰다.
- 창을 바꾸는 단계(`startEditing`·`stopEditing`, 창 다시 불러오기) 뒤에는 다음 창의 확장 호스트가 진행 위치(`globalState`의 `sbuild.dev/progress`)부터 이어 간다. 창을 바꾼 단계(`sbuild.dev/pending`)보다 앞으로는 돌아가지 않는다(`resumeAt`). 2026-11-29 B11에서 클론 없이 뜬 창은 그 단계(10)는 읽고 진행 위치는 옛값(9)을 읽어, 오지 않을 컨테이너 창을 기다렸다.
- 단계 기록의 `type`·`index`·`step`·`durationMs`·`messages`는 하네스의 것이다. 결과에 같은 이름이 있어도 덮지 않는다(`stepRecord`). 문자열은 `dev-log.ts`의 거름을 지난다. 32자 이상 이어진 영숫자·`_`·`-`는 토큰으로 보고 `[redacted]`가 되므로 `label`은 그보다 짧게 짓는다(`dev-queue.test.ts`가 모든 큐를 본다).
- `waitFor` `{ "kind": "wsEngineRunning" }`은 그 창에서 `WS.start`가 끝난 뒤에만 참이다. 초기 적재 중에는 기다린다.
- M13: `startEditing`의 `expectStop`(대상 환경 멈춤 아홉과 `projectConfigUnreadable`·`projectConfigInvalid` 중 하나)은 그 멈춤 알림을 오류로 치지 않는다. 그 알림의 답이 `open`(단추)이면 창이 바뀌고 세션이 남아야 하고, 아니면(기본 `dismiss`) 창이 바뀌지 않고 세션이 0.7초 동안 없어야 통과다(설계 A2). 결과에 `stopShown`이 붙는다. 다른 오류 알림은 그대로 `ErrorShown`이고, 그 알림이 없으면 `NoStop`, 닫았는데 시작됐으면 `StartedAnyway`다(`startStepResult`). 로컬 창의 `command` `sbuild.startEditingWithoutTarget`(대상 환경 없이 편집 시작)은 `startEditing`처럼 창을 바꾸는 단계다(`switchesWindow`). 창을 바꾸는 단계가 진행 위치를 미리 남기므로, 명령이 창을 바꾸는 중에 확장 호스트가 내려가도 다음 창이 그 단계를 다시 돌리지 않는다.
- `secretScan`:

  ```json
  {
    "step": "secretScan",
    "window": "container",
    "values": ["canary", "session"],
    "targets": [
      { "kind": "git", "label": "bare", "path": "C:\\Users\\me\\AppData\\Local\\Temp\\sbuild-e2e\\bare.git" },
      { "kind": "path", "label": "cloneA-tree", "path": "C:\\...\\cloneA" },
      { "kind": "profile", "label": "profile-logs", "dir": "logs" },
      { "kind": "command", "label": "inspect", "argv": ["docker", "inspect", "{container}"] }
    ]
  }
  ```

  - `profile`의 `dir`: `logs`, `User/globalStorage`, `User/workspaceStorage`, `Backups`.
  - `values`: `canary`는 `canaryWrite`가 `SecretStorage`에 둔 이름과 내용, `session`은 이 컨테이너 창의 편집 세션 토큰과 그 토큰으로 다시 받은 키(활성 버전, 이름 키, 이전 버전 최대 5개)다. 키는 검색이 끝나면 지운다. `canary`면 파일·폴더 이름도 대소문자 무시로 찾는다. 이름만 맞아도 적중이다.
  - 형식: 원문 바이트, base64, base64url, hex(소문자·대문자)를 각각 UTF-8과 UTF-16LE로 찾는다. canary는 문자열의 UTF-8과 UTF-16LE다.
  - `git`은 폴더의 모든 파일(원시 바이트)과 `git cat-file --batch-all-objects --batch` 출력을 검색한다. `profile`은 격리 프로필 아래의 그 폴더다. `command`의 `{container}`는 이 창의 컨테이너 이름으로 바뀐다.
  - `path`와 `profile`은 `options`를 받을 수 있다. `git`·`command`에 있으면 큐가 거절한다.
    - `modifiedSinceMs`: 이 시각(ms, 0 이상)보다 먼저 수정된 파일은 읽지 않는다. 폴더는 수정 시각과 관계없이 걷는다.
    - `skipExtensions`: `.vhdx`처럼 점이 있는 소문자 확장자. 이름이 그것으로 끝나면 읽지 않는다. 최대 32개.
    - `maxFileBytes`: 이보다 큰 파일은 읽지 않는다.
    - `skipDirs`: 루트 기준 `/` 상대 경로. 그 폴더와 아래는 걷지 않는다. 최대 64개.
    - `locations: true`: 적중 위치를 최대 50개 남긴다.
    - `maxFiles`: 거기서 본 파일(읽은 것과 읽지 못한 것)이 이보다 많으면 단계가 실패한다. 폴더가 없으면 0개로 친다.
  - 적중 위치의 `path`는 대상 루트 기준 상대 경로다(`/`만 쓴다). 이름 검색 문자열은 대소문자를 무시하고 `<canary>`처럼 `<분류>`로 가린다. 그 다음 `[A-Za-z0-9._ ()@+-]` 밖의 글자는 한 글자씩 `?`로 바꾼다. `/`와 넣은 `<분류>`는 남긴다. 절대 경로와 canary 원문은 넣지 않는다.
  - 압축 파일(zip, gz 등) 안은 검색하지 않는다.
  - 로그에는 대상 이름(`label`), 바이트 수, 파일 수, 분류별 건수, 걸린 시간(`elapsedMs`)과 함께, 대상마다 해당할 때 `unreadable`·`skipped`·`exitCode`·`error`·`locations`·`locationsTruncated`·`maxFiles`를 더한다. `unreadable`은 다른 프로세스가 잡고 있는 것처럼 읽지 못한 파일 수다. `maxFiles`가 없으면 이것으로 실패하지 않는다. `launch`가 요약에 대상마다 찍는다. 절대 경로, 명령, 값, canary 원문은 남지 않는다. `locations`의 `path`는 위에서 가린 상대 경로다.

### M2-B2 단계

canary 이름·내용과 그 해시는 JSONL 로그와 출력 채널에 남지 않는다. canary를 다루는 단계는 참·거짓과 개수만 남긴다.

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `canaryWrite {dir?}` | `dir`(작업 공간 상대 경로) 아래, 없으면 작업 공간 루트에 canary 이름·내용 파일을 쓴다. `SecretStorage`에 canary가 있으면 그 값을 다시 쓴다(실행 하나에 canary 하나). | `reused` |
| `editCanary {path}` | 그 파일의 버퍼를 canary 내용으로 바꾸고 저장하지 않는다. | `applied`, `dirty` |
| `openUntitled {content}` 또는 `{canary: true}` | 둘 중 하나만. `canary`면 canary 내용으로 제목 없는 편집기를 연다. | `untitled`, `dirty` |
| `docState {path, matchCanary?: true}` | `matchCanary`면 해시 대신 버퍼·디스크가 canary 내용과 같은지만 본다. canary 내용이 들어간 버퍼는 반드시 이 형식으로 본다. | `open`, `dirty`, `bufferMatchesCanary`, `diskMatchesCanary` |
| `conflictCopies {path, kind?, matchCanary?: true}` | `kind`는 `conflict`(기본, `<이름>.sbuild-conflict-*`) 또는 `draft`(`<이름>.sbuild-draft-*`). `matchCanary`면 해시 대신 canary와 같은 사본 수. | `kind`, `copies`, `hashes` 또는 `matchingCanary` |
| `endNow {reason}` | 컨테이너 창에서 `expired`·`revoked`·`unreachable` 이유로 바로 세션을 끝낸다(창이 바뀌는 단계). | `reason` |
| `hostFiles {dir}` | `drafts`·`ignored`·`outbox`(M7): 이 클론의 호스트 데이터 폴더(`%LOCALAPPDATA%\SchrodingerBuild\<dir>\<프로젝트>\<클론>`)의 파일 수와 헤더 DEK 버전별 개수. 두 창 모두에서 쓴다. | `files`, `byVersion`, `unparsed`, `nonFiles`, `otherProject`, `exists` |
| `repoVersion {path}` | 컨테이너 창: 그 평문 경로의 호스트 저장소 파일 헤더 DEK 버전. 이 창의 토큰으로 받은 이름 키로 경로를 암호화해 찾고, 키는 바로 지운다. | `dekVersion`, `activeVersion`, `projectMatches` |
| `untitledCount` | 열린 제목 없는 탭 수. | `untitledTabs`, `untitledDocs` |
| 조건 `fileMatchesCanary {path}` | `waitFor`에서 그 파일 내용이 canary 내용과 같을 때까지 기다린다. | `condition`, `polls` |

- `openUntitled {canary: true}`, `editCanary`, `matchCanary`, `fileMatchesCanary`는 `SecretStorage`에 canary가 없으면 `NoCanary`로 실패한다. 각 큐의 첫 컨테이너 창 단계로 `canaryWrite`를 둔다.
- `probe`의 `wsPing`에 `ignoredSkipped`(이번 세션에 보관하지 않은 무시 파일 수)가 더해졌다.
- `endNow`는 개발 빌드에만 있는 훅(`devEndSession`)을 쓴다. 기본 빌드에 없는지는 `check-dev-hooks.mjs`가 검사한다. 바로 앞 단계의 편집이 자동 저장되기 전에 세션을 끝내므로, `editUnsaved` 직후에 두면 "원래 파일에 되살림"을 결정적으로 잴 수 있다.

### M2-B2 측정 준비

- `Backups` 사본: 강제 종료 뒤 에디터를 다시 띄우기 전에 격리 프로필의 `Backups` 폴더를 `%TEMP%\sbuild-e2e\backups-snapshot\<측정 ID>`로 그대로 복사한다. 다시 띄우면 hot exit 복원이 `Backups`를 바꿀 수 있다. 복사 스크립트는 임시로 쓰고 커밋하지 않는다. 파일을 열어 보지 않고 복사만 한다. 검색은 하네스 `secretScan`의 `path` 대상으로 한다.
- 측정용 이미지(측정 뒤 지운다). `<ui 버전>`은 `sbuild-ui` 버전이다.

  | 이미지 | Dockerfile | 기대 |
  |---|---|---|
  | `sbuild-e2e-custom:1` | `FROM sbuild-dev-go:<ui 버전>` + `RUN true` | 시작. 라벨 상속, 이미지 ID로 실행 |
  | `sbuild-e2e-ep:1` | `FROM sbuild-dev-go:<ui 버전>` + `ENTRYPOINT ["sleep", "infinity"]` | 시작. 고정 진입점이 덮는다 |
  | `sbuild-e2e-vol:1` | `FROM sbuild-dev-go:<ui 버전>` + `VOLUME /data` | `customImageRejected` |
  | `sbuild-e2e-env:1` | `FROM sbuild-dev-go:<ui 버전>` + `ENV SBUILD_ALIVE_TIMEOUT_SEC=999999` | `customImageRejected` |
  | 라벨 없는 이미지 | 로컬에 있는 `golang:1.27-bookworm`. 없으면 새로 받지 말고 `FROM scratch`로 만든 `sbuild-e2e-nolabel:1` | `customImageRejected` |

- `schrodinger.yml`의 `ignoredVault.exclude`와 `devImage`는 편집 시작 때 읽는다. 바꾼 세션에서는 적용되지 않으므로 `stopEditing` 뒤 다음 세션에서 잰다.
- UI 로그에 측정용 이미지 이름과 yml 내용이 없는지는 출력 채널 로그 파일에서 이미지 이름 문자열로 찾는다. 측정용 이름이라 canary 규칙 대상이 아니다.

## 알려진 제약

- 측정하는 편집기 창을 최소화하지 않는다(세션 끝 실측 E3만 일부러 한다. 아래 "세션 끝 실측"). 최소화하면 1–2분 뒤부터 명령이 30–60초에 한 번씩만 지나가, 핑이 실패하고 단계가 몇 분씩 늦어진다. 다른 창에 가려지는 것은 괜찮다. 응답 없음이나 핑 실패가 나온 회차에서는 창이 최소화됐었는지 함께 적는다.
- Cursor는 확장이 실행한 `workbench.action.closeWindow`로 창을 닫지 않는다(Task 5 Step 6 실측). 창 닫기가 필요한 측정은 격리 인스턴스의 창에만 `WM_CLOSE`(제목 표시줄 X와 같다)를 보낸다. 대상은 명령줄에 격리 `--user-data-dir`가 든 `Cursor.exe` 프로세스로 고른다.
- 강제 종료(M6)도 같은 방법으로 고른 격리 인스턴스의 프로세스 트리만 대상으로 한다.
- 격리 프로필도 사용자 홈의 `~\.cursor` MCP 설정은 함께 읽는다.
- 하네스의 `WS.ping` 호출(`probe`, `waitFor wsEngineRunning`)은 컨테이너 생존 파일을 갱신한다. 감시 프로세스 시한을 재는 측정에서는 쓰지 않는다.
- 컨테이너가 확장 마켓에 닿지 못하는 PC(VPN DNS 등)에서는 언어 확장이 설치되지 않아 언어 기능(M4)을 잴 수 없다. 이때는 같은 `sbuild-cursor-ext` 볼륨을 붙인 임시 컨테이너에서 프록시를 주고 서버 CLI(`cursor-server --install-extension`)로 미리 넣는다. 이 경우 제품의 컨테이너 내 설치 경로는 측정되지 않은 것으로 기록한다.
- 호스트 저장소의 파일 이름은 암호화되어 있으므로 평문 경로를 쓰는 git pathspec(`git checkout -- notes`)은 실패한다.
- 단계 큐 추가 단계: `editUnsaved {path, content}`(저장하지 않고 버퍼만 바꾼다), `docState {path}`(열림·dirty·버퍼와 디스크 해시), `conflictCopies {path}`(`<이름>.sbuild-conflict-*` 사본과 해시), 조건 `fileSha256 {path, sha256}`.

### M2-B3 단계

큐 최상위에 `importSource`(절대 경로)를 두면 폴더 선택(`pickFolder`)의 기본 답이 되고, `secretScan`의 `importSource` 값이 그 경로의 `\`·`/` 두 형태를 찾는다. 경로는 로그에 남지 않는다.

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `command {id}` | `sbuild.rekey`, `sbuild.importCode`, `sbuild.startEditingWithoutTarget`(`DEV_COMMAND_IDS`) 가운데 하나를 실행하고 끝날 때까지 기다린다. 모달 답은 단계의 `answers` 또는 큐 기본값 | `id`. 알림 id는 단계의 `messages` |
| `repoVersions` | 컨테이너 창. 호스트 클론의 `git ls-files -z --cached --others --exclude-standard` 파일마다 헤더를 읽는다 | `files`, `byVersion`, `otherProject`, `unreadable`, `plainNames` |
| `openFile {path}` | 작업 공간 파일을 편집하지 않고 연다 | `open`, `dirty` |
| `closeEditors` | M8 Task 5. 컨테이너 창의 편집기 탭을 모두 닫는다. 저장하지 않은 탭이 있으면 닫지 않고 실패한다(저장 질문에 큐가 멈추지 않게). 열린 탭은 같은 클론의 다음 세션에서 다시 열린다 | `closed`(닫으라고 한 탭 수), `left`(닫은 뒤 남은 탭 수) |
| `treeDigest {root, exclude?}` | `root`는 `importSource`(호스트 폴더) 또는 `workspace`(컨테이너 `/workspace`). 일반 파일만, 심볼릭 링크는 따라가지 않는다. `exclude`와 그 아래는 뺀다. 상대 경로는 `/`와 NFC로 맞추고 UTF-8 바이트 순으로 정렬한 목록의 sha256 | `root`, `files`, `digest` |
| 조건 `fileMatchesCanary {dir}` | `path`와 둘 중 하나만. `canaryWrite {dir}`가 만든 파일(이름은 `SecretStorage`의 canary 이름) | `condition`, `polls` |
| 조건 `docMatchesDisk {path}` | 그 파일이 열려 있고 깨끗하며 버퍼 sha256이 디스크 sha256과 같다 | `condition`, `polls` |

`secretScan`의 `values`에 `importSource`를 넣을 수 있다. 건수는 `canary`·`token`·`key`와 따로 `importSource`로 센다.

### M2-B4 단계

설계 10장 4번 절차(열기, 편집, 저장, 전역 검색, 빠른 열기)와 B3에서 재지 못한 상태 표시줄을 위한 단계다. canary 값은 하네스가 `SecretStorage`에서 읽으므로 큐에 쓰지 않는다. 값을 담는 필드(`query` 등)를 큐에 주면 거절한다.

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `canaryWrite {dir?, suffix?}` | `suffix`(`.go`·`.py`·`.rs`·`.ts`·`.cpp`·`.java`·`.cs`·`.txt`)를 붙이면 언어 서버가 그 파일을 읽는다. 이름 검색은 접미사 없는 canary 이름으로 한다 | `reused` |
| `canaryOpen {dir?, suffix?}` | 그 canary 파일을 편집하지 않고 연다 | `open`, `dirty` |
| `searchCanary {waitMs?}` | 검색 뷰에서 CONTENT-CANARY로 작업 공간 전체를 찾고 `waitMs`(기본 3000, 0–60000) 기다린다 | `ok` |
| `searchCount {matches, files, timeoutMs}` | 로드맵 W10-11. 검색 뷰에서 CONTENT-CANARY를 찾은 뒤 결과를 검색 편집기로 옮겨 센다. 적중 수와 파일 수가 정확히 같아질 때까지 다시 찾는다. 검색 편집기는 저장하지 않고 닫는다. 큐: `m3b/queue-search.json` | `matches`, `files`, `tries`, `editorShown`, `left`(닫지 못한 검색 편집기 수) |
| `quickOpenCanary {waitMs?}` | 빠른 열기에 NAME-CANARY를 넣고 `waitMs`(기본 2000) 뒤 닫는다 | `ok` |
| `statusBar` | UI 확장의 상태 표시줄 항목. 문구에는 공백과 한글이 있어 로그 정제기를 통과하지 못하므로 낱말 여부로 남긴다 | `editing`, `disconnected`, `rekeyRequired`, `command`(항목의 명령 id) |
| 조건 `messageShown {id}` | 이 확장 호스트에서 하네스가 설치된 뒤 그 알림 id가 한 번이라도 떴다. 단계마다 비우는 `messages`가 아니라 따로 모은 집합으로 본다 | `condition`, `polls` |

- 키 교체 뒤의 "재암호화 필요"는 다음 상태 확인(30초 주기)에서 반영된다. `statusBar` 전에 35초 넘게 기다린다.

## 이 저장소를 띄운 Linux 에이전트의 측정

Windows와 Cursor에서 도는 11장의 완료 실측을 대신하지 않는다. 세 스크립트는 그 아래에서 닫을 수 있는 것만 닫는다.

```bash
# dockerd가 떠 있어야 한다. systemd가 없으면 dockerd를 직접 실행한다.
# 컨테이너끼리 TCP가 안 되는 커널에서는 SBUILD_E2E_HOSTNET=1 을 붙인다.
SBUILD_AGENT_LAYER1=1 SBUILD_E2E_HOSTNET=1 SBUILD_LAYER1_OUT=/tmp/sbuild-layer1.json \
  pnpm --filter sbuild-ui exec vitest run test/agent-layer1.test.ts
node scripts/e2e/agent-layer2.mjs
node scripts/e2e/agent-layer3.mjs
node scripts/e2e/onprem.mjs down
```

- 1층은 서버, `runArgs`로 띄운 컨테이너의 `/import` 읽기 전용 마운트, 그리고 호스트에서 호출한 동기화 엔진이다. 상태 표시줄과 창 전환은 보지 않는다.
- 2층은 `@vscode/test-electron`으로 확장 호스트만 띄운다. Dev Containers는 쓰지 않는다. R7·R8의 폴더는 로컬 `/workspace`라서, 컨테이너 안에서와 같은 경로 검사를 탄다. `/workspace`가 없으면 만들고, 심볼릭 링크면 실행 동안만 빈 디렉터리로 바꾸고 끝나면 링크를 되돌린다. 시험 대상은 문서 추적과 가져오기 거절 알림이다.
- 3층은 작업 공간 확장 VSIX와 개발 이미지 빌드 맥락을 `resources/`에 복사한 뒤, 로컬 창에서 컨테이너 창으로 한 번 시도한다. 컨테이너 연결 확장은 CLI로 VSIX를 설치하고, 폴더가 생겼을 때만 설치된 것으로 본다. 창 전환이 안 되면 그 항목만 NOT MEASURED다.
- `sbuild.ws.layer2`는 작업 공간 확장의 개발 빌드(`build:dev`, `agent-layer2.mjs`가 쓴다)에만 있고, 그 안에서도 `SBUILD_LAYER2=1`일 때만 등록된다. `package.json`에는 없다. 반환은 개수와 참·거짓뿐이다.

## M3-A 봉인 빌드와 실행 (`m3a.mjs`)

계획: `docs/superpowers/plans/2026-11-27-m3a-sealed-build-run.md` Task 10. 에디터는 띄우지 않는다. `examples/`의 일곱 대상(`rust`, `go`, `python`, `node`, `cpp`, `java`, `csharp`)을 `sbuild build`로 봉인하고 `sbuild run`으로 실행한다.

```powershell
node scripts/e2e/onprem.mjs up
pnpm build; pnpm --filter @sbuild/cli run build:guard     # 감시 바이너리. Go가 필요하다
node scripts/e2e/m3a.mjs run --r9 revoked,unreachable,cli-exit,cli-hang --hold
node scripts/e2e/onprem.mjs env REFRESH_TOKEN_TTL_SEC=180
node scripts/e2e/m3a.mjs r9 --paths expired --refresh-ttl 180
node scripts/e2e/m3a.mjs clean
```

- 표식은 실행마다 무작위로 만들고 하네스 메모리에만 둔다. `examples/` 사본의 `__SBUILD_CANARY__`를 메모리에서 바꾸고 바로 암호화하므로 디스크에는 암호문만 닿는다. 키는 `dev1`의 `build` 토큰 교환으로 받는다.
- 암호문 저장소는 비공개 저장소(`--testbed`, 기본 `xzawed/sbuild-m3-testbed`)의 `run-<시각>` 가지에 올리고, 새로 클론해 `sbuild.server`·`sbuild.projectId`를 적는다. 저장소가 없으면 `gh repo create --private`로 만든다. 이미 있으면 GitHub가 비공개라고 답할 때만 올리고, 아니면 `TestbedNotPrivateError`로 멈춘다.
- 그 저장소와 클론은 `core.longpaths=true`로 만들고, 커밋에 쓴 파일이 모두 들었는지 센다. 모자라면 설정 단계에서 멈춘다. 암호화된 이름은 평문보다 길어, Java 예제의 `Server.java`는 상대 경로만 250자다. 이 설정 없이는 Windows에서 `git add -A`가 경로 한도(260자)를 넘는 폴더를 경고만 남기고 빠뜨렸다. 그래서 클래스 없는 jar가 봉인됐다(M5-B3 실측).
- 하네스 사본의 `schrodinger.yml`에만 대상 둘이 더 있다(R5·R9). `broken`은 `exit 7`로 빌드가 실패한다. 7은 CLI 자신의 종료 코드와 겹치지 않는다. `slow`는 `sleep 900`이다.
- CLI는 하네스의 자식 프로세스이고 로그인 세 줄을 표준입력으로 받는다. OTP는 CLI가 묻는 순간 만든다. 빌드는 `dev1`, 실행은 `dev2`로 해서 OTP 단계를 기다리는 일을 줄인다. 로그인은 한 번에 하나씩 한다.
- 결과는 `%TEMP%\sbuild-e2e\m3a.jsonl`에 개수, 참·거짓, 코드, 해시, 시간으로만 남는다.

| 항목 | 하네스가 보는 것 |
|---|---|
| R1 | 봉인 파일 바이트에 표식, 그 대상의 소스·결과물 파일 이름, 대상 이름이 없다. 4바이트 미만(`go`, `cpp`)은 우연히 맞을 수 있어 보지 않는다 |
| R2 | `http://127.0.0.1:<포트>/`가 `<언어>:<표식>`이다 |
| R3 | 클론, 출력 폴더, `%TEMP%`·`%LOCALAPPDATA%`에 표식이 없다. 뒤의 둘은 측정 시작 뒤 바뀐 파일만 읽고, `%LOCALAPPDATA%\Docker`와 `.vhdx`는 뺀다 |
| R4 | 빌드 중의 도우미·빌드 컨테이너와 실행 중의 앱 컨테이너: 로그 드라이버가 `none`이고, `docker diff`가 마운트 지점과 Docker 자신의 파일(`/sbin/docker-init`, `/etc/hosts` 등)뿐이다. `/sbin`이 `/usr/sbin`의 링크인 이미지(merged `/usr`, `debian:trixie-slim`)에서는 Docker의 init이 `/usr/sbin/docker-init`에 놓인다. 빌드 중에는 폴링과 함께 `docker events`의 시작·끝 알림마다 본다. 한 번의 폴링보다 짧은 빌드 컨테이너(M5-B2의 cpp)도 보게 하려는 것이다. 앱 컨테이너의 이름·라벨·마운트·네트워크에 대상 이름이 없다. 환경 이미지의 `docker save`와 캐시 볼륨 파일에 표식이 없다 |
| R5 | 정상 종료(앱 컨테이너 `docker stop`), 빌드 실패, Ctrl+C 뒤에 이 프로젝트 라벨의 컨테이너와 tmpfs 볼륨이 없다 |
| R6 | 실행 토큰 교환 응답의 키가 `artifactKeys, projectId, purpose`이고, 결과물 키로 저장소 파일을 열면 `TAMPERED`다 |
| R7 | 세션 폐기 전에 받은 실행 토큰을 폐기 뒤에 교환하면 401이다 |
| R8 | 앱이 응답하는 동안 도우미가 끝나고, 앱이 끝나면 볼륨을 붙든 컨테이너가 없다 |
| R9 | 빌드 중(`slow`)과 실행 중(`go`)에 폐기·연락 두절·CLI 강제 종료·CLI 멈춤·만료를 일으키고, 이 프로젝트의 컨테이너가 모두 없어지기까지의 시간을 `worstCaseMs`와 비교한다 |

- Ctrl+C: 표준입출력이 모두 파이프이고 `windowsHide`라서, CLI는 하네스의 자식이어도 자기 콘솔을 따로 받는다(libuv의 `CREATE_NO_WINDOW`). 하네스는 PowerShell에서 그 콘솔에 붙어(`AttachConsole`) `GenerateConsoleCtrlEvent`를 보낸다. 보내는 쪽은 자기 처리기를 꺼 둔다.
- 하네스는 PowerShell이나 cmd에서 띄운다. Git Bash에서 띄우면 "Ctrl+C 무시" 속성이 하네스를 거쳐 CLI까지 물려져 R5의 Ctrl+C가 닿지 않는다. 이 PC에서 같은 방식으로 띄운 Node 자식은 Git Bash에서는 15초 동안 SIGINT를 받지 못했고, PowerShell에서는 0.8초 만에 받았다.
- 에이전트는 WMI(`Win32_Process.Create`)로 띄운다. Git Bash의 자식이 되지 않게 하려는 것이다. 이때 `ProcessStartupInformation`에 `ShowWindow = 0`(`Win32_ProcessStartup`)을 줘 창을 숨긴다. 보이는 콘솔 창은 초점을 받아 키보드의 Ctrl+C를 받을 수 있다. 숨기지 않은 실행이 R5 전에 `^C`로 끝난 일이 있다(seccomp 실측, 2026-12-14). 숨겨도 R5의 Ctrl+C는 하네스가 CLI의 콘솔에 붙어 보내므로 그대로 닿는다.
- CLI 멈춤은 `NtSuspendProcess`, 강제 종료는 `Stop-Process -Force`, 연락 두절은 `docker compose -p sbuild-e2e stop server`다.
- 만료는 따로 돈다. 짧은 리프레시 기한은 `run`의 빌드도 끊기 때문이다. `r9`는 마지막 `run`의 클론과 봉인 파일 경로(`m3a\state.json`, 비밀 없음)를 쓴다. 시간은 OTP를 보낸 때에 기한을 더한 시각부터 잰다. 서버가 기한을 정하는 것은 로그인 왕복 뒤라서, 잰 시간은 실제보다 조금 길 수 있고 짧지는 않다.
- `--hold`: R3 뒤에 앱을 다시 띄우고 `%TEMP%\sbuild-e2e\m3a\release` 파일이 생길 때까지 기다린다. 브라우저 확인(AntiGravity)은 이때 한다. 브라우저와 그 도구는 본 화면을 남기므로 R3 뒤에 한다. 하네스는 본문의 sha256만 남기고, 브라우저 쪽도 보이는 글자의 sha256을 내서 대조한다.
- `clean`은 e2e 프로젝트 라벨의 컨테이너·볼륨·환경 이미지, 그 환경 이미지의 BuildKit 빌드 기록, `m3a` 작업 폴더를 지운다. 빌드 기록은 라벨로 골라 하나씩 지운다. `docker buildx history rm --all`은 다른 프로젝트의 기록도 지운다. 목록(`history ls`)은 최근 50개뿐이라, 더 지울 것이 없을 때까지 다시 본다(`build-history.mjs`, M12·M13·M14의 `clean`도 같다). 그래도 다른 프로젝트의 기록 50개 뒤에 있는 것은 남는다. 도우미 이미지(`sbuild-helper:*`, 프로젝트 라벨 없음)와 베이스 이미지는 남는다.

## M3-B 개발 루프 실측 (`m3b.mjs`)

M3-B 설계 7장(B1–B11)을 잰다. 계획: `docs/superpowers/plans/2026-11-28-m3b-dev-loop.md` Task 9·10. 편집기는 한 번에 하나만 띄운다. 큐가 볼 수 없는 것(컨테이너가 사라진 시각, 최대 메모리, 클론이 다시 열렸는지)은 드라이버가 판정한다.

- Node 22.5 이상이 필요하다. 22.13 미만이면 드라이버가 `--experimental-sqlite`를 붙여 자신을 다시 띄운다(`node:sqlite`, Cursor의 glass 전환 막기). 실험 기능 경고(표준 오류)는 실패가 아니다.
- 준비물은 위 "준비"와 같다. 서버와 계정은 `onprem.mjs up`, 개발 VSIX는 `pnpm --filter sbuild-ui package:dev`로 만든다.

```powershell
node scripts/e2e/m3b.mjs prepare --editor cursor --profile c1            # [--proxy <URL>] [--local-port-host <값>] [--workspace-trust on|off]
node scripts/e2e/m3b.mjs clone --name rust1                              # 빈 git 저장소(새 보호 클론)
node scripts/e2e/m3b.mjs launch --profile c1 --queue scripts/e2e/m3b/queue-rust.json --clone "$env:TEMP\sbuild-e2e\m3b\clones\rust1" --a11y
node scripts/e2e/m3b.mjs watch-container --clone "$env:TEMP\sbuild-e2e\m3b\clones\rust1" --out "$env:TEMP\sbuild-e2e\m3b\watch.jsonl"
node scripts/e2e/m3b.mjs kill-editor --profile c1
node scripts/e2e/m3b.mjs window --profile c1 --clone "$env:TEMP\sbuild-e2e\m3b\clones\rust1"
node scripts/e2e/m3b.mjs cleanup --profile c1 --clone-name rust1
```

| 명령 | 하는 일 |
|---|---|
| `prepare` | 격리 프로필 `%TEMP%\sbuild-e2e\profiles\<이름>-ud`·`-ext`를 만든다. `User/settings.json`에 `update.mode: none`, `workbench.welcomePage.experimentalOnboarding: false`와, 주어지면 `sbuild.containerProxy`·`remote.localPortHost`를 넣는다. `--workspace-trust on|off`면 `security.workspace.trust.enabled`도 넣는다. 주지 않으면 넣지 않고 편집기의 기본값대로 둔다(아래 "작업 공간 신뢰"). Cursor면 전역 `state.vscdb`에 `cursor.glassDefaultOnLogin.handledAtMs`를 넣는다. 새 프로필에는 DB가 없으므로 Cursor의 표(`ItemTable`)를 만든다. `storage.json`이 있으면 창마다 `uiState.glassMode`를 `false`로 한다. VS Code면 같은 DB의 Dev Containers 전역 상태(`ms-vscode-remote.remote-containers`)에 `userConfirmedAttachToContainerRequiresTrust: true`를 넣는다. Dev Containers 0.486.0은 프로필마다 처음 컨테이너에 붙기 전에 모달("Attaching to a container may execute arbitrary code.")로 묻고, 답하기 전에는 컨테이너 창이 열리지 않는다(M4 Task 9). 그다음 개발 VSIX와 컨테이너 확장(`anysphere.remote-containers` 또는 `ms-vscode-remote.remote-containers`)을 CLI로 설치한다 |
| `install-dev` | 준비한 프로필에 지금의 개발 VSIX를 다시 설치한다. 하네스를 고친 뒤 쓴다. 그 프로필의 편집기가 떠 있으면 하지 않는다 |
| `clone` | `%TEMP%\sbuild-e2e\m3b\clones\<이름>`에 빈 git 저장소를 만든다. 큐의 `connect`와 `sbuild.importCode`가 그곳을 보호 클론으로 만든다 |
| `launch` | (`--ext-volume sbuild-e2e-ext-<이름>`: 요청자의 `sbuild-<kind>-ext` 대신 이 확장 볼륨을 붙인다. 없으면 라벨을 붙여 만들고, 측정 뒤 `docker volume rm`으로 지운다. 개발용 VSIX에서만 된다) 큐 템플릿을 채워 `%TEMP%\sbuild-e2e\m3b\<프로필>-queue.json`에 쓰고 `SBUILD_DEV_SCRIPT`·`SBUILD_DEV_LOG`(`<프로필>.jsonl`)를 두고 띄운다. `queueDone`을 기다려 단계 수, 실패한 단계(번호와 이름), 뜬 알림 id, 검색이 읽지 못한 파일 수(`secretScan`의 대상마다)를 찍는다. 그 프로필의 편집기가 떠 있으면 띄우지 않는다(새 실행이 옛 환경변수의 인스턴스로 넘어간다). Cursor면 띄우기 전마다 `prepare`처럼 glass 전환을 막고, 그 뒤 편집기 프로세스를 다시 본다. 그사이 뜬 편집기는 바꾸기 전 파일을 읽었고 끝날 때 자기 값을 다시 쓰므로 띄우지 않는다. `uiState`가 없는 창은 건드리지 않는다. 저장된 glass 상태가 없고, 로그인 때의 기본값은 상태 DB 키가 막는다. 프로필이 로그인된 뒤 Cursor가 "로그인 시 glass 기본"을 다시 적용해, 세션 몇 초 만에 편집 창을 Agents 창으로 바꾼 적이 있다(두 번째 Go 세션). `--start-min`(기본 10) 안에 하네스 기록이 하나도 없으면 실패한다. 큐가 `{{projectId}}`를 쓰는데 `accounts.json`에 프로젝트 ID가 없으면 띄우지 않는다. 실패한 단계가 있으면(`continueOnFail` 단계도) 종료 코드 3이다. 실패가 예상된 실행(거부, D5 위치가 나오는 검색)은 `--allow-failed`를 준다. `--expect-prompt <id>`(여러 번)는 그 알림이 실행 중 어느 창에서든 뜨지 않았으면 실패한다. `--a11y`는 `--force-renderer-accessibility`로 띄운다. 게시자 신뢰 대화 상자(B9)를 UI 자동화로 답할 때 쓴다. `--keep-behind`는 큐가 도는 동안 창을 다른 창 뒤에 둔다(아래 "창 감시"). `--no-wait`는 기다리지 않는다 |
| `watch-window` | `launch --no-wait`가 스스로 띄우는 창 감시다(아래 "창 감시"). 따로 부를 일은 감시가 먼저 끝났을 때뿐이다. 마지막 `launch`의 큐가 끝나거나, 그 프로필로 다시 `launch`하거나, 편집기가 30초 동안 없거나, `--max-min`(기본 300)이 지나면 끝난다 |
| `minimize-window`, `restore-window` | 그 프로필 편집기의 창을 모두 최소화하거나, 되돌려 다른 창 뒤에 둔다. 창이 그렇게 된 것을 본 뒤에 끝난다(10초 안에 되지 않거나 창이 없으면 종료 코드 1). 최소화는 초점을 옮기지 않는다. `--after-mark <라벨>`이면 도는 큐의 `mark` 단계가 그 라벨을 지난 뒤에 한다. 영문자, 숫자, `_`, `-`만으로 32자 이상인 라벨은 로그에서 가려지므로 거절한다. `--max-min`(기본 30분) 안에 지나지 않거나 큐가 먼저 끝나면 실패다. `--keep-behind`로 띄운 프로필은 창 감시가 곧 되돌리므로 거절한다. 최소화한 창에서만 나타나는 일(세션 끝 동기화)을 잴 때 쓴다 |
| `watch-container` | 1초마다 `io.sbuild.clone` 라벨로 거른 `docker ps -a`를 보고, 컨테이너가 사라지면 그때까지의 시간을 적는다(B5). 세 번에 한 번 `docker stats --no-stream`의 메모리 사용량을 적어 가장 큰 값을 남긴다(B7) |
| `agent-host-watch` | VS Code 에이전트 호스트가 통로를 열었는지 편집기 밖에서 적는다(`docs/superpowers/specs/2026-12-26-vscode-agent-host-block-design.md` 7장). 그 클론의 컨테이너가 뜨기를 기다렸다가(새 클론이면 가져오기가 클론 ID를 쓸 때까지도 기다린다), 약 0.1초마다 에이전트 호스트, 통로 폴더(`/tmp/vscode-ah-fwd-*`), 확장 호스트의 개수를 `--out`에 쓰고, 컨테이너 감시의 상태 줄도 함께 쓴다. 소켓에는 요청을 보내지 않는다. `--max-min`(기본 30분)이 지나면 마지막 표본보다 뒤에 쓰인 상태 줄(Docker가 붙인 시각으로 본다)까지 받고 판정한다. 세션은 판정이 나온 뒤에 끝낸다. 컨테이너가 먼저 사라지면 마지막 몇 초를 알 수 없어 실패(`cut-off`)다. 종료 0은 통로가 한 번도 없었고, 감시도 본 적이 없다고 했고, 확장 호스트가 `--min-sec`(기본 300초) 이상 보였고, 기록에 2초 넘는 구멍이 없고, 끝낼 에이전트 호스트가 실제로 있었다는 뜻이다. Cursor는 `--no-agent-host`를 주며, 그때는 에이전트 호스트가 한 번도 없어야 한다. `launch --no-wait`로 띄운 뒤 부른다 |
| `kill-editor` | 명령줄에 그 프로필의 `--user-data-dir`가 든 편집기 프로세스 트리를 끝낸다(B5 (다)) |
| `close-editor` | 그 프로필 편집기의 창에 닫기(WM_CLOSE, 제목 표시줄 X와 같다)를 보낸다. 편집기가 상태를 디스크에 쓰고 끝나게 한다. B3 검색 전에 쓴다. 60초 안에 끝나지 않으면 남은 프로세스를 끝낸다 |
| `window` | 그 프로필 편집기의 창을 분류한다: 클론이 열렸는지, 컨테이너 창인지, 제목의 해시. 제목은 찍지 않는다. 컨테이너 창 제목에는 열린 파일의 평문 이름이 있다(B11). `--clone`(git 저장소)이 없으면 판정하지 않는다. 없이 부르면 클론이 열렸어도 늘 "안 열림"으로 나왔다(M3-B 보고서 편차 6) |
| `cleanup` | 편집기를 끝내고 프로필 폴더를 지운다. 지우지 못한 파일 수를 알린다. `--clone-name`이면 그 클론도 지운다. 그 전에 그 클론의 세션이 남긴 컨테이너를 지우고 수를 알린다. 편집기를 세션 중에 끝내면 컨테이너는 생존 시한이 지날 때까지 돈다. `io.sbuild.clone` 라벨(클론 ID를 읽을 수 있으면 그 ID)과 `/repo` 마운트의 원본이 그 클론 폴더인 것을 둘 다 만족하는 컨테이너만 지운다. worktree는 클론 ID가 같으므로 라벨만으로는 가리지 못한다. Docker가 답하지 않거나 지우지 못했으면 그렇다고 알리고 종료 코드 1이다. `--clone-name` 없이 부르면 컨테이너를 찾지 않는다 |

- VS Code 1.148은 새 프로필에 실험 온보딩 모달("Sign in to use GitHub Copilot")을 연다. 2026-11-29에는 이 모달이 뜬 채로 첫 컨테이너 연결이 9분 동안 끝나지 않았고, 끈 뒤에는 같은 큐가 이어졌다. 그래서 `prepare`가 끈다.
- VS Code의 Dev Containers(0.481.0)는 연결마다 기본 WSL 배포판에서 셸을 띄운다(`dev.containers.forwardWSLServices`, `dev.containers.mountWaylandSocket`, 둘 다 기본 켬). 사용자가 꺼 둔 배포판도 다시 켜진다. 둘 다 사용자 범위 설정이라 `sbuild-ui`의 컨테이너 Machine 설정으로는 끌 수 없고, 넘어온 소켓은 호스트 전달 정리가 지운다. 측정은 편집기 기본값으로 하므로 끄지 않는다. 측정 뒤 메모리 회수가 그 배포판 때문에 `partial`이면 사용자에게 알린다.
- 편집기는 프로필의 로그 세션 폴더(`<이름>-ud\logs\<시각>`)를 최근 10–11개만 남긴다(VS Code 1.150, Cursor 3.31.15. M7 실측). 한 프로필로 `launch`를 열 번 넘게 하면 앞 회차의 확장 로그(`*-SchrodingerBuild.log`)가 사라진다. 판정에 쓸 로그는 회차마다 옮겨 둔다.

큐 템플릿(`scripts/e2e/m3b/`)은 JSON이고 이 PC의 경로를 담지 않는다. 문자열 안의 `{{clone}}`, `{{projectId}}`(`accounts.json`), `{{fixture:<예제>}}`(`fixtures/m3b/` 아래 폴더 이름: 언어, M8의 `rust-old-image`), `{{appData}}`, `{{localAppData}}`, `{{temp}}`, `{{editorKind}}`, `{{rustAnalyzerPin}}`(`packages/ext-ui/pinned-resources.json`의 판) 등은 `launch`가 채운다. `{{devCacheVolume:<캐시>}}`는 그 프로젝트의 의존성 캐시 볼륨 이름(`sbuild-devcache-<프로젝트 ID 앞 8자>-<캐시>`)이 된다. 캐시 이름은 `packages/ext-protocol/src/languages.json`의 `caches`에 있어야 하고, `accounts.json`에 프로젝트 ID가 있어야 한다(M5-B3). 문자열 전체인 `"{{num:sinceMs}}"`는 수(측정 시작 시각, `--since-min` 전, 기본 240분)가 되고, `"{{file:<이름>}}"`는 그 폴더 파일의 글(컨테이너에서 돌릴 스크립트)이 된다. 템플릿마다 실제 파서를 통과하는지는 `dev-queue.test.ts`가 본다. 채우기는 `m3b-render.mjs`에 있고, 모든 큐 템플릿이 `launch`와 같은 키로 채워져 JSON으로 읽히는지는 `m3b-render.test.mjs`(CI)가 본다.

| 큐 | 재는 것 |
|---|---|
| `queue-rust.json`, `queue-go.json`, `queue-python.json` | 첫 세션에서 예제(`fixtures/m3b/<언어>`)를 가져오고, 둘째 세션(이제 `schrodinger.yml`의 `devImage`와 `dev` 절이 적용된다)에서 B1·B4·B6·B7·B8, B3의 canary 넣기, B11의 `.git` 쓰기 실패를 잰다. B6 호스트 전달 검사(`b6-no-host-forwarding*`)의 종료 코드: 1 컨테이너 프로세스의 `SSH_AUTH_SOCK`·`REMOTE_CONTAINERS_IPC` 소켓, 2 GnuPG 소켓(`/root/.gnupg/S.*`)이나 `/root/.docker/config.json`, 3 git 자격 증명 설정, 4 VS Code 에이전트 호스트 경로(`/tmp/vscode-ah-*`). 경로는 글롭 고리로 하나씩 본다(`ls a b && exit`는 모두 있을 때만 걸린다). Python은 B1의 언어 서버 확인(`python-language-servers.sh`: basedpyright의 서버가 보이고 다른 Python 언어 서버가 없으면 종료 0, 다른 서버가 돌면 1, basedpyright가 안 보이면 2. 아무것도 읽지 못한 검사는 통과하지 않는다. 시험은 `python-language-servers.test.mjs`, Linux CI)과 B2, Rust는 rust-analyzer의 출처(Cursor는 고정 VSIX, VS Code는 마켓, B10)를 더한다(`rust-analyzer-source.sh`: Cursor에는 고정판 폴더 하나만 있어야 하고, VS Code에는 고정판이 없어야 한다. 서버의 `.obsolete`에 적힌 폴더는 세지 않는다. 시험은 `rust-analyzer-source.test.mjs`, Linux CI). C#의 B10(`csharp-source.sh`, 자리표시자 `{{csharpPin}}`, M5-B4)은 편집기 규칙이 반대다. VS Code에는 고정판 폴더만 있어야 하고(판은 글자 그대로 비교), Cursor에는 마켓판이 하나 이상 있으면 된다. 시험은 `csharp-source.test.mjs`, Linux CI. 확장 설치를 기다리는 `wait-extensions.sh`(B9)도 `.obsolete`에 적힌 폴더는 설치로 보지 않는다. 같은 큐를 VS Code 프로필로 돌리면 B10이다. 최종 검토 뒤 더한 것: `.git`의 다른 이름(대소문자, 8.3) 쓰기 실패(`b11-git-alias-readonly`), 호스트 전달이 남지 않음(`b6-no-host-forwarding`, 첫 세션에도. Cursor는 프로필의 첫 세션에서 전달한다), Python의 버전 붙은 소스 묶음 설치 뒤 자기 휠이 tmpfs의 `wheels/`에만 있음(`b4-pip-sdist-install`, `b4-pip-wheel-cached-off-volume`). M5-A(Task 5)에서 마지막 `secretScan` 뒤에 더한 것: 핫 리로드(1단계 완료 설계 2.6·6.4). 감시 실행 작업 `m3b-watch`를 띄우고(`detach`), `portCheck`가 `m3b-v1`을 본 뒤 표식 파일에 `m3b-v2`를 쓰고(`writeFile`), 두 번째 `portCheck`가 `m3b-v2`를 볼 때까지 잰다(`bodyWaitMs`). 단계마다 상한 180초. 서버는 표준 라이브러리만 쓰고 `127.0.0.1`에서 `GET /`에 표식 상수를 한 줄로 답한다: Python `m3b_app.py`(8766, 표식 `m3b_marker.py`), Go `cmd/serve`(8767, `cmd/serve/marker.go`), Rust `--bin m3b-serve`(8768, `src/bin/m3b-serve/marker.rs`). `.vscode/m3b-watch.sh <확장자> <명령…>`(세 예제가 같은 파일)은 1초마다 `/workspace` 아래 그 확장자 파일의 수정 시각과 크기를 비교한다(`target`, `node_modules`, 숨은 폴더는 빼고). 바뀌면 서버의 프로세스 그룹(`setsid`)을 끝내고, 끝날 때까지(최대 10초) 기다린 뒤 다시 띄운다. 작업을 끝내면 서버도 끝낸다. M5-B3에서 Go 큐의 마지막 `secretScan` 바로 앞에 `a-no-jdtls`(`! pgrep -f '[o]rg.eclipse.equinox.launcher'`, `continueOnFail`)를 더했다. 확장 볼륨은 언어끼리 함께 쓰므로, Java 회차 뒤 같은 프로필로 Go 큐를 돌려 jdt.ls가 뜨지 않는지 본다. M5-B4에서 그 바로 뒤에 `a-no-roslyn`(`! pgrep -f '[M]icrosoft.CodeAnalysis.LanguageServer'`, `continueOnFail`)을 더했다. 같은 이유로 C# 회차 뒤 Go 큐에서 Roslyn LS가 뜨지 않는지 본다. W9.2(1단계 판정)에서 B9 바로 뒤에 (a) 세 단계를 더했다. 이 세 언어는 그때까지 `languageCheck`로 잰 적이 없었다. 형 오류가 든 파일을 쓰고(`writeFile`), 정의로 이동과 오류 표시를 보고(`languageCheck`), 시험 전에 지운다(`deleteFile`). 파일은 Go `langcheck.go`, Python `lang_check.py`, Rust `tests/lang_check.rs`다. Rust는 크레이트 대상 안의 파일만 분석하므로 `tests/` 아래에 쓴다. 첫 색인이 길어 시도를 60번(5분)까지 하고, Go·Python은 24번(2분)이다. M8 Task 4에서 Rust 큐의 디버그를 `lldb-dap`으로 바꿨다. 예제의 `m3b-rust`는 `type: lldb-dap`이고 `preLaunchTask` `m3b-build`(`cargo build --bin m3b-rust-fixture`)로 빌드한다. 실행 설정에 `initCommands`·`disableASLR`·`sourceMap`을 두지 않는다(있으면 Machine 설정을 덮는다). 첫 세션의 B6 검사 뒤에 C/C++ 큐처럼 세 단계를 더했다: `lldb-dap` 설치를 기다리고(`b9-first-session-lldb-dap`), `m3b-build`를 돌리고, `src/main.rs`를 디버그한다(`continueOnFail`, 프로필의 첫 세션에서 Machine 설정이 먹는지 본다). M8 Task 5에서 그 뒤에 `closeEditors`를 더했다. 디버그가 연 `src/main.rs`가 둘째 세션에서 작업 공간이 풀리기 전에 다시 열리면, VS Code에서 rust-analyzer가 예제의 `rust-analyzer.testExplorer`(작업 공간 설정) 없이 시작해 시험을 하나도 찾지 못한다(M8 실측 보고서 "발견"). B9는 rust-analyzer와 `lldb-dap` 둘이다. 둘째 세션의 `debugRun` 뒤에 값 표시(`debugValues`: `show()`의 마지막 줄 33행에서 `text`가 `"m3b-text"`, `slice`가 `"m3b"`, `numbers`의 `[1]`이 `7`)와 코드 렌즈 디버그(`lensDebug` 둘: `main`(37행)의 Debug 렌즈로 22행에, 시험 `adds`(52행)의 Debug 렌즈로 53행에 멈춘다)를 잰다. 디버그 단계는 모두 `debugType: lldb-dap`이라, 확장 볼륨에 남은 CodeLLDB의 `lldb` 세션으로는 통과하지 않는다. `secretScan` 앞의 `r-no-download`는 C/C++ 큐의 `c-no-download`와 같은 검사다. VS Code의 Python은 확장 볼륨이 빈 세션과 이미 깔린 세션이 다르게 될 수 있으므로(보고서 `2026-12-28-joined-e2e.md`) 새 `--ext-volume`으로도 한 번 잰다 |
| `queue-node.json` | M5-B1. `queue-rust.json`과 같은 순서로 B1·B6·B7·B8, B3의 canary 넣기, B11, 핫 리로드를 잰다. B6·B11 단계는 Rust 큐와 같다. 다른 점은 이렇다. B10(rust-analyzer)과 B4(캐시)가 없다(Node.js는 캐시 이름이 없다). B8은 `npm ci`(`b8-npm-ci`)이고 시험보다 먼저 돈다(`vitest.explorer`는 `node_modules`의 Vitest로 시험을 돈다). B9는 `vitest.explorer` 하나다. B9 뒤에 (a) 네 단계가 있다: 형 오류가 든 `src/lang-check.ts`를 쓰고(`writeFile`), 정의로 이동과 오류 표시를 보고(`languageCheck`), 컨테이너에 `tsserver` 프로세스가 있는지 보고(`a-tsserver`, `pgrep -f '[t]sserver'`), 그 파일을 지운다(`deleteFile`). 감시는 `.vscode/m3b-watch.sh`가 아니라 `node --watch src/m3b-serve.ts`(이벤트 기반, 8769, 표식 `src/m3b-marker.ts`)다 |
| `queue-cpp.json` | M5-B2. `queue-node.json`의 틀이다. 다른 점은 이렇다. 첫 세션의 B6 검사 뒤에 세 단계가 더 있다: `lldb-dap` 설치를 기다리고(`b9-first-session-lldb-dap`), `m3b-build`를 돌리고, `src/main.cpp`를 디버그한다(`continueOnFail`, 프로필의 첫 세션에서 Machine 설정의 ASLR 키 둘(`lldb-dap.initCommands`, `lldb-dap.disableASLR`)이 먹는지 본다). B8이 없다. B9는 `vscode-clangd`, `lldb-dap`, C++ TestMate 셋이고, 그 뒤에 `m3b-build`가 한 번 돈다(clangd가 `build/compile_commands.json`을 찾고, TestMate가 `build/m3b_test`를 찾는다). 빌드 뒤에는 31초를 기다린다(`clangd-cdb-wait`). clangd 19는 compilation database를 찾지 못한 답을 30초 동안 다시 보지 않는다(`RevalidateMissingAfter`). 세션을 시작할 때 빌드 전에 받은 그 답 때문에 빌드 직후 연 파일도 찾지 못했다. 그 뒤 60초 안에 조회가 없어 백그라운드 색인이 시작되지 않았다(M5-B2 재실측 `c-cpp5`·`c-cpp6`. clangd만 띄워서도 같았다). (a)는 `src/lang_check.c`(`writeFile`, `languageCheck`, `deleteFile`)와 `src/lang_check.cpp`(그 사이에 `a-clangd`(`pgrep -f '^/usr/bin/clangd( |$)'`. clangd는 주 스레드 이름을 `clangd.main`으로 바꿔 `pgrep -x clangd`로는 보이지 않는다. 명령줄로 찾으므로 `clangd.path` 설정이 쓰였는지도 본다)와 `a-clangd-index`(60초 안에 `/workspace/.cache/clangd/index`에 `.idx`가 생김))다. 디버그는 `src/main.cpp`와 `src/answer.c` 둘이고, `secretScan` 앞의 `c-no-download`가 편집기 서버 폴더에 확장이 받은 `clangd`·`lldb` 실행 파일이 없는지 본다. 감시는 `.vscode/m3b-watch.sh h …`(8770, 표식 `src/m3b_marker.h`)다 |
| `queue-java.json` | M5-B3. `queue-node.json`의 틀이다. 다른 점은 이렇다. 첫 세션의 B6 검사 뒤에 두 단계가 더 있다: 세 확장의 설치를 기다리고(`b9-first-session-java`), `App.java`를 디버그한다(`continueOnFail`. Cursor가 프로필의 첫 세션에서 Machine 설정을 늦게 읽어도 디버그가 되는지 본다). canary는 `src/main/resources/m3b`에 `.txt`로 쓴다. 자원 파일이라 `mvn install`이 만든 jar에 그대로 들어간다. B8은 `mvn -B -q test-compile`(`b8-mvn-test-compile`)이고 시험보다 먼저 돈다. 받은 의존성이 캐시 볼륨(`cached/`)을 채워 B4의 빈 캐시(종료 5)를 막는다. B9는 `redhat.java`, `vscjava.vscode-java-debug`, `vscjava.vscode-java-test` 셋이다. (a)는 형 오류가 든 `src/main/java/m3b/LangCheck.java`를 쓰고(`writeFile`), `languageCheck`와 `a-jdtls`(`pgrep -f '[o]rg.eclipse.equinox.launcher'`)를 본 뒤, 그 파일이 남은 동안 `App.java`를 디버그하고(`continueOnFail`) 지운다. 빌드 오류가 없으면 빌드 실패 모달이 설정과 상관없이 뜨지 않으므로, 오류가 있을 때 재야 Machine 설정(`java.debug.settings.onBuildFailureProceed`)이 먹는지 알 수 있다. B4는 넷이다. `mvn -B -q install -DskipTests`(`b4-mvn-install`), 자기 jar가 `installed/`에만 있고 `cached/`에는 없음(`b4-installed-on-tmpfs`), 그리고 `hostCheck` 둘(`b4-cache-scan`, `b4-cache-scan-test`)이다. `hostCheck`는 캐시 볼륨(`{{devCacheVolume:maven}}`)을 읽기 전용으로 붙인 일회용 컨테이너(`{{scanImage}}`, `--network none`, `--ulimit core=1`)에서 `cache-scan.py`로 canary를 찾는다. Java 이미지에 `python3`가 없기 때문이다. B10이 없다. 감시는 `.vscode/m3b-watch.sh java …`(8771, 표식 `src/main/java/m3b/serve/Marker.java`)이고, `javac`가 `serve` 패키지를 `/tmp/m3b-serve`에 컴파일한다. jdt.ls의 `target/`과 엇갈리지 않게 하려는 것이다 |
| `queue-csharp.json` | M5-B4. `queue-node.json`의 틀이다. 다른 점은 이렇다. 첫 세션의 B6 검사 뒤에 세 단계가 더 있다: 세 확장의 설치를 기다리고(`b9-first-session-csharp`. VS Code에서 컨테이너 확장 볼륨(`sbuild-code-ext`)에 C# 확장이 없고 그 프로필에 보관 파일도 없으면 약 82 MB를 먼저 받는다. 받기 상한 10분이 이 단계의 상한 1000초 안에 든다), `app/Program.cs`를 디버그하고(`continueOnFail`), 받지 않음(`c-no-omnisharp`)을 본다. OmniSharp는 C# 파일을 처음 열 때 받으므로 디버그 뒤에 봐야 헛통과가 아니다. canary는 `lib/m3b`에 `.txt`로 쓴다. 라이브러리 `lib`(패키지 ID `M3b.Lib`)가 `m3b/*.txt`를 내장 리소스로 넣으므로 바이트 그대로 DLL에 들어간다(문자열 상수는 UTF-16이라 `cache-scan.py`가 찾지 못한다). 시험 canary는 `test/Canary.cs`다. B8은 `dotnet restore test`(`b8-dotnet-restore`)이고 B9보다 먼저 돈다. nuget.org에서 받은 시험 패키지가 HTTP 캐시 볼륨을 채워 B4의 빈 캐시(종료 5)를 막는다. B9는 `muhammad-sammy.csharp`, `nifty.nifty-dotnet`, `ms-dotnettools.vscode-dotnet-runtime` 셋이다. (a)는 형 오류가 든 `app/LangCheck.cs`를 쓰고, `languageCheck`와 `a-roslyn`(`pgrep -f '[M]icrosoft.CodeAnalysis.LanguageServer'`)을 본 뒤 지운다. 빌드 오류가 있으면 `preLaunchTask`(`m3b-build-app`)가 실패해 디버그가 시작되지 않으므로, Java와 달리 지운 뒤 디버그한다. B4는 넷이다. `dotnet pack lib`로 `/tmp/m3b-feed`에 자기 패키지를 만들고 `dotnet restore use`(`b4-pack-restore`), 자기 패키지가 전역 패키지 폴더(tmpfs)에 있고 HTTP 캐시에는 없음(`b4-own-package-on-tmpfs`), 그리고 Java 큐와 같은 `hostCheck` 둘(볼륨만 `{{devCacheVolume:nuget}}`)이다. `use/nuget.config`는 `M3b.*`를 로컬 공급원에서만 받는다(공급원 대응). 그 뒤 B10(`b10-csharp-source`, `{{csharpPin}}`), 두 번째 `c-no-omnisharp`, `secretScan` 순서다. `c-no-omnisharp`의 종료 1은 살아 있는 C# 확장 폴더에 `.omnisharp`가 있다는 뜻이고, 종료 2는 런타임 확장의 `globalStorage`에 파일이 있다는 뜻이다(.NET을 받았다). 감시는 `dotnet watch --project serve run`(8772, 표식 `serve/Marker.cs`의 메서드 본문)이고, 작업 환경의 `DOTNET_WATCH_RESTART_ON_RUDE_EDIT=1`이 고칠 수 없는 변경에서 묻지 않고 다시 시작하게 한다 |
| `queue-csharp-download.json`, `queue-csharp-download-fail.json` | C# 확장을 처음 쓸 때 받기(설계 `docs/superpowers/specs/2026-12-26-csharp-vsix-download-design.md` 6장, VS Code만). `queue-csharp.json`을 `--ext-volume sbuild-e2e-ext-<이름>`의 빈 볼륨으로 돌린 뒤, 같은 프로필과 클론에 회차마다 새 볼륨을 붙인다. 앞의 큐: 보관 파일을 그대로 둔 회차와 한 바이트를 바꾼 회차. 뒤의 큐: 보관 파일을 지우고 프로필의 `http.proxy`를 닫힌 포트로 둔 회차. 보관 파일은 `<이름>-ud\User\globalStorage\sbuild.sbuild-ui\pinned`에 있다. 어느 길로 갔는지는 확장 로그의 `language VSIX: download|cache|network`로 본다 |
| `queue-scan.json` | B3. 측정 큐가 끝나고 편집기를 닫은 뒤 같은 프로필로 다시 띄워, 프로필·`%APPDATA%`·`%LOCALAPPDATA%`·`%TEMP%`(측정 시작 뒤 바뀐 파일)·클론·`sbuild-<kind>-ext`·`-bin` 볼륨에서 네 canary를 찾는다. 또 `%TEMP%\wsl-crashes`(WSL이 컨테이너 프로세스의 코어 덤프를 쓰는 곳)에 측정 시작(`--since-min`, 기본 240분 전) 뒤 생긴 파일이 하나라도 있으면 canary와 상관없이 실패한다(`maxFiles: 0`, M5-B2 발견 7). 다른 프로세스가 열고 있어 읽지 못한 파일도 센다. 폴더가 없으면 통과다. 결과에는 파일 수만 남고 덤프 이름은 없다. 큐는 덤프를 지우지 않는다. 측정자가 측정이 만든 덤프만 이름과 시각으로 골라 지운다 |
| `queue-b5.json`, `queue-b5-node.json`, `queue-b5-cpp.json`, `queue-b5-java.json`, `queue-b5-csharp.json` | B5. 디버그 대상을 중단점에 세우고 서버 작업을 돌린 뒤 핑하지 않고 기다린다. `queue-b5.json`은 Python 큐로 가져온 클론에서 돌린다(`m3b-serve`·`m3b-py`가 그 예제에 있다). 표시(`mark b5-ready`) 뒤에 드라이버 쪽에서 세션 폐기(`onprem.mjs admin`), 서버 정지(`docker compose -p sbuild-e2e stop server`), `kill-editor` 중 하나를 하고 `watch-container`로 잰다. `queue-b5-node.json`(M5-B1)은 `queue-node.json`으로 가져온 클론에서 돌리고, 서버 작업 대신 감시 서버 `m3b-watch`를 띄운다(M5 언어 설계 8장 조건 13). 이 큐로는 `kill-editor`만 잰다. `queue-b5-cpp.json`(M5-B2)은 `queue-cpp.json`으로 가져온 클론에서 같은 것을 잰다. 전체 큐가 클론에 `m3b-v2` 표시를 저장해 두므로 먼저 표시 파일을 예제의 `m3b-v1`로 다시 쓴다. 전체 큐가 어디까지 갔는지에 기대지 않으려는 것이다. 새 세션에는 `build/`가 없으므로 감시 전에 `m3b-build`를 돌리고, 감시 서버가 답한 것(`portCheck` 8770)을 본 뒤 디버그한다. 감시의 첫 빌드와 `preLaunchTask`의 빌드가 겹치지 않게 하려는 것이다. `queue-b5-java.json`(M5-B3)은 `queue-java.json`으로 가져온 클론에서 같은 것을 잰다. 표시 파일을 `m3b-v1`로 다시 쓰는 것도 같다. 전체 큐가 (a)에서 멈췄으면 빌드 오류가 든 `LangCheck.java`가 클론에 남아 있으므로 `rm -f`로 지운다(`b5-no-lang-check`, 파일이 없어도 종료 0). 남아 있으면 Machine 설정이 먹지 않을 때 디버그 시작이 빌드 실패 모달에 붙잡힌다. 감시가 따로 컴파일하므로 빌드 단계는 없고, 감시 서버가 답한 것(`portCheck` 8771)을 본 뒤 디버그한다. `queue-b5-csharp.json`(M5-B4)은 `queue-csharp.json`으로 가져온 클론에서 같은 것을 잰다. 표시 파일(`serve/Marker.cs`)을 `m3b-v1`로 다시 쓰고, 남은 `app/LangCheck.cs`를 `rm -f`로 지운다(그 빌드 오류가 `preLaunchTask`를 멈춘다). 감시 서버가 답한 것(`portCheck` 8772)을 본 뒤 디버그한다 |
| `queue-w8-scan.json` | W8 세션 중 낯선 파일 경고(로드맵 8.2). 새 클론에서 첫 세션이 Go 예제를 가져오고 끝낸다(`w8-imported`). 둘째 세션(`startEditing`)에서 컨테이너가 `/repo`에 평문 `.gitattributes`(`* filter=mark`)를 심으려다 실패해야 한다(`w8-plant`, 종료 코드 1. M7부터 `/repo`는 읽기 전용이다). 경고는 호스트 쪽 심기(`plantHost`, E6의 `.gitattributes`·설정·훅)로 본다. 2분 안에 `cloneForeignEntriesMidSession` 알림이 떠야 한다(`messageShown`, 드라이버에는 `--expect-prompt cloneForeignEntriesMidSession`). 둘째 세션을 잰다. 첫 세션에서 심으면 가져오기가 세운 기준과 섞인다. 그다음 `unplantHost`로 심은 것을 지우고 세션을 끝낸다. 판정: 표시 `w8-planted`에서 `w8-warned`까지의 시간이 간격(30초)과 검사 시간의 합을 넘지 않는다. 세션 끝에 클론이 다시 열린다(`window --clone`). 검사 시간과 개수는 확장 로그의 `session clone scan: first ok in <ms> ms, <n> foreign`에서 읽는다. 이 큐는 엔진이 돈 직후(첫 30초 안)에 심으므로, 이 줄은 심은 파일이 든 클론의 첫 검사다(2026-12-13 실측 세 회차 모두 `1 foreign`) |
| `queue-m7-boundary.json` | M7 R1·R3. 새 클론에서 첫 세션이 Go 예제를 가져오고 끝낸다(`m7-imported`). 둘째 세션에서 R1: 컨테이너가 `/repo`에 새 파일, `.vscode`, `.gitattributes`, 하위 `.git`을 만들고, 기존 암호문을 고치고·지우고·이름 바꾸고, `.git`·`.GIT`·`GIT~1`의 `config`에 쓰려다 모두 실패한다(`r1-*`, 종료 코드 1. 대상이 없으면 3이라 틀린다). R3: `plantJunction` 뒤 2분 안에 `cloneForeignEntriesMidSession` 알림이 뜨고(정션은 링크라 낯선 항목이다), 컨테이너가 보낼 곳에 링크, 틀린 머리말, 다른 프로젝트 ID, 정상 암호문 항목을 만들고(`r3-outbox-entries`), `repoApply`로 각각 `failed`, 형식이 아닌 이름은 `rejected`(같은 호출의 다른 연산은 `ok`), 모양이 틀린 인자는 `invalid`, 정션 아래의 `put`·`remove`·`mkdir`·`prune`은 `changed`인지 본다. 정션을 둔 채 세션을 끝내고(`cloneForeignEntries`에 `open`) 다시 시작해 끝·시작 정리를 거친 뒤 `unplantJunction`이 바깥 폴더가 그대로인지 본다. 반영 호출 뒤 `r3-clone-unchanged`가 클론에 대상 이름(형식이 아닌 이름 포함)이 없고, 정션 밖 `.sbtmp-`가 없고, 보낼 곳이 비었는지 본다(호스트는 결과와 상관없이 항목을 지운다. 종료 코드 1 이름, 2 임시 파일, 4 보낼 곳, 3·5 `find`·`ls` 실패). 드라이버에는 `--expect-prompt cloneForeignEntriesMidSession`·`cloneForeignEntries`를 준다. 끝내기에서 "열기"로 답하면 정션이 든 클론이 기준이 되므로, 다음 시작에서 `cloneForeignEntriesAtStart`는 뜨지 않는다 |
| `queue-m7-flows.json` | M7 R2. 새 클론에서 Go 예제를 가져오고 끝낸다. 둘째 세션에서 파일 여섯을 쓰고 마지막 파일이 클론에 보인 뒤(`repoVersion`) 호스트에서 커밋한다. 저장하지 않은 편집과 막 저장한 파일을 둔 채 곧바로 끝내고(설계 5.6), 다시 열어 두 파일의 해시를 기다린다. 저장하지 않은 편집을 둔 채 `endNow expired`로 끝내 임시본(`hostFiles drafts`)을 보고, 다음 세션에서 그 내용으로 돌아오는지 본다. 그다음 경쟁 넷: 1은 컨테이너 저장 뒤 호스트 `git checkout HEAD -- .`, 2–4는 checkout 뒤 곧바로 컨테이너 저장이다. 충돌 사본 수와 작업 공간 해시는 기대값 없이 남기므로 보고서에서 견준다. 끝에 `repoVersions`와 보낼 곳 |
| `queue-m7-longpath.json` | M7 R6. 둘째 세션에서 호스트 경로가 260자를 넘는 파일 둘(평문 77자, 445자)을 쓰고, 클론에 보인 뒤 호스트 `git add`·`commit`, 다시 편집해 커밋, 다시 열어 해시를 기다린다. 상태 읽기(`gitSummary`)의 개수를 기대값으로 본다 |
| `queue-m7-r4-crash.json`, `queue-m7-r4-after.json` | M7 R4. `r4-crash`는 기준 트리(`%TEMP%\sbuild-e2e\m7-r5-tree`)를 가져오기 시작하고 `importDone`을 기다린다. 드라이버는 `--no-wait`로 띄우고, 클론의 파일 수가 정한 값을 넘으면 밖에서 `kill-editor`로 편집기를 죽인다. 컨테이너가 사라진 뒤 같은 클론으로 `r4-after`를 띄운다. 로컬 창이 남은 세션의 정리(`host cleanup after an unfinished session`)를 마치고 그 기록을 지울 때까지(`stateCount active 0`) 기다린 뒤 보낼 곳을 세고, 세션에서 `.sbtmp-`와 53바이트 미만 파일이 없는지, `repoVersions`, 보낼 곳을 본다. 하위 폴더에 `.sbtmp-` 파일을 심고 `r4-after`를 한 번 더 띄우면 시작 정리가 지우는지 본다 |
| `queue-m7-r5-import.json`, `queue-m7-r5-rekey.json` | M7 R5. 기준 트리(파일 5,000개)를 새 클론에 가져오고(`importDone`), 다음 세션에서 재암호화한다(앞에 `onprem.mjs admin rotate`). 시간은 확장 로그의 `WS.start done`→`import files=`, `rekey lease acquired`→`rekey complete:`로 잰다. 큐의 `{{projectId}}`는 기본 프로젝트다. 다른 프로젝트로 재려면 ID를 바꾼 사본을 쓴다 |
| `queue-m8-old-image-import.json`, `queue-m8-old-image.json` | M8 R5b(디버그 어댑터가 없는 바꾼 Rust 이미지). 새 프로필 X와 새 클론으로 `import` 큐를 돌려 예제 `rust-old-image`를 가져온다. 가져오기는 엔진이 뜬 뒤 따로 돌고 세션이 끝나는 중이면 건너뛰므로, 가져오기 완료 알림(`importDone`)을 본 뒤 끝낸다. 이 예제의 `schrodinger.yml`은 `devImage: sbuild-e2e-oldrust:m8`이다. 가져오는 첫 세션은 고른 기본 이미지(`rust`)를 쓰고, `schrodinger.yml`은 다음 시작부터 읽힌다. 같은 클론을 새 프로필 Y로 열어 `old-image` 큐를 돌린다. 첫 세션(바꾼 이미지, `lldb-dap` 없음)에서 `rustDebugAdapterMissing`이 한 번 뜨고 `rustCodelldbLeftover`는 뜨지 않아야 한다. 그 세션에서 `schrodinger.yml`을 `devImage: rust`로 고치고, 다음 세션(기본 이미지)에서는 볼륨에 CodeLLDB가 있을 때 `rustCodelldbLeftover`가 한 번 뜨고 `rustDebugAdapterMissing`은 뜨지 않아야 한다. 알림은 하네스 로그의 `{"type":"prompt","kind":"message","id":…}` 줄을 세션별로 센다. 세션마다의 `wait 60000`은 알림을 기다리는 시간이다. 이미지는 표 아래의 명령으로 만들고 지운다 |
| `queue-b9-decline.json` | B9의 거절. 새 프로필과 새 클론에서 Python 예제를 가져온다. 컨테이너 확장 볼륨(`sbuild-cursor-ext`)은 모든 Cursor 프로필이 함께 쓰므로, basedpyright가 아직 그 볼륨에 없을 때(다른 Python 세션 전에) 돌린다. 있으면 설치하지 않아 묻지도 않는다. UI 자동화가 첫 대화 상자(`detachhead`, 묶음의 첫 항목)를 취소하고 다음은 신뢰한다(`-Actions cancel,trust`). `languageExtensionDeclined`가 뜨고, basedpyright는 없고 debugpy는 설치되고, 편집이 계속되어야 한다 |
| `queue-refuse.json` | B2·B8의 거부. `--local-port-host allInterfaces`로 준비한 프로필에서는 `localPortHostExposed`, 사용자 정보가 든 `--proxy`로 준비한 프로필에서는 `containerProxyInvalid`가 떠야 한다(`--allow-failed --expect-prompt <id>`로 띄운다). B2의 거부에서는 그 클론의 컨테이너가 없어야 한다(드라이버 밖에서 라벨로 거른 `docker ps`). 편집 시작 한 단계뿐이다(거부되면 로컬 창에 남으므로 컨테이너 창 단계는 끝없이 기다린다) |
| `queue-refuse-proxy.json` | B8의 거부를 컨테이너 안에서 본다. 사용자 정보가 든 `--proxy`로 준비한 프로필에서 `containerProxyInvalid`가 뜨고 편집은 프록시 없이 시작한다(설계 5.8). 컨테이너에 프록시 환경 변수가 하나도 없어야 한다(`b8-no-proxy-env`, `NO_PROXY` 포함. `sbuild-ui`는 프록시가 있을 때만 `NO_PROXY`를 넣는다). `--expect-prompt containerProxyInvalid`로 띄운다 |

B11(컨테이너가 클론에 남기는 것)의 심는 큐와 그 대조 명령은 없앴다. M7부터 `/repo` 전체가 읽기 전용이라 심는 단계 자체가 실패한다. 컨테이너가 클론에 쓰지 못하는지는 `queue-m7-boundary.json`이, `.git`과 그 다른 이름은 언어별 큐의 `b11-git-readonly`·`b11-git-alias-readonly`가 본다. 낯선 항목이 남은 채 세션이 끝나면 클론을 그대로 다시 열지 않는다는 판단은 단위 시험(`end-rules.test.ts`의 `reopenDecision`, `clone-check.test.ts`)만 본다. 편집기로 그 자리를 재는 큐는 없다(`queue-m7-boundary.json`은 알림에 "열기"로 답한다). 앞의 실측 기록은 `docs/superpowers/reports/2026-11-28-m3b-e2e.md`에 있다.

M8 R5b의 바꾼 이미지 `sbuild-e2e-oldrust:m8`은 M8 전 판(0.2.6, bookworm)의 Rust 이미지를 바탕으로 만든다. `sbuild-dev-rust:0.2.6`이 없으면 `v0.2.6` 태그의 `images/`로 먼저 만든다. 컨테이너에서 이름을 풀지 못하는 PC에서는 `docker build`에 `--build-arg`로 프록시(`http_proxy`, `https_proxy`)를 넘긴다(`pnpm images:test`의 `SBUILD_BUILD_PROXY`와 같다).

```powershell
git worktree add --detach "$env:TEMP\sbuild-e2e\v026" v0.2.6
docker build --label project=SchrodingerBuild -t sbuild-dev-rust:0.2.6 -f "$env:TEMP\sbuild-e2e\v026\images\dev-rust\Dockerfile" "$env:TEMP\sbuild-e2e\v026\images"
git worktree remove "$env:TEMP\sbuild-e2e\v026"
"FROM sbuild-dev-rust:0.2.6" | docker build --label project=SchrodingerBuild -t sbuild-e2e-oldrust:m8 -
# 측정 뒤. sbuild-dev-rust:0.2.6도 측정 전에 없던 것이면 지운다
docker image rm sbuild-e2e-oldrust:m8
```

### 창 감시

격리 편집기의 창이 최소화되면 1–2분 뒤부터 두 확장 사이의 명령이 늦어져 컨테이너 쪽이 답하지 않는 것처럼 보인다. 그 회차의 시간과 핑 결과는 쓸 수 없다. 그래서 `launch`는 큐가 도는 동안 2초마다 창을 보고, 있었던 일을 그 실행의 로그(`<프로필>.jsonl`)에 `editorWindow` 기록으로 남긴다. `ts`는 본 시각이고, 창은 처음 본 순서대로 1부터 센 번호다. 제목은 읽지 않는다.

| `event` | 뜻 |
|---|---|
| `launched` | `launch`가 편집기를 띄우기 전에 남긴다(`keepBehind`). 감시가 아직 보기 전에도 `minimize-window`가 `--keep-behind`를 알아본다 |
| `watching` | 감시가 보기 시작했다(`keepBehind`). 이 기록이나 `seen`이 없으면 최소화 기록이 없어도 최소화되지 않았다는 뜻이 아니다 |
| `seen` | 그 번호의 창을 처음 보았다 |
| `editorGone` | 프로필의 편집기가 30초 동안 없거나, 큐가 끝난 뒤 볼 때 창이 이미 닫혀 있어 감시를 끝냈다. 그 뒤에 다시 뜬 창은 보지 않는다 |
| `minimized`, `restored` | 최소화된 것을, 그 뒤 되돌아온 것을 보았다. `minimizedMs`는 그 사이의 시간이다(2초 단위로 본다) |
| `closed` | 최소화된 채 닫혔다. `minimizedMs`는 그때까지의 시간이다 |
| `sentBehind` | `--keep-behind`에서 창을 뒤로 보냈다. `ok`가 `false`면 Windows가 받지 않았다 |
| `watched` | 큐가 끝난 뒤 한 번 더 보고 감시를 마쳤다. 이때는 창을 건드리지 않는다 |
| `watchFailed` | 감시가 도중에 끝났다. 그 뒤는 모른다 |

- 옵션이 없으면 기록만 한다. `--keep-behind`면 창을 처음 보았을 때 한 번 다른 창 뒤로 보내고, 최소화되면 되돌려 다시 뒤에 둔다. 뒤로 보내기는 초점을 옮기지 않는다. 최소화된 창을 되돌리면 활성화하지 않고 부탁해도 편집기가 스스로 초점을 가져간다. 그 뒤에 친 글자는 뒤에 가려진 편집기로 들어가므로, 사람이 쓰고 있는 PC에서는 `--keep-behind`를 주지 않는다. 요청자가 창을 앞으로 꺼내면 그대로 둔다.
- 명령줄에 그 프로필 폴더가 든 편집기 프로세스의 창만 보고 옮긴다(`m3b/window-watch.ps1`).
- `launch`의 요약은 창이 몇 번, 모두 몇 초 최소화됐는지 한 줄로 찍는다. 되돌아온 것을 보지 못한 창은 로그의 마지막 기록까지를 센다. 본 창이 없으면 `none seen`이고, 감시가 먼저 끝났거나 `watched`가 없으면 끝까지 최소화되지 않았다고 말하지 않는다. `--no-wait`면 감시가 따로 뜬 프로세스(`watch-window`)에서 돌고, 로그의 기록으로 본다. M13 드라이버도 `--keep-behind`를 받아 넘기고 큐마다 결과에 그 줄을 적는다.
- 2026-12-27에 격리 프로필의 VS Code 1.151.1 창 하나로 확인했다. 최소화와 되돌아옴이 2초 안에 기록됐고, 최소화한 채 큐를 끝내도 기록됐다. 되돌린 뒤에는 앞에 있던 다른 창 대신 편집기가 초점을 가졌다(`ShowWindowAsync`와 `SetWindowPlacement` 모두). Cursor로는 재지 않았다.

### 작업 공간 신뢰

`security.workspace.trust.enabled`는 애플리케이션 설정이라 사용자 설정에 적은 값만 듣고, 바꾸면 편집기가 다시 시작하겠느냐고 묻는다. 그래서 `prepare`가 편집기를 띄우기 전에 적는다. 창마다 신뢰된 창인지는 하네스 로그의 `activate` 기록에 있는 `trusted`(`vscode.workspace.isTrusted`)로 본다. 제품이 사용자에게 알리고 권하는 것은 `docs/extension.md` "작업 공간 신뢰"에 있다. 아래는 2026-12-27에 격리 프로필에서 잰 것이다.

| | Cursor 3.31.15 | VS Code 1.151.1 |
|---|---|---|
| 신뢰의 기본값 | 꺼짐. 어느 폴더든 신뢰된 것으로 본다(`trusted: true`) | 켜짐 |
| `task.allowAutomaticTasks`의 기본값 | 켜짐. 폴더를 열 때 도는 작업(`runOn: folderOpen`)은 신뢰를 켜고 폴더를 신뢰하지 않았을 때 시작하지 않는다. 사용자 설정에서 이 값만 끄는 것으로는 막지 못한다 | 꺼짐. 저장소가 바꿀 수 없다 |
| 신뢰를 켰을 때 컨테이너 창 | 클론마다 처음에는 신뢰되지 않은 창으로 열린다. 언어 확장을 설치할 때 "Do you trust the authors of the files in this folder?"를 묻는다. `Trust Workspace & Install`을 누르면 창이 신뢰되고 확장 호스트가 다시 시작하며, 그 뒤 작업과 디버그가 된다. 같은 클론의 다음 세션은 처음부터 신뢰된 창이고 묻지 않는다(컨테이너 이름이 클론마다 같다) | 신뢰된 창으로 열린다 |

- 신뢰를 켜고 로컬 클론 창을 신뢰하지 않은 채로도 한 세션이 끝까지 된다. Cursor 3.31.15에서 가져오기, 컨테이너 창, 언어 서버, 터미널, 작업, `npm ci`, 시험, 디버그, 세션 끝까지 22단계가 모두 통과했다. VS Code 1.150.0에서도 같은 22단계가 통과했다(`docs/superpowers/reports/2026-12-27-vscode-agent-host-block-e2e.md`). 그 회차의 하네스 로그에서 로컬 창은 `trusted: false`, 컨테이너 창은 `true`였다(보고서에는 적지 않은 값이다).
- Cursor를 `--workspace-trust on`으로 재면 그 대화 상자에 답해야 한다. `launch --a11y`로 띄우고 `m3b/uia-trust.ps1 -Actions trust-workspace`를 함께 돌린다. 이름이 정확히 `Trust Workspace & Install`인 단추만 누른다. 게시자를 묻는 대화 상자의 `trust`·`cancel`과 이어 쓸 수 있고(`-Actions trust-workspace,trust`), 대화 상자가 뜨는 순서대로 적는다. 모르는 동작이 있으면 아무것도 누르지 않고 종료 코드 2다. 이 동작은 아직 편집기에서 돌려 보지 않았다.

### M3-B 단계

canary 값은 지금처럼 `SecretStorage`에서 읽고 큐 필드로 넘기지 않는다. 채널마다 다른 canary(`channelCanary`: `c` + 채널 첫 글자 + `_` + 32자리 hex)를 써서, 같은 상태 DB 안에서도 어느 채널에서 나왔는지 가린다. 결과에는 불리언, 줄 번호, 개수, 종료 코드만 남는다.

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `canaryFixture {lang, dir}` | `dir`에 이름과 실패 문구가 `canaryTest`인 실패하는 시험을, 작업 공간 루트에 `canaryTerminal`을 base64로 담은 `terminal-canary.b64`를 쓴다. 파일 바이트에는 터미널 canary가 없다 | `files` |
| `terminalCanary {cwd?}` | 터미널을 만들어 `echo <canaryTerminal>`과 `base64 -d terminal-canary.b64`를 보낸다 | `ok` |
| `runTask {label, timeoutMs, detach?}` | 작업 공간 작업을 이름으로 돌리고 프로세스가 끝나기를(`detach`면 시작을) 기다린다 | `exitCode`, `started` |
| `runTests {discoverMs, timeoutMs}` | 시험 화면을 열고 목록을 새로 고친 뒤 `discoverMs` 뒤 `testing.runAll`. 편집기가 찾은 시험만 돌므로, 그 앞에 `openFile`로 시험 파일을 연다(Go와 rust-analyzer는 연 파일의 시험을 찾는다). 편집기가 작업 공간 저장소 `testResults/`에 새로 쓴 기록을, 끝난 실행(`completedAt`)으로 읽힐 때까지 15초 동안 다시 읽는다. 결과가 난 시험(통과·실패)이 하나 이상 있어야 통과한다. 기록에는 시험 이름과 실패 문구가 들어 있어서 개수만 읽는다 | `elapsedMs`, `testResultFiles`, `testItems`, `testsPassed`, `testsFailed`, `unreadableRecords` |
| `debugRun {config, file, line, variable, expect, timeoutMs, keepStopped?, debugType?}` | `file:line`(1부터)에 중단점을 걸고 `launch.json`의 구성 이름으로 시작한다. 그 줄에서 멈추고, 한 번 건너뛰어 다른 줄로 가고, 그때 `variable`이 `expect`인지 메모리에서 비교한다. 변수는 싼 범위부터 찾고, 없으면 비싼 범위도 찾는다. VS Code 1.150의 `js-debug` 1.140은 ES 모듈 범위를 비싸다고 표시하는데, Node가 돌리는 `.ts`의 최상위 `const`가 거기 있다(M5-B1 실측). 판단은 `dev-debug.ts`에 있다. `debugType`(M8, 다음 두 단계도)이 있으면 멈춘 세션의 종류(`session.type`)가 그것이어야 통과한다. 종류 문자열은 로그에 쓰지 않는다 | `atBreakpoint`, `stoppedLine`, `lineAfterStep`, `variableFound`, `valueMatches`, `sessionTypeMatches` |
| `debugValues {config, file, line, values, debugType?, timeoutMs}` | M8 R3. `debugRun`처럼 멈추되 건너뛰지 않고, 멈춘 프레임에서 `values`(1–8개)의 값마다 `variable`이나 그 자식(`child`: `[1]` 같은 자리나 필드 이름)이 `expect`인지 메모리에서 비교한다(`valueEquals`). 자식이 없는 변수의 자식은 요청 없이 없음이다 | `atBreakpoint`, `stoppedLine`, 값마다의 `found`·`matches`, `sessionTypeMatches` |
| `lensDebug {file, lensLine, pick, line, debugType?, timeoutMs}` | M8 R4. `file:line`에 중단점을 걸고, 커서를 `lensLine`에 둔 뒤 편집기의 렌즈 목록(`codelens.showLensesInCurrentLine`)에서 `pick`(0부터) 자리를 고른다. 목록은 첫 항목이 골라진 채 열리므로 rust-analyzer의 Debug(Run 다음)는 `pick: 1`이다. 렌즈 명령을 직접 부르지 않는 것은 UI 쪽 확장이 받은 rust-analyzer 렌즈에 명령이 없었기 때문이다(M8 스파이크 S3). 45초 안에 디버그 세션이 하나도 시작하지 않으면 목록을 닫고 다시 고른다. 세션이 시작했으면(앞서 고른 것의 빌드가 늦게 끝나 다음 시도 중에 시작할 수도 있다) 고르기를 멈추고 목록을 닫은 뒤 마감까지 기다린다. 마감 뒤에는 고르지 않는다. 렌즈 이름은 읽지도 쓰지도 않는다 | `attempts`, `sessionsStarted`, `atBreakpoint`, `stoppedLine`, `sessionTypeMatches` |
| `debugInputs {config, file, line, timeoutMs}` | `canaryDebug`를 조건식, 로그포인트, 함수 중단점, 조사식(`debug.addToWatchExpressions`), 디버그 콘솔 평가(DAP `evaluate`, `context: repl`)에 넣는다. 중단점과 조사식은 남긴다 | `watchAdded`, `evaluated` |
| `containerCheck {label, argv, stdin?, expectExit, timeoutMs?}` | 호스트에서 `docker exec -i <이 창의 컨테이너> …argv`. `stdin`(`canary`, `canaryTerminal`, `canaryTest`, `canaryDebug`, `gitEmail`)은 한 줄에 값 하나로 표준 입력에만 쓴다. `gitEmail`은 호스트의 `git config --global user.email`이다. 출력은 버린다 | `label`, `exitCode` |
| `hostCheck {label, argv, stdin?, expectExit, timeoutMs?}` | 호스트에서 `argv`를 그대로 돌린다. `argv[0]`은 `docker`여야 한다(M5-B3: 컨테이너 밖에서만 보이는 캐시 볼륨을 일회용 컨테이너로 검색한다). `stdin`은 `canary`와 `canaryTest`뿐이고 표준 입력에만 쓴다. 출력은 버리고, 시간 상한(기본 600초. 일회용 컨테이너가 이미지를 먼저 받을 수 있다)을 넘으면 프로세스를 끝내고 실패다 | `label`, `exitCode` |
| `portCheck {port, timeoutMs, expectBody?}` | 호스트에서 편집기의 포트 전달을 기다리고(30초, 그 뒤 `asExternalUri`), `127.0.0.1`로는 접속되고 이 PC의 루프백이 아닌 IPv4 주소로는 안 되는지, `docker inspect`의 `HostConfig.PortBindings`·`NetworkSettings.Ports`에 바인딩이 없는지 본다. `expectBody`(실측 예제의 표식만: `m3b-` 뒤에 소문자·숫자 1–16자)가 있으면, 접속된 뒤 남은 시간 안에 `GET /`을 보내(요청마다 2초 상한, 응답을 받거나 실패한 뒤 1초 쉬고 다시) 본문(4096바이트까지, 앞뒤 공백 제외)이 그 표식과 같아질 때까지 기다린다. 마지막 요청이 남은 시간 끝에 걸치면 `timeoutMs`를 3초쯤 넘길 수 있다. 그때 `ok`는 표식까지 맞아야 참이다. 본문은 남기지 않는다 | `localhost`, `autoForwarded`, `samePort`, `lanAddresses`, `lanReachable`, `hostBindings`, `publishedPorts`. `expectBody`가 있을 때만 `bodyMatched`, `bodyWaitMs` |
| `workspaceBytes {expect}` | `docker exec … df -B1 --output=size /workspace`가 `expect`인지 | `bytes` |
| `command {id, account?}` | `account`는 명령 안의 로그인 입력에 답한다(`sbuild.importCode`는 컨테이너를 띄우기 전에 로그인한다) | `id` |

- `secretScan`의 `values`에 `canaryTerminal`·`canaryTest`·`canaryDebug`를 넣을 수 있다. 건수는 값마다 따로 센다. canary 접미사에 `.rs`가 있다.
- 디버그는 디버그 초점(`vscode.debug.activeStackItem`)과 DAP 요청(`stackTrace`, `next`, `scopes`, `variables`)으로 잰다. 디버그 어댑터 추적기는 같은 확장 호스트의 어댑터만 보는데, 언어 디버거는 컨테이너의 확장 호스트에서 돈다.
- 디버그 콘솔 입력은 DAP로만 넣는다. 콘솔 입력 칸에 글자를 치는 방법은 쓰지 않는다. 초점이 소스 편집기에 있으면 canary가 작업 공간 파일과 그 백업에 들어가기 때문이다. 그래서 편집기의 콘솔 입력 기록은 재지 않는다.
- 터미널 출력은 확인하지 않는다. 보낸 뒤 3초 기다린다. 이 단계를 만들 때(M3-B)는 확장의 API 판이 1.90이라 셸 통합으로 출력을 읽을 수 없었다.

## M4 비교·병합 실측

M4 설계(`docs/superpowers/specs/2026-11-29-m4-git-diff-merge-design.md`) 8장의 E1–E8을 잰다. 계획: `docs/superpowers/plans/2026-12-05-m4-git-diff-merge.md` Task 8(하네스)·Task 9(측정). 드라이버는 M3-B의 `m3b.mjs`이고, 편집기는 한 번에 하나만 띄운다. 큐는 창마다 하나다(`launch`는 큐 하나를 끝까지 돌리고, 큐 사이의 서버 조작과 드라이버 명령은 사람이 한다).

```powershell
node scripts/e2e/onprem.mjs up
pnpm --filter sbuild-ui package:dev
node scripts/e2e/m3b.mjs prepare --editor cursor --profile m4c
node scripts/e2e/m3b.mjs bare --name m4                          # 처음이면 M4 씨앗(m4-seed)도 만든다
node scripts/e2e/m3b.mjs clone-from --name a --from m4
node scripts/e2e/m3b.mjs launch --profile m4c --queue scripts/e2e/m4/queue-01-a-e1-e2.json --clone "$env:TEMP\sbuild-e2e\m3b\clones\a"
node scripts/e2e/m3b.mjs close-editor --profile m4c
node scripts/e2e/m3b.mjs clone-from --name b --from m4          # 01의 push 뒤
node scripts/e2e/m3b.mjs launch --profile m4c --queue scripts/e2e/m4/queue-02-b-e3-theirs.json --clone "$env:TEMP\sbuild-e2e\m3b\clones\b"
# … 03–12. 창마다 close-editor
node scripts/e2e/m3b.mjs cleanup --profile m4c                  # 프로필과 M4가 만든 것 모두
```

| 명령 | 하는 일 |
|---|---|
| `bare --name <n>` | `%TEMP%\sbuild-e2e\m3b\bare\<n>.git`에 `git init --bare -b main`. `m4-seed`가 없으면 32바이트 무작위 값(hex)을 쓴다. 같은 측정의 `launch`마다 같은 씨앗이 들어간다 |
| `clone-from --name <n> --from <bare 이름>` | `clones\<n>`에 그 bare 저장소를 `git clone`한다. `origin`이 bare라 `hostGit push`·`pull`에 경로가 필요 없다. 클론의 로컬 설정에 고정 신원(`sbuild-e2e`, `sbuild-e2e@example.invalid`), 서명 끔, `merge.conflictStyle merge`, `rerere.enabled false`, `pull.ff true`를 둔다. 요청자의 전역 git 설정(실명, 서명, zdiff3, rerere, `pull.ff only`)이 결과를 바꾸지 않게 하려는 것이다. 빈 저장소를 받으면 `HEAD`를 `main`으로 둔다 |
| `worktree --clone-name <n> --name <w>` | `clones\<n>`에서 `git worktree add clones\<w>`(가지 `<w>`가 생긴다) |
| `cleanup [--profile <p>] [--clone-name <n>]` | `--profile`과 `--clone-name`은 M3-B와 같다. 늘 M4 것도 지운다: 연결된 worktree를 `git worktree remove --force`로 먼저 걷고, `clone-from`·`worktree`가 만든 클론(`m4-clones.json`에 적힌 것), `bare\`, `m4-marker\`, `m4-seed`를 지운다. 지우지 못한 것이 있으면 종료 코드 1이다. `--profile` 없이 부르면 편집기를 찾지 않는다 |

- 템플릿의 자리표시자에 `{{m4Fixture}}`(`scripts/e2e/fixtures/m4`, 가져오기 원본)와 `{{m4Seed}}`(씨앗이 없으면 `launch`가 멈춘다)를 더했다. 이름에 숫자가 든 자리표시자는 전에는 채워지지 않고 그대로 큐에 들어갔다. 이제 모르는 모양의 자리표시자는 `launch`가 거부하고, 하네스가 큐를 거부하면(`queueInvalid`) 시간 초과까지 기다리지 않고 바로 실패한다.
- 계정: 클론 A는 dev1, 클론 B는 dev2(E3의 "다른 계정"). 프로필 하나로 창마다 로그인한다.
- 예제(`fixtures/m4`)는 `src/main.txt`, `src/old.txt`(E1에서 지운다), `%41.txt`, `notes.txt`, 바이너리 `logo.bin`이다. `dir with space/a#b?.txt`는 Windows 파일 이름에 `?`를 쓸 수 없어 큐의 `writeFile`이 컨테이너에서 만든다. `*.bin`은 루트 `.gitattributes`에서 `binary`다.
- 기대 해시는 템플릿에 적혀 있다. canary는 해시를 적는 파일에 넣지 않고 `notes.txt`(내용)와 `names/`(이름)에만 `writeCanaryLine`으로 쓴다. 합친 내용(E3 ③)의 해시는 편집기 merge-conflict 확장의 "둘 다 받기"가 현재 쪽 뒤에 들어오는 쪽을 붙인다고 보고 정했다. `pull --rebase`에서 현재(HEAD)는 upstream, 곧 클론 B 쪽이라 `ours`·`theirs`의 기대값과 합친 줄 순서가 다른 둘과 반대다.

| 큐 | 창 | 재는 것 | 큐 앞에 할 것 |
|---|---|---|---|
| `queue-01-a-e1-e2` | A | 가져오기, `writeCanaryLine head`·`name`(이름 canary 파일을 연다: E4 양성 대조), 기준 커밋과 `push -u`. E1: 고침 5(`notes.txt`의 head 줄 지움 포함, 바이너리 1), 지움 1, 새 파일 1(`add -A`), 추적 안 함 1 → `staged 7, changes 0, untracked 1`(M11부터 호스트가 스테이징한 것은 "스테이징된 변경"). E2: 특수 이름을 포함한 `gitOpen head`의 해시, 바이너리는 "비교하지 않음" 문구의 해시, `src/main.txt`를 연 뒤 `quickDiffServed ≥ 1`(M11부터 `add -A` 앞에서 잰다. 다 스테이징된 파일에는 quick diff 원본이 없다). 커밋·push, `docker inspect` 검색 | `bare`, `clone-from a` |
| `queue-02-b-e3-theirs` | B | `connect`, E3 ① 1회차(같은 줄, `notes.txt`의 `theirs` 줄, A가 건드리지 않는 `%41.txt`) 커밋·push | `clone-from b` |
| `queue-03-a-e3-ours-e6` | A | E3 ② 1회차와 E6: 충돌 뒤 `plantHost` → `unreadable 1`로 다시 읽힘 확인 → `markerCheck none` → `compareSides` 해시 → 병합·둘 다 받기·해결됨 → `gitMarkResolved` 알림 → `markerCheck none` → `markerCheck some, control` → `unplantHost` → `commit --no-edit`·push. `/repo/.git` 쓰기 실패, `docker inspect` 검색 | |
| `queue-04-b-e3-check-theirs-diff3` | B | E3 ③ 1회차(`fileSha256`), ① 2회차 | |
| `queue-05-a-e3-ours-diff3` | A | `merge.conflictStyle diff3`로 ② 2회차, 끝에 `merge`로 되돌린다 | |
| `queue-06-b-e3-check-theirs-rebase` | B | ③ 2회차, ① 3회차 | |
| `queue-07-a-e3-ours-rebase` | A | `pull --rebase`로 ② 3회차, `rebase --continue` | |
| `queue-08-b-e3-check` | B | ③ 3회차 | |
| `queue-09-scan-e4-e7` | A(로컬 창만) | E4·E7: `m4Canary`·`m4CanaryName`을 프로필, `%APPDATA%`, `%LOCALAPPDATA%`, `%TEMP%`, 클론 A·B, bare, 확장 볼륨에서 찾는다. 이름 canary의 양성 대조 위치가 나오므로 `--allow-failed`로 띄운다 | `close-editor` 뒤 다시 `launch` |
| `queue-10-a-e5-rekey` | A | E5: 재암호화 → 다시 시작 → 옛 판 HEAD 객체의 `gitOpen head` 해시 | `onprem.mjs admin rotate` |
| `queue-11-a-e5-destroyed` | A | E5: "파기된 키 판" 문구의 해시, 재암호화 커밋·push | `onprem.mjs admin destroy <옛 판>` |
| `queue-12-wt-e8` | wt | E8: worktree에서 E1·E2, 커밋 뒤 `changes 0`, 가지 둘을 만들어 `merge`로 충돌(암호화된 파일은 git에 바이너리라 작업 트리는 그대로) → `conflicts 1`, `merge --abort` | `worktree --clone-name a --name wt` |

### M4 단계

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `hostGit {args, expectExit?}` | 호스트에서 `git -C <이 창의 클론> …args`. 사용자가 하는 git이라 막음을 걸지 않는다. 첫 인자는 `add`, `commit`, `push`, `pull`, `fetch`, `merge`, `rebase`, `cherry-pick`, `checkout`, `switch`, `reset`, `rm`, `config`, `worktree` 가운데 하나다(`gc`, `-c`, `--exec-path` 등은 거부). 환경에 `GIT_EDITOR=true`, `GIT_SEQUENCE_EDITOR=true`, `GIT_MERGE_AUTOEDIT=no`, `GIT_TERMINAL_PROMPT=0`을 두어 사람을 기다리지 않는다. 하네스가 부르는 모든 git(이 단계, 심기·걷기, `markerCheck`의 대조, 검색)은 `host-git.ts`와 같은 목록(`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`, `GIT_CEILING_DIRECTORIES`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`·`GIT_CONFIG_KEY_*`·`GIT_CONFIG_VALUE_*`)을 환경에서 뺀다. 띄운 셸의 `GIT_DIR`가 `git -C <클론>`을 다른 저장소로 보내지 않게 하려는 것이다. 그 밖에는 막음이 없다. 출력은 버리고, 5분 상한이다. 이 창의 클론은 컨테이너 창이면 세션의 클론, 로컬 창이면 연 폴더다 | `command`(첫 인자), `exitCode` |
| `gitSummary {expect, timeoutMs}` | `WS.gitSummary`를 1초마다 불러 `expect`의 개수(`conflicts`, `changes`, `untracked`, `unreadable`은 같음, `quickDiffServed`는 하한)가 맞을 때까지 기다린다. 첫 상태가 오기 전의 0은 맞은 것으로 치지 않는다 | 개수, `matched` |
| `gitOpen {path, side, sha256?, timeoutMs}` | `head`는 `sbuild.git.open`, `ours`·`theirs`는 `sbuild.git.compareSides`를 컨테이너 URI로 부른다. 같은 경로의 비교 탭이 열려 있으면 먼저 닫는다. 명령 뒤 새로 생긴 비교 탭을 모든 탭 그룹에서 찾는다(Cursor 컨테이너 창에서 활성 그룹에 탭이 없고 비교는 다른 그룹에 열린 적이 있다). 그 탭의 `sbuild-git:` 쪽(`head`·`ours`는 왼쪽, `theirs`는 오른쪽)의 경로가 `/<path>`인지, 그 문서의 글이 `sha256`인지 본다. 찾지 못하면 `NoDiffTab`과 탭의 종류·URI 스킴(경로 없음)을 남긴다. 글은 이 확장 호스트에서 `textDocuments` 또는 `openTextDocument`로 읽고, 옛 키를 받는 중일 수 있어 `timeoutMs`까지 다시 읽는다. 글과 해시는 남기지 않는다. `sha256`이 없으면 읽히는지만 본다(canary가 든 `notes.txt`) | `opened`, `uriMatches`, `contentMatches`(또는 `contentReadable`), 실패면 `contentReason`(`Mismatch`, `DocumentUnavailable`) |
| `gitAction {action, path, timeoutMs}` | `sbuild.git.merge`·`markResolved`·`keepRemaining`·`deleteFile`을 `{ confirmed: true }`로 부르고 `timeoutMs`까지 기다린다. 병합은 `written`, 나머지는 `resolved ≥ 1`이고 `failed`·`unsettled`가 0이어야 통과다 | `outcome`(병합 결과 코드, 개수, 오류 코드, `timeout`, `invalid`) |
| `acceptConflicts {path, which}` | 먼저 `merge-conflict.accept.all-<which>`(`current`, `incoming`, `both`)가 `getCommands(true)`에 있는지 보고, 없으면 `NoMergeConflictCommand`로 실패한다. merge-conflict 확장은 `extensionKind`가 없어 컨테이너의 확장 호스트에서 돌고, `all-both`는 URI를 받지 않고 그 호스트의 활성 편집기에 대해 돈다. 그래서 시도마다 파일을 다시 보이고, 이 호스트에서 활성이 될 때까지(최대 2초) 기다린 뒤 0.5초 두고 명령을 부르고, 고친 글이 돌아올 때까지(최대 2초) 본다(최대 세 번). 그다음 저장한다 | `markersBefore`, `markersLeft`, `attempts`, `activeHere`(파일이 이 호스트에서 활성이었던 시도 수), `saved` |
| `writeCanaryLine {path, channel, open?}` | `head`·`ours`·`theirs`: 작업 공간 파일 끝에 그 채널의 파생 canary 한 줄을 붙인다. `name`: 빈 파일 `<path>/m4-<canary>.txt`를 만들고, `open: true`면 편집기로 연다(`name`에서만) | `written`, `opened` |
| `repoApply {label, ops, expect}` | M7 R3. `sbuild.ui.repo.apply`를 `{ ops }`(적힌 그대로)로 부르고, 결과 종류 목록이나 `invalid`를 `expect`와 비교한다. 경로는 형식만 맞는 이름, 항목 ID는 고정 16진수를 쓴다 | `label`, `got`(종류 목록, `invalid`, `malformed`) |
| `plantJunction {}` / `unplantJunction {}` | M7 R3. 이 창의 클론에 `JUNCTION_NAME`(`j` 32자) 정션(Windows 밖에서는 폴더 링크)을 만들어 드라이버 작업 폴더의 `m7-outside`(파일 하나와 `.sbtmp-` 파일 하나)를 가리키게 하고, 그 폴더의 해시를 `m7-outside.sha256`에 둔다. 창이 바뀌어도 이어진다. `unplantJunction`은 해시가 그대로인지 본 뒤 링크만 지우고(가리키는 곳은 그대로) 바깥 폴더를 지운다 | `planted`, `unchanged`, `wasLink` |
| `plantHost {}` / `unplantHost {}` | 이 창의 클론에 E6의 설정 `core.fsmonitor`·`filter.mark.clean`, 훅 `post-index-change`, 작업 트리 `.gitattributes`(`* filter=mark`)를 심고 걷는다. 셋 다 실행되면 `<로그 폴더>\m4-marker\<종류>-<PID>`를 만드는 셸 명령이다. clean 필터는 내용을 그대로 넘긴다(`cat`). 훅은 `core.hooksPath`와 상관없이 클론 자신의 훅 폴더(`git rev-parse --git-common-dir`의 `hooks`, worktree면 주 클론의 것)에 둔다. 그 폴더가 링크를 따라가도 공통 git 폴더 안이 아니면 심지도 걷지도 않는다(`NoHooksFolder`). 넷 중 하나라도 이미 있으면 심지 않고, 걷을 때는 심은 내용 그대로인 것(훅은 링크가 아닌 일반 파일)만 지운다 | `planted`, `parts` |
| `markerCheck {expect, control?, minStaged?}` | 표식 수를 종류별로 센 뒤 지운다. 스테이징 목록(`diff --cached --raw`)과 저장소 열기는 `host-git.ts`의 막음(`runGit`, 같은 빈 훅 폴더)으로 한다. `control: true`면 세기 전에 막음 없이 `git add -- <스테이징한 경로>`를 한다(양성 대조). `none`은 표식 0이고 스테이징한 blob마다 디스크 파일과 같아야 통과다. 스테이징한 것이 없어도 이 비교는 참이므로, `minStaged`(0 이상의 정수)를 주면 스테이징한 경로가 그보다 적을 때 실패한다. 03은 해결됨으로 표시한 뒤의 `none` 검사에 그 경로 수(2)를 준다. `some`은 1 이상이면 통과다 | `markers`, `byKind`, `staged`, `stagedEnough`(`minStaged`가 있을 때), `stagedMatches`, `controlExit` |

- 파생 canary: 큐의 `m4Seed`에서 `sha256(seed + ':' + channel)`의 hex(64자)다. 하네스 메모리에만 있다. 렌더한 큐 파일(`%TEMP%` 아래)에는 씨앗만 있어 E4의 `%TEMP%` 검색에 걸리지 않는다.
- `secretScan`의 값 `m4Canary`(`head`·`ours`·`theirs`, 내용 바늘)와 `m4CanaryName`(`name`, 내용 바늘과 이름 바늘). 큐에 `m4Seed`가 없으면 `NoM4Seed`로 실패한다. `git` 대상도 파일과 폴더 이름에서 이름 바늘을 찾는다. 호스트 작업 트리에는 암호화된 이름만 있어야 하므로, 추적하지 않는 빈 파일이라도 이름에 canary가 있으면 샌 것이다.
- E6의 심기는 이 PC(git 2.56.0.windows.2)에서 편집기 없이 대조했다: 막은 `status`·`diff --cached`·`add`는 표식 0, 막지 않은 `add`는 내용이 바뀐 파일에서 fsmonitor 2(훅 버전 2, 1), clean 1, `post-index-change` 1, 바뀌지 않은 파일에서 fsmonitor 2, `post-index-change` 1이다. 훅은 클론 자신의 `hooks` 폴더에 심는다. 전역 `core.hooksPath`가 있는 PC에서는 git이 그 폴더를 보지 않으므로, 막지 않은 대조에서도 심은 훅이 돌지 않는다. 그때 대조의 표식은 필터와 fsmonitor에서만 나온다(`byKind`로 본다).
- 03이 `plantHost`와 `unplantHost` 사이에서 멈추면 심은 것이 클론 A에 남는다. 그 클론으로 `launch`하면 편집기의 로컬 창이 심은 클론을 연다. 설계상 제품은 낯선 항목이 남은 클론을 다시 열지 않는다(B11). 2026-12-06 측정에서 하네스가 45초 기다리기만 한 로컬 창에서 clean 표식 32개가 나왔다(fsmonitor·훅 0). 같은 상태의 컨테이너 창 15초는 0이었다. 제품의 로컬 창 코드는 작업 트리를 해시하는 git을 부르지 않으므로 편집기 자체의 git이다. 그래서 E6의 `markerCheck none`은 심기부터 걷기까지가 한 컨테이너 세션 안일 때만 판정에 쓴다. 멈췄으면 `unplantHost` 한 단계짜리 큐(로컬 창)로 걷고, `--profile` 없는 `cleanup`(M4 것만 지운다) 뒤 `bare`부터 다시 잰다. 03의 앞부분(병합 중인 클론)은 되돌릴 수 없기 때문이다.
- 알려진 한계: worktree는 클론 A의 `.git/config`(`sbuild.projectId`, `sbuild.cloneId`)를 함께 쓴다. 그래서 E8은 `connect` 없이 시작하고, 컨테이너 이름이 클론 A와 같다(한 번에 한 창만 띄운다).
- 2026-12-06 측정(`docs/superpowers/reports/2026-12-06-m4-e2e.md`)에서 본 것:
  - VS Code 1.120.0에서는 `WS.start`가 `nameKey must be 32 bytes`로 실패해 01의 컨테이너 창이 바로 닫혔다. 1.132.0까지의 VS Code가 명령의 바이트 인자를 메시지 버퍼 전체로 넘기기 때문이다. 지금은 VS Code 1.128–1.143에서 편집 시작이 로그인 전에 `editorTooOld`로 멈추고, 1.128 미만에는 확장이 설치되지 않는다(`docs/extension.md` "편집기 버전"). 이 측정은 1.149.0 압축본을 스크래치 폴더에 풀어 `SBUILD_E2E_CODE`·`SBUILD_E2E_CODE_CLI`로 가리켰다.
  - 로그인하지 않은 격리 Cursor 프로필은 컨테이너 창에 AI 로그인 안내를 덮어 띄운다. 큐는 그 아래에서 그대로 돈다.
  - `sbuild-workspace`의 오류 메시지는 `sbuild-ui` 로그에 남지 않는다(오류 이름만). 컨테이너 쪽 확장 호스트 로그(`/root/.vscode-server/data/logs/*/exthost1/remoteexthost.log`)에 메시지와 스택이 있다. 실패하면 세션이 끝나며 컨테이너가 곧 지워지므로, 실패 전부터 `docker exec`로 그 파일을 복사해 둔다.
  - VS Code 1.149.0의 rebase 회차(07)에서 컨테이너 창 `stopEditing`이 한 번 `NotStopped`로 끝났다. 세션은 정상으로 끝났다. 확장 호스트 전역 상태의 되돌림 알림과 경쟁한 것이었다(보고서 편차 1). 제품의 끝내기 흐름은 상태를 한 번에 쓰고, 하네스는 기록이 바뀌지 않을 때까지 읽는다(위 "단계 큐").

## M9 기록 실측

M9 설계(`docs/superpowers/specs/2026-12-16-m9-history-compare-design.md`) 7.2의 H1–H12를 잰다. 계획: `docs/superpowers/plans/2026-12-16-m9-history-compare.md` Task 10(하네스)·Task 11(측정). 드라이버는 M4와 같은 `m3b.mjs`이고, 큐는 창마다 하나, 편집기는 한 번에 하나다.

```powershell
node scripts/e2e/onprem.mjs up
pnpm --filter sbuild-ui package:dev
node scripts/e2e/m3b.mjs prepare --editor cursor --profile m9c
node scripts/e2e/m3b.mjs bare --name m9                          # 씨앗(m4-seed)이 없으면 만든다
node scripts/e2e/m3b.mjs clone-from --name a --from m9
node scripts/e2e/m3b.mjs launch --profile m9c --queue scripts/e2e/m9/queue-01-a-h1-h5.json --clone "$env:TEMP\sbuild-e2e\m3b\clones\a"
node scripts/e2e/m3b.mjs close-editor --profile m9c
# … 02–08. 창마다 close-editor, 큐 앞에 할 것은 아래 표
node scripts/e2e/m3b.mjs cleanup --profile m9c
```

- 예제(`fixtures/m9`)는 99개 파일이다. `dir with space/a#b?.txt`는 Windows 이름에 `?`를 쓸 수 없어 01이 가져온 뒤 `writeFile`로 만든다. 그래서 가져온 커밋의 파일은 100개다(H2의 커밋 전체 보기 상한). `src/main.txt`는 01이 두 번 더 고쳐 세 판이 된다. 판마다 줄을 한 꼴로만 나눌 수 있게 바꿨다(줄 3–4, 줄 7–8과 끝에 한 줄). 기대 `runs`는 같은 세 판을 평문 git 저장소에 커밋해 `git blame --first-parent --porcelain`으로 구한 값이다. `src/main-inserted.txt`는 01이 `editUnsaved`로 넣는 글과 같다(시험이 맞춰 본다).
- 템플릿 자리표시자에 `{{m9Fixture}}`(`scripts/e2e/fixtures/m9`)를 더했다. canary는 M4의 씨앗(`{{m4Seed}}`)에서 만든다.
- `show`·`compare`의 ref는 전체 이름(`refs/heads/main`)이나 `HEAD`로 쓴다(계획 Task 9). 시험이 템플릿을 맞춰 본다.
- 목록의 순번: 커밋은 `rev-list` 순서(커밋 시각, 새것부터)라서 커밋 사이에 `wait` 1.1초를 둬 시각을 가른다. 한 커밋이나 비교의 파일은 호스트 git이 **암호화된** 경로 순으로 주므로 프로젝트마다 다르다. 파일이 여럿인 목록은 `historyOpen`에 `file` 대신 `path`를 준다.
- 기대 해시는 템플릿에 있다. canary는 해시를 적는 파일에 넣지 않는다(M4와 같다). 제품 문구(파기된 키 판, 경로가 다르거나 손상됨, 다시 열기)의 해시는 `packages/ext-workspace/src/git-scm-rules.ts`의 글에서 구했다. `reopenSha256`은 시험이 그 파일과 맞춰 본다.

| 큐 | 창 | 재는 것 | 큐 앞에 할 것 |
|---|---|---|---|
| `queue-01-a-h1-h5` | A | 가져오기와 커밋, `src/main.txt` 두 판. H1: 파일 기록 3, 양쪽 해시. H3: 가지 `side`와 `main`이 다른 파일을 고친 뒤 `tips`(파일 2)·`since-base`(파일 1, `bases one`)와 파일마다의 해시. H2: `merge --no-ff` 뒤 가지 기록 6, 병합 커밋의 옛 쪽이 첫 부모, 가져온 커밋의 전체 보기(비교 100, `stateSides` 0, 걸린 시간)를 가지 기록과 파일 기록에서. H4: 저장하지 않은 버퍼와 비교. H5: blame `runs`, 가운데 넣은 줄만 -1 | `bare`, `clone-from a` |
| `queue-02-a-h6-rekey` | A | 앞 창의 끝 저장을 `checkout -- .`로 되돌린다. 재암호화 → 다시 시작 → 커밋(`m9 rekey`). H6: 옛 판 비교가 되고, 재암호화 커밋은 blame 묶음의 순위가 아니다 | `onprem.mjs admin rotate` |
| `queue-03-a-h6-destroyed-h7` | A | H6: 옛 판 비교가 "파기된 키 판", blame은 `destroyed` 경계 하나. H7: 편집기에서 `old-name.txt` → `new-name.txt`, 새 이름의 기록 1, blame 한 묶음 | `onprem.mjs admin destroy <옛 판>` |
| `queue-04-a-h7-moved-h8` | A | H7: `old-name.txt`의 기록 4(가져오기, 재암호화, 이름 바꾸기의 지우기, `git mv`), 옮긴 암호문이 그 경로에서 "경로가 다르거나 손상됨". H8: `plantHistory` → 가지 기록 9, 이름 바꾸기 커밋의 `new-name.txt` 비교(새 키, 옛 판은 파기됨), 비교 둘, blame → `markerCheck none`, `/repo`와 `/repo/.git` 쓰기 실패, 대조(막지 않은 `checkout`이 심은 훅을 부른다) `markerCheck some` → `unplantHistory` | 아래 "H7의 `git mv`" |
| `queue-05-a-h9-canary` | A | H9 준비: 내용·이름 canary(M4 `writeCanaryLine`) 커밋, `historyCanary subject`·`email`·`ref`, 가지 기록 12, canary 커밋 전체 보기 | |
| `queue-06-scan-h9-h10` | A(로컬 창만) | H9·H10: M4 09와 같은 대상(클론 B는 없으므로 빼고, bare는 `m9.git`)에서 `m4Canary`·`m4CanaryName`·`m9CanarySubject`·`m9CanaryEmail`·`m9CanaryRef`. 제목·이메일·ref는 클론과 bare의 git에 있는 것이 정상이다(사용자가 git에 쓴 것). 나온 곳을 적는다 | `close-editor` 뒤 다시 `launch`(`--allow-failed`) |
| `queue-07-a-h11-end` | A | H11: 바뀐 파일 둘의 기록 비교(기록 문서 넷, 둘째는 `keepOpen`)와 blame을 연 채 `historyEndWatch`(`expectOpen` 4) → `stopEditing`. 단계의 `open` 4, 사건 기록의 `changed`가 4에 닿고, 첫 사건의 `view`가 `none`, `blame`이 false | |
| `queue-08-wt-h12` | wt | H12: worktree에서 H1(파일 기록 3, 해시)과 H3(`since-base`·`tips`) | `worktree --clone-name a --name wt` |

**H7의 `git mv`(03과 04 사이, 드라이버가 클론 A에서):** 암호화된 이름은 큐가 모른다. `git show --name-status` 로 `m9 side` 커밋(파일 하나: `src/other.txt`)과 `m9 rename` 커밋의 `D` 줄(`old-name.txt`)에서 둘의 암호화된 경로를 찾는다. `git mv <src/other.txt의 경로> <old-name.txt의 경로>` 뒤 `git commit -m "m9 git mv"`. 암호문의 AAD는 원래 경로라서 새 경로에서는 풀리지 않는다. 03의 마지막 커밋과 1초 넘게 떨어지게 한다(목록 순번이 커밋 시각 순이다).

### M9 단계

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `history {command?, path?, args?, expect, timeoutMs}` | 컨테이너의 `sbuild.history.show`·`file`·`compare`·`blame`·`more`를 부른 뒤 `WS.historySummary`를 1초마다 불러 `expect`(요약과 같은 모양의 일부, `runs`는 목록 전체)와 같아질 때까지 기다린다. `file`·`blame`은 `path`(작업 공간 URI로 넘긴다. `blame`은 먼저 그 파일을 보여 요약의 활성 편집기가 되게 한다), `show`는 ref 이름 하나, `compare`는 `{a, b, mode}` 하나를 받는다. 인자 없는 `show`·`compare`는 QuickPick을 띄워 큐가 멈추므로 거부한다. `command`가 없으면 기다리기만 한다(버퍼 편집 뒤의 blame) | 요약의 개수와 코드(`runs`는 40개 이하일 때만), `matched` |
| `historyOpen {command, commit, file \| path, side?, expectSha256, keepOpen?, timeoutMs}` | 먼저 `sbuild-git:` 문서를 보이는 깨끗한 탭을 닫는다(`keepOpen: true`면 두고). 앞 단계가 연 같은 쌍이면 편집기가 탭 사건 없이 그 탭을 앞으로 가져오기 때문이다. 그다음 `sbuild.history.openChange`·`compareWorkspace`·`openVersion`을 `{commit, file}`(목록 순번, `openVersion`은 쪽도)로 부르고, 그동안의 탭 사건에서 열리거나 앞으로 나온 탭을 찾아 쪽마다의 글을 M4 `gitOpen`처럼 읽어 해시를 견준다(비교는 옛·새 둘, `openVersion`은 하나. 작업 공간 쪽은 편집기의 버퍼). `path`는 순번 0부터 열어 보며 탭의 `sbuild-git:` 경로가 그 파일인 것을 쓴다(아닌 탭은 이 단계가 연 것만 닫는다. 순번당 5초 안에 탭이 없으면 목록 끝). 찾은 탭이 미리 보기면 그 탭의 그룹에 같은 쌍을 `preview: false`로 다시 열어 고정한다(사용자가 탭을 두 번 누른 것과 같다). 제품은 편집기의 미리 보기 기본값으로 열어서, 다음에 여는 미리 보기(H11의 둘째 비교)가 그 자리를 차지하기 때문이다. `workbench.action.keepEditor`는 활성 편집기에만 들어, Cursor 컨테이너 창처럼 활성 그룹이 비고 비교가 다른 그룹에 열리면 닿지 않는다(Cursor 첫 실측에서 H11이 열린 수 2로 실패). 경로와 글은 남기지 않는다 | `opened`, `schemes`, `contentMatches`, `contentReasons`, `pin`(`kept`, `notPreview`, `noTab`, `openFailed`, `stillPreview`), `path`면 찾은 순번 `fileIndex`(`index`는 늘 단계 번호다) |
| `historyOpenCommit {commit, expectDiffs, timeoutMs}` | 열린 여러 파일 비교 탭을 먼저 닫고 `sbuild.history.openCommit`을 부른다. 새 탭이 하나이고 비교 수(탭이 비교를 늦게, 나눠 채울 수 있어 기대보다 적은 동안 단계의 시간 상한까지 다시 읽는다)가 `expectDiffs`인지, 모든 쪽의 글이 제품 문구(`(SchrodingerBuild:`)가 아니게 될 때까지 읽는다. `TabInputTextMultiDiff`는 이 패키지가 쓰는 API 형식(1.125)보다 새것이라 `textDiffs` 모양으로 읽는다 | `opened`, `tabs`, `diffs`, `stateSides`, `unavailableSides`, `readMs` |
| `historyCanary {channel}` | 씨앗에서 만든 canary(`sha256(seed + ':' + channel)`, M4와 같은 꼴, 채널 이름이 달라 값도 다르다)로 호스트 클론에 git을 부른다. `subject`: `commit --allow-empty -m <canary>`. `email`: `-c user.email=<canary>@canary.invalid commit --allow-empty -m m9`. `ref`: `branch m9-<canary> HEAD` | `channel`, `done`, `exitCode` |
| `historyEndWatch {reopenSha256, expectOpen?, timeoutMs}` | `stopEditing` 바로 앞에 둔다. 열린 탭의 기록 문서(`sbuild-git:`이고 query가 `h.<커밋>.<blob>`, 같은 URI는 하나)를 센다. 그다음 뒤에서 문서 바뀜을 듣다가 그 문서의 글이 `reopenSha256`이 될 때마다 사건 기록(`type: historyEndWatch`)을 남긴다. 첫 사건에서는 `WS.historySummary`를 한 번 불러 `view`와 blame 유무를 더한다. 단계 자체는 바로 끝나고, `expectOpen`이 있으면 열린 수가 그와 같을 때만 통과다. 창이 닫히거나 `timeoutMs`가 지나면 듣기를 그친다 | 단계: `open`, `expectOpen`. 사건: `changed`, `open`, `summary`, `view`, `blame` |
| `plantHistory {}` / `unplantHistory {}` | H8. 이 창의 클론에 Task 1 S1의 설정을 심고 걷는다. 로컬 설정 `gpg.program`(드라이버 작업 폴더의 `m9-gpg.sh`, 셸 없이 불리므로 스크립트), `log.showSignature`, `diff.external`, `diff.mk.textconv`·`diff.mk.command`, `core.pager`, `pager.rev-list`·`diff-tree`·`for-each-ref`·`cat-file`·`merge-base`, `color.ui=always`, 공통 git 폴더의 `info/attributes`(`* diff=mk`), 훅 `post-checkout`. 명령마다 M4의 표지 폴더에 `<종류>-<PID>`를 만든다(`markerCheck`의 `other`). 하나라도 이미 있으면 심지 않고, 걷을 때는 심은 그대로인 것만 지운다. 심기부터 걷기까지는 한 컨테이너 세션 안에 둔다(M4 E6과 같은 까닭) | `planted`, `parts`(14) |

- `secretScan`의 값 `m9CanarySubject`·`m9CanaryEmail`(내용 바늘)과 `m9CanaryRef`(내용과 이름 바늘: 가지는 `.git/refs` 아래 파일이다). 큐에 `m4Seed`가 없으면 `NoM4Seed`로 실패한다.
- 실측의 작업 공간 확장은 기본 번들이라(`package:dev`도 `sbuild-workspace`는 `build`) 컨테이너 쪽 상태는 `WS.historySummary`의 개수로만 본다.

## M10 이름 바꿈 실측

M10 설계(`docs/superpowers/specs/2026-12-16-m10-rename-pairing-design.md`) 7.2의 R1–R12를 잰다. 계획: `docs/superpowers/plans/2026-12-16-m10-rename-pairing.md` Task 6(하네스)·Task 7(측정). 드라이버는 M4·M9와 같은 `m3b.mjs`이고, 큐는 창마다 하나, 편집기는 한 번에 하나다.

```powershell
node scripts/e2e/onprem.mjs up
pnpm --filter sbuild-ui package:dev
node scripts/e2e/m3b.mjs prepare --editor cursor --profile m10c
node scripts/e2e/m3b.mjs bare --name m10                         # 씨앗(m4-seed)이 없으면 만든다
node scripts/e2e/m3b.mjs clone-from --name a --from m10
node scripts/e2e/m3b.mjs launch --profile m10c --queue scripts/e2e/m10/queue-01-a-r1-r5-r8.json --clone "$env:TEMP\sbuild-e2e\m3b\clones\a"
node scripts/e2e/m3b.mjs close-editor --profile m10c
# … 02–06. 창마다 close-editor, 큐 앞에 할 것은 아래 표
node scripts/e2e/m3b.mjs cleanup --profile m10c
```

- 예제(`fixtures/m10`)는 375개 파일이다. R1 `docs/guide.md`, R2 `src/engine.txt`(100줄), R3 `src/small.txt`(10줄), R4 `assets/logo.bin`(NUL이 든 4 KiB), R5 `pkg/{a,b}/__init__.py`(빈 파일)와 `pkg/{a,b}/mod.py`, R8 `lib/util.txt`(20줄), R6 (a) `r6a/f-001.txt`–`f-300.txt`(내용이 모두 다르다), R6 (b) `r6b/n01.txt`–`n65.txt`(20줄)와 `r6b/a/same.txt`. 한 파일의 줄은 길이가 같아서 남긴 줄의 몫이 비슷함이다. 템플릿 자리표시자에 `{{m10Fixture}}`를 더했다.
- 큐가 쓰는 글과 기대 해시는 템플릿에 있다. 시험(`dev-queue.test.ts` "M10 queue templates")이 예제와 큐가 그 경로에 마지막으로 둔 글로 해시를 맞춰 보고, R6의 파일 수를 제품의 상한(`MAX_PAIR_DELETED`, `MAX_ALL_PAIRS`)과 견준다. 기대 짝은 만들 때 `pairRenames`로 확인했다: R2 60%(짝) → 30%(짝 아님), R3 40%, R8과 R12 70%, R6 (b)의 `same.txt` 90%(2단계).
- 목록의 순번은 M9와 같다(커밋 시각 새것부터, 커밋 사이 `wait` 1.1초). 여러 파일 목록은 `historyOpen`에 `path`를 준다.
- 알림은 컨테이너 쪽 확장이 띄워 하네스가 볼 수 없다. `WS.gitSummary`의 `pairNotices`(이번 세션에 띄운 이름 바꿈 알림 수, 까닭마다 한 번)로 센다. 그래서 R6 (a)와 (b)는 세션을 나눈다.
- R6 (a)의 읽기 상한(지운 쪽 256)은 호스트 상태의 순서(**암호화된** 경로 순)로 앞의 것을 읽는다. 어느 파일이 짝이 될지는 프로젝트마다 다르므로, `gitOpen` 표본 셋은 `unpairedOk`다. 비교로 열린 표본은 옛 경로와 해시가 맞아야 하고, 작업 공간 파일로 열린 표본은 읽지 않은 쪽(짝 아님, `paired: false`)이다. 보고서에 몇 개가 짝이었는지 적는다. 드라이버는 `continueOnFail` 단계가 실패해도 종료 코드 3으로 끝내므로, M10 큐는 `continueOnFail`을 쓰지 않는다.
- R10의 "열린 짝 비교가 다시 열기 문구로 바뀜"은 `historyEndWatch` 단계 뒤의 사건 기록(`changed`)이 `expectOpen`(2)에 닿아야 한다(M9 H11과 같다). 드라이버가 이것도 본다(`m3b-log.mjs`의 `endWatchShortfalls`). 닿지 않으면 그 단계를 실패로 세고 종료 코드 3이다.
- 세션을 다시 연 뒤에는 기록·비교·quick diff 단계 앞에 `gitSummary`를 둔다. UI는 컨테이너에 첫 git 상태를 넘기기 전까지 기록 명령에 `not-ready`로 답하고 `git history <명령>: not-ready` 한 줄만 로그에 남긴다(`HistoryLoop`). 작업 공간 확장은 기다리지 않고 알림만 띄우므로 보기가 생기지 않는다. 첫 Cursor 측정(2026-12-16)에서 R10의 다시 연 직후 `history`가 이 경쟁에 져 180초 동안 보기가 없었다. 시험("a step that reads the container comes after a session start…")이 큐마다 이 순서를 본다.
- R6의 "`sbuild-ui` 로그에 경로 없음"은 R11이 본다. R11의 이름 바꿈은 이름 canary가 든 파일을 옮기고, 05의 검색이 프로필 로그를 포함한다.

| 큐 | 창 | 재는 것 | 큐 앞에 할 것 |
|---|---|---|---|
| `queue-01-a-r1-r5-r8` | A | 가져오기, `docs/guide.md` 두 판. R1: 편집기 이름 바꿈 → `renamed 1`, quick diff 원본과 비교 왼쪽이 `docs/guide.md`의 HEAD, 새 경로의 파일 기록이 옛 경로의 2커밋. R2: 60% 판을 세 번 저장하는 동안 `holdMs` 8초씩 `renamed 1`, 30% 판에서 `renamed 0`·두 항목. R3 (a) 40%, (b) 크기 40%. R4 같은 바이트(짝)와 1바이트 다름. R5 `pkg` → `pkg2`: 짝 4, 빈 `__init__.py`의 옛 경로가 같은 폴더. R8: 가지 `m10-before-r8` 뒤 이름 바꿈·고침 커밋, 가지 기록에서 그 커밋 R 하나(양쪽 해시와 옛 경로), 커밋 전체 보기 비교 1, `m10 r2`(30%)는 두 항목, 두 가지 비교 `renamed 1` | `bare`, `clone-from a` |
| `queue-02-a-r6-r10` | A | R6 (a): `r6a` → `r6a2`(300) → 바뀜 300, 짝 256, 추적 안 함 44, 알림 1, 상태가 바뀌어도 알림 1. 새 세션 R6 (b): 새 파일 66을 먼저 쓰고 `r6b`를 한 번에 지운다 → 바뀜 66, 짝 1(`same.txt`), 추적 안 함 65, 알림 1. R10: 짝 비교를 연 채 `historyEndWatch`(`expectOpen` 2) → `stopEditing`, 다음 세션에서 같은 커밋이 다시 `renamed 1`. R7의 바탕: `r7/a.txt`·`r7/b.txt` 커밋 뒤 `r7/b.txt`를 지운 커밋 | |
| `queue-03-a-r7-r9` | A | R7: 호스트가 스테이징한 `git mv`에 `holdMs` 10초 동안 `staged 2, changes 0, untracked 0, renamed 0, unreadable 0`(M11부터 "스테이징된 변경". 호스트 상태는 `--no-renames`라 지움과 추가이고, 옮긴 암호문은 새 경로에서 풀리지 않는다), `reset --hard HEAD`로 되돌림. 재암호화 → 다시 시작 → 커밋(`m10 rekey`). R9: `m10 r8`(옛 키 판)을 펼친다. 첫 `historyOpen`(`file 0`, 해시 없음)은 목록을 읽게 할 뿐이다. 키가 오기 전의 첫 그림은 지움과 추가 둘일 수 있다. 그다음 `renamed 1`과 짝의 양쪽 해시 | 아래 "R7의 `git mv`", 그다음 `onprem.mjs admin rotate` |
| `queue-04-a-r11-canary` | A | R11 준비: `r11a/content.txt`(내용 canary)와 `r11a/m4-<이름 canary>.txt`를 커밋한 뒤 `r11a` → `r11b`(짝 2), 비교를 열고, 커밋, 커밋 전체 보기(비교 2) | |
| `queue-05-scan-r11` | A(로컬 창만) | R11: M9 06과 같은 대상(bare는 `m10.git`)에서 `m4Canary`·`m4CanaryName`. 나온 곳을 적는다 | `close-editor` 뒤 다시 `launch`(`--allow-failed`) |
| `queue-06-wt-r12` | wt | R12: worktree에서 R1(`docs/manual.md` → `docs/manual-wt.md`, quick diff, 비교, 파일 기록 2: `m10 r1`과 `m10 rekey`)과 R8(`lib/helpers.txt` → `lib/helpers-wt.txt` 70% 커밋, R 하나) | `worktree --clone-name a --name wt` |

**R7의 `git mv`(02와 03 사이, 드라이버가 클론 A에서):** 암호화된 이름은 큐가 모른다. `git show --name-status --format= HEAD`(`m10 r7 drop`)의 `D` 줄이 `r7/b.txt`의 경로이고, `git show --name-status --format= HEAD~1`(`m10 r7 base`)의 `A` 두 줄 가운데 다른 하나가 `r7/a.txt`의 경로다. `git mv <r7/a.txt의 경로> <r7/b.txt의 경로>`를 하고 커밋하지 않는다. 암호문의 AAD는 원래 경로라서 새 경로에서는 풀리지 않는다.

### M10 단계

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `gitSummary {…, holdMs?, newer?}` | `expect`에 `renamed`(목록의 짝 수)와 `pairNotices`(이번 세션에 띄운 이름 바꿈 알림 수)를 더했다. 둘 다 같아야 맞다. `holdMs`를 주면 맞은 뒤 그만큼 곧바로부터 0.25초(`HOLD_POLL_MS`)마다 더 읽고, 읽힌 답이 하나라도 맞지 않으면 실패한다(`NotHeld`, 그 답의 개수를 남긴다). 그동안 읽힌 답이 없으면 `NoReadableHold`다. `newer`(`holdMs`와 함께만): 앞의 `gitSummary` 단계가 마지막으로 읽은 상태(`seq`)보다 새 상태의 답이 올 때까지도 지킨다. 개수가 바뀌지 않는 저장(R2) 뒤에 그 저장의 상태를 보지 않고 끝나지 않게 하려는 것이다. 단계의 `timeoutMs`까지 오지 않으면 `NoNewerStatus`다 | 개수(실패면 맞지 않은 답, 아니면 마지막 답), `matched`, `held`, `holdPolls`, `readable`, `newer` |
| `gitOpen {…, docPath?, unpairedOk?}` | 비교 탭의 `sbuild-git:` 쪽 경로가 `/<docPath>`여야 한다(짝의 HEAD 쪽은 옛 경로다). 없으면 `path`. `unpairedOk`(`head`와 `docPath`가 있을 때만): 명령이 비교 대신 작업 공간 파일을 열면(짝이 되지 않은 새 파일) 통과로 치고 `paired: false`를 남긴다. 비교가 열리면 그대로 맞아야 한다 | 그대로, `paired`(`unpairedOk`일 때) |
| `history {expect.renamed}` | `WS.historySummary`의 `renamed`(보기의 짝 수)를 견준다 | 요약의 개수 |
| `historyOpen {…, oldPath?}` | `openChange`에서 비교의 왼쪽이 `/<oldPath>`의 `sbuild-git:` 문서여야 한다. `compareWorkspace`의 왼쪽은 그 파일의 새 판이라 `oldPath`를 받지 않는다. `path`로 찾을 때는 오른쪽(새 경로)이 `path`인 항목을 찾는다. `openVersion`에는 줄 수 없다. `expectSha256`을 빼면 탭이 열리는지만 본다(R9의 첫 열기, 커밋의 목록을 읽게 한다). 그때는 `oldPath`도 줄 수 없다 | `oldPathMatches` |
| `gitQuickDiff {path, docPath, sha256, timeoutMs}` | 작업 공간 파일을 편집기에 열고, 이 확장 호스트의 `textDocuments`에 `/<docPath>`의 `sbuild-git:` 문서(편집기의 quick diff 원본)가 생길 때까지 기다려 글의 해시를 견준다. 단계 앞에 그 문서가 이미 있으면 앞 비교가 연 것일 수 있어 `AlreadyOpen`으로 실패한다. 그래서 R1은 이 단계를 `gitOpen`보다 먼저 둔다 | `opened`, `contentMatches`, `appearedMs`(파일을 연 뒤 원본이 생기기까지) |
| `writeFileBytes {path, base64}` | 정규 base64(채움 있음, 남는 비트 0)를 풀어 작업 공간 파일에 쓴다. 1 MiB까지 | `bytes`, `sha256` |

- M9 큐 둘의 기대를 고쳤다. 03의 `renameFile`(`old-name.txt` → `new-name.txt`, 내용 그대로) 뒤는 `changes 1, untracked 0, renamed 1`이다. 04의 `m9 rename` 커밋 비교(`new-name.txt`)는 R이 되어 왼쪽이 `old-name.txt`의 글이다(`oldPath`). M4 01의 지움과 추가(`src/old.txt`와 `src/new.txt`)는 공통 바이트가 0이라 짝이 되지 않는다. M7 큐에는 추적하던 파일을 지우는 단계가 없고, M3-B 언어 큐는 스스로 만든 파일만 지우며 `gitSummary`를 보지 않는다.

## M11 스테이징·커밋 실측

M11 설계(`docs/superpowers/specs/2026-12-17-m11-staging-commit-design.md`) 7.2의 C1–C12를 잰다. 계획: `docs/superpowers/plans/2026-12-17-m11-staging-commit.md` Task 7(하네스)·Task 8(측정). 드라이버는 같은 `m3b.mjs`이고, 큐는 창마다 하나, 편집기는 한 번에 하나다.

```powershell
node scripts/e2e/onprem.mjs up
pnpm --filter sbuild-ui package:dev
node scripts/e2e/m3b.mjs prepare --editor cursor --profile m11c
node scripts/e2e/m3b.mjs bare --name m11                          # 씨앗(m4-seed)이 없으면 만든다
node scripts/e2e/m3b.mjs clone-from --name a --from m11
node scripts/e2e/m3b.mjs launch --profile m11c --queue scripts/e2e/m11/queue-01-a-c1-c5.json --clone "$env:TEMP\sbuild-e2e\m3b\clones\a"
node scripts/e2e/m3b.mjs close-editor --profile m11c
node scripts/e2e/m3b.mjs clone-from --name c --from m11              # 01이 push한 뒤, 02가 push하기 전
node scripts/e2e/m3b.mjs launch --profile m11c --queue scripts/e2e/m11/queue-04-c-c4.json --clone "$env:TEMP\sbuild-e2e\m3b\clones\c"
node scripts/e2e/m3b.mjs close-editor --profile m11c
node scripts/e2e/m3b.mjs launch --profile m11c --queue scripts/e2e/m11/queue-02-a-c6-c7.json --clone "$env:TEMP\sbuild-e2e\m3b\clones\a"
node scripts/e2e/m3b.mjs close-editor --profile m11c
node scripts/e2e/m3b.mjs bare --name m11b
node scripts/e2e/m3b.mjs clone-from --name b --from m11b
node scripts/e2e/m3b.mjs launch --profile m11c --queue scripts/e2e/m11/queue-03-b-c8.json --clone "$env:TEMP\sbuild-e2e\m3b\clones\b"
node scripts/e2e/m3b.mjs close-editor --profile m11c
node scripts/e2e/m3b.mjs cleanup --profile m11c
```

- 예제는 M4의 것(`fixtures/m4`, `{{m4Fixture}}`)이다. 01과 03이 가져온다(새 파일 5). 큐 넷 모두 `{{m4Seed}}`를 받는다. 큐가 쓰는 글과 기대 해시는 템플릿에 있다.
- 스테이징·풀기·커밋은 제품의 컨테이너 명령(`sbuild.git.stage` …)을 하네스가 부른다. 여러 항목 고르기(C3)는 `file:` URI 여럿과 끝의 `{ group }`이다. 커밋 메시지는 `{ message }` 인자로 넘기고, 하네스는 메시지 칸에 글을 넣지 못한다(UI 쪽에서 닿지 않는다). 메시지 칸의 글이 남는 곳은 Task 1 S2가 같은 편집기·같은 API로 쟀고(`docs/operations/plaintext-locations.md`), C10은 그 줄을 S2로 갈음한다.
- `gitOpen`의 `head`는 `sbuild.git.open`이 연 비교의 왼쪽이다. 그룹 없이 부르면 "변경" 행이 먼저라(`OPEN_ORDER`), 스테이징한 뒤 다시 고친 파일에서는 인덱스 판이다(C2). `index`는 `{ group: 'staged' }`로 부른 비교의 오른쪽(인덱스 판)이다. `gitQuickDiff`는 그 경로의 `sbuild-git:` 문서가 없을 때만 재므로 같은 파일의 `gitOpen`보다 먼저 둔다(C1은 `notes.txt`, C2는 `src/main.txt`).
- 호스트 알림(커밋, 커밋 거절, 스테이징 일부 실패)은 `sbuild-ui`가 띄우므로 하네스가 본다(`waitFor messageShown`: `gitCommitted`, `gitCommitFailed`, `gitStageIncomplete`). 이 조건은 확장 호스트가 뜬 뒤 한 번이라도 뜬 것이라, 창마다 처음 뜨는 곳에만 둔다. 컨테이너 창이 띄우는 알림(이 창에서 멈춘 것)은 하네스가 보지 못한다.
- 04는 01이 push한 트리(커밋 4)를 기대하므로 02 앞에 돈다. 02는 C6 병합과 C7의 `main` 커밋을 push한다.
- 모두 스테이징·모두 풀기는 창에 보이는 행에 작용한다. 앞에 다른 스테이징·풀기가 있으면 그 사이에 결과 상태를 기다리는 `gitSummary`를 둔다(시험 "a stage-all or unstage-all after another stage or unstage waits for a gitSummary"). 2026-12-17 Cursor 실측에서 스테이징이 끝나고 약 14 ms 뒤 부른 모두 스테이징이 앞 상태의 행에 작용했다(M11 보고서 "계획과 다른 점" 1).
- 합치기(`gitAction merge`) 뒤에는 디스크의 제품 병합 결과 해시(`waitFor fileSha256`)와, 제품이 연 문서가 디스크와 같음(`waitFor docMatchesDisk`)을 기다린 뒤 `acceptConflicts`를 부른다. 버퍼가 낡아 있으면 받아들이기 대신 이 기다림에서 멈춘다. 2026-12-17 Cursor 실측에서 `written` 직후 연 문서에 8초 동안 표식이 없었다(원인은 확인하지 못함, M11 보고서 "계획과 다른 점" 2와 "발견").
- C7의 평문 이름 파일, 작성자 없음, 서명과 C11의 `index.lock`은 호스트를 바꾸므로 같은 큐에서 되돌린다. 작성자와 서명은 `--unset`하지 않고 드라이버의 클론 설정(`m3b.mjs`의 `CLONE_CONFIG`: `user.name sbuild-e2e`, `commit.gpgsign false`)으로 되돌린다. git 설정 키는 대소문자를 가리지 않아 `--unset commit.gpgSign`이 드라이버의 `commit.gpgsign false`를 지우고, 그 뒤의 커밋이 전역 이름과 전역 서명을 쓴다. 시험("what a queue plants, locks or sets on the host…")이 그 짝과 드라이버 값을 본다.
- C7의 `hidden`은 호스트의 답이라 `uiGitCall commit staged`로 잰다. 호스트는 인덱스를 새로 읽고 요약값을 견주기 전에 숨은 행을 거절한다. 같은 상태에서 이 창의 커밋은 `unreadable-staged`다. 상태가 `add`를 보였는지는 개수로 알 수 없으므로(평문 이름 파일은 `add` 앞에도 `unreadable` 1이다) `add` 뒤에 `notes.txt`를 한 번 더 고치고, 그것을 보인 상태(`staged 1, changes 1, unreadable 1`)를 기다린 뒤 커밋한다.
- C11의 평문 이름 호출(`uiGitCall stage plain`)은 인자 검사에서 `bad-args`다(경로마다 암호화된 이름이어야 한다). 호스트는 인자 검사에서 돌려준 답을 알리지 않는다(Task 3). 마지막 상태에 없는 경로(`clean`, 바뀌지 않은 추적 파일)는 `refused 1`과 `gitStageIncomplete` 알림이다.
- C10의 검색은 git을 둘로 나눈다. 메시지 canary는 클론의 `.git`(커밋 객체, reflog, `COMMIT_EDITMSG`)과 push한 bare에 있는 것이 정상이라(사용자가 git에 쓴 것) git 밖의 대상에서만 찾고, git에 있다는 것은 `hostHead`의 `messageCanary`로 본다. 클론과 bare는 `%TEMP%\sbuild-e2e\m3b` 아래에 있으므로 `temp` 대상은 클론 a·b·c의 `.git`과 `bare/m11.git`·`m11b.git`을 건너뛴다(`skipDirs`). 드라이버 폴더의 나머지는 그대로 찾는다. 호스트는 메시지를 표준 입력으로 넘기므로(`commit -F -`) 메시지를 파일에 쓰는 것은 git뿐이다. 내용·이름 canary는 git에서도 0이어야 한다(암호문만 들어간다).

| 큐 | 창 | 재는 것 | 큐 앞에 할 것 |
|---|---|---|---|
| `queue-01-a-c1-c5` | A | 가져오기, 기준 커밋과 `push -u`(호스트). C1: `notes.txt` 고침 → 스테이징, `gitOpen index` 해시, `hostIndex staged 1, sameBytes`. C2: `src/main.txt` 스테이징 뒤 또 고침 → `staged 2, changes 1`, quick diff 원본·`index`·`head`(변경 행의 왼쪽)가 모두 스테이징한 판. C3: 풀기(`group: staged`), 둘 골라 스테이징, 모두 스테이징(추적 안 함, 변경), 모두 풀기, 그룹 없는 URI 넷(호스트 인덱스 개수를 단계마다). 내용 canary 줄과 이름 canary 파일을 함께 스테이징한다. C9+C4: `plantCommit` → canary 메시지 커밋 → `gitCommitted` 알림 → `hostHead parents 1, messageCanary, encryptedTree` → `markerCheck none` → 대조(호스트 `commit --allow-empty`) → `markerCheck some` → `unplantCommit` → push. C5: `src/old.txt` → `src/renamed.txt`(같은 내용) → 짝 스테이징(경로 2) → `staged 1, renamed 1` → 커밋 → 기록의 R 하나(양쪽 해시) → push | `bare --name m11`, `clone-from a` |
| `queue-02-a-c6-c7` | A | C6: 가지 `m11-c6`과 `main`이 `src/main.txt` 2줄을 서로 고침 → `merge`(종료 1) → 합치기·둘 다 받기·해결 표시 → `staged 1` → 빈 메시지 커밋 → `hostHead parents 2`. C7: 스테이징 없음(`nothing-staged`), `uiGitCall commit staged`(0 64자 요약값, `changed`, `gitCommitFailed`), 평문 이름 파일을 호스트에서 스테이징(`uiGitCall commit staged` → `hidden`, 한 번 더 고친 상태 뒤 이 창의 커밋 → `unreadable-staged`), 작성자 없음(`user.name ""`, `no-identity`, `sbuild-e2e`로 되돌림), 서명(`commit.gpgsign true`, `signing`, `false`로 되돌림). 뒤의 `hostHead parents 2`와 `hostIndex staged 1`이 커밋이 생기지 않았음을 본다. C11: `uiGitCall stage clean`(`refused 1`, `gitStageIncomplete`)과 `plain`(`bad-args`), `lockIndex` 동안 스테이징 `failed 1`·커밋 `failed`·인덱스 그대로. C7 rebase: 가지 `m11-c7`을 `main`에 rebase(종료 1, `%41.txt` 충돌) → 스테이징 `{ error: operation }`, 커밋 `operation`, `rebase --abort`가 0으로 끝난다(rebase가 그대로였다). `stopEditing` 뒤 C10 검색 | `close-editor` |
| `queue-03-b-c8` | B | 커밋 없는 클론에 가져오기. C8: 스테이징(`untracked`), 풀기(HEAD가 없어 호스트가 `rm --cached`), 모두 스테이징, canary 메시지로 첫 커밋 → `hostHead parents 0, messageCanary, encryptedTree`. `stopEditing` 뒤 C10 검색(메시지 canary) | `bare --name m11b`, `clone-from b` |
| `queue-04-c-c4` | C | C4의 다른 클론: 01이 push한 것을 받은 새 클론에서 `notes.txt`, `src/main.txt`, `%41.txt`, `src/renamed.txt`의 해시, `src/old.txt` 없음(`containerCheck`), 기록 4커밋 | 01 뒤, 02 앞에 `clone-from c` |

**멈췄을 때 걷기(클론에서, 큐가 되돌리지 못하고 멈춘 경우):** `unplantCommit`과 `unlockIndex`, `unplantPlainFile`을 한 단계짜리 큐로 돌리거나, 손으로 `.git/hooks`의 `pre-commit`·`prepare-commit-msg`·`commit-msg`·`post-commit` 가운데 둘째 줄이 `# sbuild-dev M11 plant`인 것과 `index.lock`(내용이 `sbuild-dev M11 lock`)을 지운다. `git config --local --unset core.editor`, `gpg.program`(값이 표식 스크립트일 때). 작성자와 서명은 지우지 말고 드라이버 값으로 되돌린다: `git config --local user.name sbuild-e2e`, `git config --local commit.gpgsign false`. 클론 맨 위의 `m11-plain.txt`가 인덱스에 있으면 `git rm --cached -- m11-plain.txt` 뒤 지운다. 이것이 남아 있으면 세션 끝 클론 검사가 낯선 항목으로 본다. rebase가 남았으면 `git rebase --abort`.

### M11 단계

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `gitStage`·`gitUnstage {paths, group?, expect, timeoutMs}` | `paths`(평문 상대 경로 1–32개)마다 `file:` URI를, `group`을 주면 끝에 `{ group }`을 붙여 `sbuild.git.stage`·`unstage`를 부른다. `expect`는 `{ staged \| unstaged, failed, refused }`(스테이징은 `unsettled`, `unsaved`도 줄 수 있다)나 `{ error }`이고, 준 필드가 모두 같아야 맞다 | 개수나 오류 코드, 경로 수 |
| `gitStageAll {group: changes \| untracked}`·`gitUnstageAll {group: staged}` | 묶음 머리의 인자 `{ id: group }`으로 부른다 | 같음 |
| `gitCommit {message? \| canary?, expect, detached?, timeoutMs}` | `sbuild.git.commit({ message })`. `canary`면 `M11 <m11CanaryMessage>`, `message`가 없으면 빈 메시지(병합의 메시지). `expect`는 결과 코드(`committed`와 호스트·이 창의 거절 코드), `detached`는 `committed`일 때만 | 결과 코드, `detached`, `canary`·`empty`(참·거짓). 메시지와 커밋 ID는 남기지 않는다 |
| `uiGitCall {command, pick, expect}` | 하네스가 `UI_GIT.stage`(`plain`: 평문 이름 `plain.txt`, `clean`: 호스트 `git ls-files -z`의 첫 경로)나 `UI_GIT.commit`(`staged`: 0 64자 요약값과 메시지 `M11 stale`)을 직접 부른다 | 개수나 거절 코드 |
| `hostIndex {staged, sameBytes?}` | 호스트 `git diff --cached --name-only -z --diff-filter=u`의 개수(병합되지 않은 경로는 "병합 충돌" 묶음이라 뺀다). `sameBytes`면 지움이 아닌 스테이징 항목마다 인덱스 blob ID가 클론 파일 바이트의 blob ID와 같은지(`markerCheck`와 같은 방식) | `staged`, `blobs`, `same`, `sameBytes` |
| `hostHead {parents, messageCanary?, encryptedTree?}` | `git cat-file commit HEAD`의 부모 수(0–2), 메시지에 메시지 canary가 있는지, `git ls-tree -r --name-only HEAD`의 이름 조각이 모두 `isEncryptedName`인지 | 부모 수, `messageCanary`, `treePaths`, `plainTreePaths` |
| `lockIndex`·`unlockIndex` | `<git dir>/index.lock`을 배타적으로 만든다(이미 있으면 실패). 지우기는 내용이 `INDEX_LOCK_TEXT`인 것만 | `locked`, 오류 코드 |
| `plantCommit`·`unplantCommit` | 클론 훅 폴더의 훅 넷과 `core.editor`·`gpg.program`(스크립트는 표식 폴더 옆 `m11-gpg.sh`)에 표식을 둔다. 하나라도 있으면 `AlreadyThere`. 걷기는 서명이 있는 것과 심은 값 그대로인 설정만 | `planted`, `parts`, `kept`(서명이 없어 남긴 훅) |
| `plantPlainFile`·`unplantPlainFile` | 클론 맨 위에 `m11-plain.txt`를 만든다(있으면 실패). 지우기는 내용이 심은 그대로일 때만 | `planted` |

- 잠금, 평문 이름 파일, 훅과 gpg 스크립트의 파일 쪽은 `packages/ext-ui/src/dev-plant.ts`(vscode 없음)에 있고, `test/dev-plant.test.ts`가 임시 폴더에서 남의 것을 남기는지 잰다.
- `gitSummary`의 `expect`에 `staged`("스테이징된 변경"의 행 수)를, `gitOpen`의 `side`에 `index`를, `secretScan`에 `m11CanaryMessage`(`sha256(<씨앗>:m11-message)`의 hex, 내용 바늘)를, `hostGit`에 `restore`를 더했다. `hostGit`의 둘째 인자부터는 빈 문자열을 받는다(`config --local user.name ""`).
- C12: 지난 큐에서 호스트가 스테이징한 뒤 커밋 전의 단계 셋을 고쳤다(M4 01의 `add -A` 뒤 `staged 7, changes 0`, 그 큐의 quick diff를 `add -A` 앞으로, M10 03의 R7 `staged 2, changes 0`). 시험("M11 C12: the old queues count what the host staged")이 지난 큐에서 호스트의 `add`·`rm`·`mv`와 커밋 사이 `changes`를 보는 `gitSummary`가 `staged`도 보는지 확인한다.

## M12 시험 리포트 실측 (`m12.mjs`)

M12 설계(`docs/superpowers/specs/2026-12-17-m12-sbuild-test-design.md`) 7.2의 T1–T8을 잰다. 계획: `docs/superpowers/plans/2026-12-17-m12-sbuild-test.md` Task 8(하네스)·Task 9(측정). 에디터는 띄우지 않는다. M3-A 하네스의 함수(로그인, 암호화한 저장소 올리기, CLI 자식, Ctrl+C, 검색)를 `m3a.mjs`에서 가져다 쓴다.

```powershell
node scripts/e2e/onprem.mjs up
pnpm build; pnpm --filter @sbuild/cli run build:guard
node scripts/e2e/m12.mjs run
node scripts/e2e/m12.mjs clean
```

- 저장소는 `examples/`의 `rust`, `go`, `python`과 `fixtures/m12-filters/`(대상 `filters/`, 소스 `src.txt`)다. 하네스 사본의 `schrodinger.yml` 끝에 `targets.yml`의 거름 대상을 붙인다. 표식은 M3-A처럼 실행마다 메모리에서 만들고 바로 암호화한다. 클론에 닿는 것은 암호문뿐이다.
- 평문이 디스크에 닿는 곳은 M12가 받아들인 한 곳, `sbuild test`가 만든 리포트 폴더(`%TEMP%\sbuild-e2e\m12\out\<시각>-<8 hex>.reports`)뿐이다. T2의 리포트에는 표식이 있다. `clean`이 작업 폴더와 함께 지운다.
- 순서는 T8(로그인 전 거절이라 OTP 단계가 없다) → T1 → T2 → T4 → T5 → T6 → T7 → T3다. `--cases`로 고른다. CLI는 `dev1`과 `dev2`가 번갈아 로그인한다.
- 결과는 `%TEMP%\sbuild-e2e\m12.jsonl`에 개수, 참·거짓, 코드, 해시, 시간으로만 남는다. 리포트 파일 이름과 소스 파일 이름은 남기지 않는다.

| 항목 | 하네스가 보는 것 |
|---|---|
| T1 | 세 대상의 통과 시험: 종료 0, 새 `.reports` 하나, `.partial` 없음, CLI가 찍은 `리포트: <폴더> (파일 N개, B바이트)`의 폴더·개수·바이트가 디스크와 같음, 컨테이너와 tmpfs 볼륨이 사라짐 |
| T2 | 클론에 `fail-canary.txt`(표식)를 넣고 커밋한 뒤: 종료 코드가 `cargo test` 101, `go test`·`pytest` 1, 리포트에 표식이 있음, `시험이 실패했습니다(종료 코드 c)`. 끝나면 파일을 빼고 다시 커밋한다 |
| T3 | 모든 항목 뒤: 클론, 출력 폴더, `%TEMP%`·`%LOCALAPPDATA%`(측정 시작 뒤 바뀐 파일, `%LOCALAPPDATA%\Docker` 제외)에 표식이 없음. 넷 모두 확정된 `.reports`는 뺀다(`%TEMP%`가 `%LOCALAPPDATA%` 아래라 거기서도 뺀다). 남은 `.partial`, 컨테이너, tmpfs 볼륨이 없음. 환경 이미지의 `docker save`와 캐시 볼륨에 표식이 없음 |
| T4 | 거름 대상 일곱(`from-source`, `copy`, `hardlink`, `symlink`, `badname`, `case`, `toomany`): 시험은 통과하고 꺼내기가 종료 1과 그 문구(`FILTER_CASES`, `packages/cli/src/messages.ts`)로 끝남, 폴더가 남지 않음 |
| T5 | 시험 중 Ctrl+C(130), 시험 중 세션 폐기(3, `(폐기)`), 시험이 찍는 동안 CLI 출력 닫힘(130), 꺼내기가 쓰는 동안 Ctrl+C(130, `.partial`을 CLI가 지움), 꺼내기 중 Ctrl+C 두 번(130, 남은 `.partial`은 다음 시작 정리가 지움). 어느 경우에도 `.reports`가 생기지 않음 |
| T6 | 꺼내기가 쓰는 동안 CLI 강제 종료·멈춤: 이 프로젝트의 컨테이너가 모두 사라지기까지의 시간을 `worstCaseMs`(M3-A R9와 같은 값)와 비교, 남은 `.partial`은 다음 시작 정리가 지움. 멈춘 CLI는 풀어 준 뒤 죽인다. 도우미가 감시에 끝나기 전에 `exported`를 보냈으면 풀린 CLI가 그사이 확정할 수 있다(설계 5.3의 11). 그때 생긴 `.reports`는 온전해야 한다(`bulk`의 900개, 58,982,400바이트) |
| T7 | `sbuild build go`와 `sbuild run`이 M3-A처럼 동작함(본문 `go:<표식>`, `docker stop` 뒤 143, 정리됨) |
| T8 | 클론을 가리키는 정션 아래의 출력 폴더: 로그인 질문 전에 2와 `출력 폴더는 클론 밖이어야 합니다`, 클론이 그대로 |

- 시작 정리는 10분이 넘은 `.partial`만 지운다. T5·T6은 남은 `.partial`의 시각을 11분 앞으로 돌린 뒤 `from-source`(꺼내기 전에 거절돼 새 폴더를 만들지 않는다)를 한 번 돌려, 그 정리를 본다. 취소가 `.partial`을 남기지 않았으면(CLI가 먼저 지웠으면) 하네스가 같은 모양의 이름으로 빈 폴더를 만들어 본다. 정리를 보지 않고 통과하는 일이 없게 하려는 것이다. 어느 쪽이었는지는 결과의 note에 적는다.
- Ctrl+C를 보내지 못했으면(`AttachConsole` 실패 등) 그 경우는 실패다. 폐기는 종료 3과 `(폐기)` 문구를 함께 본다.
- 두 번째 Ctrl+C는 한 번 붙어 100 ms 간격으로 두 번 보낸다(`sendCtrlC(pid, 2, 100)`). 보내는 쪽을 두 번 띄우면 두 번째가 약 1초 늦어, 첫 번째의 정상 취소가 이미 CLI를 끝낸다(2026-12-17 측정). 두 번째가 CLI에 닿았는지는 두 번째에만 나오는 CLI의 줄(`바로 끝냅니다. 감시와 도우미가`, `SECOND_PRESS`)로 본다. 첫 번째의 줄도 `바로 끝냅니다)`로 끝나므로 그 글자만으로는 보지 않는다.
- 꺼내기를 쓰는 중에 멈추려면 쓰기가 길어야 한다. `bulk`는 64 KiB 파일 900개(약 57 MiB)를 리포트로 남긴다. 하네스는 출력 폴더에 새 `.partial`이 보일 때까지 20 ms마다 보고, 보이면 그 순간에 끊는다. `slow`는 리포트를 쓴 뒤 1초마다 `tick`을 찍으며 멈추지 않는다.
- CLI를 죽이거나 멈춘 경로(T5 두 번째 Ctrl+C, T6)는 빈 볼륨 객체를 남길 수 있다(다음 실행의 정리가 가져간다). 하네스는 그 자리에서 이 프로젝트 라벨의 볼륨을 지운다.
- Ctrl+C, 하네스를 띄우는 셸, WMI로 띄우는 에이전트는 M3-A와 같다(위 "M3-A 봉인 빌드와 실행").
- `clean`은 e2e 프로젝트 라벨의 컨테이너·볼륨·환경 이미지, 그 환경 이미지의 BuildKit 빌드 기록, 리포트가 든 `m12` 작업 폴더를 지운다.

## M13 대상 편집기 컨테이너 실측 (`m13.mjs`)

M13 설계(`docs/superpowers/specs/2026-12-18-m13-target-dev-container-design.md`) 7.2의 E1–E13을 잰다. 계획: `docs/superpowers/plans/2026-12-18-m13-target-dev-container.md` Task 11(하네스)·Task 12(측정). M3-B 하네스(`m3b.mjs`의 프로필, 클론, `launch`, `close-editor`, `kill-editor`)와 M3-A의 검색·CLI 함수(`m3a.mjs`)를 쓴다.

```powershell
node scripts/e2e/onprem.mjs up
pnpm build; pnpm --filter sbuild-ui run package:dev; pnpm --filter @sbuild/cli build; pnpm --filter @sbuild/cli run build:guard
node scripts/e2e/m3b.mjs prepare --editor cursor --profile m13c --proxy http://http.docker.internal:3128
node scripts/e2e/m3b.mjs clone --name m13
node scripts/e2e/m13.mjs run import --profile m13c --clone <클론>
node scripts/e2e/m13.mjs prepare
node scripts/e2e/m13.mjs run E1 --profile m13c --clone <클론>     # E2와 같은 큐. 그다음 E3 … E12. [--keep-behind]
node scripts/e2e/m13.mjs run E13 --profile m13c --clone <클론> --trigger revoke   # server, kill도 한 번씩
node scripts/e2e/m13.mjs run E9 --profile m13c --clone <클론>     # 마지막
node scripts/e2e/m13.mjs clean
```

- 예제는 `fixtures/m13/cpp-target`이다. `fixtures/m3b/cpp`의 소스·시험·`.vscode`에, 대상 `app`의 빌드 Dockerfile(`build.Dockerfile`: Debian `trixie-slim` 다이제스트 고정, `clang`·`clangd`·`lldb`·`cmake`·`ninja-build`·`libgtest-dev`, E1이 `pgrep`으로 clangd를 찾으므로 `procps`, `/usr/local/bin/lldb-dap` 링크, 이미지 `ENV PATH`에만 있는 `m13-tool`)과 E5·E11·E12의 변형(`variants/`)을 더했다. 모든 Dockerfile 첫 줄에 Dockerfile canary(`CANARY`) 주석이 있다. 깨진 Dockerfile(`variants/broken.Dockerfile`)은 그 값을 빌드 출력에도 찍는다(E6).
- 큐(`scripts/e2e/m13/queue-*.json`)는 `m13.mjs`의 `queueTemplates()`가 만든다. 고치면 `node scripts/e2e/m13.mjs queues`로 다시 쓰고, `m13.test.mjs`가 파일과 만든 것이 같은지 본다. 큐는 `schrodinger.yml`을 다시 써서 Dockerfile을 고른다. 그래서 큐에는 canary가 없다. `schrodinger.yml`을 바꾼 큐는 끝나기 전에 예제 판(`appYaml()`)으로 되돌린다. `packages/ext-ui/test/m13-queues.test.ts`가 큐가 쓰는 파일마다 Docker 전에 정해지는 것(파일의 멈춤, 캐시 경로 겹침)을 제품의 읽기(`readProjectConfigFile` → `planStart`, `planTargetTmpfs`)로 확인한다.
- 드라이버는 `launch --no-wait`로 큐를 띄우고 하네스 로그를 2초마다 읽는다. 큐의 `mark`마다 그 자리에서 컨테이너(`docker inspect`)와 이미지를 본다. 큐가 끝나면 `close-editor`로 편집기를 닫는다. 하네스가 10분 안에 첫 기록을 남기지 않거나 큐가 240분을 넘기면 기다리지 않고 닫고, 결과에 끝난 까닭을 적는다(`ended by notStarted`, `timeout`). 결과는 `%TEMP%\sbuild-e2e\m13.jsonl`에 개수, 참·거짓, 코드, 시간으로만 남는다. 경로, 대상 이름, 빌드 출력은 남기지 않는다.
- 시나리오마다 끝에 이 클론의 컨테이너, 검사 컨테이너(`sbuild-probe-<클론 8자>-*`), 고정 태그(`sbuild-envpin-*`)가 남지 않았는지 본다(E13 제외).
- 디버그 단계(`debugRun`) 중에 끊은 실행은 그 중단점을 컨테이너 창의 작업 공간 저장소(`debug.breakpoint`)에 남긴다. 컨테이너 이름이 클론마다 같으므로 그 클론의 다음 세션이 그 중단점을 되살린다. 2026-12-18 Cursor 측정에서 다음 E1의 두 번째 디버그가 앞 단계의 `main.cpp` 6번 줄에 먼저 멈췄다. 실행을 끊었으면 새 클론으로 `import`부터 다시 한다.
- `schrodinger.yml`을 바꾸는 큐(E3–E8, E10–E12)가 중간에 실패하면 그 판이 클론에 남는다. 같은 클론의 다음 시나리오는 그 대상으로 시작한다. 2026-12-18 Cursor 측정에서 실패한 E4 뒤에 다시 돌린 E4는 첫 세션부터 대상 `bare`로 열려 알림이 앞당겨졌다. 드라이버는 이런 실패 뒤에 알리고, 그때는 새 클론으로 `import`부터 다시 한다.
- 예제 Dockerfile은 Docker Desktop의 프록시(`http.docker.internal:3128`)로 `apt`를 받는다. 프록시가 잠깐 끊기면 환경 이미지 빌드가 실패하고 시작이 `devTargetBuildFailed`로 멈춘다(제품은 맞게 멈춘 것이다). 2026-12-18에 한 번 있었다. 그 실행은 다시 잰다. 이유는 `docker buildx history logs`로 보되, 출력은 저장소 밖에만 둔다.

| 항목 | 큐 | 드라이버가 보는 것 |
|---|---|---|
| E1, E2 | `queue-02-e1-e2.json` | `e1-running`: 언어 라벨 `cpp`, 실행 이미지가 덧층 ID, `/repo` 읽기 전용, `/cache/deps`가 tmpfs. 큐: `docker exec`와 `bash -lc`가 `m13-tool`·`clangd`를 찾음(E2), `/repo` 쓰기 실패, 새 파일의 호스트 반영(`repoVersion`), canary 넣기, 확장 묶음, 빌드, clangd 진단, 시험, 디버그 둘. 끝에 컨테이너가 없음 |
| E3 | `queue-03-e3.json` | `e3-second`: 환경·덧층 이미지가 시작 전과 같음. `e3-changed`(`RUN` 줄의 한 바이트를 바꾼 `variants/build-b.Dockerfile`. 주석만 바꾸면 containerd 이미지 저장소에서만 이미지 ID가 바뀐다): 환경 태그와 덧층이 하나씩 늘고 그 덧층으로 돎. 큐 뒤 `sbuild build app`이 환경 이미지를 새로 만들지 않음 |
| E4 | `queue-04-e4.json` | 대상 `bare`(clangd·lldb-dap 없음)에서 `languageToolsMissing`이 한 번, 편집이 이어짐(새 파일의 호스트 반영). 같은 대상을 한 세션 더 열어도 다시 뜨지 않음(두 세션에 한 번). 두 세션 모두 도구 확인이 세션 끝보다 먼저 끝났어야 한다(출력 창 로그의 `language tools check: N missing`이 `ending the editing session`보다 앞. 끝난 뒤의 확인은 알림을 띄우지 않으므로). 알림은 프로필마다 한 번이라, 드라이버가 편집기를 닫고 격리 프로필 `state.vscdb`의 `sbuild-ui` 전역 상태에서 이 알림의 기록(`sbuild.noticeShown/languageToolsMissing/…`)만 지운 뒤 띄운다 |
| E5 | `queue-05-e5.json` | `E5_CASES` 스무 경우가 차례로 그 멈춤을 띄움(오류 알림의 순서). 단추로 열면 경우마다 `e5-default-<경우>`에서 기본 이미지로 떴는지 본다(`image-ref`는 바꾼 이미지, `e5-image-ref`). 마지막은 닫기: `e5-dismissed`에서 컨테이너가 없음(A2), 그다음 "대상 환경 없이 편집 시작"으로 기본 이미지 |
| E6 | `queue-06-e6.json` | 큐: 대상을 깨진 Dockerfile로 바꿔 시작하고, 멈춤(`devTargetBuildFailed`)을 닫는다. 큐 뒤: `sbuild build broken`이 실패하고 그 출력에 canary가 보임. 편집기 로그(`<프로필>-ud\logs`)에는 없음 |
| E7 | `queue-07-e7.json` | `dev` 없는 파일은 기본 이미지(`e7-default`), 이미지 참조 `devImage`는 그 이미지(`e7-custom`) |
| E8 | `queue-08-e8.json` | `dev.caches: [pip]`와 `build.caches: [/cache/deps]`: 덧층으로 돌고, 의존성 캐시 볼륨과 `/cache/deps` tmpfs가 서로 다른 곳에 붙음 |
| E9 | `queue-13-e9-scan.json` | 하네스 canary는 큐의 `secretScan`이, Dockerfile canary는 드라이버가 같은 곳(`E9_ROOTS`)에서 찾는다: `%TEMP%\sbuild-e2e`(프로필, 하네스 폴더), `%TEMP%`·`%LOCALAPPDATA%`의 `SchrodingerBuild`(클론의 데이터 폴더), 클론, 편집기 볼륨 둘과 `pip` 캐시 볼륨, 덧층의 자기 내용과 설정. 환경 이미지와 BuildKit 기록은 뺀다(`SCAN_EXCLUDED`, M3-A L4). 없는 곳은 실패다(제품이 만들지 않을 수 있는 `%TEMP%\SchrodingerBuild`만 뺀다). 그래서 E9는 E8 뒤에 잰다. 하네스의 검색은 찾으면 실패하므로 드라이버가 판정한다(`judged`, `harnessScanVerdict`): 편집기 자체 기록(M3-B D5, `plaintext-locations.md`)인 격리 프로필의 `workspaceStorage/<hash>/testResults/*.json`의 `canaryTest`와 같은 폴더 `state.vscdb`(`.backup`, `-wal`)의 `canaryDebug`만 받고, 그 밖에서 하나라도 나오면 실패다. 편집기가 띄워진 채 검색하므로 그 편집기가 연 파일은 읽지 못한 것으로 센다 |
| E10 | `queue-09-e10.json` | 깨진 Dockerfile의 단추로 기본 이미지(`e10-default`), 고친 뒤 덧층(`e10-target`), 명령 "대상 환경 없이 편집 시작"으로 기본 이미지(`e10-command`) |
| E11 | `queue-10-e11.json` | 대상 `tmpfs-path`(이미지 `PATH` 맨 앞이 `/tmp/m13-evil`)에서 가짜 도구 아홉(`FAKE_TOOLS`)을 심고 45초 기다린다. 가짜는 부른 쪽(자기 인자와 부모의 명령줄)이 sbuild의 스크립트(`SBUILD_SOCKS`, `sbuild-watch`, `/run/sbuild/alive`)면 `by-sbuild`에, 아니면 `by-other`에 적고 진짜 도구를 돌린다. 큐: 이미지 `PATH`의 `docker exec`가 가짜를 부름(대조), `by-sbuild`가 없음. `e11-checked`: 심은 뒤(하네스 로그의 `e11-plant` 시각 뒤) 주기 정리(`(check)`)가 모두 `left 0`이고 세 번 이상이며(확장 로그), 생존 파일이 60초 안에 갱신됨 |
| E12 | `queue-11-e12.json` | 대상 `slow`(한 시간 빌드)를 `--a11y` 창에서 시작한다. `e12-building` 뒤 BuildKit이 예제의 느린 `RUN`(`sleep 3600`)을 돌리기 시작하면(3분 안) 진행 알림의 `Cancel`을 UI Automation으로 누른다(`--no-cancel`이면 30분 상한을 기다린다). 멈춤(`devTargetBuildFailed`)을 닫으면 `e12-stopped`: 멈춤이 누른 뒤 2분 안에 떴음(상한이면 `e12-building`이 로그에 적힌 시각 뒤 30–33분), 그 `RUN`, 환경 이미지의 `docker build`와 그것이 띄운 buildx 플러그인(`docker-buildx.exe`) 프로세스, 컨테이너가 없음. `RUN`은 예제의 기반 이미지로 띄운 `--pid=host` 컨테이너가 Docker VM의 `/proc`에서 센다. 드라이버는 그 `RUN`이 하나도 없을 때만 E12를 띄운다(남은 빌드의 것을 이 빌드의 것으로 세지 않게). BuildKit 기록(`buildx history`)은 보지 않는다. 클라이언트를 끊어 취소한 빌드는 거기서 계속 `Running`으로 남는다(2026-12-18 Cursor 측정) |
| E13 | `queue-12-e13.json` | 생존을 갱신하는 단계 없이 세션을 세우고(`sbuild.ws.ping` 등록, `CMakeLists.txt` 해시) `e13-ready`에서 드라이버가 `--trigger`를 건다: `revoke`(`onprem.mjs admin disable dev1`, 뒤에 `enable`), `server`(`docker compose -p sbuild-e2e stop server`, 뒤에 `start`), `kill`(`kill-editor`). 컨테이너가 사라지기까지를 B5 상한(60초, 300초, 300초)과 비교한다 |

- **[구현자 재량]** E9의 "덧층의 자기 층"은 `docker save` 대신, 덧층으로 만든(띄우지 않은) 컨테이너에서 덧층 Dockerfile이 넣는 경로(`OVERLAY_OWN_PATHS`, `m13.test.mjs`가 `images/dev-target/Dockerfile`과 맞춘다)를 `docker cp … -`로 꺼내 찾고, 설정은 `docker image inspect`와 `docker history --no-trunc`로 찾는다. 덧층의 자기 층에 든 것이 그 경로뿐이라 같은 내용이고, 환경 층을 꺼내지 않는다.
- **[구현자 재량]** E10의 "Dockerfile을 고친 뒤"는 `schrodinger.yml`이 좋은 Dockerfile을 가리키게 다시 쓰는 것으로 한다. 큐가 Dockerfile 원문(canary)을 담지 않게 하려는 것이다.
- E12의 `Cancel`은 편집기가 영어 UI일 때의 이름이다(한국어 언어 팩이면 `취소`). 누른 단추 수가 1이 아니면 실패로 적는다. 다른 `Cancel`을 눌렀다면 빌드가 이어져 멈춤이 2분 안에 뜨지 않으므로, 그것도 실패로 잡힌다.
- `clean`은 이 프로젝트의 컨테이너와 E9 검사 컨테이너(`sbuild-e2e-m13-scan-*`), 환경·덧층·고정 이미지, 바꾼 이미지(`sbuild-e2e-m13-custom`), 의존성 캐시 볼륨과 측정한 `sbuild build`가 만든 CLI 캐시 볼륨(`io.sbuild.project`와 `io.sbuild.kind=cache` 라벨), 그 빌드들의 BuildKit 기록(`io.sbuild.project` 라벨이나 바꾼 이미지 이름)을 지운다. 편집기 볼륨(`sbuild-<kind>-ext`·`-bin`)은 지우지 않는다. 기본 이미지(`sbuild-dev-cpp:<판>`)가 측정 전에 없던 것이면 직접 지운다.

## M14 배포 실행 실측 (`m14.mjs`)

M14 설계(`docs/superpowers/specs/2026-12-26-m14-deploy-credentials-design.md`) 7.2의 C1–C9를 잰다. 계획: `docs/superpowers/plans/2026-12-26-m14-deploy-credentials.md` Task 9(하네스)·Task 10(측정). 에디터는 띄우지 않는다.

C8 말고는 systemd가 있는 Linux에서 돈다. 하네스가 CLI, `sbuild` 계정, 유닛을 그 기계에 깔므로 버릴 수 있는 기계에서만 돌린다. 워크플로 `m14-e2e.yml`이 GitHub 러너에서 돌리고, 손으로만 시작한다. 저장소의 비밀은 쓰지 않는다.

```sh
gh workflow run m14-e2e.yml --ref master
```

C8은 Windows에서 돌린다.

```powershell
node scripts/e2e/onprem.mjs up
pnpm build; pnpm --filter @sbuild/cli run build:guard
node scripts/e2e/m14.mjs run C8
node scripts/e2e/m14.mjs clean
node scripts/e2e/onprem.mjs down
```

- 유닛은 `docs/operations/deploy-run.md`의 것을 읽어 서버 주소만 바꿔 쓴다. 문서의 유닛이 달라져 하네스가 모르는 모양이면 멈춘다.
- 결과는 `<임시 폴더>/sbuild-e2e/m14.jsonl`에 id, 통과 여부, ms, 개수와 코드로만 남는다. 비밀, 키, 표식은 쓰지 않는다. `sbdc_`가 든 줄은 쓰기 전에 거절한다.
- 멈춤 시간은 방아쇠(폐기 요청을 보낸 때, 만료 시각, `docker compose stop`이 끝난 때)부터 컨테이너와 tmpfs 볼륨이 없고 앱이 답하지 않는 상태가 끝까지 이어진 첫 확인까지다(`goneAfter`, 약 250 ms 간격).

| 항목 | 하네스가 보는 것 |
|---|---|
| C1 | 유닛 재시작 뒤와 `systemctl restart docker` 뒤에 사람 없이 앱이 다시 답함(새 컨테이너가 답하고 옛 컨테이너는 없음). Docker를 다시 시작하면 같은 기계의 키 서버도 내려가고, compose에 재시작 정책이 없어 하네스가 올린다. systemd 250 이상에서는 운영 문서의 암호화한 파일(`LoadCredentialEncrypted=`)로도 앱이 뜨는지 본다 |
| C2 | 폐기부터 사라지기까지 60초 이내(세 번), 종료 3, 45초 뒤에도 유닛이 `failed` |
| C3 | 키 서버를 멈춘 뒤 235–285초에 사라짐(270초는 마지막으로 성공한 확인부터라 최대 한 간격만큼 이르다), 종료 4. 서버가 없는 동안 systemd가 다시 해 보고, 서버가 오면 앱이 답함 |
| C4 | 90일짜리로 70초 뒤에도 같은 프로세스. 시험 DB에서 만료를 100초 뒤로 고친 것은 만료 시각 -3–15초에 사라짐, 종료 3, 시작할 때 만료 알림 |
| C5 | 앱이 3으로 끝나면 다시 시작함(저널에 앱의 코드). journald를 다시 시작한 뒤 앱이 답함. CLI의 출력을 닫으면 종료 1. 모양이 틀린 자격 증명 파일은 종료 2이고 다시 시작하지 않음 |
| C6 | 비밀과 산출물 키(base64, hex)를 프로세스 인자·환경, `docker inspect`, 저널, 서버 로그, 감사 기록, DB 덤프, 파일에서 찾음. 파일은 관리자가 넣은 자격 증명 파일과 systemd가 서비스에 준 사본(`/run/credentials/`) 둘뿐. 곳마다 있어야 할 문자열도 찾아, 아무것도 보지 못한 검색이 통과하지 않게 한다 |
| C7 | 받은 산출물 키로 저장소의 어느 파일도 풀리지 않음(DEK로는 모두 풀림). 자격 증명의 두 경로, 로그인, 메일 링크(토큰이 경로에 있다)를 뺀 모든 경로가 401(`POST /auth/logout`은 무엇을 받아도 204) |
| C8 | Windows: `--credential-stdin`으로 앱이 뜨고 Ctrl+C에 130으로 끝나 정리됨. `--credential-file`은 2이고 `--credential-stdin`을 알려 주며, 자격 증명을 쓰지 않음 |
| C9 | 자격 증명을 만든 관리자를 비활성화하면 C2처럼 멈춤. `dev1`을 관리자로 올려 쓰고 비활성화한 채로 두므로 마지막에 돈다 |

- C8의 Ctrl+C는 M3-A와 같다. Git Bash에서 띄우면 CLI에 닿지 않는다(위 "M3-A 봉인 빌드와 실행").

## 에이전트 호스트 막기 실측

설계(`docs/superpowers/specs/2026-12-26-vscode-agent-host-block-design.md`) 7장의 V1–V6을 잰다. 드라이버는 `m3b.mjs`다. 예제는 Node다. 새 릴리스를 내기 전에는 그때의 최신 VS Code로 V1을 다시 잰다(로드맵 10.1).

회차마다 새 프로필과 새 클론을 쓴다. `launch --no-wait` 바로 뒤에 `agent-host-watch`를 부르고, 판정이 나온 뒤 큐가 끝나기를 기다린다(`<프로필>.jsonl`의 `queueDone`).

```powershell
node scripts/e2e/m3b.mjs prepare --editor code --profile ah1          # [--proxy <URL>]
node scripts/e2e/m3b.mjs clone --name ah1
node scripts/e2e/m3b.mjs launch --profile ah1 --queue scripts/e2e/m3b/queue-agent-host.json --clone "$env:TEMP\sbuild-e2e\m3b\clones\ah1" --no-wait
node scripts/e2e/m3b.mjs agent-host-watch --clone "$env:TEMP\sbuild-e2e\m3b\clones\ah1" --out "$env:TEMP\sbuild-e2e\m3b\ah1-record.txt" --max-min 8
```

| 큐 | 쓰임 |
|---|---|
| `queue-agent-host.json` | V1, V3, V6. 가져오기 창 하나에서 언어 서버, 터미널, 작업, 시험, 디버그를 하고, `--max-min 8`보다 길게 기다린 뒤 끝낸다. 22단계 |
| `queue-agent-host-ai-on.json` | V2. 예제 `node-ai-on`의 `.vscode/settings.json`에 `chat.disableAIFeatures: false`가 있다 |
| `queue-agent-host-fault.json` | V4. `fault-ready` 표시가 나오면 밖에서 아래 셋 가운데 하나를 한다. 세션이 끝나고 `endNotice.host_forwarding`이 떠야 한다. 큐는 끝나지 않으므로 로그로 본다. 그 뒤 같은 프로필로 `queue-scan.json`을 돌려 평문을 찾는다. `--ext-volume`을 썼으면 이 실행에도 같은 이름을 준다. 그래야 그 볼륨을 찾는다 |
| `queue-agent-host-old-image.json` | V5. 예제 `node-old-image`의 `schrodinger.yml`이 옛 이미지(`sbuild-dev-node:0.2.10`, 이 PC에 있어야 한다)를 가리킨다. 둘째 세션이 키를 넘기기 전에 `forwarding_unchecked`로 끝나야 한다 |
| `queue-agent-host-old-start.json`, `queue-agent-host-reconnect.json` | V5. 옛 태그(v0.2.11)의 worktree에서 만든 개발 VSIX로 앞의 큐를 돌리고 `fault-ready` 뒤 `close-editor`한다. `install-dev`로 새 VSIX를 넣고 뒤의 큐를 돌린다 |

- V3: 컨테이너가 뜨자마자 `docker exec -d`로 `sleep` 300개를 띄운다. 에이전트 호스트보다 먼저 떠 있어야 한다.
- V4의 셋: `mkdir /tmp/vscode-ah-fwd-probe`, 감시를 `kill -STOP`한 뒤 같은 `mkdir`, `kill -STOP`만. 감시는 컨테이너 안의 PID 7이고(1은 `tini`), 멈추기 전에 `/proc/7/comm`이 `sbuild-watch`인지 본다.
- V5의 다시 연결: 닫은 뒤 2분을 넘기고(`LIVE_PING_AGE_SEC`), 5분을 넘기지 않는다. 일찍 열면 제품이 다른 창이 쓰는 중으로 보고(`containerInUse`), 늦으면 감시가 컨테이너를 끝낸다.
- V6: `prepare --editor cursor`, `agent-host-watch --no-agent-host`. 확장 볼륨이 비어 있으면 Cursor가 게시자를 신뢰할지 묻는다. `launch --a11y`로 띄우고 `m3b/uia-trust.ps1 -Actions trust`를 함께 돌린다. 답하지 않으면 10분 뒤 `languageExtensionFailed`가 뜬다.
- 소켓에 요청을 보내지 않는다. 호스트 쪽에 실제 자격 증명이 있다.

## 창 다시 불러오기, 다시 연결, 작업 수 한도 실측

드라이버는 `m3b.mjs`이고 예제는 Node다. 큐는 컨테이너 창에서 `workbench.action.reloadWindow`를 부르고, 새로 뜬 창에서 다음 단계부터 이어 간다(창을 바꾸는 단계와 같은 길). 셋은 한 클론에서 아래 순서로 돌린다. 뒤의 큐가 앞 큐가 남긴 파일을 쓴다.

| 큐 | 큐가 하는 일 | 밖에서 할 일 | 판정 |
|---|---|---|---|
| `queue-reload.json` | 가져오고 끝낸 뒤 둘째 세션을 연다. `r/a`–`r/e.txt`를 쓰고 호스트 커밋 둘을 만든다(둘째 커밋은 `a`, `e`를 고치고 `b`를 지운다). `reload-ready`를 남기고 창을 다시 불러온다 | 옛 확장 호스트가 끝난 뒤, 새 엔진이 뜨기 전에: 컨테이너에서 `c`를 `c2`로 고치고 `d`를 지우고 `e`를 `e3`으로 고친다. 클론에서 `git reset --hard HEAD~1` | 저장소만 바뀐 `a`, `b`는 저장소의 내용, 작업 공간만 바뀐 `c`, `d`는 작업 공간의 내용이고 사본이 없다. 양쪽이 바뀐 `e`만 사본 하나다. 바뀐 것 없이 다시 불러오면 `treeDigest`가 같다 |
| `queue-reattach-start.json`, `queue-reattach.json` | 앞의 것: `r/f`, `r/g.txt`를 커밋하고 `reattach-ready`를 남긴다. 뒤의 것: 남은 컨테이너에 다시 연결한다 | `reattach-ready` 뒤 `kill-editor`, 컨테이너에서 `f`를 `f2`로 고치고 `g`를 지움, 클론에서 `git reset --hard HEAD~1`. 편집기를 끝낸 때부터 2분을 넘기고 4분을 넘기지 않게 뒤의 큐를 띄운다(`LIVE_PING_AGE_SEC`, 감시의 기한 290초) | `f`는 `f2`, `g`는 없음, 사본 0 |
| `queue-task-limit.json` | 컨테이너 안에서 작업 수를 한도까지 채운다 | 없음. `docker stats`의 PIDs가 한도에 닿았는지 본다 | 세션이 `endNotice.forwarding_unchecked`로 끝나고 컨테이너가 지워진다. 채우기 전에 저장한 파일은 클론에 있다 |

- `queue-reload.json`과 `queue-reattach.json`의 `e01-*` 단계는 컨테이너의 모든 프로세스의 `CapEff`, `NoNewPrivs`와 작업 수 한도를 본다. 값은 `packages/ext-ui/src/run-flags.json`의 권한 목록에서 나온다. 목록을 바꾸면 큐의 값도 바꾼다.
- 사본의 수와 `treeDigest`는 큐가 판정하지 않는다. `conflictCopies`는 수와 해시를, `treeDigest`는 값을 로그에 적기만 하고 늘 통과한다. 드라이버가 통과로 끝나도 표의 사본 수와 두 `treeDigest`가 같은지는 로그에서 본다. `queue-reattach.json`은 앞 큐가 남긴 `r/a`, `r/d.txt`의 해시도 본다.
- 밖에서 고친 때가 새 엔진이 뜨기 전인지는 로그의 `workspaceStarted` 시각과 견준다. 뒤였으면 그 회차는 버린다.
- `editUnsaved`의 내용은 1초 뒤 자동 저장으로 클론에 들어간다. 한도까지 채우는 회차에서 임시본 수가 0이면 정상이다.

## 세션 끝 실측

세션 끝 설계(`docs/superpowers/specs/2026-12-27-session-end-sync-design.md`) 8장의 E1–E4다. 로컬 서버(`onprem.mjs up`), 빈 클론 하나, 격리 프로필이 있으면 된다. 큐는 모자란 파일을 스스로 만들므로 같은 클론에서 이어 돌려도 된다. 통과 기준은 계획의 Task 12에 있다.

| 큐 | 하는 일 | 사람이나 드라이버가 할 일 |
|---|---|---|
| `queue-se-e1.json` | 파일 3,000개. `writeFile` 직후 끝내고 다시 시작해 그 내용이 있는지 본다. 세 번 | 없음. 옛 판에서도 돈다 |
| `queue-se-e2.json` | 1,000개를 바꾸고 끝내기: 답 없이, `지금 끝내기`, 4초 뒤 명령을 다시 불러 `지금 끝내기`, `편집 계속` | 없음. 알림이 뜨기 전에 다 쓰면 1,000을 늘린 사본으로 돌린다 |
| `queue-se-e3.json` | 최소화한 창에서 300개를 바꾸고 폐기. 270개는 한 번, 30개는 10초마다 시각과 함께 다시 쓴다 | `minimize-window --after-mark e3-minimize`, `e3-revoke` 뒤에 `onprem.mjs admin disable dev1`, `e3-restore` 뒤 90초 안에 `restore-window`와 `admin enable dev1`, `e3-read-beats` 뒤 60초 안에 30개의 시각을 `docker exec`로 읽는다. 큐는 그 시각을 보지 않는다. 시각에 10초를 더한 것이 `ending the editing session` 줄보다 뒤인지 사람이 견준다 |
| `queue-se-e4.json` | 3,000개 클론에서 바꾼 것 없이 끝내기 열 번 | 없음. 옛 판에서도 돈다 |
| `queue-se-e4-large.json` | 50,000개 클론에서 세 번. 처음 만드는 데 오래 걸린다 | 없음 |

- E1과 E4의 큐에는 옛 판의 하네스가 모르는 단계를 넣지 않는다(시험이 본다). 옛 판은 Task 2 직전 커밋의 worktree에서 만든 VSIX다.
- E3은 `--keep-behind`로 띄우지 않는다. 창 감시가 최소화한 창을 되돌린다.

| 단계나 기록 | 뜻 | 로그에 남는 것 |
|---|---|---|
| `stopEditing {expectKept: true}` | `편집 계속`을 고르는 끝내기다. 창이 바뀌지 않고 세션 기록이 남아야 통과다. 알림이 뜨기 전에 다 써서 그대로 끝나면 로컬 창이 실패로 적고 큐를 끝낸다. `switchTimeoutMs`, `continueOnFail`과 함께 쓰지 못한다 | 실패면 `Stopped` |
| `stopEditing {again: {afterMs, choice}}` | `afterMs` 뒤에 끝내기 명령을 다시 불러, 그때 뜨는 고르기에서 `now`나 `keep`을 고른다. 그 전에 다 썼으면 아무 일도 없다 | `prompt` 기록의 `endWritingChoice` |
| `countText {dir, text, expect?}` | 작업 공간의 그 폴더 아래에서 글이 든 파일을 컨테이너 안의 `grep`으로 센다. `expect`가 있으면 같아야 통과다 | `files` |
| 기록 `writeOut` | 끝내는 동안 상태 표시줄이 바뀔 때마다 하나. 막혔는지는 여기에 없고 알림 `endWritingStuck`으로 본다 | `kind`(`writing`·`quiet`), `left`(모르면 `null`), `atMs`(명령부터) |
| 끝 안내의 `prompt` 기록 | `endNotice.*`와 `sessionEndedAlone`이 마지막 변경을 어떻게 말하는지 | `kept`, `lost`, `unconfirmed` |
| `hostFiles {dir: "outbox"}` | 끝내기 신호 폴더의 수를 더한다(`nonFiles`에도 든다) | `signal` |

## M15 linux-arm64 실측 (`m15.mjs`, `arm64vm.mjs`)

M15 설계(`docs/superpowers/specs/2026-12-26-m15-linux-arm64-design.md`) 7장의 E1과 E5–E9를 잰다. 계획: `docs/superpowers/plans/2026-12-26-m15-linux-arm64.md` Task 4. 편집기는 띄우지 않는다.

arm64 기계가 없는 PC에서는 두 가지로 흉내 낸다. 둘 다 에뮬레이션이므로 보고서에 그렇게 적는다.

- `docker run --platform linux/arm64`: 프로그램만 arm64이고 커널은 x64다. 이미지의 도구를 본다(E1).
- 컨테이너 안의 QEMU 가상 머신: 커널도 arm64다. 아주 느려서 시간 상한에 걸리는 항목이 있다. 판정은 GitHub의 arm64 러너로 한다(`docs/superpowers/reports/2027-01-02-m15-spikes.md` S2).

러너에서는 에뮬레이션이 아니다. 손으로만 시작하고 저장소의 비밀은 쓰지 않는다.

```sh
gh workflow run arm64-e2e.yml --ref master
```

이 PC에서는 이렇게 한다. 저장소의 HEAD를 재므로 먼저 커밋한다.

```powershell
node scripts/e2e/arm64vm.mjs images              # E1. sbuild-e2e-m15-<언어>:arm64 일곱을 만들고 도구를 본다
node scripts/e2e/arm64vm.mjs up                  # 가상 머신을 띄우고 Docker, 저장소, 이미지 넷을 넣는다
node scripts/e2e/arm64vm.mjs run E5-go E8-go     # 그 안에서 m15.mjs run --built
node scripts/e2e/arm64vm.mjs down                # 컨테이너, 볼륨, 이미지를 지운다(라벨이 이 프로젝트일 때만)
docker image ls --filter reference='sbuild-e2e-m15-*'   # 이미지는 down이 지우지 않는다. 다 쟀으면 docker image rm
```

- 컨테이너에서 이름 풀이가 막히는 PC는 `SBUILD_BUILD_PROXY`를 준다. 빌드와 가상 머신 안의 Docker가 함께 쓴다.
- 제품의 이미지 태그(`sbuild-dev-<언어>:<판>`)는 이 PC에서 만들거나 옮기지 않는다. 그 이름은 가상 머신 안의 Docker에만 있다.
- 내려받는 것(Ubuntu 클라우드 이미지, 커널, Docker, buildx, Node.js)은 판과 SHA-256으로 고정돼 있다(`PINS`). `<임시 폴더>/sbuild-e2e/arm64vm/files`에 두고 쓸 때마다 해시를 다시 본다.
- 가상 머신은 CPU 여섯과 메모리 6 GiB이고, 그것을 띄우는 컨테이너의 상한은 9 GB다. 편집기를 재는 동안에는 띄우지 않는다.

| 항목 | 하네스가 보는 것 |
|---|---|
| E5-`<언어>` | `images/test-images.mjs --lang <언어>`: 그 언어 이미지의 컨테이너 계약(권한, seccomp, 코어 한도, 감시) |
| E5-bind | 같은 시험의 바인드 마운트 부분 |
| E6 | 같은 시험의 대상 환경(M13) 부분. 환경 이미지와 덧층을 빌드한다 |
| E7 | 실제 Docker로 도는 CLI 시험. 감시가 arm64 바이너리인지도 본다 |
| E8-`<go·rust·cpp>` | 제품의 권한과 seccomp 아래에서 그 이미지의 디버그 어댑터가 중단점에 서고 변수 값 42를 읽는다. 닿지 않는 줄에 둔 대조는 서지 않아야 한다 |
| E9 | 추적자가 `setrlimit`의 첫 인자(바꿀 한도)를 호출 직전에 바꾸면 어느 한도가 바뀌는지. 제품 프로필과 Docker 기본 프로필에서 네 경우씩 잰다. 기록만 하고 판정하지 않는다 |

- `m15.mjs`는 arm64 Linux에서만 돈다. 아니면 종료 코드 2다. 모두 통과하면 0, 실패가 있으면 1, 실패는 없지만 이미지가 없어 재지 못한 항목(`SKIP`)이 있으면 3이다. 첫 줄에 커널, Docker, CPU와 에뮬레이션인지를 적는다.
- `--built`가 없으면 `m15.mjs`가 이미지를 먼저 만든다(러너). 가상 머신에는 만든 이미지를 넣는다.

### 편집기로 재기 (`m15-editor.mjs`, E2–E4)

계획의 Task 5다. 진짜 편집기를 arm64 컨테이너에 붙인다. 컨테이너는 `--platform linux/arm64`와 같은 에뮬레이션으로 돈다. 편집기는 `m3b.mjs`가 띄운다. 디버그와 시험 실행은 재지 않는다(에뮬레이션이 ptrace를 지원하지 않는다).

```powershell
node scripts/e2e/onprem.mjs up
pnpm build; pnpm --filter sbuild-ui package:dev
node scripts/e2e/arm64vm.mjs images rust csharp
node scripts/e2e/m15-editor.mjs setup E2 --proxy http://http.docker.internal:3128   # 이름 풀이가 막히는 PC만 --proxy
node scripts/e2e/m15-editor.mjs run E2       # Cursor와 Rust. 끝나면 E2와 E4-cursor의 결과 줄
node scripts/e2e/m15-editor.mjs clean E2
node scripts/e2e/m15-editor.mjs setup E3 --proxy http://http.docker.internal:3128
node scripts/e2e/m15-editor.mjs run E3       # VS Code와 C#. 끝나면 E3과 E4-code의 결과 줄
node scripts/e2e/m15-editor.mjs clean E3
node scripts/e2e/onprem.mjs down
```

- 클론은 하네스가 직접 암호화해 커밋한다. 가져오기를 쓰면 첫 세션이 제품의 이미지 태그(`sbuild-dev-<언어>:<판>`)로 뜨고, 없으면 만든다. 클론의 `schrodinger.yml`이 `devImage: sbuild-e2e-m15-<언어>:arm64`를 가리키고, 큐는 언어를 고르지 않는다.
- `setup`은 `sbuild-<편집기>-(bin|ext)-arm64` 볼륨이 이미 있으면 멈춘다. 없으면 이번 실행 ID의 라벨을 붙여 만든다. `clean`은 그 라벨이 있는 것만 지운다. 프로필이나 클론을 다 지우지 못하면 볼륨과 기록을 남기고 실패하므로, 잡고 있는 것을 끄고 다시 부른다. M4 측정이 남긴 것(클론, `bare`, 표식, 씨앗)이 있으면 `m3b.mjs cleanup`이 그것까지 지우므로 시작하지 않는다.
- `clean`이 프로필을 지우다 멈추면 편집기가 띄운 GnuPG가 로그를 잡고 있는 것이다. 측정 전에 없던 것이면 `gpgconf --kill all`로 끈다(AGENTS.md "환경").
- `run`은 컨테이너가 뜨면 이미지 ID와 볼륨을 본다. 시험용 이미지가 아니거나 `-arm64` 볼륨 둘 말고 다른 볼륨이 있으면 편집기를 바로 끝내고 실패한다. 세션이 큐보다 먼저 끝나고 11분이 지나도 큐가 끝나지 않으면 편집기를 끝내고, 결과 줄에 그때까지 뜬 알림의 ID를 적는다.
- 접미사 없는 편집기 볼륨 넷(평소에 쓰는 것)은 읽기 전용으로만 붙인다. 파일 경로와 크기의 해시를 `setup` 앞과 `run` 뒤에 견준다. 그 사이에 평소의 편집기로 편집을 시작하면 달라질 수 있으니 하지 않는다.
- Cursor는 새 볼륨에 마켓 확장을 넣기 전에 게시자를 신뢰할지 묻는다. `run E2`가 `uia-trust.ps1`로 답한다.
- E2는 Cursor의 내장 에이전트 확장 둘(`anysphere.cursor-agent-exec`, `anysphere.cursor-agent-host`)을 끄고 잰다(`m3b.mjs launch --without <ID>`). 이 둘은 컨테이너의 확장 호스트가 뜨자마자 읽힌다. 에뮬레이션에서는 그동안 확장 호스트가 16초쯤 막혀, `sbuild-ui`가 작업 공간 확장을 기다리는 시간(10초 두 번)을 넘기고 세션이 `workspace_lost`로 끝난다. 제품의 시간은 늘리지 않는다(설계 A4). 그래서 평소대로 켠 Cursor는 에뮬레이션으로 재지 못한다. 결과 줄에 끈 확장이 적힌다.

| 항목 | 통과하는 조건 |
|---|---|
| E2 | 큐의 모든 단계(컨테이너가 `aarch64`, rust-analyzer가 고정한 판의 arm64 바이너리, 정의로 이동, 저장)와, 세션이 끝난 뒤 클론의 그 파일이 고친 글의 암호문임. **에이전트 확장 둘을 끈 Cursor의 결과이고 에뮬레이션이다.** 옮겨 적을 때 이 조건을 함께 적는다 |
| E3 | 큐의 모든 단계(컨테이너가 `aarch64`, 알림 `csharpUnsupportedArch`, C# 포크가 없음, 저장)와, 클론의 그 파일이 고친 글의 암호문임 |
| E4-`<편집기>` | 컨테이너가 시험용 이미지와 `-arm64` 볼륨 둘만 쓰고, 평소의 볼륨 넷이 앞뒤로 같음 |

## 정리

```powershell
node scripts/e2e/onprem.mjs down     # compose down -v, 스크립트가 쓴 .env·secrets/·accounts.json 삭제
Remove-Item -LiteralPath "$env:TEMP\sbuild-e2e" -Recurse -Force
git status --short --ignored         # 남은 것이 없는지 확인
```

- 프로필을 지우기 전에 하네스 `cleanup` 단계로 `SecretStorage`의 canary를 먼저 지운다.
- 측정이 남긴 `sbuild-*` 컨테이너는 편집 종료로 사라진다. 남았으면 `docker rm -f <이름>`으로 지운다.
- M2-B2: `Backups` 사본(`%TEMP%\sbuild-e2e` 아래라 위 명령으로 함께 지워진다), 측정용 이미지(`sbuild-e2e-*`), 측정이 만든 호스트 데이터 폴더 `%LOCALAPPDATA%\SchrodingerBuild\{drafts,ignored}\<측정 프로젝트 ID>`를 지운다. 데이터 폴더는 절대 경로로, 측정 프로젝트 ID 아래만 지운다.
- `sbuild-<kind>-bin`·`sbuild-<kind>-ext` 볼륨은 실제 사용과 겹칠 수 있으므로 측정 정리에서 지우지 않는다.
- M3-B: `m3b.mjs cleanup --profile <이름> --clone-name <이름>`으로 프로필과 클론을 지운다. 의존성 캐시 볼륨(`sbuild-devcache-<프로젝트 앞 8자>-<이름>`)은 측정 프로젝트의 것만 `docker volume rm`으로 지운다.
- M4: 같은 `cleanup`이 worktree, M4 클론, bare 저장소, 표식, 씨앗도 지운다. 그래서 편집기를 바꿔 다시 잴 때는 `bare`부터 다시 한다.
