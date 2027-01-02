// Builds the dev images and measures the dev container contract (M2-B1 Task 3), then does the same for a target's
// env image under the overlay of images/dev-target (M13 Task 8).
// Usage: pnpm images:test [--target | --bind-mount | --lang <language> [--built]]   (one part only: checkScope)
//   SBUILD_BIND_TEST_DIR  overrides the same-drive bind mount folder
//   SBUILD_BUILD_PROXY    HTTP proxy for RUN steps of docker build
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { LANGS } from '../scripts/lib/languages.mjs';
import { sbuildSeccompJson } from '../scripts/lib/seccomp.mjs';
import { FIXED_EXEC_ENV, HOST_FORWARD_CLEANUP_SCRIPT, LIVENESS_SCRIPT, PROBE_SCRIPT } from './exec-env.mjs';
import { TOOL_CHECKS, checkScope } from './image-checks.mjs';

const TEST_LABEL = 'io.sbuild.test=1';
const SCOPE = checkScope(process.argv.slice(2), LANGS);
const IMAGES_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(IMAGES_DIR, '..');

// Fixed part of the dev container run arguments, shared with the extension's runArgs.
// The /repo bind mount and the editor volumes are added by runArgs, not here.
const RUN_FLAGS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages', 'ext-ui', 'src', 'run-flags.json'), 'utf8'));
// runArgs puts the seccomp profile right after RUN_FLAGS (seccomp plan Task 2). Written for this run, removed at the end.
const SECCOMP_PROFILE = path.join(os.tmpdir(), `sbuild-seccomp-${process.pid}.json`);
// A scope is a language (its dev image) or a target subject (its overlay image and the language it is labelled with).
const SUBJECT_IMAGE = new Map();
const SUBJECT_LANG = new Map();
const imageTag = (lang) => SUBJECT_IMAGE.get(lang) ?? `sbuild-dev-${lang}:test`;
const langOf = (scope) => SUBJECT_LANG.get(scope) ?? scope;

const WATCH_TIMEOUT_SEC = '8';
// The earliest end a working watch can show, by the clock the daemon and the container share, so a slow `docker run`,
// exec or removal cannot make an early end look late (Bugbot). The watch checks every 5 s.
// - Without an alive file, from the container's start: the checks at 0 and 5 s are too early, the next is at 10 s.
// - After a touch: the watch compares whole seconds, so a file touched late in a second counts as 8 s old a little
//   after 7 s.
const NO_ALIVE_MIN_SEC = 8;
const TOUCHED_MIN_SEC = 7;
const GONE_MAX_SEC = 20;

const BIND_IMAGE = 'node:22-bookworm';
const SIZE = 65536;
const DIGEST = 32;
const REPLACEMENTS = 500;
const RETRIES = 3;
const RETRY_MS = 50;
const ENGINE_LIKE_READ_MS = 200;
const ENGINE_LIKE_GAP_MS = 20;
const GIT_SUBDIR = 'git-checkout';
const GIT_FILES = 100;
const GIT_TOGGLES = 10;
const LATENCY_SAMPLES = 20;
const LATENCY_MAX_MS = 1000;

const results = [];

