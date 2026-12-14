import { expect, it } from 'vitest';
import {
  MAX_REPO_OPS,
  OUTBOX_ROOT,
  UI_REPO,
  isEncryptedName,
  isEncryptedRepoPath,
  isEntryId,
  isNonceHex,
  isWellFormedOp,
  parseRepoApplyArgs,
  parseRepoApplyResult,
} from '../src/index.js';

const name = (n: number, last = 'a') => 'a'.repeat(n - 1) + last; // 'a' decodes to zero bits

it('exposes the command id, the outbox root and the op limit', () => {
  expect(UI_REPO).toEqual({ apply: 'sbuild.ui.repo.apply' });
  expect(OUTBOX_ROOT).toBe('/outbox');
  expect(MAX_REPO_OPS).toBe(256);
});

it('isEncryptedName accepts canonical lowercase base32 of 17 to 159 bytes only', () => {
  expect(isEncryptedName(name(28))).toBe(true); // 17 bytes
  expect(isEncryptedName(name(255))).toBe(true); // 159 bytes
  for (const n of [27, 30, 33, 256]) expect(isEncryptedName(name(n))).toBe(false); // impossible lengths
  expect(isEncryptedName(name(28, 'b'))).toBe(false); // nonzero padding bits: not canonical
  for (const s of [name(28).toUpperCase(), `${name(27)}=`, '.git', `.sbtmp-${'a'.repeat(28)}`, `${name(27)}1`]) {
    expect(isEncryptedName(s)).toBe(false);
  }
  for (const v of [undefined, null, 28, ['a'], {}]) expect(isEncryptedName(v)).toBe(false);
});

it('isEncryptedName accepts every length a 17 to 159 byte name can have', () => {
  for (let bytes = 17; bytes <= 159; bytes++) {
    const chars = Math.ceil((bytes * 8) / 5);
    expect(isEncryptedName(name(chars)), `${bytes} bytes`).toBe(true);
  }
  // Each of the 32 symbols is accepted where no padding bits remain (40 chars = 25 bytes exactly).
  for (const ch of 'abcdefghijklmnopqrstuvwxyz234567') expect(isEncryptedName(name(40, ch))).toBe(true);
});

it('isEncryptedRepoPath splits on / and checks every segment', () => {
  expect(isEncryptedRepoPath(`${name(28)}/${name(29)}`)).toBe(true);
  for (const p of ['', `/${name(28)}`, `${name(28)}/`, `${name(28)}//${name(28)}`, `${name(28)}\\${name(28)}`, `${name(28)}/..`]) {
    expect(isEncryptedRepoPath(p)).toBe(false);
  }
  expect(isEncryptedRepoPath(7)).toBe(false);
});

it('isEntryId and isNonceHex take lowercase hex of 32 and 24 characters', () => {
  expect(isEntryId('0123456789abcdef'.repeat(2))).toBe(true);
  for (const v of ['f'.repeat(31), 'f'.repeat(33), 'F'.repeat(32), 'g'.repeat(32), 32]) expect(isEntryId(v)).toBe(false);
  expect(isNonceHex('0123456789ab'.repeat(2))).toBe(true);
  for (const v of ['a'.repeat(23), 'a'.repeat(25), 'A'.repeat(24), 'z'.repeat(24), null]) expect(isNonceHex(v)).toBe(false);
});

it('parseRepoApplyArgs copies the documented shape and drops unknown fields', () => {
  const put = { op: 'put', path: name(28), entry: 'f'.repeat(32), expect: { kind: 'absent' }, extra: 1 };
  expect(parseRepoApplyArgs({ ops: [put], other: true })).toEqual({
    ops: [{ op: 'put', path: name(28), entry: 'f'.repeat(32), expect: { kind: 'absent' } }],
  });
  const nonce = 'a'.repeat(24);
  expect(
    parseRepoApplyArgs({
      ops: [
        { op: 'put', path: name(28), entry: 'e'.repeat(32), expect: { kind: 'nonce', nonce, x: 1 } },
        { op: 'remove', path: name(29), expect: { kind: 'nonce', nonce } },
        { op: 'mkdir', path: name(30 + 1), entry: 'ignored' },
        { op: 'prune', path: name(28) },
      ],
    }),
  ).toEqual({
    ops: [
      { op: 'put', path: name(28), entry: 'e'.repeat(32), expect: { kind: 'nonce', nonce } },
      { op: 'remove', path: name(29), expect: { kind: 'nonce', nonce } },
      { op: 'mkdir', path: name(31) },
      { op: 'prune', path: name(28) },
    ],
  });
  expect(parseRepoApplyArgs({ ops: Array(MAX_REPO_OPS).fill({ op: 'mkdir', path: name(28) }) })?.ops).toHaveLength(MAX_REPO_OPS);
});

