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

export interface DevConfig {
  /** `/workspace` tmpfs size; absent means the default. */
  memoryBytes?: number;
  caches: DevCacheName[];
}

/** A `dev` error names the field only; it drops `dev`, never the rest of the file. */
export type DevConfigField = 'dev' | 'dev.memory' | 'dev.caches';

export interface ProjectConfig {
  devImage?: DevImageSpec;
  ignoredExclude: string[];
  /** Keys this version does not know, counted only: their names are project content. */
  unknownKeys: number;
  /** Present only when the `dev` section is valid. */
  dev?: DevConfig;
  /** Present only when the `dev` section is invalid; the rest of the file still applies. */
  devError?: DevConfigField;
}

export type ProjectConfigField = 'yaml' | 'root' | 'devImage' | 'ignoredVault' | 'ignoredVault.exclude' | 'size';

/** The message names the field only, never the value. */
export class ProjectConfigError extends Error {
  constructor(readonly field: ProjectConfigField) {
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

// Same rule as the CLI's build.memory (packages/cli/src/targets.ts). Not shared: the editor parser does not depend on the CLI.
const MEMORY = /^([0-9]+)([kmg])$/i;
const MEMORY_UNIT = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as const;
const MEMORY_MIN = 64 * MEMORY_UNIT.m;
const MEMORY_MAX = 64 * MEMORY_UNIT.g;
const DEV_KEYS = new Set(['memory', 'caches']);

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
  return { dev: { ...(memoryBytes !== undefined ? { memoryBytes } : {}), caches } };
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
  const config: ProjectConfig = { ignoredExclude: [], unknownKeys: 0 };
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
