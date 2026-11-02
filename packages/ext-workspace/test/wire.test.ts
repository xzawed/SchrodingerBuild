import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { zeroize } from '@sbuild/crypto';
import { encodeAddKeysArgs, encodeStartArgs } from '@sbuild/ext-protocol';
import { takeAddKeysArgs, takeStartArgs } from '../src/session.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';

/**
 * What the editor does to command arguments sent to the other extension host (measured in Cursor's
 * extensionHostProcess.js, ExtHostCommands._doExecuteCommand and the receiving argument processor):
 * top-level arguments and array elements (arrays nest) that are ArrayBuffer or Uint8Array travel as
 * bytes and arrive as ArrayBuffer copies; anything else, plain objects included, is sent as JSON
 * without being walked, so bytes inside an object arrive as {"0":..,"1":..}.
 */
function marshalLikeEditor(args: readonly unknown[]): unknown[] {
  const value = (v: unknown): unknown => {
    if (v instanceof ArrayBuffer) return v.slice(0);
    if (v instanceof Uint8Array) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
    if (Array.isArray(v)) return v.map(value);
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  };
  return args.map(value);
}

const isZero = (bytes: ArrayBuffer) => new Uint8Array(bytes).every((b) => b === 0);

test('marshalLikeEditor keeps bytes only at the top level and in arrays', () => {
  const key = new Uint8Array([1, 2, 3]);
  const [top, list, obj] = marshalLikeEditor([key, [[key]], { key }]) as [unknown, unknown[][], { key: unknown }];
  expect(top).toBeInstanceOf(ArrayBuffer);
  expect(list[0][0]).toBeInstanceOf(ArrayBuffer);
  expect(obj.key).toEqual({ 0: 1, 1: 2, 2: 3 });
});

test('the start and addKeys wire format survives the editor and delivers the exact key bytes', () => {
  const nameKey = new Uint8Array(randomBytes(32));
  const keys = [3, 1, 7].map((version) => ({ version, key: new Uint8Array(randomBytes(32)) }));
  const delivered = marshalLikeEditor(encodeStartArgs({ projectId: PROJECT, activeVersion: 3, nameKey, keys }));
  const taken = takeStartArgs(delivered);
  expect(taken.projectId).toBe(PROJECT);
  expect(taken.activeVersion).toBe(3);
  expect(taken.nameKey.equals(Buffer.from(nameKey))).toBe(true);
  expect(taken.keys.map((k) => k.version)).toEqual([3, 1, 7]);
  taken.keys.forEach((k, i) => expect(k.key.equals(Buffer.from(keys[i].key))).toBe(true));
  // The received ArrayBuffers are zeroed once copied.
  expect(isZero(delivered[1] as ArrayBuffer)).toBe(true);
  for (const k of delivered[2] as ArrayBuffer[]) expect(isZero(k)).toBe(true);

  const extra = [{ version: 9, key: randomBytes(32) }];
  const added = takeAddKeysArgs(marshalLikeEditor(encodeAddKeysArgs({ keys: extra, activeVersion: 9, unavailable: [4] })));
  expect(added.activeVersion).toBe(9);
  expect(added.unavailable).toEqual([4]);
  expect(added.keys).toHaveLength(1);
  expect(added.keys[0].version).toBe(9);
  expect(added.keys[0].key.equals(extra[0].key)).toBe(true);
  expect(takeAddKeysArgs(marshalLikeEditor(encodeAddKeysArgs({ keys: [], unavailable: [2] })))).toEqual({
    keys: [],
    activeVersion: undefined,
    unavailable: [2],
  });

  for (const buf of [taken.nameKey, ...taken.keys.map((k) => k.key), ...added.keys.map((k) => k.key)]) zeroize(buf);
});

test('the old format with keys inside one object is rejected: the editor turned its bytes into JSON', () => {
  // Plain Uint8Array like the UI sends (a Node Buffer would JSON-serialize differently).
  const nameKey = new Uint8Array(randomBytes(32));
  const key = new Uint8Array(randomBytes(32));
  const oldStart = marshalLikeEditor([{ projectId: PROJECT, nameKey, activeVersion: 1, keys: [{ version: 1, key }] }]);
  const arrived = oldStart[0] as { nameKey: unknown; keys: Array<{ key: unknown }> };
  expect(arrived.nameKey).not.toBeInstanceOf(ArrayBuffer);
  expect(Object.keys(arrived.nameKey as object)).toHaveLength(32);
  expect(arrived.keys[0].key).not.toBeInstanceOf(ArrayBuffer);
  // This is the measured failure: WS.start answered "nameKey must be 32 bytes".
  expect(() => takeStartArgs(oldStart)).toThrow('nameKey must be 32 bytes');

  const oldAddKeys = marshalLikeEditor([{ keys: [{ version: 2, key }], activeVersion: 2 }]);
  expect(() => takeAddKeysArgs(oldAddKeys)).toThrow('keys must be a list of key bytes');
});
