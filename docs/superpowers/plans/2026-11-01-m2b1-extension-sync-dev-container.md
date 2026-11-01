# M2-B1 확장·동기화·개발 컨테이너 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 개발자가 보호된 저장소에서 "편집 시작"을 실행하면 다음이 이어진다.
- 비밀번호 + OTP로 편집 세션을 받는다.
- 개발 컨테이너에 연결된 창에서 평문으로 편집한다.
- 저장, 새 파일, 이름 변경, 삭제가 즉시 저장소에 암호문으로 반영되고, `git pull` 같은 저장소 쪽 변경도 작업 공간에 반영된다.
- 편집 세션이 끝나면(종료, 만료, 폐기, 연락 두절, 에디터 강제 종료) 컨테이너가 사라지고 창이 암호문 보기로 돌아간다.

**Architecture:**
- **확장 두 개** (스파이크 결정):
  - `sbuild-ui`(`extensionKind: ["ui"]`): 호스트에서 돈다. 로그인, 편집 세션 토큰(`SecretStorage`), 서버 상태 확인, Docker 컨테이너 기동·정리, 창 전환, 호스트 저장소 변경 감시를 맡는다.
  - `sbuild-workspace`(`extensionKind: ["workspace"]`): 컨테이너 안에서 돈다. 키를 메모리로만 받아 `/repo`(암호문, 바인드 마운트)와 `/workspace`(평문, tmpfs) 사이를 동기화한다.
- **동기화 엔진 `@sbuild/sync`:** 에디터 API에 의존하지 않는 Node 라이브러리다. 경로 하나 또는 하위 트리를 "현재 상태에 맞추는(reconcile)" 방식이라 이벤트 종류(이름 변경, 생성, 삭제)를 구분하지 않아도 된다. 모든 작업은 한 줄로 직렬화한다.
- **서버 클라이언트 `@sbuild/edit-client`:** 인증 서버 HTTP 호출과 상태 확인 루프(30초 간격, 단조 시계 만료, 5분 연락 두절)를 담는다.
- **개발 이미지 `images/dev-go`, `images/dev-python`:** 공식 언어 이미지 + 언어 서버 + 감시 프로세스로 구성한다.
  - 감시 프로세스는 `tini` 아래의 셸 스크립트다. 작업 공간 확장이 갱신하는 생존 파일이 5분 동안 갱신되지 않으면 끝나고, 그러면 컨테이너도 멈춘다.
  - 생존 파일은 UI 확장의 30초 핑이 있을 때만 갱신된다. 그래서 에디터가 죽고 컨테이너 쪽 확장 호스트만 남은 경우에도 5분 안에 끝난다.

**Tech Stack:**
- 기존: Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, pnpm 작업 공간, `@sbuild/crypto`
- 새 런타임 의존성: `ignore`(`.gitignore` 규칙 해석, `@sbuild/sync`). 다른 런타임 의존성은 추가하지 않는다.
- 새 개발 의존성: `esbuild`(확장 번들), `@vscode/vsce`(VSIX), `@types/vscode`. 버전은 설치 시점 최신 안정판을 `pnpm add -D`로 넣고 lockfile을 커밋한다.
- 이미지: `golang:1.24-bookworm` + gopls v0.18.1, `python:3.12-slim-bookworm`. 둘 다 `tini`, `procps`를 apt로 설치한다.
- 에디터 쪽 언어 확장(컨테이너에 설치): Go는 `golang.go`, Python은 basedpyright 확장(`detachhead.basedpyright`). 스파이크에서 이 둘로 자동완성, 정의로 이동, 오류 표시를 확인했다.
  - 스파이크 기록에 남은 것은 `golang.go` 로그 폴더와 진단 출처 `basedpyright`다. basedpyright 확장 ID는 Task 5 Step 6에서 설치 성공으로 확인한다.

**Spec:**
- 설계: `docs/superpowers/specs/2026-10-28-m2-editor-core-design.md`(이하 "설계")
- 스파이크 보고서: `docs/superpowers/spikes/2026-10-28-m2-editor-spike.md`(이하 "보고서")
- 서버 API: `docs/server.md`의 "편집 세션"

**범위 밖 (M2-B2에서 다룸):**
- 임시본(설계 7장). B1에서는 세션이 끝날 때 저장하지 않은 편집기를 되돌린다. 자동 저장(1초)이 켜져 있으므로 잃는 것은 마지막 1초 정도다.
- 무시 파일 보관(7.1), `schrodinger.yml`(이미지 변경, 제외 목록)
- 기존 코드 가져오기(3.7), 저장소 재암호화(3.8). B1은 `rekeyRequired`를 상태 표시줄에 보여 주기만 한다.
- VSIX 릴리스 CI, 수용 예외 위치 운영 문서, 누출 검사 도구의 저장소 이전, 설계 11장 6·8·9·11·13번 실측

## Global Constraints

- 비밀값(편집 세션 토큰, DEK, 이름용 키)은 다음 어디에도 넣지 않는다:
  - Docker 명령줄 인자, 환경변수, 라벨, 파일
  - 로그, 출력 채널, 알림, `globalState`·`workspaceState`
- UI → 작업 공간 확장 전달은 `vscode.commands.executeCommand` 인자로만 한다. 키는 `Uint8Array`로 보낸다. 받는 쪽에는 `ArrayBuffer`로 도착한다(보고서 2번).
- 편집 세션 토큰은 `SecretStorage`에만 둔다. 로그인 응답의 액세스·리프레시 토큰은 편집 세션 발급에만 쓴다.
  - 발급 직후 `POST /auth/logout`으로 리프레시 토큰 가족을 폐기한다. 실패하면 무시한다.
  - 두 토큰은 어디에도 저장하지 않는다.
- 키 버퍼는 쓴 뒤 `zeroize`한다. 작업 공간 확장은 세션이 끝날 때 가진 키를 모두 지운다.
- 평문 파일 이름과 내용은 다음에 넣지 않는다:
  - 호스트 디스크(저장소 폴더 포함)
  - UI 확장의 로그·알림·상태
  - 작업 공간 확장이 UI 확장으로 돌려주는 값

  작업 공간 확장은 평문 경로가 든 경고를 자기 쪽 `showWarningMessage`로만 보여 준다. 화면에는 어차피 평문이 있다.
- 저장소 쪽에는 `encryptFile` 결과만 쓴다. 쓰기는 원자적으로 한다: 같은 폴더의 `.sbtmp-<16 hex>`에 쓴 뒤 이름을 바꾼다.
- `.git`은 어느 쪽에서도 동기화하지 않는다. 작업 공간의 `.git`(사용자가 `git init`한 경우 포함)은 저장소로 절대 쓰지 않는다.
- 개발 컨테이너 실행 조건(보고서 결정, 바꾸지 않음):
  - `--read-only`, `--rm`
  - `--tmpfs /workspace:exec`, `--tmpfs /root:exec,size=2g`, `--tmpfs /tmp:exec`, `--tmpfs /run/sbuild`
  - 호스트 포트는 열지 않는다.
  - 저장소만 `/repo`에 바인드 마운트한다(암호문).
  - 에디터 서버 실행 파일과 확장은 에디터별 이름 있는 볼륨(`sbuild-<cursor|code>-bin`, `sbuild-<cursor|code>-ext`)에 캐시한다.
- 상태 확인 30초, 오프라인 유예 5분, 감시 프로세스 5분. 만료는 서버가 준 남은 초를 기준으로 단조 시계(`performance.now()`)로 판단한다(설계 8.3).
- 서버 주소는 `https://`여야 한다. `127.0.0.1`, `localhost`, `[::1]`만 `http://`를 허용한다.
- 서버 요청 수 제한: `/edit-sessions/current/...`는 라우트별·세션마다 분당 10회다. 키는 필요한 버전만 요청한다(Task 5의 버전 수집).
- 테스트에는 에디터 API를 쓰지 않는다. `vscode`를 import하는 모듈은 연결 코드로만 두고, 판단 로직은 순수 모듈로 빼서 Vitest로 검사한다. 에디터 연결 부분은 Task 6에서 실측한다.
- 확장 패키지 이름은 vsce 규칙에 따라 범위 없이 `sbuild-ui`, `sbuild-workspace`로 한다. publisher는 `sbuild`다. pnpm 필터는 `--filter sbuild-ui`처럼 쓴다.

## Review Focus

1. **평문이 저장소나 호스트에 쓰이지 않는다.** 확인할 경로:
   - 정방향 쓰기, 무시 대상, 작업 공간 `.git`, 심볼릭 링크, 너무 긴 이름
   - UI로 돌아가는 오류 값

   → Task 1, 4, 5
2. **편집 중 호스트에서 `git pull`이나 브랜치 전환이 일어난다.** 저장소 변경이 작업 공간에 반영되고, 사용자가 방금 고친 파일은 지워지지 않는다. 자기가 쓴 파일이 되돌아와 다시 쓰이는 반복도 없다. → Task 1
3. **폐기, 만료, 5분 연락 두절, 사용자 종료.** 각각 컨테이너가 사라지고 로컬 창으로 돌아간다. 폐기는 1분 안이다. → Task 2, 5, 6
4. **에디터를 강제 종료했는데 컨테이너 쪽 확장 호스트가 남아 있다.** 생존 신호는 UI 핑에 묶여 있으므로 5분 안에 컨테이너가 멈춘다. → Task 3, 4, 6
5. **비밀값이 `docker inspect`, 컨테이너 환경변수, 로그, 감사 detail에 없다.** → Task 5, 6
6. **키 버전이 섞인 저장소를 연다.** 필요한 버전만 받아 요청 수 제한을 넘지 않고, 저장은 항상 활성 버전으로 한다. → Task 1, 4, 5

