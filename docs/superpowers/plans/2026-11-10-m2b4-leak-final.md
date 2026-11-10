# M2-B4 누출 전체 재실측·최종 실측·M2 완료 판정 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 설계 11장의 남은 완료 조건을 최종 구현으로 실측하고 M2 완료를 판정한다.
- 9번: 10장 4번의 평문 누출 실측을 다시 하고, 발견 위치를 수용 예외 목록과 대조한다. "판정 전" 후보 셋(`renderer.log`, `cursor-sentry-events.log`, 창 제목)과 Cursor 컨테이너 안 git 바깥 연결(B2 보고서 "관찰")을 판정한다.
- 13번: 온프레미스 compose에서 편집 세션 흐름을 최종 빌드로 실측하고, 스위트·타입 검사·빌드가 통과한다.
- 5·8·10·12번 중 B3 뒤 바뀐 코드가 지나는 경우(세션 종료 세 경우, 강제 종료, 비밀값 검사, VS Code 1·2·5번)를 다시 잰다.

**Architecture:**
- **누출 검사 도구(개발 빌드 하네스의 `secretScan`).** 스파이크의 검색 스크립트가 하던 일을 이 도구로 옮긴다(스파이크 "M2-B 결정 사항"의 누출 검사 도구). 지금 도구는 내용만 세고 위치를 남기지 않는다. 파일 이름 검색, 수정 시각 기준(빠른 모드), 큰 파일·확장자·폴더 제외, 적중 위치(canary 이름을 가린 상대 경로)를 더한다.
- **10장 4번 절차 단계.** 하네스에 canary 파일 열기, 전역 검색, 빠른 열기, 상태 표시줄 읽기, 알림 대기를 더한다. 값은 하네스 메모리와 `SecretStorage`에만 있고 큐·로그에는 없다.
- **강제 종료 뒤 검색.** 에디터를 죽인 뒤 `Backups`를 사본으로 떠 두고, 같은 격리 프로필로 다시 띄운 창에서 `secretScan`을 돌린다(B2 N7·N11과 같은 방법). 컨테이너 쪽(`docker diff`, `docker inspect`)은 죽이기 전에 잰다.
- **작업 공간 확장의 개발 코드.** `dev-layer2.ts`(Linux 에이전트 2층용)가 기본 번들에 들어 있다. `sbuild-ui`와 같이 빌드 플래그로 기본 빌드에서 빼고, 기본 번들에 개발 훅이 없는지 스크립트로 검사한다. 번들이 바뀌므로 `sbuild-workspace`를 0.3.1로 올린다. 컨테이너 캐시 볼륨의 0.3.0을 최종 실측이 쓰지 않게 하는 효과도 있다.

**Tech Stack:**
- 기존: Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, pnpm 작업 공간, esbuild, `@vscode/vsce`
- 새 런타임 의존성: 없다.

**Spec:**
- 설계: `docs/superpowers/specs/2026-10-28-m2-editor-core-design.md`(이하 "설계") 9·10·11장
- 스파이크: `docs/superpowers/spikes/2026-10-28-m2-editor-spike.md` 4번(방법, 검색 위치, 한계)
- 수용 예외 위치: `docs/operations/plaintext-locations.md`
- 앞 측정: B1·B2·B3 보고서(`docs/superpowers/reports/`), B3 계획의 "M2-B4 예고"

## 범위

