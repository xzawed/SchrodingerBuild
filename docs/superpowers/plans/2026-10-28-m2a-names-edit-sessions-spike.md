# M2-A 이름 암호화·편집 세션·기술 검증 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 다음 세 가지를 만든다.
- 암호 라이브러리에 파일·폴더 이름 암호화를 더한다.
- 인증 서버에 프로젝트별 이름용 키와 24시간 편집 세션(발급, 상태 확인, 키 조회, 재암호화 완료, 종료)을 더한다.
- 확장 구현 전에 기술 검증(스파이크)을 실측으로 끝낸다.

**Architecture:**
- **이름 암호화:** 경로의 각 부분을 결정적 인증 암호화한다. 구성은 HMAC-SHA-256 합성 IV + AES-256-CTR이고, 인코딩은 소문자 base32다. 부모 폴더의 평문 경로를 연관 데이터로 넣는다.
- **이름용 키:** 프로젝트마다 하나를 두고, 마스터키로 감싸 `project_name_keys`에 보관한다. 마스터키를 교체하면 다시 감싼다.
- **편집 세션:** 불투명 토큰의 해시만 저장하는 `edit_sessions` 테이블로 구현한다.
  - 발급에는 비밀번호 + OTP 로그인 직후(5분 이내)의 액세스 토큰이 필요하다.
  - 폐기는 기존 세션 폐기 경로와 멤버 제외 경로에 붙인다.
- **기술 검증:** 버리는 프로토타입으로 다섯 가지를 실측하고 보고서를 쓴다. 이 보고서가 다음 계획(M2-B: 확장과 개발 이미지)의 입력이 된다.

**Tech Stack:**
- 기존 스택을 그대로 쓴다: Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Fastify 5, `@fastify/rate-limit`, pg, zod 4, Vitest, PostgreSQL 17
- 새 런타임 의존성은 없다. 암호는 `node:crypto`(`hkdfSync`, `createHmac`, `createCipheriv('aes-256-ctr')`)만 쓴다.
- 기술 검증에만 쓰는 것: Docker Desktop(WSL2), Cursor, VS Code + Dev Containers 확장, `golang` 공식 이미지, gopls, Python 공식 이미지, basedpyright

**Spec:** `docs/superpowers/specs/2026-10-28-m2-editor-core-design.md`(이하 "설계"). 상위 설계는 `docs/superpowers/specs/2026-10-26-schrodinger-build-design.md`다.

**범위 밖 (M2-B 계획에서 다룸):**
- `packages/extension`
- `images/dev-go`, `images/dev-python`
- 감시 프로세스, 동기화, 임시본, 무시 파일 보관, 창 전환
- 기존 코드 가져오기, 저장소 재암호화 명령

M2-B 계획은 Task 5 보고서를 받은 뒤 쓴다. 설계 10장이 본 구현 전에 기술 검증을 요구하기 때문이다.

## Global Constraints

- 서버 코드는 M1·M1.1 패턴을 따른다.
  - 서비스 클래스에 생성자 주입
  - `withTx`
  - `AuditService.record(entry, client?)`
  - 라우트에서 zod로 검증한 뒤에만 쿼리
  - `HttpError`와 `errors.ts` 매핑
  - 오류 본문은 `{"error":"CODE"}`
- 새 advisory lock 키를 만들지 않는다.
  - 편집 세션의 발급과 폐기는 기존 `refresh-user:` 잠금(`lockUserSessions`)으로 직렬화한다.
  - 잠금 순서(마스터 → 프로젝트 → projects 행 → 사용자 세션)를 지킨다.
  - "마스터 락 보유자는 users 행 잠금을 기다리지 않는다"를 지킨다.
- 마이그레이션은 기존 파일을 고치지 않는다. `003_name_keys.sql`, `004_edit_sessions.sql`로 추가한다.
- 편집 세션 토큰은 32바이트 무작위 값을 base64url로 인코딩한다(43자). DB에는 SHA-256 해시만 둔다.
- 다음 값은 감사 detail, 서버 로그, 오류 본문에 절대 넣지 않는다: 편집 세션 토큰, DEK, 이름용 키, 평문 파일 이름.
- 키를 담은 응답은 모두 `cache-control: no-store`를 붙인다.
- 응답을 만든 뒤 키 버퍼는 `zeroize`한다.
- 기본값 (설계 8장에서 그대로):

| 값 | 기본 | 환경변수 |
|---|---|---|
| 편집 세션 유효기간 | 24시간 | `EDIT_SESSION_TTL_SEC=86400` |
| 발급 시 로그인 최대 경과 | 5분 | `EDIT_SESSION_LOGIN_MAX_AGE_SEC=300` |
| 세션당 상태 확인·키 조회 요청 수 | 분당 10회 | `EDIT_SESSION_RATE_LIMIT_PER_MIN=10` |

  - 분당 10회는 30초 간격 상태 확인에 여유를 둔 값이다.
- 이름 인코딩 규칙(5.1)은 한 번 배포하면 바꿀 수 없다. 바꾸면 기존 저장소 경로가 전부 달라진다. `paths.ts`처럼 파일 머리 주석에 "frozen"을 명시한다.
- 테스트는 실제 Postgres를 쓴다(`TEST_DATABASE_URL`, `pnpm dev:db`).

## Review Focus

