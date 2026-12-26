# M14 배포 자격 증명(실행 전용) 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 관리자가 만든 배포 자격 증명으로 `sbuild run`이 사람의 로그인 없이 시작하고, systemd가 재부팅·앱의 죽음·서버 두절 뒤에 다시 시작한다. 그 자격 증명으로는 결과물 키만 받는다.

**Architecture:**
- **서버:** 표 `deploy_credentials`(마이그레이션 009)와 `DeployCredentialService`, 관리자 경로 셋, 기계 경로 둘. `build_tokens`는 그대로 둔다. 사용자 비활성화가 자격 증명을 폐기하고 키 교체 대상을 넓힌다.
- **`edit-client`:** 기계 경로의 클라이언트 메서드 둘. `SessionMonitor`의 만료 타이머를 Node의 상한으로 자른다.
- **CLI:** 비밀 읽기(`credential.ts`)와 로그인·자격 증명을 가리는 인터페이스(`run-access.ts`)를 더한다. 볼륨, 도우미, 앱, 정리는 그대로다. 자격 증명으로 돌 때만 종료 코드 표를 따로 쓴다.

**Tech Stack:** Node 22, TypeScript ESM, Fastify, zod, PostgreSQL, Vitest, pnpm, Docker, systemd(스파이크와 실측은 GitHub의 `ubuntu-latest` 러너). 새 npm 의존성은 없다.

**Spec:** `docs/superpowers/specs/2026-12-26-m14-deploy-credentials-design.md`(요청자 승인 2026-12-26, D1–D5 모두 권장안). 아래의 절 번호는 이 설계의 것이다. Grok 계획 검토(서버 쪽 MUST 6·SHOULD 6·NIT 1, CLI·운영 쪽 MUST 7·SHOULD 4·NIT 2)를 반영했다. 받지 않은 것은 하나다: 비활성화를 두 트랜잭션으로 나누는 제안은 원자성을 깨고, 나누지 않아도 다음 시작이 폐기를 안다(표의 "두 번째 확인").

| Task | 무엇 | 설계 |
|---|---|---|
| 1 | 스파이크 S1·S2와 보고서 | 7.1, 7.3 |
| 2 | 서버: 표와 `DeployCredentialService` | 5.1, 5.2, 5.3 |
| 3 | 서버: 관리자 경로와 기계 경로, 한도, 감사 | 5.2, 5.3 |
| 4 | 서버: 비활성화 때의 폐기와 키 교체 | 5.4 |
| 5 | `edit-client`: 메서드, 타이머 상한, 계약 시험 | 5.6, 6 |
| 6 | CLI: 비밀 읽기와 명령줄 | 5.5 |
| 7 | CLI: 자격 증명으로 실행, 종료 코드, SIGTERM | 5.6 |
| 8 | 운영 문서와 실제 Docker 시험 | 5.7, 5.8 |
| 9 | 실측 하네스와 워크플로 | 7.2 |
| 10 | 실측 C1–C9, 보고서, 마무리 | 7.2 |

## 계획에서 정한 값