## PR 단위 진행 규칙 (사용자 요구)

- 작업 하나가 PR 하나다. 각 작업은 최신 `origin/master`에서 `feat/m2b1-tN-<slug>` 브랜치로 시작한다. 보호된 `master`에 직접 푸시하지 않는다.
- **병합 조건:** 리뷰어가 해당 작업의 테스트를 직접 실행하고 APPROVED를 내야 한다. 컨트롤러는 병합 직전에 다음을 실행하고 숫자를 PR 본문에 적는다.
  - `pnpm test`
  - `pnpm typecheck`
  - `pnpm build`
  - 기본 병렬 실행에서 scrypt 테스트가 5초 타임아웃으로 실패하면 `--maxWorkers=4`와 실패 파일 재실행으로 확인한다(M2-A 관행).
- 작업 의존: 1, 2, 3은 서로 독립이다. 4는 1이 필요하다. 5는 2·3·4가 필요하고, 6은 5가 필요하다.

## 파일 구조

| 경로 | 책임 |
|---|---|
| `packages/sync/` | `@sbuild/sync`. 키 묶음, `.gitignore` 규칙, 원자적 쓰기, 저장소 버전 수집, 동기화 엔진 |
| `packages/edit-client/` | `@sbuild/edit-client`. 서버 HTTP 클라이언트, 상태 확인 루프 |
| `images/common/sbuild-watch` | 감시 프로세스(POSIX sh) |
| `images/dev-go/Dockerfile`, `images/dev-python/Dockerfile` | 개발 이미지. 빌드 컨텍스트는 `images/` |
| `images/test-images.mjs` | 이미지 실측 스크립트(Docker 필요, `pnpm images:test`) |
| `packages/ext-workspace/` | `sbuild-workspace` 확장. 엔진 연결, 명령, 생존 파일 |
| `packages/ext-ui/` | `sbuild-ui` 확장. 저장소 감지, git 설정, 로그인, 컨테이너, 창 전환, 세션 종료 |
| `scripts/e2e/` | Task 6 실측 스크립트(작업 공간 밖, 테스트 대상 아님) |
| `docs/extension.md` | 사용자·운영 문서 |

---

### Task 1: 동기화 엔진 (`@sbuild/sync`)

**Files:**
- Create:
  - `packages/sync/package.json`
    - `"name": "@sbuild/sync"`, `"type": "module"`
    - exports·scripts는 `@sbuild/crypto`와 같은 형태
    - dependencies: `@sbuild/crypto: workspace:*`, `ignore`
  - `packages/sync/tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts` (`packages/crypto`와 같은 형태)
  - `packages/sync/src/index.ts`, `keyring.ts`, `ignore-rules.ts`, `fs-util.ts`, `scan.ts`, `engine.ts`
- Test:
  - `packages/sync/test/helpers.ts`
  - `packages/sync/test/engine.test.ts`
  - `packages/sync/test/ignore-rules.test.ts`
  - `packages/sync/test/scan.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // keyring.ts — 키 버퍼는 KeyRing이 소유한다. dispose()가 모두 zeroize한다.
  export class KeyRing {
    constructor(nameKey: Buffer, active: { version: number; key: Buffer });
    readonly nameKey: Buffer;
    get active(): { version: number; key: Buffer };
    get(version: number): Buffer | undefined;          // active 포함
    add(version: number, key: Buffer): void;           // 이미 있으면 새 버퍼를 zeroize하고 무시
    setActive(version: number, key: Buffer): void;     // add + active 교체
    dispose(): void;
  }

  // ignore-rules.ts
  export class IgnoreRules {
    constructor(workspaceRoot: string);
    reload(): Promise<void>;           // 작업 공간의 모든 .gitignore를 다시 읽는다
    isIgnored(plainRel: string, isDir: boolean): boolean;
  }
  // 경로 조각 중 하나라도 '.git'이거나, 마지막 조각이 '.sbtmp-'로 시작하면 항상 true

  // fs-util.ts
  export async function atomicWrite(absPath: string, data: Buffer): Promise<void>;
  export async function pruneEmptyDirs(root: string, fromDir: string): Promise<void>; // root와 root/.git은 지우지 않음
  export const sha256hex: (data: Buffer) => string;

  // scan.ts — 헤더(HEADER_LENGTH 바이트)만 읽는다
  export async function scanRepoVersions(repoRoot: string, projectId: string): Promise<number[]>; // 정렬, 중복 제거

  // engine.ts
  export type SyncIssueCode =
    | 'MALFORMED_NAME' | 'NOT_ENCRYPTED' | 'WRONG_PROJECT' | 'TAMPERED'
    | 'NAME_TOO_LONG' | 'INVALID_NAME' | 'UNSUPPORTED_ENTRY';
  export interface SyncIssue {
    code: SyncIssueCode;
    repoRel?: string;   // 저장소 쪽 문제: 암호화된 경로만
    plainRel?: string;  // 작업 공간 쪽 문제에만. UI 확장으로 보내지 않는다
  }
  export interface SyncEngineOptions {
    repoRoot: string; workspaceRoot: string; projectId: string; keys: KeyRing;
    onIssue(issue: SyncIssue): void;
  }
  export class SyncEngine {
    constructor(opts: SyncEngineOptions);
    initialLoad(): Promise<{ files: number }>;
    enqueueWorkspace(plainRel: string): void;  // 같은 경로는 합쳐진다
    enqueueRepo(repoRel: string): void;
    fullRescan(): Promise<void>;               // 양쪽 전체를 다시 맞춘다
    addKey(version: number, key: Buffer): Promise<void>;  // 대기 중이던 파일을 다시 처리
    setActive(version: number, key: Buffer): void;
    pendingVersions(): number[];
    idle(): Promise<void>;                     // 큐가 빌 때 resolve
    stats(): { repoWrites: number; workspaceWrites: number; repoDeletes: number; workspaceDeletes: number };
    dispose(): void;                           // 큐 중단. 키는 호출자가 KeyRing.dispose()
  }
  ```
- **상태표:** 엔진은 평문 경로마다 `{ repoRel, plainHash, cipherSize, cipherMtimeMs }`를 메모리에 둔다.
  - 이 표는 "마지막으로 양쪽이 같았던 상태"다. 삭제와 반복 방지는 모두 이 표를 근거로 판단한다.
  - 디스크에 저장하지 않는다.
- **정방향(작업 공간 → 저장소), 평문 경로 P:**
  1. `IgnoreRules.isIgnored(P)`이면 아무것도 하지 않는다.
  2. P가 파일이면:
     - 내용의 해시가 상태표와 같으면 끝낸다.
     - 아니면 `encryptPath(nameKey, P)`로 E를 구한다.
       - `NameTooLongError`이면 `NAME_TOO_LONG`, 그 밖의 `Error`이면 `INVALID_NAME`이다. 둘 다 `plainRel`을 담아 알리고 쓰지 않는다.
     - `encryptFile({ key: active.key, projectId, dekVersion: active.version, relPath: P, plaintext })`로 암호화한다.
     - 부모 폴더를 만들고 `atomicWrite(repo/E)`로 쓴 뒤 상태표를 갱신한다.
  3. P가 폴더이면:
     - `repo/encryptPath(P)` 폴더를 만든다.
     - 자식마다 정방향을 수행한다.
     - 상태표에서 P 아래에 있는데 작업 공간에 없는 항목은 4로 처리한다.
  4. P가 없으면, 상태표의 P와 P 아래 항목마다:
     - `repo/E`의 크기와 mtime이 상태표와 같을 때만 지운다. 다르면 저장소가 그사이 바뀐 것이므로(예: `git pull`) 그대로 둔다.
     - 지운 뒤 `pruneEmptyDirs`로 빈 부모 폴더를 정리한다.
  5. P가 심볼릭 링크나 특수 파일이면 `UNSUPPORTED_ENTRY`(`plainRel`)로 알리고 건너뛴다(설계 2.2).
  6. 바뀐 파일이 `.gitignore`이면 규칙을 다시 읽고 작업 공간 전체에 정방향을 수행한다. 새로 무시 대상이 된 파일은 저장소에서 지우지 않는다.
- **역방향(저장소 → 작업 공간), 암호화 경로 E:**
  1. E의 조각 중 하나가 `.git`이거나 마지막 조각이 `.sbtmp-`로 시작하면 무시한다.
  2. E가 파일이면:
     - `decryptPath(nameKey, E)`로 P를 구한다. `DecryptionError`이면 `MALFORMED_NAME`(`repoRel`)이다.
     - 크기와 mtime이 상태표와 같으면 끝낸다. 자기가 쓴 파일이 되돌아온 경우다.
     - `isEncrypted`가 거짓이면 `NOT_ENCRYPTED`, 헤더의 projectId가 다르면 `WRONG_PROJECT`다.
     - 키 버전이 `KeyRing`에 없으면 대기 목록에 넣는다(`pendingVersions`).
     - `decryptFile`이 `TAMPERED` 등으로 실패하면 `TAMPERED`다.
     - 평문 해시가 `workspace/P`의 해시와 같으면 상태표만 갱신한다. 다르면 `atomicWrite(workspace/P)`로 쓴다.
  3. E가 폴더이면 `workspace/P` 폴더를 만들고 자식마다 역방향을 수행한다.
  4. E가 없으면, 상태표에서 `repoRel`이 E이거나 E 아래인 항목마다:
     - `workspace/P`의 해시가 상태표와 같으면 지우고 빈 폴더를 정리한다.
     - 다르면 사용자가 그사이 고친 것이므로 지우지 않고 정방향을 수행해 저장소에 다시 쓴다.
