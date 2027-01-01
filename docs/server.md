# 인증 서버

`packages/server`는 조직 하나당 프로세스 하나다. 기동하면 환경 변수를 검사하고, 루트 키를 읽고, 마이그레이션을 적용하고, 마스터 키가 없으면 만들고(있으면 현재 또는 이전 루트 키로 풀리는지 확인하고), 이름 키가 없는 프로젝트에 이름 키를 만들고, 봉인된 OTP·대기 비밀이 현재 또는 이전 루트 키로 풀리는지 확인한 뒤 포트를 연다. 이 중 하나라도 실패하면 프로세스는 종료한다. Compose는 재시작 정책을 켜기 전까지(아래 "헬스, 정리, 종료") 그 종료를 재시작하지 않는다.

이 문서는 서버가 노출하는 HTTP와, 그 앞단을 붙일 때 어긋나기 쉬운 제약만 적는다. 에디터 확장의 동작은 [`extension.md`](extension.md)에 있다. 로컬 실행은 [`README.md`](../README.md)에, 직접 운영하는 서버의 배포·백업·복원·업그레이드는 [`operations/deploy-server.md`](operations/deploy-server.md)에 있다.

환경 변수의 목록과 기본값은 [`.env.example`](../.env.example)이 기준이다. 계정 복구를 누가 언제 쓰는지의 운영 절차는 [`operations/account-recovery.md`](operations/account-recovery.md)에 있다.

## 키와 세션

```
루트 키 (환경 변수 또는 파일, 32바이트)
  ├ 마스터 키 (DB에 루트 키로 래핑, 서버 밖으로 나가지 않음)
  │    ├ 프로젝트 데이터 키 (DB에 마스터 키로 래핑, 편집 세션·빌드 토큰 교환으로만 평문 반환)
  │    │    └ 결과물 키 (데이터 키에서 HKDF로 파생, 저장하지 않음, 실행 토큰과 배포 자격 증명의 교환으로만 반환)
  │    └ 프로젝트 이름 키 (DB에 마스터 키로 래핑, 데이터 키를 돌려도 그대로, 편집 세션·빌드 토큰 교환으로만 평문 반환)
  ├ OTP 비밀·초대/재등록 중인 대기 OTP 비밀 (루트 키로 직접 봉인)
  └ 액세스 토큰 서명 키 (HKDF로 파생)
```

- 루트 키는 `ROOT_KEY`와 `ROOT_KEY_FILE` 중 정확히 하나다. `ROOT_KEY_ID`(1–255바이트)는 필수이고, 이 키로 감싼 모든 값 옆에 저장된다. Compose는 `ROOT_KEY_FILE=/run/secrets/root_key`를 넣으므로 `.env`의 둘은 비워 둔다.
- 기동할 때 루트 키가 맞는지 실제로 열어 본다. 마스터 키가 풀려야 하고, OTP 비밀과 대기 OTP 비밀이 봉인된 루트 키 id마다 하나라도 열려야 한다. 마스터 키가 풀린 루트 키 id는 그것으로 확인된 것으로 친다. 확인된 루트 키로 봉인된 값 하나가 깨진 것은 기동을 막지 않는다. 너무 짧게 깨져 루트 키 id를 읽을 수 없는 값도 막지 않는다. 그 사용자만 로그인하지 못하고, OTP를 다시 등록하면 된다. 깨진 값 때문에 뜨지 못하는 두 경우는 아래 "기동이 실패할 때"에 있다. 그 id로 봉인된 것이 하나도 없으면 확인할 것도 없으므로 그냥 뜬다.
- 액세스 토큰은 현재 루트 키에서 HKDF-SHA256(`access-token-v1`)으로 뽑은 키의 HS256 JWT다. `sub`는 사용자 id, `role`은 `admin` 또는 `developer`, `sep`은 발급 때 사용자의 세션 세대(`users.session_epoch`)다. 다만 요청마다 DB에서 사용자를 다시 읽어 권한은 DB의 `role`로 판단하고, 사용자가 없으면 `401 INVALID_TOKEN`, 비활성이면 `401 USER_DISABLED`, 세대가 DB와 다르면 `401 INVALID_TOKEN`이다. `sep`이 없거나 정수가 아닌 토큰도 `401 INVALID_TOKEN`이다. 루트 키를 바꾸면 이미 발급한 액세스 토큰은 즉시 무효다. 리프레시 토큰은 랜덤 32바이트(base64url)이고 DB에는 SHA-256만 있으므로, 루트 키 교체 후에도 유효 기간 안이면 `POST /auth/refresh`로 새 액세스 토큰을 받는다.
- 리프레시 토큰의 만료는 로그인 때 DB 시각부터 `REFRESH_TOKEN_TTL_SEC`(기본 8시간)이다. 갱신은 그 시각을 늘리지 않고, 방금 쓴 토큰의 `expires_at`을 새 토큰에 복사한다.
- 한 번 쓴 리프레시 토큰을 다시 내면 `401 REFRESH_REUSED`이고, 그 가족 전체가 폐기된다. 그 뒤에는 그 가족의 가장 최근 토큰도 `REFRESH_REUSED`다. 로그아웃이나 관리자 세션 폐기로 폐기된 토큰을 다시 내면 `401 INVALID_TOKEN`이다.
- 세션 폐기(관리자 `sessions/revoke`, 초기화, 초대 재발급, 비활성화)는 그 사용자의 세션 세대를 올리고, 리프레시 토큰과 편집 세션을 모두 폐기한다. 감사 `detail`에는 `revoked`(아직 쓸 수 있던 리프레시 토큰 수)와 `editSessionsRevoked`가 남는다. 이미 내준 데이터 키와 이름 키는 거두지 못하고, 비활성화가 아니면 키를 바꾸지도 배포 자격 증명을 폐기하지도 않는다. 로그인을 도둑맞았을 때의 순서는 [`operations/account-recovery.md`](operations/account-recovery.md)에 있다.
  - 세대가 바뀌므로 이미 발급된 액세스 토큰도 즉시 `401 INVALID_TOKEN`이다. 비활성화는 사용자 재조회에서 먼저 `USER_DISABLED`가 되고, 다시 활성화해도 그 전 토큰은 `INVALID_TOKEN`으로 남는다. 관리자가 자기 자격 증명을 초기화하면 그 요청에 쓴 액세스 토큰도 끝난다.
  - 폐기와 겹친 편집 세션 발급은 트랜잭션 안에서 세대를 다시 보고 `401 INVALID_TOKEN`으로 거부된다(감사 `edit_session.issue` denied, `reason: sessions_revoked`).
  - 로그아웃은 그 리프레시 가족만 폐기하고 세대를 올리지 않는다. 같은 사용자의 다른 액세스 토큰은 그대로다.
- 데이터 키를 돌리면 이전 `active`는 `readonly`가 되고 프로젝트에 `rekeyRequired: true`가 선다. 멤버가 `POST /projects/:id/rekey-complete`에 현재 `active` 버전을 보내면 플래그가 내려간다. 서버는 파일이 그 버전으로 다시 암호화됐는지 확인하지 않는다. 버전이 현재 `active`가 아니면 `409 REKEY_STALE`이다. 멤버가 아니면 `403`이다.
- 마스터 키는 기동 직후와 이후 1시간마다 나이를 본다. `MASTER_KEY_ROTATION_DAYS`(기본 7)보다 오래됐으면 돌리고, 데이터 키와 이름 키의 래핑을 새 마스터 키로 다시 감싼다. 실패한 회전은 로그(`master key rotation failed: ...`)만 남기고 프로세스는 유지된다.
- `POST /admin/root-key/rewrap` 전에 이전 루트 키를 `ROOT_KEY_PREVIOUS_ID`와, `ROOT_KEY_PREVIOUS`나 `ROOT_KEY_PREVIOUS_FILE` 가운데 하나로 함께 넣어야 한다. 이전 키의 값이 틀리거나 새 키와 같으면 기동이 거부된다. 아직 그 키로 봉인된 마스터 키·OTP·대기 비밀이 있는데 이전 키 없이 재시작하면 `RootKeyMismatchError`(마스터 키) 또는 `UnknownRootKeyError`(OTP·대기 비밀)로 기동이 거부된다. `.env.example`의 순서를 따른다.

## 공통 HTTP

JSON 라우트는 `Content-Type: application/json`이다. 링크 페이지의 POST만 `application/x-www-form-urlencoded`다. 바디가 없는 POST(예: `/admin/users/:id/enable`)에 `Content-Type: application/json`을 붙이면 빈 JSON 바디로 `400 BAD_REQUEST`다. 헤더 없이 보낸다.

인증이 필요한 라우트는 `Authorization: Bearer <accessToken>`이다. 없거나 서명·만료 검증에 실패하면 `401 {"error":"INVALID_TOKEN"}`, 계정이 비활성이면 `401 {"error":"USER_DISABLED"}`이다. 관리자 라우트는 여기에 더해 `role`이 `admin`이 아니면 `403 {"error":"FORBIDDEN"}`이다.

`X-Schrodinger-Client`가 `extension`, `cli`, `container` 중 하나일 때만 감사 로그의 `client`에 그 값이 남는다. 그 외에는 `unknown`이다.

