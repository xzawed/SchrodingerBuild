import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { decryptFile, encryptFile, encryptPath, zeroize } from '@sbuild/crypto';
import {
  DEFAULT_IGNORED_MAX_BYTES,
  END_SIGNAL_CHECK_MS,
  END_SIGNAL_LATE_MAX_MS,
  END_STEP,
  FLUSH_MS,
  MAX_DESTROYED_VERSIONS,
  MAX_IGNORED_MAX_BYTES,
  MAX_PROJECT_CONFIG_BYTES,
  NO_HOST_STEP,
  OUTBOX_ROOT,
  PING_DEADLINE_MS,
  encodeAddKeysArgs,
  encodeStartArgs,
  type StartMeta,
} from '@sbuild/ext-protocol';
import {
  type ContentRecord,
  DEFAULT_VAULT_EXCLUDES,
  type DraftInput,
  DraftStore,
  type GitObjectRead,
  ImportTargetNotEmptyError,
  ImportTooLargeError,
  type ImportResult,
  KeyRing,
  LongJobInterruptedError,
  type MergeWriteOutcome,
  type RepoRekeyResult,
  type RepoWrite,
  type RepoWriteResult,
  type RepoWriter,
  type SavedBase,
  type SettleOutcome,
  SyncEngine,
  type SyncEngineOptions,
  type Unwritten,
  type VaultConfig,
  directRepoWriter,
  nodeFs,
} from '@sbuild/sync';
import {
  CleanHashes,
  DEADLINE_CHECK_MS,
  DRAFTS_RESTORE_FAILED_MESSAGE,
  type DocSnapshot,
  VAULT_RESTORE_FAILED_MESSAGE,
  type EngineLike,
  ISSUE_QUIET_MS,
  IssueReporter,
  LOCKED_MESSAGE,
  PingDeadline,
  RESCAN_INTERVAL_MS,
  WorkspaceController,
  autoSaveProblems,
  cleanNoteOnChange,
  cleanRepoRels,
  discardKeys,
  diskMatchesText,
  draftInputs,
  isSbuildContainer,
  parseProjectId,
  readProjectConfigFile,
  restoreNotices,
  scanAllVersions,
  takeAddKeysArgs,
  takeStartArgs,
  terminalProblems,
  terminalWarning,
  toBuffer,
  touchAlive,
  workspaceRel,
} from '../src/session.js';
import type { GitHost } from '../src/git-model.js';
import { NO_OUTBOX_MESSAGE, REPO_BATCH_BYTES, REPO_BATCH_OPS } from '../src/host-repo-writer.js';

vi.mock('@sbuild/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sbuild/crypto')>();
  return { ...actual, zeroize: vi.fn(actual.zeroize) };
});

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const temps: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

const isZero = (bytes: Uint8Array) => bytes.every((b) => b === 0);

/** Runs `fn` right away; a vitest Mock drops the generic signature, so it is added back. */
function exclusiveMock(onRun: () => void = () => {}) {
  const mock = vi.fn(async (fn: () => Promise<unknown>) => {
    onRun();
    return fn();
  });
  return mock as typeof mock & EngineLike['runExclusive'];
}

const REKEY_RESULT: RepoRekeyResult = {
  version: 2,
  rewritten: 3,
  current: 1,
  unavailable: 1,
  unavailableVersions: [1],
  newer: 0,
  changed: 0,
  failed: 0,
  missingVersions: [],
  skipped: 0,
};

function fakeEngine(log: string[] = [], name = 'e') {
  return {
    rekeyRepo: vi.fn(async (): Promise<RepoRekeyResult> => ({ ...REKEY_RESULT })),
    importFrom: vi.fn(
      async (_sourceRoot: string): Promise<ImportResult> => ({ files: 0, bytes: 0, ignored: 0, skipped: 0 }),
    ),
    interruptLong: vi.fn(() => {
      log.push(`interrupt:${name}`);
    }),
    initialLoad: vi.fn(async () => {
      log.push(`load:${name}`);
      return { files: 0 };
    }),
    fullRescan: vi.fn(async () => {
      log.push(`rescan:${name}`);
    }),
    enqueueWorkspace: vi.fn(),
    enqueueRepo: vi.fn(),
    addKey: vi.fn(async () => {}),
    markUnavailable: vi.fn(async (_version: number) => {}),
    setActive: vi.fn(),
    pendingVersions: vi.fn((): number[] => []),
    stopped: vi.fn(() => false),
    idle: vi.fn(async () => {}),
    dispose: vi.fn(async () => {
      log.push(`dispose:${name}`);
    }),
    enableVault: vi.fn((_config: VaultConfig) => {
      log.push(`enableVault:${name}`);
    }),
    restoreVault: vi.fn(async () => {
      log.push(`restoreVault:${name}`);
      return { restored: 0, kept: 0, discarded: 0, missingVersions: [] as number[] };
    }),
    runExclusive: exclusiveMock(() => log.push(`exclusive:${name}`)),
    isIgnoredPath: vi.fn(async (_rel: string) => false),
    contentRecord: vi.fn(async (_rel: string, _hash: string): Promise<ContentRecord> => 'recorded'),
    vaultSkipped: vi.fn(() => 0),
    ...fakeEndMethods((what) => log.push(`${what}:${name}`)),
    ...fakeGitMethods(),
  };
}

/** The engine's part in the end of a session: nothing is unwritten, and the vault has everything. */
function fakeEndMethods(note: (what: string) => void = () => {}) {
  const nothing = async (): Promise<Unwritten> => ({ files: [], deleted: [], complete: true });
  return {
    adoptBases: vi.fn(async (_files: readonly SavedBase[]) => {}),
    flushWorkspace: vi.fn((_opts: { timeoutMs: number; last?: true }) => (note('flush'), nothing())),
    unwritten: vi.fn((_opts: { timeoutMs: number }) => nothing()),
    sealIgnored: vi.fn(async (_opts: { timeoutMs: number }) => ({ missed: 0, complete: true })),
  };
}

/** The engine's git methods, refusing everything; the session does not call them. */
function fakeGitMethods() {
  return {
    readGitObject: vi.fn((_data: Buffer, _plainRel: string): GitObjectRead => ({ kind: 'stopped' })),
    decryptRepoPath: vi.fn((_repoRel: string): string | undefined => undefined),
    encryptRepoPath: vi.fn((_plainRel: string): string | undefined => undefined),
    writeMergeResult: vi.fn(
      async (_p: { plainRel: string; repoRel: string; baseCipher: Buffer; text: Buffer }): Promise<MergeWriteOutcome> =>
        'unsupported',
    ),
    settlePath: vi.fn(
      async (_p: { plainRel: string; repoRel: string; deleteWorkspace?: boolean }): Promise<SettleOutcome> => 'unsettled',
    ),
  };
}

const SIGNAL = `end-${'0'.repeat(32)}`;

/** `[meta, nameKey, key]` with nameKey filled with `fill` and the version 1 key with `fill + 1`. */
function startArgs(
  fill = 1,
  projectId = PROJECT,
  ignoredMaxBytes = DEFAULT_IGNORED_MAX_BYTES,
  destroyedVersions: number[] = [],
  endSignal = SIGNAL,
): [StartMeta, Uint8Array, Uint8Array] {
  const [meta, nameKey, key] = encodeStartArgs({
    projectId,
    nameKey: new Uint8Array(32).fill(fill),
    activeVersion: 1,
    keys: [{ version: 1, key: new Uint8Array(32).fill(fill + 1) }],
    ignoredMaxBytes,
    destroyedVersions,
    endSignal,
  });
  return [meta, nameKey as Uint8Array, key as Uint8Array];
}

interface FakeControllerOptions {
  now?: () => number;
  log?: string[];
  /** Gets the controller's import root as well. */
  rootExists?: (path: string) => boolean;
  readProjectConfig?: () => Promise<string | undefined>;
  /** Adjusts each fake engine as it is created. */
  setup?: (engine: ReturnType<typeof fakeEngine>) => void;
  git?: GitHost;
  onGitChange?: () => void;
  onHistoryChange?: () => void;
  createRepoWriter?: () => RepoWriter;
  editors?: () => readonly DraftInput[];
  endSignalCheckMs?: number;
  lstat?: (path: string) => Promise<unknown>;
}

/** For the controllers over fake engines, which write nothing. */
const NO_WRITER: RepoWriter = { apply: async () => [], removeTemps: async () => 0 };

/** A controller over fake engines that records every KeyRing it was given. */
async function fakeController(opts: FakeControllerOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-fake-'));
  temps.push(dir);
  const log = opts.log ?? [];
  const engines: Array<ReturnType<typeof fakeEngine>> = [];
  const rings: KeyRing[] = [];
  const shown: string[] = [];
  const infos: string[] = [];
  const createEngine = vi.fn((o: SyncEngineOptions) => {
    rings.push(o.keys);
    const engine = fakeEngine(log, String(engines.length + 1));
    opts.setup?.(engine);
    engines.push(engine);
    return engine;
  });
  const drafts = join(dir, 'drafts');
  const ignored = join(dir, 'ignored');
  await mkdir(drafts);
  await mkdir(ignored);
  const ctl = new WorkspaceController({
    createEngine,
    watchWorkspace: () => {
      log.push('watch');
      return { dispose: () => log.push('watcher') };
    },
    showWarning: (message) => shown.push(message),
    showInfo: (message) => infos.push(message),
    aliveFile: join(dir, 'alive'),
    now: opts.now,
    workspaceRoot: join(dir, 'ws'),
    draftsRoot: drafts,
    ignoredRoot: ignored,
    importRoot: join(dir, 'import'),
    rootExists: opts.rootExists ?? (() => true),
    readProjectConfig: opts.readProjectConfig,
    git: opts.git,
    onGitChange: opts.onGitChange,
    onHistoryChange: opts.onHistoryChange,
    outboxRoot: join(dir, 'outbox'),
    createRepoWriter: opts.createRepoWriter ?? (() => NO_WRITER),
    editorDrafts: opts.editors ?? (() => []),
    endSignalCheckMs: opts.endSignalCheckMs,
    lstat: opts.lstat,
  });
  return {
    ctl,
    engines,
    rings,
    shown,
    infos,
    log,
    createEngine,
    alive: join(dir, 'alive'),
    drafts,
    ignored,
    ws: join(dir, 'ws'),
    importRoot: join(dir, 'import'),
    outbox: join(dir, 'outbox'),
  };
}

test('toBuffer copies ArrayBuffer and Uint8Array keys and zeroes the source view', () => {
  const ab = new ArrayBuffer(32);
  new Uint8Array(ab).fill(7);
  const fromAb = toBuffer(ab);
  expect(Buffer.isBuffer(fromAb)).toBe(true);
  expect(fromAb.equals(Buffer.alloc(32, 7))).toBe(true);
  expect(new Uint8Array(ab).every((b) => b === 0)).toBe(true);

  const backing = new Uint8Array(48).fill(9);
  const view = backing.subarray(8, 40);
  const fromView = toBuffer(view);
  expect(fromView.equals(Buffer.alloc(32, 9))).toBe(true);
  expect(view.every((b) => b === 0)).toBe(true);
  // Only the view is zeroed, not the bytes around it.
  expect(backing.subarray(0, 8).every((b) => b === 9)).toBe(true);
  expect(backing.subarray(40).every((b) => b === 9)).toBe(true);

  // The copy does not share memory with the source.
  fromView[0] = 1;
  expect(view[0]).toBe(0);
});

test('ping deadline: no ping for 290 s marks the session locked; a ping before that extends it', () => {
  let now = 1_000;
  const deadline = new PingDeadline(() => now);

  now += PING_DEADLINE_MS - 1;
  expect(deadline.check()).toBe(false);
  expect(deadline.ping()).toBe(true);

  now += PING_DEADLINE_MS - 1;
  expect(deadline.check()).toBe(false);
  expect(deadline.locked).toBe(false);

  now += 1;
  expect(deadline.check()).toBe(true);
  expect(deadline.locked).toBe(true);

  // Once locked, a late ping does not unlock it.
  expect(deadline.ping()).toBe(false);
  now += 1;
  expect(deadline.check()).toBe(true);
});

test('touchAlive writes the alive file and changes its mtime', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-alive-'));
  temps.push(dir);
  const alive = join(dir, 'alive');

  await touchAlive(alive);
  const first = await stat(alive);
  expect(first.isFile()).toBe(true);

  const old = new Date(Date.now() - 600_000);
  await utimes(alive, old, old);
  await touchAlive(alive);
  const second = await stat(alive);
  expect(second.mtimeMs).toBeGreaterThan(old.getTime() + 500_000);

  await writeFile(alive, 'x');
  const fixed = new Date(Date.now() + 3_600_000);
  await touchAlive(alive, fixed);
  expect(Math.round((await stat(alive)).mtimeMs / 1000)).toBe(Math.round(fixed.getTime() / 1000));
});

test('issue reporter shows each issue once and counts them; repo issues never include plainRel', () => {
  const shown: string[] = [];
  const reporter = new IssueReporter((message) => shown.push(message));

  reporter.report({ code: 'NAME_TOO_LONG', plainRel: 'src/main.go' });
  reporter.report({ code: 'NAME_TOO_LONG', plainRel: 'src/main.go' });
  reporter.report({ code: 'TAMPERED', repoRel: 'AbCdEf/GhIj' });
  reporter.report({ code: 'TAMPERED', repoRel: 'AbCdEf/GhIj' });
  reporter.report({ code: 'WRONG_PROJECT', repoRel: 'XyZ', plainRel: 'secret/plan.txt' });
  reporter.report({ code: 'KEYS_DISPOSED' });

  expect(reporter.count).toBe(4);
  expect(shown).toHaveLength(4);
  expect(shown[0]).toContain('src/main.go');
  expect(shown[1]).toContain('AbCdEf/GhIj');
  expect(shown[2]).toContain('XyZ');
  expect(shown[2]).not.toContain('secret/plan.txt');

  // WRONG_PROJECT and TAMPERED never overwrite the repo file, and the warning says so and why.
  expect(shown[1]).toContain('저장소 파일은 덮어쓰지 않았');
  expect(shown[1]).toMatch(/변조|손상/);
  expect(shown[2]).toContain('저장소 파일은 덮어쓰지 않았');
  expect(shown[2]).toContain('다른 프로젝트');

  const sameRepoPathOtherPlain = new IssueReporter(() => {});
  sameRepoPathOtherPlain.report({ code: 'NOT_ENCRYPTED', repoRel: 'a', plainRel: 'one' });
  sameRepoPathOtherPlain.report({ code: 'NOT_ENCRYPTED', repoRel: 'a', plainRel: 'two' });
  expect(sameRepoPathOtherPlain.count).toBe(1);
});

test('every conflict is shown and counted, also one on a path that had a conflict before', () => {
  const shown: string[] = [];
  const reporter = new IssueReporter((message) => shown.push(message));

  for (const plainRel of ['a.go', 'a.go', 'b.go', 'a.go', 'a.go']) reporter.report({ code: 'CONFLICT', plainRel });

  expect(reporter.count).toBe(5);
  expect(shown.map((message) => /\w\.go/.exec(message)?.[0])).toEqual(['a.go', 'a.go', 'b.go', 'a.go', 'a.go']);
});

test('after three notices of a code the rest come as one line with their number, once it is quiet', () => {
  vi.useFakeTimers();
  const shown: string[] = [];
  const reporter = new IssueReporter((message) => shown.push(message));
  const files = (from: number, to: number) => {
    for (let i = from; i < to; i++) reporter.report({ code: 'NOT_ENCRYPTED', repoRel: `enc${i}`, plainRel: `secret${i}.txt` });
  };

  files(0, 3000);
  expect(reporter.count).toBe(3000);
  expect(shown).toHaveLength(3);
  for (const i of [0, 1, 2]) expect(shown[i]).toContain(`enc${i}:`);

  vi.advanceTimersByTime(ISSUE_QUIET_MS - 1);
  // Not quiet yet: the wait starts again.
  files(3000, 3001);
  vi.advanceTimersByTime(ISSUE_QUIET_MS - 1);
  expect(shown).toHaveLength(3);
  vi.advanceTimersByTime(1);
  expect(shown.slice(3)).toEqual([
    'SchrodingerBuild: 이 밖에 저장소 쪽 2998개: 암호화되지 않은 파일이라 작업 공간으로 가져오지 않았습니다. ' + shown[0].slice(shown[0].indexOf('저장소 파일은')),
  ]);

  // Known ones change nothing; new ones update the line.
  files(0, 3001);
  expect(vi.getTimerCount()).toBe(0);
  files(3001, 3003);
  vi.advanceTimersByTime(ISSUE_QUIET_MS);
  expect(shown).toHaveLength(5);
  expect(shown[4]).toContain('이 밖에 저장소 쪽 3000개:');
  expect(reporter.count).toBe(3003);
  for (const message of shown) expect(message).not.toContain('secret');
});

test('each code has its own notices and its own line', () => {
  vi.useFakeTimers();
  const shown: string[] = [];
  const reporter = new IssueReporter((message) => shown.push(message));

  for (let i = 0; i < 5; i++) reporter.report({ code: 'NOT_ENCRYPTED', repoRel: `enc${i}` });
  for (let i = 0; i < 4; i++) reporter.report({ code: 'UNSUPPORTED_VERSION', repoRel: `enc${i}` });
  reporter.report({ code: 'WRONG_PROJECT', repoRel: 'enc' });
  expect(shown).toHaveLength(7);

  vi.advanceTimersByTime(ISSUE_QUIET_MS);
  expect(shown).toHaveLength(9);
  expect(shown[7]).toMatch(/이 밖에 저장소 쪽 2개: 암호화되지 않은/);
  expect(shown[8]).toMatch(/이 밖에 저장소 쪽 1개: 이 확장이 모르는/);
  for (const message of shown.slice(7)) expect(message).not.toContain('enc');
});

test('issues of the workspace side are counted apart from the repo side of their code, and ten of them are named', () => {
  vi.useFakeTimers();
  for (const code of ['IO_ERROR', 'UNSUPPORTED_ENTRY', 'NAME_TOO_LONG', 'INVALID_NAME'] as const) {
    const shown: string[] = [];
    const reporter = new IssueReporter((message) => shown.push(message));
    for (let i = 0; i < 5; i++) reporter.report({ code, repoRel: `enc${i}` });
    expect(shown, code).toHaveLength(3);
    for (let i = 0; i < 12; i++) reporter.report({ code, plainRel: `mine${i}` });
    expect(shown.slice(3).map((message) => /mine\d+(?=:)/.exec(message)?.[0]), code).toEqual(Array.from({ length: 10 }, (_, i) => `mine${i}`));

    vi.advanceTimersByTime(ISSUE_QUIET_MS);
    expect(shown, code).toHaveLength(15);
    expect(shown[13]).toMatch(/^SchrodingerBuild: 이 밖에 저장소 쪽 2개: /);
    expect(shown[14]).toMatch(/^SchrodingerBuild: 이 밖에 작업 공간 쪽 2개: /);
    for (const message of shown.slice(13)) expect(message).not.toMatch(/enc|mine/);
    expect(reporter.count).toBe(17);
  }
});

