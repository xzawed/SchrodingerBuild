# M17 A부 구현 계획: 빠른 시작과 맞춤 중의 저장

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 파일이 많은 저장소에서 편집이 빨리 시작되고, 전체 맞춤이 도는 동안 저장한 파일이 바로 클론에 쓰인다.

**Architecture:**
- **`sync`:** 호스트 폴더를 32개까지 나란히 읽는 작은 모듈을 둔다. 버전 훑기, 빈 작업 공간의 첫 풀기, 저장소 훑기의 미리 읽기가 그것을 쓴다. 전체 맞춤은 코루틴(`InTurns`)으로 토막을 나눠 큐에 차례를 내준다. 작업은 지금처럼 한 번에 하나다.
- **`sbuild-workspace`:** 다음 맞춤을 앞의 맞춤이 끝난 때부터 잰다.
- **CLI 도우미:** `decryptTree`가 같은 모듈로 나란히 읽는다.

**Tech Stack:** Node 22, TypeScript ESM, Vitest, pnpm. 새 npm 의존성은 없다.

**Spec:** `docs/superpowers/specs/2027-01-03-m17-large-repo-speed-design.md`(요청자 승인 2027-01-03, D1·D2 권장안). 아래의 절 번호는 이 설계의 것이다. 이 계획은 A부(5.1–5.5, 실측 E1–E4)만 다룬다. B부는 A부를 재서 요청자에게 보고한 뒤 계획을 따로 쓴다.

**스파이크:** S1과 S3을 통과했다(`docs/superpowers/reports/2027-01-03-m17-spikes.md`). 7.3의 멈춤 조건에 걸리지 않았다. 스파이크 코드는 버린다.

| Task | 무엇 | 설계 | 작업 공간 확장 |
|---|---|---|---|
| 1 | 나란히 읽는 모듈, 버전 훑기, CLI 풀기 | 5.2의 첫 항목, 5.5 | 0.3.70 |
| 2 | 전체 맞춤을 토막으로 | 5.3 | 0.3.71 |
| 3 | 훑기의 미리 읽기 | 5.2 | 0.3.72 |
| 4 | 빈 작업 공간의 첫 풀기 | 5.1 | 0.3.73 |
| 5 | 맞춤의 간격, 시작 시간 로그, 문서 | 5.4 | 0.3.74 |
| 6 | 실측 하네스 | 7.2 | – |
| 7 | 실측 E1–E4, 보고서 | 7.2 | – |

**순서:** 2 → 3 → 4는 차례로 한다(같은 `engine.ts`, 3은 2의 차례 나누기 위에 선다). 1은 3보다 먼저다. 5와 6은 4와 나란히 할 수 있다. 판 번호는 이 순서일 때의 값이고, 병합할 때 비어 있는 다음 번호를 쓴다.

## 계획에서 정한 값

설계가 비워 둔 것과 스파이크에서 달리 정한 것이다. 설계의 글과 달라지는 것은 **굵게** 적었고, 그 작업의 PR이 해당 절에 `**[M17 구현]**` 문단으로 옮긴다. 모두 **[설계자 판단]**이나 **[구현자 재량]**의 범위이고, 요청자 결정(D1, D2)은 바꾸지 않는다.

