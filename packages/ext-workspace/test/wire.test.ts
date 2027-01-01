import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { zeroize } from '@sbuild/crypto';
import { MAX_DESTROYED_VERSIONS, encodeAddKeysArgs, encodeStartArgs } from '@sbuild/ext-protocol';
import { takeAddKeysArgs, takeStartArgs } from '../src/session.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const SIGNAL = `end-${'0'.repeat(32)}`;

const toArrayBuffer = (v: Uint8Array | ArrayBuffer) =>
  v instanceof ArrayBuffer ? v.slice(0) : v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
const isBytes = (v: unknown): v is Uint8Array | ArrayBuffer => v instanceof ArrayBuffer || v instanceof Uint8Array;
const asJson = (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/**
 * What the editors do to command arguments sent to the other extension host. Both deliver a top-level
 * ArrayBuffer or Uint8Array as an ArrayBuffer copy and JSON-serialize plain objects without walking them.
 * Cursor (extensionHostProcess.js, ExtHostCommands._doExecuteCommand and the receiving argument
 * processor) also delivers array elements as bytes. VS Code 1.144 does not: measured in Task 6, a key
 * list sent as one array argument made WS.start answer "keys must be a list of key bytes". Its exact
 * shape was not recorded; it is modeled here as JSON.
 */
const editors = {
  cursor(args: readonly unknown[]): unknown[] {
    const value = (v: unknown): unknown => (isBytes(v) ? toArrayBuffer(v) : Array.isArray(v) ? v.map(value) : asJson(v));
    return args.map(value);
  },
  vscode(args: readonly unknown[]): unknown[] {
    return args.map((v) => (isBytes(v) ? toArrayBuffer(v) : asJson(v)));
  },
};

const isZero = (bytes: ArrayBuffer) => new Uint8Array(bytes).every((b) => b === 0);

test('the editor models keep bytes where each editor was measured to keep them', () => {
  const key = new Uint8Array([1, 2, 3]);
  const [top, list, obj] = editors.cursor([key, [[key]], { key }]) as [unknown, unknown[][], { key: unknown }];
  expect(top).toBeInstanceOf(ArrayBuffer);
  expect(list[0][0]).toBeInstanceOf(ArrayBuffer);
  expect(obj.key).toEqual({ 0: 1, 1: 2, 2: 3 });
  const [vTop, vList] = editors.vscode([key, [key]]) as [unknown, unknown[]];
  expect(vTop).toBeInstanceOf(ArrayBuffer);
  expect(vList[0]).not.toBeInstanceOf(ArrayBuffer);
});

for (const [editor, marshal] of Object.entries(editors)) {
  test(`${editor}: the start and addKeys wire format delivers the exact key bytes`, () => {
    const nameKey = new Uint8Array(randomBytes(32));
    const keys = [3, 1, 7].map((version) => ({ version, key: new Uint8Array(randomBytes(32)) }));
    const delivered = marshal(
      encodeStartArgs({ projectId: PROJECT, activeVersion: 3, nameKey, keys, ignoredMaxBytes: 2048, destroyedVersions: [2], endSignal: SIGNAL }),
    );
    expect(delivered[0]).toEqual({
      projectId: PROJECT,
      activeVersion: 3,
      versions: [3, 1, 7],
      ignoredMaxBytes: 2048,
      destroyedVersions: [2],
      endSignal: SIGNAL,
    });
    const taken = takeStartArgs(delivered);
    expect(taken.projectId).toBe(PROJECT);
    expect(taken.activeVersion).toBe(3);
    expect(taken.ignoredMaxBytes).toBe(2048);
    expect(taken.destroyedVersions).toEqual([2]);
    expect(taken.endSignal).toBe(SIGNAL);
    expect(taken.nameKey.equals(Buffer.from(nameKey))).toBe(true);
    expect(taken.keys.map((k) => k.version)).toEqual([3, 1, 7]);
    taken.keys.forEach((k, i) => expect(k.key.equals(Buffer.from(keys[i].key))).toBe(true));
    // The received ArrayBuffers are zeroed once copied.
    for (const k of delivered.slice(1) as ArrayBuffer[]) expect(isZero(k)).toBe(true);

    const extra = [{ version: 9, key: randomBytes(32) }];
    const added = takeAddKeysArgs(marshal(encodeAddKeysArgs({ keys: extra, activeVersion: 9, unavailable: [4] })));
    expect(added.activeVersion).toBe(9);
    expect(added.unavailable).toEqual([4]);
    expect(added.keys).toHaveLength(1);
    expect(added.keys[0].version).toBe(9);
    expect(added.keys[0].key.equals(extra[0].key)).toBe(true);
    expect(takeAddKeysArgs(marshal(encodeAddKeysArgs({ keys: [], unavailable: [2] })))).toEqual({
      keys: [],
      activeVersion: undefined,
      unavailable: [2],
      destroyed: [],
    });

    for (const buf of [taken.nameKey, ...taken.keys.map((k) => k.key), ...added.keys.map((k) => k.key)]) zeroize(buf);
  });
}

test('older formats are rejected: keys inside one object, and (in VS Code) keys inside one array', () => {
  // Plain Uint8Array like the UI sends (a Node Buffer would JSON-serialize differently).
  const nameKey = new Uint8Array(randomBytes(32));
  const key = new Uint8Array(randomBytes(32));
  const inObject = editors.cursor([{ projectId: PROJECT, nameKey, activeVersion: 1, keys: [{ version: 1, key }] }]);
  const arrived = inObject[0] as { nameKey: unknown; keys: Array<{ key: unknown }> };
  expect(arrived.nameKey).not.toBeInstanceOf(ArrayBuffer);
  expect(Object.keys(arrived.nameKey as object)).toHaveLength(32);
  expect(() => takeStartArgs(inObject)).toThrow('nameKey must be 32 bytes');

  const inArray = editors.vscode([{ projectId: PROJECT, activeVersion: 1, versions: [1], ignoredMaxBytes: 0 }, nameKey, [key]]);
  expect(() => takeStartArgs(inArray)).toThrow('every key argument must be key bytes');
  expect(isZero(inArray[1] as ArrayBuffer)).toBe(true);
  expect(() => takeAddKeysArgs(editors.vscode([{ versions: [2] }, [key]]))).toThrow('every key argument must be key bytes');
});

for (const [editor, marshal] of Object.entries(editors)) {
  test(`${editor}: encodeAddKeysArgs carries destroyed versions`, () => {
    const delivered = marshal(encodeAddKeysArgs({ keys: [], unavailable: [2, 5], destroyed: [5] }));
    expect(delivered[0]).toEqual({ versions: [], unavailable: [2, 5], destroyed: [5] });
    expect(takeAddKeysArgs(delivered).destroyed).toEqual([5]);
    expect(takeAddKeysArgs(marshal(encodeAddKeysArgs({ keys: [] }))).destroyed).toEqual([]);
  });
}

test('addKeys rejects destroyed versions that are not unavailable, and zeroes the keys', () => {
  const tooMany = Array.from({ length: MAX_DESTROYED_VERSIONS + 1 }, (_, i) => i);
  const metas: object[] = [
    { versions: [1], unavailable: [2], destroyed: [3] },
    { versions: [1], destroyed: [3] },
    { versions: [1], unavailable: [2], destroyed: 'x' },
    { versions: [1], unavailable: [2], destroyed: [-1] },
    { versions: [1], unavailable: tooMany, destroyed: tooMany },
  ];
  for (const meta of metas) {
    const delivered = editors.cursor([meta, new Uint8Array(randomBytes(32))]);
    expect(() => takeAddKeysArgs(delivered)).toThrow('destroyed');
    expect(isZero(delivered[1] as ArrayBuffer)).toBe(true);
  }
});

test('addKeys returns its own copy of destroyed', () => {
  const meta = { versions: [], unavailable: [2, 3], destroyed: [3] };
  const taken = takeAddKeysArgs([meta]);
  meta.destroyed.push(2);
  expect(taken.destroyed).toEqual([3]);
  expect(taken.destroyed).not.toBe(meta.destroyed);
  const max = Array.from({ length: MAX_DESTROYED_VERSIONS }, (_, i) => i);
  expect(takeAddKeysArgs([{ versions: [], unavailable: max, destroyed: max }]).destroyed).toHaveLength(MAX_DESTROYED_VERSIONS);
});
