import { normalizeRelPath } from '@sbuild/crypto';
import { validateGlob } from '@sbuild/targets/glob';
import { isCommandArg, isEnvKey, isEnvValue, isMountPath, isPort, LIMITS, TARGET_NAME } from '@sbuild/targets/rules';
import { HelperError } from './errors.js';

// stdin of the helper: the key frame, then newline-delimited commands.
//
//   uint32 BE total length ‖ uint32 BE JSON length ‖ JSON (UTF-8) ‖ keys (32 bytes each)
//
// The JSON holds no key. It lists key versions, and the keys follow in that order:
//   build:  `deks`, then the name key
//   unseal: `artifactKeys`
//   test:   `deks`, then the name key
// A length prefix, not a line, delimits the frame, so key bytes 0x0A and 0x0D are never read as commands.

export interface RunManifest {
  /** The run Dockerfile's text, at most 64 KiB. */
  dockerfile: string;
  command: string[];
  ports: number[];
  env: Record<string, string>;
  writable: string[];
}

export interface SealSettings {
  target: string;
  dir: string;
  artifacts: string[];
  run: RunManifest;
  source: { commit: string; dirty: boolean };
  outputName: string;
}

export interface BuildFrame {
  mode: 'build';
  projectId: string;
  activeVersion: number;
  pingDeadlineSec: number;
  deks: { version: number; key: Buffer }[];
  nameKey: Buffer;
  seal: SealSettings;
}

export interface UnsealFrame {
  mode: 'unseal';
  projectId: string;
  pingDeadlineSec: number;
  artifactKeys: { version: number; key: Buffer }[];
  bundleName: string;
}

/** `sbuild test` (M12 design 5.4): decrypt the source like a build, then export the reports. */
export interface TestFrame {
  mode: 'test';
  projectId: string;
  pingDeadlineSec: number;
  deks: { version: number; key: Buffer }[];
  nameKey: Buffer;
  test: { dir: string; reports: string[] };
  /** Who the exported reports belong to, from the CLI's process. Absent where the host has no uid (Windows). */
  owner?: { uid: number; gid: number };
}

export type Frame = BuildFrame | UnsealFrame | TestFrame;

/** The reports folder's name inside the output folder: `<UTC>-<8 hex>`, before `.partial` or `.reports`. */
export const REPORTS_NAME = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;

const KEY_BYTES = 32;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** Of the run Dockerfile, which the bundle carries. The CLI checks it by name before it sends the frame. */
export const MAX_DOCKERFILE_BYTES = 64 * 1024;
const MAX_KEY_VERSIONS = 1024;
const MAX_PING_DEADLINE_SEC = 3600;
const MAX_COMMAND_LINE = 1024;
const MAX_OWNER_ID = 2147483647;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})?$/;
// A file name inside its folder: no separator, no leading dot, at most 128 characters.
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const badFrame = () => new HelperError('BAD_FRAME');

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Exactly these keys, so a field the helper does not know cannot ride along unchecked. */
function hasKeys(v: unknown, keys: readonly string[]): v is Json {
  if (!isObject(v)) return false;
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

function isUint32(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
}

function isRelDir(v: unknown): v is string {
  if (v === '') return true;
  if (typeof v !== 'string') return false;
  try {
    return normalizeRelPath(v) === v;
  } catch {
    return false;
  }
}

/** A bundle file name: never a path, and never the `.partial` name a seal writes first. */
export function isBundleName(v: unknown): v is string {
  return typeof v === 'string' && FILE_NAME.test(v) && !v.endsWith('.partial');
}

function isVersionList(v: unknown): v is number[] {
  return Array.isArray(v) && v.length > 0 && v.length <= MAX_KEY_VERSIONS && v.every(isUint32) && new Set(v).size === v.length;
}

function isDistinct<T>(values: readonly T[]): boolean {
  return new Set(values).size === values.length;
}

export function isRunManifest(v: unknown): v is RunManifest {
  if (!hasKeys(v, ['dockerfile', 'command', 'ports', 'env', 'writable'])) return false;
  const { dockerfile, command, ports, env, writable } = v;
  return (
    typeof dockerfile === 'string' &&
    Buffer.byteLength(dockerfile, 'utf8') <= MAX_DOCKERFILE_BYTES &&
    Array.isArray(command) &&
    command.length > 0 &&
    command.length <= LIMITS.commandArgs &&
    command.every(isCommandArg) &&
    Array.isArray(ports) &&
    ports.length <= LIMITS.ports &&
    ports.every(isPort) &&
    isDistinct(ports) &&
    isObject(env) &&
    Object.keys(env).length <= LIMITS.env &&
    Object.entries(env).every(([k, value]) => isEnvKey(k) && isEnvValue(value)) &&
    Array.isArray(writable) &&
    writable.length <= LIMITS.mounts &&
    writable.every(isMountPath) &&
    isDistinct(writable)
  );
}

function isArtifact(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  try {
    validateGlob(v);
    return normalizeRelPath(v) === v;
  } catch {
    return false;
  }
}

function isSealSettings(v: unknown): v is SealSettings {
  if (!hasKeys(v, ['target', 'dir', 'artifacts', 'run', 'source', 'outputName'])) return false;
  const { target, dir, artifacts, run, source, outputName } = v;
  return (
    typeof target === 'string' &&
    TARGET_NAME.test(target) &&
    isRelDir(dir) &&
    Array.isArray(artifacts) &&
    artifacts.length > 0 &&
    artifacts.length <= LIMITS.artifacts &&
    artifacts.every(isArtifact) &&
    isRunManifest(run) &&
    hasKeys(source, ['commit', 'dirty']) &&
    typeof source.commit === 'string' &&
    COMMIT.test(source.commit) &&
    typeof source.dirty === 'boolean' &&
    isBundleName(outputName)
  );
}

function isTestSettings(v: unknown): v is TestFrame['test'] {
  if (!hasKeys(v, ['dir', 'reports'])) return false;
  const { dir, reports } = v;
  return isRelDir(dir) && Array.isArray(reports) && reports.length <= LIMITS.artifacts && reports.every(isArtifact);
}

function isOwnerId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_OWNER_ID;
}

