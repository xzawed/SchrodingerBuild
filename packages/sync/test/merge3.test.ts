import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { LINE_DIFF_MAX_MS } from '../src/line-diff.js';
import {
  MAX_MERGE_BYTES,
  MAX_MERGE_LINES,
  MERGE_LABELS,
  isMergeableText,
  merge3,
} from '../src/merge3.js';

const FIXTURES = fileURLToPath(new URL('./fixtures/merge3/', import.meta.url));
const CASES = readdirSync(FIXTURES, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

function load(name: string) {
  const read = (f: string) => readFileSync(`${FIXTURES}${name}/${f}.txt`);
  return { base: read('base'), ours: read('ours'), theirs: read('theirs'), git: read('git') };
}

// Cases where our output is allowed to differ from `git merge-file --diff3`.
// A new difference, or a listed case that starts to match, fails the test.
const KNOWN_DIFFERENCES: Record<string, string> = {};

function lines(b: Buffer): string[] {
  return b.toString('utf8').split(/(?<=\n)/);
}

// Deep-comparing a 1 MiB Buffer with toEqual is slow (seconds); compare the bytes with equals().
function expectRoundTrip(r: ReturnType<typeof merge3>, expected: Buffer): void {
  expect(r.kind).toBe('merged');
  if (r.kind !== 'merged') return;
  expect(r.conflicts).toBe(0);
  expect(r.text.equals(expected)).toBe(true);
}

function mergedText(r: ReturnType<typeof merge3>): Buffer {
  if (r.kind !== 'merged') throw new Error(`expected merged, got ${r.kind}`);
  return r.text;
}

test('there are seven fixture cases', () => {
  expect(CASES).toEqual([
    'adjacent-lines',
    'both-add-different',
    'crlf',
    'disjoint-edits',
    'no-final-newline',
    'one-side-delete',
    'same-line-edit',
  ]);
});

test('a change on one side only is taken', () => {
  for (const c of CASES) {
    const { base, ours, theirs } = load(c);
    for (const style of ['merge', 'diff3'] as const) {
      const a = merge3({ base, ours: base, theirs, style });
      expect(a).toEqual({ kind: 'merged', text: theirs, conflicts: 0 });
      const b = merge3({ base, ours, theirs: base, style });
      expect(b).toEqual({ kind: 'merged', text: ours, conflicts: 0 });
    }
  }
});

test('identical sides give that side', () => {
  for (const c of CASES) {
    const { base, ours } = load(c);
    expect(merge3({ base, ours, theirs: Buffer.from(ours), style: 'diff3' })).toEqual({
      kind: 'merged',
      text: ours,
      conflicts: 0,
    });
  }
});

test('a missing base merges against an empty base', () => {
  const ours = Buffer.from('a\n');
  const theirs = Buffer.from('b\n');
  const r = merge3({ ours, theirs, style: 'merge' });
  expect(r.kind).toBe('merged');
  expect(r.kind === 'merged' && r.conflicts).toBe(1);
  expect(mergedText(r).toString()).toBe(
    '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> incoming\n',
  );
  const same = merge3({ ours, theirs: Buffer.from(ours), style: 'merge' });
  expect(same).toEqual({ kind: 'merged', text: ours, conflicts: 0 });
});

function counts(ls: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of ls) m.set(l, (m.get(l) ?? 0) + 1);
  return m;
}

test('no change is lost', () => {
  for (const c of CASES) {
    const { base, ours, theirs } = load(c);
    const [cb, co, ct] = [base, ours, theirs].map((b) => counts(lines(b))) as [
      Map<string, number>,
      Map<string, number>,
      Map<string, number>,
    ];
    // The last line of a side may lack a newline; inside a conflict it gains one.
    const lastNoEol = new Set(
      [ours, theirs]
        .map((b) => lines(b).at(-1))
        .filter((l): l is string => l !== undefined && !l.endsWith('\n')),
    );
    for (const style of ['merge', 'diff3'] as const) {
      const out = counts(lines(mergedText(merge3({ base, ours, theirs, style }))));
      const have = (l: string) =>
        (out.get(l) ?? 0) +
        (lastNoEol.has(l) ? (out.get(`${l}\n`) ?? 0) + (out.get(`${l}\r\n`) ?? 0) : 0);
      for (const l of new Set([...co.keys(), ...ct.keys()])) {
        const need = cb.has(l)
          ? Math.min(co.get(l) ?? 0, ct.get(l) ?? 0) // kept by both sides
          : Math.max(co.get(l) ?? 0, ct.get(l) ?? 0); // added by a side
        expect(have(l), `${c}/${style}: ${JSON.stringify(l)} lost`).toBeGreaterThanOrEqual(need);
      }
    }
  }
});

