import { utimes, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { KEY_LENGTH, zeroize } from '@sbuild/crypto';
import {
  ALIVE_FILE,
  PING_DEADLINE_MS,
  REPO_ROOT,
  WORKSPACE_ROOT,
  type AddKeysMeta,
  type KeyBytes,
  type PingResult,
  type StartMeta,
  type StartResult,
} from '@sbuild/ext-protocol';
import { KeyRing, type SyncEngine, type SyncEngineOptions, type SyncIssue } from '@sbuild/sync';

export interface Disposable {
  dispose(): void;
}

export type EngineLike = Pick<
  SyncEngine,
  | 'initialLoad'
  | 'fullRescan'
  | 'enqueueWorkspace'
  | 'enqueueRepo'
  | 'addKey'
  | 'markUnavailable'
  | 'setActive'
  | 'pendingVersions'
  | 'stopped'
  | 'idle'
  | 'dispose'
>;

/** One deadline for the whole drain at stop: the final full rescan plus waiting for idle. */
export const STOP_DRAIN_TIMEOUT_MS = 10_000;
export const RESCAN_INTERVAL_MS = 120_000;
export const DEADLINE_CHECK_MS = 5_000;

export const NOT_SBUILD_CONTAINER = 'not an sbuild container';

export const LOCKED_MESSAGE =
  'SchrodingerBuild: UI 확장의 응답이 290초 동안 없어 편집을 잠갔습니다. 동기화를 멈췄고 키를 지웠습니다. 컨테이너는 곧 종료됩니다.';

// ---- keys ----------------------------------------------------------------------------------

/** Copies key bytes into a new Buffer and zeroes the source view (only the view, not its whole backing store). */
export function toBuffer(bytes: KeyBytes): Buffer {
  let view: Uint8Array;
  if (bytes instanceof ArrayBuffer) view = new Uint8Array(bytes);
  else if (ArrayBuffer.isView(bytes)) view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  else throw new TypeError('key must be a Uint8Array or an ArrayBuffer');
  const copy = Buffer.alloc(view.byteLength);
  copy.set(view);
  view.fill(0);
  return copy;
}

const isKeyBytes = (value: unknown): value is KeyBytes =>
  value instanceof ArrayBuffer || ArrayBuffer.isView(value);

/** DEK versions are uint32 in the file header. */
const isVersion = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 0xffffffff;

/** Same rule as the file header in `@sbuild/crypto` (`serializeHeader`). */
const PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function checkProjectId(value: unknown): string {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    throw new TypeError('projectId must be a lowercase UUID');
  }
  return value;
}

// Bytes reach a command only as top-level arguments or array elements (see the wire rule in
// @sbuild/ext-protocol). Every such value is copied and its source zeroed before anything is validated,
// so a rejected call leaves no key bytes behind in the arguments either.

/** Zeroes every binary value the editor can deliver in `value`: itself if binary, else array elements, recursively. */
function discardBinary(value: unknown): void {
  if (isKeyBytes(value)) zeroize(toBuffer(value));
  else if (Array.isArray(value)) for (const item of value) discardBinary(item);
}

/** Zeroes every key view in start/addKeys arguments that will not be used. */
export function discardKeys(args: readonly unknown[]): void {
  for (const arg of args) discardBinary(arg);
}

const takeKey = (value: unknown): Buffer | undefined => {
  if (isKeyBytes(value)) return toBuffer(value);
  discardBinary(value);
  return undefined;
};

/** Copies of the key array's elements; undefined marks a non-key element or a non-array. */
function takeKeyArray(raw: unknown): Array<Buffer | undefined> | undefined {
  if (!Array.isArray(raw)) {
    discardBinary(raw);
    return undefined;
  }
  return raw.map(takeKey);
}

function zeroTaken(...taken: Array<Buffer | undefined>): void {
  for (const key of taken) if (key !== undefined) zeroize(key);
}

