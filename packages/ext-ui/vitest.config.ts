import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Exact matches: a string alias also rewrites what starts with it, and '@sbuild/targets' would turn
    // '@sbuild/targets/rules' into '<index.ts>/rules'.
    alias: [
      { find: /^@sbuild\/crypto$/, replacement: fileURLToPath(new URL('../crypto/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/edit-client$/, replacement: fileURLToPath(new URL('../edit-client/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/ext-protocol$/, replacement: fileURLToPath(new URL('../ext-protocol/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/host-tools$/, replacement: fileURLToPath(new URL('../host-tools/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/sync$/, replacement: fileURLToPath(new URL('../sync/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/targets$/, replacement: fileURLToPath(new URL('../targets/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/targets\/glob$/, replacement: fileURLToPath(new URL('../targets/src/glob.ts', import.meta.url)) },
      { find: /^@sbuild\/targets\/rules$/, replacement: fileURLToPath(new URL('../targets/src/rules.ts', import.meta.url)) },
    ],
  },
  test: {
    include: ['test/**/*.test.ts'],
    // Several files run real git and start processes, slower on Windows.
    testTimeout: 30_000,
  },
});
