/**
 * Rename-pairing cases from the M10 Task 1 spike (S1), with what git 2.56 `diff -M` made of each
 * (docs/superpowers/reports/2026-12-17-m10-spikes.md). The data is generated, so the same cases can be
 * committed to a plain git repository to check the expectations again.
 */

/** A 16-byte line: tag, index, padding, newline. */
export function line(tag: string, k: number): string {
  const head = `${tag}-${String(k).padStart(4, '0')}-`;
  return `${head.padEnd(15, 'x')}\n`;
}

export function lines(tag: string, n: number, from = 0): string[] {
  return Array.from({ length: n }, (_, i) => line(tag, from + i));
}

/** Deterministic bytes (LCG), with a NUL at 10 so that the data is binary. */
export function binary(size: number, seed: number): Buffer {
  const out = Buffer.alloc(size);
  let s = seed >>> 0;
  for (let i = 0; i < size; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    out[i] = s >>> 24;
  }
  if (size > 10) out[10] = 0;
  return out;
}

/** Deterministic letters and digits, no newline. */
export function word(size: number, seed: number): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = seed >>> 0;
  let out = '';
  for (let i = 0; i < size; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    out += chars[(s >>> 16) % chars.length];
  }
  return out;
}

export interface S1Case {
  name: string;
  deleted: Record<string, Buffer>;
  added: Record<string, Buffer>;
  /** git 2.56's pairs: `old -> new` with its R score. */
  git: Array<{ oldRel: string; newRel: string; percent: number }>;
  /** Where this design differs from git on purpose, the pairs it expects instead. */
  differsFromGit?: Array<{ oldRel: string; newRel: string; percent: number }>;
}

const B = (parts: string[] | string): Buffer => Buffer.from(Array.isArray(parts) ? parts.join('') : parts);

