#!/usr/bin/env node
// M2-B1/M2-B2 Task 6: brings up the on-prem compose stack (repository root docker-compose.yml) as project
// "sbuild-e2e" on 127.0.0.1:8080 and seeds an admin, two developers (through the invite flow) and one
// project. Passwords and OTP secrets go to %TEMP%\sbuild-e2e\accounts.json only; this script prints
// status codes and timestamps, never a secret.
//
//   node scripts/e2e/onprem.mjs up                    build, start, seed (aborts if .env or secrets/ exist)
//   node scripts/e2e/onprem.mjs env KEY=VALUE ...     change server settings in .env and recreate the server
//   node scripts/e2e/onprem.mjs admin <disable|enable> <account>
//   node scripts/e2e/onprem.mjs admin <remove-member|add-member> <account>   project membership (remove also rotates the key)
//   node scripts/e2e/onprem.mjs admin rotate [--project <name>]
//   node scripts/e2e/onprem.mjs admin destroy <version> [--project <name>] [--force]   --force: before the project is re-encrypted
//   node scripts/e2e/onprem.mjs admin create-project <name>                  adds dev1 and dev2; stores projects.<name>
//   node scripts/e2e/onprem.mjs admin audit <action> [--project <name>] [--since <ms>]
//   node scripts/e2e/onprem.mjs lease <account> <acquire|release>            edit-session rekey lease; token stays in accounts.json
//   node scripts/e2e/onprem.mjs heartbeat <account>                          prints rekeyRequired and activeVersion only
//   node scripts/e2e/onprem.mjs down                  compose down -v, then remove the .env and secrets/ it wrote
//
// SBUILD_BUILD_PROXY (e.g. http://http.docker.internal:3128) is passed to the server image build as proxy build args.
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENV_FILE = join(ROOT, '.env');
const SECRETS_DIR = join(ROOT, 'secrets');
const SECRETS_MARKER = join(SECRETS_DIR, '.sbuild-e2e');
const ENV_MARKER = '# written by scripts/e2e/onprem.mjs';
const OUT_DIR = join(tmpdir(), 'sbuild-e2e');
const ACCOUNTS_FILE = join(OUT_DIR, 'accounts.json');
const TOTP_STEPS_FILE = join(OUT_DIR, 'totp-steps.json');
const PROJECT = 'sbuild-e2e';
const BASE = 'http://127.0.0.1:8080';
const DEVELOPERS = ['dev1', 'dev2'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (line) => console.log(`${new Date().toISOString()} ${line}`);

function fail(message) {
  console.error(`onprem: ${message}`);
  process.exit(1);
}

function compose(args, opts = {}) {
  // Some kernels bridge Ethernet between veths but drop TCP. Host networking keeps the
  // published loopback ports and lets the server reach Postgres without that bridge.
  const files = process.env.SBUILD_E2E_HOSTNET === '1' ? ['-f', 'docker-compose.yml', '-f', 'scripts/e2e/compose.hostnet.yml'] : [];
  return execFileSync('docker', ['compose', '-p', PROJECT, ...files, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
    env: opts.env === undefined ? process.env : { ...process.env, ...opts.env },
  });
}

// ---- TOTP (RFC 6238: HMAC-SHA1, 6 digits, 30 s) ------------------------------------------------

function base32Decode(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of text.replace(/[\s=]/g, '').toUpperCase()) {
    const v = alphabet.indexOf(c);
    if (v < 0) throw new Error('bad base32');
    bits += v.toString(2).padStart(5, '0');
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}

function hotp(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const currentStep = () => Math.floor(Date.now() / 30_000);

function readSteps() {
  return existsSync(TOTP_STEPS_FILE) ? JSON.parse(readFileSync(TOTP_STEPS_FILE, 'utf8')) : {};
}

/** A code for a time step after the last one this script used for the account (the server refuses a reused step). */
async function nextOtp(name, secret) {
  const steps = readSteps();
  const last = typeof steps[name] === 'number' ? steps[name] : -1;
  while (currentStep() <= last) await sleep(30_000 - (Date.now() % 30_000) + 200);
  const step = currentStep();
  writeFileSync(TOTP_STEPS_FILE, JSON.stringify({ ...readSteps(), [name]: step }, null, 2));
  return hotp(secret, step);
}

/** Waits until every account's last used step is in the past, so the harness's first login cannot replay it. */
async function waitPastUsedSteps() {
  const last = Math.max(-1, ...Object.values(readSteps()));
  while (currentStep() <= last) await sleep(30_000 - (Date.now() % 30_000) + 200);
}

// ---- HTTP --------------------------------------------------------------------------------------

async function call(method, path, { token, json, form } = {}) {
  const headers = { 'x-schrodinger-client': 'cli' };
  if (token) headers.authorization = `Bearer ${token}`;
  let body;
  if (json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body });
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    // HTML link pages
  }
  return { status: res.status, data };
}

