import { execFile } from 'node:child_process';
import { ALIVE_FILE, isImageRef, type DevCacheName } from '@sbuild/ext-protocol';
import {
  DEV_IMAGE_LABEL,
  FIXED_EXEC_ENV,
  devCacheVolume,
  devCacheVolumeAfterCreate,
  devImageBuildArgs,
  devCacheVolumeVerdict,
  parseImageFacts,
  parseLabels,
  type DevImage,
  type ImageFacts,
} from './container.js';
import { parseLiveness, type Liveness } from './leftover.js';

// Every call is `execFile('docker', [...])`: an argument array, never a shell string. The only
// shell is `/bin/sh -c` inside the container, with a fixed script and the data on stdin. Every `docker exec` carries
// FIXED_EXEC_ENV (M13 design 5.6).

export interface DockerResult {
  /** Exit code; -1 when docker could not be started or was killed. */
  code: number;
  stdout: string;
  stderr: string;
}

export interface DockerOptions {
  input?: Buffer | string;
  onOutput?: (text: string) => void;
  timeoutMs?: number;
}

const MAX_BUFFER = 64 * 1024 * 1024;
const QUICK_TIMEOUT_MS = 30_000;

export function docker(args: string[], opts: DockerOptions = {}): Promise<DockerResult> {
  return new Promise((resolve) => {
    const child = execFile(
      'docker',
      args,
      { encoding: 'utf8', maxBuffer: MAX_BUFFER, windowsHide: true, timeout: opts.timeoutMs ?? 0 },
      (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : -1;
        resolve({ code, stdout, stderr });
      },
    );
    if (opts.onOutput !== undefined) {
      const forward = (chunk: unknown) => opts.onOutput!(String(chunk));
      child.stdout?.on('data', forward);
      child.stderr?.on('data', forward);
    }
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

/** The output names the image, so it is dropped; only success counts. */
export async function pullImage(ref: string): Promise<boolean> {
  return (await docker(['pull', '--quiet', checkImageRef(ref)], { timeoutMs: 600_000 })).code === 0;
}

/** `docker build [proxy build args] -t <tag> -f <imagesDir>/dev-<lang>/Dockerfile <imagesDir>`. */
export async function buildDevImage(
  tag: string,
  imagesDir: string,
  lang: DevImage,
  onOutput: (text: string) => void,
  proxy?: string,
): Promise<boolean> {
  const r = await docker(devImageBuildArgs(tag, imagesDir, lang, proxy), { onOutput });
  return r.code === 0;
}

/**
 * A dependency cache volume (M3-B design 5.6) with the sbuild labels. A volume of that name made by anything else is
 * never mounted: it could hold anything.
 */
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
  if (image.code !== 0 || !/^sha256:[0-9a-f]{64}$/.test(id)) return undefined;
  const arch = await docker(['image', 'inspect', '--format', '{{.Architecture}}', id], { timeoutMs: QUICK_TIMEOUT_MS });
  const value = arch.stdout.trim();
  return arch.code === 0 && /^[a-z0-9]+$/.test(value) ? value : undefined;
}

/** True when no container (running or not) has exactly this name; undefined when docker itself failed. */
export async function containerGone(name: string): Promise<boolean | undefined> {
  const r = await docker(['ps', '-a', '-q', '--filter', `name=^/${checkName(name)}$`], { timeoutMs: QUICK_TIMEOUT_MS });
  if (r.code !== 0) return undefined;
  return r.stdout.trim() === '';
}

/** Removes every container (running or not) left behind by this clone. */
/**
 * How many there were, and whether none is left afterwards (false also when docker failed): the host clone check
 * trusts a fresh baseline only when no container of this clone was there to write into it (M3-B design 5.12).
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
