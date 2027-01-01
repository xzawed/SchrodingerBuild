# `@sbuild/crypto`

파일 단위 암호문 형식과 빌드 결과물의 봉인 형식("봉인 파일")이다. 키를 보관하거나 네트워크로 보내지 않는다. 키 발급과 권한은 `packages/server`가 맡는다.

공개 진입점은 `packages/crypto/src/index.ts`다. 파일 형식 상수(`MAGIC`, `FORMAT_VERSION`, `HEADER_LENGTH`)는 `file-format.ts`에, AES-GCM 상수(`KEY_LENGTH`, `NONCE_LENGTH`, `TAG_LENGTH`)는 `aead.ts`에 있다. 그 밖에 `generateKey`(32바이트 랜덤), 저수준 `aeadEncrypt`/`aeadDecrypt`, 헤더만 읽는 `parseHeader`도 내보낸다.

| 상수 | 값 | 의미 |
|---|---|---|
| `MAGIC` | ASCII `SCHR` | 암호문 앞 4바이트 |
| `FORMAT_VERSION` | `1` | 헤더의 버전 바이트. 다른 값이면 `UNSUPPORTED_VERSION` |
| `HEADER_LENGTH` | 37 | 매직 4 + 버전 1 + 프로젝트 UUID 16 + DEK 버전 4(uint32 BE) + nonce 12 |
| `KEY_LENGTH` | 32 | AES-256 키 |
| `NONCE_LENGTH` | 12 | GCM nonce. 헤더 안에 있다 |
| `TAG_LENGTH` | 16 | GCM 태그. 암호문 맨 뒤 |

`isEncrypted(data)`는 매직이 있고 길이가 헤더+태그 이상이며 버전 바이트가 1일 때만 참이다. 거짓은 "온전한 v1 암호문이 아니다"라는 뜻이고, 평문이라는 뜻이 아니다. 이 함수를 쓰는 클라이언트는 그런 파일을 평문으로 다루지 않고 읽기를 거부한다.

새 형식 버전을 더해도 기존 클라이언트가 그 파일을 망가뜨리지 않는다. 동기화 엔진은 매직과 길이는 맞고 버전 바이트만 모르는 파일을 `UNSUPPORTED_VERSION`으로 알리고(확장을 업데이트하라는 경고), 작업 공간으로 가져오지도 저장으로 덮어쓰지도 않는다. 매직이나 길이가 맞지 않으면 `NOT_ENCRYPTED`로 알리고 역시 덮어쓰지 않는다(`packages/sync/src/engine.ts`의 `unreadableCode`).

## 암호화와 복호화

```ts
import { decryptFile, encryptFile, isEncrypted } from '@sbuild/crypto';

const blob = encryptFile({
  key,                 // 32바이트. 서버의 데이터 키. 길이가 다르면 TypeError
  projectId,           // 소문자 UUID. 대문자면 TypeError
  dekVersion,          // 0 이상 2^32-1 의 정수. 아니면 RangeError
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

인증은 내용, 경로, 프로젝트, 키 버전을 묶고 시점은 묶지 않는다. 그래서 같은 경로의 예전 암호문은 서버가 그 키 버전을 내주는 동안 그대로 열린다. 옛 키 버전을 갖고 있는 사람이 나중에 봉인한 파일도 같다. 파일이 없어진 것은 이 형식으로 알 수 없다. 이것은 저장소의 쓰기 권한과 키 버전의 파기로 다룬다([SECURITY.ko.md](../SECURITY.ko.md) "알려진 한계", [offboarding.md](operations/offboarding.md) "가져간 키로 만든 파일").

`decryptFile`이 던지는 `DecryptionError.code`:

| 코드 | 언제 |
|---|---|
| `MALFORMED` | 매직·길이가 아니거나, 복호화 쪽 경로가 `normalizeRelPath`에서 거부될 때 |
| `UNSUPPORTED_VERSION` | 버전 바이트가 1이 아닐 때 |
| `UNKNOWN_KEY` | `getKey`가 `undefined`를 돌려줄 때 |
| `TAMPERED` | GCM 검증 실패. 잘못된 키, 변조, 또는 정규화 결과가 다른 경로 |

`encryptFile`의 경로 거부는 `DecryptionError`가 아니라 `Error`다. `getKey`가 32바이트가 아닌 키를 돌려주면 `DecryptionError`가 아니라 `TypeError`다.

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

## 이름 암호화

`packages/crypto/src/names.ts`는 저장소 경로의 파일·폴더 이름을 조각마다 결정적으로 암호화한다. 같은 키, 같은 부모 경로, 같은 이름이면 결과가 늘 같다. 규칙은 배포 뒤 바꿀 수 없다.

```ts
import { decryptPath, encryptName, encryptPath } from '@sbuild/crypto';

