import { expect, test } from 'vitest';
import {
  DEV_TARGET_NAME,
  MAX_PROJECT_CONFIG_BYTES,
  ProjectConfigError,
  isImageRef,
  loadConfigDocument,
  parseProjectConfig,
} from '../src/project-config.js';

function fieldOf(text: string): string | undefined {
  try {
    parseProjectConfig(text);
  } catch (err) {
    expect(err).toBeInstanceOf(ProjectConfigError);
    return (err as ProjectConfigError).field;
  }
  return undefined;
}

test('an empty file or comments only give the defaults', () => {
  for (const text of ['', '# just a comment\n', '\n\n']) {
    expect(parseProjectConfig(text)).toEqual({ ignoredExclude: [], unknownKeys: 0, devTargetDeclared: false });
  }
});

test('devImage: builtin languages and custom image references', () => {
  expect(parseProjectConfig('devImage: python\n').devImage).toEqual({ kind: 'builtin', lang: 'python' });
  expect(parseProjectConfig('devImage: go\n').devImage).toEqual({ kind: 'builtin', lang: 'go' });
  expect(parseProjectConfig('devImage: registry.local:5000/team/dev-go:1.2\n').devImage).toEqual({
    kind: 'image',
    ref: 'registry.local:5000/team/dev-go:1.2',
  });
  const digest = `ghcr.io/a/b@sha256:${'0123456789abcdef'.repeat(4)}`;
  expect(parseProjectConfig(`devImage: ${digest}\n`).devImage).toEqual({ kind: 'image', ref: digest });
});

test('devImage rejects option-like, uppercase, spaced, non-string and over-long values', () => {
  const long = `a/${'b'.repeat(254)}`;
  expect(long.length).toBe(256);
  expect(isImageRef(long)).toBe(true);
  for (const text of ['devImage: -rm', 'devImage: Upper/x', "devImage: 'a b'", 'devImage: 3', 'devImage:', `devImage: ${long}`]) {
    expect(fieldOf(text), text).toBe('devImage');
  }
});

test('isImageRef never accepts a leading dash', () => {
  expect(isImageRef('alpine')).toBe(true);
  expect(isImageRef('library/alpine:3.20')).toBe(true);
  expect(isImageRef('-alpine')).toBe(false);
  expect(isImageRef('--privileged')).toBe(false);
  expect(isImageRef('')).toBe(false);
});

test('ignoredVault.exclude trims spaces and trailing slashes', () => {
  expect(parseProjectConfig("ignoredVault: { exclude: [data/raw/, ' .cache '] }\n").ignoredExclude).toEqual([
    'data/raw',
    '.cache',
  ]);
  expect(parseProjectConfig('ignoredVault:\n  exclude: []\n').ignoredExclude).toEqual([]);
});

test('ignoredVault.exclude rejects escaping, absolute, backslash, empty and non-string entries and long lists', () => {
  const many = `ignoredVault: { exclude: [${Array.from({ length: 101 }, (_, i) => `e${i}`).join(', ')}] }`;
  const cases = [
    "ignoredVault: { exclude: ['../x'] }",
    "ignoredVault: { exclude: ['/abs'] }",
    "ignoredVault: { exclude: ['a\\b'] }",
    "ignoredVault: { exclude: ['a//b'] }",
    "ignoredVault: { exclude: [''] }",
    "ignoredVault: { exclude: ['   '] }",
    'ignoredVault: { exclude: [3] }',
    'ignoredVault: { exclude: "x" }',
    `ignoredVault: { exclude: ['${'x'.repeat(256)}'] }`,
    'ignoredVault: { exclude: ["a\\0b"] }',
    many,
  ];
  for (const text of cases) expect(fieldOf(text), text).toBe('ignoredVault.exclude');
  expect(parseProjectConfig(`ignoredVault: { exclude: [${Array.from({ length: 100 }, (_, i) => `e${i}`).join(', ')}] }`).ignoredExclude).toHaveLength(100);
});

test('ignoredVault must be a mapping', () => {
  expect(fieldOf('ignoredVault: [1]')).toBe('ignoredVault');
  expect(fieldOf('ignoredVault: x')).toBe('ignoredVault');
});

