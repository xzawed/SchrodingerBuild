import { join } from 'node:path';
import { build } from 'esbuild';
import { expect, test } from 'vitest';

// This package is CommonJS (no import.meta); vitest defines __dirname for test files.
const root = join(__dirname, '..');

// The container extension never parses targets: @sbuild/targets (the CLI's schrodinger.yml parser, environment image
// tags) is for the host extension and the CLI. If ext-protocol, which this bundle carries, ever imported it, the
// parser would land in the container (M13 design 5.1). Bundled as esbuild.mjs does; esbuild names inputs relative to
// this package (`../targets/src/…`, `node_modules/@sbuild/targets/…`), so a `targets` path segment is looked for.
// @sbuild/host-tools is about programs on the user's PC and has no place in a container either.
test('the workspace bundle never carries the targets or host-tools package', async () => {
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
  const inputs = Object.keys(result.metafile.inputs);
  // The bundle does carry ext-protocol, the package that could bring targets in.
  expect(inputs.some((p) => p.includes('ext-protocol/src/'))).toBe(true);
  expect(inputs.filter((p) => /(^|[\\/])(targets|host-tools)[\\/]/.test(p))).toEqual([]);
  // It bundles the whole extension, which takes seconds on a busy PC.
}, 30_000);
