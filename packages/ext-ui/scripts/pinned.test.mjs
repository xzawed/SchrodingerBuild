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
  assert.equal(ra.bundled, true);
});

// M5 language design 7: the C# fork for VS Code, which its marketplace does not carry. Size from the download's
// Content-Length, hash from Open VSX's .sha256 (2026-12-12); the M5-B4 plan's image check 4 got the same bytes.
// Not in our VSIX: the terms of a component in it do not let us hand it out (C# download design 1).
test('pinned-resources.json pins the C# fork VSIX for VS Code, which the editor downloads', () => {
  const pins = JSON.parse(readFileSync(new URL('../pinned-resources.json', import.meta.url), 'utf8'));
  assert.deepEqual(pins['csharp-linux-x64.vsix'], {
    version: '11.10.5-ga83ff0cc93',
    size: 82044996,
    sha256: '18a4d1596add3361f2805f49ec3cf503cbda8c1c32a68cacfa1d26f4ebd637da',
    url: 'https://open-vsx.org/api/muhammad-sammy/csharp/linux-x64/11.10.5-ga83ff0cc93/file/muhammad-sammy.csharp-11.10.5-ga83ff0cc93@linux-x64.vsix',
    bundled: false,
  });
});

// Seccomp plan Task 2: without the profile every session start fails (Docker cannot open it).
test('the seccomp profile is allowed into the VSIX by .vscodeignore', () => {
  const ignore = readFileSync(new URL('../.vscodeignore', import.meta.url), 'utf8').split(/\r?\n/);
  assert.ok(ignore.includes('!resources/seccomp.json'), 'resources/seccomp.json is not in .vscodeignore');
});

test('the bundled resources, and only they, are allowed into the VSIX by .vscodeignore', () => {
  const pins = JSON.parse(readFileSync(new URL('../pinned-resources.json', import.meta.url), 'utf8'));
  const ignore = readFileSync(new URL('../.vscodeignore', import.meta.url), 'utf8').split(/\r?\n/);
  for (const [name, pin] of Object.entries(pins)) {
    assert.equal(typeof pin.bundled, 'boolean', `${name} does not say whether it is bundled`);
    assert.equal(ignore.includes(`!resources/${name}`), pin.bundled, `${name} and .vscodeignore disagree`);
    // An environment variable names a local copy for packaging; nothing else reads it.
    if (!pin.bundled) assert.equal(pin.env, undefined, name);
  }
  assert.deepEqual(ignore.filter((line) => line.endsWith('.vsix')).sort(), ['!resources/rust-analyzer-linux-x64.vsix', '!resources/sbuild-workspace.vsix']);
});
