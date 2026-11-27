import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wsBumpVerdict } from './ws-bump.mjs';

test('a bundle input with the same version fails', () => {
  assert.deepEqual(wsBumpVerdict(['packages/sync/src/engine.ts'], '0.3.3', '0.3.3'), {
    ok: false,
    inputs: ['packages/sync/src/engine.ts'],
    reason: 'bundle inputs changed but the version is unchanged (0.3.3)',
  });
});

test('a bundle input with a higher version passes', () => {
  assert.deepEqual(wsBumpVerdict(['packages/sync/src/engine.ts'], '0.3.3', '0.3.4'), {
    ok: true,
    inputs: ['packages/sync/src/engine.ts'],
  });
});

test('tests and docs are not bundle inputs', () => {
  assert.deepEqual(
    wsBumpVerdict(['packages/sync/test/x.test.ts', 'docs/x.md'], '0.3.3', '0.3.3'),
    { ok: true, inputs: [] },
  );
});

test('a lower version fails', () => {
  assert.deepEqual(wsBumpVerdict(['packages/sync/src/engine.ts'], '0.3.4', '0.3.3'), {
    ok: false,
    inputs: ['packages/sync/src/engine.ts'],
    reason: 'workspace extension version was lowered: 0.3.4 -> 0.3.3',
  });
});

test('the workspace package manifest alone is not a bundle input', () => {
  assert.deepEqual(wsBumpVerdict(['packages/ext-workspace/package.json'], '0.3.3', '0.3.3'), {
    ok: true,
    inputs: [],
  });
});

test('versions compare numerically, so 0.3.10 is newer than 0.3.9', () => {
  assert.deepEqual(wsBumpVerdict(['packages/sync/src/engine.ts'], '0.3.9', '0.3.10'), {
    ok: true,
    inputs: ['packages/sync/src/engine.ts'],
  });
});

test('a malformed head version fails', () => {
  assert.deepEqual(wsBumpVerdict(['packages/sync/src/engine.ts'], '0.3.3', '0.3'), {
    ok: false,
    inputs: ['packages/sync/src/engine.ts'],
    reason: "malformed workspace extension version: head '0.3'",
  });
});

test('a malformed base version fails', () => {
  assert.deepEqual(wsBumpVerdict([], '0.3', '0.3.4'), {
    ok: false,
    inputs: [],
    reason: "malformed workspace extension version: base '0.3'",
  });
});

test('bundle input roots match sources and listed manifests only', () => {
  const matched = [
    'packages/ext-workspace/src/extension.ts',
    'packages/ext-workspace/esbuild.mjs',
    'packages/crypto/src/x.ts',
    'packages/ext-protocol/src/index.ts',
    'packages/sync/package.json',
  ];
  const ignored = [
    'packages/ext-workspace/test/a.test.ts',
    'packages/server/src/main.ts',
    'packages/crypto/test/x.test.ts',
  ];
  assert.deepEqual(wsBumpVerdict([...matched, ...ignored], '0.3.3', '0.3.4'), {
    ok: true,
    inputs: matched,
  });
  assert.deepEqual(wsBumpVerdict(ignored, '0.3.3', '0.3.3'), {
    ok: true,
    inputs: [],
  });
});
