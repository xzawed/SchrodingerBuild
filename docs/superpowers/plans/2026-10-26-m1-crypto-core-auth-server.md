# 마일스톤 1: 암호화 코어 + 인증 서버 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 파일 암호화 라이브러리(`@sbuild/crypto`)와, 키 계층·로그인·토큰·감사 로그를 갖춘 인증 서버(`@sbuild/server`)를 만들어 `docker compose`로 온프레미스 기동까지 확인한다.

**Architecture:** pnpm 모노레포. `packages/crypto`는 순수 함수 라이브러리(Node 내장 `crypto`만 사용)로 이후 확장·CLI·복호화 컨테이너가 공유한다. `packages/server`는 Fastify HTTP 서버 + PostgreSQL이며, 서비스 계층(KeyService, AuthService 등)을 HTTP 라우트와 분리해 서비스 단위로 테스트한다. 키 계층은 루트키(환경변수) → 마스터키(DB, 자동 갱신) → 프로젝트 데이터 키(DB) 3단계.

**Tech Stack:** Node.js 22, TypeScript (ESM, `module: NodeNext`), pnpm workspaces, Vitest, Fastify 5, `pg`, `zod`, `jose`(JWT), `otpauth`(TOTP), `@fastify/rate-limit`, PostgreSQL 17, Docker. 의존성은 설치 시점의 최신 메이저를 쓰되, 위 메이저 버전의 API 기준으로 작성한다.

**Spec:** `docs/superpowers/specs/2026-10-26-schrodinger-build-design.md` (특히 1.1, 2.3, 4장, 5장, 9장, 10장 5–10번)

## Global Constraints

- 암호화는 Node 내장 `crypto`만 사용. 직접 구현한 암호 알고리즘 금지 (spec 4.2).
- 파일 암호화: AES-256-GCM, 파일마다 무작위 96비트 nonce (spec 4.2).
- 파일 포맷: `[매직 "SCHR" 4B][포맷 버전 1B][프로젝트 ID 16B][DEK 버전 4B][nonce 12B][암호문][GCM 태그 16B]`, 헤더 + 정규화된 상대 경로를 AAD로 사용 (spec 4.3).
- 마스터키는 어떤 API도 반환하지 않는다. 데이터 키·마스터키를 로그·감사 로그에 기록하지 않는다 (spec 2.3, 5.6).
- 기본 유효기간: 액세스 토큰 900초, 리프레시 토큰 28800초(로그인 시점부터 절대 만료), 빌드 토큰 300초 + 1회 사용, 마스터키 갱신 7일. 모두 환경변수로 변경 가능 (spec 5.3, 4.1).
- 리프레시 토큰은 사용할 때마다 교체하고, 재사용 탐지 시 해당 세션 계열 전체 무효화 (spec 5.3).
- 계정 비활성화 시 해당 사용자가 멤버였던 모든 프로젝트에 새 DEK 버전 자동 생성 + `rekey_required` 표시. 이전 버전은 `readonly` (spec 4.1).
- 서버는 단일 조직용. 테넌트 컬럼 없음 (spec 5.2).
- 서버 외부 의존성은 PostgreSQL 하나. Supabase 고유 기능 사용 금지. 동시성 제어는 트랜잭션 범위 advisory lock(`pg_advisory_xact_lock`)만 사용 (Supabase 트랜잭션 풀러 호환).
- 설정은 전부 환경변수.
- 모든 코드는 TypeScript strict 모드.

## Review Focus

1. **같은 빌드 토큰의 동시 사용** — 두 요청이 동시에 와도 정확히 하나만 성공해야 한다. → Task 7 `redeem is atomic under concurrency`.
2. **잘린·변조된 암호화 파일**(헤더보다 짧음, 매직만 있음, 비트 하나 뒤집힘, 다른 경로로 이동) — 부분 평문 없이 `DecryptionError`를 던져야 한다. → Task 2 테스트들.
3. **잘못된 루트키로 서버 재시작** — 새 마스터키를 만들어 기존 데이터를 고아로 만들지 말고, 기동을 즉시 실패해야 한다. → Task 4 `verifyOrInit fails fast with wrong root key`.
4. **마스터키 갱신과 동시에 일어나는 키 요청 / 두 서버 인스턴스의 동시 갱신** — DEK가 유실되거나 두 번 갱신되면 안 된다. → Task 4 `concurrent rotations do not lose DEKs`.
5. **이메일 대소문자·공백 차이**(`" Admin@X.com"` vs `"admin@x.com"`) — 같은 계정으로 취급해야 한다. → Task 5 `login normalizes email`.

---

## 파일 구조

```
package.json                     # 루트 (private, 스크립트)
pnpm-workspace.yaml
tsconfig.base.json
.gitignore
.env.example
docker-compose.yml               # 온프레미스: server + postgres
docker-compose.dev.yml           # 테스트용 postgres (포트 54329)
docker/server.Dockerfile
packages/crypto/
  package.json  tsconfig.json  vitest.config.ts
  src/index.ts                   # 공개 API 재수출
  src/errors.ts                  # DecryptionError
  src/aead.ts                    # AES-256-GCM, 키 생성, zeroize
  src/keywrap.ts                 # 키 감싸기
  src/paths.ts                   # 상대 경로 정규화
  src/file-format.ts             # 암호화 파일 포맷
  test/aead.test.ts  test/keywrap.test.ts  test/paths.test.ts  test/file-format.test.ts
packages/server/
  package.json  tsconfig.json  vitest.config.ts
  src/config.ts                  # 환경변수 → Config
  src/db/pool.ts                 # Pool 생성, withTx
  src/db/migrate.ts              # SQL 마이그레이션 실행기
  src/db/migrations/001_init.sql
  src/keys/key-provider.ts       # KeyProvider, EnvKeyProvider
  src/keys/key-service.ts        # 마스터키·DEK
  src/auth/password.ts           # scrypt
  src/auth/totp.ts
  src/auth/token-service.ts      # JWT 액세스 토큰
  src/auth/auth-service.ts       # 로그인, 리프레시, 로그아웃
  src/users/user-service.ts
  src/projects/project-service.ts
  src/build-tokens/build-token-service.ts
  src/audit/audit-service.ts
  src/http/app.ts                # buildApp(deps)
  src/http/auth-plugin.ts        # 인증·권한 데코레이터
  src/http/errors.ts             # 서비스 에러 → HTTP 상태
  src/http/routes/auth.ts
  src/http/routes/projects.ts
  src/http/routes/build-tokens.ts
  src/http/routes/admin.ts
  src/deps.ts                    # createDeps(config)
  src/scheduler.ts               # 마스터키 자동 갱신
  src/main.ts                    # 서버 진입점
  src/bootstrap.ts               # 첫 관리자 생성 CLI
  test/helpers/db.ts             # 테스트 DB 생성·삭제
  test/helpers/app.ts            # 테스트 앱 + 로그인 헬퍼
  test/*.test.ts
```

