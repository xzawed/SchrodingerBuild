import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, test } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

// The helper runs inside the build container and parses nothing from schrodinger.yml: it takes only the rules and
// the glob matcher (@sbuild/targets/rules and /glob), never the package's entry point, which pulls in the YAML
// parser (M13 design 5.1). @sbuild/host-tools is about programs on the host. Bundled as esbuild.mjs does, with the
// CLI's tsconfig paths.
test('the helper bundle carries no YAML parser and no host tools', async () => {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['src/helper/entry.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    tsconfig: 'tsconfig.json',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  const inputs = Object.keys(result.metafile.inputs);
  // The helper does use the rules: a bundle without them would mean this test bundled something else.
  expect(inputs.some((p) => /(^|\/)rules\.ts$/.test(p))).toBe(true);
  expect(inputs.filter((p) => p.includes('/yaml/') || p.includes('ext-protocol') || p.includes('host-tools') || p.endsWith('targets/src/targets.ts'))).toEqual([]);
});