오류 본문은 `{"error":"<CODE>"}`이고, 요청 검증 실패(Zod, 없는 감사 id)만 `message`를 더한다. Fastify 자체의 4xx(잘못된 JSON, 빈 JSON 바디, 지원하지 않는 Content-Type, 너무 큰 바디)는 본문을 인용할 수 있어 상태 코드에 맞는 코드만 남긴다. 깨진 URL의 400과 100자가 넘는 경로 변수의 414는 Fastify가 라우트에 닿기 전에 답하므로 본문의 모양이 다르고 요청한 경로가 들어 있다. 5xx는 `{"error":"INTERNAL"}`이고, 서버 로그에는 이름·코드·스택만 남는다(pg 오류는 접속 문자열을 품을 수 있다). 스택의 첫 줄에는 오류 메시지가 들어 있다.

| HTTP | `error` | 의미 |
|---|---|---|
| 400 | `BAD_REQUEST` | JSON이 아니거나 빈 JSON 바디, Zod 검증 실패, 또는 `GET /admin/audit`의 `before`가 없는 id. 뒤의 둘만 `message`에 `필드: 이유`가 이어진다(UUID가 아닌 경로 id 포함) |
| 400 | `HTTPS_REQUIRED` | `REQUIRE_HTTPS=true`인데 `/healthz`가 아닌 요청의 프로토콜이 https가 아님 |
| 400 | `CANNOT_DISABLE_SELF` / `CANNOT_REINVITE_SELF` | 관리자가 자기 계정을 끄거나 다시 초대함 |
| 401 | `INVALID_CREDENTIALS` | 로그인 거부. 아래 표 참고 |
| 401 | `INVALID_TOKEN` | 액세스·리프레시 토큰이 없거나, 폐기됐거나, 만료됨 |
| 401 | `REFRESH_REUSED` | 이미 회전된 리프레시 토큰. 가족 전체 폐기 |
| 401 | `USER_DISABLED` | 비활성 계정의 액세스 토큰 사용 또는 리프레시 |
| 401 | `ACCOUNT_LOCKED` | 잠긴 계정의 로그인 |
| 401 | `BUILD_TOKEN_INVALID` / `BUILD_TOKEN_EXPIRED` / `BUILD_TOKEN_USED` | 빌드 토큰 교환 실패 |
| 401 | `REAUTH_REQUIRED` | 편집 세션이나 빌드·실행 토큰의 발급에 쓴 액세스 토큰이 비밀번호+OTP 로그인 직후가 아님 |
| 401 | `EDIT_SESSION_INVALID` / `EDIT_SESSION_USER_DISABLED` / `EDIT_SESSION_NOT_MEMBER` / `EDIT_SESSION_REVOKED` / `EDIT_SESSION_EXPIRED` | 편집 세션 토큰 검증 실패. 아래 편집 세션 참고 |
| 401 | `DEPLOY_CREDENTIAL_INVALID` / `DEPLOY_CREDENTIAL_REVOKED` / `DEPLOY_CREDENTIAL_EXPIRED` | 배포 자격 증명 검증 실패. 아래 배포 자격 증명 참고 |
| 403 | `FORBIDDEN` | 관리자가 아니거나, 프로젝트 멤버가 아님 |
| 404 | `NOT_FOUND` | 사용자·프로젝트·멤버·키 버전·배포 자격 증명이 없음. 라우트 자체가 없거나 메서드가 맞지 않아도 같은 코드 |
| 409 | `EMAIL_TAKEN` / `PROJECT_EXISTS` / `USER_DISABLED` / `USE_REINVITE` / `REKEY_STALE` / `REKEY_IN_PROGRESS` / `REKEY_LEASE_REQUIRED` / `KEY_ACTIVE` / `REKEY_REQUIRED` / `DEPLOY_CREDENTIAL_LIMIT` | 충돌. `USE_REINVITE`는 반대쪽 자격 증명이 없어 OTP·비밀번호 초기화를 할 수 없을 때. `REKEY_REQUIRED`는 재암호화가 끝나지 않은 프로젝트의 옛 키를 파기하려 할 때(아래 관리자 API). 재암호화 점유는 아래 편집 세션 참고 |
| 410 | `KEY_DESTROYED` | 요청한 데이터 키 버전이 파기됨 |
| 413 / 415 | `PAYLOAD_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` | Fastify가 거부한 바디. 예: `application/xml` |
| 429 | `RATE_LIMITED` | 아래 한도. 링크 페이지는 JSON 대신 HTML |

한도는 IP마다 센다. 편집 세션과 배포 자격 증명 라우트에서는 모르는 토큰만 IP마다 세고, 나머지는 세션이나 자격 증명마다 센다. `TRUST_PROXY`가 틀리면 한 프록시 뒤의 전원이 한 버킷을 쓴다. 아래 라우트 외(관리자, 프로젝트, `/me`, `/healthz`)에는 요청 한도가 없다. 표의 마지막 줄은 요청이 아니라 감사 행의 한도다. 넘어도 응답은 그대로이고 행만 남지 않는다.

| 라우트 | 분당 기본 한도 | 변수 | 버킷 |
|---|---|---|---|
| `POST /auth/login` | 10 | `LOGIN_RATE_LIMIT_PER_MIN` | 라우트별 |
| `POST /auth/refresh`, `POST /auth/logout`, `POST /build-tokens/redeem`, `POST /projects/:id/edit-sessions` | 60 | `TOKEN_RATE_LIMIT_PER_MIN` | 라우트별 |
| `/links/...` 전체(GET·HEAD·POST) | 60 | `TOKEN_RATE_LIMIT_PER_MIN` | 링크 라우트 전체가 하나 |
| `/edit-sessions/current/...` (유효한 토큰) | 10 | `EDIT_SESSION_RATE_LIMIT_PER_MIN` | 라우트별, 편집 세션마다. 토큰을 검증한 뒤 센다 |
| `/edit-sessions/current/...` (모르는 토큰·헤더 없음) | 60 | `TOKEN_RATE_LIMIT_PER_MIN` | 라우트 전체가 하나, IP마다. 감사 기록 전에 센다 |
| `/edit-sessions/current/...` (폐기·만료·비활성 사용자·멤버 제외 토큰) | 10 | `EDIT_SESSION_RATE_LIMIT_PER_MIN` | 라우트 전체가 하나, 토큰마다. 감사 기록 전에 센다 |
| `/deploy-credentials/current...` (유효한 자격 증명) | 60 | `DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN` | 라우트별, 자격 증명마다. 검증한 뒤 센다 |
| `/deploy-credentials/current...` (모르는 비밀·헤더 없음) | 60 | `TOKEN_RATE_LIMIT_PER_MIN` | 두 라우트가 하나, IP마다. 감사 기록 전에 센다 |
| `/deploy-credentials/current...` (폐기·만료된 자격 증명) | 60 | `DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN` | 두 라우트가 하나, 자격 증명마다. 감사 기록 전에 센다 |
| 감사 행 `admin.denied`, 거부된 `build_token.issue`, 멤버가 아니어서 거부된 `project.read`와 `rekey.complete` | 60 | `TOKEN_RATE_LIMIT_PER_MIN` | 이름별, 사용자마다 |

경로의 UUID는 소문자로 바꾼 뒤 비교한다. 추가 필드를 거부하는 본문은 엄격하게(`z.strictObject`나 `.strict()`) 선언된 것이다. `POST /admin/users`, 편집 세션 발급 `POST /projects/:id/edit-sessions`(바디 `{ "cloneId" }`), 빌드 토큰 발급 `POST /projects/:id/build-tokens`, 데이터 키 파기 `POST /admin/projects/:id/keys/:version/destroy`(바디 `{ "force" }`), 배포 자격 증명 만들기 `POST /admin/projects/:id/deploy-credentials`가 그렇다. `POST /admin/users`에 `password`를 넣으면 `400 BAD_REQUEST`(`Unrecognized key: "password"`)다. 초대는 비밀번호를 받지 않는다.

로그인·갱신, 키·빌드 토큰·초대 URL·초기화 URL 응답과 배포 자격 증명의 만들기·교환 응답에는 `Cache-Control: no-store`가 붙는다.

로그인과 사용자 만들기의 이메일, 프로젝트 이름에 제어 문자(유니코드 `Cc`: NUL, 줄바꿈, 탭, DEL 등)가 있으면 `400 BAD_REQUEST`다. 앞뒤 공백을 먼저 자르므로 끝에 붙은 줄바꿈은 괜찮다.

## 인증

`POST /auth/login` 바디는 `{ "email", "password", "totp" }`다. `email`은 1–320자, `password`는 1–1024자, `totp`는 숫자 6자리다. `totp`의 공백은 어디에 있든 빼고 보며(공백까지 16자 이하), 6자리가 아니면 계정을 찾기 전에 `400 BAD_REQUEST`다. 이 거부는 실패 횟수에도 감사에도 남지 않는다. 이메일은 앞뒤 공백을 자르고 소문자로 조회한다. 로그인은 이메일 형식과 12자 비밀번호를 검사하지 않는다. 12자 미만은 틀린 비밀번호와 같이 `INVALID_CREDENTIALS`다. 저장되는 비밀번호는 셸 명령(`create-admin`, `reset-admin`)과 초대·재설정 페이지에서만 12자 이상을 요구한다. 해시는 NFC로 바꾼 비밀번호의 scrypt(N=32768, r=8, p=1)다. 확인할 때는 p=3으로 만든 해시도 받고, 그 밖의 값으로 된 해시는 맞는 비밀번호여도 틀린 것으로 본다. 다음 릴리스부터 새 해시를 p=3으로 만들 예정이라서, 그 릴리스에서 이 릴리스로는 되돌려도 모두 로그인할 수 있다. p=3을 모르는 더 앞의 릴리스로 되돌리면 새 해시를 가진 사용자는 로그인이 `INVALID_CREDENTIALS`로 거부되고 비밀번호 실패로 세어진다. 그때는 다시 올리거나 그 사용자의 비밀번호를 초기화한다. OTP는 6자리 SHA-1, 30초 단계이고 앞뒤 한 단계까지 받는다. 한 번 쓴 시간 단계와 그 이전 단계는 다시 받지 않는다.