---

### Task 1: 모노레포 골격 + AEAD·키 감싸기

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.gitignore`
- Create: `packages/crypto/{package.json,tsconfig.json,vitest.config.ts}`
- Create: `packages/crypto/src/{index.ts,errors.ts,aead.ts,keywrap.ts}`
- Test: `packages/crypto/test/aead.test.ts`, `packages/crypto/test/keywrap.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // errors.ts
  export type DecryptionErrorCode = 'MALFORMED' | 'TAMPERED' | 'UNKNOWN_KEY' | 'UNSUPPORTED_VERSION';
  export class DecryptionError extends Error { readonly code: DecryptionErrorCode; constructor(code: DecryptionErrorCode, message?: string) }
  // aead.ts
  export const KEY_LENGTH = 32, NONCE_LENGTH = 12, TAG_LENGTH = 16;
  export function generateKey(): Buffer;
  export function aeadEncrypt(key: Buffer, plaintext: Buffer, aad: Buffer, nonce?: Buffer): { nonce: Buffer; ciphertext: Buffer; tag: Buffer };
  export function aeadDecrypt(key: Buffer, nonce: Buffer, ciphertext: Buffer, tag: Buffer, aad: Buffer): Buffer; // 실패 시 DecryptionError('TAMPERED')
  export function zeroize(buf: Buffer): void;
  // keywrap.ts — 출력: nonce(12) || ciphertext || tag(16). context 문자열은 UTF-8로 AAD가 된다
  export function wrapKey(kek: Buffer, key: Buffer, context: string): Buffer;
  export function unwrapKey(kek: Buffer, wrapped: Buffer, context: string): Buffer; // 실패 시 DecryptionError
  ```
- 패키지 이름 `@sbuild/crypto`, `"type": "module"`, `exports`는 `./dist/index.js`(types 포함). 서버는 `workspace:*`로 참조.

- [ ] **Step 1: 골격 생성.** 루트 `package.json`(private, `"packageManager": "pnpm@10"`, 스크립트 `build: pnpm -r build`, `test: pnpm -r test`, `typecheck: pnpm -r typecheck`), `pnpm-workspace.yaml`(`packages/*`), `tsconfig.base.json`(`strict`, `target ES2023`, `module/moduleResolution NodeNext`, `declaration`, `sourceMap`), `.gitignore`(`node_modules`, `dist`, `.env`). crypto 패키지에 `vitest`, `typescript`, `@types/node` 개발 의존성 설치.

- [ ] **Step 2: 실패하는 테스트 작성** (`aead.test.ts`, `keywrap.test.ts`)

  ```ts
  test('round-trips plaintext with matching aad', () => {
    const key = generateKey();
    const { nonce, ciphertext, tag } = aeadEncrypt(key, Buffer.from('hello'), Buffer.from('aad'));
    expect(aeadDecrypt(key, nonce, ciphertext, tag, Buffer.from('aad')).toString()).toBe('hello');
  });
  test('rejects wrong aad, wrong key, flipped ciphertext bit', () => { /* 각각 */ expect(() => ...).toThrow(DecryptionError); });
  test('generates distinct random nonces', () => { /* 1000회 nonce 중복 없음 */ });
  test('generateKey returns 32 bytes', ...);
  test('zeroize fills buffer with zeros', ...);
  test('wrapKey output is 60 bytes for 32-byte key and unwraps with same context', ...);
  test('unwrapKey rejects different context', () => { expect(() => unwrapKey(kek, w, 'dek:p:2')).toThrow(DecryptionError); });
  test('unwrapKey rejects truncated input with code MALFORMED', ...);
  ```

- [ ] **Step 3: 실행해 실패 확인.** Run: `pnpm --filter @sbuild/crypto test` → Expected: FAIL (모듈 없음)

- [ ] **Step 4: 구현.** `createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })` + `setAAD`. 키 길이·nonce 길이가 틀리면 `TypeError`. `aeadDecrypt`의 Node 예외는 `DecryptionError('TAMPERED')`로 감싼다. `index.ts`에서 전부 재수출.

- [ ] **Step 5: 통과 확인.** Run: `pnpm --filter @sbuild/crypto test` → PASS. `pnpm typecheck` → 오류 없음.

- [ ] **Step 6: Commit** — `git commit -m "feat(crypto): monorepo scaffold, AES-GCM and key wrapping"`

---

### Task 2: 암호화 파일 포맷 + 경로 정규화

**Files:**
- Create: `packages/crypto/src/paths.ts`, `packages/crypto/src/file-format.ts`
- Modify: `packages/crypto/src/index.ts`
- Test: `packages/crypto/test/paths.test.ts`, `packages/crypto/test/file-format.test.ts`

**Interfaces:**
- Consumes: Task 1의 `aeadEncrypt`, `aeadDecrypt`, `DecryptionError`
- Produces:
  ```ts
  // paths.ts — 정규 상대 경로 (파일 포맷 v1의 일부, 동결):
  //   1. 제어 문자 U+0000–U+001F, U+007F 포함 시 Error  2. NFC 정규화  3. `\` → `/`
  //   4. 선행 `/`(`\\server` UNC 포함)는 Error
  //   5. `/`로 분할, 빈 세그먼트와 `.` 세그먼트 제거
  //   6. 남은 첫 세그먼트가 드라이브 문자 `^[A-Za-z]:`로 시작(`./C:/a` 포함), `..` 세그먼트, 빈 결과는 Error
  //   7. `/`로 결합. 대소문자는 그대로
  export function normalizeRelPath(p: string): string;
  // file-format.ts
  export const MAGIC: Buffer;            // Buffer.from('SCHR', 'ascii')
  export const FORMAT_VERSION = 1;
  export const HEADER_LENGTH = 37;       // 4+1+16+4+12
  export interface FileHeader { formatVersion: number; projectId: string; dekVersion: number; nonce: Buffer }
  export type KeyLookup = (projectId: string, dekVersion: number) => Buffer | undefined;
  export function isEncrypted(data: Buffer): boolean;  // 길이 ≥ HEADER_LENGTH+16, 매직 일치, 버전 = FORMAT_VERSION. false면 평문으로 취급
  export function parseHeader(data: Buffer): FileHeader; // 길이 < HEADER_LENGTH+16 → MALFORMED, 버전≠1 → UNSUPPORTED_VERSION
  export function encryptFile(p: { key: Buffer; projectId: string; dekVersion: number; relPath: string; plaintext: Buffer }): Buffer;
  export function decryptFile(p: { data: Buffer; relPath: string; getKey: KeyLookup }): { plaintext: Buffer; header: FileHeader };
  ```
- `projectId`는 UUID 문자열(하이픈 포함, 소문자)이며 16바이트로 직렬화. `dekVersion`은 uint32 big-endian. AAD = `헤더 37바이트 || UTF-8(normalizeRelPath(relPath))`. 레이아웃은 `file-format.test.ts`의 고정 기대값(known-answer) 테스트로 고정한다.

- [ ] **Step 1: 실패하는 테스트 작성**

  ```ts
  // paths.test.ts
  test.each([['src\\a\\B.java','src/a/B.java'], ['./src//x.go','src/x.go']])('normalizes %s', ...);
  test.each(['/etc/passwd', 'C:\\x', 'src/../x', '..'])('rejects %s', p => expect(() => normalizeRelPath(p)).toThrow());
  // file-format.test.ts
  const projectId = '0f6a1c2e-1111-4222-8333-444455556666';
  test('round-trips and header fields match', () => { /* encrypt → decrypt, header.projectId === projectId, dekVersion === 3 */ });
  test('output starts with SCHR and is HEADER_LENGTH + plaintext + 16 bytes', ...);
  test('empty plaintext round-trips', ...);
  test('isEncrypted is false for plaintext and short buffers', () => { expect(isEncrypted(Buffer.from('SCH'))).toBe(false); });
  test('decrypt with backslash path equals forward-slash path', ...);
  test('moving file to another path fails with TAMPERED', () => { /* relPath 'src/A.java' 로 암호화, 'src/B.java' 로 복호화 */ });
  test('flipping any single byte fails', () => { /* 헤더 1바이트, 본문 1바이트, 태그 1바이트 각각 → DecryptionError */ });
  test('truncated to 10 bytes / HEADER_LENGTH bytes → MALFORMED', ...);
  test('unknown key version → UNKNOWN_KEY', () => { /* getKey가 undefined 반환 */ });
  test('format version 2 → UNSUPPORTED_VERSION', ...);
  ```

- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/crypto test` → FAIL
- [ ] **Step 3: 구현.** 헤더 직렬화 후 `aeadEncrypt(key, plaintext, aad, nonce)`로 미리 만든 nonce를 사용(헤더가 AAD에 nonce를 포함하므로). 복호화 실패 시 어떤 평문 조각도 반환하지 않는다.
- [ ] **Step 4: 통과 확인.** Run: `pnpm --filter @sbuild/crypto test` → PASS
- [ ] **Step 5: Commit** — `git commit -m "feat(crypto): encrypted file format with path-bound AAD"`

