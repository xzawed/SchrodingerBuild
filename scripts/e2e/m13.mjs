#!/usr/bin/env node
// M13 measurement (design docs/superpowers/specs/2026-12-18-m13-target-dev-container-design.md 7.2, plan
// docs/superpowers/plans/2026-12-18-m13-target-dev-container.md Tasks 11 and 12): the editor container in a target's
// build environment, E1–E13, on the on-prem stack of onprem.mjs with the isolated profiles of m3b.mjs.
//
// The queues (scripts/e2e/m13/queue-*.json) are made here (`queueTemplates`, written by `queues`; m13.test.mjs holds
// the files equal to it) and run by m3b.mjs launch. This driver adds what a queue cannot see from inside the editor:
// the container's image and mounts, the images Docker holds, the CLI, the Dockerfile canary scan (E9), the cancel of
// the build progress (E12) and the cleanup triggers (E13). A queue `mark`s where the driver looks, and goes on.
//
// The Dockerfile canary is a fixed string of the fixture's Dockerfiles (scripts/e2e/fixtures/m13). No queue carries
// it: a queue picks a fixture Dockerfile by writing schrodinger.yml. Results go to %TEMP%\sbuild-e2e\m13.jsonl as
// counts, booleans, codes and times: never a path, a name or command output.
//
//   node scripts/e2e/onprem.mjs up; pnpm --filter sbuild-ui run package:dev; pnpm --filter @sbuild/cli build
//   node scripts/e2e/m3b.mjs prepare --editor cursor|code --profile <name> [--proxy <url>]
//   node scripts/e2e/m3b.mjs clone --name m13
//   node scripts/e2e/m13.mjs run import --profile <name> --clone <path>
//   node scripts/e2e/m13.mjs prepare                       builds the changed-image stand-in (E5, E7)
//   node scripts/e2e/m13.mjs run <E1|…|E13> --profile <name> --clone <path> [--trigger revoke|server|kill] [--no-cancel] [--keep-behind]
//   node scripts/e2e/m13.mjs clean                         the project's containers, images and dev cache volumes
//   node scripts/e2e/m13.mjs queues                        writes scripts/e2e/m13/ again from queueTemplates()
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { buildRecordsText, removeBuildRecords } from './build-history.mjs';
import { harnessEntries, windowLine, windowWatchOver } from './m3b-log.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = join(tmpdir(), 'sbuild-e2e');
const RESULTS = join(OUT_DIR, 'm13.jsonl');
const M3B = join(ROOT, 'scripts', 'e2e', 'm3b.mjs');
const ONPREM = join(ROOT, 'scripts', 'e2e', 'onprem.mjs');
/** m3b.mjs keeps a profile's harness log at `<WORK>/<profile>.jsonl` and its profile at `<PROFILES>/<profile>-ud`. */
const M3B_WORK = join(OUT_DIR, 'm3b');
const PROFILES = join(OUT_DIR, 'profiles');
const ACCOUNTS_FILE = join(OUT_DIR, 'accounts.json');
export const QUEUES = join(ROOT, 'scripts', 'e2e', 'm13');
export const FIXTURE = join(ROOT, 'scripts', 'e2e', 'fixtures', 'm13', 'cpp-target');
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (line) => console.log(`${new Date().toISOString()} ${line}`);

// ---- the fixture ------------------------------------------------------------------------------------------------

/** In every fixture Dockerfile as a comment, and in the broken one's build output (E6). Nowhere else. */
export const CANARY = 'm13-dockerfile-canary-5c1e9a7d3b2f';
/** The Dockerfiles an editor runs on (design 7.2: glibc). The others are E5's refusals and E12's slow build. */
export const GOOD_DOCKERFILES = ['build.Dockerfile', 'variants/build-b.Dockerfile', 'variants/no-tools.Dockerfile', 'variants/path-tmpfs.Dockerfile'];
/** E5 and E7: a changed dev image (an image reference). `prepare` builds it on the default C/C++ image. */
export const CUSTOM_IMAGE = 'sbuild-e2e-m13-custom:latest';
/** E2: a tool only the target image's `ENV PATH` finds (build.Dockerfile). */
export const E2_TOOL = 'm13-tool';
/** E11: the tmpfs folder variants/path-tmpfs.Dockerfile puts first on PATH, and the tools planted there. */
export const EVIL_DIR = '/tmp/m13-evil';
export const FAKE_TOOLS = ['sh', 'grep', 'tr', 'cut', 'rm', 'stat', 'date', 'touch', 'cat'];

const APP_BUILD = '[sh, -c, "cmake -S . -B out -G Ninja -DCMAKE_BUILD_TYPE=Release && cmake --build out --target m3b-main"]';

/**
 * The fixture's schrodinger.yml, and the versions the queues write. `app` has every tool; `bare` builds without
 * clangd and lldb-dap (E4); `tmpfs-path` puts a tmpfs folder first on PATH (E11); `slow` builds for an hour (E12);
 * `broken` fails to build (E6). A queue that writes another version writes `appYaml()` back before it ends.
 *
 * @param {{ dockerfile?: string; target?: string; devCaches?: string[]; dev?: boolean; devImage?: string }} [p]
 */
export function appYaml({ dockerfile = 'build.Dockerfile', target = 'app', devCaches, dev = true, devImage = 'cpp' } = {}) {
  const devLine = devCaches === undefined ? `dev: {target: ${target}}` : `dev: {target: ${target}, caches: [${devCaches.join(', ')}]}`;
  return [
    '# M13 e2e (design 7.2): edit in the build environment of the target `app`. scripts/e2e/m13.mjs makes this file',
    '# (appYaml) and the versions its queues write.',
    `devImage: ${devImage}`,
    ...(dev ? [devLine] : []),
    'targets:',
    `  app: {build: {dockerfile: ${dockerfile}, command: ${APP_BUILD}, artifacts: [out/m3b-main], caches: [/cache/deps], network: false}, run: {dockerfile: ${dockerfile}, command: [./out/m3b-main]}}`,
    '  bare: {build: {dockerfile: variants/no-tools.Dockerfile, command: [sh], artifacts: [out]}, run: {dockerfile: variants/no-tools.Dockerfile, command: [sh]}}',
    '  tmpfs-path: {build: {dockerfile: variants/path-tmpfs.Dockerfile, command: [sh], artifacts: [out]}, run: {dockerfile: variants/path-tmpfs.Dockerfile, command: [sh]}}',
    '  slow: {build: {dockerfile: variants/slow.Dockerfile, command: [sh], artifacts: [out]}, run: {dockerfile: variants/slow.Dockerfile, command: [sh]}}',
    '  broken: {build: {dockerfile: variants/broken.Dockerfile, command: [sh], artifacts: [out]}, run: {dockerfile: variants/broken.Dockerfile, command: [sh]}}',
    '',
  ].join('\n');
}

/** One E5 case's schrodinger.yml: the target `t` on one fixture Dockerfile and its cache paths. */
export function caseYaml({ devImage = 'cpp', target = 't', dockerfile = 'build.Dockerfile', caches = ['/cache/deps'] } = {}) {
  return [
    ...(devImage === null ? [] : [`devImage: ${devImage}`]),
    `dev: {target: ${target}}`,
    'targets:',
    `  t: {build: {dockerfile: ${dockerfile}, command: [sh], artifacts: [out], caches: [${caches.join(', ')}]}, run: {dockerfile: ${dockerfile}, command: [sh]}}`,
    '',
  ].join('\n');
}

/**
 * E5 in design 7.2's order, each with the stop it must show (design 5.9). Each is answered with its button, which
 * opens without the target (the default image; the changed image for `image-ref`), where the next case writes its
 * file. The last is A2: dismissed, so nothing starts.
 */