async function expectStatus(label, promise, want) {
  const res = await promise;
  say(`${label}: HTTP ${res.status}`);
  if (res.status !== want) fail(`${label} answered ${res.status}, expected ${want}`);
  return res.data;
}

async function waitHealthy(timeoutMs = 180_000) {
  const t0 = Date.now();
  for (;;) {
    const status = await fetch(`${BASE}/healthz`).then((r) => r.status, () => 0);
    if (status === 200) return say(`healthz: HTTP 200 after ${Date.now() - t0} ms`);
    if (Date.now() - t0 > timeoutMs) fail(`server not healthy after ${timeoutMs} ms (last status ${status})`);
    await sleep(1000);
  }
}

async function login(name, account) {
  const totp = await nextOtp(name, account.totpSecret);
  return expectStatus(`login ${name}`, call('POST', '/auth/login', { json: { email: account.email, password: account.password, totp } }), 200);
}

async function logout(tokens) {
  await call('POST', '/auth/logout', { json: { refreshToken: tokens.refreshToken } }).catch(() => undefined);
}

// ---- .env --------------------------------------------------------------------------------------

function envText(values) {
  return [ENV_MARKER, ...Object.entries(values).map(([k, v]) => `${k}=${v}`), ''].join('\n');
}

function readEnv() {
  const text = readFileSync(ENV_FILE, 'utf8');
  if (!text.startsWith(ENV_MARKER)) fail('.env was not written by this script; refusing to touch it');
  const values = {};
  for (const line of text.split(/\r?\n/).slice(1)) {
    const i = line.indexOf('=');
    if (i > 0) values[line.slice(0, i)] = line.slice(i + 1);
  }
  return values;
}

// ---- commands ----------------------------------------------------------------------------------

async function up() {
  if (existsSync(ENV_FILE) || existsSync(SECRETS_DIR)) fail('.env or secrets/ already exists in the repository root; not overwriting');
  mkdirSync(OUT_DIR, { recursive: true });
  if (existsSync(ACCOUNTS_FILE)) fail(`${ACCOUNTS_FILE} already exists; run "down" first`);

  mkdirSync(SECRETS_DIR);
  writeFileSync(SECRETS_MARKER, '');
  writeFileSync(join(SECRETS_DIR, 'root_key'), randomBytes(32).toString('base64'), { encoding: 'ascii' });
  writeFileSync(
    ENV_FILE,
    envText({
      ROOT_KEY_ID: 'e2e-1',
      POSTGRES_USER: 'sbuild',
      POSTGRES_DB: 'sbuild',
      POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
      REQUIRE_HTTPS: 'false',
      TRUST_PROXY: 'false',
      MAIL_TRANSPORT: 'log',
      PUBLIC_BASE_URL: BASE,
      EDIT_SESSION_TTL_SEC: '86400',
    }),
  );
  say('wrote .env and secrets/root_key');

  const proxy = process.env.SBUILD_BUILD_PROXY;
  const proxyArgs = proxy ? ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].flatMap((n) => ['--build-arg', `${n}=${proxy}`]) : [];
  say(`building the server image${proxy ? ' (proxy build args from SBUILD_BUILD_PROXY)' : ''}`);
  compose(['build', ...proxyArgs, 'server'], { inherit: true });
  compose(['up', '-d', '--wait'], { inherit: true });
  await waitHealthy();

  const accounts = {};
  const adminPassword = randomBytes(18).toString('base64url');
  let boot;
  try {
    boot = compose([
      'exec', '-T', 'server', 'node', 'packages/server/dist/bootstrap.js', 'create-admin',
      // One argument each: a base64url password can start with '-', which parseArgs refuses as a separate value.
      '--email=admin@e2e.local', `--password=${adminPassword}`,
    ]);
  } catch (err) {
    // The error message carries the command line, which has the password.
    fail(`create-admin failed (exit ${err.status ?? 'n/a'})`);
  }
  const uri = boot.match(/otpauth:\/\/\S+/)?.[0];
  const adminId = /admin user id: (\S+)/.exec(boot)?.[1];
  if (uri === undefined || adminId === undefined) fail('create-admin output did not have the expected lines');
  accounts.admin = { server: BASE, email: 'admin@e2e.local', password: adminPassword, totpSecret: new URL(uri).searchParams.get('secret'), userId: adminId };
  say('create-admin: ok');

  const admin = await login('admin', accounts.admin);
  for (const name of DEVELOPERS) accounts[name] = await invite(admin.accessToken, name);

  const { id: projectId } = await expectStatus('create project', call('POST', '/admin/projects', { token: admin.accessToken, json: { name: 'e2e' } }), 201);
  for (const name of DEVELOPERS) {
    await expectStatus(`add member ${name}`, call('POST', `/admin/projects/${projectId}/members`, { token: admin.accessToken, json: { userId: accounts[name].userId } }), 204);
  }
  await logout(admin);

  writeFileSync(ACCOUNTS_FILE, JSON.stringify({ projectId, projects: { e2e: projectId }, ...accounts }, null, 2));
  say(`wrote ${ACCOUNTS_FILE} (projectId ${projectId})`);
  await waitPastUsedSteps();
  say('ready');
}

