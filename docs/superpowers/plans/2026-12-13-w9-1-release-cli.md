# W9.1 CLI 릴리스 워크플로 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** GitHub 릴리스를 게시하면 `sbuild-ui.vsix`와 함께 묶은 CLI(`sbuild-cli-<판>.tgz`)가 그 릴리스에 올라가게 한다. CLI 묶음에서는 감시(`sbuild-guard`)의 실행 비트를 확인한 뒤 올린다. 시험 릴리스 한 번으로 두 파일이 함께 올라가는지 확인한다(완료 조건 16, 10.1 게시 조건 1).

**Architecture:**
- 새 워크플로 `.github/workflows/release-cli.yml`을 둔다. `release-vsix.yml`과 같은 트리거(`release: published`)에서 따로 돈다.
- 단계는 CI의 `cli-docker` 잡과 같은 순서다. 감시 빌드(`build:guard`), CLI 번들(`build`), `pnpm pack`, 올릴 그 tarball의 `check-cli-pack`, `gh release upload`.
- `scripts/check-cli-pack.mjs`는 tarball 경로를 받으면 직접 묶지 않고 그 파일을 검사한다. 인자가 없으면 지금처럼 동작한다.
- 워크플로의 모양은 `scripts/release-workflows.test.mjs`(`node --test`)가 고정한다. `release-vsix.yml`은 바꾸지 않는다.

**Tech Stack:** GitHub Actions, `gh release upload`, `pnpm pack`, `node --test`, YAML 파서는 저장소에 이미 있는 `yaml`(`@sbuild/ext-protocol`의 의존성). 새 의존성은 없다.

