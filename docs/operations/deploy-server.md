# 서버 배포·백업·복원 운영 안내

`docker-compose.yml`로 한 기계에 PostgreSQL과 서버를 띄우고 지키는 절차다. 환경 변수는 [`.env.example`](../../.env.example), HTTP 계약과 기동 실패의 원인은 [`docs/server.md`](../server.md)가 기준이다. 계정을 되찾는 일은 [`account-recovery.md`](account-recovery.md), 사람이 떠날 때는 [`offboarding.md`](offboarding.md)를 본다.

명령은 Linux 셸(bash) 기준이고, 저장소의 최상위 폴더에서 돌린다. `keys.example.com`, `admin@example.com`은 자기 것으로 바꾼다. 백업과 복원, 올리기와 되돌리기, 프록시 설정은 2026-12-28에 시험용 스택에서 실제로 돌려 확인했다([M16 설계](../superpowers/specs/2026-12-27-m16-server-hardening-design.md) 12장).

## 1. 비밀과 설정

Docker(Compose 포함)와 git이 있어야 한다.

```sh
git clone https://github.com/xzawed/SchrodingerBuild.git && cd SchrodingerBuild
git checkout <릴리스 태그>
cp .env.example .env && chmod 600 .env
mkdir -p -m 700 secrets && openssl rand -base64 32 > secrets/root_key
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

**루트 키는 지금 백업한다.** `secrets/root_key`의 내용과 `ROOT_KEY_ID`를 함께, 이 기계와 데이터베이스 백업이 아닌 곳에 둔다. 데이터베이스와 루트 키를 둘 다 가진 사람은 모든 소스의 키를 풀 수 있고, 둘 중 하나를 잃으면 아무도 풀 수 없다.

## 2. 처음 띄우기

```sh
docker compose up -d --build
curl http://127.0.0.1:8080/healthz
docker compose logs server
```

- `{"ok":true}`가 나오면 떴다. 나오지 않으면 `docker compose ps -a`와 로그를 보고 [`docs/server.md`](../server.md) "기동이 실패할 때"에서 찾는다. 떴어도 로그의 경고는 읽는다.
- 첫 관리자를 셸에서 만든다([`account-recovery.md`](account-recovery.md) "첫 관리자").
- 3장의 프록시를 세운 뒤 로그인하고, 관리자를 한 명 더 초대한다.
- 프로젝트와 멤버: `POST /admin/projects` `{name}`, `POST /admin/users` `{email, role}`, `POST /admin/projects/:id/members` `{userId}`.
- 첫 프로젝트를 만들었으면 5장의 백업을 한 번 하고, 예약해 둔다.

관리자 API에 쓸 액세스 토큰은 이렇게 받는다. 15분(`ACCESS_TOKEN_TTL_SEC`) 동안 쓴다. 비밀번호에 `"`나 `\`가 있으면 앞에 `\`를 붙여 넣는다.