test('conflicts and damaged files are shown one by one up to ten, then as one line too', () => {
  vi.useFakeTimers();
  for (const code of ['CONFLICT', 'TAMPERED'] as const) {
    const shown: string[] = [];
    const reporter = new IssueReporter((message) => shown.push(message));
    for (let i = 0; i < 12; i++) reporter.report(code === 'CONFLICT' ? { code, plainRel: 'a.go' } : { code, repoRel: `enc${i}` });

    expect(shown, code).toHaveLength(10);
    vi.advanceTimersByTime(ISSUE_QUIET_MS);
    expect(shown, code).toHaveLength(11);
    expect(shown[10]).toContain(code === 'CONFLICT' ? '이 밖에 작업 공간 쪽 2개:' : '이 밖에 저장소 쪽 2개:');
    expect(reporter.count).toBe(12);
  }
});

test('a disposed issue reporter shows no line any more', () => {
  vi.useFakeTimers();
  const shown: string[] = [];
  const reporter = new IssueReporter((message) => shown.push(message));
  for (let i = 0; i < 5; i++) reporter.report({ code: 'NOT_ENCRYPTED', repoRel: `enc${i}` });

  reporter.dispose();
  expect(vi.getTimerCount()).toBe(0);
  reporter.report({ code: 'NOT_ENCRYPTED', repoRel: 'late' });
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(10 * ISSUE_QUIET_MS);
  expect(shown).toHaveLength(3);
  expect(reporter.count).toBe(6);
});

test('a repo file in a newer format asks for an extension update and never names the plaintext path', () => {
  const shown: string[] = [];
  new IssueReporter((message) => shown.push(message)).report({ code: 'UNSUPPORTED_VERSION', repoRel: 'x', plainRel: 'secret.go' });

  expect(shown).toHaveLength(1);
  expect(shown[0]).toContain('확장을 업데이트하세요');
  expect(shown[0]).toContain('저장소 파일은 덮어쓰지 않았');
  expect(shown[0]).toContain('x');
  expect(shown[0]).not.toContain('secret.go');
});

test('a refused repo write says the clone was not written and names only the encrypted path', () => {
  const shown: string[] = [];
  new IssueReporter((message) => shown.push(message)).report({ code: 'REPO_WRITE_REJECTED', repoRel: 'enc/x', plainRel: 'secret.go' });

  expect(shown).toEqual([
    'SchrodingerBuild: 저장소 파일 enc/x: 저장소 반영이 거부되어 이 변경을 클론에 쓰지 못했습니다. 작업 공간 파일은 그대로 둡니다.',
  ]);
});

test('autoSaveProblems lists the settings that do not match', () => {
  expect(
    autoSaveProblems({ autoSave: 'afterDelay', autoSaveDelay: 1000, localHistoryEnabled: false }),
  ).toEqual([]);
  expect(
    autoSaveProblems({ autoSave: 'afterDelay', autoSaveDelay: 200, localHistoryEnabled: false }),
  ).toEqual([]);
  expect(autoSaveProblems({ autoSave: 'off', autoSaveDelay: 1000, localHistoryEnabled: false })).toEqual([
    'files.autoSave',
  ]);
  expect(
    autoSaveProblems({ autoSave: 'onFocusChange', autoSaveDelay: 5000, localHistoryEnabled: true }),
  ).toEqual(['files.autoSave', 'files.autoSaveDelay', 'workbench.localHistory.enabled']);
  expect(
    autoSaveProblems({ autoSave: undefined, autoSaveDelay: undefined, localHistoryEnabled: undefined }),
  ).toEqual(['files.autoSave', 'files.autoSaveDelay', 'workbench.localHistory.enabled']);
});

// What the container's Machine settings give (packages/ext-ui/src/languages.ts); the project's settings come before them.
const TERMINAL_OFF = { enablePersistentSessions: false, persistentSessionReviveProcess: 'never', shellIntegrationHistory: 0 };
const SESSIONS = 'terminal.integrated.enablePersistentSessions';
const REVIVE = 'terminal.integrated.persistentSessionReviveProcess';
const HISTORY = 'terminal.integrated.shellIntegration.history';

test('terminalProblems is empty for the container settings and for keys an editor does not have', () => {
  expect(terminalProblems(TERMINAL_OFF)).toEqual([]);
  expect(
    terminalProblems({ enablePersistentSessions: undefined, persistentSessionReviveProcess: undefined, shellIntegrationHistory: undefined }),
  ).toEqual([]);
});

test('terminalProblems lists the settings that keep terminal text on the host', () => {
  // The editors' defaults, as in a container without the Machine settings.
  expect(terminalProblems({ enablePersistentSessions: true, persistentSessionReviveProcess: 'onExit', shellIntegrationHistory: 100 })).toEqual([
    SESSIONS,
    REVIVE,
    HISTORY,
  ]);
  expect(terminalProblems({ ...TERMINAL_OFF, enablePersistentSessions: true })).toEqual([SESSIONS]);
  expect(terminalProblems({ ...TERMINAL_OFF, shellIntegrationHistory: 1 })).toEqual([HISTORY]);
  for (const revive of ['onExit', 'onExitAndWindowClose', 'later']) {
    expect(terminalProblems({ ...TERMINAL_OFF, enablePersistentSessions: true, persistentSessionReviveProcess: revive })).toEqual([SESSIONS, REVIVE]);
    // The editors do not look at it while sessions are off.
    expect(terminalProblems({ ...TERMINAL_OFF, persistentSessionReviveProcess: revive })).toEqual([]);
  }
});

test('terminalProblems reads a value of the wrong type as the editors do', () => {
  for (const off of [0, '', null]) expect(terminalProblems({ ...TERMINAL_OFF, enablePersistentSessions: off })).toEqual([]);
  for (const on of ['false', 1, {}]) expect(terminalProblems({ ...TERMINAL_OFF, enablePersistentSessions: on })).toEqual([SESSIONS]);
  // Anything but a number is the default of 100 commands; a limit below 0 keeps none.
  for (const history of ['0', false, null, NaN]) expect(terminalProblems({ ...TERMINAL_OFF, shellIntegrationHistory: history })).toEqual([HISTORY]);
  expect(terminalProblems({ ...TERMINAL_OFF, shellIntegrationHistory: -1 })).toEqual([]);
});

test('terminalWarning names the settings, what they should be and what they keep', () => {
  const text = terminalWarning([SESSIONS, HISTORY]);
  expect(text).toContain(`${SESSIONS}, ${HISTORY}`);
  expect(text).toContain('이 PC');
  // The editors cut a message at 1000 characters.
  expect(terminalWarning([SESSIONS, REVIVE, HISTORY]).length).toBeLessThan(1000);
});

test('the end of a session: the end step with its keys, and then what fed the engine', async () => {
  const log: string[] = [];
  const { ctl, rings, engines } = await fakeController({ log });
  await ctl.start(startArgs());
  const key = rings[0].get(1)!;
  let atDispose: boolean | undefined;
  engines[0].dispose.mockImplementation(async () => {
    log.push('dispose:1');
    atDispose = isZero(key);
  });
  const keys = rings[0].dispose.bind(rings[0]);
  rings[0].dispose = () => (log.push('keys'), keys());
  log.length = 0;

  expect(await ctl.stop()).toEqual({ editors: { saved: 0, failed: 0 }, files: { kept: 0, lost: 0 } });

  expect(log).toEqual(['interrupt:1', 'flush:1', 'dispose:1', 'keys', 'watcher']);
  expect(atDispose).toBe(false);
  expect(isZero(key)).toBe(true);
});

test('controller zeroes incoming keys, counts issues only, and zeroes the ring at stop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-ctl-'));
  temps.push(dir);
  const shown: string[] = [];
  let ring: { get(version: number): Buffer | undefined; nameKey: Buffer } | undefined;
  let report: ((issue: { code: 'CONFLICT'; plainRel: string }) => void) | undefined;
  const engine = {
    rekeyRepo: vi.fn(async () => ({ ...REKEY_RESULT })),
    importFrom: vi.fn(async () => ({ files: 0, bytes: 0, ignored: 0, skipped: 0 })),
    interruptLong: vi.fn(),
    initialLoad: vi.fn(async () => {
      report?.({ code: 'CONFLICT', plainRel: 'secret/plan.txt' });
      return { files: 3 };
    }),
    fullRescan: vi.fn(async () => {}),
    enqueueWorkspace: vi.fn(),
    enqueueRepo: vi.fn(),
    addKey: vi.fn(async (version: number, key: Buffer) => {
      expect(Buffer.isBuffer(key)).toBe(true);
      expect(version).toBe(2);
    }),
    markUnavailable: vi.fn(async () => {}),
    setActive: vi.fn(),
    pendingVersions: vi.fn(() => [2]),
    stopped: vi.fn(() => false),
    idle: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    enableVault: vi.fn(),
    restoreVault: vi.fn(async () => ({ restored: 0, kept: 0, discarded: 0, missingVersions: [] })),
    runExclusive: exclusiveMock(),
    isIgnoredPath: vi.fn(async () => false),
    contentRecord: vi.fn(async (): Promise<ContentRecord> => 'recorded'),
    vaultSkipped: vi.fn(() => 0),
    ...fakeEndMethods(),
    ...fakeGitMethods(),
  };
  const watcher = { dispose: vi.fn() };
  const ctl = new WorkspaceController({
    createEngine: (opts) => {
      ring = opts.keys;
      report = opts.onIssue;
      return engine;
    },
    watchWorkspace: () => watcher,
    showWarning: (message) => shown.push(message),
    showInfo: () => {},
    aliveFile: join(dir, 'alive'),
    rootExists: (path) => path === OUTBOX_ROOT,
    createRepoWriter: () => NO_WRITER,
    editorDrafts: () => [],
  });

  const nameKey = new Uint8Array(32).fill(1);
  const dek = new ArrayBuffer(32);
  new Uint8Array(dek).fill(2);
  const result = await ctl.start(
    encodeStartArgs({
      projectId: PROJECT,
      nameKey,
      activeVersion: 1,
      keys: [{ version: 1, key: dek }],
      ignoredMaxBytes: 0,
      destroyedVersions: [],
      endSignal: SIGNAL,
    }),
  );

  expect(result).toEqual({
    files: 3,
    pendingVersions: [2],
    issues: 1,
    drafts: { restored: 0, copies: 0, kept: 0, discarded: 0 },
    ignored: { restored: 0, kept: 0, discarded: 0 },
  });
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(shown[0]).toContain('secret/plan.txt');
  expect(nameKey.every((b) => b === 0)).toBe(true);
  expect(new Uint8Array(dek).every((b) => b === 0)).toBe(true);
  expect(ring!.get(1)!.equals(Buffer.alloc(32, 2))).toBe(true);
  expect(engine.fullRescan).toHaveBeenCalledTimes(1);

  const ping = await ctl.ping();
  expect(ping).toEqual({ pendingVersions: [2], issues: 1, engineStopped: false, ignoredSkipped: 0 });
  expect((await stat(join(dir, 'alive'))).isFile()).toBe(true);

  const dek2 = new Uint8Array(32).fill(3);
  await ctl.addKeys(encodeAddKeysArgs({ keys: [{ version: 2, key: dek2 }], unavailable: [5], activeVersion: 2 }));
  expect(dek2.every((b) => b === 0)).toBe(true);
  expect(engine.markUnavailable).toHaveBeenCalledWith(5);
  expect(engine.setActive).toHaveBeenCalledWith(2);

  ctl.repoChanged({ repoRels: ['', 'a/b', '../etc', '/abs', 'C:\\x', 'a/../b'] });
  expect(engine.enqueueRepo.mock.calls.map((c) => c[0])).toEqual(['', 'a/b']);

  const key1 = ring!.get(1)!;
  await ctl.stop();
  expect(key1.every((b) => b === 0)).toBe(true);
  expect(ring!.nameKey.every((b) => b === 0)).toBe(true);
  expect(watcher.dispose).toHaveBeenCalled();
  expect((await ctl.ping()).engineStopped).toBe(true);

  const late = new Uint8Array(32).fill(4);
  await expect(ctl.addKeys(encodeAddKeysArgs({ keys: [{ version: 3, key: late }] }))).rejects.toThrow();
  expect(late.every((b) => b === 0)).toBe(true);

  const badName = new Uint8Array(16).fill(5);
  const badDek = new Uint8Array(32).fill(6);
  await expect(
    ctl.start(
      encodeStartArgs({
        projectId: PROJECT,
        nameKey: badName,
        activeVersion: 1,
        keys: [{ version: 1, key: badDek }],
        ignoredMaxBytes: 0,
        destroyedVersions: [],
        endSignal: SIGNAL,
      }),
    ),
  ).rejects.toThrow();
  expect(badName.every((b) => b === 0)).toBe(true);
  expect(badDek.every((b) => b === 0)).toBe(true);
});

test('controller locks after the ping deadline: keys zeroed, warning shown, alive file left alone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-lock-'));
  temps.push(dir);
  const alive = join(dir, 'alive');
  let now = 0;
  const shown: string[] = [];
  let ringKey: Buffer | undefined;
  const ctl = new WorkspaceController({
    createEngine: (opts) => {
      ringKey = opts.keys.get(1);
      return {
        rekeyRepo: async () => ({ ...REKEY_RESULT }),
        importFrom: async () => ({ files: 0, bytes: 0, ignored: 0, skipped: 0 }),
        interruptLong: () => {},
        initialLoad: async () => ({ files: 0 }),
        fullRescan: async () => {},
        enqueueWorkspace: () => {},
        enqueueRepo: () => {},
        addKey: async () => {},
        markUnavailable: async () => {},
        setActive: () => {},
        pendingVersions: () => [],
        stopped: () => false,
        idle: async () => {},
        dispose: async () => {},
        enableVault: () => {},
        restoreVault: async () => ({ restored: 0, kept: 0, discarded: 0, missingVersions: [] }),
        runExclusive: <T>(fn: () => Promise<T>) => fn(),
        isIgnoredPath: async () => false,
        contentRecord: async (): Promise<ContentRecord> => 'recorded',
        vaultSkipped: () => 0,
        ...fakeEndMethods(),
        ...fakeGitMethods(),
      };
    },
    watchWorkspace: () => ({ dispose: () => {} }),
    showWarning: (message) => shown.push(message),
    showInfo: () => {},
    aliveFile: alive,
    now: () => now,
    rootExists: (path) => path === OUTBOX_ROOT,
    createRepoWriter: () => NO_WRITER,
    editorDrafts: () => [],
  });
  await ctl.start(startArgs(1));

  now += PING_DEADLINE_MS - 1;
  expect((await ctl.ping()).engineStopped).toBe(false);
  const old = new Date(Date.now() - 600_000);
  await utimes(alive, old, old);

  now += PING_DEADLINE_MS;
  expect((await ctl.ping()).engineStopped).toBe(true);
  await vi.waitFor(() => expect(shown.some((m) => m.includes('편집을 잠갔습니다'))).toBe(true));
  expect(ctl.locked).toBe(true);
  expect(ringKey!.every((b) => b === 0)).toBe(true);
  expect((await ctl.ping()).engineStopped).toBe(true);
  expect(Math.abs((await stat(alive)).mtimeMs - old.getTime())).toBeLessThan(2000);

  // A start after the lock is refused, and the copies taken from its arguments are zeroed too.
  vi.mocked(zeroize).mockClear();
  const late = startArgs(7);
  await expect(ctl.start(late)).rejects.toThrow('locked');
  expect(isZero(late[1])).toBe(true);
  expect(isZero(late[2])).toBe(true);
  const zeroed = vi.mocked(zeroize).mock.calls.map(([buf]) => buf);
  expect(zeroed).toHaveLength(2);
  for (const buf of zeroed) {
    expect(buf.length).toBe(32);
    expect(isZero(buf)).toBe(true);
  }
});

test('with no ping at all, the periodic deadline check locks the session and stops refreshing the alive file', async () => {
  vi.useFakeTimers();
  let now = 0;
  const { ctl, rings, shown, alive, engines } = await fakeController({ now: () => now });
  await ctl.start(startArgs());
  const ring = rings[0];

  now += PING_DEADLINE_MS - 1;
  await vi.advanceTimersByTimeAsync(DEADLINE_CHECK_MS);
  expect(ctl.locked).toBe(false);
  expect(isZero(ring.get(1)!)).toBe(false);

  now += 1;
  await vi.advanceTimersByTimeAsync(DEADLINE_CHECK_MS);
  await vi.waitFor(() => expect(shown).toContain(LOCKED_MESSAGE));
  expect(ctl.locked).toBe(true);
  expect(engines[0].dispose).toHaveBeenCalledTimes(1);
  expect(isZero(ring.get(1)!)).toBe(true);
  expect(isZero(ring.nameKey)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);

  // Pings after the lock never touch the alive file, so the watchdog ends the container.
  expect((await ctl.ping()).engineStopped).toBe(true);
  expect(existsSync(alive)).toBe(false);
});

test('a rescan that outlasts the interval is not joined by another', async () => {
  vi.useFakeTimers();
  const { ctl, engines } = await fakeController({ now: () => 0 });
  await ctl.start(startArgs());
  const engine = engines[0];
  let end!: () => void;
  engine.fullRescan.mockImplementationOnce(() => new Promise<void>((resolve) => (end = resolve)));

  await vi.advanceTimersByTimeAsync(3 * RESCAN_INTERVAL_MS);
  expect(engine.fullRescan).toHaveBeenCalledTimes(2);
  end();
  await vi.advanceTimersByTimeAsync(RESCAN_INTERVAL_MS);
  expect(engine.fullRescan).toHaveBeenCalledTimes(3);
  await ctl.stop();
});

test('fullRescan runs every 120 s while editing and the timers are cleared at stop', async () => {
  vi.useFakeTimers();
  let now = 0;
  const { ctl, engines, shown } = await fakeController({ now: () => now });
  await ctl.start(startArgs());
  const engine = engines[0];
  expect(engine.fullRescan).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(RESCAN_INTERVAL_MS - 1);
  expect(engine.fullRescan).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(engine.fullRescan).toHaveBeenCalledTimes(2);

  // Keep the session alive past the first period so the deadline does not interfere.
  await ctl.ping();
  await ctl.stop();
  expect(vi.getTimerCount()).toBe(0);

  now += 10 * PING_DEADLINE_MS;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(engine.fullRescan).toHaveBeenCalledTimes(2);
  expect(ctl.locked).toBe(false);
  expect(shown).not.toContain(LOCKED_MESSAGE);
});

