import { join } from 'node:path';
import { BUILTIN_DEV_IMAGES } from '@sbuild/ext-protocol';
import { describe, expect, test } from 'vitest';
import pins from '../pinned-resources.json';
import { devCacheTarget } from '../src/container.js';
import {
  COMMON_MACHINE_SETTINGS,
  LANGUAGES,
  LANGUAGE_TOOLS,
  LLDB_DAP_PATH,
  RUST_LLDB_LOOKUP,
  RUST_ANALYZER_VSIX,
  devImagePickItems,
  languageProblems,
  type LanguageEntry,
} from '../src/languages.js';

// Phase-1 roadmap design 6.2: one entry per language, and a check that names what a language still lacks.
const REPO_ROOT = join(__dirname, '..', '..', '..');

describe('languageProblems', () => {
  test('every built-in language is complete', () => {
    for (const id of BUILTIN_DEV_IMAGES) expect(languageProblems(id, LANGUAGES[id], REPO_ROOT)).toEqual([]);
  });

  test('an unknown language lacks its image, label and entry', () => {
    expect(languageProblems('cobol', undefined, REPO_ROOT)).toEqual(['image', 'label', 'entry']);
  });

  test('a setting outside the entry prefixes is named', () => {
    const entry: LanguageEntry = { ...LANGUAGES.go, settings: { 'files.exclude': {} }, settingPrefixes: ['go.'] };
    expect(languageProblems('go', entry, REPO_ROOT)).toContain('setting:files.exclude');
  });

  test('an empty bundle is allowed (design 6.2 [M5-A 구현])', () => {
    const entry: LanguageEntry = { ...LANGUAGES.go, bundle: () => ({ items: [], skipped: [] }) };
    expect(languageProblems('go', entry, REPO_ROOT)).toEqual([]);
  });

  test('an empty picker description is named', () => {
    expect(languageProblems('go', { ...LANGUAGES.go, pickerDescription: ' ' }, REPO_ROOT)).toEqual(['picker']);
  });

  test('a cache of the language without an absolute path is named', () => {
    expect(languageProblems('rust', { ...LANGUAGES.rust, caches: { 'cargo-registry': 'cargo/git' } }, REPO_ROOT)).toEqual([
      'cache:cargo-registry',
      'cache:cargo-git',
    ]);
  });
});

test('language settings and the common settings share no key', () => {
  const seen = new Set(Object.keys(COMMON_MACHINE_SETTINGS));
  for (const id of BUILTIN_DEV_IMAGES) {
    for (const key of Object.keys(LANGUAGES[id].settings)) {
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
    }
  }
});

test('devImagePickItems keeps the picker labels and order', () => {
  expect(devImagePickItems()).toEqual([
    { label: 'go', description: 'Go 1.27 + gopls' },
    { label: 'python', description: 'Python 3.12' },
    { label: 'rust', description: 'Rust 1.88 + rust-src' },
    { label: 'node', description: 'Node.js 26 + npm' },
    { label: 'cpp', description: 'C/C++ (clang 19, CMake)' },
    { label: 'java', description: 'Java 21 + Maven 3.9' },
    { label: 'csharp', description: 'C# (.NET 10 SDK)' },
  ]);
});

test('C/C++ settings point the extensions at the image tools and open ASLR', () => {
  // M5-B2 measurement: lldb-dap 19 launches only when the launch request has both ASLR keys (M5 language design 5).
  expect(LANGUAGES.cpp.settings).toEqual({
    'clangd.path': '/usr/bin/clangd',
    'clangd.checkUpdates': false,
    'lldb-dap.executable-path': '/usr/local/bin/lldb-dap',
    'lldb-dap.initCommands': ['settings set target.disable-aslr false'],
    'lldb-dap.disableASLR': false,
  });
});

test("Java settings are the design's four", () => {
  // M5 language design 3.5: the standard jdt.ls at once, Maven changes applied, debug past build errors, no telemetry.
  expect(LANGUAGES.java.settings).toEqual({
    'java.server.launchMode': 'Standard',
    'java.configuration.updateBuildConfiguration': 'automatic',
    'java.debug.settings.onBuildFailureProceed': true,
    'redhat.telemetry.enabled': false,
  });
});

test("C# settings are the design's one", () => {
  // M5 language design 3.5 and 7: Roslyn LS from the VSIX, not OmniSharp, which the fork downloads on first use.
  expect(LANGUAGES.csharp.settings).toEqual({ 'dotnet.server.useOmnisharp': false });
});

test('no two languages share a setting prefix', () => {
  // languageProblems checks each key against its own language's prefixes; a prefix that starts with another
  // language's would let one language's key pass as the other's.
  const owned = BUILTIN_DEV_IMAGES.flatMap((id) => LANGUAGES[id].settingPrefixes.map((prefix) => ({ id, prefix })));
  for (const a of owned) {
    for (const b of owned) {
      if (a.id !== b.id) expect(a.prefix.startsWith(b.prefix), `${a.id} ${a.prefix} / ${b.id} ${b.prefix}`).toBe(false);
    }
  }
});

