import { build } from 'esbuild';

// --dev keeps the Linux agent's layer-2 test commands (src/dev-layer2.ts); the default build drops them.
const dev = process.argv.includes('--dev');

await build({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  define: { __SBUILD_DEV__: dev ? 'true' : 'false' },
  outfile: 'dist/extension.cjs',
  sourcemap: false,
  logLevel: 'info',
});
