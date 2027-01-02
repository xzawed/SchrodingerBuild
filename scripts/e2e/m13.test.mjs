// The pure parts of the M13 harness: node --test scripts/e2e/m13.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CANARY,
  E5_CASES,
  E9_ROOTS,
  FIXTURE,
  GOOD_DOCKERFILES,
  OVERLAY_OWN_PATHS,
  QUEUES,
  SCAN_EXCLUDED,
  SCENARIOS,
  appYaml,
  containerFacts,
  LOOK_MS,
  TOOL_NOTICE_PREFIX,
  withoutToolNotices,
  writesYaml,
  SLOW_RUN,
  harnessScanVerdict,
  lookMs,
  e12Timely,
  toolChecksBeforeEnd,
  ENV_BUILD_LIMIT_MS,
  START_LIMIT_MS,
  logSummary,
  queueOver,
  queueTemplates,
  refreshesLiveness,
  resultLine,
} from './m13.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DESIGN = join(ROOT, 'docs', 'superpowers', 'specs', '2026-12-18-m13-target-dev-container-design.md');
const lf = (text) => text.replaceAll('\r\n', '\n');

function fixtureFiles(dir = FIXTURE) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? fixtureFiles(join(dir, e.name)) : [relative(FIXTURE, join(dir, e.name)).replaceAll('\\', '/')]));
}
const dockerfiles = () => fixtureFiles().filter((f) => f.endsWith('.Dockerfile'));
const froms = (rel) => [...lf(readFileSync(join(FIXTURE, rel), 'utf8')).matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);

test('fixtures carry a canary and only glibc bases for the good targets', () => {
  assert.ok(dockerfiles().length >= 15);
  for (const rel of dockerfiles()) {
    assert.ok(readFileSync(join(FIXTURE, rel), 'utf8').includes(CANARY), rel);
    // Pinned by digest, or nothing at all (the no-shell case).
    for (const from of froms(rel)) assert.match(from, /^(scratch|[a-z0-9.-]+:[\w.-]+@sha256:[0-9a-f]{64})$/, rel);
  }
  for (const rel of GOOD_DOCKERFILES) {
    assert.ok(froms(rel).length > 0, rel);
    for (const from of froms(rel)) assert.match(from, /^debian:[\w.-]+-slim@sha256:/, rel);
  }
  // Only the Dockerfiles: the canary must not be in a source file, a queue or the fixture's schrodinger.yml.
  for (const rel of fixtureFiles().filter((f) => !f.endsWith('.Dockerfile'))) assert.ok(!readFileSync(join(FIXTURE, rel), 'utf8').includes(CANARY), rel);
  for (const [file, q] of Object.entries(queueTemplates())) assert.ok(!JSON.stringify(q).includes(CANARY), file);
  // The musl case is musl, and the one-byte change is one byte.
  assert.match(froms('variants/alpine.Dockerfile')[0], /^alpine:/);
  const a = readFileSync(join(FIXTURE, 'build.Dockerfile'));
  const b = readFileSync(join(FIXTURE, 'variants/build-b.Dockerfile'));
  assert.equal(b.length, a.length);
  const changed = [...a.keys()].filter((i) => a[i] !== b[i]);
  assert.equal(changed.length, 1);
  // Not in a comment: a comment changes the image ID only where the store keeps the build's provenance (Grok).
  const line = a.toString('utf8', a.lastIndexOf(0x0a, changed[0]) + 1, a.indexOf(0x0a, changed[0]));
  assert.match(line, /^RUN /);
  // E1's clangd check runs pgrep in the app image: procps is named, not left to other packages' dependencies.
  assert.match(a.toString('utf8'), /--no-install-recommends [^\n]*\bprocps\b/);
});

test('scenario names match E1–E13', () => {
  const design = readFileSync(DESIGN, 'utf8');
  const section = design.slice(design.indexOf('### 7.2 실측'), design.indexOf('\n## ', design.indexOf('### 7.2 실측')));
  const rows = [...section.matchAll(/^\| (E\d+) \|/gm)].map((m) => m[1]);
  const byNumber = (x, y) => Number(x.slice(1)) - Number(y.slice(1));
  assert.deepEqual([...rows].sort(byNumber), Array.from({ length: 13 }, (_, i) => `E${i + 1}`));
  assert.deepEqual(Object.keys(SCENARIOS), ['import', ...Array.from({ length: 13 }, (_, i) => `E${i + 1}`)]);
  // Every queue a scenario runs is made here, and every queue made here is run.
  const made = Object.keys(queueTemplates());
  const used = new Set(Object.values(SCENARIOS).flatMap((s) => s.queues));
  assert.deepEqual([...used].sort(), [...made].sort());
});