| 무엇 | 정한 것 | 근거 |
|---|---|---|
| **미리 읽어 두는 개수** | 32개(설계는 256개) | 시간이 같다. 호스트가 바꾼 것을 놓치는 창이 32개 앞까지로 준다. 지금의 시험 하나는 맞춤을 끊었을 때 연 파일이 50개보다 적은지 본다 |
| **미리 읽을 때의 호출** | `lstat` 없이 `O_NOFOLLOW`·`O_NONBLOCK`으로 열고 머리말만 읽는다 | 파일마다 호스트 왕복이 네 번에서 세 번이 된다. 링크는 열리지 않고, FIFO에서 멈추지 않는다. 폴더와 그 밖의 것은 "모름"이 되어 지금 코드가 판단한다 |
| **나란히 읽기를 켜는 크기** | 파일이 32개를 넘을 때만 켠다(`PARALLEL_FROM`) | 작은 저장소에서는 얻는 것이 없다. 호출의 순서와 수를 보는 지금의 시험을 고치지 않는다 |
| **차례를 내주는 때** | 항목 64개(`RESCAN_SLICE`)를 본 뒤, 큐에 기다리는 것이 있을 때만 내준다 | 기다리는 것이 없으면 미리 읽은 것을 버릴 까닭이 없다 |
| **누가 먼저 가나** | 저장과 저장소 알림만이 아니라 큐에 있던 모든 작업이 먼저 간다 | 남은 토막을 큐의 끝에 세우면 작업끼리의 순서가 지금 그대로다. 저장과 알림만 앞세우면 저장이 그보다 먼저 온 합치기나 경로 정착을 앞지른다. 새로 온 것은 저절로 그 뒤에 선다. 토막 사이에 재암호화가 통째로 들어와도 맞춤은 항목마다 새로 보므로 어긋나지 않는다(Task 2가 시험한다) |
| **이름 없는 저장소 변경** | `enqueueRepo('')`도 토막으로 나눈 전체 맞춤으로 한다 | 설계가 다루지 않은 길이다. 호스트에서 한꺼번에 500개 넘게 바뀌면 `sbuild-ui`가 이것을 보낸다. 지금은 저장소 전체를 걷는 작업 하나라 3,000개에서 저장이 19초 기다린다. `repo-watcher.ts`의 주석도 이것을 "full rescan"이라고 부른다. 작업 공간 쪽 훑기와 보관소 정리가 더 돌지만 메모리의 파일이다 |
| **맞춤은 한 번에 하나** | 첫 토막부터 마지막 토막까지를 하나로 친다. 그사이에 `fullRescan()`이나 `enqueueRepo('')`가 오면 몇 개든 "끝나고 한 번 더"로만 적고 `!rescan`을 세우지 않는다 | 큐는 기다리는 작업만 합친다. 도는 중에 또 세우면 두 훑기가 토막마다 엇갈리고, 지워졌다는 판단을 서로 모른다 |
| **지워졌다는 판단** | 부모가 지워졌으면 아래도 지워진 것으로 본다. 아래 폴더가 그사이 다시 생겼어도 그 훑기에서는 그 안에 만들지 않는다 | 설계 5.3의 글이다. 지금 코드는 작업 공간에 없는 폴더에만 이 판단을 넘긴다 |
| **폴더를 이어 만들 때** | 부모를 따로 보지 않고 `mkdir`을 한 단계만 한다. `ENOENT`와 `ENOTDIR`이면 부모가 지워진 것으로 본다 | 보고 나서 만드는 사이가 없어진다. 호출도 하나 준다 |
| 경로 위쪽 폴더의 확인 | 깊이마다 차례로 묻던 `lstat`을 한꺼번에 묻고 위에서부터 판단한다 | 호스트 왕복 한 번으로 끝난다. 판단과 알림은 같다 |
| **첫 풀기의 실패** | 파일마다 가린다. 읽거나 쓰지 못한 파일만 남겨 지금 코드로 한다. 목록을 읽지 못했거나 뜻밖의 오류가 나면 지금의 훑기를 처음부터 한다 | 설계는 어떤 실패든 처음부터다. 이미 넣은 것은 nonce가 같아 결과가 같고, 파일 하나 때문에 50,000개를 다시 훑지 않는다 |
| 첫 풀기에서 쓰는 법 | 임시 파일에 쓰고, 자리가 비었는지 본 뒤 이름을 바꾼다. 자리가 찼으면 남긴 것으로 친다 | 지금의 `writeWorkspace`와 같은 길이다 |
| 여러 파일이 잘못됐을 때의 오류(CLI) | `eachOf`가 가장 앞 항목의 오류를 던진다. 목록을 읽다 난 오류도 그 폴더의 자리에 둔다 | 5.5 "훑는 순서로 가장 앞의 것" |
| 모듈의 자리 | `packages/sync/src/parallel.ts`. CLI는 `@sbuild/sync/parallel`만 가져온다 | `@sbuild/targets/glob`과 같은 방법이다. 도우미 번들에 엔진이 들어가지 않게 시험이 본다 |
| 나누지 않는 것 | `.gitignore`가 바뀐 뒤의 작업 공간 훑기, 맞춤 끝의 보관소 걷기, 가져오기 | 앞의 둘은 메모리의 파일만 읽는다. 보관소는 파일 10,000개까지다. 한계로 적는다 |
| 시험용 값 | `SyncEngineOptions`에 `rescanSlice?`와 `parallelFrom?` | `batch`, `retryDelaysMs`와 같은 자리다. 제품은 넘기지 않는다 |

## 실행과 협업

- **Claude**가 작업마다 시험부터 쓰고 구현한다. 스파이크 코드를 옮겨 붙이지 않는다. **Grok**은 PR마다 읽기 전용으로 교차 검토한다.
- **이름:** 가지는 `feat/m17-t<N>-<slug>`, 커밋과 PR 제목은 작업 끝에 적은 것이다. 첫 커밋을 바로 올리고 draft PR을 연다. 마지막 단계는 시험 수를 PR에 적고, Grok 검토를 반영하고, ready로 바꾸는 것까지다.
- **병합:** CI 통과, Grok 검토 반영, Cursor 승인. 요청자가 2027-01-03에 이 작업의 병합을 허락했다. 병합 전에 PR 댓글로 적는다.
- **요청자에게 묻는 것:** 저장을 잃는 경우를 막지 못할 때, E1이 G1에 닿지 못할 때(7.3). Task 7이 끝나면 결과를 보고한다.

## Global Constraints

- **지금의 `sync`·`sbuild-workspace`·`@sbuild/cli` 시험은 고치지 않고 통과한다**(6장, 7.3). 고쳐야만 통과하면 멈추고 요청자에게 알린다.
- **작업은 한 번에 하나다.** 토막과 저장이 겹치지 않는다. 나란한 것은 읽기뿐이고, 기록과 판단은 지금의 순서로 한다. 첫 풀기의 쓰기만 예외다(5.1).
- **미리 읽은 값은 "바뀐 것이 없다"는 판단에만 쓴다**(5.2). 그 밖의 결과는 버리고 그 자리에서 다시 읽는다.
- **값:** 동시에 32개, 들고 있는 암호문 64 MiB, 미리 읽기 32개, 토막 64개, 나란히 읽기는 33개부터, 맞춤의 간격은 끝난 뒤 120초.
- **바꾸지 않는 것:** 파일 형식 v1, 이름 암호화, `sbuild.ui.repo.apply`, 두 확장 사이의 명령, `/repo`의 읽기 전용, `runArgs`, 핑 간격, 끝 단계의 시각, 컨테이너의 환경 변수(Node의 입출력 스레드 수를 늘리지 않는다).
- **`fullRescan()`은 마지막 토막까지 끝나고 큐가 비어야 답한다.** 그 뒤에 임시본을 지운다(`session.ts`).
- **목표:** G1 15초(3,000개)·240초(50,000개), G2 1초·2초, G3 6초.

## Review Focus

1. **편집하는 중에 호스트에서 큰 가지로 바꿈:** 파일 수천 개가 한꺼번에 바뀐다. 사람은 그동안에도 저장이 바로 쓰이고, 바뀐 파일이 곧 보이기를 기대한다.
   - → Task 2 `a change of the repo without a name is a rescan in turns`, `one that a flush cut off comes again`
2. **폴더 하나에 파일이 수백 개:** 사람은 폴더 모양과 상관없이 저장이 바로 쓰이기를 기대한다.
   - → Task 2 `a save goes first inside one folder of 300 files`
