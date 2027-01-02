#!/usr/bin/env node
// M15 measurement on an arm64 kernel (design docs/superpowers/specs/2026-12-26-m15-linux-arm64-design.md 7, E5–E9):
// the dev container's contract, the targets' overlay, the CLI on real Docker, the debuggers under the product's seccomp
// profile, and the tracer. The same file runs in the emulated machine (arm64vm.mjs) and on GitHub's arm64 runner
// (.github/workflows/arm64-e2e.yml).
//
//   node scripts/e2e/m15.mjs run [--built] <case…>     a case or a group: E5 E5-go … E5-bind E6 E7 E8 E8-rust … E9
//
// --built takes the images sbuild-dev-<language>:test as they are (arm64vm.mjs loads them). Without it E5 builds them;
// E8 and E9 use what an E5 left, so name that E5 before them. E7 needs the CLI and the guard built.
// It tags images sbuild-dev-<language>:test, as `pnpm images:test` does: run it on a machine you can throw away.
// Exits 0 when all passed, 1 when something failed, 3 when nothing failed but something was not measured, 2 when it
// cannot measure here.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, release, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LANGS } from '../lib/languages.mjs';
import { sbuildSeccompJson } from '../lib/seccomp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LABEL = ['--label', 'project=SchrodingerBuild'];
/** An emulated machine needs minutes for what takes seconds. Only a bound on a hang, never part of a verdict. */
const DEBUG_TIMEOUT_MS = 15 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const image = (lang) => `sbuild-dev-${lang}:test`;

// ---- the parts m15.test.mjs checks ----------------------------------------------------------------

/** E8: `answer` is set on the line before `line`. `wrongLine` is outside the file: the control must not stop. */
export const PROGRAMS = {
  go: {
    file: 'main.go',
    source: 'package main\n\nimport "fmt"\n\nfunc main() {\n\tanswer := 6 * 7\n\tfmt.Println(answer)\n}\n',
    line: 7,
    wrongLine: 99,
    build: "go build -gcflags='all=-N -l' -o main main.go",
    // dlv speaks the protocol on a port only, and serves one client.
    adapter: 'dlv dap --listen=127.0.0.1:4711 > /tmp/dlv.log 2>&1 & until grep -q listening /tmp/dlv.log; do sleep 0.2; done; exec 3<>/dev/tcp/127.0.0.1/4711; cat <&3 & cat >&3',
    launch: { mode: 'exec' },
  },
  rust: {
    file: 'main.rs',
    source: 'fn main() {\n    let answer = 6 * 7;\n    println!("{}", answer);\n}\n',
    line: 3,
    wrongLine: 99,
    build: 'rustc -g -o main main.rs',
    adapter: 'exec lldb-dap',
    // The product's Machine settings for lldb-dap (docs/extension.md): the profile keeps lldb from turning ASLR off.
    launch: { disableASLR: false, initCommands: ['settings set target.disable-aslr false'] },
  },
  cpp: {
    file: 'main.cpp',
    source: '#include <cstdio>\nint main() {\n  int answer = 6 * 7;\n  std::printf("%d\\n", answer);\n  return 0;\n}\n',
    line: 4,
    wrongLine: 99,
    build: 'clang++ -g -O0 -o main main.cpp',
    adapter: 'exec lldb-dap',
    launch: { disableASLR: false, initCommands: ['settings set target.disable-aslr false'] },
  },
};

export const CASES = [...LANGS.map((lang) => `E5-${lang}`), 'E5-bind', 'E6', 'E7', ...Object.keys(PROGRAMS).map((lang) => `E8-${lang}`), 'E9'];

/** The cases of a command line, in the order of CASES. Throws on a name it does not know. */
export function casesOf(args) {
  const names = args.filter((arg) => arg !== '--built');
  const wanted = names.map((name) => CASES.filter((id) => id === name || id.startsWith(`${name}-`)));
  if (names.length === 0 || wanted.some((ids) => ids.length === 0)) throw new TypeError(`cases: ${CASES.join(' ')}, or a group such as E5`);
  return { built: names.length < args.length, cases: CASES.filter((id) => wanted.flat().includes(id)) };
}

