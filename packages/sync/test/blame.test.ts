import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import {
  type BlameOwner,
  BUFFER_DIFF_MAX_MS,
  BlameWalk,
  LINE_DIFF_MAX_MS,
  MAX_MERGE_BYTES,
  MAX_MERGE_LINES,
  blameLines,
  mapBuffer,
} from '../src/index.js';
import { unchangedMap as unchangedMapWithin } from '../src/blame.js';

const commitOwner = (commit: string): BlameOwner => ({ kind: 'commit', commit });
const PENDING: BlameOwner = { kind: 'pending' };
const L = (...lines: string[]): string[] => lines.map((line) => `${line}\n`);
/** The map of a comparison that has the time it needs. */
function unchangedMap(oldLines: readonly string[], newLines: readonly string[]): Int32Array {
  const map = unchangedMapWithin(oldLines, newLines, () => 0);
  if (map === undefined) throw new Error('stopped');
  return map;
}

test('blameLines keeps line ends', () => {
  expect(blameLines(Buffer.from('a\r\nb'))).toEqual(['a\r\n', 'b']);
  expect(blameLines(Buffer.from('a\nb\n'))).toEqual(['a\n', 'b\n']);
  expect(blameLines(Buffer.alloc(0))).toEqual([]);
  expect(blameLines(Buffer.from('a\n\0b\n'))).toBe('not-text');
  expect(blameLines(Buffer.from([0x61, 0x0a, 0xc3, 0x28, 0x0a]))).toBe('not-text');
  expect(blameLines(Buffer.alloc(MAX_MERGE_BYTES + 1, 'a'))).toBe('too-large');
  expect(blameLines(Buffer.alloc(MAX_MERGE_BYTES, 'a'))).toEqual(['a'.repeat(MAX_MERGE_BYTES)]);
  expect(blameLines(Buffer.from('\n'.repeat(MAX_MERGE_LINES + 1)))).toBe('too-large');
  expect(blameLines(Buffer.from('\n'.repeat(MAX_MERGE_LINES)))).toHaveLength(MAX_MERGE_LINES);
});

test('unchangedMap pairs the lines outside the changed runs', () => {
  const map = unchangedMap(L('a', 'b', 'c', 'd'), L('a', 'x', 'c', 'd', 'e'));
  expect([...map]).toEqual([0, -1, 2, 3, -1]);
  expect([...unchangedMap([], L('a'))]).toEqual([-1]);
  expect([...unchangedMap(L('a'), [])]).toEqual([]);
  expect([...unchangedMap(L('a', 'b'), L('a', 'b'))]).toEqual([0, 1]);
});

test('a linear history attributes each line to the commit that last changed it', () => {
  const v1 = L('a', 'b', 'c');
  const v2 = L('a', 'B', 'c');
  const v3 = L('a', 'B', 'c', 'd');
  const walk = new BlameWalk(v3);
  expect(walk.pending).toBe(4);
  walk.step('c3', v2);
  expect(walk.pending).toBe(3);
  walk.step('c2', v1);
  walk.step('c1', undefined);
  expect(walk.pending).toBe(0);
  expect(walk.owners()).toEqual([commitOwner('c1'), commitOwner('c2'), commitOwner('c1'), commitOwner('c3')]);
});

test('a re-encryption commit attributes no line', () => {
  const v = L('a', 'b');
  const walk = new BlameWalk(v);
  walk.step('reencrypt', [...v]);
  expect(walk.pending).toBe(2);
  expect(walk.owners()).toEqual([PENDING, PENDING]);
  walk.step('c1', undefined);
  expect(walk.owners()).toEqual([commitOwner('c1'), commitOwner('c1')]);
});

test('a delete-only commit owns no line', () => {
  const walk = new BlameWalk(L('a', 'c'));
  walk.step('delete', L('a', 'b', 'c'));
  expect(walk.pending).toBe(2);
  walk.step('c1', undefined);
  expect(walk.owners().map((o) => (o.kind === 'commit' ? o.commit : o.kind))).toEqual(['c1', 'c1']);
});

test('lines a merge brought from its second parent belong to the merge', () => {
  const walk = new BlameWalk(L('a', 'x', 'b'));
  walk.step('merge', L('a', 'b'));
  walk.step('c1', undefined);
  expect(walk.owners()).toEqual([commitOwner('c1'), commitOwner('merge'), commitOwner('c1')]);
});

