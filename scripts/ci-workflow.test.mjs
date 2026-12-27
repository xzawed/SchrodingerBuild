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