describe('a leading UTF-8 BOM', () => {
  const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
  const withBom = (s: string) => Buffer.concat([BOM, Buffer.from(s)]);

  test('identical BOM-prefixed sides round-trip byte for byte', () => {
    const x = withBom('a\n');
    expect(merge3({ base: x, ours: x, theirs: Buffer.from(x), style: 'merge' })).toEqual({
      kind: 'merged',
      text: x,
      conflicts: 0,
    });
  });

  test('a one-sided edit keeps the BOM of that side', () => {
    const base = withBom('a\nb\n');
    const theirs = withBom('a\nB\n');
    expect(merge3({ base, ours: Buffer.from(base), theirs, style: 'diff3' })).toEqual({
      kind: 'merged',
      text: theirs,
      conflicts: 0,
    });
  });

  test('a BOM-only buffer round-trips', () => {
    expect(merge3({ base: BOM, ours: BOM, theirs: Buffer.from(BOM), style: 'merge' })).toEqual({
      kind: 'merged',
      text: BOM,
      conflicts: 0,
    });
  });

  test('marker line ends come from the first line of ours even with a BOM', () => {
    const base = withBom('x\r\n');
    const r = merge3({ base, ours: withBom('a\r\n'), theirs: withBom('b\r\n'), style: 'merge' });
    const text = mergedText(r).toString('latin1');
    expect(r.kind === 'merged' && r.conflicts).toBe(1);
    expect(text.startsWith('<<<<<<< HEAD\r\n')).toBe(true);
    expect(text).toContain('=======\r\n');
    expect(text.endsWith('>>>>>>> incoming\r\n')).toBe(true);
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');
    const lf = merge3({
      base: withBom('x\n'),
      ours: withBom('a\n'),
      theirs: withBom('b\n'),
      style: 'merge',
    });
    expect(mergedText(lf).toString('latin1')).not.toContain('\r');
  });
});

test('the same input gives the same bytes', () => {
  for (const c of CASES) {
    const { base, ours, theirs } = load(c);
    const a = merge3({ base, ours, theirs, style: 'diff3' });
    const b = merge3({ base, ours, theirs, style: 'diff3' });
    expect(a).toEqual(b);
  }
});

test('the labels are fixed ASCII names', () => {
  expect(MERGE_LABELS).toEqual({ ours: 'HEAD', base: 'base', theirs: 'incoming' });
});