test('a created file ends the walk', () => {
  const walk = new BlameWalk(L('a', 'b', 'c'));
  walk.step('c2', L('a', 'c'));
  walk.step('created', undefined);
  expect(walk.pending).toBe(0);
  expect(walk.owners()).toEqual([commitOwner('created'), commitOwner('c2'), commitOwner('created')]);
  // A finished walk takes no more steps.
  walk.step('older', L('zzz'));
  walk.stop('failed');
  expect(walk.owners()).toEqual([commitOwner('created'), commitOwner('c2'), commitOwner('created')]);
});

test('stop marks remaining lines with the reason and never the last commit', () => {
  const walk = new BlameWalk(L('a', 'b'));
  walk.step('c2', L('a'));
  walk.stop('missing');
  expect(walk.pending).toBe(0);
  expect(walk.owners()).toEqual([{ kind: 'boundary', reason: 'missing' }, commitOwner('c2')]);
  walk.step('c1', undefined);
  expect(walk.owners()).toEqual([{ kind: 'boundary', reason: 'missing' }, commitOwner('c2')]);
});

test('owners with pendingAs shows a boundary but the walk goes on', () => {
  const walk = new BlameWalk(L('a', 'b', 'c'));
  walk.step('c3', L('a', 'c'));
  expect(walk.owners('walk-limit')).toEqual([{ kind: 'boundary', reason: 'walk-limit' }, commitOwner('c3'), { kind: 'boundary', reason: 'walk-limit' }]);
  expect(walk.pending).toBe(2);
  walk.step('c2', L('c'));
  walk.step('c1', undefined);
  expect(walk.owners('walk-limit')).toEqual([commitOwner('c2'), commitOwner('c3'), commitOwner('c1')]);
});

test('CRLF lines compare byte for byte', () => {
  const walk = new BlameWalk(['a\r\n', 'b\r\n']);
  walk.step('crlf', ['a\n', 'b\r\n']);
  walk.step('c1', undefined);
  expect(walk.owners()).toEqual([commitOwner('crlf'), commitOwner('c1')]);
});

test('a final newline added or removed changes that line', () => {
  const added = new BlameWalk(['a\n', 'b\n']);
  added.step('add-newline', ['a\n', 'b']);
  added.step('c1', undefined);
  expect(added.owners()).toEqual([commitOwner('c1'), commitOwner('add-newline')]);
  const removed = new BlameWalk(['a\n', 'b']);
  removed.step('drop-newline', ['a\n', 'b\n']);
  removed.step('c1', undefined);
  expect(removed.owners()).toEqual([commitOwner('c1'), commitOwner('drop-newline')]);
});

test('mapBuffer keeps owners below an inserted line', () => {
  const head = Array.from({ length: 10 }, (_, k) => `line ${k}\n`);
  const owners = head.map((_, k) => commitOwner(`c${k}`));
  const buffer = [...head.slice(0, 5), 'new\n', ...head.slice(5)];
  const mapped = mapBuffer(head, owners, buffer);
  expect(mapped).toEqual([...owners.slice(0, 5), { kind: 'uncommitted' }, ...owners.slice(5)]);
  // A line changed in the buffer is uncommitted too; a boundary stays a boundary.
  const withBoundary: BlameOwner[] = [...owners.slice(0, 9), { kind: 'boundary', reason: 'shallow' }];
  const changed = [...head.slice(0, 2), 'edited\n', ...head.slice(3)];
  expect(mapBuffer(head, withBoundary, changed)).toEqual([
    ...owners.slice(0, 2),
    { kind: 'uncommitted' },
    ...owners.slice(3, 9),
    { kind: 'boundary', reason: 'shallow' },
  ]);
  expect(mapBuffer([], [], L('x'))).toEqual([{ kind: 'uncommitted' }]);
});