```sh
KEYS=https://keys.example.com
read -rsp '비밀번호: ' PW; echo; read -rp 'OTP: ' OTP
ACCESS=$(printf '{"email":"admin@example.com","password":"%s","totp":"%s"}' "$PW" "$OTP" |
  curl -sS "$KEYS/auth/login" -H 'content-type: application/json' --data-binary @- |
  sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p'); unset PW OTP
curl -sS "$KEYS/me" -H "authorization: Bearer $ACCESS"
```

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
    # 링크의 토큰이 프록시의 로그에 남지 않게 한다.
    location /links/ {
        access_log off;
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
| 키 파기 | 파기한 키가 되살아난다 |

서버를 멈추지 않고 한다.

```sh
mkdir -p -m 700 ../sbuild-backup
F=../sbuild-backup/sbuild-$(date -u +%Y%m%dT%H%M%SZ).dump
docker compose exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$F"
docker compose exec -T postgres pg_restore --list < "$F" | grep -c 'TABLE DATA'
```

마지막 줄은 파일의 목록이 읽히는지 본다. 표의 수(이 릴리스는 13)가 나와야 한다. 파일을 다른 기계로 옮긴다.

- 백업에는 이메일, 비밀번호 해시, 감싼 키, 감사 기록이 있다. 데이터베이스와 똑같이 지키고, **루트 키와 같은 곳에 두지 않는다.** `.env`에도 비밀이 있으므로 따로 지킨다.
- **옛 루트 키는 그 키로 봉인된 백업이 남아 있는 동안 버리지 않는다.** 루트 키를 바꾼 뒤에도 그 전의 백업은 옛 키로만 열린다. 백업마다 그때의 `ROOT_KEY_ID`를 적어 둔다.
- 키를 파기해도 그 전의 백업에는 남아 있다. 파기한 키를 정말 없애려면 그 백업들도 지운다.
- `docker compose down -v`는 데이터베이스까지 지운다. 멈출 때는 `-v` 없이 쓴다.
- 가끔 다른 기계에서 6장대로 복원해 본다.

Windows PowerShell 5.1의 `>`와 `<`는 이 파일을 망가뜨리거나 받지 않는다. 컨테이너 안에 쓰고 옮긴다(`sbuild`는 `POSTGRES_USER`와 `POSTGRES_DB`의 기본값이다).

```powershell
docker compose exec -T postgres pg_dump -Fc -U sbuild -f /tmp/sbuild.dump sbuild
docker compose cp postgres:/tmp/sbuild.dump ..\sbuild-backup\sbuild.dump
docker compose exec -T postgres rm /tmp/sbuild.dump
```

## 6. 복원

복원하면 모든 것이 백업한 때로 돌아간다. 데이터를 되찾는 것으로 끝나지 않고, 그 뒤에 끊은 접근을 다시 끊어야 한다. 그동안 편집은 잠기고 `sbuild run`으로 돌던 앱은 멈추므로(7장) 먼저 알린다.

| 무엇 | 복원한 뒤 |
|---|---|
| 비활성화한 계정, 제외한 멤버, 폐기한 배포 자격 증명 | 다시 쓸 수 있다 |
| 끊은 세션 | 만료되지 않았으면 다시 쓸 수 있다 |
| 바꾼 비밀번호와 OTP | 옛것이 다시 맞는다 |
| 새 키 버전, 새 프로젝트, 새 사용자, 새 자격 증명 | 없다 |
| 파기한 키 버전 | 되살아난다 |
| 감사 기록 | 백업 뒤의 행이 없다 |

### 6.1 데이터베이스 되돌리기

1. **서버를 멈추고 프록시를 닫는다.** nginx면 `location` 앞에 `allow <관리자의 주소>;`와 `deny all;`을 넣고 다시 읽힌다. 6.2를 마칠 때까지 관리자만 들어온다. 멈춘 시각을 적어 둔다.

   ```sh
   docker compose stop server
   ```

2. **빈 데이터베이스를 준비한다.** 서버를 빈 데이터베이스에 먼저 띄우면 안 된다. 서버가 표와 새 마스터 키를 만들어서 복원이 실패한다.

   새 기계면 1장대로 `.env`를 만들고 `secrets/root_key`에 **백업한 때의 루트 키**를 넣은 뒤, PostgreSQL만 띄운다.

   ```sh
   docker compose up -d --wait postgres
   ```

   쓰던 기계면 지금의 데이터베이스를 다른 이름으로 남긴다. 무엇을 다시 해야 하는지 여기서 읽는다.

   ```sh
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -c "ALTER DATABASE \"$POSTGRES_DB\" RENAME TO before_restore" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
   ```

3. **복원한다.** 한 트랜잭션이라 실패하면 아무것도 들어가지 않는다. `already exists`로 실패하면 데이터베이스가 비어 있지 않은 것이다.

   ```sh
   F=<백업 파일>
   docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --single-transaction --exit-on-error' < "$F"
   ```

   PowerShell에서는 파일을 `docker compose cp`로 `postgres:/tmp/sbuild.dump`에 옮기고 `docker compose exec -T postgres pg_restore -U sbuild -d sbuild --single-transaction --exit-on-error /tmp/sbuild.dump`를 돌린 뒤 지운다.

4. **서버를 띄운다.** `docker compose up -d server` 뒤에 `/healthz`를 본다. `RootKeyMismatchError: ... unknown root key <id>`로 멈추면 백업한 뒤에 루트 키를 바꾼 것이다. 메시지의 id를 가진 옛 키를 이전 키로 넣고 다시 감싼다([`.env.example`](../../.env.example) "Root key rotation").

### 6.2 끊었던 접근을 다시 끊기

비밀번호와 OTP는 백업한 때의 것이다. 관리자가 그것으로 들어가지 못하면 셸의 `reset-admin`을 쓴다([`account-recovery.md`](account-recovery.md) "들어갈 수 있는 관리자가 없을 때"). 액세스 토큰은 2장대로 받는다.

1. **모든 세션을 폐기한다.** 자기 것은 마지막이다. 그 순간 이 토큰도 끝나므로 다시 로그인한다.

   ```sh
   ids=$(docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' <<'SQL'
   SELECT id FROM users ORDER BY email = 'admin@example.com', id;
   SQL
   )
   for id in $ids; do
     curl -sS -X POST "$KEYS/admin/users/$id/sessions/revoke" -H "authorization: Bearer $ACCESS"; echo
   done
   ```

2. **백업 뒤에 한 일을 찾는다.** 옛 데이터베이스가 읽히면 감사 기록에 있다. 시각은 `docker compose exec -T postgres pg_restore --list < "$F"`의 `Archive created at`이다. 옛 데이터베이스가 없으면 적어 둔 기록과 관리자들의 기억으로 한다.

   ```sh
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d before_restore' <<'SQL'
   SELECT at, action, project_id, detail FROM audit_log
    WHERE at > '<백업한 시각> UTC' AND result = 'ok'
      AND action IN ('user.create', 'user.enable', 'user.disable', 'project.create', 'member.add', 'member.remove',
                     'deploy_credential.create', 'deploy_credential.revoke', 'session.revoke', 'credential.reset',
                     'credential.change', 'dek.rotate', 'dek.destroy')
    ORDER BY audit_log.at, id;
   SQL
   ```

3. **비활성화, 멤버 제외, 배포 자격 증명 폐기를 다시 한다.** 새어 나가서 바꾼 비밀번호나 OTP도 다시 초기화한다. 새로 들어온 사람과 새 자격 증명은 다시 만든다. 파기했던 키는 4와 재암호화가 끝난 뒤 다시 파기한다.

4. **프로젝트마다 키를 교체한다. 활성 버전이, 지금까지 쓰인 가장 높은 버전을 넘을 때까지 되풀이한다.** 서버는 백업에 있는 버전에 이어 번호를 매기므로, 사라진 버전과 같은 번호의 다른 키가 생긴다. 활성 버전의 번호가 사라진 버전과 같으면 재암호화는 그 파일을 이미 새 키로 된 것으로 보고 건너뛴다.

   ```sh
   curl -sS -X POST "$KEYS/admin/projects/<프로젝트 ID>/keys/rotate" -H "authorization: Bearer $ACCESS"
   ```

   가장 높은 버전은 옛 데이터베이스가 읽히면 거기서 읽는다. 그 값이 복원한 데이터베이스와 같은 프로젝트는 사라진 키가 없으므로 교체하지 않아도 된다.

   ```sh
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d before_restore' <<'SQL'
   SELECT p.id, p.name, max(k.version) FROM projects p JOIN data_keys k ON k.project_id = p.id GROUP BY p.id, p.name;
   SQL
   ```

   없으면 클론의 파일 머리말에서 찾는다. `git fetch --all`을 한 클론에서 돌리면 모든 브랜치와 이력의 `버전: 파일 수`가 나온다. push하지 않은 커밋도 있으므로 멤버마다 자기 클론에서 돌린다. 커밋하지 않은 파일은 세지 않는다. 확실하지 않으면 몇 번 더 교체한다. 번호를 건너뛰어도 해가 없다.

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

5. **프록시를 다시 연다. 옛 서버를 멈춘 지 15분(`ACCESS_TOKEN_TTL_SEC`)이 지난 뒤여야 한다.** 백업 뒤에 나간 액세스 토큰은 1에서 끊기지 않을 수 있다. 세션 세대도 백업한 때로 돌아가서, 폐기로 올린 값이 그 토큰의 값과 같아질 수 있기 때문이다. 만료되면 끝난다.

6. **프로젝트마다 한 번 재암호화한다**([`offboarding.md`](offboarding.md) "남은 개발자의 재암호화"). 사라진 버전으로 저장된 파일은 열리지 않고, 편집기는 손상됐거나 변조된 파일로 알린다. 그런 파일이 남아 있으면 재암호화가 끝나지 않는다. Git에서 백업에 있는 버전으로 저장된 마지막 커밋의 파일로 되돌린 뒤 다시 한다. 재암호화만 한 커밋이면 잃는 내용이 없고, 그 뒤에 고친 내용은 되찾을 수 없다.

7. **백업을 새로 한다.** 다 끝났으면 옛 데이터베이스를 지운다. 여기에도 키와 감사 기록이 있다.

   ```sh
   docker compose exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" before_restore'
   ```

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
docker compose up -d --build
curl http://127.0.0.1:8080/healthz
docker compose logs server
```

컨테이너를 바꾸는 몇 초 동안 서버가 답하지 않는다. 270초를 넘기면 열려 있던 편집은 잠기고(내용은 임시본으로 남는다) `sbuild run`으로 돌던 앱은 멈춘다. `docker-compose.yml`을 직접 고쳤으면 `git checkout`이 거부할 수 있다. 고친 것을 `docker-compose.override.yml`로 옮긴다(4장).

되돌릴 때는 두 버전 사이에 마이그레이션이 생겼는지 먼저 본다.

```sh
git diff --stat <옛 태그> <지금 태그> -- packages/server/src/db/migrations
```

- **아무것도 나오지 않으면** `git checkout <옛 태그>`와 `docker compose up -d --build`로 끝난다. v0.2.11과 이 문서의 릴리스 사이가 그렇다.
- **파일이 나오면** 올리기 전의 백업을 6장대로 복원한다. 옛 서버는 새 마이그레이션이 적용된 것을 알아채지 못하고 그대로 뜬다. 떴다고 맞는 것이 아니다.
- 비밀번호 해시를 더 강한 값으로 만들기 시작한 릴리스에서 되돌릴 때는, 그 해시를 읽을 수 있는 릴리스까지만 되돌린다. 어느 릴리스가 읽는지는 [`docs/server.md`](../server.md) "인증"에 있다.
