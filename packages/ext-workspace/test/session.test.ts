import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { zeroize } from '@sbuild/crypto';
import { PING_DEADLINE_MS, encodeAddKeysArgs, encodeStartArgs, type StartMeta } from '@sbuild/ext-protocol';
import type { KeyRing, SyncEngineOptions } from '@sbuild/sync';
import {
  DEADLINE_CHECK_MS,
  IssueReporter,
  LOCKED_MESSAGE,
  PingDeadline,
  RESCAN_INTERVAL_MS,
  Session,
  WorkspaceController,
  autoSaveProblems,
  cleanRepoRels,
  discardKeys,
  isSbuildContainer,
  parseProjectId,
  takeAddKeysArgs,
  takeStartArgs,
  toBuffer,
  touchAlive,
  workspaceRel,
} from '../src/session.js';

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

function fakeEngine(log: string[] = [], name = 'e') {
  return {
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
    markUnavailable: vi.fn(async () => {}),
    setActive: vi.fn(),
    pendingVersions: vi.fn((): number[] => []),
    stopped: vi.fn(() => false),
    idle: vi.fn(async () => {}),
    dispose: vi.fn(async () => {
      log.push(`dispose:${name}`);
    }),
  };
}

/** `[meta, nameKey, keys]` with nameKey filled with `fill` and the version 1 key with `fill + 1`. */
function startArgs(fill = 1, projectId = PROJECT): [StartMeta, Uint8Array, Uint8Array[]] {
  const [meta, nameKey, keys] = encodeStartArgs({
    projectId,
    nameKey: new Uint8Array(32).fill(fill),
    activeVersion: 1,
    keys: [{ version: 1, key: new Uint8Array(32).fill(fill + 1) }],
  });
  return [meta, nameKey as Uint8Array, keys as Uint8Array[]];
}

/** A controller over fake engines that records every KeyRing it was given. */
async function fakeController(opts: { now?: () => number; log?: string[] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-fake-'));
  temps.push(dir);
  const log = opts.log ?? [];
  const engines: Array<ReturnType<typeof fakeEngine>> = [];
  const rings: KeyRing[] = [];
  const shown: string[] = [];
  const createEngine = vi.fn((o: SyncEngineOptions) => {
    rings.push(o.keys);
    const engine = fakeEngine(log, String(engines.length + 1));
    engines.push(engine);
    return engine;
  });
  const ctl = new WorkspaceController({
    createEngine,
    watchWorkspace: () => ({ dispose: () => log.push('watcher') }),
    showWarning: (message) => shown.push(message),
    aliveFile: join(dir, 'alive'),
    now: opts.now,
  });
  return { ctl, engines, rings, shown, log, createEngine, alive: join(dir, 'alive') };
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

  reporter.report({ code: 'CONFLICT', plainRel: 'src/main.go' });
  reporter.report({ code: 'CONFLICT', plainRel: 'src/main.go' });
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

test('stop waits for the engine before zeroing keys', async () => {
  const order: string[] = [];
  let releaseDispose!: () => void;
  const engine = {
    fullRescan: vi.fn(async () => {
      order.push('rescan');
    }),
    stopped: () => false,
    idle: vi.fn(async () => {
      order.push('idle');
    }),
    dispose: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push('dispose');
          releaseDispose = () => {
            order.push('disposed');
            resolve();
          };
        }),
    ),
  };
  const keys = { dispose: vi.fn(() => order.push('keys')) };
  const watcher = { dispose: vi.fn(() => order.push('watcher')) };
  const session = new Session(engine, keys, new IssueReporter(() => {}), [watcher]);

  const stopping = session.stop();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(engine.dispose).toHaveBeenCalled();
  expect(keys.dispose).not.toHaveBeenCalled();

  releaseDispose();
  await stopping;
  expect(keys.dispose).toHaveBeenCalledTimes(1);
  expect(watcher.dispose).toHaveBeenCalledTimes(1);
  expect(order.indexOf('idle')).toBeLessThan(order.indexOf('dispose'));
  expect(order.indexOf('disposed')).toBeLessThan(order.indexOf('keys'));

  // An engine that never goes idle still gets disposed after the idle timeout.
  const stuck = {
    fullRescan: async () => {},
    stopped: () => false,
    idle: () => new Promise<void>(() => {}),
    dispose: vi.fn(async () => {}),
  };
  const stuckKeys = { dispose: vi.fn() };
  await new Session(stuck, stuckKeys, new IssueReporter(() => {}), [], 30).stop();
  expect(stuck.dispose).toHaveBeenCalled();
  expect(stuckKeys.dispose).toHaveBeenCalled();

  // A rescan that never finishes shares the same deadline: no idle wait after it, dispose and zeroing still happen.
  const stuckRescan = {
    fullRescan: vi.fn(() => new Promise<void>(() => {})),
    stopped: () => false,
    idle: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  };
  const stuckRescanKeys = { dispose: vi.fn() };
  const started = performance.now();
  await new Session(stuckRescan, stuckRescanKeys, new IssueReporter(() => {}), [], 50).stop();
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(stuckRescan.fullRescan).toHaveBeenCalled();
  expect(stuckRescan.idle).not.toHaveBeenCalled();
  expect(stuckRescan.dispose).toHaveBeenCalled();
  expect(stuckRescanKeys.dispose).toHaveBeenCalled();
});