export const E5_CASES = [
  { name: 'musl', stop: 'devTargetUnsupported', yaml: caseYaml({ dockerfile: 'variants/alpine.Dockerfile' }) },
  { name: 'volume', stop: 'devTargetRejected', yaml: caseYaml({ dockerfile: 'variants/volume.Dockerfile' }) },
  { name: 'sbuild-env', stop: 'devTargetRejected', yaml: caseYaml({ dockerfile: 'variants/sbuild-env.Dockerfile' }) },
  { name: 'onbuild', stop: 'devTargetRejected', yaml: caseYaml({ dockerfile: 'variants/onbuild.Dockerfile' }) },
  { name: 'ld-preload', stop: 'devTargetRejected', yaml: caseYaml({ dockerfile: 'variants/ld-preload.Dockerfile' }) },
  { name: 'gconv', stop: 'devTargetRejected', yaml: caseYaml({ dockerfile: 'variants/gconv.Dockerfile' }) },
  { name: 'ld-library-root', stop: 'devTargetRejected', yaml: caseYaml({ dockerfile: 'variants/ld-library-root.Dockerfile' }) },
  { name: 'broken-yaml', stop: 'projectConfigInvalid', yaml: 'devImage: cpp\ndev: {target: t\n' },
  { name: 'no-shell', stop: 'devTargetUnsupported', yaml: caseYaml({ dockerfile: 'variants/no-shell.Dockerfile' }) },
  { name: 'unknown-target', stop: 'devTargetConfigInvalid', yaml: caseYaml({ target: 'nope' }) },
  { name: 'image-ref', stop: 'devTargetNeedsLanguage', yaml: caseYaml({ devImage: CUSTOM_IMAGE }), mark: 'e5-image-ref' },
  { name: 'no-dev-image', stop: 'devTargetNeedsLanguage', yaml: caseYaml({ devImage: null }) },
  { name: 'cache-workspace', stop: 'devTargetMountClash', yaml: caseYaml({ caches: ['/workspace/x'] }) },
  { name: 'cache-repo', stop: 'devTargetMountClash', yaml: caseYaml({ caches: ['/repo/x'] }) },
  { name: 'cache-server', stop: 'devTargetMountClash', yaml: caseYaml({ caches: ['/root/.vscode-server/x'] }) },
  { name: 'cache-system', stop: 'devTargetMountClash', yaml: caseYaml({ caches: ['/usr/local/bin'] }) },
  { name: 'hidden', stop: 'devTargetHiddenContent', yaml: caseYaml({ dockerfile: 'variants/hidden.Dockerfile' }) },
  { name: 'broken-dockerfile', stop: 'devTargetBuildFailed', yaml: caseYaml({ dockerfile: 'variants/broken.Dockerfile' }) },
  { name: 'missing-dockerfile', stop: 'devTargetDockerfileUnreadable', yaml: caseYaml({ dockerfile: 'variants/none.Dockerfile' }) },
  { name: 'dismissed', stop: 'devTargetRejected', yaml: caseYaml({ dockerfile: 'variants/volume.Dockerfile' }), dismiss: true },
];

// ---- the queues -------------------------------------------------------------------------------------------------

const START_MS = 1_800_000;
const start = (extra = {}) => ({ step: 'startEditing', window: 'local', account: 'dev1', switchTimeoutMs: START_MS, ...extra });
const stop = () => ({ step: 'stopEditing', window: 'container', switchTimeoutMs: 300_000 });
const engine = () => ({ step: 'waitFor', window: 'container', condition: { kind: 'wsEngineRunning' }, timeoutMs: 900_000 });
const yml = (content) => ({ step: 'writeFile', window: 'container', path: 'schrodinger.yml', content });
const mark = (window, label) => ({ step: 'mark', window, label });
/**
 * A place the driver looks at. The driver reads the harness log every 2 s, so the queue waits LOOK_MS after the mark
 * before the next step changes what the driver looks at (ends the session, writes schrodinger.yml). A check that ends
 * after that wait is recorded as late (`runQueue`).
 */
export const LOOK_MS = 15_000;
/** e12-stopped runs a PowerShell CIM query and starts a container (`slowRuns`), which can take longer than LOOK_MS. */
export const lookMs = (label) => (label === 'e12-stopped' ? 60_000 : LOOK_MS);
const look = (window, label) => [mark(window, label), { step: 'wait', window, ms: lookMs(label) }];
const check = (label, argv, expectExit = 0, extra = {}) => ({ step: 'containerCheck', window: 'container', label, argv, expectExit, ...extra });
const sh = (script) => ['sh', '-c', script];
const withoutTarget = () => ({ step: 'command', window: 'local', id: 'sbuild.startEditingWithoutTarget', account: 'dev1' });
/** A write that must reach the host clone: a new path, so its repository file appears only by the sync. */
const reflected = (path, content) => [
  { step: 'writeFile', window: 'container', path, content },
  { step: 'wait', window: 'container', ms: 10_000 },
  { step: 'repoVersion', window: 'container', path },
];
const queue = (name, steps, extra = {}, defaults = {}) => ({ runId: `m13-${name}-{{startMs}}`, ...extra, defaults, steps });
const fixtureSha = (rel) => createHash('sha256').update(readFileSync(join(FIXTURE, rel))).digest('hex');

/** E11: a fake that notes who ran it (sbuild's own scripts or anything else) and runs the real tool. */
function fakeTool(name) {
  return [
    '#!/bin/sh',
    `me=${name}`,
    'ctx="$*"',
    'if [ -r "/proc/$PPID/cmdline" ]; then ctx="$ctx $(/usr/bin/tr "\\000" " " < "/proc/$PPID/cmdline")"; fi',
    `case "$ctx" in *SBUILD_SOCKS*|*sbuild-watch*|*/run/sbuild/alive*) echo "$me" >> ${EVIL_DIR}/by-sbuild ;; *) echo "$me" >> ${EVIL_DIR}/by-other ;; esac`,
    `exec /usr/bin/${name} "$@"`,
    '',
  ].join('\n');
}
/** Plants every fake in EVIL_DIR. Only builtins, mkdir and chmod run here, so the planting runs no fake. */
export function plantScript() {
  const files = FAKE_TOOLS.map((t) => `printf '%s' '${fakeTool(t).replaceAll("'", "'\\''")}' > ${EVIL_DIR}/${t} && chmod 0755 ${EVIL_DIR}/${t}`);
  return ['set -e', `mkdir -p ${EVIL_DIR}`, ...files].join('\n');
}

