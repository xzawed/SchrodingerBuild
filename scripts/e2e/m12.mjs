#!/usr/bin/env node
// M12 measurement (design docs/superpowers/specs/2026-12-17-m12-sbuild-test-design.md 7.2, plan
// docs/superpowers/plans/2026-12-17-m12-sbuild-test.md Tasks 8 and 9): `sbuild test` on the rust, go
// and python targets of examples/ and on the filter targets of fixtures/m12-filters/, against the
// on-prem stack of onprem.mjs. T1–T8 of the design's table.
//
// As in m3a.mjs, the canary lives only in this process's memory and only ciphertext reaches the clone.
// The one place plaintext is written is where M12 accepts it: the reports folders `sbuild test` makes.
// Results go to %TEMP%\sbuild-e2e\m12.jsonl as counts, booleans, codes, hashes and times. Never a
// canary, a key, a token, a password, an OTP, a source file name or a report file name.
//
//   node scripts/e2e/onprem.mjs up                       first: server, admin, dev1, dev2, a project
//   pnpm build && pnpm --filter @sbuild/cli run build:guard
//   node scripts/e2e/m12.mjs run [--cases T1,T2,T3,T4,T5,T6,T7,T8] [--testbed <owner/name>]
//   node scripts/e2e/m12.mjs clean                       the e2e project's containers, volumes, env images, work folder
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  byProject,
  docker,
  flags,
  killHard,
  lines,
  listFiles,
  login,
  logout,
  portFree,
  projectClean,
  projectContainers,
  projectKeys,
  projectTmpfsVolumes,
  publishAndClone,
  readAccounts,
  resume,
  revoke,
  running,
  say,
  scanCommand,
  scanTree,
  sendCtrlC,
  startCli,
  suspend,
  waitFor,
  WORST,
} from './m3a.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = join(tmpdir(), 'sbuild-e2e');
const WORK = join(OUT_DIR, 'm12');
const RESULTS = join(OUT_DIR, 'm12.jsonl');
const BASE = 'http://127.0.0.1:8080';
const CLI = join(ROOT, 'packages', 'cli', 'dist', 'sbuild.mjs');
const EXAMPLES = join(ROOT, 'examples');
const FILTERS = join(ROOT, 'scripts', 'e2e', 'fixtures', 'm12-filters');
const PLACEHOLDER = '__SBUILD_CANARY__';
/** The three languages of M3-A D4 that carry a test section in examples/. */
const LANG_TARGETS = ['rust', 'go', 'python'];
/** Each one's code when its fail-canary test fails (cargo test, go test, pytest). */
const FAIL_CODES = { rust: 101, go: 1, python: 1 };
const GO_PORT = 8082;
/** The bulk filter target's reports: 900 files of 64 KiB (fixtures/m12-filters/targets.yml). */
const BULK = { files: 900, bytes: 900 * 65_536 };
export const CASES = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8'];
/** The start of the CLI's line for a second Ctrl+C (job.ts). The first press's line ends in `바로 끝냅니다)` too. */
export const SECOND_PRESS = '바로 끝냅니다. 감시와 도우미가';
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { pass: 0, fail: 0 };

function fail(message) {
  console.error(`m12: ${message}`);
  process.exit(1);
}

// ---- what the results and the checks look like (m12.test.mjs) -----------------------------------

export const REPORTS_DIR = /^\d{8}T\d{6}Z-[0-9a-f]{8}\.reports$/;
export const PARTIAL_DIR = /^\d{8}T\d{6}Z-[0-9a-f]{8}\.reports\.partial$/;

/** `리포트: <path> (파일 N개, B바이트)`, what sbuild test prints once the reports are committed. */
export function savedLine(stdout) {
  const m = /^리포트: (.+) \(파일 (\d+)개, (\d+)바이트\)\r?$/m.exec(stdout);
  return m === null ? undefined : { path: m[1], files: Number(m[2]), bytes: Number(m[3]) };
}

