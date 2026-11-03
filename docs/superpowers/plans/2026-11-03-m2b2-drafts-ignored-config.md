# M2-B2 임시본·무시 파일 보관·schrodinger.yml 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 편집 세션이 어떻게 끝나든 개발자의 작업이 사라지지 않게 한다.
- 세션이 끝날 때 저장하지 못한 편집기 내용은 암호화된 임시본으로 호스트에 남고, 다음 편집 시작 때 파일로 되살아난다(원래 파일이 그대로면 그 파일에, 바뀌었으면 옆의 사본으로).
- `.gitignore` 대상의 작은 파일(예: `.env`)은 암호화된 보관소에 즉시 반영되고, 다음 편집 시작 때 되살아난다.
- 프로젝트의 `schrodinger.yml`로 개발 이미지와 보관 제외 목록을 바꿀 수 있다.
- 세션 정리 상한을 30초로 줄이고, 제목 없는 빈 편집기는 열리자마자 닫는다.

**Architecture:**
- **`@sbuild/sync`에 두 저장소를 더한다.** 둘 다 에디터 API 없이 테스트한다.
  - `DraftStore`: 호스트 `/drafts`(바인드 마운트)에 임시본을 쓰고, 편집 시작 때 작업 공간에 되살린 뒤 지운다.
  - `IgnoredVault`: 호스트 `/ignored`(바인드 마운트)에 무시 파일 사본을 둔다. 엔진의 작업 큐 안에서 돈다. 엔진이 무시 경로를 만나 건너뛰는 두 지점과 사라진 경로에서 보관소를 갱신한다. 그래서 감시 이벤트와 120초 전체 재검사가 모두 보관소를 갱신한다.
  - 두 저장소의 파일은 같은 "봉인 레코드" 형식이다: `encryptFile`로 [메타데이터(JSON) 길이 + 메타데이터 + 내용]을 암호화한다. 연관 데이터 경로는 `.sbuild-<draft|ignored>/<파일 이름>`이다. 파일 이름에 평문 경로가 드러나지 않는다.
- **임시본을 쓰는 쪽.** 파일 편집기는 작업 공간 확장이, 제목 없는 편집기는 UI 확장이 모은다. UI 확장은 `WS.stop` 직전에 `WS.saveDrafts`를 부르고 제목 없는 편집기의 내용을 인자로 넘긴다. 작업 공간 확장이 둘을 함께 암호화해 쓴다.
- **`schrodinger.yml`.**
  - 파서는 `@sbuild/ext-protocol`에 둔다(양쪽 확장이 쓴다).
  - UI 확장은 컨테이너를 띄우기 전에 호스트 저장소의 암호화된 `schrodinger.yml`을 복호화해 `devImage`만 읽는다.
  - 작업 공간 확장은 초기 적재 뒤 `/workspace/schrodinger.yml`에서 `ignoredVault.exclude`만 읽는다.
- **정리 상한:** 임시본 5초 + `WS.stop` 10초 + `docker rm -f` 10초 = 25초 ≤ 30초. 단위 테스트로 고정한다.

**Tech Stack:**
- 기존: Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, pnpm 작업 공간, esbuild, `@vscode/vsce`
- 새 런타임 의존성: `yaml`(`@sbuild/ext-protocol`). 설치 시점 최신 안정판을 `pnpm --filter @sbuild/ext-protocol add yaml`로 넣고 lockfile을 커밋한다. 다른 런타임 의존성은 추가하지 않는다.
- 새 개발 의존성: `vitest`(`@sbuild/ext-protocol`, 지금은 테스트가 없다). 버전은 다른 패키지와 같게 한다.
- `ext-protocol`이 `yaml`을 갖게 되므로 서버 이미지(`docker/server.Dockerfile`)의 `pnpm install --frozen-lockfile`이 여전히 통과하는지 Task 3에서 `docker build`로 확인한다.

**Spec:**
- 설계: `docs/superpowers/specs/2026-10-28-m2-editor-core-design.md`(이하 "설계")
- M2-B1 계획: `docs/superpowers/plans/2026-11-01-m2b1-extension-sync-dev-container.md`(이하 "B1 계획")
- M2-B1 실측 보고서: `docs/superpowers/reports/2026-11-02-m2b1-e2e.md`(이하 "B1 보고서")

## 요청자 결정 (2026-11-03)

- **D3 범위 나누기:** B2는 임시본(설계 7장), 무시 파일 보관(7.1), `schrodinger.yml`(개발 이미지 + 제외 목록 + 라벨 검사), 자동 저장의 남은 위험 실측(11장 8번), 정리 상한 축소다. 나머지는 B3(끝의 예고).
- **D4 복원 방식 = 파일로 되살림:**
  - 임시본을 쓴 뒤 원래 파일이 바뀌지 않았으면 그 파일에 임시본 내용을 쓴다. 자동 저장과 같은 결과다.
  - 원래 파일이 바뀌었거나 지워졌으면 옆에 `<이름>.sbuild-draft-<UTC>[-n]`으로 쓰고 알린다.
  - 편집기를 조작해 "저장하지 않은 상태"로 되살리지 않는다. 설계 3.6의 3번("원래 파일에 저장하지 않은 수정 상태로")을 이 결정으로 바꾸고 Task 6에서 설계를 갱신한다.
- **D5 제목 없는 편집기 = 막기:**
  - 컨테이너 창에서 내용이 빈 제목 없는 편집기는 열리는 즉시 닫고 "작업 폴더 안에 파일로 만드세요"라고 알린다.
  - 내용을 가진 채 열린 제목 없는 편집기(예: 붙여넣기로 새 창 열기)는 기존 경고를 유지한다. 남은 위험(강제 종료 때 호스트 `Backups`에 평문)은 Task 6에서 실측해 기록한다.
  - B1의 종료 확인 대화상자(`confirmStop`)는 없앤다. 제목 없는 편집기 내용은 임시본으로 남으므로 묻지 않는다.

**범위 밖 (M2-B3, 끝의 예고 참고):** 기존 코드 가져오기(3.7), 저장소 재암호화(3.8, 11장 11번), VSIX 릴리스 CI, 누출 재실측(11장 9번)과 수용 예외 운영 문서, 오프라인 미러 운영 문서, VS Code `imageConfigs`, 서버 import 순환 정리, M2 최종 온프레미스 실측(11장 13번).

## Global Constraints

B1 계획의 Global Constraints는 모두 그대로다. 특히:
- 비밀값(편집 세션 토큰, DEK, 이름용 키)은 Docker 인자·환경변수·라벨·파일, 로그·출력 채널·알림·`globalState`에 넣지 않는다.
- 키는 하나씩 최상위 인자로만 보낸다. 객체에는 메타데이터만 넣는다. 명령 형식을 바꾸면 `sbuild-workspace` 버전을 올린다. **B2는 `WS.saveDrafts` 추가, `StartMeta`·`StartResult` 변경 때문에 0.1.1 → 0.2.0으로 올린다.**
- 평문 파일 이름과 내용은 호스트 디스크, UI 확장의 로그·알림·상태, 작업 공간 확장이 UI로 돌려주는 값에 넣지 않는다. 작업 공간 확장은 평문 경로가 든 알림을 자기 쪽 `showWarningMessage`·`showInformationMessage`로만 보여 준다.
- 키 버퍼는 쓴 뒤 `zeroize`한다. 0으로 채운 키로는 아무것도 암호화하지 않는다.
- 테스트에는 에디터 API를 쓰지 않는다. 판단 로직은 순수 모듈로 빼고, 에디터 연결은 Task 5 Step 6과 Task 6에서 실측한다.

B2에서 더하는 제약:
- **임시본·보관소 파일 이름:**
  - 임시본은 무작위 16바이트 hex(32자)다.
  - 보관소는 `HMAC-SHA256(nameKey, "sbuild-ignored\0" + 평문 경로)` hex(64자)다. 같은 경로는 같은 파일을 덮어쓰므로 중간에 죽어도 한 경로에 레코드가 둘 생기지 않는다. 이름용 키 없이는 경로를 알 수 없다. 설계 7.1의 "무작위 이름"과 다르므로 Task 6에서 설계에 설계자 판단으로 적는다.
- **봉인 레코드의 메타데이터 경로**는 복호화 뒤에도 검사한다: 상대 경로, `/` 구분, `..`·빈 조각·역슬래시·NUL 없음, `.git` 조각 없음. 어기면 그 레코드는 쓰지 않고 남겨 둔다.
- **되살릴 때 덮어쓰지 않는다:**
  - 임시본: 원래 파일의 현재 바이트 해시가 임시본의 기준 해시와 같을 때만 그 파일에 쓴다. 그 밖에는 사본이다.
  - 보관소: 작업 공간에 같은 경로가 이미 있으면 건너뛴다.
  - 쓰기 대상의 상위 경로에 심볼릭 링크가 있으면 쓰지 않는다(엔진의 `insideWorkspace`와 같은 규칙).
- **보관소 레코드를 지우는 경우**는 이번 세션에서 읽었거나 쓴 레코드(메모리 색인에 있는 것)뿐이다. 키가 없어 읽지 못한 레코드나 복원에 실패한 레코드는 지우지 않는다.
- **`schrodinger.yml`에서 온 값은 UI 확장 로그에 남기지 않는다.** 바꾼 이미지 이름도 "custom image"로만 적는다. `docker pull` 출력은 출력 채널로 흘리지 않고 종료 코드만 남긴다. 단, 이미지 이름은 호스트 Docker 메타데이터(`docker inspect`, 이미지 목록)에 남을 수밖에 없다. Task 6에서 설계 9장에 적는다.
- **바꾼 이미지의 조건:** 라벨 `io.sbuild.dev-image=1`과 `io.sbuild.lang`(`go`|`python`)이 있어야 한다. 기본 이미지를 `FROM`으로 쓰면 라벨이 상속된다(설계 13장 "기본 이미지를 바탕으로"). 컨테이너 실행 인자는 그대로 `runArgs` 하나로만 만든다.
- **시간 상한:** `END_DRAFTS_TIMEOUT_MS = 5_000`, `WS_STOP_TIMEOUT_MS = 10_000`, `END_REMOVE_TIMEOUT_MS = 10_000`. 작업 공간 확장의 `STOP_DRAIN_TIMEOUT_MS`는 10초에서 8초로 줄여 UI의 10초 안에 끝나게 한다.

