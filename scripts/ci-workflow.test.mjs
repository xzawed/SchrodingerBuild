// The shape of ci.yml that nothing else would miss: a test file CI never runs, or a check that stopped being called,
// leaves CI green. release-workflows.test.mjs does the same for the release workflows.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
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
    { if: "github.event_name == 'pull_request'", run: 'node scripts/check-ws-bump.mjs origin/${{ github.base_ref }}' },
    { if: "github.event_name == 'push' && github.ref == 'refs/heads/master'", run: 'node scripts/check-ws-bump.mjs HEAD^1' },
  ]);
});