describe('conflict markers', () => {
  const { base, ours, theirs } = load('same-line-edit');

  test('diff3 style includes the base section', () => {
    const r = merge3({ base, ours, theirs, style: 'diff3' });
    expect(r.kind === 'merged' && r.conflicts).toBe(1);
    const out = lines(mergedText(r));
    const i = out.indexOf('<<<<<<< HEAD\n');
    expect(out.slice(i, i + 7)).toEqual([
      '<<<<<<< HEAD\n',
      'const delta = 40;\n',
      '||||||| base\n',
      'const delta = 4;\n',
      '=======\n',
      'const delta = 400;\n',
      '>>>>>>> incoming\n',
    ]);
  });

  test('merge style has two sections', () => {
    const r = merge3({ base, ours, theirs, style: 'merge' });
    const out = lines(mergedText(r));
    const i = out.indexOf('<<<<<<< HEAD\n');
    expect(out.slice(i, i + 5)).toEqual([
      '<<<<<<< HEAD\n',
      'const delta = 40;\n',
      '=======\n',
      'const delta = 400;\n',
      '>>>>>>> incoming\n',
    ]);
    expect(out.some((l) => l.startsWith('|||||||'))).toBe(false);
  });

  test('CRLF input gets CRLF marker lines', () => {
    const f = load('crlf');
    const text = mergedText(merge3({ ...f, style: 'diff3' })).toString('latin1');
    expect(text).toContain('<<<<<<< HEAD\r\nconst delta = 40;\r\n||||||| base\r\n');
    expect(text).toContain('=======\r\nconst delta = 400;\r\n>>>>>>> incoming\r\n');
    // No bare LF anywhere: content lines are untouched, marker lines match them.
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');
  });

  test('a side without a final newline still puts the marker on its own line', () => {
    const f = load('no-final-newline');
    const text = mergedText(merge3({ ...f, style: 'diff3' })).toString();
    expect(text).toContain('const theta = 80;\n||||||| base\n');
    expect(text).toContain('const theta = 800;\n>>>>>>> incoming\n');
    const r = merge3({
      base: Buffer.from('x\n'),
      ours: Buffer.from('y'),
      theirs: Buffer.from('z'),
      style: 'merge',
    });
    expect(mergedText(r).toString()).toBe('<<<<<<< HEAD\ny\n=======\nz\n>>>>>>> incoming\n');
  });
});

describe('rejected input', () => {
  const ok = Buffer.from('a\n');

  test('binary or invalid UTF-8 is not merged', () => {
    const nul = Buffer.from('a\0b\n');
    const bad = Buffer.from([0x61, 0xff, 0x0a]);
    for (const x of [nul, bad]) {
      expect(merge3({ base: ok, ours: x, theirs: ok, style: 'merge' })).toEqual({ kind: 'binary' });
      expect(merge3({ base: ok, ours: ok, theirs: x, style: 'merge' })).toEqual({ kind: 'binary' });
      expect(merge3({ base: x, ours: ok, theirs: ok, style: 'merge' })).toEqual({ kind: 'binary' });
      expect(isMergeableText(x)).toBe(false);
    }
    expect(isMergeableText(ok)).toBe(true);
    expect(isMergeableText(Buffer.alloc(0))).toBe(true);
  });

  test('a NUL at byte 8001 is not binary but one at 8000 is', () => {
    const late = Buffer.alloc(8001, 0x61);
    late[8000] = 0; // 8001st byte, outside the window
    expect(isMergeableText(late)).toBe(true);
    const edge = Buffer.alloc(8001, 0x61);
    edge[7999] = 0; // 8000th byte, inside the window
    expect(isMergeableText(edge)).toBe(false);
  });

  test('over 1 MiB is too-large', () => {
    const big = Buffer.alloc(MAX_MERGE_BYTES + 1, 0x61);
    expect(merge3({ base: ok, ours: big, theirs: ok, style: 'merge' })).toEqual({
      kind: 'too-large',
    });
    expect(merge3({ base: ok, ours: ok, theirs: big, style: 'merge' })).toEqual({
      kind: 'too-large',
    });
    expect(merge3({ base: big, ours: ok, theirs: ok, style: 'merge' })).toEqual({
      kind: 'too-large',
    });
    // Size is checked before the text test.
    const bigBinary = Buffer.alloc(MAX_MERGE_BYTES + 1, 0);
    expect(merge3({ base: ok, ours: bigBinary, theirs: ok, style: 'merge' }).kind).toBe(
      'too-large',
    );
    // Exactly 1 MiB is accepted.
    const exact = Buffer.alloc(MAX_MERGE_BYTES, 0x61);
    expectRoundTrip(merge3({ base: exact, ours: exact, theirs: exact, style: 'merge' }), exact);
  });

  test('more than 50,000 lines is too-complex', () => {
    const many = Buffer.from('\n'.repeat(MAX_MERGE_LINES + 1));
    expect(many.length).toBeLessThanOrEqual(MAX_MERGE_BYTES);
    expect(merge3({ base: ok, ours: many, theirs: ok, style: 'merge' })).toEqual({
      kind: 'too-complex',
    });
    expect(merge3({ base: ok, ours: ok, theirs: many, style: 'merge' })).toEqual({
      kind: 'too-complex',
    });
    expect(merge3({ base: many, ours: ok, theirs: ok, style: 'merge' })).toEqual({
      kind: 'too-complex',
    });
    const exact = Buffer.from('\n'.repeat(MAX_MERGE_LINES));
    expectRoundTrip(merge3({ base: exact, ours: exact, theirs: exact, style: 'merge' }), exact);
    // A last line without a newline counts as a line.
    const noEol = Buffer.from(`${'\n'.repeat(MAX_MERGE_LINES)}x`);
    expect(merge3({ base: ok, ours: noEol, theirs: ok, style: 'merge' }).kind).toBe(
      'too-complex',
    );
  });
});

