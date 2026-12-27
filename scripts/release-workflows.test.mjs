// Roadmap 9.1, condition 16: publishing a GitHub release uploads sbuild-ui.vsix and the packed CLI, and never the
// workspace extension's own VSIX. The workflows run only on a real release, so their shape is pinned here. The rules
// about actions, rights and run lines hold for every workflow of the repository.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// The root has no YAML parser; @sbuild/ext-protocol depends on `yaml` (YAML 1.2, so `on` stays a string key).
const { parse } = createRequire(new URL('../packages/ext-protocol/package.json', import.meta.url))('yaml');

const FOLDER = new URL('../.github/workflows/', import.meta.url);
/** [file name, text, parsed workflow] of every workflow. */
const workflows = readdirSync(FOLDER)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => {
    const text = readFileSync(new URL(name, FOLDER), 'utf8');
    return [name, text, parse(text)];
  });
const load = (name) => workflows.find(([file]) => file === name)[2];
const vsix = load('release-vsix.yml');
const cli = load('release-cli.yml');

const steps = (wf) => Object.values(wf.jobs).flatMap((job) => job.steps ?? []);
/** What a step does in one line: its command, or the action without the pin. */
const what = (step) => step.run ?? step.uses.split('@')[0];
const step = (job, text) => job.steps.find((s) => what(s) === text);

const TAG = { RELEASE_TAG: '${{ github.event.release.tag_name }}' };

/** One release file: its artifact, where the build leaves it, and its name in the publish job. */
const FILES = [
  { wf: vsix, artifact: 'sbuild-ui', built: 'packages/ext-ui/dist/sbuild-ui.vsix', file: 'sbuild-ui.vsix' },
  { wf: cli, artifact: 'sbuild-cli', built: 'packages/cli/dist/sbuild-cli-*.tgz', file: 'sbuild-cli-*.tgz' },
];

test('both release workflows run on published releases only', () => {
  for (const wf of [vsix, cli]) assert.deepEqual(wf.on, { release: { types: ['published'] } });
});

test('only the publish job of a release workflow can write', () => {
  assert.ok(workflows.length >= 4);
  for (const [name, , wf] of workflows) {
    assert.deepEqual(wf.permissions, { contents: 'read' }, name);
    for (const [id, job] of Object.entries(wf.jobs)) {
      const publish = (wf === vsix || wf === cli) && id === 'publish';
      const want = publish ? { contents: 'write', 'id-token': 'write', attestations: 'write' } : undefined;
      assert.deepEqual(job.permissions, want, `${name} ${id}`);
    }
  }
});

test('a release has a build job and then a publish job, each with a time limit and no step that can be skipped', () => {
  for (const wf of [vsix, cli]) {
    assert.deepEqual(Object.keys(wf.jobs), ['build', 'publish'], wf.name);
    assert.equal(wf.jobs.build.needs, undefined);
    assert.equal(wf.jobs.publish.needs, 'build');
    for (const job of Object.values(wf.jobs)) {
      assert.equal(job['runs-on'], 'ubuntu-latest');
      assert.equal(job.if, undefined);
      assert.ok(job['timeout-minutes'] > 0 && job['timeout-minutes'] <= 30, `timeout-minutes ${job['timeout-minutes']}`);
      for (const s of job.steps) {
        assert.equal(s.if, undefined, what(s));
        assert.equal(s['continue-on-error'], undefined, what(s));
      }
    }
  }
});