/** One line of m12.jsonl: an id, whether it passed, and a note of counts, codes, hashes and times. */
export function resultLine(entry, at = new Date()) {
  const keys = Object.keys(entry);
  if (typeof entry.id !== 'string' || keys.some((k) => !['id', 'pass', 'note'].includes(k))) throw new Error('a result has an id, pass and note only');
  if (entry.pass !== undefined && typeof entry.pass !== 'boolean') throw new Error('pass is a boolean');
  if (entry.note !== undefined && typeof entry.note !== 'string') throw new Error('note is a string');
  return `${JSON.stringify({ at: at.toISOString(), ...entry })}\n`;
}

/** The folders of the output folder the plaintext scan leaves out (T3): the committed reports, and only those. */
export function scanSkips(outDir, names) {
  return names.filter((n) => REPORTS_DIR.test(n)).map((n) => join(outDir, n));
}

/** T4: each filter target, and what sbuild test says for it (packages/cli/src/messages.ts). */
export const FILTER_CASES = {
  'from-source': '리포트가 소스 파일과 같은 경로입니다: reports[0]',
  copy: '리포트가 소스 파일과 내용이 같습니다: reports[0]',
  hardlink: '리포트에 하드 링크가 걸려 있습니다: reports[0]',
  symlink: '리포트가 심볼릭 링크나 특수 파일이거나 시험 폴더가 링크입니다: reports[0]',
  badname: '리포트 이름을 쓸 수 없습니다(Windows 장치 이름, 끝의 점이나 공백, 예약 문자, 제어 문자, NFC가 아님, 대소문자만 다른 이름): reports[0]',
  case: '리포트 이름을 쓸 수 없습니다(Windows 장치 이름, 끝의 점이나 공백, 예약 문자, 제어 문자, NFC가 아님, 대소문자만 다른 이름): reports[0]',
  toomany: '리포트가 상한을 넘었습니다(파일 1000개)',
};

// ---- results --------------------------------------------------------------------------------------

function record(entry) {
  appendFileSync(RESULTS, resultLine(entry));
  if (entry.pass === true) results.pass++;
  if (entry.pass === false) results.fail++;
  say(`${entry.id}: ${entry.pass === undefined ? '' : entry.pass ? 'PASS' : 'FAIL'} ${entry.note ?? ''}`.trimEnd());
}

// ---- the protected repository ---------------------------------------------------------------------

