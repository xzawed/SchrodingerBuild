import { parseDocument } from 'yaml';

export const PROJECT_CONFIG_FILE = 'schrodinger.yml';
export const MAX_PROJECT_CONFIG_BYTES = 64 * 1024;

const MAX_IMAGE_REF_LENGTH = 255;
const MAX_EXCLUDES = 100;
const MAX_EXCLUDE_LENGTH = 255;

// The language list source is languages.json (phase-1 roadmap design 6.2): scripts read it, and
// test/languages.test.ts holds these literal tuples equal to it so the types stay unions.
export const BUILTIN_DEV_IMAGES = ['go', 'python', 'rust', 'node', 'cpp', 'java', 'csharp'] as const;
export type BuiltinDevImage = (typeof BUILTIN_DEV_IMAGES)[number];

export function isBuiltinDevImage(value: unknown): value is BuiltinDevImage {
  return (BUILTIN_DEV_IMAGES as readonly unknown[]).includes(value);
}

export type DevImageSpec = { kind: 'builtin'; lang: BuiltinDevImage } | { kind: 'image'; ref: string };

/** Dependency cache names (M3-B design 5.6, D7). The editor maps each to a fixed path; paths are never read. */
export const DEV_CACHE_NAMES = ['go-modules', 'pip', 'cargo-registry', 'cargo-git', 'maven', 'nuget'] as const;
export type DevCacheName = (typeof DEV_CACHE_NAMES)[number];

/**
 * The CLI's target name rule (TARGET_NAME in packages/targets/src/rules.ts), copied: the container bundle carries
 * ext-protocol and must never take @sbuild/targets (M13 design 5.1). packages/targets/test/name-rule.test.ts holds
 * the two equal.
 */
export const DEV_TARGET_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface DevConfig {
  /** The target whose build Dockerfile makes the editor container (M13 design 5.2). */
  target?: string;
  /** `/workspace` tmpfs size; absent means the default. */
  memoryBytes?: number;
  caches: DevCacheName[];
}

/**
 * A `dev` error names the field only. It drops `dev`, never the rest of the file; `dev.target` alone drops only the
 * target.
 */
export type DevConfigField = 'dev' | 'dev.target' | 'dev.memory' | 'dev.caches';

export interface ProjectConfig {
  devImage?: DevImageSpec;
  ignoredExclude: string[];
  /** Keys this version does not know, counted only: their names are project content. */
  unknownKeys: number;
  /** Present when the `dev` section is valid, or when `dev.target` is its only error (then without `target`). */
  dev?: DevConfig;
  /** Present only when the `dev` section is invalid; the rest of the file still applies. */
  devError?: DevConfigField;
  /**
   * The `dev` mapping has a `target` key, valid or not. With it, an error in `dev` stops the editor instead of
   * starting without `dev` (M13 design 5.2, G3).
   */
  devTargetDeclared: boolean;
}

export type ProjectConfigField = 'yaml' | 'root' | 'devImage' | 'ignoredVault' | 'ignoredVault.exclude' | 'size';

/**
 * The message names the field only, never the value. `devTargetDeclared`: the root was read and its `dev` mapping has a
 * `target` key (always false for `yaml`, `root` and `size`, which stop before the root is known).
 */
export class ProjectConfigError extends Error {
  constructor(
    readonly field: ProjectConfigField,
    readonly devTargetDeclared = false,
  ) {
    super(`${PROJECT_CONFIG_FILE}: invalid ${field}`);
    this.name = 'ProjectConfigError';
  }
}

const IMAGE_REF =
  /^(?:[a-z0-9][a-z0-9.-]*(?::\d{1,5})?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

/** A Docker image reference that cannot start with `-`, so it never reads as a Docker option. */
export function isImageRef(value: string): boolean {
  return IMAGE_REF.test(value);
}

const isMapping = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parseDevImage(value: unknown): DevImageSpec {
  if (typeof value !== 'string') throw new ProjectConfigError('devImage');
  if (isBuiltinDevImage(value)) return { kind: 'builtin', lang: value };
  if (value.length > MAX_IMAGE_REF_LENGTH || !isImageRef(value)) throw new ProjectConfigError('devImage');
  return { kind: 'image', ref: value };
}

function parseExclude(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_EXCLUDES) throw new ProjectConfigError('ignoredVault.exclude');
  return value.map((item) => {
    if (typeof item !== 'string') throw new ProjectConfigError('ignoredVault.exclude');
    const entry = item.trim().replace(/\/+$/, '');
    if (
      entry === '' ||
      entry.length > MAX_EXCLUDE_LENGTH ||
      entry.startsWith('/') ||
      entry.includes('\\') ||
      entry.includes('\0') ||
      entry.split('/').some((segment) => segment === '' || segment === '..')
    ) {
      throw new ProjectConfigError('ignoredVault.exclude');
    }
    return entry;
  });
}