## Review Focus

1. **평문이 호스트에 쓰이지 않는다.** 임시본·보관소 파일의 이름과 바이트, UI 확장으로 돌아가는 값(개수만), UI 로그(`schrodinger.yml` 값 없음). → Task 1, 2, 3, 4
2. **되살리기가 사용자의 더 새로운 내용을 덮지 않는다.** 기준 해시 비교, 보관소의 기존 경로 건너뛰기, 실패한 레코드 보존. → Task 1, 2, 3
3. **키를 지운 뒤에는 아무것도 쓰지 않는다.** 임시본은 `WS.stop` 전에 쓰고, 보관소는 엔진의 보호된 파일 시스템을 쓴다. 0 키로 암호화하지 않는다. → Task 1, 2, 3
4. **바꾼 이미지가 컨테이너 규칙을 우회하지 못한다.** 이미지 참조 검사(`-`로 시작 금지 등), 라벨 검사, 실행 인자 불변. → Task 3, 4
5. **`schrodinger.yml` 파싱이 안전하다.** 크기 상한, 별칭 금지, 중복 키 거부, 알 수 없는 키는 이름 없이 개수만. → Task 3
6. **정리 상한 30초**와 그 순서(임시본 → `WS.stop` → 닫기 → 컨테이너 삭제). → Task 5
7. **제목 없는 편집기 막기가 사용자 내용을 닫지 않는다.** 빈 내용만 닫는다. → Task 5

## PR 규칙

- 작업마다 `origin/master` 최신에서 `feat/m2b2-tN-<slug>` 브랜치를 만들고 PR 하나로 병합한다. master에 직접 push하지 않는다. 브랜치는 지우지 않는다.
- 병합 조건: 아래가 모두 통과하고 리뷰 서브에이전트가 APPROVED.
  - `pnpm typecheck`, `pnpm build`
  - `pnpm test`(`TEST_DATABASE_URL=postgres://sbuild:sbuild@localhost:54341/sbuild`)
  - 서버 스위트는 `pnpm --filter @sbuild/server exec vitest run --maxWorkers=4`로 돌리고 `test/lockout.test.ts`는 따로 돌린다.
- 병합은 `gh pr merge N --merge`. PR 본문과 댓글은 `--body-file`로 쓴다(PowerShell 따옴표 문제).
- `.env`, `secrets/`, 임시 스크립트, `dist/`, `resources/`, `.vsix`, 계정 파일은 커밋하지 않는다.

## File Structure

```
packages/sync/src/
  copy-name.ts        (새) 사본 이름: <이름>.sbuild-<conflict|draft>-<UTC>[-n], 이름 바이트 상한
  sealed.ts           (새) 봉인 레코드 seal/open, 메타데이터 경로 검사
  drafts.ts           (새) DraftStore: write, restore
  vault.ts            (새) IgnoredVault, isVaultExcluded, 기본 제외 목록과 상한
  fs-util.ts          (변경) hasSymlinkAncestor
  engine.ts           (변경) conflictName → copy-name, enableVault/restoreVault, 무시 경로 훅, 재검사 끝 prune
  index.ts            (변경) 새 export
packages/sync/test/
  copy-name.test.ts, sealed.test.ts, drafts.test.ts, vault.test.ts (새)
packages/ext-protocol/
  src/index.ts        (변경) WS.saveDrafts, DRAFTS_ROOT, IGNORED_ROOT, StartMeta.ignoredMaxBytes, StartResult 개수, SaveDrafts 타입
  src/project-config.ts (새) parseProjectConfig, PROJECT_CONFIG_FILE, isImageRef
  test/project-config.test.ts (새), vitest.config.ts (새), package.json (yaml, vitest, test 스크립트)
packages/ext-workspace/
  src/session.ts      (변경) ignoredMaxBytes 검사, CleanHashes, draftInputs, scanAllVersions, 컨트롤러의 saveDrafts·복원·보관소 연결
  src/extension.ts    (변경) 깨끗한 해시 추적, WS.saveDrafts, scanVersions 병합, 알림
  package.json        (변경) version 0.2.0
packages/ext-ui/
  src/container.ts    (변경) runArgs의 /drafts·/ignored 마운트, hostDataDirs, chooseDevImage
  src/docker.ts       (변경) imageLabels, containerLang, pullImage, removeContainer 시간 인자
  src/project-config-host.ts (새) 호스트 저장소의 암호화된 schrodinger.yml 읽기
  src/local-window.ts (변경) 토큰 → yml → 이미지 결정 순서, 데이터 폴더 생성
  src/container-window.ts (변경) 언어는 컨테이너 라벨, 제목 없는 편집기 막기, confirmStop 제거, ignoredMaxBytes 전달
  src/end-session.ts  (변경) saveDrafts 단계, 시간 상한, 정리 시간 로그
  src/untitled.ts     (새) untitledAction(순수)
  src/prompt-ids.ts   (변경) 알림 ID 추가·제거
  src/dev-queue.ts, src/dev-harness.ts (변경, Task 6) 새 단계
  package.json        (변경) 설정 sbuild.ignoredMaxBytes
scripts/e2e/onprem.mjs, scripts/e2e/README.md (변경, Task 6)
docs/ (Task 6) 보고서, 설계, docs/extension.md
```

---

## Task 1: 사본 이름, 봉인 레코드, 임시본 저장소 (`@sbuild/sync`)

**Files:**
- Create: `packages/sync/src/copy-name.ts`, `packages/sync/src/sealed.ts`, `packages/sync/src/drafts.ts`
- Create: `packages/sync/test/copy-name.test.ts`, `packages/sync/test/sealed.test.ts`, `packages/sync/test/drafts.test.ts`
- Modify: `packages/sync/src/engine.ts`(`conflictName`이 `copy-name`을 쓰게), `packages/sync/src/fs-util.ts`, `packages/sync/src/index.ts`

**Interfaces:**

```ts
// copy-name.ts
export type CopyKind = 'conflict' | 'draft';
/** 20261103T010203Z (초 단위, UTC). */
export function copyStamp(date: Date): string;
/** `<parent>/<name>.sbuild-<kind>-<stamp>[-n]`. 이름 조각은 MAX_NAME_BYTES 안으로 자른다(UTF-8 경계). */
export async function freeCopyName(
  plainRel: string,
  kind: CopyKind,
  now: Date,
  exists: (plainRel: string) => Promise<boolean>,
): Promise<string>;

// sealed.ts
export type SealedKind = 'draft' | 'ignored';
export interface SealedMeta {
  /** 작업 공간 상대 평문 경로. 제목 없는 임시본은 'Untitled-<n>'(검사는 아래). */
  path: string;
  /** 임시본: 편집기가 마지막으로 깨끗했을 때 텍스트(UTF-8)의 sha256 hex. */
  baseHash?: string;
  untitled?: boolean;
}
export class RecordError extends Error {
  constructor(readonly code: 'NOT_ENCRYPTED' | 'WRONG_PROJECT' | 'BAD_META');
}
export function sealRecord(p: {
  kind: SealedKind; fileName: string; projectId: string; dekVersion: number; key: Buffer;
  meta: SealedMeta; content: Buffer;
}): Buffer;
/** 키가 없으면 `missing-key`. 변조는 DecryptionError를 그대로 던진다. */
export function openRecord(p: {
  kind: SealedKind; fileName: string; projectId: string; data: Buffer;
  getKey: (version: number) => Buffer | undefined;
}): { kind: 'ok'; meta: SealedMeta; content: Buffer; dekVersion: number } | { kind: 'missing-key'; version: number };
export function isSafeRecordPath(path: string): boolean;

// fs-util.ts
/** root 아래 rel의 상위 경로 중 심볼릭 링크가 있으면 true. 없는 조각에서 멈춘다. */
export async function hasSymlinkAncestor(fs: SyncFs, root: string, rel: string): Promise<boolean>;

// drafts.ts
export const MAX_DRAFT_BYTES = 10 * 1024 * 1024;
export const MAX_DRAFTS_TOTAL_BYTES = 50 * 1024 * 1024;
export interface DraftInput {
  /** 파일 편집기: 작업 공간 상대 평문 경로. */
  plainRel?: string;
  /** 제목 없는 편집기: 편집기 URI의 마지막 조각(예: 'Untitled-1'). */
  untitledName?: string;
  text: string;
  baseHash?: string;
}
export interface DraftStoreOptions {
  draftsRoot: string; workspaceRoot: string; projectId: string; keys: KeyRing;
  fs?: SyncFs; now?: () => Date;
}
export interface DraftRestore {
  inPlace: string[];                         // 평문 경로 (작업 공간 확장 안에서만 쓴다)
  copies: Array<{ from: string; to: string }>; // from: 원래 경로 또는 'Untitled-n'
  kept: number;                              // 키가 없거나 읽지 못해 남긴 임시본
  missingVersions: number[];
}
export class DraftStore {
  constructor(opts: DraftStoreOptions);
  /** 활성 키로 암호화해 쓴다. 0 키면 아무것도 쓰지 않고 throw. 크기 상한을 넘는 것은 failed. */
  write(drafts: readonly DraftInput[]): Promise<{ saved: number; failed: number }>;
  restore(): Promise<DraftRestore>;
}
```

