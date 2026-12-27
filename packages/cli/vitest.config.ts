import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

// Tests that need a real Docker run only with SBUILD_DOCKER_TESTS=1 (CI's cli-docker job). Left out
// otherwise rather than skipped, so scripts/test-linux.mjs, which fails on any skipped test, stays green.
const dockerTests = process.env.SBUILD_DOCKER_TESTS === '1';

export default defineConfig({
  resolve: {
    // Exact matches: a string alias also rewrites what starts with it, and '@sbuild/targets' would turn
    // '@sbuild/targets/rules' into '<index.ts>/rules'.
    alias: [
      { find: /^@sbuild\/crypto$/, replacement: fileURLToPath(new URL('../crypto/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/edit-client$/, replacement: fileURLToPath(new URL('../edit-client/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/ext-protocol$/, replacement: fileURLToPath(new URL('../ext-protocol/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/host-tools$/, replacement: fileURLToPath(new URL('../host-tools/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/targets$/, replacement: fileURLToPath(new URL('../targets/src/index.ts', import.meta.url)) },
      { find: /^@sbuild\/targets\/glob$/, replacement: fileURLToPath(new URL('../targets/src/glob.ts', import.meta.url)) },
      { find: /^@sbuild\/targets\/rules$/, replacement: fileURLToPath(new URL('../targets/src/rules.ts', import.meta.url)) },
    ],
  },
  test: {
    include: ['test/**/*.test.ts'],
    // The command tests run real git (findClone, cloneHead), slower on Windows; the phase loops build several clones.
    testTimeout: 30_000,
    exclude: dockerTests ? configDefaults.exclude : [...configDefaults.exclude, 'test/**/*.integration.test.ts'],
  },
});
