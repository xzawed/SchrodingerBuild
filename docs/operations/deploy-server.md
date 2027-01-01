# 서버 배포·백업·복원 운영 안내

`docker-compose.yml`로 한 기계에 PostgreSQL과 서버를 띄우고 지키는 절차다. 환경 변수는 [`.env.example`](../../.env.example), HTTP 계약과 기동 실패의 원인은 [`docs/server.md`](../server.md)가 기준이다. 계정을 되찾는 일은 [`account-recovery.md`](account-recovery.md), 사람이 떠날 때는 [`offboarding.md`](offboarding.md)를 본다.

명령은 Linux 셸(bash) 기준이고, 저장소의 최상위 폴더에서 돌린다. Windows에서는 Git Bash에서 돌리고 `sudo` 줄은 건너뛴다. `mkdir`의 `cannot change permissions`는 넘어가도 된다. PowerShell용 명령은 5장의 백업에만 따로 적었다. `keys.example.com`, `admin@example.com`은 자기 것으로 바꾼다. 백업과 복원, 올리기와 되돌리기, 프록시 설정은 2026-12-28에 시험용 스택에서 실제로 돌려 확인했다([M16 설계](../superpowers/specs/2026-12-27-m16-server-hardening-design.md) 12장).

## 1. 비밀과 설정

Docker(Compose 포함)와 git이 있어야 한다.

```sh
git clone https://github.com/xzawed/SchrodingerBuild.git && cd SchrodingerBuild
git checkout <릴리스 태그>
cp .env.example .env && chmod 600 .env
mkdir -p -m 700 secrets
openssl rand -base64 32 > secrets/root_key
sudo chown 1000:1000 secrets/root_key && sudo chmod 0400 secrets/root_key
```

`.env`에서 다음을 정한다. 나머지는 기본값으로 시작해도 된다.

| 변수 | 값 |
|---|---|
| `POSTGRES_PASSWORD` | `openssl rand -hex 24`의 출력. 데이터베이스를 처음 만들 때만 쓰인다. 나중에 `.env`만 바꾸면 서버가 접속하지 못한다 |
| `REQUIRE_HTTPS`, `TRUST_PROXY` | `true`와 `1`(3장의 구성일 때) |
| `PUBLIC_BASE_URL` | `https://keys.example.com`. 메일로 가는 링크의 앞부분이다 |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM` | 메일 서버. 메일이 가지 않으면 잠긴 사람이 스스로 풀 수 없고 초대도 끝나지 않는다 |
| `ROOT_KEY_ID` | 그대로 둔다. 루트 키를 바꿀 때만 바꾼다 |

셸에 같은 이름의 환경 변수가 있으면 Compose는 `.env`가 아니라 그 값을 쓴다. `POSTGRES_`로 시작하는 것이 있으면 먼저 `unset`한다.

값에 `$`가 있으면 작은따옴표로 감싼다(`SMTP_PASSWORD='ab$cd'`). 감싸지 않으면 Compose가 `$` 뒤를 변수로 읽어서 `ab`만 남는다.

**루트 키는 지금 백업한다.** `secrets/root_key`의 내용(`sudo cat secrets/root_key`)과 `ROOT_KEY_ID`를 함께, 이 기계와 데이터베이스 백업이 아닌 곳에 둔다. 데이터베이스와 루트 키를 둘 다 가진 사람은 모든 소스의 키를 풀 수 있고, 둘 중 하나를 잃으면 아무도 풀 수 없다.

## 2. 처음 띄우기

```sh
docker compose up -d --build
curl http://127.0.0.1:8080/healthz
docker compose logs server
```

- `{"ok":true}`가 나오면 떴다. 서버가 뜨는 몇 초 동안은 `Empty reply from server`나 접속 실패가 나온다. 조금 뒤에 `curl`만 다시 한다. 계속 나오지 않으면 `docker compose ps -a`와 로그를 보고 [`docs/server.md`](../server.md) "기동이 실패할 때"에서 찾는다. 떴어도 로그의 경고는 읽는다.
- 첫 관리자를 셸에서 만든다([`account-recovery.md`](account-recovery.md) "첫 관리자").
- 3장의 프록시를 세운 뒤 로그인하고, 관리자를 한 명 더 초대한다.
- 프로젝트와 멤버: `POST /admin/projects` `{name}`, `POST /admin/users` `{email, role}`, `POST /admin/projects/:id/members` `{userId}`.
- 첫 프로젝트를 만들었으면 5장의 백업을 한 번 하고, 예약해 둔다.

관리자 API에 쓸 액세스 토큰은 이렇게 받는다. 15분(`ACCESS_TOKEN_TTL_SEC`) 동안 쓴다. 비밀번호에 `"`나 `\`가 있으면 앞에 `\`를 붙여 넣는다.