async function git(cwd, ...args) {
  return (await run('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true })).stdout.trim();
}

/** The repository's plaintext, in memory: the three example targets and the filter fixtures, the canary in place. */
async function repoFiles(canary) {
  const text = async (abs) => (await readFile(abs, 'utf8')).replaceAll(PLACEHOLDER, canary);
  const files = new Map();
  const config = `${(await readFile(join(EXAMPLES, 'schrodinger.yml'), 'utf8')).trimEnd()}\n${await readFile(join(FILTERS, 'targets.yml'), 'utf8')}`;
  files.set('schrodinger.yml', Buffer.from(config, 'utf8'));
  for (const lang of LANG_TARGETS) {
    for (const rel of await listFiles(join(EXAMPLES, lang))) files.set(`${lang}/${rel}`, Buffer.from(await text(join(EXAMPLES, lang, ...rel.split('/'))), 'utf8'));
  }
  for (const rel of ['build.Dockerfile', 'src.txt']) files.set(`filters/${rel}`, Buffer.from(await text(join(FILTERS, rel)), 'utf8'));
  return files;
}

/** One file as the repository stores it; the plaintext buffer is zeroed. */
async function writeEncrypted(ctx, root, rel, plain) {
  const abs = join(root, ...ctx.crypto.encryptPath(ctx.keys.nameKey, rel).split('/'));
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, ctx.crypto.encryptFile({ key: ctx.keys.key, projectId: ctx.projectId, dekVersion: ctx.keys.version, relPath: rel, plaintext: plain }));
  plain.fill(0);
  return abs;
}

/** T2: each example target gets fail-canary.txt holding the canary, committed in the clone; or loses it again. */
async function failCanary(ctx, on) {
  for (const lang of LANG_TARGETS) {
    const rel = `${lang}/fail-canary.txt`;
    if (on) await writeEncrypted(ctx, ctx.clone, rel, Buffer.from(`${ctx.canary}\n`, 'utf8'));
    else await rm(join(ctx.clone, ...ctx.crypto.encryptPath(ctx.keys.nameKey, rel).split('/')), { force: true });
  }
  await git(ctx.clone, 'add', '-A');
  await git(ctx.clone, '-c', 'user.name=sbuild e2e', '-c', 'user.email=e2e@users.noreply.github.com', 'commit', '-q', '-m', on ? 'm12 e2e: fail canary' : 'm12 e2e: no fail canary');
}

// ---- the CLI and the output folder --------------------------------------------------------------

async function names(dir) {
  return readdir(dir).catch(() => []);
}

/** Files and bytes under a reports folder. */
async function tally(root) {
  let files = 0;
  let bytes = 0;
  for (const rel of await listFiles(root)) {
    files++;
    bytes += (await stat(join(root, ...rel.split('/')))).size;
  }
  return { files, bytes };
}

/**
 * Starts `sbuild test <target>`; dev1 and dev2 take turns, so a run seldom waits for a fresh OTP step.
 * Returns the CLI, the output folder's names before it, and whether it has exited.
 */
function startTest(ctx, target, out = ctx.outDir) {
  const account = ctx.turn++ % 2 === 0 ? 'dev1' : 'dev2';
  return names(out).then((before) => {
    const cli = startCli(['test', target, '--out', out], ctx.clone, ctx.accounts[account], account);
    let exited = false;
    void cli.exit.then(() => (exited = true));
    return { cli, before, account, exited: () => exited };
  });
}

async function added(dir, before) {
  const now = await names(dir);
  return { reports: now.filter((n) => REPORTS_DIR.test(n) && !before.includes(n)), partials: now.filter((n) => PARTIAL_DIR.test(n) && !before.includes(n)) };
}

/** The first new `.partial` under `dir`: the export has started writing. */
async function whenPartial(dir, run_, timeoutMs) {
  const t0 = Date.now();
  for (;;) {
    const { partials } = await added(dir, run_.before);
    if (partials.length > 0) return partials[0];
    if (run_.exited() || Date.now() - t0 > timeoutMs) return undefined;
    await sleep(20);
  }
}

/** The CLI's exit code, or 'timeout' after `ms`. The timer is cleared, so it does not keep the harness alive. */
function exitOf(cli, ms) {
  let timer;
  const late = new Promise((r) => (timer = setTimeout(() => r('timeout'), ms)));
  return Promise.race([cli.exit, late]).finally(() => clearTimeout(timer));
}

/** Like exitOf, and a CLI still running after `ms` is killed, so it cannot run into the next case. */
async function exitOrKill(cli, ms) {
  const code = await exitOf(cli, ms);
  if (code === 'timeout') await killHard(cli.child.pid);
  return code;
}

/** A killed or hung CLI leaves empty volume objects for the next run's sweep; the harness removes them now. */
async function dropVolumes(ctx) {
  for (const v of await projectTmpfsVolumes(ctx.projectId)) await docker('volume', 'rm', v).catch(() => undefined);
}

// ---- T1–T8 --------------------------------------------------------------------------------------

/** T1: each example's passing test exits 0 with one reports folder whose counts match what the CLI printed. */
async function t1(ctx) {
  for (const target of LANG_TARGETS) {
    const t0 = Date.now();
    const r = await startTest(ctx, target);
    const code = await r.cli.exit;
    const { reports, partials } = await added(ctx.outDir, r.before);
    const saved = savedLine(r.cli.out());
    const counts = reports.length === 1 ? await tally(join(ctx.outDir, reports[0])) : undefined;
    const clean = await waitFor(() => projectClean(ctx.projectId), 60_000);
    record({
      id: `${target}.T1`,
      pass:
        code === 0 &&
        reports.length === 1 &&
        partials.length === 0 &&
        saved !== undefined &&
        basename(saved.path) === reports[0] &&
        saved.files === counts.files &&
        saved.bytes === counts.bytes &&
        clean !== undefined,
      note: `exit ${code}, ${reports.length} reports folders, ${partials.length} partial; ${counts?.files ?? '-'} files ${counts?.bytes ?? '-'} bytes, printed ${saved?.files ?? '-'} files ${saved?.bytes ?? '-'} bytes; clean ${clean === undefined ? 'timeout' : 'yes'}; ${Date.now() - t0} ms`,
    });
  }
}

/** T2: with fail-canary.txt each example's test fails with its own code, and its reports hold the canary. */
async function t2(ctx) {
  await failCanary(ctx, true);
  try {
    for (const target of LANG_TARGETS) {
      const r = await startTest(ctx, target);
      const code = await r.cli.exit;
      const { reports, partials } = await added(ctx.outDir, r.before);
      const hits = reports.length === 1 ? (await scanTree(join(ctx.outDir, reports[0]), ctx.canary)).hits : 0;
      const said = r.cli.err().includes(`시험이 실패했습니다(종료 코드 ${code})`);
      record({
        id: `${target}.T2`,
        pass: code === FAIL_CODES[target] && reports.length === 1 && partials.length === 0 && hits > 0 && said,
        note: `exit ${code} (expected ${FAIL_CODES[target]}), ${reports.length} reports folders, ${partials.length} partial, canary in the reports ${hits > 0}, failure line ${said}`,
      });
    }
  } finally {
    await failCanary(ctx, false);
  }
}

/** T4: each filter target's passing test fails the export with its text, and leaves no folder. */
async function t4(ctx) {
  for (const [target, text] of Object.entries(FILTER_CASES)) {
    const r = await startTest(ctx, target);
    const code = await r.cli.exit;
    const { reports, partials } = await added(ctx.outDir, r.before);
    const said = r.cli.err().includes(text);
    const clean = await waitFor(() => projectClean(ctx.projectId), 60_000);
    record({
      id: `${target}.T4`,
      pass: code === 1 && said && reports.length === 0 && partials.length === 0 && clean !== undefined,
      note: `exit ${code}, its text ${said}, not saved ${r.cli.err().includes('리포트를 꺼내지 못했습니다')}, ${reports.length} reports folders, ${partials.length} partial`,
    });
  }
}

/** Starts a test that runs until it is stopped and waits for its container. */
async function startSlow(ctx) {
  const r = await startTest(ctx, 'slow');
  const started = await waitFor(async () => (await running(ctx.projectId, 'sbuild-build-')).length > 0, 600_000, 500);
  return { r, started: started !== undefined };
}

/** Starts the bulk test and waits for its export to begin writing. */
async function startBulk(ctx) {
  const r = await startTest(ctx, 'bulk');
  const partial = await whenPartial(ctx.outDir, r, 600_000);
  return { r, partial };
}

/** Timed from when the cancel was given (this call). `also` is one more condition of the case, `alsoLabel` its name in the note. */
async function afterCancel(ctx, id, r, expected, how, also = () => true, alsoLabel = undefined) {
  const t0 = Date.now();
  const code = await exitOrKill(r.cli, 120_000);
  const clean = await waitFor(() => projectClean(ctx.projectId), 120_000);
  const { reports, partials } = await added(ctx.outDir, r.before);
  const extra = also();
  record({
    id,
    pass: code === expected && reports.length === 0 && partials.length === 0 && clean !== undefined && extra,
    note: `${how}; exit ${code} (expected ${expected}), ${reports.length} reports folders, ${partials.length} partial, containers and tmpfs volumes gone ${clean === undefined ? 'no' : `${Date.now() - t0} ms after the cancel`}${alsoLabel === undefined ? '' : `, ${alsoLabel} ${extra}`}`,
  });
}

/** T5: the cancels never commit, and what a second Ctrl+C leaves the next start-up sweep removes. */
async function t5(ctx) {
  // Ctrl+C while the test runs.
  {
    const { r, started } = await startSlow(ctx);
    const sent = started && (await sendCtrlC(r.cli.child.pid).then(() => true, () => false));
    await afterCancel(ctx, 'T5-ctrl-c-test', r, 130, `container started ${started}`, () => sent, 'Ctrl+C sent');
  }
  // The session revoked while the test runs.
  {
    const { r, started } = await startSlow(ctx);
    let status = 0;
    if (started) {
      const admin = await login('admin', ctx.accounts.admin);
      status = (await revoke(admin, ctx.accounts, r.account)).status;
      await logout(admin);
    }
    await afterCancel(ctx, 'T5-revoked', r, 3, `container started ${started}, revoke HTTP ${status}`, () => r.cli.err().includes('(폐기)'), 'said (폐기)');
  }
  // The reader of the CLI's output goes while the test prints.
  {
    const { r, started } = await startSlow(ctx);
    if (started) {
      await sleep(2_000);
      r.cli.child.stdout.destroy();
    }
    await afterCancel(ctx, 'T5-output-closed', r, 130, `container started ${started}, stdout closed ${started}`);
  }
  // Ctrl+C once the export has started writing: it is not committed, and the CLI removes the .partial.
  {
    const { r, partial } = await startBulk(ctx);
    const sent = partial !== undefined && (await sendCtrlC(r.cli.child.pid).then(() => true, () => false));
    await afterCancel(ctx, 'T5-ctrl-c-export', r, 130, `partial seen ${partial !== undefined}`, () => sent, 'Ctrl+C sent');
  }
  // Two Ctrl+C while the export writes: the CLI ends at once; what is left the next start-up sweep removes.
  {
    const { r, partial } = await startBulk(ctx);
    // Both presses from one attach, 100 ms apart: a second sender started after the first would come
    // after the graceful cancel has already ended the CLI (2026-12-17 run).
    const sent = partial !== undefined && (await sendCtrlC(r.cli.child.pid, 2, 100).then(() => true, () => false));
    const code = await exitOrKill(r.cli, 120_000);
    const gone = await waitFor(async () => (await projectContainers(ctx.projectId)).length === 0, 120_000);
    const left = await added(ctx.outDir, r.before);
    await dropVolumes(ctx);
    const swept = await sweepCheck(ctx, left.partials);
    // The CLI's own line for the second press (job.ts): it reached the CLI before the first cancel ended it.
    const forced = r.cli.err().includes(SECOND_PRESS);
    record({
      id: 'T5-second-ctrl-c',
      pass: sent && forced && code === 130 && left.reports.length === 0 && gone !== undefined && swept.after === 0,
      note: `partial seen ${partial !== undefined}, two Ctrl+C sent ${sent}, second one said ${forced}; exit ${code}, ${left.reports.length} reports folders, ${left.partials.length} partial left, containers gone ${gone === undefined ? 'no' : 'yes'}; ${swept.note}`,
    });
  }
}

/**
 * The start-up sweep removes a `.partial` older than ten minutes: the ones left are made that old and a
 * quick `sbuild test` (from-source, refused before any folder) runs. When the cancel left none, the harness
 * makes one empty folder of that name, so the sweep is seen every time.
 */
async function sweepCheck(ctx, partials) {
  let check = partials;
  let made = false;
  if (check.length === 0) {
    const name = `${new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')}-${randomBytes(4).toString('hex')}.reports.partial`;
    await mkdir(join(ctx.outDir, name));
    check = [name];
    made = true;
  }
  const old = new Date(Date.now() - 11 * 60_000);
  for (const n of check) await utimes(join(ctx.outDir, n), old, old);
  const r = await startTest(ctx, 'from-source');
  const code = await exitOrKill(r.cli, 600_000);
  const after = (await names(ctx.outDir)).filter((n) => check.includes(n)).length;
  return { after, note: `${check.length} aged partial${made ? ' (made by the harness: the cancel left none)' : ''}, ${after} left after the next sbuild test (exit ${code})` };
}

/**
 * T6: the CLI killed or hung while the export writes. Timed as M3-A R9: until no container of the
 * project holds a volume, against worstCaseMs. The paths during the test keep M3-A's figures.
 * A hung CLI is resumed and then killed. If the helper sent `exported` before the guard ended it, the
 * resumed CLI may commit in between (design 5.3 step 11): a `.reports` is then allowed, but only a whole one.
 */
async function t6(ctx) {
  for (const path of ['cli-exit', 'cli-hang']) {
    const { r, partial } = await startBulk(ctx);
    if (partial === undefined) {
      await killHard(r.cli.child.pid);
      record({ id: `T6-${path}`, pass: false, note: 'the export never started writing' });
      continue;
    }
    const t0 = Date.now();
    if (path === 'cli-exit') await killHard(r.cli.child.pid);
    else await suspend(r.cli.child.pid);
    const gone = await waitFor(async () => (await projectContainers(ctx.projectId)).length === 0, WORST[path] + 120_000, 200);
    const ms = gone === undefined ? undefined : Date.now() - t0;
    if (path === 'cli-hang') {
      await resume(r.cli.child.pid).catch(() => undefined);
      await killHard(r.cli.child.pid);
    }
    await exitOrKill(r.cli, 60_000);
    const left = await added(ctx.outDir, r.before);
    let whole = 0;
    for (const n of left.reports) {
      const c = await tally(join(ctx.outDir, n));
      if (c.files === BULK.files && c.bytes === BULK.bytes) whole++;
    }
    await dropVolumes(ctx);
    const swept = await sweepCheck(ctx, left.partials);
    record({
      id: `T6-${path}`,
      pass: ms !== undefined && ms <= WORST[path] && whole === left.reports.length && swept.after === 0,
      note: `containers gone ${ms ?? 'timeout'} ms after it, worst case ${WORST[path]} ms; ${left.reports.length} reports folders (${whole} whole), ${left.partials.length} partial left; ${swept.note}`,
    });
  }
}

/** T7: `sbuild build go` and `sbuild run` still do what they did in M3-A. */
async function t7(ctx) {
  const buildOut = join(WORK, 'bundles');
  await mkdir(buildOut, { recursive: true });
  const build = startCli(['build', 'go', '--out', buildOut], ctx.clone, ctx.accounts.dev1, 'dev1');
  const buildCode = await build.exit;
  const bundle = /봉인 파일: (.+\.sbx) \(/.exec(build.out())?.[1];
  record({ id: 'T7-build', pass: buildCode === 0 && bundle !== undefined, note: `exit ${buildCode}` });
  if (bundle === undefined) return;
  const app = startCli(['run', bundle], ctx.clone, ctx.accounts.dev2, 'dev2');
  let body;
  const upMs = await waitFor(async () => {
    body = await fetch(`http://127.0.0.1:${GO_PORT}/`).then((res) => res.text(), () => undefined);
    return body !== undefined;
  }, 600_000, 500);
  const [appId] = await running(ctx.projectId, 'sbuild-app-');
  if (appId !== undefined) await docker('stop', '-t', '10', appId).catch(() => undefined);
  const appCode = await exitOrKill(app, 120_000);
  const clean = await waitFor(() => projectClean(ctx.projectId), 60_000);
  const sha256 = body === undefined ? 'none' : createHash('sha256').update(body, 'utf8').digest('hex');
  record({
    id: 'T7-run',
    pass: body === `go:${ctx.canary}` && appCode === 143 && clean !== undefined,
    note: `answered ${upMs === undefined ? 'no' : `after ${upMs} ms`}, body sha256 ${sha256}, run exit ${appCode}, clean ${clean === undefined ? 'no' : 'yes'}`,
  });
}

/** T8: an output folder that is a junction into the clone is refused with 2 before any login question. */
async function t8(ctx) {
  const link = join(WORK, 'into-clone');
  await rm(link, { force: true });
  await symlink(ctx.clone, link, 'junction');
  try {
    const r = await startTest(ctx, 'go', join(link, 'reports'));
    const code = await exitOrKill(r.cli, 120_000);
    const asked = r.cli.err().includes('OTP code:');
    const untouched = (await git(ctx.clone, 'status', '--porcelain', '--untracked-files=all')) === '';
    record({
      id: 'T8',
      pass: code === 2 && !asked && untouched && r.cli.err().includes('출력 폴더는 클론 밖이어야 합니다'),
      note: `exit ${code}, OTP asked ${asked}, clone untouched ${untouched}`,
    });
  } finally {
    await rm(link, { force: true });
  }
}

/**
 * T3: after everything, the canary is nowhere on the host outside the committed reports folders, nor in
 * the project's env image layers or cache volumes; no container, tmpfs volume or `.partial` is left.
 */
async function t3(ctx) {
  const local = process.env.LOCALAPPDATA;
  const skips = scanSkips(ctx.outDir, await names(ctx.outDir));
  const roots = [
    ['clone', ctx.clone, {}],
    ['out', ctx.outDir, { skipDirs: skips }],
    ['temp', tmpdir(), { sinceMs: ctx.startedMs, skipDirs: skips }],
    // %TEMP% is under %LOCALAPPDATA%: the committed reports folders are left out there too.
    ...(local ? [['localappdata', local, { sinceMs: ctx.startedMs, skipDirs: [join(local, 'Docker'), ...skips] }]] : []),
  ];
  for (const [label, root, opts] of roots) {
    const s = await scanTree(root, ctx.canary, opts);
    record({ id: `T3-${label}`, pass: s.hits === 0, note: `${s.files} files read, ${s.unreadable} unreadable after 3 retries, ${s.excluded} excluded, ${skips.length} reports folders left out, ${s.hits} hits` });
  }
  const partials = (await names(ctx.outDir)).filter((n) => PARTIAL_DIR.test(n)).length;
  const containers = (await projectContainers(ctx.projectId)).length;
  const volumes = (await projectTmpfsVolumes(ctx.projectId)).length;
  record({ id: 'T3-left', pass: partials === 0 && containers === 0 && volumes === 0, note: `${partials} partial, ${containers} containers (so no container logs), ${volumes} tmpfs volumes` });
  const images = [...new Set(lines(await docker('image', 'ls', '-q', ...byProject(ctx.projectId))))];
  let imageHits = 0;
  let failed = 0;
  for (const id of images) {
    const s = await scanCommand(['docker', 'save', id], ctx.canary);
    imageHits += s.hits;
    if (s.code !== 0 || s.bytes === 0) failed++;
  }
  record({ id: 'T3-images', pass: images.length > 0 && imageHits === 0 && failed === 0, note: `${images.length} env images, ${failed} failed saves, ${imageHits} hits` });
  const caches = lines(await docker('volume', 'ls', ...byProject(ctx.projectId), '--filter', 'label=io.sbuild.kind=cache', '-q'));
  let cacheHits = 0;
  let cacheFailed = 0;
  for (const v of caches) {
    const s = await scanCommand(['docker', 'run', '--rm', '--label', 'project=SchrodingerBuild', '--network', 'none', '-v', `${v}:/c:ro`, 'alpine:3.20', 'sh', '-c', 'find /c -type f -exec cat {} +'], ctx.canary);
    cacheHits += s.hits;
    if (s.code !== 0) cacheFailed++;
  }
  record({ id: 'T3-caches', pass: cacheHits === 0 && cacheFailed === 0, note: `${caches.length} cache volumes, ${cacheFailed} failed reads, ${cacheHits} hits` });
}

// ---- commands -----------------------------------------------------------------------------------

async function preflight(accounts) {
  if (!existsSync(CLI)) fail('packages/cli/dist/sbuild.mjs is missing: run pnpm build and pnpm --filter @sbuild/cli run build:guard');
  const health = await fetch(`${BASE}/healthz`).then((r) => r.status, () => 0);
  if (health !== 200) fail(`server not healthy (HTTP ${health})`);
  if (!(await portFree(GO_PORT))) fail(`port ${GO_PORT} is in use`);
  if (!(await projectClean(accounts.projectId))) fail('containers or tmpfs volumes of the e2e project are left: run m12.mjs clean');
}

async function runCommand(rest) {
  const flag = flags(rest);
  const accounts = readAccounts();
  await preflight(accounts);
  const cases = (flag('--cases') ?? CASES.join(',')).split(',');
  if (cases.some((c) => !CASES.includes(c))) fail(`--cases takes ${CASES.join(',')}`);
  const crypto = await import(pathToFileURL(join(ROOT, 'packages', 'crypto', 'dist', 'index.js')).href);
  const testbed = flag('--testbed') ?? 'xzawed/sbuild-m3-testbed';
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  const startedMs = Date.now();
  // A fresh canary per run, in memory only.
  const canary = `sbuild-canary-${randomBytes(12).toString('hex')}`;
  const keys = await projectKeys(accounts);
  const ctx = { accounts, crypto, keys, canary, projectId: accounts.projectId, startedMs, turn: 0 };
  try {
    const repo = join(WORK, 'repo');
    await mkdir(repo, { recursive: true });
    const files = await repoFiles(canary);
    for (const [rel, plain] of files) await writeEncrypted(ctx, repo, rel, plain);
    const { clone } = await publishAndClone(repo, testbed, accounts.projectId, files.size, join(WORK, 'clone'));
    ctx.clone = clone;
    ctx.outDir = join(WORK, 'out');
    await mkdir(ctx.outDir, { recursive: true });
    record({ id: 'setup', note: `${files.size} files encrypted, pushed and cloned` });
    // The refusal before login first: it needs no OTP step.
    if (cases.includes('T8')) await t8(ctx);
    if (cases.includes('T1')) await t1(ctx);
    if (cases.includes('T2')) await t2(ctx);
    if (cases.includes('T4')) await t4(ctx);
    if (cases.includes('T5')) await t5(ctx);
    if (cases.includes('T6')) await t6(ctx);
    if (cases.includes('T7')) await t7(ctx);
    if (cases.includes('T3')) await t3(ctx);
  } finally {
    keys.key.fill(0);
    keys.nameKey.fill(0);
  }
}

async function cleanCommand() {
  const accounts = readAccounts();
  for (const id of await projectContainers(accounts.projectId)) await docker('rm', '-f', id).catch(() => undefined);
  for (const v of lines(await docker('volume', 'ls', '-q', ...byProject(accounts.projectId)))) await docker('volume', 'rm', v).catch(() => undefined);
  for (const i of lines(await docker('image', 'ls', '-q', ...byProject(accounts.projectId)))) await docker('image', 'rm', '-f', i).catch(() => undefined);
  // Only this project's BuildKit records (they keep each Dockerfile): `--all` would take every other project's too.
  const project = new RegExp(`io\\.sbuild\\.project\\s+${accounts.projectId}`);
  let records = 0;
  for (const ref of lines(await docker('buildx', 'history', 'ls', '--format', '{{.Ref}}').catch(() => ''))) {
    if (!project.test(await docker('buildx', 'history', 'inspect', ref).catch(() => ''))) continue;
    if (await docker('buildx', 'history', 'rm', ref).then(() => true, () => false)) records++;
  }
  // The reports folders hold plaintext the measurement made: they go with the work folder.
  await rm(WORK, { recursive: true, force: true });
  say(`removed the e2e project containers, volumes, env images and ${records} build records, and the work folder with its reports`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'clean') return cleanCommand();
  if (command === 'run') await runCommand(rest);
  else fail('usage: node scripts/e2e/m12.mjs run [--cases T1,...] [--testbed owner/name] | clean');
  say(`done: ${results.pass} passed, ${results.fail} failed`);
  if (results.fail > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => fail(err instanceof Error ? err.name : String(err)));
}
