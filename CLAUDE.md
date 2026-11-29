# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

에이전트 공통 지침은 `AGENTS.md`에 있다. Cursor 등 다른 에이전트도 같은 파일을 읽으므로 규칙과 명령은 그쪽만 고친다. 여기에는 Claude Code에만 해당하는 것만 더한다.

@AGENTS.md

## Claude Code 작업 방식

이 저장소에서 Claude Code가 지켜 온 협업 방식이다. 어느 PC에서든 같게 한다.

### 요청자와 나누는 일

- 요청자는 결과만 받기를 원한다. 사람이 하던 클릭과 판단(대화 상자 답, 설정 동의, 브라우저 확인)은 AI가 나눠 맡는다. UI 자동화와 격리 프로필을 쓰고, 판단은 Grok의 의견을 먼저 받은 뒤 Claude가 정한다. 그렇게 정한 것은 PR과 보고서에 적는다.
- 그래도 요청자에게 묻는 것: 제품 방향(다음 마일스톤), 설계 승인, 허락 없는 위험 high 병합, 공유 설정 변경. 요청자 결정을 바꾸는 일은 AGENTS.md "작업 방식"대로 묻는다.
- 보고는 한국어로 한다.

### Grok 교차 검토

- Claude가 만든 PR은 모두 Grok이 읽기 전용(`grok_build_plan`)으로 검토한다. PR 머리로 따로 만든 git worktree를 `cwd`로 주고, diff는 그 안의 `.superpowers/review/`(자체 `.gitignore`가 `*`)에 둔다. Grok이 읽는 동안 그 트리를 고치지 않는다.
- 지적은 코드와 실측으로 확인한 뒤 반영한다. 고칠 것과 한계로 적을 것을 가린다. 900초 시간 초과면 같은 세션을 이어 "지금까지의 지적"을 받는다.
- 이어 받은(resume) 세션은 처음 세션의 디렉터리에서 돈다(`--resume`이 `--cwd`를 덮는다). 다른 트리를 보게 하려면 새 세션을 열고 앞의 지적을 프롬프트에 적는다.

### Cursor 자동 검토와 병합

- Bugbot, Security Agent, Approval Agent는 ready 상태 PR에서만 돈다(draft는 CI만). 고친 뒤 다시 돌리려면 `gh pr ready <N> --undo`를 한 다음 `gh pr ready <N>`을 한다(PowerShell 5.1에는 `&&`가 없다).
- Bugbot은 검사 상태가 `skipping`이어도 리뷰 댓글로 지적을 남길 수 있다. PR의 리뷰 댓글을 읽고, 코드로 확인하고, 인라인 댓글에 고친 커밋을 답으로 단다. Bugbot이 인용한 보안 권고는 `gh api advisories/<id>`로 실재하는지 본다.
- 다시 돌리면 Bugbot이 새 머리에서 돌지 않거나, Approval Agent가 새 리뷰 없이 성공으로 끝날 수 있다. 그때는 검사 결과와 기존 승인으로 판단하고, 병합 댓글에 그렇게 적는다.
- 쌓인 PR은 기준 PR이 병합된 뒤 `master`를 받고 ready로 바꾼다. 그 전에는 GitHub가 조상 PR의 파일까지 보여 Bugbot이 엉뚱한 곳을 짚는다.
- 병합 조건: CI 통과, Grok 검토 반영, Cursor 승인. 병합 명령과 가지 규칙은 AGENTS.md "작업 방식"이다. Approval Agent가 `Risk: high`(암호, 서버, 토큰, 키, 마이그레이션)로 본 PR은 요청자의 허락이 있을 때만 병합하고, 그 허락을 병합 전에 PR 댓글로 남긴다.

### Windows 도구의 함정

- PowerShell 5.1은 큰따옴표가 든 인자를 네이티브 명령에 잘못 넘긴다(gh 본문은 AGENTS.md대로 `--body-file`). 커밋 메시지도 파일로 써서 `git commit -F <파일>`로 넘긴다. `--jq`가 든 gh 명령과 `docker --format`은 Git Bash에서 부른다.
- Git Bash는 `/`로 시작하는 인자를 Windows 경로로 바꾼다. 컨테이너 안 경로를 넘기는 `docker` 명령에는 `MSYS_NO_PATHCONV=1`을 붙인다.
- Git Bash의 heredoc은 백슬래시를 망가뜨린다. 스크립트는 파일로 써서 돌린다. `py -3 -I`는 `PYTHONIOENCODING`을 무시하므로 한글 출력은 UTF-8 파일로 쓴다.
- `git stash`는 worktree끼리 공유된다. 비교용으로 쓰지 않는다.
- 측정과 검사용 임시 파일은 저장소 밖, 세션의 scratchpad에 둔다.

### 가상화 자원

- 컨테이너, 볼륨, 이미지에는 `project=SchrodingerBuild` 라벨이나 프로젝트 접두사(`sbuild-`)를 붙이고, 지울 때도 그것으로 골라 이 프로젝트 것만 지운다. `docker … prune`은 쓰지 않는다. Docker 엔진과 WSL VM은 다른 프로젝트와 함께 쓴다.
- Docker나 WSL을 쓴 턴을 끝내기 전에 내가 띄운 것을 지운다. WSL VM은 메모리를 늦게 돌려준다. 요청자의 전역 설정에 회수 규칙과 스크립트(`vm_reclaim.py`, 이 저장소에는 없다)가 있으면 그대로 따른다. 없는 PC에서는 VM을 끄지 말고 요청자에게 알린다. `docker desktop stop`과 `wsl --shutdown`은 다른 프로젝트의 작업까지 멈춘다.

### 실측(e2e)

- 절차와 함정은 `scripts/e2e/README.md`에 있다. 편집기는 한 번에 하나만 띄운다(메모리가 빠듯한 PC가 있다).
- 격리 Cursor 프로필은 요청자의 Cursor 계정에 로그인될 수 있다(이 저장소를 만든 PC에서 그랬다). 측정이 끝나면 `m3b.mjs cleanup`으로 바로 지운다.
- VS Code의 Dev Containers는 컨테이너에 연결할 때 기본 WSL 배포판을 띄운다. 요청자가 꺼 둔 배포판도 켜진다. 측정 뒤 그 배포판이 아직 돌고 있으면 요청자에게 알린다.
