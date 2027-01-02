import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { IMAGE_DIRS, LANGS } from '../scripts/lib/languages.mjs';
import { TOOL_CHECKS, checkScope } from './image-checks.mjs';

const plain = (checks) => checks.map(([args, expect]) => [args, expect.source, expect.flags]);
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

test('the offline mirror guide names the pinned bases of the image Dockerfiles, and no other', () => {
  const bases = IMAGE_DIRS.filter((dir) => dir !== 'common').flatMap((dir) => {
    const found = [...read(`images/${dir}/Dockerfile`).matchAll(/^(?:FROM |COPY --from=)(\S+:\S+)/gm)].map((m) => m[1]).filter((ref) => ref !== '${BASE_IMAGE}');
    assert.ok(found.length > 0, dir);
    return found;
  });
  for (const base of bases) assert.match(base, /@sha256:[0-9a-f]{64}$/);
  const guide = read('docs/operations/offline-mirror.md');
  assert.deepEqual([...new Set([...guide.matchAll(/[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}/g)].map((m) => m[0]))].sort(), [...new Set(bases)].sort());
  const snapshot = /http:\/\/snapshot\.debian\.org\/archive\/debian\/\d{8}T\d{6}Z/.exec(read('images/dev-target/Dockerfile'));
  assert.ok(snapshot !== null && guide.includes(snapshot[0]));
});

test('the Go image, the guard, the example and the guides name one Go line', () => {
  const [, line] = /^FROM golang:(\d+\.\d+)-bookworm@/m.exec(read('images/dev-go/Dockerfile'));
  for (const mod of ['packages/cli/guard/go.mod', 'examples/go/go.mod', 'scripts/e2e/fixtures/m3b/go/go.mod']) assert.equal(/^go (\S+)$/m.exec(read(mod))?.[1], line, mod);
  assert.equal(/^FROM golang:(\d+\.\d+)-alpine@/m.exec(read('examples/go/build.Dockerfile'))?.[1], line);
  assert.ok(read('README.md').includes(`| Go | ${line} or later |`));
  assert.ok(read('README.ko.md').includes(`| Go | ${line} 이상 |`));
});

test('there is a tool check list for every language and for no other', () => {
  assert.deepEqual(Object.keys(TOOL_CHECKS).sort(), [...LANGS].sort());
});

test('every language has at least one check, each a command and a pattern', () => {
  for (const lang of LANGS) {
    const checks = TOOL_CHECKS[lang];
    assert.ok(Array.isArray(checks) && checks.length > 0, `${lang} has checks`);
    for (const check of checks) {
      assert.equal(check.length, 2, `${lang}: [args, pattern]`);
      const [args, expect] = check;
      assert.ok(Array.isArray(args) && args.length > 0 && args.every((a) => typeof a === 'string'), `${lang}: args are strings`);
      assert.ok(expect instanceof RegExp, `${lang}: pattern is a RegExp`);
    }
  }
});

// The checks checkTools in test-images.mjs ran before they became data (M5-A Task 3).
test('go checks are the ones checkTools ran', () => {
  assert.deepEqual(plain(TOOL_CHECKS.go), [
    [['gopls', 'version'], 'v0\\.25\\.0\\b', ''],
    [['go', 'version'], '^go version go1\\.27\\b', 'm'],
    [['dlv', 'version'], '^Version: 1\\.28\\.0\\b', 'm'],
    [['bash', '-lc', 'command -v go'], '^\\/usr\\/local\\/go\\/bin\\/go$', 'm'],
    [['bash', '-lc', 'command -v gopls'], '^\\/go\\/bin\\/gopls$', 'm'],
    [['bash', '-lc', 'command -v dlv'], '^\\/usr\\/local\\/bin\\/dlv$', 'm'],
  ]);
});

test('python checks are the ones checkTools ran', () => {
  assert.deepEqual(plain(TOOL_CHECKS.python), [
    [['python3', '--version'], '^Python 3\\.12', 'm'],
    [['git', '--version'], '^git version', 'm'],
    [['bash', '-lc', 'command -v python3'], '^\\/usr\\/local\\/bin\\/python3$', 'm'],
  ]);
});

test('rust checks are the ones checkTools ran', () => {
  assert.deepEqual(plain(TOOL_CHECKS.rust), [
    [['bash', '-lc', 'command -v cargo'], '^\\/usr\\/local\\/cargo\\/bin\\/cargo$', 'm'],
    [['cargo', '--version'], '^cargo 1\\.88\\.', 'm'],
    [['rustup', 'component', 'list', '--installed'], '^rust-src\\b', 'm'],
    [['tini', '--version'], '^tini version', 'm'],
    // M8 design 5.1 and spike S2 (P2): the debug adapter entry script, LLVM 19, and the toolchain's display scripts.
    [['bash', '-lc', 'command -v lldb-dap'], '^\\/usr\\/local\\/bin\\/lldb-dap$', 'm'],
    [['lldb', '--version'], '^lldb version 19\\.', 'm'],
    [
      ['sh', '-c', 'test -f /usr/local/share/sbuild-rust-lldb/lldb_lookup.py && test -f /usr/local/share/sbuild-rust-lldb/lldb_commands && echo ok'],
      '^ok$',
      'm',
    ],
    // The first line exactly, so a CR the checker's trim() and a regex `$` would let through fails.
    [
      ['sh', '-c', `test -x /usr/local/bin/lldb-dap && awk 'NR == 1 { if ($0 == "#!/bin/sh") print "lf"; exit }' /usr/local/bin/lldb-dap`],
      '^lf$',
      'm',
    ],
  ]);
});

