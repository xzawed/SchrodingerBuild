import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { deriveArtifactKey, zeroize, type KeyLookup } from '@sbuild/crypto';
import { HelperError, type HelperErrorCode } from './errors.js';
import { InputReader, REPORTS_NAME, zeroFrameKeys, type BuildFrame, type Frame, type TestFrame, type UnsealFrame } from './frame.js';
import { collectReports, writeReports } from './reports.js';
import { sealTo } from './seal.js';
import { startFolder } from './start-folder.js';
import { isTmpfs } from './tmpfs.js';
import { decryptTree, type SourceRecord } from './tree.js';
import { unsealTo } from './unseal.js';

/** How long the helper waits for the key frame. After it, the frame's pingDeadlineSec applies. */
export const FRAME_DEADLINE_MS = 60_000;
/**
 * After an abort, how long the helper waits for a seal or an unseal to clean up (the partial file,
 * /app) before it exits anyway, so a hung write cannot hold the volume.
 */
export const CLEANUP_GRACE_MS = 5_000;
/** How long the helper's entry waits for stdout to drain before it exits anyway. */
export const HELPER_EXIT_FLUSH_MS = 2_000;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const EXPORT = /^export (strict|partial) (.*)$/;

export interface HelperIO {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  paths: { cipher: string; work: string; sealed: string; bundleDir: string; app: string; reports: string };
  /**
   * Test seams: the tree's file read, the wait for the frame, a wait before each report is written, and the
   * check for tmpfs. entry.ts passes none, so nothing a container is started with replaces one.
   */
  readFile?: (path: string) => Promise<Buffer>;
  frameDeadlineMs?: number;
  beforeReportWrite?: () => Promise<void>;
  isTmpfs?: (path: string) => Promise<boolean>;
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** `promise`, or the abort reason as soon as `signal` aborts. */
function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** Like `until`, but after an abort waits up to `graceMs` for `promise` to settle: it cleans up after itself. */
async function untilCleanedUp<T>(promise: Promise<T>, signal: AbortSignal, graceMs: number): Promise<T> {
  promise.catch(() => undefined);
  try {
    return await until(promise, signal);
  } catch (err) {
    if (signal.aborted) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        promise.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((r) => (timer = setTimeout(r, graceMs))),
      ]);
      clearTimeout(timer);
    }
    throw err;
  }
}

/**
 * The helper's whole life: read the key frame, decrypt or unseal, report one-line JSON events, and
 * exit. `abort`, the end of stdin, and a missed ping deadline stop it in every phase, because a
 * helper left running would hold the tmpfs volume and keep the plaintext alive (design 5.5).
 * Returns the exit code. Events carry counts, codes and the bundle name, never a path or a message; the
 * `ready` of an unseal also the run section and what the bundle says about its making.
 * In test mode the helper exits right after `exported`, so an `abort` after it removes nothing.
 */
