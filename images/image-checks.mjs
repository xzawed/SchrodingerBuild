// Tool checks of the dev container contract (item 4 of test-images.mjs), one list per language.
// Each check is `docker exec <container> ...args`; it passes on exit 0 with output matching the pattern.
// image-checks.test.mjs requires one list per language in packages/ext-protocol/src/languages.json.

/** @type {Record<string, Array<[string[], RegExp]>>} */
export const TOOL_CHECKS = {
  go: [
    [['gopls', 'version'], /v0\.25\.0\b/],
    [['go', 'version'], /^go version go1\.27\b/m],
    [['dlv', 'version'], /^Version: 1\.28\.0\b/m],
    // The login shell's PATH (the editor's, and the language tool notice's, M13 Task 10).
    [['bash', '-lc', 'command -v go'], /^\/usr\/local\/go\/bin\/go$/m],
    [['bash', '-lc', 'command -v gopls'], /^\/go\/bin\/gopls$/m],
    [['bash', '-lc', 'command -v dlv'], /^\/usr\/local\/bin\/dlv$/m],
  ],
  python: [
    [['python3', '--version'], /^Python 3\.12/m],
    [['git', '--version'], /^git version/m],
    [['bash', '-lc', 'command -v python3'], /^\/usr\/local\/bin\/python3$/m],
  ],
  rust: [
    // The editor reads PATH from a login shell, and Debian's /etc/profile resets root's PATH (M3-B spike S1).
    [['bash', '-lc', 'command -v cargo'], /^\/usr\/local\/cargo\/bin\/cargo$/m],
    [['cargo', '--version'], /^cargo 1\.88\./m],
    [['rustup', 'component', 'list', '--installed'], /^rust-src\b/m],
    [['tini', '--version'], /^tini version/m],
    // M8 design 5.1 and spike S2 (P2): the debug adapter entry script, LLVM 19, and the toolchain's display scripts.
    [['bash', '-lc', 'command -v lldb-dap'], /^\/usr\/local\/bin\/lldb-dap$/m],
    [['lldb', '--version'], /^lldb version 19\./m],
    [
      ['sh', '-c', 'test -f /usr/local/share/sbuild-rust-lldb/lldb_lookup.py && test -f /usr/local/share/sbuild-rust-lldb/lldb_commands && echo ok'],
      /^ok$/m,
    ],
    // The first line exactly: test-images.mjs trims the output and a regex `$` matches before a CR, so a CRLF entry
    // script (`#!/bin/sh\r`, which the kernel cannot run) would pass a `head -n 1` check.
    [
      ['sh', '-c', `test -x /usr/local/bin/lldb-dap && awk 'NR == 1 { if ($0 == "#!/bin/sh") print "lf"; exit }' /usr/local/bin/lldb-dap`],
      /^lf$/m,
    ],
  ],
  node: [
    [['node', '--version'], /^v26\./m],
    [['npm', '--version'], /^11\./m],
    // /usr/local/bin is inside the PATH that Debian's /etc/profile sets for root.
    [['bash', '-lc', 'command -v node'], /^\/usr\/local\/bin\/node$/m],
    [['bash', '-lc', 'command -v npm'], /^\/usr\/local\/bin\/npm$/m],
    [['tini', '--version'], /^tini version/m],
  ],
  cpp: [
    [['clang', '--version'], /clang version 19\./m],
    [['clangd', '--version'], /clangd version 19\./m],
    [['cmake', '--version'], /^cmake version 3\.31\./m],
    [['ninja', '--version'], /^1\.\d+/m],
    // The paths the clangd.path and lldb-dap.executable-path settings name.
    [['bash', '-lc', 'command -v clangd'], /^\/usr\/bin\/clangd$/m],
    [['bash', '-lc', 'command -v lldb-dap'], /^\/usr\/local\/bin\/lldb-dap$/m],
    [['tini', '--version'], /^tini version/m],
  ],
  java: [
    [['java', '--version'], /^openjdk 21\./m],
    [['mvn', '--version'], /^Apache Maven 3\.9\.16 /m],
    [['bash', '-lc', 'command -v java'], /^\/opt\/java\/openjdk\/bin\/java$/m],
    [['bash', '-lc', 'command -v mvn'], /^\/usr\/bin\/mvn$/m],
    // The split local repository: without it `mvn install` puts the project's own artifacts in the cache volume.
    [['sh', '-c', 'printf "%s\\n" "$MAVEN_ARGS"'], /^-Daether\.enhancedLocalRepository\.split=true$/m],
    [['tini', '--version'], /^tini version/m],
  ],
  csharp: [
    [['dotnet', '--version'], /^10\.0\.\d+$/m],
    [['bash', '-lc', 'command -v dotnet'], /^\/usr\/bin\/dotnet$/m],
    [['sh', '-c', 'printf "%s\\n" "$DOTNET_CLI_TELEMETRY_OPTOUT"'], /^1$/m],
    // The cache volume's mount point: NuGet must keep its HTTP cache there, not at a changed default.
    [['sh', '-c', 'printf "%s\\n" "$NUGET_HTTP_CACHE_PATH"'], /^\/root\/\.local\/share\/NuGet\/http-cache$/m],
    [['tini', '--version'], /^tini version/m],
  ],
};

/**
 * What one run of test-images.mjs builds and measures. Throws on anything else, so a typing error does not look like
 * a full run that passed.
 *   (none)                     every language, the bind mount, the targets
 *   --target                   the targets
 *   --lang <language>          that language; with --built its image is taken as it is (M15: loaded into a machine)
 *   --bind-mount               the bind mount
 * @param {string[]} args
 * @param {readonly string[]} languages
 * @returns {{ langs: string[], built: boolean, bindMount: boolean, targets: boolean }}
 */
export function checkScope(args, languages) {
  const only = { langs: [], built: false, bindMount: false, targets: false };
  const [first, lang, ...rest] = args;
  if (args.length === 0) return { ...only, langs: [...languages], bindMount: true, targets: true };
  if (args.length === 1 && first === '--target') return { ...only, targets: true };
  if (args.length === 1 && first === '--bind-mount') return { ...only, bindMount: true };
  const built = rest.length === 1 && rest[0] === '--built';
  if (first === '--lang' && languages.includes(lang) && (rest.length === 0 || built)) return { ...only, langs: [lang], built };
  throw new TypeError('usage: test-images.mjs [--target | --bind-mount | --lang <language> [--built]]');
}
