// Counts what a search editor shows. Dev build only; no vscode.
// A result line is indented, with its line number: `  12: text` for a match, `  12  text` for context.

const MATCH_LINE = /^\s+\d+:/;

/** Occurrences of `needle` on match lines, and the files (unindented lines ending in `:`) that hold one. */
export function countSearchResults(text: string, needle: string): { matches: number; files: number } {
  if (needle === '') throw new Error('empty needle');
  let matches = 0;
  let files = 0;
  let fileCounted = true;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S.*:$/.test(line)) {
      fileCounted = false;
      continue;
    }
    if (!MATCH_LINE.test(line)) continue;
    const found = line.split(needle).length - 1;
    if (found === 0) continue;
    matches += found;
    if (!fileCounted) files += 1;
    fileCounted = true;
  }
  return { matches, files };
}