const metaOf = <T>(raw: unknown): Partial<Record<keyof T, unknown>> => {
  discardBinary(raw);
  return (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Partial<Record<keyof T, unknown>>;
};

/** Pairs `versions[i]` with `keys[i]`: same length, uint32 versions without repeats, 32-byte keys. */
function pairKeys(versions: unknown, taken: Array<Buffer | undefined> | undefined): Array<{ version: number; key: Buffer }> {
  if (taken === undefined || taken.some((k) => k === undefined)) throw new TypeError('keys must be a list of key bytes');
  if (!Array.isArray(versions) || versions.length !== taken.length) throw new TypeError('versions must match keys one to one');
  if (!versions.every(isVersion)) throw new TypeError('key version must be a non-negative integer');
  if (new Set(versions).size !== versions.length) throw new TypeError('key versions must not repeat');
  const keys = taken as Buffer[];
  for (const key of keys) if (key.length !== KEY_LENGTH) throw new TypeError(`key must be ${KEY_LENGTH} bytes`);
  return versions.map((version, i) => ({ version, key: keys[i] }));
}

interface TakenStart {
  projectId: string;
  nameKey: Buffer;
  activeVersion: number;
  keys: Array<{ version: number; key: Buffer }>;
}

/** `WS.start(meta, nameKey, keys)`. */
export function takeStartArgs(args: readonly unknown[]): TakenStart {
  const [rawMeta, rawNameKey, rawKeys, ...rest] = args;
  discardKeys(rest);
  const meta = metaOf<StartMeta>(rawMeta);
  const nameKey = takeKey(rawNameKey);
  const taken = takeKeyArray(rawKeys);
  try {
    const projectId = checkProjectId(meta.projectId);
    if (nameKey === undefined || nameKey.length !== KEY_LENGTH) throw new TypeError(`nameKey must be ${KEY_LENGTH} bytes`);
    if (!isVersion(meta.activeVersion)) throw new TypeError('activeVersion must be a non-negative integer');
    const keys = pairKeys(meta.versions, taken);
    const activeVersion = meta.activeVersion;
    if (!keys.some((k) => k.version === activeVersion)) throw new TypeError('keys must include activeVersion');
    return { projectId, nameKey, activeVersion, keys };
  } catch (err) {
    zeroTaken(nameKey, ...(taken ?? []));
    throw err;
  }
}

interface TakenAddKeys {
  keys: Array<{ version: number; key: Buffer }>;
  activeVersion?: number;
  unavailable: number[];
}

/** `WS.addKeys(meta, keys)`. */
export function takeAddKeysArgs(args: readonly unknown[]): TakenAddKeys {
  const [rawMeta, rawKeys, ...rest] = args;
  discardKeys(rest);
  const meta = metaOf<AddKeysMeta>(rawMeta);
  const taken = takeKeyArray(rawKeys);
  try {
    const keys = pairKeys(meta.versions, taken);
    if (meta.activeVersion !== undefined && !isVersion(meta.activeVersion)) {
      throw new TypeError('activeVersion must be a non-negative integer');
    }
    const unavailable = meta.unavailable ?? [];
    if (!Array.isArray(unavailable) || !unavailable.every(isVersion)) {
      throw new TypeError('unavailable must be a list of versions');
    }
    return { keys, activeVersion: meta.activeVersion, unavailable };
  } catch (err) {
    zeroTaken(...(taken ?? []));
    throw err;
  }
}

export function parseProjectId(raw: unknown): string {
  return checkProjectId((raw as { projectId?: unknown } | null | undefined)?.projectId);
}

// ---- liveness ------------------------------------------------------------------------------

/** Locks for good once `limitMs` pass without a ping. `now` is a monotonic clock in ms. */
export class PingDeadline {
  private last: number;
  private isLocked = false;

  constructor(
    private readonly now: () => number,
    private readonly limitMs: number = PING_DEADLINE_MS,
  ) {
    this.last = now();
  }

  get locked(): boolean {
    return this.isLocked;
  }

  /** True once the deadline has passed. */
  check(): boolean {
    if (!this.isLocked && this.now() - this.last >= this.limitMs) this.isLocked = true;
    return this.isLocked;
  }

  /** Extends the deadline; false (and no extension) if it has already passed. */
  ping(): boolean {
    if (this.check()) return false;
    this.last = this.now();
    return true;
  }
}

/** Writes the current time into the alive file and sets its mtime, which the container watchdog reads. */
export async function touchAlive(file: string = ALIVE_FILE, now: Date = new Date()): Promise<void> {
  await writeFile(file, `${now.toISOString()}\n`);
  await utimes(file, now, now);
}

// ---- issues --------------------------------------------------------------------------------

const KEPT = '저장소 파일은 덮어쓰지 않았고, 이 경로의 작업 공간 변경은 저장소에 반영되지 않습니다.';

function repoIssueMessage(code: SyncIssue['code'], repoRel: string): string {
  const where = repoRel === '' ? '저장소' : `저장소 파일 ${repoRel}`;
  switch (code) {
    case 'WRONG_PROJECT':
      return `${where}: 다른 프로젝트의 암호문이라 작업 공간으로 가져오지 않았습니다. ${KEPT}`;
    case 'TAMPERED':
      return `${where}: 변조되었거나 손상되어 복호화하지 못했습니다. ${KEPT}`;
    case 'NOT_ENCRYPTED':
      return `${where}: 암호화되지 않은 파일이라 작업 공간으로 가져오지 않았습니다. ${KEPT}`;
    case 'MALFORMED_NAME':
      return `${where}: 이름을 복호화하지 못해 작업 공간으로 가져오지 않았습니다. 저장소 파일은 그대로 둡니다.`;
    case 'KEY_VERSION_UNAVAILABLE':
      return `${where}: 서버가 이 파일의 키 버전을 주지 않아 복호화할 수 없습니다. 같은 경로의 작업 공간 변경은 현재 키로 저장소에 씁니다(옛 내용은 git 이력에만 남습니다).`;
    case 'UNSUPPORTED_ENTRY':
      return `${where}: 일반 파일이나 폴더가 아니라 동기화하지 않았습니다.`;
    case 'IO_ERROR':
      return `${where}: 읽거나 쓰지 못했습니다. 다시 시도해도 실패했습니다.`;
    default:
      return `${where}: 동기화하지 못했습니다(${code}).`;
  }
}

function workspaceIssueMessage(code: SyncIssue['code'], plainRel: string): string {
  const where = plainRel === '' ? '작업 공간' : plainRel;
  switch (code) {
    case 'CONFLICT':
      return `${where}: 저장소와 작업 공간에서 함께 바뀌었습니다. 작업 공간 내용은 충돌 사본(.sbuild-conflict-…)으로 남기고 저장소 내용을 가져왔습니다.`;
    case 'NAME_TOO_LONG':
      return `${where}: 이름이 너무 길어 저장소에 저장하지 않았습니다.`;
    case 'INVALID_NAME':
      return `${where}: 저장소에 쓸 수 없는 이름(역슬래시 또는 NFC가 아닌 유니코드)이라 저장하지 않았습니다.`;
    case 'UNSUPPORTED_ENTRY':
      return `${where}: 일반 파일이나 폴더가 아니라(심볼릭 링크 등) 동기화하지 않았습니다.`;
    case 'IO_ERROR':
      return `${where}: 읽거나 쓰지 못했습니다. 다시 시도해도 실패했습니다.`;
    default:
      return `${where}: 동기화하지 못했습니다(${code}).`;
  }
}

/** Repo-side issues are described by their encrypted path only, even if a plaintext path came along. */
export function issueMessage(issue: SyncIssue): string {
  let text: string;
  if (issue.code === 'KEYS_DISPOSED') text = '키가 지워져 동기화를 멈췄습니다.';
  else if (issue.repoRel !== undefined) text = repoIssueMessage(issue.code, issue.repoRel);
  else if (issue.plainRel !== undefined) text = workspaceIssueMessage(issue.code, issue.plainRel);
  else text = `동기화 문제가 생겼습니다(${issue.code}).`;
  return `SchrodingerBuild: ${text}`;
}

/** Shows each distinct issue once per session and counts them. Only the count leaves this extension. */
export class IssueReporter {
  private readonly seen = new Set<string>();

  constructor(private readonly show: (message: string) => void) {}

  get count(): number {
    return this.seen.size;
  }

  report(issue: SyncIssue): void {
    const key =
      issue.repoRel !== undefined
        ? JSON.stringify([issue.code, 'r', issue.repoRel])
        : JSON.stringify([issue.code, 'w', issue.plainRel ?? null]);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    try {
      this.show(issueMessage(issue));
    } catch {
      // Showing a warning must not break the engine's queue.
    }
  }
}

// ---- settings and environment --------------------------------------------------------------

export interface AutoSaveSettings {
  autoSave: unknown;
  autoSaveDelay: unknown;
  localHistoryEnabled: unknown;
}

/** Names of the effective settings that differ from design 7 (autosave within 1 s, no local history). */
export function autoSaveProblems(s: AutoSaveSettings): string[] {
  const problems: string[] = [];
  if (s.autoSave !== 'afterDelay') problems.push('files.autoSave');
  if (typeof s.autoSaveDelay !== 'number' || !(s.autoSaveDelay <= 1000)) problems.push('files.autoSaveDelay');
  if (s.localHistoryEnabled !== false) problems.push('workbench.localHistory.enabled');
  return problems;
}

export function autoSaveWarning(problems: string[]): string {
  return (
    `SchrodingerBuild: 편집기 설정이 기준과 다릅니다: ${problems.join(', ')}. ` +
    '기준은 files.autoSave=afterDelay, files.autoSaveDelay<=1000, workbench.localHistory.enabled=false입니다. ' +
    '편집 세션이 갑자기 끝나면 저장하지 않은 변경은 사라집니다.'
  );
}

export function isSbuildContainer(env: { remoteName: string | undefined; folderPaths: string[]; runDirExists: boolean }): boolean {
  return (
    env.remoteName === 'attached-container' &&
    env.folderPaths.length === 1 &&
    env.folderPaths[0].replace(/\/+$/, '') === WORKSPACE_ROOT &&
    env.runDirExists
  );
}

// ---- paths ---------------------------------------------------------------------------------

/** Workspace-relative path for an absolute container path; `''` for the root, undefined outside it. */
export function workspaceRel(absPath: string): string | undefined {
  const normalized = posix.normalize(absPath).replace(/\/+$/, '');
  if (normalized === WORKSPACE_ROOT) return '';
  if (!normalized.startsWith(`${WORKSPACE_ROOT}/`)) return undefined;
  return normalized.slice(WORKSPACE_ROOT.length + 1);
}

/** Repo-relative paths from the UI extension, minus anything absolute or escaping the repo. */
export function cleanRepoRels(raw: unknown): string[] {
  const list = (raw as { repoRels?: unknown } | null | undefined)?.repoRels;
  if (!Array.isArray(list)) return [];
  const out = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const rel = item.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    if (rel === '.' || rel === '') {
      out.add('');
      continue;
    }
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.includes('\0')) continue;
    if (rel.split('/').some((segment) => segment === '..' || segment === '')) continue;
    out.add(rel);
  }
  return [...out];
}

