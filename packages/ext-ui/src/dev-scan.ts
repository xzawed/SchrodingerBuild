// Dev build only: the secret search behind the harness `secretScan` step. Searches raw bytes of files,
// command output and git object contents for secret values and reports counts. Requested hit locations
// are redacted relative paths: needle text becomes `<category>`, never an absolute path or the raw text.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { programPath } from '@sbuild/host-tools';
import { withoutGitPointers } from './host-git.js';

export type NeedleCategory =
  | 'canary'
  | 'canaryTerminal'
  | 'canaryTest'
  | 'canaryDebug'
  | 'token'
  | 'key'
  | 'importSource'
  | 'm4Canary'
  | 'm4CanaryName'
  | 'm9CanarySubject'
  | 'm9CanaryEmail'
  | 'm9CanaryRef'
  | 'm11CanaryMessage';
export interface Needle {
  category: NeedleCategory;
  bytes: Buffer;
}
export type Hits = Record<NeedleCategory, number>;

export const zeroHits = (): Hits => ({
  canary: 0,
  canaryTerminal: 0,
  canaryTest: 0,
  canaryDebug: 0,
  token: 0,
  key: 0,
  importSource: 0,
  m4Canary: 0,
  m4CanaryName: 0,
  m9CanarySubject: 0,
  m9CanaryEmail: 0,
  m9CanaryRef: 0,
  m11CanaryMessage: 0,
});

function textForms(text: string): Buffer[] {
  return [Buffer.from(text, 'utf8'), Buffer.from(text, 'utf16le')];
}

/** Raw bytes, plus base64 (no padding), base64url, lower and upper hex, each as UTF-8 and UTF-16LE. */
export function bytesNeedles(category: NeedleCategory, value: Buffer): Needle[] {
  const texts = [
    value.toString('base64').replace(/=+$/, ''),
    value.toString('base64url'),
    value.toString('hex'),
    value.toString('hex').toUpperCase(),
  ];
  return [value, ...texts.flatMap(textForms)].map((bytes) => ({ category, bytes: Buffer.from(bytes) }));
}

/** The string as UTF-8 and UTF-16LE. */
export function textNeedles(category: NeedleCategory, value: string): Needle[] {
  return textForms(value).map((bytes) => ({ category, bytes }));
}

/** `textNeedles`, plus the forms of the bytes a base64url token encodes. */
export function tokenNeedles(category: NeedleCategory, value: string): Needle[] {
  const out = textNeedles(category, value);
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length >= 16 && decoded.toString('base64url') === value) out.push(...bytesNeedles(category, decoded));
  decoded.fill(0);
  return out;
}

/** Drops duplicates and anything shorter than 16 bytes (too likely to match by chance). */
export function uniqueNeedles(needles: Needle[]): Needle[] {
  const seen = new Set<string>();
  const out: Needle[] = [];
  for (const n of needles) {
    // A hash, not the bytes: strings cannot be wiped.
    const id = createHash('sha256').update(n.bytes).digest('hex');
    if (n.bytes.length < 16 || seen.has(id)) {
      n.bytes.fill(0);
      continue;
    }
    seen.add(id);
    out.push(n);
  }
  return out;
}

export function wipeNeedles(needles: Needle[]): void {
  for (const n of needles) n.bytes.fill(0);
}

/** Counts needle occurrences across chunk boundaries; each occurrence is counted once. */
export class StreamScanner {
  private tail = Buffer.alloc(0);
  private readonly keep: number;
  readonly hits = zeroHits();
  bytes = 0;

  constructor(private readonly needles: readonly Needle[]) {
    this.keep = Math.max(0, ...needles.map((n) => n.bytes.length)) - 1;
  }

