import { expect, test } from 'vitest';
import { KeyRequestGate, versionsToFetch } from '../src/keys.js';

test('versionsToFetch leaves out the active version and sorts', () => {
  expect(versionsToFetch([1, 2, 3], 3)).toEqual([1, 2]);
  expect(versionsToFetch([3, 1, 2, 1], 2)).toEqual([1, 3]);
});

test('versionsToFetch of an empty repository is empty', () => {
  expect(versionsToFetch([], 1)).toEqual([]);
});

test('versionsToFetch asks for a version newer than the active one', () => {
  expect(versionsToFetch([4], 2)).toEqual([4]);
});

test('KeyRequestGate never returns a version marked unavailable', () => {
  const gate = new KeyRequestGate({ now: () => 0 });
  expect(gate.filter([1, 2, 3])).toEqual([1, 2, 3]);
  gate.markUnavailable(2);
  expect(gate.filter([1, 2, 3])).toEqual([1, 3]);
  gate.markUnavailable(1);
  expect(gate.filter([2, 1])).toEqual([]);
  expect(gate.filter([3])).toEqual([3]);
});

test('KeyRequestGate returns nothing until retry-after has passed, then everything again', () => {
  let now = 1_000;
  const gate = new KeyRequestGate({ now: () => now });
  gate.markUnavailable(5);

  gate.markRateLimited(17);
  expect(gate.filter([1, 2])).toEqual([]);
  now += 16_999;
  expect(gate.filter([1, 2])).toEqual([]);
  now += 1;
  expect(gate.filter([1, 2, 5])).toEqual([1, 2]);

  gate.markRateLimited();
  expect(gate.filter([1])).toEqual([]);
  now += 59_999;
  expect(gate.filter([1])).toEqual([]);
  now += 1;
  expect(gate.filter([1])).toEqual([1]);
});
