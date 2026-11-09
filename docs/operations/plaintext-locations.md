# 호스트에 평문이 남을 수 있는 위치

설계 9장이 수용한 예외의 실측 위치다. 원 측정은 [스파이크 보고서](../superpowers/spikes/2026-10-28-m2-editor-spike.md)의 "수용 예외 위치 목록"이다. 검색 도구는 개발 빌드 하네스의 `secretScan`(`packages/ext-ui/src/dev-scan.ts`)이다. 표식 문자열은 도구에 들어 있지 않고, 측정할 때 값을 넘긴다.

11장 9번의 전체 재실측은 아직이다. 아래 "판정 전"은 수용 예외로 넣지 않았다.

## 수용된 위치

| 위치 (Windows 기본 설치) | 들어가는 평문 | 만든 주체 | 근거 (설계 9장) |
|---|---|---|---|
| `%APPDATA%\Cursor\User\globalStorage\state.vscdb`, `state.vscdb-wal` — `cursorDiskKV`의 `agentKv:blob:*`, `composerData:*`, `composerConvHeaders:*`, `bubbleId:*`, 테이블 `composerHeaders` | AI가 읽은 파일 내용, 파일 이름 | Cursor AI 채팅 | AI 채팅 |
| `%APPDATA%\Cursor\User\workspaceStorage\<hash>\state.vscdb`, `-wal` — `history.entries`, `workbench.explorer.treeViewState`, `memento/workbench.parts.editor`, `memento/workbench.editors.files.textFileEditor`, `memento/workbench.view.search`, `workbench.search.history` | 파일 이름, 검색어 | Cursor 자체 | 에디터 자체 기록 |
| `%APPDATA%\Cursor\logs\<세션>\window<N>\exthost\anysphere.cursor-always-local\Filesync.log` | 파일 이름 | Cursor 파일 동기화(색인) | 코드베이스 색인 |
| `%APPDATA%\Code\User\workspaceStorage\<hash>\state.vscdb` | 파일 이름, 검색어. 스파이크 절차에서는 0건 | VS Code 자체 | 에디터 자체 기록 |
| Cursor 서버로의 전송(AI, 색인) | 내용, 이름 | Cursor | AI, 색인 업로드. 네트워크 내용은 실측하지 않음 |
| 내용이 있는 제목 없는 편집기를 연 채 강제 종료한 `Backups` | 그 편집기의 내용 | 에디터 hot exit | 요청자가 남은 위험으로 수용(2026-11-04). M2-B2 실측 N7c에서 Cursor 1건. `files.hotExit`는 애플리케이션 범위라 컨테이너 설정으로 끌 수 없다 |

## 예외가 아니어서 막아야 하는 위치

`%APPDATA%\{Cursor,Code}\Backups\<hash>\vscode-remote\-<id>`의 hot exit 백업. 저장한 파일의 편집은 자동 저장으로 막는다. 확장은 사용자가 자동 저장을 끄거나 지연을 늘리면 경고한다. 제목 없는 편집기는 위 표의 수용된 남은 위험이다.

## 판정 전

M2-B1 실측 M8에서 비밀값은 아니었고, 11장 9번에서 수용 예외인지 다시 볼 후보다. 아직 판정하지 않았다.

- Cursor 격리 프로필의 `renderer.log`
- Cursor 격리 프로필의 `cursor-sentry-events.log`
- 창 제목에 보이는 평문 파일 이름

## 검색이 빠뜨리는 곳

스파이크와 하네스가 같이 적용한다.

- 압축 파일(zip, gz 등) 안은 검색하지 않는다.
- LevelDB `.ldb`(snappy)와 Chromium 디스크 캐시의 압축된 항목은 풀지 않는다.
- Docker 가상 머신 디스크(`*.vhdx`)는 검색하지 않는다. 이름 있는 볼륨은 따로 검색한다.