설계 9장(구현자 재량)과 설계가 비워 둔 값이다. 설계와 달라지는 것은 **굵게** 적었고, 그 작업의 PR이 설계의 해당 절에 `**[M14 구현]**` 문단으로 옮긴다. 스파이크가 정하는 칸은 Task 1의 커밋에서 고친다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| 서버 파일 | `src/deploy-credentials/deploy-credential-service.ts`, `src/http/routes/deploy-credentials.ts`(관리자 셋과 기계 둘) | 설계 9장 |
| 한도 | 새 변수 `DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN`, 기본 60. 자격 증명·경로마다 세고, 한때 유효했던 비밀은 비밀마다 같은 값으로 센다. 모르는 비밀은 `TOKEN_RATE_LIMIT_PER_MIN`으로 IP마다 센다. 편집 세션의 10을 쓰지 않는 까닭: 앱 하나가 분당 2번 확인하므로, 한 서버에서 같은 자격 증명으로 앱 여섯을 돌리면 10을 넘는다. 60이면 30개다 | 5.3의 "같은 모양" |
| **두 번째 확인** | **교환은 키를 읽은 뒤 `UPDATE … SET last_used_at = now() WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()`로 살아 있는지 보고 사용 시각을 함께 적는다. 이 문장은 진행 중인 폐기의 행 잠금을 기다린다.** 설계 5.3은 기다리지 않는다고 했지만, `last_used_at`을 적으려면 어차피 그 행을 기다린다. 기다리는 쪽이 더 엄격하고, 교환은 다른 잠금을 쥐지 않으므로 교착이 없다. 비활성화가 길어져 CLI의 요청 상한(10초)을 넘으면 그 시작은 4로 끝나고, 30초 뒤의 다시 시작이 폐기를 알고 3으로 멈춘다. 비활성화 트랜잭션은 나누지 않는다 | 5.3 |
| 만든 사람의 세션 세대 | 만들기는 활성 여부와 함께 `session_epoch`도 본다(`SessionEpochError` → `401 INVALID_TOKEN`). 만드는 요청이 세션 폐기와 겹치면 오래 사는 자격 증명이 남기 때문이다. 편집 세션 발급과 같다 | 5.2 |
| 결과물 키 함수 | `KeyService.getReadableArtifactKeys(projectId): Promise<ArtifactKey[]>`(`{ version; key; status }`, `key`는 새로 파생한 버퍼). `this.getReadableProjectKeys`로 읽고, 판마다 한 번 파생하고, `finally`에서 DEK 버퍼만 지운다. 파생한 버퍼는 부른 쪽이 응답을 만든 뒤 지운다. 두 교환 경로가 함께 쓴다 | 4.1 |
| 감사 이름 | 교환의 거부는 `deploy_credential.redeem`, 상태 확인의 거부는 `deploy_credential.status`. `reason`은 `invalid`, `revoked`, `expired` | 5.3 |
| 만드는 상한 | `MAX_LIVE_CREDENTIALS = 20`. 만료되거나 폐기된 것은 세지 않는다 | 5.2 |
| CLI 파일 | `src/credential.ts`(비밀 읽기), `src/run-access.ts`(`RunAccess`, `LoginAccess`, `CredentialAccess`, `expiryWarner`), `src/run-exit.ts`(종료 코드) | 설계 9장 |
| 시작 순서 | `CredentialAccess.open`이 `GET /deploy-credentials/current`를 먼저 부른다. 프로젝트가 봉인 파일의 것과 다르면 교환하지 않고 종료 2다. 교환은 `runApp`이 지금의 자리에서 한다 | 5.6 |
| 경로를 메시지에 넣지 않음 | 자격 증명 파일의 오류 메시지에는 준 경로도 넣지 않는다. 비밀을 경로 자리에 잘못 넣으면 저널에 남기 때문이다 | A2 |
| 열기 플래그 | `O_RDONLY \| O_NOFOLLOW \| O_NONBLOCK`. `O_NONBLOCK`이 없으면 FIFO를 여는 데서 멈춘다 | 5.5 |
| 종료 코드의 나머지 | 서버 주소 형식 오류(`InvalidServerUrlError`)는 2. 도우미의 `BAD_BUNDLE`, `WRONG_PROJECT`, `UNKNOWN_KEY`, `TAMPERED`, `BAD_PAYLOAD`는 봉인 파일의 문제라 2. 그 밖의 도우미·Docker·이미지 오류와 서버의 다른 4xx는 1 | 5.6 표 |
| 만료 알림 | `EXPIRY_WARN_MS = 14일`, `EXPIRY_WARN_EVERY_MS = 24시간`. 문구: `배포 자격 증명이 N일 안에 만료됩니다. 새로 만들어 바꾸세요.` N은 남은 시간을 올림한 날수다 | 5.6 |
| 판 | `@sbuild/cli` 0.1.2 → 0.2.0(Task 7). `sbuild-ui`와 `sbuild-workspace`는 올리지 않는다. `images/`와 작업 공간 번들의 입력이 바뀌지 않는다 | AGENTS.md |
| 파일 권한 예외 | **둔다**(S1). 부모 폴더의 경로가 `CREDENTIALS_DIRECTORY`와 같고, 폴더의 소유자가 root이고, 파일이 uid 0, gid 0이고 `mode`가 정확히 `0o440`일 때만 받는다. systemd 255는 `User=` 서비스에 root 소유 `0440`과 ACL로 주고, 249는 그 계정 소유 `0400`으로 준다 | `docs/superpowers/reports/2026-12-26-m14-spikes.md` |
| systemd 유닛 | 설계 5.7의 값 그대로(S2). 경로만 `%d/sbuild`가 아니라 `${CREDENTIALS_DIRECTORY}/sbuild`다. `%d`와 `LoadCredentialEncrypted=`는 systemd 249(Ubuntu 22.04)에 없다 | 같은 보고서 |

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). 스파이크와 실측도 Claude가 한다.
- **Grok:** PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`, `.superpowers/review/`). 지적은 코드와 실측으로 확인한 뒤 반영한다.
- **병합:** CI 통과, Grok 검토 반영, Cursor 승인. 그다음 AGENTS.md "작업 방식"의 순서를 따른다. 설계의 위험은 high다. Task 2–7과 Approval Agent가 `Risk: high`로 본 PR은 PR마다 요청자의 허락을 받고, 그 허락을 병합 전에 PR 댓글로 남긴다.
- **요청자에게 묻는 것:** 위의 병합 허락, 그리고 설계 7.3의 멈춤 조건에 걸릴 때다. 멈춤 조건이면 다른 방법으로 바꾸지 않고 결과와 선택지를 낸다.
- **순서:** 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10. 4와 5는 서로 기대지 않는다. 6은 1에만 기댄다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **A1:** 자격 증명으로 받은 어떤 응답에도 DEK나 이름 키가 없다. 기계 경로의 코드는 `getNameKey`와 `getReadableProjectKeys`를 직접 부르지 않는다.
- **A2:** 비밀이나 키가 명령 인자, 환경 변수, 컨테이너 설정·라벨·파일, 로그, 감사 detail, 오류 응답에 없다. 서버 DB에는 SHA-256 해시만 있다.
- **A3:** 폐기·만료 뒤 15분 안에 평문 볼륨이 사라진다. **A4:** CLI가 끝나면 앱도 끝난다. 결과물 키를 디스크에 두지 않는다. **A5:** Docker 소켓을 컨테이너에 붙이지 않는다.
- **A6:** 로그인으로 도는 `sbuild run`, `build`, `test`의 동작과 종료 코드는 바뀌지 않는다. 예외는 SIGTERM 정리 하나다.
- **비밀의 형식:** `sbdc_` + 32바이트 난수의 base64url. 정규식 `^sbdc_[A-Za-z0-9_-]{43}$`.
- **만료:** 필수. `expiresInDays`는 1–365의 정수, 기본 90.
- **잠금:** 새 advisory lock은 없다. 만들기는 `users` 행(`FOR SHARE`) → `projects` 행(`FOR UPDATE`)만 잠근다. `projects` 행을 쥔 채 advisory lock을 잡지 않는다. 개수는 잠그지 않는 집계로 센다. 관리자의 폐기는 자격 증명 행 하나의 `UPDATE`뿐이다. 비활성화의 폐기는 `users` 행 다음, 마스터 키 잠금 전이다. 폐기하는 두 길은 모두 `projects` 행도 advisory lock도 잡지 않는다(비활성화는 자격 증명 행을 쥔 채 나중에 `projects` 행을 기다린다).
- **바꾸지 않는 것:** `build_tokens`, 확장, `images/`, 도우미, 감시, 봉인 파일 형식, 확인 간격 30초와 두절 270초.
- **무인 실행은 Linux만 지원한다.** `--credential-file`은 Windows에서 거부한다.
- **PR 전에:** `pnpm typecheck`, `pnpm build`, 바꾼 패키지의 시험을 돌린다. CLI를 바꾸면 `node scripts/test-linux.mjs`도 돌린다. 숫자를 PR 본문에 적는다.
- **문서:** 동작을 바꾸는 PR이 `docs/`와 `.env.example`을 함께 고친다. 문구는 한국어, 코드와 주석은 영어다.

## Review Focus

1. **비밀을 경로 자리에 넣음:** `--credential-file sbdc_…`. 사람은 비밀이 화면이나 저널에 되풀이되지 않기를 기대한다.
   - → Task 6 `a secret given as the path never appears in the error`
2. **Windows에서 만든 파일이나 `echo`로 만든 파일:** 끝이 CRLF이거나 LF다. 사람은 그대로 듣기를 기대한다.
   - → Task 6 `one trailing LF or CRLF is accepted, a second line is not`
3. **프로세스 치환이나 FIFO:** `--credential-file <(pass show app)`. 사람은 멈추지 않고 바로 까닭을 보기를 기대한다.
   - → Task 6 `a FIFO is refused without waiting for a writer`
4. **한 서버에서 같은 자격 증명으로 앱 여러 개:** 사람은 상태 확인이 서로의 한도를 쓰지 않기를 기대한다.
   - → Task 3 `sixty status checks a minute from one credential pass and the next is 429`
5. **다른 프로젝트의 자격 증명:** 파일을 바꿔 넣었다. 사람은 끝없는 다시 시작이 아니라 멈춤과 까닭을 기대한다.
   - → Task 7 `a credential of another project exits 2 and redeems nothing`

## File Structure

| 경로 | 책임 | 작업 |
|---|---|---|
| `docs/superpowers/reports/<측정일>-m14-spikes.md`(새) | 스파이크 결과 | 1 |
| `packages/server/src/db/migrations/009_deploy_credentials.sql`(새), `src/deploy-credentials/deploy-credential-service.ts`(새), `src/deps.ts`, `test/deploy-credential-service.test.ts`(새), `test/migrate.test.ts` | 표와 서비스 | 2 |
| `packages/server/src/keys/key-service.ts`, `src/http/routes/deploy-credentials.ts`(새), `src/http/routes/build-tokens.ts`, `src/http/auth-plugin.ts`, `src/http/errors.ts`, `src/http/app.ts`, `src/config.ts`, `test/http-deploy-credentials.test.ts`(새), `docs/server.md`, `.env.example` | 경로, 한도, 감사 | 3 |
| `packages/server/src/users/user-service.ts`, `src/projects/project-service.ts`, `src/http/routes/admin.ts`, `test/http-deploy-credentials.test.ts`, `docs/server.md`, `docs/operations/offboarding.md` | 비활성화 | 4 |
| `packages/edit-client/src/server-client.ts`, `src/session-monitor.ts`, 두 시험, `packages/server/test/edit-client-contract.test.ts` | 클라이언트와 타이머 | 5 |
| `packages/cli/src/credential.ts`(새), `src/args.ts`, `src/session.ts`, `test/credential.test.ts`(새), `test/args.test.ts` | 비밀 읽기 | 6 |
| `packages/cli/src/run-access.ts`(새), `src/run-exit.ts`(새), `src/run-command.ts`, `src/job.ts`, `src/session.ts`, `src/main.ts`, `src/messages.ts`, `src/timing.ts`, `test/run-credential.test.ts`(새), `test/run-exit.test.ts`(새), `test/fake-sbuild-server.ts`, `docs/cli.md` | 실행과 끝 | 7 |
| `docs/operations/deploy-run.md`(새), `docs/operations/plaintext-locations.md`, `README.md`, `README.ko.md`, `packages/cli/test/docker.integration.test.ts` | 운영 문서와 실제 Docker | 8 |
| `scripts/e2e/m14.mjs`(새), `scripts/e2e/m14.test.mjs`(새), `.github/workflows/m14-e2e.yml`(새), `scripts/e2e/README.md` | 실측 하네스 | 9 |
| `docs/superpowers/reports/<측정일>-m14-e2e.md`(새), 설계, 로드맵 | 실측과 마무리 | 10 |

---

### Task 1: 스파이크 S1·S2와 보고서

버리는 코드다. 스파이크 코드와 워크플로는 `master`에 병합하지 않는다. 병합하는 것은 보고서, 이 계획의 "계획에서 정한 값", 설계 7.1 끝의 `**[M14 스파이크]**` 문단뿐이다.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m14-spikes.md`
- Modify: 이 계획의 "계획에서 정한 값", 설계 5.5·5.7·7.1

