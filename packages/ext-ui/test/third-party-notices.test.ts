import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { expect, test } from 'vitest';

// The licenses of what the VSIX carries ask for their text in the copy that is handed out. Bundled as esbuild.mjs does.
const root = join(__dirname, '..');
const lf = (text: string): string => text.replace(/\r\n/g, '\n').trim();
const notices = lf(readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8'));

test('every npm package in the bundle has its notice, with the license text as the package has it', async () => {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['src/extension.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    define: { __SBUILD_WS_VERSION__: '"0"', __SBUILD_DEV__: 'false' },
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  const folders = new Set<string>();
  for (const input of Object.keys(result.metafile.inputs)) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (m !== null) folders.add(join(root, m[1]!));
  }
  expect(folders.size).toBeGreaterThan(0);
  for (const folder of folders) {
    const pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as { name: string; version: string; license: string };
    expect(notices).toContain(`## ${pkg.name} ${pkg.version} (${pkg.license})`);
    expect(notices).toContain(lf(readFileSync(join(folder, 'LICENSE'), 'utf8')));
  }
});

test('the seccomp profile and the bundled VSIX files are named', async () => {
  const { UPSTREAM } = (await import('../../../scripts/lib/seccomp.mjs')) as { UPSTREAM: { module: string } };
  expect(notices).toContain(`## ${UPSTREAM.module} (Apache-2.0)`);
  // The Apache license text itself: the VSIX has no other copy.
  expect(notices).toContain(lf(readFileSync(join(root, '..', '..', 'LICENSE'), 'utf8')));
  const pins = JSON.parse(readFileSync(join(root, 'pinned-resources.json'), 'utf8')) as Record<string, { version: string; bundled: boolean }>;
  for (const [file, pin] of Object.entries(pins)) {
    if (pin.bundled) expect(notices).toContain(`\`resources/${file}\` ${pin.version}`);
    else expect(notices).not.toContain(file);
  }
});
