import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { TEMP_PREFIX } from '../src/clone-check.js';
import { ALIVE_TIMEOUT_SEC } from '../src/container.js';
import { WS_STOP_TIMEOUT_MS } from '../src/end-rules.js';

// Values that must agree with a copy in a package this one does not import, read from the other side's source. More of
// them: git-loop.test.ts (the two git waits), and packages/cli/test/timing.test.ts (the CLI's session times).

/** The one group `pattern` finds in a file of the repository. */
function inSource(file: string, pattern: RegExp): string {
  const found = pattern.exec(readFileSync(join(__dirname, '..', '..', '..', file), 'utf8'));
  if (found === null) throw new Error(`${pattern} is not in ${file}`);
  return found[1]!;
}

const constant = (file: string, name: string): number => Number(inSource(file, new RegExp(`export const ${name} = ([\\d_]+);`)).replaceAll('_', ''));

test('every package takes the same names for files being written', () => {
  // The writer in the container, the CLI that reads the same clones, and the history views.
  expect(inSource('packages/sync/src/fs-util.ts', /export const TEMP_PREFIX = '([^']+)';/)).toBe(TEMP_PREFIX);
  expect(inSource('packages/cli/src/helper/tree.ts', /const TEMP_PREFIX = '([^']+)';/)).toBe(TEMP_PREFIX);
  expect(inSource('packages/ext-workspace/src/history-model.ts', /\.startsWith\('(\.[^']+)'\)/)).toBe(TEMP_PREFIX);
});

test("the watch's own limit is the one runArgs gives it", () => {
  expect(Number(inSource('images/common/sbuild-watch', /\$\{SBUILD_ALIVE_TIMEOUT_SEC:-(\d+)\}/))).toBe(ALIVE_TIMEOUT_SEC);
});

test("the workspace extension's drain at stop ends before the UI stops waiting for it", () => {
  expect(constant('packages/ext-workspace/src/session.ts', 'STOP_DRAIN_TIMEOUT_MS')).toBeLessThan(WS_STOP_TIMEOUT_MS);
});

test('a write is remembered as unconfirmed for at least as long as the host has to answer', () => {
  const remembered = constant('packages/sync/src/engine.ts', 'UNCONFIRMED_TTL_MS');
  expect(remembered).toBeGreaterThanOrEqual(constant('packages/ext-workspace/src/host-repo-writer.ts', 'REPO_APPLY_TIMEOUT_MS'));
});
