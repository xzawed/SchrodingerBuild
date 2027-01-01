# 서버에서 봉인 파일 실행하기

사람의 로그인 없이 봉인 파일(`.sbx`)을 systemd 서비스로 돌리는 절차다. 무인 실행은 Linux 서버만 지원한다. 요청·응답 필드는 [`docs/server.md`](../server.md) "배포 자격 증명", 명령의 선택지와 종료 코드는 [`docs/cli.md`](../cli.md) "배포 자격 증명으로 실행"이 기준이다. 근거는 [M14 설계](../superpowers/specs/2026-12-26-m14-deploy-credentials-design.md)와 [스파이크 보고서](../superpowers/reports/2026-12-26-m14-spikes.md)다.

## 배포 자격 증명이란

- 프로젝트 하나의 **결과물 키**만 받을 수 있는 기계용 비밀이다. 소스를 여는 데이터 키와 이름 키는 받지 못한다.
- 그 프로젝트의 봉인 파일은 모두 열 수 있다. Python처럼 결과물이 곧 소스인 언어에서는 결과물에 넣은 소스도 읽힌다.
- 결과물 키는 봉인할 때도 쓰는 키다. 그래서 자격 증명이나 결과물 키를 가진 사람은 열리는 봉인 파일을 만들 수도 있고, `sbuild run`은 그것을 우리가 빌드한 것과 구별하지 못한다. **봉인 파일을 두는 곳과 서버까지 옮기는 길은 빌드하거나 배포하는 사람만 쓸 수 있게 한다.** 빌드 출력 폴더, 파일을 두는 저장소, 서버의 `/srv/app`이 그렇다.
- 기본 90일, 최대 365일이고 늘릴 수 없다. 서버마다 따로 만들고 기간을 짧게 한다.

## 1. 자격 증명 만들기 (관리자)

```sh
curl -sS -X POST https://keys.example.com/admin/projects/<프로젝트 ID>/deploy-credentials \
  -H "authorization: Bearer $ACCESS" \
  -H 'content-type: application/json' \
  -d '{"label":"web-1","expiresInDays":90}'
```

- 응답의 `secret`(`sbdc_…`)은 **이때 한 번만** 보인다. 화면과 터미널의 스크롤 기록에 남으므로, 옮긴 뒤 그 창을 닫는다. 메신저나 메일로 보내지 말고 바로 서버에 넣는다. 잃어버렸으면 그 자격 증명을 폐기하고 새로 만든다.
- `label`은 감사 기록에 남는다. 서버를 알아볼 이름을 쓰고, 비밀이나 이메일은 쓰지 않는다.
- 한 프로젝트에 살아 있는 것은 20개까지다.
- **만든 관리자를 비활성화하면 그 사람이 만든 자격 증명도 모두 폐기되고, 그것으로 돌던 앱이 멈춘다.** 떠나기 전의 순서는 [`offboarding.md`](offboarding.md)에 있다.

## 2. 서버 준비

Node, Docker, `sbuild` CLI를 설치한다([`docs/cli.md`](../cli.md) "설치"). 앱마다 전용 계정을 둔다.

```sh
sudo useradd --system --create-home sbuild
sudo usermod -aG docker sbuild
sudo install -d -m 0755 /srv/app
sudo install -m 0644 <받은 파일>.sbx /srv/app/app.sbx
```

`docker` 그룹에 든 계정은 **그 기계의 root와 같은 힘**을 가진다. root나 그 그룹에 든 사람은 비밀과 실행 중인 평문을 볼 수 있다. 가능하면 이 일만 하는 서버를 쓴다.

첫 시작은 이미지 둘을 만든다. 도우미 이미지의 베이스(`node`)와 실행 Dockerfile의 베이스를 받으므로, 이 서버가 그 레지스트리에 닿아야 한다. 그 뒤에는 CLI를 올렸거나 다른 tarball로 다시 설치했거나, 실행 Dockerfile이 바뀐 봉인 파일을 넣었을 때만 다시 닿으면 된다. 닿지 못하는 서버에는 다른 PC에서 만든 이미지를 옮긴다([`offline-mirror.md`](offline-mirror.md) "`sbuild build`·`test`·`run`의 이미지").

