import { expect, test } from 'vitest';
import { parseActiveRecord } from '../src/state-keys.js';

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

test('parseActiveRecord rejects a record without its fields', () => {
  expect(parseActiveRecord({ ...RECORD, kind: 'vim' })).toBeUndefined();
  expect(parseActiveRecord({ ...RECORD, projectId: 'x' })).toBeUndefined();
  expect(parseActiveRecord(null)).toBeUndefined();
});