test('mapBuffer drops a leading BOM and compares lines without their line ends', () => {
  const owners = ['c1', 'c2', 'c3'].map(commitOwner);
  // The editor's text of an untouched file: no BOM, one line end for the whole document.
  expect(mapBuffer(['\ufeffa\r\n', 'b\n', 'c'], owners, ['a\n', 'b\n', 'c'])).toEqual(owners);
  expect(mapBuffer(['a\r\n', 'b\n', 'c\r\n'], owners, ['a\r\n', 'b\r\n', 'c\r\n'])).toEqual(owners);
  // Only a leading one, and only the line end: other text stays part of the line.
  expect(mapBuffer(['a\n', '\ufeffb\n', 'c\n'], owners, L('a', 'b', 'c '))).toEqual([owners[0], { kind: 'uncommitted' }, { kind: 'uncommitted' }]);
  // The walk from version to version still compares them.
  expect([...unchangedMap(['\ufeffa\r\n', 'b\n'], ['a\r\n', 'b\r\n'])]).toEqual([-1, -1]);
});

test('mapBuffer takes no buffer past the caps', () => {
  const head = L('a');
  const owners = [commitOwner('c1')];
  expect(mapBuffer(head, owners, Array.from({ length: MAX_MERGE_LINES + 1 }, () => 'a\n'))).toBe('too-large');
  expect(mapBuffer(head, owners, ['a\n', 'x'.repeat(MAX_MERGE_BYTES)])).toBe('too-large');
  // Bytes, not characters; line ends do not count, since the editor may have made them longer.
  expect(mapBuffer(head, owners, ['가'.repeat(MAX_MERGE_BYTES / 2)])).toBe('too-large');
  expect(mapBuffer(head, owners, ['a\r\n', `${'x'.repeat(MAX_MERGE_BYTES - 1)}\r\n`])).toEqual([owners[0], { kind: 'uncommitted' }]);
});

// ---- the time of one comparison

/** Few different lines in no order: the loop's steps grow with the square of the lines. */
function few(seed: number, lines: number): string[] {
  const next = rng(seed);
  return Array.from({ length: lines }, () => `value ${Math.floor(next() * 10)}\n`);
}
/** Past the limit at the second look. */
function spent(): () => number {
  let at = 0;
  return () => (at += LINE_DIFF_MAX_MS);
}

test('a comparison past its time gives no map', () => {
  expect(unchangedMapWithin(few(1, 5_000), few(2, 5_000), spent())).toBeUndefined();
  expect(unchangedMapWithin(few(1, 5_000), few(2, 5_000), () => 0)).toHaveLength(5_000);
  // The common case is over before the first look.
  expect(unchangedMapWithin(L('a', 'b'), L('a', 'c'), spent())).toEqual(Int32Array.of(0, -1));
});

test('a step past its time leaves the walk where it was, for the caller to stop', () => {
  const walk = new BlameWalk(['new\n', ...few(1, 5_000)], spent());
  expect(walk.step('c2', few(1, 5_000))).toBe(true);
  expect(walk.pending).toBe(5_000);
  expect(walk.step('c1', few(2, 5_000))).toBe(false);
  expect(walk.pending).toBe(5_000);
  walk.stop('too-large');
  const owners = walk.owners();
  expect(owners[0]).toEqual(commitOwner('c2'));
  expect(owners[1]).toEqual({ kind: 'boundary', reason: 'too-large' });
});

test('mapBuffer says when the comparison ran out of time, which is less than a walk has', () => {
  const head = few(1, 5_000);
  const buffer = few(2, 5_000);
  const owners = head.map(() => commitOwner('c1'));
  /** `ms` have passed at every look after the first. */
  const after = (ms: number) => {
    let looks = 0;
    return () => (looks++ === 0 ? 0 : ms);
  };
  // It repeats at every pause of the typing, and holds the extension host each time.
  expect(BUFFER_DIFF_MAX_MS).toBe(500);
  expect(mapBuffer(head, owners, buffer, after(BUFFER_DIFF_MAX_MS))).toHaveLength(5_000);
  expect(mapBuffer(head, owners, buffer, after(BUFFER_DIFF_MAX_MS + 1))).toBe('too-slow');
  expect(unchangedMapWithin(head, buffer, after(BUFFER_DIFF_MAX_MS + 1))).toHaveLength(5_000);
});

// ---- properties (design 5.6 "맞음의 기준")

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Edit = 'random' | 'same' | 'delete-only';