/** Every queue template by file name. */
export function queueTemplates() {
  const e5 = E5_CASES.flatMap((c) => [
    yml(c.yaml),
    stop(),
    start({ expectStop: c.stop, ...(c.dismiss ? {} : { answers: { [c.stop]: 'open' } }) }),
    ...(c.dismiss ? [...look('local', 'e5-dismissed'), withoutTarget()] : []),
    engine(),
    // Each opened case shows which image came up: the default one, or the changed image the file names (Grok).
    ...look('container', c.mark ?? `e5-default-${c.name}`),
  ]);
  return {
    'queue-01-import.json': queue(
      'import',
      [
        { step: 'connect', window: 'local', server: 'http://127.0.0.1:8080', projectId: '{{projectId}}' },
        { step: 'command', window: 'local', id: 'sbuild.importCode', account: 'dev1', answers: { devImage: 'cpp' } },
        engine(),
        // The import runs after WS.start: ending the session at once keeps only part of the fixture (first Cursor run).
        { step: 'waitFor', window: 'container', condition: { kind: 'messageShown', id: 'importDone' }, timeoutMs: 900_000 },
        stop(),
      ],
      { importSource: '{{m13Fixture}}' },
      // Without it the harness's default answer dismisses the import's confirmation and nothing is imported.
      { importConfirm: 'import' },
    ),
    'queue-02-e1-e2.json': queue('e1', [
      start(),
      engine(),
      ...look('container', 'e1-running'),
      // E2: docker exec gets the image's ENV PATH; a login shell gets it from sbuild-path.sh.
      check('e2-exec-path', sh(`[ "$(${E2_TOOL})" = ${E2_TOOL} ] && command -v clangd >/dev/null && command -v lldb-dap >/dev/null`)),
      check('e2-login-shell', ['bash', '-lc', `[ "$(${E2_TOOL})" = ${E2_TOOL} ] && command -v clangd >/dev/null`]),
      check('e1-repo-readonly', sh('touch /repo/.m13-probe'), 1),
      ...reflected('m13/e1.txt', 'm13-e1\n'),
      { step: 'canaryWrite', window: 'container', dir: 'canary', suffix: '.cpp' },
      { step: 'canaryFixture', window: 'container', lang: 'cpp', dir: 'tests' },
      { step: 'terminalCanary', window: 'container' },
      { step: 'runTask', window: 'container', label: 'm3b-print', timeoutMs: 120_000 },
      check(
        'e1-bundle-installed',
        ['sh', '-c', '{{file:wait-extensions.sh}}', 'sh', 'llvm-vs-code-extensions.vscode-clangd', 'llvm-vs-code-extensions.lldb-dap', 'matepek.vscode-catch2-test-adapter'],
        0,
        { timeoutMs: 1_000_000 },
      ),
      { step: 'runTask', window: 'container', label: 'm3b-build', timeoutMs: 600_000 },
      check('clangd-cdb-wait', sh('test -f /workspace/build/compile_commands.json && sleep 31'), 0, { timeoutMs: 60_000 }),
      { step: 'writeFile', window: 'container', path: 'src/lang_check.cpp', content: '#include "answer.h"\nint broken = not_declared;\nint used(void) { return compute(); }\n' },
      { step: 'languageCheck', window: 'container', path: 'src/lang_check.cpp', definition: { line: 2, character: 24 }, diagnostics: true },
      check('e1-clangd', ['pgrep', '-f', '^/usr/bin/clangd( |$)']),
      { step: 'deleteFile', window: 'container', path: 'src/lang_check.cpp' },
      { step: 'openFile', window: 'container', path: 'tests/canary_test.cpp' },
      { step: 'runTests', window: 'container', discoverMs: 120_000, timeoutMs: 1_800_000 },
      { step: 'debugRun', window: 'container', config: 'm3b-cpp', file: 'src/main.cpp', line: 6, variable: 'answer', expect: '42', timeoutMs: 1_800_000 },
      { step: 'debugRun', window: 'container', config: 'm3b-cpp', file: 'src/answer.c', line: 4, variable: 'answer', expect: '42', timeoutMs: 1_800_000 },
      stop(),
    ]),
    'queue-03-e3.json': queue('e3', [
      start(),
      ...look('container', 'e3-second'),
      engine(),
      yml(appYaml({ dockerfile: 'variants/build-b.Dockerfile' })),
      stop(),
      start(),
      ...look('container', 'e3-changed'),
      engine(),
      yml(appYaml()),
      stop(),
    ]),
    'queue-04-e4.json': queue('e4', [
      start(),
      engine(),
      yml(appYaml({ target: 'bare' })),
      stop(),
      start(),
      engine(),
      { step: 'waitFor', window: 'container', condition: { kind: 'messageShown', id: 'languageToolsMissing' }, timeoutMs: 300_000 },
      ...reflected('m13/e4.txt', 'm13-e4\n'),
      stop(),
      // The same target again: the notice is once per profile (design 5.8), so the driver counts one over both.
      start(),
      engine(),
      { step: 'wait', window: 'container', ms: 20_000 },
      yml(appYaml()),
      stop(),
    ]),
    'queue-05-e5.json': queue('e5', [start(), engine(), ...e5, yml(appYaml()), stop()]),
    'queue-06-e6.json': queue('e6', [
      start(),
      engine(),
      yml(appYaml({ dockerfile: 'variants/broken.Dockerfile' })),
      stop(),
      // Dismissed: the build fails with the canary in its output, and nothing starts. The driver then reads the logs.
      start({ expectStop: 'devTargetBuildFailed' }),
      withoutTarget(),
      engine(),
      yml(appYaml()),
      stop(),
    ]),
    'queue-07-e7.json': queue('e7', [
      start(),
      engine(),
      yml(appYaml({ dev: false })),
      stop(),
      start(),
      engine(),
      ...look('container', 'e7-default'),
      yml(appYaml({ dev: false, devImage: CUSTOM_IMAGE })),
      stop(),
      start(),
      engine(),
      ...look('container', 'e7-custom'),
      yml(appYaml()),
      stop(),
    ]),
    'queue-08-e8.json': queue('e8', [
      start(),
      engine(),
      yml(appYaml({ devCaches: ['pip'] })),
      stop(),
      start(),
      engine(),
      ...look('container', 'e8-caches'),
      yml(appYaml()),
      stop(),
    ]),
    'queue-09-e10.json': queue('e10', [
      start(),
      engine(),
      yml(appYaml({ dockerfile: 'variants/broken.Dockerfile' })),
      stop(),
      start({ expectStop: 'devTargetBuildFailed', answers: { devTargetBuildFailed: 'open' } }),
      engine(),
      ...look('container', 'e10-default'),
      // "Fixed" by pointing the target at the good Dockerfile: a queue carries no Dockerfile text (no canary).
      yml(appYaml()),
      stop(),
      start(),
      engine(),
      ...look('container', 'e10-target'),
      stop(),
      withoutTarget(),
      engine(),
      ...look('container', 'e10-command'),
      stop(),
    ]),
    'queue-10-e11.json': queue('e11', [
      start(),
      engine(),
      yml(appYaml({ target: 'tmpfs-path' })),
      stop(),
      start(),
      engine(),
      check('e11-plant', sh(plantScript())),
      // At least three periodic cleanups (10 s apart) and many sbuild-watch rounds with the fakes in place.
      { step: 'wait', window: 'container', ms: 45_000 },
      // The control: a plain docker exec, with the image's PATH, runs the fakes.
      check('e11-fakes-on-path', sh(`grep -q . /etc/hostname; [ -s ${EVIL_DIR}/by-other ]`)),
      check('e11-sbuild-ran-no-fake', sh(`[ ! -e ${EVIL_DIR}/by-sbuild ]`)),
      engine(),
      ...look('container', 'e11-checked'),
      yml(appYaml()),
      stop(),
    ]),
    'queue-11-e12.json': queue('e12', [
      start(),
      engine(),
      yml(appYaml({ target: 'slow' })),
      stop(),
      mark('local', 'e12-building'),
      // Dismissed (the default answer): the cancel or the time limit ends the build, the stop shows, nothing starts.
      start({ expectStop: 'devTargetBuildFailed' }),
      ...look('local', 'e12-stopped'),
      withoutTarget(),
      engine(),
      yml(appYaml()),
      stop(),
    ]),
    'queue-12-e13.json': queue('e13', [
      start(),
      // No step that pings (probe, wsEngineRunning): the alive file must age once the trigger hits (B5).
      { step: 'waitFor', window: 'container', condition: { kind: 'command', id: 'sbuild.ws.ping' }, timeoutMs: 900_000 },
      { step: 'waitFor', window: 'container', condition: { kind: 'fileSha256', path: 'CMakeLists.txt', sha256: fixtureSha('CMakeLists.txt') }, timeoutMs: 900_000 },
      mark('container', 'e13-ready'),
      { step: 'wait', window: 'container', ms: 1_500_000 },
    ]),
    'queue-13-e9-scan.json': queue('e9', [
      { step: 'secretScan', window: 'local', values: ['canary', 'canaryTerminal', 'canaryTest', 'canaryDebug'], timeoutMs: 3_600_000, targets: harnessScanTargets() },
    ]),
  };
}

// ---- E9 --------------------------------------------------------------------------------------------------------

/**
 * Design 7.2 E9's roots: the isolated profiles and the harness folder (both in %TEMP%\sbuild-e2e), the
 * SchrodingerBuild folders of %TEMP% and %LOCALAPPDATA% (the clone's data folders are there), the clone, the Docker
 * volumes the measurement made, and the overlay image's own content and config. Left out: SCAN_EXCLUDED.
 */
export const E9_ROOTS = [
  { label: 'e2e-folder', kind: 'tree', base: 'temp', rel: 'sbuild-e2e' },
  { label: 'temp-sbuild', kind: 'tree', base: 'temp', rel: 'SchrodingerBuild', optional: true },
  { label: 'localappdata-sbuild', kind: 'tree', base: 'localAppData', rel: 'SchrodingerBuild' },
  { label: 'clone', kind: 'tree', base: 'clone', rel: '' },
  { label: 'volume-ext', kind: 'volume', volume: 'sbuild-{editor}-ext' },
  { label: 'volume-bin', kind: 'volume', volume: 'sbuild-{editor}-bin' },
  { label: 'volume-devcache-pip', kind: 'volume', volume: 'sbuild-devcache-{p8}-pip' },
  { label: 'overlay-own', kind: 'overlay' },
];
/** What E9 leaves out (design 7.2 E9, M3-A L4): the build Dockerfile is accepted in the env image and BuildKit's records. */
export const SCAN_EXCLUDED = ['env-image', 'buildkit-history'];
/** The overlay's own content: what images/dev-target/Dockerfile copies or makes (m13.test.mjs holds it to the file). */
export const OVERLAY_OWN_PATHS = ['/usr/bin/tini', '/run/sbuild', '/repo', '/workspace', '/usr/local/bin/sbuild-watch', '/etc/profile.d/sbuild-path.sh'];

