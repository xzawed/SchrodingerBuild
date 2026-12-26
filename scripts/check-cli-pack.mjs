#!/usr/bin/env node
// Checks a packed @sbuild/cli tarball: the guard binaries must keep their execute bit. A Linux host bind-mounts
// them into the build and app containers as the entrypoint, so a 0644 guard makes every container exit 126
// (Docker Desktop on Windows shows files as 0777 and hides it).
// With no argument it packs the CLI the way `pack:cli` does, into a temporary folder (CI `cli-docker`). With one
// argument it checks that tarball instead, so the release workflow checks the file it uploads (roadmap 9.1).
// It also checks that the tarball carries dist/seccomp.json as scripts/lib/seccomp.mjs makes it: every container of
// the CLI starts with that profile, and Docker refuses to start one whose profile it cannot open (seccomp plan Task 3).
// And that the bundle's first line keeps Node from reading the CLI's own options (packages/cli/esbuild.mjs).
// Run after `pnpm --filter @sbuild/cli run build:guard` and `pnpm --filter @sbuild/cli build`.
import { execSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { sbuildSeccompJson } from './lib/seccomp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'packages', 'cli');
const EXECUTABLE = ['package/dist/sbuild.mjs', 'package/dist/guard/sbuild-guard-linux-amd64', 'package/dist/guard/sbuild-guard-linux-arm64'];
const PROFILE = 'package/dist/seccomp.json';
// The licenses of the bundled work (yaml, Go's runtime in the guard, the seccomp profile) ask for it.
const NOTICES = 'package/THIRD_PARTY_NOTICES.md';
const BUNDLE = 'package/dist/sbuild.mjs';
const LAUNCH = '#!/usr/bin/env -S node --\n';

/** name → { mode, data } of every regular file in a (ustar) tarball. */
function tarFiles(tar) {
  const files = new Map();
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const text = (from, to) => header.subarray(from, to).toString('latin1').replace(/\0.*$/s, '');
    const prefix = text(345, 500);
    const name = prefix === '' ? text(0, 100) : `${prefix}/${text(0, 100)}`;
    const size = Number.parseInt(text(124, 136).trim() || '0', 8);
    const type = text(156, 157);
    if (type === '0' || type === '') {
      files.set(name, { mode: Number.parseInt(text(100, 108).trim(), 8), data: tar.subarray(at + 512, at + 512 + size) });
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

const args = process.argv.slice(2);
if (args.length > 1) {
  // A shell glob that matched two tarballs: which one would be uploaded is unclear.
  console.error('usage: check-cli-pack.mjs [tarball]');
  process.exit(2);
}

const out = args.length === 0 ? mkdtempSync(join(tmpdir(), 'sbuild-cli-pack-')) : undefined;
try {
  let tarball = args[0];
  if (out !== undefined) {
    execSync(`pnpm pack --pack-destination "${out}"`, { cwd: CLI, stdio: ['ignore', 'ignore', 'inherit'] });
    const [tgz] = readdirSync(out).filter((f) => f.endsWith('.tgz'));
    if (tgz === undefined) throw new Error('pnpm pack wrote no tarball');
    tarball = join(out, tgz);
  }
  const files = tarFiles(gunzipSync(readFileSync(tarball)));
  let failed = false;
  for (const name of EXECUTABLE) {
    const mode = files.get(name)?.mode;
    const ok = mode !== undefined && (mode & 0o111) === 0o111;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${mode === undefined ? 'missing' : `0${mode.toString(8)}`}`);
    failed ||= !ok;
  }
  const profile = files.get(PROFILE);
  const profileState = profile === undefined ? 'missing' : profile.data.toString('utf8') === sbuildSeccompJson() ? '' : 'differs from the generated profile';
  console.log(`${profileState === '' ? 'ok  ' : 'FAIL'} ${PROFILE}${profileState === '' ? '' : ` ${profileState}`}`);
  const launch = files.get(BUNDLE)?.data.subarray(0, LAUNCH.length).toString('utf8') === LAUNCH;
  console.log(`${launch ? 'ok  ' : 'FAIL'} ${BUNDLE} first line`);
  if (!launch) console.error(`check-cli-pack: the bundle must start with ${LAUNCH.trim()}`);
  const notices = files.has(NOTICES);
  console.log(`${notices ? 'ok  ' : 'FAIL'} ${NOTICES}${notices ? '' : ' missing'}`);
  if (failed) console.error('check-cli-pack: the CLI tarball must mark the files above executable (publishConfig.executableFiles)');
  if (profileState !== '') console.error('check-cli-pack: the CLI tarball must carry dist/seccomp.json as esbuild.mjs writes it');
  if (failed || !launch || !notices || profileState !== '') process.exitCode = 1;
} finally {
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
}