- 이미 끝난 M2-B4 항목(#50): VSIX 릴리스 CI, Linux 시험의 CI 실행, 수용 예외 위치 운영 문서, 오프라인 미러 운영 문서, `imageConfigs` 판단(쓰지 않음), 서버 import 순환.
- 이 계획: 누출 검사 도구 보강(Task 1), 10장 4번 절차 단계(Task 2), 작업 공간 확장의 개발 코드 분리(Task 3), 최종 실측(Task 4), 문서와 M2 완료 판정(Task 5).
- 범위 밖: M3(빌드 토큰 복호화, #52), CLI, CI에 `pnpm build` 추가.

## Global Constraints

B1·B2·B3 계획의 Global Constraints는 모두 그대로다. 특히:
- 비밀값(편집 세션 토큰, DEK, 이름용 키, 비밀번호, OTP 비밀)은 로그·출력 채널·알림·`globalState`·감사 기록 상세·보고서에 넣지 않는다.
- 평문 파일 이름과 내용은 호스트 디스크, UI 확장의 로그·알림·상태에 넣지 않는다.
- 하네스는 개발 빌드(`package:dev`)에만 있다.

B4에서 더하는 제약:
- **canary 값(이름·내용)은 큐, JSONL 로그, 보고서, 커밋에 쓰지 않는다.** 보고서는 NAME-CANARY·CONTENT-CANARY로만 부른다. 하네스가 만들어 `SecretStorage`에 둔 값만 쓴다.
- **적중 위치는 대상 루트 기준 상대 경로로만 남긴다.** 경로 안의 canary 이름은 `<canary>`로 가린다. 대상의 절대 경로, 명령, 값은 남기지 않는다(지금 규칙 그대로).
- **사용자 폴더(`%APPDATA%`, `%LOCALAPPDATA%`, `~\.cursor` 등)는 읽기만 한다.** 지우는 것은 측정이 만든 것뿐이다(측정 프로젝트 ID 아래의 데이터 폴더, `%TEMP%\sbuild-e2e`).
- **강제 종료는 격리 인스턴스만 한다.** 명령줄에 격리 `--user-data-dir`가 든 에디터 프로세스 트리만 대상이다(e2e README "알려진 제약").
- **`sbuild-workspace` 0.3.0 → 0.3.1.** 명령 형식은 그대로이고 번들만 바뀐다(Task 3).

## Review Focus

1. **이름에만 canary가 든 파일.** 내용에는 없고 이름에만 NAME-CANARY가 있는 파일·폴더도 적중으로 센다. → Task 1 시험
2. **큰 루트와 잠긴 파일.** `%LOCALAPPDATA%`에는 수 GB의 `*.vhdx`와 사용 중인 파일이 있다. 건너뛰거나 `unreadable`로 세고 검색은 끝까지 간다. → Task 1 시험
3. **위치가 canary를 흘리거나 로그에서 사라짐.** canary 이름이 든 경로를 그대로 남기면 로그가 오염된다. 반대로 로그 정제기(`dev-log.ts`의 `SAFE_STRING`)는 `/`·`<`·`>`·공백·한글이 든 문자열을 `[redacted]`로 바꾸므로, 그대로 두면 위치가 보고서에 오지 못한다. 가린 상대 경로만, 정해진 문자로만 남긴다. → Task 1 시험
4. **빠른 모드가 새 파일을 놓침.** 수정 시각이 오래된 폴더 안의 새 파일도 검색한다(폴더 시각으로 건너뛰지 않는다). → Task 1 시험
5. **기본 번들에 개발 훅이 남음.** 기본 빌드의 두 번들에 하네스·2층 명령이 없어야 하고, 개발 빌드에는 있어야 검사가 의미가 있다. → Task 3 검사

## PR 규칙

- 계획 PR(`docs/m2b4-plan`)을 먼저 병합한다. 작업마다 `origin/master` 최신에서 `feat/m2b4-t<N>-<slug>` 브랜치를 만들고, 첫 커밋을 push해 draft PR을 연다(`AGENTS.md` "병렬 작업"). 브랜치는 지우지 않는다.
- 실행 순서: 1 → 2 → 4 → 5. Task 3은 1·2와 파일이 겹치지 않아 그 사이에 따로 해도 된다. Task 4는 Task 1–3이 병합된 `master`로 잰다.
- 병합 조건: 아래가 모두 통과하고, 리뷰(서브에이전트 또는 Grok 읽기 전용 검토) 지적을 코드로 확인해 반영했다.
  - `pnpm typecheck`, `pnpm build`
  - 서버: `pnpm --filter @sbuild/server exec vitest run --maxWorkers=4 --exclude test/lockout.test.ts`와 `test/lockout.test.ts` 따로(서버를 바꾼 PR만)
  - 바꾼 패키지마다 `pnpm --filter <pkg> exec vitest run`. 작업 공간 확장을 바꾼 PR은 `node scripts/test-linux.mjs`도.
  - Task 3부터: `pnpm --filter sbuild-ui package` 뒤 `node scripts/check-dev-hooks.mjs`
- 병합은 `gh pr merge N --merge`. PR 본문과 댓글은 `--body-file`로 쓴다.

## File Structure

```
packages/ext-ui/
  src/dev-scan.ts        (변경) scanPath 옵션: 수정 시각, 확장자·크기·폴더 제외, 이름 검색, 적중 위치
  src/dev-log.ts         (변경) 적중 위치의 상대 경로(`path` 키)만 정해진 문자로 통과
  src/dev-queue.ts       (변경) 검색 대상 옵션, 새 단계·조건 파서
  src/dev-harness.ts     (변경) 옵션 연결, 새 단계 실행
  test/dev-scan.test.ts  (변경)
  test/dev-log.test.ts   (변경)
  test/dev-queue.test.ts (변경)
packages/ext-workspace/
  esbuild.mjs            (변경) --dev 플래그
  src/extension.ts       (변경) 2층 명령을 개발 빌드에서만 등록, __SBUILD_DEV__ 선언
  package.json           (변경) build:dev, 버전 0.3.1
scripts/
  check-dev-hooks.mjs    (새) 기본 번들의 개발 훅 검사
  e2e/agent-layer2.mjs   (변경) 작업 공간 확장을 build:dev로
  e2e/README.md          (변경) 새 옵션·단계, 검사 스크립트
.github/workflows/release-vsix.yml (변경) package 뒤 check-dev-hooks
AGENTS.md                (변경) VSIX 항목의 수동 검사를 스크립트로
docs/superpowers/reports/2026-11-XX-m2b4-e2e.md     (새) 최종 실측
docs/superpowers/reports/2026-11-XX-m2-completion.md (새) M2 완료 판정
docs/operations/plaintext-locations.md (변경) 판정 결과
설계, docs/extension.md, README.md / README.ko.md (변경)
```

---

## Task 1: 누출 검사 도구 보강 (`dev-scan.ts`)

**Files:**
- Modify: `packages/ext-ui/src/dev-scan.ts`, `packages/ext-ui/src/dev-queue.ts`, `packages/ext-ui/src/dev-harness.ts`, `packages/ext-ui/src/dev-log.ts`
- Test: `packages/ext-ui/test/dev-scan.test.ts`, `packages/ext-ui/test/dev-queue.test.ts`, `packages/ext-ui/test/dev-log.test.ts`
- Modify: `scripts/e2e/README.md`("`secretScan`" 절)

**Interfaces:**
- Produces:

```ts
// dev-scan.ts
export interface NameNeedle { category: NeedleCategory; text: string } // 이름 검색용 문자열(대소문자 무시)
export interface ScanPathOptions {
  modifiedSinceMs?: number;          // 이보다 먼저 수정된 파일은 읽지 않는다(폴더는 늘 걷는다)
  skipExtensions?: readonly string[]; // 소문자, 점 포함(예: '.vhdx')
  maxFileBytes?: number;             // 이보다 큰 파일은 읽지 않는다
  skipDirs?: readonly string[];      // 루트 기준 '/' 상대 경로. 그 폴더와 아래를 걷지 않는다
  names?: readonly NameNeedle[];     // 파일·폴더 이름에서 찾는다. 적중은 그 범주로 센다
  maxLocations?: number;             // 있으면 적중 위치를 이만큼까지 남긴다
}
export interface HitLocation { path: string; hits: Hits; name: boolean }
// path: '/' 상대 경로. names의 text는 '<category>'로 가리고, [A-Za-z0-9._ ()@+-] 밖의 글자는 한 글자씩 '?'로 바꾼다
export interface TargetResult { /* 기존 필드 */ skipped?: number; locations?: HitLocation[]; locationsTruncated?: boolean }
export async function scanPath(root: string, needles: readonly Needle[], opts?: ScanPathOptions): Promise<TargetResult>;
```

```ts
// dev-queue.ts: path·profile 대상에 선택 필드
type PathScanOptions = { modifiedSinceMs?: number; skipExtensions?: string[]; maxFileBytes?: number; skipDirs?: string[]; locations?: true };
// { kind: 'path'; label; path; options?: PathScanOptions } | { kind: 'profile'; label; dir; options?: PathScanOptions }
```

- 하네스: `values`에 `canary`가 있으면 `names`에 canary 이름(범주 `canary`)을 넣는다. `options.locations`면 `maxLocations: 50`.
- `dev-log.ts`: 키가 `path`인 문자열은 `SAFE_STRING` 대신 상대 경로 규칙으로 본다. 조각이 `[A-Za-z0-9._ ()@+-]+` 또는 `<[a-zA-Z]+>`이고 `/`로 이어지며 240자 이하일 때만 통과한다. 드라이브 문자(`C:`), 역슬래시, `..` 조각, 맨 앞 `/`는 지운다(`[redacted]`).

- [ ] **Step 1: 실패하는 시험을 쓴다** (`dev-scan.test.ts`, 임시 폴더에 파일을 만들어 검사)
  - `modifiedSinceMs skips older files but walks old folders`: 오래된 폴더(`utimes`로 과거) 안의 새 파일은 적중 1, 같은 폴더의 오래된 파일(canary 내용)은 0. `skipped`는 1.
  - `skipExtensions and maxFileBytes skip files`: `a.vhdx`(canary 내용)와 크기 상한을 넘는 파일은 적중 0, `skipped` 2.
  - `skipDirs is not walked`: `cache/x.txt`(canary 내용), `skipDirs: ['cache']` → 적중 0.
  - `names count a name-only hit`: 내용 없는 `pre<canary>post.txt` → `hits.canary === 1`, `locations[0]`이 `{ path: 'pre<canary>post.txt', name: true }`. 경로에 canary 원문이 없다.
  - `locations report content hits with redacted paths and a cap`: 세 파일에 내용 적중, `maxLocations: 2` → 위치 2개, `locationsTruncated: true`. `a/b.txt`의 `path`는 `'a/b.txt'`(구분자 `/`).
  - `an unreadable file is counted and the walk continues`: 읽을 수 없는 항목(시험에서 만든 깨진 링크나 권한 없는 파일, 플랫폼에 맞게) 뒤의 파일도 검색한다.
  - `dev-log.test.ts`: `formatLogLine`이 `{ path: 'Cursor/logs/<canary>.log' }`는 그대로 두고, `C:/Users/x`, `a\b`, `../x`, `/abs`는 `[redacted]`로 바꾼다. 다른 키의 경로 모양 문자열은 지금처럼 지운다.
  - `dev-queue.test.ts`: `options`의 각 필드 형식 검사(음수·비정수 거부, `skipDirs`는 안전한 상대 경로만, 알 수 없는 필드 거부), `command`·`git` 대상에 `options`가 있으면 거부.
- [ ] **Step 2: 시험이 실패하는지 본다**
  Run: `pnpm --filter sbuild-ui exec vitest run test/dev-scan.test.ts test/dev-queue.test.ts test/dev-log.test.ts`
  Expected: 새 시험 FAIL
- [ ] **Step 3: `scanPath`에 `ScanPathOptions`를 구현하고, 큐 파서와 하네스 연결을 더한다**
  - 이름 비교는 `name.toLowerCase().includes(text.toLowerCase())`. 위치의 가림도 대소문자를 무시한다.
  - 하네스 로그에는 대상마다 기존 필드에 `skipped`, `locations`, `locationsTruncated`만 더한다.
- [ ] **Step 4: 시험이 통과하는지 본다** (같은 명령, PASS)
- [ ] **Step 5: `scripts/e2e/README.md`의 `secretScan` 절에 옵션과 위치 규칙을 적고 커밋한다**
  `git commit -m "feat(ext-ui): 누출 검사에 이름·수정 시각·제외·적중 위치를 더한다 (M2-B4 Task 1)"`

## Task 2: 10장 4번 절차 단계 (하네스)

**Files:**
- Modify: `packages/ext-ui/src/dev-queue.ts`, `packages/ext-ui/src/dev-harness.ts`, `packages/ext-ui/test/dev-queue.test.ts`, `scripts/e2e/README.md`

**Interfaces:**
- Consumes: Task 1의 하네스 구조(변경 없음)
- Produces(큐 단계):

| 단계 | 하는 일 | 로그에 남는 것 |
|---|---|---|
| `canaryWrite { dir?, suffix? }` | `suffix`는 `'.go' \| '.py' \| '.txt'`. 파일 이름은 canary 이름 + 접미사(이름 검색은 접미사 없는 canary 이름으로 한다) | `reused` |
| `canaryOpen { dir?, suffix? }` | 그 파일을 편집하지 않고 연다 | `open`, `dirty` |
| `searchCanary { waitMs? }` | `workbench.action.findInFiles`를 `{ query: <CONTENT-CANARY>, triggerSearch: true, isRegex: false, isCaseSensitive: true }`로 실행하고 `waitMs`(기본 3000) 기다린다 | `ok` |
| `quickOpenCanary { waitMs? }` | `workbench.action.quickOpen`을 NAME-CANARY로 열고 `waitMs`(기본 2000) 뒤 `workbench.action.closeQuickOpen` | `ok` |
| `statusBar` | UI 확장 자신의 상태 표시줄 항목(`ctx.status`)을 읽는다. 문구는 로그 정제기를 통과하지 못하므로 낱말 여부로 남긴다 | `rekeyRequired`(문구에 "재암호화 필요"), `editing`("편집 중"), `disconnected`("서버 연결 끊김"), `command`(항목의 명령 id) |
| 조건 `messageShown { id }` | `waitFor`: 이 확장 호스트에서 하네스가 설치된 뒤 그 알림 id가 한 번이라도 떴다. 단계마다 비우는 `messages`가 아니라 따로 모은 집합으로 본다(로컬 브랜치 `b93b561`의 방식) | `condition`, `polls` |

- canary를 쓰는 새 단계는 `SecretStorage`에 canary가 없으면 `NoCanary`로 실패한다(기존 규칙).

- [ ] **Step 1: 실패하는 시험을 쓴다** (`dev-queue.test.ts`): 각 단계·조건의 파싱, `suffix` 허용값 밖 거부, `waitMs` 범위(0–60000) 밖 거부, `messageShown`의 `id`가 `MESSAGE_IDS` 밖이면 거부, 값을 담는 필드(`query` 등)를 큐에 주면 거부(알 수 없는 필드).
- [ ] **Step 2: 시험이 실패하는지 본다**
  Run: `pnpm --filter sbuild-ui exec vitest run test/dev-queue.test.ts` / Expected: FAIL
- [ ] **Step 3: 파서와 하네스 실행을 구현한다** (`canaryWrite`의 기존 동작은 `suffix`가 없을 때 그대로)
- [ ] **Step 4: 시험이 통과하는지 본다**, `pnpm --filter sbuild-ui exec vitest run` 전체도 통과
- [ ] **Step 5: README 단계 표를 고치고 커밋한다**
  `git commit -m "feat(ext-ui): 하네스에 canary 열기·검색·빠른 열기·상태 표시줄 단계를 더한다 (M2-B4 Task 2)"`

## Task 3: 작업 공간 확장의 개발 코드 분리와 기본 번들 검사

**Files:**
- Modify: `packages/ext-workspace/esbuild.mjs`, `packages/ext-workspace/src/extension.ts`, `packages/ext-workspace/package.json`
- `extension.ts`에 `declare const __SBUILD_DEV__: boolean;`을 둔다(`packages/ext-ui/src/extension.ts`와 같은 방식)
- Create: `scripts/check-dev-hooks.mjs`
- Modify: `scripts/e2e/agent-layer2.mjs`(작업 공간 확장을 `build:dev`로), `.github/workflows/release-vsix.yml`, `AGENTS.md`, `scripts/e2e/README.md`

**Interfaces:**
- `node scripts/check-dev-hooks.mjs`: 아래 문자열이 있으면 이름을 찍고 종료 코드 1, 없으면 0. 번들이 없으면 종료 코드 2.
  - `packages/ext-ui/dist/extension.cjs`: `SBUILD_DEV_SCRIPT`, `devEndSession`, `sbuild.layer2.untitled`
  - `packages/ext-workspace/dist/extension.cjs`: `sbuild.ws.layer2`, `SBUILD_LAYER2`
- `pnpm --filter sbuild-workspace run build:dev`: `__SBUILD_DEV__ = true`로 빌드한다. `build`는 false다.

- [ ] **Step 1: 검사 스크립트를 먼저 쓰고 지금 번들에서 실패하는지 본다**
  Run: `pnpm --filter sbuild-ui package; node scripts/check-dev-hooks.mjs`
  Expected: 종료 코드 1, `packages/ext-workspace/dist/extension.cjs: sbuild.ws.layer2`
- [ ] **Step 2: 작업 공간 확장에 `--dev` 빌드를 더하고, 2층 명령 등록을 `__SBUILD_DEV__`일 때만 한다** (`sbuild-ui`의 `esbuild.mjs`와 같은 방식). 버전을 0.3.1로 올린다.
- [ ] **Step 3: 기본 빌드에서 통과하고 개발 빌드에서 실패하는지 본다**
  Run: `pnpm --filter sbuild-ui package; node scripts/check-dev-hooks.mjs` → 0
  Run: `pnpm --filter sbuild-workspace run build:dev; node scripts/check-dev-hooks.mjs` → 1(검사가 실제로 잡는지 확인), 그 뒤 `pnpm --filter sbuild-workspace build`로 되돌린다
- [ ] **Step 4: `agent-layer2.mjs`를 `build:dev`로 바꾸고, 릴리스 워크플로의 `check-ws-version.mjs` 다음에 `node scripts/check-dev-hooks.mjs`를 넣는다.** `AGENTS.md`의 VSIX 항목("기본 빌드의 `dist/extension.cjs`에는 … 없어야 한다")을 이 스크립트를 가리키게 고친다.
- [ ] **Step 5: 스위트와 Linux 시험**
  Run: `pnpm typecheck; pnpm build; pnpm --filter sbuild-workspace exec vitest run; pnpm --filter sbuild-ui exec vitest run; node scripts/test-linux.mjs`
  Expected: 모두 통과, `node scripts/check-ws-version.mjs`가 0.3.1 확인
- [ ] **Step 6: 커밋**
  `git commit -m "build(ext-workspace): 2층 시험 명령을 개발 빌드에만 넣고 기본 번들의 개발 훅을 검사한다 (M2-B4 Task 3)"`

## Task 4: 최종 실측 (Windows 11 + Cursor, VS Code)

**Files:**
- Create: `docs/superpowers/reports/2026-11-XX-m2b4-e2e.md`(측정 끝난 날짜)
- 임시 스크립트(큐 생성, mark를 보고 호스트 조작을 하는 스크립트, 강제 종료, `Backups` 사본)는 측정 폴더에 두고 커밋하지 않는다.

### Step 1: 준비

- Task 1–3이 병합된 `master`에서 `pnpm --filter sbuild-ui package:dev`. 기본 빌드로 `node scripts/check-dev-hooks.mjs`가 통과하는 것도 확인한다.
- `node scripts/e2e/onprem.mjs up`. 격리 프로필(`update.mode: none`), Dev Containers 확장 설치.
- VS Code: 첫 연결 모달은 B1·B2처럼 격리 프로필 `User/globalStorage/state.vscdb`의 `ms-vscode-remote.remote-containers` 항목에 `userConfirmedAttachToContainerRequiresTrust: true`를 에디터를 띄우기 전에 써서 넘긴다. 작업 공간 신뢰는 B1·B2와 같이 끈다(신뢰를 켠 경우는 `docs/extension.md`대로 미실측으로 남는다).
- 측정하는 커밋에서 11장 13번의 스위트를 모두 돌린다: `pnpm typecheck`, `pnpm build`, 서버 두 번(위 PR 규칙), `@sbuild/crypto`·`@sbuild/sync`·`@sbuild/edit-client`·`@sbuild/ext-protocol`·`sbuild-ui`·`sbuild-workspace`, `node scripts/test-linux.mjs`. 숫자를 보고서에 적는다.
- 개발 이미지 `sbuild-dev-go`·`sbuild-dev-python`이 `images/`의 마지막 변경 뒤에 만들어졌는지 확인한다. 아니면 지우고 확장이 다시 만들게 한다.
- 컨테이너 창 `probe`의 `wsVersion`이 0.3.1인지 본다(캐시 볼륨의 0.3.0이 아닌지).

### Step 2: 측정 (Cursor)

기대와 다르면 원인을 찾아 고치고(별도 PR), 같은 측정과 영향받는 앞 측정을 다시 한다. 값은 로그에서 읽은 것만 적고, 재지 못한 것은 NOT MEASURED로 적는다.

| ID | 설계 11장 | 절차 | 통과 기준 |
|---|---|---|---|
| F1 | 1·2·3 | 클론 A: 편집 시작 → 저장 → 새 파일 → 이름 변경 → 삭제 → 파일이 든 폴더 생성 → 커밋·push. 클론 B: pull 뒤 편집 시작 | `repoVersions.plainNames=0`. 클론 B의 `hashWorkspace`가 A와 같다. 두 클론의 `git ls-files`(암호화된 이름) 목록이 같다 |
| F2 | 4 | Go·Python 예시에서 `languageCheck` | 자동완성·정의·오류 표시가 B1 M4와 같은 기준으로 동작. 컨테이너가 확장 마켓에 닿지 못하면 그 사실과 방법을 적는다 |
| F3 | 5·6·7 | 각 경우 저장하지 않은 편집을 두고: 만료(`onprem.mjs env EDIT_SESSION_TTL_SEC=180`), 비활성화(`admin disable`), 서버 차단(`docker compose -p sbuild-e2e stop server`), 키 교체(`admin remove-member` 뒤 다시 넣음) | 만료·서버 차단·키 교체는 다음 편집 시작에 편집이 되살아난다. 비활성화는 판정 60초 안, 비활성 동안 로그인 거부, 임시본은 남고 되살린 뒤 복원. 서버 차단은 판정 270초 + 정리 28초 안. 키 교체 뒤 임시본은 옛 버전, 새 저장은 새 버전. 모든 경우 컨테이너가 사라지고 로컬 창으로 돌아온다 |
| F4 | 8 | 마지막 편집 1초 안 강제 종료, 5초 뒤 강제 종료. 그 전에 `.env`(작은 무시 파일), `.venv/x.py`, 크기 기준을 넘는 무시 파일을 둔다 | 컨테이너가 300초 안에 사라진다. 5초 경우는 다음 시작에 자동 저장된 편집이 보인다. `Backups`에 canary 0건(제목 없는 편집기 N7c는 수용된 남은 위험이라 이 절차에 넣지 않는다). 다음 시작에 `.env`만 되살아나고 `.venv`·큰 파일은 없다(B3가 보관소 코드를 바꿨으므로 B2 N6을 다시 잰다) |
| F5 | 9(10장 4번) | `canaryWrite {suffix: '.go'}` → `canaryOpen` → 편집·저장(`editUnsaved` 뒤 자동 저장 대기) → `searchCanary` → `quickOpenCanary` → 저장하지 않은 편집 → `secretScan`(컨테이너 창: `docker diff {container}`) → 5초 뒤 강제 종료 → `Backups` 사본 → 컨테이너가 사라질 때까지 대기 → 같은 프로필로 다시 띄워 검색 | 아래 "F5 검색"의 모든 적중이 수용 예외 위치에 있다. 새 위치는 Task 5에서 판정한다 |
| F6 | 10 | 컨테이너 창 `secretScan`, `values: ['session']`: `docker inspect {container}`, 프로필 `logs`, 감사 기록 상세(`onprem.mjs audit`와 같은 psql 접속으로 `audit_log.detail` 전체를 출력하는 `command` 대상), 두 캐시 볼륨 | 토큰·키 0건 |
| F7 | 11 | `admin rotate` → 상태 확인 주기를 넘겨 35초 이상 기다림(재암호화 필요는 다음 상태 확인에서 반영된다) → `statusBar` → `command sbuild.rekey` → 커밋·push → `statusBar` | 교체 뒤 `rekeyRequired: true`와 `command: sbuild.rekey`, 재암호화 뒤 둘 다 풀림(B3 R1의 미실측 항목). 가져오기는 B3 R4·R5 뒤 코드가 바뀌지 않았으면(`git diff c0223a4 -- packages/sync/src/import.ts packages/ext-ui/src/local-window.ts packages/ext-workspace/src/session.ts`) 그 측정을 인용한다 |
| F8 | 9 후보 | F5 검색의 위치와, 편집 중 컨테이너의 프로세스 목록(호스트 스크립트의 `docker exec <컨테이너> ps -eo args`). 명령줄은 그대로 남기지 않고 `git` 프로세스 수와 원격 주소의 호스트 이름만 적는다(명령줄에 NAME-CANARY가 든 경로가 있을 수 있다) | 아래 "후보 판정"의 입력 |

**F5 검색** (다시 띄운 창의 `secretScan`, `values: ['canary']`, 위치 남김):
- 빠른 모드(`modifiedSinceMs` = canary 생성 2분 전): `%APPDATA%` 전체, `%LOCALAPPDATA%` 전체(`skipExtensions: ['.vhdx']`, `skipDirs`에 측정 작업 폴더의 큐·스크립트), `~\.cursor`, `~\.vscode`, `~\.vscode-shared`(있으면)
- 전체 모드: 격리 프로필 폴더 전체(`profile` 대상은 정해진 네 폴더뿐이라 `path` 대상으로), `Backups` 사본, `~\.cursor`
- 격리 프로필의 Cursor `snapshots` 아래 git 팩(zlib 압축이라 원시 검색으로 안 보인다): 스파이크 4번처럼 팩을 측정 폴더의 임시 bare 저장소에 복사해 `git` 대상으로 검색한다. 없으면 없다고 적는다.
- `git`: 클론 A·B, bare 원격
- `path`: 이 클론의 호스트 데이터 폴더(`drafts`, `ignored`)
- `command`: 캐시 볼륨 둘을 `docker run --rm --entrypoint tar -v <볼륨>:/v:ro sbuild-dev-go:<ui 버전> -C /v -cf - .`로 묶은 스트림(tar 머리에 파일 이름이 있어 이름도 찾는다)
- AI 채팅 단계는 격리 프로필에서 Cursor에 로그인해야 한다. 요청자가 로그인해 주면 스파이크와 같은 문장으로 한 번 하고, 아니면 NOT MEASURED로 두고 9장의 AI 예외(결정)와 스파이크 측정을 근거로 적는다.

### Step 3: 측정 (VS Code)

| ID | 설계 11장 | 절차 | 통과 기준 |
|---|---|---|---|
| V1 | 12(1·2번) | F1과 같은 흐름(클론 B 포함) | F1과 같다 |
| V2 | 12(5번), 8 | F3의 만료·비활성화·서버 차단. 그리고 B2 N7b와 같이 엔진 시작 직후 편집하고 5초 뒤 강제 종료 | F3과 같다. N7b 경우 `Backups`에 canary 0건 |
| V3 | 9 | F5의 절차에서 AI 단계를 뺀 것. 검색은 격리 프로필, `Backups` 사본, `~\.vscode*`, `%APPDATA%`·`%LOCALAPPDATA%` 빠른 모드 | 적중이 수용 예외 위치에만 있다 |

### Step 4: 후보 판정 입력 정리

- `renderer.log`, `cursor-sentry-events.log`: F5 위치에 나왔는지, 나왔다면 어느 파일(가린 경로)과 건수.
- 창 제목: 제목은 화면 표시라 그대로 적지 않는다(NAME-CANARY가 들어간다). 호스트에 남는지는 F5 검색의 최근 항목·점프 목록(`%APPDATA%\Microsoft\Windows\Recent` 등) 적중으로 본다.
- 컨테이너 안 git 바깥 연결: `git` 프로세스 수와 원격 호스트 이름, 그 설정이 사용자 홈의 `~\.cursor`에서 오는지.

### Step 5: 보고서와 정리

- 보고서: B3 보고서와 같은 형식("실패 항목: …"을 먼저). 측정한 코드(커밋), 환경, 각 ID의 값과 로그, 편차, NOT MEASURED와 이유, F5·V3의 위치 표(가린 경로, 분류), 정리.
- 정리: 하네스 `cleanup` → `onprem.mjs down` → `%TEMP%\sbuild-e2e`와 측정 프로젝트의 데이터 폴더 삭제(절대 경로). 볼륨은 남긴다(요청자 결정).
- 커밋: `docs(report): M2-B4 최종 실측 보고서 (M2-B4 Task 4)`

## Task 5: 문서와 M2 완료 판정

**Files:**
- Create: `docs/superpowers/reports/2026-11-XX-m2-completion.md`
- Modify: `docs/operations/plaintext-locations.md`, 설계(9·10·11·13장, 8.3·8.4의 낡은 문장), `docs/extension.md`, README.md / README.ko.md(Roadmap, 보고서 목록)

- [ ] **Step 1: 후보 판정.** 각 위치를 9장의 기존 분류에 넣을 수 있으면 넣는다. 에디터 자체 기록은 수용 예외 **[결정]**이고, 그 분류에 넣는 것은 **[설계자 판단]**이라 13장에 적는다. 기존 분류에 없는 것(예: 텔레메트리로 서버에 가는 평문)이 나오면 수용하지 않고 요청자에게 묻는다. 판정을 `plaintext-locations.md`로 옮기고 "판정 전" 절과 "전체 재실측은 아직이다"를 지운다.
- [ ] **Step 2: 설계 갱신.**
  - 10장 M2-B4 결과, 11장 9·12·13번의 측정 위치.
  - 8.3의 낡은 문장("정리 상한은 … 45초다 … M2-B2에서 한다" → 지금 상한은 3.5의 28초를 가리키게)과 8.4 제목의 "마이그레이션 003"(이름 키 003, 편집 세션 004, 재암호화 점유 005)을 고친다.
- [ ] **Step 3: M2 완료 판정 보고서.** 11장 1–13번마다 판정(통과, 수용된 예외와 그 결정, 실패)과 근거(보고서와 측정 ID)를 표로 쓴다. 13번은 Task 4 Step 1의 스위트 숫자를 인용한다. 8번의 설정 적용 전 편집은 V2와 B2 N7b를 인용한다. 판정이 "실패"이거나 요청자 결정이 필요한 항목은 그대로 적고 완료로 표시하지 않는다.
- [ ] **Step 4: README 로드맵.** 판정이 통과면 편집 연동 행을 "Done"으로 바꾸고, 보고서 목록에 M2-B4와 완료 판정을 더한다(영·한).
- [ ] **Step 5: 커밋**
  `git commit -m "docs: M2 완료 판정과 평문 위치 후보 판정을 반영한다 (M2-B4 Task 5)"`