/** The same roots for the harness canaries, as `secretScan` targets of the scan queue. */
function harnessScanTargets() {
  const where = { temp: '{{temp}}', localAppData: '{{localAppData}}', clone: '{{clone}}' };
  return E9_ROOTS.flatMap((r) => {
    if (r.kind === 'tree') {
      const path = r.rel === '' ? where[r.base] : `${where[r.base]}/${r.rel}`;
      return [{ kind: 'path', label: r.label, path, options: { maxFileBytes: 268_435_456, locations: true, skipExtensions: ['.vhdx', '.vmdk'] } }];
    }
    if (r.kind === 'volume') {
      const volume = r.volume === 'sbuild-devcache-{p8}-pip' ? '{{devCacheVolume:pip}}' : r.volume.replace('{editor}', '{{editorKind}}');
      const argv = ['docker', 'run', '--rm', '--label', 'project=SchrodingerBuild', '--network', 'none', '-v', `${volume}:/v:ro`, '{{scanImage}}', 'tar', '-C', '/v', '-cf', '-', '.'];
      return [{ kind: 'command', label: r.label, argv }];
    }
    return [];
  });
}

// ---- results ----------------------------------------------------------------------------------------------------

/** One line of m13.jsonl: an id, whether it passed, and a note of counts, codes and times. */
export function resultLine(entry, at = new Date()) {
  if (typeof entry.id !== 'string' || Object.keys(entry).some((k) => !['id', 'pass', 'note'].includes(k))) throw new Error('a result has an id, pass and note only');
  if (entry.pass !== undefined && typeof entry.pass !== 'boolean') throw new Error('pass is a boolean');
  if (entry.note !== undefined && typeof entry.note !== 'string') throw new Error('note is a string');
  return `${JSON.stringify({ at: at.toISOString(), ...entry })}\n`;
}

const results = { pass: 0, fail: 0 };
function record(entry) {
  appendFileSync(RESULTS, resultLine(entry));
  if (entry.pass === true) results.pass++;
  if (entry.pass === false) results.fail++;
  say(`${entry.pass === undefined ? 'NOTE' : entry.pass ? 'PASS' : 'FAIL'} ${entry.id}${entry.note === undefined ? '' : ` - ${entry.note}`}`);
}

function fail(message) {
  console.error(`m13: ${message}`);
  process.exit(1);
}

// ---- the scenarios ----------------------------------------------------------------------------------------------

/**
 * Design 7.2's items: the queues each runs, in order, and what the driver checks after them. `import` comes first and
 * `prepare` after it. E1 and E2 share a queue; E6 runs the CLI after its queue.
 */
export const SCENARIOS = {
  import: { queues: ['queue-01-import.json'] },
  E1: { queues: ['queue-02-e1-e2.json'] },
  E2: { queues: ['queue-02-e1-e2.json'] },
  E3: { queues: ['queue-03-e3.json'], after: 'cliReuse' },
  E4: { queues: ['queue-04-e4.json'], before: 'forgetToolNotices', after: 'oneToolNotice' },
  E5: { queues: ['queue-05-e5.json'], after: 'stopsInOrder' },
  E6: { queues: ['queue-06-e6.json'], after: 'cliBroken' },
  E7: { queues: ['queue-07-e7.json'] },
  E8: { queues: ['queue-08-e8.json'] },
  // The harness's scan fails on any hit; the driver judges it (hits in the editor's own records are accepted).
  E9: { queues: ['queue-13-e9-scan.json'], after: 'scan', judged: ['secretScan'] },
  E10: { queues: ['queue-09-e10.json'] },
  E11: { queues: ['queue-10-e11.json'] },
  E12: { queues: ['queue-11-e12.json'], a11y: true, before: 'noSlowRun' },
  E13: { queues: ['queue-12-e13.json'] },
};

/** sbuild-ui's globalState row in the profile's state DB, and its records of the language tools notice. */
const UI_STATE_ROW = 'sbuild.sbuild-ui';
export const TOOL_NOTICE_PREFIX = 'sbuild.noticeShown/languageToolsMissing/';

/** The globalState JSON without the language tools notice records, and how many it had. */
export function withoutToolNotices(json) {
  const state = JSON.parse(json);
  const drop = Object.keys(state).filter((k) => k.startsWith(TOOL_NOTICE_PREFIX));
  for (const k of drop) delete state[k];
  return { json: JSON.stringify(state), removed: drop.length };
}

/**
 * E4 measures the notice of a profile that has not seen it: an earlier E4 in this isolated profile recorded it (once
 * per profile, design 5.8). The editor is closed first: it keeps globalState in memory and writes it back.
 */
async function forgetToolNotices(profile) {
  await m3b('close-editor', '--profile', profile).catch(() => undefined);
  const { DatabaseSync } = await import('node:sqlite').catch(() => fail('E4 needs node:sqlite (Node 22.13 or later)'));
  const db = new DatabaseSync(join(PROFILES, `${profile}-ud`, 'User', 'globalStorage', 'state.vscdb'));
  try {
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(UI_STATE_ROW);
    if (row === undefined) return say('E4: the profile has no notice records');
    const { json, removed } = withoutToolNotices(String(row.value));
    if (removed > 0) db.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run(json, UI_STATE_ROW);
    say(`E4: forgot ${removed} language tools notice record(s) of the profile`);
  } finally {
    db.close();
  }
}

/** Queue steps that keep a container alive by calling into it (WS.ping refreshes the alive file). */
export function refreshesLiveness(step) {
  return step.step === 'probe' || (step.step === 'waitFor' && step.condition?.kind === 'wsEngineRunning');
}

/** B5's limits (M3-B design 7 B5), from the trigger to the container's removal. */
export const E13_LIMITS_MS = { revoke: 60_000, server: 300_000, kill: 300_000 };

// ---- docker -----------------------------------------------------------------------------------------------------

