# M3-A 봉인 빌드와 보호된 실행 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 보호된 클론에서 대상 하나를 빌드해 봉인 파일(`.sbx`)을 만들고(`sbuild build`), 로그인한 요청자가 그 파일을 tmpfs에만 풀어 실행하는(`sbuild run`) CLI를 만든다. 평문은 Docker의 tmpfs 볼륨에만 있고, 세션이 끝나거나 CLI가 끊기면 15분 안에 사라진다.

**Architecture:**
- **`@sbuild/crypto`:** 봉인 형식 v1(`SBND`)과 결과물 키 파생을 더한다. 청크 AES-256-GCM이고, 봉인 키는 봉인 파일마다 HKDF로 다르다.
- **서버:** 빌드 토큰에 용도(`build`|`run`)를 둔다. `run` 토큰의 교환은 DEK에서 파생한 결과물 키만 돌려준다.
- **`@sbuild/edit-client`:** 토큰 발급·교환, `me`·`refresh`를 더한다. `SessionMonitor`는 상태 형식과 오류 분류를 주입받게 넓힌다.
- **`@sbuild/ext-protocol`:** 편집기 파서가 `targets`를 건너뛴다.
- **`@sbuild/cli`(새로):** 다음을 담는다.
  - CLI 본체(호스트): 로그인, 조정, 정리
  - 도우미 컨테이너(Node, `--network none`): 복호화, 봉인, 풀기
  - 감시 `sbuild-guard`(Go 정적 바이너리): 빌드·앱 컨테이너 안에서 15분 정리를 맡는다
- **`examples/`와 `scripts/e2e/m3a.mjs`:** 세 언어를 실측한다.

**Tech Stack:**
- 기존: Node 22, TypeScript ESM(NodeNext, `.js` 접미사), Vitest, pnpm 작업 공간, Fastify, PostgreSQL, esbuild, GitHub Actions
- 새로: Go(감시 하나만). CI가 빌드하므로 사용자 기계에는 필요 없다.
- 새 npm 런타임 의존성: 없다. YAML은 `ext-protocol`의 `yaml`을 그대로 쓴다.

**Spec:** `docs/superpowers/specs/2026-11-27-m3a-sealed-build-run-design.md`(요청자 승인 2026-11-27, 결정 D1–D9). 이 계획은 그 문서의 절 번호로 근거를 단다.

## 기술 검증 결과 (2026-11-27)

설계 7장의 스파이크다. 환경은 Windows 11 + Docker Desktop 29.9.3이다. 시제품 코드(Grok 작성)와 측정 스크립트는 버렸다.

| | 결과 | 계획에 미친 것 |
|---|---|---|
| S1 tmpfs 볼륨 | `--opt type=tmpfs --opt device=tmpfs --opt o=size=…,mode=0755`로 만든 볼륨이 확인한 것:<br>- 두 컨테이너가 동시에 붙인다.<br>- 쓴 컨테이너를 지워도, 붙들고 있는 컨테이너가 있으면 내용이 남는다.<br>- 마지막 컨테이너가 떼면 내용이 사라진다.<br>- `noexec`가 아니다.<br>- 크기 상한(64 MiB)을 지킨다. | 설계 5.9의 "평문의 수명"이 확인됐다. CLI가 죽어도 감시가 컨테이너를 끝내면 평문이 사라진다 |
| S2 `docker build -` | 빈 컨텍스트에서 `COPY`가 실패한다(`"/secret.txt": not found`). `docker history`와 `docker buildx history`에는 `RUN` 줄과 빌드 기록이 남는다 | 설계 L4 그대로다 |
| S3 세 언어 | 셋 다 `--read-only --cap-drop ALL --security-opt no-new-privileges --log-driver none --tmpfs /tmp --tmpfs /root`, tmpfs 작업 볼륨, 캐시 볼륨만으로 빌드됐다.<br>- Rust: `rust:1.88-alpine`, `CARGO_HOME=/cache/cargo`, crates.io 의존성.<br>- Go: `golang:1.24-alpine`, `GOMODCACHE=/cache/gomod`.<br>- Python: `python:3.12-alpine`, `pip --target`과 앱 복사.<br>읽기 전용 `/app`에서 실행해 표식대로 응답했다. `docker diff`에는 **마운트 지점 폴더만** 있다(`A /work` 등). 환경 이미지와 캐시에서 표식은 0건이다 | 실측 R4의 기준을 "마운트 지점 말고는 없다"로 바꾼다(Task 10) |
| S3 환경 | 이 PC의 Docker Desktop에서 glibc 이미지(`python:3.12-slim`)는 `files.pythonhosted.org`를 풀지 못한다. 플래그와 무관하고, musl(alpine)은 풀린다. 외부 DNS(1.1.1.1)로 직접 나가는 것은 막혀 있다 | 예제의 Python은 alpine을 쓴다(Task 10) |
| S4 바인드 | Windows 바인드는 root 소유 `0777`로 보인다. 읽기 전용 바인드는 쓰기가 막히고, 출력 폴더에 쓰고 이름을 바꾸는 것은 됐다.<br>**`--mount type=bind`의 원본이 없으면 Docker Desktop은 실패하지 않고 호스트에 빈 폴더를 만들어 붙인다.**<br>Linux 권한 흉내(uid 1000 소유 `0755` 폴더, `0600` 파일): 능력이 없는 root는 쓰기·읽기 모두 거부됐고, `DAC_OVERRIDE`면 둘 다 됐다 | 붙이기 직전에 원본의 존재와 종류를 확인한다. 봉인 파일은 그 폴더를 읽기 전용으로 붙이고, 파일 이름은 키 틀로 넘긴다(Task 8, 9). 설계 5.8에 `[M3-A 스파이크]` 문단을 더했다 |
| S5 감시 | `--init --entrypoint`로 감시 시제품을 돌렸다.<br>- 종료 코드(7, 3)와 출력이 그대로 전해졌다(distroless, alpine).<br>- 자식의 표준입력은 `/dev/null`이다.<br>- 시한 3초 + 유예 3초면 SIGKILL로 끝나고 143을 돌려준다.<br>- 흉내 CLI(Node)를 강제로 끝내면 **0.49초** 만에 컨테이너가 사라졌다(시한 60초).<br>- `docker stop`은 tini를 거쳐 감시에 SIGTERM으로 가고 **0.43초** 만에 멈췄다.<br>- Windows 경로에서 바인드한 감시 바이너리도 실행된다 | 감시 사양을 Task 6에 그대로 옮긴다 |

## 범위

- **이 계획:** Task 1–10.
- **범위 밖**(근거와 함께):
  - 설계 11장의 후속: M3-B 개발 루프, 배포 자격 증명과 `--detach`, 편집기 명령, 로그인 세션 보관, 릴리스 자동화.
  - M2-B6 최종 검토가 미뤄 둔 Minor. Task 2가 같은 파일을 만지지만, 요청자가 고르지 않았으므로 넣지 않는다. 원하면 Task 2에 더한다.
    - 교환의 두 번째 세대 확인을 `FOR SHARE`로 읽기
    - 만료 판정을 `statement_timestamp()`로 하기
    - 발급 경쟁 시험
    - 운영 문서에 "폐기는 쓰지 않은 빌드 토큰도 끝낸다" 적기
    - master 검사를 `github.event.before`로 하기
    - 시험 도우미 중복
- **#52 처리(설계 12장):** Task 7이 #52의 트리 복호화를 옮겨 쓴다. 바꾸는 것은 표준입력으로 키를 받는 부분과 실패 처리다. Task 7이 병합되면 #52는 그 PR을 가리키는 댓글과 함께 닫는다. **[계획 결정]** #52는 패키지(`packages/decryptor`)와 입출력(토큰을 직접 교환)이 설계와 달라 고쳐 쓰는 것보다 옮기는 편이 작다.

## 실행과 협업

- **Claude:** 작업마다 구현한다(TDD). 보안·암호·서버·CLI 조정은 Claude가 한다.
- **Grok:**
  - PR마다 변경분을 읽기 전용으로 교차 검토한다(`grok_build_plan`). 작업마다 따로 둔 worktree에서 한다.
  - Task 4와 Task 10의 예제 코드는 Grok에 맡길 수 있다(`grok_build_delegate`, `worktree: true`). 맡긴 결과는 Claude가 검토해 커밋한다.
- **AntiGravity:** Task 10의 브라우저 확인(R2)을 맡는다. 실행 중인 예제 앱을 실제 브라우저로 열어 표식과 화면을 확인한다. Claude가 `curl` 결과와 대조한다.
- **브랜치와 PR:**
  - 브랜치: `feat/m3a-t<N>-<slug>`
  - 첫 커밋을 바로 push하고 draft PR을 연다.
  - PR 제목 예: `feat(crypto): M3-A Task 1 봉인 파일 형식 v1`
- **순서:**
  - 1 → 2 → 3
  - 4 → 5
  - 6은 다른 것과 독립이다.
  - 7은 1·5 뒤, 8은 3·5·6 뒤, 9는 7·8 뒤, 10은 마지막이다.
- **Docker를 쓰는 단계**(Task 9의 통합 시험, Task 10)는 전역 규칙을 지킨다.
  - 자원에 라벨을 붙이고, 내 것만 지운다.
  - 끝나면 메모리를 회수한다.
  - 위임한 에이전트에게는 회수 스크립트나 Docker 정지를 돌리지 말라고 적는다.

## Global Constraints

AGENTS.md "지켜야 할 규칙"은 모두 그대로다. 설계에서 옮긴 제약:

- **형식:**
  - 파일 형식 v1, `normalizeRelPath`, 이름 암호화는 바꾸지 않는다.
  - 봉인 형식 v1:
    - 매직 ASCII `SBND`, 형식 버전 `1`
    - 헤더 41바이트: 매직 4, 버전 1, 프로젝트 UUID 16, 키 판 uint32 BE 4, 봉인 ID 16
    - 평문 청크 1048576바이트
    - `nonce_i = 0x00×7 ‖ uint32 BE i ‖ (마지막이면 0x01, 아니면 0x00)`
    - AAD는 헤더 41바이트
  - 키 파생:
    - 결과물 키 = HKDF-SHA256(DEK, 빈 salt, info `sbuild artifact v1`, 32)
    - 봉인 키 = HKDF-SHA256(결과물 키, salt 봉인 ID, info `sbuild bundle v1`, 32)
  - 암호는 Node 내장 `crypto`만 쓴다.
- **비밀:**
  - 키는 컨테이너에 표준입력으로만 넘긴다. 인자·환경 변수·라벨·파일로는 넘기지 않는다.
  - 대상 이름은 Docker 이름·라벨·파일과 봉인 파일 이름에 넣지 않는다.
  - CLI가 키를 넘긴 뒤에는 자기 사본을 `zeroize`한다.
  - CLI는 봉인 파일 본문을 풀지 않는다.
