import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { checkVsix } from './check-vsix-resources.mjs';
import { sbuildSeccompJson } from './lib/seccomp.mjs';

const PROFILE = 'extension/resources/seccomp.json';
const NOTICES = 'extension/THIRD_PARTY_NOTICES.md';

/** A minimal zip: deflated entries, sizes in both headers, then the central directory and its end record. */
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text, 'utf8');
    const packed = deflateRawSync(data);
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test('a VSIX without the profile fails', () => {
  const r = checkVsix(zip([['extension/package.json', '{}']]));
  assert.equal(r.ok, false);
  assert.match(r.reason, /seccomp\.json/);
});

test('a VSIX whose profile differs fails', () => {
  const r = checkVsix(zip([['extension/package.json', '{}'], [PROFILE, '{"defaultAction":"SCMP_ACT_ALLOW"}\n']]));
  assert.equal(r.ok, false);
  assert.match(r.reason, /differs/);
});

test('a VSIX with the generated profile passes', () => {
  assert.deepEqual(checkVsix(zip([['extension/package.json', '{}'], [PROFILE, sbuildSeccompJson()], [NOTICES, '# Third-party notices\n']])), { ok: true });
});

test('a VSIX without the third-party notices fails', () => {
  const r = checkVsix(zip([['extension/package.json', '{}'], [PROFILE, sbuildSeccompJson()]]));
  assert.equal(r.ok, false);
  assert.match(r.reason, /THIRD_PARTY_NOTICES\.md is missing/);
});

test('a VSIX that carries the C# extension fails', () => {
  // Its terms do not let us hand it out (C# download design 1).
  const r = checkVsix(zip([[PROFILE, sbuildSeccompJson()], [NOTICES, '# x\n'], ['extension/resources/csharp-linux-x64.vsix', 'x']]));
  assert.equal(r.ok, false);
  assert.match(r.reason, /csharp-linux-x64\.vsix must not be in it/);
});

test('a non-zip file fails', () => {
  const r = checkVsix(Buffer.from('not a zip at all'));
  assert.equal(r.ok, false);
  assert.match(r.reason, /zip/);
});