test('stop runs a full rescan before waiting for idle and disposing', async () => {
  const order: string[] = [];
  const fake = (opts: { stopped?: boolean; rescanFails?: boolean } = {}) => ({
    fullRescan: vi.fn(async () => {
      order.push('rescan');
      if (opts.rescanFails) throw new Error('rescan failed');
    }),
    stopped: () => opts.stopped ?? false,
    idle: vi.fn(async () => {
      order.push('idle');
    }),
    dispose: vi.fn(async () => {
      order.push('dispose');
    }),
  });
  const keys = { dispose: vi.fn(() => order.push('keys')) };
  const watcher = { dispose: vi.fn(() => order.push('watcher')) };

  await new Session(fake(), keys, new IssueReporter(() => {}), [watcher]).stop();
  expect(order).toEqual(['rescan', 'idle', 'dispose', 'keys', 'watcher']);

  // An already stopped engine is not rescanned.
  order.length = 0;
  const stopped = fake({ stopped: true });
  await new Session(stopped, keys, new IssueReporter(() => {}), []).stop();
  expect(stopped.fullRescan).not.toHaveBeenCalled();
  expect(order).toEqual(['idle', 'dispose', 'keys']);

  // A failing rescan does not prevent dispose and zeroing.
  order.length = 0;
  await new Session(fake({ rescanFails: true }), keys, new IssueReporter(() => {}), []).stop();
  expect(order).toEqual(['rescan', 'idle', 'dispose', 'keys']);
});