**Spec:** `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(요청자 승인 2026-12-11) 7장 W9 9.1, 3장 조건 16, 10.1(요청자 위임 2026-12-12) 게시 조건 1과 "9.1이 고칠 것". Task와 로드맵 WBS:

| Task | WBS | 무엇 |
|---|---|---|
| 1 | 9.1 | 시험, 워크플로, `check-cli-pack`의 tarball 인자, CI 줄, 문서 |
| 2 | 9.1 | 시험 릴리스, 올라간 파일 확인, 정리, 보고서, 조건 16 판정 |

이 계획 PR은 로드맵에서 지금과 맞지 않게 된 문장도 고친다(아래 "로드맵 갱신").

## 계획에서 정한 값

로드맵이 정하지 않은 것이다. Grok의 기획 의견(2026-12-13, 읽기 전용)을 받고 Claude가 정했다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 워크플로 | 새 파일 `release-cli.yml`(이름 `Release CLI`, 잡 `cli`). `release-vsix.yml`에 잡을 더하지 않는다 | 로드맵 9.1의 시험이 "두 워크플로"를 본다. 한쪽이 실패해도 다른 쪽 파일은 올라가고, 다시 돌릴 때도 따로 돈다 |
| 트리거와 권한 | `on: release: types: [published]`, `permissions: contents: write`, 잡 `cli`의 `runs-on: ubuntu-latest`, `timeout-minutes: 15` | `release-vsix.yml`과 같다. 미리보기 릴리스(pre-release)도 `published`다(10.1 "종류") |
| 단계 | ① `actions/checkout@v4` ② `actions/setup-node@v4`(22) ③ `corepack enable` ④ `corepack pnpm install --frozen-lockfile` ⑤ `actions/setup-go@v5`(`go-version-file: packages/cli/guard/go.mod`, `cache: false`) ⑥ `corepack pnpm --filter @sbuild/cli run build:guard` ⑦ `corepack pnpm --filter @sbuild/cli build` ⑧ `corepack pnpm pack --pack-destination dist`(`working-directory: packages/cli`) ⑨ `node scripts/check-cli-pack.mjs packages/cli/dist/sbuild-cli-*.tgz` ⑩ `gh release upload "${{ github.event.release.tag_name }}" packages/cli/dist/sbuild-cli-*.tgz --clobber`(`GH_TOKEN: ${{ github.token }}`) | CI `cli-docker`와 같은 빌드 순서다. `pack:cli`를 부르지 않고 단계를 펼쳐서 시험이 `build:guard`를 볼 수 있게 한다. `go.sum`이 없어 `cache: true`면 setup-go가 실패한다(PR #179). 액션 판은 저장소가 쓰는 태그 그대로다 |
| 올리는 CLI 파일 | `pnpm pack`이 만든 이름 그대로 `sbuild-cli-<@sbuild/cli 판>.tgz` | `docs/cli.md` "설치"의 `npm install -g …/sbuild-cli-<버전>.tgz`와 같은 파일이다. 태그와 판을 맞추는 검사는 9.3의 일이다(10.1 "판과 태그") |
| `check-cli-pack`의 인자 | 경로 하나를 받으면 그 tarball을 검사한다. 인자가 둘 이상이면 종료 2(`usage: check-cli-pack.mjs [tarball]`). 인자가 없으면 지금처럼 임시 폴더에 묶어 검사한다(CI `cli-docker`) | 올리는 파일 자체를 검사한다. 글롭이 두 파일에 맞으면 멈춘다 |
| 워크플로 시험의 파서 | `createRequire(new URL('../packages/ext-protocol/package.json', import.meta.url))('yaml')` | 글자 비교보다 단계 순서와 키를 정확히 본다. 루트에는 YAML 파서가 없다 |
| 시험 릴리스의 자리 | **이 저장소의 지울 미리보기 릴리스.** 태그 `release-test-<YYYYMMDD>-<n>`, 대상 `master`의 그때 머리, `--prerelease`, 제목 `release workflow test`. 확인 뒤 `gh release delete <태그> --cleanup-tag --yes`로 릴리스와 태그를 지운다 | 로드맵 10.1 게시 조건 1이 "시험 저장소나 지울 미리보기 릴리스"를 허용한다. 시험 저장소는 소스를 다른 저장소로 복사해야 하고, 지우려면 지금 토큰에 없는 `delete_repo` 권한이 든다. 이 저장소는 비공개라 시험판이 보이는 사람은 저장소 사용자뿐이다 |
| 시험 릴리스 판단 | Claude가 정한다. 요청자가 릴리스 판단을 Claude와 Grok에게 맡겼다(10.1 `[요청자 위임 2026-12-12]`). 게시와 삭제의 시각을 보고서와 그 턴의 보고에 적는다 | 첫 릴리스(9.3)는 10.1대로 요청자에게 알리고 답을 받은 뒤 게시한다. 시험판은 확인 뒤 바로 지우므로 받아 갈 사람이 없다 |
| 시험 릴리스 확인 | ① 두 워크플로 실행이 성공 ② 릴리스의 파일이 정확히 `sbuild-ui.vsix`와 `sbuild-cli-<판>.tgz` 둘 ③ 받은 tarball로 `node scripts/check-cli-pack.mjs <파일>` 통과 ④ 일회용 컨테이너(`node:22-slim`, `--label project=SchrodingerBuild`, `--ulimit core=1`, `--rm`, 받은 폴더를 `/x`에 읽기 전용으로 붙임)에서 `npm install -g /x/sbuild-cli-<판>.tgz`한 뒤 `sbuild --version`이 `@sbuild/cli`의 판을 내고(번들에 박힌 판, `packages/cli/src/main.ts`) 두 감시 바이너리의 모드가 `755` ⑤ 받은 VSIX 안에 `extension/resources/sbuild-workspace.vsix`와 `extension/resources/images/`가 있음 | 조건 16의 문장(두 파일, 작업 공간 VSIX를 따로 올리지 않음)과 `check-cli-pack` 머리 주석(실행 비트가 빠지면 Linux에서 126) |
| 브랜치 | `feat/w9-1-t<N>-<slug>`. 제목 예: `feat(scripts): W9.1 Task 1 CLI 릴리스 워크플로` | AGENTS.md "작업 방식" |

## 로드맵 갱신

이 계획 PR이 함께 고친다. 문서뿐이다.

| 곳 | 고치는 것 |
|---|---|
| 1장 Node.js 문장 | 이 문서를 쓴 때의 이야기라는 것과 M5-B1–B4가 네 언어를 더했다는 것 |
| 4장 "순서의 근거" | 필수 상태 검사를 켰다는 것(2026-12-12), 클라우드를 미룬다는 것 |
| 2장 "지금" 끝 | `**[2026-12-13 갱신]**` 문단: 필수 상태 검사를 켰다(W1 1.2). 네 언어 마일스톤(M5-B1–B4)의 실측이 끝났다(조건 4·11·12 충족). 판은 `sbuild-ui` 0.2.5, `sbuild-workspace` 0.3.23, `@sbuild/cli` 0.1.0이고 릴리스는 아직 없다. W7은 요청자 결정으로 미뤘다. 남은 것은 W8, W9다 |
| 4장 W7 줄 "요청자가 정할 것" | `[2026-12-13]` 요청자가 Railway·Supabase를 아직 도입하지 않고 로컬(온프레미스) 서버 구현을 먼저 하기로 했다 |
| 4장 W9 줄 "요청자가 정할 것" | "첫 릴리스의 시점"을 지우고 위임됐다고 적는다(10.1) |
| 7.1 끝 항목 | W7은 미룬다(10장). 9.2는 W7 없이 조건 8을 미충족으로 판정한다 |
| 9장 C# 위험 줄 | `[M5-B4 실측]` 일어나지 않았다. Cursor에서도 언어 서버, 시험, 디버그가 통과했다 |
| 10장 W7 항목 | `[2026-12-13]` 요청자 결정(위 4장과 같은 문장). 계정이 생기기 전에는 7.1을 시작하지 않는다는 문장은 그대로 둔다 |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). Task 2(시험 릴리스)도 Claude가 한다. 판단은 Grok의 의견을 먼저 받는다(CLAUDE.md).
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, PR 머리의 별도 worktree, `.superpowers/review/`).
- **요청자에게 묻는 것:** 로드맵의 [결정]이나 요청자 결정을 바꿔야 할 때. 시험 릴리스가 지워지지 않을 때(태그나 릴리스가 남으면 알린다).
- **병합:** CI 통과(필수·최신 상태 검사), Grok 검토 반영, Cursor 승인 뒤 `gh pr merge <N> --merge`. 위험 high(암호, 서버, 토큰, 키, 마이그레이션) 작업은 없다. 워크플로가 `GITHUB_TOKEN`의 `contents: write`를 쓰므로 Approval Agent가 high로 보면 요청자의 허락을 받는다.
- **순서:** 1 → 2. Task 2는 Task 1이 `master`에 병합된 뒤 그 머리에서 한다(게시 조건 1 "9.1이 병합됐다").

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 로드맵에서 옮긴 제약:

- **작업 공간 확장 VSIX를 릴리스에 따로 올리지 않는다.** 호스트에 잘못 설치하지 않게 하기 위해서다(조건 16). 그 VSIX는 `sbuild-ui.vsix` 안에만 있다.
- **올리는 CLI 묶음은 감시의 실행 비트를 확인한 그 파일이다.** `check-cli-pack`이 실패하면 올리지 않는다.
- **`release-vsix.yml`의 동작을 바꾸지 않는다.** 시험이 그 트리거와 올리는 파일만 고정한다.
- **워크플로는 비밀값을 쓰지 않는다.** `GITHUB_TOKEN`(`github.token`)만 쓴다.
- **`node --test` 시험 파일을 새로 만들면 같은 PR에서 `.github/workflows/ci.yml`의 `node --test` 줄에 더한다**(로드맵 8장).
- **루트 문서(README, CONTRIBUTING, SECURITY)는 영어 원문과 `*.ko.md`를 함께 고친다.**
- **PR 전에:** `pnpm typecheck`, `pnpm build`, `pnpm test --workspace-concurrency=1`, 새·바꾼 스크립트의 `node --test`. 숫자를 PR 본문에 적는다. Linux의 묶음 검사는 CI `cli-docker`의 숫자를 적는다(아래 Task 1 Step 5).

## Review Focus

1. **같은 태그로 다시 게시하거나 워크플로를 다시 돌림:** 사용자는 파일이 하나씩만 남기를 기대한다. 두 워크플로 모두 `--clobber`로 같은 이름을 덮는다. Task 1의 시험이 두 업로드 줄의 `--clobber`를 본다.
2. **글롭이 tarball 둘에 맞음:** 새 러너에서는 하나뿐이지만, 맞으면 사용자는 어느 파일이 올라갔는지 모른다. `check-cli-pack`이 인자 둘 이상을 거부해 업로드 전에 멈춘다. Task 1의 시험이 종료 2를 본다.
3. **실행 비트가 빠진 묶음:** 사용자는 Linux 호스트에서 빌드·실행 컨테이너가 126으로 끝나지 않기를 기대한다. Task 1의 시험이 0644 감시가 든 tarball에서 종료 1을, Task 2가 받은 파일로 설치한 모드 `755`를 본다.
4. **미리보기 릴리스:** 9.3의 첫 릴리스는 미리보기(pre-release)다. `published`에 미리보기도 들어가므로 두 워크플로가 돈다. Task 2의 시험 릴리스를 미리보기로 내서 같은 길을 잰다.
5. **시험판이 남음:** 사용자는 릴리스 목록에 시험판이 남지 않기를 기대한다. Task 2가 지운 뒤 릴리스 목록과 원격 태그에 없는 것을 확인한다.

---

### Task 1: CLI 릴리스 워크플로 (WBS 9.1)

**Files:**
- Create: `scripts/release-workflows.test.mjs`, `scripts/check-cli-pack.test.mjs`
- Create: `.github/workflows/release-cli.yml`
- Modify: `scripts/check-cli-pack.mjs`(tarball 인자, 머리 주석)
- Modify: `.github/workflows/ci.yml`(`test` 잡의 `node --test scripts/lib/ws-bump.test.mjs` 줄 끝에 두 시험 파일)
- Modify: `AGENTS.md`(CI 문단 끝의 릴리스 문장에 `release-cli.yml`)
- Modify: `README.md`·`README.ko.md`(머리의 미리보기 문단: 릴리스를 게시하면 VSIX와 CLI 묶음이 올라간다. "에디터 확장과 CLI 설치": 릴리스가 있으면 그 두 파일을 받아 설치할 수 있다)
- Modify: `docs/cli.md` "설치"(릴리스의 `sbuild-cli-<버전>.tgz`로 `npm install -g`), `docs/extension.md`(21행 근처와 556행 근처의 릴리스 문장에 CLI 묶음이 같은 릴리스에 올라간다는 것)

**Interfaces:**
- Consumes: 없음.
- Produces:
  - 워크플로 `Release CLI`(잡 `cli`). 릴리스 파일 `sbuild-cli-<판>.tgz`.
  - `node scripts/check-cli-pack.mjs [tarball]`: 0 통과, 1 실행 비트 없음·파일 없음, 2 인자 둘 이상.
  - Task 2가 두 워크플로와 위 명령을 쓴다.

- [ ] **Step 1: 실패하는 시험을 쓴다.**
  - `scripts/release-workflows.test.mjs`(`node:test`, `node:assert/strict`). 두 파일을 읽어 `yaml`로 푼다(없으면 읽기에서 실패한다).
    - `both release workflows run on published releases only`: 두 파일의 `on`이 `{ release: { types: ['published'] } }`와 같다.
    - `the CLI workflow can write release assets`: `release-cli.yml`의 `name`이 `Release CLI`(Task 2가 이 이름으로 실행을 찾는다), `permissions`가 `{ contents: 'write' }`, 잡이 `cli` 하나이고 그 `runs-on`이 `ubuntu-latest`, `timeout-minutes`가 30 이하의 수.
    - `the CLI job builds the guard, packs, checks the tarball it uploads, then uploads it`: `cli` 잡의 단계에서 다음이 이 순서로 있다(인덱스가 커진다): `uses`가 `actions/setup-go@`로 시작하고 `with`가 `{ 'go-version-file': 'packages/cli/guard/go.mod', cache: false }` → `run`에 `--filter @sbuild/cli run build:guard` → `run`에 `--filter @sbuild/cli build` → `working-directory: packages/cli`이고 `run`에 `pnpm pack --pack-destination dist` → `run`이 `node scripts/check-cli-pack.mjs packages/cli/dist/sbuild-cli-*.tgz` → `run`이 `gh release upload "${{ github.event.release.tag_name }}" packages/cli/dist/sbuild-cli-*.tgz --clobber`이고 `env.GH_TOKEN`이 `${{ github.token }}`.
    - `the only VSIX on a release is sbuild-ui.vsix`: 두 파일의 모든 단계에서 `gh release upload`가 든 `run`을 모은다. 올리는 경로는 셸 낱말로 나눈 것이다: 큰따옴표로 묶은 태그 인자(`"${{ github.event.release.tag_name }}"`, 안에 빈칸이 있다)를 한 낱말로 먼저 떼고, 나머지를 빈칸으로 나눠 `--`로 시작하는 것을 뺀다. 그 경로가 모두 합쳐 `packages/ext-ui/dist/sbuild-ui.vsix`와 `packages/cli/dist/sbuild-cli-*.tgz` 둘이다. 어느 줄에도 `sbuild-workspace`가 없다. 두 줄 모두 `--clobber`가 있다.
  - `scripts/check-cli-pack.test.mjs`: 시험 안에서 ustar tarball을 만든다(512바이트 머리말: 이름, 8진 모드, 크기, 형식 `0`, `ustar`, 체크섬. 내용은 512바이트 단위로 채운다. `tarModes`가 그만큼씩 건너뛰기 때문이다. 끝에 빈 블록 둘. `gzipSync`). 임시 폴더에 쓰고 `spawnSync(process.execPath, ['scripts/check-cli-pack.mjs', file])`.
    - `a tarball with executable guards passes`: `package/dist/sbuild.mjs`, `package/dist/guard/sbuild-guard-linux-amd64`, `package/dist/guard/sbuild-guard-linux-arm64` 모두 `0o755` → 종료 0, 출력에 `ok  ` 줄 셋.
    - `a guard without the execute bit fails`: arm64만 `0o644` → 종료 1, 출력에 `FAIL package/dist/guard/sbuild-guard-linux-arm64 0644`.
    - `a missing guard fails`: arm64 없음 → 종료 1, `missing`.
    - `two tarball arguments are refused`: 인자 둘 → 종료 2.

- [ ] **Step 2: 돌려 실패를 본다.** Run: `node --test scripts/release-workflows.test.mjs scripts/check-cli-pack.test.mjs`. Expected: FAIL(`release-cli.yml`이 없다. 인자를 준 `check-cli-pack`이 그 파일 대신 직접 묶는다).

- [ ] **Step 3: 워크플로와 스크립트를 만든다.** "계획에서 정한 값"의 단계 그대로 `release-cli.yml`을 쓴다. 머리 주석 두세 줄: 무엇을 올리는지, `check-cli-pack`이 실패하면 올리지 않는다는 것, 작업 공간 VSIX는 올리지 않는다는 것. `check-cli-pack.mjs`는 인자 처리와 머리 주석만 바꾼다(검사 논리 `tarModes`와 `EXECUTABLE`은 그대로).

- [ ] **Step 4: 돌려 통과를 본다.** Step 2의 명령 → PASS. `ci.yml`의 `node --test` 줄에 두 파일을 더한다.

- [ ] **Step 5: Linux 검사는 CI에 맡긴다.** 실제 감시와 CLI를 묶어 실행 비트를 보는 것은 CI `cli-docker` 잡이 같은 빌드 순서(⑥ `build:guard`, ⑦ `build`, 인자 없는 `check-cli-pack`)로 이미 한다. 인자를 준 모드는 Step 1의 시험이 본다. Windows의 `pnpm pack`은 모드를 다르게 적을 수 있어 로컬에서 재지 않는다(`check-cli-pack` 머리 주석). 워크플로 파일 자체의 첫 실행은 Task 2의 시험 릴리스다. Expected: PR의 `cli-docker`가 통과한다.

- [ ] **Step 6: 문서를 고치고 전체 검사를 돌린다.** Files의 문서. Run: `pnpm typecheck && pnpm build && pnpm test --workspace-concurrency=1`, `node --test scripts/release-workflows.test.mjs scripts/check-cli-pack.test.mjs`. Expected: 모두 통과.

- [ ] **Step 7: 커밋하고 PR을 연다.** `feat(scripts): W9.1 Task 1 CLI 릴리스 워크플로`. PR 본문에 워크플로가 시험 릴리스 전에는 한 번도 돌지 않았다는 것과 Task 2에서 잰다는 것을 적는다.

---

### Task 2: 시험 릴리스와 보고서 (WBS 9.1)

**Files:**
- Create: `docs/superpowers/reports/<측정일>-w9-1-release-test.md`
- Modify: `docs/superpowers/specs/2026-12-11-phase1-completion-roadmap-design.md`(3장 조건 16의 판정·근거, 10.1 게시 조건 1 뒤 `[W9.1 실측]` 한 줄)

**Interfaces:**
- Consumes: Task 1의 두 워크플로, `node scripts/check-cli-pack.mjs <tarball>`.
- Produces: 보고서. 조건 16과 10.1 게시 조건 1의 근거.

- [ ] **Step 1: 시험 릴리스를 게시한다.** `master`를 받는다. `gh release create release-test-<YYYYMMDD>-<n> --target master --prerelease --title "release workflow test" --notes-file <scratchpad 파일>`(본문: 워크플로 시험용이며 확인 뒤 지운다). 게시 시각과 대상 커밋을 적는다.

- [ ] **Step 2: 두 워크플로를 기다린다.** `gh run list --event release --json workflowName,headSha,conclusion,databaseId`로 `Release VSIX`와 `Release CLI`가 그 커밋에서 끝날 때까지(백그라운드 대기, 각 15분 상한). Expected: 둘 다 `success`. 실패하면 로그의 단계 이름과 종료 코드만 적고, 릴리스를 지운 뒤 고치는 PR을 연다.

- [ ] **Step 3: 올라간 파일을 확인한다.** "계획에서 정한 값"의 "시험 릴리스 확인" ②–⑤. 받은 파일은 scratchpad에 둔다. 결과에는 참·거짓, 개수, 크기, 판, 종료 코드만 남긴다.

- [ ] **Step 4: 지운다.** `gh release delete <태그> --cleanup-tag --yes`. Expected: `gh release list`에 없고, `git ls-remote --tags origin <태그>`가 비어 있다. 받은 파일과 일회용 컨테이너를 지운다.

- [ ] **Step 5: 보고서와 로드맵을 쓰고 PR을 연다.** 보고서: 요약, 조건(대상 커밋, 판 셋, 게시·삭제 시각), 워크플로별 결과와 걸린 시간, 확인 ②–⑤, 정리. 로드맵 3장 조건 16을 "충족"으로 바꾸고 근거에 보고서를 단다. 10.1 게시 조건 1에 `[W9.1 실측]`. `docs(report): W9.1 Task 2 시험 릴리스`. 문서만 바뀌므로 검사는 CI 숫자를 적는다.
