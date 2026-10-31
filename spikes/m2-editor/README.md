# M2 편집 핵심 기술 검증 (스파이크) 재현 명령

버리는 프로토타입이다. `pnpm -r`, 테스트, 린트 대상이 아니며 `pnpm-workspace.yaml`에 넣지 않는다.
결과 보고서: `docs/superpowers/spikes/2026-10-28-m2-editor-spike.md`

## 1. 이미지

```powershell
cd spikes/m2-editor
docker build -f go.Dockerfile -t sbuild-spike-go:1 --label sbuild.spike=1 .
# 이 PC의 Docker DNS가 files.pythonhosted.org를 풀지 못해 --add-host로 우회했다(호스트에서 Resolve-DnsName으로 IP 확인).
docker build --add-host files.pythonhosted.org:<ip> -f python.Dockerfile -t sbuild-spike-python:1 --label sbuild.spike=1 .
```

## 2. 컨테이너 (읽기 전용 루트 + tmpfs)

```powershell
docker run -d --rm --name sbuild-spike-go --label sbuild.spike=1 --read-only `
  --tmpfs /workspace:exec,size=1g --tmpfs /root:exec,size=1g --tmpfs /tmp:exec,size=512m `
  sbuild-spike-go:1
# 소스는 표준입력 tar로만 넣는다. 호스트 경로를 마운트하지 않는다.
tar -cf - -C sample-go . | docker exec -i sbuild-spike-go tar -x -C /workspace
```

`/root`, `/tmp`에 `exec`와 크기를 주는 이유는 보고서 1번 항목 참고(에디터 서버가 `/root/.cursor-server`에서 실행된다).

## 3. 프로토타입 확장

```powershell
cd ext/ui; npx @vscode/vsce@3 package --allow-missing-repository --skip-license -o D:\sbuild-spike-work\sbuild-spike-ui.vsix
cd ../ws; npx @vscode/vsce@3 package --allow-missing-repository --skip-license -o D:\sbuild-spike-work\sbuild-spike-ws.vsix
```

- `ext/ui`: `extensionKind: ["ui"]`. 창 전환(`vscode.openFolder`), 위치 출력, 컨테이너 쪽에 메모리 값 전달, 언어 기능 호출을 한다.
  `D:\sbuild-spike-work\ui-script.json`의 단계 큐를 창이 뜰 때마다 이어서 실행하고, 결과를 `D:\sbuild-spike-work\ext-log.jsonl`에 남긴다.
- `ext/ws`: `extensionKind: ["workspace"]`. 컨테이너 안에서 `process.platform`, `os.hostname()`을 돌려주고 메모리 값을 받는다.

격리 프로필로 실행한다(사용자 기본 프로필을 건드리지 않음):

```powershell
cursor --user-data-dir D:\sbuild-spike-profiles\cursor-ud --extensions-dir D:\sbuild-spike-profiles\cursor-ext --install-extension D:\sbuild-spike-work\sbuild-spike-ui.vsix
code   --user-data-dir D:\sbuild-spike-profiles\code-ud   --extensions-dir D:\sbuild-spike-profiles\code-ext   --install-extension D:\sbuild-spike-work\sbuild-spike-ui.vsix
```

작업 공간 확장을 컨테이너에 설치하는 방법은 에디터마다 다르다.

- Cursor: UI 확장이 연결 창에서 `workbench.extensions.installExtension`에 VSIX `Uri.file`을 넘긴다.
- VS Code: 같은 명령이 끝나지 않으므로 컨테이너 안의 VS Code 서버 CLI로 VSIX를 설치한 뒤 창을 다시 연다.

에디터 실행 시 주의할 점:

- 로그인한 Cursor는 `--folder-uri`를 무시하고 Agents 창을 연다. `--classic`을 붙인다.
- 에이전트 셸에서 띄운 에디터는 셸 작업이 끝나면 같이 죽는다. `Invoke-CimMethod Win32_Process Create`로 띄운다.
- Cursor에 확장을 설치할 때는 `Cursor.exe`가 아니라 `resources\app\bin\cursor.cmd --install-extension`을 쓴다(`Cursor.exe`는 GUI를 띄우고 멈춘다).

## 4. 평문 누출 검사

표식(내용용 하나, 파일 이름용 하나)은 실행할 때마다 무작위로 만들고, 저장소와 보고서에 적지 않는다.

1. 표식을 넣은 Go 예시를 표준입력 tar로 컨테이너에 넣는다.
2. 작업 공간 설정 파일 `.vscode/settings.json`도 함께 넣는다. 비교할 두 구성:
   - 원래 설계: `files.hotExit: "off"`, `workbench.localHistory.enabled: false`
   - 자동 저장: 위 두 값 + `files.autoSave: "afterDelay"`, `files.autoSaveDelay: 1000`
3. UI 확장 큐로 다음을 실행한다. 열기 → 편집 → 저장 → 전역 검색 → 빠른 열기 → 저장하지 않은 편집.
4. Cursor라면 AI 채팅에서 그 파일을 질문한다.
5. 스파이크 인스턴스만 강제 종료하고 컨테이너를 중지한다.
6. 검색한다.
   - 호스트: `rg -uuu -a -l -F`로 UTF-8과 UTF-16LE 표식을 찾는다. 대상은 `%APPDATA%`, `%LOCALAPPDATA%`, `~\.cursor`, `~\.vscode`, `~\.vscode-shared`, 스파이크 프로필이다. 파일 이름 표식은 이름 검색으로 따로 찾는다.
   - 볼륨: `docker run --rm -v <vol>:/v alpine sh -c 'grep -rlF -f /p /v; find /v -name "*<이름 표식>*"'`
   - 컨테이너: `docker diff <c>`
   - Cursor `snapshots\...\*.pack`은 압축된 Git 팩이다. 임시 bare 저장소에 넣고 `git cat-file --batch-all-objects --batch`로 풀어서 검색한다.
7. 표식이 든 SQLite 행은 테이블과 키 이름만 출력해 확인한다(값은 출력하지 않는다).

## 5. 성능

```powershell
node gen-files.mjs D:\sbuild-spike-work\big 3000
pnpm --filter @sbuild/crypto build
node bench-decrypt.mjs D:\sbuild-spike-work\big 5
```

매 회 새 컨테이너에서 측정한다. 서버 실행 파일과 확장은 이름 있는 볼륨에서 가져온다.

```powershell
docker run -d --rm --name sbuild-spike-go --label sbuild.spike=1 --read-only `
  --tmpfs /workspace:exec,size=1g --tmpfs /root:exec,size=1g --tmpfs /tmp:exec,size=512m `
  -v sbuild-spike-cursor-bin:/root/.cursor-server/bin -v sbuild-spike-cursor-ext:/root/.cursor-server/extensions `
  sbuild-spike-go:1
```

VS Code는 `/root/.vscode-server/bin`, `/root/.vscode-server/extensions`에 `sbuild-spike-code-*` 볼륨을 붙인다.

잴 시간:

- tar 복사 시간
- 창을 여는 명령부터 UI 확장 활성화까지
- 창을 여는 명령부터, 확장이 오류 줄을 넣은 뒤 첫 진단까지