```sh
KEYS=https://keys.example.com
read -rsp '비밀번호: ' PW; echo; read -rp 'OTP: ' OTP
R=$(printf '{"email":"admin@example.com","password":"%s","totp":"%s"}' "$PW" "$OTP" |
  curl -sS "$KEYS/auth/login" -H 'content-type: application/json' --data-binary @-)
ACCESS=$(printf '%s' "$R" | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')
[ -n "$ACCESS" ] || echo "로그인하지 못했다: $R"; unset PW OTP R
api() { printf 'header = "authorization: Bearer %s"\n' "$ACCESS" | curl -sS -K - "$@"; }
api "$KEYS/me"
```

이 문서의 관리자 API 명령은 `api`로 부른다. 토큰을 `curl`의 인자로 주면 이 기계의 다른 사용자가 프로세스 목록에서 볼 수 있다. 셸을 새로 열면 위를 다시 한다.

## 3. 리버스 프록시

서버에는 TLS가 없다. Compose는 8080을 이 기계의 루프백에만 연다. 같은 기계의 프록시가 TLS를 맡는다. nginx면 다음과 같다.

```nginx
server {
    listen 443 ssl;
    server_name keys.example.com;
    ssl_certificate     /etc/nginx/tls/keys.crt;
    ssl_certificate_key /etc/nginx/tls/keys.key;

    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    location / {
        proxy_pass http://127.0.0.1:8080;
    }
    # 링크의 토큰이 프록시의 로그에 남지 않게 한다. 서버가 멈춰 있을 때의 오류 로그에도 주소가 들어간다.
    # 그때 브라우저가 이어서 보내는 요청의 Referer에도 남지 않게 한다.
    location /links/ {
        access_log off;
        error_log /dev/null;
        add_header Referrer-Policy no-referrer always;
        proxy_pass http://127.0.0.1:8080;
    }
}
```

- `X-Forwarded-Proto`가 없거나 `TRUST_PROXY`가 틀리면 모든 요청이 `400 HTTPS_REQUIRED`다. `/healthz`만 예외라서, 이 주소로는 설정이 맞는지 알 수 없다. `/me`가 `401 INVALID_TOKEN`이면 맞다.
- 이 구성의 `TRUST_PROXY`는 `1`이다. 서버에 보이는 상대는 프록시의 주소가 아니라 Docker 네트워크의 게이트웨이라서, `127.0.0.1`을 적으면 맞지 않는다. 8080을 루프백 밖으로 열면 `1`을 쓰지 않는다. 직접 닿은 사람이 자기 주소를 꾸밀 수 있다.
- 로그인을 한 번 한 뒤 `GET /admin/audit?action=login`의 `ip`가 그 사람의 주소인지 본다. 모두 같은 주소면 요청 한도도 모두가 함께 쓴다.

## 4. 재시작 정책

처음에는 없다. 설정이 틀린 서버가 끝없이 다시 뜨지 않게 하려는 것이다. 서버가 제대로 뜬 것을 확인했으면 켠다. 켜지 않으면 서버가 죽거나 기계가 다시 시작한 뒤에 멈춘 채로 있다.

`docker-compose.yml`의 `# restart: unless-stopped` 줄을 켜거나, 옆에 `docker-compose.override.yml`을 만든다. Compose가 이 파일을 함께 읽는다. git이 관리하는 파일을 고치지 않으므로 7장에서 버전을 바꿀 때 부딪히지 않는다.

```yaml
services:
  server:
    restart: unless-stopped
```

그다음 `docker compose up -d`를 다시 돌린다. 이미 뜬 컨테이너는 옛 정책을 쓴다.

## 5. 백업

데이터 키는 데이터베이스에만 있고, 교체할 때마다 새로 생긴다. 마지막 백업 뒤에 생긴 키는 복원으로 돌아오지 않고, 그 키로 저장한 파일은 아무도 열 수 없다. 매일 예약해 두고, 다음을 한 뒤에는 바로 한 번 더 한다.

| 한 일 | 백업이 없으면 |
|---|---|
| 프로젝트 만들기 | 그 프로젝트의 데이터 키와 이름 키가 통째로 사라진다 |
| 멤버 제외, 계정 비활성화, 키 교체 | 새 버전의 키가 사라지고, 끊은 접근이 되살아난다 |
| 배포 자격 증명 폐기, 새어 나가서 한 비밀번호·OTP 초기화 | 끊은 접근이 되살아난다 |
| 키 파기 | 파기한 키가 되살아난다 |

서버를 멈추지 않고 한다.

```sh
mkdir -p -m 700 ../sbuild-backup
F=../sbuild-backup/sbuild-$(date -u +%Y%m%dT%H%M%SZ).dump
install -m 600 /dev/null "$F.part" &&
  docker compose exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$F.part" &&
  docker compose exec -T postgres sh -c 'pg_restore -f /dev/null' < "$F.part" &&
  mv "$F.part" "$F" && ls -l "$F"
```

