import { describe, expect, test } from 'vitest';
import {
  FEATURE_YIELD_BYTES,
  MAX_CHUNKED_BYTES,
  PAIR_BASENAME_MIN_PERCENT,
  PAIR_MIN_PERCENT,
  type PairFeatures,
  type PairInput,
  type PairSide,
  type RenamePair,
  commonBytes,
  pairFeatures,
  pairRenames,
} from '../src/rename-pairs.js';
import { binary, line, lines, randomCases, s1Cases, word } from './rename-pairs-cases.js';

const B = (parts: string[] | string): Buffer => Buffer.from(Array.isArray(parts) ? parts.join('') : parts);

async function side(plainRel: string, data: Buffer): Promise<PairSide> {
  return { plainRel, features: await pairFeatures(data) };
}

async function sides(files: Record<string, Buffer>): Promise<PairSide[]> {
  return Promise.all(Object.entries(files).map(([rel, data]) => side(rel, data)));
}

async function pair(deleted: Record<string, Buffer>, added: Record<string, Buffer>, extra: Partial<PairInput> = {}) {
  const input: PairInput = { deleted: await sides(deleted), added: await sides(added), unseen: 0, capped: false, ...extra };
  const result = await pairRenames(input);
  if (result === undefined) throw new Error('cancelled');
  return result;
}

const brief = (pairs: readonly RenamePair[]) => pairs.map((p) => `${p.oldRel} -> ${p.newRel} ${p.percent}`).sort();