**Interfaces:**
- Produces: 5.5의 systemd 예외를 두는지와 그 조건(Task 6), 확정한 유닛(Task 8), 정리에 걸리는 시간(Task 8)

- [ ] **Step 1: 스파이크 브랜치.** `spike/m14-systemd`에 `on: push`로 도는 워크플로를 둔다. 손으로 부르는 워크플로는 기본 브랜치에 있어야 부를 수 있어 스파이크에는 쓰지 않는다. `permissions: contents: read`, 저장소 비밀은 쓰지 않는다. S1과 S2는 서로 다른 잡으로 함께 돌린다.
- [ ] **Step 2: S1.** `LoadCredential=sbuild:/etc/sbuild/app.credential`(root 소유 `0600`, canary 값)을 준 `Type=oneshot` 유닛을 넷 돌린다(`sbuild` 계정을 먼저 만든다): `User=` 없음, `User=sbuild`, 그리고 각각 `systemd-creds encrypt`로 만든 `LoadCredentialEncrypted=`. 유닛 안의 Node 스크립트가 적는다: `systemctl --version`, `$CREDENTIALS_DIRECTORY`, 그 폴더와 파일의 `stat`(uid, gid, mode 8진수), `getfacl` 출력, `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`으로 열리는지, 읽은 바이트 수. 값은 적지 않는다.
  - 판정: 설계 5.5의 규칙(예외 없음 / 예외 있음)이 네 경우를 받는지 표로 적는다. 예외가 필요 없으면 뺀다. 예외로도 못 받으면 멈춤 조건이다.
- [ ] **Step 3: S2.** 스파이크 브랜치의 CLI에 `process.on('SIGTERM', …)`을 `SIGINT`와 같은 콜백으로 잇는다(버리는 한 줄). 유닛에는 설계 5.7의 `Restart=on-failure`, `RestartSec`, `RestartPreventExitStatus=2 3`, `SuccessExitStatus=130`, `TimeoutStopSec=60`, `StartLimitIntervalSec=0`을 그대로 넣는다. 로그인은 `StandardInput=file:/<절대 경로>`로 준 시험 계정의 답 세 줄로 한다. 서버는 `test/fake-sbuild-server.ts`를 `http://127.0.0.1`에 띄운 것이다. 앱은 `sleep`과 표식 출력만 하는 alpine 대상이다.

  | 경우 | 볼 것 |
  |---|---|
  | `KillMode=mixed`로 `systemctl stop` | 종료 코드, 유닛 상태, 컨테이너와 `sbuild-run-*` 볼륨이 사라진 시각 |
  | 비교: 기본 `KillMode`로 `systemctl stop` | 같다 |
  | CLI에 `kill -9` | 감시가 앱을 멈춘 시각, 남은 볼륨, 다시 시작한 `sbuild`의 시작 정리가 그 볼륨을 지우는지 |
  | `systemctl restart docker` | CLI의 종료 코드, 다시 시작하는지, 남은 것 |
  | `systemctl restart <유닛>` | 옛 컨테이너와 볼륨 0개, 새 앱이 표식을 냄 |

  - 0.5초마다 `docker ps -aq`와 `docker volume ls -q`를 이 프로젝트의 라벨로 적는다. 한 경우의 관찰은 5분을 상한으로 한다.
  - `kill -9` 뒤 다시 시작하지 않는 경우(`Restart=no`)도 잰다. 빈 볼륨이 남는 것과 평문이 남는 것을 가린다: tmpfs 볼륨은 붙인 컨테이너가 없으면 내용이 없다. 볼륨을 새 컨테이너에 붙여 파일 수를 센다. 15분이 지나도 평문이 남을 수 있는 경로가 있으면 멈춤 조건이다.
- [ ] **Step 4: 보고서와 문서.** 러너의 이미지 판, systemd와 Docker의 판, 표 둘, 정한 값, 실행 링크를 적는다. 이 계획과 설계를 고친다. 스파이크 브랜치는 PR을 올린 뒤 지운다.
- [ ] **Step 5: 커밋, Grok 검토, PR** `docs(report): M14 Task 1 스파이크 S1·S2`

---

### Task 2: 표와 `DeployCredentialService`

**Files:**
- Create: `packages/server/src/db/migrations/009_deploy_credentials.sql`, `packages/server/src/deploy-credentials/deploy-credential-service.ts`, `packages/server/test/deploy-credential-service.test.ts`
- Modify: `packages/server/src/deps.ts`(`deployCredentials: DeployCredentialService`), `packages/server/test/migrate.test.ts`