---

### Task 3: 서버 설정 + DB 풀 + 마이그레이션

**Files:**
- Create: `packages/server/{package.json,tsconfig.json,vitest.config.ts}`
- Create: `packages/server/src/config.ts`, `src/db/pool.ts`, `src/db/migrate.ts`, `src/db/migrations/001_init.sql`
- Create: `docker-compose.dev.yml`, `.env.example`
- Create: `packages/server/test/helpers/db.ts`
- Test: `packages/server/test/config.test.ts`, `packages/server/test/migrate.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // config.ts
  export interface Config {
    databaseUrl: string; host: string; port: number;
    accessTokenTtlSec: number; refreshTokenTtlSec: number; buildTokenTtlSec: number;
    masterKeyRotationDays: number; requireHttps: boolean; trustProxy: boolean | number | string[];
    loginRateLimitPerMin: number; tokenRateLimitPerMin: number;
  }
  export function loadConfig(env: NodeJS.ProcessEnv): Config; // zod 검증, 실패 시 어떤 변수가 틀렸는지 담은 Error
  // db/pool.ts
  export function createPool(databaseUrl: string): pg.Pool;
  export function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T>; // BEGIN/COMMIT/ROLLBACK
  // db/migrate.ts — schema_migrations 테이블에 적용 기록, 파일명 순서로 1회씩 적용
  export function migrate(pool: pg.Pool): Promise<string[]>; // 새로 적용된 파일명 목록
  // test/helpers/db.ts — TEST_DATABASE_URL 서버에 무작위 이름 DB를 만들고 마이그레이션
  export function createTestDb(): Promise<{ pool: pg.Pool; url: string; drop: () => Promise<void> }>;
  ```
- 환경변수 이름과 기본값: `DATABASE_URL`(필수), `HOST=0.0.0.0`, `PORT=8080`, `ACCESS_TOKEN_TTL_SEC=900`, `REFRESH_TOKEN_TTL_SEC=28800`, `BUILD_TOKEN_TTL_SEC=300`, `MASTER_KEY_ROTATION_DAYS=7`, `REQUIRE_HTTPS=false`, `TRUST_PROXY=false`(`false` | `true` | 홉 수(0 이상 정수) | 쉼표로 구분한 IP/CIDR 목록 — Fastify `trustProxy`로 전달; Railway·단일 리버스 프록시는 `1`), `LOGIN_RATE_LIMIT_PER_MIN=10`, `TOKEN_RATE_LIMIT_PER_MIN=60`. 루트키 변수는 Task 4.
- `docker-compose.dev.yml`: `postgres:17`, 사용자/비밀번호/DB `sbuild`, 호스트 포트 `54329`. 테스트 환경변수 `TEST_DATABASE_URL=postgres://sbuild:sbuild@localhost:54329/sbuild`.
- 마이그레이션 SQL은 빌드 시 `dist/db/migrations`로 복사(빌드 스크립트에 포함).

**001_init.sql 스키마** (컬럼 이름이 이후 태스크의 계약이다):

```sql
CREATE TABLE users (
  id uuid PRIMARY KEY, email text NOT NULL UNIQUE, password_hash text NOT NULL,
  totp_secret_enc bytea NOT NULL, totp_last_step bigint NOT NULL DEFAULT 0,
  role text NOT NULL CHECK (role IN ('admin','developer')),
  disabled_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE projects (
  id uuid PRIMARY KEY, name text NOT NULL UNIQUE,
  rekey_required boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE project_members (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (project_id, user_id));
CREATE TABLE master_keys (
  id uuid PRIMARY KEY, root_key_id text NOT NULL, wrapped bytea,      -- 폐기 시 wrapped = NULL
  created_at timestamptz NOT NULL DEFAULT now(), retired_at timestamptz);
CREATE UNIQUE INDEX master_keys_one_current ON master_keys ((retired_at IS NULL)) WHERE retired_at IS NULL;
CREATE TABLE data_keys (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE, version integer NOT NULL,
  master_key_id uuid REFERENCES master_keys(id), wrapped bytea,       -- destroyed 시 NULL
  status text NOT NULL CHECK (status IN ('active','readonly','destroyed')),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (project_id, version));
CREATE UNIQUE INDEX data_keys_one_active ON data_keys (project_id) WHERE status = 'active';
CREATE TABLE refresh_tokens (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id uuid NOT NULL, token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL, used_at timestamptz, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE build_tokens (
  id uuid PRIMARY KEY, token_hash bytea NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE audit_log (
  id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
  user_id uuid, project_id uuid, action text NOT NULL, result text NOT NULL CHECK (result IN ('ok','denied','error')),
  ip text, client text, detail jsonb NOT NULL DEFAULT '{}');
CREATE INDEX audit_log_at ON audit_log (at DESC);
```