// ---- session -------------------------------------------------------------------------------

type StoppableEngine = Pick<EngineLike, 'fullRescan' | 'stopped' | 'idle' | 'dispose'>;

/** One editing session: the engine, the keys it owns and whatever feeds it. */
export class Session<E extends StoppableEngine = EngineLike> {
  private stopping: Promise<void> | undefined;

  constructor(
    readonly engine: E,
    private readonly keys: Disposable,
    readonly reporter: IssueReporter,
    private readonly disposables: Disposable[] = [],
    private readonly drainTimeoutMs: number = STOP_DRAIN_TIMEOUT_MS,
  ) {}

  /**
   * Rescans both sides and lets queued work finish (together up to the timeout), stops the engine,
   * and only then zeroes the keys.
   */
  stop(): Promise<void> {
    this.stopping ??= this.run();
    return this.stopping;
  }

  private async run(): Promise<void> {
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.drainTimeoutMs);
      });
      // The rescan picks up a save whose watcher event arrives after stop and a pending .gitignore reload.
      const settle = (async () => {
        if (!this.engine.stopped()) {
          try {
            await this.engine.fullRescan();
          } catch {
            // Still wait for idle and dispose.
          }
        }
        await this.engine.idle();
      })().catch(() => {
        // Dispose and zeroize regardless.
      });
      try {
        await Promise.race([settle, timeout]);
      } finally {
        clearTimeout(timer);
      }
      await this.engine.dispose();
    } finally {
      this.keys.dispose();
      for (const d of this.disposables) {
        try {
          d.dispose();
        } catch {
          // Keep releasing the rest.
        }
      }
    }
  }
}

