import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, test } from 'vitest';
import { UPSTREAM } from '../../../scripts/lib/seccomp.mjs';

// The licenses of what the tarball carries ask for their text in the copy that is handed out. Bundled as esbuild.mjs does.
const root = fileURLToPath(new URL('..', import.meta.url));
const lf = (text: string): string => text.replace(/\r\n/g, '\n').trim();
const notices = lf(readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8'));

test('every npm package in the two bundles has its notice, with the license text as the package has it', async () => {
  const folders = new Set<string>();
  for (const entry of ['src/main.ts', 'src/helper/entry.ts']) {
    const result = await build({
      absWorkingDir: root,
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      tsconfig: 'tsconfig.json',
      define: { __SBUILD_VERSION__: '"0"' },
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    for (const input of Object.keys(result.metafile.inputs)) {
      const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
      if (m !== null) folders.add(join(root, m[1]!));
    }
  }
  expect(folders.size).toBeGreaterThan(0);
  for (const folder of folders) {
    const pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as { name: string; version: string; license: string };
    expect(notices).toContain(`## ${pkg.name} ${pkg.version} (${pkg.license})`);
    expect(notices).toContain(lf(readFileSync(join(folder, 'LICENSE'), 'utf8')));
  }
});

test('the guard and the seccomp profile have their notices', () => {
  // The guard is a static Go binary, so it carries Go's runtime; a Go module it starts to use needs a notice too.
  expect(notices).toContain('## Go runtime and standard library (BSD-3-Clause)');
  expect(notices).toContain('Copyright 2009 The Go Authors.');
  expect(readFileSync(join(root, 'guard', 'go.mod'), 'utf8')).not.toMatch(/^\s*require\b/m);
  expect(notices).toContain(`## ${UPSTREAM.module} (Apache-2.0)`);
  expect(notices).toContain(lf(readFileSync(join(root, '..', '..', 'LICENSE'), 'utf8')));
});