3. **백신이나 다른 프로그램이 파일 하나를 잠깐 잡고 있는 동안 편집을 시작함:** 사람은 그 파일도 지금처럼 다시 시도해 들어오기를 기대한다.
   - → Task 4 `a file that cannot be read at first comes in by the retries`
4. **시작하는 중에 창을 닫거나 끝내기를 누름:** 사람은 반쯤 풀린 파일이 지워진 것으로 보이거나 클론에서 사라지지 않기를 기대한다.
   - → Task 4 `a start that ends half way leaves the clone as it was`
5. **`sbuild build`가 푸는 중에 Ctrl+C:** 사람은 바로 끝나고, 뒤에서 계속 쓰지 않기를 기대한다.
   - → Task 1 `an abort starts no further file and nothing is written after it is answered`

## File Structure (새 파일)

| 파일 | 책임 | Task |
|---|---|---|
| `packages/sync/src/parallel.ts` | 나란히 돌리기와 들고 있는 바이트의 한도. 다른 모듈을 가져오지 않는다 | 1 |
| `packages/sync/src/turns.ts` | 스스로 정한 자리에서 멈췄다 이어지는 긴 일 | 2 |
| `packages/sync/test/random-changes.ts` | 씨앗을 고정한 무작위 변경과 판정. 시험만 쓴다 | 2 |
| `packages/sync/src/repo-ahead.ts` | 훑기가 곧 볼 파일의 nonce를 미리 읽기 | 3 |
| `scripts/e2e/m3b/queue-m17-*.json` | 실측 큐 | 6 |

---

### Task 1: 나란히 읽는 모듈, 버전 훑기, CLI 풀기

근거: 설계 5.2의 첫 항목, 5.5.

**Files:** (이 계획에서 앞말 없는 `src/…`, `test/…`는 바로 앞에 적은 패키지의 것이다)
- Create: `packages/sync/src/parallel.ts`, `test/parallel.test.ts`
- Modify: `packages/sync/src/scan.ts`, `test/scan.test.ts`(더하기만), `package.json`(`exports`에 `./parallel`), `packages/cli/src/helper/tree.ts`, `test/helper-tree.test.ts`(더하기만), `test/helper-bundle.test.ts`, `package.json`, `tsconfig.json`, `pnpm-lock.yaml`, `packages/ext-workspace/package.json`, `AGENTS.md`("구조"의 도우미 번들 문장)

**Interfaces:**
- Produces:
```ts
// @sbuild/sync/parallel
export const READS_AT_ONCE = 32;
export const READ_BYTES_AT_ONCE = 64 * 1024 * 1024;
/**
 * `fn` for each item, started in order, at most `limit` at a time. After a failure no further item is started; once
 * those under way are over, the error of the earliest item that failed is thrown.
 */
export function eachOf<T>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void>;
/** Bytes held at once, given out in the order asked. One larger than the limit waits until it is alone. */
export class ByteBudget { constructor(limit: number); take(bytes: number): Promise<void>; give(bytes: number): void }
// @sbuild/sync
export function scanRepoVersions(repoRoot: string, projectId: string, fs?: SyncFs): Promise<number[]>;
// packages/cli/src/helper/tree.ts
/** `room` is waited for once the size is known and before the bytes are read. */
export type ReadCipher = (path: string, room: (bytes: number) => Promise<void>) => Promise<Buffer>;
export function readNoFollow(path: string, room?: (bytes: number) => Promise<void>): Promise<Buffer>;
```
`decryptTree`의 인자 `readFile?`의 형식은 `ReadCipher`가 된다.

- [ ] **Step 1: 실패하는 시험, 모듈.** `parallel.test.ts`:
  - `starts in order and never runs more than the limit`: 항목 100개, 한도 7 → 가장 많이 겹친 수 7, 시작한 순서는 `0…99`.
  - `throws the earliest item's error once those under way are over, and starts nothing more`: 항목 5가 늦게, 항목 7이 먼저 실패 → 5의 오류, 던진 때 도는 것 0, 한도 8이면 시작한 수는 8을 넘지 않고 그 뒤로 늘지 않는다.
  - `an empty list is done at once`
  - `a budget gives what fits, in the order asked`: 한도 10에서 6, 5, 3을 부탁하면 처음에는 6만. 6을 돌려주면 5와 3.
  - `one larger than the limit is held alone`: 한도 10에서 4, 25, 1 → 25는 4를 돌려준 뒤, 1은 25를 돌려준 뒤.
- [ ] **Step 2: 실패하는 시험, 훑기.** `scan.test.ts`:
  - `reads the heads side by side, at most 32 at once`: 폴더 네 단계에 파일 200개. `open`을 세는 `fs`로 가장 많이 열린 수가 2보다 크고 32 이하다.
  - `finds the versions on every level and none of .git, temporary files, links and other projects`: 판 1, 3, 7을 단계마다 하나씩 → `[1, 3, 7]`.
  - `a folder that cannot be listed rejects`: 지금과 같은 오류 코드.
- [ ] **Step 3: 실패하는 시험, CLI.** `helper-tree.test.ts`:
  - `reads at most 32 files and 64 MiB at once`: 파일 200개를 `readFile` 가짜로 센다. 20 MiB 파일 다섯 개 → 들고 있는 합계가 64 MiB를 넘지 않는다.
  - `a file larger than 64 MiB is read alone`: `room(65 MiB)`를 부르는 가짜.
  - `the error is the one of the earliest file in the walk`: 셋째 파일은 100 ms 뒤에 `EIO`, 아홉째는 바로 `ENOENT` → `EIO`. 셋째가 `ENOENT`이고 아홉째가 `EIO` → `SOURCE_CHANGED`.
  - `a folder that is gone when it is listed fails at its place in the walk`: 앞선 파일의 `EIO`가 이긴다.
  - `an abort starts no further file and nothing is written after it is answered`: 10번째 읽기에서 `abort()` → `AbortError`, 답한 뒤 `plainRoot`의 파일 수가 그대로다.
  - `counts every file that does not decrypt, on any level`: 이름이 깨진 것 1, 변조 1, 다른 프로젝트 1 → `DECRYPT_FAILED`, `failed` 3.
  - `helper-bundle.test.ts`: 도우미 번들의 입력 가운데 `/sync/`가 든 것은 `sync/src/parallel.ts` 하나다.
