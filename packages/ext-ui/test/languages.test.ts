import { join } from 'node:path';
import { BUILTIN_DEV_IMAGES } from '@sbuild/ext-protocol';
import { describe, expect, test } from 'vitest';
import { devCacheTarget } from '../src/container.js';
import { COMMON_MACHINE_SETTINGS, LANGUAGES, devImagePickItems, languageProblems, type LanguageEntry } from '../src/languages.js';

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
    { label: 'go', description: 'Go 1.24 + gopls' },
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
    'lldb-dap.executable-path': '/usr/bin/lldb-dap-19',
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
