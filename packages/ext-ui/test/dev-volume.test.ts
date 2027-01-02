import { expect, test } from 'vitest';
import { withExtVolume } from '../src/dev-volume.js';

// C# download plan C4: a measurement installs into a volume of its own, never into the user's sbuild-<kind>-ext.
const mount = (source: string) => ['--mount', `type=volume,source=${source},target=/root/.vscode-server/extensions`];
const BIN = ['--mount', 'type=volume,source=sbuild-code-bin,target=/root/.vscode-server/bin'];

test('only the extensions volume changes', () => {
  expect(withExtVolume(['run', ...BIN, ...mount('sbuild-code-ext'), 'image'], 'sbuild-e2e-ext-1')).toEqual(['run', ...BIN, ...mount('sbuild-e2e-ext-1'), 'image']);
  expect(withExtVolume(['run', ...mount('sbuild-cursor-ext'), 'image'], 'sbuild-e2e-ext-a-2')).toEqual(['run', ...mount('sbuild-e2e-ext-a-2'), 'image']);
});

test('the extensions volume of another architecture changes too', () => {
  expect(withExtVolume(['run', ...mount('sbuild-code-ext-arm64'), 'image'], 'sbuild-e2e-ext-1')).toEqual(['run', ...mount('sbuild-e2e-ext-1'), 'image']);
  expect(() => withExtVolume(['run', ...mount('sbuild-code-ext-'), 'image'], 'sbuild-e2e-ext-1')).toThrow(/extensions volume/);
});

test.each(['sbuild-code-ext', 'sbuild-e2e-ext-', 'sbuild-e2e-ext-a,target=/x', 'sbuild-e2e-ext-A', ''])('refuses the name %j', (name) => {
  expect(() => withExtVolume(['run', ...mount('sbuild-code-ext')], name)).toThrow(/volume name/);
});

test('refuses arguments without exactly one extensions volume: the user\'s could be mounted unnoticed', () => {
  expect(() => withExtVolume(['run', ...BIN], 'sbuild-e2e-ext-1')).toThrow(/extensions volume/);
  expect(() => withExtVolume(['run', ...mount('sbuild-code-ext'), ...mount('sbuild-code-ext')], 'sbuild-e2e-ext-1')).toThrow(/extensions volume/);
});
