import { expect, test, vi } from 'vitest';
import type { RekeyResult } from '@sbuild/ext-protocol';
import {
  REKEY_RENEW_MAX_MS,
  REKEY_RENEW_MIN_MS,
  importDoneText,
  keepRenewing,
  parseImportResult,
  parseRekeyResult,
  rekeyConfirmText,
  rekeyDoneText,
  rekeyIncompleteText,
  rekeyRenewMs,
  rekeyVerdict,
} from '../src/rekey-rules.js';

const DONE: RekeyResult = {
  version: 2,
  rewritten: 3,
  current: 1,
  unavailable: 0,
  unavailableVersions: [],
  newer: 0,
  changed: 0,
  failed: 0,
  missingVersions: [],
  skipped: 0,
};
const lease = (destroyed: number[] = []) => ({ leaseVersion: 2, destroyed: new Set(destroyed) });

test('rekeyVerdict completes only when nothing failed, nothing is newer or changed, and the version is the lease version', () => {
  expect(rekeyVerdict(DONE, lease())).toBe('complete');
  expect(rekeyVerdict({ ...DONE, skipped: 4 }, lease())).toBe('complete');
  expect(rekeyVerdict({ ...DONE, failed: 1 }, lease())).toBe('incomplete');
  expect(rekeyVerdict({ ...DONE, failed: 1, missingVersions: [1] }, lease())).toBe('incomplete');
  expect(rekeyVerdict({ ...DONE, newer: 1 }, lease())).toBe('incomplete');
  expect(rekeyVerdict({ ...DONE, changed: 1 }, lease())).toBe('incomplete');
  expect(rekeyVerdict({ ...DONE, version: 3 }, lease())).toBe('incomplete');
  expect(rekeyVerdict({ ...DONE, version: 1 }, lease())).toBe('incomplete');
});

test('rekeyVerdict lets files of destroyed versions stay behind, and only those', () => {
  const left = { ...DONE, unavailable: 2, unavailableVersions: [1] };
  expect(rekeyVerdict(left, lease([1]))).toBe('complete');
  expect(rekeyVerdict(left, lease([]))).toBe('incomplete');
  expect(rekeyVerdict({ ...left, unavailableVersions: [1, 4] }, lease([1]))).toBe('incomplete');
  expect(rekeyVerdict({ ...left, unavailableVersions: [] }, lease([1]))).toBe('incomplete');
});

test('parseRekeyResult keeps a well-formed result and rejects anything else', () => {
  expect(parseRekeyResult({ ...DONE, extra: 'x' })).toEqual(DONE);
  for (const bad of [
    undefined,
    null,
    [],
    'x',
    { ...DONE, rewritten: -1 },
    { ...DONE, failed: 1.5 },
    { ...DONE, version: '2' },
    { ...DONE, unavailableVersions: [1, 'a'] },
    { ...DONE, missingVersions: {} },
    { ...DONE, skipped: undefined },
  ]) {
    expect(parseRekeyResult(bad)).toBeUndefined();
  }
});

test('the confirmation warns about git, and about a clone behind its upstream first', () => {
  const required = rekeyConfirmText(true, 0);
  expect(required).toContain('저장소의 모든 파일을 새 키로 다시 씁니다.');
  expect(required).toContain('git 명령을 실행하지 마세요');
  expect(required).toContain('커밋하고 push');
  expect(required).not.toContain('뒤처져');
  expect(rekeyConfirmText(true, undefined)).toBe(required);
  expect(rekeyConfirmText(false, 0)).toContain('재암호화가 필요한 상태는 아닙니다.');
  expect(rekeyConfirmText(false, 0)).toContain('git 명령을 실행하지 마세요');
  const behind = rekeyConfirmText(true, 3);
  expect(behind.indexOf('3개 커밋 뒤처져')).toBeGreaterThan(-1);
  expect(behind.indexOf('3개 커밋 뒤처져')).toBeLessThan(behind.indexOf('저장소의 모든 파일'));
});