async function docker(...args) {
  return (await run('docker', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}
const quiet = (...args) => docker(...args).catch(() => undefined);
const lines = (text) => (text ?? '').split('\n').filter(Boolean);

/** The project's env, overlay and pin images: kind, reference and full ID. */
async function targetImages(pid) {
  const rows = [];
  for (const kind of ['sbuild-env', 'sbuild-devenv', 'sbuild-envpin']) {
    const out = await quiet('image', 'ls', '--no-trunc', '--format', '{{.Repository}}:{{.Tag}} {{.ID}}', `${kind}-${pid.slice(0, 8)}`);
    rows.push(...lines(out).map((l) => ({ kind, ref: l.split(' ')[0], id: l.split(' ')[1] })));
  }
  return rows;
}
const ids = (images, kind) => images.filter((i) => i.kind === kind).map((i) => i.id).sort();

async function cloneContainers(cid) {
  return lines(await quiet('ps', '-aq', '--filter', `label=io.sbuild.clone=${cid}`));
}

/** The container's image ID, language label, /repo read-only, tmpfs paths and volume mounts. */
export function containerFacts(inspect) {
  const mounts = inspect.Mounts ?? [];
  const repo = mounts.find((m) => m.Destination === '/repo');
  return {
    image: inspect.Image,
    lang: inspect.Config?.Labels?.['io.sbuild.lang'],
    repoReadOnly: repo !== undefined && repo.RW === false,
    tmpfs: [...Object.keys(inspect.HostConfig?.Tmpfs ?? {}), ...mounts.filter((m) => m.Type === 'tmpfs').map((m) => m.Destination)],
    volumes: mounts.filter((m) => m.Type === 'volume').map((m) => ({ name: m.Name, at: m.Destination })),
  };
}

async function factsOf(cid) {
  const found = await cloneContainers(cid);
  if (found.length !== 1) return undefined;
  const inspect = await quiet('container', 'inspect', found[0]);
  return inspect === undefined ? undefined : containerFacts(JSON.parse(inspect)[0]);
}

// ---- the editor -------------------------------------------------------------------------------------------------

const harnessLog = (ctx) => readLog(join(M3B_WORK, `${ctx.profile}.jsonl`));

function readLog(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}

/** Failed steps (index:step, once each), the prompts and the error prompts shown, in order. */
export function logSummary(entries) {
  const failed = [...new Set(entries.filter((e) => e.type === 'step' && e.ok === false).map((e) => `${e.index}:${e.step}`))];
  const prompts = entries.filter((e) => e.type === 'prompt').map((e) => e.id);
  const errors = entries.filter((e) => e.type === 'prompt' && e.kind === 'message' && e.severity === 'error').map((e) => e.id);
  return { failed, prompts, errors, done: entries.find((e) => e.type === 'queueDone'), invalid: entries.find((e) => e.type === 'queueInvalid') };
}

const m3b = (...args) => run(process.execPath, [M3B, ...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });

/** As `--start-min` of m3b.mjs launch: the harness logs its activation seconds after the window opens. */
export const START_LIMIT_MS = 10 * 60_000;
const QUEUE_LIMIT_MS = 240 * 60_000;

/** Why the driver stops following a queue, or undefined while it goes on. `stopped`: a mark's check ended the session. */
export function queueOver(entries, { elapsedMs, stopped }) {
  const s = logSummary(entries);
  if (s.invalid !== undefined) return 'refused';
  if (s.done !== undefined) return 'done';
  if (stopped) return 'stopped';
  if (harnessEntries(entries).length === 0 && elapsedMs > START_LIMIT_MS) return 'notStarted';
  return elapsedMs > QUEUE_LIMIT_MS ? 'timeout' : undefined;
}

/**
 * Runs one queue in the editor and handles each `mark` as the queue logs it. `atMark` may return 'stop' (E13: the
 * trigger ended the session, so the queue never finishes). The editor is closed afterwards.
 */
async function runQueue(file, ctx) {
  const log = join(M3B_WORK, `${ctx.profile}.jsonl`);
  await m3b('launch', '--profile', ctx.profile, '--queue', join(QUEUES, file), '--clone', ctx.clone, '--no-wait', ...(ctx.a11y ? ['--a11y'] : []), ...(ctx.keepBehind ? ['--keep-behind'] : []));
  const startedAt = Date.now();
  const seen = new Set();
  let stopped = false;
  for (;;) {
    for (const e of readLog(log).filter((x) => x.type === 'step' && x.step === 'mark' && x.ok === true)) {
      if (seen.has(e.index)) continue;
      seen.add(e.index);
      ctx.markAt = Date.parse(e.ts);
      const outcome = await atMark(e.label, ctx).catch((err) => {
        record({ id: `${e.label} check`, pass: false, note: `the check failed: ${err instanceof Error ? err.name : 'error'}` });
        return undefined;
      });
      if (outcome === 'stop') stopped = true;
      // A look's wait is the step after its mark, logged when it ends: if it has, the queue may have changed what was checked.
      if (readLog(log).some((x) => x.type === 'step' && x.index === e.index + 1 && x.step === 'wait')) {
        record({ id: `${e.label} checked in time`, pass: false, note: 'the queue went on before the check ended' });
      }
    }
    const entries = readLog(log);
    const s = logSummary(entries);
    const over = queueOver(entries, { elapsedMs: Date.now() - startedAt, stopped });
    if (over !== undefined) {
      // The window watch looks once more when the queue is done, and has to find the editor then.
      for (let i = 0; over === 'done' && i < 15 && !windowWatchOver(readLog(log)); i++) await sleep(1_000);
      await m3b('close-editor', '--profile', ctx.profile).catch(() => undefined);
      // Steps the scenario's after-hook judges do not fail the queue here (the queue then ends not ok).
      const judged = new Set(SCENARIOS[ctx.scenario]?.judged ?? []);
      const own = s.failed.filter((f) => !judged.has(f.slice(f.indexOf(':') + 1)));
      const doneOk = s.done?.ok === true || (s.done !== undefined && s.failed.length > 0 && own.length === 0);
      const pass = s.invalid === undefined && own.length === 0 && (stopped || doneOk);
      const failed = s.failed.length > 0 ? ` (${s.failed.join(', ')})` : '';
      const byDriver = s.failed.length > own.length ? `, judged by the driver ${s.failed.length - own.length}` : '';
      record({ id: `${ctx.scenario} ${file}`, pass, note: `failed ${s.failed.length}${failed}${byDriver}, ended by ${over}; ${windowLine(readLog(log))}` });
      if (!pass && writesYaml(file)) say('the queue may have stopped before writing schrodinger.yml back: import a new clone before the next scenario');
      return s;
    }
    await sleep(2_000);
  }
}

/** Whether a queue rewrites the clone's schrodinger.yml (a queue that fails midway leaves its version there). */
export function writesYaml(file) {
  return queueTemplates()[file].steps.some((s) => s.step === 'writeFile' && s.path === 'schrodinger.yml');
}

/**
 * How many channel logs (one per window's extension host) have a language tools check that found tools missing
 * before the session's end began. A check that ends after it shows no notice.
 */
export function toolChecksBeforeEnd(texts) {
  let n = 0;
  for (const text of texts) {
    const check = text.search(/\] language tools check: [1-9]\d* missing$/m);
    const end = text.search(/\] ending the editing session:/);
    if (check !== -1 && (end === -1 || check < end)) n++;
  }
  return n;
}

/** The SchrodingerBuild output channel logs of a profile written since `sinceMs`. */
function channelLogs(profile, sinceMs) {
  return channelLogFiles(profile, sinceMs).join('\n');
}

/** Each SchrodingerBuild output channel log of a profile written since `sinceMs`, one per extension host. */
function channelLogFiles(profile, sinceMs) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (/SchrodingerBuild\.log$/.test(e.name) && statSync(abs).mtimeMs >= sinceMs) out.push(readFileSync(abs, 'utf8'));
    }
  };
  const logs = join(PROFILES, `${profile}-ud`, 'logs');
  if (existsSync(logs)) walk(logs);
  return out;
}

// ---- the checks at each mark ------------------------------------------------------------------------------------