비밀은 root만 읽는 파일로 넣는다(bash). 먼저 폴더를 만든다.

```sh
sudo install -d -m 0700 /etc/sbuild
```

그다음 이 한 줄만 붙여 넣어 실행하고, 커서가 멈추면 비밀을 붙여 넣고 Enter를 누른다. `read -rs`는 비밀을 화면에 보이지 않는다.

```sh
(read -rs SECRET && printf '%s\n' "$SECRET" | sudo install -m 0600 /dev/stdin /etc/sbuild/app.credential)
```

- 바깥의 괄호를 빼지 않는다. 도중에 Ctrl+C로 멈춰도 비밀이 그 셸의 변수에 남지 않게 한다.
- 줄을 나누거나 다른 명령과 함께 붙여 넣지 않는다. `read`가 뒤따르는 줄을 비밀로 읽고, 그 뒤에 붙인 진짜 비밀은 명령으로 실행돼 셸 기록에 남는다.
- 비밀을 명령 인자로 쓰지 않는다. 셸 기록과 프로세스 목록에 남는다.

봉인 파일과 같은 폴더에는 두지 않는다. 도우미 컨테이너가 봉인 파일의 폴더를 붙인다.

## 3. systemd 유닛

`/etc/systemd/system/app.service`:

```ini
[Unit]
Description=app (sbuild)
Wants=network-online.target
After=network-online.target docker.service
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/local/bin/sbuild run /srv/app/app.sbx --server https://keys.example.com --credential-file ${CREDENTIALS_DIRECTORY}/sbuild
User=sbuild
LoadCredential=sbuild:/etc/sbuild/app.credential
Restart=on-failure
RestartSec=30
RestartPreventExitStatus=2 3
SuccessExitStatus=130
KillMode=mixed
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now app
journalctl -u app -f
```

`ExecStart=`의 `sbuild`는 `command -v sbuild`가 알려 주는 절대 경로로 쓴다. Node가 systemd의 기본 `PATH` 밖(nvm 등)에 있으면 찾지 못한다. 포트, 환경 변수, 데이터 볼륨은 `docs/cli.md`의 선택지로 준다. 앱의 비밀은 아래 "앱에 비밀 넘기기"대로 준다.

| 줄 | 까닭 |
|---|---|
| `After=… docker.service` | 부팅할 때 Docker 뒤에 띄운다. `Requires=`는 쓰지 않는다. Docker를 멈추면 이 유닛까지 함께 멈추기 때문이다 |
| `StartLimitIntervalSec=0` | 시작 횟수 제한을 끈다. 키 서버가 오래 끊겨도 30초마다 다시 해 본다 |
| `${CREDENTIALS_DIRECTORY}/sbuild` | systemd가 이 서비스에만 주는 파일이다. `%d/sbuild`로 쓰면 systemd 249에서 유닛이 시작되지 않는다 |
| `Restart=on-failure`, `RestartSec=30` | 앱이 죽거나 서버에 닿지 못하면(종료 1, 4) 30초 뒤 다시 띄운다 |
| `RestartPreventExitStatus=2 3` | 설정이 틀렸거나(2) 자격 증명이 끝났으면(3) 다시 해도 같으므로 멈춰 둔다 |
| `SuccessExitStatus=130` | `systemctl stop`으로 멈춘 것을 실패로 적지 않는다. **143은 넣지 않는다.** 넣어도 자격 증명 실행에는 쓰이지 않고, 로그인으로 돌리는 유닛에 옮겨 쓰면 Docker가 다시 시작할 때 앱이 돌아오지 않는다 |
| `KillMode=mixed` | SIGTERM을 CLI에만 보내 CLI가 순서대로 정리하게 한다. `process`는 쓰지 않는다 |
| `TimeoutStopSec=60` | 정리할 시간이다. 넘으면 systemd가 강제로 끝낸다 |

### 비밀을 암호화해 두기 (systemd 250 이상, 선택)