**Interfaces:**
- Produces:

```ts
export type DeployCredentialErrorCode = 'INVALID' | 'REVOKED' | 'EXPIRED';
export class DeployCredentialError extends Error {
  readonly code: DeployCredentialErrorCode;
  readonly credentialId?: string;   // unset for INVALID
  readonly projectId?: string;
}
export class DeployCredentialLimitError extends Error {}
export class DeployCredentialNotFoundError extends Error {}
export const MAX_LIVE_CREDENTIALS = 20;

export interface DeployCredentialStatus { id: string; projectId: string; expiresAt: Date; expiresInSec: number }
export interface DeployCredentialSummary {
  id: string; label: string; createdBy: string; createdAt: string; expiresAt: string;
  lastUsedAt: string | null; revokedAt: string | null; revokeReason: 'admin' | 'creator_disabled' | null;
}
export type CredentialActor = AuditActor & { userId: string };

export class DeployCredentialService {
  constructor(pool: pg.Pool, audit: AuditService);
  create(p: { projectId: string; label: string; expiresInDays: number; sessionEpoch: number }, actor: CredentialActor):
    Promise<{ id: string; label: string; secret: string; expiresAt: string }>;
  list(projectId: string): Promise<DeployCredentialSummary[]>;          // newest first
  revoke(projectId: string, credentialId: string, actor: CredentialActor): Promise<void>;
  validate(secret: string): Promise<DeployCredentialStatus>;            // throws DeployCredentialError
  recordUse(secret: string): Promise<void>;                             // throws DeployCredentialError
  revokeForCreator(c: pg.PoolClient, userId: string, actor: AuditActor): Promise<number>;
}
```

- [ ] **Step 1: 실패하는 시험.** `build-token-service.test.ts`의 준비를 따른다(실제 PostgreSQL, 시험마다 임시 DB).

```ts
test('create returns the secret once and stores only its hash')
  // secret matches /^sbdc_[A-Za-z0-9_-]{43}$/; secret_hash === sha256(secret); no column of the row contains the secret
  // expires_at is 90 days from now (±5 s) for expiresInDays 90; audit row deploy_credential.create
  // detail toEqual { credentialId, label, expiresAt }
test('list has no secret and no hash, and shows revoked and expired ones')
  // Object.keys(row).sort() equals the DeployCredentialSummary keys
test('list and create for an unknown project throw ProjectNotFoundError')
test('the 21st live credential is refused; a revoked or expired one frees its place')
test('two creates racing for the last place make exactly one')        // Promise.allSettled at 19 live, 20 live after
test('create by a disabled user throws UserDisabledError')
test('create under an old session epoch throws SessionEpochError')
test('a create waiting on a disable of its creator is refused')       // open tx holds the users row; waitForLockWait
test('validate rejects unknown, revoked and expired secrets; revoked wins over expired')
test('recordUse sets last_used_at, and rejects a revoked and an expired credential without setting it')
test('recordUse waits for a revocation in flight and then rejects')   // code 'REVOKED'
test('revoke writes one audit row; the second call keeps revoked_at and revoke_reason and adds none')
  // deploy_credential.revoke, detail toEqual { credentialId, label, reason: 'admin' }
test('revoke of another project\'s credential throws DeployCredentialNotFoundError')
test('revokeForCreator revokes only the live credentials of that creator, one audit row each')
  // reason 'creator_disabled'; returns the count; an admin-revoked one keeps reason 'admin'
```

  `migrate.test.ts`: 목록에 `009_deploy_credentials.sql`을 더하고 `test('009 adds deploy_credentials')`로 열, `UNIQUE(secret_hash)`, `revoke_reason`의 CHECK 위반, 프로젝트 삭제의 CASCADE, 없는 `created_by`와 자격 증명이 남은 사용자의 삭제가 `23503`인지 본다.
- [ ] **Step 2: 실패를 본다.** `pnpm --filter @sbuild/server test test/deploy-credential-service.test.ts` → 모듈 없음.
- [ ] **Step 3: 마이그레이션.** 열은 설계 5.1의 표 그대로다. 더할 것: `CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))`, 인덱스 `(project_id)`와 `(created_by)`. `created_by`는 `REFERENCES users(id)`이고 CASCADE는 없다.
- [ ] **Step 4: 서비스.** `create`와 `revokeForCreator`의 `Lock order` 주석에 Global Constraints의 순서를 적는다. 살아 있는 개수는 `revoked_at IS NULL AND expires_at > now()`로 `projects` 행을 잠근 뒤에 센다. `recordUse`는 표의 "두 번째 확인" 문장이고, 0행이면 `validate`로 까닭을 얻어 던진다. 그것이 통과하면 `INVALID`를 던진다. `revokeForCreator`는 `id` 순서로 잠근다. 감사는 같은 트랜잭션의 `c`로 쓴다. 이 모듈은 `UserDisabledError`를 `user-service.ts`에서 값으로 가져오므로, `user-service.ts`는 `DeployCredentialService`를 `import type`으로만 가져온다.
- [ ] **Step 5: 통과를 본다.** 같은 명령과 `test/migrate.test.ts`, `test/import-cycle.test.ts`, `pnpm --filter @sbuild/server typecheck`.
- [ ] **Step 6: 커밋, Grok 검토, PR** `feat(server): M14 Task 2 배포 자격 증명 표와 서비스`

---

### Task 3: 관리자 경로와 기계 경로

**Files:**
- Create: `packages/server/src/http/routes/deploy-credentials.ts`, `packages/server/test/http-deploy-credentials.test.ts`
- Modify: `src/keys/key-service.ts`, `src/http/routes/build-tokens.ts`, `src/http/auth-plugin.ts`, `src/http/errors.ts`, `src/http/app.ts`, `src/config.ts`, `test/helpers/app.ts`(새 한도도 1000), `test/config.test.ts`, `docs/server.md`, `.env.example`

**Interfaces:**
- Consumes: Task 2의 `DeployCredentialService`와 오류 셋
- Produces: 설계 5.2·5.3의 경로 다섯, `app.requireDeployCredential`(`req.deployCredential: DeployCredentialStatus`), `KeyService.getReadableArtifactKeys(projectId)`, `Config.deployCredentialRateLimitPerMin`

- [ ] **Step 1: 실패하는 시험.**