- [ ] **Step 4: 실패를 본다.** `pnpm --filter @sbuild/sync test test/parallel.test.ts test/scan.test.ts`, `pnpm --filter @sbuild/cli test test/helper-tree.test.ts test/helper-bundle.test.ts` → FAIL.
- [ ] **Step 5: 구현.** `scanRepoVersions`는 폴더를 한 단계씩 나란히 읽고, 그 단계의 파일 머리말을 `eachOf`로 읽는다. `decryptTree`는 세 걸음이다.
  1. 폴더를 단계마다 나란히 읽어 훑는 순서의 목록을 만든다. 이름 확인과 `skipped`·`failed`는 여기서 센다. 읽지 못한 폴더는 그 자리에 오류 항목으로 둔다.
  2. 폴더를 순서대로 만든다. 실패하면 그 항목을 오류로 바꾸고 더 만들지 않는다.
  3. 목록을 `eachOf(…, READS_AT_ONCE, …)`로 돈다. 오류 항목은 자기 차례에 던진다. 파일은 `room`으로 자리를 얻어 읽고, 풀고, 쓰고, 평문을 지우고, 자리를 돌려준다.
- [ ] **Step 6: 통과를 본다.** 같은 명령, 세 패키지의 시험 전체, `pnpm typecheck` → PASS. `node scripts/test-linux.mjs` → 세 패키지 PASS. 커밋: `perf(sync): M17 Task 1 버전 훑기와 CLI 풀기가 파일을 나란히 읽는다`.

---

### Task 2: 전체 맞춤을 토막으로

근거: 설계 5.3. 이 작업이 A부에서 가장 위험하다.

**Files:**
- Create: `packages/sync/src/turns.ts`, `test/turns.test.ts`, `test/rescan-turns.test.ts`, `test/random-changes.ts`, `test/random-changes.test.ts`
- Modify: `packages/sync/src/engine.ts`, `packages/ext-workspace/package.json`

**Interfaces:**
- Produces:
```ts
// turns.ts, not exported from the package
/** A long piece of work that stops at places of its own choice until it is told to go on. */
export class InTurns {
  constructor(body: (turns: InTurns) => Promise<void>);
  /** Runs on to the next `pause` (false) or to the end (true). Rejects with the body's error. */
  next(): Promise<boolean>;
  /** For the body. Work that is never taken up again just stays here. */
  pause(): Promise<void>;
}
// engine.ts
export interface SyncEngineOptions { /** Entries of a rescan between two turns of the queue. Default 64. For tests. */ rescanSlice?: number }
/** A walk over the whole repo and, in a rescan, the whole workspace. Without `turns` it is one job. */
interface Walk { turns?: InTurns; entries: number }
private between(walk: Walk | undefined): Promise<void>; // takes the place of checkYield() in the loops of reverseDir and forwardChildren
// test/random-changes.ts
export function randomRun(seed: number, opts: { rescanSlice: number; parallelFrom?: number; lateWrites?: true }): Promise<string[]>; // what went wrong, empty when nothing did
```

- [ ] **Step 1: 실패하는 시험, `turns.test.ts`.**
  - `runs to each pause and then to the end`: 멈춤 둘 → `next()`가 `false, false, true`.
  - `the body's error comes out of the next that met it`
- [ ] **Step 2: 실패하는 시험, 저장 먼저.** `rescan-turns.test.ts`. 클론의 파일마다 지금 몇 번째를 보는지는 `/repo`의 `open`과 `lstat`을 세는 `fs`로, 쓰기를 부른 때는 `ScriptedWriter`로 안다.
  - `a save during a rescan goes to the clone within one slice`: 파일 500개, 100번째에서 저장 → 저장한 때부터 쓰기를 부른 때까지 더 본 파일이 128개 이하(토막 64에 Task 3의 미리 읽기 32를 더해도 넘지 않는다).
  - `a save goes first inside one folder of 300 files`: 같은 기준, 폴더 하나.
  - `so does a change of the repo`: 아직 보지 않은 파일을 호스트가 바꾸고 `enqueueRepo` → 한 토막 안에 작업 공간에 있다.
  - `what comes in during a turn waits for the next slice`: 차례 안에서 저장 둘을 더 부른다 → 다음 항목 64개를 본 뒤에 쓴다.
  - `a rescan gets to its end under saves that never stop, and under changes of the repo that never stop`: 저장의 쓰기마다 새 저장을, 저장소 알림 하나가 끝날 때마다 새 알림을 부른다 → 마지막 파일까지 본다. 그때까지의 저장은 `파일 수 / 토막 + 1`번 이하다.
  - `with nothing waiting a rescan gives no turn`: 파일 500개 → `writer`가 불린 횟수와 상관없이 큐의 작업은 하나다(`flushBatch`가 가득 찬 묶음만 보낸다: 쓰기 130개 → `[64, 64, 2]`).