export function s1Cases(): S1Case[] {
  const cases: S1Case[] = [];
  const L = lines('a', 100);
  const N = lines('n', 100);
  const O = lines('o', 100);
  cases.push({
    name: 'identical',
    deleted: { 'a/x.txt': B(L.slice(0, 30)) },
    added: { 'b/y.txt': B(L.slice(0, 30)) },
    git: [{ oldRel: 'a/x.txt', newRel: 'b/y.txt', percent: 100 }],
  });
  cases.push({
    name: 'edit 50%',
    deleted: { 'p/one.txt': B(L) },
    added: { 'q/two.txt': B([...L.slice(0, 50), ...N.slice(0, 50)]) },
    git: [{ oldRel: 'p/one.txt', newRel: 'q/two.txt', percent: 50 }],
  });
  cases.push({
    name: 'edit 49%',
    deleted: { 'p/one.txt': B(L) },
    added: { 'q/two.txt': B([...L.slice(0, 49), ...N.slice(0, 51)]) },
    git: [],
  });
  cases.push({
    name: 'same content, same name twice',
    deleted: { 'a/x/util.ts': B(L.slice(0, 20)), 'b/y/util.ts': B(L.slice(0, 20)) },
    added: { 'c/y/util.ts': B(L.slice(0, 20)) },
    git: [{ oldRel: 'a/x/util.ts', newRel: 'c/y/util.ts', percent: 100 }],
    differsFromGit: [{ oldRel: 'b/y/util.ts', newRel: 'c/y/util.ts', percent: 100 }],
  });
  for (const pct of [75, 74, 60]) {
    const conf = B([...L.slice(0, pct), ...N.slice(0, 100 - pct)]);
    const other = B([...L.slice(0, 90), ...O.slice(0, 10)]);
    cases.push({
      name: `same name ${pct}% against another name at 90%`,
      deleted: { 'lib/conf.txt': conf, 'lib/other.txt': other },
      added: { 'app/conf.txt': B(L) },
      git:
        pct >= 75
          ? [{ oldRel: 'lib/conf.txt', newRel: 'app/conf.txt', percent: pct }]
          : [{ oldRel: 'lib/other.txt', newRel: 'app/conf.txt', percent: 90 }],
    });
  }
  cases.push({
    name: 'same name 60% alone',
    deleted: { 'lib/conf.txt': B([...L.slice(0, 60), ...N.slice(0, 40)]) },
    added: { 'app/conf.txt': B(L) },
    git: [{ oldRel: 'lib/conf.txt', newRel: 'app/conf.txt', percent: 60 }],
  });
  {
    const conf = B([...L.slice(0, 80), ...N.slice(0, 20)]);
    const x = B([...L.slice(0, 90), ...N.slice(50, 60)]);
    cases.push({
      name: 'a name twice on the new side',
      deleted: { 'lib/conf.txt': conf, 'lib/x.txt': x },
      added: { 'app/conf.txt': B(L), 'web/conf.txt': B(O) },
      git: [{ oldRel: 'lib/x.txt', newRel: 'app/conf.txt', percent: 90 }],
    });
    cases.push({
      name: 'a name twice on the old side',
      deleted: { 'lib/conf.txt': conf, 'etc/conf.txt': B(O), 'lib/x.txt': x },
      added: { 'app/conf.txt': B(L) },
      git: [{ oldRel: 'lib/x.txt', newRel: 'app/conf.txt', percent: 90 }],
    });
  }
  {
    const deleted: Record<string, Buffer> = {};
    const added: Record<string, Buffer> = {};
    const git: S1Case['git'] = [];
    for (let k = 1; k <= 5; k++) {
      deleted[`old/p${k}/__init__.py`] = Buffer.alloc(0);
      added[`new/p${k}/__init__.py`] = Buffer.alloc(0);
      const mod = B(lines(`m${k}`, 10));
      deleted[`old/p${k}/mod.py`] = mod;
      added[`new/p${k}/mod.py`] = mod;
      git.push({ oldRel: `old/p${k}/__init__.py`, newRel: `new/p${k}/__init__.py`, percent: 100 });
      git.push({ oldRel: `old/p${k}/mod.py`, newRel: `new/p${k}/mod.py`, percent: 100 });
    }
    cases.push({ name: 'folder rename with empty __init__.py', deleted, added, git });
  }
  {
    const bin = binary(4096, 7);
    const changed = Buffer.from(bin);
    changed[2000] = (changed[2000] as number) ^ 0xff;
    cases.push({
      name: 'binary, same bytes',
      deleted: { 'assets/logo.bin': bin },
      added: { 'img/logo2.bin': Buffer.from(bin) },
      git: [{ oldRel: 'assets/logo.bin', newRel: 'img/logo2.bin', percent: 100 }],
    });
    cases.push({
      name: 'binary, one byte changed',
      deleted: { 'assets/logo.bin': bin },
      added: { 'img/logo2.bin': changed },
      git: [{ oldRel: 'assets/logo.bin', newRel: 'img/logo2.bin', percent: 98 }],
      differsFromGit: [],
    });
  }
  cases.push({
    name: 'CRLF to LF',
    deleted: { 'w/a.txt': B(L.slice(0, 50).map((l) => l.replace('\n', '\r\n'))) },
    added: { 'w/b.txt': B(L.slice(0, 50)) },
    git: [{ oldRel: 'w/a.txt', newRel: 'w/b.txt', percent: 94 }],
  });
  cases.push({
    name: 'empty file',
    deleted: { 'e/e1.txt': Buffer.alloc(0) },
    added: { 'e/e2.txt': Buffer.alloc(0) },
    git: [{ oldRel: 'e/e1.txt', newRel: 'e/e2.txt', percent: 100 }],
  });
  cases.push({
    name: 'one line, one byte changed',
    deleted: { 'o/a.txt': B('const value = 1;') },
    added: { 'o/b.txt': B('const value = 2;') },
    git: [],
  });
  {
    // Mixed characters: git's chunk hash keeps only the last few characters, so runs of one character collide there.
    const long = word(200, 11);
    cases.push({
      name: 'a 200-byte line, first 128 bytes kept',
      deleted: { 'l/a.txt': B(long) },
      added: { 'l/b.txt': B(long.slice(0, 128) + word(72, 12)) },
      git: [{ oldRel: 'l/a.txt', newRel: 'l/b.txt', percent: 64 }],
    });
  }
  cases.push({
    name: 'size below half',
    deleted: { 's/a.txt': B(L.slice(0, 6)) },
    added: { 's/b.txt': B([...L.slice(0, 6), ...N.slice(0, 7)]) },
    git: [],
  });
  {
    const tie1 = B([...L.slice(0, 60), ...lines('t', 40)]);
    const tie2 = B([...L.slice(0, 60), ...lines('u', 40)]);
    cases.push({
      name: 'equal scores on the new side',
      deleted: { 'a.txt': B(L) },
      added: { 'n/c.txt': tie1, 'm/b.txt': tie2 },
      git: [{ oldRel: 'a.txt', newRel: 'm/b.txt', percent: 60 }],
    });
    cases.push({
      name: 'equal scores on the old side',
      deleted: { 'n/c.txt': tie1, 'm/b.txt': tie2 },
      added: { 'a.txt': B(L) },
      git: [{ oldRel: 'm/b.txt', newRel: 'a.txt', percent: 60 }],
    });
  }
  {
    const same = B(L.slice(0, 30));
    cases.push({
      name: 'same content twice on both sides',
      deleted: { 'a/one.txt': same, 'b/two.txt': same },
      added: { 'c/three.txt': same, 'd/four.txt': same },
      git: [
        { oldRel: 'a/one.txt', newRel: 'c/three.txt', percent: 100 },
        { oldRel: 'b/two.txt', newRel: 'd/four.txt', percent: 100 },
      ],
    });
  }
  {
    const A = lines('x', 40);
    const Y = lines('y', 40);
    const Z = lines('z', 40);
    cases.push({
      name: 'greedy: a-c 75%, a-d 55%, b-d 45%',
      deleted: { 'g/a.txt': B(A), 'g/b.txt': B(Y) },
      added: { 'h/c.txt': B([...A.slice(0, 30), ...Z.slice(0, 10)]), 'h/d.txt': B([...A.slice(0, 22), ...Y.slice(0, 18)]) },
      git: [{ oldRel: 'g/a.txt', newRel: 'h/c.txt', percent: 75 }],
    });
  }
  return cases;
}
