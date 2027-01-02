import { expect, test } from 'vitest';
import {
  cloneTrustFor,
  cloneTrustKey,
  editorConfigSeenKey,
  editorConfigUnreadKey,
  endUnconfirmed,
  folderTrustedNoticeKey,
  noticeCountsKey,
  noticeKey,
  noticeShownKey,
  parseActiveRecord,
  parseCloneTrust,
  parseEndCounts,
  serverConfirmedKey,
  workspaceTrustAskedKey,
} from '../src/state-keys.js';

const RECORD = {
  projectId: '0123abcd-4567-89ab-cdef-0123456789ab',
  cloneId: '01234567-89ab-4cde-8f01-23456789abcd',
  clonePath: 'D:\\Source\\repo',
  kind: 'cursor',
  server: 'https://sbuild.example',
};

test('parseActiveRecord keeps importPending only when it is exactly true', () => {
  expect(parseActiveRecord(RECORD)).toEqual(RECORD);
  expect(parseActiveRecord({ ...RECORD, importPending: true })).toEqual({ ...RECORD, importPending: true });
  for (const other of [false, 'true', 1, null, 'D:\\old\\app']) {
    expect(parseActiveRecord({ ...RECORD, importPending: other })).toEqual(RECORD);
  }
  expect(parseActiveRecord({ ...RECORD, importPath: 'D:\\old\\app' })).toEqual(RECORD);
});

test('parseActiveRecord keeps the number of adopted foreign entries only as a positive count', () => {
  expect(parseActiveRecord({ ...RECORD, foreignAdopted: 3 })).toEqual({ ...RECORD, foreignAdopted: 3 });
  for (const other of [0, -1, 1.5, NaN, '3', true, null, ['a']]) {
    expect(parseActiveRecord({ ...RECORD, foreignAdopted: other })).toEqual(RECORD);
  }
});

test('parseActiveRecord keeps syncStarted and leftUnconfirmed only when they are exactly true', () => {
  const both = { syncStarted: true, leftUnconfirmed: true };
  expect(parseActiveRecord({ ...RECORD, ...both })).toEqual({ ...RECORD, ...both });
  for (const other of [false, 'true', 1, null, {}]) {
    expect(parseActiveRecord({ ...RECORD, syncStarted: other, leftUnconfirmed: other })).toEqual(RECORD);
  }
});

test('an end that nobody confirmed: the sync had started, or the record took the place of one where it had', () => {
  const record = { ...RECORD, kind: 'cursor' as const };
  expect(endUnconfirmed(undefined)).toBe(false);
  expect(endUnconfirmed(record)).toBe(false);
  expect(endUnconfirmed({ ...record, syncStarted: true })).toBe(true);
  // The editor died before the new container window said it.
  expect(endUnconfirmed({ ...record, leftUnconfirmed: true })).toBe(true);
});

test('the numbers of the last end have their own key beside its reason', () => {
  expect(noticeCountsKey('C:\\src\\A\\')).toBe('sbuild.noticeCounts/c:/src/a');
  expect(noticeCountsKey('C:\\src\\A').startsWith(noticeKey(''))).toBe(false);
});

test('parseEndCounts: nothing stored is nothing to say, and a broken value is not confirmed', () => {
  expect(parseEndCounts(undefined)).toBeUndefined();
  expect(parseEndCounts({ kept: 3, lost: 1 })).toEqual({ kept: 3, lost: 1 });
  expect(parseEndCounts({ kept: 3, lost: 'unknown', more: 'src/a.ts' })).toEqual({ kept: 3, lost: 'unknown' });
  for (const bad of [null, 'x', 3, [], {}, { kept: -1, lost: 0 }, { kept: 1.5, lost: 0 }, { kept: '3', lost: 0 }, { kept: 3 }, { kept: 3, lost: 'src/a.ts' }, { kept: 3, lost: -1 }]) {
    expect(parseEndCounts(bad)).toEqual({ kept: 0, lost: 'unknown' });
  }
});

test('parseActiveRecord rejects a record without its fields', () => {
  expect(parseActiveRecord({ ...RECORD, kind: 'vim' })).toBeUndefined();
  expect(parseActiveRecord({ ...RECORD, projectId: 'x' })).toBeUndefined();
  expect(parseActiveRecord(null)).toBeUndefined();
});

