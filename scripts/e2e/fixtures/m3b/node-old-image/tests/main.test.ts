import { expect, test } from 'vitest';
import { compute } from '../src/compute.ts';

test('compute', () => {
  expect(compute()).toBe(42);
});