**규칙:**
- 봉인 레코드 평문 = `u32be(메타 길이) ‖ 메타 JSON(UTF-8) ‖ 내용`. `encryptFile`의 `relPath`는 `.sbuild-${kind}/${fileName}`이다. 레코드 파일 이름을 바꾸면 복호화가 실패한다.
- `fileName`은 임시본이면 `/^[0-9a-f]{32}$/`, 보관소면 `/^[0-9a-f]{64}$/`. `openRecord`는 이 밖의 이름을 `BAD_META`로 거부한다.
- 제목 없는 임시본의 `meta.path`는 `/^Untitled-\d{1,6}$/`일 때만 그 이름을 쓰고, 아니면 `Untitled`로 바꾼다(쓸 때 정규화).
- `restore()` 순서:
  1. `/drafts`의 파일을 (mtime, 이름) 오름차순으로 읽는다. 임시 파일(`.sbtmp-`)과 이름 형식이 아닌 파일은 건너뛴다.
  2. 암호화되지 않았거나, 다른 프로젝트이거나, `BAD_META`이거나, 변조된 레코드는 남기고 `kept`에 센다.
  3. 키가 없으면 남기고 `kept`와 `missingVersions`에 넣는다.
  4. 제목 없는 임시본은 작업 공간 루트에 `freeCopyName(<이름>, 'draft')`로 쓴다.
  5. 파일 임시본은 원래 경로가 일반 파일이고 현재 바이트의 sha256이 `baseHash`와 같으면 원래 경로에 `atomicWrite`한다. 그 밖에는(바뀜, 없음, 폴더, `baseHash` 없음) `freeCopyName(path, 'draft')`에 쓰고 상위 폴더가 없으면 만든다.
  6. 쓰기가 성공한 뒤에만 임시본 파일을 지운다. 상위 경로에 심볼릭 링크가 있으면 쓰지 않고 남긴다.
- 텍스트는 `Buffer.from(text, 'utf8')`로 쓴다. 편집기의 기준 해시도 `getText()`의 UTF-8이라, BOM이 있거나 UTF-8이 아닌 파일은 해시가 달라 사본이 된다(안전한 쪽). Task 6 문서에 적는다.

- [ ] **Step 1: 사본 이름 추출 (리팩터링)**

`engine.ts`의 `conflictStamp`, `truncateUtf8`, `conflictName` 본문을 `copy-name.ts`로 옮긴다. 엔진은 `freeCopyName(plainRel, 'conflict', this.now(), async (rel) => (await this.lstat(this.wsAbs(rel))) !== undefined)`를 부르고 매 후보 뒤에 `this.check()`한다(지금과 같은 동작).

```ts
// test/copy-name.test.ts
import { MAX_NAME_BYTES } from '@sbuild/crypto';
import { expect, test } from 'vitest';
import { copyStamp, freeCopyName } from '../src/copy-name.js';

const at = new Date('2026-11-03T01:02:03.456Z');

test('copyStamp is UTC to the second', () => {
  expect(copyStamp(at)).toBe('20261103T010203Z');
});

test('freeCopyName numbers taken names', async () => {
  const taken = new Set(['a/b.txt.sbuild-draft-20261103T010203Z']);
  expect(await freeCopyName('a/b.txt', 'draft', at, async (r) => taken.has(r))).toBe('a/b.txt.sbuild-draft-20261103T010203Z-2');
  expect(await freeCopyName('b.txt', 'conflict', at, async () => false)).toBe('b.txt.sbuild-conflict-20261103T010203Z');
});

test('freeCopyName keeps the last segment within MAX_NAME_BYTES without splitting a character', async () => {
  const name = '가'.repeat(200);
  const copy = await freeCopyName(`d/${name}`, 'draft', at, async () => false);
  const segment = copy.split('/').at(-1)!;
  expect(Buffer.byteLength(segment)).toBeLessThanOrEqual(MAX_NAME_BYTES);
  expect(segment.endsWith('.sbuild-draft-20261103T010203Z')).toBe(true);
  expect(Buffer.from(segment).toString('utf8')).toBe(segment);
});
```

Run: `pnpm --filter @sbuild/sync test` → 기존 충돌 테스트 포함 모두 PASS.

- [ ] **Step 2: 봉인 레코드 테스트 작성 → 실패 확인**

`test/sealed.test.ts` 항목:
- 왕복: `sealRecord` → `openRecord`가 메타와 내용을 그대로 돌려준다. `dekVersion`이 맞다.
- 결과 바이트에 평문 경로와 내용의 UTF-8이 없다(`data.includes(Buffer.from(path))`가 false).
- 다른 `fileName`으로 열면 `DecryptionError`(연관 데이터 결합).
- 같은 이름이라도 `kind`가 다르면 `DecryptionError`.
- 다른 프로젝트 ID → `RecordError('WRONG_PROJECT')`. 평문 바이트 → `RecordError('NOT_ENCRYPTED')`.
- 키가 없으면 `{ kind: 'missing-key', version }`.
- `meta.path`가 `../x`, `/x`, `a\\b`, `a//b`, `.git/config`, `a/.git/x`, `''`이면 `RecordError('BAD_META')`(테스트에서는 메타 검사를 거치지 않는 내부 함수 대신, `encryptFile`로 직접 만든 레코드로 확인한다).
- 메타 길이 필드가 전체보다 크면 `BAD_META`.

Run: `pnpm --filter @sbuild/sync exec vitest run test/sealed.test.ts` → FAIL(모듈 없음).

- [ ] **Step 3: `sealed.ts` 구현 → 통과**

- [ ] **Step 4: 임시본 테스트 작성 → 실패 확인**

`test/helpers.ts`에 `tmpDrafts()`(`tmpDir()`와 같은 정리)를 더한다. `test/drafts.test.ts` 항목:

```ts
test('write stores random names with no plaintext, restore writes in place when the file is unchanged', async () => {
  const ws = await tmpDir();
  const draftsRoot = await tmpDir();
  const keys = makeKeys();
  await putPlain(ws, 'src/main.go', 'package main\n');
  const store = new DraftStore({ draftsRoot, workspaceRoot: ws, projectId: PROJECT_ID, keys });
  const base = sha256hex(Buffer.from('package main\n'));
  expect(await store.write([{ plainRel: 'src/main.go', text: 'package main // edited\n', baseHash: base }])).toEqual({ saved: 1, failed: 0 });

  const names = await fsp.readdir(draftsRoot);
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^[0-9a-f]{32}$/);
  const bytes = await fsp.readFile(join(draftsRoot, names[0]));
  expect(bytes.includes(Buffer.from('src/main.go'))).toBe(false);
  expect(bytes.includes(Buffer.from('edited'))).toBe(false);

  const result = await store.restore();
  expect(result).toEqual({ inPlace: ['src/main.go'], copies: [], kept: 0, missingVersions: [] });
  expect(await readText(join(ws, 'src/main.go'))).toBe('package main // edited\n');
  expect(await fsp.readdir(draftsRoot)).toEqual([]);
});
```

나머지 항목:
- 원래 파일이 바뀌었으면 원래 파일은 그대로이고 `src/main.go.sbuild-draft-<stamp>`에 임시본 내용이 생긴다. `copies`에 `{ from: 'src/main.go', to: … }`.
- 원래 파일과 상위 폴더가 지워졌으면 폴더를 다시 만들어 사본을 쓴다.
- 원래 경로가 폴더가 됐으면 그 폴더 옆(같은 부모)에 사본.
- `baseHash`가 없으면 항상 사본.
- 제목 없는 임시본 `Untitled-3` → 루트의 `Untitled-3.sbuild-draft-<stamp>`. 이름이 `../evil`이면 `Untitled.sbuild-draft-<stamp>`.
- 같은 경로의 임시본 둘: 먼저 쓴 것이 원래 파일에, 나중 것은 사본(기준 해시가 더는 맞지 않음).
- 키 교체 뒤: v1으로 쓴 임시본을 `KeyRing`(활성 v2, v1 보유)으로 되살린다.
- 키가 없으면 임시본을 남기고 `kept: 1, missingVersions: [1]`. 같은 파일을 키를 더한 저장소로 다시 `restore()`하면 되살아난다.
- 변조된 임시본, 다른 프로젝트 임시본, 이름 형식이 아닌 파일은 남기고 `kept`에 센다(이름 형식이 아닌 파일은 세지 않고 건너뛴다).
- `keys.dispose()` 뒤 `write`는 throw하고 파일을 만들지 않는다.
- 크기 상한: `MAX_DRAFT_BYTES`를 넘는 텍스트는 `failed`, 총합이 `MAX_DRAFTS_TOTAL_BYTES`를 넘는 순간부터 `failed`.
- 쓰기 실패 주입(`faultyFs`의 `writeFile` 영구 실패)이면 임시본 파일을 지우지 않는다.
- (`test.skipIf(process.platform === 'win32')`) 상위가 작업 공간 밖을 가리키는 심볼릭 링크면 쓰지 않고 남긴다.

Run: `pnpm --filter @sbuild/sync exec vitest run test/drafts.test.ts` → FAIL.

- [ ] **Step 5: `drafts.ts`, `hasSymlinkAncestor` 구현 → 통과, export 추가**

`index.ts`에 `DraftStore`, `type DraftInput`, `type DraftRestore`, `MAX_DRAFT_BYTES`, `MAX_DRAFTS_TOTAL_BYTES`, `freeCopyName`, `copyStamp`, `sealRecord`, `openRecord`, `RecordError`를 export한다.

Run: `pnpm --filter @sbuild/sync test`, `pnpm typecheck` → PASS.

- [ ] **Step 6: 커밋, PR, 리뷰, 병합**

```bash
git add packages/sync
git commit -m "feat(sync): 임시본 저장소와 봉인 레코드, 사본 이름 공용화"
```

---

## Task 2: 무시 파일 보관소 (`@sbuild/sync`)

**Files:**
- Create: `packages/sync/src/vault.ts`, `packages/sync/test/vault.test.ts`
- Modify: `packages/sync/src/engine.ts`, `packages/sync/src/index.ts`, `packages/sync/test/helpers.ts`

