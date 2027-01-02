import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { checkVsix, expectedResources } from './check-vsix-resources.mjs';
import { IMAGE_DIRS } from './lib/languages.mjs';
import { sbuildSeccompJson } from './lib/seccomp.mjs';

const PROFILE = 'extension/resources/seccomp.json';
const NOTICES = 'extension/THIRD_PARTY_NOTICES.md';
const LICENSE = 'extension/LICENSE.txt';
const TERMS = 'Apache License\nVersion 2.0\n';
const WORKSPACE = 'extension/resources/sbuild-workspace.vsix';
const DOCKERFILE = 'extension/resources/images/dev-go/Dockerfile';
const EXPECTED = { workspaceVersion: '0.3.45', license: TERMS, files: [DOCKERFILE] };

/** A minimal zip: deflated entries, sizes in both headers, then the central directory and its end record. */
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const data = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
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

/** A workspace extension VSIX with this version in its manifest and this license. */
const workspaceVsix = (version, license = TERMS) =>
  zip([['extension/package.json', JSON.stringify({ name: 'sbuild-workspace', version })], ['extension/dist/extension.cjs', ''], ...(license === null ? [] : [[LICENSE, license]])]);

/** Everything a packaged VSIX must carry, with some entries replaced; `undefined` leaves one out. */
function vsix(change = {}) {
  const entries = {
    'extension/package.json': '{}',
    [PROFILE]: sbuildSeccompJson(),
    [NOTICES]: '# Third-party notices\n',
    [LICENSE]: TERMS,
    [WORKSPACE]: workspaceVsix('0.3.45'),
    [DOCKERFILE]: 'FROM x\n',
    ...change,
  };
  return zip(Object.entries(entries).filter(([, data]) => data !== undefined));
}

/** The reason a VSIX is refused. */
function reason(bytes) {
  const r = checkVsix(bytes, EXPECTED);
  assert.equal(r.ok, false);
  return r.reason;
}

test('a VSIX without the profile fails', () => {
  assert.match(reason(vsix({ [PROFILE]: undefined })), /seccomp\.json is missing/);
});

test('a VSIX whose profile differs fails', () => {
  assert.match(reason(vsix({ [PROFILE]: '{"defaultAction":"SCMP_ACT_ALLOW"}\n' })), /differs/);
});

test('a VSIX with everything passes', () => {
  assert.deepEqual(checkVsix(vsix(), EXPECTED), { ok: true });
});

test('a VSIX without the third-party notices fails', () => {
  assert.match(reason(vsix({ [NOTICES]: undefined })), /THIRD_PARTY_NOTICES\.md is missing/);
});

test('a VSIX without the license of the repository, in it or in the workspace extension, fails', () => {
  assert.match(reason(vsix({ [LICENSE]: undefined })), /^extension\/LICENSE\.txt is missing/);
  assert.match(reason(vsix({ [LICENSE]: 'MIT License\n' })), /^extension\/LICENSE\.txt differs/);
  assert.match(reason(vsix({ [WORKSPACE]: workspaceVsix('0.3.45', null) })), /sbuild-workspace\.vsix: extension\/LICENSE\.txt is missing/);
  assert.match(reason(vsix({ [WORKSPACE]: workspaceVsix('0.3.45', 'MIT License\n') })), /sbuild-workspace\.vsix: extension\/LICENSE\.txt differs/);
  // A Windows checkout packages the file with its line endings.
  assert.deepEqual(checkVsix(vsix({ [LICENSE]: TERMS.replaceAll('\n', '\r\n') }), EXPECTED), { ok: true });
});

test('a VSIX that carries the C# extension fails', () => {
  // Its terms do not let us hand it out (C# download design 1).
  assert.match(reason(vsix({ 'extension/resources/csharp-linux-x64.vsix': 'x' })), /csharp-linux-x64\.vsix must not be in it/);
});

test('a non-zip file fails', () => {
  assert.match(reason(Buffer.from('not a zip at all')), /zip/);
});

test('a VSIX without the workspace extension, or with another version of it, fails', () => {
  assert.match(reason(vsix({ [WORKSPACE]: undefined })), /sbuild-workspace\.vsix is missing/);
  assert.match(reason(vsix({ [WORKSPACE]: workspaceVsix('0.3.44') })), /sbuild-workspace\.vsix has version 0\.3\.44, not 0\.3\.45/);
});

test('a VSIX whose workspace extension cannot be read fails', () => {
  for (const bad of ['not a zip at all', zip([['extension/dist/extension.cjs', '']]), zip([['extension/package.json', '{']])]) {
    assert.match(reason(vsix({ [WORKSPACE]: bad })), /sbuild-workspace\.vsix could not be read/);
  }
});

test('a VSIX without a file of an image folder fails', () => {
  assert.match(reason(vsix({ [DOCKERFILE]: undefined })), /images\/dev-go\/Dockerfile is missing/);
});

test('the expected resources are the bundled VSIX files and every file of every image folder', () => {
  const { workspaceVersion, license, files } = expectedResources();
  assert.match(license, /Apache License\s+Version 2\.0/);
  assert.equal(workspaceVersion, JSON.parse(readFileSync(new URL('../packages/ext-workspace/package.json', import.meta.url), 'utf8')).version);
  for (const target of ['x64', 'arm64']) assert.ok(files.includes(`extension/resources/rust-analyzer-linux-${target}.vsix`), target);
  assert.ok(!files.includes('extension/resources/csharp-linux-x64.vsix'));
  for (const dir of IMAGE_DIRS) assert.ok(files.some((path) => path.startsWith(`extension/resources/images/${dir}/`)), dir);
  for (const path of ['common/sbuild-watch', 'dev-rust/lldb-dap', 'dev-target/sbuild-path.sh']) assert.ok(files.includes(`extension/resources/images/${path}`), path);
});
