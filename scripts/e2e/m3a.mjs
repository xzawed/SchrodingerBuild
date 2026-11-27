#!/usr/bin/env node
// M3-A measurement (plan docs/superpowers/plans/2026-11-27-m3a-sealed-build-run.md Task 10): the
// examples/ project (targets rust, go, python) sealed by `sbuild build` and run by `sbuild run` against
// the on-prem stack of onprem.mjs.
//
// One process does all of it, so the canary lives only in this process's memory: the copy of
// examples/ gets its canary in memory and is encrypted there, and only ciphertext reaches the disk.
// Results go to %TEMP%\sbuild-e2e\m3a.jsonl as counts, booleans, codes, hashes and times. Never a
// canary, a key, a token, a password, an OTP or a source file name.
//
//   node scripts/e2e/onprem.mjs up                       first: server, admin, dev1, dev2, a project
//   pnpm build && pnpm --filter @sbuild/cli run build:guard
//   node scripts/e2e/m3a.mjs run [--targets rust,go,python] [--r9 <path>,...] [--hold] [--testbed <owner/name>]
//   node scripts/e2e/m3a.mjs r9 --paths expired --refresh-ttl <s>   after onprem.mjs env REFRESH_TOKEN_TTL_SEC=<s>
//   node scripts/e2e/m3a.mjs clean                      the e2e project's containers, volumes, env images, work folder
//
// --r9 paths: revoked, unreachable, cli-exit, cli-hang. `expired` runs on its own afterwards: a short
// refresh TTL would also end the builds of `run`.
// --hold: after R3, runs the apps again and waits for %TEMP%\sbuild-e2e\m3a\release, for a browser
// check of R2. After R3, because a browser keeps what it shows.
import { execFile, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = join(tmpdir(), 'sbuild-e2e');
const ACCOUNTS_FILE = join(OUT_DIR, 'accounts.json');
const TOTP_STEPS_FILE = join(OUT_DIR, 'totp-steps.json');
const WORK = join(OUT_DIR, 'm3a');
const STATE_FILE = join(WORK, 'state.json');
const RELEASE_FILE = join(WORK, 'release');
const RESULTS = join(OUT_DIR, 'm3a.jsonl');
const BASE = 'http://127.0.0.1:8080';
const CLI = join(ROOT, 'packages', 'cli', 'dist', 'sbuild.mjs');
const EXAMPLES = join(ROOT, 'examples');
const PLACEHOLDER = '__SBUILD_CANARY__';
const PORTS = { rust: 8081, go: 8082, python: 8083 };
/** File names inside each target's bundle (R1 looks for them in its bytes). */
const ARTIFACT_NAMES = { rust: ['sbuild-example-rust'], go: ['server'], python: ['__main__.py', 'six.py'] };
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (line) => console.log(`${new Date().toISOString()} ${line}`);
const results = { pass: 0, fail: 0 };

function fail(message) {
  console.error(`m3a: ${message}`);
  process.exit(1);
}

function record(entry) {
  appendFileSync(RESULTS, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  if (entry.pass === true) results.pass++;
  if (entry.pass === false) results.fail++;
  say(`${entry.id}: ${entry.pass === undefined ? '' : entry.pass ? 'PASS' : 'FAIL'} ${entry.note ?? ''}`.trimEnd());
}

// ---- accounts and OTP (shared with onprem.mjs: the server refuses a reused time step) -----------

function readAccounts() {
  if (!existsSync(ACCOUNTS_FILE)) fail(`${ACCOUNTS_FILE} is missing: run node scripts/e2e/onprem.mjs up first`);
  return JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8'));
}

function base32Decode(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of text.replace(/=+$/, '').toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function hotp(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const currentStep = () => Math.floor(Date.now() / 30_000);
const readSteps = () => (existsSync(TOTP_STEPS_FILE) ? JSON.parse(readFileSync(TOTP_STEPS_FILE, 'utf8')) : {});

/** A code for a step after the last one used for this account. Callers log in one at a time. */
async function nextOtp(name, secret) {
  const last = typeof readSteps()[name] === 'number' ? readSteps()[name] : -1;
  while (currentStep() <= last) await sleep(30_000 - (Date.now() % 30_000) + 200);
  const step = currentStep();
  writeFileSync(TOTP_STEPS_FILE, JSON.stringify({ ...readSteps(), [name]: step }, null, 2));
  return hotp(secret, step);
}

// ---- HTTP ---------------------------------------------------------------------------------------

async function call(method, path, { token, json } = {}) {
  const headers = { 'x-schrodinger-client': 'cli' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (json !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  let data;
  try {
    data = text === '' ? undefined : JSON.parse(text);
  } catch {
    data = undefined;
  }
  return { status: res.status, data };
}

async function login(name, account) {
  const res = await call('POST', '/auth/login', { json: { email: account.email, password: account.password, totp: await nextOtp(name, account.totpSecret) } });
  if (res.status !== 200) fail(`login ${name}: HTTP ${res.status}`);
  return res.data;
}

const logout = (tokens) => call('POST', '/auth/logout', { json: { refreshToken: tokens.refreshToken } }).catch(() => undefined);

async function revokeSessions(accounts, name) {
  const admin = await login('admin', accounts.admin);
  try {
    return await call('POST', `/admin/users/${accounts[name].userId}/sessions/revoke`, { token: admin.accessToken });
  } finally {
    await logout(admin);
  }
}

// ---- the protected repository -------------------------------------------------------------------

/** The project's keys through a build token, as `sbuild build` gets them; zeroed by the caller. */
async function projectKeys(accounts) {
  const dev = await login('dev1', accounts.dev1);
  try {
    const issued = await call('POST', `/projects/${accounts.projectId}/build-tokens`, { token: dev.accessToken, json: { purpose: 'build' } });
    if (issued.status !== 201) fail(`build token: HTTP ${issued.status}`);
    const redeemed = await call('POST', '/build-tokens/redeem', { json: { token: issued.data.token } });
    if (redeemed.status !== 200 || redeemed.data?.purpose !== 'build') fail(`redeem: HTTP ${redeemed.status}`);
    const active = redeemed.data.keys.find((k) => k.status === 'active');
    return { nameKey: Buffer.from(redeemed.data.nameKey, 'base64'), version: active.version, key: Buffer.from(active.key, 'base64') };
  } finally {
    await logout(dev);
  }
}

async function listFiles(root, rel = '') {
  const out = [];
  for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
    const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await listFiles(root, childRel)));
    else if (entry.isFile()) out.push(childRel);
  }
  return out;
}

// Two targets only the harness's copy has (R5, R9): one whose build fails (exit 7: not a CLI code),
// one whose build runs long.
const HARNESS_TARGETS = `
  broken:
    dir: go
    build:
      dockerfile: build.Dockerfile
      command: [sh, -c, "exit 7"]
      artifacts: [out/server]
    run:
      dockerfile: run.Dockerfile
      command: [./out/server]
  slow:
    dir: go
    build:
      dockerfile: build.Dockerfile
      command: [sh, -c, "sleep 900"]
      artifacts: [out/server]
    run:
      dockerfile: run.Dockerfile
      command: [./out/server]
`;

/** Writes examples/ with the canary as the repository stores it: only encrypted names and contents. */
async function writeProtectedRepo(crypto, keys, projectId, canary, repo) {
  await rm(repo, { recursive: true, force: true });
  await mkdir(repo, { recursive: true });
  const files = (await listFiles(EXAMPLES)).filter((rel) => rel !== 'README.md');
  for (const rel of files) {
    let text = (await readFile(join(EXAMPLES, ...rel.split('/')), 'utf8')).replaceAll(PLACEHOLDER, canary);
    if (rel === 'schrodinger.yml') text = `${text.trimEnd()}\n${HARNESS_TARGETS}`;
    const plain = Buffer.from(text, 'utf8');
    const abs = join(repo, ...crypto.encryptPath(keys.nameKey, rel).split('/'));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, crypto.encryptFile({ key: keys.key, projectId, dekVersion: keys.version, relPath: rel, plaintext: plain }));
    plain.fill(0);
  }
  return files;
}

async function git(cwd, ...args) {
  return (await run('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true })).stdout.trim();
}

/** D7: the ciphertext goes to a private GitHub repository, and the measurement uses a fresh clone of it. */
async function publishAndClone(repo, testbed, projectId) {
  const branch = `run-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}`;
  await git(repo, 'init', '-q', '-b', branch);
  await git(repo, 'add', '-A');
  await git(repo, '-c', 'user.name=sbuild e2e', '-c', 'user.email=e2e@users.noreply.github.com', 'commit', '-q', '-m', 'm3a e2e ciphertext');
  const exists = await run('gh', ['repo', 'view', testbed, '--json', 'name'], { windowsHide: true }).then(() => true, () => false);
  if (!exists) await run('gh', ['repo', 'create', testbed, '--private', '--description', 'SchrodingerBuild M3-A e2e: ciphertext only'], { windowsHide: true });
  await git(repo, 'remote', 'add', 'origin', `https://github.com/${testbed}.git`);
  await git(repo, 'push', '-q', 'origin', branch);
  const clone = join(WORK, 'clone');
  await rm(clone, { recursive: true, force: true });
  await run('git', ['clone', '-q', '--branch', branch, `https://github.com/${testbed}.git`, clone], { windowsHide: true });
  await git(clone, 'config', '--local', 'sbuild.server', BASE);
  await git(clone, 'config', '--local', 'sbuild.projectId', projectId);
  return { clone, branch };
}

// ---- the CLI --------------------------------------------------------------------------------------

/**
 * Starts the CLI and answers its three login questions on stdin; its output stays in memory. The OTP
 * is made when the CLI asks for it: before that the CLI may build the helper image for a minute or
 * two, and a code made earlier would be stale.
 *
 * Not detached: with every stdio piped and windowsHide, libuv starts the CLI with CREATE_NO_WINDOW, so
 * it gets a console of its own. A Ctrl+C sent to that console reaches the CLI and nothing of the harness.
 */
function startCli(args, cwd, account, name) {
  const child = spawn(process.execPath, [CLI, ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '';
  let stderr = '';
  let asked = false;
  let loginAt;
  child.stdout.on('data', (d) => (stdout += d.toString()));
  child.stderr.on('data', (d) => {
    stderr += d.toString();
    if (asked || !stderr.includes('OTP code:')) return;
    asked = true;
    void nextOtp(name, account.totpSecret).then((otp) => {
      loginAt = Date.now();
      child.stdin.end(`${otp}\n`);
    });
  });
  child.stdin.on('error', () => undefined);
  child.stdin.write(`${account.email}\n${account.password}\n`);
  const exit = new Promise((r) => child.on('close', (code) => r(code ?? -1)));
  return { child, exit, out: () => stdout, err: () => stderr, loginAt: () => loginAt };
}

// ---- docker -------------------------------------------------------------------------------------

async function docker(...args) {
  return (await run('docker', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 })).stdout.trim();
}

const byProject = (projectId) => ['--filter', `label=io.sbuild.project=${projectId}`];
const lines = (text) => text.split('\n').filter(Boolean);

async function projectContainers(projectId) {
  return lines(await docker('ps', '-a', '-q', ...byProject(projectId)));
}

async function running(projectId, prefix) {
  return lines(await docker('ps', '-q', ...byProject(projectId), '--filter', `name=${prefix}`).catch(() => ''));
}

/** The project's tmpfs volumes; cache volumes are kept by design. */
async function projectTmpfsVolumes(projectId) {
  const rows = lines(await docker('volume', 'ls', ...byProject(projectId), '--format', '{{.Name}}\t{{.Label "io.sbuild.kind"}}'));
  return rows.map((l) => l.split('\t')).filter(([, kind]) => kind === 'build' || kind === 'run').map(([name]) => name);
}

const projectClean = async (projectId) => (await projectContainers(projectId)).length === 0 && (await projectTmpfsVolumes(projectId)).length === 0;

async function waitFor(check, timeoutMs, stepMs = 200) {
  const t0 = Date.now();
  for (;;) {
    const v = await check();
    if (v) return Date.now() - t0;
    if (Date.now() - t0 > timeoutMs) return undefined;
    await sleep(stepMs);
  }
}

function portFree(port) {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.once('error', () => resolvePort(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePort(true)));
  });
}

/**
 * S3: a read-only container's `docker diff` holds only the folders Docker made for its mounts and its
 * working folder (design 5.6: /work/src/<dir>, made empty in the writable layer under the volume).
 * Allowed are those and their parents, and what Docker itself puts in every container.
 */
function diffAllowed(inspect) {
  const points = [
    ...(inspect.Mounts ?? []).map((m) => m.Destination),
    ...Object.keys(inspect.HostConfig?.Tmpfs ?? {}),
    ...(inspect.Config?.WorkingDir ? [inspect.Config.WorkingDir] : []),
    '/sbin/docker-init',
    '/etc/hosts',
    '/etc/hostname',
    '/etc/resolv.conf',
  ];
  const allowed = new Set();
  for (const p of points) {
    const parts = p.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i++) allowed.add(`/${parts.slice(0, i).join('/')}`);
  }
  return allowed;
}

/** `docker diff` of a running container against diffAllowed; undefined if it has gone. */
async function checkDiff(id) {
  const [inspect] = JSON.parse(await docker('inspect', id).catch(() => '[]'));
  if (inspect === undefined) return undefined;
  const entries = lines(await docker('diff', id).catch(() => ''));
  const allowed = diffAllowed(inspect);
  const extra = entries.filter((e) => !allowed.has(e.replace(/^[ACD] /, '')));
  return { kind: inspect.Name.replace(/^\/?sbuild-([a-z]+)-[0-9a-f]{12}$/, '$1'), entries, extra };
}

/** What docker keeps about a container that the CLI chose: its name, labels, mounts, networks. */
function containerMeta(inspect) {
  return JSON.stringify({
    name: inspect.Name,
    labels: inspect.Config?.Labels,
    hostname: inspect.Config?.Hostname,
    image: inspect.Config?.Image,
    mounts: (inspect.Mounts ?? []).map((m) => [m.Name, m.Source, m.Destination]),
    networks: Object.keys(inspect.NetworkSettings?.Networks ?? {}),
  });
}

// ---- secret scan --------------------------------------------------------------------------------

/** Hits of the canary (UTF-8, UTF-16LE, and in names) under `root`, reading only files changed since `sinceMs`. */
async function scanTree(root, canary, { sinceMs = 0, maxFileBytes = 1024 * 1024 * 1024, skipDirs = [], skipExtensions = ['.vhdx', '.vmdk'] } = {}) {
  const needles = [Buffer.from(canary, 'utf8'), Buffer.from(canary, 'utf16le')];
  const lower = canary.toLowerCase();
  const result = { hits: 0, files: 0, skipped: 0 };
  const walk = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      result.skipped++;
      return;
    }
    for (const e of entries) {
      const abs = join(dir, e.name);
      if (e.name.toLowerCase().includes(lower)) result.hits++;
      if (e.isDirectory()) {
        if (!skipDirs.some((s) => abs === s || abs.startsWith(s + sep))) await walk(abs);
      } else if (e.isFile()) {
        if (skipExtensions.some((x) => e.name.toLowerCase().endsWith(x))) {
          result.skipped++;
          continue;
        }
        const st = await stat(abs).catch(() => undefined);
        if (st === undefined || st.mtimeMs < sinceMs) continue;
        if (st.size > maxFileBytes) {
          result.skipped++;
          continue;
        }
        const data = await readFile(abs).catch(() => undefined);
        if (data === undefined) {
          result.skipped++;
          continue;
        }
        result.files++;
        if (needles.some((n) => data.includes(n))) result.hits++;
      }
    }
  };
  await walk(root);
  return result;
}

