// The shape of ci.yml that nothing else would miss: a test file CI never runs, or a check that stopped being called,
// leaves CI green. The same for image-contract.yml, whose path list decides when it runs at all.
// release-workflows.test.mjs does the same for the release workflows.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, posix, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nodeTestFiles } from './run-node-tests.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The root has no YAML parser; @sbuild/ext-protocol depends on `yaml` (YAML 1.2, so `on` stays a string key).
const { parse } = createRequire(new URL('../packages/ext-protocol/package.json', import.meta.url))('yaml');
const ci = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).split('\0').filter((path) => path !== '');

test('the test job runs every node:test file through run-node-tests.mjs, always', () => {
  const steps = ci.jobs.test.steps.filter((step) => step.run === 'node scripts/run-node-tests.mjs');
  assert.equal(steps.length, 1);
  assert.equal(steps[0].if, undefined);
  assert.equal(steps[0]['continue-on-error'], undefined);
});

test('no job keeps its own list of node:test files', () => {
  const runs = Object.values(ci.jobs).flatMap((job) => job.steps.map((step) => step.run ?? ''));
  assert.deepEqual(runs.filter((run) => /--test\b|\.test\.mjs/.test(run)), []);
});

test('run-node-tests.mjs finds every tracked file that uses node:test', () => {
  const files = nodeTestFiles(ROOT);
  // A file under another name (`x.spec.mjs`, `x.test.js`) would run nowhere: rename it to *.test.mjs.
  const users = git('grep', '-lzE', `from ['"]node:test['"]|require\\(['"]node:test['"]\\)`, '--', '*.js', '*.mjs', '*.cjs', '*.ts', '*.mts', '*.cts');
  assert.ok(users.length > 0);
  assert.deepEqual(users.filter((path) => !files.includes(path)), []);
  assert.deepEqual(git('ls-files', '-z', '--', '*.test.mjs').filter((path) => !files.includes(path)), []);
  assert.ok(files.includes('scripts/ci-workflow.test.mjs'));
});

// The master rule set names these four as required checks. A job that is renamed never reports under its old name, and
// one that a condition skips, or that waits for a job that failed, counts as passed.
test('the required jobs keep their names and run on every change', () => {
  for (const id of ['test', 'server-image', 'cli-docker', 'linux-suite']) {
    const job = ci.jobs[id];
    assert.ok(job, id);
    assert.equal(job.name, undefined, id);
    assert.equal(job.if, undefined, id);
    assert.equal(job.needs, undefined, id);
    assert.equal(job['runs-on'], 'ubuntu-latest', id);
  }
  assert.deepEqual(ci.on, { push: { branches: ['master'] }, pull_request: null });
});

test('the Windows job type-checks everything, tests every package but the server, one at a time, and the scripts', () => {
  const job = ci.jobs['windows-suite'];
  assert.ok(job, 'windows-suite');
  assert.equal(job['runs-on'], 'windows-latest');
  assert.ok(job['timeout-minutes'] > 0 && job['timeout-minutes'] <= 30, `timeout-minutes ${job['timeout-minutes']}`);
  const runs = job.steps.map((step) => step.run).filter((run) => run !== undefined);
  assert.deepEqual(runs, [
    'corepack enable',
    'corepack pnpm install --frozen-lockfile',
    'corepack pnpm typecheck',
    'corepack pnpm --workspace-concurrency=1 --no-bail --filter "./packages/*" --filter "!@sbuild/server" test --reporter=verbose',
    'node scripts/run-node-tests.mjs',
  ]);
});

test('the test job checks the packaged VSIX, always', () => {
  for (const script of ['check-ws-version', 'check-dev-hooks', 'check-vsix-resources']) {
    const steps = ci.jobs.test.steps.filter((step) => step.run === `node scripts/${script}.mjs`);
    assert.equal(steps.length, 1, script);
    assert.equal(steps[0].if, undefined, script);
    assert.equal(steps[0]['continue-on-error'], undefined, script);
  }
});

test('the version rules run on pull requests and on the master push', () => {
  const steps = ci.jobs.test.steps.filter((step) => step.run?.startsWith('node scripts/check-ws-bump.mjs '));
  assert.deepEqual(steps, [
    { if: "github.event_name == 'pull_request'", run: 'node scripts/check-ws-bump.mjs "origin/$GITHUB_BASE_REF"' },
    { if: "github.event_name == 'push' && github.ref == 'refs/heads/master'", run: 'node scripts/check-ws-bump.mjs HEAD^1' },
  ]);
});

const CONTRACT = '.github/workflows/image-contract.yml';