// M5 language design 4.
test("node checks are the design's", () => {
  assert.deepEqual(plain(TOOL_CHECKS.node), [
    [['node', '--version'], '^v26\\.', 'm'],
    [['npm', '--version'], '^11\\.', 'm'],
    [['bash', '-lc', 'command -v node'], '^\\/usr\\/local\\/bin\\/node$', 'm'],
    [['bash', '-lc', 'command -v npm'], '^\\/usr\\/local\\/bin\\/npm$', 'm'],
    [['tini', '--version'], '^tini version', 'm'],
  ]);
});

// M5 language design 3.3 and the M5-B2 plan's Global Constraints.
test("cpp checks are the design's", () => {
  assert.deepEqual(plain(TOOL_CHECKS.cpp), [
    [['clang', '--version'], 'clang version 19\\.', 'm'],
    [['clangd', '--version'], 'clangd version 19\\.', 'm'],
    [['cmake', '--version'], '^cmake version 3\\.31\\.', 'm'],
    [['ninja', '--version'], '^1\\.\\d+', 'm'],
    [['bash', '-lc', 'command -v clangd'], '^\\/usr\\/bin\\/clangd$', 'm'],
    [['bash', '-lc', 'command -v lldb-dap'], '^\\/usr\\/local\\/bin\\/lldb-dap$', 'm'],
    [['tini', '--version'], '^tini version', 'm'],
  ]);
});

// M5 language design 3.3 and the M5-B3 plan's Global Constraints.
test("java checks are the design's", () => {
  assert.deepEqual(plain(TOOL_CHECKS.java), [
    [['java', '--version'], '^openjdk 21\\.', 'm'],
    [['mvn', '--version'], '^Apache Maven 3\\.9\\.16 ', 'm'],
    [['bash', '-lc', 'command -v java'], '^\\/opt\\/java\\/openjdk\\/bin\\/java$', 'm'],
    [['bash', '-lc', 'command -v mvn'], '^\\/usr\\/bin\\/mvn$', 'm'],
    [['sh', '-c', 'printf "%s\\n" "$MAVEN_ARGS"'], '^-Daether\\.enhancedLocalRepository\\.split=true$', 'm'],
    [['tini', '--version'], '^tini version', 'm'],
  ]);
});

// M5 language design 3.3 and 7, and the M5-B4 plan's Global Constraints.
test("csharp checks are the plan's", () => {
  assert.deepEqual(plain(TOOL_CHECKS.csharp), [
    [['dotnet', '--version'], '^10\\.0\\.\\d+$', 'm'],
    [['bash', '-lc', 'command -v dotnet'], '^\\/usr\\/bin\\/dotnet$', 'm'],
    [['sh', '-c', 'printf "%s\\n" "$DOTNET_CLI_TELEMETRY_OPTOUT"'], '^1$', 'm'],
    [['sh', '-c', 'printf "%s\\n" "$NUGET_HTTP_CACHE_PATH"'], '^\\/root\\/\\.local\\/share\\/NuGet\\/http-cache$', 'm'],
    [['tini', '--version'], '^tini version', 'm'],
  ]);
});

// M15 Task 4: what one run of test-images.mjs builds and measures.
const ALL = ['go', 'python', 'rust'];

test('without arguments every language, the bind mount and the targets are measured', () => {
  assert.deepEqual(checkScope([], ALL), { langs: ALL, built: false, bindMount: true, targets: true });
});

test('--target measures the targets only, as image-contract.yml calls it', () => {
  assert.deepEqual(checkScope(['--target'], ALL), { langs: [], built: false, bindMount: false, targets: true });
});

test('--lang measures that one language and nothing else', () => {
  assert.deepEqual(checkScope(['--lang', 'python'], ALL), { langs: ['python'], built: false, bindMount: false, targets: false });
});

test('--built takes the image of --lang as it is, and has no meaning without it', () => {
  assert.deepEqual(checkScope(['--lang', 'rust', '--built'], ALL), { langs: ['rust'], built: true, bindMount: false, targets: false });
  for (const args of [['--built'], ['--target', '--built'], ['--bind-mount', '--built']]) assert.throws(() => checkScope(args, ALL), TypeError, args.join(' '));
});

test('--bind-mount measures the bind mount only', () => {
  assert.deepEqual(checkScope(['--bind-mount'], ALL), { langs: [], built: false, bindMount: true, targets: false });
});

test('a typing error measures nothing: it must not look like a full run', () => {
  const bad = [['--lang'], ['--lang', 'pyhton'], ['--lang', '--target'], ['--langs', 'go'], ['go'], ['--target', '--lang', 'go'], ['--lang', 'go', '--lang', 'rust'], ['--bind-mount', '--target'], ['']];
  for (const args of bad) assert.throws(() => checkScope(args, ALL), TypeError, args.join(' '));
});
