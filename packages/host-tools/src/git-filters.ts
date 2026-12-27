// git runs the program of a filter driver (`filter.<name>.clean`, `.process`) wherever it compares or stages a file of
// the work tree. Protected files are ciphertext, which no filter has any use for, so the calls of the CLI and the host
// extension switch every configured driver off. By name, since git has no switch for all of them; that holds whichever
// attributes file picks the driver (`.gitattributes`, `.git/info/attributes`, `core.attributesFile`).

/** The git call that lists what `filterOffArgs` reads. Exit code 1: no key. */
export const FILTER_KEYS_ARGS = ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'] as const;

const PREFIX = 'filter.';
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The `-c` arguments that switch off every filter driver named in the output of `FILTER_KEYS_ARGS`, each name once. An
 * empty command runs nothing, and `required=false` keeps git from failing for want of one.
 *
 * git prints the section and the key in lower case and the name as written. The name takes any character, a dot too,
 * and its case counts: `LFS` and `lfs` are two drivers. `undefined` when a name cannot be passed in `-c` (it holds `=`
 * or a line feed, or is not UTF-8), or the output is not a whole list of `filter.` keys: the caller then does not run
 * the command it wanted the arguments for.
 */
export function filterOffArgs(output: Uint8Array): string[] | undefined {
  let text: string;
  try {
    text = strictUtf8.decode(output);
  } catch {
    return undefined;
  }
  const keys = text.split('\0');
  if (keys.pop() !== '') return undefined;
  const names = new Set<string>();
  for (const key of keys) {
    if (!key.startsWith(PREFIX)) return undefined;
    // The key follows the last dot. `filter.clean` has no name and is no driver; `[filter ""]` has an empty one and is.
    const end = key.lastIndexOf('.');
    if (end < PREFIX.length) continue;
    const name = key.slice(PREFIX.length, end);
    if (/[=\n]/.test(name)) return undefined;
    names.add(name);
  }
  return [...names].flatMap((name) => [
    '-c',
    `${PREFIX}${name}.clean=`,
    '-c',
    `${PREFIX}${name}.smudge=`,
    '-c',
    `${PREFIX}${name}.process=`,
    '-c',
    `${PREFIX}${name}.required=false`,
  ]);
}
