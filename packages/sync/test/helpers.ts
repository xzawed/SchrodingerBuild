import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { decryptFile, encryptFile, encryptPath } from '@sbuild/crypto';
import { SyncEngine, type SyncEngineOptions, type SyncIssue } from '../src/engine.js';
import { nodeFs, type SyncFs } from '../src/fs-util.js';
import { type RepoWrite, type RepoWriteResult, type RepoWriter, directRepoWriter } from '../src/repo-writer.js';
import { KeyRing } from '../src/keyring.js';

export const PROJECT_ID = '0f6a1c2e-1111-4222-8333-444455556666';
export const OTHER_PROJECT_ID = '9a8b7c6d-5555-4666-8777-888899990000';

const cleanups: Array<() => Promise<void>> = [];

export async function cleanupAll(): Promise<void> {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
}

export function makeKeys(): KeyRing {
  return new KeyRing(randomBytes(32), { version: 1, key: randomBytes(32) });
}

export async function tmpDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'sbuild-outside-'));
  cleanups.push(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

export async function tmpDrafts(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'sbuild-drafts-'));
  cleanups.push(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

export interface Pair {
  repo: string;
  ws: string;
}

export async function tmpPair(): Promise<Pair> {
  const root = await fsp.mkdtemp(join(tmpdir(), 'sbuild-sync-'));
  cleanups.push(() => fsp.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(root, 'repo');
  const ws = join(root, 'ws');
  await fsp.mkdir(join(repo, '.git'), { recursive: true });
  await fsp.writeFile(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await fsp.mkdir(ws);
  return { repo, ws };
}

export interface Triple extends Pair {
  ignored: string;
}

export async function tmpTriple(): Promise<Triple> {
  const pair = await tmpPair();
  const ignored = join(dirname(pair.repo), 'ignored');
  await fsp.mkdir(ignored);
  return { ...pair, ignored };
}

/** A fresh, empty workspace sharing the repo and vault folder of `t`. */
export async function tmpPairSharing(t: Triple): Promise<Triple> {
  const ws = join(dirname(t.repo), `ws-${randomBytes(4).toString('hex')}`);
  await fsp.mkdir(ws);
  return { repo: t.repo, ws, ignored: t.ignored };
}

export type Dek = number | { version: number; key: Buffer };

/** Writes ciphertext straight into the repo, as a `git pull` would. Returns the encrypted path. */
export async function putCipher(
  repo: string,
  keys: KeyRing,
  plainRel: string,
  content: string | Buffer,
  version?: Dek,
): Promise<string> {
  const dek =
    typeof version === 'object'
      ? version
      : { version: version ?? keys.active.version, key: keys.get(version ?? keys.active.version)! };
  const repoRel = encryptPath(keys.nameKey, plainRel);
  const data = encryptFile({
    key: dek.key,
    projectId: PROJECT_ID,
    dekVersion: dek.version,
    relPath: plainRel,
    plaintext: Buffer.from(content),
  });
  await fsp.mkdir(dirname(join(repo, repoRel)), { recursive: true });
  await fsp.writeFile(join(repo, repoRel), data);
  return repoRel;
}

export async function putPlain(dir: string, rel: string, content: string | Buffer): Promise<void> {
  await fsp.mkdir(dirname(join(dir, rel)), { recursive: true });
  await fsp.writeFile(join(dir, rel), content);
}

export function readText(path: string): Promise<string> {
  return fsp.readFile(path, 'utf8');
}

export async function decryptAt(
  repo: string,
  keys: KeyRing,
  plainRel: string,
): Promise<{ text: string; version: number }> {
  const data = await fsp.readFile(join(repo, encryptPath(keys.nameKey, plainRel)));
  const { plaintext, header } = decryptFile({
    data,
    relPath: plainRel,
    getKey: (projectId, v) => (projectId === PROJECT_ID ? keys.get(v) : undefined),
  });
  return { text: plaintext.toString('utf8'), version: header.dekVersion };
}

/** Relative paths of every file under `dir`, excluding any `.git` folder. */
export async function listTree(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(rel: string): Promise<void> {
    for (const entry of await fsp.readdir(join(dir, rel), { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(childRel);
      else out.push(childRel);
    }
  }
  await walk('');
  return out.sort();
}

const FS_METHODS = [
  'readFile',
  'writeFile',
  'rename',
  'link',
  'unlink',
  'mkdir',
  'rmdir',
  'readdir',
  'lstat',
  'open',
] as const;
export type FsMethod = (typeof FS_METHODS)[number];

export interface Fault {
  method: FsMethod;
  /** Tested against every string argument of the call. */
  match: (path: string) => boolean;
  times: number;
  /** Instead of throwing EBUSY, wait until `release()`. */
  hold?: boolean;
  /** Thrown instead of EBUSY. */
  error?: () => Error;
}

export function faultyFs(faults: Fault[] = []) {
  const calls: Array<{ method: FsMethod; paths: string[] }> = [];
  const remaining = faults.map((f) => f.times);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let notifyHeld!: () => void;
  const held = new Promise<void>((r) => (notifyHeld = r));
  const fs = {} as Record<FsMethod, (...args: unknown[]) => Promise<unknown>>;
  for (const method of FS_METHODS) {
    fs[method] = async (...args: unknown[]) => {
      const paths = args.filter((a): a is string => typeof a === 'string');
      calls.push({ method, paths });
      for (const [i, fault] of faults.entries()) {
        if (fault.method !== method || remaining[i] <= 0 || !paths.some(fault.match)) continue;
        remaining[i]--;
        if (fault.hold) {
          notifyHeld();
          await gate;
        } else {
          throw fault.error?.() ?? Object.assign(new Error(`EBUSY: resource busy (${method})`), { code: 'EBUSY' });
        }
      }
      return (nodeFs[method] as (...a: unknown[]) => Promise<unknown>)(...args);
    };
  }
  return { fs: fs as unknown as SyncFs, calls, held, release: () => release() };
}

/** nodeFs that records, for every `writeFile`, the folder written to and whether it asked for a flush. */
export function flushLogFs() {
  const writes: Array<{ dir: string; flush: boolean }> = [];
  const writeFile = async (path: string, data: Buffer, options?: { flag?: string; flush?: boolean }) => {
    writes.push({ dir: dirname(path), flush: options?.flush === true });
    return nodeFs.writeFile(path, data, options);
  };
  return { fs: { ...nodeFs, writeFile: writeFile as SyncFs['writeFile'] }, writes };
}

/**
 * nodeFs that runs one armed hook right after a call: the first call of `method` with a string argument `match`
 * accepts. For `open`, the hook runs once the returned handle is closed, so a header read completes on the old bytes.
 */
export function hookedFs() {
  let armed: { method: FsMethod; match: (path: string) => boolean; run: () => Promise<void> } | undefined;
  let fired = false;
  const take = (method: FsMethod, args: unknown[]) => {
    const hook = armed;
    if (hook === undefined || hook.method !== method) return undefined;
    if (!args.some((a) => typeof a === 'string' && hook.match(a))) return undefined;
    armed = undefined;
    fired = true;
    return hook.run;
  };
  const fs = {} as Record<FsMethod, (...args: unknown[]) => Promise<unknown>>;
  for (const method of FS_METHODS) {
    fs[method] = async (...args: unknown[]) => {
      const result = await (nodeFs[method] as (...a: unknown[]) => Promise<unknown>)(...args);
      const run = take(method, args);
      if (run === undefined) return result;
      if (method !== 'open') {
        await run();
        return result;
      }
      const handle = result as fsp.FileHandle;
      return {
        // readHead only reads and closes.
        read: (buffer: Buffer, offset: number, length: number, position: number) =>
          handle.read(buffer, offset, length, position),
        close: async () => {
          await handle.close();
          await run();
        },
      };
    };
  }
  return {
    fs: fs as unknown as SyncFs,
    after(method: FsMethod, match: (path: string) => boolean, run: () => Promise<void>): void {
      armed = { method, match, run };
      fired = false;
    },
    fired: () => fired,
  };
}

const erofs = (method: string) => Object.assign(new Error(`EROFS: read-only file system (${method})`), { code: 'EROFS' });

/** nodeFs whose changes under `repoRoot` fail with EROFS, as with the read-only `/repo` mount (M7). */
export function readOnlyRepoFs(repoRoot: string): SyncFs {
  const under = (p: unknown) => {
    if (typeof p !== 'string') return false;
    const rel = relative(repoRoot, p);
    return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel));
  };
  const deny = <K extends 'writeFile' | 'rename' | 'link' | 'unlink' | 'mkdir' | 'rmdir'>(method: K): SyncFs[K] =>
    (async (...args: unknown[]) => {
      if (args.slice(0, method === 'rename' || method === 'link' ? 2 : 1).some(under)) throw erofs(method);
      return (nodeFs[method] as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as SyncFs[K];
  return {
    ...nodeFs,
    writeFile: deny('writeFile'),
    rename: deny('rename'),
    link: deny('link'),
    unlink: deny('unlink'),
    mkdir: deny('mkdir'),
    rmdir: deny('rmdir'),
    open: (async (path: string, flags?: string | number, mode?: number) => {
      const writing = flags !== undefined && flags !== 'r' && flags !== 'rs';
      if (writing && under(path)) throw erofs('open');
      return nodeFs.open(path, flags, mode);
    }) as SyncFs['open'],
  };
}

/**
 * A repo writer for engine tests. By default it writes for real (`directRepoWriter` on nodeFs). `next(...)` sets the
 * results of the next writes, which are then not made (`'real'` makes that one write for real). `hold()` makes later
 * `apply` calls wait until `abort()`, which ends them, and every later call, with `no-session`.
 */
export class ScriptedWriter implements RepoWriter {
  readonly writes: RepoWrite[] = [];
  /** The writes of each `apply` call, in order. */
  readonly calls: RepoWrite[][] = [];
  aborts = 0;
  private readonly direct: RepoWriter;
  private readonly scripted: Array<RepoWriteResult | 'real'> = [];
  private readonly scriptedFor = new Map<string, Array<RepoWriteResult | 'real'>>();
  private holding = false;
  private aborted = false;
  private readonly waiting: Array<() => void> = [];
  private notifyHeld: (() => void) | undefined;
  /** Resolves once an `apply` waits on `hold()`. */
  held: Promise<void>;

  constructor(repoRoot: string) {
    this.direct = directRepoWriter(nodeFs, repoRoot);
    this.held = new Promise((resolve) => (this.notifyHeld = resolve));
  }

  next(...results: Array<RepoWriteResult | 'real'>): void {
    this.scripted.push(...results);
  }

  /** Results for the next writes to `repoRel`, before the ones from `next`. */
  nextFor(repoRel: string, ...results: Array<RepoWriteResult | 'real'>): void {
    this.scriptedFor.set(repoRel, [...(this.scriptedFor.get(repoRel) ?? []), ...results]);
  }

  hold(): void {
    this.holding = true;
  }

  /** Ends `hold()`: the waiting call goes on, and later calls do not wait. */
  release(): void {
    this.holding = false;
    for (const resolve of this.waiting.splice(0)) resolve();
  }

  async apply(writes: readonly RepoWrite[]): Promise<RepoWriteResult[]> {
    this.writes.push(...writes);
    this.calls.push([...writes]);
    if (this.holding && !this.aborted) {
      this.notifyHeld?.();
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    if (this.aborted) return writes.map(() => ({ kind: 'no-session' }));
    const results: RepoWriteResult[] = [];
    for (const w of writes) {
      const scripted = this.scriptedFor.get(w.repoRel)?.shift() ?? this.scripted.shift();
      results.push(scripted === undefined || scripted === 'real' ? (await this.direct.apply([w]))[0] : scripted);
    }
    return results;
  }

  removeTemps(): Promise<number> {
    return this.direct.removeTemps();
  }

  abort(): void {
    this.aborts++;
    this.aborted = true;
    for (const resolve of this.waiting.splice(0)) resolve();
  }
}

export function startEngine(
  pair: Pair,
  keys: KeyRing,
  overrides: Partial<SyncEngineOptions> = {},
): { engine: SyncEngine; issues: SyncIssue[] } {
  const issues: SyncIssue[] = [];
  const engine = new SyncEngine({
    repoRoot: pair.repo,
    workspaceRoot: pair.ws,
    projectId: PROJECT_ID,
    keys,
    onIssue: (issue) => issues.push(issue),
    ...overrides,
  });
  cleanups.push(() => engine.dispose());
  return { engine, issues };
}

/** Lets the engine run while vitest fake timers drive its retry delays. */
export async function settle(engine: SyncEngine, advance: (ms: number) => Promise<unknown>): Promise<void> {
  let done = false;
  const idle = engine.idle().then(() => {
    done = true;
  });
  while (!done) {
    await advance(200);
    await new Promise((r) => setImmediate(r));
  }
  await idle;
}
