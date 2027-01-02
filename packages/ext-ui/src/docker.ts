import { execFile, spawn } from 'node:child_process';
import { ALIVE_FILE, isImageRef, type BuiltinDevImage, type DevCacheName } from '@sbuild/ext-protocol';
import { endTree, programPath, runQuiet, type QuietOptions } from '@sbuild/host-tools';
import { envImageTag } from '@sbuild/targets';
import { isMountPath } from '@sbuild/targets/rules';
import {
  DEV_IMAGE_LABEL,
  FIXED_EXEC_ENV,
  devCacheVolume,
  devCacheVolumeAfterCreate,
  devImageBuildArgs,
  devCacheVolumeVerdict,
  imageBuildFailureLog,
  imageBuildSteps,
  isArchitecture,
  isImageId,
  parseImageFacts,
  parseLabels,
  type DevImage,
  type ImageFacts,
} from './container.js';
import { parseLiveness, type Liveness } from './leftover.js';
import {
  OVERLAY_BUILD_TIMEOUT_MS,
  PROBE_TIMEOUT_MS,
  TARGET_ENV_BUILD_TIMEOUT_MS,
  overlayBuildArgs,
  overlayPinTag,
  parseProbe,
  probeRunArgs,
  targetEnvBuildArgs,
  type ProbeResult,
} from './target-image.js';

// Every call is `execFile` (`runQuiet` in `dockerQuiet`, `spawn` in `dockerWatched`) of the docker that `programPath`
// finds in PATH, with an argument array, never a shell string. The only shell is `/bin/sh -c` inside the container, with
// a fixed script and the data on stdin. Every `docker exec` carries FIXED_EXEC_ENV (M13 design 5.6).

export interface DockerResult {
  /** Exit code; -1 when docker could not be started or was killed. */
  code: number;
  stdout: string;
  stderr: string;
}

export interface DockerOptions {
  input?: Buffer | string;
  timeoutMs?: number;
}

const MAX_BUFFER = 64 * 1024 * 1024;
const QUICK_TIMEOUT_MS = 30_000;

export function docker(args: string[], opts: DockerOptions = {}): Promise<DockerResult> {
  const file = programPath('docker');
  if (file === undefined) return Promise.resolve({ code: -1, stdout: '', stderr: '' });
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { encoding: 'utf8', maxBuffer: MAX_BUFFER, windowsHide: true, timeout: opts.timeoutMs ?? 0 },
      (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : -1;
        resolve({ code, stdout, stderr });
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input);
  });
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

function checkName(name: string): string {
  if (!NAME.test(name)) throw new TypeError('invalid container name');
  return name;
}

function checkImageRef(ref: string): string {
  if (!isImageRef(ref)) throw new TypeError('invalid image reference');
  return ref;
}

export async function dockerAvailable(): Promise<boolean> {
  const r = await docker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: QUICK_TIMEOUT_MS });
  return r.code === 0 && r.stdout.trim() !== '';
}

export async function imageExists(tag: string): Promise<boolean> {
  return (await docker(['image', 'inspect', '--format', '{{.Id}}', tag], { timeoutMs: QUICK_TIMEOUT_MS })).code === 0;
}

export async function isDevImage(tag: string): Promise<boolean> {
  const r = await docker(['image', 'inspect', '--format', `{{index .Config.Labels "${DEV_IMAGE_LABEL}"}}`, tag], {
    timeoutMs: QUICK_TIMEOUT_MS,
  });
  return r.code === 0 && r.stdout.trim() === '1';
}

/** Undefined when docker failed or the output is malformed. */
export async function imageFacts(ref: string): Promise<ImageFacts | undefined> {
  const r = await docker(['image', 'inspect', '--format', '{{json .}}', checkImageRef(ref)], { timeoutMs: QUICK_TIMEOUT_MS });
  return r.code === 0 ? parseImageFacts(r.stdout.trim()) : undefined;
}

