import { normalizeRelPath } from '@sbuild/crypto';
import { loadConfigDocument, ProjectConfigError } from '@sbuild/ext-protocol';
import { TargetsConfigError } from './config-error.js';
import { validateGlob } from './glob.js';
import { isCommandArg, isEnvKey, isEnvValue, isMountPath, isPort, LIMITS, TARGET_NAME } from './rules.js';

export { TargetsConfigError } from './config-error.js';

export interface BuildSection {
  dockerfile: string;
  command: string[];
  artifacts: string[];
  caches: string[];
  writable: string[];
  network: boolean;
  memoryBytes: number;
}

export interface RunSection {
  dockerfile: string;
  command: string[];
  ports: number[];
  env: Record<string, string>;
  writable: string[];
}

/** `sbuild test` (M12 design 5.2): the target's build environment runs `command`. */
export interface TestSection {
  command: string[];
  /** Globs relative to `dir`, as `build.artifacts`; empty means the output goes to the screen only. */
  reports: string[];
}

export interface Target {
  name: string;
  /** '' is the repository root. */
  dir: string;
  build: BuildSection;
  run: RunSection;
  /** Absent, not undefined, when the target has no test section. */
  test?: TestSection;
}

/** No target was named while there are several, or the named one does not exist. */
export class TargetSelectError extends Error {
  constructor(
    readonly kind: 'required' | 'unknown',
    /** The targets the file has, which are safe to show. */
    readonly names: string[],
  ) {
    super(`${kind === 'required' ? 'target name required' : 'unknown target'} (${names.join(', ')})`);
    this.name = 'TargetSelectError';
  }
}

const MEMORY = /^([0-9]+)([kmg])$/i;
const UNIT = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as const;
const MEMORY_MIN = 64 * UNIT.m;
const MEMORY_MAX = 64 * UNIT.g;
const MEMORY_DEFAULT = 2 * UNIT.g;

const TARGET_KEYS = new Set(['dir', 'build', 'run', 'test']);
const BUILD_KEYS = new Set(['dockerfile', 'command', 'artifacts', 'caches', 'writable', 'network', 'memory']);
const RUN_KEYS = new Set(['dockerfile', 'command', 'ports', 'env', 'writable']);
const TEST_KEYS = new Set(['command', 'reports']);

/**
 * The strict check of `targets` in `schrodinger.yml` (design 5.2). Keys outside `targets` belong
 * to the editor and are not looked at; an unknown key inside it is an error, so a typo cannot turn
 * a setting off. Every error is a TargetsConfigError whose item is the key path.
 */
export function parseTargets(text: string): Map<string, Target> {
  const targets = targetsSection(text);
  const out = new Map<string, Target>();
  for (const [name, value] of Object.entries(targets)) out.set(name, parseTargetEntry(name, value));
  return out;
}

/**
 * One target, checked as parseTargets checks it; the other targets are not looked at (the editor opens one target,
 * M13 design 5.2). A name the file does not have is TargetSelectError('unknown') with no names: the editor shows none.
 */
export function parseTarget(text: string, name: string): Target {
  const targets = targetsSection(text);
  // Own keys only, so a name such as `constructor` is not found through the prototype.
  if (!Object.hasOwn(targets, name)) throw new TargetSelectError('unknown', []);
  return parseTargetEntry(name, targets[name]);
}

/** A path relative to the target's `dir` as a path from the repository root (`dir` '' is the root). */
export function targetFilePath(target: Pick<Target, 'dir'>, rel: string): string {
  return target.dir === '' ? rel : `${target.dir}/${rel}`;
}

/** The document's `targets` mapping: present, a mapping, and not empty. */
function targetsSection(text: string): Record<string, unknown> {
  let root: Record<string, unknown>;
  try {
    root = loadConfigDocument(text);
  } catch (err) {
    if (err instanceof ProjectConfigError) throw new TargetsConfigError(err.field);
    throw err;
  }
  const targets = root.targets;
  if (absent(targets)) throw new TargetsConfigError('targets', 'missing');
  if (!isMapping(targets) || Object.keys(targets).length === 0) throw new TargetsConfigError('targets');
  return targets;
}

function parseTargetEntry(name: string, value: unknown): Target {
  const at = `targets.${showKey(name)}`;
  if (!TARGET_NAME.test(name)) throw new TargetsConfigError(at);
  const target = mapping(value, at, TARGET_KEYS);
  const parsed: Target = {
    name,
    dir: dir(target.dir, `${at}.dir`),
    build: build(target.build, `${at}.build`),
    run: run(target.run, `${at}.run`),
  };
  if (!absent(target.test)) parsed.test = test(target.test, `${at}.test`);
  return parsed;
}

export function selectTarget(targets: Map<string, Target>, name: string | undefined): Target {
  // Target names passed TARGET_NAME, so they are safe to show. The name asked for is not shown.
  const names = [...targets.keys()];
  if (name === undefined) {
    const [only, ...more] = targets.values();
    if (only !== undefined && more.length === 0) return only;
    throw new TargetSelectError('required', names);
  }
  const target = targets.get(name);
  if (target === undefined) throw new TargetSelectError('unknown', names);
  return target;
}

function build(value: unknown, at: string): BuildSection {
  const section = requiredMapping(value, at, BUILD_KEYS);
  const mounts = new Set<string>();
  return {
    dockerfile: relPath(section.dockerfile, `${at}.dockerfile`),
    command: command(section.command, `${at}.command`),
    artifacts: artifacts(section.artifacts, `${at}.artifacts`),
    caches: mountPaths(section.caches, `${at}.caches`, mounts),
    writable: mountPaths(section.writable, `${at}.writable`, mounts),
    network: network(section.network, `${at}.network`),
    memoryBytes: memory(section.memory, `${at}.memory`),
  };
}