- **서버:**
  - 마이그레이션 `008_build_token_purpose.sql`
  - 새 advisory lock 키는 만들지 않고, 교환의 잠금 순서(users 행 `FOR SHARE`)도 그대로다.
  - 키를 담은 응답은 `cache-control: no-store`다.
- **컨테이너 플래그(설계 5.8):**

  | | 도우미 | 빌드 | 앱 |
  |---|---|---|---|
  | 공통 | `--rm`, `--read-only`, `--security-opt no-new-privileges`, `--log-driver none` | 같음 | 같음 |
  | 능력 | `--cap-drop ALL --cap-add DAC_OVERRIDE` | `--cap-drop ALL` | `--cap-drop ALL` |
  | 네트워크 | `--network none` | 기본, `build.network: false`면 `none` | 기본 |
  | 감시 | 없음 | `--init`, 감시를 진입점으로 | 같음 |
  | 그 밖 | `-i`, tmpfs `/tmp` | `-i`, tmpfs `/tmp`·`/root` | 같음 |

- **tmpfs 볼륨:** `docker volume create --driver local --opt type=tmpfs --opt device=tmpfs --opt o=size=<바이트>,mode=0755`.
- **바인드:**
  - 모두 `--mount type=bind`로 붙이고, 붙이기 직전에 CLI가 원본의 존재와 종류를 확인한다. Docker Desktop은 없는 원본을 빈 폴더로 만든다(S4).
  - 봉인 파일은 그 폴더를 읽기 전용으로 붙인다.
- **이름과 라벨:**
  - 컨테이너·볼륨 이름은 `sbuild-`로 시작한다.
  - 라벨은 `io.sbuild=1`, `io.sbuild.project=<id>`, `io.sbuild.kind=build|run|cache`, `io.sbuild.job=<작업 ID>`다. 볼륨에는 `io.sbuild.created=<유닉스 초>`도 붙인다.
- **15분 정리(D8):** 경로마다 평문 볼륨이 사라지기까지의 최댓값이 900000 ms 이하다. 경로는 폐기, 만료, 연락 두절, CLI 종료, CLI 멈춤이다. 시험으로 고정한다(Task 8).
- **버전:**
  - `crypto`·`ext-protocol`의 `src`를 바꾸는 PR은 `packages/ext-workspace/package.json`의 버전을 올린다(`check-ws-bump`).
  - 도우미 이미지 태그는 `sbuild-helper:<CLI 버전>-<dist/helper의 helper.mjs와 Dockerfile을 이은 sha256 앞 12자>`다. 내용이 바뀌면 태그도 바뀌어 다시 빌드되므로, 버전 검사를 두지 않는다. 감시는 이미지가 아니라 `dist/guard/`의 바이너리를 그대로 붙인다.
    - **[계획 결정]** 설계 5.11의 "CLI 버전을 따르고 CI로 검사"를 바꿨다. 도우미가 묶는 파일(`glob.ts` 등)을 정규식으로 빠짐없이 적기 어려워서다. 이렇게 하면 낡은 도우미가 도는 경우가 구조로 없어진다(Grok 교차 검증).
- **지원하는 Docker:** Docker Desktop과 Linux의 rootful Docker Engine이다.
- **문서:**
  - 동작을 바꾸면 같은 PR에서 `docs/`를 고친다.
  - 루트 문서는 영어 원문과 `*.ko.md`를 함께 고친다.
  - 설계·운영 문서와 사용자 문구는 한국어, 코드와 주석은 영어다.

## Review Focus

1. **빌드 중에 같은 클론을 편집·저장한다.**
   - 동기화는 `.sbtmp-` 임시 파일을 만들었다가 이름을 바꾼다. 그래서 트리를 걷는 사이 파일이 사라질 수 있다.
   - 기대: `.sbtmp-*`는 건너뛴다. 목록에 있던 파일을 읽을 때 없으면 일부만 푼 트리로 빌드하지 않고 `SOURCE_CHANGED`로 멈춘다.
   - → Task 7 시험 `a file that vanishes during the walk fails the build as SOURCE_CHANGED`
2. **청크 경계의 결과물.**
   - 본문이 1 MiB의 정확한 배수일 수 있고, 빈 파일이 있을 수 있고, 목록이 첫 청크보다 길 수 있다.
   - 기대: 모두 그대로 왕복한다.
   - → Task 1 시험 `round trips … bytes`, Task 7 시험 `a manifest longer than one chunk and an exact multiple of the chunk size round trip`
3. **한글·NFC가 다른 결과물 이름.**
   - 기대: 한글 이름은 왕복한다. NFC로 맞춘 뒤 같아지는 두 경로는 목록에서 거부한다.
   - → Task 7 시험 `Korean artifact names round trip and NFC duplicates are rejected`
4. **빌드 중 서버와 잠깐 끊긴다**(Wi-Fi 1분 끊김).
   - 기대: 두절 판정 시간(`UNREACHABLE_MS`) 전에는 빌드를 멈추지 않는다.
   - → Task 8 시험 `network failures shorter than UNREACHABLE_MS do not end the session`
5. **단계마다 Ctrl+C.**
   - 시점: 도우미가 푸는 중, 환경 이미지를 빌드하는 중, 빌드 중, 봉인 중.
   - 기대: 볼륨이 지워지고, 도우미 표준입력이 닫히고, 남는 것이 없다.
   - → Task 9 시험 `an interrupt in every phase removes the volume and closes the helper`

## File Structure

| 경로 | 책임 | 작업 |
|---|---|---|
| `packages/crypto/src/bundle.ts` | 봉인 형식, 결과물 키 파생 | 1 |
| `packages/server/src/db/migrations/008_build_token_purpose.sql` | 토큰 용도 열 | 2 |
| `packages/server/src/build-tokens/build-token-service.ts`, `src/http/routes/projects.ts`, `src/http/routes/build-tokens.ts` | 용도 발급, 용도별 교환 | 2 |
| `packages/edit-client/src/server-client.ts`, `src/session-monitor.ts` | 토큰·세션 클라이언트, 넓힌 감시 루프 | 3 |
| `packages/ext-protocol/src/project-config.ts` | 편집기 파서가 `targets`를 건너뜀, 공용 YAML 검사 | 4 |
| `packages/cli/package.json`, `esbuild.mjs`, `src/targets.ts`, `src/glob.ts` | CLI 패키지, `targets` 엄격 검사, glob | 5 |
| `packages/cli/guard/` | 감시(Go) | 6 |
| `packages/cli/src/helper/*.ts`, `packages/cli/helper/Dockerfile` | 도우미: 키 틀, 트리 복호화, 목록, 봉인, 풀기 | 7 |
| `packages/cli/src/docker-args.ts`, `src/timing.ts`, `src/session.ts`, `src/repo.ts`, `src/docker.ts` | 실행 부품 | 8 |
| `packages/cli/src/main.ts`, `src/build-command.ts`, `src/run-command.ts`, `src/cleanup.ts`, `src/images.ts` | 명령과 정리 | 9 |
| `examples/`, `scripts/e2e/m3a.mjs` | 예제, 실측 하네스 | 10 |

---

### Task 1: 봉인 파일 형식 v1과 결과물 키 (`@sbuild/crypto`)

근거: 설계 5.3, 4.4.

**Files:**
- Create: `packages/crypto/src/bundle.ts`
- Modify: `packages/crypto/src/index.ts`(내보내기)
- Test: `packages/crypto/test/bundle.test.ts`
- Modify: `docs/crypto.md`(새 절 "봉인 파일")
- Modify: `packages/ext-workspace/package.json`(`version` 패치 하나 올림)

**Interfaces:**
- Consumes: `DecryptionError`, `zeroize`, 기존 UUID 바이트 변환(`file-format.ts` 안의 것을 내보내지 않고 같은 규칙으로)
- Produces:

```ts
export const BUNDLE_MAGIC: Buffer;            // ASCII 'SBND'
export const BUNDLE_FORMAT_VERSION = 1;
export const BUNDLE_HEADER_LENGTH = 41;
export const BUNDLE_CHUNK_SIZE = 1_048_576;
export interface BundleHeader { projectId: string; dekVersion: number; bundleId: Buffer }
export function deriveArtifactKey(dek: Uint8Array): Buffer;
export function encodeBundleHeader(h: BundleHeader): Buffer;
export function parseBundleHeader(data: Uint8Array): BundleHeader;
export class BundleSealer {
  constructor(p: { artifactKey: Uint8Array; header: BundleHeader });
  readonly header: Buffer;                    // 41 bytes; written first
  update(plaintext: Uint8Array): Buffer[];    // sealed chunks (ciphertext ‖ tag) that are certainly not last
  final(): Buffer[];                          // the remaining chunk, flagged last
}
export class BundleOpener {
  constructor(p: { getArtifactKey: (projectId: string, dekVersion: number) => Uint8Array | undefined });
  get header(): BundleHeader | undefined;
  push(data: Uint8Array): Buffer[];           // verified plaintext only
  end(): Buffer[];                            // the final chunk's verified plaintext; throws TAMPERED when it is missing or bad
}
```

규칙(구현자가 그대로 따른다):
- **봉인하는 쪽:** 평문이 1 MiB를 **넘을** 때만 앞의 1 MiB를 마지막 아님으로 내보낸다. `final()`이 남은 1..1 MiB를 마지막으로 내보낸다. 그래서 정확한 배수도 마지막 청크가 꽉 찬 채로 표시된다. 평문이 하나도 없으면 `final()`은 `Error`다.
- **여는 쪽:** 암호문이 `1 MiB + 16`을 **넘을** 때만 앞 청크를 마지막 아님으로 푼다. `end()`는 남은 것(17..1 MiB+16바이트)을 마지막으로 풀고 그 평문을 돌려준다.
  - 그래서 호출한 쪽은 `push()`와 `end()`의 출력을 모두 써야 한다.
  - 작은 봉인 파일은 청크가 하나라, 평문이 모두 `end()`에서 나온다.
  - 남은 것이 없거나 17바이트보다 짧으면 `TAMPERED`다.
  - 마지막 청크 뒤에 덧붙은 바이트도 이 규칙으로 `TAMPERED`가 된다.
- **오류:**
  - 헤더가 짧거나 매직이 다르면 `MALFORMED`, 버전이 1이 아니면 `UNSUPPORTED_VERSION`이다.
  - 키가 없으면 `UNKNOWN_KEY`, GCM이 실패하면 `TAMPERED`다.
- **입력 검사**(`encryptFile`과 같은 종류의 예외):
  - 프로젝트 ID는 소문자 UUID다(`TypeError`).
  - 키 판은 uint32다(`RangeError`).
  - 봉인 ID는 16바이트, 키는 32바이트다(`TypeError`).