`pg_restore -f /dev/null`은 파일을 끝까지 읽어 본다. 디스크가 찼거나 도중에 끊겨 잘린 파일이면 `end of file`로 실패한다. 마지막에 `.dump` 파일이 보여야 백업한 것이고, `.part`로 남은 것은 백업이 아니다. 예약해서 돌릴 때는 스크립트 파일로 저장하고(crontab에 바로 적으면 `%`에서 명령이 끊긴다), 종료 코드가 0이 아니면 알리게 한다. 파일을 다른 기계로 옮긴다.

- 백업에는 이메일, 비밀번호 해시, 감싼 키, 감사 기록이 있다. 데이터베이스와 똑같이 지키고, **루트 키와 같은 곳에 두지 않는다.** `.env`에도 비밀이 있으므로 따로 지킨다.
- **옛 루트 키는 그 키로 봉인된 백업이 남아 있는 동안 버리지 않는다.** 루트 키를 바꾼 뒤에도 그 전의 백업은 옛 키로만 열린다. 백업마다 그때의 `ROOT_KEY_ID`와 릴리스 태그를 적어 둔다.
- 키를 파기해도 그 전의 백업에는 남아 있다. 파기한 키를 정말 없애려면 그 백업들도 지운다.
- `docker compose down -v`는 데이터베이스까지 지운다. 멈출 때는 `-v` 없이 쓴다.
- 가끔 다른 기계에서 6장대로 복원해 본다.

Windows PowerShell 5.1의 `>`와 `<`는 이 파일을 망가뜨리거나 받지 않는다. 컨테이너 안에 쓰고 옮긴다(`sbuild`는 `POSTGRES_USER`와 `POSTGRES_DB`의 기본값이다).

```powershell
New-Item -ItemType Directory -Force ..\sbuild-backup | Out-Null
$F = "..\sbuild-backup\sbuild-$(Get-Date -Format yyyyMMddTHHmmss).dump"
docker compose exec -T postgres sh -c 'pg_dump -Fc -U sbuild -f /tmp/sbuild.dump sbuild && pg_restore -f /dev/null /tmp/sbuild.dump'
if ($LASTEXITCODE -eq 0) { docker compose cp postgres:/tmp/sbuild.dump $F }
$ok = $LASTEXITCODE -eq 0
docker compose exec -T postgres rm -f /tmp/sbuild.dump
if ($ok) { "OK: $F" } else { throw 'backup failed' }
```

파일로 저장해 `powershell -File`로 예약하면 실패했을 때 종료 코드가 1이다.

## 6. 복원

복원하면 모든 것이 백업한 때로 돌아간다. 데이터를 되찾는 것으로 끝나지 않고, 그 뒤에 끊은 접근을 다시 끊어야 한다. 그동안 편집은 잠기고 `sbuild run`으로 돌던 앱은 멈추므로(7장) 먼저 알린다.

백업 뒤에 새로 생긴 키는 복원한 데이터베이스에 없다. 그 키로 저장한 내용은 열 수 없게 된다. 지금의 데이터베이스가 멀쩡하면 복원하지 않고 푸는 길을 먼저 찾는다.

| 무엇 | 복원한 뒤 |
|---|---|
| 비활성화한 계정, 제외한 멤버, 폐기한 배포 자격 증명 | 다시 쓸 수 있다 |
| 끊은 세션 | 만료되지 않았으면 다시 쓸 수 있다 |
| 바꾼 비밀번호와 OTP | 옛것이 다시 맞는다 |
| 새 키 버전, 새 프로젝트, 새 사용자, 새 자격 증명 | 없다 |
| 파기한 키 버전 | 되살아난다 |
| 쓰지 않은 초대·재등록·재설정 링크 | 백업한 때의 것이 만료 전이면 다시 열리고, 그 뒤에 준 것은 열리지 않는다 |
| 감사 기록 | 백업 뒤의 행이 없다 |

### 6.1 데이터베이스 되돌리기

1. **서버를 멈추고 프록시를 닫는다.** nginx면 `location` 앞에 `allow <관리자의 주소>;`와 `deny all;`을 넣고 다시 읽힌다. 6.2를 마칠 때까지 관리자만 들어온다. 멈춘 시각을 적어 둔다.

   ```sh
   docker compose stop server
   ```

   서버는 백업을 만든 릴리스로 띄운다. 지금 체크아웃한 것과 다르면 여기서 `git checkout <그 태그>`를 한다. 더 새 서버는 뜨자마자 복원한 데이터베이스에 자기 마이그레이션을 적용하고, 그것은 되돌릴 수 없다. 백업을 새 릴리스로 옮기려는 것이면 그대로 둔다.

   - v0.2.11의 백업이면 태그를 바꾸지 않아도 된다. 이 문서의 릴리스와 그 사이에는 마이그레이션이 없다(7장). v0.2.11과 그 전의 서버에는 셸의 `reset-admin`과 `unlock`이 없어서, 관리자가 백업한 때의 비밀번호와 OTP로 들어가지 못하면 6.2에서 막힌다.
   - 옛 태그를 체크아웃하면 이 문서가 없어지거나 옛것으로 바뀐다. 먼저 저장소 밖에 복사해 둔다.