test('the committed queues and the fixture schrodinger.yml are what m13.mjs makes', () => {
  const made = queueTemplates();
  const files = readdirSync(QUEUES).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(files, Object.keys(made).sort());
  for (const f of files) assert.equal(lf(readFileSync(join(QUEUES, f), 'utf8')), `${JSON.stringify(made[f], null, 2)}\n`, f);
  assert.equal(lf(readFileSync(join(FIXTURE, 'schrodinger.yml'), 'utf8')), appYaml());
});

test('the plaintext scan excludes only the accepted stores', () => {
  assert.deepEqual(SCAN_EXCLUDED, ['env-image', 'buildkit-history']);
  const labels = E9_ROOTS.map((r) => r.label);
  // Design 7.2 E9: the profiles and harness folder, both SchrodingerBuild folders, the clone, the new volumes, the overlay.
  for (const want of ['e2e-folder', 'temp-sbuild', 'localappdata-sbuild', 'clone', 'volume-ext', 'volume-bin', 'volume-devcache-pip', 'overlay-own']) {
    assert.ok(labels.includes(want), want);
  }
  assert.equal(new Set(labels).size, labels.length);
  for (const r of E9_ROOTS) assert.doesNotMatch(JSON.stringify(r), /sbuild-env-|buildx|buildkit|history/i, r.label);
  // The harness canaries are scanned over the same roots, the overlay aside (the queue cannot reach an image).
  const scan = queueTemplates()['queue-13-e9-scan.json'].steps[0];
  assert.deepEqual(
    scan.targets.map((t) => t.label),
    labels.filter((l) => l !== 'overlay-own'),
  );
  // The overlay's own content is exactly what images/dev-target/Dockerfile copies in or makes.
  const overlay = lf(readFileSync(join(ROOT, 'images', 'dev-target', 'Dockerfile'), 'utf8'));
  const copies = overlay.split('\n').filter((l) => l.startsWith('COPY ') || l.startsWith('WORKDIR '));
  assert.deepEqual(copies, [
    'COPY --from=sbuild-tini /usr/bin/tini-static /usr/bin/tini',
    'COPY --from=sbuild-tini /out/ /',
    'COPY --chmod=0755 common/sbuild-watch /usr/local/bin/sbuild-watch',
    'COPY dev-target/sbuild-path.sh /etc/profile.d/sbuild-path.sh',
    'WORKDIR /workspace',
  ]);
  assert.match(overlay, /mkdir -p \/out\/run\/sbuild \/out\/repo \/out\/workspace/);
  assert.deepEqual(OVERLAY_OWN_PATHS, ['/usr/bin/tini', '/run/sbuild', '/repo', '/workspace', '/usr/local/bin/sbuild-watch', '/etc/profile.d/sbuild-path.sh']);
});

test('the E13 steps never refresh liveness', () => {
  const steps = queueTemplates()['queue-12-e13.json'].steps;
  assert.deepEqual(steps.filter(refreshesLiveness), []);
  // After the mark the queue only waits: the driver's trigger and its timing happen then.
  const at = steps.findIndex((s) => s.step === 'mark' && s.label === 'e13-ready');
  assert.ok(at > 0);
  assert.deepEqual(
    steps.slice(at + 1).map((s) => s.step),
    ['wait'],
  );
  assert.ok(refreshesLiveness({ step: 'probe' }));
  assert.ok(refreshesLiveness({ step: 'waitFor', condition: { kind: 'wsEngineRunning' } }));
  assert.ok(!refreshesLiveness({ step: 'waitFor', condition: { kind: 'command', id: 'sbuild.ws.ping' } }));
});