test('a waiting issue line ends with the session', async () => {
  vi.useFakeTimers();
  const { ctl, createEngine, shown } = await fakeController({ now: () => 0 });
  await ctl.start(startArgs());
  const { onIssue } = createEngine.mock.calls[0][0];
  for (let i = 0; i < 5; i++) onIssue({ code: 'NOT_ENCRYPTED', repoRel: `enc${i}` });
  const before = shown.length;

  await ctl.stop();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(10 * ISSUE_QUIET_MS);
  expect(shown).toHaveLength(before);
});

test('a second start stops the first session and zeroes its keys before loading the new one', async () => {
  const log: string[] = [];
  const { ctl, rings } = await fakeController({ log });
  await ctl.start(startArgs(1));
  await ctl.start(startArgs(3));

  expect(log.indexOf('load:1')).toBeLessThan(log.indexOf('dispose:1'));
  expect(log.indexOf('dispose:1')).toBeLessThan(log.indexOf('load:2'));
  expect(isZero(rings[0].nameKey)).toBe(true);
  expect(isZero(rings[0].get(1)!)).toBe(true);
  expect(rings[1].nameKey.equals(Buffer.alloc(32, 3))).toBe(true);
  expect(rings[1].get(1)!.equals(Buffer.alloc(32, 4))).toBe(true);
  await ctl.stop();
  expect(isZero(rings[1].get(1)!)).toBe(true);
});