**Interfaces:**

```ts
// vault.ts
export const DEFAULT_VAULT_EXCLUDES: readonly string[] = [
  '.venv', 'venv', '__pycache__', 'node_modules', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox',
  'build', 'dist', 'out', 'target',
];
export const DEFAULT_VAULT_MAX_BYTES = 1_048_576;
export const DEFAULT_VAULT_MAX_FILES = 10_000;
/** `/`가 없는 항목은 아무 경로 조각과 같으면, `/`가 있는 항목은 그 경로이거나 그 아래면 제외. */
export function isVaultExcluded(plainRel: string, excludes: readonly string[]): boolean;
export function vaultFileName(nameKey: Buffer, plainRel: string): string;

export interface VaultConfig {
  root: string;
  excludes: readonly string[];
  maxBytes: number;
  maxFiles?: number;
  /** 세션에서 처음 한 번만: 상한을 넘어 보관하지 않은 첫 경로. */
  onSkipped?(reason: 'too-large' | 'too-many', plainRel: string): void;
}

// engine.ts (SyncEngine에 추가)
/** initialLoad 뒤, restoreVault 전에 한 번. 그 전에는 무시 경로 훅이 아무것도 하지 않는다. */
enableVault(config: VaultConfig): void;
/** 엔진 큐 안에서: 레코드를 읽어 색인을 만들고, 작업 공간에 없는 경로만 되살린다. */
restoreVault(): Promise<{ restored: number; skipped: number; kept: number; missingVersions: number[] }>;
```

`IgnoredVault` 클래스는 엔진 안에서만 만든다(엔진의 보호된 `fs`, `KeyRing`, `check()`, `requireKey()`를 받는다). 외부 export는 `isVaultExcluded`, `vaultFileName`, 상수, `VaultConfig`다.

**동작:**
- 색인: `평문 경로 → { fileName, size, mtimeMs, hash, version }`. 메모리에만 둔다.
- `update(rel)`(엔진 작업 안에서 인라인으로 실행):
  - `rel`이 제외 대상이면 색인에서 `rel`과 그 아래 레코드를 지우고 끝난다.
  - `lstat`이 없으면 색인의 `rel`과 그 아래 레코드를 지운다.
  - 일반 파일이면: 크기가 `maxBytes`를 넘으면 그 레코드를 지우고 `onSkipped('too-large')`. 크기·mtime이 색인과 같으면 아무것도 하지 않는다. 다르면 읽어서 해시가 다를 때만 활성 키로 봉인해 `atomicWrite`한다.
  - 폴더면 하위를 걷는다. 심볼릭 링크, `.git` 조각, `.sbtmp-` 파일, 제외 대상은 건너뛴다. 걷기가 끝나면 그 폴더 아래 색인 중 이번에 보지 못한 경로를 지운다.
  - 색인 개수가 `maxFiles`에 이르면 새 경로는 보관하지 않고 `onSkipped('too-many')`.
- 엔진 훅(`forward`): 아래 세 곳에서 보관소가 켜져 있으면 `await this.attempt({ code: 'IO_ERROR', plainRel }, () => vault.update(plainRel))`를 부른다.
  1. `underIgnoredDir(plainRel)`이 참이라 돌아가기 직전
  2. 경로 자신이 무시 대상이고 추적되지 않아 돌아가기 직전(파일·폴더 모두)
  3. `lstat`이 없고 보관소 색인에 `plainRel`이나 그 아래가 있을 때, `forwardMissing` 전에
- `fullRescan` 끝에(두 번째 `forward('')`까지 끝난 뒤) `vault.prune()`: 색인의 경로 중 작업 공간에 없거나 더는 "무시되고 추적되지 않는 일반 파일"이 아닌 것을 지운다. 무시 여부는 엔진의 `rules.isIgnored`, `underIgnoredDir`, `isTracked`로 판단한다.
- `restoreVault()`:
  - `/ignored`의 64자 hex 파일을 연다. 키가 없거나 읽지 못하면 남기고 `kept`(키 없음은 `missingVersions`).
  - 경로가 제외 대상이 됐으면(`schrodinger.yml`이 바뀐 경우) 레코드를 지운다.
  - 작업 공간에 같은 경로가 있으면 건너뛰고(`skipped`) 색인에는 넣는다(이후 `prune`·`update`가 정리).
  - 없으면 상위 폴더를 만들고 `atomicWrite`한다. 레코드 버전이 활성 버전과 다르면 활성 키로 다시 봉인한다(설계 7.1 "다음 갱신 때 새 버전으로"를 복원 시점에 한다).

- [ ] **Step 1: 테스트 작성 → 실패 확인**

`helpers.ts`의 `startEngine`은 그대로 쓰고, `tmpPair()`에 `ignored` 폴더를 더한 `tmpTriple()`을 만든다. `test/vault.test.ts` 항목:

```ts
test('an ignored small file is vaulted on change and restored into a fresh workspace', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  await putPlain(t.ws, '.gitignore', '.env\n');
  const { engine } = startEngine(t, keys);
  await engine.initialLoad();
  engine.enableVault({ root: t.ignored, excludes: DEFAULT_VAULT_EXCLUDES, maxBytes: DEFAULT_VAULT_MAX_BYTES });
  await engine.restoreVault();
  await engine.fullRescan();
  await putPlain(t.ws, '.env', 'TOKEN=abc\n');
  engine.enqueueWorkspace('.env');
  await engine.idle();

  const names = await fsp.readdir(t.ignored);
  expect(names).toEqual([vaultFileName(keys.nameKey, '.env')]);
  const bytes = await fsp.readFile(join(t.ignored, names[0]));
  expect(bytes.includes(Buffer.from('.env'))).toBe(false);
  expect(bytes.includes(Buffer.from('TOKEN'))).toBe(false);
  expect(await listTree(t.repo)).toHaveLength(1); // .gitignore만

  await engine.dispose();
  const fresh = await tmpPairSharing(t); // 같은 repo·ignored, 빈 ws
  const second = startEngine(fresh, keys);
  await second.engine.initialLoad();
  second.engine.enableVault({ root: t.ignored, excludes: DEFAULT_VAULT_EXCLUDES, maxBytes: DEFAULT_VAULT_MAX_BYTES });
  expect(await second.engine.restoreVault()).toEqual({ restored: 1, skipped: 0, kept: 0, missingVersions: [] });
  expect(await readText(join(fresh.ws, '.env'))).toBe('TOKEN=abc\n');
});
```

(`tmpPairSharing`은 helpers에 더한다. 두 번째 엔진은 `.gitignore`가 저장소에 있으므로 초기 적재로 받는다.)

나머지 항목:
- `isVaultExcluded`: `.venv/lib/a.py`(조각), `pkg/node_modules/x`(조각), `data/raw`(경로 항목) → 참. `data/rawer`, `venv2/a` → 거짓.
- 제외 폴더 `.venv/lib/a.py`(무시 대상)는 보관하지 않는다. 사용자 제외 항목(`config.excludes`에 `cache/x`)도 같다.
- `maxBytes` 초과 파일 두 개 → 보관 없음, `onSkipped`는 세션에서 한 번.
- `maxFiles: 2`에서 무시 파일 세 개 → 레코드 둘, `onSkipped('too-many')` 한 번.
- 무시된 폴더 `secrets/`(`.gitignore`에 `secrets/`) 아래 `a.txt`, `b/c.txt` → 레코드 둘. 폴더를 지우고 `enqueueWorkspace('secrets')` → 레코드 0.
- `.env`를 지우고 `enqueueWorkspace('.env')` → 레코드 0.
- 이벤트 없이 지워진 경로는 `fullRescan` 뒤 레코드 0(`prune`).
- 추적 중인 무시 파일(저장소에 이미 있는 경로)은 일반 동기화되고 보관소에 없다.
- `.gitignore`에서 규칙을 빼면 다음 `fullRescan` 뒤 그 파일은 저장소에 쓰이고 레코드는 지워진다.
- 복원 때 작업 공간에 같은 경로가 있으면 덮어쓰지 않는다(`skipped: 1`, 내용 유지).
- v1 레코드를 활성 v2 엔진으로 복원 → 내용 복원, 레코드 헤더 버전이 2.
- 키 없는 레코드 → 남고 `kept: 1, missingVersions: [1]`. 이 레코드는 `prune`이나 다른 경로의 갱신으로 지워지지 않는다.
- 보관소 경로를 바꾼 레코드(파일 이름 교체) → `DecryptionError`로 `kept`.
- 크기·mtime이 같으면 다시 쓰지 않는다(`faultyFs`의 `calls`에 `/ignored` 쓰기가 늘지 않음).
- `engine.dispose()` 뒤 훅이 부른 갱신은 쓰지 않는다(보호된 `fs`).
- `enableVault` 전에는 무시 파일 변경이 보관소에 아무것도 쓰지 않는다.

Run: `pnpm --filter @sbuild/sync exec vitest run test/vault.test.ts` → FAIL.

- [ ] **Step 2: `vault.ts`와 엔진 훅 구현 → 통과**

Run: `pnpm --filter @sbuild/sync test` → 기존 엔진 테스트 포함 PASS. `pnpm typecheck` → PASS.

- [ ] **Step 3: 커밋, PR, 리뷰, 병합**

```bash
git commit -m "feat(sync): 무시 파일 보관소와 엔진 훅"
```

---

## Task 3: 프로토콜·`schrodinger.yml` 파서·작업 공간 확장

**Files:**
- Create: `packages/ext-protocol/src/project-config.ts`, `packages/ext-protocol/test/project-config.test.ts`, `packages/ext-protocol/vitest.config.ts`
- Modify: `packages/ext-protocol/src/index.ts`, `packages/ext-protocol/package.json`
- Modify: `packages/ext-workspace/src/session.ts`, `packages/ext-workspace/src/extension.ts`, `packages/ext-workspace/package.json`(0.2.0)
- Modify: `packages/ext-workspace/test/session.test.ts`, `packages/ext-workspace/test/wire.test.ts`

