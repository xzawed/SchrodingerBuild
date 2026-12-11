import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  HOST_FORWARDING_VSCODE_VERSION,
  MAX_VSCODE_LABEL,
  MIN_VSCODE_LABEL,
  MIN_VSCODE_VERSION,
  editorRefusedNotice,
  editorVerdict,
  forwardsHostCredentials,
} from '../src/editor-support.js';

const manifest = (pkg: string) =>
  JSON.parse(readFileSync(join(__dirname, '..', '..', pkg, 'package.json'), 'utf8')) as {
    engines: { vscode: string };
    devDependencies: Record<string, string>;
  };

test('both extensions install in Cursor, whose engine is VS Code 1.128.0', () => {
  // A higher floor keeps them out of Cursor (rust-analyzer ^1.144, M3-B). VS Code below MIN_VSCODE_VERSION installs
  // and is refused when editing starts. vsce refuses @types/vscode newer than the floor; 1.125.0 is the newest published below it.
  for (const pkg of ['ext-ui', 'ext-workspace']) {
    const m = manifest(pkg);
    expect(m.engines.vscode).toBe('^1.128.0');
    expect(m.devDependencies['@types/vscode']).toBe('1.125.0');
  }
});

describe('editorVerdict', () => {
  test('VS Code from the minimum up to 1.148 can edit', () => {
    for (const v of ['1.144.0', '1.144.1', '1.145.3', '1.148.0', '1.148.9']) {
      expect(editorVerdict('code', v)).toEqual({ ok: true });
    }
  });

  test('older VS Code cannot, and the notice names its version', () => {
    for (const v of ['1.143.1', '1.132.1', '1.132.0', '1.120.0', '1.90.0', '0.200.0']) {
      expect(editorVerdict('code', v)).toEqual({ ok: false, reason: 'tooOld', shown: v });
    }
    expect(editorRefusedNotice({ ok: false, reason: 'tooOld', shown: '1.120.0' })).toBe(
      'VS Code 1.120.0에서는 편집을 시작할 수 없습니다. VS Code 1.144 이상으로 업데이트한 뒤 다시 시도하세요.',
    );
  });

  test('VS Code from 1.149.0 on is refused: its agent host hands host credentials to the container (M5-A e2e finding 1)', () => {
    for (const v of ['1.149.0', '1.149.1', '1.150.0', '1.200.0', '2.0.0']) {
      expect(editorVerdict('code', v)).toEqual({ ok: false, reason: 'hostForwarding', shown: v });
    }
    expect(editorRefusedNotice({ ok: false, reason: 'hostForwarding', shown: '1.150.0' })).toBe(
      'VS Code 1.150.0에서는 편집을 시작할 수 없습니다. 이 버전부터 VS Code가 개발 컨테이너에 이 PC의 git 자격 증명과 SSH 에이전트를 넘기는데, 이 확장이 아직 그것을 막지 못합니다. Cursor나 VS Code 1.148 이하에서 편집하세요.',
    );
  });

  test('a pre-release counts as its release', () => {
    expect(editorVerdict('code', '1.148.0-insider')).toEqual({ ok: true });
    expect(editorVerdict('code', '1.144.0-insider')).toEqual({ ok: true });
    expect(editorVerdict('code', '1.143.0-insider')).toEqual({ ok: false, reason: 'tooOld', shown: '1.143.0-insider' });
    expect(editorVerdict('code', '1.149.0-insider')).toEqual({ ok: false, reason: 'hostForwarding', shown: '1.149.0-insider' });
    expect(editorVerdict('code', '1.150.0-insider')).toEqual({ ok: false, reason: 'hostForwarding', shown: '1.150.0-insider' });
  });

  test('a version that does not parse is refused without echoing it', () => {
    for (const v of ['', 'abc', '1.144', '1.144.0.1', ' 1.144.0', '1.144.0 ', '1.144.0-<b>', '99999.0.0', `1.144.0-${'x'.repeat(33)}`]) {
      expect(editorVerdict('code', v)).toEqual({ ok: false, reason: 'tooOld' });
    }
    expect(editorRefusedNotice({ ok: false, reason: 'tooOld' })).toBe(
      '이 편집기 버전에서는 편집을 시작할 수 없습니다. VS Code 1.144 이상으로 업데이트한 뒤 다시 시도하세요.',
    );
  });

  test('Cursor is judged by engines.vscode, not by the engine version it reports', () => {
    for (const v of ['1.128.0', '1.105.1', '1.150.0', 'abc']) expect(editorVerdict('cursor', v)).toEqual({ ok: true });
  });

  test('a reattached container window ends the session only on an editor that forwards host credentials', () => {
    // The container window skips the version floor (a reattach on 1.132.1+ can go on editing), not this check.
    for (const v of ['1.149.0', '1.150.0-insider', '2.0.0']) expect(forwardsHostCredentials('code', v)).toBe(true);
    for (const v of ['1.148.9', '1.144.0', '1.132.1', '1.120.0', 'abc']) expect(forwardsHostCredentials('code', v)).toBe(false);
    expect(forwardsHostCredentials('cursor', '1.150.0')).toBe(false);
  });

  test('the labels are the bounds without their patch numbers', () => {
    expect(MIN_VSCODE_VERSION.startsWith(`${MIN_VSCODE_LABEL}.`)).toBe(true);
    expect(HOST_FORWARDING_VSCODE_VERSION).toBe('1.149.0');
    expect(MAX_VSCODE_LABEL).toBe('1.148');
  });
});