성공 시:

```json
{
  "accessToken": "<jwt>",
  "accessExpiresAt": "<ISO-8601>",
  "refreshToken": "<base64url>",
  "refreshExpiresAt": "<ISO-8601>"
}
```

`accessExpiresAt`은 발급 시각 + `ACCESS_TOKEN_TTL_SEC`(기본 900초)이다.

검사 순서는 모르는 이메일 → 비활성 → 잠김 → 초대 미완료 → 비밀번호 → OTP다. 로그인 거부의 HTTP 코드는 대부분 `401 INVALID_CREDENTIALS`이고, 잠금만 `ACCOUNT_LOCKED`다. 비활성 계정도 로그인에서는 `INVALID_CREDENTIALS`다. 감사 로그 `action=login`, `result=denied`의 `detail.reason`:

| `detail.reason` | HTTP |
|---|---|
| `unknown_email` | `INVALID_CREDENTIALS` |
| `bad_password` | `INVALID_CREDENTIALS` (비활성 계정에 틀린 비밀번호도 이것. 이때는 실패 횟수를 세지 않는다) |
| `bad_totp` | `INVALID_CREDENTIALS` |
| `totp_replay` | `INVALID_CREDENTIALS` (이미 쓴 OTP 단계) |
| `credential_changed` | `INVALID_CREDENTIALS` (검증하는 사이 초기화로 비밀번호·OTP가 바뀜) |
| `credential_pending` | `INVALID_CREDENTIALS` (초대나 초기화가 끝나지 않음) |
| `disabled` | `INVALID_CREDENTIALS` (검증하는 사이 비활성화된 경우 포함) |
| `locked` | `ACCOUNT_LOCKED` (검증하는 사이 잠긴 경우 포함) |

`bad_password`는 비밀번호 실패만 올리고, `bad_totp`(비밀번호는 맞고 OTP가 틀림)는 비밀번호 실패와 OTP 실패를 함께 올린다. 나머지 거부는 세지 않는다. 검증하는 사이 비밀번호가 바뀌었으면 옛 비밀번호에 대한 그 실패도 세지 않는다. 둘 중 하나가 기준(`LOCK_PASSWORD_THRESHOLD`, `LOCK_TOTP_THRESHOLD`)에 닿으면 잠기고 해제 메일이 나간다. 감사 `account.lock`의 `detail`은 닿은 기준과 그 횟수 `{ kind, failedCount }`이고, 둘 다 닿았으면 `kind`는 `totp`다. 로그인에 성공하면 두 횟수가 0이 된다. 잠긴 계정으로 다시 로그인하면 해제 메일을 다시 보내지만, 계정당 15분에 한 번뿐이다(코드 상수). 메일은 커밋 뒤에 비동기로 나간다. 실패하면 로그에 `mail.send failed: purpose=<unlock|invite_code|credential_changed> userId=<id> <오류 이름과 코드>`가 남고 감사 `action`은 `mail.send`, `result`는 `error`다. 이 실패 로그에는 수신자 주소를 넣지 않는다. `MAIL_TRANSPORT=log`는 기동 시 경고를 찍고, 수신자·제목·본문(링크와 코드 포함)을 서버 로그에 쓴다. 개발용이다.

`POST /auth/refresh`와 `POST /auth/logout` 바디는 `{ "refreshToken" }`(1–512자)이다. 로그아웃은 `204`이고 바디가 없다. 모르는 토큰도 `204`다. 로그아웃은 그 토큰의 가족만 폐기한다.

`GET /me`는 `{ "id", "email", "role" }`이다.

## 프로젝트와 데이터 키

액세스 토큰만으로 데이터 키를 주는 라우트는 없다. 데이터 키는 편집 세션(아래)과 빌드 토큰의 교환으로만 나간다. 둘의 발급은 비밀번호+OTP로 로그인한 지 `EDIT_SESSION_LOGIN_MAX_AGE_SEC`(기본 300초) 안의 액세스 토큰만 받는다. 넘었거나 `/auth/refresh`로 받은 토큰이면 `401 REAUTH_REQUIRED`이고 `reason: reauth_required`로 남는다. 이 검사가 멤버 검사보다 먼저다. 용도가 `run`인 토큰도 같다.

멤버가 아니면 `403 FORBIDDEN`이고 `result=denied`(`reason: not_member`)인 감사 행이 남는다. `action`은 빌드 토큰 발급이면 `build_token.issue`, 재암호화 완료면 `rekey.complete`, 프로젝트 조회면 `project.read`다. 빌드 토큰 발급의 거부에는 `purpose`도 남는다. 이 행과 빌드 토큰 발급의 `reauth_required` 행은 사용자마다 이름별로 1분에 `TOKEN_RATE_LIMIT_PER_MIN`개까지다(위 "공통 HTTP"의 표). 멤버의 프로젝트 조회는 기록하지 않는다. 이미 비활성인 계정의 액세스 토큰은 라우트에 들어가기 전에 `requireUser`가 `authenticate`에서 `401 USER_DISABLED`로 거부한다. 그때는 이 감사 행이 없다.

| 메서드 | 경로 | 성공 |
|---|---|---|
| `GET` | `/projects` | 내 프로젝트 배열(이름순). `{ id, name, rekeyRequired, activeVersion }` |
| `GET` | `/projects/:id` | 같은 객체 하나. 멤버가 아니거나 프로젝트가 없으면 403 (없는 id와 비멤버를 구분하지 않음) |
| `POST` | `/projects/:id/build-tokens` | 바디는 없거나, `{}`, 또는 `{ "purpose": "build" \| "run" }`이다(다른 필드는 거부). 없거나 `{}`면 `build`다. `201 { token, expiresAt }`. 토큰은 1회용이고, 기본 수명은 `BUILD_TOKEN_TTL_SEC` 300초다. 감사 상세는 `{ purpose }`다 |
| `POST` | `/projects/:id/rekey-complete` | 바디 `{ "version": <active 버전> }`, 성공 `204`. 편집 세션이 살아 있는 재암호화 점유를 가지고 있으면 `409 REKEY_IN_PROGRESS` |
| `POST` | `/build-tokens/redeem` | 인증 헤더 없음. 바디 `{ "token" }`(1–256자). 응답은 토큰의 용도에 따라 다르다. 빌드 토큰은 `{ projectId, purpose: "build", nameKey, keys: [{ version, key, status }] }`, 실행 토큰은 `{ projectId, purpose: "run", artifactKeys: [{ version, key, status }] }`다. `nameKey`와 `key`는 32바이트의 base64다. `active`와 `readonly`만 포함하고 파기된 버전은 빠진다. 감사 상세는 빌드면 `{ purpose, versions, nameKey: true }`, 실행이면 `{ purpose, versions }`이고, 키 바이트는 넣지 않는다 |

교환 시점에 발급자가 비활성이거나 멤버가 아니면 `401 BUILD_TOKEN_INVALID`다. 발급 뒤 그 사용자의 세션이 폐기됐어도(세션 세대가 바뀌었어도) `401 BUILD_TOKEN_INVALID`이고 감사 reason은 `sessions_revoked`다. 빌드 토큰은 발급한 액세스 토큰의 세대를 적어 두고, 교환은 users 행을 `FOR SHARE`로 잡은 뒤 지금 세대와 비교한다. 진행 중인 폐기는 기다린다. 키를 읽은 뒤에도 접근 권한과 세대를 한 번 더 보므로, 교환과 키 읽기 사이에 커밋된 폐기·비활성화·멤버 제외에도 키는 나가지 않는다(토큰은 쓴 것으로 남는다). 이미 쓴 토큰은 `BUILD_TOKEN_USED`, 만료는 `BUILD_TOKEN_EXPIRED`다. 이 거부 판단은 두 용도가 같다.

실행 토큰(`purpose: "run"`)은 데이터 키와 이름 키를 돌려주지 않는다. 대신 판마다 그 데이터 키에서 파생한 결과물 키를 준다([crypto.md](crypto.md) "봉인 파일"). 결과물 키로는 봉인 파일만 열 수 있고 저장소 파일은 열 수 없다. 그래서 실행 권한이 저장소 소스를 푸는 권한이 되지 않는다(M3-A 설계 4.4). 결과물 키는 봉인에도 쓰는 키라서, 받은 사람은 열리는 봉인 파일을 만들 수도 있다. 아래 배포 자격 증명으로 받은 키도 같다([deploy-run.md](operations/deploy-run.md)).

## 편집 세션

에디터 확장이 프로젝트 하나를 편집하는 동안 쓰는 세션이다. 발급만 액세스 토큰으로 하고, 나머지는 `Authorization: Bearer <편집 세션 토큰>`으로 한다. 편집 세션 토큰은 랜덤 32바이트(base64url, 43자)이고 DB에는 SHA-256만 있다. 수명은 발급 시각부터 `EDIT_SESSION_TTL_SEC`(기본 24시간)이고 늘어나지 않는다. 키를 담은 응답에는 `Cache-Control: no-store`가 붙고, 키는 32바이트의 base64다.

