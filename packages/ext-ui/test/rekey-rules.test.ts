import { expect, test } from 'vitest';
import type { RekeyResult } from '@sbuild/ext-protocol';
import {
  importDoneText,
  parseImportResult,
  parseRekeyResult,
  rekeyConfirmText,
  rekeyDoneText,
  rekeyIncompleteText,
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