test('devCacheTarget keeps the cache paths', () => {
  expect(devCacheTarget('go-modules')).toBe('/root/go/pkg/mod');
  expect(devCacheTarget('pip')).toBe('/root/.cache/pip/http-v2');
  expect(devCacheTarget('cargo-registry')).toBe('/root/.cargo/registry');
  expect(devCacheTarget('cargo-git')).toBe('/root/.cargo/git');
  expect(devCacheTarget('maven')).toBe('/root/.m2/repository/cached');
  expect(devCacheTarget('nuget')).toBe('/root/.local/share/NuGet/http-cache');
});

// M5-B4 Task 2 (M5 language design 7, "아키텍처 생략 알림"): the notice names the extension the language skipped.
test('every language that can skip an extension has a skip notice', () => {
  for (const id of BUILTIN_DEV_IMAGES) {
    for (const editor of ['cursor', 'code'] as const) {
      for (const arch of ['amd64', 'arm64', undefined]) {
        if (LANGUAGES[id].bundle(editor, arch).skipped.length > 0) expect(LANGUAGES[id].skipNotice, `${id} ${editor} ${arch}`).toBeDefined();
      }
    }
  }
});

test('the Rust skip notice keeps its ID and names lldb-dap', () => {
  expect(LANGUAGES.rust.skipNotice).toEqual({
    id: 'rustAnalyzerUnsupportedArch',
    text: 'SchrodingerBuild: 이 컨테이너의 아키텍처에는 Cursor용 rust-analyzer가 없어 설치하지 않습니다. 디버거(lldb-dap)만 설치합니다.',
  });
  expect(LANGUAGES.rust.skipNotice?.text).not.toContain('CodeLLDB');
});

// M8 design 5.2, G1 and G6: the LLVM debugger on every editor and architecture, CodeLLDB on none.
test('Rust bundles carry lldb-dap and never CodeLLDB', () => {
  const lldbDap = { id: 'llvm-vs-code-extensions.lldb-dap', from: 'gallery' };
  expect(LANGUAGES.rust.bundle('code', 'amd64')).toEqual({ items: [{ id: 'rust-lang.rust-analyzer', from: 'gallery' }, lldbDap], skipped: [] });
  expect(LANGUAGES.rust.bundle('cursor', 'amd64')).toEqual({
    items: [{ id: 'rust-lang.rust-analyzer', from: 'vsix', resource: 'rust-analyzer-linux-x64.vsix' }, lldbDap],
    skipped: [],
  });
  expect(LANGUAGES.rust.bundle('cursor', 'arm64')).toEqual({
    items: [{ id: 'rust-lang.rust-analyzer', from: 'vsix', resource: 'rust-analyzer-linux-arm64.vsix' }, lldbDap],
    skipped: [],
  });
  expect(LANGUAGES.rust.bundle('code', 'arm64')).toEqual(LANGUAGES.rust.bundle('code', 'amd64'));
  // `toString`: a name every object has is no pinned architecture either.
  for (const arch of ['riscv64', 'toString', undefined]) {
    expect(LANGUAGES.rust.bundle('cursor', arch)).toEqual({ items: [lldbDap], skipped: ['rust-lang.rust-analyzer'] });
  }
  for (const editor of ['cursor', 'code'] as const) {
    for (const arch of ['amd64', 'arm64', undefined]) {
      expect(LANGUAGES.rust.bundle(editor, arch).items.map((i) => i.id)).not.toContain('vadimcn.vscode-lldb');
    }
  }
});

// M8 design 5.3: the debug engine is the Rust entry's only setting; the lldb-dap keys stay with C/C++.
test('Rust settings pick lldb-dap for rust-analyzer and own no lldb-dap key', () => {
  expect(LANGUAGES.rust.settings).toEqual({ 'rust-analyzer.debug.engine': 'llvm-vs-code-extensions.lldb-dap' });
  expect(LANGUAGES.rust.settingPrefixes).toEqual(['rust-analyzer.']);
  expect(Object.keys(LANGUAGES.rust.settings).some((k) => k.startsWith('lldb-dap.'))).toBe(false);
});

// M8 spike S2 (P2): the extension reads this setting before PATH, so it names the path both images have.
test('the C/C++ adapter path is LLDB_DAP_PATH', () => {
  expect(LANGUAGES.cpp.settings['lldb-dap.executable-path']).toBe(LLDB_DAP_PATH);
  expect(LLDB_DAP_PATH).toBe('/usr/local/bin/lldb-dap');
});