export async function runHelper(io: HelperIO): Promise<number> {
  const controller = new AbortController();
  const { signal } = controller;
  const stop = (code: HelperErrorCode) => {
    if (!signal.aborted) controller.abort(new HelperError(code));
  };
  let deadline: NodeJS.Timeout | undefined;
  const arm = (ms: number) => {
    clearTimeout(deadline);
    deadline = setTimeout(() => stop('PING_TIMEOUT'), ms);
  };
  const emit = (event: Record<string, unknown>) => {
    try {
      io.stdout.write(`${JSON.stringify(event)}\n`);
    } catch {
      // The CLI is gone; the exit code still tells.
    }
  };
  const swallow = () => undefined;
  io.stdout.on('error', swallow);

  const frameArrived = deferred<Frame>();
  const sealAsked = deferred<string>();
  const releaseAsked = deferred<void>();
  const exportAsked = deferred<ExportAsk>();
  let frame: Frame | undefined;
  let phase: 'frame' | 'working' | 'ready' | 'sealing' | 'exporting' = 'frame';

  const onCommand = (line: string) => {
    if (line === 'ping') {
      if (frame !== undefined) arm(frame.pingDeadlineSec * 1000);
    } else if (line === 'abort') {
      stop('ABORTED');
    } else if (frame?.mode === 'build' && phase === 'ready' && line.startsWith('seal ') && IMAGE_ID.test(line.slice(5))) {
      phase = 'sealing';
      sealAsked.resolve(line.slice(5));
    } else if (frame?.mode === 'unseal' && phase === 'ready' && line === 'release') {
      releaseAsked.resolve();
    } else if (frame?.mode === 'test' && phase === 'ready' && isExport(line)) {
      phase = 'exporting';
      const [, mode, name] = EXPORT.exec(line)!;
      exportAsked.resolve({ mode: mode as ExportAsk['mode'], name: name! });
    } else {
      stop('BAD_COMMAND');
    }
  };
  const reader = new InputReader();
  const onData = (chunk: Buffer) => {
    if (signal.aborted) return;
    let events;
    try {
      events = reader.push(chunk);
    } catch (err) {
      stop(err instanceof HelperError ? err.code : 'BAD_FRAME');
      return;
    }
    for (const event of events) {
      if (event.kind === 'frame') {
        frame = event.frame;
        phase = 'working';
        arm(frame.pingDeadlineSec * 1000);
        frameArrived.resolve(frame);
      } else {
        onCommand(event.line);
      }
    }
  };
  const onEnd = () => stop('ABORTED');
  io.stdin.on('data', onData);
  io.stdin.on('end', onEnd);
  io.stdin.on('error', onEnd);
  arm(io.frameDeadlineMs ?? FRAME_DEADLINE_MS);

  const markReady = () => {
    phase = 'ready';
  };
  try {
    const f = await until(frameArrived.promise, signal);
    // Everything below is written to this folder in plaintext. The CLI mounts a tmpfs volume there; the helper
    // looks for itself before the first byte.
    const plain = f.mode === 'unseal' ? io.paths.app : io.paths.work;
    if (!(await until((io.isTmpfs ?? isTmpfs)(plain), signal))) throw new HelperError('NOT_TMPFS');
    if (f.mode === 'build') await build(f, io, signal, emit, markReady, sealAsked.promise);
    else if (f.mode === 'unseal') await unseal(f, io, signal, emit, markReady, releaseAsked.promise);
    else await runTest(f, io, signal, emit, markReady, exportAsked.promise);
    return 0;
  } catch (err) {
    const reason = signal.aborted ? signal.reason : err;
    const e = reason instanceof HelperError ? reason : new HelperError('INTERNAL');
    emit({ event: 'error', code: e.code, ...e.detail });
    return 1;
  } finally {
    clearTimeout(deadline);
    // Stops whatever still runs in the background, such as a tree walk that was raced against the signal.
    stop('ABORTED');
    if (frame !== undefined) zeroFrameKeys(frame);
    reader.wipe();
    io.stdin.removeListener('data', onData);
    io.stdin.removeListener('end', onEnd);
    io.stdin.removeListener('error', onEnd);
    io.stdout.removeListener('error', swallow);
  }
}

async function build(
  f: BuildFrame,
  io: HelperIO,
  signal: AbortSignal,
  emit: (event: Record<string, unknown>) => void,
  markReady: () => void,
  sealAsked: Promise<string>,
): Promise<void> {
  const deks = new Map(f.deks.map((d) => [d.version, d.key]));
  const getKey: KeyLookup = (projectId, version) => (projectId === f.projectId ? deks.get(version) : undefined);
  const srcRoot = join(io.paths.work, 'src');
  let artifactKey: Buffer | undefined;
  try {
    // Raced against the signal: a read that hangs must not keep the helper, and so the volume, alive.
    const walk = decryptTree({
      cipherRoot: io.paths.cipher,
      plainRoot: srcRoot,
      projectId: f.projectId,
      nameKey: f.nameKey,
      getKey,
      readFile: io.readFile,
      signal,
    });
    walk.catch(() => undefined);
    const tree = await until(walk, signal);
    artifactKey = deriveArtifactKey(deks.get(f.activeVersion)!);
    // Only the artifact key stays in memory while the build runs.
    for (const d of f.deks) zeroize(d.key);
    zeroize(f.nameKey);
    emit({ event: 'ready', files: tree.files, bytes: tree.bytes, skipped: tree.skipped });
    markReady();

    const buildImage = await until(sealAsked, signal);
    const root = await until(startFolder(io.paths.work, f.seal.dir), signal);
    // No folder, so not even the first pattern matches.
    if (root === undefined) throw new HelperError('NO_MATCH', { pattern: 0 });
    const sealing = sealTo({
      root,
      patterns: f.seal.artifacts,
      outDir: io.paths.sealed,
      outputName: f.seal.outputName,
      artifactKey,
      header: { projectId: f.projectId, dekVersion: f.activeVersion, bundleId: randomBytes(16) },
      manifest: {
        v: 1,
        target: f.seal.target,
        createdAt: new Date().toISOString(),
        source: { ...f.seal.source, buildImage },
        run: f.seal.run,
      },
      signal,
    });
    const sealed = await untilCleanedUp(sealing, signal, CLEANUP_GRACE_MS);
    emit({ event: 'sealed', file: f.seal.outputName, files: sealed.files, bytes: sealed.bytes });
  } finally {
    if (artifactKey !== undefined) zeroize(artifactKey);
  }
}

