// Roadmap 9.1, condition 16: publishing a GitHub release uploads sbuild-ui.vsix and the packed CLI, and never the
// workspace extension's own VSIX. The workflows run only on a real release, so their shape is pinned here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// The root has no YAML parser; @sbuild/ext-protocol depends on `yaml` (YAML 1.2, so `on` stays a string key).
const { parse } = createRequire(new URL('../packages/ext-protocol/package.json', import.meta.url))('yaml');

const load = (name) => parse(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8'));
const vsix = load('release-vsix.yml');
const cli = load('release-cli.yml');

const steps = (wf) => Object.values(wf.jobs).flatMap((job) => job.steps);

const TAG = '"${{ github.event.release.tag_name }}"';

/** The paths a `gh release upload "<tag>" <path>... [--flag]` line uploads: the quoted tag is one shell word. */
function uploadPaths(run) {
  const at = run.indexOf('gh release upload ');
  assert.ok(at >= 0, run);
  const rest = run.slice(at + 'gh release upload '.length).trim();
  assert.ok(rest.startsWith(TAG), `the upload names the release's tag: ${run}`);
  return rest
    .slice(TAG.length)
    .trim()
    .split(/\s+/)
    .filter((w) => w !== '' && !w.startsWith('--'));
}

test('both release workflows run on published releases only', () => {
  for (const wf of [vsix, cli]) assert.deepEqual(wf.on, { release: { types: ['published'] } });
});

test('the CLI workflow can write release assets', () => {
  assert.equal(cli.name, 'Release CLI');
  assert.deepEqual(cli.permissions, { contents: 'write' });
  assert.deepEqual(Object.keys(cli.jobs), ['cli']);
  assert.equal(cli.jobs.cli['runs-on'], 'ubuntu-latest');
  const minutes = cli.jobs.cli['timeout-minutes'];
  assert.ok(typeof minutes === 'number' && minutes > 0 && minutes <= 30, `timeout-minutes ${minutes}`);
});

test('the CLI job builds the guard, packs, checks the tarball it uploads, then uploads it', () => {
  const s = cli.jobs.cli.steps;
  const find = (label, pred) => {
    const i = s.findIndex(pred);
    assert.ok(i >= 0, `missing step: ${label}`);
    return i;
  };
  const order = [
    find('setup-go', (x) => typeof x.uses === 'string' && x.uses.startsWith('actions/setup-go@')),
    find('build:guard', (x) => x.run?.includes('--filter @sbuild/cli run build:guard')),
    find('build', (x) => x.run?.includes('--filter @sbuild/cli build')),
    find('pack', (x) => x['working-directory'] === 'packages/cli' && x.run?.includes('pnpm pack --pack-destination dist')),
    find('check-cli-pack', (x) => x.run === 'node scripts/check-cli-pack.mjs packages/cli/dist/sbuild-cli-*.tgz'),
    find('upload', (x) => x.run === `gh release upload ${TAG} packages/cli/dist/sbuild-cli-*.tgz --clobber`),
  ];
  assert.deepEqual([...order].sort((a, b) => a - b), order, `step order ${order}`);
  // No go.sum in packages/cli/guard: setup-go's cache would fail the job (PR #179).
  assert.deepEqual(s[order[0]].with, { 'go-version-file': 'packages/cli/guard/go.mod', cache: false });
  assert.equal(s[order[5]].env?.GH_TOKEN, '${{ github.token }}');
});

// Seccomp plan Task 2: without resources/seccomp.json every edit session fails to start.
test('the VSIX job checks the packaged VSIX carries the seccomp profile before uploading it', () => {
  const s = steps(vsix);
  const find = (label, pred) => {
    const i = s.findIndex(pred);
    assert.ok(i >= 0, `missing step: ${label}`);
    return i;
  };
  const order = [
    find('package', (x) => x.run === 'corepack pnpm --filter sbuild-ui run package'),
    find('check-dev-hooks', (x) => x.run === 'node scripts/check-dev-hooks.mjs'),
    find('check-vsix-resources', (x) => x.run === 'node scripts/check-vsix-resources.mjs'),
    find('upload', (x) => typeof x.run === 'string' && x.run.includes('gh release upload')),
  ];
  assert.deepEqual([...order].sort((a, b) => a - b), order, `step order ${order}`);
});

test('the only VSIX on a release is sbuild-ui.vsix', () => {
  const uploads = [...steps(vsix), ...steps(cli)].map((x) => x.run).filter((run) => typeof run === 'string' && run.includes('gh release upload'));
  assert.equal(uploads.length, 2);
  assert.deepEqual(uploads.flatMap(uploadPaths).sort(), ['packages/cli/dist/sbuild-cli-*.tgz', 'packages/ext-ui/dist/sbuild-ui.vsix']);
  for (const run of uploads) {
    assert.ok(!run.includes('sbuild-workspace'), run);
    assert.ok(/\s--clobber(\s|$)/.test(run), `re-runs replace the asset: ${run}`);
  }
});