test('controller zeroes incoming keys, counts issues only, and zeroes the ring at stop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-ctl-'));
  temps.push(dir);
  const shown: string[] = [];
  let ring: { get(version: number): Buffer | undefined; nameKey: Buffer } | undefined;
  let report: ((issue: { code: 'CONFLICT'; plainRel: string }) => void) | undefined;
  const engine = {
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
    aliveFile: join(dir, 'alive'),
  });

  const nameKey = new Uint8Array(32).fill(1);
  const dek = new ArrayBuffer(32);
  new Uint8Array(dek).fill(2);
  const result = await ctl.start(encodeStartArgs({ projectId: PROJECT, nameKey, activeVersion: 1, keys: [{ version: 1, key: dek }] }));

  expect(result).toEqual({ files: 3, pendingVersions: [2], issues: 1 });
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(shown[0]).toContain('secret/plan.txt');
  expect(nameKey.every((b) => b === 0)).toBe(true);
  expect(new Uint8Array(dek).every((b) => b === 0)).toBe(true);
  expect(ring!.get(1)!.equals(Buffer.alloc(32, 2))).toBe(true);
  expect(engine.fullRescan).toHaveBeenCalledTimes(1);

  const ping = await ctl.ping();
  expect(ping).toEqual({ pendingVersions: [2], issues: 1, engineStopped: false });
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
    ctl.start(encodeStartArgs({ projectId: PROJECT, nameKey: badName, activeVersion: 1, keys: [{ version: 1, key: badDek }] })),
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
      };
    },
    watchWorkspace: () => ({ dispose: () => {} }),
    showWarning: (message) => shown.push(message),
    aliveFile: alive,
    now: () => now,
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
  expect(isZero(late[2][0])).toBe(true);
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
  expect(engine.fullRescan).toHaveBeenCalledTimes(3); // the final rescan inside stop
  expect(vi.getTimerCount()).toBe(0);

  now += 10 * PING_DEADLINE_MS;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(engine.fullRescan).toHaveBeenCalledTimes(3);
  expect(ctl.locked).toBe(false);
  expect(shown).not.toContain(LOCKED_MESSAGE);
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
  await expect(ctl.ping()).resolves.toEqual({ pendingVersions: [], issues: 0, engineStopped: false });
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
  expect(isZero(args[2][0])).toBe(true);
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
  const [meta, nameKey, keys] = startArgs(5);
  const extra = new ArrayBuffer(32);
  new Uint8Array(extra).fill(9);
  const nested = new Uint8Array(32).fill(8);
  const stray = new Uint8Array(32).fill(7);
  discardKeys([meta, nameKey, [...keys, extra, [nested]], stray]);
  expect(isZero(nameKey)).toBe(true);
  expect(isZero(keys[0])).toBe(true);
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
    { name: 'object element', versions: [1, 2], keys: [key(1), { version: 2, key: key(2) }], error: /list of key bytes/ },
    { name: 'nested array', versions: [1, 2], keys: [key(1), [key(2)]], error: /list of key bytes/ },
  ];
  for (const c of cases) {
    const nameKey = key(9);
    expect(() => takeStartArgs([meta(c.versions), nameKey, c.keys]), c.name).toThrow(c.error);
    expect(isZero(nameKey), c.name).toBe(true);
    for (const k of c.keys.flat()) if (k instanceof Uint8Array) expect(isZero(k), c.name).toBe(true);

    const addKeys = c.keys.map((k) => (k instanceof Uint8Array ? new Uint8Array(k.length).fill(3) : k));
    expect(() => takeAddKeysArgs([{ versions: c.versions }, addKeys]), c.name).toThrow(c.error);
    for (const k of addKeys) if (k instanceof Uint8Array) expect(isZero(k), c.name).toBe(true);
  }

  // A key list that is not an array, a missing activeVersion key, and extra trailing arguments.
  const lone = key(4);
  expect(() => takeAddKeysArgs([{ versions: [1] }, lone])).toThrow(/list of key bytes/);
  expect(isZero(lone)).toBe(true);
  const [m, n, k] = startArgs(5);
  expect(() => takeStartArgs([{ ...m, activeVersion: 2 }, n, k])).toThrow(/include activeVersion/);
  expect(isZero(n) && isZero(k[0])).toBe(true);
  const [m2, n2, k2] = startArgs(6);
  const trailing = key(6);
  const taken = takeStartArgs([m2, n2, k2, trailing]);
  expect(isZero(trailing)).toBe(true);
  expect(taken.keys.map((x) => x.version)).toEqual([1]);
  expect(taken.nameKey.equals(Buffer.alloc(32, 6))).toBe(true);
  zeroize(taken.nameKey);
  for (const x of taken.keys) zeroize(x.key);
});

test('workspaceRel and cleanRepoRels keep paths inside their roots', () => {
  expect(workspaceRel('/workspace')).toBe('');
  expect(workspaceRel('/workspace/a/b.go')).toBe('a/b.go');
  expect(workspaceRel('/workspace/../etc/passwd')).toBeUndefined();
  expect(workspaceRel('/workspacex/a')).toBeUndefined();
  expect(cleanRepoRels({ repoRels: ['a\\b', './c/', '.', 'x//y', 3] })).toEqual(['a/b', 'c', '']);
  expect(cleanRepoRels(undefined)).toEqual([]);
});