1. **비활성화와 편집 세션 발급이 동시에 일어난다.** 어느 쪽이 먼저 커밋되든, 비활성화가 끝난 뒤에는 그 사용자의 유효한 편집 세션이 남지 않는다. → Task 3
2. **리프레시로 갱신한 액세스 토큰으로 편집 세션을 발급하려 한다.** OTP 없이 하루짜리 키를 얻을 수 있으면 안 되므로 `REAUTH_REQUIRED`로 거부한다. → Task 3(클레임), Task 4(라우트)
3. **Windows나 macOS(대소문자 무시)에서 쓰거나 손으로 고친 대문자 경로가 들어온다.** 출력은 항상 소문자 하나로 정해지고, 대문자나 비정규 base32는 `MALFORMED`로 거부한다. 같은 이름이 두 가지 경로로 Git에 들어가지 않는다. → Task 1
4. **macOS에서 만든 한글 파일 이름(NFD)과 Windows에서 만든 같은 이름(NFC)이 만난다.** NFC로 정규화하므로 같은 암호문이 된다. → Task 1
5. **편집 중에 다른 사람이 프로젝트에서 제외돼 키가 교체된다.** 남은 사람의 상태 확인은 새 `activeVersion`과 `rekeyRequired: true`를 보여 주고, 이전 버전 키도 계속 받을 수 있다. 제외된 사람은 다음 상태 확인에서 `EDIT_SESSION_NOT_MEMBER`를 받는다. → Task 4

## PR 단위 진행 규칙 (사용자 요구)

- 작업 하나가 PR 하나다. 각 작업은 최신 `origin/master`에서 `feat/m2a-tN-<slug>` 브랜치로 시작한다.
- 리뷰를 통과하면 PR을 열고, 실측 결과를 본문에 붙인 뒤 `master`에 병합한다. 다음 작업은 병합된 `master`에서 시작한다.
- **실측 검증:**
  - 리뷰어는 해당 작업의 테스트를 직접 실행하고, 그 출력을 근거로 판정한다.
  - 컨트롤러는 병합 직전에 `pnpm test`, `pnpm typecheck`, `pnpm build`를 실행하고, 결과 숫자를 PR 본문에 적는다.
- Task 1–4와 Task 5는 서로 의존하지 않는다. Task 5는 Task 1–4와 병행해도 된다.

---

### Task 1: 이름 암호화 (`@sbuild/crypto`)

**Files:**
- Create: `packages/crypto/src/names.ts`
- Modify: `packages/crypto/src/index.ts` (export 추가)
- Test: `packages/crypto/test/names.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const MAX_NAME_BYTES = 143; // 16바이트 IV + 143바이트 = 159바이트 → base32 255자 (NTFS 한 부분 한도)
  export class NameTooLongError extends Error { readonly maxBytes: number; readonly actualBytes: number }
  export function encryptName(nameKey: Buffer, parentPath: string, name: string): string;
  export function decryptName(nameKey: Buffer, parentPath: string, encoded: string): string;
  export function encryptPath(nameKey: Buffer, relPath: string): string;
  export function decryptPath(nameKey: Buffer, encryptedPath: string): string;
  ```