async function invite(adminToken, name) {
  const email = `${name}@e2e.local`;
  const password = randomBytes(18).toString('base64url');
  const created = await expectStatus(`invite ${name}`, call('POST', '/admin/users', { token: adminToken, json: { email, role: 'developer' } }), 201);
  const token = new URL(created.inviteUrl).pathname.split('/').pop();

  await expectStatus(`open invite ${name}`, call('GET', `/links/${token}`), 200);
  let code;
  for (let i = 0; i < 40 && code === undefined; i++) {
    await sleep(500);
    const lines = compose(['logs', 'server', '--no-log-prefix', '--no-color']).split('\n').filter((l) => l.includes(`mail to=${email} `));
    code = lines.length > 0 ? /확인 코드: (\d{6})/.exec(lines[lines.length - 1])?.[1] : undefined;
  }
  if (code === undefined) fail(`no invite code for ${name} in the server log`);

  const verify = await expectStatus(`invite verify ${name}`, call('POST', `/links/${token}/invite/verify`, { form: { code } }), 200);
  let step = /name="step" value="([^"]+)"/.exec(verify)?.[1];
  const pw = await expectStatus(`invite password ${name}`, call('POST', `/links/${token}/invite/password`, { form: { step, password, confirm: password } }), 200);
  const totpSecret = /<p><code>([^<]+)<\/code><\/p>/.exec(pw)?.[1].replace(/\s+/g, '');
  step = /name="step" value="([^"]+)"/.exec(pw)?.[1];
  if (totpSecret === undefined || step === undefined) fail(`invite password page for ${name} did not have the expected form`);
  const code2 = await nextOtp(name, totpSecret);
  await expectStatus(`invite complete ${name}`, call('POST', `/links/${token}/invite/complete`, { form: { step, code: code2 } }), 200);
  return { server: BASE, email, password, totpSecret, userId: created.id };
}

async function setEnv(pairs) {
  if (pairs.length === 0) fail('usage: env KEY=VALUE ...');
  const values = readEnv();
  for (const pair of pairs) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(pair);
    if (!m) fail(`not KEY=VALUE: ${pair.split('=')[0]}`);
    values[m[1]] = m[2];
  }
  writeFileSync(ENV_FILE, envText(values));
  say(`updated .env: ${pairs.map((p) => p.split('=')[0]).join(', ')}`);
  compose(['up', '-d', '--wait', '--no-build', '--force-recreate', 'server'], { inherit: true });
  await waitHealthy();
}

const ADMIN_USAGE = 'usage: admin <disable|enable|remove-member|add-member> <account> | rotate [--project name] | destroy <version> [--project name] [--force] | create-project <name> | audit <action> [--project name] [--since ms]';
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUDIT_ACTION = /^[a-z][a-z0-9._]{0,63}$/;

