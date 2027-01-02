#!/usr/bin/env node
// Checks a packaged sbuild-ui VSIX: it must carry resources/seccomp.json, generated from the pinned upstream profile,
// and THIRD_PARTY_NOTICES.md, which the licenses of the bundled work ask for; the sbuild-workspace VSIX with this
// checkout's version, the bundled third-party VSIX files and every file of the image folders. Both extensions must
// carry the repository's LICENSE.
// It must not carry the C# extension: the terms of a component in it do not let us hand it out (C# download design 1).
// Without the profile Docker cannot open it and every edit session fails to start (seccomp plan Task 2). A line in
// .vscodeignore alone does not show that the file reached the archive, so this reads the zip itself.
// Usage: node scripts/check-vsix-resources.mjs [vsix]   (default packages/ext-ui/dist/sbuild-ui.vsix; CI, release-vsix)
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { IMAGE_DIRS } from './lib/languages.mjs';
import { SECCOMP_FILE, sbuildSeccompJson } from './lib/seccomp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = `extension/resources/${SECCOMP_FILE}`;
// vsce keeps the file's name for anything but the readme, changelog and license.
const NOTICES = 'extension/THIRD_PARTY_NOTICES.md';
// The copy that scripts/copy-license.mjs makes for vsce, under the name vsce gives it.
const LICENSE = 'extension/LICENSE.txt';
const FORBIDDEN = 'extension/resources/csharp-linux-x64.vsix';
const WORKSPACE = 'extension/resources/sbuild-workspace.vsix';

/** name -> { method, compressed, localOffset } from the central directory. No zip64: a VSIX stays far below 4 GiB. */
function centralDirectory(bytes) {
  const min = Math.max(0, bytes.length - 0xffff - 22);
  let end = -1;
  for (let at = bytes.length - 22; at >= min; at -= 1) {
    if (bytes.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) return undefined;
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== 0x02014b50) return undefined;
    const nameLength = bytes.readUInt16LE(at + 28);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    entries.set(name, {
      method: bytes.readUInt16LE(at + 10),
      compressed: bytes.readUInt32LE(at + 20),
      localOffset: bytes.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return entries;
}

function entryData(bytes, entry) {
  const at = entry.localOffset;
  if (bytes.readUInt32LE(at) !== 0x04034b50) throw new Error('bad local header');
  const start = at + 30 + bytes.readUInt16LE(at + 26) + bytes.readUInt16LE(at + 28);
  const raw = bytes.subarray(start, start + entry.compressed);
  if (entry.method === 0) return raw;
  if (entry.method === 8) return inflateRawSync(raw);
  throw new Error(`compression method ${entry.method}`);
}

/** The version in the manifest of the workspace extension's own VSIX. */
function workspaceVersionOf(bytes) {
  const manifest = centralDirectory(bytes)?.get('extension/package.json');
  if (manifest === undefined) throw new Error('no manifest');
  return JSON.parse(entryData(bytes, manifest).toString('utf8')).version;
}

/** Why a VSIX does not carry this license; line endings aside, as a Windows checkout may have its own. */
function licenseReason(bytes, license) {
  const lf = (text) => text.replaceAll('\r\n', '\n');
  const entry = centralDirectory(bytes)?.get(LICENSE);
  if (entry === undefined) return `${LICENSE} is missing`;
  return lf(entryData(bytes, entry).toString('utf8')) === lf(license) ? undefined : `${LICENSE} differs from the repository's LICENSE`;
}

/**
 * The license, and what copy-resources.mjs puts into resources/ from this checkout.
 * @returns {{ workspaceVersion: string, license: string, files: string[] }} files = entry names in the VSIX
 */
export function expectedResources() {
  const json = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));
  const pins = Object.entries(json('packages/ext-ui/pinned-resources.json')).filter(([, pin]) => pin.bundled);
  const images = join(ROOT, 'images');
  const imageFiles = IMAGE_DIRS.flatMap((dir) =>
    readdirSync(join(images, dir), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => `images/${relative(images, join(entry.parentPath, entry.name)).split(sep).join('/')}`),
  );
  return {
    workspaceVersion: json('packages/ext-workspace/package.json').version,
    license: readFileSync(join(ROOT, 'LICENSE'), 'utf8'),
    files: [...pins.map(([name]) => name), ...imageFiles].map((path) => `extension/resources/${path}`),
  };
}

/**
 * @param {Buffer} bytes the VSIX
 * @param {{ workspaceVersion: string, license: string, files: string[] }} expected
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkVsix(bytes, expected) {
  let entries;
  try {
    entries = centralDirectory(bytes);
  } catch {
    entries = undefined;
  }
  if (entries === undefined) return { ok: false, reason: 'not a zip archive (no readable central directory)' };
  const entry = entries.get(ENTRY);
  if (entry === undefined) return { ok: false, reason: `${ENTRY} is missing` };
  let text;
  try {
    text = entryData(bytes, entry).toString('utf8');
  } catch (err) {
    return { ok: false, reason: `${ENTRY} could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (text !== sbuildSeccompJson()) return { ok: false, reason: `${ENTRY} differs from the generated profile` };
  if (!entries.has(NOTICES)) return { ok: false, reason: `${NOTICES} is missing` };
  const license = licenseReason(bytes, expected.license);
  if (license !== undefined) return { ok: false, reason: license };
  if (entries.has(FORBIDDEN)) return { ok: false, reason: `${FORBIDDEN} must not be in it` };
  for (const name of [WORKSPACE, ...expected.files]) if (!entries.has(name)) return { ok: false, reason: `${name} is missing` };
  let version;
  let workspaceLicense;
  try {
    const workspace = entryData(bytes, entries.get(WORKSPACE));
    version = workspaceVersionOf(workspace);
    workspaceLicense = licenseReason(workspace, expected.license);
  } catch (err) {
    return { ok: false, reason: `${WORKSPACE} could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (version !== expected.workspaceVersion) return { ok: false, reason: `${WORKSPACE} has version ${version}, not ${expected.workspaceVersion}` };
  if (workspaceLicense !== undefined) return { ok: false, reason: `${WORKSPACE}: ${workspaceLicense}` };
  return { ok: true };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length > 1) {
    console.error('usage: check-vsix-resources.mjs [vsix]');
    process.exit(2);
  }
  const file = args[0] ?? join(ROOT, 'packages', 'ext-ui', 'dist', 'sbuild-ui.vsix');
  const expected = expectedResources();
  const result = checkVsix(readFileSync(file), expected);
  if (!result.ok) {
    console.error(`check-vsix-resources: ${result.reason}`);
    process.exit(1);
  }
  console.log(`check-vsix-resources: ok (sbuild-workspace ${expected.workspaceVersion}, ${expected.files.length} pinned and image files)`);
}
