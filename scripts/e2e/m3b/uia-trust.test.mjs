// node --test scripts/e2e/m3b/uia-trust.test.mjs
// What uia-trust.ps1 decides before it finds a dialog. Its profile folder does not exist, so it touches no editor.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./uia-trust.ps1', import.meta.url));
const NO_PROFILE = join(tmpdir(), 'sbuild-uia-no-such-profile-ud');
const skip = process.platform !== 'win32' && 'Windows UI Automation';
const answer = (actions) =>
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-UserDataDir', NO_PROFILE, '-Actions', actions, '-TimeoutSec', '1'], {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });

test('an action it does not know stops it before it looks for a dialog', { skip }, () => {
  for (const [actions, unknown] of [['trust-everything', 'trust-everything'], ['trust,workspace', 'workspace'], ['trust-workspace,nope', 'nope']]) {
    const r = answer(actions);
    assert.equal(r.status, 2, actions);
    assert.equal(r.stdout.trim(), `unknown action ${unknown}`);
  }
});

test('trust, cancel and trust-workspace are actions; without a dialog they time out', { skip }, () => {
  for (const action of ['trust', 'cancel', 'trust-workspace']) {
    const r = answer(action);
    assert.equal(r.stdout.trim(), `dialog 0 ${action} timeout`);
    assert.equal(r.status, 1, action);
  }
});
