import { parseDocument } from 'yaml';

export const PROJECT_CONFIG_FILE = 'schrodinger.yml';
export const MAX_PROJECT_CONFIG_BYTES = 64 * 1024;

const MAX_IMAGE_REF_LENGTH = 255;
const MAX_EXCLUDES = 100;
const MAX_EXCLUDE_LENGTH = 255;

export type DevImageSpec = { kind: 'builtin'; lang: 'go' | 'python' } | { kind: 'image'; ref: string };

export interface ProjectConfig {
  devImage?: DevImageSpec;
  ignoredExclude: string[];
  /** Keys this version does not know, counted only: their names are project content. */
  unknownKeys: number;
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
  if (value === 'go' || value === 'python') return { kind: 'builtin', lang: value };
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
