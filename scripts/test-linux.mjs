#!/usr/bin/env node
// Runs the @sbuild/sync and sbuild-workspace Vitest suites in a Linux container (node:22-bookworm), so the tests
// that skip on win32 (symbolic links) run from a Windows host too. The repository is mounted read-only at /src and
// copied to /w inside the container without node_modules, dist, resources and .git; dependencies are installed
// there. Nothing is written to the host: the container is --rm and no named volume is created.
//
//   node scripts/test-linux.mjs     prints each package's exit code and Vitest summary; exits 1 if any failed
//
// SBUILD_BUILD_PROXY (e.g. http://http.docker.internal:3128) is passed to the container as proxy environment variables.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE = 'node:22-bookworm';
const PACKAGES = ['@sbuild/sync', 'sbuild-workspace'];

const INNER = `set -eu
mkdir /w
tar -C /src --exclude=node_modules --exclude=dist --exclude=resources --exclude=.git -cf - . | tar -C /w -xf -
cd /w
corepack enable
if ! pnpm install --frozen-lockfile > /tmp/install.log 2>&1; then
  echo "@@install-failed"
  tail -n 40 /tmp/install.log
  exit 2
fi
for pkg in ${PACKAGES.join(' ')}; do
  set +e
  pnpm --filter "$pkg" exec vitest run > /tmp/vitest.log 2>&1
  code=$?
  set -e
  echo "@@begin $pkg $code"
  cat /tmp/vitest.log
  echo "@@end"
done
`;

function fail(message) {
  console.error(`test-linux: ${message}`);
  process.exit(1);
}

function docker(args, inherit = false) {
  return spawnSync('docker', args, {
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  });
}

if (docker(['image', 'inspect', IMAGE]).status !== 0) {
  console.log(`pulling ${IMAGE}`);
  if (docker(['pull', IMAGE], true).status !== 0) fail(`docker pull ${IMAGE} failed`);
}

const proxy = process.env.SBUILD_BUILD_PROXY;
const proxyEnv = proxy ? ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].flatMap((n) => ['-e', `${n}=${proxy}`]) : [];
const t0 = Date.now();
console.log(`running in ${IMAGE}${proxy ? ' (proxy from SBUILD_BUILD_PROXY)' : ''}`);
const run = docker([
  'run', '--rm',
  '--mount', `type=bind,source=${ROOT},target=/src,readonly`,
  '-e', 'CI=1', '-e', 'NO_COLOR=1', '-e', 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
  ...proxyEnv,
  IMAGE, 'sh', '-c', INNER,
]);
if (run.error) fail(`docker run: ${run.error.message}`);

const lines = run.stdout.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
if (lines.includes('@@install-failed')) {
  console.log(lines.slice(lines.indexOf('@@install-failed') + 1).join('\n'));
  fail('pnpm install failed in the container');
}

let failed = false;
const seen = new Set();
for (let i = 0; i < lines.length; i++) {
  const m = /^@@begin (\S+) (\d+)$/.exec(lines[i]);
  if (!m) continue;
  const [, pkg, code] = m;
  seen.add(pkg);
  const body = [];
  for (i++; i < lines.length && lines[i] !== '@@end'; i++) body.push(lines[i]);
  console.log(`${pkg}: exit ${code}`);
  for (const line of body) if (/^\s*(Test Files|Tests|Duration)\s/.test(line)) console.log(`  ${line.trim()}`);
  if (code !== '0') {
    failed = true;
    for (const line of body) if (/^\s*(FAIL|×)\s/.test(line)) console.log(`  ${line.trim()}`);
  }
}
const missing = PACKAGES.filter((p) => !seen.has(p));
if (missing.length > 0 || run.status !== 0) {
  console.log(run.stderr.split(/\r?\n/).slice(-20).join('\n'));
  fail(`container exited ${run.status}${missing.length > 0 ? `; no result for ${missing.join(', ')}` : ''}`);
}
console.log(`total ${Math.round((Date.now() - t0) / 1000)} s`);
if (failed) process.exit(1);