function record(scope, item, pass, detail) {
  results.push({ scope, item, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  [${scope}] ${item} - ${detail}`);
}

function info(scope, item, detail) {
  console.log(`INFO  [${scope}] ${item} - ${detail}`);
}

function docker(args, input) {
  const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...(input === undefined ? {} : { input }) });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

function oneLine(s, max = 300) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

// Of the functions below, those CONTAINER_PRELUDE names are also injected into container-side scripts via toString(),
// so they may only use fs, path, crypto, the constants above and each other.
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeContent() {
  const prefix = crypto.randomBytes(SIZE - DIGEST);
  return Buffer.concat([prefix, crypto.createHash('sha256').update(prefix).digest()]);
}

function verifyContent(buf) {
  if (buf.length !== SIZE) return false;
  const digest = crypto.createHash('sha256').update(buf.subarray(0, SIZE - DIGEST)).digest();
  return digest.equals(buf.subarray(SIZE - DIGEST));
}

function newRenameStats() {
  return { renames: 0, failures: { EACCES: 0, EBUSY: 0, EPERM: 0 }, retriedRenames: 0, maxRetries: 0, gaveUp: 0, otherErrors: [] };
}

// The host only: nothing in the container writes the clone (M7 design 5.4).
async function atomicReplace(dir, name, buf, stats) {
  const tmp = path.join(dir, '.sbtmp-' + crypto.randomBytes(8).toString('hex'));
  fs.writeFileSync(tmp, buf);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, path.join(dir, name));
      stats.renames++;
      if (attempt > 0) stats.retriedRenames++;
      stats.maxRetries = Math.max(stats.maxRetries, attempt);
      return;
    } catch (e) {
      if (!(e.code in stats.failures)) {
        stats.otherErrors.push(String(e.code || e.message));
        try { fs.unlinkSync(tmp); } catch {}
        return;
      }
      stats.failures[e.code]++;
      if (attempt >= RETRIES) {
        stats.gaveUp++;
        try { fs.unlinkSync(tmp); } catch {}
        return;
      }
      await sleep(RETRY_MS);
    }
  }
}

function newReadStats() {
  return { reads: 0, torn: 0, versions: 0, errors: {}, seen: new Set() };
}

function readAndVerify(file, st) {
  try {
    const buf = fs.readFileSync(file);
    st.reads++;
    if (verifyContent(buf)) st.seen.add(buf.subarray(SIZE - DIGEST).toString('hex'));
    else st.torn++;
  } catch (e) {
    st.errors[e.code || 'unknown'] = (st.errors[e.code || 'unknown'] || 0) + 1;
  }
}

const CONTAINER_PRELUDE = `
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const SIZE = ${SIZE}, DIGEST = ${DIGEST};
${sleep}
${makeContent}
${verifyContent}
${newReadStats}
${readAndVerify}
function onLine(handler) { readline.createInterface({ input: process.stdin }).on('line', handler); }
function onStop(cb) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (l) => { if (l === 'STOP') cb(); });
  rl.on('close', cb);
}
function fail(e) { console.log('ERROR ' + String((e && e.stack) || e).replace(/\\n/g, ' | ')); process.exit(1); }
`;

class ExecSession {
  constructor(container, body) {
    const b64 = Buffer.from(`${CONTAINER_PRELUDE}\n${body}`, 'utf8').toString('base64');
    this.proc = spawn(
      'docker',
      ['exec', '-i', container, 'node', '-e', "eval(Buffer.from(process.argv[1],'base64').toString('utf8'))", b64],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    this.lines = [];
    this.waiters = [];
    this.stderr = '';
    let buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        this.push(line);
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => (this.stderr += d));
    this.proc.stdin.on('error', () => {});
    this.exited = new Promise((res) => {
      this.proc.on('close', (code) => res(code));
      this.proc.on('error', (e) => {
        this.stderr += `spawn error: ${e.message}`;
        res(-1);
      });
    });
  }

  push(line) {
    const i = this.waiters.findIndex((w) => w.pred(line));
    if (i >= 0) {
      const [w] = this.waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(line);
    } else {
      this.lines.push(line);
    }
  }

  waitLine(pred, timeoutMs) {
    const i = this.lines.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.lines.splice(i, 1)[0]);
    return new Promise((resolve) => {
      const w = { pred, resolve };
      w.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        resolve(null);
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  send(line) {
    this.proc.stdin.write(`${line}\n`);
  }

  async close(timeoutMs = 10000) {
    this.proc.stdin.end();
    const code = await Promise.race([this.exited, sleep(timeoutMs).then(() => 'timeout')]);
    if (code === 'timeout') this.proc.kill();
    return code;
  }
}

async function resultOf(session, timeoutMs) {
  const line = await session.waitLine((l) => l.startsWith('RESULT ') || l.startsWith('ERROR '), timeoutMs);
  if (line === null) throw new Error(`no RESULT within ${timeoutMs} ms; stderr: ${oneLine(session.stderr)}`);
  if (line.startsWith('ERROR ')) throw new Error(`container script: ${line.slice(6)}`);
  return JSON.parse(line.slice(7));
}

// ---------------------------------------------------------------------------
// Items 1-7: per image
// ---------------------------------------------------------------------------

// SBUILD_BUILD_PROXY (e.g. http://http.docker.internal:3128 on Docker Desktop) only reaches RUN steps
// through Docker's predefined proxy build args, which are not stored in the image history. A host-wide
// HTTP(S)_PROXY would also redirect the docker CLI's own registry requests.
function proxyBuildArgs() {
  const proxy = process.env.SBUILD_BUILD_PROXY;
  if (!proxy) return [];
  return ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].flatMap((name) => ['--build-arg', `${name}=${proxy}`]);
}

/** The end of a failed build's output, which holds what the failed step said: a CI runner keeps no other record. */
function printBuildTail(r) {
  console.log(r.err.split('\n').slice(-25).join('\n'));
}

function buildImage(lang) {
  const dockerfile = path.join(IMAGES_DIR, `dev-${lang}`, 'Dockerfile');
  if (!fs.existsSync(dockerfile)) return { ok: false, detail: `missing ${path.relative(REPO_ROOT, dockerfile)}` };
  const proxy = proxyBuildArgs();
  console.log(`build ${imageTag(lang)} ...${proxy.length ? ' (proxy build args from SBUILD_BUILD_PROXY)' : ''}`);
  const t0 = performance.now();
  const r = docker(['build', '--progress=plain', ...proxy, '-t', imageTag(lang), '-f', dockerfile, IMAGES_DIR]);
  const sec = ((performance.now() - t0) / 1000).toFixed(1);
  if (r.code !== 0) {
    printBuildTail(r);
    return { ok: false, detail: `docker build exited ${r.code} after ${sec}s` };
  }
  console.log(`build ${imageTag(lang)} done in ${sec}s`);
  return { ok: true };
}

// The entry point as runArgs fixes it: an overlay image has none of its own.
function runContainer(lang, env = {}, extraArgs = []) {
  const args = ['run', '-d', ...RUN_FLAGS, ...extraArgs, '--security-opt', `seccomp=${SECCOMP_PROFILE}`, '--entrypoint', '/usr/bin/tini', '--label', TEST_LABEL];
  for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
  args.push(imageTag(lang), '--', '/usr/local/bin/sbuild-watch');
  const r = docker(args);
  if (r.code !== 0) throw new Error(`docker run failed: ${oneLine(r.err)}`);
  return r.out;
}

function removeContainer(id) {
  docker(['rm', '-f', id]);
}

function isRunning(id) {
  return docker(['ps', '-q', '--no-trunc', '--filter', `id=${id}`, '--filter', 'status=running']).out !== '';
}

async function waitGone(id, fromMs, limitSec = 45) {
  for (;;) {
    const r = docker(['ps', '-aq', '--no-trunc', '--filter', `id=${id}`]);
    const elapsed = (performance.now() - fromMs) / 1000;
    if (r.code === 0 && r.out === '') return elapsed;
    if (elapsed > limitSec) return null;
    await sleep(1000);
  }
}

/**
 * Seconds from the container's start, or from `from` (epoch seconds, the container's clock), to its end as the daemon
 * recorded it; null when it does not end or the daemon does not tell. Works for a container that removed itself. The
 * start is read from the container while it is there: the daemon keeps only its last few hundred events, and other
 * containers can push the start out before the end. On a busy PC it sometimes answers with no event at all, so the end is
 * asked for up to five times.
 */
async function endedAfter(id, from) {
  const startedAt = from ?? Date.parse(docker(['inspect', '-f', '{{.State.StartedAt}}', id]).out) / 1000;
  if ((await waitGone(id, performance.now())) === null) return null;
  for (let i = 0; i < 5; i++) {
    const now = docker(['info', '--format', '{{.SystemTime}}']).out;
    const r = docker(['events', '--since', '0', '--until', now, '--filter', `container=${id}`, '--filter', 'event=die', '--format', '{{.TimeNano}}']);
    const sec = Number(/^\d+$/m.exec(r.out)?.[0] ?? NaN) / 1e9 - startedAt;
    if (Number.isFinite(sec)) return sec;
    await sleep(500);
  }
  return null;
}

/**
 * Touches the alive file; its modification time (epoch seconds), or null. That is what the watch compares: a time read
 * after the touch is later, and a right end could then look earlier than TOUCHED_MIN_SEC (Bugbot).
 */
function touchAlive(id) {
  const r = docker(['exec', id, '/bin/sh', '-c', 'touch /run/sbuild/alive && /usr/bin/stat -c %.9Y /run/sbuild/alive']);
  return r.code === 0 && /^\d+\.\d+$/.test(r.out) ? Number(r.out) : null;
}

function goneDetail(sec, minSec) {
  return sec === null ? 'no end seen in 45s, or no record of it' : `ended after ${sec.toFixed(1)}s (window ${minSec}-${GONE_MAX_SEC}s, daemon's clock)`;
}

const goneOk = (sec, minSec) => sec !== null && sec >= minSec && sec <= GONE_MAX_SEC;

function checkLabels(lang) {
  const r = docker(['image', 'inspect', '--format', '{{json .Config.Labels}}', imageTag(lang)]);
  if (r.code !== 0) return record(lang, '1 labels', false, oneLine(r.err));
  const labels = JSON.parse(r.out) ?? {};
  const pass = labels['io.sbuild.dev-image'] === '1' && labels['io.sbuild.lang'] === langOf(lang);
  record(lang, '1 labels', pass, `io.sbuild.dev-image=${labels['io.sbuild.dev-image']} io.sbuild.lang=${labels['io.sbuild.lang']}`);
}

function checkReadOnly(lang, id) {
  const r = docker(['exec', id, 'touch', '/etc/x']);
  record(lang, '2 read-only root', r.code !== 0 && /Read-only file system/.test(r.err), `touch /etc/x exit=${r.code} ${oneLine(r.err)}`);
}

function checkTmpfs(lang, id) {
  const writeAll = [
    'for d in /workspace /root /tmp /run/sbuild; do echo data > "$d/sbuild-t" && test -s "$d/sbuild-t" && echo "write $d ok"; done',
    "for d in /workspace /root /tmp; do printf '#!/bin/sh\\necho exec-ok\\n' > \"$d/sbuild-t.sh\" && chmod +x \"$d/sbuild-t.sh\" && echo \"exec $d $($d/sbuild-t.sh)\"; done",
  ].join('; ');
  const r = docker(['exec', id, 'sh', '-c', writeAll]);
  const writes = (r.out.match(/^write .* ok$/gm) ?? []).length;
  const execs = (r.out.match(/^exec .* exec-ok$/gm) ?? []).length;
  const diff = docker(['diff', id]);
  const pass = r.code === 0 && writes === 4 && execs === 3 && diff.code === 0 && diff.out === '';
  record(
    lang,
    '3 tmpfs writable',
    pass,
    `writes ${writes}/4, exec ${execs}/3 (/workspace,/root,/tmp), docker diff ${diff.out === '' ? 'empty' : `NOT empty: ${oneLine(diff.out)}`}${r.code !== 0 ? `; exit=${r.code} ${oneLine(r.err)}` : ''}`,
  );
}

function checkTools(lang, id) {
  const outputs = [];
  let pass = true;
  const run = (args, expect) => {
    const r = docker(['exec', id, ...args]);
    const text = `${r.out}\n${r.err}`.trim();
    const ok = r.code === 0 && (!expect || expect.test(text));
    pass &&= ok;
    outputs.push(`${args.join(' ')} -> ${ok ? oneLine(text.split('\n')[0], 80) : `FAILED (exit ${r.code}) ${oneLine(text, 120)}`}`);
  };
  const checks = TOOL_CHECKS[lang];
  if (!checks) throw new Error(`no tool check for ${lang}`);
  for (const [args, expect] of checks) run(args, expect);
  run(['ps', '-e'], /PID/);
  record(lang, '4 tools', pass, outputs.join('; '));
}

/**
 * setrlimit((1 << 32) | 4, {0, 1}) and prlimit64(0, (1 << 32) | 4, {0, 1}, NULL): the kernel reads the resource's low 32
 * bits, RLIMIT_CORE, while seccomp sees the whole value (Cursor Security Agent, seccomp plan PR #201). The same process
 * then reads its own core limit, which the shell's limit check later cannot see (Grok review). Prints
 * "high setrlimit=<ret>/<errno> prlimit64=<ret>/<errno> core=<soft> <hard>"; refused is -1/1 (EPERM) and core=1 1.
 */
const HIGH_CORE_PERL = [
  'my %nr = (x86_64 => [160, 302], aarch64 => [164, 261]);',
  'my $arch = `uname -m`; chomp $arch;',
  'my $n = $nr{$arch} or do { print "high arch $arch unknown\n"; exit 0 };',
  'my $lim = pack("QQ", 0, 1); my $res = (1 << 32) | 4;',
  '$! = 0; my $s = syscall($n->[0], $res, $lim); my $se = $! + 0;',
  '$! = 0; my $p = syscall($n->[1], 0, $res, $lim, 0); my $pe = $! + 0;',
  'open(my $f, "<", "/proc/self/limits") or die; my ($c) = grep { /^Max core file size/ } <$f>; my @w = split " ", $c;',
  'print "high setrlimit=$s/$se prlimit64=$p/$pe core=$w[4] $w[5]\n";',
].join(' ');

/**
 * WSL pipes every core dump in its VM to %TEMP%\wsl-crashes on the host and the kernel ignores a core limit of 0 for a
 * pipe; run-flags.json sets it to 1, which makes the kernel drop the dump (M5-B2 e2e). The seccomp profile refuses any
 * change of that limit with EPERM: lowering the soft limit, prlimit on PID 1, and the raw calls with high bits set in
 * the resource. Another resource can still be changed. After the attempts PID 1 and an exec'd shell still carry soft
 * and hard limit 1, and a shell that tried to lower its limit and was killed by SIGABRT is not reported as having
 * dumped core. Under WSL's pipe the host folder must not gain a file either; elsewhere that half is skipped.
 */
async function checkNoCoreDumps(lang, id) {
  const pattern = docker(['exec', id, 'cat', '/proc/sys/kernel/core_pattern']).out.trim();
  const wsl = process.platform === 'win32' && pattern.startsWith('|/wsl-capture-crash');
  const dumpDir = path.join(os.tmpdir(), 'wsl-crashes');
  // Names, not a count: WSL keeps a fixed number of dumps (maxCrashDumpCount), so in a full folder a new dump
  // replaces the oldest and the count stays the same.
  const names = () => (fs.existsSync(dumpDir) ? fs.readdirSync(dumpDir) : []);
  const before = new Set(wsl ? names() : []);
  const script = [
    'out=$(ulimit -S -c 0 2>&1); echo "soft rc=$? $out"',
    'if command -v prlimit >/dev/null; then out=$(prlimit --pid 1 --core=0:1 2>&1); echo "prlimit rc=$? $out"; else echo "prlimit missing"; fi',
    'ulimit -S -n 256; echo "nofile rc=$?"',
    'bash -c "ulimit -S -c 0 2>/dev/null; kill -ABRT \\$\\$"; echo "abort exit=$?"',
    'for p in 1 self; do echo "limit $p $(grep "^Max core file size" /proc/$p/limits | tr -s " " | cut -d" " -f5,6)"; done',
  ].join('; ');
  const r = docker(['exec', id, 'bash', '-c', script]);
  const text = `${r.out}\n${r.err}`;
  // EPERM, not just a failure: `ulimit -H -c 0` fails with EINVAL even without the profile.
  const refusedSoft = /^soft rc=[1-9]\d* .*Operation not permitted/m.test(text);
  const refusedPrlimit = /^prlimit rc=[1-9]\d* .*Operation not permitted/m.test(text);
  const otherResource = /^nofile rc=0$/m.test(text);
  const high = docker(['exec', id, 'perl', '-e', HIGH_CORE_PERL]);
  const refusedHigh = high.code === 0 && /^high setrlimit=-1\/1 prlimit64=-1\/1 core=1 1$/m.test(high.out);
  const limits = (text.match(/^limit (?:1|self) 1 1$/gm) ?? []).length;
  const aborted = /^abort exit=134$/m.test(text);
  const dumped = /core dumped/.test(text);
  // WSL writes the dump a moment after the process dies (measured: under 3 s).
  if (wsl) await sleep(3_000);
  const added = wsl ? names().filter((n) => !before.has(n)).length : 0;
  record(
    lang,
    '11 no core dumps',
    refusedSoft && refusedPrlimit && refusedHigh && otherResource && limits === 2 && aborted && !dumped && added === 0,
    `refuse soft ${refusedSoft}, refuse prlimit ${refusedPrlimit}, refuse high ${refusedHigh}, other resource ${otherResource}, ` +
      `core limit 1/1 on ${limits}/2 (PID 1, exec), abort ${aborted ? 'exit 134' : 'NOT seen'}, core dumped ${dumped}, ${wsl ? `new files in %TEMP%\\wsl-crashes ${added}` : 'core_pattern not WSL, host folder not checked'}`,
  );
}

/** Proxy build args must not stay in the image: Docker keeps predefined proxy args out of `Config.Env`. */
function checkNoProxyEnv(lang) {
  const r = docker(['image', 'inspect', '--format', '{{json .Config.Env}}', imageTag(lang)]);
  if (r.code !== 0) return record(lang, '8 no build proxy in env', false, oneLine(r.err));
  const env = JSON.parse(r.out) ?? [];
  const proxies = env.filter((e) => /^(https?_proxy)=/i.test(e)).length;
  record(lang, '8 no build proxy in env', proxies === 0, `proxy entries in Config.Env: ${proxies}`);
}

async function checkWatchStops(lang) {
  const id = runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: WATCH_TIMEOUT_SEC });
  const sec = await endedAfter(id);
  record(lang, '5 watch stops without liveness', goneOk(sec, NO_ALIVE_MIN_SEC), `timeout=${WATCH_TIMEOUT_SEC}s, no alive file: ${goneDetail(sec, NO_ALIVE_MIN_SEC)}`);
}

async function checkWatchKeepsRunning(lang) {
  const id = runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: WATCH_TIMEOUT_SEC });
  const t0 = performance.now();
  let touches = 0;
  let touchFails = 0;
  let lastTouch = NaN;
  for (let k = 0; k < 10; k++) {
    const at = touchAlive(id);
    if (at !== null) {
      touches++;
      lastTouch = at;
    } else {
      touchFails++;
    }
    const wait = t0 + (k + 1) * 2000 - performance.now();
    if (wait > 0) await sleep(wait);
  }
  const aliveAtSec = (performance.now() - t0) / 1000;
  const running = isRunning(id);
  const sec = await endedAfter(id, lastTouch);
  const pass = running && touchFails === 0 && goneOk(sec, TOUCHED_MIN_SEC);
  record(
    lang,
    '6 watch keeps running with liveness',
    pass,
    `${touches} touches every 2s (${touchFails} failed); running at ${aliveAtSec.toFixed(1)}s: ${running}; after last touch ${goneDetail(sec, TOUCHED_MIN_SEC)}`,
  );
}

