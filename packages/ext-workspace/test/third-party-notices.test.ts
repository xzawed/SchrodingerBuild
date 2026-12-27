import { readFileSync, readdirSync } from 'node:fs';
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
    define: { __SBUILD_DEV__: 'false' },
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
  const headings: string[] = [];
  for (const folder of folders) {
    const pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as { name: string; version: string; license: string };
    headings.push(`## ${pkg.name} ${pkg.version} (${pkg.license})`);
    // LICENSE, LICENSE.md or LICENSE-MIT.
    const files = readdirSync(folder).filter((file) => /^licen[cs]e/i.test(file));
    expect(files, pkg.name).toHaveLength(1);
    expect(notices).toContain(lf(readFileSync(join(folder, files[0]!), 'utf8')));
  }
  // And no notice for a package that is no longer in the bundle.
  expect(notices.match(/^## .+$/gm)?.sort()).toEqual(headings.sort());
});