위의 서비스가 뜬 것을 본 다음에 바꾼다. `systemctl --version`으로 판을 먼저 본다. systemd 249(Ubuntu 22.04)는 `LoadCredentialEncrypted=`를 모르는 줄로 보고 무시하므로, 자격 증명이 없어 서비스가 뜨지 않는다.

1. 암호화한 파일을 만든다: `sudo systemd-creds encrypt --name=sbuild /etc/sbuild/app.credential /etc/sbuild/app.credential.enc`
2. 유닛의 `LoadCredential=` 줄을 `LoadCredentialEncrypted=sbuild:/etc/sbuild/app.credential.enc`로 **바꾼다.** 옛 줄을 남기면 4 뒤에 서비스가 뜨지 않는다.
3. `sudo systemctl daemon-reload && sudo systemctl restart app`을 하고 앱이 뜬 것을 본다.
4. 평문 파일을 지운다: `sudo shred -u /etc/sbuild/app.credential`

- TPM이 없으면 암호화 키(`/var/lib/systemd/credential.secret`)가 같은 디스크에 있다. 디스크를 통째로 가져간 사람은 풀 수 있다.
- `shred`는 SSD나 스냅샷이 있는 디스크에서 옛 내용을 확실히 지우지 못한다.

### 앱에 비밀 넘기기

DB 비밀번호 같은 앱의 비밀은 `-e`가 아니라 `--env-file`로 준다. `ExecStart=`에 쓴 `-e` 값은 유닛 파일, `systemctl status`, 프로세스 목록에 보이고, 프로세스 목록은 기본 설정의 Linux에서 그 기계의 모든 계정이 읽는다.

1. `키=값` 줄로 된 파일을 root만 읽게 둔다. `sudo install -m 0600 /dev/null /etc/sbuild/app.env`로 빈 파일을 만들고 `sudoedit /etc/sbuild/app.env`로 채운다.
2. `[Service]`에 `LoadCredential=app.env:/etc/sbuild/app.env`를 더하고, `ExecStart=`에 `--env-file ${CREDENTIALS_DIRECTORY}/app.env`를 더한다.
3. `sudo systemctl daemon-reload && sudo systemctl restart app`을 한다. CLI는 이 파일을 시작할 때만 읽는다.

CLI는 이 값을 docker 명령의 인자에 넣지 않는다. 줄이 64 KiB를 넘는 값처럼 예외인 것은 [`docs/cli.md`](../cli.md) "앱에 비밀 넘기기"에 있다. root와 `docker` 그룹에 든 계정은 앱이 도는 동안 `docker inspect`로 본다.

### 앱의 출력은 저널에 남는다

앱이 화면에 쓰는 것은 systemd의 저널로 가고, 저널이 디스크에 저장되면 그 서버에 남는다. 스택 추적에 소스 일부가 섞일 수 있다. 받아들인 위치다([`plaintext-locations.md`](plaintext-locations.md)). 원하지 않으면 `[Service]`에 다음을 넣는다.

```ini
StandardOutput=null
StandardError=null
```

이때는 CLI의 알림(만료 예고, 멈춘 까닭)도 사라진다. 멈춘 까닭은 `systemctl status app`의 종료 코드로만 안다.

### 무엇이 돌고 있는지 본다

CLI는 시작할 때마다 봉인 파일을 만든 때, 소스의 커밋, 커밋하지 않은 변경이 있었는지, 키 판을 저널에 한 줄로 남긴다(`journalctl -u app | grep '봉인 파일 정보'`). 새 봉인 파일을 넣고 다시 시작한 뒤 이 줄로 바뀌었는지 확인한다. 값의 뜻과 한계는 [`docs/cli.md`](../cli.md)의 `sbuild run`에 있다.

키를 교체한 뒤에는 `이 봉인 파일의 키 판은 교체된 옛 판입니다`가 함께 남는다. 앱은 계속 뜬다. 그 키 판을 파기하기 전에 다시 빌드해 바꿔 넣는다. 파기하면 시작하지 못한다.

## 멈췄을 때

`systemctl status app`이 보여 주는 종료 코드로 가린다.