test('unknown keys are counted, never named', () => {
  const config = parseProjectConfig('foo: 1\nignoredVault: { exclude: [], bar: 2 }\n');
  expect(config).toEqual({ ignoredExclude: [], unknownKeys: 2, devTargetDeclared: false });
  expect(JSON.stringify(config)).not.toContain('foo');
  expect(JSON.stringify(config)).not.toContain('bar');
});

test('aliases, duplicate keys, syntax errors, non-mapping roots and oversized files are rejected', () => {
  expect(fieldOf('a: &x 1\nb: *x\n')).toBe('yaml');
  expect(fieldOf('devImage: go\ndevImage: python\n')).toBe('yaml');
  expect(fieldOf('devImage: [unclosed\n')).toBe('yaml');
  expect(fieldOf('a: 1\n---\nb: 2\n')).toBe('yaml');
  expect(fieldOf('- go\n- python\n')).toBe('root');
  expect(fieldOf('just a string\n')).toBe('root');
  const big = `# ${'x'.repeat(MAX_PROJECT_CONFIG_BYTES)}\n`;
  expect(fieldOf(big)).toBe('size');
  // Multi-byte characters count in bytes.
  expect(fieldOf(`# ${'가'.repeat(Math.ceil(MAX_PROJECT_CONFIG_BYTES / 3))}`)).toBe('size');
});

test('error messages never include the input', () => {
  const inputs = [
    'devImage: SecretRegistry/Img',
    "ignoredVault: { exclude: ['../secret-dir'] }",
    'secret-key: &anchor value\nother: *anchor',
    'secret-root-value',
    'devImage: [secret-unclosed',
  ];
  for (const text of inputs) {
    let message = '';
    try {
      parseProjectConfig(text);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message, text).not.toBe('');
    expect(message).not.toMatch(/secret|Secret/);
  }
});

test('the editor parser skips targets without counting or validating them', () => {
  const config = parseProjectConfig('devImage: go\ntargets: { x: { build: 42, nonsense: [1] } }\n');
  expect(config).toEqual({
    devImage: { kind: 'builtin', lang: 'go' },
    ignoredExclude: [],
    unknownKeys: 0,
    devTargetDeclared: false,
  });
});

test('loadConfigDocument applies the file rules', () => {
  const documentField = (text: string): string | undefined => {
    try {
      loadConfigDocument(text);
    } catch (err) {
      expect(err).toBeInstanceOf(ProjectConfigError);
      return (err as ProjectConfigError).field;
    }
    return undefined;
  };
  expect(documentField(`# ${'x'.repeat(MAX_PROJECT_CONFIG_BYTES)}\n`)).toBe('size');
  expect(documentField('a: &x 1\nb: *x\n')).toBe('yaml');
  expect(documentField('devImage: go\ndevImage: python\n')).toBe('yaml');
  expect(documentField('- go\n- python\n')).toBe('root');
  expect(documentField('just a string\n')).toBe('root');
});

// M3-B: devImage rust and the dev section (design 5.6, D4·D7).

const BASE = 'devImage: rust\nignoredVault:\n  exclude: [build]\n';

test('devImage rust is the built-in image, not an image reference', () => {
  expect(parseProjectConfig('devImage: rust\n').devImage).toEqual({ kind: 'builtin', lang: 'rust' });
});

// M5-B1: `node` used to be read as the Docker Hub image reference, which has no dev image label.
test('devImage node is the built-in image, not an image reference', () => {
  expect(parseProjectConfig('devImage: node\n').devImage).toEqual({ kind: 'builtin', lang: 'node' });
  expect(parseProjectConfig('devImage: node:26\n').devImage).toEqual({ kind: 'image', ref: 'node:26' });
});

// M5-B2: likewise `cpp`, a valid image reference until it is a built-in language.
test('devImage cpp is the built-in image, not an image reference', () => {
  expect(parseProjectConfig('devImage: cpp\n').devImage).toEqual({ kind: 'builtin', lang: 'cpp' });
});

