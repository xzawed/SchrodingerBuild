import { expect, test } from 'vitest';
import { DEFAULT_IGNORED_MAX_BYTES, encodeAddKeysArgs, encodeStartArgs } from '@sbuild/ext-protocol';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';

/** True if bytes sit anywhere below the top level, where VS Code would not deliver them as bytes. */
function bytesBelowTop(args: readonly unknown[]): boolean {
  const any = (value: unknown): boolean => {
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
    if (value !== null && typeof value === 'object') return Object.values(value).some(any);
    return false;
  };
  return args.some((arg) => !(arg instanceof ArrayBuffer || ArrayBuffer.isView(arg)) && any(arg));
}

test('start and addKeys put every key in its own top-level argument, aligned with versions', () => {
  const nameKey = new Uint8Array(32).fill(1);
  const k2 = new Uint8Array(32).fill(2);
  const k5 = new Uint8Array(32).fill(5);
  const start = encodeStartArgs({
    projectId: PROJECT,
    activeVersion: 5,
    nameKey,
    keys: [{ version: 5, key: k5 }, { version: 2, key: k2 }],
    ignoredMaxBytes: DEFAULT_IGNORED_MAX_BYTES,
    destroyedVersions: [1],
    endSignal: `end-${'0'.repeat(32)}`,
  });
  expect(start).toEqual([
    { projectId: PROJECT, activeVersion: 5, versions: [5, 2], ignoredMaxBytes: DEFAULT_IGNORED_MAX_BYTES, destroyedVersions: [1], endSignal: `end-${'0'.repeat(32)}` },
    nameKey,
    k5,
    k2,
  ]);
  expect(start[1]).toBe(nameKey);
  expect(bytesBelowTop(start)).toBe(false);

  const add = encodeAddKeysArgs({ keys: [{ version: 2, key: k2 }], unavailable: [7], activeVersion: 2 });
  expect(add).toEqual([{ versions: [2], activeVersion: 2, unavailable: [7] }, k2]);
  expect(bytesBelowTop(add)).toBe(false);
  expect(encodeAddKeysArgs({ keys: [], unavailable: [3] })).toEqual([{ versions: [], unavailable: [3] }]);
  expect('activeVersion' in encodeAddKeysArgs({ keys: [] })[0]).toBe(false);
});