test('E5 is design 7.2 E5 case by case, each with its stop, and the last is dismissed', () => {
  assert.deepEqual(
    E5_CASES.map((c) => c.name),
    [
      'musl',
      'volume',
      'sbuild-env',
      'onbuild',
      'ld-preload',
      'gconv',
      'ld-library-root',
      'broken-yaml',
      'no-shell',
      'unknown-target',
      'image-ref',
      'no-dev-image',
      'cache-workspace',
      'cache-repo',
      'cache-server',
      'cache-system',
      'hidden',
      'broken-dockerfile',
      'missing-dockerfile',
      'dismissed',
    ],
  );
  assert.deepEqual(
    E5_CASES.filter((c) => c.dismiss).map((c) => c.name),
    ['dismissed'],
  );
  // In the queue: each case writes its file, ends the session and starts expecting its stop.
  const steps = queueTemplates()['queue-05-e5.json'].steps;
  const starts = steps.filter((s) => s.step === 'startEditing' && s.expectStop !== undefined);
  assert.deepEqual(
    starts.map((s) => s.expectStop),
    E5_CASES.map((c) => c.stop),
  );
  for (const [i, s] of starts.entries()) assert.deepEqual(s.answers, E5_CASES[i].dismiss ? undefined : { [E5_CASES[i].stop]: 'open' });
  // And after each opened case a mark where the driver checks the image: the default one, or the changed image.
  const marks = steps.filter((s) => s.step === 'mark' && s.window === 'container').map((s) => s.label);
  assert.deepEqual(
    marks,
    E5_CASES.map((c) => c.mark ?? `e5-default-${c.name}`),
  );
  assert.deepEqual(
    E5_CASES.filter((c) => c.mark !== undefined).map((c) => c.name),
    ['image-ref'],
  );
});

test('E6 starts the broken target in its own run, dismisses the stop and writes the fixture file back', () => {
  const steps = queueTemplates()['queue-06-e6.json'].steps;
  const yamls = steps.filter((s) => s.step === 'writeFile' && s.path === 'schrodinger.yml').map((s) => s.content);
  assert.deepEqual(yamls, [appYaml({ dockerfile: 'variants/broken.Dockerfile' }), appYaml()]);
  const stops = steps.filter((s) => s.step === 'startEditing' && s.expectStop !== undefined);
  assert.deepEqual(
    stops.map((s) => [s.expectStop, s.answers]),
    [['devTargetBuildFailed', undefined]],
  );
  assert.equal(SCENARIOS.E6.after, 'cliBroken');
});

test('E4 forgets only the language tools notice records, and opens the bare target in two sessions', () => {
  const state = { [`${TOOL_NOTICE_PREFIX}cpp/clangd,lldb-dap`]: true, [`${TOOL_NOTICE_PREFIX}go/gopls`]: true, 'sbuild.noticeShown/rustCodelldbLeftover': true, 'sbuild.active/x': { a: 1 } };
  const { json, removed } = withoutToolNotices(JSON.stringify(state));
  assert.equal(removed, 2);
  assert.deepEqual(JSON.parse(json), { 'sbuild.noticeShown/rustCodelldbLeftover': true, 'sbuild.active/x': { a: 1 } });
  assert.equal(withoutToolNotices('{}').removed, 0);
  // The prefix is the product's key (state-keys.ts toolsNoticeKey).
  const keys = readFileSync(new URL('../../packages/ext-ui/src/state-keys.ts', import.meta.url), 'utf8');
  assert.ok(keys.includes(`\`${TOOL_NOTICE_PREFIX}\${lang}/`));
  assert.equal(SCENARIOS.E4.before, 'forgetToolNotices');
  const steps = queueTemplates()['queue-04-e4.json'].steps;
  const starts = steps.flatMap((s, i) => (s.step === 'startEditing' ? [i] : []));
  assert.equal(starts.length, 3);
  const bare = steps.findIndex((s) => s.step === 'writeFile' && s.content.includes('target: bare'));
  const back = steps.findLastIndex((s) => s.step === 'writeFile' && s.path === 'schrodinger.yml');
  assert.ok(bare < starts[1] && back > starts[2]);
  assert.equal(steps.filter((s) => s.step === 'waitFor' && s.condition.kind === 'messageShown').length, 1);
});

