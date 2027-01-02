import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@sbuild/crypto': fileURLToPath(new URL('../crypto/src/index.ts', import.meta.url)),
      '@sbuild/ext-protocol': fileURLToPath(new URL('../ext-protocol/src/index.ts', import.meta.url)),
      '@sbuild/sync': fileURLToPath(new URL('../sync/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    // One test makes 300 real folders: 0.3 s as a rule, 10 s on a Windows runner whose disk stalled.
    testTimeout: 30_000,
  },
});