encryptName(nameKey, '', 'src');          // 루트 아래 'src'
encryptName(nameKey, 'src', 'app.ts');    // 'src' 아래 'app.ts'
const enc = encryptPath(nameKey, 'src/app.ts'); // 조각마다 암호화한 뒤 '/'로 잇는다
decryptPath(nameKey, enc);                // 'src/app.ts'
```

1. 이름은 NFC로 바꾼다. 빈 문자열, `.`, `..`, `/` 나 `\` 를 포함한 이름, U+0000–U+001F·U+007F, 짝 없는 서로게이트, 루트(부모 `''`)에서 드라이브 문자(`X:`)로 시작하는 이름은 `Error`다. UTF-8로 `MAX_NAME_BYTES`(143) 바이트를 넘으면 `NameTooLongError`(`maxBytes`, `actualBytes`)다.
2. 부모 경로는 루트면 `''`, 아니면 `normalizeRelPath`를 거친 평문 경로다. 정규화가 거부하면 `Error`다.
3. `nameKey`(32바이트, 아니면 `TypeError`)에서 HKDF-SHA256(salt 없음)으로 `sbuild name mac v1`, `sbuild name enc v1` 두 키를 뽑는다. `encryptName` 등의 함수는 부를 때마다 한 번 뽑고 돌려주기 전에 지운다. 이름이 많으면 `NameCipher`를 만들어 두 키를 들고 있게 하고, 이름 키를 지울 때 `dispose()`로 함께 지운다. 이름 키만 0으로 채우면 `NameCipher`는 계속 동작한다. 편집 엔진에서는 `KeyRing`이 그것을 가진다.
4. IV는 HMAC-SHA256(mac 키, 부모 경로 UTF-8 길이 uint32 BE ‖ 부모 경로 ‖ 이름)의 앞 16바이트다. 그래서 같은 이름도 부모가 다르면 결과가 다르다.
5. 암호문은 AES-256-CTR(enc 키, IV, 이름)이다. 출력은 `IV ‖ 암호문`을 패딩 없는 소문자 RFC 4648 base32로 쓴 것이다. 143바이트 이름이면 255자다.

`decryptName`/`decryptPath`가 던지는 `DecryptionError.code`:

| 코드 | 언제 |
|---|---|
| `MALFORMED` | base32 알파벳 밖의 문자, 불가능한 길이, 정규형이 아닌 인코딩, 디코딩 결과가 17바이트(IV 16 + 이름 1)보다 짧음, 경로에 빈 조각. IV가 맞더라도 복호화한 이름이 143바이트를 넘거나, 올바른 UTF-8·NFC가 아니거나, 이름 규칙(빈 이름·`.`·`..`·`/`·`\`·제어 문자·루트의 드라이브 문자)을 어기면 이것이다. 메시지에 이름 원문은 넣지 않는다 |
| `TAMPERED` | 복호화한 이름으로 다시 계산한 IV가 맞지 않음. 키가 틀렸거나, 부모 경로가 다르거나, 변조됨 |

서버는 프로젝트를 만들 때 프로젝트마다 이름 키를 하나 만들어 `project_name_keys`에 마스터 키로 감싸 둔다(마이그레이션 `003_name_keys.sql`). 이름 키는 데이터 키를 돌려도 바뀌지 않는다. 이름 키는 편집 세션 발급(`POST /projects/:id/edit-sessions`), `GET /edit-sessions/current/keys`, 빌드 토큰 교환(`POST /build-tokens/redeem`) 응답의 `nameKey`로만 나간다([server.md](server.md)).

## 저장소에서 보이는 것

키 없이 저장소와 Git 이력을 보는 쪽이 알 수 있는 것이다.

- 암호화된 이름 하나의 글자 수는 평문 이름을 NFC로 맞춘 뒤의 UTF-8 바이트 수 `L`로 정해진다. `encryptName`은 IV 16바이트와 길이가 `L`인 암호문을 이어 패딩 없는 base32로 쓰므로, 글자 수는 `ceil((16 + L) × 8 / 5)`이다. `L`이 늘면 글자 수도 늘어서 글자 수만으로 `L`이 정해진다(`packages/crypto/src/names.ts`).
- 경로의 `/`는 암호화하지 않는다. `encryptPath`가 조각마다 `encryptName`을 부르고 `/`로 잇는다. 폴더가 몇 겹인지, 어느 이름이 같은 폴더에 있는지가 보인다.
- 내용 파일의 크기는 평문 바이트 수에 53을 더한 것이다. 헤더 37바이트와 태그 16바이트이고, 암호문 길이는 평문과 같다(위 상수 표의 `HEADER_LENGTH`, `TAG_LENGTH`).
- 헤더는 암호화되지 않는다. 매직, 형식 버전, 프로젝트 ID, 키 버전, nonce가 그대로 보인다(위 상수 표).

## 봉인 파일

`packages/crypto/src/bundle.ts`는 빌드 결과물을 봉인하는 형식 v1이다(M3-A 설계 5.3). 파일 형식 v1과 매직이 달라서, 봉인 파일에는 `isEncrypted`가 거짓이다.

| 상수 | 값 | 의미 |
|---|---|---|
| `BUNDLE_MAGIC` | ASCII `SBND` | 앞 4바이트 |
| `BUNDLE_FORMAT_VERSION` | `1` | 헤더의 버전 바이트 |
| `BUNDLE_HEADER_LENGTH` | 41 | 매직 4 + 버전 1 + 프로젝트 UUID 16 + 키 판 4(uint32 BE) + 봉인 ID 16 |
| `BUNDLE_CHUNK_SIZE` | 1048576 | 평문 청크 크기 |

**키.**
- `deriveArtifactKey(dek)`는 HKDF-SHA256(DEK, 빈 salt, info `sbuild artifact v1`, 32바이트)다.
  - 서버는 실행 토큰을 교환할 때 이 결과물 키만 준다([server.md](server.md)).
  - 결과물 키로는 저장소 파일을 열 수 없고, DEK로는 봉인 파일을 열 수 없다.
  - 봉인과 열기가 같은 키를 쓴다. 그래서 결과물 키를 가진 사람은 그 키로 열리는 봉인 파일을 만들 수도 있다. 열린다는 것은 그 프로젝트의 그 키 판을 가진 사람이 만들었다는 뜻일 뿐, 누가 빌드했는지를 증명하지 않는다. 운영에서 할 일은 [deploy-run.md](operations/deploy-run.md)에 있다.
- 봉인 키는 HKDF-SHA256(결과물 키, salt = 봉인 ID, info `sbuild bundle v1`, 32바이트)다. 봉인 파일마다 다르므로, 같은 결과물 키로 봉인 파일을 아무리 많이 만들어도 nonce가 겹치지 않는다.

**본문.**
- 평문을 1 MiB 청크로 나누고, 청크마다 봉인 키로 AES-256-GCM 암호화한 뒤 태그 16바이트를 붙인다. AAD는 헤더 41바이트다.
- `nonce_i = 0x00×7 ‖ uint32 BE i ‖ (마지막 청크면 0x01, 아니면 0x00)`이다. 마지막 청크만 1 MiB보다 짧을 수 있고, 빈 청크는 없다.
- `BundleSealer`는 평문이 1 MiB를 넘을 때만 앞 청크를 내보내고, `final()`이 남은 것을 마지막 청크로 내보낸다. 그래서 평문이 1 MiB의 정확한 배수여도 마지막 청크가 표시된다. 평문이 하나도 없으면 `final()`은 `Error`다.
- `BundleOpener`는 검증한 평문만 돌려준다.
  - 꽉 찬 청크는 뒤에 데이터가 더 올 때만 연다.
  - `end()`는 남은 것을 마지막 청크로 열어 그 평문을 돌려준다.
  - 그래서 `push()`와 `end()`의 출력을 모두 써야 한다. 청크가 하나인 봉인 파일은 평문이 모두 `end()`에서 나온다.

`BundleOpener`가 던지는 `DecryptionError.code`:

| 코드 | 언제 |
|---|---|
| `MALFORMED` | 헤더가 41바이트보다 짧거나 매직이 다를 때 |
| `UNSUPPORTED_VERSION` | 버전 바이트가 1이 아닐 때 |
| `UNKNOWN_KEY` | `getArtifactKey`가 `undefined`를 돌려줄 때 |
| `TAMPERED` | GCM 검증 실패(키가 틀림, 변조, 청크 순서 바뀜), 마지막 청크가 없을 때(잘림), 마지막 청크 뒤에 바이트가 더 있을 때 |

**입력 검사.**
- 다음은 `TypeError`다:
  - 프로젝트 ID가 소문자 UUID가 아닐 때
  - 봉인 ID가 16바이트가 아닐 때
  - 키(DEK, 결과물 키, `getArtifactKey`의 반환값)가 32바이트가 아닐 때
- 키 판이 uint32가 아니면 `RangeError`다.

**키 지우기.** 봉인 키는 `final()`·`end()` 뒤와 오류가 났을 때 0으로 채운다. 결과물 키는 호출한 쪽이 지운다.

**봉인 파일에서 보이는 것.** 키 없이 알 수 있는 것은 다음뿐이다.
- 헤더: 매직, 형식 판, 프로젝트 ID, 키 판, 봉인 ID.
- 크기: 평문 크기 + 41 + 청크마다 16.

평문 안의 목록(파일 이름, 실행 설정)은 암호문이라, 파일 이름·개수·언어는 보이지 않는다(M3-A 설계 9장 L6).

## 키 래핑

`wrapKey(kek, key, context)` / `unwrapKey(kek, wrapped, context)`는 바이트열을 32바이트 키로 AES-256-GCM 감싼다. 문맥 문자열은 AAD다. 결과는 nonce 12바이트, 암호문, 태그 16바이트를 이은 버퍼다. 서버는 루트 키로 마스터 키(`master:<id>`)를, 마스터 키로 데이터 키(`dek:<projectId>:<version>`)와 이름 키(`name:<projectId>`)를 감싸고, 루트 키로 OTP 비밀을 봉인할 때 이 함수를 쓴다. 문맥 문자열이 다를 때나 키가 틀리면 `unwrapKey`는 `DecryptionError`다. 입력이 nonce+태그보다 짧으면 `MALFORMED`, GCM이 실패하면 `TAMPERED`다. `kek`가 32바이트가 아니면 `TypeError`다.

`zeroize(buf)`는 그 버퍼를 0으로 채운다. 키를 다 쓴 호출부가 호출한다. 복사본은 지우지 않는다. `aeadDecrypt`(와 그것을 쓰는 `unwrapKey`)는 평문을 돌려주는 버퍼에만 두므로 그 버퍼를 지우면 된다. 인증에 실패하면 풀던 것을 스스로 지운다.