async function atMark(label, ctx) {
  if (label === 'e13-ready') return e13(ctx);
  if (label === 'e12-building') return e12Cancel(ctx);
  const images = await targetImages(ctx.projectId);
  const overlays = ids(images, 'sbuild-devenv');
  const local = label === 'e5-dismissed' || label === 'e12-stopped';
  const f = local ? undefined : await factsOf(ctx.cloneId);
  const onOverlay = f !== undefined && overlays.includes(f.image);
  switch (label) {
    case 'e1-running':
      record({
        id: 'E1 container',
        pass: f !== undefined && f.lang === 'cpp' && onOverlay && f.repoReadOnly && f.tmpfs.includes('/cache/deps'),
        note: f === undefined ? 'no container' : `lang cpp ${f.lang === 'cpp'}, overlay ${onOverlay}, /repo ro ${f.repoReadOnly}, cache tmpfs ${f.tmpfs.includes('/cache/deps')}`,
      });
      return;
    case 'e3-second': {
      const same = ['sbuild-env', 'sbuild-devenv'].every((k) => JSON.stringify(ids(images, k)) === JSON.stringify(ids(ctx.imagesBefore, k)));
      record({ id: 'E3 second start builds nothing', pass: same && onOverlay, note: `env ${ids(images, 'sbuild-env').length}, overlay ${overlays.length}, same ${same}` });
      ctx.imagesAtSecond = images;
      return;
    }
    case 'e3-changed': {
      const env = ids(images, 'sbuild-env').length - ids(ctx.imagesAtSecond ?? [], 'sbuild-env').length;
      const overlay = overlays.length - ids(ctx.imagesAtSecond ?? [], 'sbuild-devenv').length;
      record({ id: 'E3 one byte makes a new env tag and overlay', pass: env === 1 && overlay === 1 && onOverlay, note: `env +${env}, overlay +${overlay}, runs it ${onOverlay}` });
      return;
    }
    case 'e7-default':
    case 'e10-default':
    case 'e10-command': {
      const want = await quiet('image', 'inspect', '--format', '{{.Id}}', `sbuild-dev-cpp:${ctx.uiVersion}`);
      record({ id: `${label} default image`, pass: f !== undefined && want !== undefined && f.image === want, note: `container ${f !== undefined}` });
      return;
    }
    case 'e7-custom':
    case 'e5-image-ref': {
      const want = await quiet('image', 'inspect', '--format', '{{.Id}}', CUSTOM_IMAGE);
      record({ id: `${label} changed image`, pass: f !== undefined && want !== undefined && f.image === want, note: `container ${f !== undefined}` });
      return;
    }
    case 'e10-target':
      record({ id: 'E10 the fixed target opens on its overlay', pass: onOverlay && f.tmpfs.includes('/cache/deps'), note: `overlay ${onOverlay}` });
      return;
    case 'e8-caches': {
      const dev = f?.volumes.find((v) => v.name === `sbuild-devcache-${ctx.projectId.slice(0, 8)}-pip`);
      const deps = f?.tmpfs.includes('/cache/deps') === true;
      const apart = dev !== undefined && dev.at !== '/cache/deps';
      record({ id: 'E8 both caches', pass: onOverlay && deps && apart, note: `overlay ${onOverlay}, dev cache volume ${dev !== undefined}, build cache tmpfs ${deps}` });
      return;
    }
    case 'e5-dismissed':
      record({ id: 'E5 dismissed starts nothing (A2)', pass: (await cloneContainers(ctx.cloneId)).length === 0 });
      return;
    case 'e11-checked': {
      const planted = Date.parse(harnessLog(ctx).find((e) => e.type === 'step' && e.label === 'e11-plant' && e.ok === true)?.ts ?? '');
      const after = [...channelLogs(ctx.profile, ctx.queueStartMs).matchAll(/^\[([^\]]+)\] host forwarding cleanup \(check\)(.*)$/gm)].filter((m) => Date.parse(m[1]) > planted);
      const clean = after.filter((m) => /^: removed \d+, left 0\s*$/.test(m[2])).length;
      const name = (await cloneContainers(ctx.cloneId))[0];
      const age = name === undefined ? undefined : await quiet('exec', '-e', 'PATH=/usr/bin:/bin', name, '/bin/sh', '-c', 'echo $(( $(date +%s) - $(stat -c %Y /run/sbuild/alive) ))');
      const pass = Number.isFinite(planted) && clean >= 3 && clean === after.length && Number(age) < 60;
      record({ id: 'E11 cleanups and liveness on the real tools', pass, note: `cleanups after the plant ${clean} of ${after.length}, alive age ${age ?? '-'} s` });
      return;
    }
    case 'e12-stopped': {
      const builds = await envBuildProcesses();
      const running = await slowRuns();
      const left = (await cloneContainers(ctx.cloneId)).length;
      const shownAt = Date.parse(harnessLog(ctx).find((e) => e.type === 'prompt' && e.id === 'devTargetBuildFailed')?.ts ?? '');
      const timely = e12Timely({ noCancel: ctx.noCancel, buildingAt: ctx.buildingAt, cancelAt: ctx.cancelAt, shownAt });
      const since = ctx.noCancel ? `${shownAt - ctx.buildingAt} ms after the start` : `${ctx.cancelAt === undefined ? 'no cancel' : `${shownAt - ctx.cancelAt} ms after the cancel`}`;
      const ranBefore = ctx.slowRunsBefore >= 1;
      record({ id: `E12 the ${ctx.noCancel ? 'limit' : 'cancel'} ended the build and nothing started`, pass: Number.isFinite(shownAt) && timely && ranBefore && builds === 0 && running === 0 && left === 0, note: `stop shown ${since}, slow RUN before ${ctx.slowRunsBefore}, after ${running}, docker build processes ${builds}, containers ${left}` });
      return;
    }
    default:
      if (label.startsWith('e5-default-')) {
        const want = await quiet('image', 'inspect', '--format', '{{.Id}}', `sbuild-dev-cpp:${ctx.uiVersion}`);
        record({ id: `E5 ${label.slice('e5-default-'.length)} opens the default image`, pass: f !== undefined && want !== undefined && f.image === want, note: `container ${f !== undefined}` });
        return;
      }
      say(`mark ${label}: nothing to check`);
  }
}

/** E12: the build has started (the env image of `slow` takes an hour); press the progress notice's Cancel. */
async function e12Cancel(ctx) {
  // The mark's own time, logged just before the start: the driver sees it up to a poll later (Bugbot).
  ctx.buildingAt = Number.isFinite(ctx.markAt) ? ctx.markAt : Date.now();
  // Only once BuildKit runs the slow RUN: then the cancel (or the limit) has a running build step to end.
  const until = Date.now() + 180_000;
  ctx.slowRunsBefore = 0;
  while (Date.now() < until && !((ctx.slowRunsBefore = await slowRuns()) >= 1)) await sleep(3_000);
  if (ctx.noCancel) {
    say('E12: no cancel; the start must stop at the 30 min limit');
    return;
  }
  ctx.cancelAt = Date.now();
  await cancel(ctx.profile);
}

/** The env build's time limit (packages/ext-ui/src/target-image.ts). */
export const ENV_BUILD_LIMIT_MS = 30 * 60_000;

/**
 * E12: whether the stop came from the cancel (within 2 min after the press, never before it) or, with no cancel,
 * from the 30 min limit (30–33 min after the mark logged just before the start). The build itself takes an hour.
 */
export function e12Timely({ noCancel, buildingAt, cancelAt, shownAt }) {
  if (!Number.isFinite(shownAt)) return false;
  if (noCancel) return Number.isFinite(buildingAt) && shownAt - buildingAt >= ENV_BUILD_LIMIT_MS && shownAt - buildingAt <= ENV_BUILD_LIMIT_MS + 180_000;
  return Number.isFinite(cancelAt) && shownAt >= cancelAt && shownAt - cancelAt <= 120_000;
}

/** The RUN of the fixture's slow.Dockerfile, the env build E12 ends. */
export const SLOW_RUN = 'sleep 3600';

/**
 * How many processes of the Docker VM run SLOW_RUN (BuildKit runs the build steps there), read from /proc in a
 * container of the fixture's base image with the VM's PID namespace. Not BuildKit's history: a build cancelled
 * through its client keeps the status Running there (Cursor measurement, 2026-12-18). NaN if it cannot be read.
 */
async function slowRuns() {
  const base = /^FROM\s+(\S+)/m.exec(readFileSync(join(FIXTURE, 'variants', 'slow.Dockerfile'), 'utf8'))?.[1] ?? fail('slow.Dockerfile: FROM');
  const script = `n=0; for p in /proc/[0-9]*; do [ "$(tr '\\0' ' ' 2>/dev/null < "$p/cmdline")" = '${SLOW_RUN} ' ] && n=$((n+1)); done; echo "$n"`;
  const out = await quiet('run', '--rm', '--label', 'project=SchrodingerBuild', '--network', 'none', '--pid=host', '--ulimit', 'core=1', base, 'sh', '-c', script);
  return out === undefined ? Number.NaN : Number(out.trim());
}

/**
 * Build processes of an env image on this PC (the product's, by their `sbuild-env-` tag): `docker build` and the
 * buildx plugin it starts. Ending docker.exe alone leaves the plugin, and BuildKit goes on (Cursor measurement).
 */
async function envBuildProcesses() {
  const script = "@(Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'docker.exe' -or $_.Name -eq 'docker-buildx.exe') -and $_.CommandLine -match ' build ' -and $_.CommandLine -match 'sbuild-env-' }).Count";
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
  return Number(stdout.trim());
}

/** Presses the Cancel of the editor's progress notice through UI Automation (the window runs with --a11y). */
async function cancel(profile) {
  const ud = join(PROFILES, `${profile}-ud`).replaceAll("'", "''");
  const script = [
    'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
    `$ud = '${ud}'`,
    "$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($ud) -and $_.Name -match '^(Code|Cursor)\\.exe$' })",
    '$root = [Windows.Automation.AutomationElement]::RootElement',
    '$isButton = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)',
    '$pressed = 0',
    'foreach ($p in $procs) {',
    '  $mine = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$p.ProcessId)',
    '  foreach ($w in $root.FindAll([Windows.Automation.TreeScope]::Children, $mine)) {',
    "    foreach ($b in $w.FindAll([Windows.Automation.TreeScope]::Descendants, $isButton)) { if ($b.Current.Name -in @('Cancel', '취소')) { $b.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke(); $pressed++ } }",
    '  }',
    '}',
    'Write-Output $pressed',
  ].join('\n');
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
  record({ id: 'E12 cancel pressed', pass: Number(stdout.trim()) === 1, note: `buttons pressed ${stdout.trim()}` });
}