async function checkExecChildren(lang) {
  const id = runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: WATCH_TIMEOUT_SEC });
  const ex = docker(['exec', '-d', id, 'sleep', '1000']);
  await sleep(500);
  const ps = docker(['exec', id, 'ps', '-eo', 'pid,args']);
  const sleepSeen = /\bsleep 1000\b/.test(ps.out);
  const sec = await endedAfter(id);
  const pass = ex.code === 0 && sleepSeen && goneOk(sec, NO_ALIVE_MIN_SEC);
  record(lang, '7 exec children die with the container', pass, `exec -d sleep 1000 running: ${sleepSeen}; container ${goneDetail(sec, NO_ALIVE_MIN_SEC)}`);
}

// Item 9 (agent host forwarding plan, Task 1): VS Code 1.149.0+ opens host credential sockets in /tmp/vscode-ah-fwd-*
// and the GPG agent in GnuPG's socket folder. The watch removes /tmp/vscode-ah-* and /root/.gnupg/S.* as they appear.
// Each planted entry is built in a staging folder outside both globs and moved in with one rename, so a watch that
// removes things mid-plant cannot break the setup (the symlink cases must arrive whole).
const FORWARD_PLANT = [
  'f=0',
  'st=/tmp/sbuild-stage; gst=/root/sbuild-stage',
  'mkdir -p "$st" "$gst" /workspace /root/.gnupg',
  ': > /workspace/keep; : > /tmp/vscode-ipc-t.sock; : > /tmp/vscode-git-t.sock; : > /tmp/other; : > /root/.gnupg/pubring.kbx',
  'mkdir "$st/vscode-ah-fwd-t" && : > "$st/vscode-ah-fwd-t/git.sock" || f=$((f+1))',
  'mkdir "$st/vscode-ah-a b" || f=$((f+1))',
  'mkdir "$st/$(printf \'vscode-ah-n\\nx\')" || f=$((f+1))',
  'ln -s /workspace "$st/vscode-ah-link" || f=$((f+1))',
  'mkdir "$st/vscode-ah-in" && ln -s /workspace/keep "$st/vscode-ah-in/l" || f=$((f+1))',
  ': > "$gst/S.keyboxd" && : > "$gst/S.gpg-agent" || f=$((f+1))',
  'for p in "$st"/vscode-ah-*; do mv -- "$p" /tmp/ || f=$((f+1)); done',
  'for p in "$gst"/S.*; do mv -- "$p" /root/.gnupg/ || f=$((f+1)); done',
  'echo "$f"',
].join('\n');

// Keeps re-creating entries inside one matched folder for about 2 s (a removal racing the writer).
const FORWARD_BUSY =
  'end=$(( $(date +%s) + 2 )); i=0; while [ "$(date +%s)" -lt "$end" ]; do i=$((i+1)); mkdir -p "/tmp/vscode-ah-busy/d$i" 2>/dev/null && : > "/tmp/vscode-ah-busy/d$i/f" 2>/dev/null; done';

// Prints: matched entries left, kept entries present (of 5), gpgconf verdict (none | ok | outside).
const FORWARD_CHECK = [
  'n=0; for p in /tmp/vscode-ah-* /root/.gnupg/S.*; do if [ -e "$p" ] || [ -L "$p" ]; then n=$((n+1)); fi; done',
  'k=0; for p in /workspace/keep /tmp/vscode-ipc-t.sock /tmp/vscode-git-t.sock /tmp/other /root/.gnupg/pubring.kbx; do if [ -e "$p" ]; then k=$((k+1)); fi; done',
  'g=none',
  'if command -v gpgconf >/dev/null 2>&1; then g=ok; for d in agent-socket keyboxd-socket; do v=$(gpgconf --list-dirs "$d" 2>/dev/null); [ -z "$v" ] && continue; case "$v" in /root/.gnupg/S.*) ;; *) g=outside;; esac; done; fi',
  'echo "$n $k $g"',
].join('\n');

// Then GnuPG's folder becomes a link to the workspace (Grok review of PR #151): the socket names are removed through
// it, but nothing recursively: a folder named S.* in the link's target stays (the editor's cleanup counts it).
const LINKED_GNUPG_PLANT = [
  'mkdir -p /workspace/g/S.dir && : > /workspace/g/S.dir/x && : > /workspace/g/S.sock && : > /workspace/g/pubring.kbx',
  'rm -rf /root/.gnupg && ln -s /workspace/g /root/.gnupg && echo 0',
].join('\n');
// Prints: S.dir's file kept (1/0), S.sock removed (1/0), pubring.kbx kept (1/0).
const LINKED_GNUPG_CHECK =
  'a=0; b=0; c=0; [ -e /workspace/g/S.dir/x ] && a=1; [ -e /workspace/g/S.sock ] || b=1; [ -e /workspace/g/pubring.kbx ] && c=1; echo "$a$b$c"';

async function checkWatchRemovesForwarding(lang) {
  const id = runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: '120' });
  try {
    const plant = docker(['exec', id, 'sh', '-c', FORWARD_PLANT]);
    const busy = docker(['exec', '-d', id, 'sh', '-c', FORWARD_BUSY]);
    await sleep(3000);
    const check = docker(['exec', id, 'sh', '-c', FORWARD_CHECK]);
    const [left, kept, gpg] = check.out.split(/\s+/);
    const running = isRunning(id);
    const logs = docker(['logs', id]);
    const log = `${logs.out}\n${logs.err}`;
    const logClean = !/vscode-ah|gnupg|S\./.test(log);
    const removedLine = /^sbuild-watch: removed \d+ forwarding path\(s\)$/m.test(log);
    const linkPlant = docker(['exec', id, 'sh', '-c', LINKED_GNUPG_PLANT]);
    await sleep(1500);
    const linked = docker(['exec', id, 'sh', '-c', LINKED_GNUPG_CHECK]);
    const pass =
      linkPlant.out === '0' &&
      linked.out === '111' &&
      plant.code === 0 &&
      plant.out === '0' &&
      busy.code === 0 &&
      check.code === 0 &&
      left === '0' &&
      kept === '5' &&
      (gpg === 'ok' || gpg === 'none') &&
      running &&
      logClean &&
      removedLine;
    record(
      lang,
      '9 watch removes forwarding paths',
      pass,
      `plant failures ${plant.out || plant.code}; after 3s left ${left}, kept ${kept}/5; gpgconf ${gpg === 'none' ? 'no gpgconf' : gpg}; running ${running}; log without paths ${logClean}, removed line ${removedLine}; linked GnuPG folder (folder kept, socket removed, keyring kept) ${linked.out || linked.code}`,
    );
  } finally {
    removeContainer(id);
  }
}

// Item 10 (Grok review of PR #150): liveness is checked on the watch's first round, as the 5 s loop did before.
// With a 0 s timeout and no alive file the container ends at once; a watch that first waits its 5 s takes longer than the limit below.
async function checkWatchChecksAtStart(lang) {
  const id = runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: '0' });
  const sec = await waitGone(id, performance.now(), 20);
  record(
    lang,
    '10 watch checks liveness at start',
    sec !== null && sec <= 3,
    `timeout=0s, no alive file: ${sec === null ? 'still present after 20s' : `gone after ${sec.toFixed(1)}s`} (limit 3s, 1s polling)`,
  );
}

// Item 12 (M13 design 5.6): sbuild's commands and the watch run with the fixed PATH and empty loader variables, so
// an image's ENV PATH cannot swap the tools they use. The container starts with a PATH that looks in /tmp/evil first,
// where a grep that never matches and a stat that always prints 0 are planted. The cleanup finds forwarded sockets
// through the processes' SSH_AUTH_SOCK, so a link stands in for one (a test image has no socket maker), named by a
// process's environment. Each script runs twice: in the container's environment (the plant must work there, or the
// check proves nothing) and in the fixed one. One image is enough: the arguments are the same for every image.
// The scripts run in a container with a long watch timeout, so slow execs cannot end it mid-check (Grok review); the
// watch runs in a second container: with the alive file touched every 2 s it must keep running past two liveness checks
// (a planted stat, always 0, ends it at the first), then end after the last touch like item 6. Running at 14 s already
// tells the planted stat apart; the end only shows that the watch still works.
const FIXED_ENV_LANG = 'python';
const EVIL_PATH = '/tmp/evil:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const EVIL_PLANT = [
  'mkdir -p /tmp/evil',
  "printf '#!/bin/sh\\nexit 1\\n' > /tmp/evil/grep",
  "printf '#!/bin/sh\\necho 0\\n' > /tmp/evil/stat",
  'chmod +x /tmp/evil/grep /tmp/evil/stat',
  'ln -s /nonexistent /tmp/sbuild-agent.sock',
  'touch /run/sbuild/alive',
  'echo ok',
].join('\n');
const FIXED_ENV_RUN = { PATH: EVIL_PATH, LD_LIBRARY_PATH: '/usr/local/lib' };
const AGENT_LINK_STATE = 'if [ -L /tmp/sbuild-agent.sock ]; then echo present; else echo gone; fi';
const LOADER_ECHO = 'echo "[$LD_LIBRARY_PATH][$GCONV_PATH]"';
// The cleanup's third number (agent host block design 4): 1 when a credential folder was there, although it is removed.
// Without the watch, which would remove the folder first, and in the fixed environment, as the editor runs it. A link
// counts; the agent host's own folder does not.
const CHANNEL_PLANTS = [
  ['mkdir /tmp/vscode-ah-fwd-t', '1 0 1'],
  ['ln -s /nonexistent /tmp/vscode-ah-fwd-t', '1 0 1'],
  ['mkdir /tmp/vscode-ah-ext-t', '1 0 0'],
];
const cleanupAfter = (lang, plant) =>
  docker(['run', ...RUN_FLAGS, ...FIXED_EXEC_ENV, '--label', TEST_LABEL, '--entrypoint', '/bin/sh', imageTag(lang), '-c', `${plant}\n${HOST_FORWARD_CLEANUP_SCRIPT}`]).out;