test('a stop that arrives during start runs after it and leaves nothing behind', async () => {
  vi.useFakeTimers();
  const { ctl, engines, rings, createEngine } = await fakeController();
  let releaseLoad!: () => void;
  createEngine.mockImplementationOnce((o: SyncEngineOptions) => {
    rings.push(o.keys);
    const engine = fakeEngine([], '1');
    engine.initialLoad.mockImplementation(
      () => new Promise((resolve) => (releaseLoad = () => resolve({ files: 0 }))),
    );
    engines.push(engine);
    return engine;
  });

  const starting = ctl.start(startArgs());
  const stopping = ctl.stop();
  await vi.waitFor(() => expect(releaseLoad).toBeDefined());
  releaseLoad();
  await expect(starting).resolves.toMatchObject({ files: 0 });
  await stopping;
  expect(ctl.active).toBe(false);
  expect(isZero(rings[0].get(1)!)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test('a ping during the initial load refreshes the alive file and reports a running engine', async () => {
  const { ctl, engines, rings, createEngine, alive } = await fakeController();
  let releaseLoad!: () => void;
  createEngine.mockImplementationOnce((o: SyncEngineOptions) => {
    rings.push(o.keys);
    const engine = fakeEngine([], '1');
    engine.initialLoad.mockImplementation(
      () => new Promise((resolve) => (releaseLoad = () => resolve({ files: 0 }))),
    );
    engines.push(engine);
    return engine;
  });

  const starting = ctl.start(startArgs());
  await vi.waitFor(() => expect(releaseLoad).toBeDefined());
  expect(existsSync(alive)).toBe(false);
  await expect(ctl.ping()).resolves.toEqual({ pendingVersions: [], issues: 0, engineStopped: false, ignoredSkipped: 0 });
  expect(existsSync(alive)).toBe(true);
  expect(ctl.locked).toBe(false);

  releaseLoad();
  await starting;
  await ctl.stop();
});

test('projectId must be a lowercase UUID; a rejected start still zeroes its keys', async () => {
  expect(parseProjectId({ projectId: PROJECT })).toBe(PROJECT);
  for (const bad of ['proj', PROJECT.toUpperCase(), `${PROJECT}0`, '', undefined, 42]) {
    expect(() => parseProjectId({ projectId: bad })).toThrow('projectId must be a lowercase UUID');
  }

  const { ctl, createEngine } = await fakeController();
  const args = startArgs(1, PROJECT.toUpperCase());
  await expect(ctl.start(args)).rejects.toThrow('projectId must be a lowercase UUID');
  expect(isZero(args[1])).toBe(true);
  expect(isZero(args[2])).toBe(true);
  expect(createEngine).not.toHaveBeenCalled();
  expect(ctl.active).toBe(false);
});

test('isSbuildContainer needs the attached-container remote, /workspace as the only folder, and /run/sbuild', () => {
  const ok = { remoteName: 'attached-container', folderPaths: ['/workspace'], runDirExists: true };
  expect(isSbuildContainer(ok)).toBe(true);
  expect(isSbuildContainer({ ...ok, folderPaths: ['/workspace/'] })).toBe(true);
  expect(isSbuildContainer({ ...ok, remoteName: undefined })).toBe(false);
  expect(isSbuildContainer({ ...ok, remoteName: 'dev-container' })).toBe(false);
  expect(isSbuildContainer({ ...ok, folderPaths: [] })).toBe(false);
  expect(isSbuildContainer({ ...ok, folderPaths: ['/workspace', '/other'] })).toBe(false);
  expect(isSbuildContainer({ ...ok, folderPaths: ['/repo'] })).toBe(false);
  expect(isSbuildContainer({ ...ok, folderPaths: ['/workspace/sub'] })).toBe(false);
  expect(isSbuildContainer({ ...ok, runDirExists: false })).toBe(false);
});

test('discardKeys zeroes every binary argument: top-level, array elements and nested arrays', () => {
  const [meta, nameKey, key] = startArgs(5);
  const extra = new ArrayBuffer(32);
  new Uint8Array(extra).fill(9);
  const nested = new Uint8Array(32).fill(8);
  const stray = new Uint8Array(32).fill(7);
  discardKeys([meta, nameKey, [key, extra, [nested]], stray]);
  expect(isZero(nameKey)).toBe(true);
  expect(isZero(key)).toBe(true);
  expect(isZero(new Uint8Array(extra))).toBe(true);
  expect(isZero(nested)).toBe(true);
  expect(isZero(stray)).toBe(true);
  expect(() => discardKeys([])).not.toThrow();
  expect(() => discardKeys([undefined, null, {}])).not.toThrow();
});

test('takeStartArgs and takeAddKeysArgs reject malformed key lists and zero every received key', () => {
  const key = (fill: number) => new Uint8Array(32).fill(fill);
  const meta = (versions: unknown[]) => ({ projectId: PROJECT, activeVersion: 1, versions });
  const cases: Array<{ name: string; versions: unknown[]; keys: unknown[]; error: RegExp }> = [
    { name: 'fewer versions', versions: [1], keys: [key(1), key(2)], error: /match keys one to one/ },
    { name: 'more versions', versions: [1, 2], keys: [key(1)], error: /match keys one to one/ },
    { name: 'repeat', versions: [1, 1], keys: [key(1), key(2)], error: /must not repeat/ },
    { name: 'negative', versions: [1, -1], keys: [key(1), key(2)], error: /non-negative integer/ },
    { name: 'above uint32', versions: [1, 2 ** 32], keys: [key(1), key(2)], error: /non-negative integer/ },
    { name: 'fraction', versions: [1, 1.5], keys: [key(1), key(2)], error: /non-negative integer/ },
    { name: 'short key', versions: [1, 2], keys: [key(1), new Uint8Array(16).fill(2)], error: /32 bytes/ },
    { name: 'object element', versions: [1, 2], keys: [key(1), { version: 2, key: key(2) }], error: /must be key bytes/ },
    { name: 'array element', versions: [1, 2], keys: [key(1), [key(2)]], error: /must be key bytes/ },
  ];
  for (const c of cases) {
    const nameKey = key(9);
    expect(() => takeStartArgs([meta(c.versions), nameKey, ...c.keys]), c.name).toThrow(c.error);
    expect(isZero(nameKey), c.name).toBe(true);
    for (const k of c.keys.flat()) if (k instanceof Uint8Array) expect(isZero(k), c.name).toBe(true);

    const addKeys = c.keys.map((k) => (k instanceof Uint8Array ? new Uint8Array(k.length).fill(3) : k));
    expect(() => takeAddKeysArgs([{ versions: c.versions }, ...addKeys]), c.name).toThrow(c.error);
    for (const k of addKeys) if (k instanceof Uint8Array) expect(isZero(k), c.name).toBe(true);
  }

  // The old single-array key list, a missing activeVersion key, and a key argument beyond the versions.
  const listed = key(4);
  expect(() => takeAddKeysArgs([{ versions: [1] }, [listed]])).toThrow(/must be key bytes/);
  expect(isZero(listed)).toBe(true);
  const [m, n, k] = startArgs(5);
  expect(() => takeStartArgs([{ ...m, activeVersion: 2 }, n, k])).toThrow(/include activeVersion/);
  expect(isZero(n) && isZero(k)).toBe(true);
  const [m2, n2, k2] = startArgs(6);
  const trailing = key(6);
  expect(() => takeStartArgs([m2, n2, k2, trailing])).toThrow(/match keys one to one/);
  expect(isZero(n2) && isZero(k2) && isZero(trailing)).toBe(true);
});

test('workspaceRel and cleanRepoRels keep paths inside their roots', () => {
  expect(workspaceRel('/workspace')).toBe('');
  expect(workspaceRel('/workspace/a/b.go')).toBe('a/b.go');
  expect(workspaceRel('/workspace/../etc/passwd')).toBeUndefined();
  expect(workspaceRel('/workspacex/a')).toBeUndefined();
  expect(cleanRepoRels({ repoRels: ['a\\b', './c/', '.', 'x//y', 3] })).toEqual(['a/b', 'c', '']);
  expect(cleanRepoRels(undefined)).toEqual([]);
});

// ---- drafts, vault and schrodinger.yml -------------------------------------------------------

const sha256 = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

/** Every leaf is a number: nothing but counts goes back to the UI extension. */
function onlyNumbers(value: unknown): boolean {
  if (typeof value === 'number') return true;
  if (Array.isArray(value)) return value.every(onlyNumbers);
  if (value !== null && typeof value === 'object') return Object.values(value).every(onlyNumbers);
  return false;
}

test('takeStartArgs needs ignoredMaxBytes as an integer from 0 to the maximum, zeroing keys otherwise', () => {
  for (const bad of [undefined, -1, 1.5, MAX_IGNORED_MAX_BYTES + 1, '1024', null]) {
    const [meta, nameKey, key] = startArgs(2);
    const raw = { ...meta, ignoredMaxBytes: bad } as Record<string, unknown>;
    if (bad === undefined) delete raw.ignoredMaxBytes;
    expect(() => takeStartArgs([raw, nameKey, key]), String(bad)).toThrow(TypeError);
    expect(isZero(nameKey) && isZero(key), String(bad)).toBe(true);
  }
  for (const ok of [0, 1, MAX_IGNORED_MAX_BYTES]) {
    const taken = takeStartArgs(startArgs(2, PROJECT, ok));
    expect(taken.ignoredMaxBytes).toBe(ok);
    zeroize(taken.nameKey);
    for (const k of taken.keys) zeroize(k.key);
  }
});

test('start order: load, yml, vault enable and restore, drafts restore in the queue, watcher, rescan', async () => {
  const log: string[] = [];
  const readProjectConfig = vi.fn(async () => {
    log.push('yml');
    return 'ignoredVault:\n  exclude: [data/raw/]\n';
  });
  const { ctl, engines, ignored, shown } = await fakeController({ log, readProjectConfig });
  const result = await ctl.start(startArgs(1, PROJECT, 4096));
  expect(log).toEqual(['load:1', 'yml', 'enableVault:1', 'restoreVault:1', 'exclusive:1', 'watch', 'rescan:1']);
  const config = engines[0].enableVault.mock.calls[0][0];
  expect(config.root).toBe(ignored);
  expect(config.excludes).toEqual([...DEFAULT_VAULT_EXCLUDES, 'data/raw']);
  expect(config.maxBytes).toBe(4096);
  expect(shown).toEqual([]);
  expect(onlyNumbers(result)).toBe(true);
  // The workspace is empty: no file there can have a base.
  expect(engines[0].adoptBases).not.toHaveBeenCalled();
  await ctl.stop();
});

test('ignoredMaxBytes 0 leaves the vault off: no enable, no restore', async () => {
  const { ctl, engines, shown } = await fakeController();
  const result = await ctl.start(startArgs(1, PROJECT, 0));
  expect(engines[0].enableVault).not.toHaveBeenCalled();
  expect(engines[0].restoreVault).not.toHaveBeenCalled();
  expect(engines[0].runExclusive).toHaveBeenCalledTimes(1);
  expect(result.ignored).toEqual({ restored: 0, kept: 0, discarded: 0 });
  expect(shown).toEqual([]);
  await ctl.stop();
});

test('a missing /ignored or /drafts turns that feature off with one warning and start still succeeds', async () => {
  const noVault = await fakeController({ rootExists: (p) => !p.endsWith('ignored') });
  await noVault.ctl.start(startArgs());
  expect(noVault.engines[0].enableVault).not.toHaveBeenCalled();
  expect(noVault.engines[0].runExclusive).toHaveBeenCalledTimes(1);
  expect(noVault.shown).toHaveLength(1);
  expect(noVault.shown[0]).toContain('보관소');
  await noVault.ctl.stop();

  const noDrafts = await fakeController({
    rootExists: (p) => !p.endsWith('drafts'),
    editors: () => [{ plainRel: 'a.txt', text: 'x' }, { untitledName: 'Untitled-1', text: 'y' }],
  });
  await noDrafts.ctl.start(startArgs());
  expect(noDrafts.engines[0].enableVault).toHaveBeenCalledTimes(1);
  expect(noDrafts.engines[0].runExclusive).not.toHaveBeenCalled();
  expect(noDrafts.shown).toHaveLength(1);
  expect(noDrafts.shown[0]).toContain('임시본');
  expect(await noDrafts.ctl.stop()).toEqual({ editors: { saved: 0, failed: 2 }, files: { kept: 0 } });
  expect(await readdir(noDrafts.drafts)).toEqual([]);
});

test('a session does not start without the outbox folder', async () => {
  const createRepoWriter = vi.fn(() => NO_WRITER);
  const c = await fakeController({ createRepoWriter, rootExists: (p) => !p.endsWith('outbox') });
  const args = startArgs();
  const dispose = vi.spyOn(KeyRing.prototype, 'dispose');

  await expect(c.ctl.start(args)).rejects.toThrow();
  // The ring made from the arguments is zeroed too, though no engine got it.
  expect(dispose).toHaveBeenCalledTimes(1);
  dispose.mockRestore();

  expect(c.shown).toEqual([NO_OUTBOX_MESSAGE]);
  expect(c.createEngine).not.toHaveBeenCalled();
  expect(createRepoWriter).not.toHaveBeenCalled();
  expect(c.ctl.active).toBe(false);
  // The keys it was given are zeroed.
  expect(isZero(args[1]) && isZero(args[2])).toBe(true);
});

test('a session hands its repo writer and the batch limits to the engine', async () => {
  const c = await fakeController({ createRepoWriter: () => NO_WRITER });
  await c.ctl.start(startArgs());
  const opts = c.createEngine.mock.calls[0][0];
  expect(opts.repoWriter).toBe(NO_WRITER);
  expect(opts.batch).toEqual({ maxOps: REPO_BATCH_OPS, maxBytes: REPO_BATCH_BYTES });
  expect(c.shown).toEqual([]);
  await c.ctl.stop();
});

test('ping reports ignoredSkipped from the engine, 0 without a session', async () => {
  const { ctl, engines } = await fakeController();
  expect((await ctl.ping()).ignoredSkipped).toBe(0);
  await ctl.start(startArgs());
  engines[0].vaultSkipped.mockReturnValue(3);
  expect(await ctl.ping()).toMatchObject({ ignoredSkipped: 3 });
  await ctl.stop();
  expect((await ctl.ping()).ignoredSkipped).toBe(0);
});

test('a broken or unreadable schrodinger.yml warns once without its content and uses the default excludes', async () => {
  for (const readProjectConfig of [
    async () => 'ignoredVault: { exclude: [../secret-dir] }',
    async () => 'secret: &a 1\nb: *a',
    async () => {
      throw new Error('EACCES /workspace/schrodinger.yml secret');
    },
  ]) {
    const { ctl, engines, shown } = await fakeController({ readProjectConfig });
    await ctl.start(startArgs());
    expect(engines[0].enableVault.mock.calls[0][0].excludes).toEqual([...DEFAULT_VAULT_EXCLUDES]);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain('schrodinger.yml');
    expect(shown[0]).not.toContain('secret');
    await ctl.stop();
  }
  const absent = await fakeController({ readProjectConfig: async () => undefined });
  await absent.ctl.start(startArgs());
  expect(absent.shown).toEqual([]);
  await absent.ctl.stop();
});

test('a failed vault restore warns once without paths and the session goes on, drafts included', async () => {
  const { ctl, engines, shown } = await fakeController({
    setup: (engine) => engine.restoreVault.mockRejectedValue(new Error('EIO /ignored/abc secret.txt')),
  });
  await expect(ctl.start(startArgs())).resolves.toMatchObject({ ignored: { restored: 0, kept: 0, discarded: 0 } });
  expect(engines[0].runExclusive).toHaveBeenCalledTimes(1);
  expect(engines[0].fullRescan).toHaveBeenCalled();
  expect(shown).toHaveLength(1);
  expect(shown[0]).toContain('보관');
  expect(shown[0]).not.toContain('secret');
  expect(ctl.active).toBe(true);
  await ctl.stop();
});

test('restored drafts and kept records are announced on the workspace side only', async () => {
  const { ctl, shown, infos } = await fakeController({
    setup: (engine) => {
      engine.restoreVault.mockResolvedValue({ restored: 2, kept: 1, discarded: 0, missingVersions: [3] });
      engine.runExclusive.mockResolvedValue({
        inPlace: ['src/a.go'],
        savedInPlace: ['src/saved.go', 'src/new.go'],
        present: 3,
        copies: [
          { from: 'src/b.go', to: 'src/b.go.sbuild-draft-20261103T010203Z' },
          { from: 'Untitled-1', to: 'Untitled-1.sbuild-draft-20261103T010203Z', untitled: true },
          { from: 'Untitled-2', to: 'Untitled-2.sbuild-draft-20261103T010203Z' },
        ],
        consumed: [],
        kept: 2,
        missingVersions: [4],
      });
    },
  });
  const result = await ctl.start(startArgs());
  expect(result.drafts).toEqual({ restored: 3, copies: 3, kept: 2, discarded: 0 });
  expect(result.ignored).toEqual({ restored: 2, kept: 1, discarded: 0 });
  expect(JSON.stringify(result)).not.toContain('src/');
  expect(onlyNumbers(result)).toBe(true);
  const all = [...infos, ...shown].join('\n');
  expect(all).toContain('src/a.go');
  expect(all).toMatch(/임시본 2개/);
  expect(all).toMatch(/무시 파일 1개/);
  expect(infos.filter((m) => m.includes('되살렸습니다') && !m.includes('제목 없는'))).toEqual([
    'SchrodingerBuild: 저장소에 쓰지 못했던 파일 2개를 되살렸습니다: src/saved.go, src/new.go',
    'SchrodingerBuild: 저장하지 않았던 수정 1개를 되살렸습니다: src/a.go',
  ]);
  const untitledNotice = infos.find((m) => m.includes('제목 없는 편집기'));
  expect(untitledNotice).toContain('Untitled-1.sbuild-draft-20261103T010203Z');
  expect(untitledNotice).not.toContain('Untitled-2');
  const changedNotice = shown.find((m) => m.includes('원래 파일이 바뀌어'));
  expect(changedNotice).toContain('src/b.go → src/b.go.sbuild-draft-20261103T010203Z');
  expect(changedNotice).toContain('Untitled-2 → Untitled-2.sbuild-draft-20261103T010203Z');
  expect(changedNotice).not.toContain('Untitled-1');
  await ctl.stop();
});

test('saved files whose content was already there get no notice', () => {
  const drafts = { inPlace: [], copies: [], savedInPlace: [], present: 3, consumed: [], kept: 0, discarded: 0, missingVersions: [] };
  expect(restoreNotices(drafts, { kept: 0, discarded: 0 })).toEqual({ info: [], warnings: [] });
});

test('the notice about kept records names every reason, damage and exclusion among them', async () => {
  const { warnings, info } = restoreNotices(undefined, { kept: 3, discarded: 0 });
  expect(info).toEqual([]);
  expect(warnings).toHaveLength(1);
  for (const part of ['무시 파일 3개', '키를 받지 못했거나', '손상', '무시 대상이 아니거나', '제외 목록', '한도', '저장소 파일이 있어']) {
    expect(warnings[0]).toContain(part);
  }
  expect(restoreNotices(undefined, { kept: 0, discarded: 0 })).toEqual({ info: [], warnings: [] });
});

test('real drafts: a root file named Untitled-1 whose base changed gets the original-changed warning', async () => {
  const { ctl, ws, drafts, shown, infos } = await fakeController();
  await mkdir(ws, { recursive: true });
  await writeFile(join(ws, 'Untitled-1'), 'changed');
  const keys = new KeyRing(Buffer.alloc(32, 1), { version: 1, key: Buffer.alloc(32, 2) });
  const store = new DraftStore({ draftsRoot: drafts, workspaceRoot: ws, projectId: PROJECT, keys, isIgnored: async () => false });
  expect(await store.write([{ plainRel: 'Untitled-1', text: 'draft', baseHash: sha256('base') }])).toEqual({ saved: 1, failed: 0 });
  keys.dispose();

  const result = await ctl.start(startArgs(1));
  expect(result.drafts).toEqual({ restored: 0, copies: 1, kept: 0, discarded: 0 });
  expect(shown.filter((m) => m.includes('원래 파일이 바뀌어'))).toHaveLength(1);
  expect(shown.find((m) => m.includes('원래 파일이 바뀌어'))).toContain('Untitled-1 → Untitled-1.sbuild-draft-');
  expect(infos.some((m) => m.includes('제목 없는 편집기'))).toBe(false);
  expect(await readFile(join(ws, 'Untitled-1'), 'utf8')).toBe('changed');
  await ctl.stop();
});

test('an engine that stops during the vault restore fails the start and zeroes its keys', async () => {
  const { ctl, rings, shown } = await fakeController({
    setup: (engine) => {
      let halted = false;
      engine.stopped.mockImplementation(() => halted);
      engine.restoreVault.mockImplementation(async () => {
        halted = true;
        throw new Error('the sync engine has stopped');
      });
    },
  });
  await expect(ctl.start(startArgs())).rejects.toThrow('stopped');
  expect(ctl.active).toBe(false);
  expect(isZero(rings[0].nameKey)).toBe(true);
  expect(isZero(rings[0].get(1)!)).toBe(true);
  expect(shown).not.toContain(VAULT_RESTORE_FAILED_MESSAGE);
});

test('an engine that stops during the drafts restore fails the start and zeroes its keys', async () => {
  const { ctl, rings, engines, shown } = await fakeController({
    setup: (engine) => {
      let halted = false;
      engine.stopped.mockImplementation(() => halted);
      engine.runExclusive.mockImplementation(async () => {
        halted = true;
        throw new Error('the sync engine has stopped');
      });
    },
  });
  await expect(ctl.start(startArgs())).rejects.toThrow('stopped');
  expect(engines[0].fullRescan).not.toHaveBeenCalled();
  expect(isZero(rings[0].get(1)!)).toBe(true);
  expect(shown).not.toContain(DRAFTS_RESTORE_FAILED_MESSAGE);
});

test('a drafts restore failure alone warns exactly once and the session goes on', async () => {
  const { ctl, engines, shown } = await fakeController({
    setup: (engine) => engine.runExclusive.mockRejectedValue(new Error('EIO /drafts/abc src/secret.go')),
    editors: () => [{ plainRel: 'a.txt', text: 'x' }],
  });
  const result = await ctl.start(startArgs());
  expect(result.drafts).toEqual({ restored: 0, copies: 0, kept: 0, discarded: 0 });
  expect(shown).toEqual([DRAFTS_RESTORE_FAILED_MESSAGE]);
  expect(engines[0].fullRescan).toHaveBeenCalled();
  expect(ctl.active).toBe(true);
  expect((await ctl.stop()).editors).toEqual({ saved: 1, failed: 0 });
});

test('without a session that had started, no editor is kept and the number of files is not known', async () => {
  const editors = () => [{ plainRel: 'a.txt', text: 'x' }, { untitledName: 'Untitled-1', text: 'y' }];
  const unknown = { editors: { saved: 0, failed: 2 }, files: { kept: 0 } };
  const { ctl, drafts, engines, ws } = await fakeController({
    editors,
    setup: (engine) => {
      engine.initialLoad.mockRejectedValue(new Error('EIO'));
      engine.unwritten.mockResolvedValue({ files: [{ plainRel: 'b.txt', mtimeMs: 1 }], deleted: [], complete: true });
    },
  });
  expect(await ctl.stop()).toEqual(unknown);

  await mkdir(ws);
  await writeFile(join(ws, 'b.txt'), 'not compared with the clone yet');
  await expect(ctl.start(startArgs())).rejects.toThrow('EIO');
  expect(engines[0].dispose).toHaveBeenCalledTimes(1);
  expect(await ctl.stop()).toEqual(unknown);
  expect(await readdir(drafts)).toEqual([]);
});

test('WS.stop twice runs one step and answers the same, until the next start', async () => {
  const { ctl, engines, drafts } = await fakeController({ editors: () => [{ plainRel: 'a.txt', text: 'x' }] });
  await ctl.start(startArgs());
  const answers = await Promise.all([ctl.stop(), ctl.stop()]);
  answers.push(await ctl.stop());
  for (const answer of answers) expect(answer).toEqual({ editors: { saved: 1, failed: 0 }, files: { kept: 0, lost: 0 } });
  expect(engines[0].dispose).toHaveBeenCalledTimes(1);
  expect(await readdir(drafts)).toHaveLength(1);

  await ctl.start(startArgs());
  engines[1].unwritten.mockResolvedValue({ files: [], deleted: ['gone.txt'], complete: true });
  expect((await ctl.stop()).files).toEqual({ kept: 0, lost: 1 });
});

test('a rescan that is late does not remove the record the end of the session counted on', async () => {
  let editors: DraftInput[] = [{ plainRel: 'a.txt', text: 'x', baseHash: sha256('base') }];
  const { ctl, engines, drafts, ws } = await fakeController({
    editors: () => editors,
    setup: (engine) => {
      engine.contentRecord.mockResolvedValue('unrecorded');
      engine.dispose.mockImplementation(async () => void engine.stopped.mockReturnValue(true));
    },
  });
  await mkdir(ws);
  await writeFile(join(ws, 'a.txt'), 'base');
  await ctl.start(startArgs());
  await ctl.stop();
  const [record] = await readdir(drafts);
  editors = [];

  vi.useFakeTimers();
  await ctl.start(startArgs());
  let answer!: (record: ContentRecord) => void;
  engines[1].contentRecord.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  engines[1].unwritten.mockResolvedValue({ files: [{ plainRel: 'a.txt', mtimeMs: 1 }], deleted: [], complete: true });
  await vi.advanceTimersByTimeAsync(RESCAN_INTERVAL_MS);
  expect((await ctl.stop()).files).toEqual({ kept: 1, lost: 0 });
  expect(await readdir(drafts)).toEqual([record]);
  // The clone had it at some time, but not when the session ended.
  answer('recorded');
  vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(await readdir(drafts)).toEqual([record]);
});

// Session-end design 5.4: a minimized window lets a command through every 30-60 s, but the outbox needs no window.
test('an end asked for during the start counts its wait: the step has that much less time', async () => {
  vi.useFakeTimers();
  const WAIT_MS = 2_000;
  const { ctl, engines } = await fakeController({
    setup: (engine) => engine.initialLoad.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, WAIT_MS, { files: 0 }))),
  });
  const started = ctl.start(startArgs());
  const stopped = ctl.stop();
  await vi.waitFor(() => expect(engines[0]?.initialLoad).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(WAIT_MS);
  await started;
  await stopped;
  const { timeoutMs } = engines[0].flushWorkspace.mock.calls[0][0];
  expect(timeoutMs).toBeLessThanOrEqual(END_STEP.flushMs - WAIT_MS);
  // `waitFor` moved the clock on by a little as well.
  expect(timeoutMs).toBeGreaterThan(END_STEP.flushMs - WAIT_MS - 1_000);
});

describe('the end signal in the outbox', () => {
  const OTHER = `end-${'1'.repeat(32)}`;
  const answer = { editors: { saved: 1, failed: 0 }, files: { kept: 0, lost: 0 } };
  const editors = () => [{ plainRel: 'a.txt', text: 'x' }];
  const missing = () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

  const KINDS: Record<string, (path: string) => Promise<unknown>> = {
    'a file': (path) => writeFile(path, ''),
    'a folder': (path) => mkdir(path),
    'a dangling link': (path) => symlink(join(path, '..', 'nowhere'), path, 'junction'),
  };
  for (const [kind, make] of Object.entries(KINDS)) {
    test(`${kind} at the name starts the end step, and WS.stop gives its answer`, async () => {
      const { ctl, engines, outbox, drafts } = await fakeController({ editors, endSignalCheckMs: 5 });
      await mkdir(outbox);
      await ctl.start(startArgs());
      await make(join(outbox, SIGNAL));
      await vi.waitFor(() => expect(engines[0].dispose).toHaveBeenCalled(), { timeout: 5_000 });
      expect(await ctl.stop()).toEqual(answer);
      expect(engines[0].dispose).toHaveBeenCalledTimes(1);
      expect(await readdir(drafts)).toHaveLength(1);
      // Without a WS.stop the next ping is what tells the UI.
      expect((await ctl.ping()).engineStopped).toBe(true);
    });
  }

  test('another name, also that of an earlier session, starts nothing', async () => {
    const { ctl, engines, outbox } = await fakeController({ endSignalCheckMs: 5 });
    await mkdir(outbox);
    await ctl.start(startArgs());
    await mkdir(join(outbox, SIGNAL));
    await vi.waitFor(() => expect(engines[0].dispose).toHaveBeenCalled(), { timeout: 5_000 });
    await ctl.stop();

    await ctl.start(startArgs(1, PROJECT, DEFAULT_IGNORED_MAX_BYTES, [], OTHER));
    await mkdir(join(outbox, '0'.repeat(32)));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(engines[1].dispose).not.toHaveBeenCalled();
    expect((await ctl.ping()).engineStopped).toBe(false);
    await mkdir(join(outbox, OTHER));
    await vi.waitFor(() => expect(engines[1].dispose).toHaveBeenCalled(), { timeout: 5_000 });
    await ctl.stop();
  });

  for (const first of ['signal', 'WS.stop', 'both in one tick'] as const) {
    test(`${first} first: one step, one answer, and whoever comes later waits for it`, async () => {
      vi.useFakeTimers();
      let there = false;
      const { ctl, engines } = await fakeController({ editors, lstat: () => (there ? Promise.resolve({}) : missing()) });
      await ctl.start(startArgs());
      let flushed!: () => void;
      engines[0].flushWorkspace.mockImplementation(() => new Promise((resolve) => (flushed = () => resolve({ files: [], deleted: [], complete: true }))));
      const answers: unknown[] = [];
      const stop = () => void ctl.stop().then((a) => answers.push(a));
      if (first === 'WS.stop') stop();
      if (first === 'both in one tick') setTimeout(stop, END_SIGNAL_CHECK_MS);
      there = true;
      await vi.advanceTimersByTimeAsync(END_SIGNAL_CHECK_MS);
      await vi.waitFor(() => expect(engines[0].flushWorkspace).toHaveBeenCalled());
      if (first === 'signal') stop();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(answers).toEqual([]);
      flushed();
      await vi.waitFor(() => expect(answers).toEqual([answer]));
      expect(engines[0].flushWorkspace).toHaveBeenCalledTimes(1);
      expect(engines[0].dispose).toHaveBeenCalledTimes(1);
      // The checks went with the session.
      expect(vi.getTimerCount()).toBe(0);
    });
  }

  for (const [late, left] of [[2_500, END_STEP.flushMs - 2_500], [40_000, END_STEP.flushMs - END_SIGNAL_LATE_MAX_MS]] as const) {
    test(`a check that is ${late} ms late leaves the step ${left} ms for the last sync`, async () => {
      vi.useFakeTimers();
      let seen!: (value: unknown) => void;
      let calls = 0;
      // The check after the start and the next one find nothing; the one after that hangs.
      const { ctl, engines } = await fakeController({ lstat: () => (++calls <= 2 ? missing() : new Promise((resolve) => (seen = resolve))) });
      await ctl.start(startArgs());
      await vi.advanceTimersByTimeAsync(END_SIGNAL_CHECK_MS + late);
      expect(calls).toBe(3);
      seen({});
      // Before `waitFor`, which moves the clock on.
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(engines[0].flushWorkspace).toHaveBeenCalled());
      expect(engines[0].flushWorkspace.mock.calls[0][0].timeoutMs).toBe(left);
      await ctl.stop();
    });
  }

  test('the wait counts from when the last look that found nothing began, not from one that failed', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fail = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
    const { ctl, engines } = await fakeController({
      lstat: async () => {
        calls++;
        if (calls === 1) return new Promise((resolve) => setTimeout(resolve, 700)).then(() => fail('ENOENT'));
        return calls === 2 ? fail('EIO') : {};
      },
    });
    await ctl.start(startArgs());
    await vi.advanceTimersByTimeAsync(2 * END_SIGNAL_CHECK_MS);
    await vi.waitFor(() => expect(engines[0].flushWorkspace).toHaveBeenCalled());
    expect(calls).toBe(3);
    expect(engines[0].flushWorkspace.mock.calls[0][0].timeoutMs).toBe(END_STEP.flushMs - 2 * END_SIGNAL_CHECK_MS);
    await ctl.stop();
  });

  test('a signal that comes during the start has waited for the rest of it', async () => {
    vi.useFakeTimers();
    let there = false;
    let looks = 0;
    const { ctl, engines } = await fakeController({
      lstat: () => (looks++, there ? Promise.resolve({}) : missing()),
      setup: (engine) => engine.initialLoad.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 5_000, { files: 0 }))),
    });
    const started = ctl.start(startArgs());
    await vi.waitFor(() => expect(engines[0]?.initialLoad).toHaveBeenCalled());
    // The looks are a second apart; the one before the signal is the last that found nothing.
    await vi.advanceTimersByTimeAsync(2_500);
    there = true;
    await vi.advanceTimersByTimeAsync(2_500);
    // At the start, three that found nothing at most, and the one that saw it.
    expect(looks).toBeLessThanOrEqual(4);
    await started;
    await vi.advanceTimersByTimeAsync(END_SIGNAL_CHECK_MS);
    await vi.waitFor(() => expect(engines[0].flushWorkspace).toHaveBeenCalled());
    const { timeoutMs } = engines[0].flushWorkspace.mock.calls[0][0];
    expect(timeoutMs).toBeLessThanOrEqual(END_STEP.flushMs - 2_500);
    expect(timeoutMs).toBeGreaterThan(END_STEP.flushMs - 2_500 - 2 * END_SIGNAL_CHECK_MS);
    await ctl.stop();
  });

  test('a signal that was there before the first check has waited for an unknown time', async () => {
    vi.useFakeTimers();
    const { ctl, engines } = await fakeController({ lstat: async () => ({}) });
    await ctl.start(startArgs());
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(engines[0].flushWorkspace).toHaveBeenCalled());
    expect(engines[0].flushWorkspace.mock.calls[0][0].timeoutMs).toBe(END_STEP.flushMs - END_SIGNAL_LATE_MAX_MS);
    await ctl.stop();
  });

  test('a folder that cannot be looked at is no signal; it is looked at again, and its name is said nowhere', async () => {
    vi.useFakeTimers();
    let code = 'EIO';
    const paths: string[] = [];
    const { ctl, engines, shown, infos, outbox } = await fakeController({
      lstat: async (path) => {
        paths.push(path);
        if (code !== '') throw Object.assign(new Error(`${code}: ${path}`), { code });
      },
    });
    const started = await ctl.start(startArgs());
    await vi.advanceTimersByTimeAsync(5 * END_SIGNAL_CHECK_MS);
    code = 'ENOTDIR';
    await vi.advanceTimersByTimeAsync(END_SIGNAL_CHECK_MS);
    expect(engines[0].flushWorkspace).not.toHaveBeenCalled();
    expect(new Set(paths)).toEqual(new Set([join(outbox, SIGNAL)]));
    code = '';
    await vi.advanceTimersByTimeAsync(END_SIGNAL_CHECK_MS);
    await vi.waitFor(() => expect(engines[0].flushWorkspace).toHaveBeenCalled());
    const said = JSON.stringify([started, await ctl.ping(), await ctl.stop(), shown, infos]);
    expect(said).not.toContain(SIGNAL.slice(4));
  });

  test('a check never overlaps itself, and one in flight from an ended session does nothing to the next', async () => {
    vi.useFakeTimers();
    const seen: Array<(value: unknown) => void> = [];
    const { ctl, engines } = await fakeController({ lstat: () => new Promise((resolve) => seen.push(resolve)) });
    await ctl.start(startArgs());
    await vi.advanceTimersByTimeAsync(5 * END_SIGNAL_CHECK_MS);
    expect(seen).toHaveLength(1);
    await ctl.stop();
    await ctl.start(startArgs(1, PROJECT, DEFAULT_IGNORED_MAX_BYTES, [], OTHER));
    seen[0]({});
    await vi.advanceTimersByTimeAsync(5 * END_SIGNAL_CHECK_MS);
    expect(engines[1].dispose).not.toHaveBeenCalled();

    // Also when the next start is already in line as the signal is seen.
    const next = ctl.start(startArgs());
    seen[1]({});
    await next;
    await vi.advanceTimersByTimeAsync(END_SIGNAL_CHECK_MS);
    expect(engines[1].dispose).toHaveBeenCalledTimes(1);
    expect(engines[2].dispose).not.toHaveBeenCalled();
    await ctl.stop();
  });
});

