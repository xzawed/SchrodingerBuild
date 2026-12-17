import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { deriveArtifactKey, zeroize, type KeyLookup } from '@sbuild/crypto';
import { HelperError, type HelperErrorCode } from './errors.js';
import { InputReader, zeroFrameKeys, type BuildFrame, type Frame, type UnsealFrame } from './frame.js';
import { sealTo } from './seal.js';
import { decryptTree } from './tree.js';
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

export interface HelperIO {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  paths: { cipher: string; work: string; sealed: string; bundleDir: string; app: string };
  /** Test seams: the tree's file read, and the wait for the frame. */
  readFile?: (path: string) => Promise<Buffer>;
  frameDeadlineMs?: number;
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
 * Returns the exit code. Events carry counts, codes and the bundle name, never a path or a message.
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
  let frame: Frame | undefined;
  let phase: 'frame' | 'working' | 'ready' | 'sealing' = 'frame';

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
    if (f.mode === 'build') await build(f, io, signal, emit, markReady, sealAsked.promise);
    else if (f.mode === 'unseal') await unseal(f, io, signal, emit, markReady, releaseAsked.promise);
    // M12 Task 5 adds the test mode; until then its frame is one this helper does not take.
    else throw new HelperError('BAD_FRAME');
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
    const sealing = sealTo({
      root: f.seal.dir === '' ? srcRoot : join(srcRoot, ...f.seal.dir.split('/')),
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
  emit({ event: 'ready', files: result.files, bytes: result.bytes, run: result.manifest.run });
  markReady();
  // The helper holds the app volume until the app container has mounted it: the content of a tmpfs
  // volume is gone once no container mounts it (spike S1).
  await until(releaseAsked, signal);
}