| 코드 | 뜻 | 할 일 |
|---|---|---|
| 0 | 앱이 스스로 정상 종료 | 다시 시작하지 않는다. 계속 돌아야 하는 앱이면 앱을 본다 |
| 1 | 앱이 죽었거나 Docker 실패, 그 밖의 실패 | 30초 뒤 다시 시작한다. 되풀이되면 저널에서 앱의 원래 종료 코드를 본다 |
| 2 | 명령줄, 서버 주소, 봉인 파일, 자격 증명 파일이 틀림. 봉인 파일이 없거나 링크이거나 읽을 수 없는 것도 여기다(아래). 다른 프로젝트의 자격 증명이거나, 봉인한 키 판이 파기됨. 실행 이미지가 선언한 볼륨을 붙이지 않음(아래) | 고친 뒤 `systemctl start app`. 키 판이 파기됐으면 다시 빌드한다 |
| 3 | 자격 증명이 폐기·만료됐거나 서버가 모름 | 새로 만들어 넣고 `systemctl start app` |
| 4 | 키 서버에 닿지 못했거나, 서버가 5xx나 429(요청 한도)로 답함 | 30초마다 다시 해 본다. 키 서버와 그 로그를 본다. 429면 아래 요청 한도를 본다 |

- **2로 멈추고 저널에 `봉인 파일이 없습니다`, `봉인 파일이 일반 파일이 아닙니다`, `봉인 파일을 열 수 없습니다`가 있으면** `ExecStart`의 경로를 본다. 심볼릭 링크는 받지 않으므로 파일 자체를 그 자리에 둔다. 서비스 계정(`User=`)이 그 파일을 읽고 위 폴더들을 지나갈 수 있어야 한다.
- **CLI를 새 판으로 올린 뒤 2로 멈추고 저널에 `환경 이미지가 선언한 볼륨(VOLUME)`이 있으면** 실행 이미지가 선언한 볼륨을 컨테이너가 붙이지 않는 것이다. `ExecStart`에 `-v <볼륨>:<경로>`를 더하거나, 대상의 `run.writable`에 그 경로를 더해 다시 빌드한다. 경로를 보는 법은 `docs/cli.md` "빌드·실행 컨테이너의 규칙"에 있다.
- **키 서버가 4분 30초 넘게 끊기면 도는 앱도 모두 멈춘다.** 서버가 돌아오면 스스로 다시 뜬다(잰 값: 서버를 멈춘 뒤 263초에 앱이 멈췄고, 서버를 올린 뒤 21초에 다시 답했다). 서버를 점검할 때 이 시간을 넘기지 않게 한다.
- 폐기하면 앱은 30초마다 하는 상태 확인에서 알고 멈춘다. 길어도 1분 안이다(잰 값 1.7–18.8초).
- 한 자격 증명으로 앱을 여럿 돌리면 상태 확인이 앱마다 분당 두 번이다. 키 서버의 `DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN`(기본 60)을 넘지 않게 한다.
- **`live-restore`를 켠 Docker:** Docker 데몬을 다시 시작하면 옛 앱 컨테이너가 약 1분 더 남는다(56초, 다시 시작을 끈 유닛에서 65초). 앱이 포트를 열면 그동안 새 앱은 포트가 겹쳐 실패하고 다시 시작할 수 있다(재지 않았다).
- CLI가 강제로 죽으면(`kill -9`) 이름만 있는 빈 볼륨(`sbuild-run-*`)이 남을 수 있다. 내용은 컨테이너와 함께 사라졌고, 10분이 지난 뒤의 시작이 지운다.

## 자격 증명 바꾸기

만료 14일 전부터 시작할 때와 하루에 한 번 저널에 `배포 자격 증명이 N일 안에 만료됩니다`가 남는다. 만료를 놓치면 앱이 멈추고 스스로 돌아오지 않는다. 목록(`GET /admin/projects/:id/deploy-credentials`)의 `expiresAt`으로도 확인한다.