test('takeStartArgs needs the name of the end signal, zeroing keys otherwise', () => {
  expect(takeStartArgs(startArgs()).endSignal).toBe(SIGNAL);
  for (const bad of [undefined, '', '../x', '0'.repeat(32), 1]) {
    const [meta, ...keys] = startArgs();
    expect(() => takeStartArgs([{ ...meta, endSignal: bad }, ...keys])).toThrow('endSignal');
    for (const key of keys) expect(key.every((b) => b === 0)).toBe(true);
  }
});

test('a start over a live session finishes it first and writes no editor draft', async () => {
  const log: string[] = [];
  const editors = vi.fn(() => [{ plainRel: 'a.txt', text: 'x' }]);
  const { ctl, drafts } = await fakeController({ log, editors });
  await ctl.start(startArgs(1));
  await ctl.start(startArgs(3));
  // The window stays, and its editors with it.
  expect(editors).not.toHaveBeenCalled();
  expect(await readdir(drafts)).toEqual([]);
  expect(log.indexOf('flush:1')).toBeGreaterThan(0);
  expect(log.indexOf('flush:1')).toBeLessThan(log.indexOf('load:2'));
  await ctl.stop();
});

test('real engine: a draft saved before stop comes back in place at the next start, and ignored files return', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sbuild-ctl-real-'));
  temps.push(root);
  const repo = join(root, 'repo');
  const drafts = join(root, 'drafts');
  const ignored = join(root, 'ignored');
  for (const dir of [join(repo, '.git'), drafts, ignored, join(root, 'ws1'), join(root, 'ws2')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(root, 'ws1', 'a.txt'), 'base');
  await writeFile(join(root, 'ws1', '.gitignore'), '.env\n');
  await writeFile(join(root, 'ws1', '.env'), 'TOKEN=abc\n');

  const controller = (ws: string, editors: DraftInput[] = []) =>
    new WorkspaceController({
      editorDrafts: () => editors,
      createEngine: (o) => new SyncEngine({ ...o, retryDelaysMs: [] }),
      watchWorkspace: () => ({ dispose: () => {} }),
      showWarning: () => {},
      showInfo: () => {},
      aliveFile: join(root, 'alive'),
      repoRoot: repo,
      workspaceRoot: ws,
      draftsRoot: drafts,
      ignoredRoot: ignored,
      outboxRoot: root,
      createRepoWriter: () => directRepoWriter(nodeFs, repo),
    });

  const first = controller(join(root, 'ws1'), [{ plainRel: 'a.txt', text: 'x', baseHash: sha256('base') }]);
  await first.start(startArgs(1));
  const ended = await first.stop();
  expect(ended).toEqual({ editors: { saved: 1, failed: 0 }, files: { kept: 0, lost: 0 } });
  expect(onlyNumbers(ended)).toBe(true);
  expect(await readdir(drafts)).toHaveLength(1);
  expect(await readdir(ignored)).toHaveLength(1);

  const second = controller(join(root, 'ws2'));
  const result = await second.start(startArgs(1));
  expect(result.drafts).toEqual({ restored: 1, copies: 0, kept: 0, discarded: 0 });
  expect(result.ignored).toEqual({ restored: 1, kept: 0, discarded: 0 });
  expect(onlyNumbers(result)).toBe(true);
  expect(await readFile(join(root, 'ws2', 'a.txt'), 'utf8')).toBe('x');
  expect(await readFile(join(root, 'ws2', '.env'), 'utf8')).toBe('TOKEN=abc\n');
  expect(await readdir(drafts)).toEqual([]);
  await second.stop();
});

/** One clone with its drafts and vault folders; every `session` is a controller with a real engine. */
async function realClone(files: Record<string, string> = { 'a.txt': 'base' }) {
  const root = await mkdtemp(join(tmpdir(), 'sbuild-ctl-drafts-'));
  temps.push(root);
  const [repo, drafts, ignored] = ['repo', 'drafts', 'ignored'].map((name) => join(root, name));
  for (const dir of [join(repo, '.git'), drafts, ignored]) await mkdir(dir, { recursive: true });
  const nameKey = Buffer.alloc(32, 1);
  let made = 0;

  /** `ws`: a workspace that is already in use (window reload); without it the session gets a new, empty one. */
  const session = async (
    opts: { ws?: string; engine?: (o: SyncEngineOptions) => EngineLike; writer?: RepoWriter; yml?: string; rescanIntervalMs?: number; record?: string; editors?: DraftInput[]; now?: () => number } = {},
  ) => {
    const ws = opts.ws ?? join(root, `ws${++made}`);
    await mkdir(ws, { recursive: true });
    const ctl = new WorkspaceController({
      createEngine: opts.engine ?? ((o) => new SyncEngine({ ...o, retryDelaysMs: [] })),
      watchWorkspace: () => ({ dispose: () => {} }),
      showWarning: () => {},
      showInfo: () => {},
      aliveFile: join(root, 'alive'),
      repoRoot: repo,
      workspaceRoot: ws,
      draftsRoot: drafts,
      ignoredRoot: ignored,
      outboxRoot: root,
      readProjectConfig: async () => opts.yml,
      rescanIntervalMs: opts.rescanIntervalMs,
      now: opts.now,
      editorDrafts: () => opts.editors ?? [],
      ...(opts.record === undefined ? {} : { recordRoot: opts.record }),
      createRepoWriter: () => opts.writer ?? directRepoWriter(nodeFs, repo),
    });
    return { ctl, ws };
  };
  /** The clone's text of `plainRel`, undefined without a file. */
  const cloneText = async (plainRel: string): Promise<string | undefined> => {
    const path = join(repo, encryptPath(nameKey, plainRel));
    if (!existsSync(path)) return undefined;
    const { plaintext } = decryptFile({ data: await readFile(path), relPath: plainRel, getKey: () => Buffer.alloc(32, 2) });
    return plaintext.toString('utf8');
  };
  /** Host git: a pulled file, and one the pull deleted. */
  const putClone = (plainRel: string, text: string) =>
    writeFile(
      join(repo, encryptPath(nameKey, plainRel)),
      encryptFile({ key: Buffer.alloc(32, 2), projectId: PROJECT, dekVersion: 1, relPath: plainRel, plaintext: Buffer.from(text) }),
    );
  const removeClone = (plainRel: string) => rm(join(repo, encryptPath(nameKey, plainRel)));
  const draftNames = () => readdir(drafts);
  /** A writer to the clone that answers with `answer`, or writes when that gives nothing. */
  const writer = (answer: (w: RepoWrite) => RepoWriteResult | undefined | Promise<RepoWriteResult | undefined>): RepoWriter => {
    const direct = directRepoWriter(nodeFs, repo);
    return {
      apply: async (writes) => {
        const results: RepoWriteResult[] = [];
        for (const w of writes) results.push((await answer(w)) ?? (await direct.apply([w]))[0]);
        return results;
      },
      removeTemps: async () => 0,
    };
  };
  /** A host that never answers. `land`: it writes what it was asked for after all, once the session has ended. */
  const silent = () => {
    const asked: RepoWrite[] = [];
    let abort!: () => void;
    const aborted = new Promise<void>((resolve) => (abort = resolve));
    const apply = async (writes: readonly RepoWrite[]): Promise<RepoWriteResult[]> => {
      asked.push(...writes);
      await aborted;
      return writes.map(() => ({ kind: 'no-session' }));
    };
    return { asked, writer: { apply, removeTemps: async () => 0, abort }, land: () => directRepoWriter(nodeFs, repo).apply(asked) };
  };

  const first = await session();
  for (const [rel, text] of Object.entries(files)) await writeFile(join(first.ws, rel), text);
  await first.ctl.start(startArgs(1));
  await first.ctl.stop();
  /** Leaves drafts as an ended session does, one after the other. */
  const saveDrafts = async (...inputs: DraftInput[]) => {
    const keys = new KeyRing(Buffer.from(nameKey), { version: 1, key: Buffer.alloc(32, 2) });
    const store = new DraftStore({ draftsRoot: drafts, workspaceRoot: root, projectId: PROJECT, keys, isIgnored: async () => false });
    for (const [i, input] of inputs.entries()) {
      const before = await draftNames();
      expect(await store.write([input])).toEqual({ saved: 1, failed: 0 });
      const name = (await draftNames()).find((n) => !before.includes(n))!;
      await utimes(join(drafts, name), new Date(2026, 0, 1 + i), new Date(2026, 0, 1 + i));
    }
    keys.dispose();
  };
  return { root, ignored, session, writer, silent, cloneText, putClone, removeClone, draftNames, saveDrafts, repoRel: (rel: string) => encryptPath(nameKey, rel) };
}

/** For the tests that run three or four sessions with real files: a loaded PC took over 5 s. */
const REAL_SESSIONS_MS = 30_000;