async function checkFixedEnvironment(lang) {
  const id = runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: '120', ...FIXED_ENV_RUN });
  const asImage = (script) => docker(['exec', '-i', id, '/bin/sh', '-c', script]);
  const fixed = (script) => docker(['exec', '-i', ...FIXED_EXEC_ENV, id, '/bin/sh', '-c', script]);
  let watched;
  try {
    const plant = asImage(EVIL_PLANT);
    const holder = docker(['exec', '-d', '-e', 'SSH_AUTH_SOCK=/tmp/sbuild-agent.sock', id, 'sleep', '300']);
    await sleep(300);
    // In the image's environment the planted tools hide the socket and the alive file's age.
    const imageCleanup = asImage(HOST_FORWARD_CLEANUP_SCRIPT);
    const imageLink = asImage(AGENT_LINK_STATE).out;
    const imageAlive = asImage(LIVENESS_SCRIPT).out.split('\n')[1];
    const imageLoader = asImage(LOADER_ECHO).out;
    const planted = plant.out === 'ok' && holder.code === 0 && imageCleanup.out === '0 0 0' && imageLink === 'present' && imageAlive === '0' && imageLoader === '[/usr/local/lib][]';
    // In the fixed environment they are not used.
    const cleanup = fixed(HOST_FORWARD_CLEANUP_SCRIPT);
    const [removed, left, channel] = cleanup.out.split(' ').map(Number);
    const channels = CHANNEL_PLANTS.map(([script]) => cleanupAfter(lang, script));
    const link = asImage(AGENT_LINK_STATE).out;
    const aliveLine = fixed(LIVENESS_SCRIPT).out.split('\n')[1] ?? '';
    const loader = fixed(LOADER_ECHO).out;
    removeContainer(id);
    // The watch: a planted stat (0) would end the container at its next liveness check, however fresh the file is.
    watched = runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: WATCH_TIMEOUT_SEC, ...FIXED_ENV_RUN });
    const watchPlant = docker(['exec', '-i', watched, '/bin/sh', '-c', EVIL_PLANT]);
    const t0 = performance.now();
    let lastTouch = NaN;
    let touchFails = 0;
    for (let k = 0; k < 7; k++) {
      const wait = t0 + (k + 1) * 2000 - performance.now();
      if (wait > 0) await sleep(wait);
      const at = touchAlive(watched);
      if (at !== null) lastTouch = at;
      else touchFails++;
    }
    const runningSec = (performance.now() - t0) / 1000;
    const running = isRunning(watched);
    const sec = await endedAfter(watched, lastTouch);
    const pass =
      planted &&
      cleanup.code === 0 &&
      removed >= 1 &&
      left === 0 &&
      channel === 0 &&
      channels.every((out, i) => out === CHANNEL_PLANTS[i][1]) &&
      link === 'gone' &&
      /^\d+$/.test(aliveLine) &&
      aliveLine !== '0' &&
      loader === '[][]' &&
      watchPlant.out === 'ok' &&
      touchFails === 0 &&
      running &&
      goneOk(sec, TOUCHED_MIN_SEC);
    record(
      lang,
      '12 fixed exec environment',
      pass,
      `image env: plant ${plant.out || plant.code}, holder ${holder.code}, cleanup "${imageCleanup.out}", link ${imageLink}, alive age line "${imageAlive}", loader ${imageLoader}; fixed env: cleanup "${cleanup.out}", link ${link}, alive age line numeric ${/^\d+$/.test(aliveLine)} and not 0 ${aliveLine !== '0'}, loader ${loader}; cleanup after a credential folder, a link of that name, the agent host's own folder: ${channels.map((out) => `"${out}"`).join(', ')} (want ${CHANNEL_PLANTS.map(([, want]) => `"${want}"`).join(', ')}); watch: plant ${watchPlant.out || watchPlant.code}, touched every 2s (${touchFails} failed), running at ${runningSec.toFixed(1)}s ${running}, after the last touch ${goneDetail(sec, TOUCHED_MIN_SEC)}`,
    );
  } finally {
    removeContainer(id);
    if (watched) removeContainer(watched);
  }
}

// Item 14: the watch checks liveness every 5 s of the clock, however long its rounds take. A `grep` found first on the
// fixed PATH (a tmpfs, the root is read-only) makes each round more than 2 s long: 25 of them would take over 50 s. Not
// a planted `sleep`: the shell remembers where it found the first one; `grep` runs in a subshell and is looked up anew.
const CLOCK_ITEM = '14 watch checks liveness by the clock';
const SLOW_GREP_PLANT = "printf '#!/bin/sh\\nsleep 2\\nexit 1\\n' > /usr/local/sbin/grep && chmod +x /usr/local/sbin/grep && echo ok";

async function checkWatchClock(lang) {
  const id = runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: WATCH_TIMEOUT_SEC }, ['--tmpfs', '/usr/local/sbin:rw,exec,size=1m']);
  try {
    const plant = docker(['exec', id, '/bin/sh', '-c', SLOW_GREP_PLANT]);
    const sec = await endedAfter(id);
    record(
      lang,
      CLOCK_ITEM,
      plant.out === 'ok' && goneOk(sec, NO_ALIVE_MIN_SEC),
      `timeout=${WATCH_TIMEOUT_SEC}s, no alive file, slow grep planted ${plant.out || plant.code}: ${goneDetail(sec, NO_ALIVE_MIN_SEC)}`,
    );
  } finally {
    removeContainer(id);
  }
}

// Item 13 (agent host block design 4): the watch ends VS Code's agent host by the start of its environment entry, and
// writes a status line at the start and every 5 s: whether it has ever seen a channel folder. Three containers:
// - main: the stand-in agent host ignores TERM, INT and HUP, so only SIGKILL ends it. One process has the same text
//   inside another entry, one is another VS Code process; both must stay. The agent host's own endpoint folder
//   (vscode-ah-ext-*) is not a channel. After the first "seen" there is never "not seen" again.
// - failing: a grep that names a process that does not exist and exits 2, found first on the fixed PATH (a tmpfs, the
//   root is read-only). Neither its code nor the failed kill may end the watch (set -e).
// - inherited: an image whose ENV holds the entry gives it to the watch itself, which must not end itself.
//   It and PID 1 match in every round, before the agent host, which must still end. Its channel is a dangling link.
const AGENT_HOST_ITEM = '13 watch ends the agent host';
const AGENT_HOST_ENTRY = 'VSCODE_ESM_ENTRYPOINT=vs/platform/agentHost/node/agentHostMain';
const STUBBORN = (pidFile) => `echo $$ > ${pidFile}; trap '' TERM INT HUP; while :; do sleep 1; done`;
// The same process gets the entry only after it wrote its ID: on a busy PC the watch can be faster than the shell. Run it
// without the entry in its environment.
const STUBBORN_AGENT_HOST = `echo $$ > /tmp/agent.pid; trap '' TERM INT HUP; exec env ${AGENT_HOST_ENTRY} /bin/sh -c 'while :; do sleep 1; done'`;
const FAILING_GREP_PLANT = [
  "printf '#!/bin/sh\\necho x >> /tmp/grep-used\\necho /proc/4194303/environ\\nexit 2\\n' > /usr/local/sbin/grep",
  'chmod +x /usr/local/sbin/grep',
  'echo ok',
].join('\n');
// Prints one character per name: 1 alive, 0 ended, - never started.
const aliveCheck = (...names) =>
  `o=; for f in ${names.join(' ')}; do if [ -s /tmp/$f.pid ]; then if kill -0 "$(cat /tmp/$f.pid)" 2>/dev/null; then o="\${o}1"; else o="\${o}0"; fi; else o="$o-"; fi; done; echo "$o"`;

/** The watch's status lines so far, in order, with Docker's time of each in seconds. */
function watchStatusLines(id) {
  return [...docker(['logs', '-t', id]).err.matchAll(/^(\S+) sbuild-watch: agent host channel (not )?seen\r?$/gm)].map((m) => ({ at: Date.parse(m[1]) / 1000, seen: m[2] === undefined }));
}

/** The lines once `done` holds for them, or whatever is there after `limitSec`. */
async function waitStatusLines(id, limitSec, done) {
  const t0 = performance.now();
  for (;;) {
    const lines = watchStatusLines(id);
    if (done(lines) || performance.now() - t0 > limitSec * 1000) return lines;
    await sleep(500);
  }
}

async function checkWatchEndsAgentHost(lang) {
  const ids = [];
  const start = (env, extraArgs) => {
    const id = runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: '120', ...env }, extraArgs);
    ids.push(id);
    return id;
  };
  try {
    const main = start({});
    const failing = start({}, ['--tmpfs', '/usr/local/sbin:rw,exec,size=1m']);
    const inherited = start(Object.fromEntries([AGENT_HOST_ENTRY.split('=')]));
    const failingPlant = docker(['exec', failing, '/bin/sh', '-c', FAILING_GREP_PLANT]);
    const planted = [
      docker(['exec', '-d', main, '/bin/sh', '-c', STUBBORN_AGENT_HOST]),
      docker(['exec', '-d', '-e', 'VSCODE_ESM_ENTRYPOINT=', inherited, '/bin/sh', '-c', STUBBORN_AGENT_HOST]),
      docker(['exec', '-d', '-e', `OTHER=${AGENT_HOST_ENTRY}`, main, '/bin/sh', '-c', STUBBORN('/tmp/other.pid')]),
      docker(['exec', '-d', '-e', 'VSCODE_ESM_ENTRYPOINT=vs/workbench/api/node/extensionHostProcess', main, '/bin/sh', '-c', STUBBORN('/tmp/host.pid')]),
      docker(['exec', main, 'mkdir', '/tmp/vscode-ah-ext-t']),
    ].every((r) => r.code === 0);
    await sleep(2000);
    const alive = docker(['exec', main, '/bin/sh', '-c', aliveCheck('agent', 'other', 'host')]).out;
    // An exec in this container gets the entry too and would be ended, so the ones below override it.
    const inheritedAlive = docker(['exec', '-e', 'VSCODE_ESM_ENTRYPOINT=', inherited, '/bin/sh', '-c', aliveCheck('agent')]).out;
    const before = await waitStatusLines(main, 20, (lines) => lines.length >= 3);
    // One at the start, before an editor can attach, then one in 5 s and a little more. The editor looks every 10 s.
    const firstAt = (before[0]?.at ?? Infinity) - Date.parse(docker(['inspect', '-f', '{{.State.StartedAt}}', main]).out) / 1000;
    const gaps = before.slice(1).map((line, i) => line.at - before[i].at);
    const quiet = before.length >= 3 && firstAt < 4 && gaps.every((gap) => gap >= 4 && gap <= 10) && before.every((line) => !line.seen);
    const channel = docker(['exec', main, 'mkdir', '/tmp/vscode-ah-fwd-t']);
    const link = docker(['exec', '-e', 'VSCODE_ESM_ENTRYPOINT=', inherited, 'ln', '-s', '/nonexistent', '/tmp/vscode-ah-fwd-t']);
    const enough = (lines) => lines.filter((line) => line.seen).length >= 2;
    const after = await waitStatusLines(main, 25, enough);
    const sticky = enough(after) && after.slice(after.findIndex((line) => line.seen)).every((line) => line.seen);
    const linkSeen = enough(await waitStatusLines(inherited, 25, enough));
    const grepUsed = docker(['exec', failing, 'test', '-s', '/tmp/grep-used']).code === 0;
    const running = ids.map(isRunning);
    const pass =
      planted && alive === '011' && inheritedAlive === '0' && quiet && channel.code === 0 && sticky &&
      failingPlant.out === 'ok' && grepUsed && link.code === 0 && linkSeen && running.every(Boolean);
    record(
      lang,
      AGENT_HOST_ITEM,
      pass,
      `planted ${planted}; after 2s agent host, same text in another entry, extension host alive: ${alive} (want 011), agent host next to a watch with the entry: ${inheritedAlive} (want 0); status lines "not seen", the first ${firstAt.toFixed(1)}s after the start (want under 4), then ${gaps.map((gap) => gap.toFixed(1)).join('/')}s apart (want 4-10) ${quiet}; after a channel folder "seen" and stays ${sticky}, a dangling link (ln exit ${link.code}) "seen" ${linkSeen}; failing grep planted ${failingPlant.out || failingPlant.code}, used ${grepUsed}; running main/failing/inherited ${running.join('/')}`,
    );
  } finally {
    for (const id of ids) removeContainer(id);
  }
}

