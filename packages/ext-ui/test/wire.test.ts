import { expect, test } from 'vitest';
import { encodeAddKeysArgs, encodeStartArgs } from '@sbuild/ext-protocol';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';

/** True if bytes sit anywhere inside a plain object, where the editor would JSON-serialize them. */
function bytesInObject(value: unknown, inObject = false): boolean {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return inObject;
  if (Array.isArray(value)) return value.some((v) => bytesInObject(v, inObject));
  if (value !== null && typeof value === 'object') return Object.values(value).some((v) => bytesInObject(v, true));
  return false;
}

test('start and addKeys put keys only in top-level arguments and arrays, aligned with versions', () => {
  const nameKey = new Uint8Array(32).fill(1);
  const k2 = new Uint8Array(32).fill(2);
  const k5 = new Uint8Array(32).fill(5);
  const start = encodeStartArgs({ projectId: PROJECT, activeVersion: 5, nameKey, keys: [{ version: 5, key: k5 }, { version: 2, key: k2 }] });
  expect(start).toEqual([{ projectId: PROJECT, activeVersion: 5, versions: [5, 2] }, nameKey, [k5, k2]]);
  expect(start[1]).toBe(nameKey);
  expect(bytesInObject(start)).toBe(false);

  const add = encodeAddKeysArgs({ keys: [{ version: 2, key: k2 }], unavailable: [7], activeVersion: 2 });
  expect(add).toEqual([{ versions: [2], activeVersion: 2, unavailable: [7] }, [k2]]);
  expect(bytesInObject(add)).toBe(false);
  expect(encodeAddKeysArgs({ keys: [], unavailable: [3] })).toEqual([{ versions: [], unavailable: [3] }, []]);
  expect('activeVersion' in encodeAddKeysArgs({ keys: [] })[0]).toBe(false);
});