test('real engine: after a window reload the files nobody edited follow the repo, and deleted ones stay deleted', async () => {
  const clone = await realClone({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c', 'd.txt': 'd' });
  const record = join(clone.root, 'record');
  const first = await clone.session({ record });
  await first.ctl.start(startArgs(1));
  await first.ctl.stop();

  // Between the two extension hosts: the host pulls a change and a deletion, and the user edits one file and deletes one.
  await clone.putClone('a.txt', 'pulled');
  await clone.removeClone('b.txt');
  await writeFile(join(first.ws, 'c.txt'), 'edited');
  await rm(join(first.ws, 'd.txt'));

  const second = await clone.session({ ws: first.ws, record });
  const result = await second.ctl.start(startArgs(1));
  expect(result.issues).toBe(0);
  expect(onlyNumbers(result)).toBe(true);
  expect((await readdir(first.ws)).sort()).toEqual(['a.txt', 'c.txt']);
  expect(await readFile(join(first.ws, 'a.txt'), 'utf8')).toBe('pulled');
  expect(await clone.cloneText('c.txt')).toBe('edited');
  expect(await clone.cloneText('b.txt')).toBeUndefined();
  expect(await clone.cloneText('d.txt')).toBeUndefined();
  await second.ctl.stop();
});

test('without a record folder the engine is not told of one', async () => {
  const seen: SyncEngineOptions[] = [];
  const { ctl, createEngine } = await fakeController();
  await ctl.start(startArgs(1));
  seen.push(...createEngine.mock.calls.map(([o]) => o));
  await ctl.stop();
  expect(seen).toHaveLength(1);
  expect('recordDir' in seen[0]).toBe(false);
});

const draftCopies = async (ws: string) => (await readdir(ws)).filter((name) => name.includes('.sbuild-draft-'));

test('real engine: a draft stays until the clone has its text, also while a stop waits for the start', async () => {
  const { session, writer, cloneText, draftNames, saveDrafts } = await realClone();
  await saveDrafts({ plainRel: 'a.txt', text: 'x', baseHash: sha256('base') });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const writing = new Promise<void>((resolve) => (reached = resolve));
  const { ctl, ws } = await session({
    writer: writer(async () => {
      reached();
      await gate;
      return undefined;
    }),
  });

  const starting = ctl.start(startArgs(1));
  await writing;
  // A stop waits behind the start; the UI removes the container after its own time limit.
  const stopping = ctl.stop();
  expect(await readFile(join(ws, 'a.txt'), 'utf8')).toBe('x');
  expect(await cloneText('a.txt')).toBe('base');
  expect(await draftNames()).toHaveLength(1);

  release();
  expect((await starting).drafts).toEqual({ restored: 1, copies: 0, kept: 0, discarded: 0 });
  await stopping;
  expect(await cloneText('a.txt')).toBe('x');
  expect(await draftNames()).toEqual([]);
});

test('real engine: a draft whose text the clone refuses comes back at the next start, without piling up copies', async () => {
  const { session, writer, cloneText, draftNames, saveDrafts } = await realClone({ 'a.txt': 'base', 'b.txt': 'changed' });
  await saveDrafts(
    { plainRel: 'a.txt', text: 'x', baseHash: sha256('base') },
    { plainRel: 'b.txt', text: 'y', baseHash: sha256('base') },
  );
  const refusing = () => session({ writer: writer((w) => (w.op === 'put' ? { kind: 'rejected' } : undefined)) });
  const one = await refusing();
  expect((await one.ctl.start(startArgs(1))).drafts).toEqual({ restored: 1, copies: 1, kept: 0, discarded: 0 });
  await one.ctl.stop();
  expect(await draftNames()).toHaveLength(2);
  expect(await cloneText('a.txt')).toBe('base');

  // A window reload: the workspace still has the copy of the last start.
  const reloaded = await session({ ws: one.ws, writer: writer((w) => (w.op === 'put' ? { kind: 'rejected' } : undefined)) });
  await reloaded.ctl.start(startArgs(1));
  expect(await readFile(join(one.ws, 'a.txt'), 'utf8')).toBe('x');
  expect(await draftCopies(one.ws)).toHaveLength(1);
  await reloaded.ctl.stop();
  expect(await draftNames()).toHaveLength(2);

  const next = await session();
  expect((await next.ctl.start(startArgs(1))).drafts).toEqual({ restored: 1, copies: 1, kept: 0, discarded: 0 });
  const [copy] = await draftCopies(next.ws);
  expect(await cloneText('a.txt')).toBe('x');
  expect(await cloneText(copy)).toBe('y');
  expect(await draftNames()).toEqual([]);
  await next.ctl.stop();
}, REAL_SESSIONS_MS);

test('real engine: a draft kept after a refused write goes once a later rescan has written its text', async () => {
  const { session, writer, cloneText, draftNames, saveDrafts, repoRel } = await realClone({ 'a.txt': 'base', 'b.txt': 'base' });
  await saveDrafts(
    { plainRel: 'a.txt', text: 'x', baseHash: sha256('base') },
    { plainRel: 'b.txt', text: 'y', baseHash: sha256('base') },
  );
  const [a, b] = (await draftNames()).sort();
  let refused = (_repoRel: string) => true;
  const { ctl, ws } = await session({
    writer: writer((w) => (w.op === 'put' && refused(w.repoRel) ? { kind: 'rejected' } : undefined)),
    rescanIntervalMs: 20,
  });
  await ctl.start(startArgs(1));
  expect((await draftNames()).sort()).toEqual([a, b]);
  // The clone takes one of the two again.
  refused = (rel) => rel === repoRel('b.txt');
  await vi.waitFor(async () => expect(await draftNames()).toHaveLength(1), { timeout: 20_000 });
  expect(await cloneText('a.txt')).toBe('x');
  expect(await cloneText('b.txt')).toBe('base');

  // Back to the text the draft was made on: the draft must not undo that at the next start.
  await writeFile(join(ws, 'a.txt'), 'base');
  await ctl.stop();
  const next = await session();
  expect((await next.ctl.start(startArgs(1))).drafts).toEqual({ restored: 1, copies: 0, kept: 0, discarded: 0 });
  expect(await cloneText('a.txt')).toBe('base');
  expect(await cloneText('b.txt')).toBe('y');
  expect(await draftNames()).toEqual([]);
  await next.ctl.stop();
}, REAL_SESSIONS_MS);

test('real engine: a restored file that was written and changed again before the first look does not keep its draft', async () => {
  const { session, cloneText, draftNames, saveDrafts } = await realClone();
  await saveDrafts({ plainRel: 'a.txt', text: 'x', baseHash: sha256('base') });
  const { ctl } = await session({
    engine: (o) => {
      const engine = new SyncEngine(o);
      const [idle, enqueue] = [engine.idle.bind(engine), engine.enqueueWorkspace.bind(engine)];
      engine.enqueueWorkspace = (rel) => {
        engine.enqueueWorkspace = enqueue;
        engine.idle = async () => {
          engine.idle = idle;
          await idle();
          await writeFile(join(o.workspaceRoot, 'a.txt'), 'x and more');
          enqueue('a.txt');
          await idle();
        };
        enqueue(rel);
      };
      return engine;
    },
  });
  await ctl.start(startArgs(1));
  expect(await cloneText('a.txt')).toBe('x and more');
  expect(await draftNames()).toEqual([]);
  await ctl.stop();
}, REAL_SESSIONS_MS);

test.each([
  ['edits', (path: string) => writeFile(path, 'x and more'), 'x and more'],
  ['deletes', (path: string) => rm(path), undefined],
])('real engine: when the user %s a restored file during the first rescan, its old text does not come back', async (_what, change, left) => {
  const { session, cloneText, draftNames, saveDrafts } = await realClone();
  await saveDrafts({ plainRel: 'a.txt', text: 'x', baseHash: sha256('base') });
  const { ctl, ws } = await session({
    engine: (o) => {
      const engine = new SyncEngine({ ...o, retryDelaysMs: [] });
      const rescan = engine.fullRescan.bind(engine);
      engine.fullRescan = async () => {
        engine.fullRescan = rescan;
        await change(join(ws, 'a.txt'));
        await rescan();
      };
      return engine;
    },
  });
  await ctl.start(startArgs(1));
  await ctl.stop();
  expect(await cloneText('a.txt')).toBe(left);
  expect(await draftNames()).toEqual([]);

  const next = await session();
  expect((await next.ctl.start(startArgs(1))).drafts).toEqual({ restored: 0, copies: 0, kept: 0, discarded: 0 });
  await next.ctl.stop();
});

test('real engine: an engine that stops during the first rescan leaves the drafts, and restoring them again adds nothing', async () => {
  const { session, cloneText, draftNames, saveDrafts } = await realClone({ 'a.txt': 'base', 'b.txt': 'changed' });
  await saveDrafts(
    { plainRel: 'a.txt', text: 'x', baseHash: sha256('base') },
    { plainRel: 'b.txt', text: 'y', baseHash: sha256('base') },
  );
  const { ctl } = await session({
    engine: (o) => {
      const engine = new SyncEngine({ ...o, retryDelaysMs: [] });
      engine.fullRescan = () => engine.dispose();
      return engine;
    },
  });
  await ctl.start(startArgs(1));
  await ctl.stop();
  expect(await draftNames()).toHaveLength(2);

  const next = await session();
  await next.ctl.start(startArgs(1));
  expect(await cloneText('a.txt')).toBe('x');
  expect(await draftCopies(next.ws)).toHaveLength(1);
  expect(await draftNames()).toEqual([]);
  await next.ctl.stop();
});

test('real engine: of two drafts of one file, the later made on top of the earlier, both go', async () => {
  const { session, cloneText, draftNames, saveDrafts } = await realClone();
  await saveDrafts(
    { plainRel: 'a.txt', text: 'x', baseHash: sha256('base') },
    { plainRel: 'a.txt', text: 'xy', baseHash: sha256('x') },
  );
  const { ctl, ws } = await session();
  await ctl.start(startArgs(1));
  expect(await cloneText('a.txt')).toBe('xy');
  expect(await draftCopies(ws)).toEqual([]);
  expect(await draftNames()).toEqual([]);
  await ctl.stop();
});

test.each([
  ['the vault is off', '.env', { ignoredMaxBytes: 0 }],
  ['it is over the vault size limit', '.env', { ignoredMaxBytes: 4 }],
  ['the vault excludes it', 'data/.env', { yml: 'ignoredVault:\n  exclude: [data]\n' }],
  ['the engine never syncs its name', '.sbtmp-notes', {}],
])('real engine: a draft of an ignored file goes after the start when %s, so it does not come back every time', async (_why, plainRel, opts) => {
  const { session, draftNames, saveDrafts, ignored } = await realClone({ 'a.txt': 'base', '.gitignore': '.env\n' });
  await saveDrafts({ plainRel, text: 'TOKEN=draft' });
  const { ignoredMaxBytes = DEFAULT_IGNORED_MAX_BYTES, yml }: { ignoredMaxBytes?: number; yml?: string } = opts;
  const { ctl } = await session({ yml });
  expect((await ctl.start(startArgs(1, PROJECT, ignoredMaxBytes))).drafts.copies).toBe(1);
  expect(await draftNames()).toEqual([]);
  expect(await readdir(ignored)).toEqual([]);
  await ctl.stop();
});

test('real engine: a draft of an ignored file stays until the vault has it', async () => {
  const { session, draftNames, saveDrafts, ignored } = await realClone({ '.gitignore': '.env\n' });
  await saveDrafts({ plainRel: '.env', text: 'TOKEN=draft' });
  const { ctl } = await session({
    engine: (o) => {
      const writeFile = async (path: string, ...rest: unknown[]) => {
        if (path.startsWith(ignored)) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        return (nodeFs.writeFile as (...args: unknown[]) => Promise<void>)(path, ...rest);
      };
      return new SyncEngine({ ...o, retryDelaysMs: [], fs: { ...nodeFs, writeFile: writeFile as typeof nodeFs.writeFile } });
    },
  });
  await ctl.start(startArgs(1));
  await ctl.stop();
  expect(await draftNames()).toHaveLength(1);
  expect(await readdir(ignored)).toEqual([]);

  const next = await session();
  expect((await next.ctl.start(startArgs(1))).drafts).toEqual({ restored: 0, copies: 1, kept: 0, discarded: 0 });
  expect(await draftNames()).toEqual([]);
  expect(await readdir(ignored)).toHaveLength(1);
  await next.ctl.stop();
});

test('real engine: with a host that never answers, saved files become drafts and the next start has them in place', async () => {
  const { session, silent, cloneText, draftNames } = await realClone({
    'a.txt': 'base',
    'gone.txt': 'gone',
    '.gitignore': '.env\n',
    '.env': 'TOKEN=old\n',
  });
  const { ctl, ws } = await session({ writer: silent().writer });
  await ctl.start(startArgs(1));
  const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
  await writeFile(join(ws, 'a.txt'), 'edited');
  await writeFile(join(ws, 'new.txt'), 'new');
  await writeFile(join(ws, 'data.bin'), bytes);
  await writeFile(join(ws, '.env'), 'TOKEN=new\n');
  await rm(join(ws, 'gone.txt'));

  expect(await ctl.stop()).toEqual({ editors: { saved: 0, failed: 0 }, files: { kept: 3, lost: 1 } });
  expect(await draftNames()).toHaveLength(3);
  expect(await cloneText('a.txt')).toBe('base');

  const next = await session();
  expect((await next.ctl.start(startArgs(1))).drafts).toEqual({ restored: 3, copies: 0, kept: 0, discarded: 0 });
  expect(await readFile(join(next.ws, 'a.txt'), 'utf8')).toBe('edited');
  expect(await readFile(join(next.ws, 'new.txt'), 'utf8')).toBe('new');
  expect(await readFile(join(next.ws, 'data.bin'))).toEqual(bytes);
  expect(await readFile(join(next.ws, '.env'), 'utf8')).toBe('TOKEN=new\n');
  // A delete cannot be kept: the file is there again.
  expect(await readFile(join(next.ws, 'gone.txt'), 'utf8')).toBe('gone');
  expect(await cloneText('a.txt')).toBe('edited');
  expect(await draftNames()).toEqual([]);
  await next.ctl.stop();
}, REAL_SESSIONS_MS);

test('real engine: an older text that reaches the clone after the end does not make a copy', async () => {
  const { session, silent, cloneText } = await realClone();
  const host = silent();
  const { ctl, ws } = await session({ writer: host.writer, rescanIntervalMs: 20 });
  await ctl.start(startArgs(1));
  await writeFile(join(ws, 'a.txt'), 'two');
  await vi.waitFor(() => expect(host.asked).toHaveLength(1), { timeout: 20_000 });
  await writeFile(join(ws, 'a.txt'), 'three');
  expect((await ctl.stop()).files).toEqual({ kept: 1, lost: 0 });
  expect(await host.land()).toEqual([{ kind: 'ok' }]);
  expect(await cloneText('a.txt')).toBe('two');

  const next = await session();
  expect((await next.ctl.start(startArgs(1))).drafts).toEqual({ restored: 1, copies: 0, kept: 0, discarded: 0 });
  expect(await readdir(next.ws)).toEqual(['a.txt']);
  expect(await cloneText('a.txt')).toBe('three');
  await next.ctl.stop();
}, REAL_SESSIONS_MS);

const TWENTY = Array.from({ length: 20 }, (_, i) => `f${i}.txt`);

test.each([
  ['the lock', 1],
  ['a closing window', 0],
])('real engine: %s does not wait for the host, and keeps %i editors', async (how, editors) => {
  const { session, silent, draftNames } = await realClone();
  const host = silent();
  let now = 0;
  const { ctl, ws } = await session({ writer: host.writer, now: () => now, editors: [{ plainRel: 'a.txt', text: 'typed' }] });
  await ctl.start(startArgs(1));
  for (const name of TWENTY) await writeFile(join(ws, name), name);

  const from = performance.now();
  if (how === 'the lock') {
    now += PING_DEADLINE_MS;
    await ctl.ping();
    // A WS.stop that comes after it gets its answer.
    expect(await ctl.stop()).toEqual({ editors: { saved: 1, failed: 0 }, files: { kept: 20, lost: 0 } });
  } else {
    await ctl.close();
  }
  expect(performance.now() - from).toBeLessThan(NO_HOST_STEP.filesMs + 1_000);
  expect(host.asked).toEqual([]);
  expect(await draftNames()).toHaveLength(20 + editors);
}, REAL_SESSIONS_MS);

test('real engine: started again on the same workspace, files that were not written make no copy', async () => {
  const { session, silent, cloneText, draftNames } = await realClone(Object.fromEntries(TWENTY.map((name) => [name, 'base'])));
  const one = await session({ writer: silent().writer });
  await one.ctl.start(startArgs(1));
  for (const name of TWENTY) await writeFile(join(one.ws, name), `new ${name}`);
  await one.ctl.close();
  expect(await draftNames()).toHaveLength(20);

  const again = await session({ ws: one.ws });
  const result = await again.ctl.start(startArgs(1));
  expect(result.issues).toBe(0);
  expect(result.drafts.copies).toBe(0);
  expect((await readdir(one.ws)).sort()).toEqual([...TWENTY].sort());
  for (const name of TWENTY) expect(await cloneText(name)).toBe(`new ${name}`);
  expect(await draftNames()).toEqual([]);
  await again.ctl.stop();
}, REAL_SESSIONS_MS);

test('real engine: sessions against a clone that refuses keep one record of a file, and the newer one in place of the older', async () => {
  const { session, writer, draftNames } = await realClone();
  const refusing = () => session({ writer: writer((w) => (w.op === 'put' ? { kind: 'rejected' } : undefined)) });
  const first = await refusing();
  await first.ctl.start(startArgs(1));
  await writeFile(join(first.ws, 'a.txt'), 'edited');
  expect((await first.ctl.stop()).files).toEqual({ kept: 1, lost: 0 });
  const held = await draftNames();
  expect(held).toHaveLength(1);

  for (const text of [undefined, 'edited again'] as const) {
    const { ctl, ws } = await refusing();
    expect((await ctl.start(startArgs(1))).drafts).toEqual({ restored: 1, copies: 0, kept: 0, discarded: 0 });
    expect(await readFile(join(ws, 'a.txt'), 'utf8')).toBe('edited');
    if (text !== undefined) await writeFile(join(ws, 'a.txt'), text);
    expect((await ctl.stop()).files).toEqual({ kept: 1, lost: 0 });
    expect(await draftNames()).toHaveLength(1);
    if (text === undefined) expect(await draftNames()).toEqual(held);
    else expect(await draftNames()).not.toEqual(held);
  }

  const last = await session();
  expect((await last.ctl.start(startArgs(1))).drafts).toEqual({ restored: 1, copies: 0, kept: 0, discarded: 0 });
  expect(await readdir(last.ws)).toEqual(['a.txt']);
  expect(await readFile(join(last.ws, 'a.txt'), 'utf8')).toBe('edited again');
  await last.ctl.stop();
}, REAL_SESSIONS_MS);

test('real engine: started again on the same workspace, ignored files go on being kept', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sbuild-ctl-real-'));
  temps.push(root);
  const repo = join(root, 'repo');
  const drafts = join(root, 'drafts');
  const ignored = join(root, 'ignored');
  const [used, fresh] = [join(root, 'ws1'), join(root, 'ws2')];
  for (const dir of [join(repo, '.git'), drafts, ignored, used, fresh]) await mkdir(dir, { recursive: true });
  await writeFile(join(used, '.gitignore'), '*.env\n');
  await writeFile(join(used, 'a.env'), 'TOKEN=old\n');
  await writeFile(join(used, 'b.env'), 'TOKEN=b\n');

  const shown: string[] = [];
  const controller = (ws: string) =>
    new WorkspaceController({
      createEngine: (o) => new SyncEngine({ ...o, retryDelaysMs: [] }),
      watchWorkspace: () => ({ dispose: () => {} }),
      showWarning: (message) => shown.push(message),
      showInfo: () => {},
      editorDrafts: () => [],
      aliveFile: join(root, 'alive'),
      repoRoot: repo,
      workspaceRoot: ws,
      draftsRoot: drafts,
      ignoredRoot: ignored,
      outboxRoot: root,
      createRepoWriter: () => directRepoWriter(nodeFs, repo),
    });

  const first = controller(used);
  await first.start(startArgs(1));
  await first.stop();
  expect(await readdir(ignored)).toHaveLength(2);

  // A window reload: a new extension host, the same /workspace.
  const reloaded = controller(used);
  const result = await reloaded.start(startArgs(1));
  expect(result.ignored).toEqual({ restored: 0, kept: 0, discarded: 0 });
  await writeFile(join(used, 'a.env'), 'TOKEN=new\n');
  await rm(join(used, 'b.env'));
  await reloaded.stop();
  expect(shown).toEqual([]);

  const next = controller(fresh);
  expect((await next.start(startArgs(1))).ignored).toEqual({ restored: 1, kept: 0, discarded: 0 });
  expect(await readFile(join(fresh, 'a.env'), 'utf8')).toBe('TOKEN=new\n');
  expect(existsSync(join(fresh, 'b.env'))).toBe(false);
  await next.stop();
});

test('CleanHashes records, overwrites and forgets the sha256 of the clean text', () => {
  const hashes = new CleanHashes();
  expect(hashes.baseOf('file:///workspace/a.txt')).toBeUndefined();
  hashes.noteClean('file:///workspace/a.txt', 'one');
  expect(hashes.baseOf('file:///workspace/a.txt')).toBe(sha256('one'));
  hashes.noteClean('file:///workspace/a.txt', '가');
  expect(hashes.baseOf('file:///workspace/a.txt')).toBe(sha256('가'));
  hashes.forget('file:///workspace/a.txt');
  expect(hashes.baseOf('file:///workspace/a.txt')).toBeUndefined();
});

test('cleanNoteOnChange: dirty skips, a dirty-state change notes, a content change on a clean document checks the disk', () => {
  expect(cleanNoteOnChange({ contentChanges: 0, isDirty: false })).toBe('note');
  expect(cleanNoteOnChange({ contentChanges: 2, isDirty: false })).toBe('verify-disk');
  expect(cleanNoteOnChange({ contentChanges: 0, isDirty: true })).toBe('skip');
  expect(cleanNoteOnChange({ contentChanges: 2, isDirty: true })).toBe('skip');
});

test('diskMatchesText compares the regular file bytes with the UTF-8 text; anything unreadable is no match', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-disk-'));
  temps.push(dir);
  const file = join(dir, 'a.txt');
  await writeFile(file, '가나\n');
  expect(await diskMatchesText(file, '가나\n')).toBe(true);
  expect(await diskMatchesText(file, '가나')).toBe(false);
  expect(await diskMatchesText(join(dir, 'missing.txt'), '')).toBe(false);
  expect(await diskMatchesText(dir, '')).toBe(false);
});

test.skipIf(process.platform === 'win32')('diskMatchesText does not follow a symbolic link', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-disk-link-'));
  temps.push(dir);
  await writeFile(join(dir, 'target.txt'), 'same');
  await symlink(join(dir, 'target.txt'), join(dir, 'a.txt'));
  expect(await diskMatchesText(join(dir, 'target.txt'), 'same')).toBe(true);
  expect(await diskMatchesText(join(dir, 'a.txt'), 'same')).toBe(false);
});

test.skipIf(process.platform === 'win32')('diskMatchesText answers false for a FIFO without blocking', async (ctx) => {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-disk-fifo-'));
  temps.push(dir);
  const fifo = join(dir, 'a.txt');
  try {
    execFileSync('mkfifo', [fifo]);
  } catch {
    ctx.skip();
  }
  expect(await diskMatchesText(fifo, '')).toBe(false);
});

test('draftInputs takes dirty workspace files and every untitled editor with a text', () => {
  const hashes = new CleanHashes();
  hashes.noteClean('file:///workspace/src/a.go', 'clean');
  const doc = (path: string, over: Partial<DocSnapshot> = {}): DocSnapshot => ({
    uri: `${over.scheme ?? 'file'}://${path}`,
    scheme: 'file',
    path,
    isDirty: true,
    text: `text of ${path}`,
    ...over,
  });
  const untitled = (path: string, text = 't') => doc(path, { scheme: 'untitled', text });
  expect(
    draftInputs(
      [
        doc('/workspace/src/a.go'),
        doc('/workspace/src/b.go'),
        doc('/workspace/src/clean.go', { isDirty: false }),
        doc('/workspace'),
        doc('/etc/passwd'),
        doc('/workspace/x\u0001y'),
        untitled('Untitled-1', 'one'),
        untitled('Untitled-2', ''),
        doc('/workspace/c.go', { scheme: 'git' }),
      ],
      hashes,
    ),
  ).toEqual([
    { plainRel: 'src/a.go', text: 'text of /workspace/src/a.go', baseHash: sha256('clean') },
    { plainRel: 'src/b.go', text: 'text of /workspace/src/b.go' },
    // The store does not take it: it counts as failed.
    { plainRel: 'x\u0001y', text: 'text of /workspace/x\u0001y' },
    { untitledName: 'Untitled-1', text: 'one' },
  ]);
  expect(draftInputs(Array.from({ length: 150 }, (_, i) => untitled(`Untitled-${i + 1}`)), hashes)).toHaveLength(150);
});

test('scanAllVersions merges repo, drafts and ignored versions; only a repo failure is thrown', async () => {
  const roots = { repo: 'R', drafts: 'D', ignored: 'I' };
  const scan = vi.fn(async (root: string, _projectId: string) => ({ R: [1, 3], D: [3, 4], I: [2] })[root as 'R' | 'D' | 'I']);
  expect(await scanAllVersions(PROJECT, roots, scan)).toEqual([1, 2, 3, 4]);
  expect(scan.mock.calls.every((c) => c[1] === PROJECT)).toBe(true);

  const sideFails = async (root: string) => {
    if (root !== 'R') throw new Error('ENOENT');
    return [5];
  };
  expect(await scanAllVersions(PROJECT, roots, sideFails)).toEqual([5]);
  await expect(
    scanAllVersions(PROJECT, roots, async () => {
      throw new Error('repo unreadable');
    }),
  ).rejects.toThrow('repo unreadable');
});

test('readProjectConfigFile reads regular files up to the limit and treats a missing file as absent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-yml-'));
  temps.push(dir);
  const file = join(dir, 'schrodinger.yml');
  expect(await readProjectConfigFile(file)).toBeUndefined();
  await writeFile(file, 'devImage: go\n');
  expect(await readProjectConfigFile(file)).toBe('devImage: go\n');
  await writeFile(file, 'x'.repeat(MAX_PROJECT_CONFIG_BYTES));
  expect((await readProjectConfigFile(file))!.length).toBe(MAX_PROJECT_CONFIG_BYTES);
  await writeFile(file, 'x'.repeat(MAX_PROJECT_CONFIG_BYTES + 1));
  await expect(readProjectConfigFile(file)).rejects.toThrow();
  await rm(file);
  await mkdir(file);
  await expect(readProjectConfigFile(file)).rejects.toThrow();
});

test.skipIf(process.platform === 'win32')('readProjectConfigFile does not follow a symbolic link', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-yml-link-'));
  temps.push(dir);
  await writeFile(join(dir, 'target.yml'), 'devImage: go\n');
  await symlink(join(dir, 'target.yml'), join(dir, 'schrodinger.yml'));
  await expect(readProjectConfigFile(join(dir, 'schrodinger.yml'))).rejects.toThrow();
});

// ---- destroyed versions, rekey and import ---------------------------------------------------

