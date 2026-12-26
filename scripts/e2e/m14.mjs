#!/usr/bin/env node
// M14 measurement (design docs/superpowers/specs/2026-12-26-m14-deploy-credentials-design.md 7.2, plan
// docs/superpowers/plans/2026-12-26-m14-deploy-credentials.md Tasks 9 and 10): a sealed file run by
// systemd with a deploy credential, against the on-prem stack of onprem.mjs. C1–C9 of the design.
//
// The unit is the one printed in docs/operations/deploy-run.md, so what is measured is what is documented.
// The canary and the credentials stay in this process's memory, but for the credential file of the
// service itself. Results are ids, booleans, times, codes and counts: never a secret, a key or a path.
//
//   node scripts/e2e/onprem.mjs up
//   pnpm build && pnpm --filter @sbuild/cli run pack:cli
//   node scripts/e2e/m14.mjs run C1 C6 C7     Linux with systemd, docker and sudo without a password (a GitHub runner)
//   node scripts/e2e/m14.mjs run C8           Windows
//   node scripts/e2e/m14.mjs clean            the unit, the credential file, the e2e project's containers, volumes and images
//
// It installs the CLI, a user and a unit on the machine: run the Linux cases on a machine you can throw away.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  byProject,
  commitRepo,
  containerEvents,
  docker,
  lines,
  login,
  logout,
  portFree,
  projectClean,
  projectContainers,
  projectKeys,
  projectTmpfsVolumes,
  readAccounts,
  running,
  say,
  sendCtrlC,
  startCli,
  waitFor,
} from './m3a.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = join(tmpdir(), 'sbuild-e2e');
const WORK = join(OUT_DIR, 'm14');
const RESULTS = join(OUT_DIR, 'm14.jsonl');
const BASE = 'http://127.0.0.1:8080';
const CLI = join(ROOT, 'packages', 'cli', 'dist', 'sbuild.mjs');
const GUIDE = join(ROOT, 'docs', 'operations', 'deploy-run.md');
const APP_PORT = 18090;
const SERVICE = 'sbuild-m14';
const UNIT_FILE = `/etc/systemd/system/${SERVICE}.service`;
// The paths of the guide.
const INSTALLED_CLI = '/usr/local/bin/sbuild';
const BUNDLE = '/srv/app/app.sbx';
const CREDENTIAL = '/etc/sbuild/app.credential';
/** Longer than RestartSec, so a unit that would come back has come back. */
const STAYS_DOWN_MS = 45_000;
export const CASES = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9'];
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { pass: 0, fail: 0 };

function fail(message) {
  console.error(`m14: ${message}`);
  process.exit(1);
}

// ---- the parts m14.test.mjs checks ----------------------------------------------------------------

/** The guide's unit, pointed at `server`. Its other paths are used as they are written there. */
export function guideUnit(markdown, server) {
  const unit = /^```ini\n(\[Unit\]\n[^`]*)```$/m.exec(markdown.replaceAll('\r\n', '\n'))?.[1];
  if (unit === undefined) throw new Error('the guide has no unit');
  for (const part of [`ExecStart=${INSTALLED_CLI} run ${BUNDLE} `, 'https://keys.example.com', CREDENTIAL]) {
    if (unit.split(part).length !== 2) throw new Error('the guide unit is not the one this harness knows');
  }
  return unit.replace('https://keys.example.com', server);
}

/** The unit after step 2 of the guide's "비밀을 암호화해 두기". */
export function encryptedUnit(unit, markdown) {
  const plain = `LoadCredential=sbuild:${CREDENTIAL}`;
  const line = `LoadCredentialEncrypted=sbuild:${CREDENTIAL}.enc`;
  if (!markdown.includes(`\`${line}\``) || unit.split(plain).length !== 2) throw new Error('the guide encrypts in another way than this harness knows');
  return unit.replace(plain, line);
}

/** ms from `since` to the first look from which on nothing of the app was there; undefined if it was there at the end. */
export function goneAfter(rows, since) {
  const there = rows.findLastIndex((r) => r.containers > 0 || r.volumes > 0 || r.answers);
  return there + 1 < rows.length ? rows[there + 1].t - since : undefined;
}

export function hitNote(found) {
  return found
    .map((f) => {
      if (Object.keys(f).some((k) => k !== 'place' && k !== 'hits') || !Number.isInteger(f.hits)) throw new Error('a hit is a place and a count');
      return `${f.place} ${f.hits}`;
    })
    .join(', ');
}