**Interfaces (`@sbuild/ext-protocol`):**

```ts
export const WS = {
  ...,
  // ({ untitled: UntitledDraft[] }) => SaveDraftsResult. WS.stop 전에 부른다.
  saveDrafts: 'sbuild.ws.saveDrafts',
} as const;
export const DRAFTS_ROOT = '/drafts';
export const IGNORED_ROOT = '/ignored';
export const MAX_IGNORED_MAX_BYTES = 100 * 1024 * 1024;

export interface StartMeta { projectId: string; activeVersion: number; versions: number[]; ignoredMaxBytes: number }
export interface StartResult {
  files: number; pendingVersions: number[]; issues: number;
  drafts: { restored: number; copies: number; kept: number };
  ignored: { restored: number; kept: number };
}
export interface UntitledDraft { name: string; text: string }
export interface SaveDraftsArgs { untitled: UntitledDraft[] }
export interface SaveDraftsResult { saved: number; failed: number }

// project-config.ts
export const PROJECT_CONFIG_FILE = 'schrodinger.yml';
export const MAX_PROJECT_CONFIG_BYTES = 64 * 1024;
export type DevImageSpec = { kind: 'builtin'; lang: 'go' | 'python' } | { kind: 'image'; ref: string };
export interface ProjectConfig { devImage?: DevImageSpec; ignoredExclude: string[]; unknownKeys: number }
export class ProjectConfigError extends Error {
  constructor(readonly field: 'yaml' | 'root' | 'devImage' | 'ignoredVault' | 'ignoredVault.exclude' | 'size');
}
export function parseProjectConfig(text: string): ProjectConfig;
export function isImageRef(value: string): boolean;
```

**파서 규칙:**
- `Buffer.byteLength(text) > MAX_PROJECT_CONFIG_BYTES` → `size`.
- `parseDocument(text, { uniqueKeys: true })`. `doc.errors`가 있으면 `yaml`. `doc.toJS({ maxAliasCount: 0 })`가 던지면(별칭) `yaml`.
- 루트가 `null`(빈 파일)이면 빈 설정. 매핑이 아니면 `root`.
- `devImage`: 문자열만. `go`·`python`은 내장. 그 밖에는 `isImageRef`가 참이고 255자 이하일 때 바꾼 이미지. 아니면 `devImage`.
- `isImageRef`: `^(?:[a-z0-9][a-z0-9.-]*(?::\d{1,5})?/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`. `-`로 시작할 수 없으므로 Docker 옵션으로 읽히지 않는다.
- `ignoredVault`: 매핑만(아니면 `ignoredVault`). `exclude`: 문자열 목록, 최대 100개(아니면 `ignoredVault.exclude`). 항목마다 앞뒤 공백과 끝의 `/`를 떼고, 빈 문자열·`/` 시작·역슬래시·NUL·`..` 조각·빈 조각·255자 초과면 `ignoredVault.exclude`.
- 루트와 `ignoredVault`의 그 밖의 키는 `unknownKeys`에 센다. 키 이름은 돌려주지 않는다.

**작업 공간 확장:**

```ts
// session.ts
export function takeStartArgs(args): TakenStart; // + ignoredMaxBytes: 0 이상 MAX_IGNORED_MAX_BYTES 이하 정수, 없으면 TypeError
/** 문서 URI 문자열 → 마지막으로 깨끗했을 때 텍스트의 sha256 hex. */
export class CleanHashes {
  noteClean(uri: string, text: string): void;
  forget(uri: string): void;
  baseOf(uri: string): string | undefined;
}
export interface DocSnapshot { uri: string; scheme: string; path: string; isDirty: boolean; text: string }
/** dirty한 file 문서(작업 공간 안, 루트 제외) + 인자로 온 제목 없는 편집기. 형식이 틀린 항목은 버린다. */
export function draftInputs(docs: readonly DocSnapshot[], hashes: CleanHashes, raw: unknown): DraftInput[];
/** /repo의 버전은 그대로(실패도 그대로), /drafts·/ignored는 없거나 읽지 못하면 빈 목록. 합쳐 정렬, 중복 없음. */
export async function scanAllVersions(
  projectId: string,
  roots?: { repo: string; drafts: string; ignored: string },
  scan?: (root: string, projectId: string) => Promise<number[]>,
): Promise<number[]>;

export interface ControllerDeps {
  ...,
  draftsRoot?: string;   // 기본 DRAFTS_ROOT
  ignoredRoot?: string;  // 기본 IGNORED_ROOT
  /** 작업 공간의 schrodinger.yml 텍스트. 없으면 undefined. */
  readProjectConfig?(): Promise<string | undefined>;
  showInfo(message: string): void;
}
// WorkspaceController에 추가
saveDrafts(inputs: readonly DraftInput[]): Promise<SaveDraftsResult>;
```

- `EngineLike`에 `enableVault`, `restoreVault`를 더한다.
- `startSession` 순서:
  1. 엔진 생성, `initialLoad`
  2. `readProjectConfig` → `parseProjectConfig`. 실패하면 작업 공간 쪽 경고 "schrodinger.yml을 읽지 못해 기본 보관 제외 목록만 씁니다."
  3. `enableVault({ root: ignoredRoot, excludes: [...DEFAULT_VAULT_EXCLUDES, ...config.ignoredExclude], maxBytes: meta.ignoredMaxBytes, onSkipped })`, `restoreVault()`
  4. 감시 시작, `fullRescan`
  5. `new DraftStore({ draftsRoot, workspaceRoot, projectId, keys }).restore()`
  6. 되살린 것이 있으면 작업 공간 쪽 알림(평문 경로, 각 목록 최대 10개):
     - "저장하지 않았던 수정 N개를 되살렸습니다: …"
     - "원래 파일이 바뀌어 사본으로 남겼습니다: … → …"
     - "임시본 N개는 키를 받지 못했거나 읽지 못해 남겨 두었습니다. 다음 편집 시작 때 다시 시도합니다."
  7. `StartResult`에 개수만 담는다.
- `onSkipped` 경고(세션에 한 번): "무시 파일 <경로>은(는) <기준>을 넘어 보관하지 않습니다. 편집 세션이 끝나면 사라집니다." `too-many`는 "무시 파일이 1만 개를 넘어 나머지는 보관하지 않습니다."
- `saveDrafts`: 직렬 체인 안에서 세션이 있으면 그 세션의 `DraftStore.write`, 없으면 `{ saved: 0, failed: inputs.length }`. 잠긴 뒤에는 쓰지 않는다.
- `STOP_DRAIN_TIMEOUT_MS = 8_000`.

`extension.ts`:
- 활성화 때 열린 문서 중 dirty하지 않은 것을 `noteClean`. `onDidOpenTextDocument`(dirty 아니면), `onDidSaveTextDocument`, `onDidChangeTextDocument`(변경 뒤 dirty 아니면: 되돌림·디스크 재적재), `onDidCloseTextDocument`(`forget`)를 연결한다. 키는 `uri.toString()`.
- `WS.saveDrafts`: `guarded`로 감싼다. `vscode.workspace.textDocuments`를 `DocSnapshot`으로 바꿔 `draftInputs(docs, hashes, args)` → `ctl.saveDrafts`.
- `WS.scanVersions`: `scanAllVersions(parseProjectId(args))`.
- `readProjectConfig`: `/workspace/schrodinger.yml`을 `MAX_PROJECT_CONFIG_BYTES + 1`바이트까지만 읽는다. 없으면 undefined.

- [ ] **Step 1: ext-protocol 테스트 환경과 파서 테스트 → 실패 확인**

`packages/edit-client/vitest.config.ts`와 같은 형태로 `vitest.config.ts`를 만들고 `package.json`에 `"test": "vitest run"`과 의존성을 더한다. `test/project-config.test.ts` 항목:
- 빈 문자열·주석만 → `{ ignoredExclude: [], unknownKeys: 0 }`(devImage 없음)
- `devImage: python` → 내장 python. `devImage: registry.local:5000/team/dev-go:1.2` → 바꾼 이미지. `devImage: ghcr.io/a/b@sha256:<64 hex>` → 바꾼 이미지.
- `devImage: -rm`, `devImage: Upper/x`, `devImage: 'a b'`, `devImage: 3`, 256자 → `ProjectConfigError('devImage')`
- `ignoredVault: { exclude: [data/raw/, ' .cache '] }` → `['data/raw', '.cache']`
- `exclude`에 `../x`, `/abs`, `a\b`, `a//b`, `''`, 숫자, 101개 → `ignoredVault.exclude`
- `ignoredVault: [1]` → `ignoredVault`
- `foo: 1`, `ignoredVault: { exclude: [], bar: 2 }` → `unknownKeys: 2`
- 별칭(`a: &x 1\nb: *x`) → `yaml`. 중복 키 → `yaml`. 문법 오류 → `yaml`. 루트가 목록 → `root`. 64KiB 초과 → `size`.
- 오류 메시지에 입력 값이 들어가지 않는다(`err.message`에 입력 문자열이 없음).

Run: `pnpm --filter @sbuild/ext-protocol test` → FAIL.

- [ ] **Step 2: 파서·프로토콜 구현 → 통과**

`encodeStartArgs`에 `ignoredMaxBytes`를 더한다. 루트 `package.json`의 `test`가 이 패키지를 포함하는지 확인한다.

- [ ] **Step 3: 작업 공간 확장 테스트 → 실패 확인**