export interface ControllerDeps {
  createEngine(opts: SyncEngineOptions): EngineLike;
  /** Calls `onChange` with a workspace-relative path for every created, changed or deleted entry. */
  watchWorkspace(onChange: (plainRel: string) => void): Disposable;
  showWarning(message: string): void;
  aliveFile?: string;
  /** Monotonic clock in ms. */
  now?: () => number;
  repoRoot?: string;
  workspaceRoot?: string;
  rescanIntervalMs?: number;
  deadlineCheckMs?: number;
  stopDrainTimeoutMs?: number;
}

/** Everything the commands do, without the editor API. */
export class WorkspaceController {
  private session: Session | undefined;
  private deadline: PingDeadline | undefined;
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private lastIssues = 0;
  private isLocked = false;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly deps: ControllerDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  get locked(): boolean {
    return this.isLocked;
  }

  get active(): boolean {
    return this.session !== undefined;
  }

  /** The command's arguments as they arrived: `(meta, nameKey, keys)`. */
  async start(raw: readonly unknown[]): Promise<StartResult> {
    // Copy and zero the incoming key views right away, before queueing behind anything.
    const args = takeStartArgs(raw);
    return this.serial(async () => {
      if (this.isLocked) {
        zeroize(args.nameKey);
        for (const { key } of args.keys) zeroize(key);
        throw new Error('editing is locked');
      }
      await this.stopSession();
      return this.startSession(args);
    });
  }