/** One line of m14.jsonl. */
export function resultLine(entry, at = new Date()) {
  if (typeof entry.id !== 'string' || typeof entry.pass !== 'boolean') throw new Error('a result has an id and pass');
  if (Object.keys(entry).some((k) => !['id', 'pass', 'ms', 'note'].includes(k))) throw new Error('a result has an id, pass, ms and note only');
  const line = `${JSON.stringify({ at: at.toISOString(), ...entry })}\n`;
  if (line.includes('sbdc_')) throw new Error('a secret in a result');
  return line;
}

export function parseShow(text) {
  return Object.fromEntries(lines(text).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

/** C7: every route but the credential's own two and the login. m14.test.mjs compares it with the server's code. */
export const SECRET_ROUTES = [
  'GET /admin/users',
  'POST /admin/users',
  'POST /admin/users/:id/invite',
  'POST /admin/users/:id/totp/reset',
  'POST /admin/users/:id/password/reset',
  'POST /admin/users/:id/enable',
  'POST /admin/users/:id/disable',
  'POST /admin/users/:id/unlock',
  'POST /admin/users/:id/sessions/revoke',
  'GET /admin/projects',
  'POST /admin/projects',
  'GET /admin/projects/:id/members',
  'POST /admin/projects/:id/members',
  'DELETE /admin/projects/:id/members/:userId',
  'POST /admin/projects/:id/keys/rotate',
  'POST /admin/projects/:id/keys/:version/destroy',
  'POST /admin/projects/:id/deploy-credentials',
  'GET /admin/projects/:id/deploy-credentials',
  'POST /admin/projects/:id/deploy-credentials/:credentialId/revoke',
  'POST /admin/master-key/rotate',
  'POST /admin/root-key/rewrap',
  'GET /admin/audit',
  'POST /auth/refresh',
  'POST /auth/logout',
  'GET /me',
  'POST /build-tokens/redeem',
  'GET /projects',
  'GET /projects/:id',
  'GET /projects/:id/keys/active',
  'GET /projects/:id/keys/:version',
  'POST /projects/:id/build-tokens',
  'POST /projects/:id/rekey-complete',
  'POST /projects/:id/edit-sessions',
  'POST /edit-sessions/current/heartbeat',
  'GET /edit-sessions/current/keys',
  'GET /edit-sessions/current/keys/:version',
  'POST /edit-sessions/current/rekey-lease',
  'DELETE /edit-sessions/current/rekey-lease',
  'POST /edit-sessions/current/rekey-complete',
  'DELETE /edit-sessions/current',
];

// ---- small helpers --------------------------------------------------------------------------------

function record(entry) {
  appendFileSync(RESULTS, resultLine(entry));
  results[entry.pass ? 'pass' : 'fail']++;
  say(`${entry.id}: ${entry.pass ? 'PASS' : 'FAIL'} ${entry.ms === undefined ? '' : `${entry.ms} ms `}${entry.note ?? ''}`.trimEnd());
}

/** Runs as root. `input` goes to stdin; an error never carries it. */
function sudo(args, input) {
  return new Promise((done, reject) => {
    const child = spawn('sudo', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? done(Buffer.concat(out)) : reject(Object.assign(new Error(`sudo ${args[0]} exited ${code}`), { code, out: Buffer.concat(out) }))));
    child.stdin.end(input);
  });
}

async function api(method, path, { token, json } = {}) {
  const headers = { 'x-schrodinger-client': 'cli' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (json !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  return { status: res.status, data: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : undefined };
}

const compose = (...args) => run('docker', ['compose', '-p', 'sbuild-e2e', ...args], { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

/** The database's answer to one query. Values are UUIDs and numbers this harness made. */
async function sql(query) {
  return (await compose('exec', '-T', 'postgres', 'psql', '-U', 'sbuild', '-d', 'sbuild', '-v', 'ON_ERROR_STOP=1', '-A', '-t', '-c', query)).stdout.trim();
}

async function serverHealthy() {
  return waitFor(() => fetch(`${BASE}/healthz`).then((r) => r.ok, () => false), 120_000, 500);
}

/** One request as admin (or another account), with a login of its own. */
async function as(ctx, name, fn) {
  const tokens = await login(name, ctx.accounts[name]);
  try {
    return await fn(tokens.accessToken);
  } finally {
    await logout(tokens);
  }
}

const credentialsPath = (ctx) => `/admin/projects/${ctx.projectId}/deploy-credentials`;

async function createCredential(ctx, by = 'admin') {
  const res = await as(ctx, by, (token) => api('POST', credentialsPath(ctx), { token, json: { label: `m14-${randomBytes(4).toString('hex')}`, expiresInDays: 90 } }));
  if (res.status !== 201) fail(`create credential: HTTP ${res.status}`);
  return res.data;
}

// ---- the project, the bundle and the service ------------------------------------------------------

const CONFIG = `targets:
  app:
    build:
      dockerfile: build.Dockerfile
      command: [sh, -c, "mkdir -p out && cp server.js out/server.js"]
      artifacts: [out]
      network: false
    run:
      dockerfile: run.Dockerfile
      command: [node, out/server.js]
      ports: [${APP_PORT}]
`;

/** Answers with the canary, writes a line for every request, and exits 3 when asked to. */
const appSource = (canary) => `const http = require('http');
const canary = '${canary}';
console.log('app started');
http.createServer((req, res) => {
  console.log('app request');
  res.end(req.url === '/exit3' ? 'bye' : 'app:' + canary);
  if (req.url === '/exit3') setTimeout(() => process.exit(3), 100);
}).listen(${APP_PORT}, '0.0.0.0');
`;

/** Encrypts the project into a repository of its own and seals it with \`sbuild build\`, as dev1. */
async function makeBundle(ctx) {
  const repo = join(WORK, 'repo');
  const out = join(WORK, 'out');
  await rm(WORK, { recursive: true, force: true });
  const node = (await readFile(join(ROOT, 'examples', 'node', 'run.Dockerfile'), 'utf8')).split('\n')[0].trim();
  const files = { 'schrodinger.yml': CONFIG, 'build.Dockerfile': `${node}\n`, 'run.Dockerfile': `${node}\n`, 'server.js': appSource(ctx.canary) };
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(repo, ...ctx.crypto.encryptPath(ctx.keys.nameKey, rel).split('/'));
    await mkdir(dirname(abs), { recursive: true });
    ctx.sealed[rel] = ctx.crypto.encryptFile({ key: ctx.keys.key, projectId: ctx.projectId, dekVersion: ctx.keys.version, relPath: rel, plaintext: Buffer.from(text, 'utf8') });
    await writeFile(abs, ctx.sealed[rel]);
  }
  await commitRepo(repo, 'main', Object.keys(files).length);
  for (const [k, v] of [['sbuild.server', BASE], ['sbuild.projectId', ctx.projectId]]) await run('git', ['-C', repo, 'config', '--local', k, v]);
  const cli = startCli(['build', 'app', '--out', out], repo, ctx.accounts.dev1, 'dev1');
  const code = await cli.exit;
  const bundle = (await readdir(out).catch(() => [])).find((n) => n.endsWith('.sbx'));
  if (code !== 0 || bundle === undefined) fail(`sbuild build exited ${code}`);
  ctx.bundle = join(out, bundle);
}

/** The guide's "서버 준비" and unit, on this machine. */
async function installService(ctx) {
  const tarball = (await readdir(join(ROOT, 'packages', 'cli', 'dist'))).find((n) => /^sbuild-cli-.*\.tgz$/.test(n));
  if (tarball === undefined) fail('no CLI tarball: run pnpm --filter @sbuild/cli run pack:cli first');
  // systemd's PATH does not hold a tool cache's node.
  await sudo(['ln', '-sfn', process.execPath, '/usr/local/bin/node']);
  await sudo(['env', `PATH=${process.env.PATH}`, 'npm', 'install', '-g', '--prefix', '/usr/local', join(ROOT, 'packages', 'cli', 'dist', tarball)]);
  await run('id', ['sbuild']).catch(() => sudo(['useradd', '--system', '--create-home', 'sbuild']));
  await sudo(['usermod', '-aG', 'docker', 'sbuild']);
  await sudo(['install', '-d', '-m', '0755', dirname(BUNDLE)]);
  await sudo(['install', '-m', '0644', ctx.bundle, BUNDLE]);
  await sudo(['install', '-d', '-m', '0700', dirname(CREDENTIAL)]);
  ctx.guide = await readFile(GUIDE, 'utf8');
  await putUnit(guideUnit(ctx.guide, BASE));
}

async function putUnit(text) {
  await sudo(['tee', UNIT_FILE], text);
  await sudo(['systemctl', 'daemon-reload']);
}

/** The guide's command. Node gives a child a socket as its stdin, which /dev/stdin cannot open; cat makes it a pipe. */
const putCredential = (secret) => sudo(['sh', '-c', `cat | install -m 0600 /dev/stdin ${CREDENTIAL}`], `${secret}\n`);
const systemctl = (...args) => sudo(['systemctl', ...args]);
const show = async () => parseShow((await run('systemctl', ['show', SERVICE, '-p', 'ActiveState,SubState,Result,ExecMainStatus,NRestarts,MainPID'], { encoding: 'utf8' })).stdout);
const journal = async (...args) => (await sudo(['journalctl', '--no-pager', '-o', 'cat', ...args])).toString('utf8');

function answers(ctx, path = '/') {
  return fetch(`http://127.0.0.1:${APP_PORT}${path}`, { signal: AbortSignal.timeout(2_000) }).then(async (r) => (await r.text()) === `app:${ctx.canary}`, () => false);
}

const untilAnswers = (ctx, timeoutMs = 180_000) => waitFor(() => answers(ctx), timeoutMs, 250);

const apps = (ctx) => running(ctx.projectId, 'sbuild-app-');

/** Until an app that is not one of `old` answers and all of `old` are gone: a container left behind answers too. */
function untilNewApp(ctx, old, timeoutMs = 180_000) {
  return waitFor(async () => {
    const [now, all] = await Promise.all([apps(ctx), projectContainers(ctx.projectId)]);
    return now.some((id) => !old.includes(id)) && !old.some((id) => all.includes(id)) && (await show()).ActiveState === 'active' && (await answers(ctx));
  }, timeoutMs, 250);
}

async function stopService(ctx) {
  await systemctl('stop', SERVICE).catch(() => undefined);
  await systemctl('reset-failed', SERVICE).catch(() => undefined);
  if ((await waitFor(() => projectClean(ctx.projectId), 90_000)) === undefined) fail('the last case left a container or a volume');
}

/** Starts the service with \`secret\` and waits for the app. */
async function startService(ctx, secret) {
  await stopService(ctx);
  await putCredential(secret);
  await systemctl('start', SERVICE);
  if ((await untilAnswers(ctx)) === undefined) fail('the app did not answer');
}

/** Looks at the app until \`until\` says so or the time is up. */
async function watch(ctx, timeoutMs, until) {
  const rows = [];
  const t0 = Date.now();
  for (;;) {
    const [containers, volumes, ok] = await Promise.all([projectContainers(ctx.projectId), projectTmpfsVolumes(ctx.projectId), answers(ctx)]);
    rows.push({ t: Date.now(), containers: containers.length, volumes: volumes.length, answers: ok });
    if (until(rows.at(-1)) || Date.now() - t0 > timeoutMs) return rows;
    await sleep(250);
  }
}

const nothing = (r) => r.containers === 0 && r.volumes === 0 && !r.answers;

/** Whether the unit ended with \`code\` and stays down. */
async function staysDown(ctx, code) {
  await waitFor(async () => (await show()).ActiveState === 'failed', 30_000);
  const before = await show();
  await sleep(STAYS_DOWN_MS);
  const after = await show();
  return {
    pass: before.ActiveState === 'failed' && after.ActiveState === 'failed' && after.ExecMainStatus === String(code) && after.NRestarts === before.NRestarts && (await projectClean(ctx.projectId)),
    note: `exit ${after.ExecMainStatus}, ${after.ActiveState} ${STAYS_DOWN_MS / 1000} s later, ${Number(after.NRestarts) - Number(before.NRestarts)} restarts`,
  };
}

// ---- C1–C9 ----------------------------------------------------------------------------------------

/** C1: the app comes back with no one there: after a restart of the unit, and after docker went away with everything on it. */
async function c1(ctx) {
  await startService(ctx, (await createCredential(ctx)).secret);
  const first = await apps(ctx);
  let t0 = Date.now();
  await systemctl('restart', SERVICE);
  const unit = await untilNewApp(ctx, first);
  const second = await apps(ctx);
  record({ id: 'C1-unit-restart', pass: first.length === 1 && unit !== undefined, ms: Date.now() - t0, note: 'systemctl restart; a new container answers and the old one is gone' });

  t0 = Date.now();
  await systemctl('restart', 'docker');
  // The compose file gives the server no restart policy, so the harness is its operator here.
  await compose('up', '-d', '--wait', '--no-build');
  await serverHealthy();
  const again = await untilNewApp(ctx, second);
  record({ id: 'C1-docker-restart', pass: second.length === 1 && again !== undefined, ms: Date.now() - t0, note: `the key server was down too; ${(await show()).NRestarts} restarts by systemd` });
  await encrypted(ctx);
}

/** The guide's encrypted file, written as its rotation step writes it (no plain file), on a systemd that knows it. */
async function encrypted(ctx) {
  const version = Number(/^systemd (\d+)/.exec((await run('systemctl', ['--version'], { encoding: 'utf8' })).stdout)?.[1]);
  if (version < 250) return say(`C1-encrypted: not measured, systemd ${version}`);
  const { secret } = await createCredential(ctx);
  await stopService(ctx);
  const unit = guideUnit(ctx.guide, BASE);
  try {
    await sudo(['sh', '-c', `cat | systemd-creds encrypt --name=sbuild - ${CREDENTIAL}.enc`], `${secret}\n`);
    await sudo(['rm', '-f', CREDENTIAL]);
    await putUnit(encryptedUnit(unit, ctx.guide));
    const t0 = Date.now();
    await systemctl('start', SERVICE);
    const up = await untilNewApp(ctx, []);
    record({ id: 'C1-encrypted', pass: up !== undefined, ms: Date.now() - t0, note: `LoadCredentialEncrypted, no plain file; systemd ${version}` });
  } finally {
    await stopService(ctx);
    await sudo(['rm', '-f', `${CREDENTIAL}.enc`]);
    await putUnit(unit);
  }
}

/** C2: from the revocation until the app, its containers and its volume are gone; three times. */
async function c2(ctx) {
  for (let i = 1; i <= 3; i++) {
    const credential = await createCredential(ctx);
    await startService(ctx, credential.secret);
    let t0;
    const status = await as(ctx, 'admin', async (token) => {
      t0 = Date.now();
      return (await api('POST', `${credentialsPath(ctx)}/${credential.id}/revoke`, { token })).status;
    });
    const gone = goneAfter(await watch(ctx, 90_000, nothing), t0);
    const down = await staysDown(ctx, 3);
    record({ id: `C2-${i}`, pass: status === 204 && gone !== undefined && gone <= 60_000 && down.pass, ms: gone, note: `gone after the revocation; ${down.note}` });
  }
}

/** C3: the key server stops; the app follows, and comes back with it. */
async function c3(ctx) {
  await startService(ctx, (await createCredential(ctx)).secret);
  await compose('stop', 'server');
  const t0 = Date.now();
  const rows = await watch(ctx, 330_000, nothing);
  const gone = goneAfter(rows, t0);
  await waitFor(async () => (await show()).MainPID === '0', 10_000);
  const status = (await show()).ExecMainStatus;
  // 270 s from the last check that was answered, which may be a check interval back.
  record({ id: 'C3-server-down', pass: gone !== undefined && gone >= 235_000 && gone <= 285_000 && status === '4', ms: gone, note: `exit ${status}` });

  // Long enough for more than one try against a server that is not there.
  await sleep(40_000);
  const restarts = Number((await show()).NRestarts);
  const t1 = Date.now();
  await compose('start', 'server');
  const back = await untilAnswers(ctx);
  record({ id: 'C3-server-back', pass: back !== undefined && restarts >= 1, ms: Date.now() - t1, note: `${restarts} restarts while the server was down` });
}

/** C4: 90 days are further away than one timer reaches (24.8 days); and a close expiry stops the app on time. */
async function c4(ctx) {
  await startService(ctx, (await createCredential(ctx)).secret);
  const pid = (await show()).MainPID;
  await sleep(70_000);
  const after = await show();
  record({ id: 'C4-90-days', pass: after.MainPID === pid && (await answers(ctx)), ms: 70_000, note: 'still the same process' });

  const credential = await createCredential(ctx);
  await stopService(ctx);
  // The product's shortest life is a day.
  const expiresAt = Number(await sql(`UPDATE deploy_credentials SET expires_at = now() + interval '100 seconds' WHERE id = '${credential.id}' RETURNING (extract(epoch FROM expires_at) * 1000)::bigint`).then((o) => o.split('\n')[0]));
  await startService(ctx, credential.secret);
  const told = (await journal('-u', SERVICE, '-n', '50')).includes('배포 자격 증명이 1일 안에 만료됩니다');
  const gone = goneAfter(await watch(ctx, 150_000, nothing), expiresAt);
  const down = await staysDown(ctx, 3);
  record({ id: 'C4-expiry', pass: gone !== undefined && gone >= -3_000 && gone <= 15_000 && told && down.pass, ms: gone, note: `from the expiry until gone; notice at start ${told}; ${down.note}` });
}

/** C5: what systemd brings back, and what it leaves alone. */
async function c5(ctx) {
  const { secret } = await createCredential(ctx);
  await startService(ctx, secret);
  const old = await apps(ctx);
  let t0 = Date.now();
  await answers(ctx, '/exit3');
  const back = await untilNewApp(ctx, old, 120_000);
  const log = await journal('-u', SERVICE);
  const said = log.includes('앱이 끝났습니다(종료 코드 3)');
  record({ id: 'C5-app-exits-3', pass: old.length === 1 && back !== undefined && said, ms: Date.now() - t0, note: `the app's own code in the journal ${said}, ${(await show()).NRestarts} restarts` });

  const before = (await show()).MainPID;
  t0 = Date.now();
  await systemctl('restart', 'systemd-journald');
  // The app writes a line for each of these.
  for (let i = 0; i < 20; i++) await answers(ctx).then(() => sleep(250));
  const alive = await untilAnswers(ctx, 120_000);
  record({ id: 'C5-journald-restart', pass: alive !== undefined, ms: Date.now() - t0, note: (await show()).MainPID === before ? 'the app stayed' : 'the app came back' });

  await stopService(ctx);
  const child = spawn(INSTALLED_CLI, ['run', BUNDLE, '--server', BASE, '--credential-stdin'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const exit = new Promise((r) => child.on('close', (code) => r(code ?? -1)));
  child.stdout.on('error', () => undefined);
  child.stdout.resume();
  child.stdin.end(`${secret}\n`);
  const up = await untilAnswers(ctx);
  t0 = Date.now();
  child.stdout.destroy();
  await answers(ctx);
  const code = await Promise.race([exit, sleep(60_000).then(() => 'timeout')]);
  const clean = await waitFor(() => projectClean(ctx.projectId), 60_000);
  if (code === 'timeout') child.kill('SIGKILL');
  record({ id: 'C5-output-closed', pass: up !== undefined && code === 1 && clean !== undefined, ms: Date.now() - t0, note: `exit ${code}, which systemd restarts as in C5-app-exits-3` });

  await stopService(ctx);
  await putCredential('sbdc_not-a-credential');
  await systemctl('start', SERVICE).catch(() => undefined);
  const down = await staysDown(ctx, 2);
  record({ id: 'C5-bad-file', pass: down.pass, note: down.note });
}

const countIn = (text, needles) => needles.reduce((n, needle) => n + text.split(needle).length - 1, 0);

/** C6: the secret and the artifact keys, in every place this machine and the server keep something. */
async function c6(ctx) {
  await stopService(ctx);
  const { id, secret } = await createCredential(ctx);
  const redeemed = await api('POST', '/deploy-credentials/current/redeem', { token: secret });
  if (redeemed.status !== 200) fail(`redeem: HTTP ${redeemed.status}`);
  const needles = [secret.slice('sbdc_'.length), ...redeemed.data.artifactKeys.flatMap((k) => [k.key, Buffer.from(k.key, 'base64').toString('hex')])];

  const inspects = [];
  const stopListening = containerEvents(ctx.projectId, (cid) => inspects.push(docker('inspect', cid).catch(() => '')));
  await sleep(1_000);
  await startService(ctx, secret);
  // One status check of the running app.
  await sleep(35_000);
  const processes = async (file) => (await sudo(['sh', '-c', `cat /proc/[0-9]*/${file} 2>/dev/null; true`])).toString('latin1');
  const texts = {
    'process arguments': await processes('cmdline'),
    'process environments': await processes('environ'),
    'docker inspect': (await Promise.all(inspects)).join('\n'),
    journal: await journal(),
    'server log': (await compose('logs', '--no-color')).stdout,
    audit: await sql('SELECT action, detail::text FROM audit_log'),
    'database dump': (await compose('exec', '-T', 'postgres', 'pg_dump', '-U', 'sbuild', 'sbuild')).stdout,
  };
  stopListening();
  // A search that cannot find anything would pass too: each text holds something known to be there.
  const known = {
    'process arguments': BUNDLE,
    'process environments': 'CREDENTIALS_DIRECTORY=',
    'docker inspect': '"Name": "/sbuild-helper-',
    journal: 'app request',
    'server log': '/deploy-credentials/current',
    audit: id,
    'database dump': id,
  };
  const blind = Object.entries(known).filter(([place, text]) => !texts[place].includes(text)).map(([place]) => place);
  const found = Object.entries(texts).map(([place, text]) => ({ place, hits: countIn(text, needles) }));
  // Two files hold it: the one the guide has the admin write, and the copy systemd gives the running unit (on a
  // ramfs or tmpfs under /run). The pattern goes in on stdin.
  const files = await sudo(['grep', '-rlaF', '-f', '-', '/etc', '/run', '/var', '/srv', '/tmp', '/home', '/root', '/usr/local/bin'], `${needles.join('\n')}\n`).catch((err) => err.out ?? Buffer.alloc(0));
  const onDisk = lines(files.toString('utf8'));
  const handed = `/run/credentials/${SERVICE}.service/sbuild`;
  const only = onDisk.length === 2 && onDisk.includes(CREDENTIAL) && onDisk.includes(handed);
  record({
    id: 'C6',
    pass: blind.length === 0 && found.every((f) => f.hits === 0) && only,
    note: `${hitNote(found)}; files ${onDisk.length}, only the credential file and the unit's copy of it ${only}; places the search could not see ${blind.length === 0 ? 'none' : blind.join(', ')}`,
  });
}

/** C7: what the credential gets opens no file of the repository, and no other route takes it. */
async function c7(ctx) {
  const { id, secret } = await createCredential(ctx);
  const redeemed = await api('POST', '/deploy-credentials/current/redeem', { token: secret });
  const opens = (key, relPath) => {
    try {
      ctx.crypto.decryptFile({ data: ctx.sealed[relPath], relPath, getKey: () => key });
      return true;
    } catch {
      return false;
    }
  };
  const rels = Object.keys(ctx.sealed);
  const control = rels.every((rel) => opens(ctx.keys.key, rel));
  const opened = redeemed.data.artifactKeys.flatMap((k) => rels.filter((rel) => opens(Buffer.from(k.key, 'base64'), rel))).length;
  record({ id: 'C7-files', pass: redeemed.status === 200 && control && opened === 0, note: `${rels.length} files: the data key opens all ${control}, ${redeemed.data.artifactKeys.length} artifact keys open ${opened}` });

  const other = [];
  for (const route of SECRET_ROUTES) {
    const [method, pattern] = route.split(' ');
    const path = pattern.replace(/projects\/:id/, `projects/${ctx.projectId}`).replace(/:id|:userId/g, ctx.accounts.dev2.userId).replace(':credentialId', id).replace(':version', '1');
    // The routes that take a token in the body get the secret there too.
    const json = method === 'GET' || method === 'DELETE' ? undefined : { token: secret, refreshToken: secret };
    const { status } = await api(method, path, { token: secret, json });
    if (status !== 401) other.push(`${route} ${status}`);
  }
  // POST /auth/logout answers 204 whatever it is given.
  const unexpected = other.filter((o) => o !== 'POST /auth/logout 204');
  record({ id: 'C7-routes', pass: unexpected.length === 0, note: `${SECRET_ROUTES.length} routes, not 401: ${other.length === 0 ? 'none' : other.join(', ')}` });
}

/** C8: Windows: the credential on stdin, Ctrl+C, and a credential file refused. */
async function c8(ctx) {
  const { secret } = await createCredential(ctx);
  const start = (args) => {
    const child = spawn(process.execPath, [CLI, 'run', ctx.bundle, '--server', BASE, ...args], { cwd: WORK, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let err = '';
    child.stderr.on('data', (d) => (err += d.toString()));
    child.stdout.resume();
    child.stdin.on('error', () => undefined);
    return { child, err: () => err, exit: new Promise((r) => child.on('close', (code) => r(code ?? -1))) };
  };
  const cli = start(['--credential-stdin']);
  cli.child.stdin.end(`${secret}\n`);
  const up = await untilAnswers(ctx);
  const t0 = Date.now();
  await sendCtrlC(cli.child.pid);
  const code = await Promise.race([cli.exit, sleep(60_000).then(() => 'timeout')]);
  const clean = await waitFor(() => projectClean(ctx.projectId), 60_000);
  if (code === 'timeout') cli.child.kill();
  record({ id: 'C8-stdin', pass: up !== undefined && code === 130 && clean !== undefined && !cli.err().includes(secret), ms: Date.now() - t0, note: `the app answered ${up !== undefined}, Ctrl+C, exit ${code}` });

  const file = join(WORK, 'app.credential');
  await writeFile(file, `${secret}\n`);
  const used = () => sql(`SELECT count(*) FROM audit_log WHERE action = 'deploy_credential.redeem'`);
  const before = await used();
  const refused = start(['--credential-file', file]);
  refused.child.stdin.end();
  const refusal = await refused.exit;
  await rm(file, { force: true });
  const said = refused.err().includes('--credential-stdin을 쓰세요');
  record({ id: 'C8-file', pass: refusal === 2 && said && (await used()) === before, note: `exit ${refusal}, points to --credential-stdin ${said}` });
}

/** C9: the admin who made the credential is disabled. Runs last: dev1 is that admin, and stays disabled. */
async function c9(ctx) {
  await sql(`UPDATE users SET role = 'admin' WHERE id = '${ctx.accounts.dev1.userId}'`);
  const { secret } = await createCredential(ctx, 'dev1');
  await startService(ctx, secret);
  let t0;
  const res = await as(ctx, 'admin', async (token) => {
    t0 = Date.now();
    return api('POST', `/admin/users/${ctx.accounts.dev1.userId}/disable`, { token });
  });
  const gone = goneAfter(await watch(ctx, 90_000, nothing), t0);
  const down = await staysDown(ctx, 3);
  const revoked = res.data?.revokedDeployCredentials;
  record({ id: 'C9', pass: res.status === 200 && revoked === 1 && gone !== undefined && gone <= 60_000 && down.pass, ms: gone, note: `${revoked} credentials revoked; gone after the disabling; ${down.note}` });
}

// ---- commands -------------------------------------------------------------------------------------

const RUNS = { C1: c1, C2: c2, C3: c3, C4: c4, C5: c5, C6: c6, C7: c7, C8: c8, C9: c9 };

async function runCommand(cases) {
  if (cases.length === 0 || cases.some((c) => !CASES.includes(c))) fail(`cases: ${CASES.join(' ')}`);
  const windows = process.platform === 'win32';
  if (cases.some((c) => (c === 'C8') !== windows)) fail('C8 runs on Windows and the other cases on Linux');
  const accounts = readAccounts();
  if (!(await portFree(APP_PORT))) fail(`port ${APP_PORT} is in use`);
  const crypto = await import(pathToFileURL(join(ROOT, 'packages', 'crypto', 'dist', 'index.js')).href);
  const ctx = { accounts, projectId: accounts.projectId, crypto, keys: await projectKeys(accounts), canary: `m14canary${randomBytes(12).toString('hex')}`, sealed: {} };
  await makeBundle(ctx);
  if (!windows) await installService(ctx);
  say('ready');
  // C9 disables an account the others log in with.
  for (const c of [...cases].sort()) await RUNS[c](ctx);
  if (!windows) await stopService(ctx);
  for (const k of [ctx.keys.key, ctx.keys.nameKey]) k.fill(0);
}

async function cleanCommand() {
  if (process.platform === 'linux') {
    await systemctl('stop', SERVICE).catch(() => undefined);
    await sudo(['rm', '-f', UNIT_FILE, CREDENTIAL, `${CREDENTIAL}.enc`, BUNDLE]);
    await systemctl('daemon-reload').catch(() => undefined);
  }
  const { projectId } = readAccounts();
  for (const id of await projectContainers(projectId)) await docker('rm', '-f', id).catch(() => undefined);
  for (const v of lines(await docker('volume', 'ls', '-q', ...byProject(projectId)))) await docker('volume', 'rm', v).catch(() => undefined);
  for (const i of lines(await docker('image', 'ls', '-q', ...byProject(projectId)))) await docker('image', 'rm', '-f', i).catch(() => undefined);
  // Only this project's BuildKit records: `--all` would take every other project's too.
  for (const ref of lines(await docker('buildx', 'history', 'ls', '--format', '{{.Ref}}').catch(() => ''))) {
    if (!(await docker('buildx', 'history', 'inspect', ref).catch(() => '')).includes(projectId)) continue;
    await docker('buildx', 'history', 'rm', ref).catch(() => undefined);
  }
  await rm(WORK, { recursive: true, force: true });
  say('removed the unit, the credential file, and the e2e project containers, volumes, images and build records');
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'clean') return cleanCommand();
  if (command !== 'run') fail('usage: node scripts/e2e/m14.mjs run <C1 … C9> | clean');
  await runCommand(rest);
  say(`done: ${results.pass} passed, ${results.fail} failed`);
  if (results.fail > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Only the name: a message can carry a command line.
  main().catch((err) => fail(err instanceof Error ? `${err.name} ${/^sudo \S+ exited \d+$/.test(err.message) ? err.message : ''}` : 'failed'));
}