// M15 design 5.2: what a bundle names must be a pinned file, and the two rust-analyzers move together.
test('every VSIX a bundle names is pinned, and both rust-analyzer pins are one version', () => {
  const named = new Set<string>();
  for (const entry of Object.values(LANGUAGES)) {
    for (const editor of ['cursor', 'code'] as const) {
      for (const arch of ['amd64', 'arm64', 'riscv64', undefined]) {
        for (const item of entry.bundle(editor, arch).items) if (item.from === 'vsix') named.add(item.resource);
      }
    }
  }
  expect([...named].sort()).toEqual(Object.keys(pins).sort());
  expect(RUST_ANALYZER_VSIX).toEqual({ amd64: 'rust-analyzer-linux-x64.vsix', arm64: 'rust-analyzer-linux-arm64.vsix' });
  expect(pins['rust-analyzer-linux-arm64.vsix'].version).toBe(pins['rust-analyzer-linux-x64.vsix'].version);
});

// Requester decision D1: no C# fork for arm64, so nothing may be downloaded for it either.
test('VS Code gets no C# extension on arm64, and no bundle there names a file to download', () => {
  expect(LANGUAGES.csharp.bundle('code', 'arm64')).toEqual({ items: [{ id: 'nifty.nifty-dotnet', from: 'gallery' }], skipped: ['muhammad-sammy.csharp'] });
  for (const entry of Object.values(LANGUAGES)) {
    for (const editor of ['cursor', 'code'] as const) {
      for (const item of entry.bundle(editor, 'arm64').items) if (item.from === 'vsix') expect(pins[item.resource as keyof typeof pins].bundled, item.resource).toBe(true);
    }
  }
});

test('the C# skip notice names the C# extension, not rust-analyzer', () => {
  expect(LANGUAGES.csharp.skipNotice).toEqual({
    id: 'csharpUnsupportedArch',
    text: 'SchrodingerBuild: 이 컨테이너의 아키텍처에는 VS Code용 C# 확장이 없어 설치하지 않습니다. 시험 화면(.NET Test Explorer)만 설치합니다.',
  });
  expect(LANGUAGES.csharp.skipNotice?.text).not.toContain('rust-analyzer');
});

// M13 design 5.8: the tools a language's notice names.
test('every language has its tools, and absolute settings are checked by path', () => {
  // The lists of the plan (M13 Task 10): the tools the bundle's extensions call, not the build's.
  expect(Object.fromEntries(BUILTIN_DEV_IMAGES.map((id) => [id, LANGUAGE_TOOLS[id].map((t) => t.name)]))).toEqual({
    go: ['go', 'gopls', 'dlv'],
    python: ['python3'],
    rust: ['cargo', 'sbuild-rust-lldb'],
    node: ['node', 'npm'],
    cpp: ['clangd', 'lldb-dap'],
    java: ['java'],
    csharp: ['dotnet'],
  });
  expect(LANGUAGE_TOOLS.cpp).toContainEqual({ name: 'clangd', path: '/usr/bin/clangd' });
  expect(LANGUAGE_TOOLS.cpp).toContainEqual({ name: 'lldb-dap', path: LLDB_DAP_PATH });
  expect(LANGUAGES.cpp.settings['clangd.path']).toBe('/usr/bin/clangd');
  expect(LANGUAGES.cpp.settings['lldb-dap.executable-path']).toBe(LLDB_DAP_PATH);
  // Rust's lldb-dap has its own notice; its value display is the entry script's.
  expect(LANGUAGE_TOOLS.rust.map((t) => t.name)).not.toContain('lldb-dap');
  expect(LANGUAGE_TOOLS.rust).toContainEqual({ name: 'sbuild-rust-lldb', path: RUST_LLDB_LOOKUP, file: true });
  // Names go into a shell script and a notice: fixed words only.
  for (const id of BUILTIN_DEV_IMAGES) {
    for (const t of LANGUAGE_TOOLS[id]) {
      expect(t.name).toMatch(/^[a-z0-9][a-z0-9+.-]*$/);
      if (t.path !== undefined) expect(t.path).toMatch(/^(\/[A-Za-z0-9._+-]+)+$/);
    }
  }
});

test('the default images have every tool', async () => {
  const { TOOL_CHECKS } = await import('../../../images/image-checks.mjs');
  for (const id of BUILTIN_DEV_IMAGES) {
    const checks = TOOL_CHECKS[id]!;
    const texts = checks.map(([args, pattern]) => `${args.join(' ')}\n${pattern.source.replaceAll('\\/', '/')}`);
    for (const t of LANGUAGE_TOOLS[id]) {
      if (t.path === undefined) {
        // Found in a login shell, as the notice's check finds it: Debian's /etc/profile resets root's PATH.
        expect(checks.some(([args]) => args[0] === 'bash' && args[1] === '-lc' && args[2] === `command -v ${t.name}`), `${id} ${t.name}`).toBe(true);
      } else {
        expect(texts.some((text) => text.includes(t.path!)), `${id} ${t.path}`).toBe(true);
      }
    }
  }
});