test('E9 accepts a source canary only in the editor store kept for it (M3-B D5)', () => {
  const ws = 'profiles/m13c-ud/User/workspaceStorage/3c079de10d30831280b824233dc9316d';
  const hits = (o) => ({ canary: 0, canaryTerminal: 0, canaryTest: 0, canaryDebug: 0, ...o });
  const step = (locations, extra = []) => ({ targets: [{ label: 'e2e-folder', unreadable: 2, hits: locations.reduce((a, l) => { for (const [k, n] of Object.entries(l.hits)) a[k] += n; return a; }, hits({})), locations }, ...extra] });
  const results = { path: `${ws}/testResults/27cc0ad4-b9f9-4427-8dfc-70fd551c60a8.json`, hits: hits({ canaryTest: 2 }), name: false };
  const debugDb = { path: `${ws}/state.vscdb.backup`, hits: hits({ canaryDebug: 1 }), name: false };
  const ok = harnessScanVerdict(step([results, debugDb], [{ label: 'volume-ext', hits: hits({}), exitCode: 0 }, { label: 'temp-sbuild', hits: hits({}), error: 'NotFound' }]));
  assert.deepEqual(ok, { pass: true, hits: 3, accepted: 3, other: 0, files: 2, unreadable: 2, failedTargets: 0 });
  // A target that was not read: a command that timed out or never started, a required folder that is not there.
  for (const t of [{ label: 'volume-ext', error: 'Timeout' }, { label: 'volume-bin', error: 'SpawnFailed' }, { label: 'clone', error: 'NotFound' }, { label: 'temp-sbuild', error: 'Timeout' }]) {
    assert.equal(harnessScanVerdict(step([], [{ ...t, hits: hits({}) }])).pass, false, `${t.label} ${t.error}`);
  }
  // The wrong canary for the store, a name hit, another folder, a hit without a location, a failed command.
  assert.equal(harnessScanVerdict(step([{ ...results, hits: hits({ canary: 1 }) }])).pass, false);
  assert.equal(harnessScanVerdict(step([{ ...results, hits: hits({ canaryDebug: 1 }) }])).pass, false);
  assert.equal(harnessScanVerdict(step([{ ...results, name: true }])).pass, false);
  assert.equal(harnessScanVerdict(step([{ ...results, path: 'm3b/clones/m13c/testResults/a.json' }])).pass, false);
  assert.equal(harnessScanVerdict(step([{ ...results, path: `${ws}/testResults/sub/a.json` }])).pass, false);
  assert.equal(harnessScanVerdict({ targets: [{ label: 'clone', hits: hits({ canaryTest: 1 }), locations: [] }] }).pass, false);
  assert.equal(harnessScanVerdict(step([], [{ label: 'volume-bin', hits: hits({}), exitCode: 1, error: 'ExitCode' }])).pass, false);
  assert.equal(harnessScanVerdict(undefined).pass, false);
  assert.deepEqual(SCENARIOS.E9.judged, ['secretScan']);
});

test('E12 watches the RUN of the slow Dockerfile', () => {
  const runs = [...lf(readFileSync(join(FIXTURE, 'variants', 'slow.Dockerfile'), 'utf8')).matchAll(/^RUN\s+(.+)$/gm)].map((m) => m[1].trim());
  assert.deepEqual(runs, [SLOW_RUN]);
  assert.match(froms('variants/slow.Dockerfile')[0], /@sha256:[0-9a-f]{64}$/);
});

test('writesYaml names the queues that rewrite schrodinger.yml', () => {
  assert.equal(writesYaml('queue-04-e4.json'), true);
  assert.equal(writesYaml('queue-01-import.json'), false);
  assert.equal(writesYaml('queue-02-e1-e2.json'), false);
});

test('the import queue ends the session only after the import is done', () => {
  const steps = queueTemplates()['queue-01-import.json'].steps;
  const done = steps.findIndex((s) => s.step === 'waitFor' && s.condition.kind === 'messageShown' && s.condition.id === 'importDone');
  assert.ok(done > steps.findIndex((s) => s.step === 'command' && s.id === 'sbuild.importCode'));
  assert.equal(steps[done + 1].step, 'stopEditing');
});

test('only the import queue imports, and it confirms the import', () => {
  for (const [file, q] of Object.entries(queueTemplates())) {
    const imports = q.steps.filter((s) => s.step === 'command' && s.id === 'sbuild.importCode').length;
    assert.equal(imports, file === 'queue-01-import.json' ? 1 : 0, file);
    // The harness's own default dismisses the confirmation: nothing would be imported (first Cursor try, 2026-12-18).
    if (imports > 0) assert.equal(q.defaults.importConfirm, 'import', file);
    if (imports > 0) assert.equal(q.importSource, '{{m13Fixture}}', file);
  }
});