/** A chain of versions, oldest first; version 0 is the created file. Small alphabet: many equal lines. */
function chain(seed: number, length: number): { versions: string[][]; edits: Edit[] } {
  const next = rng(seed);
  const word = () => `${'abcdef'[Math.floor(next() * 6)]}\n`;
  const versions: string[][] = [Array.from({ length: 5 + Math.floor(next() * 10) }, word)];
  const edits: Edit[] = ['random'];
  for (let k = 1; k < length; k++) {
    const prev = versions[k - 1];
    const roll = next();
    if (roll < 0.1) {
      versions.push([...prev]);
      edits.push('same');
      continue;
    }
    if (roll < 0.2 && prev.length > 1) {
      const at = Math.floor(next() * prev.length);
      versions.push([...prev.slice(0, at), ...prev.slice(at + 1)]);
      edits.push('delete-only');
      continue;
    }
    const lines = [...prev];
    for (let n = 1 + Math.floor(next() * 3); n > 0; n--) {
      const op = next();
      const at = Math.floor(next() * (lines.length + 1));
      if (op < 0.4) lines.splice(at, 0, word());
      else if (op < 0.7 && lines.length > 0) lines.splice(Math.min(at, lines.length - 1), 1);
      else if (lines.length > 0) lines[Math.min(at, lines.length - 1)] = word();
    }
    versions.push(lines);
    edits.push('random');
  }
  return { versions, edits };
}

/** Walks a chain from the newest version: commit `c<k>` made version k from version k - 1. */
function walkChain(versions: readonly string[][]): BlameOwner[] {
  const walk = new BlameWalk(versions[versions.length - 1]);
  for (let k = versions.length - 1; k >= 0; k--) walk.step(`c${k}`, k === 0 ? undefined : versions[k - 1]);
  return walk.owners();
}

test('properties: owned lines come from their commit, re-encryption and delete-only own nothing, same input same result', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const { versions, edits } = chain(seed, 30);
    const owners = walkChain(versions);
    expect(walkChain(versions)).toEqual(owners);
    const target = versions[versions.length - 1];
    const maps = versions.map((version, k) => (k === 0 ? undefined : unchangedMap(versions[k - 1], version)));
    owners.forEach((owner, line) => {
      expect(owner.kind).toBe('commit');
      if (owner.kind !== 'commit') return;
      const k = Number(owner.commit.slice(1));
      // Never a commit that kept the plaintext or only deleted lines.
      expect(edits[k]).toBe('random');
      // Follow the line down by an independent count: unchanged through every newer commit, new in commit k.
      let pos = line;
      for (let j = versions.length - 1; j > k; j--) {
        pos = (maps[j] as Int32Array)[pos];
        expect(pos).toBeGreaterThanOrEqual(0);
        expect(versions[j - 1][pos]).toBe(target[line]);
      }
      expect(versions[k][pos]).toBe(target[line]);
      if (k > 0) expect((maps[k] as Int32Array)[pos]).toBe(-1);
    });
  }
});

// ---- the same as git blame --first-parent where the diff can split only one way

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function scratchGit(): { git: (args: string[]) => string; dir: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sbuild-blame-')));
  temps.push(dir);
  const config = join(dir, 'empty.gitconfig');
  writeFileSync(config, '');
  const repo = join(dir, 'repo');
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|GRAFT_FILE)$/i.test(key)) delete env[key];
  const identity = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env });
  return { dir: repo, git: (args) => execFileSync('git', ['-C', repo, ...identity, ...args], { env, encoding: 'utf8' }) };
}

/** Owner commit id per line of `git blame --first-parent --porcelain HEAD -- f.txt`. */
function gitBlame(git: (args: string[]) => string): string[] {
  const owners: string[] = [];
  for (const line of git(['blame', '--first-parent', '--porcelain', 'HEAD', '--', 'f.txt']).split('\n')) {
    const header = /^([0-9a-f]{40}) \d+ (\d+)/.exec(line);
    if (header !== null) owners[Number(header[2]) - 1] = header[1];
  }
  return owners;
}

function commitVersion(repo: { git: (args: string[]) => string; dir: string }, lines: readonly string[], message: string): string {
  writeFileSync(join(repo.dir, 'f.txt'), lines.join(''));
  repo.git(['add', 'f.txt']);
  repo.git(['commit', '-q', '-m', message]);
  return repo.git(['rev-parse', 'HEAD']).trim();
}

const ownerIds = (owners: BlameOwner[]): string[] => owners.map((o) => (o.kind === 'commit' ? o.commit : o.kind));

