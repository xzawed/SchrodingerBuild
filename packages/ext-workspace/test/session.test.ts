import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { PING_DEADLINE_MS } from '@sbuild/ext-protocol';
import {
  IssueReporter,
  PingDeadline,
  Session,
  WorkspaceController,
  autoSaveProblems,
  cleanRepoRels,
  toBuffer,
  touchAlive,
  workspaceRel,
} from '../src/session.js';

const temps: string[] = [];

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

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
  const result = await ctl.start({ projectId: 'p', nameKey, activeVersion: 1, keys: [{ version: 1, key: dek }] });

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
  await ctl.addKeys({ keys: [{ version: 2, key: dek2 }], unavailable: [5], activeVersion: 2 });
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
  await expect(ctl.addKeys({ keys: [{ version: 3, key: late }] })).rejects.toThrow();
  expect(late.every((b) => b === 0)).toBe(true);

  const badName = new Uint8Array(16).fill(5);
  const badDek = new Uint8Array(32).fill(6);
  await expect(
    ctl.start({ projectId: 'p', nameKey: badName, activeVersion: 1, keys: [{ version: 1, key: badDek }] }),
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
  await ctl.start({
    projectId: 'p',
    nameKey: new Uint8Array(32).fill(1),
    activeVersion: 1,
    keys: [{ version: 1, key: new Uint8Array(32).fill(2) }],
  });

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
  await expect(
    ctl.start({
      projectId: 'p',
      nameKey: new Uint8Array(32).fill(1),
      activeVersion: 1,
      keys: [{ version: 1, key: new Uint8Array(32).fill(2) }],
    }),
  ).rejects.toThrow('locked');
});

test('workspaceRel and cleanRepoRels keep paths inside their roots', () => {
  expect(workspaceRel('/workspace')).toBe('');
  expect(workspaceRel('/workspace/a/b.go')).toBe('a/b.go');
  expect(workspaceRel('/workspace/../etc/passwd')).toBeUndefined();
  expect(workspaceRel('/workspacex/a')).toBeUndefined();
  expect(cleanRepoRels({ repoRels: ['a\\b', './c/', '.', 'x//y', 3] })).toEqual(['a/b', 'c', '']);
  expect(cleanRepoRels(undefined)).toEqual([]);
});