// Item 15: what run-flags.json says about privileges holds in the running container, for PID 1 and for a `docker exec` as
// the editors start their servers: exactly the kept capabilities, no new privileges, the limit on tasks. The dropped
// capabilities of Docker's default set are refused in practice, and the kept ones do what they are kept for
// (docs/extension.md). NET_BIND_SERVICE is only seen in the numbers: its use needs a file that carries it.
// The outbox is a folder of this user (0700) on the host, which on Linux is not the container's root.
const PRIVILEGES_ITEM = '15 capabilities, no new privileges and task limit';
/** Bit numbers of capability(7): Docker's default set. */
const DEFAULT_CAPS = {
  CHOWN: 0, DAC_OVERRIDE: 1, FOWNER: 3, FSETID: 4, KILL: 5, SETGID: 6, SETUID: 7, SETPCAP: 8, NET_BIND_SERVICE: 10,
  NET_RAW: 13, SYS_CHROOT: 18, MKNOD: 27, AUDIT_WRITE: 29, SETFCAP: 31,
};
const flagValues = (flag) => RUN_FLAGS.flatMap((a, i) => (a === flag ? [RUN_FLAGS[i + 1]] : []));
const PRIVILEGE_STATUS = [
  'for p in 1 self; do grep -E "^(CapPrm|CapEff|CapBnd|NoNewPrivs):" /proc/$p/status; done',
  'cat /sys/fs/cgroup/pids.max 2>/dev/null || cat /sys/fs/cgroup/pids/pids.max',
].join('; ');
// Prints one errno per dropped capability, 1 (EPERM) when refused: a raw socket, a capability on a file.
const DROPPED_PERL = [
  'socket(my $raw, 2, 3, 1); print "NET_RAW ", ($raw && fileno($raw) ? 0 : $! + 0), "\n";',
  'my $arch = `uname -m`; chomp $arch; my $nr = { x86_64 => 188, aarch64 => 5 }->{$arch};',
  'my ($f, $name, $cap) = ("/tmp/sbuild-cap", "security.capability", pack("V5", 0x02000001, 1 << 10, 0, 0, 0)); open(my $o, ">", "/tmp/sbuild-cap");',
  '$! = 0; my $r = defined $nr ? syscall($nr, $f, $name, $cap, 20, 0) : 0; print "SETFCAP ", ($r == 0 ? 0 : $! + 0), "\n";',
].join(' ');
// A message to the kernel's audit log, as sshd sends one at a login with a terminal, which it cuts off when that is
// refused (EPERM). A kernel without audit has nothing to refuse.
const AUDIT_PERL =
  'if (socket(my $a, 16, 3, 9)) { syswrite($a, pack("VvvVV", 16 + 8, 1005, 5, 1, 0) . "sbuild  "); sysread($a, my $b, 64); exit(unpack("x16 l<", $b) == -1) }';
const KEPT_USE = [
  'd=/tmp/sbuild-own; mkdir $d && echo x > $d/f && chmod 0600 $d/f && chown -R 1000:1000 $d && chmod 0700 $d && echo "own ok"',
  'echo y >> $d/f && chmod 2755 $d && [ "$(stat -c %a $d)" = 2755 ] && echo "other ok"',
  'setpriv --reuid 1000 --regid 1000 --clear-groups --bounding-set=-all sleep 60 & p=$!',
  'sleep 0.5; [ "$(stat -c %u /proc/$p)" = 1000 ] && kill "$p" && echo "user ok"',
  'chroot / true && echo "chroot ok"',
  `perl -e '${AUDIT_PERL}' && echo "audit ok"`,
  'echo z > /outbox/a && mv /outbox/a /outbox/b && echo "outbox ok"',
].join('\n');

function checkPrivileges(lang) {
  const kept = flagValues('--cap-add');
  const dropped = Object.keys(DEFAULT_CAPS).filter((name) => !kept.includes(name));
  const want = kept.reduce((sum, name) => sum + 2 ** DEFAULT_CAPS[name], 0).toString(16).padStart(16, '0');
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sbuild-outbox-'));
  let id;
  try {
    id = runContainer(lang, {}, ['--mount', `type=bind,source=${outbox},target=/outbox`]);
    const lines = docker(['exec', id, '/bin/sh', '-c', PRIVILEGE_STATUS]).out.split('\n').map((l) => l.trim().split(/\s+/));
    const masks = lines.filter(([name]) => /^Cap/.test(name)).map(([, mask]) => mask);
    const noNew = lines.filter(([name]) => name === 'NoNewPrivs:').map(([, value]) => value);
    const limit = lines.at(-1)[0];
    const refused = Object.fromEntries(docker(['exec', id, 'perl', '-e', DROPPED_PERL]).out.split('\n').map((l) => l.split(' ')));
    const node = docker(['exec', id, 'mknod', '/tmp/sbuild-null', 'c', '1', '3']);
    refused.MKNOD = node.code !== 0 && /Operation not permitted/.test(node.err) ? '1' : '0';
    const use = docker(['exec', id, '/bin/sh', '-c', KEPT_USE]);
    const works = (use.out.match(/^(own|other|user|chroot|audit|outbox) ok$/gm) ?? []).length;
    const onHost = fs.existsSync(path.join(outbox, 'b'));
    const pass =
      want !== '0'.repeat(16) && masks.length === 6 && masks.every((mask) => mask === want) &&
      noNew.join() === '1,1' && flagValues('--pids-limit').join() === limit &&
      dropped.length > 0 && dropped.every((name) => refused[name] === '1') &&
      works === 6 && onHost;
    record(
      lang,
      PRIVILEGES_ITEM,
      pass,
      `permitted/effective/bounding of PID 1 and exec: ${[...new Set(masks)].join(',')} (want ${want} on 6: ${masks.length}); no new privileges ${noNew.join('/')}; task limit ${limit}; ` +
        `refused (errno, want 1): ${dropped.map((name) => `${name} ${refused[name]}`).join(', ')}; kept ones in use ${works}/6${works === 6 ? '' : ` ${oneLine(use.err)}`}; outbox entry on the host ${onHost}`,
    );
  } finally {
    if (id) removeContainer(id);
    fs.rmSync(outbox, { recursive: true, force: true });
  }
}

// Item 16: at the limit on tasks (--pids-limit) nothing can be started, and the watch has only what its shell does itself.
// It must neither end a container whose alive file is touched nor keep one whose is not. Two helpers that start nothing
// more themselves: one touches the alive file for 14 s and then says on the container's first output when it did last (a
// `docker exec` still gets its shell, but that cannot start a `touch`), the other takes every free slot, again and
// again. The status lines go on, or VS Code's window would end the session. The editor's cleanup cannot look at the
// processes there, so it must give no answer rather than a clean one. The limit here is small, so that the PC does not
// notice. One image is enough: the shell is dash in all of them.
const TASK_LIMIT_ITEM = '16 watch at the task limit';
const SMALL_TASK_LIMIT = 64;
const TOUCH_PERL =
  'my $end = time + 14; my $at; while (time < $end) { $at = time; utime(undef, undef, "/run/sbuild/alive"); select(undef, undef, undef, 0.5) } open(my $o, ">", "/proc/1/fd/2"); print $o "sbuild-test: last touch $at\n"; close $o; sleep 600;';
const FILL_PERL =
  '$SIG{CHLD} = "IGNORE"; while (1) { my $p = fork; if (!defined $p) { select(undef, undef, undef, 0.005) } elsif ($p == 0) { sleep 600; exit } }';

async function checkWatchAtTaskLimit(lang) {
  const id = runContainer(lang, { SBUILD_ALIVE_TIMEOUT_SEC: WATCH_TIMEOUT_SEC }, ['--pids-limit', String(SMALL_TASK_LIMIT)]);
  try {
    const touched = touchAlive(id) !== null;
    const helpers = [TOUCH_PERL, FILL_PERL].every((script) => docker(['exec', '-d', id, 'perl', '-e', script]).code === 0);
    await sleep(3000);
    const tasks = Number(docker(['stats', '--no-stream', '--format', '{{.PIDs}}', id]).out);
    const cleanup = docker(['exec', '-i', ...FIXED_EXEC_ENV, id, '/bin/sh', '-c', HOST_FORWARD_CLEANUP_SCRIPT]);
    const noAnswer = cleanup.code !== 0 && cleanup.out === '';
    const t0 = performance.now();
    let last;
    while (last === undefined && isRunning(id) && performance.now() - t0 < 40_000) {
      last = /^sbuild-test: last touch (\d+)$/m.exec(docker(['logs', id]).err)?.[1];
      await sleep(500);
    }
    const running = isRunning(id);
    const said = oneLine(docker(['logs', '--tail', '2', id]).err, 160);
    const lines = watchStatusLines(id);
    const gaps = lines.slice(1).map((line, i) => line.at - lines[i].at);
    const status = lines.length >= 3 && gaps.every((gap) => gap <= 10) && lines.every((line) => !line.seen);
    const sec = last === undefined ? null : await endedAfter(id, Number(last));
    record(
      lang,
      TASK_LIMIT_ITEM,
      touched && helpers && tasks === SMALL_TASK_LIMIT && last !== undefined && running && status && noAnswer && goneOk(sec, TOUCHED_MIN_SEC),
      `helpers started ${touched && helpers}; tasks after 3s ${tasks} of ${SMALL_TASK_LIMIT}; the editor's cleanup there exits ${cleanup.code} with "${cleanup.out}" (want an error and no answer); running after 14s of touches ${last !== undefined && running}${last === undefined ? ` (it said: ${said})` : `; status lines ${gaps.map((gap) => gap.toFixed(1)).join('/')}s apart (want at most 10) ${status}; after the last touch ${goneDetail(sec, TOUCHED_MIN_SEC)}`}`,
    );
  } finally {
    removeContainer(id);
  }
}

async function testImage(lang, built) {
  const items = ['1 labels', '2 read-only root', '3 tmpfs writable', '4 tools', '5 watch stops without liveness', '6 watch keeps running with liveness', '7 exec children die with the container', '8 no build proxy in env', '9 watch removes forwarding paths', '10 watch checks liveness at start', '11 no core dumps'];
  if (lang === FIXED_ENV_LANG) items.push('12 fixed exec environment');
  items.push(AGENT_HOST_ITEM, CLOCK_ITEM, PRIVILEGES_ITEM);
  if (lang === FIXED_ENV_LANG) items.push(TASK_LIMIT_ITEM);
  if (!built.ok) {
    for (const item of items) record(lang, item, false, `image not built: ${built.detail}`);
    return;
  }
  const guard = (item, fn) => async () => {
    try {
      await fn();
    } catch (e) {
      record(lang, item, false, `error: ${oneLine(e.message)}`);
    }
  };
  await guard(items[0], () => checkLabels(lang))();
  await guard(items[7], () => checkNoProxyEnv(lang))();
  let id;
  try {
    id = runContainer(lang);
    await guard(items[1], () => checkReadOnly(lang, id))();
    await guard(items[2], () => checkTmpfs(lang, id))();
    await guard(items[3], () => checkTools(lang, id))();
    await guard(items[10], () => checkNoCoreDumps(lang, id))();
  } catch (e) {
    for (const item of [...items.slice(1, 4), items[10]]) record(lang, item, false, `error: ${oneLine(e.message)}`);
  } finally {
    if (id) removeContainer(id);
  }
  await guard(items[4], () => checkWatchStops(lang))();
  await guard(items[5], () => checkWatchKeepsRunning(lang))();
  await guard(items[6], () => checkExecChildren(lang))();
  await guard(items[8], () => checkWatchRemovesForwarding(lang))();
  await guard(items[9], () => checkWatchChecksAtStart(lang))();
  if (lang === FIXED_ENV_LANG) await guard(items[11], () => checkFixedEnvironment(lang))();
  await guard(AGENT_HOST_ITEM, () => checkWatchEndsAgentHost(lang))();
  await guard(CLOCK_ITEM, () => checkWatchClock(lang))();
  await guard(PRIVILEGES_ITEM, () => checkPrivileges(lang))();
  if (lang === FIXED_ENV_LANG) await guard(TASK_LIMIT_ITEM, () => checkWatchAtTaskLimit(lang))();
}