| 메서드 | 경로 | 성공 |
|---|---|---|
| `POST` | `/projects/:id/edit-sessions` | 액세스 토큰. 바디 `{ "cloneId": <uuid> }`(추가 필드 거부). `201 { token, expiresAt, expiresInSec, dek: { version, key }, nameKey }` |
| `POST` | `/edit-sessions/current/heartbeat` | `{ status: "active", expiresAt, expiresInSec, activeVersion, rekeyRequired }` |
| `GET` | `/edit-sessions/current/keys` | `{ dek: { version, key }, nameKey }` — `dek`는 현재 `active` 버전 |
| `GET` | `/edit-sessions/current/keys/:version` | `{ version, key, status }` — `status`는 `active` 또는 `readonly`. 파기된 버전은 410, 없는 버전은 404 |
| `POST` | `/edit-sessions/current/rekey-lease` | 바디 없음. 재암호화 점유를 얻거나 갱신한다. `{ expiresAt, expiresInSec, activeVersion }`. 다른 세션이 살아 있는 점유를 가지면 `409 REKEY_IN_PROGRESS` |
| `DELETE` | `/edit-sessions/current/rekey-lease` | `204`. 이 세션의 점유만 푼다. 점유가 없거나 남의 것이어도 `204` |
| `POST` | `/edit-sessions/current/rekey-complete` | 바디 `{ "version" }`, 성공 `204`이고 점유가 풀린다. 이 세션의 살아 있는 점유가 없으면 `409 REKEY_LEASE_REQUIRED`. 그 밖의 오류는 `/projects/:id/rekey-complete`와 같다 |
| `DELETE` | `/edit-sessions/current` | `204`. 이 세션만 끝난다. 같은 사용자의 다른 클론 세션은 그대로다 |

- 발급은 비밀번호+OTP 로그인으로 받은 액세스 토큰만 받는다. 로그인 후 `EDIT_SESSION_LOGIN_MAX_AGE_SEC`(기본 300초)가 지났거나 `/auth/refresh`로 받은 토큰이면 `401 REAUTH_REQUIRED`다. 멤버가 아니거나 프로젝트가 없으면 `403 FORBIDDEN`이다.
- 편집 세션 토큰 검증 순서와 코드: 모르는 토큰·헤더 없음 `EDIT_SESSION_INVALID` → 계정 비활성 `EDIT_SESSION_USER_DISABLED` → 멤버 아님 `EDIT_SESSION_NOT_MEMBER` → 폐기됨 `EDIT_SESSION_REVOKED` → 만료 `EDIT_SESSION_EXPIRED`. 모두 401이다.
- 비활성화, 관리자 세션 폐기(`sessions/revoke`), 자격 증명 초기화, 초대 재발급, 멤버 제외는 편집 세션도 폐기한다. 멤버 제외는 그 프로젝트의 세션만 폐기하고 `member.remove` 감사 `detail.editSessionsRevoked`에 수를 남긴다. 에디터 확장은 30초마다 상태 확인을 보낸다. 폐기·만료는 그 확인으로 알아채며, 확장 문서의 실측은 1분 이내다.
- 상태 확인의 `activeVersion`이 가진 버전보다 크면 새 키를 받고, `rekeyRequired`가 `true`면 재암호화 점유를 얻고 재암호화한 뒤 `rekey-complete`를 보낸다.
- 재암호화 점유는 프로젝트마다 하나이고 편집 세션 단위다. 수명은 `REKEY_LEASE_SEC`(기본 1800초)이되 그 편집 세션의 만료 시각을 넘지 않고, 같은 세션이 다시 요청하면 갱신된다. 점유를 얻는 사이 세션이 폐기·만료되면 `401 EDIT_SESSION_REVOKED`/`EDIT_SESSION_EXPIRED`이고 점유는 생기지 않는다. 만료됐거나, 가진 세션이 폐기·만료됐으면 점유가 없는 것으로 본다. 재암호화가 도는 동안 편집기는 받은 수명(`expiresInSec`)의 3분의 1마다 갱신한다. 길어도 10분마다이다. 갱신 하나가 실패해도 다음 갱신이 이어 간다. 다만 수명이 30초보다 짧으면, 답이 없는 갱신 하나(상한 10초)로도 점유가 끊길 수 있다. `sbuild-ui` v0.2.11까지는 수명과 상관없이 10분마다 갱신하므로, `REKEY_LEASE_SEC`를 600 이하로 두려면 멤버의 확장을 먼저 모두 올린다. 그러지 않으면 수명보다 오래 걸리는 재암호화의 점유가 도중에 끊기고, 완료가 `409 REKEY_LEASE_REQUIRED`가 될 수 있다. `rekeyRequired`가 `false`여도 얻을 수 있다. 키 교체는 점유를 건드리지 않으므로, 점유 중 키가 바뀌면 완료는 `409 REKEY_STALE`이다.
- 감사: 발급 `edit_session.issue`(ok `{ editSessionId, cloneId, version }`, denied `{ reason }`), 키 반환 `key.fetch`(`detail.via: "edit_session"`), 종료 `edit_session.end`, 토큰 검증 실패 `edit_session.auth`(denied `{ reason, route }`), 점유 `rekey.lease`(ok `{ version, leaseSec, rekeyRequired }` — `leaseSec`은 실제로 준 초, denied `{ reason: not_member | session_ended | in_progress }`), 점유 해제 `rekey.release`(푼 경우만 ok), 완료 `rekey.complete`(denied `reason`에 `no_lease`·`leased` 추가). 정상 상태 확인은 남기지 않는다. 발급하거나 현재 키를 받는 사이에 키가 교체되고, 그 교체로 생긴 버전까지 다시 교체되어 파기되면 `410 KEY_DESTROYED`이고, 발급은 `reason: key_destroyed`로, 키 반환은 `{ version, reason: destroyed, via }`로 남는다. 다시 요청하면 새 버전을 받는다.

```sh
curl -sS -X POST http://127.0.0.1:8080/auth/login \
  -H 'content-type: application/json' \
  -H 'x-schrodinger-client: cli' \
  -d '{"email":"admin@example.com","password":"<12자 이상>","totp":"<otp>"}'

curl -sS http://127.0.0.1:8080/projects \
  -H "authorization: Bearer $ACCESS"
```

## 배포 자격 증명

사람의 로그인 없이 봉인 파일을 여는 기계용 비밀이다. 프로젝트 하나의 결과물 키만 받을 수 있고, 데이터 키와 이름 키는 받을 수 없다. 관리자가 만들고 폐기한다(아래 관리자 API). 비밀은 `sbdc_` + 랜덤 32바이트의 base64url(43자)이고, 만들 때 한 번만 보인다. DB에는 SHA-256만 있다. 만료는 필수이고 늘릴 수 없다.

아래 두 라우트는 `Authorization: Bearer <비밀>`로 부르고 바디를 쓰지 않는다. `POST`에 읽을 수 없는 바디를 붙이면 비밀을 보기 전에 400·413·415로 거부한다. `GET`의 바디는 보지 않는다.

| 메서드 | 경로 | 성공 |
|---|---|---|
| `POST` | `/deploy-credentials/current/redeem` | `{ projectId, purpose: "run", artifactKeys: [{ version, key, status }], expiresAt, expiresInSec }`, `no-store`. `active`와 `readonly` 판을 모두 주고 파기된 판은 빠진다. `lastUsedAt`을 고친다 |
| `GET` | `/deploy-credentials/current` | `{ projectId, expiresAt, expiresInSec }`. `lastUsedAt`을 고치지 않는다 |

- 검증 순서와 코드: 모르는 비밀·헤더 없음 `DEPLOY_CREDENTIAL_INVALID` → 폐기됨 `DEPLOY_CREDENTIAL_REVOKED` → 만료 `DEPLOY_CREDENTIAL_EXPIRED`. 모두 401이다.
- 교환은 키를 읽은 뒤에 한 번 더 확인한다. 진행 중인 폐기는 끝나기를 기다렸다가 거부한다. 그 뒤에 커밋된 폐기는 다음 상태 확인에서 드러난다.
- 데이터 키를 돌려도 자격 증명은 그대로이고, 다음 교환이 새 판을 더해 준다. 폐기해도 이미 나간 결과물 키는 무효가 되지 않는다.
- 감사: 만들기 `deploy_credential.create`(`{ credentialId, label, expiresAt }`), 폐기 `deploy_credential.revoke`(`{ credentialId, label, reason }`), 교환 `deploy_credential.redeem`(ok `{ credentialId, versions }`, denied `{ credentialId?, reason }`), 상태 확인의 거부 `deploy_credential.status`(`{ credentialId?, reason }`). 폐기의 `reason`은 관리자가 폐기하면 `admin`, 만든 사람을 비활성화하면 `creator_disabled`다. 거부의 `reason`은 `invalid`, `revoked`, `expired` 중 하나다. 교환과 상태 확인에는 `userId`가 없다. 성공한 상태 확인은 남기지 않는다.

## 관리자 API

모두 관리자 액세스 토큰이 필요하다. 사용자 상태 `state`는 `disabled` > `pending`(비밀번호 또는 OTP가 비어 있음) > `locked` > `active` 순이다. 해제 창이 열려 있으면 `lockedAt`이 남아 있어도 `state`는 `active`다. 경로의 사용자·프로젝트가 없으면 `404 NOT_FOUND`다.

