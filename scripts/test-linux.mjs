#!/usr/bin/env node
// Runs the @sbuild/sync, sbuild-workspace and @sbuild/cli Vitest suites in a Linux container (node:22-bookworm), so
// the tests that skip on win32 (symbolic links, file modes) run from a Windows host too. The repository is mounted read-only at /src and
// copied to /w inside the container without node_modules, dist, resources, .git, .env, secrets, .worktrees,
// .superpowers and .vscode-test; dependencies are installed there. Nothing is written to the host: the container is --rm and no named
// volume is created.
//
//   node scripts/test-linux.mjs     prints each package's exit code and Vitest summary; exits 1 if any package
//                                   failed or skipped a test
//
// SBUILD_BUILD_PROXY (e.g. http://http.docker.internal:3128) is passed to the container as proxy environment variables.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE = 'node:22-bookworm';
const PACKAGES = ['@sbuild/sync', 'sbuild-workspace', '@sbuild/cli'];
const EXCLUDES = ['node_modules', 'dist', 'resources', '.git', '.env', 'secrets', '.worktrees', '.superpowers', '.vscode-test'];
const PROXY_NAMES = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'];
const TAIL = 60;

const INNER = `set -euo pipefail
mkdir /w
if ! tar -C /src ${EXCLUDES.map((e) => `--exclude=${e}`).join(' ')} -cf /tmp/src.tar . 2> /tmp/tar.log \\
  || ! tar -C /w -xf /tmp/src.tar 2>> /tmp/tar.log; then
  echo "@@copy-failed"
  tail -n 20 /tmp/tar.log
  exit 3
fi
rm /tmp/src.tar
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

const proxy = process.env.SBUILD_BUILD_PROXY || undefined;
const redact = (text) => (proxy === undefined ? text : text.replaceAll(proxy, '<SBUILD_BUILD_PROXY>'));

function fail(message) {
  console.error(`test-linux: ${message}`);
  process.exit(1);
}

function docker(args, { inherit = false, env } = {}) {
  return spawnSync('docker', args, {
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
    env: env === undefined ? process.env : { ...process.env, ...env },
  });
}

const version = docker(['version', '--format', '{{.Server.Version}}']);
if (version.error?.code === 'ENOENT') fail('docker is not installed or not on PATH');
if (version.error || version.status !== 0) fail('the Docker daemon is not reachable (is Docker running?)');

if (docker(['image', 'inspect', IMAGE]).status !== 0) {
  console.log(`pulling ${IMAGE}`);
  if (docker(['pull', IMAGE], { inherit: true }).status !== 0) fail(`docker pull ${IMAGE} failed`);
}

const t0 = Date.now();
console.log(`running in ${IMAGE}${proxy ? ' (proxy from SBUILD_BUILD_PROXY)' : ''}`);
const run = docker(
  [
    // A test ends a process with SIGQUIT, and WSL sends a core dump to the host unless the limit is 1.
    'run', '--rm', '--init', '--ulimit', 'core=1',
    '--mount', `type=bind,"source=${ROOT.replaceAll('"', '""')}",target=/src,readonly`,
    '-e', 'CI=1', '-e', 'NO_COLOR=1', '-e', 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
    ...(proxy ? PROXY_NAMES.flatMap((n) => ['-e', n]) : []),
    IMAGE, 'bash', '-c', INNER,
  ],
  { env: proxy ? Object.fromEntries(PROXY_NAMES.map((n) => [n, proxy])) : undefined },
);
if (run.error) fail(`docker run: ${run.error.message}`);

const lines = run.stdout.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
for (const [marker, what] of [['@@copy-failed', 'copying the repository'], ['@@install-failed', 'pnpm install']]) {
  if (lines.includes(marker)) {
    console.log(redact(lines.slice(lines.indexOf(marker) + 1).join('\n')));
    fail(`${what} failed in the container (exit ${run.status})`);
  }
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
  const summary = body.filter((line) => /^\s*(Test Files|Tests|Duration)\s/.test(line)).map((line) => line.trim());
  for (const line of summary) console.log(`  ${line}`);
  const skipped = summary.some((line) => /^(Test Files|Tests)\s.*\b\d+ skipped\b/.test(line));
  if (code !== '0' || summary.length === 0) {
    failed = true;
    console.log(`  --- last ${TAIL} lines of the Vitest output ---`);
    console.log(redact(body.slice(-TAIL).join('\n')));
  } else if (skipped) {
    failed = true;
    console.log('  FAILED: tests were skipped; on Linux every test is expected to run');
  }
}
const missing = PACKAGES.filter((p) => !seen.has(p));
if (missing.length > 0 || run.status !== 0) {
  console.log(redact(run.stderr.split(/\r?\n/).slice(-20).join('\n')));
  fail(`container exited ${run.status}${missing.length > 0 ? `; no result for ${missing.join(', ')}` : ''}`);
}
console.log(`total ${Math.round((Date.now() - t0) / 1000)} s`);
if (failed) process.exit(1);
