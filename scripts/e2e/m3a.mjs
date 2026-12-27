#!/usr/bin/env node
// M3-A measurement (plan docs/superpowers/plans/2026-11-27-m3a-sealed-build-run.md Task 10): the
// examples/ project (targets rust, go, python, node, cpp, java, csharp) sealed by `sbuild build` and run by `sbuild run` against
// the on-prem stack of onprem.mjs.
//
// One process does all of it, so the canary lives only in this process's memory: the copy of
// examples/ gets its canary in memory and is encrypted there, and only ciphertext reaches the disk.
// Results go to %TEMP%\sbuild-e2e\m3a.jsonl as counts, booleans, codes, hashes and times. Never a
// canary, a key, a token, a password, an OTP or a source file name.
//
//   node scripts/e2e/onprem.mjs up                       first: server, admin, dev1, dev2, a project
//   pnpm build && pnpm --filter @sbuild/cli run build:guard
//   node scripts/e2e/m3a.mjs run [--targets rust,go,python,node,cpp,java,csharp] [--r9 <path>,...] [--hold] [--testbed <owner/name>]
//   node scripts/e2e/m3a.mjs r9 --paths expired --refresh-ttl <s>   after onprem.mjs env REFRESH_TOKEN_TTL_SEC=<s>
//   node scripts/e2e/m3a.mjs clean                      the e2e project's containers, volumes, env images, work folder
//
// --r9 paths: revoked, unreachable, cli-exit, cli-hang. `expired` runs on its own afterwards: a short
// refresh TTL would also end the builds of `run`.
// m12.mjs imports the login, repository, docker and scan functions this file exports; running this
// file is unchanged.
//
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
import { LANGS } from '../lib/languages.mjs';
import { buildRecordsText, removeBuildRecords } from './build-history.mjs';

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
const PORTS = { rust: 8081, go: 8082, python: 8083, node: 8084, cpp: 8085, java: 8086, csharp: 8087 };
/** File names inside each target's bundle (R1 looks for them in its bytes). */
const ARTIFACT_NAMES = { rust: ['sbuild-example-rust'], go: ['server'], python: ['__main__.py', 'six.py'], node: ['server.js'], cpp: ['sbuild-example-cpp'], java: ['sbuild-example-java.jar'], csharp: ['SbuildExample.dll'] };
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const say = (line) => console.log(`${new Date().toISOString()} ${line}`);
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

