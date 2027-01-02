// One entry per built-in dev language (phase-1 roadmap design 6.2): the extension bundle, the dependency cache paths,
// the Machine settings of the language's extensions and the picker text. No vscode: the tests load it.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { BUILTIN_DEV_IMAGES, type BuiltinDevImage, type DevCacheName } from '@sbuild/ext-protocol';
// Type only: container.ts builds its cache table and Machine settings from LANGUAGES, so a value import would cycle.
import type { EditorKind } from './container.js';
import type { MessageId } from './prompt-ids.js';

export type BundleItem = { id: string; from: 'gallery' } | { id: string; from: 'vsix'; resource: string };

export interface LanguageEntry {
  /** The description next to the language in the dev image picker. */
  pickerDescription: string;
  /** Container path of each dependency cache the language owns in languages.json (M3-B design 5.6, D7). */
  caches: Partial<Record<DevCacheName, string>>;
  /** Every `settings` key starts with one of these: the namespaces of the language's own extensions. */
  settingPrefixes: readonly string[];
  /** Machine settings for the language's extensions. Every container gets the settings of all languages. */
  settings: Record<string, unknown>;
  /** The extensions to install in the container (M3-B design 5.2, 5.5). May be empty. */
  bundle(editor: EditorKind, arch: string | undefined): { items: BundleItem[]; skipped: string[] };
  /** Extensions the editor installs along with a bundle item, by item ID, named in the install notice. */
  pulledAlong: Record<string, Record<EditorKind, string[]>>;
  /** The warning shown when `bundle` skips an extension for the architecture. Required when it can (a test checks). */
  skipNotice?: { id: MessageId; text: string };
}

/** The pinned rust-analyzer VSIX for Cursor per container architecture, in the extension's resources (`pinned-resources.json`). */
export const RUST_ANALYZER_VSIX: Record<'amd64' | 'arm64', string> = {
  amd64: 'rust-analyzer-linux-x64.vsix',
  arm64: 'rust-analyzer-linux-arm64.vsix',
};
const RUST_ANALYZER = 'rust-lang.rust-analyzer';
/** The LLVM debugger extension: C/C++ and, from M8, Rust. Its adapter is the image's, not a download. */
const LLDB_DAP = 'llvm-vs-code-extensions.lldb-dap';
/**
 * The debug adapter both lldb-dap images have (M8 spike S2): a link to lldb-dap-19 in the C/C++ image, an entry
 * script that loads the toolchain's Rust value display in the Rust image. The extension reads
 * `lldb-dap.executable-path` before it searches PATH, so the setting has to name this path, not lldb-dap-19.
 */
export const LLDB_DAP_PATH = '/usr/local/bin/lldb-dap';
/** The toolchain's Rust value display that the Rust image's lldb-dap entry script loads (M8 spike S2). */
export const RUST_LLDB_LOOKUP = '/usr/local/share/sbuild-rust-lldb/lldb_lookup.py';

/**
 * A tool the language's editor features call (M13 design 5.8). Without `path` it is found on the login shell's PATH,
 * as the editor server finds it. With `path` it is the file a setting names (the extension does not search PATH),
 * checked there: executable, or with `file` only present.
 */
export interface LanguageTool {
  name: string;
  path?: string;
  file?: true;
}

/**
 * The tools each language's notice names when an image lacks them (M13 design 5.8, L4): those the bundle's extensions
 * call, not the build's (a target may build with other tools). Every default image has them all
 * (`images/image-checks.mjs`, a test checks). Rust's lldb-dap has its own notice (`rustDebugAdapterMissing`).
 */
export const LANGUAGE_TOOLS: Record<BuiltinDevImage, readonly LanguageTool[]> = {
  go: [{ name: 'go' }, { name: 'gopls' }, { name: 'dlv' }],
  python: [{ name: 'python3' }],
  rust: [{ name: 'cargo' }, { name: 'sbuild-rust-lldb', path: RUST_LLDB_LOOKUP, file: true }],
  node: [{ name: 'node' }, { name: 'npm' }],
  cpp: [{ name: 'clangd', path: '/usr/bin/clangd' }, { name: 'lldb-dap', path: LLDB_DAP_PATH }],
  java: [{ name: 'java' }],
  csharp: [{ name: 'dotnet' }],
};

