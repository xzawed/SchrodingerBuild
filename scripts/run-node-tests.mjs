#!/usr/bin/env node
// Runs every node:test file of the repository (`*.test.mjs`) with `node --test`. CI calls this instead of keeping a
// list, so a new script test runs without a change to ci.yml. `pnpm test` runs only the packages' Vitest suites.
// All of them must run on the CI runner (Linux, dependencies installed); one that needs another system skips itself
// with a reason.
//
//   node scripts/run-node-tests.mjs     exits with node's exit code
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Tracked files, and new ones that are not ignored, so a test runs before its first commit too.
 * @param {string} root
 * @returns {string[]} paths relative to root, sorted
 */
export function nodeTestFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.test.mjs'], { cwd: root, encoding: 'utf8' });
  return [...new Set(out.split('\0'))].filter((path) => path !== '' && existsSync(join(root, path))).sort();
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const files = nodeTestFiles(ROOT);
  if (files.length === 0) {
    console.error('run-node-tests: no test file found');
    process.exit(1);
  }
  console.log(`run-node-tests: ${files.length} files`);
  const run = spawnSync(process.execPath, ['--test', ...files], { cwd: ROOT, stdio: 'inherit' });
  if (run.error) console.error(`run-node-tests: ${run.error.name}`);
  process.exit(run.status ?? 1);
}