function readAccounts() {
  return JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8'));
}

function writeAccounts(accounts) {
  writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2));
}

/** `--project` defaults to the project `up` created. */
function resolveProject(accounts, name) {
  if (name === undefined) {
    if (typeof accounts.projectId !== 'string' || !UUID.test(accounts.projectId)) fail('accounts.json has no projectId');
    return accounts.projectId;
  }
  if (!NAME.test(name)) fail('bad project name');
  const id = accounts.projects?.[name];
  if (typeof id !== 'string' || !UUID.test(id)) fail(`unknown project ${name}`);
  return id;
}

function errorCode(data) {
  const code = data && typeof data === 'object' ? data.error : undefined;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? ` code=${code}` : '';
}

/** Drops DEK and name-key material from an edit-session issue body. The token string is kept by the caller. */
function wipeIssuedKeys(data) {
  if (!data || typeof data !== 'object') return;
  if (data.dek && typeof data.dek === 'object' && typeof data.dek.key === 'string') {
    Buffer.from(data.dek.key).fill(0);
    data.dek.key = '';
  }
  if (typeof data.nameKey === 'string') {
    Buffer.from(data.nameKey).fill(0);
    data.nameKey = '';
  }
}

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--project' || arg === '--since') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) fail(`missing value for ${arg}`);
      flags[arg.slice(2)] = value;
    } else if (arg === '--force') flags.force = true;
    else if (arg.startsWith('--')) fail(`unknown flag ${arg}`);
    else rest.push(arg);
  }
  return { flags, rest };
}

async function adminAction(action, name) {
  if (!['disable', 'enable', 'remove-member', 'add-member'].includes(action) || !name) fail(ADMIN_USAGE);
  const accounts = readAccounts();
  const target = accounts[name];
  if (target?.userId === undefined) fail(`unknown account ${name}`);
  const admin = await login('admin', accounts.admin);
  const members = `/admin/projects/${accounts.projectId}/members`;
  let res;
  if (action === 'remove-member') res = await call('DELETE', `${members}/${target.userId}`, { token: admin.accessToken });
  else if (action === 'add-member') res = await call('POST', members, { token: admin.accessToken, json: { userId: target.userId } });
  else res = await call('POST', `/admin/users/${target.userId}/${action}`, { token: admin.accessToken });
  const at = Date.now();
  // remove-member rotates the project key; its answer is { newVersion }.
  const version = Number.isInteger(res.data?.newVersion) ? ` newVersion=${res.data.newVersion}` : '';
  say(`${action} ${name}: HTTP ${res.status} at=${at}${version}`);
  await logout(admin);
  if (res.status >= 300) process.exit(1);
}

async function rotateKey(projectName) {
  const accounts = readAccounts();
  const id = resolveProject(accounts, projectName);
  const admin = await login('admin', accounts.admin);
  const res = await call('POST', `/admin/projects/${id}/keys/rotate`, { token: admin.accessToken });
  const at = Date.now();
  await logout(admin);
  const version = Number.isInteger(res.data?.version) ? ` version=${res.data.version}` : '';
  say(`rotate: HTTP ${res.status} at=${at}${version}${res.status === 200 ? '' : errorCode(res.data)}`);
  if (res.status !== 200 || !Number.isInteger(res.data?.version)) process.exit(1);
}

async function destroyKey(version, projectName, force) {
  const accounts = readAccounts();
  const id = resolveProject(accounts, projectName);
  const admin = await login('admin', accounts.admin);
  const res = await call('POST', `/admin/projects/${id}/keys/${version}/destroy`, { token: admin.accessToken, json: force ? { force: true } : undefined });
  const at = Date.now();
  await logout(admin);
  say(`destroy ${version}: HTTP ${res.status} at=${at}${res.status === 204 ? '' : errorCode(res.data)}`);
  if (res.status !== 204) process.exit(1);
}