- [ ] **Step 3: 실패하는 시험, 경계마다.** `rescanSlice: 1`로, 아래의 변경을 경계 `k = 0, 1, 2, …`마다 한 번씩 끼워 넣고 처음부터 다시 한다. 끝에 양쪽이 같다.
  - `a file deleted on one side at any boundary is gone from the other`: 작업 공간에서, 클론에서.
  - `a file renamed at any boundary has one name on both sides`
  - `a deleted folder with empty folders in it does not come back`: `d/`, `d/e/`, `d/e/f/`, `d/x.txt`. 폴더와 빈 하위 폴더가 어느 쪽에도 없다.
  - `a folder made again after the rescan saw it gone gets none of its old folders, and a folder made again below it none of its own`
  - `a folder from a change of the repo still makes the folders above it`: `enqueueRepo('a/b/c')`, 작업 공간에 `a`가 없다.
  - `a merge, a settled path and a rekey queued during a slice end as they do without a rescan, and so does the rescan`
  - `a folder that became a file is a file on both sides`: 양쪽이 함께 바꾸지 않았으므로 `CONFLICT`가 없다.
  - `a .gitignore changed between two slices holds for the rest`: 새로 무시되는 새 파일이 클론에 없고, 풀린 파일은 있다.
  - `what the slice has batched is sent before the queue has its turn`: 맞춤이 모은 쓰기가 있는 채로 차례를 내준다 → `calls`에서 그 쓰기가 저장보다 앞이다.
- [ ] **Step 4: 실패하는 시험, 답과 끊기.**
  - `fullRescan answers after its last slice and the jobs that slice queued, and not at a turn`: 차례를 내준 동안에도, 마지막 토막의 쓰기가 `changed`를 받아 세운 `r:` 작업이 끝나기 전에도 약속이 이뤄지지 않는다.
  - `a second fullRescan during the first runs after it, and both answer`: 셋을 불러도 훑기는 둘이다.
  - `a change of the repo without a name during a rescan starts no second walk beside it`: 앞의 훑기가 끝난 뒤에 한 번 더 돈다.
  - `a flush during a slice and during a turn goes first, and the given-up rescan answers`: 남은 파일을 보지 않는다.
  - `a last flush drops the rest of the rescan, and the rescan still answers`: `{ last: true }`. `enqueueRepo('')`가 시작한 맞춤도 다시 서지 않는다.
  - `dispose during a turn`: `fullRescan()`이 지금의 `dispose()` 시험과 같은 답을 하고, 그 뒤로 `fs`를 부르지 않는다.
  - `the rescan inside an import is not split`: 복사가 끝난 뒤의 훑기에서 부른 저장은 가져오기 뒤에 쓴다.
  - `a change of the repo without a name is a rescan in turns`: `enqueueRepo('')` 중의 저장이 한 토막 안에 쓰이고, 바뀐 파일이 모두 온다.
  - `one that a flush cut off comes again`: 지금의 `r:` 작업과 같다.
- [ ] **Step 5: 실패하는 시험, 무작위.** `random-changes.test.ts`: 씨앗 40개를 토막 1로, 20개를 토막 1과 늦게 보이는 쓰기로 돈다 → `randomRun`이 모두 빈 목록이다. 판정은 보고서의 셋이다. 양쪽이 같다, 마지막으로 쓴 내용이 어느 한쪽에 있거나 한 번은 다른 쪽에 닿았다, 한쪽만 고친 경로는 그 결과 그대로다(`CONFLICT`가 난 회차는 뺀다). 시험이 결함을 잡는지는 `SyncEngine.stillHolds`가 늘 참을 답하게 한 회차에서 빈 목록이 아닌 것으로 본다.
- [ ] **Step 6: 실패를 본다.** `pnpm --filter @sbuild/sync test test/turns.test.ts test/rescan-turns.test.ts test/random-changes.test.ts` → FAIL. 무작위 시험은 지금의 엔진에서도 통과할 수 있다. 그때는 Step 7의 도중에 깨지는지로 본다.
- [ ] **Step 7: 구현.**
  - 첫 토막은 `!rescan`, 이어지는 토막은 `!rescan+`으로 큐의 끝에 세운다. 둘 다 양보하는 작업이다. 이어지기 전에 `longCut`을 맡을 때의 값과 견줘, 달라졌으면 그만둔다. 첫 토막이 시작할 때부터 끝나거나 그만둘 때까지가 맞춤 하나이고, 그동안의 부탁은 `again` 표시 하나로 적는다.
  - `between(walk)`는 먼저 `checkYield()`를 한다. `turns`가 있고 `entries`가 토막에 찼고 큐가 비어 있지 않으면: 묶음을 보내고, `bulk`·`batching`·`rulesDirty`를 적어 두고 끄고, `pause()`하고, `check()`하고, 되돌린다. `rulesDirty`는 차례 안에서 켜진 것과 합친다. `rulesStale`과 그 타이머는 그대로 둔다. 이어진 훑기의 다음 항목이 그것을 보고 규칙을 다시 읽는다. `pinned`이면 차례를 내주지 않는다. `emptied`는 맞춤이 쓰지 않아 이어질 때 비어 있고, `ignoredDirs`는 규칙을 다시 읽을 때 지금처럼 비운다.
  - `kindConflict`와 가져오기는 `walk` 없이 부른다.
  - 훑기가 위에서부터 만드는 폴더는 한 단계 `mkdir`로 만든다. `ENOENT`와 `ENOTDIR`이면 `gone`이다. 부모가 `gone`이면 그 폴더가 작업 공간에 있어도 `gone`이고 만들지 않는다. `EEXIST`이면 지금의 `mkdir`을 불러 폴더가 아닐 때의 오류를 그대로 낸다. `enqueueRepo`로 온 폴더 자신은 지금처럼 부모까지 만든다.
  - `enqueueRepo('')`는 맞춤을 부탁하고, `flushWorkspace`에 끊기면 다시 부탁한다. 세션이 끝나는 중(`ending`)이면 부탁하지 않는다.
- [ ] **Step 8: 통과를 본다.** 같은 명령, `@sbuild/sync`와 `sbuild-workspace` 전체, `node scripts/test-linux.mjs` → PASS. 로컬에서 씨앗 1,000개를 한 번 돌려 결과를 PR에 적는다. 커밋: `feat(sync): M17 Task 2 전체 맞춤이 저장에 차례를 내준다`.

