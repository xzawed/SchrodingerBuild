#!/usr/bin/env node
// Fails a pull request when workspace-extension bundle inputs changed without a version bump.
// The UI reinstalls sbuild-workspace only when the version string differs.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wsBumpVerdict } from './lib/ws-bump.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const baseRef = process.argv[2];
if (baseRef === undefined || baseRef === '') {
  console.error('usage: node scripts/check-ws-bump.mjs <baseRef>');
  process.exit(2);
}

/**
 * @param {string[]} args
 * @returns {string}
 */
function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

const mergeBase = git(['merge-base', baseRef, 'HEAD']).trim();
const changed = git(['diff', '--name-only', '--no-renames', mergeBase])
  .split(/\r?\n/)
  .filter((line) => line !== '');
const baseVersion = JSON.parse(git(['show', `${mergeBase}:packages/ext-workspace/package.json`])).version;
const headVersion = JSON.parse(readFileSync(join(root, 'packages/ext-workspace/package.json'), 'utf8')).version;
const verdict = wsBumpVerdict(changed, baseVersion, headVersion);

if (!verdict.ok) {
  console.error(`check-ws-bump: ${verdict.reason}`);
  for (const input of verdict.inputs) console.error(input);
  process.exit(1);
}
console.log(`check-ws-bump: ok (${verdict.inputs.length} bundle inputs changed, ${baseVersion} -> ${headVersion})`);