/** The language's name in a notice. */
export const LANGUAGE_NAMES: Record<BuiltinDevImage, string> = {
  go: 'Go',
  python: 'Python',
  rust: 'Rust',
  node: 'Node.js',
  cpp: 'C/C++',
  java: 'Java',
  csharp: 'C#',
};
/** The pinned C# fork VSIX for VS Code, downloaded on first use (`pinned-resources.json`, `language-vsix.ts`). */
export const CSHARP_VSIX = 'csharp-linux-x64.vsix';
const CSHARP = 'muhammad-sammy.csharp';
const DOTNET_RUNTIME = 'ms-dotnettools.vscode-dotnet-runtime';
const DOTNET_TEST = 'nifty.nifty-dotnet';

export const LANGUAGES: Record<BuiltinDevImage, LanguageEntry> = {
  go: {
    pickerDescription: 'Go 1.27 + gopls',
    caches: { 'go-modules': '/root/go/pkg/mod' },
    settingPrefixes: ['go.'],
    settings: {
      'go.toolsManagement.checkForUpdates': 'off',
      'go.toolsManagement.autoUpdate': false,
    },
    bundle: () => ({ items: [{ id: 'golang.go', from: 'gallery' }], skipped: [] }),
    pulledAlong: {},
  },
  python: {
    pickerDescription: 'Python 3.12',
    // pip's HTTP cache only (pip 23.3+ `http-v2`): pip also keeps wheels it builds from a versioned source archive in
    // `wheels/`, which can be the project's own code (M3-B final review).
    caches: { pip: '/root/.cache/pip/http-v2' },
    settingPrefixes: ['basedpyright.', 'python.', 'cursorpyright.'],
    settings: {
      // The default (fromEnvironment) asks ms-python.python for the interpreter and fails activation without it.
      'basedpyright.importStrategy': 'useBundled',
      // ms-python.debugpy pulls in ms-python.python and, in Cursor, anysphere.cursorpyright; only basedpyright
      // serves Python (M3-B design 5.2, keys read from those extensions in the Task 5 check).
      'python.languageServer': 'None',
      // In VS Code its pack also brings ms-python.vscode-python-envs, which arrives first, finds no ms-python.python and
      // gives up for the rest of the window: the first session had no interpreter, no tests and a debug start that never
      // answered (measured 2026-12-28). Explicitly false, because the editor turns the unset default on for some users.
      'python.useEnvironmentsExtension': false,
      'cursorpyright.disableLanguageServices': true,
    },
    bundle: () => ({
      items: [
        { id: 'detachhead.basedpyright', from: 'gallery' },
        { id: 'ms-python.debugpy', from: 'gallery' },
      ],
      skipped: [],
    }),
    // M3-B spike S1 for Cursor, Task 10 (B10) for VS Code, whose ms-python.python brings its extension pack.
    pulledAlong: {
      'ms-python.debugpy': {
        cursor: ['ms-python.python', 'anysphere.cursorpyright'],
        code: ['ms-python.python', 'ms-python.vscode-pylance', 'ms-python.vscode-python-envs'],
      },
    },
  },
  rust: {
    pickerDescription: 'Rust 1.88 + rust-src',
    caches: { 'cargo-registry': '/root/.cargo/registry', 'cargo-git': '/root/.cargo/git' },
    settingPrefixes: ['rust-analyzer.'],
    // The code lens Run/Debug uses lldb-dap even with CodeLLDB left in the shared extensions volume (M8 design 5.3).
    // The lldb-dap keys themselves stay with C/C++: two entries cannot own one prefix.
    settings: { 'rust-analyzer.debug.engine': LLDB_DAP },
    /**
     * Cursor's marketplace lags the VS Code engine: rust-analyzer from 0.3.3121 (stable) and 0.4.3115 (nightly) needs
     * VS Code ^1.144, so Cursor gets the last compatible stable release as a pinned VSIX (0.4.x builds are nightlies),
     * linux-x64 or linux-arm64 (M15). Other architectures get none. Only missing IDs are installed, so a new pin
     * does not replace a rust-analyzer already in a container extensions volume. The debugger is the marketplace's
     * universal lldb-dap on every editor and architecture (M8 design G1, G6).
     */
    bundle: (editor, arch) => {
      const lldbDap: BundleItem = { id: LLDB_DAP, from: 'gallery' };
      if (editor === 'code') return { items: [{ id: RUST_ANALYZER, from: 'gallery' }, lldbDap], skipped: [] };
      if (arch !== 'amd64' && arch !== 'arm64') return { items: [lldbDap], skipped: [RUST_ANALYZER] };
      return { items: [{ id: RUST_ANALYZER, from: 'vsix', resource: RUST_ANALYZER_VSIX[arch] }, lldbDap], skipped: [] };
    },
    pulledAlong: {},
    skipNotice: {
      id: 'rustAnalyzerUnsupportedArch',
      text: 'SchrodingerBuild: 이 컨테이너의 아키텍처에는 Cursor용 rust-analyzer가 없어 설치하지 않습니다. 디버거(lldb-dap)만 설치합니다.',
    },
  },
  node: {
    pickerDescription: 'Node.js 26 + npm',
    // npm's _cacache keeps downloaded and the project's own packages in one content-addressed tree, so no cache
    // volume (M5 language design 3.6).
    caches: {},
    // The editor's built-in TypeScript server and JavaScript debugger serve the language: no settings.
    settingPrefixes: [],
    settings: {},
    // The Testing view only. A marketplace extension, so the same on every architecture.
    bundle: () => ({ items: [{ id: 'vitest.explorer', from: 'gallery' }], skipped: [] }),
    pulledAlong: {},
  },
  cpp: {
    pickerDescription: 'C/C++ (clang 19, CMake)',
    // Build output and clangd's index are in the workspace and rebuilt each session: no cache volume (design 3.6).
    caches: {},
    settingPrefixes: ['clangd.', 'lldb-dap.'],
    settings: {
      // The image's tools, so neither extension downloads its own (M5 language design 3.5).
      'clangd.path': '/usr/bin/clangd',
      'clangd.checkUpdates': false,
      // Rust uses these too (M8): both images have LLDB_DAP_PATH, a link to lldb-dap-19 in the C/C++ image and an entry
      // script that loads the Rust value display in the Rust image.
      'lldb-dap.executable-path': LLDB_DAP_PATH,
      // The default seccomp profile refuses lldb's ASLR switch-off. lldb-dap 19 turns it off unless both the target
      // setting and the launch argument say not to (llvm-project#94338, fixed after 19); either one alone still fails
      // with "personality set failed" (M5-B2 measurement). The extension (0.4.1) copies each key into a launch config
      // that does not set it.
      'lldb-dap.initCommands': ['settings set target.disable-aslr false'],
      'lldb-dap.disableASLR': false,
    },
    // Marketplace extensions only (clangd, the LLVM debugger, C++ TestMate), so the same on every architecture.
    bundle: () => ({
      items: [
        { id: 'llvm-vs-code-extensions.vscode-clangd', from: 'gallery' },
        { id: LLDB_DAP, from: 'gallery' },
        { id: 'matepek.vscode-catch2-test-adapter', from: 'gallery' },
      ],
      skipped: [],
    }),
    pulledAlong: {},
  },
  java: {
    pickerDescription: 'Java 21 + Maven 3.9',
    // The image turns on Maven's split local repository: downloads go to cached/, the project's own `mvn install`
    // output to installed/ (tmpfs). Only cached/ is on the volume (M5 language design 3.6).
    caches: { maven: '/root/.m2/repository/cached' },
    settingPrefixes: ['java.', 'redhat.'],
    settings: {
      // The standard jdt.ls at once, Maven changes applied, debug past build errors elsewhere, no telemetry
      // (M5 language design 3.5).
      'java.server.launchMode': 'Standard',
      'java.configuration.updateBuildConfiguration': 'automatic',
      'java.debug.settings.onBuildFailureProceed': true,
      'redhat.telemetry.enabled': false,
    },
    // Marketplace extensions only; the test extension's two dependencies are the other two items.
    bundle: () => ({
      items: [
        { id: 'redhat.java', from: 'gallery' },
        { id: 'vscjava.vscode-java-debug', from: 'gallery' },
        { id: 'vscjava.vscode-java-test', from: 'gallery' },
      ],
      skipped: [],
    }),
    pulledAlong: {},
  },
  csharp: {
    pickerDescription: 'C# (.NET 10 SDK)',
    // NuGet's HTTP cache only: the global packages folder (/root/.nuget/packages) also gets packages restored from a
    // local folder source, which can be the project's own, so it stays on tmpfs (M5 language design 3.6).
    caches: { nuget: '/root/.local/share/NuGet/http-cache' },
    settingPrefixes: ['dotnet.'],
    // Roslyn LS from the VSIX: OmniSharp, the fork's default, is downloaded on first activation (M5 language design 7).
    settings: { 'dotnet.server.useOmnisharp': false },
    /**
     * The fork (Roslyn LS, netcoredbg) and the Testing view. Open VSX has the fork for Cursor; the VS Code marketplace
     * does not, so VS Code gets the pinned linux-x64 VSIX, after the .NET runtime extension it depends on (whether the
     * server CLI fetches a VSIX's dependencies was not measured). Other architectures get no fork in VS Code, and no
     * runtime extension, which is of no use without it (M5 language design 7, M5-B4 plan).
     */
    bundle: (editor, arch) => {
      const test: BundleItem = { id: DOTNET_TEST, from: 'gallery' };
      if (editor === 'cursor') return { items: [{ id: CSHARP, from: 'gallery' }, test], skipped: [] };
      if (arch !== 'amd64') return { items: [test], skipped: [CSHARP] };
      return { items: [{ id: DOTNET_RUNTIME, from: 'gallery' }, { id: CSHARP, from: 'vsix', resource: CSHARP_VSIX }, test], skipped: [] };
    },
    // Cursor's marketplace install of the fork brings its dependency; VS Code installs it as a bundle item.
    pulledAlong: { [CSHARP]: { cursor: [DOTNET_RUNTIME], code: [] } },
    skipNotice: {
      id: 'csharpUnsupportedArch',
      text: 'SchrodingerBuild: 이 컨테이너의 아키텍처에는 VS Code용 C# 확장이 없어 설치하지 않습니다. 시험 화면(.NET Test Explorer)만 설치합니다.',
    },
  },
};