`test/session.test.ts`에 더할 항목(가짜 엔진은 `enableVault`·`restoreVault` 호출 순서를 기록한다):
- `takeStartArgs`: `ignoredMaxBytes` 없음, 음수, 소수, 상한 초과 → TypeError이고 받은 키 버퍼가 모두 0이다.
- 시작 순서: `initialLoad` → `enableVault`(기본 제외 + yml 항목, `maxBytes`가 메타 값) → `restoreVault` → 감시 → `fullRescan` → 임시본 복원.
- yml이 틀리면 경고 한 번, 기본 제외 목록만.
- 실제 임시 폴더로: `start` → `saveDrafts([{ plainRel: 'a.txt', text: 'x', baseHash }])` → `stop` → 새 컨트롤러 `start` → `StartResult.drafts`가 `{ restored: 1, copies: 0, kept: 0 }`이고 `a.txt` 내용이 `x`.
- `saveDrafts`가 세션 없이 불리면 `{ saved: 0, failed: n }`. `stop`과 동시에 불려도 키를 지운 뒤에는 쓰지 않는다(직렬 순서).
- `StartResult`·`SaveDraftsResult`의 모든 값이 숫자이거나 숫자 배열이다(평문 없음).
- `CleanHashes`: 기록·덮어쓰기·잊기.
- `draftInputs`: dirty file 문서만, 작업 공간 밖·루트·`untitled` 스킴 문서는 버린다. 인자의 `untitled`는 `name`·`text`가 문자열인 항목만, 최대 100개.
- `scanAllVersions`: 저장소 스캔 실패는 그대로 던진다. `/drafts`·`/ignored` 실패는 무시한다. 합집합 정렬.

`test/wire.test.ts`: `encodeStartArgs` 결과의 메타에 `ignoredMaxBytes`가 있고 키는 여전히 최상위 인자다.

Run: `pnpm --filter sbuild-workspace test` → FAIL.

- [ ] **Step 4: 구현 → 통과, 버전 0.2.0**

Run: `pnpm --filter sbuild-workspace test`, `pnpm typecheck`, `pnpm build` → PASS.

- [ ] **Step 5: 서버 이미지 빌드 확인**

Run: `docker build -f docker/server.Dockerfile -t sbuild-server:b2-check .` → 성공. 확인 뒤 `docker image rm sbuild-server:b2-check`(이 단계가 만든 이미지만 지운다).

- [ ] **Step 6: 커밋, PR, 리뷰, 병합**

```bash
git commit -m "feat(ext-workspace): 임시본 저장·복원, 무시 파일 보관소 연결, schrodinger.yml 제외 목록"
```

---

## Task 4: UI 확장 — 데이터 폴더, `schrodinger.yml`로 이미지 결정

**Files:**
- Create: `packages/ext-ui/src/project-config-host.ts`, `packages/ext-ui/test/project-config-host.test.ts`
- Modify: `packages/ext-ui/src/container.ts`, `packages/ext-ui/src/docker.ts`, `packages/ext-ui/src/local-window.ts`, `packages/ext-ui/src/container-window.ts`, `packages/ext-ui/src/prompt-ids.ts`, `packages/ext-ui/package.json`
- Modify: `packages/ext-ui/test/container.test.ts`

**Interfaces:**

```ts
// container.ts
export class UnsupportedDataPathError extends Error {}
/** <base>/SchrodingerBuild/{drafts,ignored}/<projectId>/<cloneId>. base = LOCALAPPDATA, 없으면 ~/.local/share. */
export function hostDataDirs(p: { projectId: string; cloneId: string; localAppData?: string; home: string }): { drafts: string; ignored: string };
export function runArgs(p: { ...기존, draftsPath: string; ignoredPath: string }): string[];
//   /repo 마운트 바로 뒤에 type=bind,source=<draftsPath>,target=/drafts 와 ...target=/ignored.
//   draftsPath·ignoredPath에 쉼표·따옴표·제어 문자가 있으면 UnsupportedDataPathError.
export type DevImageChoice =
  | { kind: 'builtin'; lang: DevImage; source: 'yml' | 'git' }
  | { kind: 'image'; ref: string }
  | { kind: 'ask' };
/** 우선순위: yml → git 설정 → 묻기. */
export function chooseDevImage(yml: DevImageSpec | undefined, git: DevImage | undefined): DevImageChoice;
export const LANG_LABEL = 'io.sbuild.lang';
/** `docker image inspect --format '{{json .Config.Labels}}'` 출력 → 개발 이미지 여부와 언어. */
export function devImageLabels(json: string): { dev: boolean; lang: DevImage | undefined };

// docker.ts
export async function imageLabels(ref: string): Promise<{ dev: boolean; lang: DevImage | undefined } | undefined>;
export async function containerLang(name: string): Promise<DevImage | undefined>; // 컨테이너 Config.Labels
export async function pullImage(ref: string): Promise<boolean>;                   // 600초, 출력은 버린다
export async function removeContainer(name: string, timeoutMs?: number): Promise<boolean>;

// project-config-host.ts
export type HostConfigRead =
  | { kind: 'none' }
  | { kind: 'ok'; config: ProjectConfig }
  | { kind: 'invalid'; field: ProjectConfigError['field'] }
  | { kind: 'unreadable' };
/** <clonePath>/<encryptPath(nameKey, 'schrodinger.yml')>를 읽어 복호화·파싱한다. 키 버퍼는 건드리지 않는다. */
export async function readProjectConfigFile(p: {
  clonePath: string; projectId: string; nameKey: Buffer;
  keyFor(version: number): Promise<Buffer | undefined>;
}): Promise<HostConfigRead>;
```

**`startEditingOnce` 새 순서:**
1. 보호 저장소 확인, 컨테이너 연결 확장 확인(그대로)
2. git 설정 읽기, 서버, 클론 ID, 클론 ID 충돌 확인(그대로. 이미지 선택은 아직 하지 않는다)
3. 편집 세션 토큰(`obtainToken`)
4. `client.currentKeys(token)` → `readProjectConfigFile`. 파일의 버전이 활성 버전과 다르면 `keyFor`가 `client.keyVersion(token, v)`를 부른다. 받은 키(활성 DEK, 이름용 키, 이전 버전)는 `finally`에서 모두 `zeroize`한다.
   - `invalid` → 알림 `projectConfigInvalid`("schrodinger.yml이 올바르지 않아(<필드>) 기본 설정으로 시작합니다."), yml 없이 진행
   - `unreadable` → 알림 `projectConfigUnreadable`, yml 없이 진행
   - `unknownKeys > 0` → 알림 `projectConfigUnknownKeys`(개수만)
   - 키 요청이 실패하면 기존 키 오류 처리와 같이 멈춘다(`tokenCheckFailed`).
5. `chooseDevImage(config?.devImage, gitConfig.devImage)`. `ask`면 `pickDevImage`.
6. `hostDataDirs` → `runArgs`(`UnsupportedDataPathError`면 알림 `unsupportedDataPath`)
7. `writeSbuildConfig`: `devImage`는 고르기로 정했을 때만 쓴다. 그 밖에는 기존 값을 그대로 둔다.
8. Docker:
   - 내장: 지금과 같다(빌드, `isDevImage`).
   - 바꾼 이미지: 없으면 `pullImage`(실패 → `customImagePullFailed`). 그 뒤 `imageLabels`가 `dev && lang !== undefined`가 아니면 `customImageRejected`("schrodinger.yml의 개발 이미지는 SchrodingerBuild 기본 이미지를 바탕으로 해야 합니다(라벨 io.sbuild.dev-image, io.sbuild.lang).")로 멈춘다.
   - 데이터 폴더 두 개를 `mkdir -p`. 실패하면 `dataDirFailed`.
9. 나머지(정리, 실행, Machine 설정, 기록, 창 전환)는 그대로.

**컨테이너 창:**
- `ensureLanguageExtension`은 git 설정 대신 `containerLang(name)`을 쓴다. 라벨이 없으면 기록하고 건너뛴다.
- `WS.start` 메타에 `ignoredMaxBytes`(설정 `sbuild.ignoredMaxBytes`, 정수가 아니거나 범위 밖이면 기본값)를 넣는다. 로그에 `drafts`·`ignored` 개수를 더한다.

**설정(`package.json` `contributes.configuration`):**

```json
"sbuild.ignoredMaxBytes": {
  "type": "integer", "default": 1048576, "minimum": 0, "maximum": 104857600, "scope": "machine",
  "description": "편집 세션이 끝나도 남길 .gitignore 대상 파일의 최대 크기(바이트). 0이면 보관하지 않습니다."
}
```

**알림 ID 추가:** `projectConfigInvalid`, `projectConfigUnreadable`, `projectConfigUnknownKeys`, `customImagePullFailed`, `customImageRejected`, `unsupportedDataPath`, `dataDirFailed`.

- [ ] **Step 1: 테스트 → 실패 확인**

`test/container.test.ts`에 더할 항목:
- `runArgs`: `/repo` 마운트 바로 뒤에 `/drafts`, `/ignored` 바인드 마운트가 이 순서로 있다. 그 밖의 인자는 B1과 같다(기존 스냅샷 비교를 갱신). 경로에 `,`·`"`·`\n`이 있으면 `UnsupportedDataPathError`.
- `hostDataDirs`: `LOCALAPPDATA`가 있으면 그 아래, 없으면 `~/.local/share` 아래. 프로젝트 ID와 클론 ID가 경로 조각으로 들어간다.
- `chooseDevImage`: yml 내장 > git, yml 이미지 > git, yml 없음 → git, 둘 다 없음 → `ask`.
- `devImageLabels`: `{"io.sbuild.dev-image":"1","io.sbuild.lang":"go"}` → `{ dev: true, lang: 'go' }`. 라벨 `null`, 값 `"0"`, 언어 `"rust"`, 잘못된 JSON → `dev`나 `lang`이 거짓·없음.

`test/project-config-host.test.ts`(실제 `@sbuild/crypto`, 임시 폴더):
- 파일 없음 → `none`
- 활성 버전으로 암호화한 yml → `ok`, 값 일치
- 이전 버전으로 암호화한 yml → `keyFor(1)` 호출, `ok`
- `keyFor`가 undefined → `unreadable`. 변조·다른 프로젝트·평문 → `unreadable`
- 틀린 yml → `invalid`(필드 포함)
- 64KiB 초과 평문 → `invalid`(`size`)