- 규칙 (frozen, 설계 5.1):
  - **이름 검증:** 이름을 NFC로 정규화한다. 다음은 `Error`로 거부한다:
    - 빈 문자열, `.`, `..`
    - `/` 또는 `\`가 들어간 이름
    - U+0000–U+001F, U+007F
  - **길이:** UTF-8 바이트가 `MAX_NAME_BYTES`를 넘으면 `NameTooLongError`를 던진다.
  - **부모 경로:** 루트는 `''`이다. 그 외에는 `normalizeRelPath` 결과(평문)를 쓴다.
  - **키 유도:**
    - `macKey = hkdfSync('sha256', nameKey, Buffer.alloc(0), 'sbuild name mac v1', 32)`
    - `encKey = hkdfSync('sha256', nameKey, Buffer.alloc(0), 'sbuild name enc v1', 32)`
  - **합성 IV:** `iv = HMAC-SHA256(macKey, u32be(parentUtf8.length) ‖ parentUtf8 ‖ nameUtf8)`의 앞 16바이트
  - **암호화:** `ct = AES-256-CTR(encKey, iv, nameUtf8)`
  - **인코딩:** `iv ‖ ct`를 RFC 4648 base32로 인코딩한다. 알파벳은 `abcdefghijklmnopqrstuvwxyz234567`(소문자)이고 패딩은 없다.
  - **복호화:**
    - base32 디코딩이 엄격해야 한다. 알파벳 밖의 문자(대문자 포함), 불가능한 길이(나머지 1·3·6자), 남는 비트가 0이 아닌 경우는 모두 `DecryptionError('MALFORMED')`다.
    - 디코딩 결과가 17바이트 미만이어도 `MALFORMED`다.
    - CTR 복호화 뒤 IV를 다시 계산해 `timingSafeEqual`로 비교한다. 다르면 `DecryptionError('TAMPERED')`다.
  - **경로 단위:**
    - `encryptPath`는 `normalizeRelPath` 뒤 각 부분을 앞쪽 평문 경로를 부모로 삼아 암호화하고 `/`로 잇는다.
    - `decryptPath`는 `/`로 나눈다. 빈 부분이 있으면 `MALFORMED`다. 앞에서부터 복호화하면서 부모 평문 경로를 쌓는다.
  - `nameKey`는 32바이트여야 한다. 아니면 `TypeError`다(`aead.ts`의 `assertLength`와 같은 문구).

- [ ] **Step 1: 실패하는 테스트 작성** (`names.test.ts`)
  - `'round-trips ASCII, Korean and emoji names'`: `main.go`, `한글 파일.go`, `🙂.txt`에 대해 `decryptName(k, 'src', encryptName(k, 'src', n)) === n`
  - `'is deterministic and depends on the parent path'`
    - 같은 입력은 같은 출력
    - 부모 `'a'`와 `'b'`에서 같은 이름 `__init__.py`는 다른 출력
    - 다른 키는 다른 출력
  - `'NFD and NFC names encrypt identically'`: `'\u1112\u1161\u11ab.go'`(NFD)와 `'한.go'`(NFC)의 출력이 같다
  - `'output uses only lowercase base32 and fits 255 chars'`
    - 143바이트 이름의 출력이 `/^[a-z2-7]+$/`에 맞고 길이 ≤ 255
    - 144바이트는 `NameTooLongError`이며 `maxBytes === 143`, `actualBytes === 144`
  - `'rejects invalid names'`: `''`, `'.'`, `'..'`, `'a/b'`, `'a\\b'`, `'a\u0001'` → throw
  - `'decrypt rejects uppercase, bad length and non-canonical encodings as MALFORMED'`
    - 정상 출력을 `toUpperCase()`한 것
    - 끝에 한 글자를 붙인 것(나머지 1자)
    - 마지막 글자를 남는 비트만 바뀌게 고친 것
    - 16바이트(빈 ct)를 인코딩한 것
  - `'decrypt detects tampering and wrong parent as TAMPERED'`
    - 가운데 글자 하나를 다른 유효 글자로 바꾼 것
    - 다른 부모 경로로 복호화한 것
  - `'matches an independent re-derivation of the construction'`
    - 테스트 안에서 `hkdfSync`, `createHmac`, `createCipheriv`와 테스트 전용 base32 인코더로 기대값을 직접 계산해 비교한다.
    - 키는 `Buffer.from([...Array(32).keys()])`, 부모는 `'src'`, 이름은 `'main.go'`
  - `'known-answer vector stays frozen'`
    - 같은 입력의 출력을 문자열 리터럴로 고정한다.
    - Step 4에서 처음 통과한 값을 붙여 넣는다. 이후 변경은 회귀로 본다.
  - `'encryptPath/decryptPath round-trip and normalize'`
    - `decryptPath(k, encryptPath(k, 'src\\pkg//a.go')) === 'src/pkg/a.go'`
    - 부분 수가 3이다
    - 첫 부분이 `encryptName(k, '', 'src')`와 같다
  - `'renaming a folder changes every descendant segment'`
    - `encryptPath(k, 'a/x/y.go')`와 `encryptPath(k, 'b/x/y.go')`가 모든 부분에서 다르다
  - `'decryptPath rejects empty segments'`: `'abc//def'` → `MALFORMED`
- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/crypto test -- names` → FAIL (`names.js` 없음)
- [ ] **Step 3: `names.ts` 구현.** 위 규칙대로 구현한다. base32 인코더와 디코더는 이 파일 안의 비공개 함수로 둔다. `index.ts`에서 Interfaces의 다섯 이름(상수, 오류 클래스, 함수 넷)을 export한다.
- [ ] **Step 4: 통과 확인.** Run: `pnpm --filter @sbuild/crypto test` → 전체 PASS. known-answer 리터럴을 이때 채우고 다시 실행해 PASS를 확인한다.
- [ ] **Step 5: 커밋.** `git commit -m "feat(crypto): 파일·폴더 이름 결정적 암호화"`

---

### Task 2: 프로젝트별 이름용 키 (서버)

**Files:**
- Create: `packages/server/src/db/migrations/003_name_keys.sql`
- Modify:
  - `packages/server/src/keys/key-service.ts`
  - `packages/server/src/projects/project-service.ts` (`create`)
  - `packages/server/src/deps.ts` (기동 시 백필)
- Test: `packages/server/test/migrate.test.ts`, `packages/server/test/key-service.test.ts`, `packages/server/test/project-service.test.ts`

**Interfaces:**
- Produces (DB):
  ```sql
  CREATE TABLE project_name_keys (
    project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    master_key_id uuid NOT NULL REFERENCES master_keys(id),
    wrapped bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now());
  ```
- Produces (TS, `KeyService`):
  - `createNameKey(projectId: string, c: pg.PoolClient): Promise<void>`
    - 마스터 락을 잡고(다시 잡아도 무해) 현재 마스터키로 감싼다.
    - `INSERT ... ON CONFLICT (project_id) DO NOTHING`
    - 감싸기 문맥은 `name:${projectId}`다.
  - `getNameKey(projectId: string): Promise<Buffer>`: 행이 없으면 `KeyNotFoundError`다.
  - `ensureNameKeys(): Promise<number>`
    - 이름용 키가 없는 프로젝트마다 생성하고, 생성한 개수를 반환한다.
    - 한 트랜잭션에서 마스터 락을 먼저 잡는다.