test('the build jobs look at the tag first, then build and check the file they hand over', () => {
  assert.deepEqual(vsix.jobs.build.steps.map(what), [
    'actions/checkout',
    'actions/setup-node',
    'node scripts/check-release-tag.mjs',
    'corepack enable',
    'corepack pnpm install --frozen-lockfile',
    'node --test packages/ext-ui/scripts/pinned.test.mjs',
    'corepack pnpm --filter sbuild-ui run package',
    'node scripts/check-ws-version.mjs',
    'node scripts/check-dev-hooks.mjs',
    // Seccomp plan Task 2: without resources/seccomp.json every edit session fails to start.
    'node scripts/check-vsix-resources.mjs',
    'actions/upload-artifact',
  ]);
  assert.deepEqual(cli.jobs.build.steps.map(what), [
    'actions/checkout',
    'actions/setup-node',
    'node scripts/check-release-tag.mjs',
    'corepack enable',
    'corepack pnpm install --frozen-lockfile',
    'actions/setup-go',
    'corepack pnpm --filter @sbuild/cli run build:guard',
    'corepack pnpm --filter @sbuild/cli build',
    'corepack pnpm pack --pack-destination dist',
    'node scripts/check-cli-pack.mjs packages/cli/dist/sbuild-cli-*.tgz',
    'actions/upload-artifact',
  ]);
  // No go.sum in packages/cli/guard: setup-go's cache would fail the job (PR #179).
  assert.deepEqual(step(cli.jobs.build, 'actions/setup-go').with, { 'go-version-file': 'packages/cli/guard/go.mod', cache: false });
  assert.equal(step(cli.jobs.build, 'corepack pnpm pack --pack-destination dist')['working-directory'], 'packages/cli');
  for (const wf of [vsix, cli]) {
    // The whole history: check-release-tag.mjs asks whether the tag's commit is on master.
    assert.deepEqual(step(wf.jobs.build, 'actions/checkout').with, { 'fetch-depth': 0, 'persist-credentials': false });
    assert.deepEqual(step(wf.jobs.build, 'node scripts/check-release-tag.mjs').env, TAG);
  }
});

test('the publish jobs only take that file, attest it and then upload it to the release of the tag', () => {
  for (const { wf, artifact, built, file } of FILES) {
    const { build, publish } = wf.jobs;
    assert.deepEqual(step(build, 'actions/upload-artifact').with, { name: artifact, path: built, 'if-no-files-found': 'error', overwrite: true, 'retention-days': 7 });
    // The upload line names the repository, as there is no checkout, and the tag is one shell word.
    const upload = `gh release upload "$RELEASE_TAG" ${file} --repo "$GITHUB_REPOSITORY" --clobber`;
    assert.deepEqual(publish.steps.map(what), ['actions/download-artifact', 'actions/attest', upload]);
    assert.deepEqual(step(publish, 'actions/download-artifact').with, { name: artifact });
    assert.deepEqual(step(publish, 'actions/attest').with, { 'subject-path': file });
    assert.deepEqual(step(publish, upload).env, { GH_TOKEN: '${{ github.token }}', ...TAG });
  }
});

test('no other step uploads to a release, so its only VSIX is sbuild-ui.vsix', () => {
  const uploads = workflows.flatMap(([, , wf]) => steps(wf)).filter((s) => s.run?.includes('gh release'));
  assert.equal(uploads.length, FILES.length);
});

test('every action is pinned to a full commit SHA with its version in a comment, one version of each everywhere', () => {
  const pins = new Map();
  for (const [name, text, wf] of workflows) {
    const lines = text.split(/\r?\n/).filter((line) => /\buses:/.test(line));
    // A `uses` that the line pattern below would not see (another YAML form) shows up as a difference here.
    assert.equal(lines.length, steps(wf).filter((s) => s.uses !== undefined).length + Object.values(wf.jobs).filter((job) => job.uses !== undefined).length, name);
    for (const line of lines) {
      const m = /^ *(?:- )?uses: ([\w.-]+(?:\/[\w.-]+)+)@([0-9a-f]{40} # v\d+\.\d+\.\d+)$/.exec(line);
      assert.ok(m, `${name}: ${line.trim()}`);
      assert.equal(pins.get(m[1]) ?? m[2], m[2], `${name}: another version of ${m[1]}`);
      pins.set(m[1], m[2]);
    }
  }
  assert.ok(pins.size > 0);
});

// GitHub puts the value of an expression into the script text before the shell reads it. A value comes through `env`.
test('no run line holds an expression', () => {
  for (const [name, , wf] of workflows) {
    for (const s of steps(wf)) assert.ok(!s.run?.includes('${{'), `${name}: ${s.run}`);
  }
});