export function resultLine(id, state, why) {
  if (!['PASS', 'FAIL', 'SKIP'].includes(state)) throw new TypeError('invalid state');
  return `${id}: ${state} ${why.replace(/\s+/g, ' ').trim()}`;
}

/** 1: something failed. 3: nothing failed, but not everything was measured. */
export const exitCodeOf = (states) => (states.includes('FAIL') ? 1 : states.includes('SKIP') ? 3 : 0);

export const isArm64Linux = (platform, arch) => platform === 'linux' && arch === 'arm64';

/** The count images/test-images.mjs ends with. */
export const summaryOf = (output) => output.match(/^\d+ PASS, \d+ FAIL$/gm)?.at(-1) ?? 'no count';

/** E7: the guards among the mounted files of every container seen. */
export function guardVerdict(mounted) {
  const guards = [...new Set(mounted.map((path) => basename(path)).filter((name) => name.startsWith('sbuild-guard-')))].sort();
  return { ok: guards.join() === 'sbuild-guard-linux-arm64', text: `guards: ${guards.join(', ') || 'none seen'}` };
}

/**
 * Runs the program of `launch` in a debug adapter that speaks on the child's stdin and stdout: whether it stopped at
 * the breakpoint on `line`, and the value of `answer` there. Throws when the session itself fails.
 */
export async function debugAnswer(child, { launch, source, line, timeoutMs }) {
  const got = [];
  const waiting = new Set();
  const wake = () => {
    for (const go of [...waiting]) go();
    waiting.clear();
  };
  let over;
  const end = (why) => {
    over ??= why;
    wake();
  };
  let buf = Buffer.alloc(0);
  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const head = buf.indexOf('\r\n\r\n');
      if (head < 0) break;
      const size = Number(/content-length: *(\d+)/i.exec(buf.subarray(0, head).toString('latin1'))?.[1]);
      if (!Number.isInteger(size)) return end('the adapter broke the protocol');
      if (buf.length < head + 4 + size) break;
      got.push(JSON.parse(buf.subarray(head + 4, head + 4 + size).toString('utf8')));
      buf = buf.subarray(head + 4 + size);
    }
    wake();
  });
  child.on('error', (err) => end(`the adapter did not start: ${err.code}`));
  child.on('close', (code) => end(`the adapter ended with ${code}`));
  child.stdin.on('error', () => {});
  const timer = setTimeout(() => end(`no answer in ${timeoutMs / 1000}s`), timeoutMs);

  /** The first message that fits, also one that came before. */
  const until = async (fits) => {
    for (;;) {
      const found = got.find(fits);
      if (found !== undefined) return found;
      if (over !== undefined) throw new Error(over);
      await new Promise((r) => waiting.add(r));
    }
  };
  let seq = 0;
  const ask = (command, args) => {
    const body = Buffer.from(JSON.stringify({ seq: ++seq, type: 'request', command, arguments: args }), 'utf8');
    child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    child.stdin.write(body);
    const mine = seq;
    return async () => {
      const r = await until((m) => m.type === 'response' && m.request_seq === mine);
      if (!r.success) throw new Error(`${command}: ${r.message ?? r.body?.error?.format ?? 'failed'}`);
      return r.body ?? {};
    };
  };
  const event = (...names) => until((m) => m.type === 'event' && names.includes(m.event));

  try {
    await ask('initialize', { adapterID: 'sbuild', linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path' })();
    const launched = ask('launch', launch);
    // lldb-dap answers the launch only after configurationDone, but a refused launch never gets that far.
    await Promise.race([event('initialized'), launched().then(() => event('initialized'))]);
    await ask('setBreakpoints', { source: { path: source }, breakpoints: [{ line }] })();
    await ask('configurationDone', {})();
    await launched();
    const first = await event('stopped', 'terminated', 'exited');
    if (first.event !== 'stopped') return { stopped: false };
    if (first.body.reason !== 'breakpoint') throw new Error(`stopped: ${first.body.reason}`);
    const { stackFrames } = await ask('stackTrace', { threadId: first.body.threadId, startFrame: 0, levels: 1 })();
    // The adapter may move a breakpoint; `answer` could hold its value there too.
    if (stackFrames[0].line !== line) throw new Error(`stopped on line ${stackFrames[0].line}, not ${line}`);
    const { scopes } = await ask('scopes', { frameId: stackFrames[0].id })();
    for (const scope of scopes.filter((s) => !s.expensive)) {
      const { variables } = await ask('variables', { variablesReference: scope.variablesReference })();
      const answer = variables.find((v) => v.name === 'answer');
      if (answer !== undefined) return { stopped: true, answer: answer.value };
    }
    return { stopped: true };
  } finally {
    clearTimeout(timer);
    child.stdin.end();
  }
}

// ---- the measurement ------------------------------------------------------------------------------

function docker(args, input) {
  const r = spawnSync('docker', args, { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

/** Runs a node script of the repository and shows its output as it comes. */
function node(args, { cwd = ROOT, env = {} } = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
      out += chunk;
    });
    child.on('close', (code) => done({ code, out }));
  });
}