/** A script and the files it loads when it starts: its relative imports, and what they read beside themselves. */
function loadedBy(file, found = new Set()) {
  if (found.has(file)) return found;
  found.add(file);
  if (!file.endsWith('.mjs')) return found;
  const text = readFileSync(resolve(ROOT, file), 'utf8');
  for (const [, rel] of text.matchAll(/(?:from |new URL\()'(\.\.?\/[^']+)'/g)) loadedBy(posix.join(posix.dirname(file), rel), found);
  return found;
}

test('the image contract runs by hand, and when what it measures changes', () => {
  const wf = parse(readFileSync(resolve(ROOT, CONTRACT), 'utf8'));
  // The images, the run arguments and the probe, the seccomp profile, the language list, the two examples the
  // targets are built from.
  const paths = [
    'images/**',
    'packages/ext-ui/src/container.ts',
    'packages/ext-ui/src/run-flags.json',
    'packages/ext-ui/src/target-image.ts',
    'packages/ext-ui/src/target-start.ts',
    'scripts/lib/seccomp*',
    'scripts/lib/seccomp/**',
    'scripts/lib/languages.mjs',
    'packages/ext-protocol/src/languages.json',
    'examples/cpp/build.Dockerfile',
    'examples/go/build.Dockerfile',
    CONTRACT,
  ];
  assert.deepEqual(wf.on, { push: { branches: ['master'], paths }, pull_request: { paths }, workflow_dispatch: null });
  // A renamed file would leave the job never started, not failed.
  for (const path of paths) assert.ok(existsSync(resolve(ROOT, path.replace(/(\/\*\*|\*)$/, (end) => (end === '*' ? '.mjs' : '')))), path);
  // Without one of its files the script fails at once, and a change to that file alone would not show it.
  const starts = (file) =>
    paths.some((path) => {
      if (path.endsWith('/**')) return file.startsWith(path.slice(0, -2));
      return path.endsWith('*') ? posix.dirname(file) === posix.dirname(path) && file.startsWith(path.slice(0, -1)) : file === path;
    });
  assert.deepEqual([...loadedBy('images/test-images.mjs')].filter((file) => !starts(file)), []);
  assert.deepEqual(wf.concurrency, ci.concurrency);
});

test('the image contract job runs the target half of the image test, always', () => {
  const wf = parse(readFileSync(resolve(ROOT, CONTRACT), 'utf8'));
  assert.deepEqual(Object.keys(wf.jobs), ['image-contract']);
  const job = wf.jobs['image-contract'];
  assert.equal(job.if, undefined);
  assert.equal(job['runs-on'], 'ubuntu-latest');
  assert.ok(job['timeout-minutes'] > 0 && job['timeout-minutes'] <= 30, `timeout-minutes ${job['timeout-minutes']}`);
  for (const step of job.steps) {
    assert.equal(step.if, undefined);
    assert.equal(step['continue-on-error'], undefined);
  }
  // Node's own modules and files of the repository only: nothing is installed.
  assert.deepEqual(job.steps.map((step) => step.run ?? step.uses.split('@')[0]), [
    'actions/checkout',
    'actions/setup-node',
    'docker version',
    'node images/test-images.mjs --target',
  ]);
});

const ARM64 = '.github/workflows/arm64-e2e.yml';

test('the arm64 measurement runs by hand only, on the arm64 runner, each case once', async () => {
  const wf = parse(readFileSync(resolve(ROOT, ARM64), 'utf8'));
  assert.deepEqual(wf.on, { workflow_dispatch: null });
  assert.deepEqual(Object.keys(wf.jobs), ['contract', 'cli']);
  const jobs = Object.values(wf.jobs);
  for (const job of jobs) {
    assert.equal(job['runs-on'], 'ubuntu-24.04-arm');
    assert.equal(job.if, undefined);
    assert.ok(job['timeout-minutes'] > 0 && job['timeout-minutes'] <= 45, `timeout-minutes ${job['timeout-minutes']}`);
    for (const step of job.steps) {
      assert.equal(step.if, undefined);
      assert.equal(step['continue-on-error'], undefined);
    }
    assert.equal(job.steps.at(-1).run, 'node scripts/e2e/m15.mjs run $CASES');
  }
  // One failed case must not hide the others.
  assert.equal(wf.jobs.contract.strategy['fail-fast'], false);
  assert.equal(wf.jobs.contract.env.CASES, '${{ matrix.cases }}');
  const runs = [...wf.jobs.contract.strategy.matrix.cases, wf.jobs.cli.env.CASES].map((cases) => cases.split(' '));
  const { CASES } = await import('./e2e/m15.mjs');
  assert.deepEqual(runs.flat().sort(), [...CASES].sort());
  // E8 and E9 use the image an E5 of the same job built.
  for (const cases of runs) {
    for (const [i, id] of cases.entries()) {
      const needs = id === 'E9' ? 'E5-python' : id.startsWith('E8-') ? id.replace('E8', 'E5') : undefined;
      if (needs !== undefined) assert.ok(cases.slice(0, i).includes(needs), `${id} without ${needs}`);
    }
  }
});

test('the arm64 CLI job builds what the tests mount: the guard, and the bundles', () => {
  const wf = parse(readFileSync(resolve(ROOT, ARM64), 'utf8'));
  const runs = wf.jobs.cli.steps.map((step) => step.run ?? step.uses.split('@')[0]);
  const built = ci.jobs['cli-docker'].steps.map((step) => step.run ?? step.uses.split('@')[0]);
  assert.deepEqual(runs.slice(0, -1), built.slice(0, built.indexOf('node scripts/check-cli-pack.mjs')));
});
