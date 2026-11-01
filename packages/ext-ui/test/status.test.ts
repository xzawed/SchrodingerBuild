import { expect, test } from 'vitest';
import { statusText } from '../src/status.js';

const editing = { kind: 'editing' as const, remainingSec: 3725, connected: true, failingForSec: 0, rekeyRequired: false };

test('local window', () => {
  expect(statusText({ kind: 'local', protectedRepo: true })).toContain('보호된 프로젝트');
  expect(statusText({ kind: 'local', protectedRepo: false })).not.toContain('보호된 프로젝트');
});

test('editing shows the remaining time', () => {
  const text = statusText(editing);
  expect(text).toContain('편집 중');
  expect(text).toContain('1시간 2분');
  expect(text).not.toContain('끊김');
  expect(text).not.toContain('재암호화');
  expect(statusText({ ...editing, remainingSec: 59 })).toContain('1분 미만');
  expect(statusText({ ...editing, remainingSec: 86_399 })).toContain('23시간 59분');
});

test('disconnected editing shows how long the server has been unreachable', () => {
  const text = statusText({ ...editing, connected: false, failingForSec: 95 });
  expect(text).toContain('서버 연결 끊김');
  expect(text).toContain('1분 35초');
});

test('rekey required is shown', () => {
  expect(statusText({ ...editing, rekeyRequired: true })).toContain('재암호화 필요');
});
