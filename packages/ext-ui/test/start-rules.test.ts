import { expect, test } from 'vitest';
import { removesAfterFailedRun } from '../src/start-rules.js';

test('a docker run without an exit code may have left its container; one with a code never has the name removed', () => {
  // The client was stopped at its limit, or did not start: Docker may have made the container all the same.
  expect(removesAfterFailedRun(-1)).toBe(true);
  // 125 is also the answer when another window's container has the name.
  for (const code of [0, 1, 125, 126, 127, 137, 143, 255]) expect(removesAfterFailedRun(code), String(code)).toBe(false);
});
