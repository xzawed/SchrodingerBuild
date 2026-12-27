// node --test scripts/e2e/m3b-profile.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { profileSettings } from './m3b-profile.mjs';

const BASE = { 'update.mode': 'none', 'workbench.welcomePage.experimentalOnboarding': false };

test('without options a profile gets the fixed settings only', () => {
  assert.deepEqual(profileSettings({}), BASE);
});

test('workspace trust is written only when asked for, as on or off', () => {
  assert.deepEqual(profileSettings({ workspaceTrust: 'on' }), { ...BASE, 'security.workspace.trust.enabled': true });
  assert.deepEqual(profileSettings({ workspaceTrust: 'off' }), { ...BASE, 'security.workspace.trust.enabled': false });
  for (const bad of ['', 'true', 'ON', 'maybe']) assert.throws(() => profileSettings({ workspaceTrust: bad }), /on\|off/, bad);
});

test('the proxy and the local port host go in as given', () => {
  assert.deepEqual(profileSettings({ proxy: 'http://proxy.invalid:3128', localPortHost: 'allInterfaces' }), {
    ...BASE,
    'sbuild.containerProxy': 'http://proxy.invalid:3128',
    'remote.localPortHost': 'allInterfaces',
  });
});
