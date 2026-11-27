import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// Bundled CommonJS (yaml, via @sbuild/ext-protocol) calls require() for Node built-ins, which an ESM
// bundle does not have: esbuild's shim throws "Dynamic require of "process" is not supported".
const banner = [
  '#!/usr/bin/env node',
  "import { createRequire as __sbuildCreateRequire } from 'node:module';",
  'const require = __sbuildCreateRequire(import.meta.url);',
].join('\n');

// One file: `npm pack` ships dist/ only, and the workspace packages are not published.
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: { js: banner },
  define: { __SBUILD_VERSION__: JSON.stringify(version) },
  outfile: 'dist/sbuild.mjs',
  sourcemap: false,
  logLevel: 'info',
});

// The helper image's context: the bundle and its Dockerfile, side by side. The image tag hashes both
// (Global Constraints "버전"), so a changed helper always gets a new image.
await build({
  entryPoints: ['src/helper/entry.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: 'dist/helper/helper.mjs',
  sourcemap: false,
  logLevel: 'info',
});
mkdirSync('dist/helper', { recursive: true });
copyFileSync('helper/Dockerfile', 'dist/helper/Dockerfile');