// Same rule as the CLI's build.memory (packages/targets/src/targets.ts). Not shared: the container bundle carries this
// parser and never takes @sbuild/targets.
const MEMORY = /^([0-9]+)([kmg])$/i;
const MEMORY_UNIT = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as const;
const MEMORY_MIN = 64 * MEMORY_UNIT.m;
const MEMORY_MAX = 64 * MEMORY_UNIT.g;
const DEV_KEYS = new Set(['target', 'memory', 'caches']);

const absent = (value: unknown) => value === undefined || value === null;

/** Never throws: an invalid section is reported in `devError` so `devImage` and `ignoredVault` still apply. */
function parseDevSection(value: unknown): { dev?: DevConfig; devError?: DevConfigField } {
  if (absent(value)) return {};
  if (!isMapping(value)) return { devError: 'dev' };
  // An unknown key here is an error, like targets in the CLI: a typo must not quietly become the default.
  if (Object.keys(value).some((key) => !DEV_KEYS.has(key))) return { devError: 'dev' };
  let memoryBytes: number | undefined;
  if (!absent(value.memory)) {
    const match = typeof value.memory === 'string' ? MEMORY.exec(value.memory) : null;
    const bytes = match ? Number(match[1]) * MEMORY_UNIT[match[2]!.toLowerCase() as keyof typeof MEMORY_UNIT] : NaN;
    if (!(bytes >= MEMORY_MIN && bytes <= MEMORY_MAX)) return { devError: 'dev.memory' };
    memoryBytes = bytes;
  }
  const caches: DevCacheName[] = [];
  if (!absent(value.caches)) {
    if (!Array.isArray(value.caches)) return { devError: 'dev.caches' };
    for (const item of value.caches) {
      if (!(DEV_CACHE_NAMES as readonly unknown[]).includes(item) || caches.includes(item as DevCacheName)) {
        return { devError: 'dev.caches' };
      }
      caches.push(item as DevCacheName);
    }
  }
  const rest = { ...(memoryBytes !== undefined ? { memoryBytes } : {}), caches };
  // Checked last, so a bad name is reported only when everything else in dev is valid: then dev stays, without it.
  // A present key with no value (`target:`) is a bad name, not "no target": a stated target never falls back quietly.
  if (Object.hasOwn(value, 'target')) {
    if (typeof value.target !== 'string' || !DEV_TARGET_NAME.test(value.target)) return { dev: rest, devError: 'dev.target' };
    return { dev: { target: value.target, ...rest } };
  }
  return { dev: rest };
}

/** The root's `dev` is a mapping with a `target` key. Read before anything else so every later error can carry it. */
function declaresDevTarget(root: Record<string, unknown>): boolean {
  return Object.hasOwn(root, 'dev') && isMapping(root.dev) && Object.hasOwn(root.dev, 'target');
}

/**
 * File-wide rules for `schrodinger.yml`: at most 64 KiB, no aliases, no duplicate keys,
 * and a mapping at the root. An empty document is the empty mapping.
 */
export function loadConfigDocument(text: string): Record<string, unknown> {
  if (new TextEncoder().encode(text).byteLength > MAX_PROJECT_CONFIG_BYTES) throw new ProjectConfigError('size');
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length > 0) throw new ProjectConfigError('yaml');
  let root: unknown;
  try {
    root = doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw new ProjectConfigError('yaml');
  }
  if (root === null || root === undefined) return {};
  if (!isMapping(root)) throw new ProjectConfigError('root');
  return root;
}

export function parseProjectConfig(text: string): ProjectConfig {
  const root = loadConfigDocument(text);
  const devTargetDeclared = declaresDevTarget(root);
  try {
    return parseRoot(root, devTargetDeclared);
  } catch (err) {
    // One place for every error after the root was read, so a field added later carries the declaration too.
    if (err instanceof ProjectConfigError && err.devTargetDeclared !== devTargetDeclared) {
      throw new ProjectConfigError(err.field, devTargetDeclared);
    }
    throw err;
  }
}

function parseRoot(root: Record<string, unknown>, devTargetDeclared: boolean): ProjectConfig {
  const config: ProjectConfig = { ignoredExclude: [], unknownKeys: 0, devTargetDeclared };
  for (const [key, value] of Object.entries(root)) {
    // The editor never counts or validates this key. The sbuild CLI owns it (design 5.2).
    if (key === 'targets') continue;
    if (key === 'devImage') {
      config.devImage = parseDevImage(value);
    } else if (key === 'dev') {
      const { dev, devError } = parseDevSection(value);
      if (dev !== undefined) config.dev = dev;
      if (devError !== undefined) config.devError = devError;
    } else if (key === 'ignoredVault') {
      if (!isMapping(value)) throw new ProjectConfigError('ignoredVault');
      for (const [subKey, subValue] of Object.entries(value)) {
        if (subKey === 'exclude') config.ignoredExclude = parseExclude(subValue);
        else config.unknownKeys++;
      }
    } else {
      config.unknownKeys++;
    }
  }
  return config;
}