- **직렬화:** 모든 처리는 promise 큐 하나로 직렬화한다. 큐에 아직 남아 있는 같은 경로는 하나로 합친다.
- **오류 값 규칙:** `SyncIssue`의 `repoRel`에는 암호화된 경로만 넣는다. `DecryptionError`의 메시지는 넣지 않는다.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `helpers.ts`:
    - `makeKeys()`: 무작위 이름용 키와 DEK v1으로 `KeyRing`을 만든다.
    - `tmpPair()`: 임시 폴더에 `repo/`(`.git/HEAD` 포함)와 `ws/`를 만든다.
    - `putCipher(repo, keys, plainRel, content, version?)`: 저장소에 암호문을 직접 쓴다.
    - `listTree(dir)`: `.git`을 뺀 상대 경로 목록
  - `engine.test.ts`:
    - `'initialLoad decrypts names and contents into the workspace'`
      - 파일 3개(`main.go`, `a/__init__.py`, `b/__init__.py`)
      - 작업 공간 평문이 원본과 같다.
      - `a/__init__.py`와 `b/__init__.py`의 암호화된 이름이 서로 다르다.
    - `'initialLoad skips .git and reports foreign files without plaintext'`
      - 저장소에 다음을 둔다:
        - `.git/config`
        - 평문 이름 파일 `README.md` → `MALFORMED_NAME`
        - base32 이름인데 내용이 평문 → `NOT_ENCRYPTED`
        - 다른 projectId로 암호화한 파일 → `WRONG_PROJECT`
      - 작업 공간에는 하나도 생기지 않는다.
      - 모든 issue에 `plainRel`이 없다.
    - `'initialLoad defers files whose key version is missing and addKey completes them'`: v2 파일, 키는 v1뿐 → `pendingVersions()`가 `[2]` → `addKey(2)` 뒤 파일이 생기고 `[]`
    - `'a workspace save writes ciphertext with the active version and the plaintext path as AAD'`
      - 저장소 파일 바이트에 평문 내용이 없다.
      - `decryptFile(relPath: 'src/main.go')`가 성공하고 `dekVersion`이 활성 버전이다.
      - `listTree(repo)`의 어떤 조각도 평문 이름과 같지 않다.
    - `'two engines with the same keys write the same repo path (two clones)'`
    - `'unchanged content is not rewritten and its own writes do not bounce back'`
      - 같은 경로를 정방향 처리한 뒤 역방향 처리(E)한다.
      - `stats()`의 쓰기 수가 처음 한 번에서 늘지 않는다.
    - `'renaming a folder moves every file to new encrypted paths and re-encrypts with the new path'`
      - `a/x.go`, `a/y.go`를 동기화하고, 작업 공간에서 `a` → `b`로 이름을 바꾼다.
      - `enqueueWorkspace('a')`, `enqueueWorkspace('b')` 뒤 다음을 확인한다:
        - 옛 암호화 폴더가 없다.
        - 새 경로를 `relPath: 'b/x.go'`로 복호화할 수 있다.
    - `'a workspace delete removes the repo file and empty encrypted folders but never .git'`
    - `'a workspace delete keeps a repo file that changed since the last sync'`
      - 동기화 뒤 저장소 파일을 다른 암호문으로 덮어써 `git pull`을 흉내 낸다.
      - 작업 공간 삭제 후 정방향 → 저장소 파일이 남는다.
      - 역방향 → 작업 공간에 새 내용이 생긴다.
    - `'a repo change updates the workspace and a repo delete removes an unmodified workspace file'`
    - `'a repo delete keeps a workspace file edited after the last sync and writes it back'`
    - `'ignored files and any .git in the workspace never reach the repo'`
      - 작업 공간 내용:
        - 루트 `.gitignore`: `build/`, `*.log`
        - `sub/.gitignore`: `local.txt`
        - `build/out.bin`, `x.log`, `sub/local.txt`, `.git/config`, `sub/.git/HEAD`
      - 전체 정방향 뒤 저장소에는 `.gitignore` 두 개의 암호문만 있다.
      - 루트 `.gitignore`에서 `*.log`를 빼고 정방향 처리하면 `x.log`가 생긴다.
    - `'symlinks are skipped with UNSUPPORTED_ENTRY'` — `test.skipIf(process.platform === 'win32')`
    - `'too long or invalid workspace names are reported with plainRel and nothing is written'`: 144바이트 이름 → `NAME_TOO_LONG`
    - `'atomic writes leave no temp files and .sbtmp- names are ignored'`: 저장소에 `.sbtmp-abc`를 두고 역방향 → issue 없음
    - `'after setActive the next save uses the new version and old files still decrypt'`
    - `'enqueueing the same path many times writes once'`: 같은 경로 50회 → `idle()` 뒤 `repoWrites` 1
  - `ignore-rules.test.ts`:
    - `'nested .gitignore files apply relative to their folder'`: 루트 `*.log`, `!keep.log`, `sub/.gitignore`의 `tmp/`
    - `'.git anywhere and .sbtmp- files are always ignored'`
  - `scan.test.ts`:
    - `'scanRepoVersions returns sorted distinct versions of this project only'`: v1, v2, 다른 프로젝트 v9, 평문 파일, `.git` → `[1, 2]`
- [ ] **Step 2: 실패 확인.** `pnpm --filter @sbuild/sync test` → FAIL(모듈 없음)
- [ ] **Step 3: 구현.** 다음 순서로 만든다.
  1. `keyring`
  2. `fs-util`
  3. `ignore-rules`(`ignore` 패키지. 폴더마다 matcher를 만들고, 경로를 그 폴더 기준 상대 경로로 검사)
  4. `scan`
  5. `engine`
  6. `index.ts`에서 공개 이름 내보내기
- [ ] **Step 4: 통과 확인.** `pnpm --filter @sbuild/sync test`, `pnpm --filter @sbuild/sync typecheck`, `pnpm --filter @sbuild/sync build` → 모두 통과
- [ ] **Step 5: 커밋.** `git commit -m "feat(sync): 저장소-작업 공간 동기화 엔진"`
- [ ] **Step 6: Linux 실측.** 엔진은 컨테이너(Linux)에서 돈다. 커밋 뒤 아래를 실행해 Linux에서도 통과하는지 확인하고, 결과를 PR 본문에 적는다. 호스트 `node_modules`를 건드리지 않도록 바인드 마운트 대신 `git archive`를 쓴다.
  ```powershell
  git archive HEAD | docker run --rm -i node:22-bookworm sh -c "mkdir /src && tar -x -C /src && cd /src && corepack enable && pnpm install --frozen-lockfile && pnpm --filter @sbuild/crypto build && pnpm --filter @sbuild/sync test"
  ```
  Linux에서는 심볼릭 링크 테스트도 실행된다.

---

### Task 2: 서버 클라이언트와 상태 확인 루프 (`@sbuild/edit-client`)

**Files:**
- Create:
  - `packages/edit-client/package.json`: `"name": "@sbuild/edit-client"`, 의존성 없음. 전역 `fetch`를 쓴다.
  - `packages/edit-client/tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`
  - `packages/edit-client/src/index.ts`, `server-client.ts`, `session-monitor.ts`
- Modify:
  - `packages/server/package.json`: devDependencies에 `"@sbuild/edit-client": "workspace:*"`
- Test:
  - `packages/edit-client/test/server-client.test.ts`: `node:http`로 띄운 가짜 서버
  - `packages/edit-client/test/session-monitor.test.ts`: 시계와 타이머 주입
  - `packages/server/test/edit-client-contract.test.ts`: 실제 서버, `createTestApp` + `app.listen({ port: 0 })`

**Interfaces:**
- Produces:
  ```ts
  export class InvalidServerUrlError extends Error {}
  export class ApiError extends Error { readonly status: number; readonly code: string } // 본문 {"error":CODE}, 없으면 `HTTP_<status>`
  export class NetworkError extends Error {}  // fetch 실패, 시간 초과(기본 10초)
  export interface IssuedSession {
    token: string; expiresAt: string; expiresInSec: number;
    dek: { version: number; key: Buffer }; nameKey: Buffer;
  }
  export interface HeartbeatStatus {
    expiresAt: string; expiresInSec: number; activeVersion: number; rekeyRequired: boolean;
  }
  export class ServerClient {
    constructor(baseUrl: string, opts?: { timeoutMs?: number; fetch?: typeof fetch });
    static normalizeBaseUrl(input: string): string; // 끝의 '/' 제거. 규칙 위반은 InvalidServerUrlError
    login(email: string, password: string, totp: string): Promise<{ accessToken: string; refreshToken: string }>;
    logout(refreshToken: string): Promise<void>;
    issueEditSession(accessToken: string, projectId: string, cloneId: string): Promise<IssuedSession>;
    heartbeat(token: string): Promise<HeartbeatStatus>;
    currentKeys(token: string): Promise<{ dek: { version: number; key: Buffer }; nameKey: Buffer }>;
    keyVersion(token: string, version: number): Promise<{ version: number; key: Buffer; status: string }>;
    endEditSession(token: string): Promise<void>;
  }

  export type EndReason = 'expired' | 'revoked' | 'unreachable';
  export interface MonitorClock { now(): number; setTimeout(fn: () => void, ms: number): () => void } // 기본: performance.now, setTimeout
  export class SessionMonitor {
    constructor(p: {
      heartbeat: () => Promise<HeartbeatStatus>;
      clock?: MonitorClock; intervalMs?: number /* 30_000 */; unreachableMs?: number /* 300_000 */;
    });
    start(first: HeartbeatStatus): void;
    onStatus(cb: (s: HeartbeatStatus) => void): void;
    onConnection(cb: (c: { ok: boolean; failingForMs: number }) => void): void;
    onEnd(cb: (reason: EndReason, code?: string) => void): void;  // 한 번만 호출
    remainingSec(): number;
    tick(): Promise<void>;  // 상태 확인 한 번(테스트용으로 공개)
    stop(): void;
  }
  ```
