# 계정 복구·잠금 운영 안내

관리자용 요약이다. 요청·응답 필드와 오류 코드는 [`docs/server.md`](../server.md)의 관리자 API가 기준이다. 설계 근거는 `docs/superpowers/specs/2026-10-27-account-recovery-lockout-design.md`에 있다.

## 원칙

- **링크는 Slack에 공유, OTP 비밀값은 절대 공유하지 않음.**
  - 관리자 API가 돌려주는 `url`(초대·OTP 재등록·비밀번호 재설정 링크)은 Slack 채널이나 DM으로 전달해도 된다.
  - 링크만으로는 계정을 가져갈 수 없다. 각 링크는 두 번째 확인 수단을 요구한다(아래 표).
  - OTP 비밀값, QR 화면, `otpauth://` 주소는 어디에도 붙여 넣지 않는다. QR은 본인이 링크 페이지에서 한 번만 본다.
- 링크는 한 번만 성공한다. 같은 사용자에게 같은 목적의 링크를 다시 발급하면 이전 링크는 즉시 무효가 된다.
- 유효기간: 초대·OTP 재등록·비밀번호 재설정 24시간(`LINK_TTL_HOURS`), 잠금 해제 60분(`UNLOCK_LINK_TTL_MIN`).

## 상황별 조치

| 상황 | 관리자 API | 링크의 두 번째 확인 수단 |
|---|---|---|
| 새 사용자 | `POST /admin/users` `{email, role}` | 초대 메일로 가는 6자리 코드 |
| OTP 기기 분실 | `POST /admin/users/:id/totp/reset` | 현재 비밀번호 |
| 비밀번호 분실 | `POST /admin/users/:id/password/reset` | 현재 OTP 코드 |
| 둘 다 분실, 또는 초기화가 `409 USE_REINVITE` | `POST /admin/users/:id/invite` | 초대 메일 코드 |
| 잠김(본인이 메일을 못 받는 경우) | `POST /admin/users/:id/unlock` | 없음 |
| 다시 활성화 | `POST /admin/users/:id/enable` | 없음 |

- OTP·비밀번호 초기화와 초대 재발급은 그 즉시 기존 세션을 모두 끊고, 그 사용자의 미사용 링크를 모두 무효로 만든다.
- 다른 쪽 수단이 비어 있으면(초대 진행 중이거나 반대쪽 초기화가 진행 중) 초기화는 `409 USE_REINVITE`로 거부된다.
- 관리자 해제는 잠금·해제 창·실패 횟수를 모두 0으로 되돌리고, 아직 쓰지 않은 해제 링크를 무효로 만든다.
- 다시 활성화해도 비밀번호와 OTP는 그대로이고 멤버십도 남아 있다. 현재 키(비활성화 때 교체된 새 키 포함)에 다시 접근할 수 있으니, 원하지 않으면 먼저 멤버에서 제거한다.
- 비활성화하면 그 계정의 미사용 링크가 모두 무효가 되며, 다시 활성화해도 되살아나지 않는다.
- 상태 확인: `GET /admin/users`(`state`: active·pending·locked·disabled), `GET /admin/projects`, `GET /admin/projects/:id/members`.
- 세션만 끊을 때: `POST /admin/users/:id/sessions/revoke`. 비밀번호·OTP·링크는 그대로다. 응답 `revoked`는 그때 아직 쓸 수 있던 리프레시 토큰 수다.

## 링크가 남의 손에 들어갔을 때 할 수 있는 일

두 번째 확인 수단이 없는 사람이 링크를 열면 다음만 할 수 있다.

- 초대 링크: 초대받은 이메일로 확인 코드 메일을 보내게 할 수 있다(1분에 최대 1통). 코드는 그 메일함으로만 간다.
- 초대 링크의 코드는 60초 간격으로 새로 받을 수 있고, 새 코드를 받으면 이전 코드는 쓸 수 없다.
- 초대·OTP 재등록·비밀번호 재설정 링크에 틀린 값을 5번 넣어 그 링크를 무효로 만들 수 있다. 이때는 새 링크를 발급하면 된다.
- 계정을 가져가거나 비밀번호·OTP를 바꾸는 것은 할 수 없다.

잠금 해제 링크는 본인 메일함으로만 가며, 누르면 잠금만 15분(`UNLOCK_WINDOW_MIN`) 풀린다. 로그인에는 여전히 비밀번호와 OTP가 필요하다.

## 첫 관리자

첫 관리자는 링크를 줄 관리자가 없으므로 셸에서 만든다. 출력되는 `otpauth://` 주소는 그 자리에서 OTP 앱에 등록하고 저장하지 않는다.

```sh
docker compose exec server node packages/server/dist/bootstrap.js create-admin --email admin@example.com --password "<12자 이상>"
```
