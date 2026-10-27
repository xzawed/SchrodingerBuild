# `@sbuild/crypto`

파일 단위 암호문 형식이다. 키를 보관하거나 네트워크로 보내지 않는다. 키 발급과 권한은 `packages/server`가 맡는다.

공개 진입점은 `packages/crypto/src/index.ts`다. 형식 상수는 여기와 그 파일이 같이 움직인다.

| 상수 | 값 | 의미 |
|---|---|---|
| `MAGIC` | ASCII `SCHR` | 암호문 앞 4바이트 |
| `FORMAT_VERSION` | `1` | 헤더의 버전 바이트. 다른 값이면 `UNSUPPORTED_VERSION` |
| `HEADER_LENGTH` | 37 | 매직 4 + 버전 1 + 프로젝트 UUID 16 + DEK 버전 4(uint32 BE) + nonce 12 |
| `KEY_LENGTH` | 32 | AES-256 키 |
| `NONCE_LENGTH` | 12 | GCM nonce. 헤더 안에 있다 |
| `TAG_LENGTH` | 16 | GCM 태그. 암호문 맨 뒤 |

`isEncrypted(data)`가 거짓이면 평문으로 본다. 매직이 있고 길이가 헤더+태그 이상이며 버전 바이트가 1일 때만 참이다.

## 암호화와 복호화

```ts
import { decryptFile, encryptFile, isEncrypted } from '@sbuild/crypto';

const blob = encryptFile({
  key,                 // 32바이트. 서버의 데이터 키
  projectId,           // 소문자 UUID. 대문자면 TypeError
  dekVersion,          // 0 이상 2^32-1 의 정수
  relPath: 'src/app.ts',
  plaintext,
});

const { plaintext, header } = decryptFile({
  data: blob,
  relPath: 'src/app.ts', // 암호화 때와 같은 정규화 결과여야 한다
  getKey: (projectId, dekVersion) => keys.get(`${projectId}:${dekVersion}`),
});
```

AAD는 헤더 37바이트 뒤에, `normalizeRelPath`를 거친 경로의 UTF-8을 붙인 것이다. 경로가 다르면 키가 맞아도 인증이 실패한다.

`decryptFile`이 던지는 `DecryptionError.code`:

| 코드 | 언제 |
|---|---|
| `MALFORMED` | 매직·길이가 아니거나, 복호화 쪽 경로가 `normalizeRelPath`에서 거부될 때 |
| `UNSUPPORTED_VERSION` | 버전 바이트가 1이 아닐 때 |
| `UNKNOWN_KEY` | `getKey`가 `undefined`를 돌려줄 때 |
| `TAMPERED` | GCM 검증 실패. 잘못된 키, 변조, 또는 정규화 결과가 다른 경로 |

`encryptFile`의 경로 거부는 `DecryptionError`가 아니라 `Error`다.

## 경로 규칙

`normalizeRelPath`는 형식 v1에 고정돼 있다. 규칙을 바꾸면 이미 만든 파일을 열 수 없다.

1. U+0000–U+001F 와 U+007F 를 거부한다.
2. Unicode NFC.
3. `\` 를 `/` 로 바꾼다.
4. 선행 `/` 를 거부한다. `\\server` 형태의 UNC도 여기 걸린다.
5. `/` 로 나누고, 빈 조각과 `.` 을 버린다.
6. 남은 첫 조각이 `X:` 형태(드라이브 문자)이거나, 조각 중 `..` 가 있거나, 결과가 비면 거부한다. `./C:/a` 도 거부된다.
7. `/` 로 다시 잇는다. 대소문자는 유지한다.

그래서 `src\\app.ts` 와 `./src/app.ts` 는 둘 다 `src/app.ts` 로 묶인다. 암호화와 복호화가 다른 정규화 결과를 쓰면 `TAMPERED`다.

## 키 래핑

`wrapKey` / `unwrapKey`는 32바이트 키를 다른 32바이트 키로 감싼다. 결과는 nonce, 암호문, 태그를 이은 버퍼다. 서버는 루트 키로 마스터 키를, 마스터 키로 데이터 키를 감쌀 때 이 함수를 쓴다. 문맥 문자열이 다를 때나 키가 틀리면 `unwrapKey`는 `DecryptionError`다. 입력이 nonce+태그보다 짧으면 `MALFORMED`, GCM이 실패하면 `TAMPERED`다.

`zeroize(buf)`는 그 버퍼를 0으로 채운다. 키를 다 쓴 호출부가 호출한다. 복사본은 지우지 않는다.
