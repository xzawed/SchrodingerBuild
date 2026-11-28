// node --test packages/ext-ui/scripts/pinned.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyPinned } from './pinned.mjs';

test('verifyPinned accepts the pinned size and hash only', () => {
  const bytes = Buffer.from('rust-analyzer');
  const pin = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  assert.doesNotThrow(() => verifyPinned(bytes, pin));
  assert.throws(() => verifyPinned(Buffer.from('rust-analyzeR'), pin), /SHA-256/);
  assert.throws(() => verifyPinned(bytes, { ...pin, size: pin.size + 1 }), /size/);
});

test('pinned-resources.json pins the spike-verified rust-analyzer VSIX', () => {
  const pins = JSON.parse(readFileSync(new URL('../pinned-resources.json', import.meta.url), 'utf8'));
  const ra = pins['rust-analyzer-linux-x64.vsix'];
  assert.equal(ra.version, '0.4.3114');
  assert.equal(ra.size, 16952295);
  assert.match(ra.sha256, /^[0-9a-f]{64}$/);
  assert.equal(ra.sha256, '91c6a3129e2ca58fcdae815fe1a285af331befbf353ef0fd111d1f6fa13af3d1');
  assert.match(ra.url, /^https:\/\//);
});

test('every pinned resource is allowed into the VSIX by .vscodeignore', () => {
  const pins = JSON.parse(readFileSync(new URL('../pinned-resources.json', import.meta.url), 'utf8'));
  const ignore = readFileSync(new URL('../.vscodeignore', import.meta.url), 'utf8').split(/\r?\n/);
  for (const name of Object.keys(pins)) assert.ok(ignore.includes(`!resources/${name}`), `${name} is not in .vscodeignore`);
});