/** The container's `io.sbuild.lang` label (inherited from its image). */
export async function containerLang(name: string): Promise<DevImage | undefined> {
  const r = await docker(['container', 'inspect', '--format', '{{json .Config}}', checkName(name)], { timeoutMs: QUICK_TIMEOUT_MS });
  if (r.code !== 0) return undefined;
  try {
    const config: unknown = JSON.parse(r.stdout.trim());
    if (config === null || typeof config !== 'object' || Array.isArray(config)) return undefined;
    return parseLabels(config as Record<string, unknown>)?.lang;
  } catch {
    return undefined;
  }
}

/** The container's mounts as `docker container inspect` writes them (`mountVerdict`); undefined when docker failed. */
export async function containerMounts(name: string): Promise<string | undefined> {
  const r = await docker(['container', 'inspect', '--format', '{{json .Mounts}}', checkName(name)], { timeoutMs: QUICK_TIMEOUT_MS });
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/** The output names the image, so it is dropped; only success counts. `signal` ends the pull. */
export async function pullImage(ref: string, signal: AbortSignal): Promise<'ok' | 'failed' | 'canceled'> {
  const code = await dockerQuiet(['pull', '--quiet', checkImageRef(ref)], { timeoutMs: 600_000, signal });
  if (signal.aborted) return 'canceled';
  return code === 0 ? 'ok' : 'failed';
}

/** The end of a build's error output, which holds the summary of its failure (`imageBuildFailureLog`). */
const MAX_BUILD_STDERR = 1024 * 1024;

/**
 * A docker run without a time limit whose output is read while it runs. `signal` ends docker together with what it
 * started, as in `dockerQuiet`: `execFile` gives its child no process group of its own, and docker's end alone leaves
 * the buildx plugin and with it the build (M13 E12 measurement). The code is -1 then, and when docker could not start.
 */
function dockerWatched(args: string[], opts: { onOutput: (text: string) => void; signal: AbortSignal }): Promise<{ code: number; stderr: string }> {
  const file = programPath('docker');
  if (file === undefined || opts.signal.aborted) return Promise.resolve({ code: -1, stderr: '' });
  return new Promise((resolve) => {
    let stderr = '';
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    const done = (code: number) => {
      opts.signal.removeEventListener('abort', stop);
      resolve({ code, stderr });
    };
    const stop = () => {
      endTree(child);
      if (child.exitCode !== null || child.signalCode !== null) done(-1);
    };
    for (const output of [child.stdout, child.stderr]) {
      output.setEncoding('utf8');
      output.on('data', opts.onOutput);
    }
    child.stderr.on('data', (text: string) => {
      stderr = (stderr + text).slice(-MAX_BUILD_STDERR);
    });
    child.on('error', () => done(-1));
    child.on('close', (code) => done(code ?? -1));
    // After a cancel docker's own end is enough: something it started may still hold its output open.
    child.on('exit', () => {
      if (opts.signal.aborted) done(-1);
    });
    opts.signal.addEventListener('abort', stop, { once: true });
  });
}

/**
 * `docker build [proxy build args] -t <tag> -f <imagesDir>/dev-<lang>/Dockerfile <imagesDir>`. Docker's output stays
 * here: the caller gets the steps' numbers as they start and, for a failure, one line to log. A first build can take
 * long on a slow line, so only `signal`, the user's cancel, ends it.
 */
export async function buildDevImage(
  tag: string,
  imagesDir: string,
  lang: DevImage,
  onStep: (step: string) => void,
  signal: AbortSignal,
  proxy?: string,
): Promise<{ ok: true } | { ok: false; log: string } | { ok: false; canceled: true }> {
  const r = await dockerWatched(devImageBuildArgs(tag, imagesDir, lang, proxy), { onOutput: imageBuildSteps(onStep), signal });
  if (signal.aborted) return { ok: false, canceled: true };
  return r.code === 0 ? { ok: true } : { ok: false, log: imageBuildFailureLog(r) };
}

/** The volume's labels; undefined when it does not exist, 'failed' when docker or its output failed. */
async function volumeLabels(volume: string): Promise<Record<string, string> | undefined | 'failed'> {
  const inspect = await docker(['volume', 'inspect', '--format', '{{json .Labels}}', volume], { timeoutMs: QUICK_TIMEOUT_MS });
  if (inspect.code !== 0) return /no such volume/i.test(inspect.stderr) ? undefined : 'failed';
  try {
    const parsed: unknown = JSON.parse(inspect.stdout.trim() || 'null');
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return 'failed';
  }
}

/**
 * A dependency cache volume (M3-B design 5.6) with the sbuild labels. A volume of that name made by anything else is
 * never mounted: it could hold anything.
 */
export async function ensureDevCacheVolume(projectId: string, name: DevCacheName): Promise<'ok' | 'foreign' | 'failed'> {
  const volume = devCacheVolume(projectId, name);
  const labels = await volumeLabels(volume);
  if (labels === 'failed') return 'failed';
  const verdict = devCacheVolumeVerdict(labels, projectId);
  if (verdict !== 'create') return verdict;
  const created = await docker(
    ['volume', 'create', '--label', 'io.sbuild=1', '--label', `io.sbuild.project=${projectId}`, '--label', 'io.sbuild.kind=devcache', volume],
    { timeoutMs: QUICK_TIMEOUT_MS },
  );
  if (created.code !== 0) return 'failed';
  const after = await volumeLabels(volume);
  return after === 'failed' ? 'failed' : devCacheVolumeAfterCreate(after, projectId);
}

/** The architecture of a running container's image (`amd64`, `arm64`, …); undefined when docker cannot tell. */
export async function imageArchitecture(container: string): Promise<string | undefined> {
  const image = await docker(['inspect', '--format', '{{.Image}}', checkName(container)], { timeoutMs: QUICK_TIMEOUT_MS });
  const id = image.stdout.trim();
  return image.code === 0 && isImageId(id) ? (await imagePlatform(id))?.arch : undefined;
}

/**
 * The ID and the architecture of an image (a tag or an ID), from one answer of docker, so both are of the same image
 * (M15 design 5.1). Undefined when docker failed or either is malformed: the caller does not guess.
 */
export async function imagePlatform(ref: string): Promise<{ id: string; arch: string } | undefined> {
  const r = await docker(['image', 'inspect', '--format', '{{.Id}} {{.Architecture}}', isImageId(ref) ? ref : checkImageRef(ref)], { timeoutMs: QUICK_TIMEOUT_MS });
  const [id, arch, ...rest] = r.stdout.trim().split(' ');
  return r.code === 0 && rest.length === 0 && isImageId(id) && isArchitecture(arch) ? { id, arch } : undefined;
}

/** True when no container (running or not) has exactly this name; undefined when docker itself failed. */
export async function containerGone(name: string, timeoutMs: number): Promise<boolean | undefined> {
  const r = await docker(['ps', '-a', '-q', '--filter', `name=^/${checkName(name)}$`], { timeoutMs });
  if (r.code !== 0) return undefined;
  return r.stdout.trim() === '';
}

/**
 * Removes every container (running or not) left behind by this clone. The result is how many there were, and whether
 * none is left afterwards (false also when docker failed): the host clone check trusts a fresh baseline only when no
 * container of this clone was there to write into it (M3-B design 5.12).
 */
export async function removeCloneContainers(cloneId: string): Promise<{ removed: number; gone: boolean }> {
  const list = () => docker(['ps', '-aq', '--filter', `label=io.sbuild.clone=${cloneId}`], { timeoutMs: QUICK_TIMEOUT_MS });
  const r = await list();
  if (r.code !== 0) return { removed: 0, gone: false };
  const ids = r.stdout.split(/\s+/).filter(Boolean);
  if (ids.length === 0) return { removed: 0, gone: true };
  await docker(['rm', '-f', ...ids], { timeoutMs: QUICK_TIMEOUT_MS });
  const after = await list();
  return { removed: ids.length, gone: after.code === 0 && after.stdout.trim() === '' };
}

/** Containers (running or not) of this clone; undefined when docker failed. */
export async function cloneContainerCount(cloneId: string): Promise<number | undefined> {
  const r = await docker(['ps', '-aq', '--filter', `label=io.sbuild.clone=${cloneId}`], { timeoutMs: QUICK_TIMEOUT_MS });
  return r.code === 0 ? r.stdout.split(/\s+/).filter(Boolean).length : undefined;
}

/** Running sbuild container with exactly this name; undefined when docker itself failed. */
export async function containerRunning(name: string): Promise<boolean | undefined> {
  const r = await docker(
    ['ps', '-q', '--filter', `name=^/${checkName(name)}$`, '--filter', 'label=io.sbuild=1', '--filter', 'status=running'],
    { timeoutMs: QUICK_TIMEOUT_MS },
  );
  if (r.code !== 0) return undefined;
  return r.stdout.trim() !== '';
}

const LIVENESS_TIMEOUT_MS = 10_000;
// Both values come from the container's clock; `script` is a fixed string. Exported for images/test-images.mjs.
export const LIVENESS_SCRIPT = `date +%s; stat -c %Y ${ALIVE_FILE} 2>/dev/null || echo -`;

/** `docker exec` of the liveness script, with the fixed environment. */
export function livenessExecArgs(name: string): string[] {
  return ['exec', ...FIXED_EXEC_ENV, checkName(name), '/bin/sh', '-c', LIVENESS_SCRIPT];
}

/** `docker exec -i` of a fixed `/bin/sh -c` script, with the fixed environment. */
export function execScriptArgs(name: string, script: string): string[] {
  return ['exec', '-i', ...FIXED_EXEC_ENV, checkName(name), '/bin/sh', '-c', script];
}

/** `docker exec` of an argument list, with the fixed environment. */
export function execArgsArgs(name: string, args: readonly string[]): string[] {
  return ['exec', ...FIXED_EXEC_ENV, checkName(name), ...args];
}

/** How long ago the alive file moved and the container started; undefined when docker cannot say. */
export async function containerLiveness(name: string): Promise<Liveness | undefined> {
  const [exec, inspect] = await Promise.all([
    docker(livenessExecArgs(name), { timeoutMs: LIVENESS_TIMEOUT_MS }),
    docker(['inspect', '-f', '{{.State.StartedAt}}', checkName(name)], { timeoutMs: LIVENESS_TIMEOUT_MS }),
  ]);
  if (exec.code !== 0 || inspect.code !== 0) return undefined;
  return parseLiveness(exec.stdout, inspect.stdout);
}

export function runContainer(args: string[]): Promise<DockerResult> {
  return docker(args, { timeoutMs: 120_000 });
}

/**
 * Removes the container that a failed `docker run` may have left, found by the label of that one start (`runArgs`). Its
 * name may belong to another window that started the same clone meanwhile.
 */
export async function removeFailedStart(startId: string): Promise<'none' | 'removed' | 'failed'> {
  const list = await docker(['ps', '-aq', '--filter', `label=io.sbuild.start=${startId}`], { timeoutMs: QUICK_TIMEOUT_MS });
  if (list.code !== 0) return 'failed';
  const ids = list.stdout.split(/\s+/).filter(Boolean);
  if (ids.length === 0) return 'none';
  return (await docker(['rm', '-f', ...ids], { timeoutMs: QUICK_TIMEOUT_MS })).code === 0 ? 'removed' : 'failed';
}

export async function removeContainer(name: string, timeoutMs = QUICK_TIMEOUT_MS): Promise<boolean> {
  return (await docker(['rm', '-f', checkName(name)], { timeoutMs })).code === 0;
}

/** `docker exec -i <name> /bin/sh -c <script>` with `input` on stdin. `script` must be a fixed string. */
export function execScript(name: string, script: string, input?: Buffer | string, timeoutMs = 60_000): Promise<DockerResult> {
  return docker(execScriptArgs(name, script), { input, timeoutMs });
}

export function execArgs(name: string, args: string[], timeoutMs = 300_000): Promise<DockerResult> {
  return docker(execArgsArgs(name, args), { timeoutMs });
}

const LOG_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z$/;

/** `docker logs` with a time on each line, from `since` on (a time docker gave before; its own line comes again). */
export function containerLogsArgs(name: string, since?: string): string[] {
  if (since !== undefined && !LOG_TIME.test(since)) throw new TypeError('invalid log time');
  return ['logs', '-t', ...(since === undefined ? [] : ['--since', since]), checkName(name)];
}

/** What the watch (PID 1) wrote (`watchStatus`). Past 64 MiB docker is stopped and the code is not 0. */
export function containerLogs(name: string, since?: string): Promise<DockerResult> {
  return docker(containerLogsArgs(name, since), { timeoutMs: QUICK_TIMEOUT_MS });
}

// ---- the editor container of a target (M13 design 5.4–5.6) ------------------------------------------------------

/**
 * A docker run whose output nobody reads (design 5.4, A1): a build's output can hold the user's Dockerfile and image.
 * The exit code; -1 when docker could not start, ran past `timeoutMs` or was stopped through `signal`.
 */
export function dockerQuiet(args: string[], opts: QuietOptions): Promise<number> {
  const file = programPath('docker');
  return file === undefined ? Promise.resolve(-1) : runQuiet(file, args, opts);
}

/** The image's ID, or undefined when it is not there (or docker failed). */
export async function imageId(ref: string): Promise<string | undefined> {
  const r = await docker(['image', 'inspect', '--format', '{{.Id}}', ref], { timeoutMs: QUICK_TIMEOUT_MS });
  const id = r.stdout.trim();
  return r.code === 0 && isImageId(id) ? id : undefined;
}

export type TargetBuild<T> = ({ kind: 'ok' } & T) | { kind: 'failed' } | { kind: 'canceled' };

/**
 * The target's env image under the CLI's tag (design 5.4, A3): an existing tag is used as it is, as the CLI does.
 * Otherwise `docker build -` with the Dockerfile on stdin, no context, and its output dropped. A canceled start gets
 * `canceled` even when the tag is there.
 */
export async function buildTargetEnvImage(p: {
  projectId: string;
  dockerfile: string;
  proxy?: string;
  signal: AbortSignal;
}): Promise<TargetBuild<{ id: string; built: boolean }>> {
  const tag = envImageTag(p.projectId, p.dockerfile);
  const args = targetEnvBuildArgs(tag, p.projectId, p.proxy);
  if (p.signal.aborted) return { kind: 'canceled' };
  const existing = await imageId(tag);
  if (p.signal.aborted) return { kind: 'canceled' };
  if (existing !== undefined) return { kind: 'ok', id: existing, built: false };
  const code = await dockerQuiet(args, { input: p.dockerfile, timeoutMs: TARGET_ENV_BUILD_TIMEOUT_MS, signal: p.signal });
  if (p.signal.aborted) return { kind: 'canceled' };
  if (code !== 0) return { kind: 'failed' };
  const id = await imageId(tag);
  if (p.signal.aborted) return { kind: 'canceled' };
  return id === undefined ? { kind: 'failed' } : { kind: 'ok', id, built: true };
}

/** The layers of each image, in order; undefined when docker or its output failed. A layerless image has none. */
async function layersOf(refs: readonly string[]): Promise<string[][] | undefined> {
  const r = await docker(['image', 'inspect', '--format', '{{json .RootFS.Layers}}', ...refs], { timeoutMs: QUICK_TIMEOUT_MS });
  if (r.code !== 0) return undefined;
  const lines = r.stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  if (lines.length !== refs.length) return undefined;
  try {
    // docker prints `null`, not [], for an image with no layers (FROM scratch).
    const out = lines.map((l) => JSON.parse(l) as unknown).map((layers) => (layers === null ? [] : layers));
    return out.every((layers) => Array.isArray(layers) && layers.every((x) => typeof x === 'string' && /^sha256:[0-9a-f]{64}$/.test(x)))
      ? (out as string[][])
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The overlay stands on the checked env image (design 5.5, [M13 스파이크]): its layers start with all of the env
 * image's, and it adds its own. Checked after a build, while the pin still holds the env image, and on an overlay
 * tag that already exists.
 */
export async function overlayOnEnv(p: { envId: string; overlay: string }): Promise<boolean> {
  if (!isImageId(p.envId)) throw new TypeError('invalid image');
  const layers = await layersOf([p.envId, p.overlay]);
  if (layers === undefined) return false;
  const [env, overlay] = layers as [string[], string[]];
  return overlay.length > env.length && env.every((layer, i) => overlay[i] === layer);
}

/**
 * The overlay on the checked env image: a fresh pin names that image for the build only, and is removed whatever
 * happens (`image rm` without `-f`, so only the name goes unless it was the image's last). An overlay that is not on
 * the checked layers is removed too, so no later start uses it.
 */
export async function buildOverlayImage(p: {
  tag: string;
  projectId: string;
  envId: string;
  lang: BuiltinDevImage;
  imagesDir: string;
  proxy?: string;
  signal: AbortSignal;
}): Promise<TargetBuild<{ id: string }>> {
  if (!isImageId(p.envId)) throw new TypeError('invalid image');
  const pin = overlayPinTag(p.projectId);
  const args = overlayBuildArgs({ tag: p.tag, projectId: p.projectId, pin, lang: p.lang, imagesDir: p.imagesDir, proxy: p.proxy });
  if (p.signal.aborted) return { kind: 'canceled' };
  if ((await docker(['tag', p.envId, pin], { timeoutMs: QUICK_TIMEOUT_MS })).code !== 0) return { kind: 'failed' };
  try {
    // A cancel during the tag (docker() takes no signal) must not still start the build (Grok review).
    if (p.signal.aborted) return { kind: 'canceled' };
    const code = await dockerQuiet(args, { timeoutMs: OVERLAY_BUILD_TIMEOUT_MS, signal: p.signal });
    if (p.signal.aborted) return { kind: 'canceled' };
    if (code !== 0) return { kind: 'failed' };
    if (!(await overlayOnEnv({ envId: p.envId, overlay: p.tag }))) {
      await docker(['image', 'rm', p.tag], { timeoutMs: QUICK_TIMEOUT_MS });
      return { kind: 'failed' };
    }
    const id = await imageId(p.tag);
    return id === undefined ? { kind: 'failed' } : { kind: 'ok', id };
  } finally {
    await docker(['image', 'rm', pin], { timeoutMs: QUICK_TIMEOUT_MS });
  }
}

/**
 * The probe (design 5.6) on the overlay image: the paths go on its stdin. A probe past its limit is removed by name and
 * fails. The limit is this function's own timer, not docker's exit: killing the client by its time limit leaves the
 * container running (`--rm` acts only when it exits), and on a POSIX host the client passes SIGTERM on to the
 * container, whose PID 1 shell ignores it, so the client may not exit at all (Grok review). Removing the container
 * ends the client; docker's own limit is only a backstop.
 */
export async function runProbe(p: {
  name: string;
  image: string;
  projectId: string;
  seccompProfile: string;
  paths: readonly string[];
}): Promise<ProbeResult> {
  if (!p.paths.every(isMountPath)) throw new TypeError('invalid path');
  const args = probeRunArgs(p);
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    void docker(['rm', '-f', p.name], { timeoutMs: QUICK_TIMEOUT_MS });
  }, PROBE_TIMEOUT_MS);
  let r: DockerResult;
  try {
    r = await docker(args, { input: p.paths.map((path) => `${path}\n`).join(''), timeoutMs: PROBE_TIMEOUT_MS + QUICK_TIMEOUT_MS });
  } finally {
    clearTimeout(timer);
  }
  if (late || r.code === -1) {
    await docker(['rm', '-f', p.name], { timeoutMs: QUICK_TIMEOUT_MS });
    return { kind: 'failed' };
  }
  return parseProbe(r.code, r.stdout, p.paths.length);
}