/** E13: the trigger, then the container's removal timed against B5's limit; the trigger is undone after. */
async function e13(ctx) {
  const trigger = ctx.trigger;
  if (!(trigger in E13_LIMITS_MS)) fail('E13 needs --trigger revoke|server|kill');
  const t0 = Date.now();
  if (trigger === 'revoke') await run(process.execPath, [ONPREM, 'admin', 'disable', 'dev1'], { windowsHide: true });
  else if (trigger === 'server') await run('docker', ['compose', '-p', 'sbuild-e2e', 'stop', 'server'], { windowsHide: true });
  else await m3b('kill-editor', '--profile', ctx.profile);
  const limit = E13_LIMITS_MS[trigger];
  let gone;
  while (Date.now() - t0 < limit * 2) {
    if ((await cloneContainers(ctx.cloneId)).length === 0) {
      gone = Date.now() - t0;
      break;
    }
    await sleep(1_000);
  }
  record({ id: `E13 ${trigger}`, pass: gone !== undefined && gone <= limit, note: `gone ${gone ?? 'not'} ms after the trigger, limit ${limit} ms` });
  if (trigger === 'revoke') await run(process.execPath, [ONPREM, 'admin', 'enable', 'dev1'], { windowsHide: true });
  if (trigger === 'server') await run('docker', ['compose', '-p', 'sbuild-e2e', 'start', 'server'], { windowsHide: true });
  return 'stop';
}

// ---- after the queues -------------------------------------------------------------------------------------------

async function m3a() {
  return import(pathToFileURL(join(ROOT, 'scripts', 'e2e', 'm3a.mjs')).href);
}

