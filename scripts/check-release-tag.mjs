#!/usr/bin/env node
// Checks the tag of a published release before the release workflows build anything (release-vsix, release-cli):
// - The tag is `v<version of sbuild-ui>` (roadmap 10.1), or `release-test-<anything>` for a rehearsal of the workflows,
//   which names no version. The CLI and the workspace extension have versions of their own that the release notes name,
//   so the tag is not compared with those. Both workflows ask the same question: a release under a wrong name gets
//   neither file.
// - The commit is in the history of master.
// This catches a mistake. It is no limit for a person who may write to the repository.
// Usage: RELEASE_TAG=<tag> node scripts/check-release-tag.mjs   (the tag checked out, with the whole history)
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MASTER = 'refs/remotes/origin/master';

/**
 * @param {string} tag
 * @param {string} uiVersion the version of sbuild-ui in the checkout
 * @returns {string | undefined} why the tag is refused
 */
export function tagReason(tag, uiVersion) {
  if (tag === `v${uiVersion}` || /^release-test-./.test(tag)) return undefined;
  return `the tag ${tag} is neither v${uiVersion} (the version of sbuild-ui) nor release-test-<anything>`;
}

/**
 * @param {string} cwd a checkout
 * @returns {string | undefined} why its commit is refused
 */
export function commitReason(cwd) {
  const status = (...args) => spawnSync('git', args, { cwd, stdio: 'ignore' }).status;
  if (status('rev-parse', '--verify', '--quiet', `${MASTER}^{commit}`) !== 0) return 'there is no origin/master here (check out with fetch-depth: 0)';
  const ancestor = status('merge-base', '--is-ancestor', 'HEAD', MASTER);
  if (ancestor === 0) return undefined;
  return ancestor === 1 ? "the tag's commit is not on master" : 'git could not compare the commit with master';
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const tag = process.env.RELEASE_TAG;
  if (tag === undefined || tag === '') {
    console.error('usage: RELEASE_TAG=<tag> check-release-tag.mjs');
    process.exit(2);
  }
  const { version } = JSON.parse(readFileSync(join(ROOT, 'packages/ext-ui/package.json'), 'utf8'));
  const reason = tagReason(tag, version) ?? commitReason(ROOT);
  if (reason !== undefined) {
    console.error(`check-release-tag: ${reason}`);
    process.exit(1);
  }
  console.log(`check-release-tag: ok (${tag})`);
}