Run: `pnpm --filter sbuild-ui test` → FAIL.

- [ ] **Step 2: 구현 → 통과**

`local-window.ts`, `container-window.ts`의 연결 부분은 Step 6 실측(Task 5)에서 확인한다.

Run: `pnpm --filter sbuild-ui test`, `pnpm typecheck`, `pnpm build` → PASS.

- [ ] **Step 3: 커밋, PR, 리뷰, 병합**

```bash
git commit -m "feat(ext-ui): 임시본·보관소 폴더 마운트, schrodinger.yml로 개발 이미지 결정"
```

---

## Task 5: UI 확장 — 세션 종료의 임시본과 30초 상한, 제목 없는 편집기 막기

**Files:**
- Create: `packages/ext-ui/src/untitled.ts`, `packages/ext-ui/test/untitled.test.ts`
- Modify: `packages/ext-ui/src/end-session.ts`, `packages/ext-ui/src/container-window.ts`, `packages/ext-ui/src/extension.ts`, `packages/ext-ui/src/prompt-ids.ts`, `packages/ext-ui/src/dev-queue.ts`
- Modify: `packages/ext-ui/test/dev-queue.test.ts`, `packages/ext-ui/test/notices.test.ts`(있으면 알림 ID 목록)

**Interfaces:**

```ts
// end-session.ts
export const END_DRAFTS_TIMEOUT_MS = 5_000;
export const WS_STOP_TIMEOUT_MS = 10_000;
export const END_REMOVE_TIMEOUT_MS = 10_000;
export const END_CLEANUP_BUDGET_MS = END_DRAFTS_TIMEOUT_MS + WS_STOP_TIMEOUT_MS + END_REMOVE_TIMEOUT_MS;
/** container_gone·workspace_lost에서는 작업 공간 확장이 없거나 믿을 수 없어 쓰지 않는다. */
export function writesDrafts(reason: EndSessionReason): boolean;

// untitled.ts
export function untitledAction(doc: { textLength: number }): 'close' | 'warn';
```

**`endSession` 새 순서:**
1. 루프 멈춤
2. `stopped`이면 `saveFiles`(그대로)
3. `writesDrafts(reason)`이면 `WS.saveDrafts({ untitled })`를 `END_DRAFTS_TIMEOUT_MS` 안에서. `untitled`는 `vscode.workspace.textDocuments` 중 스킴 `untitled`이고 내용이 있는 것의 `{ name: <URI 경로 마지막 조각>, text }`. 결과는 개수만 기록(`drafts saved=N failed=M`). 시간 초과나 오류면 기록하고 계속한다.
4. `container_gone`이 아니면 `WS.stop`(`WS_STOP_TIMEOUT_MS`)
5. dirty 편집기 되돌리고 닫기(그대로)
6. `removeContainer(name, END_REMOVE_TIMEOUT_MS)`
7. 토큰, 8. 상태(그대로)
9. `session ended: <reason> cleanup=<ms> ms`(1번 직전부터 잰 시간)를 기록하고 `openFolder`

**`confirmStop` 제거:** `requestStop`은 묻지 않고 `end('stopped')`. `untitledModal` 알림 ID와 버튼, `dev-queue.ts` 기본 답의 `untitledModal`을 지운다. `dev-queue.test.ts`에서 이 ID를 쓰는 테스트는 다른 버튼 알림(`detectNotice`)으로 바꾼다.

**제목 없는 편집기 막기(`container-window.ts`의 `watchUntitled`를 바꾼다):**
- `vscode.window.tabGroups.onDidChangeTabs`와 `vscode.workspace.onDidOpenTextDocument`에서, 스킴 `untitled`인 탭마다 그 문서를 찾아 `untitledAction({ textLength })`.
  - `close`: `tabGroups.close(tab, true)`. 창마다 한 번 알림 `untitledClosed`("SchrodingerBuild: 제목 없는 편집기는 이 PC에 암호화되지 않은 백업을 남겨서 닫았습니다. 작업 폴더 안에 파일로 만드세요."). 로그 `untitled editor closed`.
  - `warn`: 기존 `untitledBackup` 경고(창마다 한 번).
- 세션 종료가 시작되면 감시를 멈춘다(그대로).
- 알림 ID 추가 `untitledClosed`.

**정리 판단 시각 기록:** 연락 두절 판정은 이미 `ending the editing session: unreachable`으로 남는다. 로그 줄에 시각이 없으면 `ctx.log`의 형식을 바꾸지 말고 이 줄에만 `at=<ISO>`를 더한다. Task 6의 측정이 판정에서 정리 끝까지의 시간을 이 두 줄로 잰다.

**개발 빌드 전용 훅:** `extension.ts`의 `if (DEV)` 분기에서 `ctx.devEndSession = (reason) => containerWindow?.end(reason)`을 둔다(`UiContext`에 선택 필드). 기본 빌드에는 없다(Task 6의 `endNow` 단계가 쓴다).

- [ ] **Step 1: 테스트 → 실패 확인**

- `END_CLEANUP_BUDGET_MS <= 30_000`
- `writesDrafts`: `stopped`·`expired`·`revoked`·`unreachable` → 참, `container_gone`·`workspace_lost` → 거짓
- `untitledAction({ textLength: 0 })` → `close`, `1` → `warn`
- `MESSAGE_IDS`에 `untitledModal`이 없고 `untitledClosed`가 있다. `BUTTONS`에 `untitledModal`이 없다.
- `parseQueue`가 `defaults`에 `untitledModal`이 있는 큐를 알 수 없는 ID로 거부한다(B1 동작과 같은 오류 형식).

Run: `pnpm --filter sbuild-ui test` → FAIL.

- [ ] **Step 2: 구현 → 통과**

Run: `pnpm --filter sbuild-ui test`, `pnpm typecheck`, `pnpm build` → PASS. `pnpm --filter sbuild-ui package`로 만든 기본 빌드 `dist/extension.cjs`에 `SBUILD_DEV_SCRIPT`와 `devEndSession`이 0건인지 확인한다.

- [ ] **Step 3: 에디터 실측(Cursor, 격리 프로필)**

B1 Task 5 Step 6과 같은 방식(scripts/e2e/README의 준비·실행 순서, 온프레미스 compose)으로 개발 빌드를 띄워 다음을 확인한다. 결과는 PR 본문에 적는다. 하나라도 실패하면 고친 뒤 다시 잰다.
1. `schrodinger.yml` 없음 + git 설정 `go` → 컨테이너 시작, `docker inspect`의 마운트에 `/drafts`·`/ignored`가 있고 호스트 폴더가 만들어졌다.
2. 작업 공간 확장 0.2.0이 설치되고 `WS.start`가 성공한다. 로그에 `drafts`·`ignored` 개수가 나온다.
3. (B1 회귀) 파일 하나를 고친 직후 `stopEditing` → 다시 시작해 그 내용이 보이고 `drafts saved=0`이다(`saveFiles`가 먼저 저장).
4. 내용이 있는 제목 없는 편집기를 연 채 `stopEditing` → 다시 시작 → 루트에 `Untitled-1.sbuild-draft-*`가 있고 내용이 같다. 원격 확장 호스트가 아니라 UI 확장이 내용을 넘겼음을 로그(`drafts saved=1`)로 확인한다.
5. 빈 제목 없는 편집기를 열면 2초 안에 닫히고 `untitledClosed` 알림이 한 번 뜬다.
6. `stopEditing`의 `session ended … cleanup=` 값이 30000 이하다.

- [ ] **Step 4: 커밋, PR, 리뷰, 병합**

```bash
git commit -m "feat(ext-ui): 세션 종료 때 임시본 저장, 정리 상한 25초, 제목 없는 빈 편집기 닫기"
```

---

## Task 6: 끝까지 도는 실측, 보고서, 문서

**Files:**
- Modify: `packages/ext-ui/src/dev-queue.ts`, `packages/ext-ui/src/dev-harness.ts`, `packages/ext-ui/test/dev-queue.test.ts`
- Modify: `scripts/e2e/onprem.mjs`, `scripts/e2e/README.md`
- Create: `docs/superpowers/reports/2026-11-0X-m2b2-e2e.md`(측정 끝난 날짜)
- Modify: 설계, `docs/extension.md`, README.md / README.ko.md(문서 링크)

### Step 1: 하네스·스크립트 추가

하네스 단계(개발 빌드만):
- `editCanary { path }`: `canaryWrite`가 `SecretStorage`에 둔 내용으로 그 파일의 버퍼를 바꾸고 저장하지 않는다. 내용은 로그에 남기지 않는다.
- `openUntitled { content } | { canary: true }`: 둘 중 하나. `canary`면 canary 내용으로 연다.
- `canaryWrite { dir? }`: 지정한 폴더 아래에 canary 이름·내용 파일을 만든다(무시 폴더 측정용).
- `endNow { reason: 'expired' | 'revoked' | 'unreachable' }`: `ctx.devEndSession(reason)`. 바로 앞 단계의 편집이 자동 저장되기 전에 세션을 끝내 "원래 파일에 되살림"을 결정적으로 잰다.
- `hostFiles { dir: 'drafts' | 'ignored' }`: 이 클론의 호스트 데이터 폴더의 파일 수와 헤더 DEK 버전별 개수. 이름은 남기지 않는다.
- `repoVersion { path }`(컨테이너 창): 그 평문 경로의 저장소 파일 헤더 DEK 버전. 세션 키로 경로를 암호화해 찾고 키는 바로 지운다.
- `untitledCount`: 열린 제목 없는 탭 수.
- `conflictCopies`에 `kind?: 'conflict' | 'draft'`(기본 `conflict`)와 `matchCanary?: true`. `matchCanary`면 사본 해시 대신 canary 내용과 같은지(참·거짓)만 남긴다.
- 조건 `fileMatchesCanary { path }`: 그 파일 내용이 canary 내용과 같은지. canary 내용의 해시도 로그에 남기지 않는다.
- `PROFILE_DIRS`에 `Backups`를 더한다.
- 각 단계의 파서 테스트를 `dev-queue.test.ts`에 더한다.