/** Machine settings that are not a language's: every container gets these and the settings of all languages. */
export const COMMON_MACHINE_SETTINGS: Readonly<Record<string, unknown>> = {
  'files.autoSave': 'afterDelay',
  'files.autoSaveDelay': 1000,
  'workbench.localHistory.enabled': false,
  // The container extension copies the host git config (with the e-mail address) into /root on every attach,
  // and forwards the host SSH and GPG agents, which would let code in the container sign with the user's keys
  // (M3-B spike S5, design 5.9). Measured in the final review: on a profile's first session Cursor read these too
  // late and did both anyway, so HOST_FORWARD_CLEANUP_SCRIPT is the control; these only narrow it.
  'dev.containers.copyGitConfig': false,
  'dev.containers.enableSSHAgentForwarding': false,
  'dev.containers.enableGPGAgentForwarding': false,
  // The editor would keep terminal scrollback and command history on the host (M3-B spike S6, design 5.11).
  'terminal.integrated.enablePersistentSessions': false,
  'terminal.integrated.persistentSessionReviveProcess': 'never',
  'terminal.integrated.shellIntegration.history': 0,
};

/** The dev image picker's items, in the order of the language list source. */
export function devImagePickItems(): Array<{ label: BuiltinDevImage; description: string }> {
  return BUILTIN_DEV_IMAGES.map((label) => ({ label, description: LANGUAGES[label].pickerDescription }));
}

