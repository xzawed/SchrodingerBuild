import { expect, test } from 'vitest';
import { statusCommand, statusText } from '../src/status.js';

const editing = { kind: 'editing' as const, remainingSec: 3725, connected: true, failingForSec: 0, rekeyRequired: false };

test('local window', () => {
  expect(statusText({ kind: 'local' })).toContain('보호된 프로젝트');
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

test('while the rest is written the item says how much, also when the number is not known or the server is away', () => {
  const text = statusText({ ...editing, rekeyRequired: true, writing: { left: 12 } });
  expect(text).toContain('남은 변경 12개를 저장소에 쓰는 중');
  expect(text).not.toContain('재암호화');
  const unknown = statusText({ ...editing, connected: false, failingForSec: 5, writing: {} });
  expect(unknown).toContain('남은 변경을 저장소에 쓰는 중');
  expect(unknown).toContain('서버 연결 끊김');
});

test('the item stops editing, or starts a needed rekey, but not while the rest is written', () => {
  expect(statusCommand({ kind: 'local' })).toBe('sbuild.startEditing');
  expect(statusCommand(editing)).toBe('sbuild.stopEditing');
  expect(statusCommand({ ...editing, rekeyRequired: true })).toBe('sbuild.rekey');
  expect(statusCommand({ ...editing, rekeyRequired: true, writing: {} })).toBe('sbuild.stopEditing');
});