test('takeStartArgs needs destroyedVersions as distinct uint32 versions, at most the maximum, zeroing keys otherwise', () => {
  expect(MAX_DESTROYED_VERSIONS).toBe(1000);
  const tooMany = Array.from({ length: MAX_DESTROYED_VERSIONS + 1 }, (_, i) => i);
  for (const bad of [undefined, null, 'x', 1, {}, [-1], [1.5], [2 ** 32], ['1'], [1, 1], tooMany]) {
    const [meta, nameKey, key] = startArgs(2);
    const raw = { ...meta, destroyedVersions: bad } as Record<string, unknown>;
    if (bad === undefined) delete raw.destroyedVersions;
    expect(() => takeStartArgs([raw, nameKey, key]), JSON.stringify(bad)).toThrow(TypeError);
    expect(isZero(nameKey) && isZero(key), JSON.stringify(bad)).toBe(true);
  }
  for (const ok of [[], [0, 3, 0xffffffff], Array.from({ length: MAX_DESTROYED_VERSIONS }, (_, i) => i)]) {
    const taken = takeStartArgs(startArgs(2, PROJECT, DEFAULT_IGNORED_MAX_BYTES, ok));
    expect(taken.destroyedVersions).toEqual(ok);
    zeroize(taken.nameKey);
    for (const k of taken.keys) zeroize(k.key);
  }
});

/** A v1 draft of `a.txt` (base 'base') written with nameKey filled with 1, then start args with only a v2 key. */
async function v1DraftThenV2Start(ws: string, drafts: string, destroyedVersions: number[]) {
  await mkdir(ws, { recursive: true });
  await writeFile(join(ws, 'a.txt'), 'base');
  const writer = new KeyRing(Buffer.alloc(32, 1), { version: 1, key: Buffer.alloc(32, 9) });
  const store = new DraftStore({ draftsRoot: drafts, workspaceRoot: ws, projectId: PROJECT, keys: writer, isIgnored: async () => false });
  expect(await store.write([{ plainRel: 'a.txt', text: 'draft', baseHash: sha256('base') }])).toEqual({ saved: 1, failed: 0 });
  writer.dispose();
  return encodeStartArgs({
    projectId: PROJECT,
    nameKey: new Uint8Array(32).fill(1),
    activeVersion: 2,
    keys: [{ version: 2, key: new Uint8Array(32).fill(2) }],
    ignoredMaxBytes: DEFAULT_IGNORED_MAX_BYTES,
    destroyedVersions,
    endSignal: SIGNAL,
  });
}

test('start deletes the records of destroyed versions, counts them and says so once on the workspace side', async () => {
  const { ctl, engines, drafts, ws, shown, infos } = await fakeController({
    setup: (engine) => engine.restoreVault.mockResolvedValue({ restored: 0, kept: 0, discarded: 2, missingVersions: [] }),
  });
  const result = await ctl.start(await v1DraftThenV2Start(ws, drafts, [1]));
  expect(engines[0].restoreVault).toHaveBeenCalledWith({ destroyedVersions: [1] });
  expect(result.drafts).toEqual({ restored: 0, copies: 0, kept: 0, discarded: 1 });
  expect(result.ignored).toEqual({ restored: 0, kept: 0, discarded: 2 });
  expect(onlyNumbers(result)).toBe(true);
  expect(await readdir(drafts)).toEqual([]);
  expect(await readFile(join(ws, 'a.txt'), 'utf8')).toBe('base');
  const notices = [...shown, ...infos].filter((m) => m.includes('파기'));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain('임시본 1개');
  expect(notices[0]).toContain('무시 파일 2개');
  expect(notices[0]).not.toContain('a.txt');
  await ctl.stop();
});

test('without destroyedVersions the record of a missing key stays and nothing is announced as destroyed', async () => {
  const { ctl, engines, drafts, ws, shown, infos } = await fakeController();
  const result = await ctl.start(await v1DraftThenV2Start(ws, drafts, []));
  expect(engines[0].restoreVault).toHaveBeenCalledWith({ destroyedVersions: [] });
  expect(result.drafts).toEqual({ restored: 0, copies: 0, kept: 1, discarded: 0 });
  expect(result.ignored).toEqual({ restored: 0, kept: 0, discarded: 0 });
  expect(await readdir(drafts)).toHaveLength(1);
  expect([...shown, ...infos].some((m) => m.includes('파기'))).toBe(false);
  await ctl.stop();
});

test('rekey returns the engine result as counts; without a session or once locked it is refused', async () => {
  let now = 0;
  const { ctl, engines } = await fakeController({ now: () => now });
  await expect(ctl.rekey()).rejects.toThrow('no editing session');

  await ctl.start(startArgs());
  engines[0].rekeyRepo.mockResolvedValueOnce({ ...REKEY_RESULT, plainRel: 'secret/a.go' } as RepoRekeyResult);
  const result = await ctl.rekey();
  expect(result).toEqual(REKEY_RESULT);
  expect(onlyNumbers(result)).toBe(true);
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(engines[0].rekeyRepo).toHaveBeenCalledTimes(1);

  now += PING_DEADLINE_MS;
  await ctl.ping();
  expect(ctl.locked).toBe(true);
  await expect(ctl.rekey()).rejects.toThrow('no editing session');
  expect(engines[0].rekeyRepo).toHaveBeenCalledTimes(1);
});

/** A fake engine whose `method` waits until `interruptLong` ends it with LongJobInterruptedError. */
function interruptible(method: 'rekeyRepo' | 'importFrom') {
  const state: { started: boolean } = { started: false };
  const setup = (engine: ReturnType<typeof fakeEngine>) => {
    let reject: ((err: Error) => void) | undefined;
    engine[method].mockImplementation(
      () =>
        new Promise<never>((_, rej) => {
          state.started = true;
          reject = rej;
        }),
    );
    engine.interruptLong.mockImplementation(() => reject?.(new LongJobInterruptedError()));
  };
  return { state, setup };
}

test('rekey runs outside the serial chain: stop does not wait for it, but interrupts it', async () => {
  const { state, setup } = interruptible('rekeyRepo');
  const { ctl, engines, rings } = await fakeController({ setup });
  await ctl.start(startArgs());
  const rekeying = ctl.rekey();
  rekeying.catch(() => {});
  await vi.waitFor(() => expect(state.started).toBe(true));

  await ctl.stop();
  await expect(rekeying).rejects.toThrow(LongJobInterruptedError);
  expect(engines[0].interruptLong).toHaveBeenCalledTimes(1);
  expect(engines[0].dispose).toHaveBeenCalledTimes(1);
  expect(isZero(rings[0].get(1)!)).toBe(true);
});

// Session-end design 5.2: a stop the user asked for first writes what is left, with the session open.
describe('WS.flush', () => {
  const found = (files: string[], deleted: string[] = [], complete = true): Unwritten => ({
    files: files.map((plainRel) => ({ plainRel, mtimeMs: 1 })),
    deleted,
    complete,
  });
  const answers = (...all: Unwritten[]) => (engine: ReturnType<typeof fakeEngine>) =>
    void engine.flushWorkspace.mockImplementation(async () => ({ ...(all.length > 1 ? all.shift()! : all[0]) }));

  test('keeps the session open and answers a count only', async () => {
    const { ctl, engines, rings } = await fakeController({ setup: answers(found(['src/secret.ts', 'b.txt'], ['gone.txt'])) });
    await ctl.start(startArgs());
    expect(await ctl.flush()).toEqual({ left: 3 });
    // No `last`: the engine goes on, and what it cut off may run again.
    expect(engines[0].flushWorkspace.mock.calls).toEqual([[{ timeoutMs: FLUSH_MS }]]);
    expect(engines[0].interruptLong).not.toHaveBeenCalled();
    expect(engines[0].dispose).not.toHaveBeenCalled();
    expect((await ctl.ping()).engineStopped).toBe(false);
    expect(isZero(rings[0].get(1)!)).toBe(false);
  });

  test('a count that is not complete is not known', async () => {
    const { ctl } = await fakeController({ setup: answers(found(['a.txt'], [], false)) });
    await ctl.start(startArgs());
    expect(await ctl.flush()).toEqual({});
  });

  test('needs a session that has started, and touches no key without one', async () => {
    let loaded!: (value: { files: number }) => void;
    const load = new Promise<{ files: number }>((resolve) => (loaded = resolve));
    const { ctl, engines, rings } = await fakeController({ setup: (engine) => void engine.initialLoad.mockImplementation(() => load) });
    await expect(ctl.flush()).rejects.toThrow('no editing session');
    // Also while it starts: what is not loaded yet would count as written.
    const starting = ctl.start(startArgs());
    await vi.waitFor(() => expect(engines[0]?.initialLoad).toHaveBeenCalled());
    await expect(ctl.flush()).rejects.toThrow('no editing session');
    expect(engines[0].flushWorkspace).not.toHaveBeenCalled();
    loaded({ files: 0 });
    await starting;
    await ctl.stop();
    engines[0].flushWorkspace.mockClear();
    await expect(ctl.flush()).rejects.toThrow('no editing session');
    expect(engines[0].flushWorkspace).not.toHaveBeenCalled();
    expect(isZero(rings[0].nameKey)).toBe(true);
  });

  test('WS.stop during one does not wait for it, and its late answer names nothing', async () => {
    let answer!: (found: Unwritten) => void;
    const { ctl, engines, shown } = await fakeController({
      setup: (engine) => void engine.flushWorkspace.mockImplementationOnce(async () => found(['a.txt'])).mockImplementationOnce(() => new Promise((resolve) => (answer = resolve))),
    });
    await ctl.start(startArgs());
    await ctl.flush();
    const flushing = ctl.flush();
    flushing.catch(() => {});
    await ctl.stop();
    expect(engines[0].dispose).toHaveBeenCalledTimes(1);
    answer(found(['a.txt']));
    await expect(flushing).rejects.toThrow('no editing session');
    expect(shown).toEqual([]);
  });

  test('what was left twice with nothing written in between is named in this window, and once', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `f${i}.txt`);
    const { ctl, shown } = await fakeController({
      setup: answers(
        found(['a.txt', 'b.txt']),
        found(['b.txt']), // a.txt was written: the other one only waits
        found(['b.txt'], [], false),
        found(['b.txt', 'new.txt'], ['gone.txt']),
        found(['b.txt', 'new.txt'], ['gone.txt']),
        found(['b.txt'], ['gone.txt']),
        found(['b.txt'], ['gone.txt']),
        found(names),
        found(names),
      ),
    });
    await ctl.start(startArgs());
    const flushes = async (n: number) => {
      const before = shown.length;
      for (let i = 0; i < n; i++) expect(onlyNumbers(await ctl.flush())).toBe(true);
      return shown.slice(before);
    };
    expect(await flushes(3)).toEqual([]);
    const [first, ...more] = await flushes(1);
    expect(more).toEqual([]);
    expect(first).toContain('b.txt');
    expect(first).not.toContain('new.txt');
    const [second] = await flushes(1);
    for (const name of ['b.txt', 'new.txt', 'gone.txt']) expect(second).toContain(name);
    // Fewer, and none of them new: said already.
    expect(await flushes(2)).toEqual([]);
    const [listed] = await flushes(2);
    expect(listed).toContain('f9.txt');
    expect(listed).not.toContain('f10.txt');
    expect(listed).toContain('외 2개');
  });

  test('a name is said again once its file was written and then got stuck again, and in the next session', async () => {
    const { ctl, shown } = await fakeController({ setup: answers(found(['a.txt']), found(['a.txt']), found([]), found(['a.txt'])) });
    await ctl.start(startArgs());
    const said = [];
    for (let i = 0; i < 6; i++) {
      await ctl.flush();
      said.push(shown.length);
    }
    expect(said).toEqual([0, 1, 1, 1, 2, 2]);

    await ctl.stop();
    await ctl.start(startArgs());
    for (let i = 0; i < 2; i++) await ctl.flush();
    expect(shown).toHaveLength(3);
  });

  test('two calls that share one answer of the engine are one answer: nothing is named yet', async () => {
    const { ctl, engines, shown } = await fakeController();
    await ctl.start(startArgs());
    const shared = Promise.resolve(found(['a.txt']));
    engines[0].flushWorkspace.mockImplementation(() => shared);
    expect(await Promise.all([ctl.flush(), ctl.flush()])).toEqual([{ left: 1 }, { left: 1 }]);
    expect(shown).toEqual([]);
    engines[0].flushWorkspace.mockImplementation(async () => found(['a.txt']));
    await ctl.flush();
    expect(shown).toHaveLength(1);
  });

  test('the first answer of a session names nothing: what the last one left was another\'s', async () => {
    const { ctl, shown } = await fakeController({ setup: answers(found(['a.txt'])) });
    await ctl.start(startArgs());
    await ctl.flush();
    await ctl.stop();
    await ctl.start(startArgs());
    await ctl.flush();
    expect(shown).toEqual([]);
  });

  test('a real engine: two at once give one answer, a rekey is cut off, and the next one runs to its end', async () => {
    const { session, putClone, writer } = await realClone();
    // More than one batch: the cut is between two files.
    for (let i = 0; i < REPO_BATCH_OPS + 6; i++) await putClone(`f${i}.txt`, 'old');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let asked = 0;
    const { ctl, ws } = await session({ writer: writer(async () => (asked++ === 0 ? gate.then(() => undefined) : undefined)) });
    await ctl.start(
      encodeStartArgs({
        projectId: PROJECT,
        nameKey: new Uint8Array(32).fill(1),
        activeVersion: 2,
        keys: [1, 2].map((version) => ({ version, key: new Uint8Array(32).fill(version + 1) })),
        ignoredMaxBytes: 0,
        destroyedVersions: [],
        endSignal: SIGNAL,
      }),
    );
    const rekeying = ctl.rekey();
    rekeying.catch(() => {});
    await vi.waitFor(() => expect(asked).toBe(1));
    await writeFile(join(ws, 'typed.txt'), 'typed');
    const flushing = Promise.all([ctl.flush(), ctl.flush()]);
    release();
    await expect(rekeying).rejects.toThrow(LongJobInterruptedError);
    expect(await flushing).toEqual([{ left: 0 }, { left: 0 }]);
    expect(existsSync(ws)).toBe(true);
    const again = await ctl.rekey();
    expect(again).toMatchObject({ version: 2, failed: 0, skipped: 0 });
    expect(again.rewritten).toBeGreaterThan(0);
    // With a.txt and typed.txt.
    expect(again.current + again.rewritten).toBe(REPO_BATCH_OPS + 8);
    await ctl.stop();
  });
});

test('the lock interrupts a running rekey and zeroes the keys', async () => {
  let now = 0;
  const { state, setup } = interruptible('rekeyRepo');
  const { ctl, engines, rings, shown } = await fakeController({ now: () => now, setup });
  await ctl.start(startArgs());
  const rekeying = ctl.rekey();
  rekeying.catch(() => {});
  await vi.waitFor(() => expect(state.started).toBe(true));

  now += PING_DEADLINE_MS;
  expect((await ctl.ping()).engineStopped).toBe(true);
  await expect(rekeying).rejects.toThrow(LongJobInterruptedError);
  await vi.waitFor(() => expect(shown).toContain(LOCKED_MESSAGE));
  expect(engines[0].interruptLong).toHaveBeenCalledTimes(1);
  expect(engines[0].dispose).toHaveBeenCalledTimes(1);
  expect(isZero(rings[0].nameKey)).toBe(true);
  expect(isZero(rings[0].get(1)!)).toBe(true);
});

test('rekey and importCode are refused until the start has completed, and after a failed start', async () => {
  const { ctl, engines, rings, createEngine } = await fakeController();
  let releaseLoad!: () => void;
  createEngine.mockImplementationOnce((o: SyncEngineOptions) => {
    rings.push(o.keys);
    const engine = fakeEngine([], '1');
    engine.initialLoad.mockImplementation(() => new Promise((resolve) => (releaseLoad = () => resolve({ files: 0 }))));
    engines.push(engine);
    return engine;
  });

  const starting = ctl.start(startArgs());
  await vi.waitFor(() => expect(releaseLoad).toBeDefined());
  expect(ctl.active).toBe(true);
  await expect(ctl.rekey()).rejects.toThrow('no editing session');
  expect(await ctl.importCode()).toEqual({ ok: false, reason: 'no-session' });
  expect(engines[0].rekeyRepo).not.toHaveBeenCalled();
  expect(engines[0].importFrom).not.toHaveBeenCalled();

  releaseLoad();
  await starting;
  await expect(ctl.rekey()).resolves.toEqual(REKEY_RESULT);
  expect((await ctl.importCode()).ok).toBe(true);

  createEngine.mockImplementationOnce((o: SyncEngineOptions) => {
    rings.push(o.keys);
    const engine = fakeEngine([], '2');
    engine.fullRescan.mockRejectedValue(new Error('rescan failed'));
    engines.push(engine);
    return engine;
  });
  await expect(ctl.start(startArgs(3))).rejects.toThrow('rescan failed');
  await expect(ctl.rekey()).rejects.toThrow('no editing session');
  expect(await ctl.importCode()).toEqual({ ok: false, reason: 'no-session' });
  expect(engines[1].rekeyRepo).not.toHaveBeenCalled();
  expect(engines[1].importFrom).not.toHaveBeenCalled();
});

test('importCode: counts and issues on success, a reason for each failure, no session or source', async () => {
  let now = 0;
  const { ctl, engines, rings, createEngine, importRoot } = await fakeController({ now: () => now });
  expect(await ctl.importCode()).toEqual({ ok: false, reason: 'no-session' });

  createEngine.mockImplementationOnce((o: SyncEngineOptions) => {
    rings.push(o.keys);
    const engine = fakeEngine([], '1');
    engine.importFrom.mockImplementation(async () => {
      o.onIssue({ code: 'IO_ERROR', plainRel: 'secret/a.go' });
      return { files: 3, bytes: 42, ignored: 2, skipped: 1, plainRel: 'secret/a.go' } as ImportResult;
    });
    engines.push(engine);
    return engine;
  });
  await ctl.start(startArgs());
  const engine = engines[0];
  const ok = await ctl.importCode();
  expect(ok).toEqual({ ok: true, files: 3, bytes: 42, ignored: 2, skipped: 1, issues: 1 });
  expect(JSON.stringify(ok)).not.toContain('secret');
  expect(engine.importFrom).toHaveBeenCalledWith(importRoot);

  engine.importFrom.mockRejectedValueOnce(new ImportTargetNotEmptyError());
  expect(await ctl.importCode()).toEqual({ ok: false, reason: 'not-empty' });
  engine.importFrom.mockRejectedValueOnce(new ImportTooLargeError());
  expect(await ctl.importCode()).toEqual({ ok: false, reason: 'too-large' });
  engine.importFrom.mockRejectedValueOnce(new Error('EIO /import/secret'));
  expect(await ctl.importCode()).toEqual({ ok: false, reason: 'failed' });

  now += PING_DEADLINE_MS;
  await ctl.ping();
  expect(ctl.locked).toBe(true);
  expect(await ctl.importCode()).toEqual({ ok: false, reason: 'no-session' });
  expect(engine.importFrom).toHaveBeenCalledTimes(4);
});