2. **빈 데이터베이스를 준비한다.** 서버를 빈 데이터베이스에 먼저 띄우면 안 된다. 서버가 표와 새 마스터 키를 만들어서 복원이 실패한다.

   새 기계면 1장대로 `.env`를 만들되 `POSTGRES_USER`, `POSTGRES_DB`, `ROOT_KEY_ID`는 백업한 때의 값으로 하고, `secrets/root_key`에 **백업한 때의 루트 키**를 넣고(1장의 `chown`과 `chmod`까지 한다) PostgreSQL만 띄운다. `POSTGRES_USER`가 다르면 복원이 `role ... does not exist`로 실패한다.

   ```sh
   docker compose up -d --wait postgres
   ```

   쓰던 기계면 지금의 데이터베이스를 새 이름으로 남긴다. 아래에서 옛 데이터베이스라고 하는 것이 이것이다. 무엇을 다시 해야 하는지 여기서 읽는다.

   ```sh
   OLD=before_restore_$(date -u +%Y%m%d_%H%M%S); echo "$OLD"
   docker compose exec -T -e OLD="$OLD" postgres sh -c 'psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -v db="$POSTGRES_DB" -v old="$OLD"' <<'SQL'
   SELECT coalesce(max(shobj_description(oid, 'pg_database')) LIKE 'restoring, old: %', false) AS again FROM pg_database WHERE datname = :'db' \gset
   \if :again
     \echo '그만둔다: 이미 새 이름으로 남겼다'
     SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = :'db';
   \else
     \set new :old _new
     CREATE DATABASE :"new";
     SELECT 'COMMENT ON DATABASE ' || quote_ident(:'new') || ' IS ' || quote_literal('restoring, old: ' || :'old') \gexec
     BEGIN;
     ALTER DATABASE :"db" RENAME TO :"old";
     ALTER DATABASE :"new" RENAME TO :"db";
     COMMIT;
   \endif
   SQL
   ```

   - **마지막 줄이 `COMMIT`이어야 3으로 간다.** 그 앞에서 멈췄으면 지금의 데이터베이스는 그대로이므로 2를 다시 한다. `is being accessed by other users`면 붙어 있는 psql이나 백업을 먼저 끝낸다. 멈춘 명령이 남긴 빈 데이터베이스(`before_restore_…_new`)는 6.2의 7에서 지운다.
   - `COMMENT`는 새 데이터베이스에 옛 데이터베이스의 이름을 표시해 둔다. 아래의 지우는 명령은 이 표시가 `OLD`와 같을 때만 지운다.
   - `이미 새 이름으로 남겼다`고 나오면 이 명령을 이미 한 것이다. `OLD`를 표시에 나온 이름으로 바꾸고 3으로 간다. 이번 복원에서 한 적이 없으면 앞선 복원이 6.2의 5에서 표시를 지우지 않은 것이다. 그 복원이 끝났으면 거기의 명령으로 지우고 다시 한다.
   - 나온 이름을 적어 둔다. 6.2를 마칠 때까지 아래의 명령이 `OLD`를 쓴다. 셸을 새로 열었으면 `OLD=<적어 둔 이름>`부터 한다. 정하지 않은 셸에서는 명령이 `OLD: parameter null or not set`으로 멈춘다.

3. **복원한다.** 한 트랜잭션이라 실패하면 아무것도 들어가지 않는다. `relation ... already exists`로 실패하면 데이터베이스가 비어 있지 않은 것이다. 아래 "다시 하거나 그만두기"를 본다.

   ```sh
   F=<백업 파일>
   docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --single-transaction --exit-on-error' < "$F"
   ```

4. **서버를 띄운다.** `docker compose up -d --build server` 뒤에 `/healthz`를 본다. `--build`가 없으면 전에 만든 다른 릴리스의 이미지가 뜰 수 있다.

   `RootKeyMismatchError: ... unknown root key <id>`로 멈추면 `ROOT_KEY_ID`가 백업한 때와 다른 것이다.
   - `root_key`에 넣은 것이 백업한 때의 키면 `ROOT_KEY_ID`를 메시지의 id로 고친다. 새 기계에서 `.env`를 새로 만들었을 때 이렇다.
   - 백업한 뒤에 루트 키를 바꾼 것이면, 메시지의 id를 가진 옛 키를 이전 키로 넣고 다시 감싼다([`.env.example`](../../.env.example) "Root key rotation").

**다시 하거나 그만두기.** 복원이 실패했고 서버를 띄운 적이 없으면 데이터베이스는 빈 채이므로 3만 다시 한다. 다른 백업을 복원했거나 `already exists`로 실패했으면, 그 데이터베이스를 지우고 빈 것을 다시 만든 뒤 3부터 한다. **옛 데이터베이스는 지우지 않는다.** 백업 뒤의 키가 거기에만 있다.

