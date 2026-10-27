/**
 * Canonical relative path bound into every file's AAD. Part of file format v1: changing this
 * rule makes existing files undecryptable, so it is frozen.
 *
 * 1. Reject control characters U+0000–U+001F and U+007F.
 * 2. Unicode NFC.
 * 3. `\` → `/`.
 * 4. Reject a leading `/` (also `\\server` UNC).
 * 5. Split on `/`, dropping empty and `.` segments.
 * 6. Reject a drive letter `X:` at the start of the first remaining segment (so `./C:/a` is
 *    rejected too), `..` segments, and an empty result.
 * 7. Join with `/`. Case is preserved.
 */
export function normalizeRelPath(p: string): string {
  if (/[\u0000-\u001f\u007f]/.test(p)) {
    throw new Error('path must not contain control characters');
  }
  const slashed = p.normalize('NFC').replace(/\\/g, '/');
  const segments = slashed.split('/').filter((s) => s !== '' && s !== '.');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(segments[0] ?? '')) {
    throw new Error(`path must be relative: ${p}`);
  }
  if (segments.includes('..')) {
    throw new Error(`path must not contain "..": ${p}`);
  }
  if (segments.length === 0) {
    throw new Error('path must not be empty');
  }
  return segments.join('/');
}