/** Deterministic shuffle. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

describe('pairFeatures and commonBytes', () => {
  test('identical plaintext pairs at 100%', async () => {
    const big = Buffer.alloc(MAX_CHUNKED_BYTES + 1, 'a');
    for (const data of [B(lines('t', 20)), binary(4096, 3), Buffer.alloc(0), big]) {
      const result = await pair({ 'old/f': data }, { 'new/g': Buffer.from(data) });
      expect(result.pairs).toEqual([{ oldRel: 'old/f', newRel: 'new/g', percent: 100, stage: 1 }]);
      expect(result.skipped).toBeUndefined();
    }
  });

  test('binary and oversized text pair only when identical', async () => {
    const bin = binary(4096, 5);
    const bin2 = Buffer.from(bin);
    bin2[100] = (bin2[100] as number) ^ 1;
    expect((await pair({ 'a.bin': bin }, { 'b.bin': bin2 })).pairs).toEqual([]);
    const big = Buffer.alloc(MAX_CHUNKED_BYTES + 1, 'a');
    const big2 = Buffer.from(big);
    big2[7] = 0x62;
    const features = await pairFeatures(big);
    expect(features.chunks).toBeUndefined();
    expect((await pair({ 'a.txt': big }, { 'b.txt': big2 })).pairs).toEqual([]);
  });

  test('the threshold is 50%', async () => {
    const L = lines('k', 100);
    const N = lines('j', 100);
    expect(PAIR_MIN_PERCENT).toBe(50);
    const half = await pair({ 'a.txt': B(L) }, { 'b.txt': B([...L.slice(0, 50), ...N.slice(0, 50)]) });
    expect(half.pairs).toEqual([{ oldRel: 'a.txt', newRel: 'b.txt', percent: 50, stage: 3 }]);
    // Common 800 bytes, larger side 1601: one byte short.
    const short = await pair({ 'a.txt': B(L) }, { 'b.txt': B([...L.slice(0, 50), ...N.slice(0, 50), 'z']) });
    expect(short.pairs).toEqual([]);
  });

  test('a size below half of the other is not compared', async () => {
    const a = await pairFeatures(B(lines('s', 6)));
    const b = await pairFeatures(B([...lines('s', 6), ...lines('r', 7)]));
    expect(commonBytes(a, b)).toBeUndefined();
    expect(commonBytes(b, a)).toBeUndefined();
    // Exactly half is compared, and can pair at 50%.
    const half = B(lines('s', 8));
    const twice = B([...lines('s', 8), ...lines('r', 8)]);
    expect(commonBytes(await pairFeatures(half), await pairFeatures(twice))).toBe(128);
    expect((await pair({ 'a.txt': half }, { 'b.txt': twice })).pairs).toEqual([{ oldRel: 'a.txt', newRel: 'b.txt', percent: 50, stage: 3 }]);
  });

  test('chunks split at newline and at 64 bytes', async () => {
    const long = word(200, 11);
    const a = await pairFeatures(B(long));
    const b = await pairFeatures(B(long.slice(0, 128) + word(72, 12)));
    expect(commonBytes(a, b)).toBe(128);
    // The last chunk without a newline counts too.
    expect(commonBytes(a, a)).toBe(200);
    const short = await pairFeatures(B('no newline'));
    expect(commonBytes(short, short)).toBe(10);
    // A line over 64 bytes followed by short lines: the same rule inside a file.
    const c = await pairFeatures(B([`${long}\n`, ...lines('q', 5)]));
    const d = await pairFeatures(B([`${long.slice(0, 64)}${word(137, 13)}\n`, ...lines('q', 5)]));
    expect(commonBytes(c, d)).toBe(64 + 5 * 16);
  });

  test('CR before LF is not counted', async () => {
    const L = lines('c', 50);
    const crlf = await pairFeatures(B(L.map((l) => l.replace('\n', '\r\n'))));
    const lf = await pairFeatures(B(L));
    expect(commonBytes(crlf, lf)).toBe(800);
    expect((await pair({ 'w/a.txt': B(L.map((l) => l.replace('\n', '\r\n'))) }, { 'w/b.txt': B(L) })).pairs).toEqual([
      { oldRel: 'w/a.txt', newRel: 'w/b.txt', percent: 94, stage: 3 },
    ]);
  });

  test('features carry size, hash and an estimate of their memory', async () => {
    const data = B(lines('m', 10));
    const f: PairFeatures = await pairFeatures(data);
    expect(f.size).toBe(160);
    expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(f.text).toBe(true);
    expect(f.chunks?.hashes.length).toBe(10);
    expect(Array.from(f.chunks?.hashes ?? [])).toEqual([...(f.chunks?.hashes ?? [])].sort((x, y) => x - y));
    expect(f.memory).toBe(128 + 8 * 10);
    expect((await pairFeatures(binary(100, 1))).text).toBe(false);
  });
});

describe('pairRenames', () => {
  test('same score prefers same basename, then longer path suffix, then byte order', async () => {
    const same = B(lines('d', 20));
    const r1 = await pair({ 'a/x/util.ts': same, 'b/y/util.ts': same }, { 'c/y/util.ts': same });
    expect(brief(r1.pairs)).toEqual(['b/y/util.ts -> c/y/util.ts 100']);
    const r2 = await pair({ 'x/a.txt': same, 'y/util.ts': same }, { 'z/util.ts': same });
    expect(brief(r2.pairs)).toEqual(['y/util.ts -> z/util.ts 100']);
    const r3 = await pair({ 'q/a.txt': same, 'p/b.txt': same }, { 'z/c.txt': same });
    expect(brief(r3.pairs)).toEqual(['p/b.txt -> z/c.txt 100']);
  });

  test('byte order is code point order, not UTF-16 order', async () => {
    const same = B(lines('u', 4));
    // U+FF21 (UTF-8 EF BC A1) sorts before U+1F600 (F0 9F 98 80); in UTF-16 the surrogate D83D sorts first.
    const r = await pair({ 'x/\u{1F600}.txt': same, 'x/Ａ.txt': same }, { 'y/new.txt': same });
    expect(brief(r.pairs)).toEqual(['x/Ａ.txt -> y/new.txt 100']);
  });

  test('a folder rename pairs every file by suffix', async () => {
    const deleted: Record<string, Buffer> = {};
    const added: Record<string, Buffer> = {};
    for (let k = 1; k <= 5; k++) {
      deleted[`old/p${k}/__init__.py`] = Buffer.alloc(0);
      added[`new/p${k}/__init__.py`] = Buffer.alloc(0);
    }
    const r = await pair(deleted, added);
    expect(brief(r.pairs)).toEqual([1, 2, 3, 4, 5].map((k) => `old/p${k}/__init__.py -> new/p${k}/__init__.py 100`));
  });

  test('input order does not change the result', async () => {
    const L = lines('o', 60);
    const deleted: Record<string, Buffer> = {
      'a/one.txt': B(L.slice(0, 30)),
      'b/one.txt': B(L.slice(0, 30)),
      'c/two.txt': B(L.slice(10, 50)),
      'd/three.txt': B(L.slice(20, 60)),
      'e/__init__.py': Buffer.alloc(0),
      'g/five.txt': B(lines('v', 20)),
    };
    const added: Record<string, Buffer> = {
      'x/one.txt': B(L.slice(0, 30)),
      'y/two.txt': B([...L.slice(10, 40), ...lines('w', 10)]),
      'z/four.txt': B([...L.slice(20, 50), ...lines('v', 10)]),
      'f/__init__.py': Buffer.alloc(0),
      'h/five.txt': B([...lines('v', 18), ...lines('u', 2)]),
    };
    const ds = await sides(deleted);
    const as = await sides(added);
    const first = await pairRenames({ deleted: ds, added: as, unseen: 0, capped: false });
    expect(first?.pairs.map((p) => p.stage)).toEqual([1, 1, 2, 2, 3]);
    const seen = new Set<string>();
    for (let seed = 1; seed <= 20; seed++) {
      const r = await pairRenames({ deleted: shuffled(ds, seed), added: shuffled(as, seed * 7), unseen: 0, capped: false });
      // The same pairs in the same order, with the same stages.
      expect(r).toEqual(first);
    }
    for (const p of first?.pairs ?? []) {
      expect(seen.has(p.oldRel) || seen.has(p.newRel)).toBe(false);
      seen.add(p.oldRel);
      seen.add(p.newRel);
    }
  });

  test('no pair is below 50%', async () => {
    let s = 99;
    const rnd = () => {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      return s;
    };
    for (let t = 0; t < 100; t++) {
      const deleted: Record<string, Buffer> = {};
      const added: Record<string, Buffer> = {};
      for (let k = 0; k < 3; k++) {
        const L = lines(`r${t}${k}`, 20 + (rnd() % 40));
        const keep = rnd() % 100;
        deleted[`d/${k}.txt`] = B(L);
        added[`n/${k}.txt`] = B(L.map((l, i) => (rnd() % 100 < keep ? l : line(`z${t}`, i * 10 + k))));
      }
      const ds = await sides(deleted);
      const as = await sides(added);
      const r = await pairRenames({ deleted: ds, added: as, unseen: 0, capped: false });
      for (const p of r?.pairs ?? []) {
        const a = ds.find((x) => x.plainRel === p.oldRel)?.features as PairFeatures;
        const b = as.find((x) => x.plainRel === p.newRel)?.features as PairFeatures;
        const big = Math.max(a.size, b.size);
        if (p.stage === 1) continue;
        const common = commonBytes(a, b) as number;
        expect(2 * common).toBeGreaterThanOrEqual(big);
        expect(p.percent).toBe(Math.floor((100 * common) / big));
      }
    }
  });

  test('an incomplete screen makes only one-to-one identical pairs', async () => {
    const L = lines('i', 40);
    const same = B(lines('s', 10));
    const ds = [await side('a/similar.txt', B(L)), await side('a/same.txt', same), { plainRel: 'a/locked.txt', unread: 'waiting-keys' as const }];
    const as = [await side('b/similar.txt', B([...L.slice(0, 30), ...lines('j', 10)])), await side('b/same2.txt', same)];
    const r = await pairRenames({ deleted: ds, added: as, unseen: 0, capped: false });
    expect(brief(r?.pairs ?? [])).toEqual(['a/same.txt -> b/same2.txt 100']);
    expect(r?.skipped).toBe('waiting-keys');
    expect(r?.waitingKeys).toBe(true);
    const capped = await pairRenames({ deleted: ds, added: as, unseen: 0, capped: true });
    expect(brief(capped?.pairs ?? [])).toEqual(['a/same.txt -> b/same2.txt 100']);
    expect(capped?.skipped).toBe('cap');
    expect(capped?.waitingKeys).toBe(true);
    const unreadable = await pairRenames({ deleted: [...ds.slice(0, 2), { plainRel: 'a/bad.txt', unread: 'unreadable' }], added: as, unseen: 0, capped: false });
    expect(unreadable?.skipped).toBe('unreadable');
    expect(unreadable?.waitingKeys).toBe(false);
    // Unreadable wins over waiting for a key as the reason; the wait still asks to pair again.
    const both = await pairRenames({ deleted: [...ds, { plainRel: 'a/bad.txt', unread: 'unreadable' }], added: as, unseen: 0, capped: false });
    expect(both?.skipped).toBe('unreadable');
    expect(both?.waitingKeys).toBe(true);
  });

  test('duplicated content on an incomplete screen makes no pair', async () => {
    const same = B(lines('p', 10));
    const ds = [await side('a/one.txt', same), await side('b/one.txt', same)];
    const as = [await side('c/one.txt', same)];
    const incomplete = await pairRenames({ deleted: [...ds, { plainRel: 'x/unread.txt', unread: 'waiting-keys' }], added: as, unseen: 0, capped: false });
    expect(incomplete?.pairs).toEqual([]);
    const complete = await pairRenames({ deleted: ds, added: as, unseen: 0, capped: false });
    expect(complete?.pairs.length).toBe(1);
  });

  test('unseen candidates make the screen incomplete', async () => {
    const L = lines('e', 40);
    const same = B(lines('q', 5));
    const r = await pair({ 'a.txt': B(L), 'one.txt': same }, { 'b.txt': B([...L.slice(0, 30), ...lines('f', 10)]), 'two.txt': same }, { unseen: 1 });
    expect(r.pairs).toEqual([{ oldRel: 'one.txt', newRel: 'two.txt', percent: 100, stage: 1 }]);
    expect(r.skipped).toBe('unreadable');
    expect(r.waitingKeys).toBe(false);
  });

  test('the all-pairs cap keeps stage 1 and 2 pairs', async () => {
    const L = lines('g', 40);
    const M = lines('h', 40);
    const K = lines('k', 40);
    const deleted = {
      'same/x.txt': B(lines('q', 8)),
      'lib/conf.txt': B(K),
      'lib/a.txt': B(L),
      'lib/b.txt': B(M),
    };
    const added = {
      'same/y.txt': B(lines('q', 8)),
      'app/conf.txt': B([...K.slice(0, 35), ...lines('w', 5)]),
      'app/c.txt': B([...L.slice(0, 30), ...lines('u', 10)]),
      'app/d.txt': B([...M.slice(0, 30), ...lines('t', 10)]),
    };
    const input: PairInput = { deleted: await sides(deleted), added: await sides(added), unseen: 0, capped: false };
    const r = await pairRenames(input, { maxAllPairs: 3 });
    expect(brief(r?.pairs ?? [])).toEqual(['lib/conf.txt -> app/conf.txt 87', 'same/x.txt -> same/y.txt 100']);
    expect(r?.skipped).toBe('cap');
    const all = await pairRenames(input, { maxAllPairs: 4 });
    expect(all?.pairs.length).toBe(4);
    expect(all?.skipped).toBeUndefined();
  });

  test('capped input is skipped as cap', async () => {
    const L = lines('y', 40);
    const r = await pair({ 'a.txt': B(L), 'same.txt': B(lines('z', 3)) }, { 'b.txt': B([...L.slice(0, 35), ...lines('x', 5)]), 'same2.txt': B(lines('z', 3)) }, { capped: true });
    expect(brief(r.pairs)).toEqual(['same.txt -> same2.txt 100']);
    expect(r.skipped).toBe('cap');
  });

  test('the basename stage needs a unique name at 75%', async () => {
    expect(PAIR_BASENAME_MIN_PERCENT).toBe(75);
    const L = lines('a', 100);
    const N = lines('n', 100);
    const O = lines('o', 100);
    for (const pct of [75, 74, 60]) {
      const r = await pair(
        { 'lib/conf.txt': B([...L.slice(0, pct), ...N.slice(0, 100 - pct)]), 'lib/other.txt': B([...L.slice(0, 90), ...O.slice(0, 10)]) },
        { 'app/conf.txt': B(L) },
      );
      expect(r.pairs).toEqual(
        pct >= 75
          ? [{ oldRel: 'lib/conf.txt', newRel: 'app/conf.txt', percent: pct, stage: 2 }]
          : [{ oldRel: 'lib/other.txt', newRel: 'app/conf.txt', percent: 90, stage: 3 }],
      );
    }
    const alone = await pair({ 'lib/conf.txt': B([...L.slice(0, 60), ...N.slice(0, 40)]) }, { 'app/conf.txt': B(L) });
    expect(alone.pairs).toEqual([{ oldRel: 'lib/conf.txt', newRel: 'app/conf.txt', percent: 60, stage: 3 }]);
    // The name twice on one side: no stage 2, even at 80%.
    const twice = await pair(
      { 'lib/conf.txt': B([...L.slice(0, 80), ...N.slice(0, 20)]) },
      { 'app/conf.txt': B(L), 'web/conf.txt': B(O) },
    );
    expect(twice.pairs.map((p) => p.stage)).toEqual([3]);
  });

  test('the basename stage looks at the names left after stage 1', async () => {
    const X = B(lines('x', 20));
    const Y = lines('y', 20);
    // conf.txt is on both sides twice, but stage 1 takes one of each, so the rest is one on each side.
    const r = await pair(
      { 'a/conf.txt': X, 'b/conf.txt': B(Y) },
      { 'c/conf.txt': X, 'd/conf.txt': B([...Y.slice(0, 16), ...lines('z', 4)]) },
    );
    expect(r.pairs).toEqual([
      { oldRel: 'a/conf.txt', newRel: 'c/conf.txt', percent: 100, stage: 1 },
      { oldRel: 'b/conf.txt', newRel: 'd/conf.txt', percent: 80, stage: 2 },
    ]);
  });

  test('pairing yields and can be cancelled', async () => {
    let yields = 0;
    const yieldNow = async () => {
      yields++;
    };
    const text = Buffer.alloc(3 * FEATURE_YIELD_BYTES + 1, 'a\n');
    const quiet = await pairFeatures(text);
    const yielding = await pairFeatures(text, { yieldNow });
    expect(yields).toBe(4);
    expect(yielding).toEqual(quiet);
    // 10 x 13 comparisons in stage 3: a yield after every 64th.
    const deleted: PairSide[] = [];
    const added: PairSide[] = [];
    for (let k = 0; k < 10; k++) deleted.push(await side(`d/a${k}.txt`, B(lines(`d${k}`, 10))));
    for (let k = 0; k < 13; k++) added.push(await side(`n/b${k}.txt`, B(lines(`n${k}`, 10))));
    yields = 0;
    await pairRenames({ deleted, added, unseen: 0, capped: false }, { yieldNow });
    expect(yields).toBe(Math.floor(130 / 64));
    let calls = 0;
    const cancelled = await pairRenames(
      { deleted, added, unseen: 0, capped: false },
      { yieldNow, cancelled: () => ++calls > 1 },
    );
    expect(cancelled).toBeUndefined();
  });
});

describe('S1 data matches git', () => {
  for (const c of [...s1Cases(), ...randomCases()]) {
    test(c.name, async () => {
      const r = await pair(c.deleted, c.added);
      const want = c.differsFromGit ?? c.git;
      expect(brief(r.pairs)).toEqual(brief(want.map((p) => ({ ...p, stage: 1 as const }))));
    });
  }
});