  push(chunk: Buffer): void {
    this.bytes += chunk.length;
    const data = this.tail.length === 0 ? chunk : Buffer.concat([this.tail, chunk]);
    const old = this.tail.length;
    for (const n of this.needles) {
      let at = data.indexOf(n.bytes);
      while (at !== -1) {
        // Occurrences that end inside the kept tail were counted with the previous chunk.
        if (at + n.bytes.length > old) this.hits[n.category] += 1;
        at = data.indexOf(n.bytes, at + 1);
      }
    }
    this.tail.fill(0);
    this.tail = this.keep > 0 ? Buffer.from(data.subarray(Math.max(0, data.length - this.keep))) : Buffer.alloc(0);
    if (data !== chunk) data.fill(0);
  }

  /** Zeroes the kept tail; call when the stream has ended. */
  wipe(): void {
    this.tail.fill(0);
    this.tail = Buffer.alloc(0);
  }
}

export interface NameNeedle {
  category: NeedleCategory;
  text: string;
}

/** `modifiedSinceMs` skips reading a file, not walking a folder. Locations are kept only when `maxLocations` is set. */
export interface ScanPathOptions {
  modifiedSinceMs?: number;
  skipExtensions?: readonly string[];
  maxFileBytes?: number;
  skipDirs?: readonly string[];
  names?: readonly NameNeedle[];
  maxLocations?: number;
}

/** `path` is relative to the scan root (`/` separators). Needle text is `<category>`; other unsafe characters are `?`. */
export interface HitLocation {
  path: string;
  hits: Hits;
  name: boolean;
}

export interface TargetResult {
  bytes: number;
  files?: number;
  unreadable?: number;
  /** Set only when mtime, extension, or size skipping is requested. Counts files that were not read. */
  skipped?: number;
  exitCode?: number | null;
  error?: string;
  hits: Hits;
  /** Present, possibly empty, whenever `maxLocations` was set. */
  locations?: HitLocation[];
  locationsTruncated?: boolean;
}

function addHits(into: Hits, from: Hits): void {
  for (const k of Object.keys(into) as NeedleCategory[]) into[k] += from[k];
}

async function scanFile(file: string, needles: readonly Needle[]): Promise<StreamScanner> {
  const scanner = new StreamScanner(needles);
  try {
    for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) scanner.push(chunk as Buffer);
  } finally {
    scanner.wipe();
  }
  return scanner;
}

const LOCATION_CHAR = /[A-Za-z0-9._ ()@+-]/;

export function hitTotal(hits: Hits): number {
  return Object.values(hits).reduce((n, v) => n + v, 0);
}

/**
 * What a `secretScan` verdict reads from one target. `maxFiles` caps the entries found there after mtime skipping:
 * the files read plus those that could not be read (a dump another process holds open is still a new file).
 */
export interface ScanOutcome {
  hits: Hits;
  error?: string;
  files?: number;
  unreadable?: number;
  maxFiles?: number;
}

/**
 * A step passes with no hits, no failed target and no capped target over its cap. A capped folder that does not exist
 * holds no files: M5-B2 e2e caps `%TEMP%\wsl-crashes` at 0 new files, since a crash dump there is container memory
 * whether or not a canary was in it, and WSL creates the folder only at its first dump.
 */
export function scanVerdict(targets: readonly ScanOutcome[]): { ok: boolean; totalHits: number; failedTargets: number; overFileTargets: number } {
  const totalHits = targets.reduce((n, t) => n + hitTotal(t.hits), 0);
  const failedTargets = targets.filter((t) => t.error !== undefined && !(t.maxFiles !== undefined && t.error === 'NotFound')).length;
  const overFileTargets = targets.filter((t) => t.maxFiles !== undefined && (t.files ?? 0) + (t.unreadable ?? 0) > t.maxFiles).length;
  return { ok: totalHits === 0 && failedTargets === 0 && overFileTargets === 0, totalHits, failedTargets, overFileTargets };
}

function relPosix(root: string, p: string): string {
  if (p === root) return '';
  return relative(root, p).split(sep).join('/');
}