/** Hits of the canary in a command's output (docker save, a cache volume's files). */
async function scanCommand(argv, canary) {
  const out = await new Promise((resolveOut) => {
    const chunks = [];
    const child = spawn(argv[0], argv.slice(1), { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.on('data', (d) => chunks.push(d));
    child.on('close', () => resolveOut(Buffer.concat(chunks)));
  });
  return [Buffer.from(canary, 'utf8'), Buffer.from(canary, 'utf16le')].filter((n) => out.includes(n)).length;
}

// ---- Ctrl+C and suspension on Windows -----------------------------------------------------------

const KERNEL32 = [
  '[DllImport("kernel32.dll")] public static extern bool FreeConsole();',
  '[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint p);',
  '[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);',
  '[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint e, uint g);',
  '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);',
  '[DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);',
].join(' ');

function powershell(script) {
  const prelude = `Add-Type -MemberDefinition '${KERNEL32}' -Name K -Namespace W | Out-Null; `;
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', prelude + script], { windowsHide: true });
}

/** Ctrl+C as a user gives it: to every process on the CLI's console. The sender ignores it itself. */
function sendCtrlC(pid) {
  return powershell(
    `[W.K]::FreeConsole() | Out-Null; if (-not [W.K]::AttachConsole(${pid})) { exit 2 }; ` +
      '[W.K]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null; [W.K]::GenerateConsoleCtrlEvent(0, 0) | Out-Null; Start-Sleep -Milliseconds 300',
  );
}

const suspend = (pid) => powershell(`[W.K]::NtSuspendProcess((Get-Process -Id ${pid}).Handle) | Out-Null`);
const resume = (pid) => powershell(`[W.K]::NtResumeProcess((Get-Process -Id ${pid}).Handle) | Out-Null`);
const killHard = (pid) => run('powershell.exe', ['-NoProfile', '-Command', `Stop-Process -Id ${pid} -Force`], { windowsHide: true }).catch(() => undefined);

// ---- the measurement ----------------------------------------------------------------------------

async function measureTarget(target, ctx) {
  const { accounts, clone, canary, projectId, outDir } = ctx;
  const t0 = Date.now();
  // Build. dev1 logs in; the run below logs in as dev2, so neither waits for a fresh OTP step.
  const build = startCli(['build', target, '--out', outDir], clone, accounts.dev1, 'dev1');
  // R4 while the build runs: the helper and the build container have no log driver, and their
  // docker diff holds only mount points.
  const drivers = new Set();
  const diffs = new Map();
  const watching = (async () => {
    for (let done = false; !done; ) {
      done = await Promise.race([build.exit.then(() => true), sleep(300).then(() => false)]);
      for (const id of await running(projectId, 'sbuild-')) {
        const seen = await docker('inspect', '--format', '{{.Name}}/{{.HostConfig.LogConfig.Type}}', id).catch(() => '');
        if (seen !== '') drivers.add(seen.replace(/^\/?sbuild-([a-z]+)-[0-9a-f]{12}/, '$1'));
        if (!diffs.has(id)) {
          const d = await checkDiff(id);
          if (d !== undefined) diffs.set(id, d);
        }
      }
    }
  })();
  const buildCode = await build.exit;
  await watching;
  const seen = [...drivers];
  const kinds = new Set(seen.map((d) => d.split('/')[0]));
  record({ id: `${target}.R4-build-log`, pass: kinds.has('helper') && kinds.has('build') && seen.every((d) => d.endsWith('/none')), note: seen.join(' ') });
  const buildDiffs = [...diffs.values()];
  record({
    id: `${target}.R4-build-diff`,
    pass: buildDiffs.length > 0 && buildDiffs.every((d) => d.extra.length === 0),
    note: buildDiffs.map((d) => `${d.kind}: ${d.entries.join(', ') || '(none)'}${d.extra.length > 0 ? ` (unexpected: ${d.extra.join(', ')})` : ''}`).join('; '),
  });
  const bundleLine = /봉인 파일: (.+\.sbx) \(/.exec(build.out());
  record({ id: `${target}.build`, pass: buildCode === 0 && bundleLine !== null, note: `exit ${buildCode}, ${Date.now() - t0} ms` });
  if (buildCode !== 0 || bundleLine === null) return;
  const bundlePath = bundleLine[1];
  ctx.bundles[target] = bundlePath;

  // R1: the bundle shows no canary, no source file name, no artifact file name, no target name. Names
  // under 4 bytes are not tested: random ciphertext holds a short string by chance.
  const bytes = await readFile(bundlePath);
  const names = [
    ...ctx.files.filter((f) => f.startsWith(`${target}/`)).map((f) => f.split('/').at(-1)),
    ...ARTIFACT_NAMES[target],
    target,
  ].filter((n) => n.length >= 4);
  const leaked = [canary, ...names].filter((s) => bytes.includes(Buffer.from(s, 'utf8')));
  record({ id: `${target}.R1`, pass: leaked.length === 0, note: `${leaked.length} of ${names.length + 1} strings found in ${bytes.length} bytes` });

  // Run, then R2 over HTTP.
  const app = startCli(['run', bundlePath], clone, accounts.dev2, 'dev2');
  const url = `http://127.0.0.1:${PORTS[target]}/`;
  let body;
  const upMs = await waitFor(async () => {
    body = await fetch(url).then((r) => r.text(), () => undefined);
    return body !== undefined;
  }, 600_000, 500);
  record({ id: `${target}.R2`, pass: body === `${target}:${canary}`, note: upMs === undefined ? 'no answer' : `answered after ${upMs} ms` });

  // R8: the helper goes once the app holds the volume, and the app still answers.
  const helperGoneMs = await waitFor(async () => (await running(projectId, 'sbuild-helper-')).length === 0, 15_000);
  const stillUp = (await fetch(url).then((r) => r.text(), () => undefined)) === `${target}:${canary}`;
  record({ id: `${target}.R8a`, pass: helperGoneMs !== undefined && stillUp, note: `helper gone ${helperGoneMs === undefined ? 'no' : `within ${helperGoneMs} ms`}, app answers ${stillUp}` });

  // R4 while the app runs: no log driver, no target name in what docker keeps, docker diff only mount points.
  const [appId] = await running(projectId, 'sbuild-app-');
  if (appId !== undefined) {
    const [inspect] = JSON.parse(await docker('inspect', appId));
    const nameFree = target.length < 4 || !containerMeta(inspect).includes(target);
    const diff = await checkDiff(appId);
    record({
      id: `${target}.R4-app`,
      pass: inspect.HostConfig.LogConfig.Type === 'none' && nameFree && diff !== undefined && diff.extra.length === 0,
      note: `log ${inspect.HostConfig.LogConfig.Type}; target name in name, labels, mounts, networks ${target.length < 4 ? 'not tested' : !nameFree}; docker diff ${diff?.entries.join(', ') || '(none)'}${diff?.extra.length ? ` (unexpected: ${diff.extra.join(', ')})` : ''}`,
    });
    // End the app: stop its container; the CLI then removes the volume and logs out.
    await docker('stop', '-t', '10', appId).catch(() => undefined);
  } else {
    record({ id: `${target}.R4-app`, pass: false, note: 'no app container' });
  }
  const appCode = await Promise.race([app.exit, sleep(120_000).then(() => 'timeout')]);
  const cleanMs = await waitFor(() => projectClean(projectId), 60_000);
  record({ id: `${target}.R5-normal`, pass: cleanMs !== undefined, note: `run exit ${appCode}; containers and tmpfs volumes gone after ${cleanMs ?? 'timeout'} ms` });
  record({ id: `${target}.R8b`, pass: cleanMs !== undefined, note: 'no container holds the app volume after the app' });
}

async function r4Images(ctx) {
  // The env images carry the project label; their saved layers must not hold the canary (L4: environment only).
  const images = [...new Set(lines(await docker('image', 'ls', '-q', ...byProject(ctx.projectId))))];
  let hits = 0;
  let envLines = 0;
  for (const id of images) {
    hits += await scanCommand(['docker', 'save', id], ctx.canary);
    // L4: the Dockerfile's own lines stay in the image history.
    envLines += lines(await docker('image', 'history', '--no-trunc', '--format', '{{.CreatedBy}}', id)).filter((l) => /\bENV\b/.test(l)).length;
  }
  record({ id: 'R4-images', pass: hits === 0, note: `${images.length} env images, ${hits} hits; ${envLines} ENV lines in their history (L4)` });
  // Cache volumes: downloaded dependencies only (L5).
  const caches = lines(await docker('volume', 'ls', ...byProject(ctx.projectId), '--filter', 'label=io.sbuild.kind=cache', '-q'));
  let cacheHits = 0;
  let cacheFiles = 0;
  for (const v of caches) {
    const reader = ['docker', 'run', '--rm', '--label', 'project=SchrodingerBuild', '--network', 'none', '-v', `${v}:/c:ro`, 'alpine:3.20'];
    cacheHits += await scanCommand([...reader, 'sh', '-c', 'find /c -type f -exec cat {} +'], ctx.canary);
    cacheFiles += Number((await run(reader[0], [...reader.slice(1), 'sh', '-c', 'find /c -type f | wc -l'], { windowsHide: true })).stdout.trim()) || 0;
  }
  record({ id: 'R4-caches', pass: cacheHits === 0, note: `${caches.length} cache volumes, ${cacheFiles} files, ${cacheHits} hits` });
}

async function r3Scan(ctx) {
  const local = process.env.LOCALAPPDATA;
  const targets = [
    ['clone', ctx.clone, {}],
    ['out', ctx.outDir, {}],
    ['temp', tmpdir(), { sinceMs: ctx.startedMs }],
    ...(local ? [['localappdata', local, { sinceMs: ctx.startedMs, skipDirs: [join(local, 'Docker')] }]] : []),
  ];
  for (const [label, root, opts] of targets) {
    const r = await scanTree(root, ctx.canary, opts);
    record({ id: `R3-${label}`, pass: r.hits === 0, note: `${r.files} files read, ${r.skipped} skipped, ${r.hits} hits` });
  }
}

async function r6(ctx) {
  // A run token gives artifact keys only; an artifact key does not open a repository file.
  const dev = await login('dev2', ctx.accounts.dev2);
  try {
    const issued = await call('POST', `/projects/${ctx.projectId}/build-tokens`, { token: dev.accessToken, json: { purpose: 'run' } });
    const redeemed = await call('POST', '/build-tokens/redeem', { json: { token: issued.data?.token } });
    const keys = Object.keys(redeemed.data ?? {}).sort();
    const artifactKey = Buffer.from(redeemed.data?.artifactKeys?.find((k) => k.status === 'active')?.key ?? '', 'base64');
    const [rel] = ctx.files;
    const cipherPath = join(ctx.clone, ...ctx.crypto.encryptPath(ctx.keys.nameKey, rel).split('/'));
    let code = 'opened';
    try {
      ctx.crypto.decryptFile({ data: await readFile(cipherPath), relPath: rel, getKey: () => artifactKey });
    } catch (err) {
      code = err.code ?? err.name;
    }
    artifactKey.fill(0);
    record({ id: 'R6', pass: keys.join(',') === 'artifactKeys,projectId,purpose' && code === 'TAMPERED', note: `reply keys ${keys.join(',')}; repository file with the artifact key: ${code}` });
  } finally {
    await logout(dev);
  }
}

async function r7(ctx) {
  // A run token issued before sessions/revoke is refused after it.
  const dev = await login('dev2', ctx.accounts.dev2);
  const issued = await call('POST', `/projects/${ctx.projectId}/build-tokens`, { token: dev.accessToken, json: { purpose: 'run' } });
  const revoked = await revokeSessions(ctx.accounts, 'dev2');
  const redeemed = await call('POST', '/build-tokens/redeem', { json: { token: issued.data?.token } });
  record({ id: 'R7', pass: issued.status === 201 && revoked.status === 200 && redeemed.status === 401, note: `issue HTTP ${issued.status}, revoke HTTP ${revoked.status}, redeem after it HTTP ${redeemed.status} ${redeemed.data?.error ?? ''}`.trimEnd() });
}

/** R5: a failed build and a Ctrl+C each leave no container and no tmpfs volume of the project. */
async function r5(ctx) {
  const { accounts, clone, projectId, outDir } = ctx;
  const broken = startCli(['build', 'broken', '--out', outDir], clone, accounts.dev1, 'dev1');
  const code = await broken.exit;
  const cleanMs = await waitFor(() => projectClean(projectId), 60_000);
  record({ id: 'R5-failed-build', pass: code === 7 && cleanMs !== undefined, note: `exit ${code} (the build's 7), clean after ${cleanMs ?? 'timeout'} ms` });

  const slow = startCli(['build', 'slow', '--out', outDir], clone, accounts.dev2, 'dev2');
  const started = await waitFor(async () => (await running(projectId, 'sbuild-build-')).length > 0, 600_000, 500);
  if (started === undefined) {
    await killHard(slow.child.pid);
    return record({ id: 'R5-ctrl-c', pass: false, note: 'the build container never started' });
  }
  const t0 = Date.now();
  const sent = await sendCtrlC(slow.child.pid).then(
    () => true,
    () => false,
  );
  const exit = await Promise.race([slow.exit, sleep(120_000).then(() => 'timeout')]);
  const gone = await waitFor(() => projectClean(projectId), 120_000);
  record({
    id: 'R5-ctrl-c',
    pass: sent && exit === 130 && gone !== undefined,
    note: `Ctrl+C sent ${sent}, exit ${exit}, clean ${gone === undefined ? 'timeout' : `${Date.now() - t0} ms after it`}`,
  });
  if (exit === 'timeout') await killHard(slow.child.pid);
}

/** worstCaseMs of packages/cli/src/timing.ts, as numbers so the results can show them. */
const WORST = { revoked: 60_000, expired: 10_000, unreachable: 280_000, 'cli-exit': 10_000, 'cli-hang': 70_000 };
/** expired is timed from when the OTP went out, which comes before the server sets the expiry by the login's round trip. */
const EXPIRY_SLACK_MS = 2_000;

/** R9: how long the plaintext outlives each way a job ends: until no container of the project holds a volume. */
async function r9(ctx, path, phase) {
  const { accounts, clone, projectId, outDir } = ctx;
  const id = `R9-${path}-${phase}`;
  const account = phase === 'build' ? 'dev1' : 'dev2';
  if (phase === 'run' && ctx.bundles.go === undefined) return record({ id, pass: false, note: 'no go bundle' });
  const args = phase === 'build' ? ['build', 'slow', '--out', outDir] : ['run', ctx.bundles.go];
  const cli = startCli(args, clone, accounts[account], account);
  const started = await waitFor(async () => (await running(projectId, phase === 'build' ? 'sbuild-build-' : 'sbuild-app-')).length > 0, 600_000, 500);
  if (started === undefined) {
    await killHard(cli.child.pid);
    return record({ id, pass: false, note: 'the container never started' });
  }
  let t0 = Date.now();
  if (path === 'revoked') {
    await revokeSessions(accounts, account);
  } else if (path === 'unreachable') {
    await run('docker', ['compose', '-p', 'sbuild-e2e', 'stop', 'server'], { cwd: ROOT, windowsHide: true });
  } else if (path === 'cli-exit') {
    await killHard(cli.child.pid);
  } else if (path === 'cli-hang') {
    await suspend(cli.child.pid);
  } else if (path === 'expired') {
    // Nothing to do: the session ends at the login plus the refresh TTL.
    t0 = cli.loginAt() + ctx.refreshTtlMs;
  }
  const limit = WORST[path] + (path === 'expired' ? EXPIRY_SLACK_MS : 0);
  const gone = await waitFor(async () => (await projectContainers(projectId)).length === 0, Math.max(0, t0 - Date.now()) + limit + 120_000, 500);
  const ms = gone === undefined ? undefined : Date.now() - t0;
  record({ id, pass: ms !== undefined && ms >= 0 && ms <= limit, note: `containers gone ${ms ?? 'timeout'} ms after it, worst case ${WORST[path]} ms${path === 'expired' ? ` (+${EXPIRY_SLACK_MS} ms login round trip)` : ''}` });
  if (path === 'unreachable') {
    await run('docker', ['compose', '-p', 'sbuild-e2e', 'start', 'server'], { cwd: ROOT, windowsHide: true });
    await waitFor(async () => (await fetch(`${BASE}/healthz`).then((r) => r.status, () => 0)) === 200, 180_000, 1000);
  }
  if (path === 'cli-hang') {
    await resume(cli.child.pid).catch(() => undefined);
    await killHard(cli.child.pid);
  }
  const code = await Promise.race([cli.exit, sleep(60_000).then(() => 'timeout')]);
  if (code === 'timeout') await killHard(cli.child.pid);
  // A killed or hung CLI leaves empty volume objects for the next run's sweep; the harness removes them now.
  for (const v of await projectTmpfsVolumes(projectId)) await docker('volume', 'rm', v).catch(() => undefined);
  say(`${id}: the CLI ended with ${code}`);
}

/** The apps for the browser check of R2, after R3. Each body's sha256 is recorded, never the body. */
async function hold(ctx) {
  await rm(RELEASE_FILE, { force: true });
  const apps = [];
  for (const target of Object.keys(ctx.bundles)) {
    // One login at a time: two at once could take the same OTP step.
    const account = apps.length % 2 === 0 ? 'dev1' : 'dev2';
    const cli = startCli(['run', ctx.bundles[target]], ctx.clone, ctx.accounts[account], account);
    apps.push(cli);
    const url = `http://127.0.0.1:${PORTS[target]}/`;
    let body;
    const upMs = await waitFor(async () => {
      body = await fetch(url).then((r) => r.text(), () => undefined);
      return body !== undefined;
    }, 600_000, 500);
    const sha256 = body === undefined ? 'none' : createHash('sha256').update(body, 'utf8').digest('hex');
    record({ id: `${target}.R2-hold`, pass: body === `${target}:${ctx.canary}`, note: `${url} after ${upMs ?? 'timeout'} ms, body sha256 ${sha256}` });
  }
  say(`apps held for the browser check; create ${RELEASE_FILE} to end them`);
  await waitFor(() => existsSync(RELEASE_FILE), 3 * 3_600_000, 1000);
  for (const id of await running(ctx.projectId, 'sbuild-app-')) await docker('stop', '-t', '10', id).catch(() => undefined);
  const codes = await Promise.all(apps.map((a) => Promise.race([a.exit, sleep(120_000).then(() => 'timeout')])));
  const cleanMs = await waitFor(() => projectClean(ctx.projectId), 60_000);
  record({ id: 'R2-hold-end', pass: cleanMs !== undefined, note: `run exits ${codes.join(' ')}; clean after ${cleanMs ?? 'timeout'} ms` });
}

function flags(rest) {
  return (name) => {
    const i = rest.indexOf(name);
    return i < 0 ? undefined : rest[i + 1];
  };
}

async function preflight(accounts) {
  if (!existsSync(CLI)) fail('packages/cli/dist/sbuild.mjs is missing: run pnpm build and pnpm --filter @sbuild/cli run build:guard');
  const health = await fetch(`${BASE}/healthz`).then((r) => r.status, () => 0);
  if (health !== 200) fail(`server not healthy (HTTP ${health})`);
  for (const port of Object.values(PORTS)) if (!(await portFree(port))) fail(`port ${port} is in use`);
  if (!(await projectClean(accounts.projectId))) fail('containers or tmpfs volumes of the e2e project are left: run m3a.mjs clean');
}

async function runCommand(rest) {
  const flag = flags(rest);
  const accounts = readAccounts();
  await preflight(accounts);
  const r9Paths = (flag('--r9') ?? '').split(',').filter(Boolean);
  for (const p of r9Paths) if (!(p in WORST) || p === 'expired') fail(`--r9 takes revoked, unreachable, cli-exit, cli-hang (expired: m3a.mjs r9)`);
  const crypto = await import(pathToFileURL(join(ROOT, 'packages', 'crypto', 'dist', 'index.js')).href);
  const targets = (flag('--targets') ?? 'rust,go,python').split(',');
  const testbed = flag('--testbed') ?? 'xzawed/sbuild-m3-testbed';
  await mkdir(WORK, { recursive: true });
  const startedMs = Date.now();
  // A fresh canary per run, in memory only.
  const canary = `sbuild-canary-${randomBytes(12).toString('hex')}`;
  const keys = await projectKeys(accounts);
  try {
    const files = await writeProtectedRepo(crypto, keys, accounts.projectId, canary, join(WORK, 'repo'));
    const { clone, branch } = await publishAndClone(join(WORK, 'repo'), testbed, accounts.projectId);
    record({ id: 'setup', note: `${files.length} files encrypted, pushed to ${testbed} branch ${branch}, cloned` });
    const outDir = join(WORK, 'out');
    await mkdir(outDir, { recursive: true });
    const ctx = { accounts, crypto, keys, files, clone, canary, projectId: accounts.projectId, outDir, startedMs, bundles: {} };
    for (const target of targets) await measureTarget(target, ctx);
    writeFileSync(STATE_FILE, JSON.stringify({ clone, outDir, bundles: ctx.bundles }, null, 2));
    await r5(ctx);
    for (const path of r9Paths) {
      await r9(ctx, path, 'build');
      await r9(ctx, path, 'run');
    }
    await r4Images(ctx);
    await r3Scan(ctx);
    if (rest.includes('--hold')) await hold(ctx);
    await r6(ctx);
    await r7(ctx);
  } finally {
    keys.key.fill(0);
    keys.nameKey.fill(0);
  }
}

/** R9 on its own, with the clone and bundles of the last run (for expired, under a short refresh TTL). */
async function r9Command(rest) {
  const flag = flags(rest);
  const accounts = readAccounts();
  await preflight(accounts);
  if (!existsSync(STATE_FILE)) fail(`${STATE_FILE} is missing: run m3a.mjs run first`);
  const state = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  const paths = (flag('--paths') ?? '').split(',').filter(Boolean);
  if (paths.length === 0 || paths.some((p) => !(p in WORST))) fail(`--paths takes ${Object.keys(WORST).join(', ')}`);
  const ttl = Number(flag('--refresh-ttl'));
  if (paths.includes('expired') && !(Number.isInteger(ttl) && ttl > 0)) fail('expired needs --refresh-ttl <the REFRESH_TOKEN_TTL_SEC the server runs with>');
  const ctx = { accounts, projectId: accounts.projectId, clone: state.clone, outDir: state.outDir, bundles: state.bundles, refreshTtlMs: ttl * 1000 };
  for (const path of paths) {
    await r9(ctx, path, 'build');
    await r9(ctx, path, 'run');
  }
}

async function cleanCommand() {
  const accounts = readAccounts();
  for (const id of await projectContainers(accounts.projectId)) await docker('rm', '-f', id).catch(() => undefined);
  for (const v of lines(await docker('volume', 'ls', '-q', ...byProject(accounts.projectId)))) await docker('volume', 'rm', v).catch(() => undefined);
  for (const i of lines(await docker('image', 'ls', '-q', ...byProject(accounts.projectId)))) await docker('image', 'rm', '-f', i).catch(() => undefined);
  // The BuildKit records of the env images keep each Dockerfile (L4). Only this project's: `--all` would
  // take every other project's records too.
  const project = new RegExp(`io\\.sbuild\\.project\\s+${accounts.projectId}`);
  let records = 0;
  for (const ref of lines(await docker('buildx', 'history', 'ls', '--format', '{{.Ref}}').catch(() => ''))) {
    if (!project.test(await docker('buildx', 'history', 'inspect', ref).catch(() => ''))) continue;
    if (await docker('buildx', 'history', 'rm', ref).then(() => true, () => false)) records++;
  }
  await rm(WORK, { recursive: true, force: true });
  say(`removed the e2e project containers, volumes, env images and ${records} build records, and the work folder`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'clean') return cleanCommand();
  if (command === 'r9') await r9Command(rest);
  else if (command === 'run') await runCommand(rest);
  else fail('usage: node scripts/e2e/m3a.mjs run [--targets ...] [--r9 ...] [--hold] [--testbed owner/name] | r9 --paths ... [--refresh-ttl s] | clean');
  say(`done: ${results.pass} passed, ${results.fail} failed`);
  if (results.fail > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => fail(err instanceof Error ? `${err.name}` : String(err)));
}
