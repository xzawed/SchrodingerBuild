# M2-B1 끝까지 도는 실측 (Task 6)

온프레미스 compose 위에서 `sbuild-ui` 개발 빌드를 격리 프로필로 띄우고, 개발 하네스가 단계 큐를 실행해 결과를 JSONL로 남긴다. 계획: `docs/superpowers/plans/2026-11-01-m2b1-extension-sync-dev-container.md` Task 6.

## 준비

- Docker Desktop, Node 22, pnpm, git
- 저장소 루트에 `.env`와 `secrets/`가 없어야 한다. `onprem.mjs`는 둘 중 하나라도 있으면 덮어쓰지 않고 멈춘다.
- 이미지 빌드에 프록시가 필요한 PC는 `SBUILD_BUILD_PROXY`를 설정한다(예: `http://http.docker.internal:3128`).
- 개발 이미지(`sbuild-dev-go`, `sbuild-dev-python`)는 `images/` 스크립트로 미리 만든다.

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

   기본 빌드(`package`)에는 하네스가 없다. `dist/extension.cjs`에서 `SBUILD_DEV_SCRIPT`가 0건이어야 한다.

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

   - 새 프로필에는 Dev Containers 확장이 없다. 없으면 편집 시작이 `containersExtensionMissing`으로 멈춘다. VS Code는 `ms-vscode-remote.remote-containers`를 설치한다.
   - 격리 인스턴스가 이미 떠 있으면 새 실행은 그 인스턴스로 넘어가고 환경변수는 이전 값 그대로다. 측정마다 격리 창을 닫고 다시 띄운다.

   VS Code는 `code.cmd`를 같은 인자로 쓴다. 하네스는 두 환경변수가 모두 있을 때만 동작하고, `SBUILD_DEV_ACCOUNTS`가 없으면 `%TEMP%\sbuild-e2e\accounts.json`을 읽는다.

4. 측정 중 서버 조작:

   ```powershell
   node scripts/e2e/onprem.mjs env EDIT_SESSION_TTL_SEC=180      # M5a: .env를 고치고 서버를 다시 만든다
   node scripts/e2e/onprem.mjs admin disable dev1                # M5b: 응답 시각(at=ms)을 찍는다
   node scripts/e2e/onprem.mjs admin enable dev1
   docker compose -p sbuild-e2e stop server                      # M5c
   docker compose -p sbuild-e2e start server
   ```

## 단계 큐

형식은 `packages/ext-ui/src/dev-queue.ts`의 `parseQueue`가 정한다. `{ "runId": "...", "defaults": {...}, "steps": [...] }`이고, 단계마다 `window`(`local`·`container`), `continueOnFail`, `answers`를 줄 수 있다.

- 창을 바꾸는 단계(`startEditing`·`stopEditing`) 뒤에는 다음 창의 확장 호스트가 진행 위치(`globalState`의 `sbuild.dev/progress`)부터 이어 간다.
- `waitFor` `{ "kind": "wsEngineRunning" }`은 그 창에서 `WS.start`가 끝난 뒤에만 참이다. 초기 적재 중에는 기다린다.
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

  - `values`: `canary`는 `canaryWrite`가 `SecretStorage`에 둔 이름과 내용, `session`은 이 컨테이너 창의 편집 세션 토큰과 그 토큰으로 다시 받은 키(활성 버전, 이름 키, 이전 버전 최대 5개)다. 키는 검색이 끝나면 지운다.
  - 형식: 원문 바이트, base64, base64url, hex(소문자·대문자)를 각각 UTF-8과 UTF-16LE로 찾는다. canary는 문자열의 UTF-8과 UTF-16LE다.
  - `git`은 폴더의 모든 파일(원시 바이트)과 `git cat-file --batch-all-objects --batch` 출력을 검색한다. `profile`은 격리 프로필의 `logs`, `User/globalStorage`, `User/workspaceStorage`다. `command`의 `{container}`는 이 창의 컨테이너 이름으로 바뀐다.
  - 압축 파일(zip, gz 등) 안은 검색하지 않는다.
  - 로그에는 대상 이름(`label`), 바이트 수, 파일 수, 분류별 건수(`canary`·`token`·`key`)만 남는다. 경로, 명령, 값은 남지 않는다.

## 알려진 제약

- Cursor는 확장이 실행한 `workbench.action.closeWindow`로 창을 닫지 않는다(Task 5 Step 6 실측). 창 닫기가 필요한 측정은 격리 인스턴스의 창에만 `WM_CLOSE`(제목 표시줄 X와 같다)를 보낸다. 대상은 명령줄에 격리 `--user-data-dir`가 든 `Cursor.exe` 프로세스로 고른다.
- 강제 종료(M6)도 같은 방법으로 고른 격리 인스턴스의 프로세스 트리만 대상으로 한다.
- 격리 프로필도 사용자 홈의 `~\.cursor` MCP 설정은 함께 읽는다.
- 하네스의 `WS.ping` 호출(`probe`, `waitFor wsEngineRunning`)은 컨테이너 생존 파일을 갱신한다. 감시 프로세스 시한을 재는 측정에서는 쓰지 않는다.
- 컨테이너가 확장 마켓에 닿지 못하는 PC(VPN DNS 등)에서는 언어 확장이 설치되지 않아 언어 기능(M4)을 잴 수 없다. 이때는 같은 `sbuild-cursor-ext` 볼륨을 붙인 임시 컨테이너에서 프록시를 주고 서버 CLI(`cursor-server --install-extension`)로 미리 넣는다. 이 경우 제품의 컨테이너 내 설치 경로는 측정되지 않은 것으로 기록한다.
- 호스트 저장소의 파일 이름은 암호화되어 있으므로 평문 경로를 쓰는 git pathspec(`git checkout -- notes`)은 실패한다.
- 단계 큐 추가 단계: `editUnsaved {path, content}`(저장하지 않고 버퍼만 바꾼다), `docState {path}`(열림·dirty·버퍼와 디스크 해시), `conflictCopies {path}`(`<이름>.sbuild-conflict-*` 사본과 해시), 조건 `fileSha256 {path, sha256}`.

## 정리

```powershell
node scripts/e2e/onprem.mjs down     # compose down -v, 스크립트가 쓴 .env·secrets/·accounts.json 삭제
Remove-Item -LiteralPath "$env:TEMP\sbuild-e2e" -Recurse -Force
git status --short --ignored         # 남은 것이 없는지 확인
```

- 프로필을 지우기 전에 하네스 `cleanup` 단계로 `SecretStorage`의 canary를 먼저 지운다.
- 측정이 남긴 `sbuild-*` 컨테이너는 편집 종료로 사라진다. 남았으면 `docker rm -f <이름>`으로 지운다.
- `sbuild-<kind>-bin`·`sbuild-<kind>-ext` 볼륨은 실제 사용과 겹칠 수 있으므로 측정 정리에서 지우지 않는다.