- [ ] **Step 1: 테스트 DB 기동.** Run: `docker compose -f docker-compose.dev.yml up -d` → postgres 컨테이너 healthy
- [ ] **Step 2: 실패하는 테스트 작성**

  ```ts
  test('loadConfig applies defaults', () => { expect(loadConfig({ DATABASE_URL: 'postgres://x' }).accessTokenTtlSec).toBe(900); });
  test('loadConfig rejects missing DATABASE_URL naming the variable', () => { expect(() => loadConfig({})).toThrow(/DATABASE_URL/); });
  test('loadConfig rejects non-numeric PORT', ...);
  test('migrate applies 001_init once and is idempotent', async () => {
    expect(await migrate(pool)).toEqual(['001_init.sql']);
    expect(await migrate(pool)).toEqual([]);
  });
  test('only one active data key per project is allowed', async () => { /* 두 번째 active insert → unique 위반 */ });
  ```
- [ ] **Step 3: 실패 확인.** Run: `pnpm --filter @sbuild/server test` → FAIL
- [ ] **Step 4: 구현.** `withTx`는 예외 시 ROLLBACK 후 재던짐, 클라이언트는 항상 release.
- [ ] **Step 5: 통과 확인.** Run: `pnpm --filter @sbuild/server test` → PASS
- [ ] **Step 6: Commit** — `git commit -m "feat(server): config, postgres pool and initial schema"`

---

### Task 4: 루트키 제공자 + KeyService (마스터키·DEK)

**Files:**
- Create: `packages/server/src/keys/key-provider.ts`, `packages/server/src/keys/key-service.ts`
- Test: `packages/server/test/key-provider.test.ts`, `packages/server/test/key-service.test.ts`

**Interfaces:**
- Consumes: `wrapKey`, `unwrapKey`, `generateKey`, `zeroize`(crypto), `withTx`(Task 3)
- Produces:
  ```ts
  // key-provider.ts
  export interface RootKey { id: string; key: Buffer }
  export interface KeyProvider { current(): RootKey; byId(id: string): RootKey | undefined }
  export class EnvKeyProvider implements KeyProvider { static fromEnv(env: NodeJS.ProcessEnv): EnvKeyProvider }
  export function deriveSubkey(root: RootKey, purpose: string): Buffer; // HKDF-SHA256, 32바이트
  // key-service.ts
  export class RootKeyMismatchError extends Error {}
  export class UnknownRootKeyError extends Error {}   // 알 수 없는 루트키 ID로 봉인된 시크릿 → 기동 실패
  export class KeyNotFoundError extends Error {}
  export class KeyDestroyedError extends Error {}
  export interface ProjectKey { version: number; key: Buffer; status: 'active' | 'readonly' }
  export class KeyService {
    constructor(pool: pg.Pool, keys: KeyProvider, audit: AuditService);
    verifyOrInit(): Promise<void>;                                   // 첫 마스터키 생성 시 master_key.create 감사
    rotateMasterKey(actor?: AuditActor): Promise<{ masterKeyId: string; rewrapped: number }>; // master_key.rotate, via 'admin'
    rotateMasterKeyIfDue(maxAgeDays: number, now?: Date): Promise<boolean>;                  // master_key.rotate, via 'scheduler'
    rewrapMasterKeysWithCurrentRoot(): Promise<number>;
    createProjectKey(projectId: string, client?: pg.PoolClient): Promise<number>; // 새 active 버전 반환, 기존 active→readonly
    getProjectKey(projectId: string, version: number): Promise<ProjectKey>;
    getActiveProjectKey(projectId: string): Promise<ProjectKey>;
    getReadableProjectKeys(projectId: string): Promise<ProjectKey[]>; // active + readonly, 버전 오름차순
    destroyProjectKey(projectId: string, version: number): Promise<void>; // active면 Error
    sealSecret(context: string, plaintext: Buffer): Buffer;   // 현재 루트키로 wrap — TOTP 시크릿용
    openSecret(context: string, sealed: Buffer): Buffer;
  }
  ```
- 환경변수: `ROOT_KEY_ID`(필수), `ROOT_KEY`(base64 32바이트) 또는 `ROOT_KEY_FILE`(파일 내용이 base64) 중 정확히 하나, 선택적으로 `ROOT_KEY_PREVIOUS_ID` + `ROOT_KEY_PREVIOUS`. 32바이트가 아니면 기동 실패.
- wrap context 문자열: 마스터키 `master:<masterKeyId>`, DEK `dek:<projectId>:<version>`. `sealSecret`은 `[루트키 ID 길이 1B][루트키 ID][wrap 결과]` 형식으로 어떤 루트키로 봉인했는지 담는다.
- 동시성: `rotateMasterKey`, `createProjectKey`는 트랜잭션 안에서 `pg_advisory_xact_lock(<고정 키>)`(마스터키용) / `pg_advisory_xact_lock(hashtext(projectId))`(프로젝트용)를 잡는다.
- 마스터키 폐기는 `retired_at = now(), wrapped = NULL`. DEK 폐기는 `status='destroyed', wrapped = NULL`.

- [ ] **Step 1: 실패하는 테스트 작성**

  ```ts
  test('fromEnv rejects both ROOT_KEY and ROOT_KEY_FILE / neither / wrong length', ...);
  test('byId finds previous root key', ...);
  test('verifyOrInit creates exactly one master key on empty db', async () => { /* master_keys count === 1 */ });
  test('verifyOrInit fails fast with wrong root key', async () => {
    await new KeyService(pool, providerA).verifyOrInit();
    await expect(new KeyService(pool, providerWithSameIdDifferentBytes).verifyOrInit()).rejects.toThrow(RootKeyMismatchError);
    // master_keys count 는 여전히 1
  });
  test('verifyOrInit fails when current master was wrapped by unknown root key id', ...);
  test('createProjectKey makes v1 active, then v2 active and v1 readonly', ...);
  test('getProjectKey returns same bytes before and after rotateMasterKey', async () => { /* 재암호화 없이 동일 키 */ });
  test('rotateMasterKey retires old master and nulls its wrapped column', ...);
  test('concurrent rotations do not lose DEKs', async () => {
    await Promise.all([svcA.rotateMasterKey(), svcB.rotateMasterKey()]);
    // 모든 DEK 가 현재 마스터키로 감싸져 있고 getProjectKey 성공, 현재 마스터키 1개
  });
  test('rotateMasterKeyIfDue rotates only when older than maxAgeDays', ...);
  test('rewrapMasterKeysWithCurrentRoot moves masters from previous to current root id', ...);
  test('destroyProjectKey refuses active version; destroyed version throws KeyDestroyedError on get', ...);
  test('sealSecret/openSecret round-trip and survive root key rewrap via previous key', ...);
  ```
- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/server test -- key` → FAIL
- [ ] **Step 3: 구현.** 언랩된 마스터키는 각 메서드 범위 안에서만 쓰고 끝나면 `zeroize`. 반환하는 `ProjectKey.key`는 호출자가 소유.
- [ ] **Step 4: 통과 확인.** Run: `pnpm --filter @sbuild/server test` → PASS
- [ ] **Step 5: Commit** — `git commit -m "feat(server): root/master/data key hierarchy with rotation"`

---

### Task 5: 비밀번호·TOTP·토큰 + AuthService + UserService

**Files:**
- Create: `packages/server/src/auth/{password.ts,totp.ts,token-service.ts,auth-service.ts}`, `packages/server/src/users/user-service.ts`, `packages/server/src/audit/audit-service.ts`
- Test: `packages/server/test/password.test.ts`, `test/totp.test.ts`, `test/auth-service.test.ts`, `test/audit-service.test.ts`

**Interfaces:**
- Consumes: `KeyService.sealSecret/openSecret`, `deriveSubkey`(Task 4), `withTx`
- Produces:
  ```ts
  // password.ts — 형식 "scrypt$32768$8$1$<salt b64>$<hash b64>", 64바이트 해시, timingSafeEqual
  export function hashPassword(pw: string): Promise<string>;
  export function verifyPassword(pw: string, stored: string): Promise<boolean>;
  // totp.ts — SHA1, 6자리, 30초, 허용 오차 ±1 스텝
  export function generateTotpSecret(): string; // base32
  export function totpUri(email: string, secret: string): string; // issuer "SchrodingerBuild"
  export function matchTotpStep(secret: string, code: string, now?: number): number | null; // 일치한 스텝 번호
  // token-service.ts — HS256, 서명 키 = deriveSubkey(keys.current(), 'access-token-v1')
  export interface AccessClaims { userId: string; role: 'admin' | 'developer' }
  export class TokenService {
    constructor(keys: KeyProvider, ttlSec: number);
    issue(claims: AccessClaims, now?: Date): Promise<{ token: string; expiresAt: Date }>;
    verify(token: string): Promise<AccessClaims>; // 실패 시 AuthError('INVALID_TOKEN')
  }
  // auth-service.ts
  export type AuthErrorCode = 'INVALID_CREDENTIALS' | 'INVALID_TOKEN' | 'REFRESH_REUSED' | 'USER_DISABLED';
  export class AuthError extends Error { readonly code: AuthErrorCode }
  export interface TokenPair { accessToken: string; accessExpiresAt: string; refreshToken: string; refreshExpiresAt: string } // ISO 8601
  export interface RequestMeta { ip?: string; client?: string }
  export class AuthService {
    constructor(pool: pg.Pool, keys: KeyService, tokens: TokenService, audit: AuditService, cfg: Pick<Config, 'refreshTokenTtlSec'>);
    login(input: { email: string; password: string; totp: string }, meta: RequestMeta): Promise<TokenPair>;
    refresh(refreshToken: string, meta: RequestMeta): Promise<TokenPair>;
    logout(refreshToken: string, meta: RequestMeta): Promise<void>; // 해당 계열 전체 revoke, 감사에 ip·client
    revokeAllSessions(userId: string): Promise<number>;
    authenticate(accessToken: string): Promise<AccessClaims>; // JWT 검증 + DB에서 disabled_at 확인
  }
  // users/user-service.ts
  export function normalizeEmail(email: string): string; // trim + toLowerCase
  export interface UserSummary { id: string; email: string; role: 'admin' | 'developer'; disabledAt: string | null }
  export class UserService {
    constructor(pool: pg.Pool, keys: KeyService);
    create(input: { email: string; password: string; role: 'admin' | 'developer' }): Promise<{ id: string; totpUri: string }>;
    list(): Promise<UserSummary[]>;
    get(id: string): Promise<UserSummary>;
    hasAdmin(): Promise<boolean>;
  }
  // audit/audit-service.ts
  export interface AuditEntry { userId?: string; projectId?: string; action: string; result: 'ok' | 'denied' | 'error'; ip?: string; client?: string; detail?: Record<string, unknown> }
  export class AuditService {
    constructor(pool: pg.Pool);
    record(e: AuditEntry, client?: pg.PoolClient): Promise<void>;
    list(q: { limit: number; since?: Date }): Promise<Array<AuditEntry & { id: string; at: string }>>;
  }
  ```
- 리프레시 토큰: 32바이트 무작위 → base64url 문자열을 클라이언트에, DB에는 SHA-256 해시만. 로그인 시 새 `family_id`, `expires_at = now + refreshTokenTtlSec`. refresh 시 새 토큰은 **같은 family의 같은 `expires_at`**을 상속(절대 만료). 이미 `used_at`이 있는 토큰이 다시 오면 계열 전체 revoke + `REFRESH_REUSED`.
- TOTP 재사용 방지: 일치한 스텝이 `totp_last_step` 이하이면 거부, 성공 시 갱신.
- TOTP 시크릿은 `sealSecret('totp:<userId>', ...)`로 봉인해 저장.
- 로그인 실패 사유는 외부에 구분하지 않는다(항상 `INVALID_CREDENTIALS`). 존재하지 않는 이메일도 비밀번호 해시 검증과 비슷한 시간이 걸리도록 더미 해시를 검증한다. 감사 로그에는 `login` / `denied` + `detail.reason`.
- 감사 로그 action 이름(이후 태스크 공통): `login`, `refresh`, `logout`, `key.fetch`, `build_token.issue`, `build_token.redeem`, `user.create`, `user.disable`, `session.revoke`, `project.create`, `member.add`, `member.remove`, `dek.rotate`, `dek.destroy`, `master.rotate`, `root.rewrap`, `rekey.complete`. `detail`에 키·비밀번호·토큰 원문을 넣지 않는다.

- [ ] **Step 1: 실패하는 테스트 작성**

  ```ts
  test('hashPassword/verifyPassword round-trip; wrong password false; tampered hash false', ...);
  test('matchTotpStep accepts current and ±1 step, rejects ±2', ...);
  test('login returns token pair with 900s access and 28800s refresh expiry', ...);
  test('login normalizes email', async () => { /* 'admin@x.com' 생성 후 ' Admin@X.com ' 로 로그인 성공 */ });
  test('login rejects wrong password, wrong totp, unknown email with INVALID_CREDENTIALS', ...);
  test('login rejects reused totp code', ...);
  test('login rejects disabled user', ...);
  test('refresh rotates token and keeps absolute expiry', async () => { /* 새 refreshExpiresAt === 최초 값 */ });
  test('refresh token reuse revokes the whole family', async () => {
    const p1 = await auth.login(...); const p2 = await auth.refresh(p1.refreshToken, {});
    await expect(auth.refresh(p1.refreshToken, {})).rejects.toMatchObject({ code: 'REFRESH_REUSED' });
    await expect(auth.refresh(p2.refreshToken, {})).rejects.toMatchObject({ code: 'REFRESH_REUSED' });
  });
  test('refresh fails after absolute expiry', ...); // now 주입 또는 DB 값 조작
  test('authenticate rejects token of user disabled after issue', ...);
  test('audit records failed login without password in detail', ...);
  test('totp secret is not stored in plaintext', async () => { /* users.totp_secret_enc 에 base32 시크릿 문자열 없음 */ });
  ```
- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/server test -- auth` → FAIL
- [ ] **Step 3: 구현.**
- [ ] **Step 4: 통과 확인.** Run: `pnpm --filter @sbuild/server test` → PASS
- [ ] **Step 5: Commit** — `git commit -m "feat(server): password, TOTP, access/refresh tokens and audit log"`