- **키 지우기:** 봉인 키는 `final()`이나 `end()` 뒤, 그리고 오류가 났을 때 `zeroize`한다. 결과물 키는 호출한 쪽의 것이다.

- [ ] **Step 1: 골든 값을 구현과 독립적으로 만든다**
  - 결과물 키: 파이썬 표준 라이브러리의 RFC 5869 계산으로 낸다.
    ```sh
    py -3 -c "import hmac,hashlib;prk=hmac.new(b'',bytes([0x11])*32,hashlib.sha256).digest();print(hmac.new(prk,b'sbuild artifact v1\x01',hashlib.sha256).hexdigest())"
    ```
  - 봉인 파일 바이트: `bundle.ts`를 쓰지 않는 한 번짜리 Node 스크립트로 낸다. `hkdfSync`와 `createCipheriv('aes-256-gcm')`을 직접 부른다.
    - 입력: 결과물 키 = 위 값, 프로젝트 `00000000-0000-4000-8000-000000000001`, 키 판 `3`, 봉인 ID `0x22×16`, 평문 UTF-8 `sbuild bundle golden`.
    - 청크는 하나이고 nonce 끝 바이트는 `0x01`이다.
  - 두 16진 문자열을 시험에 상수로 넣는다. 스크립트는 커밋하지 않는다.

- [ ] **Step 2: 실패하는 시험을 쓴다** — `packages/crypto/test/bundle.test.ts`

```ts
test('deriveArtifactKey is HKDF-SHA256 over the DEK with info "sbuild artifact v1" and an empty salt', ...)
  // expect(deriveArtifactKey(Buffer.alloc(32, 0x11)).toString('hex')).toBe(GOLDEN_ARTIFACT_KEY_HEX)
test('a sealed bundle matches the golden bytes', ...)
  // Buffer.concat([s.header, ...s.update(pt), ...s.final()]).toString('hex') === GOLDEN_BUNDLE_HEX
test.each([1, CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK, 2 * CHUNK + 5])('round trips %i bytes fed in uneven pieces', ...)
  // pieces of 7, 65_537 and the rest; opener fed in pieces of 1_000; push() outputs plus end() output equal the input
test('a single-chunk bundle yields all of its plaintext from end()', ...)
  // push() returns no plaintext for a bundle of one chunk; end() returns all of it
test('sealing an empty payload throws', ...)
test('a bundle cut at a chunk boundary is TAMPERED', ...)      // 2*CHUNK+5 bytes, drop the last chunk
test('bytes appended after the final chunk are TAMPERED', ...)  // both a full and a short final chunk
test('swapped chunks are TAMPERED', ...)
test('a changed bundle id is TAMPERED and an unknown key version is UNKNOWN_KEY', ...)
test('a bundle of another project is UNKNOWN_KEY when the lookup is keyed by project and TAMPERED when it is not', ...)
test('a DEK does not open a bundle and an artifact key does not open a v1 file', ...)
test('parseBundleHeader rejects short input and a wrong magic as MALFORMED and version 2 as UNSUPPORTED_VERSION', ...)
test('isEncrypted is false for a bundle', ...)
```

- [ ] **Step 3: 실패를 확인한다**
  - 실행: `pnpm --filter @sbuild/crypto test test/bundle.test.ts`
  - 기대: FAIL(`bundle.js`를 찾지 못함)

- [ ] **Step 4: `packages/crypto/src/bundle.ts`를 구현하고 `index.ts`에서 내보낸다**
  - HKDF는 `crypto.hkdfSync`다. 돌려받은 `ArrayBuffer`는 `Buffer.from(ab)`(복사 없이 같은 메모리를 보는 뷰)로 감싼다. 그래야 그 `Buffer`를 `zeroize`하면 키 바이트가 지워진다.
  - 청크 암호는 청크마다 새 `createCipheriv`/`createDecipheriv`(`setAAD(header)`)를 쓴다.

- [ ] **Step 5: 통과를 확인한다**
  - 실행: `pnpm --filter @sbuild/crypto test`, `pnpm --filter @sbuild/crypto typecheck`
  - 기대: 모두 PASS. 기존 골든 벡터 시험도 그대로다.

- [ ] **Step 6: 문서와 버전**
  - `docs/crypto.md`에 "봉인 파일" 절을 더한다. 상수 표, 키 파생, 청크·nonce 규칙, 오류 코드, "저장소에서 보이는 것"과 같은 방식의 노출 목록(설계 L6)을 적는다.
  - `packages/ext-workspace/package.json`의 버전을 패치 하나 올린다.

- [ ] **Step 7: 커밋**

```bash
git add packages/crypto/src/bundle.ts packages/crypto/src/index.ts packages/crypto/test/bundle.test.ts docs/crypto.md packages/ext-workspace/package.json
git commit -m "feat(crypto): 봉인 파일 형식 v1과 결과물 키를 더한다 (M3-A Task 1)"
```

### Task 2: 서버 — 빌드 토큰 용도와 실행 교환

근거: 설계 5.4.

**Files:**
- Create: `packages/server/src/db/migrations/008_build_token_purpose.sql`
- Modify: `packages/server/src/build-tokens/build-token-service.ts`
- Modify: `packages/server/src/http/routes/projects.ts`(발급 라우트)
- Modify: `packages/server/src/http/routes/build-tokens.ts`(교환 라우트)
- Test: `packages/server/test/build-token-service.test.ts`, `test/http-projects.test.ts`, `test/http-session-epoch.test.ts`, `test/migrate.test.ts`
- Modify: `docs/server.md`

**Interfaces:**
- Consumes: `deriveArtifactKey(dek: Uint8Array): Buffer`(Task 1)
- Produces:

```ts
export type BuildTokenPurpose = 'build' | 'run';
// BuildTokenService
issue(userId: string, projectId: string, sessionEpoch: number, purpose: BuildTokenPurpose): Promise<{ token: string; expiresAt: string }>;
export interface RedeemedBuildToken extends BuildTokenOwner { sessionEpoch: number; purpose: BuildTokenPurpose }
```

- **발급 바디:** `z.object({ purpose: z.enum(['build', 'run']).optional() }).strict()`로 `req.body ?? {}`를 검사한다.
  - 바디가 없거나 `{}`면 `build`다. 다른 값이나 남는 필드는 `400 BAD_REQUEST`다.
- **교환 응답:**
  - `build`: `{ projectId, purpose: 'build', nameKey, keys }`
  - `run`: `{ projectId, purpose: 'run', artifactKeys: [{ version, key, status }] }`
  - `run`에서는 이름 키를 아예 읽지 않는다. 파생한 버퍼는 base64로 바꾼 뒤 `zeroize`한다.
- **감사:**
  - 발급의 ok·denied detail에 `purpose`를 더한다.
  - 교환 ok는 `build`면 `{ purpose, versions, nameKey: true }`, `run`이면 `{ purpose, versions }`다.
  - 교환 denied의 `{ reason }`은 그대로다.

마이그레이션 내용:

```sql
-- What a build token unlocks: 'build' redeems to the data keys and the name key, 'run' only to the
-- artifact keys derived from the data keys (M3-A). Tokens issued before this migration are build tokens.
ALTER TABLE build_tokens ADD COLUMN purpose text NOT NULL DEFAULT 'build' CHECK (purpose IN ('build', 'run'));
```

- [ ] **Step 1: 실패하는 시험을 쓴다**
  - `build-token-service.test.ts`:
    - `issue stores the purpose and redeem returns it` — `run`으로 발급하면 교환 결과가 `{ userId, projectId, sessionEpoch: 0, purpose: 'run' }`다.
    - 기존 `svc.issue(` 호출 모두와 `projects.ts`의 발급 호출이 용도를 넘긴다(시험은 `'build'`). 교환 결과를 정확히 비교하는 단언에는 `purpose: 'build'`를 더한다.
  - `http-projects.test.ts`:
    - `a run token redeems to the artifact keys of every readable version and nothing else`
      - 한 번 돌려 판 1(readonly)과 판 2(active)를 만든다.
      - `Object.keys(body).sort()`는 `['artifactKeys', 'projectId', 'purpose']`다.
      - 각 `Buffer.from(key, 'base64')`가 그 판 원래 DEK의 `deriveArtifactKey`와 같고, `status`도 맞는다.
    - `issue accepts no body, {} and a purpose and rejects anything else`
      - 바디 없음 → 201이고 DB의 `purpose`는 `build`다. `{}`도 `build`다.
      - `{ purpose: 'run' }`은 `run`이다.
      - `{ purpose: 'deploy' }`와 `{ purpose: 'run', x: 1 }`은 400이다.
      - `Content-Type: application/json`에 빈 바디도 400이다(`docs/server.md` "공통 HTTP").
    - 기존 `build token redeems once with all readable keys`를 고친다. 키 목록 단언(`['keys', 'nameKey', 'projectId']`)에 `purpose`를, 감사 detail 단언(`{ versions, nameKey: true }`)에 `purpose: 'build'`를 더한다.
    - 기존 `audit log never contains key material or build tokens`를 실행 토큰으로도 돌린다. detail은 위 모양이고, 어떤 행에도 키의 base64가 없다.
    - `the run redeem zeroes the DEKs it read` — `keyService.getReadableProjectKeys`를 감싸 돌려준 버퍼를 잡아 두고, 응답 뒤 모두 0인지 본다.
  - `http-session-epoch.test.ts`:
    - `a run token issued before sessions/revoke cannot be redeemed` — 401 `BUILD_TOKEN_INVALID`, 감사 `reason: sessions_revoked`.
  - `migrate.test.ts`: 목록에 `'008_build_token_purpose.sql'`을 더한다.

- [ ] **Step 2: 실패를 확인한다**
  - 실행: `pnpm dev:db`, 그다음 `pnpm --filter @sbuild/server exec vitest run test/build-token-service.test.ts test/http-projects.test.ts test/http-session-epoch.test.ts test/migrate.test.ts`
  - 기대: 새 시험이 FAIL(`purpose` 열 없음, 응답에 `artifactKeys` 없음)

- [ ] **Step 3: 마이그레이션, 서비스, 두 라우트를 구현한다.** `run` 갈래도 지금의 `try/finally`(DEK를 지우는 곳) 안에 둔다. 파생한 버퍼도 base64로 바꾼 뒤 지운다.

- [ ] **Step 4: 통과를 확인한다**
  - 실행: `pnpm --filter @sbuild/server exec vitest run --maxWorkers=4 --exclude test/lockout.test.ts`, 그다음 `pnpm --filter @sbuild/server exec vitest run test/lockout.test.ts`, `pnpm --filter @sbuild/server typecheck`
  - 기대: 모두 PASS