async function imageTest(args) {
  const r = await node([join(ROOT, 'images', 'test-images.mjs'), ...args]);
  return [r.code === 0 ? 'PASS' : 'FAIL', `exit ${r.code}, ${summaryOf(r.out)}`];
}

/** E7: the CLI's Docker tests, and the guard every container got meanwhile. */
async function cliTest() {
  const cli = join(ROOT, 'packages', 'cli');
  const mounted = [];
  let running = true;
  const watch = (async () => {
    while (running) {
      const ids = docker(['ps', '-q']).out.split('\n').filter(Boolean);
      if (ids.length > 0) mounted.push(...docker(['inspect', '--format', '{{range .Mounts}}{{println .Source}}{{end}}', ...ids]).out.split('\n').filter(Boolean));
      await sleep(200);
    }
  })();
  const r = await node([join(cli, 'node_modules', 'vitest', 'vitest.mjs'), 'run', 'test/docker.integration.test.ts'], { cwd: cli, env: { SBUILD_DOCKER_TESTS: '1' } });
  running = false;
  await watch;
  const guard = guardVerdict(mounted);
  const count = r.out.replace(/\x1b\[[0-9;]*m/g, '').match(/^\s*Tests\s+(.*)$/m)?.[1] ?? 'no count';
  return [r.code === 0 && guard.ok ? 'PASS' : 'FAIL', `exit ${r.code}, ${count}; ${guard.text}`];
}

const runFlags = () => JSON.parse(readFileSync(join(ROOT, 'packages', 'ext-ui', 'src', 'run-flags.json'), 'utf8'));

/** A container with the product's run arguments that waits for `docker exec`. No watch: nobody touches its alive file here. */
function startContainer(name, lang, profile) {
  docker(['rm', '-f', name]);
  const seccomp = profile === undefined ? [] : ['--security-opt', `seccomp=${profile}`];
  const r = docker(['run', '-d', ...runFlags(), ...seccomp, '--name', name, ...LABEL, '--user', '0:0', '--entrypoint', '/usr/bin/tini', image(lang), '--', 'sleep', '7200']);
  if (r.code !== 0) throw new Error(`docker run exited ${r.code}`);
}

async function debugTest(lang, profile) {
  const p = PROGRAMS[lang];
  const name = `sbuild-e2e-m15-e8-${lang}`;
  const folder = '/workspace/p';
  startContainer(name, lang, profile);
  try {
    const built = docker(['exec', '-i', name, 'bash', '-lc', `mkdir -p ${folder} && cd ${folder} && cat > ${p.file} && ${p.build}`], p.source);
    if (built.code !== 0) return ['FAIL', `the build exited ${built.code}: ${built.err.slice(-200)}`];
    const at = async (line) => {
      const child = spawn('docker', ['exec', '-i', name, 'bash', '-lc', p.adapter], { stdio: ['pipe', 'pipe', 'ignore'] });
      try {
        return await debugAnswer(child, { launch: { program: `${folder}/main`, cwd: folder, ...p.launch }, source: `${folder}/${p.file}`, line, timeoutMs: DEBUG_TIMEOUT_MS });
      } finally {
        child.kill();
      }
    };
    const right = await at(p.line);
    // The port and the log of the first session.
    docker(['exec', name, 'sh', '-c', 'pkill -x dlv; rm -f /tmp/dlv.log']);
    const wrong = await at(p.wrongLine);
    const ok = right.stopped && right.answer === '42' && !wrong.stopped;
    return [ok ? 'PASS' : 'FAIL', `line ${p.line}: stopped ${right.stopped}, answer ${right.answer}; control line ${p.wrongLine}: stopped ${wrong.stopped}`];
  } finally {
    docker(['rm', '-f', name]);
  }
}

/** E9 has no verdict: PASS says that all eight changes were measured. */
function tracerTest(profile) {
  const script = readFileSync(join(ROOT, 'scripts', 'e2e', 'm15', 'tracer.py'), 'utf8');
  const name = 'sbuild-e2e-m15-e9';
  let measured = 0;
  for (const [which, file] of [["the product's profile", profile], ["Docker's default profile", undefined]]) {
    startContainer(name, 'python', file);
    try {
      const r = docker(['exec', '-i', name, 'python3', '-'], script);
      for (const line of r.out.split('\n')) console.log(`      ${which}: ${line}`);
      if (r.code !== 0) console.log(`      ${which}: exit ${r.code} ${r.err.slice(-200)}`);
      measured += r.out.match(/^setrlimit \d -> \d: returned .* rewrites 1$/gm)?.length ?? 0;
    } finally {
      docker(['rm', '-f', name]);
    }
  }
  return [measured === 8 ? 'PASS' : 'FAIL', `${measured} of 8 changes measured on kernel ${release()}, no verdict`];
}

/** Where this runs: an emulated machine must say so in every log. */
function machine() {
  let virt;
  try {
    virt = execFileSync('systemd-detect-virt', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (err) {
    virt = String(err.stdout ?? '').trim() || 'unknown';
  }
  const emulated = virt === 'qemu' ? 'EMULATED (software)' : 'not software emulation';
  const version = docker(['version', '--format', '{{.Server.Version}} {{.Server.Arch}}']).out;
  return `kernel ${release()}, docker ${version}, ${cpus().length} CPUs (${cpus()[0]?.model}), virtualization ${virt}: ${emulated}`;
}

async function main(argv) {
  const usage = 'usage: m15.mjs run [--built] <case…>';
  if (argv[0] !== 'run') throw new TypeError(usage);
  const { built, cases } = casesOf(argv.slice(1));
  if (!isArm64Linux(process.platform, process.arch)) {
    console.error(`m15: this measures on arm64 Linux only (here: ${process.platform} ${process.arch})`);
    return 2;
  }
  console.log(`m15: ${machine()}`);
  const profile = join(tmpdir(), `sbuild-m15-seccomp-${process.pid}.json`);
  writeFileSync(profile, sbuildSeccompJson());
  const lines = [];
  const states = [];
  try {
    for (const id of cases) {
      const [group, lang] = id.split('-');
      const needs = { E8: lang, E9: 'python' }[group] ?? (built && group === 'E5' && lang !== 'bind' ? lang : undefined);
      const t0 = Date.now();
      let result;
      try {
        if (needs !== undefined && docker(['image', 'inspect', '--format', '{{.Architecture}}', image(needs)]).out !== 'arm64') {
          result = built ? ['SKIP', `no arm64 image of ${needs} was loaded`] : ['FAIL', `no arm64 image of ${needs}: run E5-${needs} first`];
        } else if (id === 'E5-bind') result = await imageTest(['--bind-mount']);
        else if (group === 'E5') result = await imageTest(['--lang', lang, ...(built ? ['--built'] : [])]);
        else if (group === 'E6') result = await imageTest(['--target']);
        else if (group === 'E7') result = await cliTest();
        else if (group === 'E8') result = await debugTest(lang, profile);
        else result = tracerTest(profile);
      } catch (err) {
        result = ['FAIL', `error: ${err.message}`];
      }
      const line = resultLine(id, result[0], `${result[1]} (${Math.round((Date.now() - t0) / 1000)}s)`);
      lines.push(line);
      states.push(result[0]);
      console.log(line);
    }
  } finally {
    rmSync(profile, { force: true });
  }
  console.log(`\nm15: ${machine()}\n${lines.join('\n')}`);
  return exitCodeOf(states);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    console.error(`m15: ${err instanceof TypeError ? err.message : err.stack}`);
    process.exitCode = 2;
  }
}