/**
 * What a language still lacks before it can be registered, in this order: `image` (no `images/dev-<id>/Dockerfile`),
 * `label` (no `io.sbuild.lang=<id>` in it), `entry` (no entry; nothing further is checked), `picker` (blank
 * description), `cache:<name>` (a cache languages.json gives the language has no absolute path), `setting:<key>` (a
 * key outside the entry's prefixes). An empty bundle is allowed. Reads the repository; for tests.
 */
export function languageProblems(id: string, entry: LanguageEntry | undefined, repoRoot: string): string[] {
  const problems: string[] = [];
  const dockerfile = join(repoRoot, 'images', `dev-${id}`, 'Dockerfile');
  const text = existsSync(dockerfile) ? readFileSync(dockerfile, 'utf8') : undefined;
  if (text === undefined) problems.push('image');
  if (text === undefined || !text.split(/\s+/).includes(`io.sbuild.lang=${id}`)) problems.push('label');
  if (entry === undefined) return [...problems, 'entry'];
  if (entry.pickerDescription.trim() === '') problems.push('picker');
  const source = JSON.parse(readFileSync(join(repoRoot, 'packages', 'ext-protocol', 'src', 'languages.json'), 'utf8')) as Array<{
    id: string;
    caches: DevCacheName[];
  }>;
  for (const name of source.find((l) => l.id === id)?.caches ?? []) {
    const path = entry.caches[name];
    if (path === undefined || !posix.isAbsolute(path)) problems.push(`cache:${name}`);
  }
  for (const key of Object.keys(entry.settings)) {
    if (!entry.settingPrefixes.some((prefix) => key.startsWith(prefix))) problems.push(`setting:${key}`);
  }
  return problems;
}
