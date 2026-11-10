# 호스트에 평문이 남을 수 있는 위치

설계 9장이 수용한 예외의 실측 위치다. 원 측정은 [스파이크 보고서](../superpowers/spikes/2026-10-28-m2-editor-spike.md)의 "수용 예외 위치 목록"이다. 검색 도구는 개발 빌드 하네스의 `secretScan`(`packages/ext-ui/src/dev-scan.ts`)이다. 표식 문자열은 도구에 들어 있지 않고, 측정할 때 값을 넘긴다.

11장 9번의 재실측은 M2-B4 최종 실측([보고서](../superpowers/reports/2026-11-10-m2b4-e2e.md)의 F5·F8)이다. 새로 수용할 위치는 나오지 않았다. 판정 전이던 후보는 아래 "M2-B4 판정"에 있다.

## 수용된 위치

| 위치 (Windows 기본 설치) | 들어가는 평문 | 만든 주체 | 근거 (설계 9장) |
|---|---|---|---|
| `%APPDATA%\Cursor\User\globalStorage\state.vscdb`, `state.vscdb-wal` — `cursorDiskKV`의 `agentKv:blob:*`, `composerData:*`, `composerConvHeaders:*`, `bubbleId:*`, 테이블 `composerHeaders` | AI가 읽은 파일 내용, 파일 이름 | Cursor AI 채팅 | AI 채팅 |
| `%APPDATA%\Cursor\User\workspaceStorage\<hash>\state.vscdb`, `-wal` — `history.entries`, `workbench.explorer.treeViewState`, `memento/workbench.parts.editor`, `memento/workbench.editors.files.textFileEditor`, `memento/workbench.view.search`, `workbench.search.history` | 파일 이름, 검색어 | Cursor 자체 | 에디터 자체 기록 |
| `%APPDATA%\Cursor\logs\<세션>\window<N>\exthost\anysphere.cursor-always-local\Filesync.log` | 파일 이름 | Cursor 파일 동기화(색인) | 코드베이스 색인 |
| `%APPDATA%\Code\User\workspaceStorage\<hash>\state.vscdb` | 파일 이름, 검색어. 스파이크 절차에서는 0건 | VS Code 자체 | 에디터 자체 기록 |
| Cursor 서버로의 전송(AI, 색인) | 내용, 이름 | Cursor | AI, 색인 업로드. 네트워크 내용은 실측하지 않음 |
| 내용이 있는 제목 없는 편집기를 연 채 강제 종료한 `Backups` | 그 편집기의 내용 | 에디터 hot exit | 요청자가 남은 위험으로 수용(2026-11-04). M2-B2 실측 N7c에서 Cursor 1건. `files.hotExit`는 애플리케이션 범위라 컨테이너 설정으로 끌 수 없다 |

M2-B4 F5(Cursor)에서 위 작업 공간 `state.vscdb`는 정상 종료 뒤에만 나왔다. 강제 종료 직후에는 에디터가 상태를 아직 쓰지 않아 0건이었다. VS Code는 M2-B4에서 다시 재지 못했다(메모리 부족, 보고서 "VS Code").

## 예외가 아니어서 막아야 하는 위치

`%APPDATA%\{Cursor,Code}\Backups\<hash>\vscode-remote\-<id>`의 hot exit 백업. 저장한 파일의 편집은 자동 저장으로 막는다. 확장은 사용자가 자동 저장을 끄거나 지연을 늘리면 경고한다. 제목 없는 편집기는 위 표의 수용된 남은 위험이다.

## M2-B4 판정

M2-B1 실측 M8에서 평문 경로가 보였던 후보와, M2-B2에서 본 컨테이너 안 연결이다. M2-B4 F5의 절차로 다시 봤다. 절차는 열기, 편집, 저장, 전역 검색, 빠른 열기, 강제 종료와 정상 종료다.

| 후보 | M2-B4 결과 | 판정 |
|---|---|---|
| Cursor 프로필의 `renderer.log` | 프로필 전체 검색에서 canary 0건 | 이 절차에서는 평문이 남지 않았다. 에디터 로그에 평문 경로가 남는 경우가 다시 보이면 9장의 "에디터 자체가 호스트에 남기는 기록"(수용된 예외)으로 본다. **[설계자 판단]** |
| Cursor 프로필의 `cursor-sentry-events.log` | 같은 검색에서 0건 | 이 절차에서는 평문이 남지 않았다. 이 기록은 오류 보고로 서버에 보내질 수 있다(전송은 측정하지 않음). 그래서 평문 경로가 다시 보이면 수용 여부를 요청자에게 묻는다 |
| 창 제목의 평문 파일 이름 | 화면에 보인다. `%APPDATA%` 검색(최근 항목·점프 목록 포함)에서 0건 | 화면 표시다(9장의 "에디터 화면"). 호스트에 남는 위치가 아니다 |
| Cursor 컨테이너 안의 git 바깥 연결(M2-B2 관찰) | 편집 중 컨테이너의 `git` 프로세스 0 | M2-B2에서는 사용자 홈 `~\.cursor`의 플러그인 설정에서 온 것으로 보이는 `git fetch`가 있었다. 사용자 플러그인과 MCP는 격리 프로필도 읽고 컨테이너 안에서 돌 수 있다. 9장의 "다른 확장"(수용된 예외)에 든다. 운영자는 팀의 Cursor 플러그인 설정을 관리한다 |

## 검색이 빠뜨리는 곳

스파이크와 하네스가 같이 적용한다.

- 압축 파일(zip, gz 등) 안은 검색하지 않는다.
- LevelDB `.ldb`(snappy)와 Chromium 디스크 캐시의 압축된 항목은 풀지 않는다.
- Docker 가상 머신 디스크(`*.vhdx`)는 검색하지 않는다. 이름 있는 볼륨은 따로 검색한다.
- 빠른 모드(수정 시각 기준)는 측정 시작 2분 전 뒤에 바뀐 파일만 읽는다. M2-B4에서 `%APPDATA%`와 `%LOCALAPPDATA%`는 빠른 모드로 읽었다. 격리 프로필, `Backups` 사본, `~\.cursor`는 전체를 읽었다.
- 에디터가 상태 DB를 쓰기 전에 강제 종료하면 그 상태는 디스크에 없다. 상태 DB 위치는 정상 종료 뒤에 따로 본다(M2-B4 F5).