| 메서드 | 경로 | 성공 바디 |
|---|---|---|
| `GET` | `/admin/users` | `{ id, email, role, disabledAt, state, lockedAt }[]` (생성순) |
| `POST` | `/admin/users` | `201 { id, inviteUrl, expiresAt }`. 바디 `{ "email", "role" }`, `email`은 형식을 검사하고 소문자로 저장, `role`은 `admin` 또는 `developer`. 이메일 중복은 `409 EMAIL_TAKEN`. 서버는 초대 메일을 보내지 않는다. `inviteUrl`을 관리자가 전달한다 |
| `POST` | `/admin/users/:id/invite` | `{ url, expiresAt }`. 비활성은 `409 USER_DISABLED` |
| `POST` | `/admin/users/:id/totp/reset` | `{ url, expiresAt }`. 비활성은 `409 USER_DISABLED`, 비밀번호가 비어 있으면 `409 USE_REINVITE` |
| `POST` | `/admin/users/:id/password/reset` | `{ url, expiresAt }`. 비활성은 `409 USER_DISABLED`, OTP가 비어 있으면 `409 USE_REINVITE` |
| `POST` | `/admin/users/:id/enable` | `204`. 이미 활성이면 감사 없이 204 |
| `POST` | `/admin/users/:id/disable` | `{ rotatedProjects, revokedDeployCredentials }` — 데이터 키를 돌린 프로젝트 id(멤버이던 프로젝트와 배포 자격 증명을 만든 적이 있는 프로젝트, id 순서)와 폐기한 배포 자격 증명 수. 이미 비활성이면 `[]`와 0 |
| `POST` | `/admin/users/:id/unlock` | `204`. 잠금·창·실패 횟수를 지우고 미사용 해제 링크를 무효로 함. 비활성은 `409 USER_DISABLED` |
| `POST` | `/admin/users/:id/sessions/revoke` | `{ revoked }` — 폐기 당시 아직 쓸 수 있던 리프레시 토큰 수. 그 사용자의 미폐기 리프레시는 모두 폐기되고, 이미 발급된 액세스 토큰도 즉시 무효다 |
| `GET` | `/admin/projects` | `{ id, name, activeVersion, rekeyRequired, memberCount }[]`. 활성 키가 없으면 `activeVersion`은 null |
| `POST` | `/admin/projects` | `201 { id }`. 바디 `{ "name" }` (trim, 1–200자). 이름 중복은 `409 PROJECT_EXISTS`. 데이터 키 버전 1과 이름 키를 함께 만든다 |
| `GET` | `/admin/projects/:id/members` | `{ userId, email, state }[]` |
| `POST` | `/admin/projects/:id/members` | `204`. 바디 `{ "userId" }`. 이미 멤버면 204이고 감사는 없음. 비활성 사용자는 `409 USER_DISABLED` |
| `DELETE` | `/admin/projects/:id/members/:userId` | `{ newVersion }`. 빠지면서 데이터 키가 돈다. 멤버가 아니면 404 |
| `POST` | `/admin/projects/:id/keys/rotate` | `{ version }` |
| `POST` | `/admin/projects/:id/keys/:version/destroy` | `204`. 되돌릴 수 없다. 바디는 없거나, `{}`, 또는 `{ "force": true }`다(다른 필드는 거부). `active`는 `409 KEY_ACTIVE`이고 `force`로도 파기하지 못한다. 프로젝트가 `rekeyRequired: true`면 `409 REKEY_REQUIRED`이고, `force`면 파기한다. 이미 파기된 버전은 감사 없이 204, 없는 버전은 404다 |
| `POST` | `/admin/projects/:id/deploy-credentials` | `201 { id, label, secret, expiresAt }`, `no-store`. 바디 `{ "label", "expiresInDays"? }`(추가 필드 거부). `label`은 영문자·숫자로 시작하는 1–64자(`A-Z a-z 0-9 . _ -`), `expiresInDays`는 1–365의 정수이고 기본 90이다. 한 프로젝트에 살아 있는 것이 20개면 `409 DEPLOY_CREDENTIAL_LIMIT` |
| `GET` | `/admin/projects/:id/deploy-credentials` | `{ id, label, createdBy, createdAt, expiresAt, lastUsedAt, revokedAt, revokeReason }[]`(최신순). 폐기·만료된 것도 보인다. 비밀과 해시는 없다 |
| `POST` | `/admin/projects/:id/deploy-credentials/:credentialId/revoke` | `204`. 이미 폐기됐어도 204이고 처음 시각과 이유는 그대로다. 다른 프로젝트의 것이면 404 |
| `POST` | `/admin/master-key/rotate` | `{ rewrapped }` — 다시 감싼 데이터 키 수. 이름 키도 다시 감싸지만 이 수에는 들어가지 않고, 감사 `master_key.rotate`의 `detail.nameKeysRewrapped`에 남는다 |
| `POST` | `/admin/root-key/rewrap` | `{ rewrapped, resealed, resealedPending }` — 다시 감싼 마스터 키, 다시 봉인한 OTP 비밀, 다시 봉인한 대기 OTP 비밀 수. 세 단계가 따로 확정되고 감사 `root_key.rewrap`도 단계마다 하나씩 그 수 하나를 담아 남는다. 중간에 실패하면 다시 부른다. 이전 루트 키로 봉인된 값이나 루트 키 id를 읽을 수 없는 값이 깨진 채 있으면 그 단계는 500이고 다시 불러도 같다. 그 사용자의 OTP를 초기화한 뒤 다시 부른다. 비밀번호가 비어 있으면 초대를 다시 발급한다. 비활성 사용자는 둘 다 거부되므로 계정을 켜지 말고 아래 "깨진 비밀 비우기"대로 그 값을 비운다 |
| `GET` | `/admin/audit` | 쿼리 `limit`(1–1000, 기본 100), `since`(오프셋이 있는 ISO-8601, 그 시각 이후 포함), `before`(감사 id, 그 행보다 오래된 것만), `action`(이름이 정확히 같은 것만). 최신순. 항목은 `{ id, at, userId?, projectId?, action, result, ip?, client?, detail }`. 넘겨 보는 법은 아래 |

감사 기록은 한 번에 1000행까지 준다. 더 오래된 행은 받은 마지막 행의 `id`를 `before`로 넣어 이어서 읽고, 빈 배열이 오면 끝이다. 순서는 `(at, id)` 내림차순이다. `at`은 그 행을 쓴 트랜잭션이 시작한 시각이라 `id`가 큰 행의 `at`이 더 이를 수 있다. 그래서 `id`만 견주어 이어 붙이지 말고 `before`를 쓴다. `before`는 `since`, `action`과 함께 쓸 수 있고, 그 행이 `action`에 맞지 않아도 된다. 없는 id면 `400 BAD_REQUEST`다. `action`에는 소문자, `_`, `.`으로 된 이름만 넣고, 쓰인 적이 없는 이름이면 빈 배열이다.

이어 읽는 동안 아직 끝나지 않은 요청의 행은 빠질 수 있다. 행은 그 트랜잭션이 끝나야 보이는데 `at`은 시작한 시각이라, 이미 지나온 쪽에 뒤늦게 나타난다. 모두 옮겨 두려면 다 읽은 뒤에, 읽기 시작한 때보다 몇 분 앞의 시각을 `since`로 주어 그 뒤의 행을 끝까지 다시 읽고, 이미 받은 행은 `id`로 거른다. 다음에 이어 받을 때도 같다. 끝나는 데 그 몇 분보다 오래 걸린 요청의 행은 이렇게도 빠진다.

비활성화는 그 계정의 미사용 링크를 무효로 하고, 그 사람이 만든 살아 있는 배포 자격 증명을 폐기하고(`revokeReason`은 `creator_disabled`), 멤버이던 프로젝트와 배포 자격 증명을 만든 적이 있는 프로젝트의 데이터 키를 돌린 뒤 세션을 끊는다. 비밀번호와 OTP 자체는 지우지 않는다. 다시 활성화하면 멤버십, 비밀번호, OTP는 그대로이고, 폐기한 배포 자격 증명은 되살아나지 않는다. 키를 돌린 프로젝트의 이전 버전은 `readonly`로 남아 멤버에게 계속 나간다. 그 버전을 파기하면 서버가 더는 내주지 않지만, 그 사람이 이미 받아 간 키는 그대로다. 파기하기 전의 데이터베이스 백업에도 남아 있다. 파기는 재암호화와 다시 봉인하기가 끝난 뒤에 한다([`offboarding.md`](operations/offboarding.md) "남은 개발자의 재암호화").

데이터 키의 파기는 `rekeyRequired`를 본다. 켜져 있으면 아직 옛 키로 암호화된 파일이 저장소에 있을 수 있어서다. 꺼져 있다고 안전한 것은 아니다. 재암호화한 커밋이 올라가지 않았거나 다른 브랜치에 옛 키의 파일이 남은 것을 서버는 알 수 없다. 파기하기 전에 볼 것은 [`offboarding.md`](operations/offboarding.md) "파기하기 전에 확인할 것"에 있다. 감사 `dek.destroy`의 `detail`은 `{ version }`이고, 재암호화 전에 `force`로 파기했으면 `forced: true`가 붙는다. 두 409는 `result=denied`로 남고 `reason`은 `active` 또는 `rekey_required`다.

