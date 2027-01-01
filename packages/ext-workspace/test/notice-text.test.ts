import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { noticeText } from '@sbuild/ext-protocol';
import type { SyncIssue, VaultSkipReason } from '@sbuild/sync';
import { LINK_FORM_NAMES, editorLinks } from '../../ext-protocol/test/editor-links.js';
import type { MergeAction } from '../src/git-model.js';
import { deletePrompt, markersPrompt, mergeNotice, openFailedNotice } from '../src/git-scm-rules.js';
import { localLines } from '../src/git-write.js';
import { mergeViewNotice } from '../src/merge-view.js';
import { issueMessage, restoreNotices, vaultSkippedMessage } from '../src/session.js';

// This package is CommonJS (no import.meta); vitest defines __dirname for test files.
const SRC = join(__dirname, '..', 'src');

const ISSUE_CODES: Array<SyncIssue['code']> = [
  'WRONG_PROJECT',
  'TAMPERED',
  'NOT_ENCRYPTED',
  'UNSUPPORTED_VERSION',
  'MALFORMED_NAME',
  'KEY_VERSION_UNAVAILABLE',
  'UNSUPPORTED_ENTRY',
  'IO_ERROR',
  'REPO_WRITE_REJECTED',
  'CONFLICT',
  'NAME_TOO_LONG',
  'INVALID_NAME',
];
const SKIP_REASONS: VaultSkipReason[] = ['too-large', 'limit', 'kept-record'];
const MERGE_ACTIONS: MergeAction[] = ['stale', 'edited', 'unsaved', 'binary', 'too-large', 'too-complex', 'waiting-keys', 'unreadable', 'failed'];

/** Every text of this extension that carries a repo or workspace path, with `name` in each of its places. */
function messagesWith(name: string): string[] {
  const restored = restoreNotices(
    { inPlace: [name, name], copies: [{ from: name, to: name }, { from: name, to: name, untitled: true }], savedInPlace: [name], present: 0, consumed: [], kept: 1, missingVersions: [], discarded: 1 },
    { kept: 1, discarded: 1 },
  );
  return [
    ...ISSUE_CODES.flatMap((code) => [issueMessage({ code, repoRel: name }), issueMessage({ code, plainRel: name })]),
    ...SKIP_REASONS.map((reason) => vaultSkippedMessage(reason, name, 1)),
    ...[...restored.info, ...restored.warnings].filter((text) => text.includes(name)),
    ...MERGE_ACTIONS.map((action) => mergeNotice(action, name)!),
    ...(['unsaved', 'old-text'] as const).map((outcome) => mergeViewNotice(outcome, name)!),
    ...(['stage', 'unstage'] as const).flatMap((kind) => localLines(kind, { unsaved: [name], unsettled: [name], failed: [name], refused: [name] })),
    openFailedNotice(name),
    markersPrompt(name),
    deletePrompt(name),
  ];
}

test('a message shows a path in link form as text', () => {
  for (const name of LINK_FORM_NAMES) {
    const messages = messagesWith(name);
    expect(messages).toHaveLength(2 * ISSUE_CODES.length + SKIP_REASONS.length + 4 + MERGE_ACTIONS.length + 2 + 2 * 4 + 3);
    for (const message of messages) {
      expect(editorLinks(message), message).not.toEqual([]);
      expect(editorLinks(noticeText(message)), message).toEqual([]);
      expect(noticeText(message)).toContain(noticeText(name));
    }
  }
});

test('every message of this extension goes through noticeText', () => {
  const shown: string[] = [];
  for (const file of readdirSync(SRC).filter((name) => name.endsWith('.ts'))) {
    for (const [, argument] of readFileSync(join(SRC, file), 'utf8').matchAll(/\bshow(?:Warning|Information|Error)Message\(([^,)]*)/g)) {
      shown.push(`${file}: ${argument}`);
    }
  }
  expect(shown).not.toEqual([]);
  expect(shown.filter((call) => !call.includes(': noticeText('))).toEqual([]);
});
