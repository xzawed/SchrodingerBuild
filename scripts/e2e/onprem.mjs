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
//   node scripts/e2e/onprem.mjs down                  compose down -v, then remove the .env and secrets/ it wrote
//
// SBUILD_BUILD_PROXY (e.g. http://http.docker.internal:3128) is passed to the server image build as proxy build args.
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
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
  return execFileSync('docker', ['compose', '-p', PROJECT, ...args], {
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
      '--email', 'admin@e2e.local', '--password', adminPassword,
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

  writeFileSync(ACCOUNTS_FILE, JSON.stringify({ projectId, ...accounts }, null, 2));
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

const ADMIN_USAGE = 'usage: admin <disable|enable|remove-member|add-member> <account>';

async function adminAction(action, name) {
  if (!['disable', 'enable', 'remove-member', 'add-member'].includes(action) || !name) fail(ADMIN_USAGE);
  const accounts = JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8'));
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

function down() {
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
    await adminAction(args[0], args[1]);
    break;
  case 'down':
    down();
    break;
  default:
    fail(`usage: onprem.mjs <up|env|admin|down>; ${ADMIN_USAGE}`);
}