it('parseRepoApplyArgs rejects a bad shape: count, kind, types, expect, nonce, shared entry', () => {
  const bad = [
    undefined,
    [],
    { ops: [] },
    { ops: {} },
    { ops: Array(MAX_REPO_OPS + 1).fill({ op: 'mkdir', path: name(28) }) },
    { ops: [null] },
    { ops: [{ op: 'put', path: 7, entry: 'f'.repeat(32), expect: { kind: 'absent' } }] },
    { ops: [{ op: 'put', path: 'x'.repeat(4097), entry: 'f'.repeat(32), expect: { kind: 'absent' } }] },
    { ops: [{ op: 'put', path: '', entry: 'f'.repeat(32), expect: { kind: 'absent' } }] },
    { ops: [{ op: 'put', path: name(28), entry: '', expect: { kind: 'absent' } }] },
    { ops: [{ op: 'put', path: name(28), entry: 'f'.repeat(65), expect: { kind: 'absent' } }] },
    { ops: [{ op: 'put', path: name(28), expect: { kind: 'absent' } }] },
    { ops: [{ op: 'put', path: name(28), entry: 'f'.repeat(32) }] },
    { ops: [{ op: 'put', path: name(28), entry: 'f'.repeat(32), expect: { kind: 'other' } }] },
    { ops: [{ op: 'put', path: name(28), entry: 'f'.repeat(32), expect: { kind: 'nonce', nonce: 'A'.repeat(24) } }] },
    { ops: [{ op: 'remove', path: name(28), expect: { kind: 'absent' } }] },
    { ops: [{ op: 'remove', path: name(28) }] },
    { ops: [{ op: 'mkdir' }] },
    { ops: [{ op: 'rename', path: name(28) }] },
    {
      ops: [
        { op: 'put', path: name(28), entry: 'f'.repeat(32), expect: { kind: 'absent' } },
        { op: 'put', path: name(29), entry: 'f'.repeat(32), expect: { kind: 'absent' } },
      ],
    }, // shared entry
  ];
  for (const raw of bad) expect(parseRepoApplyArgs(raw), JSON.stringify(raw)?.slice(0, 80)).toBeUndefined();
});

it('a bad path or entry id passes the shape check and fails isWellFormedOp', () => {
  const parsed = parseRepoApplyArgs({
    ops: [
      { op: 'put', path: '.git', entry: 'f'.repeat(32), expect: { kind: 'absent' } },
      { op: 'put', path: name(28), entry: 'F'.repeat(32), expect: { kind: 'absent' } },
      { op: 'mkdir', path: `${name(28)}/../x` },
      { op: 'prune', path: name(28) },
    ],
  });
  expect(parsed?.ops.map(isWellFormedOp)).toEqual([false, false, false, true]);
  expect(isWellFormedOp({ op: 'remove', path: `${name(28)}/${name(29)}`, expect: { kind: 'nonce', nonce: 'a'.repeat(24) } })).toBe(true);
  expect(isWellFormedOp({ op: 'put', path: name(28), entry: 'f'.repeat(32), expect: { kind: 'absent' } })).toBe(true);
});

it('parseRepoApplyArgs never throws on hostile input', () => {
  const hostile = new Proxy(
    {},
    {
      get() {
        throw new Error('boom');
      },
      ownKeys() {
        throw new Error('boom');
      },
      getOwnPropertyDescriptor() {
        throw new Error('boom');
      },
    },
  );
  expect(parseRepoApplyArgs(hostile)).toBeUndefined();
  expect(parseRepoApplyArgs({ ops: [hostile] })).toBeUndefined();
  expect(parseRepoApplyArgs({ ops: [Object.create({ op: 'mkdir', path: name(28) })] })).toBeUndefined(); // inherited fields
  expect(parseRepoApplyResult(hostile, 1)).toBeUndefined();
});

it('parseRepoApplyResult checks the count and the kinds', () => {
  expect(parseRepoApplyResult({ results: [{ kind: 'ok' }, { kind: 'ok', levels: 2 }] }, 2)).toEqual({
    results: [{ kind: 'ok' }, { kind: 'ok', levels: 2 }],
  });
  expect(parseRepoApplyResult({ results: [{ kind: 'ok' }] }, 2)).toBeUndefined();
  expect(parseRepoApplyResult({ results: [{ kind: 'rejected' }] }, 1)).toEqual({ results: [{ kind: 'rejected' }] });
  expect(parseRepoApplyResult({ results: [{ kind: 'unknown' }] }, 1)).toBeUndefined();
  expect(parseRepoApplyResult({ results: [{ kind: 'changed', levels: 1 }] }, 1)).toBeUndefined();
  expect(parseRepoApplyResult({ invalid: true }, 3)).toEqual({ invalid: true });
});

it('parseRepoApplyResult takes every result kind and a non-negative integer levels only', () => {
  const kinds = ['ok', 'changed', 'rejected', 'failed', 'no-session'] as const;
  expect(parseRepoApplyResult({ results: kinds.map((kind) => ({ kind, x: 1 })) }, kinds.length)).toEqual({
    results: kinds.map((kind) => ({ kind })),
  });
  expect(parseRepoApplyResult({ results: [{ kind: 'ok', levels: 0 }] }, 1)).toEqual({ results: [{ kind: 'ok', levels: 0 }] });
  for (const levels of [-1, 1.5, '2', Number.NaN, 2 ** 53]) {
    expect(parseRepoApplyResult({ results: [{ kind: 'ok', levels }] }, 1)).toBeUndefined();
  }
  for (const raw of [undefined, { invalid: false }, { invalid: 'yes' }, { results: 'x' }, { results: [null] }]) {
    expect(parseRepoApplyResult(raw, 1)).toBeUndefined();
  }
});