키의 파기, 세션 폐기, 루트 키 재봉인의 감사 행은 그 변경과 같은 트랜잭션에서 쓴다. 행을 쓰지 못하면 변경도 되돌아가고 요청은 500이다.

관리자가 아닌 사용자가 등록된 `/admin/...` 경로를 부르면 `403 FORBIDDEN`이고 감사 `admin.denied`(`{ method, route }`)가 남는다. `route`는 `/admin/users/:id/disable`처럼 등록한 경로의 모양이고, 요청한 URL이나 id는 적지 않는다.

서버는 거부한 요청을 감사에 남긴다. 그 행을 쓰지 못하면(데이터베이스 장애 등) 응답은 403이나 410이 아니라 500이다. 그래도 요청은 받아들여지지 않는다. 일부러 남기지 않는 것은 관리자 라우트만이 아니라 서버 전체에서 다음뿐이다.

- 누구의 요청인지 보기 전에 거부한 것. `HTTPS_REQUIRED`, 없는 경로나 메서드의 404, 읽을 수 없거나 너무 크거나 지원하지 않는 형식인 바디의 400·413·415, Fastify나 Node가 라우트에 넘기지 않고 답하는 4xx(깨진 URL이나 HTTP, 100자가 넘는 경로 변수 등)다. 토큰 없이도 얼마든지 만들 수 있다. `/admin/...`, 편집 세션, 배포 자격 증명의 라우트로 온 것도 같다.
- 경로, 쿼리, 바디, 폼의 값이 형식에 맞지 않아서 난 400. 값을 쓰기 전에 거부하므로 바뀐 것이 없다. 프로젝트 라우트는 멤버인지보다 형식을 먼저 보므로 멤버가 아닌 사용자의 것도 남지 않는다. 관리자 라우트는 역할을 먼저 본다.
- 액세스 토큰이 없거나, 틀리거나, 만료됐거나, 폐기됐거나, 계정이 비활성이라서 난 401. 누구인지 모르거나 이미 끊은 사용자의 요청이고, 토큰 없이도 얼마든지 만들 수 있다. 폐기와 겹친 편집 세션 발급(위 "키와 세션")은 남긴다. 편집 세션 토큰과 배포 자격 증명의 비밀이 거부된 401은 위 표의 한도 안에서 남긴다.
- 429와, 감사 행의 한도(위 "공통 HTTP"의 표)를 넘은 거부. 이것까지 남기면 요청을 몰아 보내는 것만으로 감사 기록이 끝없이 늘어난다.
- 관리자 라우트(`/admin/...`)에서 관리자에게 난 400·404·409. 권한이 확인된 사람의 요청이고 바뀐 것이 없다. 이 가운데 키 파기의 두 409(위)만 남긴다.
- 링크 페이지에서 모르는 토큰, 이미 끝난 링크, 용도가 다른 링크의 404와, 새 비밀번호가 짧거나 두 입력이 달라서 난 400. 앞의 것은 누구의 것인지 모르거나 그 페이지에서 쓸 수 없는 링크이고, 뒤의 것은 본인 확인을 마친 사람이 다시 입력하면 된다. 틀린 비밀번호, 코드, 단계 토큰은 `link.verify`로 남기고, 5번째라서 404로 끝난 것도 남긴다.
- HTTP 요청이 아닌 서버 셸 명령의 거부(아래 "서버 셸의 명령"). 그 명령을 쓸 수 있는 사람은 이미 DB와 루트 키를 가진 사람이다.

초대·초기화 URL을 다루는 규칙(두 번째 확인 수단, Slack에 URL만 공유)은 운영 문서를 따른다.

## 서버 셸의 명령

`packages/server/dist/bootstrap.js`는 서버와 같은 환경 변수를 받아 DB에 바로 붙는다. 언제 쓰는지는 [`account-recovery.md`](operations/account-recovery.md)에 있다. 로그인을 요구하지 않는다. 이 환경 변수를 쓸 수 있는 사람은 이미 DB와 루트 키를 가진 사람이다.

| 명령 | 하는 일 |
|---|---|
| `create-admin --email=<이메일>` | 첫 관리자를 만든다. 관리자가 한 명이라도 있으면(비활성도 센다) 거부한다. 비밀번호를 묻기 전과 받은 뒤에 본다 |
| `reset-admin --email=<이메일>` | 이미 관리자인 계정의 비밀번호와 OTP를 새로 정한다. 비활성과 잠금을 풀고, 모든 세션(이미 발급한 액세스 토큰 포함)과 쓰지 않은 링크를 끊는다. 한 트랜잭션이라 중간에 실패하면 아무것도 바뀌지 않는다. 관리자가 아닌 계정은 거부한다 |
| `unlock --email=<이메일>` | 잠금, 해제 창, 실패 횟수만 지우고 쓰지 않은 잠금 해제 링크를 무효로 한다. 역할은 가리지 않는다. 비활성 계정은 거부한다 |

- 앞의 두 명령은 비밀번호(12–1024자)를 화면에 보이지 않게 두 번 묻는다. 터미널이 없으면 `--password-stdin`을 붙이고 표준 입력으로 UTF-8 한 줄을 넘긴다. 끝의 줄바꿈 하나는 뺀다. 명령 인자(`--password`)로는 받지 않는다. 인자는 셸 기록과 프로세스 목록에 남는다.
- 성공하면 관리자 id와 `otpauth://` 주소를 표준 출력에 한 번 보여 준다. 묻는 말은 표준 오류로 나간다.
- 종료 코드는 성공 0, 거부나 실패 1, 사용법이나 비밀번호 입력이 틀림 2다.
- 감사: `user.create`, `user.enable`(비활성이던 계정만), `session.revoke`, `credential.reset`(`kind: "all"`), `account.unlock`의 `detail.via`가 `bootstrap`이고 `userId`는 없다. 거부는 남기지 않는다. 메일은 보내지 않는다.

## 링크 페이지

`GET /links/:token`부터는 HTML이다. 토큰은 base64url 43자(32바이트)일 때만 처리하고, 그 외와 용도가 다르거나 만료·사용됨·무효·비활성 사용자의 링크는 404 페이지다. 메일 스캐너가 HEAD로 열어도 초대 코드 메일은 나가지 않는다. GET으로 초대 링크를 열면 확인 코드 메일이 나가는데, 60초 안에 이미 보냈으면 다시 보내지 않고 이미 보낸 코드를 입력하라고 안내한다. 잠금 해제·OTP 재등록·비밀번호 재설정 링크의 GET은 상태를 바꾸지 않는다.

페이지는 `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`와 `Content-Security-Policy`(`default-src 'none'`, `form-action 'self'`, `frame-ancestors 'none'` 등)를 붙인다. 요청 로그에서는 URL의 `/links/` 뒤 조각과 43자 이상 이어진 base64url 문자열을 `[redacted]`로 바꾼다.

단계 토큰은 30분, 초대 코드는 10분 유효하고, 코드 재발송은 60초에 한 번이다. 틀린 확인은 링크당 5회까지이고 5번째에 링크가 무효가 된다. 이 값들은 환경 변수가 아니라 `packages/server/src/links/link-service.ts`의 상수(`STEP_TOKEN_TTL_MIN`, `EMAIL_CODE_TTL_MIN`, `EMAIL_CODE_RESEND_SEC`, `MAX_LINK_ATTEMPTS`)다. 비밀번호 재설정·OTP 재등록·초대가 끝나면 본인에게 변경 알림 메일이 나간다.

링크로 한 일의 감사 행(`link.verify`, `link.use`, 틀린 횟수로 무효가 된 `link.invalidate`, `account.unlock`, `credential.change`)에는 요청의 `ip`가 있다. `client`는 브라우저라서 `unknown`이다. 뒤에서 보내는 메일의 `mail.send`에는 `ip`가 없다. 기록하지 않는 거부는 위 "관리자 API"의 목록에 있다.

## 헬스, 정리, 종료

`GET /healthz`는 DB에 `SELECT 1`을 하고 `{ "ok": true }`를 돌려준다. DB가 죽으면 500이다. DB가 답 없이 멈추면 아래 "밖으로 하는 연결"의 한도까지 기다린 뒤에 500이다. `REQUIRE_HTTPS` 대상이 아니다. DB와의 연결이 요청 도중에 끊겨도 서버는 계속 돈다. 그 요청은 500이고 확정되지 않은 변경은 되돌아가며, DB가 돌아오면 다음 요청이 새 연결을 쓴다.

`SIGINT`/`SIGTERM`이면 스케줄러를 멈추고, 서버를 닫고, 나가던 메일과 돌던 정리의 한 단계(아래)가 끝날 때까지 기다린 뒤 풀을 닫는다. SMTP 한도는 연결 10초, 인사 10초, 소켓 30초라 멈춘 릴레이가 종료를 길게 잡지 않는다. 그래도 메일 한 통에 50초까지 걸릴 수 있어서 `docker-compose.yml`은 `stop_grace_period: 60s`로 기다린다. 다른 방법으로 띄우면 강제 종료까지의 시간을 그만큼 준다. 짧으면 나가던 메일과 그 감사 행을 잃을 수 있다. 답 없는 DB를 기다리는 요청이 있으면 그 시간을 넘겨 강제로 끝날 수도 있다.

