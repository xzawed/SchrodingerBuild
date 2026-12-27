import { describe, expect, test } from 'vitest';
import { BUTTONS, MESSAGE_IDS } from '../src/prompt-ids.js';
import { folderTrustedNoticeKey, workspaceTrustAskedKey } from '../src/state-keys.js';
import {
  CLONE_FOLDER_TRUSTED_TEXT,
  NEVER_ASK_TRUST,
  TRUST_OFF_TEXT,
  TRUST_SETTING,
  TRUST_WRITE_FAILED_TEXT,
  trustNotice,
  trustNoticeWrites,
} from '../src/workspace-trust.js';

const facts = (over: Partial<Parameters<typeof trustNotice>[0]> = {}) => ({
  setting: false as unknown,
  trusted: true,
  editorRun: '4321',
  asked: undefined as unknown,
  folderShown: undefined as unknown,
  ...over,
});

describe('the editor has workspace trust off', () => {
  test('offers to turn it on', () => {
    expect(trustNotice(facts())).toBe('workspaceTrustOff');
    // An editor that has trust off reports every folder as trusted; the answer does not depend on it.
    expect(trustNotice(facts({ trusted: false }))).toBe('workspaceTrustOff');
  });

  test('asks once per editor start, and never again after the user said so', () => {
    expect(trustNotice(facts({ asked: '4321' }))).toBeUndefined();
    expect(trustNotice(facts({ asked: '1234' }))).toBe('workspaceTrustOff');
    expect(trustNotice(facts({ asked: NEVER_ASK_TRUST }))).toBeUndefined();
    expect(trustNotice(facts({ asked: NEVER_ASK_TRUST, editorRun: '9' }))).toBeUndefined();
    // A malformed record is no answer.
    for (const asked of [true, 4321, null, {}, '']) expect(trustNotice(facts({ asked }))).toBe('workspaceTrustOff');
  });

  test('a setting this editor does not have, or a value that is not a boolean, shows nothing', () => {
    for (const setting of [undefined, null, 0, 1, '', 'false', 'true', {}, []]) {
      expect(trustNotice(facts({ setting })), JSON.stringify(setting)).toBeUndefined();
      expect(trustNotice(facts({ setting, trusted: false })), JSON.stringify(setting)).toBeUndefined();
    }
  });
});

describe('the editor has workspace trust on', () => {
  test('an untrusted clone shows nothing: it can be edited as it is', () => {
    expect(trustNotice(facts({ setting: true, trusted: false }))).toBeUndefined();
  });

  test('a trusted clone is told once that it need not be', () => {
    expect(trustNotice(facts({ setting: true }))).toBe('cloneFolderTrusted');
    expect(trustNotice(facts({ setting: true, folderShown: true }))).toBeUndefined();
    // The answers to the other notice do not silence this one.
    expect(trustNotice(facts({ setting: true, asked: NEVER_ASK_TRUST }))).toBe('cloneFolderTrusted');
  });
});

test('each notice leaves its own record when it is shown', () => {
  const root = 'C:\\src\\Clone\\';
  expect(trustNoticeWrites('workspaceTrustOff', { editorRun: '4321', root })).toEqual([[workspaceTrustAskedKey, '4321']]);
  expect(trustNoticeWrites('cloneFolderTrusted', { editorRun: '4321', root })).toEqual([[folderTrustedNoticeKey('c:/src/clone'), true]]);
  expect(trustNoticeWrites(undefined, { editorRun: '4321', root })).toEqual([]);
});

test('the notices are registered, with their buttons and fixed texts', () => {
  for (const id of ['workspaceTrustOff', 'workspaceTrustWriteFailed', 'cloneFolderTrusted']) {
    expect(MESSAGE_IDS as readonly string[]).toContain(id);
  }
  expect(BUTTONS.workspaceTrustOff).toEqual({ enable: '켜기', later: '나중에', never: '다시 묻지 않기' });
  expect(BUTTONS.cloneFolderTrusted).toEqual({ manage: '신뢰 관리 열기' });
  expect(TRUST_SETTING).toBe('security.workspace.trust.enabled');
  // What the user agrees to: per-folder questions, a restart, and a clone that can stay untrusted.
  expect(TRUST_OFF_TEXT).toContain('작업 공간 신뢰가 꺼져 있어');
  expect(TRUST_OFF_TEXT).toContain('다시 시작해야');
  expect(TRUST_OFF_TEXT).toContain('신뢰하지 않아도 편집할 수 있습니다');
  expect(CLONE_FOLDER_TRUSTED_TEXT).toContain('신뢰하지 않아도 편집할 수 있습니다');
  // And what an untrusted clone costs: the editor's own git and terminal in the local window.
  for (const text of [TRUST_OFF_TEXT, CLONE_FOLDER_TRUSTED_TEXT]) expect(text).toContain('로컬 창의 소스 제어가 꺼집니다');
  expect(TRUST_WRITE_FAILED_TEXT).toContain(TRUST_SETTING);
});
