export function normalizeRelPath(p: string): string {
  let normalized = p.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`path must be relative: ${p}`);
  }
  normalized = normalized.replace(/\/{2,}/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  if (normalized === '') {
    throw new Error('path must not be empty');
  }
  if (normalized.split('/').includes('..')) {
    throw new Error(`path must not contain "..": ${p}`);
  }
  return normalized;
}