Compose의 `server`에는 재시작 정책이 없다. 설정이 틀려 기동하지 못하는 서버가 끝없이 다시 뜨지 않게 하려는 것이다. 한 번 제대로 뜬 것을 확인했으면 `docker-compose.yml`의 `restart: unless-stopped` 줄을 켜고 `docker compose up -d`를 다시 돌린다. 이미 뜬 컨테이너는 다시 만들 때까지 옛 정책을 쓴다. 켜지 않으면 서버가 죽거나 호스트가 다시 시작한 뒤에 직접 띄워야 한다.

Compose는 두 컨테이너의 로그를 10MB 파일 5개까지만 둔다. 로그 드라이버도 `json-file`로 고정해서, 호스트의 기본 드라이버(journald나 원격 드라이버 등)로 모으던 곳에서는 두 컨테이너의 로그가 그리로 가지 않는다. 그럴 때나 더 오래 두려면 `docker-compose.yml`의 `x-logging`을 바꾼다. 감사 기록은 데이터베이스에 있으므로 이 한도와 상관없다.

기동 직후와 이후 24시간마다, 만료된 지 30일이 지난 리프레시 토큰, 빌드 토큰, 계정 링크, 편집 세션의 행을 지운다. 만료 시각만 본다. 쓰였거나 폐기된 행도 만료 뒤 30일까지는 남는다. 30일은 환경 변수가 아니라 `packages/server/src/cleanup/cleanup-service.ts`의 상수(`EXPIRED_ROW_DAYS`)다.

- 지운 뒤에는 모르는 토큰과 같은 답이 나간다. `REFRESH_REUSED`는 `INVALID_TOKEN`, `BUILD_TOKEN_EXPIRED`와 `BUILD_TOKEN_USED`는 `BUILD_TOKEN_INVALID`, `EDIT_SESSION_EXPIRED`와 `EDIT_SESSION_REVOKED`는 `EDIT_SESSION_INVALID`가 된다. 모두 401인 것은 같다. 에디터 확장은 `EDIT_SESSION_INVALID`를 폐기로 본다.
- 1000행씩 나눠 지우고, 단계마다 트랜잭션이 따로다. 다른 요청이 잡고 있는 행은 기다리지 않고 건너뛰어 다음 날 지운다. 서버 둘이 동시에 돌려도 서로 다른 행을 지운다. 종료 신호를 받으면 하던 단계까지만 하고, 나머지는 다음 기동 때 지운다.
- 프로젝트의 재암호화 점유에 이름이 남은 편집 세션은 지우지 않는다. 프로젝트마다 많아야 하나이고, 점유가 풀리거나 다른 세션이 점유하면 지울 수 있게 된다.
- 배포 자격 증명, 데이터 키, 마스터 키, 사용자는 오래돼도 지우지 않는다. 만료된 배포 자격 증명은 만든 사람을 비활성화할 때 어느 프로젝트의 키를 돌릴지 정하는 데 쓴다.
- 지운 행이 있으면 로그에 표마다 행 수를 `clean-up deleted refresh_tokens=12 ...`로 남긴다. 감사에는 남기지 않는다.
- 한 표에서 실패하면 `clean-up of <표> failed: ...`를 남기고 다음 표로 넘어간다. 남은 행은 다음 날이나 다음 기동 때 지운다. 실패하기 전에 지운 행도 위의 수에 들어간다. 다만 답이 오기 전에 연결이 끊긴 단계는 지워졌어도 세지 못하고(많아야 1000행), 서버가 도중에 강제로 끝나면 그때까지의 수가 남지 않는다.

감사 기록은 기본으로 지우지 않는다. `AUDIT_RETENTION_DAYS`(1–36500)를 두면 같은 정리가 그 일수보다 오래된 행을 모두 지운다. 종류를 가리지 않고 되돌릴 수 없으므로, 보존 의무가 있으면 먼저 밖으로 옮긴다(이어 읽는 법은 위 "관리자 API"). 지워진 행의 id를 `GET /admin/audit`의 `before`로 보내면 `400 BAD_REQUEST`다.

잠금 해제 창(`UNLOCK_WINDOW_MIN`)이 지나면 계정은 그 즉시 잠긴 상태로 계산된다. 약 60초마다 도는 정리 작업이 지난 창을 지우고 감사 `account.relock`(`detail.reason=window_expired`)을 남긴다.

## 밖으로 하는 연결

서버가 먼저 거는 연결은 데이터베이스와 메일 서버 둘이다.

데이터베이스가 연결을 끊지 않고 답만 멈춰도 요청이 끝없이 기다리지 않게 한도를 둔다. 환경 변수가 아니라 `packages/server/src/db/pool.ts`의 상수다.

- 연결을 여는 데 10초, 쓸 수 있는 연결이 날 때까지 기다리는 데 10초, 문장 하나에 60초다. 문장의 60초에는 잠금을 기다리는 시간도 들어간다. 마이그레이션에는 문장 한도가 없다. 요청이 넘긴 한도는 서버 로그의 메시지로 가린다. 차례대로 `Connection terminated due to connection timeout`, `timeout exceeded when trying to connect`, `Query read timeout`이다. 가운데 것은 연결이 모두 쓰이고 있다는 뜻이라, 대개 잠금을 기다리는 문장이 함께 있다.
- 넘으면 그 요청은 500이고 그 연결은 버린다. 다음 요청은 새 연결을 쓴다.
- 시간은 서버가 잰다. 넘긴 문장과 그 트랜잭션이 잡은 잠금은 데이터베이스가 끊김을 알아차릴 때까지 그대로 있다. 확정(`COMMIT`)이나 트랜잭션 밖의 문장 하나의 답을 기다리다 넘었으면, 500이어도 변경이 남아 있을 수 있고 감사 행이 없을 수도 있다. 다시 하기 전에 상태를 본다.

데이터베이스가 끊김을 얼마나 빨리 알아차리는지는 데이터베이스의 설정이다.

- **`client_connection_check_interval`**: 기본값(0)이면 PostgreSQL은 문장이 도는 동안 연결을 보지 않는다. 잠금 하나가 오래 풀리지 않으면, 한도를 넘겨 버려진 문장들이 그 뒤에 1분에 10개까지 쌓여 데이터베이스의 연결 한도(`max_connections`, 기본 100)를 채울 수 있다. `docker-compose.yml`은 10초마다 보게 한다. `docker-compose.override.yml`에서 PostgreSQL의 `command`를 바꾸면 이 값도 함께 적는다.
- **`idle_in_transaction_session_timeout`**: 망이 끊기거나 기계가 꺼져서 연결을 닫지 못하고 사라진 상대는 앞의 설정으로도 알 수 없다. 운영체제의 기본값이면 두 시간쯤 지나야 끊기고, 그때까지 그 트랜잭션의 잠금이 남아 다른 요청과 서버의 기동을 막을 수 있다. 데이터베이스가 다른 기계면 정해 둔다.

`docker-compose.yml`을 쓰지 않으면 데이터베이스에 한 번 정한다. 새 연결부터 쓰이고, 트랜잭션 모드의 풀러 뒤에서도 된다. 앞의 것은 PostgreSQL 14부터 있고, Windows에서 도는 PostgreSQL은 받지 않는다.

```sql
ALTER DATABASE sbuild SET client_connection_check_interval = '10s';
ALTER DATABASE sbuild SET idle_in_transaction_session_timeout = '1min';
```

연결이 암호화되지 않으면 기동한 뒤 로그에 경고를 남긴다. 막지는 않는다.

- **데이터베이스:** `DATABASE_URL`이 다른 기계를 가리키는데 `sslmode`가 없을 때. 비밀번호 해시, 감싼 키, 감사 행이 그 길로 간다. `?sslmode=verify-full`을 붙인다. 사설 CA의 인증서면 `&sslrootcert=<CA 인증서 경로>`도 붙인다. 그 파일은 서버 프로세스(컨테이너)가 읽을 수 있어야 한다. 두 기계 사이가 이미 닫힌 망이면 `sslmode=disable`로 경고를 끈다. 이 기계(`localhost`, 루프백 주소, 유닉스 소켓)와 점이 없는 이름은 경고하지 않는다. 점이 없는 이름은 Compose의 서비스로 보기 때문이다. 그런 이름이 다른 기계여도 알리지 않으므로 직접 챙긴다.
- **메일 서버:** 기동할 때 한 번 접속해 TLS를 쓸 수 있는지 본다. 로그인하거나 메일을 보내지는 않는다. `SMTP_SECURE=true`면 처음부터 TLS라서 보지 않는다. TLS를 내놓지 않는 서버에는 잠금 해제 링크와 초대 코드가 암호화되지 않은 채 간다. 둘 다 그것만으로는 로그인하지 못한다. `SMTP_REQUIRE_TLS=true`(기본 `false`)면 그런 서버로는 보내지 않는다. `SMTP_USER`가 있으면 이 값과 상관없이 TLS가 있어야 보낸다. 경고가 `no mail will be sent`로 끝나면 잠긴 사용자가 해제 메일을 받지 못하는 상태다. 접속하지 못했거나 인증서를 믿을 수 없으면 확인하지 못했다고 오류 코드와 함께 남긴다. 그런 서버로는 메일이 실패할 때가 많지만, TLS를 요구하지 않았으면 암호화되지 않은 채 갈 수도 있다(예: `EHLO`를 모르는 서버).

## 기동이 실패할 때

프로세스는 `startup failed: <이름>: <메시지>`만 찍고 종료한다. 스택과 오류 객체는 찍지 않는다. 환경 변수 검사가 루트 키보다 먼저다.