```sh
docker compose stop server
docker compose exec -T -e OLD="${OLD:?}" postgres sh -c 'psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -v db="$POSTGRES_DB" -v old="$OLD"' <<'SQL'
SELECT EXISTS (SELECT FROM pg_database WHERE datname = :'old') AND NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db'
  AND shobj_description(oid, 'pg_database') IS DISTINCT FROM 'restoring, old: ' || :'old') AS ok \gset
\if :ok
  \set new :old _new
  DROP DATABASE IF EXISTS :"new";
  CREATE DATABASE :"new";
  SELECT 'COMMENT ON DATABASE ' || quote_ident(:'new') || ' IS ' || quote_literal('restoring, old: ' || :'old') \gexec
  DROP DATABASE IF EXISTS :"db";
  ALTER DATABASE :"new" RENAME TO :"db";
\else
  \echo '지우지 않았다: 지금의 데이터베이스는 이 이름을 남기고 만든 것이 아니다'
\endif
SQL
```

- 마지막 줄이 `ALTER DATABASE`여야 3으로 간다. 그 앞에서 멈췄으면 같은 명령을 다시 한다.
- 이 명령과 아래의 돌아가는 명령은 프록시를 다시 열기 전에만 쓴다(6.2의 5). 연 뒤에는 복원한 데이터베이스에도 새 키가 생긴다. 그때 또 복원해야 하면 6.1을 처음부터 한다.
- `지우지 않았다`고 나오면 아무것도 지우지 않은 것이다. 먼저 `OLD`가 2에서 적어 둔 이름인지 보고, 다르면 그 이름으로 바꿔 같은 명령을 다시 한다. 같으면 2가 되지 않았거나 이미 6.2의 5를 한 것이므로 2부터 다시 한다. 2가 `database ... does not exist`로 실패하면 이 명령이나 아래의 명령이 도중에 멈춘 것이다. 2가 `OLD`를 새 이름으로 바꿨으므로, 적어 둔 이름으로 되돌리고 멈춘 명령을 다시 한다.
- 새 기계에는 옛 데이터베이스가 없어서 이 명령이 지우지 않는다. **새 기계에서만** 다음으로 비운다. 표시를 보지 않고 지우므로 쓰던 기계에서는 쓰지 않는다.

  ```sh
  docker compose stop server
  docker compose exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
  ```

옛 데이터베이스로 돌아가려면 복원한 것을 지우고 이름을 되돌린 뒤, 그 데이터베이스를 쓰던 릴리스를 체크아웃하고 `docker compose up -d --build server`를 한다.

```sh
docker compose stop server
docker compose exec -T -e OLD="${OLD:?}" postgres sh -c 'psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -v db="$POSTGRES_DB" -v old="$OLD"' <<'SQL'
SELECT EXISTS (SELECT FROM pg_database WHERE datname = :'old') AND NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db'
  AND shobj_description(oid, 'pg_database') IS DISTINCT FROM 'restoring, old: ' || :'old') AS ok \gset
\if :ok
  DROP DATABASE IF EXISTS :"db";
  ALTER DATABASE :"old" RENAME TO :"db";
\else
  \echo '지우지 않았다: 지금의 데이터베이스는 이 이름을 남기고 만든 것이 아니다'
\endif
SQL
```

마지막 줄이 `ALTER DATABASE`여야 서버를 띄운다. 그 앞에서 멈췄으면 같은 명령을 다시 한다. `is being accessed by other users`면 옛 데이터베이스에 붙어 있는 psql이나 백업을 먼저 끝낸다. `지우지 않았다`고 나오면 위의 설명대로 `OLD`부터 본다.

### 6.2 끊었던 접근을 다시 끊기

비밀번호와 OTP는 백업한 때의 것이다. 관리자가 그것으로 들어가지 못하면 셸의 `reset-admin`을 쓴다([`account-recovery.md`](account-recovery.md) "들어갈 수 있는 관리자가 없을 때"). v0.2.11이나 그 전의 서버를 띄웠으면 이 명령이 없으므로, 이 문서의 릴리스로 올린 뒤에 쓴다(7장). 액세스 토큰은 2장대로 받는다.

1. **모든 세션을 폐기한다.** 자기 것은 마지막이다. 그 순간 이 토큰도 끝나므로 다시 로그인한다.

   ```sh
   ids=$(docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' <<'SQL'
   SELECT id FROM users ORDER BY email = 'admin@example.com', id;
   SQL
   )
   for id in $ids; do
     api -X POST "$KEYS/admin/users/$id/sessions/revoke"; echo
   done
   ```

   모든 줄에 `revoked`가 나와야 한다. `INVALID_TOKEN`이 섞였으면 토큰이 먼저 끝난 것이다. 15분이 지났거나 위의 주소가 자기 것이 아니다. 다시 로그인해 처음부터 되풀이한다.