---

### Task 3: 훑기의 미리 읽기

근거: 설계 5.2.

**Files:**
- Create: `packages/sync/src/repo-ahead.ts`, `test/repo-ahead.test.ts`
- Modify: `packages/sync/src/engine.ts`, `src/fs-util.ts`, `test/rescan-turns.test.ts`, `test/random-changes.test.ts`, `packages/ext-workspace/package.json`

**Interfaces:**
- Consumes: `eachOf`의 상수(Task 1), `Walk`·`between`(Task 2)
- Produces:
```ts
// fs-util.ts
/** The nonce of the ciphertext file at `absPath`: open (no link followed, no wait at a FIFO), read, close. */
export function peekNonce(fs: SyncFs, absPath: string): Promise<string | undefined>;
// repo-ahead.ts, not exported from the package
export const AHEAD_MAX = 32;
/** What is left of one folder in a walk: the entries from `next` on. */
export interface AheadFolder { repoRel: string; entries: readonly Dirent[]; next: number }
export class RepoAhead {
  /** `rest`: the folders of the walk, the outermost first. Copied: the walk goes on changing its own. */
  constructor(fs: SyncFs, repoRoot: string, rest: readonly AheadFolder[]);
  /** What was read for a file the walk has come to; undefined when there is nothing to go by. */
  take(repoRel: string): Promise<string | undefined>;
  /** Nothing is read any more once this resolves. */
  stop(): Promise<void>;
}
// engine.ts
export interface SyncEngineOptions { /** Files are read side by side only when there are more than this. Default 32. For tests. */ parallelFrom?: number }
interface Walk { turns?: InTurns; entries: number; looked: number; folders: AheadFolder[]; ahead?: RepoAhead }
```

- [ ] **Step 1: 실패하는 시험, `repo-ahead.test.ts`.**
  - `reads in the order of the walk, at most 32 at once and 32 ahead`: 세 단계 폴더, 파일 200개. `take`를 부르지 않으면 `open`은 32번에서 멈춘다.
  - `starts in the middle of a walk`: 바깥 폴더의 `next`가 3, 안쪽이 5 → 안쪽 6번째 항목부터, 그다음 바깥 4번째 항목.
  - `a folder, a link, a FIFO, a file without a head and one that cannot be read are undefined`: FIFO에서 멈추지 않는다(Linux).
  - `taking a later file drops what the walk passed`
  - `stop waits for what is under way, and a take after it is undefined`
- [ ] **Step 2: 실패하는 시험, 엔진.** `rescan-turns.test.ts`(`parallelFrom: 0`):
  - `an unchanged clone is walked side by side`: 파일 500개의 둘째 맞춤에서 가장 많이 열린 수가 2보다 크고 32 이하이고, 저장소 쪽 `lstat`은 100번보다 적다(지금은 파일마다 한 번이 넘는다).
  - `a file the host changed or deleted after it was read ahead comes with its event, and without one with the next rescan`
  - `a save of such a file does not overwrite the host's new text`: 충돌 사본이 되고 두 글이 모두 있다.
  - `what was read ahead is dropped when the queue had its turn`: 차례 안에서 호스트가 바로 다음 파일을 알림 없이 바꾼다 → 같은 맞춤이 가져온다.
  - `a folder that a link replaces during the walk takes no file from the workspace`: 지금의 같은 시험을 `open`에 건다.
  - `a path whose write is unconfirmed is not taken from what was read ahead`
  - `a reload of the window decrypts nothing that has not changed and reads side by side`: 기록(`recordDir`)을 이어받은 새 엔진의 `initialLoad`.
  - `the folders above a path are asked at once and judged from the top`: 둘째 단계가 링크, 셋째가 없음 → `UNSUPPORTED_ENTRY` 하나. 첫째가 없음 → 아무 알림도 없다.
  - `random-changes.test.ts`의 회차에 `parallelFrom: 0`을 넣는다.
- [ ] **Step 3: 실패를 본다.** `pnpm --filter @sbuild/sync test test/repo-ahead.test.ts test/rescan-turns.test.ts` → FAIL.
- [ ] **Step 4: 구현.** `reverseDir`가 항목마다 `reverse`보다 먼저 묻는다. 미리 읽은 nonce가 기록과 같고 기록의 경로가 이 경로이면, `reverseFile`이 같은 nonce에서 하는 것(`forgetIgnoredDirs`, `record.agreed`)만 하고 넘어간다. 확인되지 않은 쓰기가 있거나 묶음에 든 경로는 묻지 않는다. `between`은 차례를 내주기 전에 `stop()`하고 버린다. 첫 `initialLoad`와 맞춤의 저장소 훑기만 쓴다. 끝나거나 던질 때도 `stop()`을 기다린다.
- [ ] **Step 5: 통과를 본다.** 같은 명령, 두 패키지 전체, `node scripts/test-linux.mjs` → PASS. 커밋: `perf(sync): M17 Task 3 훑기가 머리말을 미리 나란히 읽는다`.

---

### Task 4: 빈 작업 공간의 첫 풀기

근거: 설계 5.1.

**Files:**
- Create: `packages/sync/test/first-load.test.ts`
- Modify: `packages/sync/src/engine.ts`, `src/fs-util.ts`, `test/random-changes.ts`, `packages/ext-workspace/package.json`

**Interfaces:**
- Consumes: `eachOf`, `ByteBudget`(Task 1), `parallelFrom`(Task 3)
- Produces:
```ts
// fs-util.ts
/** The regular file at `absPath` whole; undefined for anything else there and when it did not stay as it was. `room` is waited for before the bytes are read. */
export function readPlainFile(fs: SyncFs, absPath: string, room: (bytes: number) => Promise<void>): Promise<Buffer | undefined>;
```

