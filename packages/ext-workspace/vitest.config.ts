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
    // Several tests write hundreds of real files, slower on Windows.
    testTimeout: 30_000,
  },
});
