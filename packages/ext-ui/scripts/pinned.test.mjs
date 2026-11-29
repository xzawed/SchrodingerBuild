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

// The last stable release whose engines.vscode (^1.93.0) Cursor 3.29.9 (VS Code 1.128) accepts. 0.3.3121 and every
// 0.4.3115+ need ^1.144. Size and hash are the same on Open VSX and on the GitHub release 2026-11-09.
test('pinned-resources.json pins the last stable rust-analyzer VSIX Cursor can install', () => {
  const pins = JSON.parse(readFileSync(new URL('../pinned-resources.json', import.meta.url), 'utf8'));
  const ra = pins['rust-analyzer-linux-x64.vsix'];
  assert.match(ra.version, /^0\.3\.\d+$/, 'rust-analyzer releases stable builds as 0.3.x; 0.4.x are nightlies');
  assert.equal(ra.version, '0.3.3113');
  assert.equal(ra.size, 16947595);
  assert.equal(ra.sha256, 'c61de3efb461118516d4c523713baffca1fbdf8255e43fbb1a6c3dd709dab895');
  assert.match(ra.url, /^https:\/\//);
});

test('every pinned resource is allowed into the VSIX by .vscodeignore', () => {
  const pins = JSON.parse(readFileSync(new URL('../pinned-resources.json', import.meta.url), 'utf8'));
  const ignore = readFileSync(new URL('../.vscodeignore', import.meta.url), 'utf8').split(/\r?\n/);
  for (const name of Object.keys(pins)) assert.ok(ignore.includes(`!resources/${name}`), `${name} is not in .vscodeignore`);
});