- [ ] **Step 5: `docs/server.md`를 고친다**
  - 프로젝트 표의 발급·교환 행: 바디, 두 응답, 감사 detail.
  - 교환 문단에 "실행 토큰은 DEK·이름 키를 돌려주지 않는다"를 적는다.

- [ ] **Step 6: 커밋**

```bash
git add packages/server/src packages/server/test docs/server.md
git commit -m "feat(server): 빌드 토큰에 용도를 두고 실행 토큰은 결과물 키만 돌려준다 (M3-A Task 2)"
```

### Task 3: `@sbuild/edit-client` — 토큰 발급·교환과 CLI 세션 확인

근거: 설계 5.6의 3번, 5.9 "세션 확인".

**Files:**
- Modify: `packages/edit-client/src/server-client.ts`, `src/session-monitor.ts`, `src/index.ts`
- Test: `packages/edit-client/test/server-client.test.ts`, `test/session-monitor.test.ts`, `packages/server/test/edit-client-contract.test.ts`

**Interfaces:**
- Consumes: Task 2의 HTTP 계약
- Produces:

```ts
export type BuildTokenPurpose = 'build' | 'run';
export interface KeyVersion { version: number; key: Buffer; status: 'active' | 'readonly' }
export type RedeemedBuildToken =
  | { purpose: 'build'; projectId: string; nameKey: Buffer; keys: KeyVersion[] }
  | { purpose: 'run'; projectId: string; artifactKeys: KeyVersion[] };
export interface LoginTokens { accessToken: string; accessExpiresAt: string; refreshToken: string; refreshExpiresAt: string }
// ServerClient
login(email: string, password: string, totp: string): Promise<LoginTokens>;   // was { accessToken, refreshToken }; fields only added
refresh(refreshToken: string): Promise<LoginTokens>;
me(accessToken: string): Promise<{ id: string; role: string }>;           // the email in the reply is dropped
issueBuildToken(accessToken: string, projectId: string, purpose: BuildTokenPurpose): Promise<{ token: string; expiresAt: string }>;
redeemBuildToken(token: string): Promise<RedeemedBuildToken>;
// session-monitor.ts
export interface SessionStatus { expiresAt: string; expiresInSec: number }
export type EndClassifier = (code: string) => 'revoked' | 'expired' | undefined;
export class SessionMonitor<S extends SessionStatus = HeartbeatStatus> {
  constructor(p: { heartbeat: () => Promise<S>; clock?: MonitorClock; intervalMs?: number; unreachableMs?: number; classify?: EndClassifier });
}
```

- **교환 해석:**
  - 키는 base64 32바이트여야 한다. 어긋나면 `bad()`이고, 그 전에 해석한 키 버퍼를 `zeroize`한다.
  - `status`는 `active`·`readonly`만, `purpose`는 둘 중 하나만 받는다.
- **`classify` 기본값:** 지금의 편집 세션 코드 분류다. 그래서 `sbuild-ui`의 동작은 그대로다.

- [ ] **Step 1: 실패하는 시험을 쓴다**
  - `server-client.test.ts`(fetch 흉내):
    - `redeemBuildToken decodes a run reply into artifact keys`
    - `redeemBuildToken rejects a 31-byte key and zeroes the keys it already decoded`
    - `issueBuildToken sends the purpose in the body`
    - `me returns id and role and drops the email`
    - `login and refresh return both expiry times`
    - 기존 `login` 단언(`toEqual({ accessToken, refreshToken })`)은 네 필드 모양으로 고친다.
  - `session-monitor.test.ts`:
    - `a custom classifier ends the session as revoked on INVALID_TOKEN`
    - 기존 시험은 바꾸지 않고 그대로 통과해야 한다.
  - `edit-client-contract.test.ts`(실제 서버):
    - `edit-client issues and redeems a build token and a run token` — 판마다의 키가 서버 쪽 원래 DEK·파생 키와 같다.
    - `edit-client logs in, refreshes and reads me`

- [ ] **Step 2: 실패를 확인한다**
  - 실행: `pnpm --filter @sbuild/edit-client test`, `pnpm --filter @sbuild/server exec vitest run test/edit-client-contract.test.ts`
  - 기대: 새 시험이 FAIL

- [ ] **Step 3: 구현한다.** `SessionMonitor`는 상태 형식만 제네릭으로 바꾸고, `REVOKED_CODES`·`EXPIRED_CODE` 판단을 `classify`로 옮긴다.

- [ ] **Step 4: 통과를 확인한다**
  - 실행: 위 두 명령, 그리고 `pnpm typecheck`(`sbuild-ui`가 `login`과 `SessionMonitor`를 쓴다)
  - 기대: 모두 PASS

- [ ] **Step 5: 커밋**

```bash
git add packages/edit-client packages/server/test/edit-client-contract.test.ts
git commit -m "feat(edit-client): 빌드·실행 토큰 발급과 교환, CLI 세션 확인을 더한다 (M3-A Task 3)"
```

### Task 4: 편집기 설정 파서가 `targets`를 건너뛴다 (`@sbuild/ext-protocol`)

근거: 설계 5.2 "검사는 두 층이다". Grok에 맡길 수 있다.

**Files:**
- Modify: `packages/ext-protocol/src/project-config.ts`, `src/index.ts`
- Test: `packages/ext-protocol/test/project-config.test.ts`
- Modify: `packages/ext-workspace/package.json`(버전 패치 하나 올림)
- Modify: `docs/extension.md`("`schrodinger.yml`" 표에 `targets` 줄: 편집기는 읽지 않고, M3-A의 `sbuild` CLI가 읽는다)

**Interfaces:**
- Produces: `export function loadConfigDocument(text: string): Record<string, unknown>`
  - 파일 규칙을 한곳에서 검사한다: 64 KiB 이하, 별칭 없음, 중복 키 없음, 맵인 루트. 어긋나면 `ProjectConfigError`다.
  - `parseProjectConfig`는 이것을 쓰고, `targets` 키를 세지도 검사하지도 않는다.

- [ ] **Step 1: 실패하는 시험**
  - `the editor parser skips targets without counting or validating them`
    - 입력: `devImage: go`와 `targets: { x: { build: 42, nonsense: [1] } }`
    - 기대: `devImage`는 `go`, `unknownKeys`는 `0`, 예외 없음
  - `loadConfigDocument applies the file rules`: 64 KiB 초과, 별칭, 중복 키, 맵이 아닌 루트가 각각 `ProjectConfigError`다.
- [ ] **Step 2: 실패 확인**
  - 실행: `pnpm --filter @sbuild/ext-protocol test`
  - 기대: 새 시험 FAIL(`targets`가 모르는 키로 셈)
- [ ] **Step 3: 구현.** 기존 검사를 `loadConfigDocument`로 옮기고 `targets`를 건너뛴다.
- [ ] **Step 4: 통과 확인**
  - 실행: `pnpm --filter @sbuild/ext-protocol test`, `pnpm typecheck`
  - 기대: PASS
- [ ] **Step 5: 커밋**

```bash
git add packages/ext-protocol packages/ext-workspace/package.json docs/extension.md
git commit -m "feat(ext-protocol): 편집기 설정 파서가 targets를 건너뛴다 (M3-A Task 4)"
```

### Task 5: CLI 패키지, `targets` 엄격 검사, glob

근거: 설계 5.2, 5.11.

**Files:**
- Create:
  - `packages/cli/package.json`: `@sbuild/cli`, `0.1.0`, `private: true`, `type: module`, `bin: { "sbuild": "dist/sbuild.mjs" }`, `files: ["dist"]`.
    - 런타임 의존성은 없다. `@sbuild/crypto`, `@sbuild/edit-client`, `@sbuild/ext-protocol`은 esbuild가 묶으므로 개발 의존성(`workspace:*`)에 둔다. 그래야 `npm pack` 파일이 발행되지 않은 패키지를 찾지 않는다.
    - 개발 의존성: 위 셋과 `esbuild`(`sbuild-ui`와 같은 버전), `typescript`, `vitest`, `@types/node`.
  - `packages/cli/tsconfig.json`, `packages/cli/vitest.config.ts`: `edit-client`와 같은 모양이다.
  - `packages/cli/esbuild.mjs`: `src/main.ts`를 `dist/sbuild.mjs` 하나로 묶는다(ESM, node22, 첫 줄 `#!/usr/bin/env node`). 이 작업의 `main.ts`는 `--version`만 한다.
  - `packages/cli/src/targets.ts`, `packages/cli/src/glob.ts`
- Test: `packages/cli/test/targets.test.ts`, `packages/cli/test/glob.test.ts`
- Modify:
  - `README.md`·`README.ko.md`: 저장소 배치에 `packages/cli` 한 줄
  - `AGENTS.md`: 명령에 `--filter @sbuild/cli`

**Interfaces:**
- Consumes: `loadConfigDocument`(Task 4), `normalizeRelPath`
- Produces:

```ts
// targets.ts
export interface BuildSection { dockerfile: string; command: string[]; artifacts: string[]; caches: string[]; writable: string[]; network: boolean; memoryBytes: number }
export interface RunSection { dockerfile: string; command: string[]; ports: number[]; env: Record<string, string>; writable: string[] }
export interface Target { name: string; dir: string /* '' = repository root */; build: BuildSection; run: RunSection }
export class TargetsConfigError extends Error { readonly item: string }   // message names the key path, never a value
export function parseTargets(text: string): Map<string, Target>;
export function selectTarget(targets: Map<string, Target>, name: string | undefined): Target;
// glob.ts
export function validateGlob(pattern: string): void;                     // throws TargetsConfigError
export function compileGlob(pattern: string): (relPath: string) => boolean;
```

`parseTargets` 규칙(설계 5.2, 빈 곳은 계획이 정한다):
- **`targets`:**
  - 없거나 비면 오류다. `targets` 밖의 키는 보지 않는다(편집기가 본다).
  - 대상 이름은 `^[a-z0-9][a-z0-9-]{0,31}$`다. **[계획 결정]** 설계는 "소문자·숫자·하이픈, 1–32자"다. 첫 글자 하이픈만 막는데, CLI 옵션과 헷갈리지 않게 하려는 것이다.
- **경로:**
  - `dir`이 없거나 `.`이면 `''`이고, 그 밖에는 `normalizeRelPath`를 거친다.
  - `dockerfile`은 필수이고 `normalizeRelPath`를 거친다.
- **배열:**
  - `command`: 1–256개, 각 1–4096자의 문자열.
  - `artifacts`: 1–64개, 각각 `validateGlob`.
  - `caches`·`writable`: 각 0–32개의 절대 경로. `/`, `..`, 빈 조각, `/work`·`/app`과 그 아래는 거부한다.