2. **사라진 키와 백업 뒤에 한 일을 찾는다.** 먼저 프로젝트마다 가장 높은 키 버전을 두 데이터베이스에서 읽어 적어 둔다. **3을 하기 전이어야 한다.** 3의 비활성화와 멤버 제외가 복원한 데이터베이스에 새 버전을 만들어서, 그 뒤에는 무엇이 사라졌는지 보이지 않는다.

   ```sh
   docker compose exec -T postgres sh -c 'q=$(cat); for db in "$POSTGRES_DB" $(psql -U "$POSTGRES_USER" -lqtA | grep -o "^before_restore_[0-9_]*"); do psql -U "$POSTGRES_USER" -d "$db" -c "$q"; done' <<'SQL'
   SELECT current_database(), p.id, p.name, max(k.version) FROM projects p JOIN data_keys k ON k.project_id = p.id GROUP BY p.id, p.name ORDER BY p.name;
   SQL
   ```

   옛 데이터베이스의 값이 더 크면 그 사이의 버전이 사라진 버전이다. 백업한 값이 2이고 옛 데이터베이스의 값이 4면 3과 4다. 두 값이 같으면 그 프로젝트에는 사라진 키가 없다. 옛 데이터베이스에만 있는 프로젝트는 백업 뒤에 만든 것이다. 옛 데이터베이스가 읽히지 않으면 4의 방법으로 클론에서 찾는다.

   앞선 복원을 마치기 전에 또 복원한 것이면 옛 데이터베이스가 여럿 나온다. 버전은 그 가운데 가장 큰 값으로 본다. 아래의 감사 기록은 `"${OLD:?}"`를 그 이름으로 바꿔 가며 모두 읽는다.

   **사라진 버전이 있으면 이대로 갈지 여기서 정한다.** 그 버전으로 저장한 내용은 복원한 서버로는 열 수 없고, 그 키는 옛 데이터베이스에만 있다. 그런 파일이 얼마나 되는지는 4의 클론 명령이 버전별로 세어 준다. 그 내용이 복원으로 얻는 것보다 중요하면 6.1의 "다시 하거나 그만두기"대로 옛 데이터베이스로 돌아간다.

   백업 뒤에 한 일은 옛 데이터베이스의 감사 기록에 있다. 시각은 `docker compose exec -T postgres pg_restore --list < "$F"`의 `Archive created at` 값을 `UTC`까지 그대로 넣는다. `target`은 그 일을 당한 사람이고, 그런 사람이 없는 일이면 한 사람이다. 옛 데이터베이스가 없으면 적어 둔 기록과 관리자들의 기억으로 한다.

   ```sh
   docker compose exec -T -e OLD="${OLD:?}" postgres sh -c 'psql -U "$POSTGRES_USER" -d "$OLD"' <<'SQL'
   SELECT a.at, a.action, p.name AS project, u.email AS target, a.detail
     FROM audit_log a
     LEFT JOIN projects p ON p.id = a.project_id
     LEFT JOIN users u ON u.id = coalesce(a.detail->>'targetUserId', a.detail->>'memberId', a.user_id::text)::uuid
    WHERE a.at > '<Archive created at의 값>' AND a.result = 'ok'
      AND a.action IN ('user.create', 'user.enable', 'user.disable', 'project.create', 'member.add', 'member.remove',
                       'deploy_credential.create', 'deploy_credential.revoke', 'session.revoke', 'credential.reset',
                       'credential.change', 'link.issue', 'dek.rotate', 'dek.destroy')
    ORDER BY a.at, a.id;
   SQL
   ```

3. **비활성화, 멤버 제외, 배포 자격 증명 폐기를 다시 한다.** 새어 나가서 바꾼 비밀번호나 OTP도 다시 초기화한다. 새로 들어온 사람과 새 자격 증명은 다시 만든다. 파기했던 키는 4와 재암호화가 끝난 뒤 다시 파기한다.

   쓰지 않은 채 되살아난 링크도 다시 막는다. 아래에 나오는 사람마다 같은 초대나 초기화를 한 번 더 하면 옛 링크가 무효가 된다. 필요하면 응답의 새 링크를 준다. 비활성화할 사람이면 비활성화로 끝난다. 잠금 해제 링크는 나오지 않는다. 한 시간(`UNLOCK_LINK_TTL_MIN`)이면 끝나고, 열려도 잠금만 풀린다.

   ```sh
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
   SELECT u.email, l.purpose, l.expires_at FROM account_links l JOIN users u ON u.id = l.user_id
    WHERE l.used_at IS NULL AND l.invalidated_at IS NULL AND l.expires_at > now() AND l.purpose <> 'unlock' AND u.disabled_at IS NULL;
   SQL
   ```