function test(value: unknown, at: string): TestSection {
  const section = mapping(value, at, TEST_KEYS);
  return {
    command: command(section.command, `${at}.command`),
    reports: absent(section.reports) ? [] : globs(section.reports, `${at}.reports`, 0),
  };
}

function run(value: unknown, at: string): RunSection {
  const section = requiredMapping(value, at, RUN_KEYS);
  return {
    dockerfile: relPath(section.dockerfile, `${at}.dockerfile`),
    command: command(section.command, `${at}.command`),
    ports: ports(section.ports, `${at}.ports`),
    env: env(section.env, `${at}.env`),
    writable: mountPaths(section.writable, `${at}.writable`, new Set()),
  };
}

/** YAML `key:` with nothing after it reads as null; both mean "not given". */
function absent(value: unknown): value is undefined | null {
  return value === undefined || value === null;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A key as it may appear in an item: control and format characters (ESC, bidi overrides) and the
 * line and paragraph separators replaced, at most 64 characters.
 */
function showKey(key: string): string {
  const chars = Array.from(key.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?'));
  return chars.length > 64 ? `${chars.slice(0, 64).join('')}…` : chars.join('');
}

function mapping(value: unknown, at: string, known: ReadonlySet<string>): Record<string, unknown> {
  if (!isMapping(value)) throw new TargetsConfigError(at);
  for (const key of Object.keys(value)) {
    if (!known.has(key)) throw new TargetsConfigError(`${at}.${showKey(key)}`, 'unknown key');
  }
  return value;
}

function requiredMapping(value: unknown, at: string, known: ReadonlySet<string>): Record<string, unknown> {
  if (absent(value)) throw new TargetsConfigError(at, 'missing');
  return mapping(value, at, known);
}

function list(value: unknown, at: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new TargetsConfigError(at);
  return value;
}

function relPath(value: unknown, at: string): string {
  if (absent(value)) throw new TargetsConfigError(at, 'missing');
  if (typeof value !== 'string') throw new TargetsConfigError(at);
  try {
    return normalizeRelPath(value);
  } catch {
    // normalizeRelPath's message carries the path.
    throw new TargetsConfigError(at);
  }
}

/** The root: omitted, '.', or '.' with more '/' and '/.' after it ('./', '././'). */
const ROOT_DIR = /^\.(\/+\.)*\/*$/;

/** normalizeRelPath rejects the empty path these normalize to, so the root is handled here. */
function dir(value: unknown, at: string): string {
  return absent(value) || (typeof value === 'string' && ROOT_DIR.test(value)) ? '' : relPath(value, at);
}

function command(value: unknown, at: string): string[] {
  if (absent(value)) throw new TargetsConfigError(at, 'missing');
  return list(value, at, 1, LIMITS.commandArgs).map((arg, i) => {
    if (!isCommandArg(arg)) throw new TargetsConfigError(`${at}[${i}]`);
    return arg;
  });
}

function artifacts(value: unknown, at: string): string[] {
  if (absent(value)) throw new TargetsConfigError(at, 'missing');
  return globs(value, at, 1);
}

/** `build.artifacts` and `test.reports`: the same glob and path rules, `min` to LIMITS.artifacts of them. */
function globs(value: unknown, at: string, min: number): string[] {
  return list(value, at, min, LIMITS.artifacts).map((pattern, i) => {
    const item = `${at}[${i}]`;
    if (typeof pattern !== 'string') throw new TargetsConfigError(item);
    validateGlob(pattern, item);
    // After validateGlob this only applies NFC and the control-character rule, as for every path.
    return relPath(pattern, item);
  });
}

function mountPaths(value: unknown, at: string, seen: Set<string>): string[] {
  if (absent(value)) return [];
  return list(value, at, 0, LIMITS.mounts).map((path, i) => {
    if (!isMountPath(path) || seen.has(path)) throw new TargetsConfigError(`${at}[${i}]`);
    seen.add(path);
    return path;
  });
}

function network(value: unknown, at: string): boolean {
  if (absent(value)) return true;
  if (typeof value !== 'boolean') throw new TargetsConfigError(at);
  return value;
}

function memory(value: unknown, at: string): number {
  if (absent(value)) return MEMORY_DEFAULT;
  const match = typeof value === 'string' ? MEMORY.exec(value) : null;
  const bytes = match ? Number(match[1]) * UNIT[match[2]!.toLowerCase() as keyof typeof UNIT] : NaN;
  if (!(bytes >= MEMORY_MIN && bytes <= MEMORY_MAX)) throw new TargetsConfigError(at);
  return bytes;
}

function ports(value: unknown, at: string): number[] {
  if (absent(value)) return [];
  const seen = new Set<number>();
  return list(value, at, 0, LIMITS.ports).map((port, i) => {
    if (!isPort(port) || seen.has(port)) throw new TargetsConfigError(`${at}[${i}]`);
    seen.add(port);
    return port;
  });
}

function env(value: unknown, at: string): Record<string, string> {
  if (absent(value)) return {};
  if (!isMapping(value)) throw new TargetsConfigError(at);
  const entries = Object.entries(value);
  if (entries.length > LIMITS.env) throw new TargetsConfigError(at);
  for (const [key, v] of entries) {
    if (!isEnvKey(key) || !isEnvValue(v)) throw new TargetsConfigError(`${at}.${showKey(key)}`);
  }
  // fromEntries defines own properties, so a key such as __proto__ stays an entry.
  return Object.fromEntries(entries) as Record<string, string>;
}
