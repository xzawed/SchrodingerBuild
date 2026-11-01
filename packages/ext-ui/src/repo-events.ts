/**
 * Repo-relative path for a host `fs.watch` event: `''` (the whole repository) when the platform
 * gives no name, undefined for anything inside `.git`.
 */
export function normalizeRepoEvent(filename: string | null): string | undefined {
  if (filename === null) return '';
  const rel = filename.replace(/\\/g, '/');
  // Windows folders are case-insensitive, so `.GIT` is the same folder.
  if (rel.split('/').some((segment) => segment.toLowerCase() === '.git')) return undefined;
  return rel;
}