test('importCode without the import folder answers no-source and does not call the engine', async () => {
  const { ctl, engines } = await fakeController({ rootExists: (p) => !p.endsWith('import') });
  await ctl.start(startArgs());
  expect(await ctl.importCode()).toEqual({ ok: false, reason: 'no-source' });
  expect(engines[0].importFrom).not.toHaveBeenCalled();
  await ctl.stop();
});

test('importCode runs outside the serial chain: stop does not wait for it, and it has failed', async () => {
  const { state, setup } = interruptible('importFrom');
  const { ctl, engines, rings } = await fakeController({ setup });
  await ctl.start(startArgs());
  const importing = ctl.importCode();
  await vi.waitFor(() => expect(state.started).toBe(true));

  await ctl.stop();
  expect(await importing).toEqual({ ok: false, reason: 'failed' });
  expect(engines[0].interruptLong).toHaveBeenCalledTimes(1);
  expect(isZero(rings[0].get(1)!)).toBe(true);
});

// ---- git model -----------------------------------------------------------------------------

/** Fake name encryption for the git state: each segment as 'e' + hex. */
const gitEnc = (plainRel: string) =>
  plainRel
    .split('/')
    .map((segment) => `e${Buffer.from(segment, 'utf8').toString('hex')}`)
    .join('/');
const gitDec = (repoRel: string): string | undefined =>
  repoRel.split('/').every((part) => /^e(?:[0-9a-f]{2})+$/.test(part))
    ? repoRel
        .split('/')
        .map((part) => Buffer.from(part.slice(1), 'hex').toString('utf8'))
        .join('/')
    : undefined;

const HEAD_ID = 'ab'.repeat(20);
const gitState = (seq: number) => ({
  seq,
  available: true,
  operation: 'none',
  conflictStyle: 'merge',
  truncated: false,
  entries: [{ kind: 'changed', path: gitEnc('secret/a.txt'), head: HEAD_ID, headMode: '100644', index: HEAD_ID, indexMode: '100644', unstaged: 'modified' }],
});
const NO_GIT_SUMMARY = { seq: 0, available: false, conflicts: 0, changes: 0, untracked: 0, renamed: 0, unreadable: 0, quickDiffServed: 0, pairNotices: 0, staged: 0 };

function fakeGitHost(): GitHost {
  return {
    readObjects: vi.fn(async (ids: string[]) => ({
      ok: true as const,
      objects: ids.map((id) => ({ id, data: Buffer.from('cipher').toString('base64') })),
    })),
    markResolved: vi.fn(async (paths: string[]) => ({ ok: true as const, resolved: paths.length, failed: 0, refused: 0 })),
    readWorkspaceFile: vi.fn(async () => undefined),
    statWorkspaceFile: vi.fn(async () => undefined),
    stage: vi.fn(async () => ({ ok: false as const, reason: 'failed' as const })),
    unstage: vi.fn(async () => ({ ok: false as const, reason: 'failed' as const })),
    commit: vi.fn(async () => ({ ok: false as const, reason: 'failed' as const })),
  };
}

/** Engines that decrypt the fake names and open every object as `read` says. */
const gitEngine =
  (read: GitObjectRead = { kind: 'ok', plaintext: Buffer.from('head text'), version: 1 }) =>
  (engine: ReturnType<typeof fakeEngine>) => {
    engine.decryptRepoPath.mockImplementation(gitDec);
    engine.readGitObject.mockImplementation(() => read);
  };

test('WS.gitState without a session is ignored', async () => {
  const { ctl } = await fakeController({ setup: gitEngine(), git: fakeGitHost() });
  expect(ctl.gitState(gitState(1))).toBe(false);
  expect(ctl.git).toBeUndefined();
  expect(ctl.gitSummary()).toEqual(NO_GIT_SUMMARY);

  await ctl.start(startArgs());
  expect(ctl.gitState(gitState(1))).toBe(true);
  expect(ctl.gitSummary()).toEqual({ ...NO_GIT_SUMMARY, seq: 1, available: true, changes: 1 });
  expect(onlyNumbers({ ...ctl.gitSummary(), available: 0 })).toBe(true);

  await ctl.stop();
  expect(ctl.gitState(gitState(2))).toBe(false);
  expect(ctl.git).toBeUndefined();
  expect(ctl.gitSummary()).toEqual(NO_GIT_SUMMARY);
});

test('stop clears the git model', async () => {
  const seen: unknown[] = [];
  const host = fakeGitHost();
  const { ctl } = await fakeController({ setup: gitEngine(), git: host, onGitChange: () => seen.push(ctl.git) });
  await ctl.start(startArgs());
  expect(ctl.gitState(gitState(1))).toBe(true);
  const model = ctl.git!;
  expect(seen).toEqual([model]);
  expect(await model.object(HEAD_ID, 'secret/a.txt')).toEqual({ kind: 'text', text: 'head text' });
  model.noteQuickDiff();

  await ctl.stop();
  expect(ctl.git).toBeUndefined();
  expect(model.items()).toEqual([]);
  expect(model.summary()).toEqual(NO_GIT_SUMMARY);
  // The last notice comes once the controller has let go of the model.
  expect(seen.at(-1)).toBeUndefined();

  // The next session has a model of its own, empty until its first state.
  await ctl.start(startArgs(3));
  expect(ctl.git).toBeDefined();
  expect(ctl.git).not.toBe(model);
  expect(ctl.git!.items()).toEqual([]);
  expect(ctl.gitState(gitState(1))).toBe(true);
  await ctl.stop();
});

test('the writer lives with its session: after stop its handle writes nothing and the next session has its own', async () => {
  const host = fakeGitHost();
  const { ctl } = await fakeController({ setup: gitEngine(), git: host });
  expect(ctl.writer).toBeUndefined();
  await ctl.start(startArgs());
  expect(ctl.gitState(gitState(1))).toBe(true);
  const writer = ctl.writer!;
  expect(writer).toBeDefined();

  await ctl.stop();
  expect(ctl.writer).toBeUndefined();
  expect(await writer.commit('m')).toEqual({ result: 'no-session' });
  expect(await writer.stage([{ plainRel: 'secret/a.txt', group: 'changes' }], async () => true)).toEqual({ error: 'no-session' });
  expect(await writer.unstage([{ plainRel: 'secret/a.txt', group: 'staged' }])).toEqual({ error: 'no-session' });
  expect(host.stage).not.toHaveBeenCalled();
  expect(host.unstage).not.toHaveBeenCalled();
  expect(host.commit).not.toHaveBeenCalled();

  // A new session's model is not the old writer's.
  await ctl.start(startArgs(3));
  expect(ctl.gitState(gitState(1))).toBe(true);
  expect(ctl.writer).toBeDefined();
  expect(ctl.writer).not.toBe(writer);
  expect(await writer.commit('m')).toEqual({ result: 'no-session' });
  expect(host.commit).not.toHaveBeenCalled();
  await ctl.stop();
});

test('stop does not wait for a host git command that never answers', async () => {
  const never = () => new Promise<never>(() => {});
  const conflicted = {
    ...gitState(1),
    entries: [...gitState(1).entries, { kind: 'unmerged', path: gitEnc('secret/c.txt'), code: 'UU', base: HEAD_ID, ours: HEAD_ID, theirs: HEAD_ID }],
  };
  const calls: Array<[keyof GitHost, (ctl: WorkspaceController) => Promise<unknown>]> = [
    ['stage', (ctl) => ctl.writer!.stage([{ plainRel: 'secret/a.txt', group: 'changes' }], async () => true)],
    ['markResolved', (ctl) => ctl.git!.resolve(['secret/c.txt'])],
    ['readObjects', (ctl) => ctl.git!.object(HEAD_ID, 'secret/a.txt')],
  ];
  for (const [name, call] of calls) {
    const host = fakeGitHost();
    vi.mocked(host[name]).mockImplementation(never);
    const { ctl, engines } = await fakeController({
      setup: (engine) => {
        gitEngine()(engine);
        engine.settlePath.mockImplementation(async () => 'file');
      },
      git: host,
    });
    await ctl.start(startArgs());
    expect(ctl.gitState(conflicted)).toBe(true);
    let settled = false;
    void call(ctl).finally(() => (settled = true));
    await vi.waitFor(() => expect(host[name]).toHaveBeenCalled());
    const ended = await Promise.race([ctl.stop().then(() => 'stopped'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 2_000))]);
    expect(ended, name).toBe('stopped');
    expect(settled).toBe(false);
    expect(engines.at(-1)!.dispose).toHaveBeenCalled();
    expect(ctl.active).toBe(false);
  }
});

test('stop clears the feature cache after both models', async () => {
  const host = fakeGitHost();
  const newText = Buffer.from('head text');
  vi.mocked(host.statWorkspaceFile).mockImplementation(async () => ({ size: newText.length, mtimeMs: 1 }));
  vi.mocked(host.readWorkspaceFile).mockImplementation(async () => newText);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  vi.mocked(host.readObjects).mockImplementationOnce(async (ids: string[]) => {
    await gate;
    return { ok: true as const, objects: ids.map((id) => ({ id, data: Buffer.from('cipher').toString('base64') })) };
  });
  const { ctl } = await fakeController({ setup: gitEngine(), git: host });
  await ctl.start(startArgs());
  const features = ctl.features!;
  expect(features).toBeDefined();
  const renamed = {
    ...gitState(1),
    entries: [
      { kind: 'changed', path: gitEnc('secret/a.txt'), head: HEAD_ID, headMode: '100644', index: HEAD_ID, indexMode: '100644', unstaged: 'deleted' },
      { kind: 'untracked', path: gitEnc('secret/new.txt') },
    ],
  };
  expect(ctl.gitState(renamed)).toBe(true);
  // The pairing is in flight: the workspace side is read, the deleted blob waits for the host.
  await vi.waitFor(() => expect(features.stats().entries).toBe(1));
  expect(host.readObjects).toHaveBeenCalledTimes(1);
  const model = ctl.git!;

  await ctl.stop();
  expect(ctl.features).toBeUndefined();
  expect(features.stats()).toEqual({ entries: 0, bytes: 0 });
  // The host's late answer puts nothing back.
  release();
  await model.settled();
  expect(features.stats()).toEqual({ entries: 0, bytes: 0 });
});

test('the history model follows the session', async () => {
  const seen: unknown[] = [];
  const { ctl } = await fakeController({ setup: gitEngine(), onHistoryChange: () => seen.push(ctl.history) });
  expect(ctl.history).toBeUndefined();
  await ctl.start(startArgs());
  const model = ctl.history!;
  expect(model).toBeDefined();
  // Without a history host every read fails, and nothing throws.
  expect(await model.refs()).toEqual({ error: 'failed' });
  const keysChanged = vi.spyOn(model, 'keysChanged');
  await ctl.addKeys(encodeAddKeysArgs({ keys: [], unavailable: [3], destroyed: [3] }));
  expect(keysChanged).toHaveBeenCalledWith([3]);

  const generation = model.generation();
  await ctl.stop();
  expect(ctl.history).toBeUndefined();
  expect(model.generation()).toBe(generation + 1);
  // The last notice comes once the controller has let go of the model.
  expect(seen.at(-1)).toBeUndefined();

  await ctl.start(startArgs(3));
  expect(ctl.history).toBeDefined();
  expect(ctl.history).not.toBe(model);
  await ctl.stop();
});

test('addKeys passes destroyed versions to the git model', async () => {
  const { ctl, engines } = await fakeController({ setup: gitEngine(), git: fakeGitHost() });
  await ctl.start(startArgs());
  const keysChanged = vi.spyOn(ctl.git!, 'keysChanged');
  await ctl.addKeys(
    encodeAddKeysArgs({ keys: [{ version: 2, key: new Uint8Array(32).fill(7) }], unavailable: [3, 4], destroyed: [3] }),
  );
  expect(keysChanged).toHaveBeenCalledTimes(1);
  expect(keysChanged).toHaveBeenCalledWith([3]);
  // Only after the engine holds the new keys and knows the unavailable versions.
  const order = keysChanged.mock.invocationCallOrder[0];
  expect(order).toBeGreaterThan(engines[0].addKey.mock.invocationCallOrder[0]);
  expect(order).toBeGreaterThan(Math.max(...engines[0].markUnavailable.mock.invocationCallOrder));

  await ctl.addKeys(encodeAddKeysArgs({ keys: [] }));
  expect(keysChanged).toHaveBeenLastCalledWith([]);
  await ctl.stop();
});

test('the git model starts with the destroyed versions of WS.start', async () => {
  const { ctl } = await fakeController({ setup: gitEngine({ kind: 'unavailable', version: 3 }), git: fakeGitHost() });
  await ctl.start(startArgs(1, PROJECT, DEFAULT_IGNORED_MAX_BYTES, [3]));
  ctl.gitState(gitState(1));
  expect(await ctl.git!.object(HEAD_ID, 'secret/a.txt')).toEqual({ kind: 'unreadable', reason: 'destroyed' });
  await ctl.stop();

  // Without it, the same version reads as a key the server did not give.
  await ctl.start(startArgs(2));
  ctl.gitState(gitState(1));
  expect(await ctl.git!.object(HEAD_ID, 'secret/a.txt')).toEqual({ kind: 'unreadable', reason: 'no-key' });
  await ctl.stop();
});

test('versions destroyed at start are marked unavailable first, so no git object waits for or asks for them', async () => {
  // Like SyncEngine: a version it has not been told about is a missing key it then asks the server for.
  const wanted = new Set<number>();
  const { ctl, engines } = await fakeController({
    git: fakeGitHost(),
    setup: (engine) => {
      const unavailable = new Set<number>();
      engine.decryptRepoPath.mockImplementation(gitDec);
      engine.markUnavailable.mockImplementation(async (version: number) => {
        unavailable.add(version);
        wanted.delete(version);
      });
      engine.readGitObject.mockImplementation((): GitObjectRead => {
        if (unavailable.has(3)) return { kind: 'unavailable', version: 3 };
        wanted.add(3);
        return { kind: 'missing-key', version: 3 };
      });
      engine.pendingVersions.mockImplementation(() => [...wanted]);
    },
  });
  await ctl.start(startArgs(1, PROJECT, DEFAULT_IGNORED_MAX_BYTES, [3]));
  const engine = engines[0];
  expect(engine.markUnavailable).toHaveBeenCalledWith(3);
  // Before the initial load, so no file of that version waits for its key either.
  expect(engine.markUnavailable.mock.invocationCallOrder[0]).toBeLessThan(engine.initialLoad.mock.invocationCallOrder[0]);

  expect(ctl.gitState(gitState(1))).toBe(true);
  expect(await ctl.git!.object(HEAD_ID, 'secret/a.txt')).toEqual({ kind: 'unreadable', reason: 'destroyed' });
  expect(wanted.size).toBe(0);
  expect((await ctl.ping()).pendingVersions).toEqual([]);
  await ctl.stop();
});

test('real engine: a version destroyed at start is unavailable from the initial load on, for files and git objects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sbuild-ctl-destroyed-'));
  temps.push(root);
  const repo = join(root, 'repo');
  for (const dir of [join(repo, '.git'), join(root, 'ws1'), join(root, 'ws2'), join(root, 'ws3')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(root, 'ws1', 'a.txt'), 'old text');
  const blob: { data?: Buffer } = {};
  const shown: string[] = [];
  const host: GitHost = {
    readObjects: async (ids) => ({ ok: true, objects: ids.map((id) => ({ id, data: blob.data!.toString('base64') })) }),
    markResolved: async () => ({ ok: false, reason: 'failed' }),
    readWorkspaceFile: async () => undefined,
    statWorkspaceFile: async () => undefined,
    stage: async () => ({ ok: false, reason: 'failed' }),
    unstage: async () => ({ ok: false, reason: 'failed' }),
    commit: async () => ({ ok: false, reason: 'failed' }),
  };
  const controller = (ws: string) =>
    new WorkspaceController({
      createEngine: (o) => new SyncEngine({ ...o, retryDelaysMs: [] }),
      watchWorkspace: () => ({ dispose: () => {} }),
      showWarning: (message) => shown.push(message),
      showInfo: () => {},
      editorDrafts: () => [],
      aliveFile: join(root, 'alive'),
      repoRoot: repo,
      workspaceRoot: ws,
      rootExists: (path) => path === OUTBOX_ROOT,
      createRepoWriter: () => directRepoWriter(nodeFs, repo),
      git: host,
    });
  const v2Start = (destroyedVersions: number[]) =>
    encodeStartArgs({
      projectId: PROJECT,
      nameKey: new Uint8Array(32).fill(1),
      activeVersion: 2,
      keys: [{ version: 2, key: new Uint8Array(32).fill(3) }],
      ignoredMaxBytes: 0,
      destroyedVersions,
      endSignal: SIGNAL,
    });

  // Version 1 writes a.txt into the repo; its ciphertext stands in for the HEAD blob.
  const first = controller(join(root, 'ws1'));
  await first.start(startArgs(1, PROJECT, 0));
  await first.stop();
  const names = (await readdir(repo)).filter((name) => name !== '.git');
  expect(names).toHaveLength(1);
  blob.data = await readFile(join(repo, names[0]));

  // Without destroyedVersions, version 1 is a key to ask the server for.
  const asking = controller(join(root, 'ws2'));
  expect((await asking.start(v2Start([]))).pendingVersions).toEqual([1]);
  await asking.stop();

  // Destroyed at start: nothing waits for it, the file is reported unavailable, and the git object reads as destroyed.
  shown.length = 0;
  const told = controller(join(root, 'ws3'));
  expect((await told.start(v2Start([1]))).pendingVersions).toEqual([]);
  expect(shown.some((message) => message.includes('키 버전을 주지 않아'))).toBe(true);
  told.gitState({
    seq: 1,
    available: true,
    operation: 'none',
    conflictStyle: 'merge',
    truncated: false,
    entries: [{ kind: 'changed', path: names[0], head: HEAD_ID, headMode: '100644', index: HEAD_ID, indexMode: '100644', unstaged: 'modified' }],
  });
  expect(told.git!.items().map((item) => item.plainRel)).toEqual(['a.txt']);
  expect(await told.git!.object(HEAD_ID, 'a.txt')).toEqual({ kind: 'unreadable', reason: 'destroyed' });
  expect((await told.ping()).pendingVersions).toEqual([]);
  await told.stop();
  // The repo file is left as it was.
  expect((await readFile(join(repo, names[0]))).equals(blob.data)).toBe(true);
});