- [ ] **Step 1: 실패하는 시험.** `first-load.test.ts`:
  - `gives what the walk one by one gives`: 같은 클론을 `parallelFrom: 0`과 `Infinity`로 연다. 작업 공간의 트리, 알림(순서까지), `pendingVersions()`, `stats()`, 기록의 내용(순서는 빼고)이 같다. 클론에는 세 단계의 파일 60개, 변조 1, 잘린 머리말 1, 다른 프로젝트 1, 모르는 키 판 2, 암호화되지 않은 파일 1, 이름이 풀리지 않는 파일과 폴더, 링크(Linux), 대소문자만 다른 이름 둘, 빈 폴더 둘, `.gitignore`, 0바이트 파일을 섞는다.
  - `reads, decrypts and writes side by side, at most 32 files and 64 MiB at once`: 20 MiB 파일 다섯 개와 작은 파일 40개. 70 MiB 파일 하나는 다른 것을 들고 있지 않을 때 읽는다.
  - `a file that cannot be read at first comes in by the retries`: 처음 두 번 `EBUSY` → 내용이 있고 알림이 없다. 늘 `EBUSY` → `IO_ERROR` 하나, 나머지는 모두 있다.
  - `a file that changes while it is read is taken as it is then`: 크기를 물은 뒤 줄이거나 바꿔 쓴다 → 작업 공간에 새 내용.
  - `a name that is taken meanwhile is not overwritten`: 목록을 만든 뒤 작업 공간에 같은 이름의 파일이 생긴다 → 그 글이 남고, 지금처럼 충돌로 처리한다.
  - `a workspace that has files, and an engine that took over a record, are walked one by one`
  - `a start that ends half way leaves the clone as it was`: 20번째 쓰기에서 `dispose()` → `initialLoad()`가 지금과 같은 답을 하고, 그 뒤로 쓰지 않는다. 같은 기록으로 새 엔진을 띄우면 모두 들어오고 클론에서 지운 것이 0이다.
  - `a folder that cannot be listed goes the old way`: 지금의 재시도로 들어오고, 이미 넣은 파일을 다시 풀지 않는다.
  - `random-changes.ts`의 첫 풀기에도 `parallelFrom`을 넘긴다.
- [ ] **Step 2: 실패를 본다.** `pnpm --filter @sbuild/sync test test/first-load.test.ts` → FAIL.
- [ ] **Step 3: 구현.** `initialLoad`가 기록을 이어받은 뒤, 기록·강제로 남긴 사본·확인되지 않은 쓰기가 없고 작업 공간이 비었으면 새 길로 간다. 저장소를 단계마다 나란히 읽어 훑는 순서의 목록을 만들고, 폴더를 먼저 만들고, 파일을 `eachOf`로 처리한다. 읽은 내용의 판단은 `readRepo`에서 꺼낸 함수 하나(`repoContent(data, plainRel)`)를 지금 코드와 함께 쓴다. `ok`가 아닌 것은 모두 목록에 남겨, 끝난 뒤 훑는 순서로 `reverseSafe`를 부른다. 멈춤(`Stopped`)은 밖으로 던지고, 그 밖의 오류가 여기까지 오면 지금의 훑기를 처음부터 한다.
- [ ] **Step 4: 통과를 본다.** 같은 명령, 두 패키지 전체, `node scripts/test-linux.mjs` → PASS. 커밋: `perf(sync): M17 Task 4 첫 풀기가 여러 파일을 나란히 푼다`.

---

### Task 5: 맞춤의 간격, 시작 시간 로그, 문서

근거: 설계 5.4, 7.2 E1.

**Files:**
- Modify: `packages/ext-workspace/src/session.ts`, `test/session.test.ts`(더하기만), `package.json`, `packages/ext-ui/src/container-window.ts`, `docs/extension.md`, `docs/operations/offboarding.md`, `scripts/e2e/README.md`

**Interfaces:**
- Produces: 출력 창의 두 줄. `WS.scanVersions done in <ms> ms: versions=<수>`, `WS.start done in <ms> ms: files=… ignored=… since-scan=<ms>`. `since-scan`은 `WS.scanVersions`를 부른 때부터다(G1). 지금의 줄은 뒤에 더하기만 한다.

- [ ] **Step 1: 실패하는 시험.** `session.test.ts`:
  - `the next rescan starts 120 s after the last one ended`: 맞춤 하나가 300초 걸린다 → 끝난 때부터 119,999 ms에는 부르지 않고 120,000 ms에 부른다.
  - `a rescan that fails does not end the rescans`
  - `no rescan starts after the stop, also when one was running`: 도는 중에 `stop()` → 타이머 0개.
- [ ] **Step 2: 실패를 본다.** `pnpm --filter sbuild-workspace test test/session.test.ts -t "rescan"` → FAIL.
- [ ] **Step 3: 구현.** `setInterval` 대신 `setTimeout` 하나를 쓰고, `rescanOnce()`가 끝난 뒤(성공이든 실패든) 세션이 살아 있으면 다시 건다. 멈출 때 지우는 타이머 목록에는 지금 걸린 것이 늘 들어 있다.
- [ ] **Step 4: 문서.** `docs/extension.md`에서 전체 맞춤을 "120초마다"라고 적은 곳과 `docs/operations/offboarding.md`의 한 곳을 "앞의 맞춤이 끝나고 120초 뒤"로 고친다. "늦어도 120초"처럼 시간을 약속한 곳은 맞춤이 걸리는 시간을 더한다. "알려진 한계"에 더한다: 큰 저장소의 시작과 맞춤에 걸리는 시간(Task 7에서 잰 값으로 채운다), `.gitignore`를 바꾼 뒤의 훑기와 보관소 걷기가 도는 동안의 저장은 기다리는 것. 설계 5.2–5.4에 `**[M17 구현]**` 문단으로 "계획에서 정한 값"의 굵은 행을 옮긴다.
- [ ] **Step 5: 통과를 본다.** 두 확장의 시험 전체와 `pnpm typecheck` → PASS. 커밋: `feat(ext-workspace): M17 Task 5 다음 맞춤을 앞의 맞춤이 끝난 때부터 잰다`.

