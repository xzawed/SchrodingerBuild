// Repository files that no other test reads: what git must never pick up.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** `git check-ignore` by the rules alone: `--no-index`, so a tracked file is judged by the patterns too. */
function ignored(path) {
  const run = spawnSync('git', ['check-ignore', '-q', '--no-index', '--', path], { cwd: ROOT });
  assert.ok(run.status === 0 || run.status === 1, `git check-ignore exited ${run.status}`);
  return run.status === 0;
}

test('every .env file is ignored, in any folder, except the example', () => {
  for (const path of ['.env', '.env.local', '.env.production', 'packages/server/.env', 'packages/server/.env.local', 'secrets/root_key']) {
    assert.equal(ignored(path), true, path);
  }
  assert.equal(ignored('.env.example'), false);
});
