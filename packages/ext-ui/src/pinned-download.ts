import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// A third-party file this extension may not carry itself (C# VSIX download design): the host gets it from where it was
// published, on first use, and keeps it. The address is only where to ask; size and SHA-256 decide. Only bytes checked
// in this call are given out, never a path, so nobody can change them in between.

export type Pin = { version: string; size: number; sha256: string; url: string };

export type PinnedResult =
  | { ok: true; bytes: Buffer; from: 'cache' | 'download' }
  | { ok: false; why: PinnedFailure };

/** `mismatch`: something came, but not the pinned file (also a proxy's page). `ended`: `signal`, the session's end. */
export type PinnedFailure = 'network' | 'timeout' | 'mismatch' | 'ended';

const LIMITS = { totalMs: 10 * 60_000, idleMs: 60_000 };
const MAX_REDIRECTS = 5;
const REDIRECTS = [301, 302, 303, 307, 308];
/** A younger temporary file may be another window's, still being written. */
const TEMP_MAX_AGE_MS = 60 * 60_000;

class Failure extends Error {
  constructor(readonly why: PinnedFailure) {
    super(why);
  }
}

/** The pinned file from `dir` or from its address. Never throws: every failure is one of `PinnedFailure`. */
export async function pinnedFile(p: {
  name: string;
  pin: Pin;
  /** Kept as `<version>-<name>` here. A folder that cannot be written costs only the next download. */
  dir: string;
  signal: AbortSignal;
  /** The extension host's global `fetch`, which follows the editor's proxy settings (spike S1). */
  fetch: typeof fetch;
  onDownload(): void;
  /** `idleMs`: no answer and no byte for this long. */
  limits?: { totalMs: number; idleMs: number };
}): Promise<PinnedResult> {
  const kept = join(p.dir, `${p.pin.version}-${p.name}`);
  try {
    const cached = await readKept(kept, p.pin);
    if (cached !== undefined) return { ok: true, bytes: cached, from: 'cache' };
    if (p.signal.aborted) return { ok: false, why: 'ended' };
    try {
      p.onDownload();
    } catch {
      // Only a notice.
    }
    const bytes = await download(p.pin, p.fetch, p.signal, p.limits ?? LIMITS);
    await keep(p.dir, p.name, kept, bytes).catch(() => undefined);
    return { ok: true, bytes, from: 'download' };
  } catch (err) {
    return { ok: false, why: err instanceof Failure ? err.why : 'network' };
  }
}

const matches = (bytes: Buffer, pin: Pin) => bytes.length === pin.size && createHash('sha256').update(bytes).digest('hex') === pin.sha256;

const tempName = (kept: string) => `${kept}.${randomBytes(8).toString('hex')}.tmp`;

/** The file at `path` when it is the pinned one. The size first, so a large wrong one is not read. */
async function readPinned(path: string, pin: Pin): Promise<Buffer | undefined> {
  try {
    if ((await stat(path)).size !== pin.size) return undefined;
    const bytes = await readFile(path);
    return matches(bytes, pin) ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** The kept file when it is the pinned one; a wrong one is removed. */
async function readKept(path: string, pin: Pin): Promise<Buffer | undefined> {
  const bytes = await readPinned(path, pin);
  if (bytes !== undefined) return bytes;
  // Moved away first and looked at again: another window may have put a good file here meanwhile.
  const taken = tempName(path);
  try {
    await rename(path, taken);
  } catch {
    return undefined;
  }
  const good = await readPinned(taken, pin);
  if (good !== undefined) await rename(taken, path).catch(() => undefined);
  // Recursive: a folder of this name would keep every download from being kept.
  else await rm(taken, { recursive: true, force: true }).catch(() => undefined);
  return good;
}

async function download(pin: Pin, get: typeof fetch, signal: AbortSignal, limits: { totalMs: number; idleMs: number }): Promise<Buffer> {
  const stop = new AbortController();
  let why: PinnedFailure | undefined;
  const end = (reason: PinnedFailure) => {
    why ??= reason;
    stop.abort();
  };
  const ended = () => end('ended');
  signal.addEventListener('abort', ended, { once: true });
  const total = setTimeout(() => end('timeout'), limits.totalMs);
  // Every wait ends with `stop`, whether or not what is waited for listens to the signal.
  const stopped = new Promise<never>((_resolve, reject) => {
    stop.signal.addEventListener('abort', () => reject(new Failure(why ?? 'network')), { once: true });
  });
  stopped.catch(() => undefined);
  // It may have ended before the listener; after `stopped`, which only hears an abort still to come.
  if (signal.aborted) ended();
  const within = async <T>(work: Promise<T>): Promise<T> => {
    const idle = setTimeout(() => end('timeout'), limits.idleMs);
    try {
      return await Promise.race([work, stopped]);
    } finally {
      clearTimeout(idle);
    }
  };
  try {
    const res = await open(pin.url, (url) => within(get(url, { redirect: 'manual', signal: stop.signal })));
    // `fetch` unpacks a compressed answer; its Content-Length is not the file's.
    const length = res.headers.has('content-encoding') ? null : res.headers.get('content-length');
    if (length !== null && Number(length) !== pin.size) throw new Failure('mismatch');
    if (res.body === null) throw new Failure('mismatch');
    const reader = res.body.getReader();
    const bytes = Buffer.allocUnsafe(pin.size);
    let at = 0;
    for (;;) {
      const { done, value } = await within(reader.read());
      if (done) break;
      if (at + value.length > pin.size) throw new Failure('mismatch');
      bytes.set(value, at);
      at += value.length;
    }
    if (at !== pin.size || !matches(bytes, pin)) throw new Failure('mismatch');
    return bytes;
  } catch (err) {
    // The abort's own error may come first.
    throw why === undefined ? err : new Failure(why);
  } finally {
    clearTimeout(total);
    signal.removeEventListener('abort', ended);
    // Closes the connection of an answer that was not read to its end.
    stop.abort();
  }
}

/** The answer behind at most `MAX_REDIRECTS` redirects, each to an https address. */
async function open(first: string, get: (url: string) => Promise<Response>): Promise<Response> {
  let url = first;
  for (let redirects = 0; ; redirects++) {
    const res = await get(url);
    if (!REDIRECTS.includes(res.status)) {
      if (res.status !== 200) throw new Failure('network');
      return res;
    }
    const to = res.headers.get('location');
    void res.body?.cancel().catch(() => undefined);
    if (to === null || redirects === MAX_REDIRECTS) throw new Failure('network');
    const next = new URL(to, url);
    if (next.protocol !== 'https:') throw new Failure('network');
    url = next.href;
  }
}

/** Under a name of its own first, so another window never sees half a file. Then what earlier versions left goes. */
async function keep(dir: string, name: string, kept: string, bytes: Buffer): Promise<void> {
  await mkdir(dir, { recursive: true });
  const temp = tempName(kept);
  try {
    await writeFile(temp, bytes, { flag: 'wx' });
    await rename(temp, kept);
  } catch (err) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
  for (const entry of await readdir(dir)) {
    const path = join(dir, entry);
    if (path === kept) continue;
    const temporary = entry.includes(`-${name}.`) && entry.endsWith('.tmp');
    // Gone meanwhile: another window gave its file the final name.
    const age = temporary ? await stat(path).then((s) => Date.now() - s.mtimeMs, () => 0) : 0;
    if (temporary && age < TEMP_MAX_AGE_MS) continue;
    if (temporary || entry.endsWith(`-${name}`)) await rm(path, { force: true }).catch(() => undefined);
  }
}