// ---------------------------------------------------------------------------
// M13 Task 8: a target's env image under the overlay (design 5.5), and the probe (design 5.6)
// ---------------------------------------------------------------------------

// The overlay's own Debian, so the two need one pull.
const DEBIAN = /^FROM (\S+) AS sbuild-tini$/m.exec(fs.readFileSync(path.join(IMAGES_DIR, 'dev-target', 'Dockerfile'), 'utf8'))[1];
// A glibc image that also has the musl package, and content below /tmp, where the editor container mounts a tmpfs.
const GLIBC_AND_MUSL = [
  `FROM ${DEBIAN}`,
  'RUN apt-get update && apt-get install -y --no-install-recommends musl && ls /lib/ld-musl-*.so.1',
  'RUN mkdir /tmp/deps && touch /tmp/deps/x',
  '',
].join('\n');
const TARGET_LANG = 'cpp';
const readExample = (rel) => fs.readFileSync(path.join(REPO_ROOT, 'examples', ...rel.split('/')), 'utf8');
// contract: the dev image contract this overlay must keep. probe: the paths on its stdin and the lines it must write.
const TARGET_SUBJECTS = [
  { scope: 'target:debian', dockerfile: () => `FROM ${DEBIAN}\n`, contract: true, paths: ['/cache/deps', '/etc', '/var/run/x'], expect: ['hidden 1', 'link 2'] },
  { scope: 'target:cpp-example', dockerfile: () => readExample('cpp/build.Dockerfile'), contract: true, paths: ['/cache/deps'], expect: [] },
  { scope: 'target:glibc-and-musl', dockerfile: () => GLIBC_AND_MUSL, contract: false, paths: ['/tmp/deps', '/tmp/other'], expect: ['hidden 0'] },
  { scope: 'target:alpine', dockerfile: () => readExample('go/build.Dockerfile'), contract: false, paths: ['/cache/gomod'], expect: ['musl', 'missing libstdc++', 'missing bash', 'missing grep'] },
  { scope: 'target:no-shell', dockerfile: () => 'FROM scratch\nLABEL io.sbuild.test=1\n', contract: false, paths: [], expect: 'no-shell' },
];
const targetImages = [];

function inspectOne(format, ref) {
  const r = docker(['image', 'inspect', '--format', format, ref]);
  return r.code === 0 ? r.out : undefined;
}

/** The env image as the editor builds it (Dockerfile on stdin, no context), then the overlay on a pin of its ID. */
function buildTargetSubject(subject, i) {
  const envTag = `sbuild-envtest-m13-${i}:test`;
  const overlayTag = `sbuild-devenvtest-m13-${i}:test`;
  const t0 = performance.now();
  const env = docker(['build', ...proxyBuildArgs(), '-t', envTag, '--label', TEST_LABEL, '-'], subject.dockerfile());
  if (env.code !== 0) {
    printBuildTail(env);
    return { ok: false, detail: `env build exited ${env.code}` };
  }
  targetImages.push(envTag);
  const envId = inspectOne('{{.Id}}', envTag);
  const pin = `sbuild-envpin-0e2e0013:${crypto.randomBytes(8).toString('hex')}`;
  if (docker(['tag', envId, pin]).code !== 0) return { ok: false, detail: 'docker tag of the env ID failed' };
  try {
    const overlay = docker([
      'build', ...proxyBuildArgs(), '-t', overlayTag, '--label', TEST_LABEL,
      '--build-arg', `BASE_IMAGE=${pin}`, '--build-arg', `DEV_LANG=${TARGET_LANG}`,
      '-f', path.join(IMAGES_DIR, 'dev-target', 'Dockerfile'), IMAGES_DIR,
    ]);
    if (overlay.code !== 0) {
      printBuildTail(overlay);
      return { ok: false, detail: `overlay build exited ${overlay.code}` };
    }
    targetImages.push(overlayTag);
    const [envLayers, overlayLayers] = [envId, overlayTag].map((ref) => JSON.parse(inspectOne('{{json .RootFS.Layers}}', ref) ?? 'null') ?? []);
    const onEnv = overlayLayers.length > envLayers.length && envLayers.every((l, k) => overlayLayers[k] === l);
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    return { ok: true, onEnv, overlayTag, detail: `env ${envLayers.length} layers, overlay ${overlayLayers.length} (on env: ${onEnv}), ${sec}s` };
  } finally {
    docker(['image', 'rm', pin]);
    record(subject.scope, 'T0 pin removed', inspectOne('{{.Id}}', pin) === undefined, pin.split(':')[0]);
  }
}

/** As probeRunArgs: no mount or network, read-only, the limit on tasks, seccomp, core 1, the fixed environment, the paths on stdin. */
function runTargetProbe(image, paths) {
  const r = docker(
    [
      'run', '--rm', '-i', '--network', 'none', '--read-only', '--pids-limit', flagValues('--pids-limit').join(), '--ulimit', 'core=1',
      '--security-opt', `seccomp=${SECCOMP_PROFILE}`, '--user', '0:0', '--entrypoint', '/bin/sh', ...FIXED_EXEC_ENV,
      '--label', TEST_LABEL, image, '-c', PROBE_SCRIPT,
    ],
    paths.map((p) => `${p}\n`).join(''),
  );
  const lines = r.out.split('\n').map((l) => l.trim()).filter((l) => /^(musl|glibc|libc-unknown|missing|hidden|link|done)( |$)/.test(l));
  return { code: r.code, lines };
}

async function testTargetSubject(subject, i) {
  const items = ['T1 overlay build on the env layers', 'T2 probe'];
  if (subject.contract) items.push('1 labels', '2 read-only root', '3 tmpfs writable', '5 watch stops without liveness', '6 watch keeps running with liveness', '9 watch removes forwarding paths', '12 fixed exec environment', AGENT_HOST_ITEM, CLOCK_ITEM, PRIVILEGES_ITEM, TASK_LIMIT_ITEM);
  let built;
  try {
    built = buildTargetSubject(subject, i);
  } catch (e) {
    built = { ok: false, detail: `error: ${oneLine(e.message)}` };
  }
  if (!built.ok) {
    for (const item of items) record(subject.scope, item, false, `not built: ${built.detail}`);
    return;
  }
  record(subject.scope, items[0], built.onEnv, built.detail);
  SUBJECT_IMAGE.set(subject.scope, built.overlayTag);
  SUBJECT_LANG.set(subject.scope, TARGET_LANG);
  const probe = runTargetProbe(built.overlayTag, subject.paths);
  if (subject.expect === 'no-shell') {
    record(subject.scope, items[1], probe.code === 126 || probe.code === 127, `exit ${probe.code} (126 or 127 is no-shell)`);
  } else {
    const codes = probe.lines.filter((l) => !/^(glibc \d+\.\d+|done)$/.test(l));
    const libc = probe.lines.find((l) => /^glibc /.test(l)) ?? '-';
    const pass = probe.code === 0 && probe.lines.at(-1) === 'done' && JSON.stringify(codes) === JSON.stringify(subject.expect);
    record(subject.scope, items[1], pass, `exit ${probe.code}, ${libc}, codes [${codes.join(', ')}] (expected [${subject.expect.join(', ')}])`);
  }
  if (!subject.contract) return;
  const scope = subject.scope;
  const guard = (item, fn) => async () => {
    try {
      await fn();
    } catch (e) {
      record(scope, item, false, `error: ${oneLine(e.message)}`);
    }
  };
  await guard('1 labels', () => checkLabels(scope))();
  let id;
  try {
    id = runContainer(scope);
    await guard('2 read-only root', () => checkReadOnly(scope, id))();
    await guard('3 tmpfs writable', () => checkTmpfs(scope, id))();
  } catch (e) {
    for (const item of ['2 read-only root', '3 tmpfs writable']) record(scope, item, false, `error: ${oneLine(e.message)}`);
  } finally {
    if (id) removeContainer(id);
  }
  await guard('5 watch stops without liveness', () => checkWatchStops(scope))();
  await guard('6 watch keeps running with liveness', () => checkWatchKeepsRunning(scope))();
  await guard('9 watch removes forwarding paths', () => checkWatchRemovesForwarding(scope))();
  await guard('12 fixed exec environment', () => checkFixedEnvironment(scope))();
  await guard(AGENT_HOST_ITEM, () => checkWatchEndsAgentHost(scope))();
  await guard(CLOCK_ITEM, () => checkWatchClock(scope))();
  await guard(PRIVILEGES_ITEM, () => checkPrivileges(scope))();
  await guard(TASK_LIMIT_ITEM, () => checkWatchAtTaskLimit(scope))();
}

async function testTargets() {
  for (const [i, subject] of TARGET_SUBJECTS.entries()) await testTargetSubject(subject, i);
}

function removeTargetImages() {
  for (const tag of targetImages.splice(0).reverse()) docker(['image', 'rm', tag]);
}

// ---------------------------------------------------------------------------
// Item 8: bind mount (once, node:22-bookworm, two host locations)
// ---------------------------------------------------------------------------

// The engine's way to the clone (M7 design 5.4): the ciphertext as a new file in /outbox, one line to the host, and the
// write is over once /repo shows the new content.
const OUTBOX_WRITER = `
let answered = null;
onLine((l) => { if (answered !== null) answered(l); });
(async () => {
  const st = { sent: 0, refused: 0, unseen: 0, torn: 0, seenMs: [] };
  const t0 = Date.now();
  for (let i = 0; i < ${REPLACEMENTS}; i++) {
    const buf = makeContent();
    const id = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync('/outbox/' + id, buf, { flag: 'wx' });
    const answer = new Promise((r) => { answered = r; });
    console.log('PUT ' + id + ' ' + buf.subarray(SIZE - DIGEST).toString('hex'));
    st.sent++;
    if ((await answer) !== 'OK ' + id) { st.refused++; continue; }
    const from = Date.now();
    for (;;) {
      let cur = null;
      try { cur = fs.readFileSync('/repo/c2h.bin'); } catch {}
      if (cur !== null && !verifyContent(cur)) st.torn++;
      else if (cur !== null && cur.equals(buf)) { st.seenMs.push(Date.now() - from); break; }
      if (Date.now() - from > 5000) { st.unseen++; break; }
      await sleep(1);
    }
  }
  st.ms = Date.now() - t0;
  console.log('RESULT ' + JSON.stringify(st));
  process.exit(0);
})().catch(fail);
`;

// intervalMs 0 = nonstop (setImmediate between reads)
const h2cReader = (intervalMs) => `
let running = true;
onStop(() => { running = false; });
(async () => {
  const st = newReadStats();
  console.log('READY');
  while (running) {
    readAndVerify('/repo/h2c.bin', st);
    await new Promise((r) => (${intervalMs} ? setTimeout(r, ${intervalMs}) : setImmediate(r)));
  }
  st.versions = st.seen.size;
  delete st.seen;
  console.log('RESULT ' + JSON.stringify(st));
  process.exit(0);
})().catch(fail);
`;