/** `skipDirs` entries are `/`-separated and relative to the root. The folder itself is included. */
function isSkippedDir(rel: string, skipDirs: readonly string[] | undefined): boolean {
  if (rel === '' || skipDirs === undefined) return false;
  for (const dir of skipDirs) {
    if (rel === dir || rel.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function skipsFiles(opts: ScanPathOptions | undefined): boolean {
  return opts?.modifiedSinceMs !== undefined || opts?.skipExtensions !== undefined || opts?.maxFileBytes !== undefined;
}

function fileSkipped(name: string, size: number, mtimeMs: number, opts: ScanPathOptions): boolean {
  if (opts.modifiedSinceMs !== undefined && mtimeMs < opts.modifiedSinceMs) return true;
  if (opts.maxFileBytes !== undefined && size > opts.maxFileBytes) return true;
  if (opts.skipExtensions !== undefined) {
    const lower = name.toLowerCase();
    if (opts.skipExtensions.some((ext) => lower.endsWith(ext))) return true;
  }
  return false;
}

/** One hit per needle whose text is contained in the name, case-insensitively. An empty text matches nothing. */
function countNameHits(name: string, names: readonly NameNeedle[] | undefined, into: Hits): boolean {
  if (names === undefined) return false;
  const lower = name.toLowerCase();
  let matched = false;
  for (const n of names) {
    if (n.text.length > 0 && lower.includes(n.text.toLowerCase())) {
      into[n.category] += 1;
      matched = true;
    }
  }
  return matched;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Needle text is replaced before masking, via a sentinel, so the inserted `<category>` is not itself masked
 * and a later needle cannot match inside it.
 */
function redactRelPath(rel: string, names: readonly NameNeedle[] | undefined): string {
  const ordered = [...(names ?? [])].filter((n) => n.text.length > 0).sort((a, b) => b.text.length - a.text.length);
  const categories: string[] = [];
  let s = rel;
  for (const n of ordered) {
    const token = `\0${categories.length}\0`;
    categories.push(n.category);
    s = s.replace(new RegExp(escapeRegExp(n.text), 'gi'), token);
  }
  let out = '';
  for (let i = 0; i < s.length; ) {
    if (s.charCodeAt(i) === 0) {
      const end = s.indexOf('\0', i + 1);
      const category = end === -1 ? undefined : categories[Number(s.slice(i + 1, end))];
      out += category === undefined ? '?' : `<${category}>`;
      i = end === -1 ? i + 1 : end + 1;
      continue;
    }
    const ch = s[i] ?? '';
    out += ch === '/' || LOCATION_CHAR.test(ch) ? ch : '?';
    i += 1;
  }
  return out;
}

/** Every regular file under `root` (or `root` itself), raw bytes. Symbolic links are not followed. */
export async function scanPath(root: string, needles: readonly Needle[], opts?: ScanPathOptions): Promise<TargetResult> {
  const result: TargetResult = { bytes: 0, files: 0, unreadable: 0, hits: zeroHits() };
  if (skipsFiles(opts)) result.skipped = 0;
  if (opts?.maxLocations !== undefined) result.locations = [];
  const record = (rel: string, hits: Hits, name: boolean): void => {
    if (opts?.maxLocations === undefined || result.locations === undefined || hitTotal(hits) === 0) return;
    if (result.locations.length < opts.maxLocations) result.locations.push({ path: redactRelPath(rel, opts.names), hits: { ...hits }, name });
    else result.locationsTruncated = true;
  };
  const walk = async (p: string): Promise<void> => {
    const rel = relPosix(root, p);
    if (isSkippedDir(rel, opts?.skipDirs)) return;
    let st;
    try {
      st = await lstat(p);
    } catch {
      result.unreadable! += 1;
      return;
    }
    if (st.isDirectory()) {
      // The root's own name is the scan target, not a location under it.
      if (rel !== '') {
        const named = zeroHits();
        if (countNameHits(basename(p), opts?.names, named)) {
          addHits(result.hits, named);
          record(rel, named, true);
        }
      }
      let entries: string[];
      try {
        entries = await readdir(p);
      } catch {
        result.unreadable! += 1;
        return;
      }
      for (const name of entries) await walk(join(p, name));
    } else if (st.isFile()) {
      const named = zeroHits();
      const nameHit = countNameHits(basename(p), opts?.names, named);
      if (nameHit) addHits(result.hits, named);
      const loc = rel === '' ? basename(p) : rel;
      if (opts !== undefined && skipsFiles(opts) && fileSkipped(basename(p), st.size, st.mtimeMs, opts)) {
        result.skipped! += 1;
        if (nameHit) record(loc, named, true);
        return;
      }
      try {
        const s = await scanFile(p, needles);
        result.files! += 1;
        result.bytes += s.bytes;
        addHits(result.hits, s.hits);
        if (nameHit || hitTotal(s.hits) > 0) {
          const combined = zeroHits();
          addHits(combined, named);
          addHits(combined, s.hits);
          record(loc, combined, nameHit);
        }
      } catch {
        result.unreadable! += 1;
        if (nameHit) record(loc, named, true);
      }
    }
  };
  try {
    await lstat(root);
  } catch {
    return { ...result, error: 'NotFound' };
  }
  await walk(root);
  return result;
}

/** The program a harness command starts: git and docker by the path the product finds, anything else as written. */
export function hostProgram(name: string): string | undefined {
  return name === 'git' || name === 'docker' ? programPath(name) : name;
}

/** stdout and stderr of a command, each searched as its own stream. */
export function scanCommand(
  argv: readonly string[],
  needles: readonly Needle[],
  opts: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<TargetResult> {
  const file = hostProgram(argv[0] as string);
  if (file === undefined) return Promise.resolve({ bytes: 0, hits: zeroHits(), error: 'SpawnFailed' });
  return new Promise((resolve) => {
    const out = new StreamScanner(needles);
    const err = new StreamScanner(needles);
    let settled = false;
    const finish = (extra: Partial<TargetResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      out.wipe();
      err.wipe();
      const hits = zeroHits();
      addHits(hits, out.hits);
      addHits(hits, err.hits);
      resolve({ bytes: out.bytes + err.bytes, hits, ...extra });
    };
    const child = spawn(file, argv.slice(1), { cwd: opts.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(opts.env === undefined ? {} : { env: opts.env }) });
    const timer = setTimeout(() => {
      child.kill();
      finish({ error: 'Timeout' });
    }, opts.timeoutMs);
    child.stdout.on('data', (c: Buffer) => {
      if (!settled) out.push(c);
    });
    child.stderr.on('data', (c: Buffer) => {
      if (!settled) err.push(c);
    });
    child.on('error', () => finish({ error: 'SpawnFailed' }));
    child.on('close', (code) => finish(code === 0 ? { exitCode: code } : { exitCode: code, error: 'ExitCode' }));
  });
}

/**
 * A git repository: every file under it raw, plus the decompressed contents of every object. `names` are also looked
 * for in file and folder names: a host work tree holds encrypted names only, so a plaintext name there, even of an
 * empty untracked file, is a leak (Grok review of PR #127). git does not inherit a repository pointer (`GIT_DIR` …).
 */
export async function scanGit(repo: string, needles: readonly Needle[], timeoutMs: number, names?: readonly NameNeedle[]): Promise<TargetResult> {
  const files = await scanPath(repo, needles, names === undefined ? undefined : { names });
  if (files.error !== undefined) return files;
  const objects = await scanCommand(['git', '-C', repo, 'cat-file', '--batch-all-objects', '--batch'], needles, {
    timeoutMs,
    env: withoutGitPointers(process.env),
  });
  const hits = zeroHits();
  addHits(hits, files.hits);
  addHits(hits, objects.hits);
  return {
    bytes: files.bytes + objects.bytes,
    files: files.files,
    unreadable: files.unreadable,
    exitCode: objects.exitCode,
    error: objects.error,
    hits,
  };
}