// M5-B3: `java` likewise, and its Maven cache name.
test('devImage java is the built-in image, not an image reference', () => {
  expect(parseProjectConfig('devImage: java\n').devImage).toEqual({ kind: 'builtin', lang: 'java' });
  const config = parseProjectConfig('devImage: java\ndev:\n  caches: [maven]\n');
  expect(config.dev).toEqual({ caches: ['maven'] });
  expect(config.devError).toBeUndefined();
});

// M5-B4: `csharp` likewise, and its NuGet cache name.
test('devImage csharp is the built-in image, not an image reference', () => {
  expect(parseProjectConfig('devImage: csharp\n').devImage).toEqual({ kind: 'builtin', lang: 'csharp' });
  const config = parseProjectConfig('devImage: csharp\ndev:\n  caches: [nuget]\n');
  expect(config.dev).toEqual({ caches: ['nuget'] });
  expect(config.devError).toBeUndefined();
});

test('dev parses memory and cache names', () => {
  const config = parseProjectConfig('dev:\n  memory: 4g\n  caches: [cargo-registry, cargo-git]\n');
  expect(config.dev).toEqual({ memoryBytes: 4294967296, caches: ['cargo-registry', 'cargo-git'] });
  expect(config.devError).toBeUndefined();
  expect(config.unknownKeys).toBe(0);
});

test('memory follows the CLI rule', () => {
  const bytes = (v: string) => parseProjectConfig(`dev:\n  memory: ${v}\n`).dev?.memoryBytes;
  expect(bytes('4G')).toBe(4294967296);
  expect(bytes('64m')).toBe(67108864);
  expect(bytes('64g')).toBe(68719476736);
  expect(bytes('65536k')).toBe(67108864);
  for (const v of ['63m', '65g', '64k', '4096', '"4 g"', '4gb']) {
    const config = parseProjectConfig(`dev:\n  memory: ${v}\n`);
    expect(config.devError, v).toBe('dev.memory');
    expect(config.dev, v).toBeUndefined();
  }
});

test('a bad dev section is reported and keeps devImage and ignoredVault', () => {
  const cases: Array<[string, string]> = [
    ['dev:\n  caches: cargo-registry\n', 'dev.caches'],
    ['dev:\n  caches: [cargo-registry, cargo-registry]\n', 'dev.caches'],
    ['dev:\n  caches: [npm]\n', 'dev.caches'],
    ['dev:\n  caches: [/root/.cargo/registry]\n', 'dev.caches'],
    ['dev:\n  memory: 63m\n', 'dev.memory'],
    ['dev:\n  memroy: 4g\n', 'dev'],
    ['dev: [1]\n', 'dev'],
  ];
  for (const [dev, field] of cases) {
    const config = parseProjectConfig(BASE + dev);
    expect(config.devImage, dev).toEqual({ kind: 'builtin', lang: 'rust' });
    expect(config.ignoredExclude, dev).toEqual(['build']);
    expect(config.dev, dev).toBeUndefined();
    expect(config.devError, dev).toBe(field);
  }
});

test('an empty dev section and null values are absent', () => {
  const empty = parseProjectConfig('dev:\n');
  expect(empty.dev).toBeUndefined();
  expect(empty.devError).toBeUndefined();
  const nulls = parseProjectConfig('dev:\n  memory: null\n  caches: []\n');
  expect(nulls.dev).toEqual({ caches: [] });
  expect(nulls.devError).toBeUndefined();
});

const GIB4 = 4 * 1024 ** 3;

/** The ProjectConfigError the text throws, or undefined. */
function errorOf(text: string): ProjectConfigError | undefined {
  try {
    parseProjectConfig(text);
  } catch (err) {
    expect(err).toBeInstanceOf(ProjectConfigError);
    return err as ProjectConfigError;
  }
  return undefined;
}

test('dev.target is read with dev', () => {
  const config = parseProjectConfig('devImage: cpp\ndev:\n  target: api\n  memory: 4g\n');
  expect(config.dev).toEqual({ target: 'api', memoryBytes: GIB4, caches: [] });
  expect(config.devError).toBeUndefined();
  expect(config.devTargetDeclared).toBe(true);
});