/** The CLI on the host clone, sealing into a folder it removes after. Only the exit code and whether its output had the canary are kept. */
async function cli(args, clone) {
  const { readAccounts, startCli } = await m3a();
  const out = join(OUT_DIR, 'm13-out');
  mkdirSync(out, { recursive: true });
  try {
    const c = startCli([...args, '--out', out], clone, readAccounts().dev1, 'dev1');
    const code = await c.exit;
    return { code, canary: c.out().includes(CANARY) || c.err().includes(CANARY) };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

async function after(kind, ctx, summaries) {
  if (kind === 'cliReuse') {
    const before = ids(await targetImages(ctx.projectId), 'sbuild-env');
    const r = await cli(['build', 'app'], ctx.clone);
    const now = ids(await targetImages(ctx.projectId), 'sbuild-env');
    record({ id: 'E3 sbuild build reuses the editor env image', pass: r.code === 0 && JSON.stringify(before) === JSON.stringify(now), note: `exit ${r.code}, env images ${before.length} -> ${now.length}` });
  } else if (kind === 'oneToolNotice') {
    const shown = summaries.flatMap((s) => s.prompts).filter((id) => id === 'languageToolsMissing').length;
    // The second bare session proves "not again" only if its check ended before that session did (Bugbot).
    const checked = toolChecksBeforeEnd(channelLogFiles(ctx.profile, ctx.queueStartMs));
    record({ id: 'E4 one tool notice', pass: shown === 1 && checked >= 2, note: `shown ${shown}, sessions whose check found tools missing before their end ${checked}` });
  } else if (kind === 'stopsInOrder') {
    const want = E5_CASES.map((c) => c.stop);
    const shown = summaries.flatMap((s) => s.errors).filter((id) => want.includes(id));
    record({ id: 'E5 every stop in order', pass: JSON.stringify(shown) === JSON.stringify(want), note: `shown ${shown.length} of ${want.length}` });
  } else if (kind === 'cliBroken') {
    const r = await cli(['build', 'broken'], ctx.clone);
    record({ id: 'E6 sbuild build shows the build output', pass: r.code !== 0 && r.canary, note: `exit ${r.code}, canary in its output ${r.canary}` });
    const { scanTree } = await m3a();
    const logs = join(PROFILES, `${ctx.profile}-ud`, 'logs');
    const s = existsSync(logs) ? await scanTree(logs, CANARY) : { hits: 0, files: 0, unreadable: 0 };
    record({ id: 'E6 no canary in the editor logs', pass: s.hits === 0 && s.files > 0, note: `files ${s.files}, hits ${s.hits}, unreadable ${s.unreadable}` });
  } else if (kind === 'scan') {
    await scan(ctx);
  }
}

/** E9 for the Dockerfile canary over every root of E9_ROOTS. The harness canaries are the scan queue's. */
async function scan(ctx) {
  const v = harnessScanVerdict(harnessLog(ctx).findLast((e) => e.type === 'step' && e.step === 'secretScan'));
  record({ id: 'E9 source canaries (harness scan)', pass: v.pass, note: `hits ${v.hits}: in the editor's own records (M3-B D5) ${v.accepted} in ${v.files} files, elsewhere ${v.other}; failed targets ${v.failedTargets}, unreadable ${v.unreadable}` });
  const { scanTree, scanCommand } = await m3a();
  const base = { temp: tmpdir(), localAppData: process.env.LOCALAPPDATA ?? fail('no LOCALAPPDATA'), clone: resolve(ctx.clone) };
  const editor = JSON.parse(readFileSync(join(PROFILES, `${ctx.profile}.json`), 'utf8')).editor;
  let hits = 0;
  for (const root of E9_ROOTS) {
    if (root.kind === 'tree') {
      const path = root.rel === '' ? base[root.base] : join(base[root.base], root.rel);
      if (!existsSync(path)) {
        record({ id: `E9 ${root.label}`, pass: root.optional === true, note: 'not there' });
        continue;
      }
      const r = await scanTree(path, CANARY);
      hits += r.hits;
      record({ id: `E9 ${root.label}`, pass: r.hits === 0 && r.unreadable === 0 && r.files > 0, note: `hits ${r.hits}, files ${r.files}, unreadable ${r.unreadable}` });
    } else if (root.kind === 'volume') {
      const name = root.volume.replace('{editor}', editor).replace('{p8}', ctx.projectId.slice(0, 8));
      if ((await quiet('volume', 'inspect', name)) === undefined) {
        record({ id: `E9 ${root.label}`, pass: false, note: 'no such volume' });
        continue;
      }
      const argv = ['docker', 'run', '--rm', '--label', 'project=SchrodingerBuild', '--network', 'none', '-v', `${name}:/v:ro`, 'busybox:glibc', 'tar', '-C', '/v', '-cf', '-', '.'];
      const r = await scanCommand(argv, CANARY);
      hits += r.hits;
      record({ id: `E9 ${root.label}`, pass: r.hits === 0 && r.code === 0, note: `hits ${r.hits}, bytes ${r.bytes}, exit ${r.code}` });
    } else {
      const overlays = (await targetImages(ctx.projectId)).filter((i) => i.kind === 'sbuild-devenv');
      if (overlays.length === 0) record({ id: 'E9 overlay own content and config', pass: false, note: 'no overlay image' });
      for (const overlay of overlays) {
        const r = await overlayScan(overlay.ref, scanCommand);
        hits += r.hits;
        record({ id: 'E9 overlay own content and config', pass: r.hits === 0 && r.failed === 0, note: `hits ${r.hits}, parts ${r.parts}, failed ${r.failed}` });
      }
    }
  }
  record({ id: 'E9 total', pass: hits === 0, note: `hits ${hits}; left out: ${SCAN_EXCLUDED.join(', ')}` });
}

/**
 * Where the editor keeps the source canaries by itself (docs/operations/plaintext-locations.md, M3-B D5): test names
 * in its test results, debug keys in the workspace state DB. Paths as the harness logs them, under the e2e folder.
 */
export const D5_STORES = [
  { value: 'canaryTest', path: /^profiles\/[^/]+-ud\/User\/workspaceStorage\/[0-9a-f]{32}\/testResults\/[^/]+\.json$/ },
  { value: 'canaryDebug', path: /^profiles\/[^/]+-ud\/User\/workspaceStorage\/[0-9a-f]{32}\/state\.vscdb(\.backup|-wal)?$/ },
];

/**
 * E9's verdict on the harness's `secretScan` (the source canaries, which only the harness knows): every hit is in a
 * D5 store for that canary, in a file's content (not its name), and every target was read: a target with an error
 * (a command's Timeout, SpawnFailed or ExitCode, a missing folder) fails, except a missing optional root. Hits without
 * a logged location count as elsewhere.
 */
export function harnessScanVerdict(step) {
  const v = { pass: false, hits: 0, accepted: 0, other: 0, files: 0, unreadable: 0, failedTargets: 0 };
  if (step === undefined || !Array.isArray(step.targets)) return v;
  const optional = new Set(E9_ROOTS.filter((r) => r.optional === true).map((r) => r.label));
  const sum = (hits) => Object.values(hits ?? {}).reduce((a, n) => a + n, 0);
  for (const t of step.targets) {
    v.hits += sum(t.hits);
    v.unreadable += t.unreadable ?? 0;
    if (t.error !== undefined && !(t.error === 'NotFound' && optional.has(t.label))) v.failedTargets++;
    for (const l of t.locations ?? []) {
      const d5 = l.name === false && Object.entries(l.hits).every(([k, n]) => n === 0 || D5_STORES.some((s) => s.value === k && s.path.test(l.path)));
      if (d5 && sum(l.hits) > 0) {
        v.accepted += sum(l.hits);
        v.files++;
      }
    }
  }
  v.other = v.hits - v.accepted;
  v.pass = v.other === 0 && v.failedTargets === 0;
  return v;
}

/**
 * The overlay's own layers hold OVERLAY_OWN_PATHS and nothing else, so they are read from a container made from it
 * and never started (`docker cp … -` streams a tar), and its config from `inspect` and `history`.
 */
async function overlayScan(ref, scanCommand) {
  const name = `sbuild-e2e-m13-scan-${process.pid}`;
  await docker('create', '--name', name, '--label', 'project=SchrodingerBuild', '--network', 'none', ref, '/bin/true');
  let hits = 0;
  let failed = 0;
  try {
    const parts = [...OVERLAY_OWN_PATHS.map((p) => ['docker', 'cp', `${name}:${p}`, '-']), ['docker', 'image', 'inspect', ref], ['docker', 'history', '--no-trunc', ref]];
    for (const argv of parts) {
      const r = await scanCommand(argv, CANARY);
      hits += r.hits;
      if (r.code !== 0) failed++;
    }
    return { hits, failed, parts: parts.length };
  } finally {
    await quiet('rm', '-f', name);
  }
}

// ---- prepare, clean, queues -------------------------------------------------------------------------------------

function uiVersion() {
  return JSON.parse(readFileSync(join(ROOT, 'packages', 'ext-ui', 'package.json'), 'utf8')).version;
}

function projectId() {
  const accounts = existsSync(ACCOUNTS_FILE) ? JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8')) : {};
  if (typeof accounts.projectId !== 'string') fail('no project ID in accounts.json; run node scripts/e2e/onprem.mjs up first');
  return accounts.projectId.toLowerCase();
}

async function cloneId(clone) {
  const { stdout } = await run('git', ['-C', resolve(clone), 'config', '--local', 'sbuild.cloneId']).catch(() => ({ stdout: '' }));
  const id = stdout.trim().toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(id)) fail('the clone has no sbuild.cloneId yet; run `run import` first');
  return id;
}

/** E5 and E7's changed image: the default C/C++ image with one label more, so its ID differs. */
async function prepare() {
  const base = `sbuild-dev-cpp:${uiVersion()}`;
  if ((await quiet('image', 'inspect', base)) === undefined) fail(`no ${base}; run import first`);
  const child = spawn('docker', ['build', '-q', '-t', CUSTOM_IMAGE, '--label', 'project=SchrodingerBuild', '-'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  child.stdin.end(`FROM ${base}\nLABEL io.sbuild.e2e=m13-custom\n`);
  const code = await new Promise((r) => child.on('close', (c) => r(c ?? -1)));
  if (code !== 0) fail(`building ${CUSTOM_IMAGE} failed (exit ${code})`);
  say(`built ${CUSTOM_IMAGE}`);
}

async function clean() {
  const pid = projectId();
  const containers = [
    ...lines(await quiet('ps', '-aq', '--filter', `label=io.sbuild.project=${pid}`)),
    ...lines(await quiet('ps', '-aq', '--filter', 'name=^sbuild-e2e-m13-scan-')),
  ];
  if (containers.length > 0) await quiet('rm', '-f', ...containers);
  const refs = [...(await targetImages(pid)).map((i) => i.ref), CUSTOM_IMAGE];
  for (const ref of refs) await quiet('image', 'rm', ref);
  // The editor's dependency caches, and the build caches of the measured `sbuild build` runs (project label and
  // kind cache, as m12.mjs: the CLI's build and run tmpfs volumes carry the same project label).
  const volumes = [
    ...new Set([
      ...lines(await quiet('volume', 'ls', '-q', '--filter', `name=sbuild-devcache-${pid.slice(0, 8)}-`)),
      ...lines(await quiet('volume', 'ls', '-q', '--filter', `label=io.sbuild.project=${pid}`, '--filter', 'label=io.sbuild.kind=cache')),
    ]),
  ];
  for (const v of volumes) await quiet('volume', 'rm', v);
  // Only this project's BuildKit records and the changed image's (they keep each Dockerfile).
  const ours = new RegExp(`io\\.sbuild\\.project\\s+${pid}|${CUSTOM_IMAGE.split(':')[0]}`);
  const records = buildRecordsText(await removeBuildRecords(docker, (text) => ours.test(text)));
  say(`removed ${containers.length} container(s), up to ${refs.length} image tag(s), ${volumes.length} cache volume(s), ${records}`);
}

function writeQueues() {
  mkdirSync(QUEUES, { recursive: true });
  const all = queueTemplates();
  for (const [file, q] of Object.entries(all)) writeFileSync(join(QUEUES, file), `${JSON.stringify(q, null, 2)}\n`);
  writeFileSync(join(FIXTURE, 'schrodinger.yml'), appYaml());
  say(`wrote ${Object.keys(all).length} queues and the fixture's schrodinger.yml`);
}

// ---- main -------------------------------------------------------------------------------------------------------

async function main() {
  const [command, scenario] = process.argv.slice(2);
  const { values: o } = parseArgs({
    args: process.argv.slice(command === 'run' ? 4 : 3),
    options: { profile: { type: 'string' }, clone: { type: 'string' }, trigger: { type: 'string' }, 'no-cancel': { type: 'boolean' }, 'keep-behind': { type: 'boolean' } },
    strict: true,
  });
  mkdirSync(OUT_DIR, { recursive: true });
  if (command === 'queues') return writeQueues();
  if (command === 'prepare') return prepare();
  if (command === 'clean') return clean();
  if (command !== 'run') fail('usage: see the head of scripts/e2e/m13.mjs');
  const s = SCENARIOS[scenario] ?? fail(`unknown scenario ${scenario}; one of ${Object.keys(SCENARIOS).join(', ')}`);
  const ctx = {
    scenario,
    profile: o.profile ?? fail('--profile'),
    clone: o.clone ?? fail('--clone'),
    trigger: o.trigger,
    noCancel: o['no-cancel'] === true,
    keepBehind: o['keep-behind'] === true,
    a11y: s.a11y === true,
    projectId: projectId(),
    uiVersion: uiVersion(),
  };
  ctx.cloneId = scenario === 'import' ? undefined : await cloneId(ctx.clone);
  ctx.imagesBefore = await targetImages(ctx.projectId);
  if (s.before === 'forgetToolNotices') await forgetToolNotices(ctx.profile);
  if (s.before === 'noSlowRun') {
    // A slow RUN left from an earlier build would count as this build's (Bugbot): start only from none.
    const left = await slowRuns();
    if (left !== 0) fail(`E12: ${left} slow RUN(s) already run in the Docker VM; end that build first`);
  }
  const summaries = [];
  for (const file of s.queues) {
    ctx.queueStartMs = Date.now();
    summaries.push(await runQueue(file, ctx));
  }
  if (s.after !== undefined) await after(s.after, ctx, summaries);
  if (ctx.cloneId !== undefined && scenario !== 'E13') {
    const left = (await cloneContainers(ctx.cloneId)).length;
    const probes = lines(await quiet('ps', '-aq', '--filter', `name=sbuild-probe-${ctx.cloneId.slice(0, 8)}-`)).length;
    const pins = ids(await targetImages(ctx.projectId), 'sbuild-envpin').length;
    record({ id: `${scenario} nothing left`, pass: left === 0 && probes === 0 && pins === 0, note: `containers ${left}, probes ${probes}, pins ${pins}` });
  }
  say(`${results.pass} PASS, ${results.fail} FAIL`);
  if (results.fail > 0) process.exitCode = 3;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => fail(err instanceof Error ? `${err.name}: ${err.message}` : String(err)));
}