test('a queue that writes schrodinger.yml writes the fixture version back before it ends', () => {
  for (const [file, q] of Object.entries(queueTemplates())) {
    const writes = q.steps.filter((s) => s.step === 'writeFile' && s.path === 'schrodinger.yml');
    if (writes.length > 0) assert.equal(writes.at(-1).content, appYaml(), file);
    // And it ends in the local window, with the session stopped.
    if (writes.length > 0) assert.equal(q.steps.at(-1).step, 'stopEditing', file);
  }
});

test('the queue waits after each mark the driver checks, so the check sees the state the mark names', () => {
  // Only the two marks that start something in the driver (the cancel's timer, the E13 trigger) go on at once.
  const goOn = new Set(['e12-building', 'e13-ready']);
  for (const [file, q] of Object.entries(queueTemplates())) {
    for (const [i, s] of q.steps.entries()) {
      if (s.step !== 'mark') continue;
      if (goOn.has(s.label)) {
        assert.notDeepEqual(q.steps[i + 1], { step: 'wait', window: s.window, ms: lookMs(s.label) }, `${file} ${s.label}`);
        continue;
      }
      assert.deepEqual(q.steps[i + 1], { step: 'wait', window: s.window, ms: lookMs(s.label) }, `${file} ${s.label}`);
    }
  }
  assert.ok(LOOK_MS >= 10_000);
  assert.equal(lookMs('e12-stopped'), 60_000);
});

test('E12 counts a stop only after the press (or at the 30 min limit)', () => {
  const t = 1_000_000_000;
  // The cancel: after the press and within two minutes. A stop from before the press is not the cancel's (Grok).
  assert.equal(e12Timely({ noCancel: false, buildingAt: t, cancelAt: t + 45_000, shownAt: t + 50_000 }), true);
  assert.equal(e12Timely({ noCancel: false, buildingAt: t, cancelAt: t + 45_000, shownAt: t + 165_000 }), true);
  assert.equal(e12Timely({ noCancel: false, buildingAt: t, cancelAt: t + 45_000, shownAt: t + 165_001 }), false);
  assert.equal(e12Timely({ noCancel: false, buildingAt: t, cancelAt: t + 45_000, shownAt: t + 44_999 }), false);
  assert.equal(e12Timely({ noCancel: false, buildingAt: t, cancelAt: undefined, shownAt: t + 50_000 }), false);
  assert.equal(e12Timely({ noCancel: false, buildingAt: t, cancelAt: t + 45_000, shownAt: Number.NaN }), false);
  // The limit: 30 to 33 minutes after the start. The product's value, not a copy that can drift.
  const product = readFileSync(join(ROOT, 'packages', 'ext-ui', 'src', 'target-image.ts'), 'utf8').match(/TARGET_ENV_BUILD_TIMEOUT_MS = (\d+) \* 60_000;/);
  assert.equal(Number(product?.[1]) * 60_000, ENV_BUILD_LIMIT_MS);
  assert.equal(e12Timely({ noCancel: true, buildingAt: t, cancelAt: undefined, shownAt: t + ENV_BUILD_LIMIT_MS }), true);
  assert.equal(e12Timely({ noCancel: true, buildingAt: t, cancelAt: undefined, shownAt: t + ENV_BUILD_LIMIT_MS + 180_000 }), true);
  assert.equal(e12Timely({ noCancel: true, buildingAt: t, cancelAt: undefined, shownAt: t + ENV_BUILD_LIMIT_MS - 1 }), false);
  assert.equal(e12Timely({ noCancel: true, buildingAt: t, cancelAt: undefined, shownAt: t + ENV_BUILD_LIMIT_MS + 180_001 }), false);
});

test('a result line has an id, pass and note only', () => {
  assert.equal(resultLine({ id: 'E1 container', pass: true, note: 'lang cpp true' }, new Date('2026-12-18T00:00:00Z')), '{"at":"2026-12-18T00:00:00.000Z","id":"E1 container","pass":true,"note":"lang cpp true"}\n');
  assert.throws(() => resultLine({ id: 'x', path: 'C:\\clone\\a.txt' }));
  assert.throws(() => resultLine({ id: 'x', pass: 'yes' }));
  assert.throws(() => resultLine({ pass: true }));
});