- 마스터키 교체(`#rotateLocked`)는 `data_keys`와 같은 방식으로 `project_name_keys`도 모두 다시 감싼다. 반환 형태 `{ masterKeyId, rewrapped }`는 바꾸지 않는다.
- 루트키 재포장은 마스터키만 다시 감싸므로 바꿀 것이 없다. 이름용 키는 마스터키로 감싸져 있어 자동으로 따라간다.
- `ProjectService.create`는 `createProjectKey` 다음에 같은 트랜잭션에서 `createNameKey(id, c)`를 호출한다.
- `createDeps`는 `keyService.verifyOrInit()` 직후 `await keyService.ensureNameKeys()`를 호출한다.
- 이름용 키는 DEK 교체(`createProjectKey`, 비활성화, 멤버 제외)로 바뀌지 않는다. **[결정, 설계 5.2]**

- [ ] **Step 1: 실패하는 테스트 작성**
  - `migrate.test.ts` — `'003 adds project_name_keys'`: 테이블과 열이 있다
  - `key-service.test.ts`
    - `'createNameKey then getNameKey returns a stable 32-byte key'`
    - `'getNameKey throws KeyNotFoundError for a project without one'`
    - `'master key rotation rewraps name keys without changing them'`
      - 교체 전후 `getNameKey` 결과가 같다
      - `project_name_keys.master_key_id`가 새 마스터 id다
    - `'ensureNameKeys backfills only missing projects'`
      - 프로젝트 2개 중 1개의 행을 지운 뒤 호출하면 1을 반환한다
      - 다시 호출하면 0을 반환한다
  - `project-service.test.ts`
    - `'create makes a name key'`
    - `'DEK rotation by member removal keeps the name key'`: `removeMember` 전후 `getNameKey`가 같다
- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/server test -- migrate key-service project-service` → 새 테스트 FAIL
- [ ] **Step 3: 구현.** 마이그레이션, `KeyService`의 세 메서드와 `#rotateLocked`의 다시 감싸기, `ProjectService.create`, `createDeps` 백필을 차례로 고친다.
- [ ] **Step 4: 통과 확인.** Run: `pnpm --filter @sbuild/server test` → 전체 PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(server): 프로젝트별 이름용 키와 마스터키 교체 재포장"`

---

### Task 3: 편집 세션 서비스와 폐기 연결

**Files:**
- Create:
  - `packages/server/src/db/migrations/004_edit_sessions.sql`
  - `packages/server/src/auth/session-locks.ts`
  - `packages/server/src/edit-sessions/edit-session-service.ts`
- Modify:
  - `packages/server/src/auth/token-service.ts` (로그인 시각 클레임)
  - `packages/server/src/auth/auth-service.ts` (`#pair`, `authenticate`, `revokeAllSessions`, `lockUserSessions` 이동)
  - `packages/server/src/projects/project-service.ts` (`removeMember`)
  - `packages/server/src/config.ts` (`EDIT_SESSION_TTL_SEC`)
  - `packages/server/src/deps.ts` (`editSessionService`)
- Test:
  - `packages/server/test/migrate.test.ts`
  - `packages/server/test/edit-session-service.test.ts` (새 파일)
  - `packages/server/test/auth-service.test.ts`
  - `packages/server/test/config.test.ts`

**Interfaces:**
- Produces (DB):
  ```sql
  CREATE TABLE edit_sessions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    clone_id uuid NOT NULL,
    token_hash bytea NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    revoke_reason text CHECK (revoke_reason IN ('ended','sessions_revoked','member_removed')));
  CREATE INDEX edit_sessions_live_user ON edit_sessions (user_id) WHERE revoked_at IS NULL;
  ```
- Produces (TS):
  - `auth/session-locks.ts`: `export async function lockUserSessions(c: pg.PoolClient, userId: string): Promise<void>`
    - `auth-service.ts`에 있던 함수를 그대로 옮긴다.
    - 잠금 키 문자열 `'refresh-user:' || $1`은 바꾸지 않는다.
  - `AccessClaims`에 `loginAt?: number`(epoch 초)를 추가한다.
    - `TokenService.issue`는 `claims.loginAt`이 있으면 JWT 클레임 `lat`로 넣는다.
    - `verify`는 `lat`이 정수면 `loginAt`으로 돌려준다.
    - `AuthService.login`의 `#pair`는 `loginAt = Math.floor(Date.now()/1000)`를 넣는다. `refresh`는 넣지 않는다.
    - `authenticate`는 검증된 `loginAt`을 그대로 전달한다.
  - `Config.editSessionTtlSec`: `EDIT_SESSION_TTL_SEC`, 기본 86400
  - `edit-sessions/edit-session-service.ts`:
    ```ts
    export type EditSessionErrorCode = 'INVALID' | 'EXPIRED' | 'REVOKED' | 'USER_DISABLED' | 'NOT_MEMBER';
    export class EditSessionError extends Error {
      readonly code: EditSessionErrorCode; readonly userId?: string; readonly projectId?: string;
    }
    export interface EditSession { id: string; userId: string; projectId: string; cloneId: string; expiresAt: Date }
    export interface EditSessionStatus extends EditSession {
      expiresInSec: number; activeVersion: number; rekeyRequired: boolean;
    }
    export async function revokeEditSessions(
      c: pg.PoolClient, userId: string,
      opts: { projectId?: string; reason: 'sessions_revoked' | 'member_removed' },
    ): Promise<number>;
    export class EditSessionService {
      constructor(pool: pg.Pool, cfg: Pick<Config, 'editSessionTtlSec'>);
      issue(userId: string, projectId: string, cloneId: string): Promise<{ token: string; session: EditSession }>;
      validate(token: string): Promise<EditSessionStatus>;
      end(sessionId: string): Promise<void>;
    }
    ```
