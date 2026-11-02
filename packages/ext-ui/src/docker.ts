import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { DEV_IMAGE_LABEL, type DevImage } from './container.js';

// Every call is `execFile('docker', [...])`: an argument array, never a shell string. The only
// shell is `sh -c` inside the container, with a fixed script and the data on stdin.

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

/** `docker build -t <tag> -f <imagesDir>/dev-<lang>/Dockerfile <imagesDir>`. */
export async function buildDevImage(tag: string, imagesDir: string, lang: DevImage, onOutput: (text: string) => void): Promise<boolean> {
  const r = await docker(['build', '-t', tag, '-f', join(imagesDir, `dev-${lang}`, 'Dockerfile'), imagesDir], { onOutput });
  return r.code === 0;
}

/** Removes every container (running or not) left behind by this clone. */
export async function removeCloneContainers(cloneId: string): Promise<void> {
  const r = await docker(['ps', '-aq', '--filter', `label=io.sbuild.clone=${cloneId}`], { timeoutMs: QUICK_TIMEOUT_MS });
  const ids = r.stdout.split(/\s+/).filter(Boolean);
  if (ids.length > 0) await docker(['rm', '-f', ...ids], { timeoutMs: QUICK_TIMEOUT_MS });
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

export function runContainer(args: string[]): Promise<DockerResult> {
  return docker(args, { timeoutMs: 120_000 });
}

export async function removeContainer(name: string): Promise<boolean> {
  return (await docker(['rm', '-f', checkName(name)], { timeoutMs: QUICK_TIMEOUT_MS })).code === 0;
}

/** `docker exec -i <name> sh -c <script>` with `input` on stdin. `script` must be a fixed string. */
export function execScript(name: string, script: string, input?: Buffer | string, timeoutMs = 60_000): Promise<DockerResult> {
  return docker(['exec', '-i', checkName(name), 'sh', '-c', script], { input, timeoutMs });
}

export function execArgs(name: string, args: string[], timeoutMs = 300_000): Promise<DockerResult> {
  return docker(['exec', checkName(name), ...args], { timeoutMs });
}
