#!/usr/bin/env node
// Packs @sbuild/cli the way `pack:cli` does and checks the tarball: the guard binaries must keep their
// execute bit. A Linux host bind-mounts them into the build and app containers as the entrypoint, so a
// 0644 guard makes every container exit 126 (Docker Desktop on Windows shows files as 0777 and hides it).
// Run after `pnpm --filter @sbuild/cli run build:guard` and `pnpm --filter @sbuild/cli build`.
import { execSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'packages', 'cli');
const EXECUTABLE = ['package/dist/sbuild.mjs', 'package/dist/guard/sbuild-guard-linux-amd64', 'package/dist/guard/sbuild-guard-linux-arm64'];

/** name → mode of every regular file in a (ustar) tarball. */
function tarModes(tar) {
  const modes = new Map();
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const text = (from, to) => header.subarray(from, to).toString('latin1').replace(/\0.*$/s, '');
    const prefix = text(345, 500);
    const name = prefix === '' ? text(0, 100) : `${prefix}/${text(0, 100)}`;
    const size = Number.parseInt(text(124, 136).trim() || '0', 8);
    const type = text(156, 157);
    if (type === '0' || type === '') modes.set(name, Number.parseInt(text(100, 108).trim(), 8));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return modes;
}

const out = mkdtempSync(join(tmpdir(), 'sbuild-cli-pack-'));
try {
  execSync(`pnpm pack --pack-destination "${out}"`, { cwd: CLI, stdio: ['ignore', 'ignore', 'inherit'] });
  const [tgz] = readdirSync(out).filter((f) => f.endsWith('.tgz'));
  if (tgz === undefined) throw new Error('pnpm pack wrote no tarball');
  const modes = tarModes(gunzipSync(readFileSync(join(out, tgz))));
  let failed = false;
  for (const name of EXECUTABLE) {
    const mode = modes.get(name);
    const ok = mode !== undefined && (mode & 0o111) === 0o111;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${mode === undefined ? 'missing' : `0${mode.toString(8)}`}`);
    failed ||= !ok;
  }
  if (failed) {
    console.error('check-cli-pack: the CLI tarball must mark the files above executable (publishConfig.executableFiles)');
    process.exitCode = 1;
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