- **`issue` 트랜잭션 순서:** 아래 순서는 비활성화와 멤버 제외에 대한 직렬화 근거이므로 바꾸지 않는다.
  1. `SELECT disabled_at FROM users WHERE id=$1 FOR SHARE`: 없거나 비활성이면 `ProjectAccessDeniedError`
  2. `SELECT 1 FROM project_members WHERE project_id=$1 AND user_id=$2 FOR SHARE`: 없으면 `ProjectAccessDeniedError`
  3. `lockUserSessions(c, userId)`
  4. INSERT. `expires_at = now() + make_interval(secs => ttl)`이다.
- **`validate`:** 한 쿼리로 세션, 사용자, 멤버, 활성 DEK 버전, `rekey_required`, `extract(epoch from expires_at - now())`를 읽는다. `expiresInSec`는 DB 시계 기준으로 계산하고 내림하며, 최소 0이다. 판정 순서는 다음과 같다.
  1. 토큰 없음 → `INVALID`
  2. 비활성 → `USER_DISABLED`
  3. 비멤버 → `NOT_MEMBER`
  4. 폐기됨 → `REVOKED`
  5. 만료 → `EXPIRED`
- `end`: 폐기되지 않은 행에 `revoked_at = now(), revoke_reason = 'ended'`
- `revokeEditSessions`:
  - `UPDATE edit_sessions SET revoked_at = now(), revoke_reason = $reason WHERE user_id = $1 [AND project_id = $2] AND revoked_at IS NULL`
  - 호출자가 이미 `lockUserSessions`를 잡고 있어야 한다.
- **폐기 연결:**
  - `AuthService.revokeAllSessions`: 잠금 뒤 `revokeEditSessions(c, userId, { reason: 'sessions_revoked' })`를 호출한다.
    - 반환값은 지금처럼 리프레시 토큰 수다.
    - 이 경로 하나로 비활성화, 재초대, 자격 증명 재설정, 관리자 세션 폐기가 모두 처리된다.
  - `ProjectService.removeMember`: `#rotate` 다음에 `lockUserSessions(c, userId)`, 그다음 `revokeEditSessions(c, userId, { projectId, reason: 'member_removed' })`를 호출한다.
- `AppDeps.editSessionService: EditSessionService`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `migrate.test.ts` — `'004 adds edit_sessions'`: 테이블이 있고, `revoke_reason`에 `'bogus'`를 넣으면 23514
  - `config.test.ts` — `'EDIT_SESSION_TTL_SEC defaults to 86400'`
  - `auth-service.test.ts`
    - `'login access token carries loginAt; refreshed one does not'`
      - `authenticate(login.accessToken).loginAt`이 현재 시각 ±5초 안이다
      - `authenticate(refresh.accessToken).loginAt === undefined`
  - `edit-session-service.test.ts`
    - `'issue returns a 43-char token and stores only its hash'`
      - `token_hash = sha256(token)`
      - `expires_at - created_at = 86400초`
    - `'issue rejects non-members and disabled users with ProjectAccessDeniedError'`
    - `'validate reports active status with activeVersion, rekeyRequired and expiresInSec'`
      - 새 프로젝트에서는 `activeVersion` 1, `rekeyRequired` false, `expiresInSec` 86395–86400
    - `'validate error codes in order'`
      - 알 수 없는 토큰 → `INVALID`
      - `expires_at`를 과거로 → `EXPIRED`
      - `end` 뒤 → `REVOKED`
      - 비활성화 뒤 → `USER_DISABLED` (`revoked_at`이 있어도 `USER_DISABLED`)
      - 멤버 제외 뒤 → `NOT_MEMBER`
    - `'revokeAllSessions revokes every edit session of the user with sessions_revoked'`: 두 프로젝트의 세션 모두
    - `'removeMember revokes only that project’s edit sessions with member_removed'`
    - `'two clones can hold live sessions at once; end() ends only one'`
    - `'a disable racing an issue leaves no live session'`
      - 비활성화 트랜잭션을 `UPDATE users SET disabled_at` 직후 멈춰 둔다(직접 `BEGIN`한 클라이언트로).
      - 그동안 `issue`를 시작하고, `waitForLockWait(t, 'FOR SHARE')`로 대기를 확인한 뒤 비활성화를 커밋한다.
      - `issue`가 `ProjectAccessDeniedError`로 끝나야 하고, `revoked_at IS NULL` 행이 0이어야 한다.
    - `'an issue committed before revokeAllSessions is revoked by it'`
    - `'account lockout leaves edit sessions active'`: `deps.lockout.recordFailure(userId, 'totp', {})`를 `lockTotpThreshold`(5)회 호출해 잠근 뒤에도 `validate`가 성공한다 (설계 8.1 설계자 판단)
- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/server test -- migrate config auth-service edit-session-service` → 새 테스트 FAIL
- [ ] **Step 3: 구현.** 다음 순서로 고친다.
  1. 마이그레이션
  2. `session-locks.ts`로 함수 이동
  3. 토큰 클레임
  4. config
  5. `EditSessionService`
  6. 폐기 연결 두 곳
  7. deps
- [ ] **Step 4: 통과 확인.** Run: `pnpm --filter @sbuild/server test` → 전체 PASS (기존 auth·user·project 테스트 포함)
- [ ] **Step 5: 커밋.** `git commit -m "feat(server): 편집 세션 서비스와 세션 폐기 연결"`

---

### Task 4: 편집 세션 HTTP API와 운영 문서

**Files:**
- Create:
  - `packages/server/src/http/routes/edit-sessions.ts`
  - `docs/operations/offboarding.md`
- Modify:
  - `packages/server/src/http/app.ts` (라우트 등록)
  - `packages/server/src/http/auth-plugin.ts` (`requireEditSession`, `req.editSession`)
  - `packages/server/src/http/errors.ts` (`EditSessionError` 매핑)
  - `packages/server/src/config.ts` (`EDIT_SESSION_LOGIN_MAX_AGE_SEC`, `EDIT_SESSION_RATE_LIMIT_PER_MIN`)
  - `.env.example`
- Test: `packages/server/test/http-edit-sessions.test.ts` (새 파일), `packages/server/test/config.test.ts`

**Interfaces:**
- Consumes: Task 2의 `KeyService.getNameKey`, Task 3의 `EditSessionService`, `EditSessionError`, `AccessClaims.loginAt`, 기존 `ProjectService.completeRekey`, `KeyService.getActiveProjectKey`, `getProjectKey`
- Produces (HTTP). 모든 키 응답은 `cache-control: no-store`이고, 키는 base64다.

| 메서드·경로 | 인증 | 성공 | 실패 |
|---|---|---|---|
| `POST /projects/:id/edit-sessions` body `{ cloneId: uuid }` | `requireUser` + `loginAt`이 `EDIT_SESSION_LOGIN_MAX_AGE_SEC` 이내 | 201 `{ token, expiresAt, expiresInSec, dek: { version, key }, nameKey }` | `loginAt` 없음·초과 → 401 `REAUTH_REQUIRED`; 비멤버·비활성 → 403 `FORBIDDEN` |
| `POST /edit-sessions/current/heartbeat` | `requireEditSession` | 200 `{ status: 'active', expiresAt, expiresInSec, activeVersion, rekeyRequired }` | 401 `EDIT_SESSION_<CODE>` |
| `GET /edit-sessions/current/keys` | `requireEditSession` | 200 `{ dek: { version, key }, nameKey }` | 401 `EDIT_SESSION_<CODE>` |
| `GET /edit-sessions/current/keys/:version` | `requireEditSession` | 200 `{ version, key, status }` | 404 `NOT_FOUND`, 410 `KEY_DESTROYED`, 401 `EDIT_SESSION_<CODE>` |
| `POST /edit-sessions/current/rekey-complete` body `{ version }` | `requireEditSession` | 204 | 409 `REKEY_STALE`, 403 `FORBIDDEN` (기존 `completeRekey` 오류 그대로) |
| `DELETE /edit-sessions/current` | `requireEditSession` | 204 | 401 `EDIT_SESSION_<CODE>` |

- `requireEditSession`: `Authorization: Bearer <token>`을 `editSessionService.validate`로 검증하고, 결과를 `req.editSession: EditSessionStatus`에 둔다.
  - 실패하면 감사 `edit_session.auth` denied `{ reason: code 소문자, route: routeOptions.url }`를 남기고 `EditSessionError`를 던진다.
  - 정상 상태 확인은 감사하지 않는다(설계 8.2).
- **키를 내주는 라우트 공통 순서** (M1 `fetchKey`와 같은 근거): 키를 읽는다 → `validate(token)`을 다시 한다 → 실패하면 `zeroize` 뒤 던진다 → 성공하면 감사 `key.fetch` ok `{ version, nameKey: boolean, via: 'edit_session' }`를 남긴다.
  - 발급 라우트도 같은 순서다. 다시 확인이 실패하면 방금 만든 세션을 `end`한 뒤 403을 낸다.
- **감사:**
  - `edit_session.issue` ok `{ editSessionId, cloneId, version }` / denied `{ reason }`
  - `edit_session.end` ok `{ editSessionId }`
- **요청 수 제한:**
  - 발급: 기존 `tokenRateLimitPerMin`(IP 기준)
  - `/edit-sessions/current/*`: `editSessionRateLimitPerMin`. 키는 `sha256(Bearer 토큰)`의 hex이고, 헤더가 없으면 IP다. NAT 뒤 여러 개발자가 한 IP를 공유하기 때문이다.
- `errors.ts`: `EditSessionError` → 401 `{ error: 'EDIT_SESSION_' + code }`
- **`docs/operations/offboarding.md`** (한국어). 다음 내용을 담는다.
  - 비활성화 절차와 그 효과: 편집 세션이 1분 안에 끝나고, DEK가 교체되고, 재암호화가 필요해진다.
  - **Git 호스팅 저장소 접근 권한 회수가 필수인 이유:** 이름용 키는 교체되지 않는다(설계 5.2의 알고 감수한 위험).
  - 남은 개발자가 재암호화를 수행하는 방법

- [ ] **Step 1: 실패하는 테스트 작성** (`http-edit-sessions.test.ts`, 기존 `createTestApp`·`loginAs` 사용)
  - `'member issues an edit session with keys and no-store'`
    - 201
    - `token` 길이 43
    - `dek.key`·`nameKey` 디코딩 길이 32
    - `nameKey`가 `getNameKey`와 같다
    - `expiresInSec` 86395–86400
    - 헤더 `cache-control: no-store`
  - `'issue requires a fresh login'`
    - `/auth/refresh`로 받은 액세스 토큰 → 401 `REAUTH_REQUIRED`
    - `EDIT_SESSION_LOGIN_MAX_AGE_SEC=1`로 띄운 앱에서 로그인 후 2초 뒤 → 401 `REAUTH_REQUIRED`
  - `'non-member and disabled user get 403 on issue'`
  - `'heartbeat returns active status'`
  - `'heartbeat after disable returns EDIT_SESSION_USER_DISABLED'`
  - `'heartbeat after admin session revoke returns EDIT_SESSION_REVOKED'`
  - `'heartbeat after expiry returns EDIT_SESSION_EXPIRED'` (DB에서 `expires_at`을 과거로)
  - `'removing another member bumps activeVersion and keeps old keys readable'`
    - 다른 멤버를 제외하면, 남은 사람의 상태 확인이 `activeVersion: 2`, `rekeyRequired: true`다.
    - `/keys/1`이 200이다.
    - 제외된 사람의 상태 확인은 `EDIT_SESSION_NOT_MEMBER`다.
  - `'GET keys returns current dek and name key'`
  - `'rekey-complete via edit session clears rekeyRequired'`
    - 버전 2로 204를 받은 뒤 상태 확인이 `rekeyRequired: false`다.
    - 버전 1은 409 `REKEY_STALE`다.
  - `'DELETE ends only this session'`: 같은 사용자의 두 번째 클론 세션은 계속 `active`다
  - `'missing or malformed bearer gives EDIT_SESSION_INVALID'`
  - `'per-session rate limit is independent across sessions'`
    - `EDIT_SESSION_RATE_LIMIT_PER_MIN=2`로 띄운다.
    - 세션 A의 세 번째 상태 확인은 429다.
    - 같은 IP의 세션 B 첫 상태 확인은 200이다.
  - `'secrets never reach audit detail or logs'`
    - 로거 스트림을 수집하는 앱(`logger: { stream }`)으로 발급, 상태 확인, 키 조회를 수행한다.
    - 로그 전체와 `audit_log.detail` 전체에 토큰, DEK base64, nameKey base64 문자열이 없다.
  - `config.test.ts` — 새 두 값의 기본값 300과 10
- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/server test -- http-edit-sessions config` → FAIL
- [ ] **Step 3: 구현.** config, `errors.ts`, `auth-plugin.ts`, 라우트 파일, `app.ts` 등록, `.env.example`(세 변수와 기본값, 한국어 주석), 운영 문서 순서로 만든다.
- [ ] **Step 4: 통과 확인.** Run: `pnpm test; pnpm typecheck; pnpm build` → 모두 성공
- [ ] **Step 5: 온프레미스 실측.** 다음을 실행한다.
  1. `docker compose` 구성으로 서버를 띄운다.
  2. 관리자와 개발자를 만들고, 프로젝트를 만든다.
  3. 실제 HTTP로 다음 흐름을 수행한다: 로그인 → 발급 → 상태 확인 → 관리자 비활성화 → 상태 확인이 `EDIT_SESSION_USER_DISABLED`
  4. 서버 컨테이너 로그에서 토큰과 키 문자열을 검색해 0건인지 확인한다.

  명령과 출력을 PR 본문에 붙인다.
- [ ] **Step 6: 커밋.** `git commit -m "feat(server): 편집 세션 HTTP API와 퇴사 처리 운영 문서"`

---

### Task 5: 기술 검증 (스파이크) — M2-B 계획의 선행 조건

설계 10장의 다섯 항목을 실측한다. 결과물은 보고서 하나와, 재현용 프로토타입 파일이다. 프로토타입은 제품 코드가 아니다. 테스트나 린트 대상에 넣지 않고, M2-B에서 그대로 재사용하지 않는다.

**Files:**
- Create:
  - `spikes/m2-editor/README.md` (재현 명령)
  - `spikes/m2-editor/go.Dockerfile`, `spikes/m2-editor/python.Dockerfile`
  - `spikes/m2-editor/sample-go/`, `spikes/m2-editor/sample-python/` (평문 예시 프로젝트. 비밀 아님)
  - `spikes/m2-editor/ext/` (확장 프로토타입: 창 전환과 실행 위치 확인용 명령 2–3개)
  - `spikes/m2-editor/gen-files.mjs` (성능 측정용 파일 수천 개 생성)
  - `spikes/m2-editor/bench-decrypt.mjs` (복호화 처리량 측정)
  - `docs/superpowers/spikes/2026-10-28-m2-editor-spike.md` (보고서)
- 기존 `pnpm -r` 대상이 아니어야 한다. `spikes/`는 `pnpm-workspace.yaml`에 넣지 않는다.

**각 항목에서 확인할 것** (Cursor에서 먼저 하고 VS Code에서 같은 절차를 반복한다. 명령, 출력, 스크린샷 경로를 보고서에 남긴다):

1. **창 전환**
   - 컨테이너 실행 조건: `docker run -d --rm --read-only --tmpfs /workspace:exec,size=1g --tmpfs /root --tmpfs /tmp --label sbuild.spike=1 ...`
   - 소스는 `docker exec -i <c> tar -x -C /workspace`의 표준입력으로 넣는다. 호스트 디스크 경로를 마운트하지 않는다.
   - 확인할 경로:
     - (a) `cursor --folder-uri "vscode-remote://attached-container+<hex(JSON {containerName})>/workspace"`
     - (b) 프로토타입 확장의 `vscode.commands.executeCommand('vscode.openFolder', uri)`
     - (c) 연결 창에서 로컬 폴더 창으로 되돌아가기
   - 각각 되는지와 정확한 URI 형식을 기록한다.
2. **확장 실행 위치**
   - 프로토타입 확장이 컨테이너 안(작업 공간 쪽)에서 실행되게 하는 방법을 찾는다. 예: `extensionKind`, 연결 컨테이너 구성의 확장 목록, VSIX 설치.
   - 실행 위치는 확장에서 `process.platform`과 `os.hostname()`을 출력해 확인한다.
   - 확장의 두 부분(UI 쪽과 컨테이너 쪽)이 명령으로 데이터를 주고받을 수 있는지도 확인한다. 이 경로가 설계 4.2의 "비밀값을 메모리로만 전달"의 후보다.
3. **언어 서버**
   - `/workspace`(tmpfs)에서 다음 세 가지가 동작하는지 각각 확인한다: 자동완성, 정의로 이동, 오류 표시
     - Go: gopls
     - Python: Cursor에서 쓸 수 있는 pyright 계열. basedpyright 또는 Cursor 내장 Python 확장.
   - 언어 서버 캐시가 tmpfs에만 쓰이는지 확인한다. `docker diff`에 tmpfs 밖 쓰기가 없어야 한다.
4. **평문 누출 실측**
   - 표식 두 개를 준비한다.
     - 내용 표식: `SBCANARY_CONTENT_7f3k9q`
     - 이름 표식: 파일 `sbcanary_name_2m8x4z.go`
   - 다음 순서로 수행한다: 열기 → 편집 → 저장 → 전역 검색 → Cursor AI 채팅에서 그 파일 질문 → Cursor 프로세스 강제 종료 → 컨테이너 중지
   - 그 뒤 아래 위치를 두 표식으로 검색한다. 검색은 `rg -uuu -a -l`로 하고, 이진 파일도 포함한다.
     - `%APPDATA%\Cursor`, `%APPDATA%\Code`
     - `%LOCALAPPDATA%`, `%TEMP%`
     - `%USERPROFILE%\.cursor`, `%USERPROFILE%\.vscode`
     - 모든 Docker 이름 있는 볼륨: `docker run --rm -v <vol>:/v alpine grep -rl`
   - 발견된 파일마다 다음을 표로 기록한다: 경로, 표식 종류, 만든 주체(Cursor 자체 / AI / 확장 / Docker), 설계 9장의 어느 수용 예외에 해당하는지.
   - **수용 예외에 해당하지 않는 발견이 하나라도 있으면 검증 실패다.**
5. **성능**
   - `gen-files.mjs`로 Go 파일 3,000개(합계 약 30MB)를 만든다.
   - 다음 두 시간을 각각 5회 측정해 중앙값을 기록한다.
     - "tar 표준입력 복사 완료까지"
     - "연결 창에서 gopls 첫 진단 표시까지"
   - 보고서에 "편집 시작 1회 예상 시간"을 적는다. 복호화 비용은 `spikes/m2-editor/bench-decrypt.mjs`로 따로 재서 더한다.
     - 이 스크립트는 `pnpm --filter @sbuild/crypto build` 결과(`packages/crypto/dist`)를 import한다.
     - 같은 3,000개 파일을 M1 `encryptFile`로 암호화한 뒤 `decryptFile`에 걸린 시간을 잰다.

**보고서 형식** (한국어):
- 각 항목: 결과(통과/실패/부분), 방법, 증거(명령·출력·스크린샷), Cursor와 VS Code의 차이
- **M2-B 결정 사항:**
  - 창 전환 방법
  - 확장 구성(한 확장의 두 실행 위치인지, 두 확장인지)
  - Python 언어 서버 선택
  - 에디터 서버 실행 파일 캐시 볼륨 사용 여부
  - 수용 예외 위치 목록(운영 문서로 옮길 표)
- **실패 항목이 있으면:** 그 항목을 첫 줄에 적고, 대안과 각 대안의 비용을 적는다. 이 경우 M2-B 계획을 쓰기 전에 요청자에게 돌아간다(설계 10장).

- [ ] **Step 1:** 프로토타입 이미지 두 개와 예시 프로젝트를 만들고, `docker build`가 성공하는지 확인한다.
- [ ] **Step 2:** 항목 1, 2를 Cursor에서 실측한 뒤 VS Code에서 실측한다.
- [ ] **Step 3:** 항목 3을 실측한다.
- [ ] **Step 4:** 항목 4를 실측한다. 검색 명령과 결과 전체를 보고서 부록에 붙인다.
- [ ] **Step 5:** 항목 5를 실측한다.
- [ ] **Step 6:** 보고서를 쓰고 `git commit -m "docs: M2 편집 핵심 기술 검증 보고서"`. PR 본문에는 보고서의 "M2-B 결정 사항"과 실패 항목(있으면)을 그대로 옮긴다.

---

## 다음 계획 (M2-B) 예고

Task 5 보고서가 통과로 병합되면 `docs/superpowers/plans/YYYY-MM-DD-m2b-extension-dev-container.md`를 쓴다. 포함할 범위는 다음과 같다.
- `packages/extension`: 로그인과 편집 시작, 창 전환, 동기화, 임시본, 무시 파일 보관, 기존 코드 가져오기, 저장소 재암호화, 상태 표시
- `images/dev-go`, `images/dev-python`, 감시 프로세스
- VSIX 릴리스 CI
- 설계 11장 완료 조건 전체의 실측