---

### Task 6: HTTP 앱 + 인증 플러그인 + 인증 라우트

**Files:**
- Create: `packages/server/src/http/{app.ts,auth-plugin.ts,errors.ts}`, `src/http/routes/auth.ts`, `src/deps.ts`
- Create: `packages/server/test/helpers/app.ts`
- Test: `packages/server/test/http-auth.test.ts`

**Interfaces:**
- Consumes: Task 4·5의 서비스
- Produces:
  ```ts
  // deps.ts — 최종 형태. Task 6에서는 projectService·buildTokenService 없이 정의하고 Task 7에서 추가한다
  export interface AppDeps { config: Config; pool: pg.Pool; keyService: KeyService; authService: AuthService;
    userService: UserService; projectService: ProjectService; buildTokenService: BuildTokenService; audit: AuditService }
  export function createDeps(config: Config, keys: KeyProvider): Promise<AppDeps>; // pool 생성, migrate, verifyOrInit
  // app.ts
  export function buildApp(deps: AppDeps): Promise<FastifyInstance>;
  // auth-plugin.ts — Fastify 데코레이터
  //   request.user: AccessClaims | undefined
  //   app.requireUser   (preHandler) — 없으면 401
  //   app.requireAdmin  (preHandler) — 401 / 403
  //   requestMeta(req): RequestMeta  — ip, 헤더 'x-schrodinger-client' 값(extension|cli|container 외에는 'unknown')
  // test/helpers/app.ts
  export function createTestApp(): Promise<{ app: FastifyInstance; deps: AppDeps; drop(): Promise<void>;
    createUser(role: 'admin'|'developer', email?: string): Promise<{ id: string; email: string; password: string; totpSecret: string }>;
    loginAs(user): Promise<TokenPair>; }>; // totpSecret은 UserService.create가 돌려준 totpUri의 secret 파라미터에서 추출, loginAs가 현재 TOTP 코드 계산
  ```
- 라우트 (요청/응답 JSON, 키 이름 고정):
  - `GET /healthz` → `200 {"ok":true}` (인증 불필요, DB `SELECT 1` 포함)
  - `POST /auth/login` `{email,password,totp}` → `200 TokenPair` / `401 {"error":"INVALID_CREDENTIALS"}`; `@fastify/rate-limit`로 IP당 분당 `loginRateLimitPerMin`회, 초과 시 `429`
  - `POST /auth/refresh` `{refreshToken}` → `200 TokenPair` / `401 {"error":"REFRESH_REUSED" | "INVALID_TOKEN"}`
  - `POST /auth/logout` `{refreshToken}` → `204`
  - `/auth/refresh`, `/auth/logout`, `/build-tokens/redeem`은 IP당 분당 `tokenRateLimitPerMin`회, 초과 시 `429 {"error":"RATE_LIMITED"}`
  - `GET /me` → `200 {id,email,role}`
- 에러 응답 형식은 항상 `{"error": "<CODE>", "message"?: string}`. `errors.ts`가 `AuthError`→401, 권한 없음→403(`FORBIDDEN`), `KeyNotFoundError`/미존재→404(`NOT_FOUND`), `KeyDestroyedError`→410(`KEY_DESTROYED`), zod 검증 실패→400(`BAD_REQUEST`) 매핑. 그 외는 500 `INTERNAL`이고 내부 메시지는 노출하지 않는다.
- `requireHttps=true`면 `x-forwarded-proto`(trustProxy) 또는 실제 프로토콜이 https가 아닌 요청을 `/healthz` 제외 `400 {"error":"HTTPS_REQUIRED"}`.
- 요청 본문 검증은 zod 스키마. Fastify 로거는 `authorization` 헤더와 본문을 기록하지 않도록 redact.

- [ ] **Step 1: 실패하는 테스트 작성** (`app.inject` 사용)

  ```ts
  test('GET /healthz returns ok', ...);
  test('login → /me returns user without password_hash or totp fields', ...);
  test('login with bad body returns 400 BAD_REQUEST', ...);
  test('11th login attempt in a minute returns 429', ...);
  test('refresh and reuse flow over HTTP', ...);
  test('logout makes refresh token unusable', ...);
  test('/me with missing or garbage bearer returns 401', ...);
  test('requireHttps rejects plain http but allows x-forwarded-proto https', ...);
  test('500 errors do not leak internal messages', ...);
  ```
- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/server test -- http-auth` → FAIL
- [ ] **Step 3: 구현.**
- [ ] **Step 4: 통과 확인.** Run: `pnpm --filter @sbuild/server test` → PASS
- [ ] **Step 5: Commit** — `git commit -m "feat(server): fastify app, auth plugin and auth routes"`

---

### Task 7: 프로젝트 서비스 + 키 조회 + 빌드 토큰

**Files:**
- Create: `packages/server/src/projects/project-service.ts`, `src/build-tokens/build-token-service.ts`, `src/http/routes/projects.ts`, `src/http/routes/build-tokens.ts`
- Modify: `src/deps.ts`, `src/http/app.ts`
- Test: `packages/server/test/project-service.test.ts`, `test/build-token-service.test.ts`, `test/http-projects.test.ts`

**Interfaces:**
- Consumes: `KeyService`, `AuditService`, `requireUser`, `requestMeta`
- Produces:
  ```ts
  export interface ProjectSummary { id: string; name: string; rekeyRequired: boolean; activeVersion: number }
  export class ProjectService {
    constructor(pool: pg.Pool, keys: KeyService, audit: AuditService);
    create(name: string): Promise<string>;                      // 프로젝트 + DEK v1, 한 트랜잭션
    addMember(projectId: string, userId: string): Promise<void>;
    removeMember(projectId: string, userId: string): Promise<{ newVersion: number }>; // 제거 + DEK 교체 + rekey_required
    rotateKeysForUser(userId: string, c: pg.PoolClient): Promise<string[]>;           // 멤버였던 프로젝트마다 DEK 교체 + rekey_required, 프로젝트 ID 목록
    isMember(projectId: string, userId: string): Promise<boolean>;
    listForUser(userId: string): Promise<ProjectSummary[]>;
    get(projectId: string): Promise<ProjectSummary>;
    completeRekey(projectId: string, version: number, actor: AuditActor & { userId: string }): Promise<void>; // version ≠ 현재 active → RekeyStaleError
  }
  export class BuildTokenError extends Error { readonly code: 'INVALID' | 'EXPIRED' | 'USED' }
  export class BuildTokenService {
    constructor(pool: pg.Pool, ttlSec: number);
    issue(userId: string, projectId: string): Promise<{ token: string; expiresAt: string }>;
    redeem(token: string): Promise<{ userId: string; projectId: string }>;
  }
  ```
- `redeem`은 단일 `UPDATE build_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING ...`로 원자적으로 처리. 0행이면 별도 조회로 `EXPIRED`/`USED`/`INVALID`를 구분(응답 코드 구분용). 토큰 소유자가 그사이 비활성화됐거나 멤버가 아니면 거부.
- 라우트 (모두 `requireUser`, 멤버가 아니면 403; 관리자도 멤버여야 키를 받는다 **[계획 작성자 판단: 키 접근은 멤버십으로만]**):
  - `GET /projects` → `200 ProjectSummary[]`
  - `GET /projects/:id` → `200 ProjectSummary`
  - `GET /projects/:id/keys/active` → `200 {"version":n,"key":"<base64>"}`
  - `GET /projects/:id/keys/:version` → `200 {"version":n,"key":"<base64>","status":"active"|"readonly"}` / 404 / 410
  - `POST /projects/:id/build-tokens` → `201 {"token","expiresAt"}`
  - `POST /projects/:id/rekey-complete` `{"version":n}` → `204`; `version`이 현재 active DEK 버전이 아니면 `409 {"error":"REKEY_STALE"}` (조건부 UPDATE 한 번으로 원자적)
  - `POST /build-tokens/redeem` `{token}` (**액세스 토큰 불필요** — 컨테이너용) → `200 {"projectId","keys":[{"version","key","status"}]}` / `401 {"error":"BUILD_TOKEN_INVALID"|"BUILD_TOKEN_EXPIRED"|"BUILD_TOKEN_USED"}`
- 모든 키 반환에 `key.fetch` 또는 `build_token.redeem` 감사 로그(성공·거부 모두).
- 키 응답에 `Cache-Control: no-store`.

- [ ] **Step 1: 실패하는 테스트 작성**

  ```ts
  test('create makes project with active v1 and creator is not auto-member', ...);
  test('removeMember rotates DEK and sets rekeyRequired', async () => { /* activeVersion 2, v1 readonly */ });
  test('non-member gets 403 on keys, build-tokens, and project detail', ...);
  test('member fetches active key; bytes decrypt a file encrypted by @sbuild/crypto with same key', ...);
  test('readonly version is fetchable, destroyed version is 410', ...);
  test('build token redeems once with all readable keys', ...);
  test('redeem is atomic under concurrency', async () => {
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => svc.redeem(token)));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  });
  test('redeem after 300s returns BUILD_TOKEN_EXPIRED', ...);    // expires_at 조작
  test('redeem of garbage token returns BUILD_TOKEN_INVALID', ...);
  test('redeem fails if issuing user was disabled after issue', ...);
  test('key responses carry Cache-Control: no-store', ...);
  test('rekey-complete clears rekeyRequired and is audited', ...);
  ```
- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/server test -- project build-token` → FAIL
- [ ] **Step 3: 구현.**
- [ ] **Step 4: 통과 확인.** Run: `pnpm --filter @sbuild/server test` → PASS
- [ ] **Step 5: Commit** — `git commit -m "feat(server): projects, key fetch and one-time build tokens"`

---

### Task 8: 관리자 API (사용자 비활성화 → 자동 키 교체 포함)

**Files:**
- Create: `packages/server/src/http/routes/admin.ts`
- Modify: `src/users/user-service.ts`, `src/http/app.ts`
- Test: `packages/server/test/http-admin.test.ts`

**Interfaces:**
- Consumes: `UserService`, `AuthService.revokeAllSessions`, `ProjectService.rotateKeysForUser`, `KeyService`의 회전·폐기 메서드, `AuditService.list`
- Produces:
  ```ts
  // UserService에 추가
  disable(userId: string, deps: { auth: AuthService; projects: ProjectService }): Promise<{ rotatedProjects: string[] }>;
  // 한 트랜잭션: disabled_at 설정 → rotateKeysForUser → 세션 revoke. 이미 비활성이면 no-op로 빈 목록
  ```
- 라우트 (모두 `requireAdmin`, 모든 변경은 감사 로그):
  - `GET /admin/users` → `UserSummary[]`
  - `POST /admin/users` `{email,password,role}` → `201 {"id","totpUri"}` (비밀번호 최소 12자, 위반 시 400)
  - `POST /admin/users/:id/disable` → `200 {"rotatedProjects":[...]}`; 자기 자신 비활성화는 `400 {"error":"CANNOT_DISABLE_SELF"}`
  - `POST /admin/users/:id/sessions/revoke` → `200 {"revoked":n}`
  - `POST /admin/projects` `{name}` → `201 {"id"}`
  - `POST /admin/projects/:id/members` `{userId}` → `204`
  - `DELETE /admin/projects/:id/members/:userId` → `200 {"newVersion":n}`
  - `POST /admin/projects/:id/keys/rotate` → `200 {"version":n}`
  - `POST /admin/projects/:id/keys/:version/destroy` → `204`; active 버전은 `409 {"error":"KEY_ACTIVE"}`
  - `POST /admin/master-key/rotate` → `200 {"rewrapped":n}`
  - `POST /admin/root-key/rewrap` → `200 {"rewrapped":n,"resealed":m}` (마스터키 재wrap + 모든 TOTP 시크릿을 현재 루트키로 재봉인)
  - `GET /admin/audit?limit=100&since=<ISO>` → 최신순 배열, `limit` 최대 1000

