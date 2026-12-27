import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commitReason, tagReason } from './check-release-tag.mjs';

const UI_VERSION = JSON.parse(readFileSync(new URL('../packages/ext-ui/package.json', import.meta.url), 'utf8')).version;

let repo;
const git = (...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'sbuild-release-tag-'));
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'one');
});

after(() => {
  rmSync(repo, { recursive: true, force: true, maxRetries: 5 });
});

test('a tag names the version of sbuild-ui', () => {
  assert.equal(tagReason('v0.2.12', '0.2.12'), undefined);
  for (const tag of ['v0.2.11', 'v0.2.12-rc1', 'v0.2.120', '0.2.12', 'V0.2.12', 'release-0.2.12', '']) {
    assert.match(tagReason(tag, '0.2.12'), /is neither v0\.2\.12 .*nor release-test-/, tag);
  }
});

test('a rehearsal tag names no version', () => {
  assert.equal(tagReason('release-test-20261213-1', '0.2.12'), undefined);
  for (const tag of ['release-test', 'release-test-', 'v0.2.11-release-test-1']) assert.ok(tagReason(tag, '0.2.12'), tag);
});

test('the commit must be in the history of origin/master', () => {
  assert.match(commitReason(repo), /no origin\/master/);
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  assert.equal(commitReason(repo), undefined);
  git('commit', '-q', '--allow-empty', '-m', 'two');
  assert.match(commitReason(repo), /is not on master/);
  // master moved on: a release of an older commit of it is fine.
  git('commit', '-q', '--allow-empty', '-m', 'three');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  git('checkout', '-q', '--detach', 'HEAD~1');
  assert.equal(commitReason(repo), undefined);
});

test('the command reads the tag from RELEASE_TAG and fails with the reason', () => {
  const run = (tag) => {
    const env = { ...process.env, RELEASE_TAG: tag };
    if (tag === undefined) delete env.RELEASE_TAG;
    return spawnSync(process.execPath, [fileURLToPath(new URL('check-release-tag.mjs', import.meta.url))], { env, encoding: 'utf8' });
  };
  const wrong = run('v0.0.0');
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, new RegExp(`v0\\.0\\.0 is neither v${UI_VERSION.replaceAll('.', '\\.')}`));
  assert.equal(run(undefined).status, 2);
});

// The workflows run the command only, so it must ask about the commit too.
test('the command refuses a good tag on a commit outside master', () => {
  mkdirSync(join(repo, 'scripts'));
  mkdirSync(join(repo, 'packages/ext-ui'), { recursive: true });
  const script = join(repo, 'scripts/check-release-tag.mjs');
  copyFileSync(new URL('check-release-tag.mjs', import.meta.url), script);
  writeFileSync(join(repo, 'packages/ext-ui/package.json'), JSON.stringify({ version: '1.2.3' }));
  const run = (tag) => spawnSync(process.execPath, [script], { env: { ...process.env, RELEASE_TAG: tag }, encoding: 'utf8' });

  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  for (const tag of ['v1.2.3', 'release-test-1']) assert.equal(run(tag).status, 0, tag);
  git('commit', '-q', '--allow-empty', '-m', 'outside');
  for (const tag of ['v1.2.3', 'release-test-1']) {
    const outside = run(tag);
    assert.equal(outside.status, 1, tag);
    assert.match(outside.stderr, /the tag's commit is not on master/);
  }
});
