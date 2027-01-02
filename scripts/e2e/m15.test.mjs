// M15 Task 4: the parts of the arm64 harness that do not need an arm64 machine. The debug adapter here is a small node
// program that speaks the protocol.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LANGS } from '../lib/languages.mjs';
import { CASES, PROGRAMS, casesOf, debugAnswer, exitCodeOf, guardVerdict, isArm64Linux, resultLine, summaryOf } from './m15.mjs';

const HARNESS = join(dirname(fileURLToPath(import.meta.url)), 'm15.mjs');

test('the cases are E5 for every language and the bind mount, E6, E7, E8 for the three debuggers, and E9', () => {
  assert.deepEqual(CASES, [...LANGS.map((lang) => `E5-${lang}`), 'E5-bind', 'E6', 'E7', 'E8-go', 'E8-rust', 'E8-cpp', 'E9']);
});

test('a group name means all of its cases, in the order of the list and once', () => {
  assert.deepEqual(casesOf(['E5']), { built: false, cases: CASES.filter((id) => id.startsWith('E5-')) });
  assert.deepEqual(casesOf(['E9', 'E8-rust', 'E8']), { built: false, cases: ['E8-go', 'E8-rust', 'E8-cpp', 'E9'] });
  assert.deepEqual(casesOf(['--built', 'E5-python']), { built: true, cases: ['E5-python'] });
});

test('an unknown case stops the run before anything is measured', () => {
  for (const args of [[], ['--built'], ['E5-perl'], ['E1'], ['E5', 'x'], ['--loaded', 'E5']]) assert.throws(() => casesOf(args), TypeError, args.join(' '));
});

test('a result is one line: the case, the state, the reason', () => {
  assert.equal(resultLine('E5-go', 'PASS', '14 PASS, 0 FAIL'), 'E5-go: PASS 14 PASS, 0 FAIL');
  assert.equal(resultLine('E6', 'FAIL', 'two\nlines  here'), 'E6: FAIL two lines here');
  assert.throws(() => resultLine('E6', 'OK', ''), TypeError);
});

test('a run succeeds only when every case passed: one that was not measured is no success', () => {
  assert.equal(exitCodeOf(['PASS', 'PASS']), 0);
  assert.equal(exitCodeOf(['PASS', 'SKIP']), 3);
  assert.equal(exitCodeOf(['SKIP', 'FAIL', 'PASS']), 1);
});

test('only arm64 Linux is measured', () => {
  assert.equal(isArm64Linux('linux', 'arm64'), true);
  for (const [platform, arch] of [['linux', 'x64'], ['win32', 'arm64'], ['darwin', 'arm64']]) assert.equal(isArm64Linux(platform, arch), false);
});