const GIT_READER = `
let running = true;
onStop(() => { running = false; });
(async () => {
  const st = { reads: 0, errors: {} };
  console.log('READY');
  for (let i = 0; running; i = (i + 1) % ${GIT_FILES}) {
    try {
      fs.readFileSync('/repo/${GIT_SUBDIR}/f' + String(i).padStart(3, '0') + '.bin');
      st.reads++;
    } catch (e) {
      st.errors[e.code || 'unknown'] = (st.errors[e.code || 'unknown'] || 0) + 1;
    }
    await new Promise((r) => setImmediate(r));
  }
  console.log('RESULT ' + JSON.stringify(st));
  process.exit(0);
})().catch(fail);
`;

const PROBE = `
let last = null;
try { last = fs.readFileSync('/repo/lat-h2c.txt', 'utf8'); } catch {}
setInterval(() => {
  let cur;
  try { cur = fs.readFileSync('/repo/lat-h2c.txt', 'utf8'); } catch { return; }
  if (cur !== last) { last = cur; console.log('SEEN ' + cur); }
}, 2);
onLine((l) => {
  const [cmd, arg] = l.split(' ');
  try {
    if (cmd === 'PING') console.log('PONG ' + arg);
    else if (cmd === 'W') { fs.writeFileSync('/outbox/lat-c2h.txt', arg); console.log('WROTE ' + arg); }
    else if (cmd === 'M') { fs.writeFileSync(arg, 'container ' + Date.now()); console.log('MADE ' + arg); }
    else if (cmd === 'STAT') {
      const s = fs.statSync(arg, { bigint: true });
      console.log('STAT ' + arg + ' ' + fs.statSync(arg).mtimeMs + ' ' + s.mtimeNs);
    }
  } catch (e) { console.log('CMDERR ' + cmd + ' ' + (e.code || e.message)); }
});
process.stdin.on('end', () => process.exit(0));
console.log('READY');
`;

const WATCHER = `
const events = [];
const w = fs.watch('/repo', { recursive: true }, (ev, name) => events.push(ev + ':' + name));
w.on('error', (e) => events.push('error:' + (e.code || e.message)));
onStop(() => {
  w.close();
  console.log('RESULT ' + JSON.stringify(events));
  process.exit(0);
});
console.log('READY');
`;

/** Answers the container's PUT lines as the host applier does: read the entry, replace the file in the clone, remove the entry. */
async function applyOutbox(session, dirs) {
  const stats = newRenameStats();
  let torn = 0;
  for (;;) {
    const line = await session.waitLine((l) => /^(PUT|RESULT|ERROR) /.test(l), 60000);
    if (line === null) throw new Error(`outbox writer is silent; stderr: ${oneLine(session.stderr)}`);
    const [kind, id, digest] = line.split(' ');
    if (kind === 'ERROR') throw new Error(`container script: ${line.slice(6)}`);
    if (kind === 'RESULT') return { stats, torn, container: JSON.parse(line.slice(7)) };
    const entry = path.join(dirs.outbox, id);
    const buf = fs.readFileSync(entry);
    const whole = verifyContent(buf) && buf.subarray(SIZE - DIGEST).toString('hex') === digest;
    if (whole) await atomicReplace(dirs.repo, 'c2h.bin', buf, stats);
    else torn++;
    fs.unlinkSync(entry);
    session.send(`${whole ? 'OK' : 'NO'} ${id}`);
  }
}

const fmtFailures = (f) => `EACCES=${f.EACCES} EBUSY=${f.EBUSY} EPERM=${f.EPERM}`;
function renameDetail(s) {
  const failed = s.failures.EACCES + s.failures.EBUSY + s.failures.EPERM;
  const attempts = s.renames + failed;
  return (
    `${fmtFailures(s.failures)} (${attempts ? ((100 * failed) / attempts).toFixed(1) : '0.0'}% of ${attempts} attempts), ` +
    `renames needing retry=${s.retriedRenames}, max retries=${s.maxRetries}, gave up after ${RETRIES} retries=${s.gaveUp}` +
    `${s.otherErrors.length ? `, other errors=${s.otherErrors.join(',')}` : ''}`
  );
}
const fmtErrors = (e) => (Object.keys(e).length ? Object.entries(e).map(([k, v]) => `${k}=${v}`).join(' ') : 'none');

function latencySummary(samples) {
  const ok = samples.filter((s) => s !== null);
  if (!ok.length) return { max: null, text: 'no samples' };
  const sorted = [...ok].sort((a, b) => a - b);
  const max = sorted.at(-1);
  const median = sorted[Math.floor(sorted.length / 2)];
  return {
    max,
    text: `n=${ok.length}/${samples.length} min=${sorted[0].toFixed(1)}ms median=${median.toFixed(1)}ms max=${max.toFixed(1)}ms`,
  };
}

// The reader counts from READY until STOP, which bracket the replacement loop.
async function hostReplaceWhileContainerReads(cid, dir, intervalMs, gapMs = 0) {
  const stats = newRenameStats();
  const reader = new ExecSession(cid, h2cReader(intervalMs));
  try {
    if ((await reader.waitLine((l) => l === 'READY', 30000)) === null) throw new Error(`h2c reader not ready: ${oneLine(reader.stderr)}`);
    const t0 = performance.now();
    for (let i = 0; i < REPLACEMENTS; i++) {
      await atomicReplace(dir, 'h2c.bin', makeContent(), stats);
      if (gapMs) await sleep(gapMs);
    }
    stats.ms = Math.round(performance.now() - t0);
    reader.send('STOP');
    return { stats, read: await resultOf(reader, 30000) };
  } finally {
    await reader.close();
  }
}

function git(repo, args, opts = {}) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, ...opts });
  if (r.error) throw r.error;
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function gitOrThrow(repo, args) {
  const r = git(repo, args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} exited ${r.code}: ${oneLine(r.err)}`);
  return r;
}

function writeGitFiles(repo) {
  for (let i = 0; i < GIT_FILES; i++) fs.writeFileSync(path.join(repo, `f${String(i).padStart(3, '0')}.bin`), makeContent());
}

async function bindGitCheckout(scope, cid, dir) {
  const repo = path.join(dir, GIT_SUBDIR);
  fs.mkdirSync(repo);
  gitOrThrow(repo, ['init', '-q']);
  for (const [k, v] of [['user.name', 'sbuild-test'], ['user.email', 'sbuild-test@invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
    gitOrThrow(repo, ['config', k, v]);
  }
  gitOrThrow(repo, ['symbolic-ref', 'HEAD', 'refs/heads/a']);
  writeGitFiles(repo);
  gitOrThrow(repo, ['add', '-A']);
  gitOrThrow(repo, ['commit', '-q', '-m', 'a']);
  gitOrThrow(repo, ['checkout', '-q', '-b', 'b']);
  writeGitFiles(repo);
  gitOrThrow(repo, ['commit', '-q', '-a', '-m', 'b']);
  gitOrThrow(repo, ['checkout', '-q', 'a']);

  const reader = new ExecSession(cid, GIT_READER);
  const runs = [];
  let read;
  try {
    if ((await reader.waitLine((l) => l === 'READY', 30000)) === null) throw new Error(`git reader not ready: ${oneLine(reader.stderr)}`);
    for (let i = 0; i < GIT_TOGGLES; i++) {
      const branch = i % 2 === 0 ? 'b' : 'a';
      const t0 = performance.now();
      const co = git(repo, ['checkout', '-q', branch]);
      const ms = performance.now() - t0;
      const st = git(repo, ['status', '--porcelain']);
      runs.push({ branch, code: co.code, stderr: co.err.trim(), ms, statusCode: st.code, dirty: st.out.trim() });
      await sleep(50);
    }
    reader.send('STOP');
    read = await resultOf(reader, 30000);
  } finally {
    await reader.close();
  }
  const nonZero = runs.filter((r) => r.code !== 0).length;
  const stderrLines = runs.reduce((n, r) => n + (r.stderr ? r.stderr.split('\n').length : 0), 0);
  const dirty = runs.filter((r) => r.statusCode !== 0 || r.dirty).length;
  const ms = runs.map((r) => r.ms);
  const firstProblem = runs.find((r) => r.code !== 0 || r.stderr || r.statusCode !== 0 || r.dirty);
  record(
    scope,
    '8 host git checkout (container reads all files round-robin nonstop)',
    runs.length === GIT_TOGGLES && nonZero === 0 && stderrLines === 0 && dirty === 0,
    `${runs.length} checkouts of ${GIT_FILES} x ${SIZE / 1024}KB files: nonzero exits=${nonZero}, stderr lines=${stderrLines}, ` +
      `dirty status=${dirty}, checkout ${Math.min(...ms).toFixed(0)}-${Math.max(...ms).toFixed(0)}ms; ` +
      `container reads=${read.reads}, read errors: ${fmtErrors(read.errors)}` +
      `${firstProblem ? `; first problem: ${oneLine(JSON.stringify(firstProblem), 400)}` : ''}`,
  );
}

/** As runArgs mounts them (M7): the container cannot write the clone, and can write the outbox. */
function bindMounts(scope, cid, dirs) {
  const repo = docker(['exec', cid, 'sh', '-c', 'touch /repo/x']);
  const outbox = docker(['exec', cid, 'sh', '-c', 'touch /outbox/x']);
  const inClone = fs.existsSync(path.join(dirs.repo, 'x'));
  const inOutbox = fs.existsSync(path.join(dirs.outbox, 'x'));
  fs.rmSync(path.join(dirs.outbox, 'x'), { force: true });
  record(
    scope,
    '8 the clone is read-only and the outbox writable',
    repo.code !== 0 && /Read-only file system/.test(repo.err) && !inClone && outbox.code === 0 && inOutbox,
    `touch in /repo exit=${repo.code} ${oneLine(repo.err)}, on the host ${inClone}; touch in /outbox exit=${outbox.code}, on the host ${inOutbox}`,
  );
}

async function bindAtomic(scope, cid, dirs) {
  const dir = dirs.repo;
  // container -> outbox -> host -> clone -> container
  const writer = new ExecSession(cid, OUTBOX_WRITER);
  let c2h;
  try {
    c2h = await applyOutbox(writer, dirs);
  } finally {
    await writer.close();
  }
  const leftInOutbox = fs.readdirSync(dirs.outbox).length;
  // host -> container, first without a concurrent container reader to separate host-only failures
  const control = newRenameStats();
  const tc = performance.now();
  for (let i = 0; i < REPLACEMENTS; i++) await atomicReplace(dir, 'h2c.bin', makeContent(), control);
  info(
    scope,
    '8 host->container replacements with no container reader (control)',
    `${control.renames}/${REPLACEMENTS} in ${Math.round(performance.now() - tc)}ms; ${renameDetail(control)}`,
  );
  const engineLike = await hostReplaceWhileContainerReads(cid, dir, ENGINE_LIKE_READ_MS, ENGINE_LIKE_GAP_MS);
  const nonstop = await hostReplaceWhileContainerReads(cid, dir, 0);
  const h2c = nonstop.stats;
  const containerRead = nonstop.read;

  const renameOk = (s) => s.gaveUp === 0 && s.otherErrors.length === 0;
  const { sent, refused, unseen, torn, seenMs, ms } = c2h.container;
  record(
    scope,
    '8 container writes through the outbox (new entry, host replaces the file in the clone, container sees it in /repo)',
    sent === REPLACEMENTS && refused === 0 && unseen === 0 && torn === 0 && c2h.torn === 0 && renameOk(c2h.stats) && leftInOutbox === 0,
    `${sent}/${REPLACEMENTS} in ${ms}ms; entries torn on the host=${c2h.torn}, refused=${refused}, left=${leftInOutbox}; ` +
      `never seen in /repo=${unseen}, torn there=${torn}, seen after the host's answer ${latencySummary(seenMs).text}; ${renameDetail(c2h.stats)}; retry interval ${RETRY_MS}ms`,
  );
  record(
    scope,
    `8 rename failures host->container (container reads the same file every ${ENGINE_LIKE_READ_MS}ms, host waits ${ENGINE_LIKE_GAP_MS}ms between replacements)`,
    renameOk(engineLike.stats),
    `${engineLike.stats.renames}/${REPLACEMENTS} in ${engineLike.stats.ms}ms; ${renameDetail(engineLike.stats)}; ` +
      `container reads during replacement window=${engineLike.read.reads}, torn=${engineLike.read.torn}; retry interval ${RETRY_MS}ms`,
  );
  info(
    scope,
    '8 rename failures host->container WORST-CASE STRESS, container reads the same file nonstop (record only)',
    `${h2c.renames}/${REPLACEMENTS} in ${h2c.ms}ms; ${renameDetail(h2c)}; retry interval ${RETRY_MS}ms`,
  );
  record(
    scope,
    '8 atomic replace host->container',
    containerRead.torn === 0 && containerRead.reads > 0 && Object.keys(containerRead.errors).length === 0,
    `${h2c.renames}/${REPLACEMENTS} replacements in ${h2c.ms}ms; container reads=${containerRead.reads}, torn=${containerRead.torn}, distinct versions=${containerRead.versions}, read errors: ${fmtErrors(containerRead.errors)}`,
  );
}