- **판정 규칙:**
  - `EDIT_SESSION_REVOKED`, `EDIT_SESSION_USER_DISABLED`, `EDIT_SESSION_NOT_MEMBER`, `EDIT_SESSION_INVALID` → `revoked`
  - `EDIT_SESSION_EXPIRED` → `expired`
  - `NetworkError`, 5xx, 429, 그 밖의 `ApiError`는 실패로 센다. 마지막 성공부터 `unreachableMs`를 넘기면 `unreachable`이다.
  - 성공할 때마다 만료 기한을 `now() + expiresInSec*1000`으로 다시 잡는다. 기한에 닿으면 상태 확인 없이 `expired`로 끝낸다.
- 키는 base64를 `Buffer`로 바꿔 돌려준다. 받은 쪽이 zeroize한다.
- `ApiError`와 `NetworkError`의 메시지에 토큰, 키, 비밀번호, OTP를 넣지 않는다. 메시지는 메서드 이름과 상태 코드만이다.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `server-client.test.ts`:
    - `'normalizeBaseUrl accepts https and loopback http only'`
      - 통과: `https://a.example/`, `http://127.0.0.1:8080`, `http://localhost:8080`, `http://[::1]:8080`
      - 거부: `http://10.0.0.5`, `ftp://x`, `not a url`
    - `'login, issue and keys send the documented bodies and decode base64 keys'`
      - 가짜 서버가 요청 경로, 메서드, `Authorization`, JSON 바디를 기록한다.
      - 경로·바디: `/auth/login` `{email,password,totp}`, `/projects/:id/edit-sessions` `{cloneId}`
      - 돌려받은 `dek.key`, `nameKey`는 32바이트 `Buffer`다.
    - `'API errors carry status and code but no secrets'`
      - 401 `{"error":"EDIT_SESSION_REVOKED"}` → `ApiError(401, 'EDIT_SESSION_REVOKED')`
      - 메시지에 토큰 문자열이 없다.
    - `'a hung server becomes NetworkError after timeoutMs'`: `timeoutMs: 200`
  - `session-monitor.test.ts` (가짜 시계):
    - `'heartbeats every 30 s and reports status'`
    - `'a revoked code ends with revoked once'`: 코드 4종 각각
    - `'EDIT_SESSION_EXPIRED ends with expired'`
    - `'the local deadline ends with expired even when the server is unreachable'`: `expiresInSec: 90`, 이후 실패만 → 90초에 `expired`
    - `'failures for more than 5 minutes end with unreachable; a success in between resets it'`
    - `'429 and 5xx count as failures, not revocation'`
    - `'a wall-clock jump does not matter'`: 시계는 주입된 `now()`만 쓴다는 것을 `Date.now`를 바꿔 확인
  - `edit-client-contract.test.ts` (실제 서버, `TEST_DATABASE_URL` 필요):
    - `'login → issue → heartbeat → keys → keyVersion → end over real HTTP'`
      - `createUser('developer')`, 프로젝트 생성, 멤버 추가
      - `totpCode(user.totpSecret)`로 `login`
      - `issueEditSession` → `logout(refreshToken)`
      - `heartbeat`의 `activeVersion`이 1이다.
      - `keyVersion(1)`의 키가 `currentKeys`의 DEK와 같다.
      - `endEditSession` 뒤 `heartbeat`가 `ApiError(401, 'EDIT_SESSION_REVOKED')`다.
    - `'logout after issue leaves the refresh token unusable'`: `/auth/refresh` → 401
    - `'SessionMonitor over real HTTP ends with revoked after member removal'`: `projectService.removeMember` 뒤 `tick()` → `revoked`
- [ ] **Step 2: 실패 확인.**
  - `pnpm --filter @sbuild/edit-client test` → FAIL
  - `$env:TEST_DATABASE_URL='postgres://sbuild:sbuild@localhost:54341/sbuild'; pnpm --filter @sbuild/server exec vitest run test/edit-client-contract.test.ts` → FAIL
- [ ] **Step 3: 구현.** `server-client.ts`(`AbortSignal.timeout`) → `session-monitor.ts` → `index.ts`
- [ ] **Step 4: 통과 확인.** 위 두 명령과 `pnpm -r typecheck`, `pnpm -r build` → 통과
- [ ] **Step 5: 커밋.** `git commit -m "feat(edit-client): 편집 세션 서버 클라이언트와 상태 확인 루프"`

---

### Task 3: 개발 이미지와 감시 프로세스

**Files:**
- Create:
  - `images/common/sbuild-watch` (아래 내용 그대로, LF 줄 끝)
  - `images/dev-go/Dockerfile`, `images/dev-python/Dockerfile`
  - `images/.gitattributes`: `* text eol=lf`
  - `images/test-images.mjs`
- Modify:
  - 루트 `package.json`: `"images:test": "node images/test-images.mjs"`

**Interfaces:**
- Produces:
  - 이미지 라벨 `io.sbuild.dev-image=1`, `io.sbuild.lang=<go|python>`
    - 확장은 이 라벨이 없는 이미지를 거부한다(설계 4.1).
  - 감시 프로세스 계약:
    - 생존 파일 `/run/sbuild/alive`의 mtime이 `SBUILD_ALIVE_TIMEOUT_SEC`(기본 300) 이상 지나면 종료 코드 0으로 끝난다.
    - 파일이 아직 없으면 컨테이너 시작 시각부터 센다.
    - 감시 프로세스가 끝나면 `tini`가 끝나고 컨테이너가 멈춘다. `--rm`이므로 사라진다.
  - `sbuild-watch`:
    ```sh
    #!/bin/sh
    # Stops the dev container when the editor stops sending liveness (design 4.3).
    set -eu
    timeout="${SBUILD_ALIVE_TIMEOUT_SEC:-300}"
    alive=/run/sbuild/alive
    start=$(date +%s)
    while :; do
      now=$(date +%s)
      if [ -f "$alive" ]; then last=$(stat -c %Y "$alive"); else last=$start; fi
      if [ $((now - last)) -ge "$timeout" ]; then
        echo "sbuild-watch: no liveness for ${timeout}s, stopping" >&2
        exit 0
      fi
      sleep 5
    done
    ```
  - `dev-go/Dockerfile`(빌드 컨텍스트 `images/`):
    ```dockerfile
    FROM golang:1.24-bookworm
    RUN apt-get update \
     && apt-get install -y --no-install-recommends tini procps \
     && rm -rf /var/lib/apt/lists/*
    RUN GOFLAGS= go install golang.org/x/tools/gopls@v0.18.1 \
     && rm -rf /root/.cache /go/pkg/mod
    COPY common/sbuild-watch /usr/local/bin/sbuild-watch
    RUN chmod 0755 /usr/local/bin/sbuild-watch
    # Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild).
    ENV HOME=/root GOTOOLCHAIN=local GOCACHE=/root/.cache/go-build GOMODCACHE=/root/go/pkg/mod GOFLAGS=-mod=mod
    LABEL io.sbuild.dev-image=1 io.sbuild.lang=go
    WORKDIR /workspace
    ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
    ```
  - `dev-python/Dockerfile`:
    - 기반은 `python:3.12-slim-bookworm`이다. `tini`, `procps`, 감시 프로세스는 Go와 같다.
    - `ENV HOME=/root PYTHONDONTWRITEBYTECODE=1 XDG_CACHE_HOME=/root/.cache PIP_CACHE_DIR=/root/.cache/pip`
    - `LABEL io.sbuild.dev-image=1 io.sbuild.lang=python`
    - 언어 서버는 에디터 확장(basedpyright)에 들어 있으므로 이미지에 pip로 넣지 않는다.
  - `test-images.mjs`:
    - 두 이미지를 `sbuild-dev-<lang>:test` 태그로 빌드한다.
    - 아래 항목을 차례로 실행하고 `PASS`/`FAIL`과 측정 초를 출력한다.
    - 실패가 하나라도 있으면 종료 코드 1이다.
    - 띄운 컨테이너는 `--label io.sbuild.test=1`로 표시하고, 끝에 모두 지운다.