  async ping(): Promise<PingResult> {
    if (this.isLocked || (this.deadline !== undefined && !this.deadline.ping())) {
      void this.lock();
      return { pendingVersions: [], issues: this.issueCount(), engineStopped: true };
    }
    await touchAlive(this.deps.aliveFile ?? ALIVE_FILE);
    const engine = this.session?.engine;
    return {
      pendingVersions: engine?.pendingVersions() ?? [],
      issues: this.issueCount(),
      engineStopped: engine === undefined || engine.stopped(),
    };
  }

  /** The command's arguments as they arrived: `(meta, keys)`. */
  async addKeys(raw: readonly unknown[]): Promise<void> {
    const args = takeAddKeysArgs(raw);
    const session = this.session;
    if (session === undefined) {
      for (const { key } of args.keys) zeroize(key);
      throw new Error('no editing session');
    }
    // The engine's KeyRing owns each buffer from here on (and zeroes duplicates).
    for (const { version, key } of args.keys) await session.engine.addKey(version, key);
    for (const version of args.unavailable) await session.engine.markUnavailable(version);
    if (args.activeVersion !== undefined) session.engine.setActive(args.activeVersion);
  }

  repoChanged(raw: unknown): void {
    const engine = this.session?.engine;
    if (engine === undefined) return;
    for (const rel of cleanRepoRels(raw)) engine.enqueueRepo(rel);
  }

  stop(): Promise<void> {
    return this.serial(() => this.stopSession());
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private issueCount(): number {
    return this.session?.reporter.count ?? this.lastIssues;
  }

  private async startSession(args: TakenStart): Promise<StartResult> {
    const { projectId, nameKey, activeVersion } = args;
    const active = args.keys.find((k) => k.version === activeVersion)!;
    const keys = new KeyRing(nameKey, active);
    for (const k of args.keys) if (k !== active) keys.add(k.version, k.key);

    const reporter = new IssueReporter((message) => this.deps.showWarning(message));
    const disposables: Disposable[] = [];
    let session: Session | undefined;
    try {
      const engine = this.deps.createEngine({
        repoRoot: this.deps.repoRoot ?? REPO_ROOT,
        workspaceRoot: this.deps.workspaceRoot ?? WORKSPACE_ROOT,
        projectId,
        keys,
        onIssue: (issue) => reporter.report(issue),
      });
      session = new Session(engine, keys, reporter, disposables, this.deps.stopDrainTimeoutMs);
      this.session = session;
      this.lastIssues = 0;

      const { files } = await engine.initialLoad();
      disposables.push(this.deps.watchWorkspace((rel) => engine.enqueueWorkspace(rel)));
      // Catches changes made while the initial load ran.
      await engine.fullRescan();

      this.deadline = new PingDeadline(this.now);
      this.timers.push(
        unref(setInterval(() => void engine.fullRescan(), this.deps.rescanIntervalMs ?? RESCAN_INTERVAL_MS)),
        unref(
          setInterval(() => {
            if (this.deadline?.check()) void this.lock();
          }, this.deps.deadlineCheckMs ?? DEADLINE_CHECK_MS),
        ),
      );
      return { files, pendingVersions: engine.pendingVersions(), issues: reporter.count };
    } catch (err) {
      if (session === undefined) keys.dispose();
      else await this.stopSession().catch(() => {});
      throw err;
    }
  }

  private async stopSession(): Promise<void> {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
    this.deadline = undefined;
    const session = this.session;
    if (session === undefined) return;
    this.session = undefined;
    this.lastIssues = session.reporter.count;
    await session.stop();
  }

  private async lock(): Promise<void> {
    if (this.isLocked) return;
    this.isLocked = true;
    try {
      await this.serial(() => this.stopSession());
    } catch {
      // Session.stop zeroes the keys even when the engine fails to stop.
    }
    this.deps.showWarning(LOCKED_MESSAGE);
  }
}

function unref<T>(timer: T): T {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}
