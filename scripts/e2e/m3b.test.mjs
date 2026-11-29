// node --test scripts/e2e/m3b.test.mjs
// Checks of the M3-B driver that run before it looks at an editor, Docker or the network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const DRIVER = fileURLToPath(new URL('./m3b.mjs', import.meta.url));
const driver = (args, env = {}) => spawnSync(process.execPath, [DRIVER, ...args], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } });

// Without --clone every window read "clone not open", also when it was (M3-B report, deviation 6).
test('window refuses to judge without --clone', () => {
  const r = driver(['window', '--profile', 'm3b-test-none']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--clone/);
  assert.doesNotMatch(r.stdout, /windows/);
});

test('window refuses a --clone that is not a git repository', () => {
  const r = driver(['window', '--profile', 'm3b-test-none', '--clone', join(tmpdir(), 'sbuild-m3b-no-such-clone')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--clone/);
  assert.doesNotMatch(r.stdout, /windows/);
});

// Grok review of PR #111: a control that cannot open its editor must not leave a planted folder behind.
test('b11-control stops before planting anything when VS Code is not there', () => {
  const r = driver(['b11-control'], { SBUILD_E2E_CODE: join(tmpdir(), 'sbuild-m3b-no-such-editor', 'Code.exe') });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no VS Code/);
  assert.equal(existsSync(join(tmpdir(), 'sbuild-e2e', 'm3b', 'b11-control')), false);
  assert.equal(existsSync(join(tmpdir(), 'sbuild-e2e', 'profiles', 'b11-control-ud')), false);
});