| 증상 | 확인할 것 |
|---|---|
| `Invalid configuration: ...` | `DATABASE_URL`·`PUBLIC_BASE_URL` 누락, 빈 환경 변수(`PORT=`), 양의 정수가 아닌 숫자 값이나 범위 초과(`PORT`≤65535, `SMTP_PORT` 1–65535, `REKEY_LEASE_SEC` 1–86400, `AUDIT_RETENTION_DAYS` 1–36500, `LINK_TTL_HOURS`≤720, `UNLOCK_*`≤1440, `LOCK_*`≤1000), `true`/`false`가 아닌 불리언, `TRUST_PROXY` 형식, `PUBLIC_BASE_URL`(https만 허용, `http`는 `localhost`와 `127.0.0.1`만, 쿼리·프래그먼트·자격 증명 금지), SMTP일 때 `SMTP_HOST`·`MAIL_FROM` 누락, `SMTP_USER`와 `SMTP_PASSWORD`를 짝으로 두지 않음. 문제를 한 줄에 `;`로 모아 보여 준다 |
| `Error: Connection terminated due to connection timeout` | `DATABASE_URL`의 주소가 10초 안에 답하지 않음. 주소와 포트, 방화벽을 본다 |
| `Error: Query read timeout` | 다른 트랜잭션이 기동에 필요한 잠금을 1분 넘게 쥐고 있음. 대개 연결을 닫지 못하고 사라진 서버가 남긴 것이다. 표 아래의 "남은 잠금 풀기"로 간다. 마이그레이션이 그런 잠금을 만나면 한도가 없어 메시지 없이 기다린다 |
| `ROOT_KEY_ID is required` / `ROOT_KEY_ID must be 1-255 bytes` | `ROOT_KEY_ID`가 없거나 비었거나 255바이트를 넘음 |
| `set exactly one of ROOT_KEY or ROOT_KEY_FILE` | 둘 다 있거나 둘 다 없음. Compose 안에서는 파일이 주입되므로 `.env`에 키를 두지 않는다 |
| `ROOT_KEY must be base64 of 32 bytes` (`ROOT_KEY_FILE ...`, `ROOT_KEY_PREVIOUS ...`, `ROOT_KEY_PREVIOUS_FILE ...`도 같음) | 잘린 값, hex, 32바이트가 아닌 키, 정규형이 아닌 base64. 앞뒤 공백과 끝 줄바꿈은 지운 뒤 검사한다. `randomBytes(32).toString('base64')` |
| `ROOT_KEY_PREVIOUS_ID and ROOT_KEY_PREVIOUS (or ROOT_KEY_PREVIOUS_FILE) must be set together` / `previous root key id must be 1-255 bytes` / `previous root key id must differ ...` | `ROOT_KEY_PREVIOUS_ID`는 1–255바이트다. 이전 키와 짝이 맞지 않거나 현재 키와 id가 같음 |
| `set only one of ROOT_KEY_PREVIOUS or ROOT_KEY_PREVIOUS_FILE` | 둘 다 있음 |
| `ROOT_KEY (or ROOT_KEY_FILE) and ROOT_KEY_PREVIOUS (or ROOT_KEY_PREVIOUS_FILE) hold the same key ...` | 이전 키와 현재 키의 값이 같음. 새 키를 만들어 `ROOT_KEY`(또는 그 파일)에 넣지 않은 채 id만 바꾼 것이다 |
| `RootKeyMismatchError: master key ...` | 마스터 키가 모르는 루트 키 id로 감겨 있음(이전 키 없이 재시작), 또는 같은 `ROOT_KEY_ID`에 다른 키 값을 넣음 |
| `RootKeyMismatchError: no secret sealed with root key <id> opens ...` | 그 id로 봉인된 OTP 비밀·대기 비밀이 하나도 열리지 않음. 메시지가 가리키는 변수(대개 `ROOT_KEY_PREVIOUS`나 `ROOT_KEY_PREVIOUS_FILE`)에 그 id의 진짜 키를 넣는다. 전에 쓰던 키의 백업에서 찾는다. 키가 확실히 맞으면 표 아래의 "깨진 비밀 비우기"로 간다 |
| `UnknownRootKeyError` | OTP 비밀·대기 비밀이 모르는 루트 키 id로 봉인돼 있음. rewrap이 `rewrapped`/`resealed`/`resealedPending`을 돌려준 뒤에만 이전 키를 뺀다. 메시지의 id를 쓴 적이 없으면 키가 아니라 id가 적힌 자리가 깨진 것이다. 표 아래의 "깨진 비밀 비우기"로 간다 |
| `EACCES`로 루트 키 파일을 못 읽음 | 컨테이너 uid 1000이 메시지에 나온 파일(`./secrets/root_key`, 이전 키도 파일로 주면 그 파일)을 읽는지 |
| 로그인은 되는데 해제·초대 메일이 없음 | `GET /admin/audit`에서 `mail.send`가 `error`인지. 메일 서버가 STARTTLS를 내놓지 않고 `SMTP_SECURE`도 거짓이면, 인증을 쓰거나(`SMTP_USER`) `SMTP_REQUIRE_TLS=true`일 때 전송은 `ETLS`로 실패한다. 기동 로그에 경고가 있다(위 "밖으로 하는 연결") |
| 프록시 뒤에서 전원이 `429` | `TRUST_PROXY=true`는 공개 배포에 쓰지 않는다. 홉 수 또는 프록시 IP/CIDR. 서버가 그 프록시 말고 다른 경로로도 닿으면 홉 수를 쓰면 클라이언트가 `X-Forwarded-For`를 위조할 수 있다 |
| `pnpm server:start`가 설정을 못 봄 | 프로세스는 `.env`를 자동으로 읽지 않는다. `node --env-file=.env packages/server/dist/main.js`로 띄우거나(README), 셸에 변수를 넣거나, Compose를 쓴다. 첫 관리자도 `node --env-file=.env packages/server/dist/bootstrap.js create-admin ...`로 만든다 |

**남은 잠금 풀기.** psql에서 오래된 트랜잭션을 찾는다. 대개 맨 위의 `idle in transaction`이 잠금을 쥔 것이고, `active`는 그것을 기다리는 것이다. 다른 서버나 백업(`pg_dump`)이 돌고 있는 것이 아니면 그 `pid`를 끊고 서버를 다시 띄운다. PostgreSQL을 다시 띄워도 풀린다.

```sql
SELECT pid, state, now() - xact_start AS age, client_addr FROM pg_stat_activity
 WHERE backend_type = 'client backend' AND xact_start < now() - interval '1 minute' ORDER BY xact_start;
SELECT pg_terminate_backend(<pid>);
```

**깨진 비밀 비우기.** 마스터 키가 이미 새 루트 키로 감겨 있고 이전 키로 봉인된 비밀이 모두 깨졌으면, 키가 맞아도 서버가 뜨지 않는다. id가 적힌 자리가 깨져 모르는 id로 읽히는 값은 하나만 있어도 그렇다. 셸 명령(위 "서버 셸의 명령")도 같은 확인을 거치므로 뜨지 않는다. 서버는 떴는데 비활성 사용자의 깨진 값 때문에 `POST /admin/root-key/rewrap`이 500으로 끝날 때도 여기대로 한다. 데이터베이스를 백업하고, psql에서 그 비밀을 찾아 비운다.

```sql
SELECT id, email, disabled_at, length(totp_secret_enc) AS bytes, get_byte(totp_secret_enc || '\x00', 0) AS id_length, encode(substring(totp_secret_enc FROM 2 FOR get_byte(totp_secret_enc || '\x00', 0)), 'escape') AS root_key_id
  FROM users WHERE totp_secret_enc IS NOT NULL;
SELECT id, user_id, length(pending_totp_secret_enc) AS bytes, get_byte(pending_totp_secret_enc || '\x00', 0) AS id_length, encode(substring(pending_totp_secret_enc FROM 2 FOR get_byte(pending_totp_secret_enc || '\x00', 0)), 'escape') AS root_key_id
  FROM account_links WHERE pending_totp_secret_enc IS NOT NULL;
UPDATE users SET totp_secret_enc = NULL WHERE id = '<고른 행의 id>';
UPDATE account_links SET pending_totp_secret_enc = NULL WHERE id = '<고른 행의 id>';
```

`root_key_id`가 서버가 읽은 루트 키 id이고 `id_length`는 그 바이트 수다. ASCII가 아닌 글자는 `\355`처럼 보인다. `id_length`가 0이거나 `bytes`보다 작지 않으면 id를 읽을 수 없는 값이다. 서버가 뜨지 않을 때는 `root_key_id`가 메시지의 id와 똑같은 행만 고른다. `root-1`과 `root-10`은 다른 id다. rewrap이 실패한 것이면 이전 키의 id로 읽히거나 id가 읽히지 않는 행이다. 그 가운데 누구의 값이 깨졌는지는 서버가 알리지 않는다. 활성 사용자는 로그인이 500으로 끝나는 것으로 안다. 비활성 사용자는 알 길이 없으므로, 그 행들 가운데 `disabled_at`이 있는 것을 모두 비운다.

비운 사용자는 OTP를 다시 등록해야 한다. 관리자는 셸의 `reset-admin`으로, 나머지는 관리자 API의 OTP 초기화로 한다. 비활성 사용자는 다시 켤 때 한다. 이전 키를 잘못 넣은 것이라면 비우지 말고 키를 고친다. 비운 값은 되돌릴 수 없다.
