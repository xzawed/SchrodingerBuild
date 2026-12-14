import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { scanClone, type CloneScan } from '../src/clone-check.js';
import {
  SESSION_SCAN_INTERVAL_MS,
  SESSION_SCAN_TIMEOUT_MS,
  SessionScan,
  sessionScanNotice,
  type SessionScanDeps,
} from '../src/session-scan.js';

// W8 (roadmap 8.1): while a session is open, the clone is scanned on an interval with the end check's scanner and
// baseline, and new foreign entries are reported by count only.

const dirs: string[] = [];
beforeEach(() => {
  // Only the interval is fake: scanClone's deadline reads Date.now, and a fake Date would make a real walk time out.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A clone holding one ciphertext-looking file, and a scanner that exposes the walk in flight. */
async function realClone() {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-session-scan-'));
  dirs.push(dir);
  await writeFile(join(dir, 'a'.repeat(28)), 'ciphertext');
  let inflight: Promise<CloneScan> | undefined;
  const scan = vi.fn(() => (inflight = scanClone(dir, { deadlineMs: SESSION_SCAN_TIMEOUT_MS })));
  const baseline = await scanClone(dir, { deadlineMs: SESSION_SCAN_TIMEOUT_MS });
  if (baseline.kind !== 'ok') throw new Error('baseline scan did not complete');
  /** One interval, then the walk it started and what follows it. */
  const tick = async () => {
    inflight = undefined;
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
    if (inflight !== undefined) await inflight;
    await settle();
  };
  return { dir, scan, baseline: baseline.foreign, tick };
}

/** A scanner whose results the test hands out one by one. */
function manualScan() {
  const pending: Array<(r: CloneScan | Error) => void> = [];
  const scan = vi.fn(
    () =>
      new Promise<CloneScan>((resolve, reject) => {
        pending.push((r) => (r instanceof Error ? reject(r) : resolve(r)));
      }),
  );
  const answer = async (r: CloneScan | Error) => {
    const next = pending.shift();
    if (next === undefined) throw new Error('no scan is waiting');
    next(r);
    await settle();
  };
  return { scan, answer, waiting: () => pending.length };
}

function deps(over: Pick<SessionScanDeps, 'scan'> & Partial<Pick<SessionScanDeps, 'baseline'>>) {
  const notify = vi.fn<(count: number | undefined) => void>();
  const log = vi.fn<(line: string) => void>();
  const d: SessionScanDeps = { baseline: [], notify, log, ...over };
  return { d, notify, log };
}

describe('SessionScan', () => {
  test('start schedules a scan every SESSION_SCAN_INTERVAL_MS', async () => {
    const { scan, answer } = manualScan();
    const { d } = deps({ scan });
    const s = new SessionScan(d);
    s.start();
    s.start();
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS - 1);
    expect(scan).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1);
    expect(scan).toHaveBeenCalledTimes(1);
    await answer({ kind: 'ok', foreign: [] });
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
    expect(scan).toHaveBeenCalledTimes(2);
    await answer({ kind: 'ok', foreign: [] });
    s.stop();
  });

  test('a planted .gitattributes is reported before the session ends', async () => {
    const c = await realClone();
    const { d, notify } = deps({ scan: c.scan, baseline: c.baseline });
    const s = new SessionScan(d);
    s.start();
    await writeFile(join(c.dir, '.gitattributes'), '* filter=mark\n');
    await c.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(1);
    s.stop();
  });

  test('the same entries are not reported twice', async () => {
    const c = await realClone();
    const { d, notify } = deps({ scan: c.scan, baseline: c.baseline });
    const s = new SessionScan(d);
    s.start();
    await writeFile(join(c.dir, '.gitattributes'), '* filter=mark\n');
    await c.tick();
    await c.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    // A changed content is a new entry; the old digest is gone.
    await writeFile(join(c.dir, '.gitattributes'), '* filter=other\n');
    await c.tick();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(1);
    await writeFile(join(c.dir, 'planted.txt'), 'x');
    await c.tick();
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith(2);
    s.stop();
  });

  test('an unknown baseline counts every foreign entry', async () => {
    for (const [baseline, count] of [
      ['unknown', 2],
      [['h1'], 1],
    ] as const) {
      const { scan, answer } = manualScan();
      const { d, notify } = deps({ scan, baseline });
      const s = new SessionScan(d);
      s.start();
      vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
      await answer({ kind: 'ok', foreign: ['h1', 'h2'] });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenLastCalledWith(count);
      s.stop();
    }
  });

  test('incomplete is reported once without a count', async () => {
    const { scan, answer } = manualScan();
    const { d, notify } = deps({ scan });
    const s = new SessionScan(d);
    s.start();
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
      await answer({ kind: 'incomplete' });
    }
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(undefined);
    s.stop();
  });

  test('timeout and a failing scan only log, once per streak', async () => {
    const { scan, answer } = manualScan();
    const { d, notify, log } = deps({ scan });
    const s = new SessionScan(d);
    s.start();
    const timeoutLines = () => log.mock.calls.filter(([l]) => l.includes('timeout')).length;
    for (const r of [{ kind: 'timeout' }, { kind: 'timeout' }] as const) {
      vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
      await answer(r);
    }
    expect(timeoutLines()).toBe(1);
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
    await answer({ kind: 'ok', foreign: [] });
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
    await answer({ kind: 'timeout' });
    expect(timeoutLines()).toBe(2);
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
    await answer(Object.assign(new Error('EACCES: permission denied, scandir C:\\secret\\plain-name'), { code: 'EACCES' }));
    expect(notify).toHaveBeenCalledTimes(0);
    const failed = log.mock.calls.map(([l]) => l).filter((l) => l.includes('failed'));
    expect(failed).toEqual(['session clone scan failed: Error']);
    s.stop();
  });

  test('a running scan is not overlapped', async () => {
    const { scan, answer } = manualScan();
    const { d } = deps({ scan });
    const s = new SessionScan(d);
    s.start();
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS * 3);
    expect(scan).toHaveBeenCalledTimes(1);
    await answer({ kind: 'ok', foreign: [] });
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
    expect(scan).toHaveBeenCalledTimes(2);
    await answer({ kind: 'ok', foreign: [] });
    s.stop();
  });

  test('stop clears the timer and drops a scan still running', async () => {
    const { scan, answer, waiting } = manualScan();
    const { d, notify } = deps({ scan });
    const s = new SessionScan(d);
    s.start();
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
    expect(waiting()).toBe(1);
    s.stop();
    await answer({ kind: 'ok', foreign: ['new'] });
    expect(notify).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS * 4);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  test('the notice carries only the count', async () => {
    expect(sessionScanNotice(3)).toEqual({
      id: 'cloneForeignEntriesMidSession',
      severity: 'warn',
      text: 'SchrodingerBuild: 편집 중에 저장소 폴더에 암호문이 아닌 항목이 3개 새로 생기거나 바뀌었습니다. 편집 세션 중에 생긴 것입니다. 직접 만든 것이 아니면 확인하세요. 세션이 끝날 때까지 호스트에서 이 저장소로 git add나 git commit을 하지 마세요. 세션이 끝날 때 다시 묻습니다.',
    });
    expect(sessionScanNotice(undefined).text).toContain('항목이 몇 개 새로');

    const c = await realClone();
    const texts: string[] = [];
    const notify = vi.fn((count: number | undefined) => void texts.push(sessionScanNotice(count).text));
    const log = vi.fn((line: string) => void texts.push(line));
    const s = new SessionScan({ scan: c.scan, baseline: c.baseline, notify, log });
    s.start();
    await writeFile(join(c.dir, '.gitattributes'), '* filter=mark\n');
    await c.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    for (const t of texts) {
      expect(t).not.toContain('.gitattributes');
      expect(t).not.toContain('filter');
      expect(t).not.toContain(c.dir);
      expect(t).not.toMatch(/[0-9a-f]{64}/);
    }
    s.stop();
  });

  test('the first scan is logged with its duration and count', async () => {
    const { scan, answer } = manualScan();
    const { d, log } = deps({ scan });
    const s = new SessionScan(d);
    s.start();
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
    await answer({ kind: 'ok', foreign: [] });
    expect(log.mock.calls.map(([l]) => l)).toEqual([expect.stringMatching(/^session clone scan: first ok in \d+ ms, 0 foreign$/)]);
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
    await answer({ kind: 'ok', foreign: [] });
    expect(log).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(SESSION_SCAN_INTERVAL_MS);
    await answer({ kind: 'ok', foreign: ['h1'] });
    expect(log.mock.calls.at(-1)?.[0]).toBe('session clone scan: 1 new foreign entries');
    s.stop();
  });
});