- [ ] **Step 1: 실패하는 실측 스크립트 작성.** `test-images.mjs`에 넣을 항목:
  1. `labels`: `docker image inspect`로 라벨 두 개를 확인한다.
  2. `read-only root`: 컨테이너는 Global Constraints의 실행 조건과 같게 띄운다(`/repo` 제외). 그 안에서 `touch /etc/x`가 실패한다.
  3. `tmpfs writable`: `/workspace`, `/root`, `/tmp`, `/run/sbuild`에 쓸 수 있다. `docker diff`가 비어 있다.
  4. `tools`:
     - Go: `gopls version`이 v0.18.1이고, `go version`이 동작한다.
     - Python: `python3 --version`이 동작한다.
     - 둘 다 `ps`가 동작한다.
  5. `watch stops without liveness`: `SBUILD_ALIVE_TIMEOUT_SEC=8`로 띄우고 생존 파일을 만들지 않는다. 8–20초 사이에 컨테이너가 사라지는지 `docker ps -a --filter`로 1초마다 확인하고, 걸린 시간을 기록한다.
  6. `watch keeps running with liveness`:
     - 같은 설정으로 띄우고 2초마다 `docker exec <c> touch /run/sbuild/alive`를 실행한다. 20초 뒤에도 살아 있어야 한다.
     - 그다음 갱신을 멈추면 8–20초 안에 사라져야 한다.
  7. `exec children die with the container`: `docker exec -d <c> sleep 1000`을 띄운 뒤 감시 프로세스가 끝나면 컨테이너와 함께 사라진다.
- [ ] **Step 2: 실패 확인.** `pnpm images:test` → Dockerfile이 없어 FAIL
- [ ] **Step 3: 구현.** `sbuild-watch`, Dockerfile 두 개, `.gitattributes`
- [ ] **Step 4: 통과 확인.** `pnpm images:test` → 7항목 × 2이미지 PASS. 5·6번의 측정 초를 PR 본문에 적는다.
- [ ] **Step 5: 커밋.** `git commit -m "feat(images): Go·Python 개발 이미지와 감시 프로세스"`

---

### Task 4: 작업 공간 확장 (`sbuild-workspace`)

**Files:**
- Create:
  - `packages/ext-workspace/package.json`:
    - `"name": "sbuild-workspace"`, `"publisher": "sbuild"`, `"version": "0.1.0"`, `"private": true`
    - `"engines": { "vscode": "^1.90.0" }`, `"extensionKind": ["workspace"]`
    - `"main": "./dist/extension.cjs"`, `"activationEvents": ["onStartupFinished"]`
    - scripts:
      - `build`: `tsc --noEmit && node esbuild.mjs`
      - `test`: `vitest run`
      - `typecheck`: `tsc --noEmit`
      - `package`: `vsce package --no-dependencies -o dist/sbuild-workspace.vsix`
    - devDependencies: `@sbuild/sync`, `@sbuild/crypto`(`workspace:*`), `esbuild`, `@vscode/vsce`, `@types/vscode`, `@types/node`, `typescript`, `vitest`
  - `packages/ext-workspace/esbuild.mjs`
    - `entryPoints: ['src/extension.ts']`, `bundle: true`, `platform: 'node'`, `format: 'cjs'`, `target: 'node20'`
    - `external: ['vscode']`, `outfile: 'dist/extension.cjs'`, `sourcemap: false`
  - `packages/ext-workspace/.vscodeignore`: `dist/extension.cjs`와 `package.json`만 남긴다.
  - `packages/ext-workspace/tsconfig.json`, `vitest.config.ts`
  - `packages/ext-workspace/src/extension.ts`: `vscode` 연결
  - `packages/ext-workspace/src/protocol.ts`: 명령 이름과 인자 타입. UI 확장도 이 파일을 import한다.
  - `packages/ext-workspace/src/session.ts`: 순수 로직. 키 변환, 생존 파일, 핑 시한, issue 정리
- Test:
  - `packages/ext-workspace/test/session.test.ts`

**Interfaces:**
- Produces (`protocol.ts`):
  ```ts
  export const WS = {
    version: 'sbuild.ws.version',            // () => string (package.json version)
    scanVersions: 'sbuild.ws.scanVersions',  // ({ projectId }) => number[]
    start: 'sbuild.ws.start',                // (StartArgs) => StartResult
    ping: 'sbuild.ws.ping',                  // () => PingResult
    addKeys: 'sbuild.ws.addKeys',            // (AddKeysArgs) => void
    repoChanged: 'sbuild.ws.repoChanged',    // ({ repoRels: string[] }) => void
    stop: 'sbuild.ws.stop',                  // () => void  (보류 중인 정방향을 최대 10초 기다린 뒤 키 삭제)
  } as const;
  export type KeyBytes = Uint8Array | ArrayBuffer;
  export interface StartArgs {
    projectId: string; nameKey: KeyBytes; activeVersion: number;
    keys: Array<{ version: number; key: KeyBytes }>;  // activeVersion 포함
  }
  export interface StartResult { files: number; pendingVersions: number[]; issues: number }
  export interface PingResult { pendingVersions: number[]; issues: number }
  export interface AddKeysArgs { keys: Array<{ version: number; key: KeyBytes }>; activeVersion?: number }
  export const REPO_ROOT = '/repo';
  export const WORKSPACE_ROOT = '/workspace';
  export const ALIVE_FILE = '/run/sbuild/alive';
  export const PING_DEADLINE_MS = 300_000;
  ```
  - `issues`는 개수만이다. 평문 경로가 든 issue는 작업 공간 확장이 `showWarningMessage`로 직접 보여 준다.
  - 같은 issue는 세션마다 한 번만 보여 준다.
- **활성화 조건:**
  - `vscode.env.remoteName === 'attached-container'`이고, 작업 공간 폴더가 `/workspace` 하나이고, `/run/sbuild`가 있을 때만 명령을 등록한다.
  - 조건이 맞지 않으면 아무것도 하지 않는다. 그 경우 UI 확장의 명령 호출은 "command not found"로 실패한다.
- **동작:**
  - `start`:
    - `KeyRing`을 만든다.
    - `SyncEngine.initialLoad()` 뒤 감시를 시작한다.
      - 작업 공간 쪽: `vscode.workspace.createFileSystemWatcher(new RelativePattern(workspaceFolder, '**/*'))`의 생성·변경·삭제 → `enqueueWorkspace`
      - 저장소 쪽: UI 확장이 보내는 `repoChanged` + 120초마다 `fullRescan()`
    - `start`가 두 번 오면 첫 세션을 `stop`한 뒤 다시 시작한다.
  - `ping`: `ALIVE_FILE`에 현재 시각을 쓰고(mtime 갱신) 핑 시한을 연장한다.
    - 마지막 핑부터 `PING_DEADLINE_MS`가 지나면 `stop`과 같은 처리를 하고 "편집을 잠갔습니다"를 띄운다.
    - 이후 생존 파일은 갱신하지 않는다. 그러면 감시 프로세스가 컨테이너를 끝낸다.
  - `addKeys`: `engine.addKey`, `activeVersion`이 있으면 `setActive`
  - `stop`: `engine.idle()`을 최대 10초 기다린 뒤 `dispose()`, `KeyRing.dispose()`, 감시 해제
  - 받은 키 인자(`ArrayBuffer`/`Uint8Array`)는 `Buffer`로 복사한 뒤 원본 뷰를 0으로 채운다.
- **자동 저장 확인:**
  - `start` 뒤 `getConfiguration('files')`의 실효값을 확인한다. 기준은 `autoSave === 'afterDelay'`, `autoSaveDelay <= 1000`, `workbench.localHistory.enabled === false`다.
  - 다르면 경고를 띄운다(설계 7장). 설정이 바뀔 때(`onDidChangeConfiguration`)도 다시 확인한다.