async function bindProbe(scope, cid, dirs) {
  const hostH2c = path.join(dirs.repo, 'lat-h2c.txt');
  const hostC2h = path.join(dirs.outbox, 'lat-c2h.txt');
  fs.writeFileSync(hostH2c, 'init');
  const probe = new ExecSession(cid, PROBE);
  try {
    if ((await probe.waitLine((l) => l === 'READY', 30000)) === null) throw new Error(`probe not ready: ${oneLine(probe.stderr)}`);

    const ping = [];
    for (let i = 0; i < LATENCY_SAMPLES; i++) {
      const t = `p${i}`;
      const t0 = performance.now();
      probe.send(`PING ${t}`);
      ping.push((await probe.waitLine((l) => l === `PONG ${t}`, 5000)) === null ? null : performance.now() - t0);
    }

    const h2c = [];
    for (let i = 0; i < LATENCY_SAMPLES; i++) {
      const token = `h${i}-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(hostH2c, token);
      const t0 = performance.now();
      h2c.push((await probe.waitLine((l) => l === `SEEN ${token}`, 5000)) === null ? null : performance.now() - t0);
      await sleep(50);
    }

    const c2h = [];
    for (let i = 0; i < LATENCY_SAMPLES; i++) {
      const token = `c${i}-${crypto.randomBytes(4).toString('hex')}`;
      const t0 = performance.now();
      probe.send(`W ${token}`);
      let dt = null;
      while (performance.now() - t0 < 5000) {
        let cur;
        try {
          cur = fs.readFileSync(hostC2h, 'utf8');
        } catch {}
        if (cur === token) {
          dt = performance.now() - t0;
          break;
        }
        await sleep(1);
      }
      c2h.push(dt);
      await sleep(50);
    }

    const pingS = latencySummary(ping);
    const h2cS = latencySummary(h2c);
    const c2hS = latencySummary(c2h);
    info(scope, '8 exec stdio round trip (baseline, included in latencies below)', pingS.text);
    record(
      scope,
      '8 propagation latency host->container',
      h2c.every((s) => s !== null) && h2cS.max <= LATENCY_MAX_MS,
      `${h2cS.text} (host write -> container read, 2ms container polling, includes container->host stdout relay)`,
    );
    record(
      scope,
      '8 propagation latency container->host',
      c2h.every((s) => s !== null) && c2hS.max <= LATENCY_MAX_MS,
      `${c2hS.text} (command sent -> host read in the outbox, 1ms host polling, includes host->container stdin relay)`,
    );

    const rows = [];
    for (let i = 0; i < 3; i++) {
      const hn = `mtime-h-${i}.txt`;
      fs.writeFileSync(path.join(dirs.repo, hn), `host ${Date.now()}`);
      const cn = `mtime-c-${i}.txt`;
      probe.send(`M /outbox/${cn}`);
      if ((await probe.waitLine((l) => l === `MADE /outbox/${cn}`, 5000)) === null) throw new Error('mtime: container write timed out');
      for (const [writer, hostFile, name] of [['host', path.join(dirs.repo, hn), `/repo/${hn}`], ['container', path.join(dirs.outbox, cn), `/outbox/${cn}`]]) {
        const hostMs = fs.statSync(hostFile).mtimeMs;
        probe.send(`STAT ${name}`);
        const line = await probe.waitLine((l) => l.startsWith(`STAT ${name} `) || l.startsWith('CMDERR STAT'), 5000);
        const containerMs = line && line.startsWith('STAT ') ? Number(line.split(' ')[2]) : NaN;
        rows.push(`${writer}-written: host ${(hostMs % 1).toFixed(6)} / container ${(containerMs % 1).toFixed(6)}${hostMs === containerMs ? ' (same mtimeMs)' : ` (host ${hostMs} vs container ${containerMs})`}`);
      }
    }
    info(scope, '8 mtimeMs fractional part (record only)', rows.join('; '));
  } finally {
    await probe.close();
  }
}

async function bindWatch(scope, cid, dir) {
  const watcher = new ExecSession(cid, WATCHER);
  try {
    if ((await watcher.waitLine((l) => l === 'READY', 30000)) === null) throw new Error(`watcher not ready: ${oneLine(watcher.stderr)}`);
    await sleep(500);
    fs.writeFileSync(path.join(dir, 'watch-a.txt'), 'one');
    await sleep(300);
    fs.appendFileSync(path.join(dir, 'watch-a.txt'), ' two');
    await sleep(300);
    fs.mkdirSync(path.join(dir, 'watch-sub'));
    fs.writeFileSync(path.join(dir, 'watch-sub', 'b.txt'), 'b');
    await sleep(300);
    fs.renameSync(path.join(dir, 'watch-a.txt'), path.join(dir, 'watch-a2.txt'));
    await sleep(3000);
    watcher.send('STOP');
    const events = await resultOf(watcher, 10000);
    info(
      scope,
      "8 container fs.watch('/repo',{recursive:true}) on host writes (record only)",
      `${events.length} events for 5 host operations (create, append, mkdir+create in subdir, rename)${events.length ? `: ${events.slice(0, 12).join(', ')}` : ''}`,
    );
  } finally {
    await watcher.close();
  }
}

async function bindLocation(scope, dir) {
  console.log(`bind mount [${scope}] host folder: ${dir}`);
  if (dir.includes(',')) {
    throw new Error(`bind source ${dir} contains a comma, which docker --mount cannot take; use a TEMP / SBUILD_BIND_TEST_DIR path without commas`);
  }
  // The two binds of runArgs that carry file changes (M7): the clone read-only, the outbox writable, beside each other.
  const dirs = { repo: path.join(dir, 'clone'), outbox: path.join(dir, 'outbox') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d);
  const r = docker([
    'run', '-d', '--rm', '--ulimit', 'core=1', '--label', TEST_LABEL,
    '--mount', `type=bind,source=${dirs.repo},target=/repo,readonly`, '--mount', `type=bind,source=${dirs.outbox},target=/outbox`,
    BIND_IMAGE, 'sleep', 'infinity',
  ]);
  if (r.code !== 0) throw new Error(`docker run ${BIND_IMAGE} failed: ${oneLine(r.err)}`);
  const cid = r.out;
  try {
    bindMounts(scope, cid, dirs);
    await bindAtomic(scope, cid, dirs);
    await bindGitCheckout(scope, cid, dirs.repo);
    await bindProbe(scope, cid, dirs);
    await bindWatch(scope, cid, dirs.repo);
  } finally {
    removeContainer(cid);
  }
}

function removeDirAbs(dir) {
  if (!path.isAbsolute(dir)) throw new Error(`refusing to delete non-absolute path ${dir}`);
  // git writes read-only object files, which Windows refuses to delete.
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o666);
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const activeBindDirs = new Set();
let createdBindBase = null;

function removeBindDir(dir) {
  try {
    removeDirAbs(dir);
    activeBindDirs.delete(dir);
  } catch (e) {
    console.log(`WARN  could not delete ${dir}: ${e.message}`);
  }
}

function removeCreatedBindBase() {
  if (!createdBindBase) return;
  try {
    fs.rmdirSync(createdBindBase);
    createdBindBase = null;
  } catch (e) {
    console.log(`WARN  could not delete ${createdBindBase}: ${e.message}`);
  }
}

async function testBindMount() {
  const sameDriveBase = process.env.SBUILD_BIND_TEST_DIR
    ? path.resolve(process.env.SBUILD_BIND_TEST_DIR)
    : path.resolve(REPO_ROOT, '..', 'sbuild-bind-test');
  const locations = [
    { scope: 'bind:temp', make: () => fs.mkdtempSync(path.join(os.tmpdir(), 'sbuild-bind-test-')) },
    {
      scope: 'bind:repo-drive',
      make: () => {
        if (!fs.existsSync(sameDriveBase)) {
          fs.mkdirSync(sameDriveBase, { recursive: true });
          createdBindBase = sameDriveBase;
        }
        return fs.mkdtempSync(path.join(sameDriveBase, 'run-'));
      },
    },
  ];
  for (const loc of locations) {
    let dir;
    try {
      dir = path.resolve(loc.make());
      activeBindDirs.add(dir);
      await bindLocation(loc.scope, dir);
    } catch (e) {
      record(loc.scope, '8 bind mount', false, `error: ${oneLine(e.message, 600)}`);
    } finally {
      if (dir) removeBindDir(dir);
    }
  }
  removeCreatedBindBase();
}

// ---------------------------------------------------------------------------

function cleanupContainers() {
  const r = docker(['ps', '-aq', '--filter', `label=${TEST_LABEL}`]);
  const ids = r.out.split(/\s+/).filter(Boolean);
  if (ids.length) docker(['rm', '-f', ...ids]);
}

process.on('SIGINT', () => {
  cleanupContainers();
  removeTargetImages();
  fs.rmSync(SECCOMP_PROFILE, { force: true });
  for (const dir of [...activeBindDirs]) removeBindDir(dir);
  removeCreatedBindBase();
  process.exit(130);
});

try {
  fs.writeFileSync(SECCOMP_PROFILE, sbuildSeccompJson());
  const built = {};
  for (const lang of SCOPE.langs) built[lang] = SCOPE.built ? { ok: true } : buildImage(lang);
  for (const lang of SCOPE.langs) await testImage(lang, built[lang]);
  if (SCOPE.bindMount) await testBindMount();
  if (SCOPE.targets) await testTargets();
} catch (e) {
  record('harness', 'run', false, oneLine(e.stack ?? e.message, 1000));
} finally {
  cleanupContainers();
  removeTargetImages();
  fs.rmSync(SECCOMP_PROFILE, { force: true });
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length} PASS, ${failed.length} FAIL`);
for (const f of failed) console.log(`  FAIL [${f.scope}] ${f.item}`);
process.exitCode = failed.length ? 1 : 0;
