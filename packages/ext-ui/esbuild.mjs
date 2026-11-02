import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

// The container window compares this with what the installed workspace extension reports.
const wsVersion = JSON.parse(readFileSync(new URL('../ext-workspace/package.json', import.meta.url), 'utf8')).version;
// --dev bundles the dev harness (src/dev-harness.ts); the default build eliminates it.
const dev = process.argv.includes('--dev');

await build({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  define: { __SBUILD_WS_VERSION__: JSON.stringify(wsVersion), __SBUILD_DEV__: dev ? 'true' : 'false' },
  outfile: 'dist/extension.cjs',
  sourcemap: false,
  logLevel: 'info',
});