interface ExportAsk {
  mode: 'strict' | 'partial';
  name: string;
}

/** `export strict <name>` or `export partial <name>`, the name being `<UTC>-<8 hex>` and nothing else. */
function isExport(line: string): boolean {
  const m = EXPORT.exec(line);
  return m !== null && REPORTS_NAME.test(m[2]!);
}

/**
 * `sbuild test` (M12 design 5.4): decrypt like a build while recording the source's paths and
 * hashes, drop every key, then wait for `export` and write the reports the patterns pick. When
 * every pattern of a `partial` export is missing, no folder is made.
 */
async function runTest(
  f: TestFrame,
  io: HelperIO,
  signal: AbortSignal,
  emit: (event: Record<string, unknown>) => void,
  markReady: () => void,
  exportAsked: Promise<ExportAsk>,
): Promise<void> {
  const deks = new Map(f.deks.map((d) => [d.version, d.key]));
  const getKey: KeyLookup = (projectId, version) => (projectId === f.projectId ? deks.get(version) : undefined);
  const source: SourceRecord = { paths: new Set(), hashes: new Set() };
  const walk = decryptTree({
    cipherRoot: io.paths.cipher,
    plainRoot: join(io.paths.work, 'src'),
    projectId: f.projectId,
    nameKey: f.nameKey,
    getKey,
    readFile: io.readFile,
    signal,
    record: source,
  });
  walk.catch(() => undefined);
  const tree = await until(walk, signal);
  // A test holds no key at all once the source is out.
  for (const d of f.deks) zeroize(d.key);
  zeroize(f.nameKey);
  emit({ event: 'ready', files: tree.files, bytes: tree.bytes, skipped: tree.skipped });
  markReady();

  const asked = await until(exportAsked, signal);
  const exporting = (async () => {
    const { files, missing } = await collectReports({
      work: io.paths.work,
      dir: f.test.dir,
      patterns: f.test.reports,
      mode: asked.mode,
      source,
      signal,
    });
    if (files.length === 0) return { files: 0, bytes: 0, missing };
    const written = await writeReports({
      outDir: io.paths.reports,
      name: asked.name,
      files,
      owner: f.owner,
      signal,
      beforeFile: io.beforeReportWrite,
    });
    return { ...written, missing };
  })();
  const result = await untilCleanedUp(exporting, signal, CLEANUP_GRACE_MS);
  emit({ event: 'exported', files: result.files, bytes: result.bytes, missing: result.missing });
}

async function unseal(
  f: UnsealFrame,
  io: HelperIO,
  signal: AbortSignal,
  emit: (event: Record<string, unknown>) => void,
  markReady: () => void,
  releaseAsked: Promise<void>,
): Promise<void> {
  const keys = new Map(f.artifactKeys.map((k) => [k.version, k.key]));
  const unsealing = unsealTo({
    bundlePath: join(io.paths.bundleDir, f.bundleName),
    appRoot: io.paths.app,
    projectId: f.projectId,
    getArtifactKey: (projectId, version) => (projectId === f.projectId ? keys.get(version) : undefined),
    signal,
  });
  const result = await untilCleanedUp(unsealing, signal, CLEANUP_GRACE_MS);
  for (const k of f.artifactKeys) zeroize(k.key);
  const { createdAt, source, run } = result.manifest;
  // For the screen only (design 5.5). Not the target's name.
  const bundle = { createdAt, commit: source.commit, dirty: source.dirty, keyVersion: result.keyVersion };
  emit({ event: 'ready', files: result.files, bytes: result.bytes, run, bundle });
  markReady();
  // The helper holds the app volume until the app container has mounted it: the content of a tmpfs
  // volume is gone once no container mounts it (spike S1).
  await until(releaseAsked, signal);
}