---

### Task 6: 실측 하네스

근거: 설계 7.2.

**Files:**
- Modify: `packages/ext-ui/src/dev-harness.ts`, `packages/ext-ui/test/`의 하네스 단계 시험, `scripts/e2e/README.md`
- Create: `scripts/e2e/m3b/queue-m17-tree.json`, `queue-m17-e1.json`, `queue-m17-e1-large.json`, `queue-m17-e1-reload.json`, `queue-m17-e2.json`, `scripts/e2e/m17.mjs`, `scripts/e2e/m17.test.mjs`

**Interfaces:**
- Consumes: Task 5의 두 로그 줄
- Produces:
  - 큐 단계 `saveDuringRescan {"rounds": n, "afterMs": 1000}`: `WS.repoChanged`에 `['']`를 보내 맞춤을 시작시키고, `afterMs` 뒤에 작업 공간의 뿌리에 있는 정한 파일을 `workspace.fs`로 저장하고, 호스트 클론의 뿌리에서 파일 하나가 새로 생기거나 머리말이 바뀔 때까지 20 ms마다 본다. 측정 트리의 뿌리에는 다른 파일이 없다. 회차마다 `savedToCloneMs`를 적고, 다음 회차 전에 30초(큰 클론은 `settleMs`)를 쉰다.
  - `node scripts/e2e/m17.mjs summary <로그>…`: `since-scan`과 `savedToCloneMs`의 중앙값, 범위, 개수.
  - `node scripts/e2e/m17.mjs unpack --files 3000`: 실제 서버와 Docker로 `sbuild build`를 돌리고, 도우미 컨테이너가 뜬 때(`docker events`)부터 CLI가 `소스를 풀었습니다`를 쓴 때까지를 잰다(E4).

- [ ] **Step 1: 실패하는 시험.** `m17.test.mjs`: `takes since-scan and the save times out of a log`, `an odd and an even count have the right median`, `a log without a line is an error and not a zero`, `every step of the m17 queues is one the harness knows`. 하네스: `saveDuringRescan refuses a path with a folder in it and more than 50 rounds`.
- [ ] **Step 2: 실패를 본다.** `node --test scripts/e2e/m17.test.mjs` → FAIL.
- [ ] **Step 3: 구현.** `queue-m17-tree.json`은 세 단계 폴더에 10개씩, 4 KiB 파일을 만들고 클론에 모두 쓰일 때까지 기다린다. `E1`은 바꾼 것 없이 시작과 끝내기를 10번(큰 것은 3번), `E1 reload`는 창 다시 불러오기를 3번(큰 것은 1번) 한다.
- [ ] **Step 4: 통과를 본다.** 같은 명령, `node scripts/run-node-tests.mjs`, `sbuild-ui` 시험 → PASS. 파일 300개의 클론으로 Cursor에서 큐를 한 번 끝까지 돌려 하네스를 확인한다. 커밋: `test(e2e): M17 Task 6 실측 하네스`.

---

### Task 7: 실측 E1–E4와 보고서

근거: 설계 7.2. 통과 기준은 그 표의 것이다.

**Files:**
- Create: `docs/superpowers/reports/<측정일>-m17a-e2e.md`
- Modify: `docs/extension.md`("알려진 한계"의 시간), `README.md`·`README.ko.md`(시간을 적은 곳이 있으면), 설계(상태, `**[M17 실측]**`), 로드맵 W10 순서 10

- [ ] **Step 1: 판을 준비한다.** 새 판은 `master`의 개발용 VSIX다. 옛 판은 Task 1 직전의 커밋에 Task 5의 로그 줄과 Task 6의 하네스만 얹은 worktree에서 만든다. 옛 판의 가지는 올리지 않는다.
- [ ] **Step 2: E1.** 편집기는 한 번에 하나다. 3,000개 10번과 창 다시 불러오기 3번, 50,000개 3번과 1번. 옛 판은 3,000개만 10번. 재는 동안 시험이나 빌드를 함께 돌리지 않는다.
- [ ] **Step 3: E2.** 3,000개와 50,000개에서 5번씩. 옛 판은 3,000개 2번. 옛 판의 값이 10초를 넘어야 맞춤이 도는 중에 잰 것이다. 아니면 단계를 고친다.
- [ ] **Step 4: E3.** `queue-se-e1.json`–`queue-se-e4-large.json`을 그대로 돌린다. 2027-01-02의 보고서와 견준다.
- [ ] **Step 5: E4.** `m17.mjs unpack`을 새 판 5번, 옛 판 2번.
- [ ] **Step 6: 정한다.**

| 결과 | 하는 일 |
|---|---|
| 모두 통과 | 보고서를 병합하고 요청자에게 알린다. B부의 S2와 계획으로 간다 |
| E1이 기준을 넘는다 | 엔진만 잰 값과의 차이가 어디서 나는지 먼저 찾는다. 그래도 닿지 못하면 7.3대로 호스트가 묶어 주기(4.1의 나)와 함께 요청자에게 묻는다 |
| E3에서 하나라도 잃는다 | 원인을 찾아 시험으로 재현하고 고친 뒤 E1–E3을 다시 잰다. 막을 수 없으면 Task 2를 되돌리고 요청자에게 알린다 |

- [ ] **Step 7: 치운다.** 격리 프로필, 클론, 서버(`onprem.mjs down`), 컨테이너, 옛 판의 worktree. 커밋: `docs(report): M17 A부 실측 E1–E4`.
