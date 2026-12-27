#!/usr/bin/env node
// Fails a pull request when a change would not reach users because a version stayed the same:
// - workspace-extension bundle inputs without a higher sbuild-workspace version: the UI reinstalls sbuild-workspace
//   only when the version string differs.
// - dev image files without a higher sbuild-ui version: the images' tags carry that version, and a tag that exists is
//   not built again.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_MANIFEST, imageBumpVerdict, wsBumpVerdict } from './lib/ws-bump.mjs';

const UI_MANIFEST = 'packages/ext-ui/package.json';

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

/**
 * @param {string} path
 * @returns {{ base: Record<string, any>, head: Record<string, any> }}
 */
function manifests(path) {
  return {
    base: JSON.parse(git(['show', `${mergeBase}:${path}`])),
    head: JSON.parse(readFileSync(join(root, path), 'utf8')),
  };
}

const ws = manifests(WORKSPACE_MANIFEST);
const ui = manifests(UI_MANIFEST);
const checks = [
  { what: 'bundle inputs', ...ws, verdict: wsBumpVerdict(changed, ws.base, ws.head) },
  { what: 'dev image files', ...ui, verdict: imageBumpVerdict(changed, ui.base.version, ui.head.version) },
];

for (const { what, base, head, verdict } of checks) {
  if (verdict.ok) {
    console.log(`check-ws-bump: ok (${verdict.inputs.length} ${what} changed, ${head.name} ${base.version} -> ${head.version})`);
  } else {
    console.error(`check-ws-bump: ${verdict.reason}`);
    for (const input of verdict.inputs) console.error(input);
    process.exitCode = 1;
  }
}