test('a linear history with unique lines matches git blame --first-parent', () => {
  const repo = scratchGit();
  const versions = [
    L('L1', 'L2', 'L3', 'L4', 'L5', 'L6'),
    L('L1', 'L2', 'M3', 'L4', 'L5', 'L6'),
    L('L1', 'L2', 'M3', 'L4', 'N', 'L5', 'L6'),
    L('L1', 'M3', 'L4', 'N', 'L5', 'M6'),
    ['Z\n', ...L('L1', 'M3', 'L4', 'N', 'L5'), 'M6'],
  ];
  const ids = versions.map((version, k) => commitVersion(repo, version, `v${k}`));
  const walk = new BlameWalk(versions[versions.length - 1]);
  for (let k = versions.length - 1; k >= 0; k--) walk.step(ids[k], k === 0 ? undefined : versions[k - 1]);
  expect(ownerIds(walk.owners())).toEqual(gitBlame(repo.git));
}, 30_000);

test('a first-parent walk over a merge matches git blame --first-parent', () => {
  const repo = scratchGit();
  const c1 = commitVersion(repo, L('P', 'Q', 'R'), 'c1');
  repo.git(['checkout', '-q', '-b', 'side']);
  commitVersion(repo, L('P', 'Q', 'S', 'R'), 's1');
  repo.git(['checkout', '-q', 'main']);
  const c2 = commitVersion(repo, L('O', 'P', 'Q', 'R'), 'c2');
  repo.git(['merge', '-q', '--no-ff', '-m', 'merge', 'side']);
  const merge = repo.git(['rev-parse', 'HEAD']).trim();
  const merged = L('O', 'P', 'Q', 'S', 'R');
  const c3 = commitVersion(repo, [...merged, 'T\n'], 'c3');

  const walk = new BlameWalk([...merged, 'T\n']);
  walk.step(c3, merged);
  walk.step(merge, L('O', 'P', 'Q', 'R'));
  walk.step(c2, L('P', 'Q', 'R'));
  walk.step(c1, undefined);
  expect(ownerIds(walk.owners())).toEqual(gitBlame(repo.git));
  expect(ownerIds(walk.owners())).toEqual([c2, c1, c1, merge, c1, c3]);
}, 30_000);

test('re-encryption and delete-only commits match git blame --first-parent', () => {
  const repo = scratchGit();
  const v0 = L('A', 'B', 'C', 'D');
  const v1 = L('A', 'X', 'C', 'D');
  const ids = [commitVersion(repo, v0, 'v0'), commitVersion(repo, v1, 'v1')];
  // Same plaintext again (a re-encryption commit changes only the ciphertext): git has nothing to commit, so this
  // commit changes another file. Then a delete-only commit.
  writeFileSync(join(repo.dir, 'other.txt'), 'o\n');
  repo.git(['add', 'other.txt']);
  repo.git(['commit', '-q', '-m', 'other']);
  const v2 = L('A', 'X', 'D');
  ids.push(commitVersion(repo, v2, 'v2'));
  const walk = new BlameWalk(v2);
  walk.step(ids[2], v1);
  walk.step('reencrypt', v1);
  walk.step(ids[1], v0);
  walk.step(ids[0], undefined);
  expect(ownerIds(walk.owners())).toEqual(gitBlame(repo.git));
  expect(ownerIds(walk.owners())).toEqual([ids[0], ids[1], ids[0]]);
}, 30_000);

test('a walk of 10,000 lines through 200 versions (time, not a limit)', () => {
  const next = rng(7);
  let version = Array.from({ length: 10_000 }, (_, k) => `line ${k} ${Math.floor(next() * 1e6)}\n`);
  const versions = [version];
  for (let k = 1; k < 200; k++) {
    version = [...version];
    for (let n = 0; n < 20; n++) {
      const at = Math.floor(next() * version.length);
      if (n % 3 === 0) version.splice(at, 0, `new ${k} ${n}\n`);
      else if (n % 3 === 1) version.splice(at, 1);
      else version[at] = `changed ${k} ${n}\n`;
    }
    versions.push(version);
  }
  const started = performance.now();
  const owners = walkChain(versions);
  const ms = performance.now() - started;
  console.log(`blame walk: ${versions[versions.length - 1].length} lines, ${versions.length} versions, ${ms.toFixed(0)} ms`);
  expect(owners.every((o) => o.kind === 'commit')).toBe(true);
});
