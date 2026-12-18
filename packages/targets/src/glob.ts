import { TargetsConfigError } from './config-error.js';

// The artifact glob grammar (design 5.2): matched segment by segment, case-sensitive, and names that
// start with a dot match too. `*` is any run inside one segment, `?` is one character, and a segment
// that is exactly `**` is any number of segments, none included. Every other character, `[` and `{`
// among them, is literal. A pattern without `*` or `?` names a path and everything under it.

/** Throws TargetsConfigError(item) for '', a leading '/', a backslash, or an empty, '.' or '..' segment. */
export function validateGlob(pattern: string, item = 'glob'): void {
  if (pattern === '' || pattern.startsWith('/') || pattern.includes('\\')) throw new TargetsConfigError(item);
  for (const segment of pattern.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') throw new TargetsConfigError(item);
  }
}

/** `null` stands for a `**` segment; any other segment is its characters (code points). */
type Segment = readonly string[] | null;

export function compileGlob(pattern: string): (relPath: string) => boolean {
  validateGlob(pattern);
  if (!/[*?]/.test(pattern)) {
    return (relPath) => relPath === pattern || relPath.startsWith(`${pattern}/`);
  }
  const segments: Segment[] = [];
  for (const segment of pattern.split('/')) {
    if (segment !== '**') segments.push(Array.from(segment));
    // A run of `**` segments matches what one does.
    else if (segments.at(-1) !== null) segments.push(null);
  }
  return (relPath) => matchPath(segments, relPath.split('/').map((s) => Array.from(s)));
}

/**
 * Dynamic programming over (pattern segment, path segment), so a pattern with many `**` segments
 * costs O(P×S) segment matches instead of backtracking through every split of the path.
 */
function matchPath(pattern: readonly Segment[], path: readonly (readonly string[])[]): boolean {
  // next[j]: the pattern after segment i matches path[j..].
  let next = new Array<boolean>(path.length + 1).fill(false);
  next[path.length] = true;
  for (let i = pattern.length - 1; i >= 0; i--) {
    const segment = pattern[i]!;
    const cur = new Array<boolean>(path.length + 1).fill(false);
    for (let j = path.length; j >= 0; j--) {
      cur[j] =
        segment === null
          ? next[j]! || (j < path.length && cur[j + 1]!)
          : j < path.length && next[j + 1]! && matchSegment(segment, path[j]!);
    }
    next = cur;
  }
  return next[0]!;
}

/** `*` and `?` inside one segment. Backtracks only to the last `*`, so the cost stays O(p×s). */
function matchSegment(p: readonly string[], s: readonly string[]): boolean {
  let pi = 0;
  let si = 0;
  let star = -1;
  let mark = 0;
  while (si < s.length) {
    if (pi < p.length && p[pi] === '*') {
      star = pi++;
      mark = si;
    } else if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      pi++;
      si++;
    } else if (star >= 0) {
      pi = star + 1;
      si = ++mark;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}