- [ ] **Step 1: 실패하는 테스트 작성**

  ```ts
  test('developer gets 403 on every /admin route', ...);   // 라우트 목록 순회
  test('create user returns otpauth uri and new user can log in', ...);
  test('disable user rotates DEK for each member project and sets rekeyRequired', async () => {
    // dev 가 프로젝트 A,B 멤버, C 비멤버 → rotatedProjects 는 [A,B], C activeVersion 은 1 유지
  });
  test('after disable: old access token 401, refresh 401, build token redeem 401', ...);
  test('key fetched before disable cannot decrypt file encrypted with new active key', ...);
  test('cannot disable self', ...);
  test('destroy active key returns 409; destroy readonly then fetch returns 410', ...);
  test('master-key rotate keeps all project keys readable', ...);
  test('audit endpoint lists dek.rotate and user.disable entries without key material', ...);
  ```
- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/server test -- http-admin` → FAIL
- [ ] **Step 3: 구현.**
- [ ] **Step 4: 통과 확인.** Run: `pnpm --filter @sbuild/server test` → PASS
- [ ] **Step 5: Commit** — `git commit -m "feat(server): admin API with automatic key rotation on user disable"`

---

### Task 9: 스케줄러 + 부트스트랩 + Docker 배포

**Files:**
- Create: `packages/server/src/scheduler.ts`, `src/main.ts`, `src/bootstrap.ts`
- Create: `docker/server.Dockerfile`, `docker-compose.yml`
- Modify: `.env.example`, 루트 `package.json`(스크립트 `dev:db`, `server:start`)
- Test: `packages/server/test/scheduler.test.ts`, `packages/server/test/bootstrap.test.ts`

**Interfaces:**
- Consumes: `createDeps`, `buildApp`, `KeyService.rotateMasterKeyIfDue`, `UserService.create/hasAdmin`
- Produces:
  ```ts
  // scheduler.ts — 시작 직후 1회 + intervalMs마다 rotateMasterKeyIfDue, 예외는 로깅하고 계속
  export function startScheduler(keys: KeyService, opts: { rotationDays: number; intervalMs?: number /* 기본 3600000 */; log: (msg: string, err?: unknown) => void }): () => void; // stop
  // bootstrap.ts — `node dist/bootstrap.js create-admin --email <e> --password <p>`
  export function runBootstrap(argv: string[], deps: AppDeps, out: (line: string) => void): Promise<number>; // exit code
  ```
- `main.ts`: `loadConfig` → `EnvKeyProvider.fromEnv` → `createDeps`(실패 시 에러 출력 후 `process.exit(1)`) → `buildApp` → `listen({host, port})` → `startScheduler`. SIGTERM/SIGINT에 스케줄러 중지·서버 종료·풀 종료.
- 부트스트랩: 관리자가 이미 있으면 `"admin already exists"` 출력, exit 1. 성공 시 사용자 ID와 `otpauth://` URI를 출력하고 exit 0.
- Dockerfile: 멀티 스테이지(`node:22-slim`), pnpm으로 crypto·server 빌드, 런타임 스테이지는 프로덕션 의존성과 `dist`만, 비루트 사용자, `CMD ["node","packages/server/dist/main.js"]`, `EXPOSE 8080`.
- `docker-compose.yml`: `postgres:17`(볼륨 `pgdata`, healthcheck) + `server`(빌드, `depends_on: condition: service_healthy`, `env_file: .env`, 포트 `127.0.0.1:8080:8080` — 앞단에 TLS 리버스 프록시를 두고 `REQUIRE_HTTPS=true`·`TRUST_PROXY` 설정, 8080을 평문 HTTP로 LAN에 노출하지 않음). 루트키는 `ROOT_KEY_FILE=/run/secrets/root_key` + compose `secrets`로 주입하는 예시를 제공.
- `.env.example`: 모든 변수와 기본값, 루트키 생성 명령 주석(`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`), **"루트키와 DB를 모두 잃으면 모든 소스가 영구히 복구 불가능"** 경고 주석 (spec 9장).

- [ ] **Step 1: 실패하는 테스트 작성**

  ```ts
  test('scheduler rotates on start when master key is older than rotationDays', ...);
  test('scheduler keeps running after a rotation error', ...);  // rotateMasterKeyIfDue 가 1회 throw
  test('stop() prevents further rotations', ...);               // vi.useFakeTimers
  test('bootstrap creates first admin and prints otpauth uri', ...);
  test('bootstrap refuses when an admin exists', ...);
  test('bootstrap rejects missing --email or short password', ...);
  ```
- [ ] **Step 2: 실패 확인.** Run: `pnpm --filter @sbuild/server test -- scheduler bootstrap` → FAIL
- [ ] **Step 3: 구현.**
- [ ] **Step 4: 통과 확인.** Run: `pnpm test` → 전 패키지 PASS, `pnpm typecheck` → 오류 없음
- [ ] **Step 5: 온프레미스 기동 검증**

  ```powershell
  Copy-Item .env.example .env   # ROOT_KEY_ID 설정, 루트키 파일 생성
  docker compose up -d --build
  docker compose exec server node packages/server/dist/bootstrap.js create-admin --email admin@example.com --password "correct-horse-battery"
  curl http://localhost:8080/healthz
  ```
  Expected: 부트스트랩이 `otpauth://totp/SchrodingerBuild:admin@example.com?...` 출력, `/healthz`가 `{"ok":true}`.
- [ ] **Step 6: 잘못된 루트키 기동 실패 검증.** `.env`의 루트키를 다른 값으로 바꾸고 `docker compose up -d server` → `docker compose logs server`에 `RootKeyMismatchError`가 보이고 컨테이너가 종료 상태. 원래 키로 되돌리면 정상 기동.
- [ ] **Step 7: Commit** — `git commit -m "feat(server): master key scheduler, admin bootstrap and docker compose deployment"`

---

## 마일스톤 1 완료 기준 (spec 10장 대응)

- spec 10-5(빌드 토큰 재사용·만료 거부): Task 7
- spec 10-6(계정 비활성화 후 접근 불가 — 이 구현은 액세스 토큰 검증 시 DB를 확인하므로 15분이 아니라 즉시): Task 5, 8
- spec 10-7(마스터키 갱신 후 기존 키 그대로): Task 4, 8
- spec 10-8 중 온프레미스 부분: Task 9 (Railway + Supabase는 마일스톤 7)
- spec 10-9(라이브러리·API·토큰 테스트): 전체
- spec 10-10 중 서버 부분(비활성화 시 DEK 자동 교체): Task 8 (클라이언트 `sbuild rekey`는 마일스톤 3)