function isPingDeadline(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_PING_DEADLINE_SEC;
}

/** Checks the JSON part against the number of keys that follow it. */
function checkJson(json: unknown, keyCount: number): Json {
  if (isObject(json) && json.mode === 'build') {
    const ok =
      hasKeys(json, ['mode', 'projectId', 'activeVersion', 'pingDeadlineSec', 'deks', 'seal']) &&
      typeof json.projectId === 'string' &&
      UUID.test(json.projectId) &&
      isPingDeadline(json.pingDeadlineSec) &&
      isVersionList(json.deks) &&
      json.deks.includes(json.activeVersion as number) &&
      keyCount === json.deks.length + 1 &&
      isSealSettings(json.seal);
    if (ok) return json;
  } else if (isObject(json) && json.mode === 'unseal') {
    const ok =
      hasKeys(json, ['mode', 'projectId', 'pingDeadlineSec', 'artifactKeys', 'bundleName']) &&
      typeof json.projectId === 'string' &&
      UUID.test(json.projectId) &&
      isPingDeadline(json.pingDeadlineSec) &&
      isVersionList(json.artifactKeys) &&
      keyCount === json.artifactKeys.length &&
      isBundleName(json.bundleName);
    if (ok) return json;
  } else if (isObject(json) && json.mode === 'test') {
    const withOwner = Object.hasOwn(json, 'owner');
    const ok =
      hasKeys(json, ['mode', 'projectId', 'pingDeadlineSec', 'deks', 'test', ...(withOwner ? ['owner'] : [])]) &&
      typeof json.projectId === 'string' &&
      UUID.test(json.projectId) &&
      isPingDeadline(json.pingDeadlineSec) &&
      isVersionList(json.deks) &&
      keyCount === json.deks.length + 1 &&
      isTestSettings(json.test) &&
      (!withOwner || (hasKeys(json.owner, ['uid', 'gid']) && isOwnerId(json.owner.uid) && isOwnerId(json.owner.gid)));
    if (ok) return json;
  }
  throw badFrame();
}

function toWire(f: Frame): { json: Json; keys: Buffer[] } {
  if (f.mode === 'build') {
    return {
      json: {
        mode: 'build',
        projectId: f.projectId,
        activeVersion: f.activeVersion,
        pingDeadlineSec: f.pingDeadlineSec,
        deks: f.deks.map((d) => d.version),
        seal: f.seal,
      },
      keys: [...f.deks.map((d) => d.key), f.nameKey],
    };
  }
  if (f.mode === 'test') {
    return {
      json: {
        mode: 'test',
        projectId: f.projectId,
        pingDeadlineSec: f.pingDeadlineSec,
        deks: f.deks.map((d) => d.version),
        test: f.test,
        ...(f.owner === undefined ? {} : { owner: f.owner }),
      },
      keys: [...f.deks.map((d) => d.key), f.nameKey],
    };
  }
  return {
    json: {
      mode: 'unseal',
      projectId: f.projectId,
      pingDeadlineSec: f.pingDeadlineSec,
      artifactKeys: f.artifactKeys.map((k) => k.version),
      bundleName: f.bundleName,
    },
    keys: f.artifactKeys.map((k) => k.key),
  };
}

/** The bytes the CLI writes to the helper's stdin. Holds the CLI to the rules the helper checks. */
export function encodeFrame(f: Frame): Buffer {
  const { json, keys } = toWire(f);
  checkJson(JSON.parse(JSON.stringify(json)), keys.length);
  if (!keys.every((k) => k.length === KEY_BYTES)) throw badFrame();
  const text = Buffer.from(JSON.stringify(json), 'utf8');
  const total = 4 + text.length + KEY_BYTES * keys.length;
  if (4 + total > MAX_FRAME_BYTES) throw badFrame();
  const out = Buffer.alloc(4 + total);
  out.writeUInt32BE(total, 0);
  out.writeUInt32BE(text.length, 4);
  text.copy(out, 8);
  keys.forEach((key, i) => key.copy(out, 8 + text.length + KEY_BYTES * i));
  return out;
}