test('containerFacts reads the image, the label, /repo and the tmpfs from docker inspect', () => {
  const facts = containerFacts({
    Image: 'sha256:aa',
    Config: { Labels: { 'io.sbuild.lang': 'cpp' } },
    HostConfig: { Tmpfs: { '/workspace': 'exec,size=2g', '/cache/deps': 'size=1g' } },
    Mounts: [
      { Type: 'bind', Destination: '/repo', RW: false },
      { Type: 'volume', Name: 'sbuild-devcache-0123abcd-pip', Destination: '/root/.cache/pip/http-v2', RW: true },
    ],
  });
  assert.deepEqual(facts, {
    image: 'sha256:aa',
    lang: 'cpp',
    repoReadOnly: true,
    tmpfs: ['/workspace', '/cache/deps'],
    volumes: [{ name: 'sbuild-devcache-0123abcd-pip', at: '/root/.cache/pip/http-v2' }],
  });
  assert.equal(containerFacts({ Mounts: [{ Type: 'bind', Destination: '/repo', RW: true }] }).repoReadOnly, false);
});

test('logSummary counts a failed step once and keeps the error prompts in order', () => {
  const s = logSummary([
    { type: 'prompt', kind: 'message', id: 'devTargetRejected', severity: 'error' },
    { type: 'prompt', kind: 'message', id: 'projectConfigInvalid', severity: 'warn' },
    { type: 'step', index: 3, step: 'startEditing', ok: false },
    { type: 'step', index: 3, step: 'startEditing', ok: false, phase: 'resumed' },
    { type: 'prompt', kind: 'message', id: 'devTargetUnsupported', severity: 'error' },
    { type: 'queueDone', ok: false },
  ]);
  assert.deepEqual(s.failed, ['3:startEditing']);
  assert.deepEqual(s.errors, ['devTargetRejected', 'devTargetUnsupported']);
  assert.equal(s.done.ok, false);
});

test('a queue is given up when the harness never logged, not only after the whole time limit', () => {
  const at = (entries, elapsedMs, stopped = false) => queueOver(entries, { elapsedMs, stopped });
  const activate = { type: 'activate', window: 'local' };
  assert.equal(START_LIMIT_MS, 10 * 60_000);
  assert.equal(at([], START_LIMIT_MS), undefined);
  assert.equal(at([], START_LIMIT_MS + 1), 'notStarted');
  // The driver's watch over the window writes into the same log before the harness runs.
  assert.equal(at([{ type: 'editorWindow', event: 'watching' }], START_LIMIT_MS + 1), 'notStarted');
  // One record is enough: the harness runs, and only the whole limit ends the wait.
  assert.equal(at([activate], START_LIMIT_MS + 1), undefined);
  assert.equal(at([activate], 240 * 60_000 + 1), 'timeout');
  assert.equal(at([activate, { type: 'queueDone', ok: true }], 1), 'done');
  assert.equal(at([{ type: 'queueInvalid' }], 1), 'refused');
  assert.equal(at([activate], 1, true), 'stopped');
});

test('E4 counts a session only if its tool check found tools missing before its end', () => {
  const line = (time, text) => `[2026-12-18T14:${time}Z] ${text}`;
  const session = (...rows) => rows.join('\n');
  const checkedThenEnded = session(line('35:43.528', 'language tools check: 2 missing'), line('35:54.581', 'ending the editing session: stopped'));
  const endedThenChecked = session(line('36:00.000', 'ending the editing session: stopped'), line('36:00.100', 'language tools check: 2 missing'));
  const nothingMissing = session(line('35:13.716', 'language tools check: 0 missing'), line('35:14.372', 'ending the editing session: stopped'));
  const stillOpen = session(line('37:00.000', 'language tools check: 1 missing'));
  const localWindow = session(line('34:00.000', 'clone reopen: open'));
  assert.equal(toolChecksBeforeEnd([checkedThenEnded, endedThenChecked, nothingMissing, stillOpen, localWindow]), 2);
  assert.equal(toolChecksBeforeEnd([endedThenChecked, nothingMissing]), 0);
  assert.equal(toolChecksBeforeEnd([]), 0);
});