test('on another machine the harness exits 2 and says why', { skip: isArm64Linux(process.platform, process.arch) ? 'this is an arm64 Linux machine' : false }, () => {
  const r = spawnSync(process.execPath, [HARNESS, 'run', 'E9'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /arm64 Linux/);
});

test("the image test's last count is the reason of E5 and E6", () => {
  assert.equal(summaryOf('PASS  [go] 1 labels - x\n\n13 PASS, 1 FAIL\n  FAIL [go] 5 watch stops\n'), '13 PASS, 1 FAIL');
  assert.equal(summaryOf('killed\n'), 'no count');
});

test('E7 passes only with the arm64 guard in the containers, and no other', () => {
  const arm = '/repo/packages/cli/dist/guard/sbuild-guard-linux-arm64';
  assert.deepEqual(guardVerdict([arm, '/tmp/x', arm]), { ok: true, text: 'guards: sbuild-guard-linux-arm64' });
  assert.equal(guardVerdict([arm, '/repo/packages/cli/dist/guard/sbuild-guard-linux-amd64']).ok, false);
  assert.deepEqual(guardVerdict(['/tmp/x']), { ok: false, text: 'guards: none seen' });
});

test('each program sets answer on the line before the breakpoint, and the control line is outside the file', () => {
  for (const [lang, p] of Object.entries(PROGRAMS)) {
    const lines = p.source.split('\n');
    assert.match(lines[p.line - 2], /answer\b.*6 \* 7/, lang);
    assert.match(lines[p.line - 1], /answer/, lang);
    assert.ok(p.wrongLine > lines.length, lang);
  }
});

// ---- the debug session against an adapter that behaves as told -----------------------------------

const ADAPTER = `
const how = JSON.parse(process.argv[1]);
let buf = Buffer.alloc(0), seq = 0, line, launch;
const send = (m) => { const b = Buffer.from(JSON.stringify({ seq: ++seq, ...m })); process.stdout.write('Content-Length: ' + b.length + '\\r\\n\\r\\n'); process.stdout.write(b); };
const answer = (r, body, success = true) => send({ type: 'response', request_seq: r.seq, command: r.command, success, message: success ? undefined : 'refused', body });
const event = (event, body = {}) => send({ type: 'event', event, body });
const on = {
  initialize: (r) => { answer(r, {}); if (how.early) event('initialized'); },
  launch: (r) => { if (how.launchFails) return answer(r, undefined, false); if (how.late) launch = r; else answer(r); if (!how.early) event('initialized'); },
  setBreakpoints: (r) => { line = r.arguments.breakpoints[0].line; answer(r, { breakpoints: [{ verified: line === 3 }] }); },
  configurationDone: (r) => {
    answer(r);
    if (launch) answer(launch);
    if (how.dies) process.exit(7);
    event('output', { output: '\\u00e9'.repeat(3000) });
    if (line === 3) event('stopped', { reason: how.reason ?? 'breakpoint', threadId: 9 }); else { event('exited', { exitCode: 0 }); event('terminated'); }
  },
  stackTrace: (r) => answer(r, { stackFrames: [{ id: 5, name: 'main', line: how.at ?? 3 }] }),
  scopes: (r) => answer(r, { scopes: [{ name: 'Locals', variablesReference: 1 }, { name: 'Registers', variablesReference: 2, expensive: true }] }),
  variables: (r) => answer(r, { variables: r.arguments.variablesReference === 1 ? [{ name: 'other', value: '1' }, { name: 'answer', value: how.value ?? '42' }] : [] }),
  disconnect: (r) => { answer(r); process.exit(0); },
};
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf('\\r\\n\\r\\n'); if (end < 0) return;
    const size = Number(/Content-Length: (\\d+)/.exec(buf.subarray(0, end))[1]); if (buf.length < end + 4 + size) return;
    const m = JSON.parse(buf.subarray(end + 4, end + 4 + size)); buf = buf.subarray(end + 4 + size); on[m.command](m);
  }
});
`;
const session = async (how, line = 3, timeoutMs = 10_000) => {
  const child = spawn(process.execPath, ['-e', ADAPTER, JSON.stringify(how)], { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    return await debugAnswer(child, { launch: { program: '/p/main' }, source: '/p/main.rs', line, timeoutMs });
  } finally {
    child.kill();
  }
};

test('the session stops at the breakpoint and reads answer, whenever the adapter says it is initialized', async () => {
  assert.deepEqual(await session({}), { stopped: true, answer: '42' });
  assert.deepEqual(await session({ early: true }), { stopped: true, answer: '42' });
  // lldb-dap answers the launch only after configurationDone.
  assert.deepEqual(await session({ late: true }), { stopped: true, answer: '42' });
});

test('a stop on another line than the one asked for is no answer', async () => {
  await assert.rejects(session({ at: 4 }), /stopped on line 4, not 3/);
});

test('a wrong line does not stop, which is how the control tells a working breakpoint from a stop of any kind', async () => {
  assert.deepEqual(await session({}, 99), { stopped: false });
});

test('a stop for another reason is no breakpoint', async () => {
  await assert.rejects(session({ reason: 'exception' }), /stopped: exception/);
});

test('another value comes back as it is', async () => {
  assert.deepEqual(await session({ value: '0' }), { stopped: true, answer: '0' });
});

test('a refused launch, an adapter that ends and one that says nothing are errors, not results', async () => {
  await assert.rejects(session({ launchFails: true }), /launch: refused/);
  await assert.rejects(session({ dies: true }), /adapter ended/);
  const silent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    await assert.rejects(debugAnswer(silent, { launch: {}, source: '/p', line: 3, timeoutMs: 300 }), /no answer/);
  } finally {
    silent.kill();
  }
});

test('the tracer of E9 measures the four changes the design names', () => {
  const script = readFileSync(join(dirname(HARNESS), 'm15', 'tracer.py'), 'utf8');
  assert.match(script, /CHANGES = \(\(7, 7\), \(4, 4\), \(7, 4\), \(4, 7\)\)/);
});