export function readAccounts() {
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

export async function login(name, account) {
  const res = await call('POST', '/auth/login', { json: { email: account.email, password: account.password, totp: await nextOtp(name, account.totpSecret) } });
  if (res.status !== 200) fail(`login ${name}: HTTP ${res.status}`);
  return res.data;
}

export const logout = (tokens) => call('POST', '/auth/logout', { json: { refreshToken: tokens.refreshToken } }).catch(() => undefined);

export const revoke = (admin, accounts, name) => call('POST', `/admin/users/${accounts[name].userId}/sessions/revoke`, { token: admin.accessToken });

// ---- the protected repository -------------------------------------------------------------------

/** The project's keys through a build token, as `sbuild build` gets them; zeroed by the caller. */
export async function projectKeys(accounts) {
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

export async function listFiles(root, rel = '') {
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

/** A commit that holds fewer files than were written. Its message has counts only, so `main` prints it. */
export class ShortCommitError extends Error {
  constructor(committed, expected) {
    super(`committed ${committed} of ${expected} files`);
    this.name = 'ShortCommitError';
  }
}

/**
 * Commits everything in `repo` on a new `branch` and checks that the commit holds all `expected` files.
 * Encrypted names are longer than plaintext ones: on Windows, without core.longpaths, `git add -A` skips a folder
 * past 260 characters with only a warning (M5-B3: java/src/main/java/sbuild/example/Server.java, 250 characters
 * encrypted, left the Java example without its class). The extension sets the same option on its clones.
 */
export async function commitRepo(repo, branch, expected) {
  await git(repo, 'init', '-q', '-b', branch);
  await git(repo, 'config', '--local', 'core.longpaths', 'true');
  await git(repo, 'add', '-A');
  await git(repo, '-c', 'user.name=sbuild e2e', '-c', 'user.email=e2e@users.noreply.github.com', 'commit', '-q', '-m', 'm3a e2e ciphertext');
  const committed = (await git(repo, 'ls-files')).split('\n').filter(Boolean).length;
  if (committed !== expected) throw new ShortCommitError(committed, expected);
}

/** The testbed on GitHub is not private, or `gh` did not say that it is. The name says it all: no message is needed. */
export class TestbedNotPrivateError extends Error {
  constructor() {
    super('the testbed repository is not private');
    this.name = 'TestbedNotPrivateError';
  }
}

const runGh = async (...args) => (await run('gh', args, { encoding: 'utf8', windowsHide: true })).stdout;

/** D7: the testbed is private. One that is not there is created private; one that is there must say so itself. */
export async function ensurePrivateTestbed(testbed, gh = runGh) {
  const answer = await gh('repo', 'view', testbed, '--json', 'isPrivate').catch(() => undefined);
  if (answer === undefined) {
    await gh('repo', 'create', testbed, '--private', '--description', 'SchrodingerBuild M3-A e2e: ciphertext only');
    return;
  }
  let isPrivate;
  try {
    isPrivate = JSON.parse(answer)?.isPrivate;
  } catch {
    isPrivate = undefined;
  }
  if (isPrivate !== true) throw new TestbedNotPrivateError();
}

/** D7: the ciphertext goes to a private GitHub repository, and the measurement uses a fresh clone of it. */
export async function publishAndClone(repo, testbed, projectId, expected, clone = join(WORK, 'clone')) {
  const branch = `run-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}`;
  await commitRepo(repo, branch, expected);
  await ensurePrivateTestbed(testbed);
  await git(repo, 'remote', 'add', 'origin', `https://github.com/${testbed}.git`);
  await git(repo, 'push', '-q', 'origin', branch);
  await rm(clone, { recursive: true, force: true });
  await run('git', ['clone', '-q', '-c', 'core.longpaths=true', '--branch', branch, `https://github.com/${testbed}.git`, clone], { windowsHide: true });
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
export function startCli(args, cwd, account, name) {
  const child = spawn(process.execPath, ['--', CLI, ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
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

export async function docker(...args) {
  return (await run('docker', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 })).stdout.trim();
}

export const byProject = (projectId) => ['--filter', `label=io.sbuild.project=${projectId}`];
export const lines = (text) => text.split('\n').filter(Boolean);

export async function projectContainers(projectId) {
  return lines(await docker('ps', '-a', '-q', ...byProject(projectId)));
}

export async function running(projectId, prefix) {
  return lines(await docker('ps', '-q', ...byProject(projectId), '--filter', `name=${prefix}`).catch(() => ''));
}

/** The project's tmpfs volumes; cache volumes are kept by design. */
export async function projectTmpfsVolumes(projectId) {
  const rows = lines(await docker('volume', 'ls', ...byProject(projectId), '--format', '{{.Name}}\t{{.Label "io.sbuild.kind"}}'));
  return rows.map((l) => l.split('\t')).filter(([, kind]) => kind === 'build' || kind === 'run').map(([name]) => name);
}

export const projectClean = async (projectId) => (await projectContainers(projectId)).length === 0 && (await projectTmpfsVolumes(projectId)).length === 0;

/** Feeds chunks of line-per-id output (`docker events --format {{.Actor.ID}}`) and calls onId once per whole line. */
export function eventIds(onId) {
  let rest = '';
  return (chunk) => {
    rest += chunk;
    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      const id = rest.slice(0, at).trim();
      rest = rest.slice(at + 1);
      if (id !== '') onId(id);
    }
  };
}

/**
 * Calls onId for each of the project's containers as docker reports it starting and dying. A build
 * shorter than one poll (M5-B2: the cpp build lives under a second) is still looked at; containers run
 * with --rm, so after they die nothing is left to look at. Returns a function that stops listening.
 */
export function containerEvents(projectId, onId) {
  const child = spawn('docker', ['events', '--format', '{{.Actor.ID}}', '--filter', 'type=container', '--filter', 'event=start', '--filter', 'event=die', ...byProject(projectId)], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  child.on('error', () => undefined);
  child.stdout.on('data', eventIds(onId));
  return () => child.kill();
}

export async function waitFor(check, timeoutMs, stepMs = 200) {
  const t0 = Date.now();
  for (;;) {
    const v = await check();
    if (v) return Date.now() - t0;
    if (Date.now() - t0 > timeoutMs) return undefined;
    await sleep(stepMs);
  }
}

export function portFree(port) {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.once('error', () => resolvePort(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePort(true)));
  });
}

/**
 * S3: a read-only container's `docker diff` holds only the folders Docker made for its mounts and its
 * working folder (design 5.6: /work/src/<dir>, made empty in the writable layer under the volume).
 * Allowed are those and their parents, and what Docker itself puts in every container. Docker's
 * --init lands at /sbin/docker-init, or at /usr/sbin/docker-init where /sbin links to /usr/sbin
 * (merged /usr: debian:trixie-slim, M5-B2 cpp.R4-app).
 */
function diffAllowed(inspect) {
  const points = [
    ...(inspect.Mounts ?? []).map((m) => m.Destination),
    ...Object.keys(inspect.HostConfig?.Tmpfs ?? {}),
    ...(inspect.Config?.WorkingDir ? [inspect.Config.WorkingDir] : []),
    '/sbin/docker-init',
    '/usr/sbin/docker-init',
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

/** How many `docker diff` lines (`A /path`, `C /path`, `D /path`) are outside diffAllowed. */
export function unexpectedDiff(inspect, diff) {
  const allowed = diffAllowed(inspect);
  return diff.filter((e) => !allowed.has(e.replace(/^[ACD] /, ''))).length;
}

/**
 * One look at a running container for R4; undefined if it has gone. Counts and booleans only: a diff
 * entry or a mount path can be a plaintext name, so none goes to the results.
 */
async function lookAt(id, target) {
  const [inspect] = JSON.parse(await docker('inspect', id).catch(() => '[]'));
  if (inspect === undefined) return undefined;
  const diff = await docker('diff', id).then(lines, () => undefined);
  if (diff === undefined) return undefined;
  return {
    kind: inspect.Name.replace(/^\/?sbuild-([a-z]+)-[0-9a-f]{12}$/, '$1'),
    readOnly: inspect.HostConfig?.ReadonlyRootfs === true,
    log: inspect.HostConfig?.LogConfig?.Type ?? 'unknown',
    entries: diff.length,
    extra: unexpectedDiff(inspect, diff),
    targetInMeta: target.length >= 4 && containerMeta(inspect).includes(target),
    looks: 1,
  };
}

/** Two looks at one container: a write to the root after the first look shows in a later one. */
function mergeLooks(a, b) {
  return {
    kind: a.kind,
    readOnly: a.readOnly && b.readOnly,
    log: a.log === b.log ? a.log : `${a.log}+${b.log}`,
    entries: Math.max(a.entries, b.entries),
    extra: Math.max(a.extra, b.extra),
    targetInMeta: a.targetInMeta || b.targetInMeta,
    looks: a.looks + b.looks,
  };
}

const lookNote = (l) => `${l.kind}: log ${l.log}, ${l.readOnly ? 'read-only root' : 'WRITABLE root'}, ${l.entries} diff entries, ${l.extra} unexpected (${l.looks} looks)`;

/** What docker keeps about a container that the CLI chose: its name, labels, mounts, networks. */
function containerMeta(inspect) {
  // Only the labels the CLI adds: a container also carries its image's, and the official rust image's
  // org.opencontainers.image.source names rust-lang/docker-rust.
  const labels = Object.fromEntries(Object.entries(inspect.Config?.Labels ?? {}).filter(([k]) => k.startsWith('io.sbuild')));
  return JSON.stringify({
    name: inspect.Name,
    labels,
    hostname: inspect.Config?.Hostname,
    image: inspect.Config?.Image,
    mounts: (inspect.Mounts ?? []).map((m) => [m.Name, m.Source, m.Destination]),
    networks: Object.keys(inspect.NetworkSettings?.Networks ?? {}),
  });
}

// ---- secret scan --------------------------------------------------------------------------------

const needlesOf = (canary) => [Buffer.from(canary, 'utf8'), Buffer.from(canary, 'utf16le')];

/**
 * Hits of the canary (UTF-8, UTF-16LE, and in names) under `root`, reading only files changed since
 * `sinceMs`. A file that cannot be read is tried again after the walk; what stays unreadable is counted,
 * and its path is printed for the operator (never recorded: a path is not proof of anything).
 */
export async function scanTree(root, canary, { sinceMs = 0, maxFileBytes = 1024 * 1024 * 1024, skipDirs = [], skipExtensions = ['.vhdx', '.vmdk'] } = {}) {
  const needles = needlesOf(canary);
  const lower = canary.toLowerCase();
  const result = { hits: 0, files: 0, excluded: 0, unreadable: 0 };
  const retry = [];
  const read = async (abs) => {
    const data = await readFile(abs).catch(() => undefined);
    if (data === undefined) return false;
    result.files++;
    if (needles.some((n) => data.includes(n))) result.hits++;
    return true;
  };
  const walk = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      retry.push({ abs: dir, dir: true });
      return;
    }
    for (const e of entries) {
      const abs = join(dir, e.name);
      if (e.name.toLowerCase().includes(lower)) result.hits++;
      if (e.isDirectory()) {
        if (!skipDirs.some((s) => abs === s || abs.startsWith(s + sep))) await walk(abs);
      } else if (e.isFile()) {
        if (skipExtensions.some((x) => e.name.toLowerCase().endsWith(x))) {
          result.excluded++;
          continue;
        }
        const st = await stat(abs).catch(() => undefined);
        if (st === undefined || st.mtimeMs < sinceMs) continue;
        if (st.size > maxFileBytes) {
          result.excluded++;
          continue;
        }
        if (!(await read(abs))) retry.push({ abs, dir: false });
      }
    }
  };
  await walk(root);
  for (let round = 0; round < 3 && retry.length > 0; round++) {
    await sleep(1_000);
    for (const item of retry.splice(0)) {
      if (item.dir) {
        const ok = await readdir(item.abs).then(() => true, () => false);
        if (ok) await walk(item.abs);
        else retry.push(item);
      } else if (!(await read(item.abs))) retry.push(item);
    }
  }
  result.unreadable = retry.length;
  for (const item of retry) say(`  unreadable: ${item.abs}`);
  return result;
}

/**
 * The canary in a command's output, scanned as it streams (a docker save is hundreds of MB). A failed
 * command is reported, not read as "no hits".
 */
export async function scanCommand(argv, canary) {
  const needles = needlesOf(canary);
  const keep = Math.max(...needles.map((n) => n.length)) - 1;
  return new Promise((resolveScan) => {
    const found = new Set();
    let tail = Buffer.alloc(0);
    let bytes = 0;
    const child = spawn(argv[0], argv.slice(1), { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      const window = Buffer.concat([tail, chunk]);
      needles.forEach((n, i) => {
        if (window.includes(n)) found.add(i);
      });
      tail = window.subarray(Math.max(0, window.length - keep));
    });
    child.on('error', () => resolveScan({ hits: found.size, bytes, code: -1 }));
    child.on('close', (code) => resolveScan({ hits: found.size, bytes, code: code ?? -1 }));
  });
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

/**
 * Ctrl+C as a user gives it: to every process on the CLI's console. The sender ignores it itself.
 * `times` presses from one attach, `gapMs` apart (M12: a second press while the first one's cleanup runs).
 */
export function sendCtrlC(pid, times = 1, gapMs = 100) {
  return powershell(
    `[W.K]::FreeConsole() | Out-Null; if (-not [W.K]::AttachConsole(${pid})) { exit 2 }; ` +
      '[W.K]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null; ' +
      `for ($i = 0; $i -lt ${times}; $i++) { if ($i -gt 0) { Start-Sleep -Milliseconds ${gapMs} }; [W.K]::GenerateConsoleCtrlEvent(0, 0) | Out-Null }; ` +
      'Start-Sleep -Milliseconds 300',
  );
}

export const suspend = (pid) => powershell(`[W.K]::NtSuspendProcess((Get-Process -Id ${pid}).Handle) | Out-Null`);
export const resume = (pid) => powershell(`[W.K]::NtResumeProcess((Get-Process -Id ${pid}).Handle) | Out-Null`);
export const killHard = (pid) => run('powershell.exe', ['-NoProfile', '-Command', `Stop-Process -Id ${pid} -Force`], { windowsHide: true }).catch(() => undefined);

// ---- the measurement ----------------------------------------------------------------------------

async function measureTarget(target, ctx) {
  const { accounts, clone, canary, projectId, outDir } = ctx;
  const t0 = Date.now();
  // R4 while the build runs: the helper and the build container are looked at on every poll, so a
  // write to the root after the first look still shows, and when docker says one starts or dies, so a
  // container shorter than a poll is seen too. Each look merges synchronously after its own await. Events
  // give the full id and `docker ps -q` the short one, so looks are kept under the short id.
  const looks = new Map();
  const lookOnce = async (id) => {
    const look = await lookAt(id, target).catch(() => undefined);
    const key = id.slice(0, 12);
    if (look !== undefined) looks.set(key, looks.has(key) ? mergeLooks(looks.get(key), look) : look);
  };
  const eventLooks = [];
  const stopEvents = containerEvents(projectId, (id) => eventLooks.push(lookOnce(id)));
  let build;
  let buildCode;
  try {
    // Build. dev1 logs in; the run below logs in as dev2, so neither waits for a fresh OTP step.
    build = startCli(['build', target, '--out', outDir], clone, accounts.dev1, 'dev1');
    const watching = (async () => {
      for (let done = false; !done; ) {
        done = await Promise.race([build.exit.then(() => true), sleep(300).then(() => false)]);
        for (const id of await running(projectId, 'sbuild-')) await lookOnce(id);
      }
    })();
    buildCode = await build.exit;
    await watching;
  } finally {
    stopEvents();
  }
  await Promise.all(eventLooks);
  const seen = [...looks.values()];
  const kinds = new Set(seen.map((l) => l.kind));
  record({
    id: `${target}.R4-build`,
    pass: kinds.has('helper') && kinds.has('build') && seen.every((l) => l.log === 'none' && l.readOnly && l.extra === 0 && !l.targetInMeta),
    note: `${seen.map(lookNote).join('; ')}; target name in name, labels, mounts, networks ${target.length < 4 ? 'not tested' : seen.some((l) => l.targetInMeta)}`,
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
    const look = await lookAt(appId, target);
    record({
      id: `${target}.R4-app`,
      pass: look !== undefined && look.log === 'none' && look.readOnly && look.extra === 0 && !look.targetInMeta,
      note: look === undefined ? 'the app container went away' : `${lookNote(look)}; target name in name, labels, mounts, networks ${target.length < 4 ? 'not tested' : look.targetInMeta}`,
    });
    // End the app: stop its container; the CLI then removes the volume and logs out.
    await docker('stop', '-t', '10', appId).catch(() => undefined);
  } else {
    record({ id: `${target}.R4-app`, pass: false, note: 'no app container' });
  }
  const appCode = await Promise.race([app.exit, sleep(120_000).then(() => 'timeout')]);
  const cleanMs = await waitFor(() => projectClean(projectId), 60_000);
  // docs/cli.md: an app stopped from outside (docker stop) makes `sbuild run` exit 143.
  record({ id: `${target}.R5-normal`, pass: cleanMs !== undefined && appCode === 143, note: `run exit ${appCode}; containers and tmpfs volumes gone after ${cleanMs ?? 'timeout'} ms` });
  record({ id: `${target}.R8b`, pass: cleanMs !== undefined, note: 'no container holds the app volume after the app' });
}

async function r4Images(ctx) {
  // The env images carry the project label; their saved layers must not hold the canary (L4: environment only).
  const images = [...new Set(lines(await docker('image', 'ls', '-q', ...byProject(ctx.projectId))))];
  let hits = 0;
  let bytes = 0;
  let failed = 0;
  let envLines = 0;
  for (const id of images) {
    const scan = await scanCommand(['docker', 'save', id], ctx.canary);
    hits += scan.hits;
    bytes += scan.bytes;
    if (scan.code !== 0 || scan.bytes === 0) failed++;
    // L4: the Dockerfile's own lines stay in the image history.
    envLines += lines(await docker('image', 'history', '--no-trunc', '--format', '{{.CreatedBy}}', id)).filter((l) => /\bENV\b/.test(l)).length;
  }
  record({ id: 'R4-images', pass: images.length > 0 && hits === 0 && failed === 0, note: `${images.length} env images, ${bytes} bytes saved, ${failed} failed saves, ${hits} hits; ${envLines} ENV lines in their history (L4)` });
  // Cache volumes: downloaded dependencies only (L5).
  const caches = lines(await docker('volume', 'ls', ...byProject(ctx.projectId), '--filter', 'label=io.sbuild.kind=cache', '-q'));
  let cacheHits = 0;
  let cacheFiles = 0;
  let cacheBytes = 0;
  let cacheFailed = 0;
  for (const v of caches) {
    const reader = ['docker', 'run', '--rm', '--label', 'project=SchrodingerBuild', '--network', 'none', '-v', `${v}:/c:ro`, 'alpine:3.20'];
    const scan = await scanCommand([...reader, 'sh', '-c', 'find /c -type f -exec cat {} +'], ctx.canary);
    cacheHits += scan.hits;
    cacheBytes += scan.bytes;
    if (scan.code !== 0) cacheFailed++;
    cacheFiles += Number((await run(reader[0], [...reader.slice(1), 'sh', '-c', 'find /c -type f | wc -l'], { windowsHide: true })).stdout.trim()) || 0;
  }
  record({ id: 'R4-caches', pass: cacheHits === 0 && cacheFailed === 0, note: `${caches.length} cache volumes, ${cacheFiles} files, ${cacheBytes} bytes read, ${cacheFailed} failed reads, ${cacheHits} hits` });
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
    record({ id: `R3-${label}`, pass: r.hits === 0, note: `${r.files} files read, ${r.unreadable} unreadable after 3 retries, ${r.excluded} excluded (VM disks, over 1 GiB), ${r.hits} hits` });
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
  // Two run tokens issued before sessions/revoke: the control is redeemed before it and works, the
  // other after it and is refused. So the refusal comes from the revoke, not from the token.
  const dev = await login('dev2', ctx.accounts.dev2);
  const issue = () => call('POST', `/projects/${ctx.projectId}/build-tokens`, { token: dev.accessToken, json: { purpose: 'run' } });
  const control = await issue();
  const issued = await issue();
  const before = await call('POST', '/build-tokens/redeem', { json: { token: control.data?.token } });
  const admin = await login('admin', ctx.accounts.admin);
  const revoked = await revoke(admin, ctx.accounts, 'dev2');
  await logout(admin);
  const after = await call('POST', '/build-tokens/redeem', { json: { token: issued.data?.token } });
  record({
    id: 'R7',
    pass: control.status === 201 && issued.status === 201 && before.status === 200 && revoked.status === 200 && after.status === 401,
    note: `issue HTTP ${control.status}/${issued.status}, control redeem before the revoke HTTP ${before.status}, revoke HTTP ${revoked.status}, redeem after it HTTP ${after.status} ${after.data?.error ?? ''}`.trimEnd(),
  });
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
export const WORST = { revoked: 60_000, expired: 10_000, unreachable: 280_000, 'cli-exit': 10_000, 'cli-hang': 70_000 };
/**
 * What the CLI says when a session path ends the job (messages.ts sessionEnded). expired is timed from
 * when the OTP went out, before the server sets the expiry, so its figure is a little long, never short.
 */
const REASON = { revoked: '(폐기)', expired: '(만료)', unreachable: '(서버 연락 두절)' };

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
  // The admin logs in before the clock starts: waiting for its OTP step is not the CLI's time.
  const admin = path === 'revoked' ? await login('admin', accounts.admin) : undefined;
  let t0 = Date.now();
  if (path === 'revoked') {
    await revoke(admin, accounts, account);
    await logout(admin);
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
  const gone = await waitFor(async () => (await projectContainers(projectId)).length === 0, Math.max(0, t0 - Date.now()) + WORST[path] + 120_000, 500);
  const ms = gone === undefined ? undefined : Date.now() - t0;
  // For the session paths the CLI itself must have ended the job, for that reason, with exit 3.
  const code = path in REASON ? await Promise.race([cli.exit, sleep(60_000).then(() => 'timeout')]) : undefined;
  const reasonOk = !(path in REASON) || (code === 3 && cli.err().includes(REASON[path]));
  record({
    id,
    pass: ms !== undefined && ms <= WORST[path] && reasonOk,
    note: `containers gone ${ms ?? 'timeout'} ms after it, worst case ${WORST[path]} ms${path in REASON ? `; CLI exit ${code}, said ${REASON[path]} ${reasonOk}` : ''}`,
  });
  if (path === 'unreachable') {
    await run('docker', ['compose', '-p', 'sbuild-e2e', 'start', 'server'], { cwd: ROOT, windowsHide: true });
    await waitFor(async () => (await fetch(`${BASE}/healthz`).then((r) => r.status, () => 0)) === 200, 180_000, 1000);
  }
  if (path === 'cli-hang') {
    await resume(cli.child.pid).catch(() => undefined);
    await killHard(cli.child.pid);
  }
  const ended = await Promise.race([cli.exit, sleep(60_000).then(() => 'timeout')]);
  if (ended === 'timeout') await killHard(cli.child.pid);
  // A killed or hung CLI leaves empty volume objects for the next run's sweep; the harness removes them now.
  for (const v of await projectTmpfsVolumes(projectId)) await docker('volume', 'rm', v).catch(() => undefined);
  say(`${id}: the CLI ended with ${ended}`);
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

export function flags(rest) {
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
  const targets = (flag('--targets') ?? LANGS.join(',')).split(',');
  const testbed = flag('--testbed') ?? 'xzawed/sbuild-m3-testbed';
  await mkdir(WORK, { recursive: true });
  const startedMs = Date.now();
  // A fresh canary per run, in memory only.
  const canary = `sbuild-canary-${randomBytes(12).toString('hex')}`;
  const keys = await projectKeys(accounts);
  try {
    const files = await writeProtectedRepo(crypto, keys, accounts.projectId, canary, join(WORK, 'repo'));
    const { clone, branch } = await publishAndClone(join(WORK, 'repo'), testbed, accounts.projectId, files.length);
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
  // The BuildKit records of the env images keep each Dockerfile (L4).
  const project = new RegExp(`io\\.sbuild\\.project\\s+${accounts.projectId}`);
  const records = buildRecordsText(await removeBuildRecords(docker, (text) => project.test(text)));
  await rm(WORK, { recursive: true, force: true });
  say(`removed the e2e project containers, volumes, env images and ${records}, and the work folder`);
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
  main().catch((err) => fail(err instanceof ShortCommitError ? err.message : err instanceof Error ? `${err.name}` : String(err)));
}