async function createProject(name) {
  if (!NAME.test(name)) fail('usage: admin create-project <name>');
  const accounts = readAccounts();
  if (accounts.projects?.[name] !== undefined) fail(`project ${name} already exists`);
  const admin = await login('admin', accounts.admin);
  const created = await call('POST', '/admin/projects', { token: admin.accessToken, json: { name } });
  const id = created.data?.id;
  say(`create-project ${name}: HTTP ${created.status}${typeof id === 'string' ? '' : errorCode(created.data)}`);
  if (created.status !== 201 || typeof id !== 'string' || !UUID.test(id)) {
    await logout(admin);
    process.exit(1);
  }
  for (const member of DEVELOPERS) {
    const added = await call('POST', `/admin/projects/${id}/members`, { token: admin.accessToken, json: { userId: accounts[member].userId } });
    say(`add member ${member}: HTTP ${added.status}${added.status === 204 ? '' : errorCode(added.data)}`);
    if (added.status !== 204) {
      await logout(admin);
      process.exit(1);
    }
  }
  await logout(admin);
  accounts.projects = { ...accounts.projects, [name]: id };
  writeAccounts(accounts);
}

async function auditLog(action, flags) {
  if (!AUDIT_ACTION.test(action)) fail('bad audit action');
  if (flags.since !== undefined && !/^\d{1,16}$/.test(flags.since)) fail('bad --since');
  const accounts = readAccounts();
  const projectId = resolveProject(accounts, flags.project);
  const env = readEnv();
  const since = flags.since === undefined ? '' : ` AND at >= to_timestamp(${flags.since}::numeric / 1000.0)`;
  const sql = `SELECT (EXTRACT(EPOCH FROM at) * 1000)::bigint, result, COALESCE(detail->>'version',''), COALESCE(detail->>'rekeyRequired','') FROM audit_log WHERE action = '${action}' AND project_id = '${projectId}'${since} ORDER BY id`;
  let out;
  try {
    out = compose(['exec', '-T', 'postgres', 'psql', '-U', env.POSTGRES_USER, '-d', env.POSTGRES_DB, '-v', 'ON_ERROR_STOP=1', '-A', '-F', '|', '-t', '-c', sql]);
  } catch {
    fail('audit query failed');
  }
  let rows = 0;
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue;
    const [at, result, version, rekeyRequired] = line.split('|');
    if (!/^\d+$/.test(at) || (result !== 'ok' && result !== 'denied' && result !== 'error')) fail('audit query failed');
    let text = `at=${at} result=${result}`;
    if (version !== '') text += ` version=${version}`;
    if (rekeyRequired !== '') text += ` rekeyRequired=${rekeyRequired}`;
    say(`audit ${action}: ${text}`);
    rows += 1;
  }
  say(`audit ${action}: rows=${rows}`);
}

async function adminCommand(args) {
  const { flags, rest } = parseFlags(args);
  const [action, ...pos] = rest;
  if (flags.force && action !== 'destroy') fail(ADMIN_USAGE);
  if (action === 'rotate' && pos.length === 0 && flags.since === undefined) return rotateKey(flags.project);
  if (action === 'destroy' && pos.length === 1 && /^[1-9]\d{0,8}$/.test(pos[0]) && flags.since === undefined) return destroyKey(pos[0], flags.project, flags.force === true);
  if (action === 'create-project' && pos.length === 1 && flags.project === undefined && flags.since === undefined) return createProject(pos[0]);
  if (action === 'audit' && pos.length === 1) return auditLog(pos[0], flags);
  if (['disable', 'enable', 'remove-member', 'add-member'].includes(action) && pos.length === 1 && flags.project === undefined && flags.since === undefined) {
    return adminAction(action, pos[0]);
  }
  fail(ADMIN_USAGE);
}