/** Parses one whole frame. The keys are copies, so the caller can zero `data` right after. */
export function decodeFrame(data: Buffer): Frame {
  if (data.length < 8 || data.length > MAX_FRAME_BYTES || data.readUInt32BE(0) !== data.length - 4) throw badFrame();
  const jsonLength = data.readUInt32BE(4);
  const keyBytes = data.length - 8 - jsonLength;
  if (keyBytes < 0 || keyBytes % KEY_BYTES !== 0) throw badFrame();
  let parsed: unknown;
  try {
    parsed = JSON.parse(strictUtf8.decode(data.subarray(8, 8 + jsonLength)));
  } catch {
    throw badFrame();
  }
  const json = checkJson(parsed, keyBytes / KEY_BYTES);
  const keys: Buffer[] = [];
  for (let at = 8 + jsonLength; at < data.length; at += KEY_BYTES) keys.push(Buffer.from(data.subarray(at, at + KEY_BYTES)));
  if (json.mode === 'build') {
    const versions = json.deks as number[];
    return {
      mode: 'build',
      projectId: json.projectId as string,
      activeVersion: json.activeVersion as number,
      pingDeadlineSec: json.pingDeadlineSec as number,
      deks: versions.map((version, i) => ({ version, key: keys[i]! })),
      nameKey: keys[versions.length]!,
      seal: json.seal as SealSettings,
    };
  }
  if (json.mode === 'test') {
    const versions = json.deks as number[];
    const test = json.test as TestFrame['test'];
    const owner = json.owner as TestFrame['owner'];
    return {
      mode: 'test',
      projectId: json.projectId as string,
      pingDeadlineSec: json.pingDeadlineSec as number,
      deks: versions.map((version, i) => ({ version, key: keys[i]! })),
      nameKey: keys[versions.length]!,
      test: { dir: test.dir, reports: [...test.reports] },
      ...(owner === undefined ? {} : { owner: { uid: owner.uid, gid: owner.gid } }),
    };
  }
  const versions = json.artifactKeys as number[];
  return {
    mode: 'unseal',
    projectId: json.projectId as string,
    pingDeadlineSec: json.pingDeadlineSec as number,
    artifactKeys: versions.map((version, i) => ({ version, key: keys[i]! })),
    bundleName: json.bundleName as string,
  };
}

/** Zeroes every key the frame holds. */
export function zeroFrameKeys(f: Frame): void {
  if (f.mode === 'build' || f.mode === 'test') {
    for (const d of f.deks) d.key.fill(0);
    f.nameKey.fill(0);
  } else {
    for (const k of f.artifactKeys) k.key.fill(0);
  }
}

export type InputEvent = { kind: 'frame'; frame: Frame } | { kind: 'command'; line: string };

/**
 * Splits the helper's stdin into the frame and command lines. Every stdin chunk that carried frame
 * bytes is zeroed once the frame is decoded (or refused), so no key outlives the decode in it.
 */
export class InputReader {
  #frameDone = false;
  #pending: Buffer[] = [];
  #pendingLength = 0;
  #frameLength: number | undefined;
  #line = '';

  push(chunk: Buffer): InputEvent[] {
    const events: InputEvent[] = [];
    let rest = chunk;
    if (!this.#frameDone) {
      this.#pending.push(chunk);
      this.#pendingLength += chunk.length;
      if (this.#frameLength === undefined && this.#pendingLength >= 4) {
        const total = Buffer.concat(this.#pending, 4).readUInt32BE(0);
        if (total < 4 || 4 + total > MAX_FRAME_BYTES) {
          this.wipe();
          throw badFrame();
        }
        this.#frameLength = 4 + total;
      }
      if (this.#frameLength === undefined || this.#pendingLength < this.#frameLength) return events;
      const all = Buffer.concat(this.#pending, this.#pendingLength);
      try {
        rest = Buffer.from(all.subarray(this.#frameLength));
        events.push({ kind: 'frame', frame: decodeFrame(all.subarray(0, this.#frameLength)) });
      } finally {
        all.fill(0);
        this.wipe();
      }
      this.#frameDone = true;
    }
    try {
      // Commands are ASCII; latin1 keeps a line split across chunks intact.
      this.#line += rest.toString('latin1');
      for (let i = this.#line.indexOf('\n'); i >= 0; i = this.#line.indexOf('\n')) {
        let line = this.#line.slice(0, i);
        this.#line = this.#line.slice(i + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line !== '') events.push({ kind: 'command', line });
      }
      if (this.#line.length > MAX_COMMAND_LINE) throw new HelperError('BAD_COMMAND');
    } catch (err) {
      // A frame decoded in this call never reaches the caller, so its key copies are zeroed here.
      for (const event of events) if (event.kind === 'frame') zeroFrameKeys(event.frame);
      throw err;
    }
    return events;
  }

  /** Zeroes the stdin chunks of a frame still being received, for a helper that stops before it completes. */
  wipe(): void {
    for (const piece of this.#pending) piece.fill(0);
    this.#pending = [];
    this.#pendingLength = 0;
  }
}
