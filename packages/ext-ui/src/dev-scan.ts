// Dev build only: the secret search behind the harness `secretScan` step. Searches raw bytes of files,
// command output and git object contents for secret values and reports counts only.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export type NeedleCategory = 'canary' | 'token' | 'key' | 'importSource';
export interface Needle {
  category: NeedleCategory;
  bytes: Buffer;
}
export type Hits = Record<NeedleCategory, number>;

const zeroHits = (): Hits => ({ canary: 0, token: 0, key: 0, importSource: 0 });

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

export interface TargetResult {
  bytes: number;
  files?: number;
  unreadable?: number;
  exitCode?: number | null;
  error?: string;
  hits: Hits;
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

/** Every regular file under `root` (or `root` itself), raw bytes. Symbolic links are not followed. */
export async function scanPath(root: string, needles: readonly Needle[]): Promise<TargetResult> {
  const result: TargetResult = { bytes: 0, files: 0, unreadable: 0, hits: zeroHits() };
  const walk = async (p: string): Promise<void> => {
    let st;
    try {
      st = await lstat(p);
    } catch {
      result.unreadable! += 1;
      return;
    }
    if (st.isDirectory()) {
      let names: string[];
      try {
        names = await readdir(p);
      } catch {
        result.unreadable! += 1;
        return;
      }
      for (const name of names) await walk(join(p, name));
    } else if (st.isFile()) {
      try {
        const s = await scanFile(p, needles);
        result.files! += 1;
        result.bytes += s.bytes;
        addHits(result.hits, s.hits);
      } catch {
        result.unreadable! += 1;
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

/** stdout and stderr of a command, each searched as its own stream. */
export function scanCommand(argv: readonly string[], needles: readonly Needle[], opts: { cwd?: string; timeoutMs: number }): Promise<TargetResult> {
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
    const child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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

/** A git repository: every file under it raw, plus the decompressed contents of every object. */
export async function scanGit(repo: string, needles: readonly Needle[], timeoutMs: number): Promise<TargetResult> {
  const files = await scanPath(repo, needles);
  if (files.error !== undefined) return files;
  const objects = await scanCommand(['git', '-C', repo, 'cat-file', '--batch-all-objects', '--batch'], needles, { timeoutMs });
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