async function lease(name, op) {
  if (!NAME.test(name ?? '') || (op !== 'acquire' && op !== 'release')) fail('usage: lease <account> <acquire|release>');
  const accounts = readAccounts();
  const account = accounts[name];
  if (account?.password === undefined) fail(`unknown account ${name}`);
  if (op === 'release') {
    const token = accounts.leaseTokens?.[name];
    if (typeof token !== 'string' || token.length === 0) fail(`no lease token for ${name}`);
    const released = await call('DELETE', '/edit-sessions/current/rekey-lease', { token });
    const ended = await call('DELETE', '/edit-sessions/current', { token });
    if (ended.status === 204) {
      delete accounts.leaseTokens[name];
      if (Object.keys(accounts.leaseTokens).length === 0) delete accounts.leaseTokens;
      writeAccounts(accounts);
    }
    say(`lease ${name} release: lease HTTP ${released.status}${errorCode(released.data)} session HTTP ${ended.status}${errorCode(ended.data)}`);
    if (released.status !== 204 || ended.status !== 204) process.exit(1);
    return;
  }
  const loggedIn = await login(name, account);
  const projectId = resolveProject(accounts, undefined);
  const issued = await call('POST', `/projects/${projectId}/edit-sessions`, { token: loggedIn.accessToken, json: { cloneId: randomUUID() } });
  const sessionToken = typeof issued.data?.token === 'string' ? issued.data.token : undefined;
  wipeIssuedKeys(issued.data);
  say(`lease ${name} issue: HTTP ${issued.status}${issued.status === 201 ? '' : errorCode(issued.data)}`);
  if (issued.status !== 201 || sessionToken === undefined) {
    await logout(loggedIn);
    process.exit(1);
  }
  const acquired = await call('POST', '/edit-sessions/current/rekey-lease', { token: sessionToken });
  say(`lease ${name} acquire: HTTP ${acquired.status}${acquired.status === 200 ? '' : errorCode(acquired.data)}`);
  await logout(loggedIn);
  if (acquired.status !== 200) {
    await call('DELETE', '/edit-sessions/current', { token: sessionToken });
    process.exit(1);
  }
  accounts.leaseTokens = { ...accounts.leaseTokens, [name]: sessionToken };
  writeAccounts(accounts);
}

async function heartbeat(name) {
  if (!NAME.test(name ?? '')) fail('usage: heartbeat <account>');
  const accounts = readAccounts();
  const token = accounts.leaseTokens?.[name];
  if (typeof token !== 'string' || token.length === 0) fail(`no lease token for ${name}`);
  const res = await call('POST', '/edit-sessions/current/heartbeat', { token });
  const at = Date.now();
  if (res.status !== 200) {
    say(`heartbeat ${name}: HTTP ${res.status} at=${at}${errorCode(res.data)}`);
    process.exit(1);
  }
  const rekey = res.data?.rekeyRequired;
  const version = res.data?.activeVersion;
  const rekeyText = rekey === true || rekey === false ? String(rekey) : 'n/a';
  const versionText = Number.isInteger(version) ? String(version) : 'n/a';
  say(`heartbeat ${name}: HTTP 200 at=${at} rekeyRequired=${rekeyText} activeVersion=${versionText}`);
}

function down() {
  if (existsSync(ACCOUNTS_FILE)) {
    try {
      const accounts = readAccounts();
      if (accounts.leaseTokens !== undefined) {
        delete accounts.leaseTokens;
        writeAccounts(accounts);
      }
    } catch {
      // The file is removed below either way.
    }
  }
  for (const f of [ACCOUNTS_FILE, TOTP_STEPS_FILE]) rmSync(f, { force: true });
  // docker-compose.yml marks POSTGRES_PASSWORD required; without .env a placeholder keeps teardown from depending on it.
  compose(['down', '-v'], { inherit: true, env: existsSync(ENV_FILE) ? undefined : { POSTGRES_PASSWORD: 'unused' } });
  if (existsSync(ENV_FILE)) {
    if (!readFileSync(ENV_FILE, 'utf8').startsWith(ENV_MARKER)) fail('.env was not written by this script; left in place');
    rmSync(ENV_FILE);
  }
  if (existsSync(SECRETS_DIR)) {
    if (!existsSync(SECRETS_MARKER)) fail('secrets/ was not written by this script; left in place');
    rmSync(SECRETS_DIR, { recursive: true });
  }
  say('removed accounts.json, the stack, .env, secrets/');
}

const [command, ...args] = process.argv.slice(2);
switch (command) {
  case 'up':
    await up();
    break;
  case 'env':
    await setEnv(args);
    break;
  case 'admin':
    await adminCommand(args);
    break;
  case 'lease':
    await lease(args[0], args[1]);
    break;
  case 'heartbeat':
    await heartbeat(args[0]);
    break;
  case 'down':
    down();
    break;
  default:
    fail(`usage: onprem.mjs <up|env|admin|lease|heartbeat|down>; ${ADMIN_USAGE}`);
}