1. 관리자가 새 자격 증명을 만든다. 옛 것은 아직 폐기하지 않는다.
2. 서버의 `/etc/sbuild/app.credential`을 위 "서버 준비"의 명령으로 덮어쓴다. 암호화해 두었으면 평문 파일을 만들지 않고, 이 한 줄로 덮어쓴다: `(read -rs SECRET && printf '%s\n' "$SECRET" | sudo systemd-creds encrypt --name=sbuild - /etc/sbuild/app.credential.enc)`
3. `sudo systemctl restart app`. CLI는 비밀을 시작할 때만 읽으므로 다시 시작해야 바뀐다. 그동안 앱이 잠깐 멈춘다.
4. 앱이 뜬 것을 확인하고, 목록에서 새 자격 증명의 `lastUsedAt`이 채워졌는지 본다.
5. 옛 자격 증명을 폐기한다: `POST /admin/projects/:id/deploy-credentials/:credentialId/revoke`

## 유출됐을 때

순서대로 한다. 1–4는 모두 하고, 5는 조건이 맞을 때 한다.

1. **자격 증명을 폐기한다.** 그것으로 돌던 앱은 1분 안에 멈춘다.
2. **프로젝트 키를 교체한다**(`POST /admin/projects/:id/keys/rotate`). 이미 받아 간 결과물 키는 폐기해도 무효가 되지 않는다. 교체하지 않으면 앞으로 봉인하는 파일도 그 키로 열린다.
3. **다시 빌드해 새 판으로 봉인하고**, 새 자격 증명으로 띄운다.
4. **옛 판으로 봉인한 파일의 사본을 치운다.** 그 파일은 새어 나간 키로 계속 열린다. 상대가 파일도 이미 가져갔으면 되돌릴 방법이 없다. 결과물에 든 비밀(접속 문자열 등)을 바꾼다.
5. **교체 전의 키 판을 모두 파기한다**(판마다 `POST /admin/projects/:id/keys/:version/destroy`). 자격 증명은 아직 파기하지 않은 판의 결과물 키를 모두 받으므로, 2에서 받은 새 판보다 낮은 번호가 다 해당한다(이미 파기한 판에 다시 보내도 204다). 하나라도 남으면, 새어 나간 키로 만든 봉인 파일도 `sbuild run`에 넘겨졌을 때 안내 한 줄만 남기고 시작된다. 저장소의 재암호화와 모든 앱의 다시 봉인하기가 끝난 뒤에 한다. 재암호화가 끝났다고 서버에 보고되기 전에는 `409 REKEY_REQUIRED`로 거부된다. 되돌릴 수 없고, 그 판들로 암호화된 Git 이력도 멤버가 더는 열 수 없게 된다. 이미 새어 나간 키는 파기해도 그대로다. 먼저 확인할 것은 [`offboarding.md`](offboarding.md) "파기하기 전에 확인할 것"에 있다.
   - 이력을 잃을 수 없어 파기하지 않으면, 앱이 시작할 때마다 저널의 `봉인 파일 정보`에서 키 판이 새 판인지 본다. 새 판이면 새어 나간 키로 만든 파일이 아니다. 옛 판이면 `이 봉인 파일의 키 판은 교체된 옛 판입니다`가 함께 남지만, 실행을 막지는 않는다.

감사 로그의 `deploy_credential.redeem`에서 그 `credentialId`가 언제 어느 IP에서 쓰였는지 본다. `GET /admin/audit?action=deploy_credential.redeem&limit=1000`으로 걸러 보고, 더 오래된 행은 받은 마지막 행의 `id`를 `before`에 넣어 이어서 본다.

## 한계

[M14 설계](../superpowers/specs/2026-12-26-m14-deploy-credentials-design.md) 8장의 L1–L6이다.

- **L1** 자격 증명 하나가 그 프로젝트의 모든 봉인 파일을 연다. 열리는 봉인 파일을 만들 수도 있다(위 "배포 자격 증명이란").
- **L2** 그 서버의 root와 Docker 권한이 있는 사람은 비밀과 평문을 본다.
- **L3** 비밀이 서버의 디스크와 CLI의 메모리에 있다.
- **L4** 폐기와 키 교체는 이미 나간 결과물 키를 회수하지 못한다.
- **L5** 키 서버가 4분 30초 넘게 끊기면 앱이 멈춘다.
- **L6** 만료를 놓치면 앱이 멈추고 스스로 돌아오지 않는다.
