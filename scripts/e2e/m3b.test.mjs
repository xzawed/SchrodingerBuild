// node --test scripts/e2e/m3b.test.mjs
// Checks of the M3-B driver that run before it looks at an editor, Docker or the network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const DRIVER = fileURLToPath(new URL('./m3b.mjs', import.meta.url));
const driver = (...args) => spawnSync(process.execPath, [DRIVER, ...args], { encoding: 'utf8', timeout: 60_000 });

// Without --clone every window read "clone not open", also when it was (M3-B report, deviation 6).
test('window refuses to judge without --clone', () => {
  const r = driver('window', '--profile', 'm3b-test-none');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--clone/);
  assert.doesNotMatch(r.stdout, /windows/);
});

test('window refuses a --clone that is not a git repository', () => {
  const r = driver('window', '--profile', 'm3b-test-none', '--clone', join(tmpdir(), 'sbuild-m3b-no-such-clone'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--clone/);
  assert.doesNotMatch(r.stdout, /windows/);
});