test('an invalid dev.target name is a dev error with the target declared', () => {
  // null is a declared target with no name: it stops like a bad name instead of meaning "no target" (design 5.2, G3).
  for (const value of ['API', '-api', 'a'.repeat(33), '1', '[api]', 'null', '""']) {
    const config = parseProjectConfig(`dev:\n  target: ${value}\n  memory: 4g\n  caches: [pip]\n`);
    expect(config.devError, value).toBe('dev.target');
    expect(config.devTargetDeclared, value).toBe(true);
    // The other dev values are used only when they are valid (design 5.2).
    expect(config.dev, value).toEqual({ memoryBytes: GIB4, caches: ['pip'] });
  }
  // Upper bound of the rule: 32 characters is a name.
  expect(parseProjectConfig(`dev:\n  target: ${'a'.repeat(32)}\n`).dev).toEqual({ target: 'a'.repeat(32), caches: [] });
});

test('other dev errors keep the target declared', () => {
  const memory = parseProjectConfig('dev:\n  target: api\n  memory: lots\n');
  expect(memory.devError).toBe('dev.memory');
  expect(memory.devTargetDeclared).toBe(true);
  expect(memory.dev).toBeUndefined();
  const typo = parseProjectConfig('dev:\n  target: api\n  trget: x\n');
  expect(typo.devError).toBe('dev');
  expect(typo.devTargetDeclared).toBe(true);
  expect(typo.dev).toBeUndefined();
  // A bad name and another bad value: dev is dropped as a whole.
  const both = parseProjectConfig('dev:\n  target: API\n  caches: [npm]\n');
  expect(both.devError).toBe('dev.caches');
  expect(both.devTargetDeclared).toBe(true);
  expect(both.dev).toBeUndefined();
});

test('no target, no declaration', () => {
  const typo = parseProjectConfig('dev:\n  trget: api\n');
  expect(typo.devError).toBe('dev');
  expect(typo.devTargetDeclared).toBe(false);
  const list = parseProjectConfig('dev: [target]\n');
  expect(list.devError).toBe('dev');
  expect(list.devTargetDeclared).toBe(false);
  expect(parseProjectConfig('devImage: go\n').devTargetDeclared).toBe(false);
  expect(parseProjectConfig('dev:\n  memory: 4g\n').devTargetDeclared).toBe(false);
});

test('file-level errors carry the declaration only after the root was read', () => {
  const declared: Array<[string, string]> = [
    ["devImage: 'Bad Ref'\n", 'devImage'],
    ['ignoredVault: { exclude: 3 }\n', 'ignoredVault.exclude'],
    ['ignoredVault: []\n', 'ignoredVault'],
  ];
  for (const [line, field] of declared) {
    // dev before and after the bad key: the declaration does not depend on key order.
    for (const text of [`${line}dev: { target: api }\n`, `dev: { target: api }\n${line}`]) {
      const err = errorOf(text);
      expect(err?.field, text).toBe(field);
      expect(err?.devTargetDeclared, text).toBe(true);
    }
    const plain = errorOf(line);
    expect(plain?.field, line).toBe(field);
    expect(plain?.devTargetDeclared, line).toBe(false);
  }
  const unread = [
    'dev: { target: api\n',
    '- dev\n- target\n',
    `dev: { target: api }\n# ${'x'.repeat(MAX_PROJECT_CONFIG_BYTES)}\n`,
  ];
  for (const text of unread) {
    const err = errorOf(text);
    expect(err, text.slice(0, 30)).toBeDefined();
    expect(err?.devTargetDeclared, text.slice(0, 30)).toBe(false);
  }
});

test('DEV_TARGET_NAME is the target name rule', () => {
  for (const name of ['api', 'a', '0', 'web-2', 'a'.repeat(32)]) expect(DEV_TARGET_NAME.test(name), name).toBe(true);
  for (const name of ['', 'API', '-api', 'a_b', 'a.b', 'a'.repeat(33), ' api']) expect(DEV_TARGET_NAME.test(name), name).toBe(false);
});