test('the lease is renewed at a third of its length, at most every 10 minutes', () => {
  // The server's default (REKEY_LEASE_SEC=1800) and anything longer: every 10 minutes.
  expect(rekeyRenewMs(1800)).toBe(600_000);
  expect(rekeyRenewMs(86_400)).toBe(600_000);
  expect(rekeyRenewMs(900)).toBe(300_000);
  expect(rekeyRenewMs(300)).toBe(100_000);
  expect(rekeyRenewMs(100)).toBe(33_333);
  // The shortest leases the server gives. It rounds the length down, so a lease of 1 s says 0.
  expect(rekeyRenewMs(3)).toBe(1_000);
  expect(rekeyRenewMs(1)).toBe(333);
  expect(rekeyRenewMs(0)).toBe(300);
  expect([REKEY_RENEW_MIN_MS, REKEY_RENEW_MAX_MS]).toEqual([300, 600_000]);
  // One renewal may fail or come late and the next still finds the lease alive.
  for (let sec = 1; sec <= 86_400; sec += 7) expect(2 * rekeyRenewMs(sec)).toBeLessThan(sec * 1000);
});

test('done and incomplete notices carry counts only and say what to do next', () => {
  expect(rekeyDoneText(DONE)).toContain('파일 3개를 새 키로 다시 썼습니다');
  expect(rekeyDoneText(DONE)).not.toContain('파기된');
  expect(rekeyDoneText({ ...DONE, unavailable: 2, unavailableVersions: [1] })).toContain('파기된 키의 파일 2개');
  expect(rekeyIncompleteText({ ...DONE, changed: 1, failed: 1 }, 2)).toContain('git 작업이 끝난 뒤 다시 실행하세요');
  expect(rekeyIncompleteText({ ...DONE, version: 3 }, 2)).toContain('그사이 키가 바뀌었습니다');
  expect(rekeyIncompleteText({ ...DONE, failed: 2 }, 2)).toContain('작업 공간 알림을 확인하세요');
  expect(rekeyIncompleteText({ ...DONE, failed: 2 }, 2)).toContain('실패 2');
  const imported = { files: 3, ignored: 2, skipped: 1, issues: 0 };
  expect(importDoneText(imported)).toContain('파일 3개를 암호화해 가져왔습니다');
  expect(importDoneText(imported)).not.toContain('쓰지 못한');
  expect(importDoneText({ ...imported, issues: 1 })).toContain('쓰지 못한 파일');
});

test('parseImportResult keeps counts or a known reason only', () => {
  const ok = { ok: true, files: 3, bytes: 120, ignored: 2, skipped: 0, issues: 0 };
  expect(parseImportResult({ ...ok, path: '/import/a' })).toEqual(ok);
  for (const reason of ['no-session', 'no-source', 'not-empty', 'too-large', 'failed']) {
    expect(parseImportResult({ ok: false, reason })).toEqual({ ok: false, reason });
  }
  for (const bad of [undefined, null, { ok: false, reason: 'other' }, { ...ok, files: -1 }, { ...ok, ok: 'yes' }, { ...ok, issues: undefined }]) {
    expect(parseImportResult(bad)).toBeUndefined();
  }
});

test('keepRenewing sends one renewal at a time until it is stopped, and the stop waits for the one in flight', async () => {
  vi.useFakeTimers();
  try {
    const open: Array<() => void> = [];
    const renewal = keepRenewing(100, () => new Promise<void>((resolve) => open.push(resolve)));
    await vi.advanceTimersByTimeAsync(99);
    expect(open).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(201);
    expect(open).toHaveLength(1);
    open[0]!();
    await vi.advanceTimersByTimeAsync(100);
    expect(open).toHaveLength(2);

    let stopped = false;
    const stop = renewal.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).toBe(false);
    open[1]!();
    await stop;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(open).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});