```ts
// admin routes
test('an admin creates, lists and revokes; the create answer is no-store and the list has no secret')
test('a developer gets 403 and an anonymous caller 401 on all three routes')
test('expiresInDays accepts 1 and 365, defaults to 90 and refuses 0, 366, 1.5, "90" and null')
test('a label with @, a space, 65 characters or a leading dot is 400; an extra field is 400')
test('a malformed project or credential id is 400 before any query; an unknown one is 404')
test('revoke answers 204 twice, and 404 for another project\'s credential')
test('the 21st live credential is 409 DEPLOY_CREDENTIAL_LIMIT')
// machine routes
test('redeem returns only artifact keys')
  // Object.keys(body).sort() toEqual ['artifactKeys','expiresAt','expiresInSec','projectId','purpose']
  // each key equals deriveArtifactKey(DEK of that version); the body text holds no DEK and no name key in base64
  // cache-control no-store
test('after a rotation redeem returns both versions, and a destroyed version is gone')
test('status returns projectId, expiresAt and expiresInSec, and does not touch last_used_at')
test('unknown, revoked and expired secrets get 401 with their codes on both routes and an audit row each')
  // detail toEqual { reason: 'invalid' } without a credentialId, { credentialId, reason: 'revoked' } …
test('a successful redeem is audited once and a successful status check never')
  // user_id null, project_id set, detail toEqual { credentialId, versions: [1, 2] }
test('a revocation that commits during the key read is refused')      // revoke inside a wrapped getReadableProjectKeys
test('redeem zeroes the DEKs it read and the artifact keys it derived')  // also on the refusal above
test('an access token, an edit-session token and a build token are refused on the machine routes')
test('a credential is refused as an access token, an edit-session token and a build token')
// limits
test('sixty status checks a minute from one credential pass and the next is 429')   // the default, 60
test('two credentials behind one IP do not use each other\'s limit')
  // deployCredentialRateLimitPerMin: 2 → the third check of A is 429 with retry-after, B is still 200; A's redeem is still 200
test('a revoked credential still answers 401 after unknown secrets from its IP hit 429')
  // tokenRateLimitPerMin: 2 → the third unknown secret is 429, the revoked one 401 DEPLOY_CREDENTIAL_REVOKED
test('two revoked credentials do not share a bucket, and each is capped before it is audited')
  // deployCredentialRateLimitPerMin: 2 → the third request of A is 429 and adds no audit row, B is still 401 DEPLOY_CREDENTIAL_REVOKED
// secrecy
test('no log line and no audit row carries the secret')               // logger stream, all routes, ok and denied
```

- [ ] **Step 2: 실패를 본다.** `pnpm --filter @sbuild/server test test/http-deploy-credentials.test.ts`
- [ ] **Step 3: `KeyService.getReadableArtifactKeys`.** 표의 "결과물 키 함수"대로다. `build-tokens.ts`의 `run` 갈래를 이것으로 바꾼다. `build` 갈래와 두 번째 검사의 순서는 그대로다. `http-projects.test.ts`의 `the run redeem zeroes …`는 고치지 않고 통과해야 한다.
- [ ] **Step 4: 인증과 경로.** `requireDeployCredential`은 `requireEditSession`의 순서를 따른다: 검증 → 거부면 한도(모르는 비밀은 IP, 그 밖은 비밀) → 감사 → 던지기, 통과면 자격 증명·경로별 한도. 통과한 것의 키는 `` `${req.deployCredential.id}:${req.routeOptions.url}` ``이고, 검증이 `req.deployCredential`을 채운 뒤에만 센다. 거부된 것은 그 값이 없으므로, 한때 유효했던 비밀은 `sha256(bearer)`(지금 `deniedLimit`과 같다), 모르는 비밀은 IP가 키다. 교환은 키 읽기 → `recordUse` → 감사 → 응답 순서이고, `finally`에서 키를 지운다. `recordUse`의 거부도 감사한다. `z.strictObject`는 만들기의 본문에만 쓴다. 교환과 상태 확인은 본문을 읽지 않는다.
- [ ] **Step 5: 오류와 설정.** `DeployCredentialError` → `401 DEPLOY_CREDENTIAL_<code>`, `DeployCredentialLimitError` → `409 DEPLOY_CREDENTIAL_LIMIT`, `DeployCredentialNotFoundError` → `404 NOT_FOUND`. `DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN: positiveInt(60)`.
- [ ] **Step 6: 문서.** `docs/server.md`에 경로 표, 오류 코드, 한도 표의 세 줄, 감사 이름을 더하고, 한도 표 위의 "편집 세션 라우트를 빼고 IP마다 센다"는 문장을 고친다. `.env.example`에 새 변수를 더한다. 설계 5.3에 "두 번째 확인"과 한도의 `**[M14 구현]**` 문단을 넣는다.
- [ ] **Step 7: 통과를 본다.** 서버 시험 전체(`lockout.test.ts`는 따로)와 타입 검사.
- [ ] **Step 8: 커밋, Grok 검토, PR** `feat(server): M14 Task 3 배포 자격 증명 경로`

---

### Task 4: 비활성화 때의 폐기와 키 교체

**Files:**
- Modify: `packages/server/src/users/user-service.ts`(`disable`), `src/projects/project-service.ts`(`rotateKeysForUser`), `src/http/routes/admin.ts`, `test/http-deploy-credentials.test.ts`, `test/http-admin.test.ts`(응답과 감사의 정확한 비교), `test/edit-session-service.test.ts`(`disable` 부르기), `docs/server.md`, `docs/operations/offboarding.md`

**Interfaces:**
- Consumes: Task 2의 `revokeForCreator`
- Produces: `disable(userId, deps: { …; credentials: DeployCredentialService }): Promise<{ rotatedProjects: string[]; revokedDeployCredentials: number }>`

- [ ] **Step 1: 실패하는 시험.**

```ts
test('disabling the creator revokes the live credentials and reports the count')
  // the next status check is 401 DEPLOY_CREDENTIAL_REVOKED; revoke_reason 'creator_disabled'
test('disabling an admin who is not a member rotates the keys of the projects they made credentials for')
  // rotatedProjects contains the project once, rekeyRequired true, active version 2, version 1 readonly and still readable
test('an expired or already revoked credential still puts its project in the rotation')
test('a project that is both a membership and a credential project is rotated once, in project id order')
test('disabling someone who made no credential rotates only memberships and reports 0')
test('a second disable answers { rotatedProjects: [], revokedDeployCredentials: 0 }')
test('enabling again leaves the credentials revoked')
test('removing a member, revoking sessions and resetting a password leave credentials live')
test('create racing a disable of its creator never leaves a live credential')     // 20 rounds, both orders seen
test('create racing a key rotation of the same project does not deadlock')        // both settle within 5 s
```

- [ ] **Step 2: 실패를 본다.** `pnpm --filter @sbuild/server test test/http-deploy-credentials.test.ts -t "disabl"`
- [ ] **Step 3: 구현.** `disable`은 `links.invalidateForUser` 바로 다음, `rotateKeysForUser` 전에 `revokeForCreator`를 부른다. `rotateKeysForUser`의 목록은 `project_members`와 `deploy_credentials.created_by`의 `UNION`을 `project_id`로 정렬한 것이다. `user.disable` 감사의 detail에 `revokedDeployCredentials`를 더한다. `Lock order` 주석을 고친다.
- [ ] **Step 4: 문서.** `docs/server.md`의 응답. `offboarding.md`의 "비활성화하면 일어나는 일" 표에 배포 자격 증명 줄을 더하고, 설계 5.4의 순서(다른 관리자가 새로 만들기 → 서버에 넣기 → 다시 시작 → 비활성화)와 교체가 막지 못하는 것을 적는다.
- [ ] **Step 5: 통과를 본다.** 서버 시험 전체와 타입 검사.
- [ ] **Step 6: 커밋, Grok 검토, PR** `feat(server): M14 Task 4 비활성화 때 배포 자격 증명 폐기`