4. **사라진 키가 있는 프로젝트마다 키를 교체한다. 활성 버전이, 지금까지 쓰인 가장 높은 버전(2에서 적은 옛 데이터베이스의 값)을 넘을 때까지 되풀이한다.** 서버는 백업에 있는 버전에 이어 번호를 매기므로, 사라진 버전과 같은 번호의 다른 키가 생긴다. 3에서 생긴 버전도 그렇다. 활성 버전의 번호가 사라진 버전과 같으면 재암호화는 그 파일을 이미 새 키로 된 것으로 보고 건너뛰고, 다 끝났다고 알린다. 2에서 두 값이 같았던 프로젝트는 교체하지 않아도 된다.

   ```sh
   api -X POST "$KEYS/admin/projects/<프로젝트 ID>/keys/rotate"
   ```

   옛 데이터베이스가 읽히지 않으면 가장 높은 버전을 클론의 파일 머리말에서 찾는다. `git fetch --all`을 한 클론에서 돌리면 모든 브랜치와 이력의 `버전: 파일 수`가 나온다. push하지 않은 커밋도 있으므로 멤버마다 자기 클론에서 돌린다. 커밋하지 않은 파일은 세지 않는다. 확실하지 않으면 몇 번 더 교체한다. 번호를 건너뛰어도 해가 없다.

   ```sh
   git rev-list --objects --all | awk '{ print $1 }' | git cat-file --batch | perl -e '
     binmode STDIN;
     while (<STDIN>) {
       my $size = (split)[2];
       read STDIN, my $data, $size + 1;
       $n{unpack "N", substr $data, 21, 4}++ if $size >= 53 && substr($data, 0, 5) eq "SCHR\x01";
     }
     print "$_: $n{$_}\n" for sort { $a <=> $b } keys %n;'
   ```

5. **프록시를 다시 연다. 옛 서버를 멈춘 지 액세스 토큰의 수명이 지난 뒤여야 한다.** 기본은 15분이고, `.env`의 `ACCESS_TOKEN_TTL_SEC`을 늘렸으면 그만큼이다. 백업 뒤에 나간 액세스 토큰은 1에서 끊기지 않을 수 있다. 세션 세대도 백업한 때로 돌아가서, 폐기로 올린 값이 그 토큰의 값과 같아질 수 있기 때문이다. 만료되면 끝난다.

   열기 전에 6.1의 표시를 지운다. 이제부터 복원한 데이터베이스에도 새 키가 생기므로, 6.1의 지우는 명령이 더는 지우지 못하게 한다. 새 기계면 하지 않아도 된다.

   ```sh
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -v db="$POSTGRES_DB"' <<'SQL'
   COMMENT ON DATABASE :"db" IS NULL;
   SQL
   ```

6. **프로젝트마다 한 번 재암호화한다**([`offboarding.md`](offboarding.md) "남은 개발자의 재암호화"). 사라진 버전으로 저장된 파일은 열리지 않고, 편집기는 손상됐거나 변조된 파일로 알린다. 그런 파일이 남아 있으면 재암호화가 끝나지 않는다. 편집을 끝낸 클론에서 찾는다. 이름은 암호화된 것이라 편집기가 보여 준 이름과 다르다.

   ```sh
   git ls-files -z -co | perl -0ne '
     chomp;
     open my $f, "<:raw", $_ or next;
     read $f, my $d, 25;
     print unpack("N", substr $d, 21, 4), " $_\n" if length $d == 25 && substr($d, 0, 5) eq "SCHR\x01";' |
     awk '$1 > <백업한 값> && $1 <= <옛 데이터베이스의 값>'
   ```

   `버전 경로`로 나온 파일마다, 백업에 있는 버전으로 저장된 마지막 커밋의 것으로 되돌린다. `git log -- <경로>`에서 커밋을 찾고 `git checkout <커밋> -- <경로>`를 한다. 위 명령에 그 파일이 또 나오면 더 앞의 커밋으로 한다. 그런 커밋이 없는 파일은 백업 뒤에 만든 것이라 `git rm`으로 지운다. 아직 git에 넣지 않은 파일도 나온다. 재암호화는 그런 파일도 읽기 때문이다. `rm`으로 지운다. 사라진 버전이 쓰인 곳이 마지막의 재암호화 커밋 하나뿐이면 `git checkout <그 앞 커밋> -- .`로 한꺼번에 되돌려도 되고, 잃는 내용이 없다. 되돌린 뒤 위 명령에 아무것도 나오지 않으면 커밋하고 다시 재암호화한다. 사라진 버전으로 고친 내용은 되찾을 수 없다.

   위 명령도 재암호화도 지금 체크아웃한 파일만 본다. 재암호화가 끝났다고 나와도 다른 브랜치에는 사라진 버전의 파일이 남아 있을 수 있다. 쓰는 브랜치마다 체크아웃해 이 단계를 되풀이한다.