test('fixtures match git merge-file except the listed cases', () => {
  for (const c of CASES) {
    const { base, ours, theirs, git } = load(c);
    const got = mergedText(merge3({ base, ours, theirs, style: 'diff3' }));
    const same = got.equals(git);
    if (c in KNOWN_DIFFERENCES) {
      expect(same, `${c} now matches git; remove it from KNOWN_DIFFERENCES`).toBe(false);
    } else {
      expect(got.toString('latin1'), `${c} differs from git`).toBe(git.toString('latin1'));
    }
  }
});

/** A clock that moves `ms` at every look, so what a comparison may do does not depend on the machine. */
function ticking(ms: number): () => number {
  let at = 0;
  return () => (at += ms);
}

describe('the worst shapes under the limits', () => {
  // More than twice what the steps between two looks took where they were measured (about 4 ms).
  const LOOK_MS = 10;
  // Seeded PRNG so the shapes are the same on every machine.
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }
  const join = (ls: string[]) => Buffer.from(ls.join(''));

  const shapes: Record<string, () => { base: Buffer; ours: Buffer; theirs: Buffer; marks: [string, string] }> = {
    'about 1 MiB of code, 200 edits on each side': () => {
      const base: string[] = [];
      let bytes = 0;
      for (let i = 0; bytes < MAX_MERGE_BYTES - 200; i++) {
        const l = `  const value${i} = compute(${i}, 'argument-${i}');\n`;
        base.push(l);
        bytes += l.length;
      }
      const ours = [...base];
      const theirs = [...base];
      const step = Math.floor(base.length / 200);
      for (let k = 0; k < 200; k++) {
        ours[k * step] = `  // ours ${k}\n`;
        theirs[k * step + Math.floor(step / 2)] = `  // theirs ${k}\n`;
      }
      const marks: [string, string] = ['  // ours 0\n', '  // theirs 0\n'];
      return { base: join(base), ours: join(ours), theirs: join(theirs), marks };
    },
    '50,000 identical lines with insertions in different places': () => {
      const base = Array.from({ length: MAX_MERGE_LINES - 200 }, () => 'x\n');
      const ours = [...base];
      const theirs = [...base];
      // Insert from the back so the indexes stay valid.
      for (let k = 99; k >= 0; k--) {
        ours.splice(k * 400 + 10, 0, `ours ${k}\n`);
        theirs.splice(k * 400 + 300, 0, `theirs ${k}\n`);
      }
      const marks: [string, string] = ['ours 0\n', 'theirs 0\n'];
      return { base: join(base), ours: join(ours), theirs: join(theirs), marks };
    },
    'two lines alternating for 50,000 lines': () => {
      const base: string[] = Array.from({ length: MAX_MERGE_LINES - 200 }, (_, i) =>
        i % 2 ? 'b\n' : 'a\n',
      );
      const ours = base.filter((_, i) => i % 500 !== 7);
      const theirs = [...base];
      for (let k = 99; k >= 0; k--) theirs.splice(k * 500 + 250, 0, 'c\n');
      ours[100] = 'ours-marker\n';
      theirs[3000] = 'theirs-marker\n';
      const marks: [string, string] = ['ours-marker\n', 'theirs-marker\n'];
      return { base: join(base), ours: join(ours), theirs: join(theirs), marks };
    },
    '50,000 different lines shuffled on both sides': () => {
      const n = MAX_MERGE_LINES;
      const base = Array.from({ length: n }, (_, i) => `line ${i}\n`);
      const shuffle = (seed: number) => {
        const r = rng(seed);
        const a = [...base];
        for (let i = a.length - 1; i > 0; i--) {
          const j = Math.floor(r() * (i + 1));
          [a[i], a[j]] = [a[j]!, a[i]!];
        }
        return a;
      };
      const ours = shuffle(1);
      const theirs = shuffle(2);
      ours[0] = 'ours-marker\n';
      theirs[0] = 'theirs-marker\n';
      const marks: [string, string] = ['ours-marker\n', 'theirs-marker\n'];
      return { base: join(base), ours: join(ours), theirs: join(theirs), marks };
    },
  };

  for (const [name, make] of Object.entries(shapes)) {
    test(name, () => {
      const { base, ours, theirs, marks } = make();
      expect(base.length).toBeLessThanOrEqual(MAX_MERGE_BYTES);
      expect(ours.length).toBeLessThanOrEqual(MAX_MERGE_BYTES);
      expect(theirs.length).toBeLessThanOrEqual(MAX_MERGE_BYTES);
      const t0 = performance.now();
      const r = merge3({ base, ours, theirs, style: 'diff3', now: ticking(LOOK_MS) });
      const ms = performance.now() - t0;
      console.log(`merge3 timing: ${name}: ${Math.round(ms)} ms (${r.kind})`);
      expect(r.kind).toBe('merged');
      if (r.kind === 'merged') {
        const text = r.text.toString();
        expect(text.length).toBeGreaterThan(0);
        for (const m of marks) expect(text, `missing ${JSON.stringify(m)}`).toContain(m);
      }
      expect(ms).toBeLessThan(5000);
    });
  }

  // Few different lines in another order on each side: the loop's steps grow with the square of the lines.
  const few = (seed: number, lines: number) => {
    const r = rng(seed);
    return join(Array.from({ length: lines }, () => `value ${Math.floor(r() * 10)}\n`));
  };

  test('few different lines, rewritten as a whole, stop at the time limit', () => {
    const base = few(1, 20_000);
    const other = few(2, 20_000);
    expect(merge3({ base, ours: other, theirs: base, style: 'merge', now: ticking(LOOK_MS) })).toEqual({ kind: 'too-complex' });
    expect(merge3({ base, ours: base, theirs: other, style: 'merge', now: ticking(LOOK_MS) })).toEqual({ kind: 'too-complex' });
    // The same shape a tenth as long is merged.
    expect(merge3({ base: few(1, 2_000), ours: few(2, 2_000), theirs: few(1, 2_000), style: 'merge', now: ticking(LOOK_MS) }).kind).toBe('merged');
  });

  test('the two comparisons of a merge share one limit, and the clock is the real one by default', () => {
    const base = few(1, 5_000);
    const looks: number[] = [];
    const counting = () => {
      looks.push(0);
      return 0;
    };
    expect(merge3({ base, ours: few(2, 5_000), theirs: base, style: 'merge', now: counting }).kind).toBe('merged');
    const one = looks.length;
    expect(one).toBeGreaterThan(4);
    // Enough time for either side alone, not for both.
    const step = LINE_DIFF_MAX_MS / (one * 1.5);
    expect(merge3({ base, ours: few(2, 5_000), theirs: base, style: 'merge', now: ticking(step) }).kind).toBe('merged');
    expect(merge3({ base, ours: few(2, 5_000), theirs: few(3, 5_000), style: 'merge', now: ticking(step) })).toEqual({ kind: 'too-complex' });
    const clock = vi.spyOn(performance, 'now').mockImplementation(ticking(LINE_DIFF_MAX_MS));
    try {
      expect(merge3({ base, ours: few(2, 5_000), theirs: base, style: 'merge' })).toEqual({ kind: 'too-complex' });
    } finally {
      clock.mockRestore();
    }
  });
});