---

### Task 5: `edit-client` 메서드와 타이머 상한

**Files:**
- Modify: `packages/edit-client/src/server-client.ts`, `src/session-monitor.ts`, `src/index.ts`, `test/server-client.test.ts`, `test/session-monitor.test.ts`, `packages/server/test/edit-client-contract.test.ts`

**Interfaces:**
- Produces:

```ts
export interface RedeemedDeployCredential { projectId: string; artifactKeys: KeyVersion[]; expiresAt: string; expiresInSec: number }
export interface DeployCredentialInfo extends SessionStatus { projectId: string }
// ServerClient
redeemDeployCredential(secret: string): Promise<RedeemedDeployCredential>;
deployCredentialStatus(secret: string): Promise<DeployCredentialInfo>;
// session-monitor.ts
export const MAX_TIMER_MS = 2 ** 31 - 1;
export const deployCredentialEnd: EndClassifier;
// DEPLOY_CREDENTIAL_INVALID, DEPLOY_CREDENTIAL_REVOKED → 'revoked'; DEPLOY_CREDENTIAL_EXPIRED → 'expired'; else undefined
```

- [ ] **Step 1: 실패하는 시험.**

```ts
// server-client
test('redeemDeployCredential sends the secret as a bearer and nothing in the body')
test('a redeem answer whose purpose is not run, or with a bad key, is BAD_RESPONSE and the decoded keys are zeroed')
test('deployCredentialStatus refuses an answer without projectId, expiresAt or expiresInSec')
// session-monitor
test('a 90-day session never arms a timer above 2^31-1 ms and does not end at once')
test('a session whose heartbeats all hang still ends as expired at an expiry past 24.8 days')
  // the fake clock follows Node here: a delay above 2^31-1 fires after 1 ms. unreachableMs is larger than the expiry
test('on the system clock a 90-day session is still running after 50 ms')             // real setTimeout
test('deployCredentialEnd maps the three wire codes and nothing else')
// contract, against the real server
test('edit-client redeems a deploy credential and reads its status')
test('SessionMonitor with deployCredentialEnd ends with revoked after an admin revokes it')
```

- [ ] **Step 2: 실패를 본다.** `pnpm --filter @sbuild/edit-client test`. 90일짜리 시험 셋은 지금 코드에서 바로 `expired`로 끝나 실패해야 한다.
- [ ] **Step 3: 구현.** 만료와 두절 타이머가 도우미 하나를 함께 쓴다. `min(남은 시간, MAX_TIMER_MS)`로 걸고, 울렸을 때 남은 시간이 있으면 다시 건다. 제품의 두절은 270초라 다시 걸리지 않는다.
- [ ] **Step 4: 통과를 본다.** 두 패키지의 시험, `pnpm typecheck`(`sbuild-ui`도 이 꾸러미를 쓴다), `pnpm --filter sbuild-ui test`.
- [ ] **Step 5: 커밋, Grok 검토, PR** `feat(edit-client): M14 Task 5 배포 자격 증명 메서드와 타이머 상한`

---

### Task 6: CLI의 비밀 읽기와 명령줄

**Files:**
- Create: `packages/cli/src/credential.ts`, `packages/cli/test/credential.test.ts`
- Modify: `packages/cli/src/args.ts`, `src/main.ts`(Task 7까지의 임시 거부), `src/session.ts`(`Prompter.close`), `test/args.test.ts`, `test/session.test.ts`, `test/command-fixtures.ts`

**Interfaces:**
- Consumes: Task 1이 정한 systemd 예외
- Produces:

```ts
export type CredentialSource = { kind: 'file'; path: string } | { kind: 'stdin' };
// args.ts: the run command gains `credential: CredentialSource | undefined`
export function parseCredential(text: string): string;                       // UsageError
export interface CredentialHost { platform: NodeJS.Platform; uid: number | undefined; credentialsDirectory: string | undefined }
export function credentialFileVerdict(
  file: { isFile: boolean; size: number; uid: number; gid: number; mode: number },
  dir: { path: string; uid: number }, host: CredentialHost): 'ok' | 'not-file' | 'too-big' | 'owner' | 'mode';
export function readCredentialFile(path: string, host: CredentialHost): Promise<string>;
export function readCredentialStdin(prompter: Prompter, signal?: AbortSignal): Promise<string>;
// session.ts: Prompter gains close(): void — a pipe is destroyed, a terminal is paused
```

- [ ] **Step 1: 실패하는 시험.**

```ts
// args
test('run takes --credential-file <path>, --credential-file=<path> or --credential-stdin')
test('both, one twice, or an empty path is a UsageError')
test('build and test refuse both options')
// parse and verdict (pure, every OS)
test('one trailing LF or CRLF is accepted, a second line is not')
test('a wrong prefix, 42 or 44 characters, a space, a BOM or an empty text is refused with one fixed message')
test.each(/* verdict table */)('credentialFileVerdict %s')
  // 0600 own → ok; 0400 root → ok; 0640 → mode; 0604 → mode; other uid → owner; 1024 bytes → ok; 1025 → too-big; folder → not-file
  // 0440 root:root in a root-owned CREDENTIALS_DIRECTORY → ok; the same file elsewhere, in a user-owned dir, with another gid, or as 0640, 0444 or 0450 → mode
// file (skipped on Windows, run by scripts/test-linux.mjs)
test('a symlink is refused, a symlinked parent folder is followed')
test('a FIFO is refused without waiting for a writer')                       // no writer: settles within 1 s
test('a FIFO whose writer already sent a valid secret is refused too')       // the verdict is not-file; nothing is read from it
test('the file is read through the descriptor that was checked')             // path replaced between fstat and read → old content
test('a missing or unreadable file is a UsageError')
test('a secret given as the path never appears in the error')
test('win32 refuses the file option and names --credential-stdin')           // host.platform injected
// stdin
test('stdin gives its first line and is closed')
test('an ended stdin is a UsageError; an abort ends the question')
```

- [ ] **Step 2: 실패를 본다.** `pnpm --filter @sbuild/cli test test/credential.test.ts test/args.test.ts`
- [ ] **Step 3: 구현.** 판정에 넘기는 `mode`는 `st.mode & 0o777`이다(`fs.Stats.mode`에는 파일 종류 비트가 있다). 판정이 `ok`일 때만 읽는다. 크기는 `fstat`으로 보고, 읽기도 1025바이트에서 멈춘다. 읽은 버퍼는 지운다. 모든 문구는 고정이고 경로와 값을 넣지 않는다. 표준입력의 물음은 `Credential: `이고 `prompter.secret`으로 읽는다. systemd 예외는 둔다(Task 1의 S1).
- [ ] **Step 4: 통과를 본다.** CLI 시험, `node scripts/test-linux.mjs`(건너뜀 0), 타입 검사.
- [ ] **Step 5: 커밋, Grok 검토, PR** `feat(cli): M14 Task 6 배포 자격 증명 읽기`. 이 PR까지는 `main.ts`가 두 선택지를 `아직 쓸 수 없습니다`(종료 2)로 거부한다. 거부하지 않으면 선택지가 조용히 무시되고 로그인을 묻는다. 묶은 `dist/sbuild.mjs`로 두 선택지가 아무것도 묻지 않고 2로 끝나는지 손으로 확인해 PR 본문에 적는다. Task 7이 그 거부를 뺀다.