- **값:**
  - `network`: 불리언, 기본 `true`.
  - `memory`: `<정수><k|m|g>`(대소문자 무관), 64m–64g, 기본 `2g`. **[계획 결정]** 설계 10장에서 계획에 맡긴 값이다.
  - `run.ports`: 1–65535의 서로 다른 정수, 16개 이하.
  - `run.env`: 키는 `^[A-Za-z_][A-Za-z0-9_]*$`이고 `SBUILD_`로 시작할 수 없다(M2의 바꾼 이미지 규칙과 같다). 값은 문자열이고, 64개 이하.
- **모르는 키:** `targets` 안 어디서든 오류다. `item`은 `targets.api.build.netwrok` 같은 경로다.
- **`selectTarget`:** 이름이 없을 때 대상이 하나면 그것이다. 여럿이면 오류(`target name required`)이고, 모르는 이름도 오류다.

`compileGlob` 규칙(설계 5.2 문법):
- 조각 단위로 맞춘다. `*`는 한 조각 안의 0자 이상, `?`는 한 글자이고, 조각 전체가 `**`이면 0개 이상의 조각이다.
- 대소문자를 구분하고, 점으로 시작하는 이름도 맞는다. `[`·`{`는 글자 그대로다.
- glob 문자가 없는 패턴은 그 경로이거나 그 아래(`P/…`)다.
- `validateGlob`은 다음을 거부한다: 빈 문자열, `/`로 시작, `\`, 빈 조각, `.`·`..` 조각.

- [ ] **Step 1: 실패하는 시험을 쓴다**
  - `glob.test.ts`: `matches the design grammar` — `[패턴, 경로, 기대]` 표로 쓴다.
    ```
    ['target/release/hello', 'target/release/hello', true]
    ['out/**', 'out/app/__main__.py', true]
    ['out/**', 'outx/a', false]
    ['*.py', 'a.py', true]
    ['*.py', 'd/a.py', false]
    ['**/*.py', 'a.py', true]
    ['**/*.py', 'd/e/a.py', true]
    ['?.txt', 'a.txt', true]
    ['?.txt', 'ab.txt', false]
    ['A.txt', 'a.txt', false]
    ['*', '.env', true]
    ['out', 'out/a/b', true]
    ['out', 'outer', false]
    ```
  - `glob.test.ts`: `validateGlob rejects '', '/abs', 'a/../b', 'a//b' and 'a\\b'`
  - `targets.test.ts`:
    - `parses the design example` — 설계 5.2의 YAML이 기대한 `Target` 둘이 된다.
    - `an omitted dir and '.' both mean the root`
    - `unknown keys anywhere in targets are errors naming the key path`
    - `rejects caches under /work or /app, SBUILD_ env keys, bad ports and memory outside 64m-64g`
    - `a leading hyphen in a target name is rejected`
    - `selectTarget needs a name only when there are several targets`

- [ ] **Step 2: 실패를 확인한다**
  - 실행: `pnpm install`, `pnpm --filter @sbuild/cli test`
  - 기대: FAIL(모듈 없음)

- [ ] **Step 3: 구현한다.**

- [ ] **Step 4: 통과를 확인한다**
  - 실행: 위 명령, `pnpm --filter @sbuild/cli build`, `pnpm typecheck`
  - 기대: PASS이고 `packages/cli/dist/sbuild.mjs --version`이 `0.1.0`을 찍는다.

- [ ] **Step 5: 커밋**

```bash
git add packages/cli README.md README.ko.md AGENTS.md pnpm-lock.yaml
git commit -m "feat(cli): CLI 패키지와 targets 설정 검사를 더한다 (M3-A Task 5)"
```

### Task 6: 감시 `sbuild-guard` (Go 정적 바이너리)

근거: 설계 4.7, 5.9 "감시", 스파이크 S5.

**Files:**
- Create: `packages/cli/guard/go.mod`(module `sbuild-guard`, `go 1.24`), `packages/cli/guard/main.go`, `packages/cli/guard/guard.go`, `packages/cli/guard/guard_test.go`(셋 다 `//go:build linux`)
- Create: `packages/cli/scripts/build-guard.mjs`
  - `GOOS=linux CGO_ENABLED=0 go build -trimpath -ldflags="-s -w"`를 `amd64`·`arm64`로 돌린다.
  - 결과는 `packages/cli/dist/guard/sbuild-guard-linux-{amd64,arm64}`(0755)다.
- Modify:
  - `packages/cli/package.json`: `build:guard` 스크립트(`node scripts/build-guard.mjs`). 루트 `pnpm build`에는 넣지 않는다. 그래야 Go가 없는 환경에서도 루트 빌드가 돈다.
  - `.github/workflows/ci.yml`의 `test` 잡: `actions/setup-go`(`go-version-file: packages/cli/guard/go.mod`), `go test ./...`(작업 폴더 `packages/cli/guard`), `pnpm --filter @sbuild/cli run build:guard`
  - `AGENTS.md`: 명령에 감시 시험 한 줄, "CLI를 패키징하거나 감시를 고치려면 Go가 있어야 한다"

**Interfaces:**
- Produces(컨테이너 안 명령 계약):

```
sbuild-guard [-deadline <duration>] [-grace <duration>] -- <cmd> [args...]
stdin lines: "ping" resets the deadline; "stop" stops; EOF stops at once
stop: one stderr line "sbuild-guard: stop <eof|stop|deadline|signal>", SIGTERM to the child's process group,
      SIGKILL after -grace, exit 143
child: its own process group, stdin /dev/null, stdout/stderr inherited; when it exits by itself the guard
       exits with its code (128+signal when signalled)
no command: exit 2
```

- 시험할 수 있게 `func run(args []string, stdin io.Reader, stderr io.Writer, signals <-chan os.Signal) int`로 나누고, `main`은 이것만 부른다.

- [ ] **Step 1: 실패하는 시험을 쓴다** — `guard_test.go`. 자식은 `sh -c …`이고, 시간 상한은 각 1–3초다.
  - `TestExitCodePassesThrough`: `exit 7` → 7
  - `TestEOFStopsChild`: 표준입력을 닫으면 1초 안에 143
  - `TestDeadlineStopsChild`: 시한 200ms, 신호 없음 → 143
  - `TestPingKeepsChildAlive`: 시한 200ms, 50ms마다 `ping`을 500ms 동안 보낸다 → 아직 살아 있다. 그다음 `stop` → 143
  - `TestGraceThenKill`: `trap "" TERM; sleep 30`, 유예 200ms → 1초 안에 143
  - `TestSignalStopsChild`: `signals` 채널에 SIGTERM → 143, stderr에 `stop signal`
  - `TestChildStdinIsDevNull`: `read x; echo rc=$?` → 출력에 `rc=1`
  - `TestNoCommandIsUsageError`: → 2

- [ ] **Step 2: 실패를 확인한다**
  - 실행: CI(ubuntu)에서는 `packages/cli/guard`의 `go test ./...`다. 로컬 Windows에서는 `docker run --rm --label project=SchrodingerBuild --mount type=bind,src=<저장소>/packages/cli/guard,dst=/g -w /g golang:1.24-alpine go test ./...`로 돌리고, 끝나면 메모리를 회수한다. 컴파일만 볼 때는 `GOOS=linux go vet ./...`다.
  - 기대: FAIL(`run` 없음)

- [ ] **Step 3: 구현한다.** 스파이크 시제품의 동작을 그대로 옮긴다(위 계약).

- [ ] **Step 4: 통과를 확인한다**
  - 실행: Linux에서 `go test ./...`, 그리고 `pnpm --filter @sbuild/cli run build:guard`
  - 기대: PASS이고, `dist/guard/`에 두 바이너리가 있다.

- [ ] **Step 5: 커밋**

```bash
git add packages/cli/guard packages/cli/scripts/build-guard.mjs packages/cli/package.json .github/workflows/ci.yml AGENTS.md
git commit -m "feat(cli): 빌드·앱 컨테이너의 감시 sbuild-guard를 더한다 (M3-A Task 6)"
```

### Task 7: 도우미 — 트리 복호화, 봉인, 풀기

근거: 설계 5.5, 5.3 목록 규칙, #52(설계 12장).

**Files:**
- Create: `packages/cli/src/helper/frame.ts`, `tree.ts`, `payload.ts`, `seal.ts`, `unseal.ts`, `main.ts`
- Create: `packages/cli/helper/Dockerfile`
  - `FROM node:22-slim`. 정확한 태그나 다이제스트로 고정한다.
  - `COPY helper.mjs /opt/sbuild/helper.mjs`, `ENTRYPOINT ["node", "/opt/sbuild/helper.mjs"]`, `LABEL io.sbuild=1`
- Modify: `packages/cli/esbuild.mjs`(`src/helper/main.ts`를 `dist/helper/helper.mjs`로 묶고, Dockerfile을 `dist/helper/`로 복사)
- Test: `packages/cli/test/helper-frame.test.ts`, `helper-tree.test.ts`, `helper-payload.test.ts`, `helper-seal.test.ts`, `helper-unseal.test.ts`, `helper-main.test.ts`

**Interfaces:**
- Consumes: Task 1의 `BundleSealer`·`BundleOpener`·`deriveArtifactKey`, Task 5의 `compileGlob`, `decryptName`·`decryptFile`·`normalizeRelPath`·`zeroize`
- Produces:

```ts
// frame.ts — stdin starts with: uint32 BE total length ‖ frame; then newline-delimited commands
export interface RunManifest { dockerfile: string /* the run Dockerfile text, at most 64 KiB */; command: string[]; ports: number[]; env: Record<string, string>; writable: string[] }
export interface SealSettings { target: string; dir: string; artifacts: string[]; run: RunManifest; source: { commit: string; dirty: boolean }; outputName: string }
export interface BuildFrame { mode: 'build'; projectId: string; activeVersion: number; pingDeadlineSec: number; deks: { version: number; key: Buffer }[]; nameKey: Buffer; seal: SealSettings }
export interface UnsealFrame { mode: 'unseal'; projectId: string; pingDeadlineSec: number; artifactKeys: { version: number; key: Buffer }[]; bundleName: string }
export function encodeFrame(f: BuildFrame | UnsealFrame): Buffer;   // keys as raw bytes after a JSON part that holds no key
export function decodeFrame(data: Buffer): BuildFrame | UnsealFrame;
// tree.ts
export class TreeError extends Error { readonly code: 'DECRYPT_FAILED' | 'SOURCE_CHANGED'; readonly failed: number }
export function decryptTree(p: { cipherRoot: string; plainRoot: string; projectId: string; nameKey: Uint8Array; getKey: KeyLookup }): Promise<{ files: number; bytes: number; skipped: number }>;
// payload.ts
export interface Manifest { v: 1; target: string; createdAt: string; source: { commit: string; dirty: boolean; buildImage: string }; files: { path: string; mode: 0o644 | 0o755; size: number }[]; run: RunManifest }
export function encodePayloadHead(m: Manifest): Buffer;             // uint32 BE length ‖ UTF-8 JSON
export type PayloadEvent = { kind: 'manifest'; manifest: Manifest } | { kind: 'data'; index: number; bytes: Buffer } | { kind: 'fileEnd'; index: number };
export class PayloadReader { push(data: Buffer): PayloadEvent[]; end(): void }
// seal.ts
export function collectArtifacts(root: string, patterns: string[]): Promise<Manifest['files']>;
export function sealTo(p: { root: string; outDir: string; outputName: string; artifactKey: Uint8Array; header: BundleHeader; manifest: Omit<Manifest, 'files'> }): Promise<{ files: number; bytes: number }>;
// unseal.ts
export function unsealTo(p: { bundlePath: string; appRoot: string; getArtifactKey: (projectId: string, v: number) => Uint8Array | undefined }): Promise<{ manifest: Manifest; files: number; bytes: number }>;
// main.ts
export function runHelper(io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; paths: { cipher: string; work: string; sealed: string; bundleDir: string; app: string } }): Promise<number>;
```