// M3-B Task 8: the clone baseline is SHA-256 hex only, never a name.
test('cloneBaseline round trips; malformed or oversized values read as unknown', () => {
  const hex = (c: string) => c.repeat(64);
  expect(parseActiveRecord({ ...RECORD, cloneBaseline: [hex('a'), hex('b')] })).toEqual({ ...RECORD, cloneBaseline: [hex('a'), hex('b')] });
  expect(parseActiveRecord({ ...RECORD, cloneBaseline: 'unknown' })).toEqual({ ...RECORD, cloneBaseline: 'unknown' });
  expect(parseActiveRecord({ ...RECORD, cloneBaseline: [] })).toEqual({ ...RECORD, cloneBaseline: [] });
  for (const bad of [['.vscode/tasks.json'], [hex('A')], 'x', 42, [hex('a'), 7], Array.from({ length: 1001 }, () => hex('a'))]) {
    expect(parseActiveRecord({ ...RECORD, cloneBaseline: bad })).toEqual({ ...RECORD, cloneBaseline: 'unknown' });
  }
  expect(parseActiveRecord(RECORD)).toEqual(RECORD);
});

// The per-clone trust record (M3-B design 5.12): absent means no history; anything malformed reads as not trusted.
test('cloneTrust round trips and fails closed', () => {
  const hex = (c: string) => c.repeat(64);
  expect(cloneTrustKey('0b1c2d3e-0000-4000-8000-000000000000')).toBe('sbuild.cloneTrust/0b1c2d3e-0000-4000-8000-000000000000');
  expect(parseCloneTrust(undefined)).toBeUndefined();
  expect(parseCloneTrust({ baseline: [hex('a')], trusted: true, clonePath: 'c:/src/a' })).toEqual({ baseline: [hex('a')], trusted: true, clonePath: 'c:/src/a' });
  expect(parseCloneTrust({ baseline: 'unknown', trusted: false, clonePath: 'c:/src/a' })).toEqual({ baseline: 'unknown', trusted: false, clonePath: 'c:/src/a' });
  const bads = [null, 'x', { baseline: [hex('a')], clonePath: 'c:/a' }, { baseline: [hex('a')], trusted: 'yes', clonePath: 'c:/a' }, { baseline: ['short'], trusted: true, clonePath: 'c:/a' }, { baseline: [hex('a')], trusted: true }];
  for (const bad of bads) expect(parseCloneTrust(bad)).toEqual({ baseline: 'unknown', trusted: false, clonePath: '' });
});

// Grok review of the PR #105 trust fix: a folder copied with .git shares the clone ID, so the record names its folder.
test('cloneTrustFor trusts a record only for the folder that wrote it', () => {
  const hex = (c: string) => c.repeat(64);
  const rec = { baseline: [hex('a')], trusted: true, clonePath: 'C:\\src\\A' };
  expect(cloneTrustFor(undefined, 'C:/src/a')).toBeUndefined();
  expect(cloneTrustFor(rec, 'c:/src/a/')).toEqual(rec);
  expect(cloneTrustFor(rec, 'C:/src/b')).toEqual({ baseline: 'unknown', trusted: false, clonePath: 'C:/src/b' });
});

// M8 design 5.4 and 5.10: each Rust debug notice has its own once-per-profile record.
test('noticeShownKey keeps one record per notice', () => {
  expect(noticeShownKey('rustCodelldbLeftover')).toBe('sbuild.noticeShown/rustCodelldbLeftover');
  expect(noticeShownKey('rustDebugAdapterMissing')).toBe('sbuild.noticeShown/rustDebugAdapterMissing');
  expect(noticeShownKey('rustCodelldbLeftover')).not.toBe(noticeShownKey('rustDebugAdapterMissing'));
});

test('the workspace trust and editor configuration records: one per profile, or one per clone folder', () => {
  expect(workspaceTrustAskedKey).toBe('sbuild.workspaceTrustAsked');
  expect(folderTrustedNoticeKey('C:\\src\\A\\')).toBe('sbuild.folderTrusted/c:/src/a');
  expect(editorConfigSeenKey('C:\\src\\A\\')).toBe('sbuild.editorConfigSeen/c:/src/a');
  expect(editorConfigUnreadKey('C:\\src\\A\\')).toBe('sbuild.editorConfigUnread/c:/src/a');
});

test('a confirmed server address is one record per project and origin', () => {
  expect(serverConfirmedKey(RECORD.projectId, 'https://a.example')).toBe(`sbuild.serverConfirmed/${RECORD.projectId}/https://a.example`);
  expect(serverConfirmedKey(RECORD.projectId, 'https://a.example')).not.toBe(serverConfirmedKey(RECORD.projectId, 'https://a.example:8443'));
});