- [ ] **Step 1: 실패하는 테스트 작성** (`session.test.ts`, `vscode` 없이)
  - `'toBuffer copies ArrayBuffer and Uint8Array keys and zeroes the source view'`
  - `'ping deadline: no ping for 300 s marks the session locked; a ping before that extends it'`: 가짜 시계
  - `'touchAlive writes the alive file and changes its mtime'`: 임시 폴더를 `ALIVE_FILE` 대신 주입
  - `'issue reporter shows each issue once and counts them; repo issues never include plainRel'`
  - `'autoSaveProblems lists the settings that do not match'`: 입력은 실효값 객체
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-workspace test` → FAIL
- [ ] **Step 3: 구현.** `protocol.ts` → `session.ts` → `extension.ts` → `esbuild.mjs` → `.vscodeignore`
- [ ] **Step 4: 통과 확인.**
  - `pnpm --filter sbuild-workspace test`, `typecheck`, `build`가 통과한다.
  - `pnpm --filter sbuild-workspace package`로 VSIX가 생긴다.
  - `tar -tf`(VSIX는 zip이므로 `Expand-Archive`로 임시 폴더에 풀어서) 확인: 들어 있는 파일이 `extension/package.json`, `extension/dist/extension.cjs`, 매니페스트뿐이다.
- [ ] **Step 5: 커밋.** `git commit -m "feat(ext-workspace): 컨테이너 쪽 확장과 동기화 연결"`

---

### Task 5: UI 확장 (`sbuild-ui`)

**Files:**
- Create:
  - `packages/ext-ui/package.json`:
    - `"name": "sbuild-ui"`, `"publisher": "sbuild"`, `"displayName": "SchrodingerBuild"`, `"version": "0.1.0"`, `"private": true`
    - `"engines": { "vscode": "^1.90.0" }`, `"extensionKind": ["ui"]`, `"main": "./dist/extension.cjs"`
    - `"activationEvents": ["onStartupFinished"]`
    - `contributes.commands`:
      - `sbuild.connect` "SchrodingerBuild: 보호된 프로젝트에 연결"
      - `sbuild.startEditing` "SchrodingerBuild: 편집 시작"
      - `sbuild.stopEditing` "SchrodingerBuild: 편집 종료"
      - `sbuild.logout` "SchrodingerBuild: 로그아웃"
    - scripts는 Task 4와 같다.
      - `package`: `pnpm --filter sbuild-workspace package && pnpm run build && node scripts/copy-resources.mjs && vsce package --no-dependencies -o dist/sbuild-ui.vsix`. 작업 공간 VSIX를 먼저 만들어야 `resources/`에 복사할 수 있다.
      - `resources/`에 넣을 것: `sbuild-workspace.vsix`, `images/common`, `images/dev-go`, `images/dev-python`
    - devDependencies: `@sbuild/crypto`, `@sbuild/edit-client`, `sbuild-workspace`(`workspace:*`, `protocol.ts` import와 VSIX 복사용), 번들·타입 도구
  - `packages/ext-ui/esbuild.mjs`, `scripts/copy-resources.mjs`, `.vscodeignore`, `tsconfig.json`, `vitest.config.ts`
  - 순수 모듈 (`vscode` import 금지):
    - `src/repo.ts`: 보호 저장소 감지, `git config --local` 읽기·쓰기
    - `src/container.ts`: 이름, URI, `docker run` 인자, Machine 설정 내용
    - `src/docker.ts`: `docker` CLI 호출(`execFile`, 인자 배열만)
    - `src/status.ts`: 상태 표시줄 문구
    - `src/notices.ts`: 종료 이유별 안내 문구
    - `src/keys.ts`: 필요한 키 버전 계산
  - 연결 모듈:
    - `src/extension.ts`
    - `src/local-window.ts`: 연결, 편집 시작
    - `src/container-window.ts`: 작업 공간 확장 설치·시작, 핑, 감시, 상태 확인
    - `src/end-session.ts`
    - `src/secrets.ts`: `SecretStorage` 래퍼
    - `src/repo-watcher.ts`: 호스트 저장소 `fs.watch(recursive)` → `repoChanged`
- Test:
  - `packages/ext-ui/test/repo.test.ts`: 임시 git 저장소
  - `packages/ext-ui/test/container.test.ts`
  - `packages/ext-ui/test/status.test.ts`
  - `packages/ext-ui/test/keys.test.ts`

**Interfaces:**
- Consumes:
  - Task 2: `ServerClient`, `SessionMonitor`, `ApiError`
  - Task 4: `WS`, `StartArgs`, `AddKeysArgs`, `PingResult`, `REPO_ROOT`
  - Task 3: 라벨 `io.sbuild.dev-image`
- Produces:
  ```ts
  // repo.ts
  export interface SbuildConfig { server?: string; projectId?: string; cloneId?: string; devImage?: 'go' | 'python' }
  export async function readSbuildConfig(root: string): Promise<SbuildConfig>;  // git config --local --get sbuild.<key>
  export async function writeSbuildConfig(root: string, c: SbuildConfig): Promise<void>; // 값마다 git config --local, 그리고 core.longpaths true
  export async function detectProtectedRepo(root: string): Promise<{ projectId: string } | undefined>;
  // 1) sbuild.projectId가 있으면 그것  2) 없으면 .git을 뺀 파일을 너비 우선으로 최대 200개 읽어 첫 isEncrypted 헤더의 projectId

  // container.ts
  export type EditorKind = 'cursor' | 'code';
  export function editorKind(uriScheme: string): EditorKind;          // 'cursor' → 'cursor', 그 밖 'code'
  export function serverDir(k: EditorKind): string;                   // '/root/.cursor-server' | '/root/.vscode-server'
  export function containerName(cloneId: string): string;             // `sbuild-${cloneId 하이픈 제거 앞 12자}`
  export function attachedContainerUri(name: string): string;
  // `vscode-remote://attached-container+${hex(utf8(JSON.stringify({ containerName: '/' + name })))}/workspace` (보고서 1번)
  export function containerNameFromAuthority(authority: string): string | undefined;
  export function imageTag(lang: 'go' | 'python', extVersion: string): string;  // `sbuild-dev-${lang}:${extVersion}`
  export function runArgs(p: {
    name: string; image: string; projectId: string; cloneId: string; repoPath: string; kind: EditorKind;
  }): string[];
  export function machineSettings(): Record<string, unknown>;

  // keys.ts
  export function versionsToFetch(repoVersions: number[], activeVersion: number): number[]; // active 제외, 정렬

  // status.ts
  export type UiState =
    | { kind: 'local'; protectedRepo: boolean }
    | { kind: 'editing'; remainingSec: number; connected: boolean; failingForSec: number; rekeyRequired: boolean };
  export function statusText(s: UiState): string;
  ```
- **`runArgs` 결과** (순서까지 고정. 비밀값이 들어갈 자리가 없다):
  ```
  run -d --rm --name <name> --read-only
  --label io.sbuild=1 --label io.sbuild.project=<projectId> --label io.sbuild.clone=<cloneId>
  --tmpfs /workspace:exec,size=2g --tmpfs /root:exec,size=2g --tmpfs /tmp:exec,size=1g --tmpfs /run/sbuild:size=1m
  --mount type=bind,source=<repoPath>,target=/repo
  --mount type=volume,source=sbuild-<kind>-bin,target=<serverDir>/bin
  --mount type=volume,source=sbuild-<kind>-ext,target=<serverDir>/extensions
  <image>
  ```
- **`machineSettings()`:**
  ```json
  { "files.autoSave": "afterDelay", "files.autoSaveDelay": 1000, "workbench.localHistory.enabled": false,
    "go.toolsManagement.checkForUpdates": "off", "go.toolsManagement.autoUpdate": false }
  ```
  - 창을 연결하기 전에 `docker exec -i <c> sh -c 'mkdir -p <serverDir>/data/Machine && cat > <serverDir>/data/Machine/settings.json'`의 표준입력으로 쓴다.
  - 이 위치는 tmpfs이고 `/workspace` 밖이라 프로젝트 파일과 섞이지 않는다(설계 7장의 구현자 재량).
  - 이 값이 실제로 적용되는지는 Step 6에서 실측한다. 적용되지 않으면 그 사실을 PR에 적고, `/root/.sbuild/sbuild.code-workspace` 작업 공간 파일로 연다.
    - 이 경우 `attachedContainerUri`의 경로 부분이 이 파일이 되고, 파일의 `folders`는 `[{ "path": "/workspace" }]`, `settings`는 위 값이다.
- **로컬 창 흐름 (`sbuild.startEditing`):**
  1. `detectProtectedRepo`로 저장소를 찾는다. 없으면 `sbuild.connect`를 권한다.
     - `sbuild.connect`는 서버 주소와 프로젝트 ID를 입력받아 `git config`에 쓴다. 빈 새 저장소용이다.
  2. 설정을 채운다:
     - 서버 주소가 없으면 입력받고 `normalizeBaseUrl`로 검사한다.
     - `cloneId`가 없으면 `randomUUID()`를 만든다.
     - `devImage`가 없으면 빠른 선택(go/python)으로 고른다. M2-B2에서 `schrodinger.yml`이 이 값을 대신한다.
     - 다 채우면 `writeSbuildConfig`를 실행한다.
  3. `SecretStorage`의 `sbuild.editSession/<projectId>/<cloneId>`에 토큰이 있는지 본다.
     - 있으면 `heartbeat`로 확인한다. 401이면 토큰을 지우고 로그인으로 간다.
     - 없으면 로그인한다:
       1. 이메일, 비밀번호(`password: true`), OTP를 입력받는다.
       2. `login` → `issueEditSession` → `logout(refreshToken)` 순서로 호출한다.
       3. 토큰을 저장하고, 받은 키를 바로 zeroize한다. 키는 컨테이너 창에서 다시 받는다.
     - 오류 안내 문구:
       - `INVALID_CREDENTIALS`: "이메일, 비밀번호 또는 OTP가 맞지 않습니다."
       - `ACCOUNT_LOCKED`: "계정이 잠겼습니다. 메일로 받은 해제 링크를 확인하세요."
       - 발급 `FORBIDDEN`: "이 프로젝트의 멤버가 아닙니다."
  4. Docker를 준비한다:
     1. `docker version`이 실패하면 "Docker Desktop이 실행 중인지 확인하세요."를 띄운다.
     2. `docker image inspect <imageTag>`가 실패하면 `resources/images`로 `docker build -t <tag> -f <res>/images/dev-<lang>/Dockerfile <res>/images`를 실행한다. 빌드 출력은 출력 채널로 보낸다.
     3. 라벨 `io.sbuild.dev-image=1`을 확인한다.
     4. `docker ps -aq --filter label=io.sbuild.clone=<cloneId>`로 남은 컨테이너를 찾아 `docker rm -f`로 지운다.
     5. `docker run <runArgs>`로 컨테이너를 띄운다.
     6. Machine 설정을 쓴다.
  5. `globalState`에 `sbuild.active = { projectId, cloneId, clonePath, containerName, kind, server }`를 넣는다. 비밀값은 넣지 않는다.
  6. `vscode.openFolder(Uri.parse(attachedContainerUri(name)), { forceNewWindow: false })`를 실행한다.
- **컨테이너 창 흐름 (활성화 시 `remoteName === 'attached-container'`):**
  1. 권한 경계에서 시작 상태를 확인한다:
     - `containerNameFromAuthority`의 이름이 `sbuild.active`와 다르면 아무것도 하지 않는다.
     - 컨테이너가 없으면 `end-session`을 `container_gone`으로 실행한다.
  2. 토큰으로 `heartbeat`를 호출한다. 401이면 코드에 따라 `revoked`/`expired`로 끝낸다.
  3. 작업 공간 확장을 확인한다. `executeCommand(WS.version)`이 실패하거나 버전이 다르면 설치한다.
     - Cursor:
       - `workbench.extensions.installExtension`에 `Uri.file(<resources>/sbuild-workspace.vsix)`를 넘긴다.
       - 언어 확장(`devImage`가 go면 `golang.go`, python이면 `detachhead.basedpyright`)도 같은 명령에 ID 문자열로 설치한다.
     - VS Code:
       1. VSIX를 `docker exec -i <c> sh -c 'cat > /tmp/sbuild-workspace.vsix'`로 넣는다.
       2. 실행 중인 서버 CLI 경로를 `/proc/*/cmdline`에서 `/root/.vscode-server/bin/<commit>`로 찾는다.
       3. `<cli> --install-extension /tmp/sbuild-workspace.vsix --force`를 실행하고, 같은 CLI로 언어 확장 ID(`golang.go` 또는 `detachhead.basedpyright`)를 설치한다.
       4. `workbench.action.reloadWindow`를 실행한다.
     - 다시 시도는 `globalState`의 횟수로 최대 2회다. 넘으면 오류를 띄우고 로컬 창으로 돌아간다.
     - 언어 확장 설치가 실패하면 경고만 띄우고 편집은 계속한다.
  4. 키를 보낸다:
     1. `WS.scanVersions`로 저장소의 키 버전을 받는다.
     2. `currentKeys`와 `versionsToFetch`의 버전마다 `keyVersion`을 호출한다. 410·404 버전은 건너뛴다. 그 파일은 대기로 남는다.
     3. `WS.start`를 실행한다.
     4. UI 쪽 키 버퍼를 zeroize한다.
  5. 루프를 시작한다:
     - `repo-watcher`: 호스트 `clonePath`에 `fs.watch(recursive)`를 건다. `.git` 아래는 버린다. 200ms씩 모아 `WS.repoChanged`로 보낸다.
     - 30초 핑:
       - `WS.ping`의 `pendingVersions`가 있으면 `keyVersion` 뒤 `WS.addKeys`를 호출한다.
       - 핑 호출이 실패하면 작업 공간 확장이 죽은 것이므로 `end-session`을 `workspace_lost`로 실행한다.
     - `SessionMonitor`:
       - `activeVersion`이 올라가면 `currentKeys` 뒤 `WS.addKeys({ keys:[dek], activeVersion })`를 호출한다.
       - `rekeyRequired`는 상태 표시줄에 보여 준다.
       - `onEnd`는 `end-session`을 실행한다.
- **`end-session(reason)`** (`reason`: `stopped` | `expired` | `revoked` | `unreachable` | `container_gone` | `workspace_lost`):
  1. 상태 확인, 핑, 저장소 감시를 멈춘다.
  2. `WS.stop`을 최대 15초 기다린다. 실패해도 계속한다.
  3. 저장하지 않은 편집기는 저장하지 않고 닫는다. `tabGroups`의 dirty 탭마다 그 탭으로 이동해 `workbench.action.revertAndCloseActiveEditor`를 실행한다. 제목 없는 편집기도 포함한다.
     - 이유: dirty 편집기가 남은 채 창이 바뀌면 hot exit 백업이 생긴다(보고서 4번). M2-B2에서 이 단계 앞에 임시본 저장이 들어간다.
  4. `docker rm -f <name>`
  5. 토큰을 정리한다:
     - `stopped`: `endEditSession(token)`을 호출한 뒤 지운다.
     - `expired`, `revoked`: 지운다.
     - `unreachable`, `container_gone`, `workspace_lost`: 남긴다. 서버가 다음 편집 시작 때 판단한다.
  6. `globalState`에 `sbuild.notice = reason`을 넣고, `sbuild.active`를 지운다.
  7. `vscode.openFolder(Uri.file(clonePath), { forceNewWindow: false })`를 실행한다.
  8. 로컬 창이 활성화되면 `notices.ts` 문구를 띄우고 `sbuild.notice`를 지운다. 문구는 설계 3.5 표를 따르고, 나머지 이유도 문구를 정한다.
- **`sbuild.logout`:** 편집 중이면 `end-session('stopped')`이다. 아니면 토큰이 있을 때 `endEditSession` 뒤 지운다.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `repo.test.ts` (임시 폴더에 `git init`):
    - `'write then read sbuild config through git config --local and set core.longpaths'`
    - `'detect uses sbuild.projectId first'`
    - `'detect finds the projectId from the first encrypted file and ignores .git and plaintext files'`
      - `encryptFile`로 만든 파일을 둔다.
      - `.git` 안에 SCHR 헤더 파일을 둬도 무시한다.
    - `'detect returns undefined for an ordinary repository'`
  - `container.test.ts`:
    - `'attachedContainerUri hex-encodes {"containerName":"/name"} and round-trips through containerNameFromAuthority'`
      - 기대값: 이름 `sbuild-0123456789ab`의 JSON을 직접 16진수로 만든 문자열
    - `'runArgs matches the fixed layout and has no env, no ports and no secret-shaped values'`
      - 전체 배열을 기대값과 비교한다.
      - `-e`, `--env`, `-p`, `--publish`가 없다.
      - 43자 base64url이나 44자 base64 값이 없다.
    - `'containerName is stable per clone'`, `'editorKind and serverDir'`
    - `'machineSettings has the three autosave values from design 7'`
  - `keys.test.ts`:
    - `versionsToFetch([1,2,3], 3)` → `[1,2]`
    - `versionsToFetch([], 1)` → `[]`
    - `versionsToFetch([4], 2)` → `[4]`: 저장소에 더 새 버전이 있어도 요청한다.
  - `status.test.ts`: 로컬·편집 중·연결 끊김·재암호화 필요 문구
- [ ] **Step 2: 실패 확인.** `pnpm --filter sbuild-ui test` → FAIL
- [ ] **Step 3: 구현.** 다음 순서로 만든다.
  1. 순수 모듈
  2. `secrets.ts`
  3. `local-window.ts`
  4. `container-window.ts`
  5. `end-session.ts`
  6. `repo-watcher.ts`
  7. `extension.ts`
  8. `copy-resources.mjs`
  9. `esbuild.mjs`
- [ ] **Step 4: 통과 확인.** `pnpm --filter sbuild-ui test`, `typecheck`, `build`, `package` → 통과
  - VSIX를 풀어 확인한다:
    - `resources/`에 작업 공간 VSIX와 이미지 폴더 세 개가 있다.
    - 소스맵과 테스트가 없다.
- [ ] **Step 5: 커밋.** `git commit -m "feat(ext-ui): 로그인·컨테이너·창 전환·세션 종료"`
- [ ] **Step 6: 연결 실측 (Cursor, 격리 프로필).** 끝까지 도는 측정은 Task 6이다. 여기서는 Task 6의 전제를 확인하고 결과를 PR 본문에 적는다.
  - 서버: 개발 DB로 로컬 서버를 띄우고, 개발자 한 명과 프로젝트 하나를 만든다.
  - 격리 프로필(`--user-data-dir`, `--extensions-dir`)에 `sbuild-ui` VSIX를 설치한다. 실행 방법은 `spikes/m2-editor/README.md` 3절을 따른다.
  - 사용자가 직접 실행한다. 이 단계에서는 클릭 자동화를 쓰지 않는다.
    1. 빈 저장소에서 `sbuild.connect` → `sbuild.startEditing`. 로그인은 사람이 입력한다.
    2. 컨테이너 창이 열리고 작업 공간 확장이 설치·활성화되는지 본다.
    3. Machine 설정의 자동 저장이 적용되는지 확인한다. 작업 공간 확장의 경고 유무와 `files.autoSave`의 `inspect()` 결과로 본다.
    4. 파일 하나를 만들고 저장한 뒤, 호스트 저장소에 암호화된 이름의 파일이 생기는지 본다.
    5. `sbuild.stopEditing` 뒤 로컬 창으로 돌아오고 `docker ps`에 컨테이너가 없는지 본다.
  - 각 항목을 통과/실패/미실측으로 적는다. 미실측은 이유를 적는다.

---

### Task 6: 끝까지 도는 실측과 문서

**Files:**
- Create:
  - `scripts/e2e/onprem.mjs`:
    - 온프레미스 compose를 임시 `.env`와 `secrets/`로 띄운다. 프로젝트 이름은 `sbuild-e2e`다.
    - 다음을 만든다:
      - 첫 관리자
      - 초대 흐름으로 개발자 두 명(`MAIL_TRANSPORT=log`의 서버 로그에서 링크를 읽는다)
      - 프로젝트 하나와 멤버
    - 비밀번호와 OTP 비밀은 `%TEMP%\sbuild-e2e\secrets.json`에만 쓰고, 출력에는 상태 코드만 찍는다.
    - 참고 구현: M2-A Task 4 온프레미스 실측 스크립트
  - `scripts/e2e/README.md`: 실행 순서와 정리 명령
  - `packages/ext-ui/src/dev-harness.ts`:
    - 개발 빌드에서만 들어간다(`esbuild` `define: { __SBUILD_DEV__: 'true' }`, 기본 빌드는 `false`이고 코드가 제거된다).
    - 환경변수 `SBUILD_DEV_SCRIPT`(단계 큐 JSON 경로)와 `SBUILD_DEV_LOG`(결과 JSONL 경로)가 있을 때만 동작한다.
    - 단계: `login`(email, password, totp를 큐에서 받음), `connect`, `startEditing`, `stopEditing`, `wait`, `writeFile`·`renameFile`·`deleteFile`·`mkdir`(`vscode.workspace.fs`), `hashWorkspace`(평문 경로 없이 정렬된 해시 목록만), `languageCheck`(보고서 3번의 자동완성·정의·진단 호출), `mark`(시각 기록)
    - 로그에는 단계 이름, 시각, 통과 여부, 개수, 해시만 남긴다. 평문 경로, 내용, 토큰, 키는 남기지 않는다.
    - 단, `dumpSecretsForCheck` 단계는 Global Constraints의 예외다. 비밀값 검사(아래 M8)를 위해 토큰과 키를 `%TEMP%\sbuild-e2e\check-secrets.json`에 쓰고, M8이 끝나면 지운다.
  - `docs/superpowers/reports/2026-11-xx-m2b1-e2e.md`: 실측 보고서. 파일 이름의 날짜는 실측일이다.
  - `docs/extension.md`
- Modify:
  - `packages/ext-ui/esbuild.mjs`: `--dev` 인자
  - `docs/superpowers/specs/2026-10-28-m2-editor-core-design.md`:
    - 4.3: 감시 프로세스는 `tini` 아래에서 돈다는 구현 결정
    - 7장: 작업 공간 설정을 Machine 설정에 둔다는 결정(Task 5 Step 6 결과에 따라)
    - 10장: M2-B1 결과 링크
  - `README.md`: 문서 목록에 `docs/extension.md` 추가

**측정 항목.** 모두 Cursor에서 먼저 하고, VS Code는 M1, M2, M5만 한다(설계 11장 12번). 각 항목의 결과는 통과/실패/미실측으로 적는다. 숫자는 로그에서 옮기고 추정하지 않는다.

| ID | 설계 11장 | 방법 | 기준 |
|---|---|---|---|
| M1 | 1 | 편집을 마친 클론 A를 로컬 창으로 연다 | 탐색기에 평문 이름이 없다. `git ls-files` 출력에 예시 평문 이름이 하나도 없다 |
| M2 | 2 | 하네스로 편집 → 저장 → 새 파일 → 이름 변경 → 삭제 → 파일이 든 폴더 생성. 클론 A에서 커밋하고 bare 원격에 푸시한 뒤, 클론 B에서 편집 시작 | A 저장소의 모든 파일이 `isEncrypted`이다. `git log -p`에 예시 평문 문자열이 0건이다. A와 B의 `hashWorkspace`가 같다 |
| M3 | 3 | A와 B의 `git ls-files` | 같다 |
| M4 | 4 | Go·Python 예시(`spikes/m2-editor/sample-*`)를 하네스 `writeFile`로 넣고 `languageCheck` | 자동완성, 정의로 이동, 오류 표시가 각각 된다 |
| M5a | 5 | 서버 `EDIT_SESSION_TTL_SEC=180`으로 편집 시작 후 대기 | 180초 근처에 로컬 창으로 돌아오고 컨테이너가 없다. 만료 안내가 뜬다 |
| M5b | 5 | 관리자가 `POST /admin/users/:id/disable` | 비활성화 응답부터 로컬 창의 UI 확장 활성화까지 60초 이하. 컨테이너가 없다 |
| M5c | 5 | `docker compose -p sbuild-e2e stop server` | 차단부터 로컬 창까지 5분 + 30초 이하(상태 확인 간격 포함). 컨테이너가 없다. 서버를 다시 켜고 편집 시작하면 OTP 없이 이어진다 |
| M6 | 8(일부) | 격리 프로필 에디터 프로세스 트리를 강제 종료 | 종료부터 컨테이너가 사라질 때까지 5분 + 10초 이하. 1초마다 `docker ps`로 잰다. 컨테이너 쪽 확장 호스트가 남아 있었는지도 종료 직후 `ps`로 기록한다 |
| M7 | 7 | M5b 뒤 같은 사용자로 하네스 `login` | `INVALID_CREDENTIALS`. 편집 세션이 발급되지 않는다 |
| M8 | 10 | `dumpSecretsForCheck` 뒤 아래 대상을 토큰·키(base64, hex)로 검색 | 0건이어야 한다. 대상: 실행 중 `docker inspect` JSON, `docker exec <c> env`, `docker compose logs server`, `audit_log.detail` 전체(`psql`), 컨테이너 `<serverDir>/data/logs`, 격리 프로필 `logs/` |
| M9 | — | 3,000개 파일(`spikes/m2-editor/gen-files.mjs`)을 A에서 만들어 푸시하고, B에서 편집 시작. 5회 | 중앙값 기록: 시작 명령 → `WS.start` 완료, → 첫 gopls 진단. 비교 기준은 보고서 5번의 38초 |
| M10 | — | B 편집 중 호스트에서 `git pull`(A가 파일 하나를 고쳐 푸시) | 작업 공간에 반영될 때까지의 시간. 고치던 파일이 지워지지 않는다 |

- [ ] **Step 1:** `onprem.mjs`, 개발 하네스, `--dev` 빌드를 만들고 `pnpm --filter sbuild-ui test`가 통과하는지 확인한다.
  - 기본 빌드 VSIX에 하네스 코드가 없어야 한다. `dist/extension.cjs`에서 `SBUILD_DEV_SCRIPT` 문자열을 검색해 0건이면 된다.
  - 커밋한다.
- [ ] **Step 2:** M1–M4, M9, M10을 Cursor로 측정한다. 큐와 결과 로그는 저장소 밖 `%TEMP%\sbuild-e2e`에 둔다.
- [ ] **Step 3:** M5a–M5c, M6, M7을 측정한다. M6의 강제 종료는 격리 프로필로 띄운 인스턴스의 PID만 대상으로 한다. 사용자의 에디터 창은 건드리지 않는다.
- [ ] **Step 4:** M8을 측정하고 `check-secrets.json`을 지운다. 지웠는지 확인한 결과도 적는다.
- [ ] **Step 5:** VS Code로 M1, M2, M5를 측정한다.
- [ ] **Step 6:** 보고서, `docs/extension.md`, 설계 문서 갱신을 쓴다.
  - **보고서 형식:**
    - 첫 줄에 실패 항목(있으면)을 적는다.
    - 측정 항목 표(값, 원값, 로그 위치)
    - Cursor와 VS Code의 차이
    - 미실측 항목과 이유
    - M2-B2로 넘길 것
  - **`docs/extension.md` 내용:**
    - 설치(VSIX 두 개 중 사용자는 `sbuild-ui`만 설치)
    - 명령 네 개와 흐름
    - 상태 표시줄
    - 종료 이유와 안내 문구
    - Docker Desktop 요구 사항
    - 컨테이너 실행 조건과 그 이유
    - 캐시 볼륨에 무엇이 남는지와 그것이 소스에서 파생되지 않는다는 판단 근거(설계 4.2)
    - 이미지 빌드와 오프라인 미러는 M2-B2에서 보강한다는 표시
  - 커밋은 `git commit -m "docs: M2-B1 실측 보고서와 확장 문서"`다.
  - **실패 항목이 있으면** 보고서 첫 줄에 적고, 대안과 비용을 붙여 PR 전에 요청자에게 돌아간다.
- [ ] **Step 7:** 정리한다.
  - `docker compose -p sbuild-e2e down -v`, `%TEMP%\sbuild-e2e` 삭제(절대 경로), 격리 프로필 폴더 삭제(절대 경로)
  - `sbuild-*` 테스트 컨테이너와 `sbuild-<kind>-*` 볼륨: 볼륨은 사용자의 실제 사용과 겹칠 수 있으므로 지우기 전에 요청자에게 묻는다.

---

## 다음 계획 (M2-B2) 예고

M2-B1이 병합되면 `docs/superpowers/plans/YYYY-MM-DD-m2b2-drafts-import-release.md`를 쓴다. 포함할 범위는 다음과 같다.
- **임시본(설계 7장):** `end-session`의 3단계 앞에서 dirty 편집기 내용을 암호화해 보관하고, 재인증 때 복원한다. 키 교체 뒤에는 이전 버전 키로 복원한다(11장 6번).
- **무시 파일 보관(7.1)과 `schrodinger.yml`:** 개발 이미지 지정, 제외 목록 추가, 바꾼 이미지의 라벨 검사
- **기존 코드 가져오기(3.7), 저장소 재암호화(3.8):** `rekey-complete` 호출(11장 11번)
- **VSIX 릴리스 CI:** GitHub 릴리스에 `sbuild-ui` VSIX를 올린다.
- **누출 검사 도구의 저장소 이전:** 표식 없는 형태로 옮긴다. 이것으로 11장 9번 재실측과 수용 예외 위치 운영 문서를 만든다.
- **자동 저장의 남은 위험 세 경우 실측(11장 8번 전체):** 설정 적용 전 편집, 제목 없는 편집기, 마지막 편집 1초 안의 강제 종료. 호스트 `Backups` 0건을 확인한다.
- **VS Code `imageConfigs`:** 작업 공간 확장 자동 설치 경로를 확인한다.
- **온프레미스 구성에서 편집 세션 흐름 실측(11장 13번)**
- **서버 정리:** `edit-session-service` ↔ `project-service` import 순환 제거(M2-A Task 3 보류 항목)