7. **백업을 새로 한다.** 쓰는 브랜치마다 6까지 끝났으면 옛 데이터베이스를 지운다. 여기에도 키와 감사 기록이 있기 때문이다. 지우면 사라진 버전의 키와 백업 뒤의 감사 기록은 어디에도 남지 않는다. 더 두어야 하면 5장의 명령에서 `"$POSTGRES_DB"`를 옛 데이터베이스의 이름으로 바꿔 먼저 백업하고, 다른 백업과 똑같이 지킨다.

   ```sh
   docker compose exec -T -e OLD="${OLD:?}" postgres sh -c 'dropdb -U "$POSTGRES_USER" "$OLD" && psql -U "$POSTGRES_USER" -l'
   ```

   목록에 `before_restore_`로 시작하는 것이 더 있으면 앞선 복원에서 남은 것이다. 그 복원도 끝났으면 같은 방법으로 지운다. `_new`로 끝나는 것은 6.1의 명령이 중간에 멈춰 남은 빈 것이므로 바로 지운다.

그 밖에 되돌아오지 않는 것:

- 백업 뒤에 만든 프로젝트의 저장소는 파일도 이름도 열 수 없다.
- 사라진 버전으로 봉인한 앱(`.sbx`)은 뜨지 않는다. 다시 봉인해 배포한다. 백업 뒤에 만든 배포 자격 증명을 쓰던 앱은 `DEPLOY_CREDENTIAL_INVALID`로 멈춘다.
- 각 PC의 임시본과 무시 파일 보관본도 사라진 버전으로 봉인된 것은 열 수 없다.

## 7. 올리기와 되돌리기

올리기 전에 백업한다. 마이그레이션은 서버가 뜰 때 스스로 적용하고, 거꾸로 되돌리는 것은 없다.

```sh
git fetch --tags
git diff <지금 태그> <새 태그> -- .env.example docker-compose.yml
git checkout <새 태그>
docker compose build --pull
docker compose pull
docker compose up -d
curl http://127.0.0.1:8080/healthz
docker compose logs server
```

**`git diff`에 나온 것을 먼저 본다.** 새로 생긴 변수나 바뀐 기본값이 있으면 `.env`를 고친 뒤에 띄운다. `postgres` 이미지의 주 판(`postgres:17`의 17)이나 데이터 볼륨의 줄이 바뀌었으면 그대로 띄우지 않는다. 빈 데이터베이스가 새로 만들어질 수 있다. 그 릴리스의 노트에 적힌 옮기는 방법을 따른다.

`--pull`과 `pull`은 Node와 PostgreSQL 이미지의 보안 수정까지 받는다. 올릴 릴리스가 없어도 가끔 그 세 줄을 돌린다([`image-updates.md`](image-updates.md) "서버와 데이터베이스 이미지 (운영자)").

컨테이너를 바꾸는 몇 초 동안 서버가 답하지 않는다. `curl`이 실패하면 조금 뒤에 다시 한다. 270초를 넘기면 열려 있던 편집은 잠기고(내용은 임시본으로 남는다) `sbuild run`으로 돌던 앱은 멈춘다. `docker-compose.yml`을 직접 고쳤으면 `git checkout`이 거부할 수 있다. 고친 것을 `docker-compose.override.yml`로 옮긴다(4장).

되돌릴 때는 옛 서버가 모르는 마이그레이션이 데이터베이스에 적용됐는지 먼저 본다. 새 서버가 뜨지 못하고 죽었으면 적용되지 않았을 수 있고, 그러면 복원하지 않아도 된다.

```sh
TAG=<옛 태그>
names=$(docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT name FROM schema_migrations ORDER BY name"')
for f in $names; do git cat-file -e "$TAG:packages/server/src/db/migrations/$f" && echo "있음 $f" || echo "없음 $f"; done
```

한 줄도 나오지 않으면 데이터베이스를 읽지 못한 것이므로 까닭부터 푼다. 모두 `없음`이면 태그의 이름이 틀린 것이다(`git tag`로 본다).

- **모두 `있음`이면** `git checkout <옛 태그>`와 `docker compose up -d --build`로 끝난다. v0.2.11과 이 문서의 릴리스 사이가 그렇다. 옛 태그에는 이 문서가 없을 수 있으므로 저장소 밖에 복사해 두고, v0.2.11에는 셸의 `reset-admin`과 `unlock`이 없다는 것을 알고 되돌린다.
- **`없음`이 있으면** 올리기 전의 백업을 6장대로 복원한다. 6.1의 순서대로 서버를 멈춘 다음 **복원하기 전에** `git checkout <옛 태그>`를 하고, 4에서 `--build`로 옛 서버를 띄운다. 새 서버를 한 번이라도 띄우면 복원한 데이터베이스에 새 마이그레이션이 다시 적용된다. 옛 서버는 그것을 알아채지 못하고 그대로 뜨므로, 떴다고 맞는 것이 아니다. 올린 뒤에 새로 생긴 키로 저장한 내용은 열 수 없게 되므로, 고친 새 릴리스로 앞으로 가는 길이 있으면 그쪽이 낫다.
- 비밀번호 해시를 더 강한 값으로 만들기 시작한 릴리스에서 되돌릴 때는, 그 해시를 읽을 수 있는 릴리스까지만 되돌린다. 어느 릴리스가 읽는지는 [`docs/server.md`](../server.md) "인증"에 있다.