`onprem.mjs`:
- `admin remove-member <account>`, `admin add-member <account>`(`DELETE`/`POST /admin/projects/:id/members`). 응답 시각(`at=ms`)을 찍는다.
- 사용법 문구와 README 갱신.

측정용 이미지(측정 뒤 지운다):
- `sbuild-e2e-custom:1`: `FROM sbuild-dev-go:<ui 버전>` + `RUN true`. 라벨이 상속된다.
- 라벨 없는 이미지: 로컬에 있는 `golang:1.24-bookworm`을 그대로 쓴다(새로 받지 않는다).

### Step 2: 측정 (Cursor)

모든 측정은 B1과 같이 온프레미스 compose(`node scripts/e2e/onprem.mjs up`)와 격리 프로필에서 한다. 기대와 다르면 원인을 찾아 고치고, 고친 뒤 같은 측정과 영향받는 앞 측정을 다시 한다. 고칠 수 없으면 실패로 기록하고 요청자에게 보고한다. 값은 로그에서 읽은 것만 적고, 재지 못한 것은 "NOT MEASURED"로 적는다.

| ID | 설계 | 절차 | 통과 기준 |
|---|---|---|---|
| N1 | 11.5 만료 | TTL 180초. 제목 없는 편집기(canary) + 디스크와 어긋난 dirty 파일(아래 주) → 만료 대기 → TTL 복원 → 재시작 | `hostFiles drafts` 2건(만료 뒤), 재시작 뒤 `Untitled-*.sbuild-draft-*`가 canary와 같고(`matchCanary`) `<파일>.sbuild-draft-*`의 해시가 기대값, `hostFiles drafts` 0건 |
| N2 | 11.5 폐기 + 11.6 키 교체 | dev1 편집 중 제목 없는 편집기(canary) → `admin remove-member dev1`(폐기 + 키 교체) → `add-member dev1` → 재시작 → 파일 하나 저장 | 끝난 이유 `revoked`, 임시본 헤더 버전 = 이전 버전, 재시작 뒤 복원, 새로 저장한 파일의 `repoVersion` = 새 버전 |
| N3 | 11.5 연락 두절 | 제목 없는 편집기(canary) → `docker compose -p sbuild-e2e stop server` → 판정 → `start server` → 재시작 | 판정 270초±10초, 판정에서 `session ended`까지 30초 이하, 복원 |
| N4 | 11.7 | 제목 없는 편집기(canary) → `admin disable dev1` → 재시작 시도 → `enable` → 재시작 | 비활성 동안 로그인이 거부되고 `hostFiles drafts`가 그대로, `enable` 뒤 복원 |
| N5 | D4 원래 파일 | `editUnsaved` 직후 같은 단계 묶음에서 `endNow expired` → 재시작 | 원래 파일 해시 = 편집 내용, `conflictCopies kind=draft` 0건 |
| N6 | 11.8 보관 | `.gitignore`에 `.env`, `.venv/`, `big.bin`, `data/`, `ignored-canary/`. `schrodinger.yml`에 `ignoredVault.exclude: [data]`. `.env`, `.venv/x.py`, 2MiB `big.bin`, `data/x`, `canaryWrite {dir: ignored-canary}` → `stopEditing` → 재시작 | `.env`와 canary 파일만 되살아남, 크기 초과 알림 한 번(작업 공간 쪽), `hostFiles ignored` 2건 |
| N7a | 11.8 1초 안 강제 종료 | `editCanary` → `mark` → 외부 스크립트가 mark를 보고 1초 안에 격리 인스턴스 프로세스 트리 강제 종료 → 5분 대기 → 재시작 | 컨테이너 5분 안에 사라짐. 편집 내용이 보이는지, `Backups` canary 건수를 그대로 기록 |
| N7c | 11.8 제목 없는 편집기 | 제목 없는 편집기(canary) 연 채 강제 종료 | `Backups` canary 건수를 기록(D5의 남은 위험) |
| N8 | D5 | 빈 제목 없는 편집기 열기, 내용 있는 편집기 열기 | 빈 것은 2초 안에 `untitledCount` 0과 `untitledClosed`, 내용 있는 것은 남고 `untitledBackup` |
| N9 | yml | (a) git 설정 `go` + yml `devImage: python` → 언어 검사 python (b) yml `devImage: sbuild-e2e-custom:1` → 시작, 언어 go (c) yml `devImage: golang:1.24-bookworm` → `customImageRejected`, 컨테이너 없음 (d) 틀린 yml → `projectConfigInvalid`, 기본으로 시작 | 각 기대대로. UI 로그에 이미지 이름과 yml 내용이 없음(`secretScan`이 아니라 출력 채널 로그 파일에서 측정용 이미지 이름 문자열 검색으로 확인) |
| N10 | 정리 상한 | N1·N2·N3·`stopEditing`의 `cleanup=` 값 | 모두 30000 이하 |
| N11 | 누출(부분) | N1–N7 뒤 `secretScan`: `path`(호스트 drafts·ignored 폴더 전체, 클론), `git`(bare), `profile`(`logs`, `User/globalStorage`, `User/workspaceStorage`, `Backups`) | drafts·ignored·클론·bare·logs에 canary 0건. `Backups`는 N7의 기록과 같은 값 |

주: "디스크와 어긋난 dirty 파일"은 `editUnsaved`로 버퍼를 바꾼 직후 같은 묶음의 `writeFile`로 디스크 내용을 바꿔 만든다. 자동 저장이 디스크가 더 새롭다는 이유로 덮어쓰지 않는지 `docState`로 먼저 확인한다. 덮어쓴다면 이 항목은 N5 방식(`endNow`)으로 바꾸고 보고서에 그 사실을 적는다.

N7b(VS Code에서 설정 적용 전 편집)는 Step 3에서 잰다.

### Step 3: 측정 (VS Code)

`code.cmd` 격리 프로필로:
- N1, N2, N3(설계 11장 12번의 5번: 세 경우 각각 복원까지)
- N8
- N7b: 컨테이너 창이 열린 직후 하네스의 첫 단계로 `editCanary` → 3초 동안 1초 간격 `docState` → 강제 종료 → `Backups` canary 건수 기록. 설정이 적용되기 전 편집이 자동 저장되는지를 기록한다.
- `WS.saveDrafts` 인자(제목 없는 편집기 목록)가 VS Code에서도 그대로 도착하는지: N1의 `drafts saved=` 값

### Step 4: 보고서와 문서

- 보고서: B1 보고서와 같은 형식. H1 다음 줄에 "실패 항목: …"을 먼저 적는다. 각 측정의 값, 고친 것, NOT MEASURED, 남은 위험(N7 결과)을 적는다. canary 값은 쓰지 않는다(CONTENT-CANARY / NAME-CANARY로만).
- N7a 또는 N7c에서 `Backups`에 canary가 있으면 설계 11장 8번의 "평문 백업이 없다"를 만족하지 못한 것이다. 보고서에 실패로 적고, 요청자에게 수용 여부를 묻는다(D5는 제목 없는 편집기의 남은 위험을 "실측·기록"으로 정했다).
- 설계 갱신:
  - 3.5 처리 순서(임시본 → 정리, 30초 상한), 3.6(D4: 파일로 되살림, 사본 이름)
  - 7장(위치·형식·언제 쓰고 지우나: 복원 때 지움, 키 없는 임시본은 남김, 제목 없는 편집기 D5, BOM·비 UTF-8은 사본)
  - 7.1(HMAC 이름 — 설계자 판단, 복원 때 새 버전으로 재봉인, 1만 개 상한)
  - 8.3·13장 정리 상한(25초), 9장(호스트 임시본·보관소 폴더, 바꾼 이미지 이름이 호스트 Docker 메타데이터에 남음)
  - 10장에 B2 결과 링크, 11장 각 항목의 B2 측정 위치
- `docs/extension.md`: 임시본·보관소, `schrodinger.yml` 형식과 예, 설정 `sbuild.ignoredMaxBytes`, 제목 없는 편집기 동작, 정리 순서
- `scripts/e2e/README.md`: 새 단계와 `onprem.mjs` 명령

### Step 5: 정리

- 하네스 `cleanup`으로 `SecretStorage`의 canary를 지운 뒤 프로필 폴더를 지운다.
- `node scripts/e2e/onprem.mjs down`, 측정 폴더 삭제(절대 경로로), 측정용 이미지 `sbuild-e2e-custom:1` 삭제.
- 측정이 만든 호스트 데이터 폴더 `%LOCALAPPDATA%\SchrodingerBuild\{drafts,ignored}\<측정 프로젝트 ID>`를 지운다(절대 경로, 측정 프로젝트 ID 아래만).
- `sbuild-<kind>-bin`·`sbuild-<kind>-ext` 볼륨은 지우지 않는다(요청자 결정: 남김).
- `git status --short --ignored`로 남은 것이 없는지 확인한다.

### Step 6: 리뷰·전체 스위트·PR·병합

---

## M2-B3 예고

- 기존 코드 가져오기(3.7), 저장소 재암호화(3.8)와 `rekeyComplete` 클라이언트(11장 11번)
- VSIX 릴리스 CI, 누출 검사 도구의 저장소 이전
- 누출 재실측(11장 9번)과 수용 예외 위치 운영 문서, 오프라인 미러 운영 문서
- VS Code `imageConfigs`, 서버 import 순환 정리
- 키를 영영 받을 수 없는 임시본(404·410 버전)의 정리 방법
- M2 최종 온프레미스 실측(11장 13번)과 M2 완료 판정