---

### Task 7: 자격 증명으로 실행

**Files:**
- Create: `packages/cli/src/run-access.ts`, `packages/cli/src/run-exit.ts`, `packages/cli/test/run-credential.test.ts`, `packages/cli/test/run-exit.test.ts`
- Modify: `packages/cli/src/run-command.ts`, `src/job.ts`, `src/build-command.ts`(`failure`), `src/session.ts`(`monitorSession`), `src/main.ts`, `src/messages.ts`, `src/timing.ts`, `test/fake-sbuild-server.ts`, `test/job.test.ts`, `test/timing.test.ts`, `packages/cli/package.json`(0.2.0), `docs/cli.md`

**Interfaces:**
- Consumes: Task 5의 메서드와 `deployCredentialEnd`, Task 6의 읽기 함수
- Produces:

```ts
// run-access.ts
export interface RunAccess {
  readonly kind: 'login' | 'credential';
  readonly classify: EndClassifier;
  artifactKeys(projectId: string): Promise<KeyVersion[]>;
  status(): SessionStatus;
  check(): Promise<SessionStatus>;
  close(): Promise<void>;
}
export class LoginAccess implements RunAccess { constructor(client: ServerClient, session: CliSession) }
export class CredentialAccess implements RunAccess {
  static open(client: ServerClient, secret: string, projectId: string): Promise<CredentialAccess>;
}
export function expiryWarner(now: () => number, write: (text: string) => void): (s: SessionStatus) => void;
// run-exit.ts
export const RETRY = 4;                                    // the server could not be reached
export function credentialFailure(err: unknown): number;   // the design 5.6 table; a Cancelled is mapped by its reason
export function credentialAppExit(code: number): number;   // 0 → 0, anything else → 1
// job.ts
export class Cancelled { why: 'interrupt' | 'session' | 'output' }
// run-command.ts: RunParams gains `credential?: CredentialSource`
// session.ts
export function monitorSession(s: Pick<RunAccess, 'status' | 'check'>, onEnd, clock?, classify: EndClassifier = CLI_END_CLASSIFIER, onStatus?: (s: SessionStatus) => void);
// onStatus also gets s.status() once, before the monitor starts: SessionMonitor reports a status only after a heartbeat
```

- [ ] **Step 1: 실패하는 시험.** 가짜 서버에 두 기계 경로와 `credential: { secret, projectId, expiresAt, state: 'live' | 'revoked' | 'expired' | 'down' | 429 }`를 더한다. 가짜 Docker의 앱은 멈추라는 말을 들으면 143을 돌려준다.

```ts
// run-credential
test('a credential run asks nothing, redeems once and never calls login or build-tokens')
  // server.calls toEqual ['GET /deploy-credentials/current', 'POST /deploy-credentials/current/redeem', …status checks]
test('the secret is in no docker argument, no helper frame, no output line')
test('the artifact key buffers are zeroed after the frame is written')   // the fake records redeemDeployCredential's buffers; handedOut is not empty
test('a credential of another project exits 2 and redeems nothing')
test.each([
  ['the app exits 0', 0], ['the app exits 2', 1], ['the app exits 3', 1], ['the app exits 143 on its own', 1],
  ['revoked while running', 3], ['expired while running', 3], ['unknown to the server at start', 3],
  ['revoked at start', 3], ['expired at start', 3], ['revoked between the status and the redeem', 3],
  ['unreachable for 270 s', 4], ['unreachable at start', 4], ['503 at start', 4], ['429 at start', 4],
  ['a server URL that is not https', 2], ['stdout already closed at start', 1],
  ['SIGINT', 130], ['SIGTERM', 130], ['stdout closed', 1],
  ['a bundle that was tampered with', 2], ['a bundle whose key version is gone', 2], ['docker fails', 1],
])('%s exits %i')
test('revoked first and then two Ctrl+C presses exits 3')
test('the app exits 0 and then SIGTERM arrives during cleanup: 0; the app exits 2 and then SIGTERM: 1')
test('every end stops the app and removes the volume')     // each row above that starts the app
test('the app\'s own code is written to stderr when it is mapped to 1')
test('the expiry notice comes at start and once a day from 14 days on')
  // 15 days: none; 14 days: before the first check; +24 h: again
// the login run keeps its behaviour (A6)
test('with a login the app\'s exit code 3 passes through, a closed output exits 130 and a dead server exits 3')
// job and main
test('SIGTERM cleans up like the first Ctrl+C, for build, test and run')
```

  `timing.test.ts`의 `every cleanup path ends within 15 minutes`에 `credential-revoked`(30 + 10 + 10 = 50초)를 더한다. 만료와 두절은 지금 경로와 상수가 같다. 이 시험은 실패부터 보는 시험이 아니라 상수를 고정하는 시험이다.

- [ ] **Step 2: 실패를 본다.** `pnpm --filter @sbuild/cli test test/run-credential.test.ts test/run-exit.test.ts`
- [ ] **Step 3: 끝난 까닭.** `job.ts`의 닫힌 출력은 `cancel('output')`이다. `failure()`는 `session`만 3이고 나머지는 130이라 로그인 경로의 코드는 그대로다. `main.ts`의 `interrupts`는 `SIGINT`와 `SIGTERM`을 같은 콜백에 잇는다.
- [ ] **Step 4: `run-access.ts`와 `runCommand`.** `loginForJob`과 발급·교환을 `LoginAccess`로 옮긴다. 자격 증명은 봉인 파일·바인드 검사 뒤, `sweep` 뒤에 읽고 `open`한다. 두 단계 모두 `job.until`로 감싼다. 자격 증명일 때는 `failure()`가 정하는 코드를 쓰지 않는다. 종료 코드를 정하는 네 곳이 모두 `run-exit.ts`를 거친다: 시작 단계의 `catch`(`Job`이 생기기 전의 서버 주소 오류 포함), 실행 단계의 `catch`, 강제 종료(`job.signal.reason`을 넣는다), 스스로 끝난 앱의 코드(`credentialAppExit`). 문구를 적는 일은 `failure()`와 나눠 쓴다. 문구 `credentialEnded(reason)`는 `배포 자격 증명이 끝나 앱을 멈춥니다(폐기|만료|서버 연락 두절).`이고, 앱의 코드는 `앱이 종료 코드 N으로 끝났습니다.`로 적는다.
- [ ] **Step 5: 문서.** `docs/cli.md`에 두 선택지, 종료 코드 표(자격 증명일 때), SIGTERM, 만료 알림을 적는다. Task 6의 임시 거부를 뺀다.
- [ ] **Step 6: 통과를 본다.** CLI 시험 전체, `node scripts/test-linux.mjs`, `pnpm typecheck`, `pnpm build`.
- [ ] **Step 7: 커밋, Grok 검토, PR** `feat(cli): M14 Task 7 배포 자격 증명으로 실행`