**트리 규칙**(#52에서 옮긴다):
- 건너뛰는 것: 루트의 `.git`, 어디서든 `.sbtmp-*`. 심볼릭 링크는 따라가지 않고 `skipped`로 센다.
- 실패로 세는 것: 이름이나 내용을 풀지 못한 파일, 다른 프로젝트의 파일, 키가 없는 파일, 암호문이 아닌 파일. 하나라도 있으면 `DECRYPT_FAILED`다.
- 목록에 있던 항목이 읽을 때 없으면(ENOENT) `SOURCE_CHANGED`다(Review Focus 1).
- 풀어 쓴 파일은 `0644`다. 파일 형식 v1에는 실행 비트가 없다. 그래서 빌드 명령에서 스크립트는 `sh <파일>`로 부른다(`docs/cli.md`에 적는다).
- 메시지에는 개수만 넣는다.

**목록 규칙**(설계 5.3):
- `v` 1, `path`는 `normalizeRelPath`. 중복(NFC로 맞춘 뒤 포함)과 다른 경로의 부모인 파일은 거부한다.
- `mode`는 420이나 493, `size`는 0 이상의 정수다.
- 크기의 합이 본문 길이와 같아야 한다.
- 목록 JSON은 1 MiB 이하, 파일은 100000개 이하다. **[계획 결정]** 설계 10장에서 맡긴 상한이다. **[2026-12-27 덧붙임]** 100000개는 1 MiB에 담기지 않아 봉인할 때의 상한을 20000개로 바꿨다(설계 5.3).

**봉인:**
- `collectArtifacts`는 일반 파일만 모은다. 심볼릭 링크는 오류다. 맞는 것이 없는 패턴은 "몇 번째 패턴"으로 오류를 낸다.
- `collectArtifacts`는 결과물 파일의 실제 모드를 읽는다. 실행 비트가 하나라도 있으면 `0o755`, 아니면 `0o644`다(설계 5.3). 소스 트리를 풀 때의 `0644`와는 다르다. 빌드가 만든 실행 파일은 실행 비트를 갖고 나와야 한다.
- `.partial`에 쓴 뒤 이름을 바꾼다. 거부되면 100ms 간격으로 20번까지 다시 시도하고, 끝내 실패하면 `.partial`을 지우고 실패한다.

**풀기:** 실패하면 `/app`을 비운다.

**`runHelper` 순서:**
- 키 틀을 해석한 뒤에는 표준입력에서 받은 원래 바이트를 0으로 채운다.
- 키 틀 다음의 명령 줄은 도착하는 대로 처리한다. 트리를 푸는 중에도 그렇다.
  - `ping`은 시한을 늘린다.
  - `abort`와 EOF는 어느 단계에서든 작업을 멈추고, 키를 지우고, 1로 끝난다.
  - 키 틀의 `pingDeadlineSec`(CLI의 `GUARD_DEADLINE_S`) 안에 `ping`이 오지 않아도 같다.
  - 까닭: CLI가 멈추면 감시는 빌드·앱 컨테이너를 끝내지만, 도우미가 볼륨을 붙들고 있으면 평문이 남는다. 도우미가 끝나야 볼륨이 풀린다(Grok 교차 검증).
- build 모드:
  1. 키 틀을 읽고 트리를 푼다.
  2. active 판의 결과물 키를 파생한 뒤 DEK와 이름 키를 `zeroize`한다.
  3. `{"event":"ready","files":n,"bytes":m}`을 보낸다.
  4. `seal <빌드 이미지 ID>`를 받으면 그 ID를 목록의 `source.buildImage`에 넣어 봉인하고 `{"event":"sealed","file":…,"files":…,"bytes":…}`을 보낸다. 0으로 끝난다. 이미지 ID를 키 틀이 아니라 이 명령으로 받는 것은, 빌드 환경 이미지가 도우미를 띄운 뒤에 만들어질 수 있어서다.
  5. `abort`나 EOF면 키를 지우고 1로 끝난다.
- unseal 모드:
  1. 키 틀을 읽고 푼다.
  2. 키를 지우고 `{"event":"ready","files":n,"bytes":m,"run":{…}}`를 보낸다.
  3. `release`면 0, EOF면 1로 끝난다.
- 오류는 `{"event":"error","code":…}`이고 메시지에 이름을 넣지 않는다.

- [ ] **Step 1: 실패하는 시험을 쓴다.** 모두 Docker 없이 임시 폴더에서 돈다. 암호문 트리는 시험 안에서 `encryptPath`·`encryptFile`로 만든다.
  - `helper-frame.test.ts`:
    - `a frame round trips and its JSON part holds no key bytes`
    - `a truncated frame is rejected`
    - `keys containing 0x0A and 0x0D round trip and are not read as command lines`
  - `helper-tree.test.ts`:
    - `decrypts nested and Korean names`
    - `skips .git, .sbtmp- files and symlinks`
    - `a foreign-project file and a plaintext file fail as DECRYPT_FAILED with a count`
    - `a file that vanishes during the walk fails the build as SOURCE_CHANGED` — 파일 읽기를 주입한 함수로 지운다
  - `helper-payload.test.ts`:
    - `a manifest longer than one chunk and an exact multiple of the chunk size round trip` — 파일 20000개의 목록, 빈 파일 포함
    - `Korean artifact names round trip and NFC duplicates are rejected`
    - `rejects a file that is a parent of another path, a bad mode and a size mismatch`
  - `helper-seal.test.ts`:
    - `collects regular files per pattern and names the pattern that matched nothing`
    - `a symlink artifact is an error`
    - `collectArtifacts keeps an executable bit as 0o755`
    - `the partial file is renamed after retries when the rename is refused twice`
  - `helper-unseal.test.ts`:
    - `unseals with modes and the 0o755 file is executable`
    - `a bundle of another project is refused before any key lookup`
    - `a tampered bundle empties the app folder and fails TAMPERED`
  - `helper-main.test.ts`:
    - `build: ready, seal, sealed and the keys are zeroed`
    - `build: EOF before seal exits 1 and writes no bundle`
    - `unseal: ready carries the run section and release exits 0`
    - `a missing ping for the deadline ends the helper with exit 1 in every phase`
    - `abort during the tree walk stops the walk and exits 1`

- [ ] **Step 2: 실패를 확인한다**
  - 실행: `pnpm --filter @sbuild/cli test`
  - 기대: FAIL(모듈 없음)

- [ ] **Step 3: 구현한다.** #52의 `packages/decryptor/src`(브랜치 `origin/cursor/m3-decryptor-44b6`) 트리 복호화를 읽고 위 규칙으로 옮긴다. 커밋 메시지에 출처를 적는다.

- [ ] **Step 4: 통과를 확인한다**
  - 실행: `pnpm --filter @sbuild/cli test`, `pnpm --filter @sbuild/cli build`, `pnpm typecheck`
  - 기대: PASS. `dist/helper/`에 `helper.mjs`와 `Dockerfile`이 있다.

- [ ] **Step 5: 커밋, 그리고 병합 뒤 #52 닫기**

```bash
git add packages/cli
git commit -m "feat(cli): 도우미가 소스를 tmpfs에 풀고 결과물을 봉인한다 (M3-A Task 7)"
```

  - 병합 뒤 #52에 이 PR을 가리키는 댓글을 남기고 닫는다(`gh pr close 52 --comment-file …`). 브랜치는 지우지 않는다.

### Task 8: CLI 실행 부품 — Docker 인자, 시한, 세션, 클론

근거: 설계 5.6–5.9, 스파이크 S4.

**Files:**
- Create: `packages/cli/src/docker-args.ts`, `src/timing.ts`, `src/session.ts`, `src/repo.ts`, `src/docker.ts`
- Test: `packages/cli/test/docker-args.test.ts`, `timing.test.ts`, `session.test.ts`, `repo.test.ts`, `docker.test.ts`

**Interfaces:**
- Consumes: Task 3의 `ServerClient`·`SessionMonitor`·`EndClassifier`·`LoginTokens`, Task 5의 `Target`
- Produces:

```ts
// docker-args.ts — the only place container arguments are made (design 5.8)
export interface JobIds { job: string /* 12 lowercase hex */; projectId: string; createdAtSec: number }
export type GuardMount = { kind: 'bind'; source: string } | { kind: 'volume'; source: string };
export function tmpfsVolumeCreateArgs(name: string, ids: JobIds, kind: 'build' | 'run', bytes: number): string[];
export function cacheVolumeName(projectId: string, path: string): string;   // sbuild-cache-<project 8>-<sha256(path) 12>
export function helperRunArgs(p: { ids: JobIds; mode: 'build' | 'unseal'; image: string; volume: string; cipherDir?: string; sealedDir?: string; bundleDir?: string }): string[];
export function buildRunArgs(p: { ids: JobIds; image: string; volume: string; workdir: string; caches: { volume: string; path: string }[]; writable: string[]; network: boolean; guard: GuardMount; command: string[] }): string[];
export function appRunArgs(p: { ids: JobIds; image: string; volume: string; ports: { host: number; container: number; bind: string }[]; env: Record<string, string>; writable: string[]; networks: string[]; dataVolumes: { source: string; target: string }[]; guard: GuardMount; command: string[] }): string[];
export function envImageBuildArgs(tag: string, projectId: string): string[];  // ['build', '-t', tag, '--label', …, '-']; output stays on screen, the image id comes from `docker image inspect`
// timing.ts
export const SESSION_CHECK_MS = 30_000;
export const UNREACHABLE_MS = 270_000;
export const GUARD_PING_MS = 10_000;
export const GUARD_DEADLINE_S = 60;
export const GUARD_GRACE_S = 10;
export const DOCKER_STOP_TIMEOUT_S = 10;
export type CleanupPath = 'revoked' | 'expired' | 'unreachable' | 'cli-exit' | 'cli-hang';
export function worstCaseMs(path: CleanupPath): number;
// session.ts
export interface Prompter { line(prompt: string): Promise<string>; secret(prompt: string): Promise<string> }
export function terminalPrompter(input: NodeJS.ReadStream, output: NodeJS.WriteStream): Prompter;  // non-TTY input: reads three lines
export const CLI_END_CLASSIFIER: EndClassifier;   // INVALID_TOKEN, REFRESH_REUSED, USER_DISABLED -> 'revoked'
export class CliSession {
  static login(client: ServerClient, prompter: Prompter, now?: () => number): Promise<CliSession>;
  readonly accessToken: string;
  check(): Promise<SessionStatus>;   // refresh when the access token expires within 60 s, then GET /me; expiry = refreshExpiresAt
  logout(): Promise<void>;           // best effort, never throws
}
export function monitorSession(s: CliSession, onEnd: (reason: EndReason) => void, clock?: MonitorClock): SessionMonitor<SessionStatus>;
// repo.ts
export function findClone(cwd: string): Promise<{ root: string; server: string; projectId: string }>;
export function cloneHead(root: string): Promise<{ commit: string; dirty: boolean }>;
export function readEncryptedFile(root: string, nameKey: Uint8Array, relPath: string, getKey: KeyLookup): Promise<Buffer>;
// docker.ts
export interface DockerProcess { stdin: NodeJS.WritableStream; stdout: NodeJS.ReadableStream; exit: Promise<number> }
export interface DockerPort { run(args: string[], input?: string | Buffer): Promise<{ code: number; stdout: string }>; spawn(args: string[]): DockerProcess }
export function assertBindSource(path: string, kind: 'dir' | 'file'): Promise<void>;
```

**최악 시간:** `worstCaseMs`는 상수에서 계산한다.

| 경로 | 계산 | 값 |
|---|---|---|
| 폐기 | `SESSION_CHECK_MS` + `DOCKER_STOP_TIMEOUT_S` | 40 s |
| 만료 | 로컬 만료 타이머 + `DOCKER_STOP_TIMEOUT_S` | 10 s |
| 두절 | `UNREACHABLE_MS` + `DOCKER_STOP_TIMEOUT_S` | 280 s |
| CLI 종료 | EOF + `GUARD_GRACE_S` | 10 s |
| CLI 멈춤 | 감시는 `GUARD_DEADLINE_S` + `GUARD_GRACE_S`, 도우미는 `GUARD_DEADLINE_S`. 둘 중 큰 쪽 | 70 s |

**[계획 결정]** 설계가 계획에 맡긴 값이다. 세션 확인 간격과 두절 판정은 M2 `SessionMonitor`의 기본값과 같다.

- [ ] **Step 1: 실패하는 시험을 쓴다**
  - `docker-args.test.ts`:
    - `every kind carries the fixed flags of design 5.8` — 표의 플래그가 각 인자 목록에 정확히 있다.
    - `only the helper adds DAC_OVERRIDE and only the helper has network none` — `build.network: false`면 빌드도 `none`이다.
    - `build and app run under --init with the guard as entrypoint and the command after --`
    - `the app volume is read-only and ports bind 127.0.0.1 by default`
    - `binds use --mount type=bind and the bundle is mounted as its folder`
    - `names and labels come only from JobIds` — 명령, 환경 변수, 쓰기 경로에 넣은 표식 문자열이 이름·라벨 인자에 나오지 않는다.
  - `timing.test.ts`: `every cleanup path ends within 15 minutes` — 다섯 경로 모두 `≤ 900_000`이고 값이 상수에서 나온다.
  - `session.test.ts`(fetch 흉내와 가짜 시계):
    - `refreshes the access token before it expires`
    - `ends as revoked when me returns INVALID_TOKEN and refresh fails`
    - `ends as expired at refreshExpiresAt`
    - `network failures shorter than UNREACHABLE_MS do not end the session`
    - `network failures longer than UNREACHABLE_MS end the session as unreachable`
    - `a refresh retried after a lost reply ends the session as revoked`
    - `logout is best effort`
    - `a non-TTY prompter reads email, password and OTP lines`
  - `repo.test.ts`:
    - `finds the clone and its sbuild git config`
    - `fails without sbuild.projectId`
    - `readEncryptedFile finds a file by its encrypted path`
  - `docker.test.ts`: `assertBindSource rejects a missing path and a wrong kind`

- [ ] **Step 2: 실패를 확인한다**
  - 실행: `pnpm --filter @sbuild/cli test`
  - 기대: 새 시험 FAIL

- [ ] **Step 3: 구현한다.** `docker.ts`는 `execFile`(셸 없음)만 쓴다. `terminalPrompter`의 비밀번호는 TTY에서 화면에 보이지 않게 받고, 어디에도 저장하지 않는다.
  - 리프레시가 네트워크 오류면 다음 확인 때 같은 토큰으로 다시 시도한다. 서버가 이미 토큰을 돌렸다면 `REFRESH_REUSED`라 세션이 폐기로 끝난다. 안전한 쪽으로 실패하는 것이고, `docs/cli.md`에 적는다.

- [ ] **Step 4: 통과를 확인한다**
  - 실행: `pnpm --filter @sbuild/cli test`, `pnpm typecheck`
  - 기대: PASS

- [ ] **Step 5: 커밋**

```bash
git add packages/cli
git commit -m "feat(cli): Docker 인자, 시한, 로그인 세션, 클론 읽기를 더한다 (M3-A Task 8)"
```

### Task 9: `sbuild build`와 `sbuild run`

근거: 설계 5.6, 5.7, 5.9, 5.10.

**Files:**
- Create: `packages/cli/src/main.ts`(교체), `src/build-command.ts`, `src/run-command.ts`, `src/cleanup.ts`, `src/images.ts`
- Test: `packages/cli/test/build-command.test.ts`, `run-command.test.ts`, `cleanup.test.ts`, `packages/cli/test/docker.integration.test.ts`(`SBUILD_DOCKER_TESTS=1`일 때만 돈다)
- Modify:
  - `.github/workflows/ci.yml`: ubuntu 잡 하나를 더한다. `actions/setup-go`, `pnpm --filter @sbuild/cli run build:guard`, `pnpm --filter @sbuild/cli build`, `SBUILD_DOCKER_TESTS=1 pnpm --filter @sbuild/cli exec vitest run test/docker.integration.test.ts`
  - `packages/cli/package.json`: `pack:cli` 스크립트는 `build`, `build:guard`, `pnpm pack --pack-destination dist` 순서다.
- Create: `docs/cli.md`(설치, `build`·`run`, `schrodinger.yml`의 `targets`, 실행 비트 주의, 정리, 한계는 설계 9장을 가리킴)
- Modify: `docs/extension.md`(`targets` 줄이 `docs/cli.md`를 가리킨다), `AGENTS.md`(구조에 CLI 한 단락, 원천 표에 `docs/cli.md`)

**Interfaces:**
- Consumes: Task 7의 `encodeFrame`·사건 형식, Task 8 전부, Task 1의 `parseBundleHeader`
- Produces:

```ts
export interface CommandDeps { docker: DockerPort; client: (server: string) => ServerClient; prompter: Prompter; clock: MonitorClock; interrupts: { on(cb: () => void): void }; stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream; guardMount(): Promise<GuardMount>; helperImage(): Promise<string> }
export function buildCommand(p: { cwd: string; target?: string; outDir: string; rebuildEnv: boolean }, deps: CommandDeps): Promise<number>;
export function runCommand(p: { bundlePath: string; cwd: string; server?: string; publish: { host: number; container: number; bind: string }[]; env: Record<string, string>; networks: string[]; dataVolumes: { source: string; target: string }[]; args: string[]; rebuildEnv: boolean }, deps: CommandDeps): Promise<number>;
export function sweep(docker: DockerPort, projectId: string, nowSec: number): Promise<{ removed: number }>;   // unused build/run (tmpfs) volumes of this project older than 600 s; never cache volumes or containers
```

**명령줄:**
- `sbuild build [<대상>] [--out <폴더>] [--rebuild-env]`
  - `--out` 기본값은 `<클론 폴더>-sbuild-out`(클론의 형제)이다. 클론 안이면 로그인하기 전에 오류다. **[계획 결정]**
- `sbuild run <봉인 파일> [--server <URL>] [-p [<바인드>:]<호스트>:<컨테이너>] [-e K=V] [--env-file <파일>] [--network <이름>] [-v <볼륨>:<경로>] [--rebuild-env] [-- <인자>…]`
- `sbuild --version`
- 사용자 Docker 네트워크와 데이터 볼륨은 `/app`·`/work` 아래를 거부한다.

**순서:**
- 설계 5.6·5.7을 그대로 따른다.
- **로그인:** 로그인 → 발급 → 교환. 세션 확인은 `monitorSession`으로 한다. 끝나면 로그아웃한다.
- **빌드·앱:** `GUARD_PING_MS`마다 `ping\n`을 쓴다. 세션이 끝나면 `stop\n`을 쓰고 `docker stop -t DOCKER_STOP_TIMEOUT_S`를 부른다.
- **봉인:** 빌드가 성공하면 도우미에 `seal <빌드 이미지 ID>`, 실패하면 `abort`를 쓴다.
- **도우미 신호:** 도우미가 떠 있는 동안 `GUARD_PING_MS`마다 도우미에도 `ping`을 쓴다(Task 7의 시한).
- **봉인 설정:** 대상의 `run.dockerfile`을 클론에서 메모리로 복호화하고, 그 내용을 `RunManifest.dockerfile`에 넣는다(설계 5.6 4번). 실행 쪽은 이 내용으로 실행 환경 이미지를 만든다.
- **키 틀:** 쓰기가 끝난 뒤(write 콜백) 틀 버퍼와 키 원본을 모두 `zeroize`한다. 끝나기 전에 지우면 보낼 바이트가 망가진다.
- **Ctrl+C(Windows):** 같은 콘솔의 docker 클라이언트도 신호를 받아 먼저 끝날 수 있다. 그러면 감시와 도우미가 EOF로 멈춘다. CLI는 그 경우에도 볼륨 삭제와 로그아웃까지 정리를 끝낸다(실측 R5).
- **실행:** 봉인 파일 이름은 키 틀로, 그 폴더는 바인드로 넘긴다. `ready`의 `run` 절로 실행 환경 이미지를 만든다.
- **이미지:**
  - 도우미 이미지 태그는 `sbuild-helper:<CLI 버전>-<내용 해시 12자>`다(Global Constraints "버전"). 없으면 `dist/helper/`로 빌드한다.
  - 감시는 `dist/guard/`의 바이너리를 아키텍처(`docker info`)에 맞춰 바인드한다. 바이너리가 없으면 `pnpm --filter @sbuild/cli run build:guard`를 안내하고 멈춘다.
- **서버 주소(run):** `--server` → `SBUILD_SERVER` → 현재 폴더가 **같은 프로젝트**의 클론일 때만 그 git config. 다른 프로젝트의 클론이면 주소를 요구한다.

- [ ] **Step 1: 실패하는 시험을 쓴다.** 가짜 `DockerPort`와 가짜 서버로 부른 순서와 인자를 기록한다.
  - `build-command.test.ts`:
    - `builds in the design order and names the bundle <YYYYMMDDTHHMMSSZ>-<8 hex>.sbx`
    - `zeroes the frame buffer and its key copies once the frame write completes`
    - `pings the helper and the guards while the session lives`
    - `a failed build aborts the helper, removes the volume and returns the build's code`
    - `a session that ends during the build stops the build, aborts the helper and removes the volume`
    - `an interrupt in every phase removes the volume and closes the helper` — 단계는 도우미가 푸는 중, 환경 이미지 빌드 중, 빌드 중, 봉인 중이다.
    - `a second interrupt exits at once and ends every docker stdin so the guards and the helper stop`
    - `an output folder inside the clone is refused before login`
    - `a missing bind source is refused before docker run`
  - `run-command.test.ts`:
    - `runs in the design order and builds the run image from the ready event`
    - `never decrypts the bundle body itself` — 결과물 키로 `BundleOpener`를 만들지 않는다.
    - `uses the clone's server only for the same project`
    - `an interrupt stops the app and removes the volume`
    - `a data volume onto /app or /work is refused before login`
  - `cleanup.test.ts`:
    - `sweep removes only this project's unused build and run volumes older than 600 s and never touches cache volumes or containers`
  - `docker.integration.test.ts`(Linux CI):
    - 시험 안에서 랜덤 키로 암호문 클론(alpine 대상 하나: 빌드가 표식을 담은 `out/x.txt`와 `#!/bin/sh`로 시작하는 실행 파일 `out/run.sh`(0755)를 만든다. 실행 명령은 `./out/run.sh`다. 실행 비트가 봉인을 거쳐 살아 있어야 돈다)을 만든다.
    - 가짜 서버로 `build`와 `run`을 실제 Docker에서 돌린다.
    - 단언:
      - 앱 출력에 표식이 있다.
      - 봉인 파일 바이트에 표식이 없다.
      - 끝난 뒤 이 프로젝트 라벨의 컨테이너·볼륨이 0개다.
      - 러너 작업 폴더(사용자 소유)의 출력 폴더에 쓴 봉인 파일이 있다. S4의 Linux 쪽을 여기서 본다.

- [ ] **Step 2: 실패를 확인한다**
  - 실행: `pnpm --filter @sbuild/cli test`
  - 기대: 새 시험 FAIL

- [ ] **Step 3: 구현한다.** `main.ts`는 인자를 해석해 두 명령에 `CommandDeps`의 실제 구현을 넘긴다.

- [ ] **Step 4: 통과를 확인한다**
  - 실행:
    - `pnpm --filter @sbuild/cli test`, `pnpm typecheck`, `pnpm build`
    - CI의 통합 잡(로컬에서는 `docker desktop start` 뒤 `SBUILD_DOCKER_TESTS=1 pnpm --filter @sbuild/cli exec vitest run test/docker.integration.test.ts`. 끝나면 메모리를 회수한다)
    - `pnpm --filter @sbuild/cli run pack:cli`로 만든 tarball을 scratch 폴더에 `npm install --prefix <scratch> <tgz>`로 설치하고 `sbuild --version`을 돌린다. 전역 npm은 건드리지 않는다. `dist/helper/`·`dist/guard/`가 빠지면 루트 `.gitignore`의 `dist`가 적용된 것이니 `packages/cli/.npmignore`(빈 파일)를 둔다.
  - 기대: PASS. tarball에 `dist/sbuild.mjs`, `dist/helper/`, `dist/guard/`가 있다.

- [ ] **Step 5: 커밋**

```bash
git add packages/cli .github/workflows/ci.yml docs/cli.md docs/extension.md AGENTS.md
git commit -m "feat(cli): sbuild build와 sbuild run 명령을 더한다 (M3-A Task 9)"
```

### Task 10: 예제와 실측

근거: 설계 6장, 스파이크 S3 환경 항목. 예제 코드는 Grok에 맡길 수 있고, 브라우저 확인은 AntiGravity가 한다.

**Files:**
- Create: `examples/schrodinger.yml`(대상 `rust`, `go`, `python`), `examples/rust/`, `examples/go/`, `examples/python/`
  - 스파이크 시제품의 구성을 따른다.
    - Rust: `rust:1.88-alpine`, `CARGO_HOME=/cache/cargo`
    - Go: `golang:1.24-alpine`, `GOMODCACHE=/cache/gomod`
    - Python: `python:3.12-alpine`, `pip --target`과 앱 복사
  - 표식 자리는 `__SBUILD_CANARY__`다.
  - Rust는 `Cargo.lock`을 커밋하고 `--locked`로 빌드한다.
- Create: `scripts/e2e/m3a.mjs`, `docs/superpowers/reports/<측정일>-m3a-e2e.md`
- Modify:
  - `scripts/e2e/README.md`(m3a 절)
  - `docs/operations/plaintext-locations.md`: Docker 쪽에 남는 것. 환경 이미지 기록, BuildKit 빌드 기록, 캐시 볼륨(설계 L4·L5)
  - `README.md`·`README.ko.md`: 로드맵의 M3 행
- Modify: 설계 문서 6장. 실측 결과로 달라진 것이 있으면 `[M3-A 구현]` 문단으로 적는다.

**하네스 순서(`m3a.mjs`):**
1. `node scripts/e2e/onprem.mjs up`으로 서버를 띄우고, 측정 사용자와 프로젝트를 만든다. 사용자의 OTP 비밀은 하네스 메모리에만 둔다.
2. 표식을 무작위로 만들고 `examples/` 사본의 자리를 바꾼다. 같은 형식으로 암호문 저장소를 만든다(키는 `build` 토큰 교환으로 받는다). 평문 사본은 메모리나 tmpfs에서만 다루고, 커밋하지 않는다.
3. 시험 저장소에 올린다(D7): `gh repo create xzawed/sbuild-m3-testbed --private`, 그리고 push. 새 폴더에 클론하고 `git config sbuild.server`·`sbuild.projectId`를 적는다.
4. 대상마다 `sbuild build <대상>`과 `sbuild run`을 실행한다. 로그인 세 줄은 표준입력으로 넘기고, OTP는 하네스가 만든다. 실행 중에 R2를 확인한다.
5. 측정이 끝나면:
   - `onprem.mjs down`
   - 이 하네스 라벨의 Docker 자원을 정리한다.
   - 메모리를 회수한다(`vm_reclaim.py reclaim`). `RESULT` 줄을 보고서에 옮긴다.

- [ ] **Step 1: 예제를 만들고 하네스 없이 한 번 빌드해 본다**
  - 실행: `docker desktop start`, 그다음 예제 폴더마다 S3와 같은 플래그로 빌드한다.
  - 기대: 세 대상이 빌드된다.

- [ ] **Step 2: 하네스를 쓰고, 측정 항목을 단언으로 옮긴다**
  - **R1** 봉인 파일 바이트에 표식, 소스 파일 이름, 대상 이름이 없다.
  - **R2** 앱 응답이 `<언어>:<표식>`이다.
    - `curl`로 확인한다.
    - **AntiGravity**에 세 URL(`http://127.0.0.1:<포트>/`)을 넘긴다. 실제 브라우저에서 본문 글자를 확인하고 화면을 저장하게 한다. Claude가 결과를 `curl`과 대조한다.
  - **R3** `secretScan`으로 다음을 검색해 표식 0건이다: 클론, 출력 폴더, `%TEMP%`, `%LOCALAPPDATA%`.
  - **R4** Docker 쪽:
    - `docker diff`에 마운트 지점 폴더 말고는 없다(S3).
    - 환경 이미지의 `docker save`에서 표식 0건이다.
    - 캐시 볼륨에서 표식 0건이다.
    - 세 컨테이너의 `LogConfig.Type`이 `none`이다.
    - `docker inspect`에 대상 이름이 없다.
  - **R5** 정상 종료, 빌드 실패, Ctrl+C 각각의 뒤에 이 프로젝트 라벨의 컨테이너와 tmpfs 볼륨이 0개다.
  - **R6** 실행 토큰을 교환한 응답의 키 이름을 확인한다. 결과물 키로 저장소 파일을 열면 `TAMPERED`다.
  - **R7** 세션을 폐기한 뒤에는, 미리 받은 실행 토큰이 거부된다.
  - **R8** 핸드오프: 앱 실행 중에 도우미가 끝난 뒤에도 앱이 응답하고, 앱이 끝나면 볼륨 내용이 사라진다.
  - **R9** 빌드 중과 실행 중 각각에서 아래 다섯을 하고, 평문 볼륨이 사라지기까지 걸린 시간을 적는다. 각각 `worstCaseMs` 안이어야 한다.
    - 세션 폐기(관리자 API)
    - 세션 만료(측정 서버의 `REFRESH_TOKEN_TTL_SEC`를 짧게, 예: 180초)
    - 서버 연락 두절(측정 중 서버를 멈춘다)
    - CLI 강제 종료(`Stop-Process -Force`)
    - CLI 멈춤(PowerShell에서 `NtSuspendProcess`). 감시와 도우미가 모두 끝나야 한다.

- [ ] **Step 3: 측정한다.** 이 PC는 메모리가 빠듯하다. 에디터는 띄우지 않고 대상 하나씩 한다.

- [ ] **Step 4: 보고서와 문서**
  - 보고서: 측정일, 환경, R1–R9 표, 걸린 시간, 남은 문제.
  - `plaintext-locations.md`, README 로드맵. 루트 문서는 영어와 한국어를 함께 고친다.

- [ ] **Step 5: 커밋.** 측정한 날 push한다.

```bash
git add examples scripts/e2e/m3a.mjs scripts/e2e/README.md
git commit -m "feat(e2e): M3-A 예제와 실측 하네스를 더한다 (M3-A Task 10)"
git add docs/superpowers/reports docs/operations/plaintext-locations.md README.md README.ko.md docs/superpowers/specs/2026-11-27-m3a-sealed-build-run-design.md
git commit -m "docs(report): M3-A 실측 보고서 (M3-A Task 10)"
```
