import { afterEach, expect, test, vi } from 'vitest';
import type * as NodeCrypto from 'node:crypto';

let derivations = 0;
vi.mock('node:crypto', async (original) => {
  const real = await original<typeof NodeCrypto>();
  return {
    ...real,
    hkdfSync: (...args: Parameters<typeof real.hkdfSync>) => {
      derivations++;
      return real.hkdfSync(...args);
    },
  };
});

const { cleanupAll, listTree, makeKeys, putCipher, putPlain, startEngine, tmpPair } = await import('./helpers.js');

afterEach(cleanupAll);

test('the keys for the names are derived once with the ring, not for every path', async () => {
  derivations = 0;
  const keys = makeKeys();
  expect(derivations).toBe(2);
  const pair = await tmpPair();
  for (let i = 0; i < 5; i++) await putCipher(pair.repo, keys, `a/b/${i}.txt`, `repo ${i}`);

  derivations = 0;
  const { engine } = startEngine(pair, keys);
  await engine.initialLoad();
  for (let i = 0; i < 5; i++) await putPlain(pair.ws, `a/c/${i}.txt`, `ws ${i}`);
  await engine.fullRescan();
  engine.dispose();
  expect(await listTree(pair.repo)).toHaveLength(10);
  expect(await listTree(pair.ws)).toHaveLength(10);
  expect(derivations).toBe(0);
});