---

### Task 8: 운영 문서와 실제 Docker 시험

**Files:**
- Create: `docs/operations/deploy-run.md`
- Modify: `docs/operations/plaintext-locations.md`, `docs/cli.md`(링크), `README.md`, `README.ko.md`, `packages/cli/test/docker.integration.test.ts`

- [ ] **Step 1: 실제 Docker 시험.** `test('a credential run stops and leaves nothing after the credential is revoked')`: 실제 Docker와 가짜 서버로 `sleep` 앱을 띄우고, 표식이 나온 뒤 폐기한다. 종료 3, 그 프로젝트 라벨의 컨테이너와 볼륨 0개, `docker inspect`로 본 앱과 도우미의 설정에 비밀 없음. 상태 확인을 기다리지 않도록 시험의 시계가 정확히 `SESSION_CHECK_MS`(30000)인 지연만 1초로 바꾼다. 감시의 핑(10000)은 그대로다. CI `cli-docker`가 돌린다.
- [ ] **Step 2: `deploy-run.md`.** 담을 것: 관리자가 만들기(요청 예시, 비밀은 한 번만), 서버에 넣기(전용 계정, root 소유 `0600`, `systemd-creds encrypt`), Task 1이 확정한 유닛과 줄마다의 까닭(`SuccessExitStatus=`에 143을 넣지 않는 까닭도), `LoadCredentialEncrypted=`는 systemd 250부터인 것과 host 키가 같은 디스크에 있다는 것, `live-restore`를 켠 Docker에서는 데몬을 다시 시작한 뒤 약 1분 동안 옛 앱이 남는 것, 내용 없는 볼륨이 남을 수 있는 것, `docker` 그룹의 뜻(L2), 앱 출력이 저널에 남는 것과 끄는 법(끄면 CLI의 알림도 사라짐), 종료 코드와 다시 시작, 자격 증명 바꾸기(둘을 겹쳐 두고 한 번 다시 시작), 유출됐을 때(설계 5.8의 네 단계), 한계 L1–L6.
- [ ] **Step 3: `plaintext-locations.md`.** 수용된 위치 표에 한 줄을 더한다: systemd의 저널(`/var/log/journal`), 앱의 출력(스택 추적에 섞인 소스 일부), 만든 주체는 앱과 systemd, 근거는 M14 D5(요청자 승인 2026-12-26).
- [ ] **Step 4: README 둘.** 사용 순서와 키를 주는 표에 자격 증명 실행을 더한다(결과물 키만). 무인 실행은 Linux만이라고 적는다.
- [ ] **Step 5: 커밋, Grok 검토, PR** `docs: M14 Task 8 배포 실행 운영 문서`

---

### Task 9: 실측 하네스와 워크플로

**Files:**
- Create: `scripts/e2e/m14.mjs`, `scripts/e2e/m14.test.mjs`, `.github/workflows/m14-e2e.yml`
- Modify: `scripts/e2e/README.md`

**Interfaces:**
- Consumes: `scripts/e2e/onprem.mjs`(실제 서버와 시험 계정), `scripts/e2e/m3a.mjs`의 예제 클론과 봉인 빌드
- Produces: `node scripts/e2e/m14.mjs <C1…C9>`. 항목마다 `{ id, pass, ms, note }` 한 줄

- [ ] **Step 1: 실패하는 시험.** `m14.test.mjs`는 systemd 없이 도는 판정 함수를 본다: 유닛 만들기(경로, 값), 관찰 기록에서 "사라지기까지의 시간" 계산, canary 검색의 보고가 값이 아니라 위치와 개수만 담음, 워크플로가 `workflow_dispatch`만으로 돌고 `permissions: contents: read`이고 `secrets.`를 쓰지 않음.
- [ ] **Step 2: 하네스.** 러너에서 `onprem.mjs up`, 봉인 빌드, 자격 증명 만들기, 유닛 설치를 하고 항목을 돌린다. C2·C3·C5처럼 서로 기대지 않는 항목은 워크플로의 다른 잡으로 나눠 함께 돌린다. C4의 짧은 만료는 시험 DB의 `expires_at`을 고쳐 만든다(제품의 최소는 1일이다).
  C5의 "저널이 다시 시작"은 둘로 잰다: `systemctl restart systemd-journald` 뒤 앱이 살아 있거나 돌아오는지, 그리고 CLI의 표준출력을 받는 쪽을 하네스가 닫았을 때 종료 1과 다시 시작.
- [ ] **Step 3: 워크플로.** `workflow_dispatch`, 잡마다 `timeout-minutes: 20`. 끝나면 늘 `onprem.mjs down`과 라벨로 고른 정리를 한다.
- [ ] **Step 4: 통과를 본다.** `node --test scripts/e2e/m14.test.mjs`. CI의 `test` 잡이 다른 하네스 시험과 같은 방식으로 돌리는지 확인하고, 아니면 더한다.
- [ ] **Step 5: 커밋, Grok 검토, PR** `feat(e2e): M14 Task 9 배포 실행 실측 하네스`

---

### Task 10: 실측 C1–C9, 보고서, 마무리

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m14-e2e.md`
- Modify: 설계(상태, `**[M14 구현]**`), 로드맵(W10 순서 8, 2장 갱신 문단), `docs/operations/deploy-run.md`(잰 시간)

- [ ] **Step 1: C1–C7, C9.** 병합된 `master`에서 `gh workflow run m14-e2e.yml`. 항목마다 통과와 시간을 적는다. C2는 폐기부터 볼륨이 사라지기까지를 세 번 잰다. C3은 270초를 그대로 기다린다.
- [ ] **Step 2: C8.** 이 PC(Windows, Docker Desktop)에서 `--credential-stdin`으로 시작하고 Ctrl+C로 끝낸다. `--credential-file`이 종료 2로 거부되는지 본다. 끝나면 `onprem.mjs down`, 라벨로 고른 컨테이너·볼륨 0개.
- [ ] **Step 3: 실패한 항목.** `superpowers:systematic-debugging`으로 원인을 밝히고 고친 PR을 따로 낸다. 다시 돌려 통과했다는 것만으로 넘기지 않는다.
- [ ] **Step 4: 보고서와 마무리 문서.** 목표 G1–G5와 반목표 A1–A6마다 근거를 적는다. 재지 못한 것은 그렇다고 적는다.
- [ ] **Step 5: 커밋, Grok 검토, PR** `docs(report): M14 Task 10 배포 자격 증명 실측`
