// check-cli-pack.mjs with a tarball argument checks that file, so the release workflow checks the tarball it uploads.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { sbuildSeccompJson } from './lib/seccomp.mjs';

const SCRIPT = fileURLToPath(new URL('./check-cli-pack.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'sbuild-check-cli-pack-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** One ustar entry: a 512-byte header, then the content padded to 512 bytes (tarModes steps by that). */
function entry(name, mode, content = '#!/bin/sh\n') {
  const body = Buffer.from(content);
  const header = Buffer.alloc(512);
  const put = (text, at, len) => header.write(text.padEnd(len, '\0').slice(0, len), at, 'latin1');
  put(name, 0, 100);
  put(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8);
  put('0000000\0', 108, 8);
  put('0000000\0', 116, 8);
  put(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12);
  put('00000000000\0', 136, 12);
  put('0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of header) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  body.copy(padded);
  return Buffer.concat([header, padded]);
}

let n = 0;
function tarball(entries) {
  const file = join(dir, `t${n++}.tgz`);
  writeFileSync(file, gzipSync(Buffer.concat([...entries.map(([name, mode, content]) => entry(name, mode, content)), Buffer.alloc(1024)])));
  return file;
}

const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

const LAUNCH = '#!/usr/bin/env -S node --\n';
const BIN = ['package/dist/sbuild.mjs', 0o755, LAUNCH];
const AMD64 = 'package/dist/guard/sbuild-guard-linux-amd64';
const ARM64 = 'package/dist/guard/sbuild-guard-linux-arm64';
// Seccomp plan Task 3: every container of the CLI starts with this file; without it each one fails.
const PROFILE = ['package/dist/seccomp.json', 0o644, sbuildSeccompJson()];
const NOTICES = ['package/THIRD_PARTY_NOTICES.md', 0o644, '# Third-party notices\n'];

test('a tarball with executable guards and the generated profile passes', () => {
  const r = run(tarball([BIN, [AMD64, 0o755], [ARM64, 0o755], PROFILE, NOTICES]));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.split('\n').filter((l) => l.startsWith('ok  ')).length, 6);
});

test('a bundle whose first line lets Node read the CLI\'s own options fails', () => {
  const r = run(tarball([[BIN[0], 0o755, '#!/usr/bin/env node\n'], [AMD64, 0o755], [ARM64, 0o755], PROFILE, NOTICES]));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAIL package\/dist\/sbuild\.mjs first line$/m);
});

test('a tarball without the seccomp profile fails', () => {
  const r = run(tarball([BIN, [AMD64, 0o755], [ARM64, 0o755], NOTICES]));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAIL package\/dist\/seccomp\.json missing$/m);
});

test('a tarball whose seccomp profile differs from the generated one fails', () => {
  const r = run(tarball([BIN, [AMD64, 0o755], [ARM64, 0o755], [PROFILE[0], 0o644, '{"defaultAction":"SCMP_ACT_ALLOW"}\n'], NOTICES]));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAIL package\/dist\/seccomp\.json differs from the generated profile$/m);
});

test('a tarball without the third-party notices fails', () => {
  const r = run(tarball([BIN, [AMD64, 0o755], [ARM64, 0o755], PROFILE]));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAIL package\/THIRD_PARTY_NOTICES\.md missing$/m);
});

test('a guard without the execute bit fails', () => {
  const r = run(tarball([BIN, [AMD64, 0o755], [ARM64, 0o644], PROFILE, NOTICES]));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAIL package\/dist\/guard\/sbuild-guard-linux-arm64 0644$/m);
});

test('a missing guard fails', () => {
  const r = run(tarball([BIN, [AMD64, 0o755], PROFILE, NOTICES]));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAIL package\/dist\/guard\/sbuild-guard-linux-arm64 missing$/m);
});

test('two tarball arguments are refused', () => {
  const t = tarball([BIN, [AMD64, 0o755], [ARM64, 0o755]]);
  const r = run(t, t);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: check-cli-pack\.mjs \[tarball\]/);
});
